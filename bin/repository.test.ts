// @vitest-environment node
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { assessResume, checkPendingVersionFiles, createCommitAndTag, discoverRepository, finalizeJjRelease, prepareJjWorkingCopy, pushRelease, repositoryHead, runCommand, writeVersionFiles } from "./dacota.mjs"

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function command(cwd: string, program: string, args: string[]) {
  const result = spawnSync(program, args, { cwd, encoding: "utf8", windowsHide: true })
  if (result.status !== 0) throw new Error(`${program} ${args.join(" ")}: ${result.stderr || result.error}`)
  return result.stdout.trim()
}

function fixture(mode: string) {
  const folder = mkdtempSync(join(tmpdir(), "dacota-vcs-"))
  folders.push(folder)
  const source = join(folder, "source")
  const remote = join(folder, "remote.git")
  mkdirSync(source)
  command(folder, "git", ["init", "--bare", "--initial-branch=main", remote])
  command(source, "git", ["init", "--initial-branch=main"])
  command(source, "git", ["config", "user.name", "Fixture User"])
  command(source, "git", ["config", "user.email", "fixture@example.test"])
  writeVersions(source, "1.0.0")
  writeFileSync(join(source, ".gitignore"), "/release_notes.md\n")
  command(source, "git", ["add", "."])
  command(source, "git", ["commit", "-m", "Initial"])
  command(source, "git", ["remote", "add", "origin", remote])
  command(source, "git", ["push", "-u", "origin", "main"])
  let root = source
  if (mode === "jj-standalone") {
    root = join(folder, "standalone")
    command(folder, "jj", ["git", "clone", "--no-colocate", remote, root])
  } else if (mode === "jj") {
    command(root, "jj", ["git", "init", "--colocate"])
  }
  if (mode.startsWith("jj")) {
    command(root, "jj", ["config", "set", "--repo", "user.name", "Fixture User"])
    command(root, "jj", ["config", "set", "--repo", "user.email", "fixture@example.test"])
  }
  const baseSha = command(source, "git", ["rev-parse", "HEAD"])
  return { root, remote, folder, baseSha }
}

