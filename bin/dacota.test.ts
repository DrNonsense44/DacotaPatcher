// @vitest-environment node
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  compareVersions,
  clearPublishedNotes,
  createReleasePlan,
  isSafeAssetName,
  nextPollDelay,
  parseArgs,
  parseGitHubRemote,
  parseReleaseWorkflow,
  parseVersion,
  redact,
  readReleaseNotes,
  publishReleaseNotes,
  runCommand,
  replaceJsonPath,
  Ui,
  validateRelease,
} from "./dacota.mjs"

const bin = fileURLToPath(new URL("./dacota.mjs", import.meta.url))

describe("release notes", () => {
  const directories: string[] = []
  const temporary = () => {
    const root = mkdtempSync(join(tmpdir(), "dacota-notes-"))
    directories.push(root)
    return root
  }
  afterEach(() => {
    for (const root of directories.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it("reads UTF-8 Markdown including BOM and skips missing or empty files", () => {
    const root = temporary()
    expect(readReleaseNotes(root)).toBeNull()
    writeFileSync(join(root, "release_notes.md"), "\uFEFF  \r\n")
    expect(readReleaseNotes(root)).toBeNull()
    writeFileSync(join(root, "release_notes.md"), '\uFEFF## Исправлено\n- Ошибка "загрузки" 🚀\n')
    expect(readReleaseNotes(root)).toBe('## Исправлено\n- Ошибка "загрузки" 🚀')
    writeFileSync(join(root, "release_notes.md"), "я".repeat(60 * 1024))
    expect(() => readReleaseNotes(root)).toThrow("100 KiB")
  })

  it("uses the original snapshot after a file changes or disappears, including legacy state", () => {
    const root = temporary()
    writeFileSync(join(root, "release_notes.md"), "Next version")
    expect(readReleaseNotes(root, { releaseNotes: "Original" })).toBe("Original")
    expect(readReleaseNotes(root, { releaseNotes: null })).toBeNull()
    expect(readReleaseNotes(root, {})).toBeNull()
    rmSync(join(root, "release_notes.md"))
    expect(readReleaseNotes(root, { releaseNotes: "Original" })).toBe("Original")
  })

  it("publishes only the description, saves success, and skips later retries", async () => {
    const root = temporary()
    const notes = '## Добавлено\n- "Кнопка" 🚀\n- `code`'
    const context = {
      repo: "owner/repo", tag: "v1.1.2", statePath: join(root, "state.json"),
      state: { releaseNotes: notes, notesPublished: false },
    }
    const published = { release: { id: 123, tag_name: context.tag, body: "Generated notes", assets: [{ name: "app.exe" }] } }
    const api = vi.fn().mockResolvedValue({ id: 123, tag_name: context.tag, body: notes })
    expect(await publishReleaseNotes(context, published, undefined, api)).toBe(true)
    expect(api).toHaveBeenCalledWith("repos/owner/repo/releases/123", { signal: undefined, body: { body: notes } })
    expect(JSON.parse(readFileSync(context.statePath, "utf8")).notesPublished).toBe(true)
    expect(published.release.assets).toEqual([{ name: "app.exe" }])
    expect(await publishReleaseNotes(context, published, undefined, api)).toBe(false)
    expect(api).toHaveBeenCalledTimes(1)
  })

  it("can retry a failed publication and handles a lost response without writing again", async () => {
    const root = temporary()
    const context = {
      repo: "owner/repo", tag: "v1.1.2", statePath: join(root, "state.json"),
      state: { releaseNotes: "Notes", notesPublished: false },
    }
    const published = { release: { id: 123, tag_name: context.tag, body: "Old" } }
    const api = vi.fn().mockRejectedValue(new Error("Offline"))
    await expect(publishReleaseNotes(context, published, undefined, api)).rejects.toThrow("Offline")
    expect(context.state.notesPublished).toBe(false)
    published.release.body = "Notes"
    expect(await publishReleaseNotes(context, published, undefined, api)).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
  })

  it("rejects a mismatched release and an unconfirmed update", async () => {
    const root = temporary()
    const context = {
      repo: "owner/repo", tag: "v1.1.2", statePath: join(root, "state.json"),
      state: { releaseNotes: "Notes", notesPublished: false },
    }
    const api = vi.fn().mockResolvedValue({ id: 123, tag_name: context.tag, body: "Wrong" })
    await expect(publishReleaseNotes(context, { release: { id: 123, tag_name: "v9.0.0" } }, undefined, api)).rejects.toThrow("identity")
    expect(api).not.toHaveBeenCalled()
    await expect(publishReleaseNotes(context, { release: { id: 123, tag_name: context.tag } }, undefined, api)).rejects.toThrow("confirm")
    expect(context.state.notesPublished).toBe(false)
  })

  it("passes Unicode Markdown safely through process stdin", async () => {
    const input = JSON.stringify({ body: '## Новое\n- "Text" `code` $HOME 🚀' })
    const result = await runCommand(process.execPath, ["-e", 'process.stdin.pipe(process.stdout)'], { input })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(input)
  })

  it("clears published notes once and preserves text written for the next release", () => {
    const root = temporary()
    const path = join(root, "release_notes.md")
    const context = {
      root, statePath: join(root, "state.json"),
      state: { releaseNotes: "Published notes", notesPublished: true },
    }
    writeFileSync(path, "\uFEFFPublished notes\r\n")
    expect(clearPublishedNotes(context)).toContain("Cleared")
    expect(readFileSync(path, "utf8")).toBe("")
    expect(JSON.parse(readFileSync(context.statePath, "utf8")).notesCleanupDone).toBe(true)
    writeFileSync(path, "Next release")
    expect(clearPublishedNotes(context)).toBeNull()
    expect(readFileSync(path, "utf8")).toBe("Next release")
  })

  it("preserves edits made during the build, even on a later retry", () => {
    const root = temporary()
    const path = join(root, "release_notes.md")
    const context = {
      root, statePath: join(root, "state.json"),
      state: { releaseNotes: "Old notes", notesPublished: true },
    }
    writeFileSync(path, "New notes")
    expect(clearPublishedNotes(context)).toContain("contents changed")
    expect(readFileSync(path, "utf8")).toBe("New notes")
    writeFileSync(path, "Old notes")
    expect(clearPublishedNotes(context)).toBeNull()
    expect(readFileSync(path, "utf8")).toBe("Old notes")
  })

  it("leaves notes intact before successful publication and does not recreate a removed file", () => {
    const root = temporary()
    const path = join(root, "release_notes.md")
    const context = {
      root, statePath: join(root, "state.json"),
      state: { releaseNotes: "Notes", notesPublished: false },
    }
    writeFileSync(path, "Notes")
    expect(clearPublishedNotes(context)).toBeNull()
    expect(readFileSync(path, "utf8")).toBe("Notes")
    rmSync(path)
    context.state.notesPublished = true
    expect(clearPublishedNotes(context)).toContain("absent")
    expect(() => readFileSync(path)).toThrow()
  })
})

describe("version", () => {
  it("accepts only the exact X.Y.Z format", () => {
    expect(parseVersion("1.1.2").text).toBe("1.1.2")
    for (const value of ["v1.1.2", "01.1.2", "1.1", "1.1.2-beta", " 1.1.2"]) {
      expect(() => parseVersion(value)).toThrow()
    }
  })

  it("compares versions by numeric segments", () => {
    expect(compareVersions("1.1.2", "1.1.1")).toBe(1)
    expect(compareVersions("1.1.1", "1.1.2")).toBe(-1)
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1)
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0)
  })
})

describe("arguments", () => {
  it("parses version, dry-run, and help", () => {
    expect(parseArgs(["1.1.2"])).toEqual({ mode: "release", version: "1.1.2", dryRun: false })
    expect(parseArgs(["1.1.2", "--dry-run"])).toEqual({ mode: "release", version: "1.1.2", dryRun: true })
    expect(parseArgs(["--help"])).toEqual({ mode: "help" })
  })

  it("rejects unknown options and extra arguments", () => {
    expect(() => parseArgs([])).toThrow()
    expect(() => parseArgs(["1.1.2", "--force"])).toThrow()
    expect(() => parseArgs(["1.1.2", "1.1.3"])).toThrow()
    expect(() => parseArgs(["1.1.2", "--dry-run", "--dry-run"])).toThrow()
  })
})

describe("GitHub URL", () => {
  it("understands HTTPS and SSH", () => {
    expect(parseGitHubRemote("https://github.com/GiganitGroupHoldings/typos.git").fullName).toBe("GiganitGroupHoldings/typos")
    expect(parseGitHubRemote("https://github.com/GiganitGroupHoldings/typos").fullName).toBe("GiganitGroupHoldings/typos")
    expect(parseGitHubRemote("git@github.com:GiganitGroupHoldings/typos.git").fullName).toBe("GiganitGroupHoldings/typos")
    expect(parseGitHubRemote("ssh://git@github.com/GiganitGroupHoldings/typos.git").fullName).toBe("GiganitGroupHoldings/typos")
  })

  it("rejects other hosts and extra path segments", () => {
    expect(() => parseGitHubRemote("https://gitlab.com/owner/repo.git")).toThrow()
    expect(() => parseGitHubRemote("https://github.com/owner/repo/extra")).toThrow()
    expect(() => parseGitHubRemote("http://github.com/owner/repo")).toThrow()
    expect(() => parseGitHubRemote("https://github.com/../repo")).toThrow()
  })
})

describe("JSON editing", () => {
  it("changes only the top-level version and preserves formatting", () => {
    const text = '{\n  "name": "typos",\n  "version": "1.1.1",\n  "dependencies": {\n    "x": { "version": "9.9.9" }\n  }\n}\n'
    const next = replaceJsonPath(text, ["version"], "1.1.1", "1.1.2")
    expect(next).toBe('{\n  "name": "typos",\n  "version": "1.1.2",\n  "dependencies": {\n    "x": { "version": "9.9.9" }\n  }\n}\n')
  })

  it("changes the root package version in package-lock", () => {
    const text =
      '{\n  "version": "1.1.1",\n  "packages": {\n    "": {\n      "version": "1.1.1"\n    },\n    "node_modules/x": {\n      "version": "3.0.0"\n    }\n  }\n}\n'
    const next = replaceJsonPath(text, ["packages", "", "version"], "1.1.1", "1.1.2")
    expect(next).toContain('"packages": {\n    "": {\n      "version": "1.1.2"')
    expect(next).toContain('"node_modules/x": {\n      "version": "3.0.0"')
  })

  it("does not overwrite a different version", () => {
    expect(() => replaceJsonPath('{"version":"1.1.0"}', ["version"], "1.1.1", "1.1.2")).toThrow("Expected version 1.1.1")
  })
})

describe("workflow and asset plan", () => {
  const workflowText = `name: Desktop installers
on:
  push:
    tags:
      - "v*"
jobs:
  release:
    permissions:
      contents: write
    steps:
      - run: npm run desktop:build -- --bundles nsis,msi
      - run: npm run desktop:build -- --bundles app,dmg
      - run: node scripts/desktopRelease.ts stage artifacts release-assets true
      - run: echo src-tauri/target/bundle/macos/*.app.tar.gz
`

  it("finds a release workflow triggered by v* tags", () => {
    const workflow = parseReleaseWorkflow(workflowText, "windows.yml")
    expect(workflow?.path).toBe(".github/workflows/windows.yml")
    expect([...workflow!.bundles]).toEqual(["nsis", "msi", "app", "dmg"])
    expect(workflow?.hasManifest).toBe(true)
    expect(workflow?.hasMacArchive).toBe(true)
  })

  it("only accepts an exact v* pattern under on.push.tags", () => {
    const list = '    tags:\n      - "v*"'
    for (const filter of [
      "    tags:\n      - v*-beta",
      '    tags: ["v*-beta", "preview-v*"]',
      '    tags: ["v*, beta"]',
    ]) {
      expect(parseReleaseWorkflow(workflowText.replace(list, filter))).toBeNull()
    }
    expect(parseReleaseWorkflow(workflowText.replace(list, '    tags: ["v*"] # normal releases'))).not.toBeNull()
    expect(parseReleaseWorkflow(workflowText.replace(list, "    tags:\n      - v*-beta\n      - v* # normal releases"))).not.toBeNull()
    expect(parseReleaseWorkflow(workflowText.replace("  push:", "  pull_request:"))).toBeNull()
  })

  it("takes asset names from the previous release and supports macOS", () => {
    const workflow = parseReleaseWorkflow(workflowText, "windows.yml")!
    const previous = {
      release: {
        assets: [
          { name: "TYPOS_1.1.1_x64-setup.exe" },
          { name: "TYPOS_1.1.1_x64_en-US.msi" },
          { name: "TYPOS_1.1.1_universal.dmg" },
          { name: "TYPOS_1.1.1_universal.app.tar.gz" },
        ],
      },
      manifest: { platforms: { "darwin-aarch64": {} } },
    }
    const plan = createReleasePlan({ workflow, previous, productName: "TYPOS", version: "1.1.2", previousVersion: "1.1.1" })
    expect(plan.kinds).toEqual(["nsis", "msi", "dmg", "manifest", "macarchive"])
    expect(plan.names.nsis).toBe("TYPOS_1.1.2_x64-setup.exe")
    expect(plan.names.msi).toBe("TYPOS_1.1.2_x64_en-US.msi")
    expect(plan.names.dmg).toBe("TYPOS_1.1.2_universal.dmg")
    expect(plan.names.macarchive).toBe("TYPOS_1.1.2_universal.app.tar.gz")
  })

  it("does not require a macOS archive when the previous latest.json has no darwin", () => {
    const workflow = parseReleaseWorkflow(workflowText, "windows.yml")!
    const plan = createReleasePlan({
      workflow,
      previous: { release: { assets: [] }, manifest: { platforms: { "windows-x86_64-nsis": {} } } },
      productName: "TYPOS",
      version: "1.1.2",
      previousVersion: "1.1.1",
    })
    expect(plan.kinds).not.toContain("macarchive")
    expect(plan.optionalKinds).toEqual(["macarchive"])
  })
})

describe("release verification", () => {
  const repo = "GiganitGroupHoldings/typos"
  const version = "1.1.2"
  const tag = "v1.1.2"
  const signature = Buffer.from("untrusted comment: signature\nRWTEST\ntrusted comment: file:x\tversion:1.1.2\nglobal\n").toString("base64")
  const plan = {
    kinds: ["nsis", "msi", "dmg", "manifest"],
    names: {
      nsis: "TYPOS_1.1.2_x64-setup.exe",
      msi: "TYPOS_1.1.2_x64_en-US.msi",
      dmg: "TYPOS_1.1.2_universal.dmg",
      macarchive: "TYPOS_1.1.2_universal.app.tar.gz",
      manifest: "latest.json",
    },
  }
  const assets = () => [
    { name: "TYPOS_1.1.2_x64-setup.exe", size: 10, state: "uploaded" },
    { name: "TYPOS_1.1.2_x64-setup.exe.sig", size: 10, state: "uploaded" },
    { name: "TYPOS_1.1.2_x64_en-US.msi", size: 20, state: "uploaded" },
    { name: "TYPOS_1.1.2_x64_en-US.msi.sig", size: 10, state: "uploaded" },
    { name: "TYPOS_1.1.2_universal.dmg", size: 30, state: "uploaded" },
    { name: "latest.json", size: 40, state: "uploaded" },
  ]
  const manifest = () => ({
    version,
    platforms: {
      "windows-x86_64-nsis": {
        url: `https://github.com/${repo}/releases/download/${tag}/TYPOS_1.1.2_x64-setup.exe`,
        signature,
      },
      "windows-x86_64-msi": {
        url: `https://github.com/${repo}/releases/download/${tag}/TYPOS_1.1.2_x64_en-US.msi`,
        signature,
      },
    },
  })

  it("accepts a complete release with assets and signatures", () => {
    const result = validateRelease({ release: { assets: assets() }, manifest: manifest(), repo, version, tag, plan: structuredClone(plan) })
    expect(result.ok).toBe(true)
    expect(result.rows.every((row) => row.ready)).toBe(true)
    expect(result.rows.map((row) => row.name)).toContain("TYPOS_1.1.2_x64-setup.exe.sig")
  })

  it("reports a missing installer as not ready yet", () => {
    const release = { assets: assets().filter((asset) => !asset.name.endsWith(".msi")) }
    const result = validateRelease({ release, manifest: manifest(), repo, version, tag, plan: structuredClone(plan) })
    expect(result.ok).toBe(false)
    expect(result.fatal).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes(".msi"))).toBe(true)
  })

  it("treats a wrong latest.json version as fatal", () => {
    const wrong = manifest()
    wrong.version = "1.1.3"
    const result = validateRelease({ release: { assets: assets() }, manifest: wrong, repo, version, tag, plan: structuredClone(plan) })
    expect(result.ok).toBe(false)
    expect(result.fatal).toBe(true)
  })

  it("verifies that a signature matches the required version", () => {
    const wrong = manifest()
    wrong.platforms["windows-x86_64-nsis"].signature = Buffer.from("trusted comment: version:1.1.1\n").toString("base64")
    const result = validateRelease({ release: { assets: assets() }, manifest: wrong, repo, version, tag, plan: structuredClone(plan) })
    expect(result.fatal).toBe(true)
  })

  it("does not require a macOS archive absent from the current latest.json", () => {
    const withMac = structuredClone(plan)
    withMac.kinds.push("macarchive")
    const result = validateRelease({ release: { assets: assets() }, manifest: manifest(), repo, version, tag, plan: withMac })
    expect(result.ok).toBe(true)
    expect(result.rows.some((row) => row.kind === "macarchive")).toBe(false)
  })

  it("shows a missing signature as Pending", () => {
    const release = { assets: assets().filter((asset) => asset.name !== "TYPOS_1.1.2_x64-setup.exe.sig") }
    const result = validateRelease({ release, manifest: manifest(), repo, version, tag, plan: structuredClone(plan) })
    expect(result.ok).toBe(false)
    expect(result.rows.find((row) => row.name === "TYPOS_1.1.2_x64-setup.exe.sig")?.ready).toBe(false)
  })
})