function writeVersions(root: string, version: string) {
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "fixture", version })}\n`)
  writeFileSync(join(root, "package-lock.json"), `${JSON.stringify({ name: "fixture", version, lockfileVersion: 3, packages: { "": { name: "fixture", version } } })}\n`)
}

const ui = { start: vi.fn(), done: vi.fn() }

describe("real Git and Jujutsu releases", () => {
  for (const mode of ["git", "jj", "jj-standalone"]) {
    it(`creates, resumes, and atomically pushes a version in ${mode}`, async () => {
      const fixtureInfo = fixture(mode)
      const repository = await discoverRepository(fixtureInfo.root)
      const context = {
        ...fixtureInfo, ...repository, repo: "owner/repo", branch: "main", version: "1.0.1", tag: "v1.0.1",
        statePath: join(fixtureInfo.folder, "state.json"), releaseSha: null,
        state: { schema: 1, tool: "dacota", repo: "owner/repo", branch: "main", version: "1.0.1", previousVersion: "1.0.0", tag: "v1.0.1", baseSha: fixtureInfo.baseSha, phase: "version-written" },
      }
      expect(repository.vcs).toBe(mode === "git" ? "git" : "jj")
      expect(await repositoryHead(context, undefined, context.baseSha)).toBe(context.baseSha)
      await prepareJjWorkingCopy(context)
      writeVersions(context.root, context.version)
      await createCommitAndTag(context, ui)
      expect(context.state.phase).toBe("tagged")
      expect(await repositoryHead(context, undefined, context.releaseSha)).toBe(context.releaseSha)
      const gitArgs = repository.gitDir ? ["--git-dir", repository.gitDir] : []
      const git = async (args: string[]) => runCommand("git", [...gitArgs, ...args], { cwd: context.root })
      const resumeContext = {
        git, version: context.version, repo: context.repo, branch: context.branch, tag: context.tag,
        headSha: context.releaseSha, remoteMain: context.baseSha, localTag: context.releaseSha, remoteTag: null,
        packageVersion: context.version, lockVersion: context.version,
      }
      const lostState = { ...context.state, phase: "version-written", releaseSha: null }
      expect((await assessResume(lostState, resumeContext)).phase).toBe("tagged")
      expect(lostState.recovered).toBe(true)
      expect(lostState.releaseSha).toBe(context.releaseSha)
      expect(lostState.phase).toBe("tagged")
      expect((await assessResume(context.state, resumeContext)).phase).toBe("tagged")
      if (mode !== "git") {
        // Recover when the process stopped after describing the release, before jj new.
        command(context.root, "jj", ["edit", context.releaseSha, "--ignore-immutable"])
        await finalizeJjRelease(context)
      }
      await pushRelease(context, ui, undefined, async () => null)
      expect(context.state.phase).toBe("pushed")
      for (const ref of ["refs/heads/main", "refs/tags/v1.0.1"]) {
        expect(command(fixtureInfo.folder, "git", ["--git-dir", fixtureInfo.remote, "rev-parse", ref])).toBe(context.releaseSha)
      }
      if (mode !== "git") {
        expect(command(context.root, "jj", ["diff", "--name-only"])).toBe("")
        expect(command(context.root, "jj", ["log", "--no-graph", "-r", "main", "-T", "commit_id"])).toBe(context.releaseSha)
      }
      await pushRelease(context, ui, undefined, async () => { throw new Error("must not create a second release") })
      expect(JSON.parse(readFileSync(context.statePath, "utf8")).phase).toBe("pushed")
    }, 30000)
  }

  it("recovers a lost push result after origin advances, but not from the tag alone", async () => {
    const info = fixture("git")
    const version = "1.0.1"
    const tag = `v${version}`
    const context = {
      ...info, ...await discoverRepository(info.root), repo: "owner/repo", branch: "main", version, tag,
      statePath: join(info.folder, "state.json"),
      state: { repo: "owner/repo", branch: "main", version, tag, baseSha: info.baseSha, previousVersion: "1.0.0" },
    }
    writeVersions(context.root, version)
    await createCommitAndTag(context, ui)
    const tagged = { ...context.state }
    const releaseSha = tagged.releaseSha
    await pushRelease(context, ui, undefined, async () => null)

    const other = join(info.folder, "other")
    command(info.folder, "git", ["clone", info.remote, other])
    command(other, "git", ["-c", "user.name=Fixture User", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "Follow-up"])
    command(other, "git", ["push"])
    const remoteMain = command(other, "git", ["rev-parse", "HEAD"])
    const git = async (args: string[]) => runCommand("git", args, { cwd: context.root })
    const resumeContext = {
      git, compareRemote: vi.fn(async () => true), version, tag, repo: context.repo, branch: context.branch,
      headSha: releaseSha, remoteMain, localTag: releaseSha, remoteTag: releaseSha, packageVersion: version, lockVersion: version,
    }

    const recovered = { ...tagged }
    expect((await assessResume(recovered, resumeContext)).phase).toBe("pushed")
    expect(recovered.recovered).toBe(true)
    expect(resumeContext.compareRemote).toHaveBeenCalledWith(releaseSha, remoteMain)
    await expect(assessResume({ ...tagged }, { ...resumeContext, compareRemote: async () => false })).rejects.toThrow("changed during the release")
    await expect(assessResume({ ...tagged }, { ...resumeContext, remoteTag: null })).rejects.toThrow("changed during the release")

    command(context.root, "git", ["fetch", "origin"])
    const localOnly = vi.fn(async () => false)
    expect((await assessResume({ ...tagged }, { ...resumeContext, compareRemote: localOnly, headSha: remoteMain })).phase).toBe("pushed")
    expect(localOnly).not.toHaveBeenCalled()
  }, 30000)

  for (const mode of ["git", "jj"]) {
    it(`rejects non-version edits in release files before committing in ${mode}`, async () => {
      const info = fixture(mode)
      const context = { ...info, ...await discoverRepository(info.root), version: "1.0.1", tag: "v1.0.1" }
      writeVersions(context.root, context.version)
      const path = join(context.root, "package.json")
      const changed = `${JSON.stringify({ name: "fixture", version: context.version, scripts: { check: "other-check" } })}\n`
      writeFileSync(path, changed)
      await expect(createCommitAndTag(context, ui)).rejects.toThrow("must change only the version fields")
      expect(await repositoryHead(context, undefined, context.baseSha)).toBe(context.baseSha)
      expect(readFileSync(path, "utf8")).toBe(changed)
    }, 30000)
  }

  it("does not recover a release commit that changed another lockfile field", async () => {
    const info = fixture("git")
    const version = "1.0.1"
    const tag = `v${version}`
    writeVersions(info.root, version)
    const path = join(info.root, "package-lock.json")
    writeFileSync(path, readFileSync(path, "utf8").replace('"lockfileVersion":3', '"lockfileVersion":2'))
    command(info.root, "git", ["add", "."])
    command(info.root, "git", ["commit", "-m", `release ${version}`])
    const releaseSha = command(info.root, "git", ["rev-parse", "HEAD"])
    const git = async (args: string[]) => runCommand("git", args, { cwd: info.root })
    const state = {
      repo: "owner/repo", branch: "main", version, tag, baseSha: info.baseSha,
      previousVersion: "1.0.0", releaseSha, phase: "committed",
    }
    await expect(assessResume(state, {
      git, version, tag, repo: state.repo, branch: state.branch, headSha: releaseSha,
      remoteMain: info.baseSha, localTag: null, remoteTag: null, packageVersion: version, lockVersion: version,
    })).rejects.toThrow("must change only the version fields")
  }, 30000)

  for (const firstFile of ["package.json", "package-lock.json"]) {
    it(`resumes when only ${firstFile} was replaced before an interruption`, async () => {
      const info = fixture("git")
      const previousVersion = "1.0.0"
      const version = "1.0.1"
      const tag = `v${version}`
      const packagePath = join(info.root, "package.json")
      const lockPath = join(info.root, "package-lock.json")
      const otherFile = firstFile === "package.json" ? "package-lock.json" : "package.json"
      const remainingTemp = join(info.root, `${otherFile}.12345.tmp`)
      const bump = (path: string) => readFileSync(path, "utf8").replaceAll(previousVersion, version)
      const bumpedPackage = bump(packagePath)
      const bumpedLock = bump(lockPath)
      const firstPath = join(info.root, firstFile)
      writeFileSync(firstPath, bump(firstPath))
      if (firstFile === "package.json") writeFileSync(remainingTemp, bumpedLock)
      const packageVersion = firstFile === "package.json" ? version : previousVersion
      const lockVersion = firstFile === "package-lock.json" ? version : previousVersion
      const git = async (args: string[]) => runCommand("git", args, { cwd: info.root })
      const state = { repo: "owner/repo", branch: "main", version, tag, baseSha: info.baseSha, previousVersion, phase: "started" }
      const resumeContext = {
        git, version, tag, repo: state.repo, branch: state.branch, headSha: info.baseSha,
        remoteMain: info.baseSha, localTag: null, remoteTag: null, packageVersion, lockVersion,
      }
      expect((await assessResume(state, resumeContext)).phase).toBe("started")
      await expect(assessResume({ ...state, phase: "version-written" }, resumeContext)).rejects.toThrow("Version files do not match")
      await expect(assessResume(state, {
        ...resumeContext, lockTopVersion: lockVersion === version ? previousVersion : version,
      })).rejects.toThrow("Version files do not match")

      const context = {
        ...info, git, vcs: "git", packagePath, lockPath, previousVersion, version, lockVersion, currentVersion: packageVersion,
        packageText: readFileSync(packagePath, "utf8"), lockText: readFileSync(lockPath, "utf8"),
        status: [
          { code: " M", path: firstFile },
          ...(firstFile === "package.json" ? [{ code: "??", path: `${otherFile}.12345.tmp` }] : []),
        ],
      }
      await expect(checkPendingVersionFiles({
        ...context, packageText: context.packageText.replace('"fixture"', '"unrelated-edit"'),
      })).rejects.toThrow("unrelated changes")
      const scratch = await checkPendingVersionFiles(context)
      expect(scratch.map(({ path }) => path)).toEqual(firstFile === "package.json" ? [remainingTemp] : [])
      for (const { path } of scratch) rmSync(path)
      writeVersionFiles(context, join(info.root, ".git"))
      expect(readFileSync(packagePath, "utf8")).toBe(bumpedPackage)
      expect(readFileSync(lockPath, "utf8")).toBe(bumpedLock)
      const release = { ...context, state, statePath: join(info.folder, "state.json"), tag }
      await createCommitAndTag(release, ui)
      expect(JSON.parse(readFileSync(release.statePath, "utf8")).phase).toBe("tagged")
    }, 30000)
  }

  it("creates a child when jj is editing the published commit directly", async () => {
    const info = fixture("jj")
    command(info.root, "jj", ["edit", info.baseSha, "--ignore-immutable"])
    const context = { ...info, ...await discoverRepository(info.root) }
    await prepareJjWorkingCopy(context)
    expect(await repositoryHead(context, undefined, info.baseSha)).toBe(info.baseSha)
    expect(command(info.root, "jj", ["log", "--no-graph", "-r", "@-", "-T", "commit_id"])).toBe(info.baseSha)
  }, 30000)

  it("refuses to include unrelated files in the release", async () => {
    const info = fixture("jj")
    const context = { ...info, ...await discoverRepository(info.root), version: "1.0.1", tag: "v1.0.1" }
    writeVersions(info.root, "1.0.1")
    writeFileSync(join(info.root, "unrelated.txt"), "Do not publish")
    await expect(createCommitAndTag(context, ui)).rejects.toThrow("Unrelated files")
  }, 30000)

  it("keeps new working-copy edits and refuses to push them after a release commit", async () => {
    const info = fixture("jj")
    const context = {
      ...info, ...await discoverRepository(info.root), branch: "main", version: "1.0.1", tag: "v1.0.1",
      statePath: join(info.folder, "state.json"), state: {},
    }
    writeVersions(info.root, "1.0.1")
    await createCommitAndTag(context, ui)
    writeFileSync(join(info.root, "new-work.txt"), "Keep this")
    await expect(finalizeJjRelease(context)).rejects.toThrow("working copy changed")
    expect(readFileSync(join(info.root, "new-work.txt"), "utf8")).toBe("Keep this")
    expect(command(info.folder, "git", ["--git-dir", info.remote, "rev-parse", "main"])).toBe(info.baseSha)
  }, 30000)
})