describe("utility functions", () => {
  it("increases the poll delay up to 30 seconds", () => {
    expect(nextPollDelay(0)).toBe(5000)
    expect(nextPollDelay(1)).toBe(8000)
    expect(nextPollDelay(10)).toBe(30000)
  })

  it("redacts tokens and allows only safe asset names", () => {
    expect(redact("ghp_abcdefghijklmnopqrstuvwxyz")).toBe("[redacted]")
    expect(isSafeAssetName("TYPOS_1.1.2_x64-setup.exe")).toBe(true)
    expect(isSafeAssetName("../secret")).toBe(false)
    expect(isSafeAssetName("a/b")).toBe(false)
    expect(isSafeAssetName(".hidden")).toBe(false)
  })
})

describe("terminal animation", () => {
  it("animates a running stage with ASCII frames and stops the timer", () => {
    vi.useFakeTimers()
    vi.stubEnv("TERM", "xterm")
    try {
      const stream = {
        isTTY: true,
        columns: 120,
        output: "",
        write(text: string) {
          this.output += text
        },
      }
      const ui = new Ui(stream as unknown as NodeJS.WriteStream)
      ui.start("preflight", "working")
      expect(stream.output).toContain("[|]")
      vi.advanceTimersByTime(150)
      expect(stream.output).toContain("[/]")
      ui.done("preflight", "done")
      expect(vi.getTimerCount()).toBe(0)
      expect(stream.output).not.toMatch(/[\u2713\u2714\u2716\u25cb\u25d0]/)
    } finally {
      vi.unstubAllEnvs()
      vi.useRealTimers()
    }
  })

  it("does not create a timer when output is redirected", () => {
    vi.useFakeTimers()
    try {
      const stream = {
        isTTY: false,
        columns: 120,
        output: "",
        write(text: string) {
          this.output += text
        },
      }
      const ui = new Ui(stream as unknown as NodeJS.WriteStream)
      ui.start("preflight", "working")
      vi.advanceTimersByTime(1000)
      expect(vi.getTimerCount()).toBe(0)
      expect(stream.output).not.toContain("\u001b[")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("command", () => {
  it("prints help and version with exit code 0", () => {
    const help = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain("Usage")
    const version = spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8" })
    expect(version.status).toBe(0)
    expect(version.stdout.trim()).toBe("dacota 1.0.0")
  })

  it("returns code 2 for invalid arguments", () => {
    const result = spawnSync(process.execPath, [bin, "1.1"], { encoding: "utf8" })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("X.Y.Z")
  })
})
