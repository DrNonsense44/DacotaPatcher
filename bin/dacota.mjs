#!/usr/bin/env node
// dacota - release a project version: one commit, one tag, GitHub Actions monitoring, and release verification.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

export const TOOL_VERSION = "1.0.0"

const EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  PREFLIGHT: 3,
  CHECKS: 4,
  PUSH: 5,
  GITHUB: 6,
  BUILD: 7,
  RELEASE: 8,
  INTERRUPTED: 130,
})

const PHASES = ["started", "version-written", "committed", "tagged", "pushed", "completed"]

const STAGES = [
  { id: "preflight", label: "Project checks", description: "Git, GitHub CLI, branch, version" },
  { id: "version", label: "Version bump", description: "package.json and package-lock.json" },
  { id: "checks", label: "Code checks", description: "npm run check per AGENTS.md" },
  { id: "commit", label: "Commit and tag", description: "release X.Y.Z and vX.Y.Z" },
  { id: "push", label: "Push", description: "main and tag, atomic" },
  { id: "queue", label: "GitHub Actions queue", description: "wait for the run for this tag and SHA" },
  { id: "build", label: "Build", description: "Windows, macOS, and release" },
  { id: "publish", label: "Publish assets", description: "release, latest.json, signatures" },
  { id: "notes", label: "Release notes", description: "release_notes.md to GitHub" },
  { id: "done", label: "Done", description: "release link" },
]

const HELP = `dacota ${TOOL_VERSION} - release a project version

Usage:
  dacota X.Y.Z [--dry-run]
  dacota --help
  dacota --version

What it does:
  1. Checks the version, git, GitHub CLI, authorization, and write access.
  2. Checks the repository, main branch, clean working tree, and origin/main sync.
  3. Updates the version only in package.json and package-lock.json.
  4. Runs npm run check.
  5. Creates a "release X.Y.Z" commit and the vX.Y.Z tag, then pushes them atomically.
  6. Waits for the GitHub Actions run for this tag and SHA and follows the build.
  7. Verifies that the release is published, latest.json is correct, and assets and signatures exist.
  8. Publishes release_notes.md from the project root as the release description, if nonempty.

Options:
  --dry-run   Check the project and show the plan only. No file changes, commits, tags, or pushes.
  --help      Show this help.
  --version   Show the dacota version.

Requirements:
  Node.js 20+, git, GitHub CLI (gh) authorized with gh auth login and allowed to push.
  Project checks: npm run check.
  Jujutsu workspaces are detected automatically; jj must be installed. No git switch is needed.

Exit codes:
  0 - success, 2 - invalid arguments, 3 - project checks, 4 - code checks,
  5 - push, 6 - GitHub/network/auth, 7 - build, 8 - asset publication,
  130 - stopped with Ctrl+C.

One-time installation for the current user (no administrator rights):
  cd <project directory>
  npm link
`

class DacotaError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number, next?: string, details?: string, showUsage?: boolean }} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = "DacotaError"
    this.code = options.code ?? EXIT.ERROR
    this.next = options.next
    this.details = options.details
    this.showUsage = options.showUsage ?? false
  }
}

function interruptError() {
  return new DacotaError("Stopped by user.", { code: EXIT.INTERRUPTED })
}

function isInterrupt(error) {
  return error instanceof DacotaError && error.code === EXIT.INTERRUPTED
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Removes ANSI escape sequences from child process output. */
export function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
}

/** Redacts token-like strings so they never reach the log. */
export function redact(text) {
  return String(text)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]")
    .replace(/(authorization:\s*)(\S+)/gi, "$1[redacted]")
}

function cleanOutput(text) {
  return redact(stripAnsi(text)).trim()
}

function tail(text, limit = 6000) {
  const value = String(text).trim()
  return value.length > limit ? `...${value.slice(-limit)}` : value
}

/** Formats a duration for the interface. */
export function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "-"
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
  const totalSeconds = Math.round(milliseconds / 1000)
  if (totalSeconds < 60) return `${(milliseconds / 1000).toFixed(1)} s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes} min ${String(seconds).padStart(2, "0")} s`
}

/** Formats a file size. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "-"
  const units = ["B", "KB", "MB", "GB"]
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`
}

/** Validates the exact X.Y.Z format and returns its segments. */
export function parseVersion(value) {
  if (typeof value !== "string") throw new DacotaError("Version must be a string in X.Y.Z format.", { code: EXIT.USAGE })
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value)
  if (!match) {
    throw new DacotaError("Version must be X.Y.Z, for example 1.1.2. No v prefix, spaces, or suffixes.", {
      code: EXIT.USAGE,
    })
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), text: value }
}

/** Compares two X.Y.Z versions by numeric segments. */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  return 0
}

/** Parses command-line arguments. */
export function parseArgs(argv) {
  if (argv.length === 0) {
    throw new DacotaError("Version is required. Example: dacota 1.1.2", { code: EXIT.USAGE, showUsage: true })
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { mode: "help" }
  if (argv.length === 1 && argv[0] === "--version") return { mode: "version" }
  if (argv.includes("--help") || argv.includes("-h")) {
    throw new DacotaError("--help cannot be combined with other arguments.", { code: EXIT.USAGE, showUsage: true })
  }
  let version
  let dryRun = false
  for (const argument of argv) {
    if (argument === "--dry-run") {
      if (dryRun) throw new DacotaError("--dry-run was specified twice.", { code: EXIT.USAGE, showUsage: true })
      dryRun = true
    } else if (argument.startsWith("-")) {
      throw new DacotaError(`Unknown option: ${argument}`, { code: EXIT.USAGE, showUsage: true })
    } else if (version === undefined) {
      version = argument
    } else {
      throw new DacotaError("Only one version can be specified.", { code: EXIT.USAGE, showUsage: true })
    }
  }
  if (version === undefined) throw new DacotaError("Version is required. Example: dacota 1.1.2", { code: EXIT.USAGE, showUsage: true })
  return { mode: "release", version: parseVersion(version).text, dryRun }
}

/** Parses a GitHub HTTPS or SSH URL and returns owner/repo. */
export function parseGitHubRemote(raw) {
  const value = String(raw).trim()
  let path
  try {
    if (/^git@github\.com:/i.test(value)) {
      path = value.slice(value.indexOf(":") + 1)
    } else {
      const url = new URL(value)
      if (url.protocol !== "https:" && url.protocol !== "ssh:") throw new Error("protocol")
      if (url.hostname.toLowerCase() !== "github.com") throw new Error("host")
      if (url.search || url.hash) throw new Error("query")
      // Passwords and tokens do not belong in URLs: gh or the credential manager handles auth.
      if (url.password || (url.protocol === "https:" && url.username && url.username !== "git")) throw new Error("credentials")
      path = url.pathname.replace(/^\/+/, "")
    }
    const match = /^([^/]+)\/([^/]+?)(?:\.git)?$/.exec(path)
    if (!match) throw new Error("path")
    const owner = match[1]
    const repo = match[2]
    const safe = /^[A-Za-z0-9_.-]+$/
    if (!safe.test(owner) || !safe.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") {
      throw new Error("name")
    }
    return { owner, repo, fullName: `${owner}/${repo}` }
  } catch {
    throw new DacotaError("origin is not a GitHub URL like https://github.com/owner/repo.git.", { code: EXIT.PREFLIGHT })
  }
}

function skipWhitespace(text, index) {
  let position = index
  while (position < text.length && /\s/.test(text[position])) position += 1
  return position
}

function readJsonString(text, index) {
  let position = index + 1
  let escaped = false
  while (position < text.length) {
    const character = text[position]
    if (escaped) {
      escaped = false
      position += 1
    } else if (character === "\\") {
      escaped = true
      position += 1
    } else if (character === '"') {
      return { value: JSON.parse(text.slice(index, position + 1)), end: position + 1 }
    } else {
      position += 1
    }
  }
  throw new DacotaError("Invalid JSON: unterminated string.", { code: EXIT.PREFLIGHT })
}

function skipJsonValue(text, index) {
  const start = skipWhitespace(text, index)
  const first = text[start]
  if (first === '"') return readJsonString(text, start).end
  if (first === "{" || first === "[") {
    let depth = 0
    let position = start
    while (position < text.length) {
      const character = text[position]
      if (character === '"') {
        position = readJsonString(text, position).end
        continue
      }
      if (character === "{" || character === "[") depth += 1
      if (character === "}" || character === "]") {
        depth -= 1
        if (depth === 0) return position + 1
      }
      position += 1
    }
    throw new DacotaError("Invalid JSON: unterminated object.", { code: EXIT.PREFLIGHT })
  }
  let position = start
  while (position < text.length && !/[,}\]]/.test(text[position])) position += 1
  return position
}

function findObjectProperty(text, braceIndex, key) {
  let position = skipWhitespace(text, braceIndex + 1)
  let found
  while (position < text.length) {
    position = skipWhitespace(text, position)
    if (text[position] === "}") break
    if (text[position] === ",") {
      position = skipWhitespace(text, position + 1)
      continue
    }
    if (text[position] !== '"') throw new DacotaError("Invalid JSON: expected a property name.", { code: EXIT.PREFLIGHT })
    const name = readJsonString(text, position)
    position = skipWhitespace(text, name.end)
    if (text[position] !== ":") throw new DacotaError("Invalid JSON: expected a colon.", { code: EXIT.PREFLIGHT })
    position = skipWhitespace(text, position + 1)
    const valueStart = position
    const valueEnd = skipJsonValue(text, position)
    if (name.value === key) {
      if (found) throw new DacotaError(`JSON has multiple properties named "${key}".`, { code: EXIT.PREFLIGHT })
      found = { valueStart, valueEnd }
    }
    position = skipWhitespace(text, valueEnd)
    if (text[position] === ",") {
      position += 1
      continue
    }
    if (text[position] === "}") break
    throw new DacotaError("Invalid JSON: expected a comma or closing brace.", { code: EXIT.PREFLIGHT })
  }
  if (!found) throw new DacotaError(`JSON has no property named "${key}".`, { code: EXIT.PREFLIGHT })
  return found
}

function findJsonPath(text, path) {
  let braceIndex = skipWhitespace(text, 0)
  if (text[braceIndex] !== "{") throw new DacotaError("Expected a JSON object.", { code: EXIT.PREFLIGHT })
  let found
  for (const key of path) {
    found = findObjectProperty(text, braceIndex, key)
    braceIndex = skipWhitespace(text, found.valueStart)
  }
  return found
}

/** Replaces a string value at a JSON path while preserving all other formatting. */
export function replaceJsonPath(text, path, expected, next) {
  const found = findJsonPath(text, path)
  if (text[found.valueStart] !== '"') throw new DacotaError(`Property "${path.join(".")}" is not a string.`, { code: EXIT.PREFLIGHT })
  const current = JSON.parse(text.slice(found.valueStart, found.valueEnd))
  if (current !== expected) {
    throw new DacotaError(`Expected version ${expected} in "${path.join(".")}", found ${String(current)}.`, {
      code: EXIT.PREFLIGHT,
      next: "Check package.json and package-lock.json; refusing to overwrite someone else's changes.",
    })
  }
  return `${text.slice(0, found.valueStart)}${JSON.stringify(next)}${text.slice(found.valueEnd)}`
}

function assertOnlyVersionChanged(before, after, path, next) {
  const expected = JSON.parse(JSON.stringify(before))
  let target = expected
  for (let index = 0; index < path.length - 1; index += 1) target = target[path[index]]
  target[path[path.length - 1]] = next
  if (JSON.stringify(expected) !== JSON.stringify(after)) {
    throw new DacotaError("The version change affected other JSON fields.", { code: EXIT.PREFLIGHT })
  }
}

/** Checks that a workflow runs on v* tags and publishes a release. */
export function parseReleaseWorkflow(text, fileName = "workflow.yml") {
  const exactTag = /^(?:v\*|"v\*"|'v\*')$/
  const lines = text.split(/\r?\n/)
  const indent = (line) => /^ */.exec(line)[0].length
  const empty = (line) => /^\s*(?:#.*)?$/.test(line)
  const block = (start) => {
    let end = start + 1
    while (end < lines.length && (empty(lines[end]) || indent(lines[end]) > indent(lines[start]))) end += 1
    return end
  }
  const on = lines.findIndex((line) => /^(?:on|'on'|"on") *: *(?:#.*)?$/.test(line))
  const onChildren = on < 0 ? [] : lines.slice(on + 1, block(on)).filter((line) => !empty(line))
  const eventIndent = Math.min(...onChildren.map(indent))
  const push = onChildren.find((line) => indent(line) === eventIndent && /^ +(?:push|'push'|"push") *: *(?:#.*)?$/.test(line))
  const pushIndex = push === undefined ? -1 : lines.indexOf(push, on + 1)
  const pushEnd = pushIndex < 0 ? 0 : block(pushIndex)
  const filters = pushIndex < 0 ? [] : lines.slice(pushIndex + 1, pushEnd)
  const filterIndent = Math.min(...filters.filter((line) => !empty(line)).map(indent))
  const tagTrigger = filters.some((line, index) => {
    const filter = /^( *)(?:tags|'tags'|"tags") *: *(.*)$/.exec(line)
    if (!filter || filter[1].length !== filterIndent) return false
    const value = filter[2].replace(/(?:^|[ \t]+)#.*$/, "").trim()
    if (value.startsWith("[") && value.endsWith("]")) {
      return value.slice(1, -1).split(/,(?=(?:[^"']|"[^"]*"|'[^']*')*$)/).some((item) => exactTag.test(item.trim()))
    }
    if (value !== "") return false
    for (let next = index + 1; next < filters.length; next += 1) {
      if (empty(filters[next])) continue
      const item = /^( *)- +(.+)$/.exec(filters[next])
      if (!item || item[1].length < filter[1].length) break
      if (exactTag.test(item[2].replace(/[ \t]+#.*$/, "").trim())) return true
    }
    return false
  })
  const releaseJob = /^\s{2}release\s*:/m.test(text) && /contents\s*:\s*write/.test(text)
  if (!tagTrigger || !releaseJob) return null
  const nameMatch = /^\s*name\s*:\s*(.+?)\s*$/m.exec(text)
  const bundles = new Set()
  for (const match of text.matchAll(/--bundles\s+["']?([A-Za-z0-9_,.-]+)/g)) {
    for (const bundle of match[1].split(",")) if (bundle) bundles.add(bundle)
  }
  return {
    name: nameMatch ? nameMatch[1].replace(/^["']|["']$/g, "") : fileName,
    fileName,
    path: `.github/workflows/${fileName}`,
    bundles,
    hasManifest: /latest\.json/.test(text) || /desktopRelease\.ts\s+stage/.test(text),
    hasMacArchive: /\.app\.tar\.gz/.test(text),
  }
}

export function discoverWorkflow(root) {
  const directory = join(root, ".github", "workflows")
  if (!existsSync(directory)) {
    throw new DacotaError("Cannot find .github/workflows. There is nowhere to look for the build.", { code: EXIT.PREFLIGHT })
  }
  const workflows = readdirSync(directory)
    .filter((file) => /\.ya?ml$/i.test(file))
    .map((file) => parseReleaseWorkflow(readFileSync(join(directory, file), "utf8"), file))
    .filter(Boolean)
  if (workflows.length === 0) {
    throw new DacotaError("No workflow found that runs on v* tags and publishes a release.", { code: EXIT.PREFLIGHT })
  }
  if (workflows.length > 1) {
    throw new DacotaError(`Multiple release workflows found: ${workflows.map((item) => item.path).join(", ")}.`, {
      code: EXIT.PREFLIGHT,
      next: "Keep one workflow or update dacota to select the right one explicitly.",
    })
  }
  const workflow = workflows[0]
  if (workflow.bundles.size === 0) {
    throw new DacotaError(`No --bundles arguments were found in ${workflow.path}.`, { code: EXIT.PREFLIGHT })
  }
  return workflow
}

function previousAssetName(previous, version, previousVersion, suffix) {
  if (!previous?.release?.assets) return undefined
  const candidates = previous.release.assets
    .map((asset) => asset.name)
    .filter((name) => name.endsWith(suffix) && !name.endsWith(`${suffix}.sig`))
  if (candidates.length !== 1) return undefined
  const sourceVersion = previous.manifest?.version ?? (String(previous.release.tag_name ?? "").replace(/^v/, "") || previousVersion)
  return candidates[0].split(sourceVersion || previousVersion).join(version)
}

function previousManifestHasDarwin(previous) {
  return Boolean(previous?.manifest?.platforms && Object.keys(previous.manifest.platforms).some((key) => key.startsWith("darwin")))
}

/** Builds the list of required assets from the workflow and the previous release. */
export function createReleasePlan({ workflow, previous, productName, version, previousVersion }) {
  const kinds = []
  if (workflow.bundles.has("nsis")) kinds.push("nsis")
  if (workflow.bundles.has("msi")) kinds.push("msi")
  if (workflow.bundles.has("dmg")) kinds.push("dmg")
  if (workflow.hasManifest) kinds.push("manifest")
  const macArchive =
    workflow.hasMacArchive &&
    (previousManifestHasDarwin(previous) || Boolean(previousAssetName(previous, version, previousVersion, ".app.tar.gz")))
  if (macArchive) kinds.push("macarchive")
  if (kinds.length === 0) {
    throw new DacotaError(`Workflow ${workflow.path} does not contain the expected installers.`, { code: EXIT.PREFLIGHT })
  }
  const product = productName || "app"
  const names = {
    nsis: previousAssetName(previous, version, previousVersion, "-setup.exe") ?? `${product}_${version}_x64-setup.exe`,
    msi: previousAssetName(previous, version, previousVersion, ".msi") ?? `${product}_${version}_x64_en-US.msi`,
    dmg: previousAssetName(previous, version, previousVersion, ".dmg") ?? `${product}_${version}_universal.dmg`,
    macarchive: previousAssetName(previous, version, previousVersion, ".app.tar.gz") ?? `${product}_${version}_universal.app.tar.gz`,
    manifest: "latest.json",
  }
  return {
    kinds,
    optionalKinds: workflow.hasMacArchive && !macArchive ? ["macarchive"] : [],
    names,
    macArchivePossible: workflow.hasMacArchive,
  }
}

export function assetKind(name) {
  if (name === "latest.json") return "manifest"
  if (name.endsWith("-setup.exe")) return "nsis"
  if (name.endsWith(".msi")) return "msi"
  if (name.endsWith(".dmg")) return "dmg"
  if (name.endsWith(".app.tar.gz")) return "macarchive"
  return "other"
}

/** Validates a release asset name: no paths, hidden segments, or control characters. */
export function isSafeAssetName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
}

function signatureLooksValid(signature, version) {
  if (typeof signature !== "string" || signature.length > 20000 || signature.trim() === "") return false
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(signature)) return false
  const decoded = Buffer.from(signature, "base64").toString("utf8")
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return decoded.includes("trusted comment:") && new RegExp(`(?:^|[\\t\\s])version:${escaped}(?:$|[\\t\\s])`).test(decoded)
}

function manifestUrlAsset(url, repo, tag) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.username || parsed.password) return null
    if (parsed.search || parsed.hash) return null
    const parts = parsed.pathname.split("/").filter(Boolean)
    if (parts.length !== 6) return null
    if (parts[0].toLowerCase() !== repo.split("/")[0].toLowerCase()) return null
    if (parts[1].toLowerCase() !== repo.split("/")[1].toLowerCase()) return null
    if (parts[2] !== "releases" || parts[3] !== "download" || parts[4] !== tag) return null
    const name = decodeURIComponent(parts[5])
    return isSafeAssetName(name) ? name : null
  } catch {
    return null
  }
}

function plannedRows(plan, version) {
  const rows = []
  const add = (name, kind, signature = false) => rows.push({ name, kind, signature, size: 0, ready: false })
  if (plan.kinds.includes("nsis")) {
    add(plan.names.nsis, "nsis")
    add(`${plan.names.nsis}.sig`, "nsis", true)
  }
  if (plan.kinds.includes("msi")) {
    add(plan.names.msi, "msi")
    add(`${plan.names.msi}.sig`, "msi", true)
  }
  if (plan.kinds.includes("dmg")) add(plan.names.dmg, "dmg")
  if (plan.kinds.includes("macarchive")) {
    add(plan.names.macarchive, "macarchive")
    add(`${plan.names.macarchive}.sig`, "macarchive", true)
  }
  if (plan.kinds.includes("manifest")) add("latest.json", "manifest")
  for (const row of rows) row.name = row.name.split("X.Y.Z").join(version)
  return rows
}

/**
 * Validates the published release and manifest. Returns table rows and a list of issues.
 * Missing files are marked transient: the API may not have caught up yet.
 */
export function validateRelease({ release, manifest, repo, version, tag, plan }) {
  const issues = []
  // The current latest.json, not the previous release, decides whether a macOS updater exists.
  const expectedKinds = new Set(plan.kinds.filter((kind) => kind !== "macarchive"))
  const rows = []
  const rowByName = new Map()
  const assets = new Map()
  for (const asset of release.assets ?? []) {
    if (typeof asset?.name !== "string" || !isSafeAssetName(asset.name)) {
      issues.push({ message: `Invalid release asset name: ${String(asset?.name)}`, fatal: true })
      continue
    }
    if (assets.has(asset.name)) issues.push({ message: `File ${asset.name} is listed in the release twice.`, fatal: true })
    assets.set(asset.name, asset)
  }
  const ensureRow = (name, kind, signature) => {
    let row = rowByName.get(name)
    if (!row) {
      row = { name, kind, signature, size: 0, ready: false }
      rows.push(row)
      rowByName.set(name, row)
    }
    return row
  }
  const ensureAsset = (name, kind, signature = false) => {
    const row = ensureRow(name, kind, signature)
    const asset = assets.get(name)
    if (!asset) {
      issues.push({ message: `Release is missing file ${name}.`, transient: true })
    } else {
      row.size = Number(asset.size) || 0
      row.ready = asset.state === "uploaded" && row.size > 0
      if (!row.ready) issues.push({ message: `File ${name} is not uploaded yet (state: ${String(asset.state)}).`, transient: true })
    }
    if (signature && !name.endsWith(".sig")) {
      const signatureName = `${name}.sig`
      const signatureRow = ensureRow(signatureName, kind, true)
      const sig = assets.get(signatureName)
      if (!sig) {
        issues.push({ message: `Release is missing signature ${signatureName}.`, transient: true })
      } else if (sig.state !== "uploaded" || Number(sig.size) <= 0) {
        issues.push({ message: `Signature ${signatureName} is not uploaded yet.`, transient: true })
      } else {
        signatureRow.size = Number(sig.size)
        signatureRow.ready = true
      }
    }
  }

  if (!manifest || typeof manifest !== "object") issues.push({ message: "latest.json could not be read.", fatal: true })
  else {
    if (manifest.version !== version) {
      issues.push({ message: `latest.json version is ${String(manifest.version)}, expected ${version}.`, fatal: true })
    }
    const platforms = manifest.platforms
    if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
      issues.push({ message: "latest.json has no platforms object.", fatal: true })
    } else {
      const keys = Object.keys(platforms)
      if (plan.kinds.includes("nsis") && !keys.includes("windows-x86_64-nsis")) {
        issues.push({ message: "latest.json has no windows-x86_64-nsis.", fatal: true })
      }
      if (plan.kinds.includes("msi") && !keys.includes("windows-x86_64-msi")) {
        issues.push({ message: "latest.json has no windows-x86_64-msi.", fatal: true })
      }
      for (const [platform, entry] of Object.entries(platforms)) {
        if (!entry || typeof entry !== "object") {
          issues.push({ message: `Entry ${platform} in latest.json is invalid.`, fatal: true })
          continue
        }
        const name = manifestUrlAsset(entry.url, repo, tag)
        if (!name) {
          issues.push({ message: `latest.json has an invalid URL for ${platform}.`, fatal: true })
          continue
        }
        if (!signatureLooksValid(entry.signature, version)) {
          issues.push({ message: `Signature for ${platform} in latest.json does not match version ${version}.`, fatal: true })
        }
        const kind = assetKind(name)
        if (!["nsis", "msi", "macarchive"].includes(kind)) {
          issues.push({ message: `latest.json references an unexpected file ${name}.`, fatal: true })
          continue
        }
        ensureAsset(name, kind, true)
        if (kind === "macarchive") expectedKinds.add("macarchive")
        if (kind === "dmg") ensureAsset(name, kind)
      }
    }
  }

  for (const kind of expectedKinds) {
    if (kind === "manifest") continue
    const candidates = [...assets.values()].filter((asset) => assetKind(asset.name) === kind)
    if (candidates.length === 0) {
      const name = plan.names[kind]
      issues.push({ message: `Release is missing required file ${name}.`, transient: true })
      ensureAsset(name, kind, kind !== "dmg")
    } else if (candidates.length > 1) {
      issues.push({
        message: `Release has multiple files of type ${kind}: ${candidates.map((asset) => asset.name).join(", ")}.`,
        fatal: true,
      })
    } else {
      ensureAsset(candidates[0].name, kind, kind === "nsis" || kind === "msi" || kind === "macarchive")
    }
  }
  ensureAsset("latest.json", "manifest")

  const deduped = new Map()
  for (const row of rows) {
    if (row.kind === "macarchive" && !expectedKinds.has("macarchive") && !row.ready) continue
    deduped.set(row.name, row)
  }
  const order = { nsis: 1, msi: 2, dmg: 3, macarchive: 4, manifest: 5, other: 6 }
  const resultRows = [...deduped.values()].sort((left, right) => {
    const kind = (order[left.kind] ?? 9) - (order[right.kind] ?? 9)
    if (kind !== 0) return kind
    const leftSignature = left.name.endsWith(".sig")
    const rightSignature = right.name.endsWith(".sig")
    if (leftSignature !== rightSignature) return leftSignature ? 1 : -1
    return left.name.localeCompare(right.name)
  })
  const uniqueIssues = [...new Map(issues.map((issue) => [issue.message, issue])).values()]
  return {
    ok: uniqueIssues.length === 0,
    fatal: uniqueIssues.some((issue) => issue.fatal),
    issues: uniqueIssues,
    rows: resultRows,
  }
}

function sleepWithin(milliseconds, deadline, signal) {
  return abortableSleep(Math.max(0, Math.min(milliseconds, deadline - Date.now())), signal)
}

function abortableSleep(milliseconds, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(interruptError())
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort)
      resolvePromise()
    }, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(interruptError())
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** Poll delay: starts at 5 s and grows to 30 s. */
export function nextPollDelay(attempt, base = 5000, maximum = 30000) {
  return Math.min(maximum, Math.round(base * 1.6 ** Math.max(0, attempt)))
}

function appendTail(chunks, state, buffer, limit) {
  chunks.push(buffer)
  state.size += buffer.length
  while (state.size > limit && chunks.length > 1) {
    const removed = chunks.shift()
    state.size -= removed.length
    state.trimmed = true
  }
  if (state.size > limit && chunks.length === 1) {
    const only = chunks[0]
    chunks[0] = only.subarray(only.length - limit)
    state.size = limit
    state.trimmed = true
  }
}

async function terminateTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === "win32" && child.pid) {
    await new Promise((resolvePromise) => {
      let settled = false
      let timer
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise()
      }
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" })
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // The process has already exited.
        }
        done()
      }, 5000)
      killer.once("close", done)
      killer.once("error", () => {
        try {
          child.kill()
        } catch {
          // The process has already exited.
        }
        done()
      })
    })
    return
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // The process has already exited.
  }
}

/**
 * Runs a process with an argument array, no shell, and output/time limits.
 * @returns {Promise<{code:number,stdout:string,stderr:string,timedOut?:boolean,aborted?:boolean,error?:Error}>}
 */
export function runCommand(command, args, options = {}) {
  const { cwd, env = {}, timeoutMs = 120000, maxBuffer = 2 * 1024 * 1024, signal, input } = options
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: "", stderr: "", error })
      return
    }
    const out = { chunks: [], size: 0, trimmed: false }
    if (input !== undefined) {
      // A child that exits early may close stdin before consuming the payload.
      child.stdin.on("error", () => {})
      child.stdin.end(input)
    }
    const err = { chunks: [], size: 0, trimmed: false }
    let finished = false
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
    }
    const finish = (result) => {
      if (finished) return
      finished = true
      cleanup()
      resolvePromise({
        ...result,
        stdout: Buffer.concat(out.chunks).toString("utf8"),
        stderr: Buffer.concat(err.chunks).toString("utf8"),
      })
    }
    const onAbort = () => {
      void terminateTree(child).finally(() => finish({ code: EXIT.INTERRUPTED, stdout: "", stderr: "", aborted: true }))
    }
    child.stdout.on("data", (buffer) => appendTail(out.chunks, out, buffer, maxBuffer))
    child.stderr.on("data", (buffer) => appendTail(err.chunks, err, buffer, maxBuffer))
    child.once("error", (error) => finish({ code: -1, stdout: "", stderr: "", error }))
    child.once("close", (code, signalName) => finish({ code: code ?? -1, stdout: "", stderr: "", signal: signalName }))
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
    timer = setTimeout(() => {
      void terminateTree(child).finally(() => finish({ code: 124, stdout: "", stderr: "", timedOut: true }))
    }, timeoutMs)
  })
}

function commandFailure(result) {
  const text = cleanOutput(result.stderr || result.stdout)
  return text ? tail(text, 2000) : result.error ? cleanOutput(result.error.message) : "command failed"
}

function makeGit(root, signal, gitDir) {
  return async (args, options = {}) => {
    const result = await runCommand("git", gitDir ? ["--git-dir", gitDir, ...args] : args, {
      cwd: root,
      env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
      timeoutMs: options.timeoutMs ?? 120000,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    })
    if (result.aborted) throw interruptError()
    if (result.timedOut) throw new DacotaError(`git ${args[0]} did not respond in time.`, { code: EXIT.PREFLIGHT })
    if (result.code !== 0 && !options.allowFailure) {
      throw new DacotaError(`git ${args[0]} failed: ${commandFailure(result)}`, {
        code: options.code ?? EXIT.PREFLIGHT,
        details: commandFailure(result),
      })
    }
    return result
  }
}

async function runJj(root, args, signal) {
  const result = await runCommand("jj", ["--no-pager", "--color", "never", ...args], { cwd: root, signal, timeoutMs: 120000 })
  if (result.aborted) throw interruptError()
  if (result.code !== 0 || result.timedOut) {
    throw new DacotaError(`jj ${args[0]} failed: ${commandFailure(result)}`, { code: EXIT.PREFLIGHT })
  }
  return result.stdout.trim()
}

/** Detect colocated and standalone Jujutsu workspaces, falling back to ordinary Git. */
export async function discoverRepository(cwd, signal) {
  const gitRoot = await runCommand("git", ["rev-parse", "--show-toplevel"], { cwd, signal, timeoutMs: 15000 })
  if (gitRoot.code === 0 && !existsSync(join(gitRoot.stdout.trim(), ".jj"))) {
    return { root: gitRoot.stdout.trim(), vcs: "git" }
  }
  const jjRoot = await runCommand("jj", ["root"], { cwd, signal, timeoutMs: 15000 })
  if (jjRoot.code !== 0) {
    throw new DacotaError("Could not open the repository. For a Jujutsu workspace, install jj and run jj status.", { code: EXIT.PREFLIGHT })
  }
  const root = jjRoot.stdout.trim()
  const gitDir = await runJj(root, ["git", "root", "--ignore-working-copy"], signal)
  return { root, vcs: "jj", gitDir }
}

async function jjWorkingCopy(context, signal) {
  const commit = JSON.parse(await runJj(context.root, ["log", "--no-graph", "-r", "@", "-T", "json(self)"], signal))
  const conflict = await runJj(context.root, ["log", "--no-graph", "-r", "@", "-T", "conflict"], signal)
  if (conflict !== "false" || commit.parents.length !== 1) {
    throw new DacotaError("The jj working copy must have one parent and no conflicts before releasing.", { code: EXIT.PREFLIGHT })
  }
  return commit
}

export async function repositoryHead(context, signal, hint) {
  if (context.vcs !== "jj") return (await makeGit(context.root, signal)(["rev-parse", "HEAD"])).stdout.trim()
  const commit = await jjWorkingCopy(context, signal)
  // An ordinary unnamed @ is the editable child, not a new published version.
  if (commit.commit_id === hint) return hint
  return commit.description === "" ? commit.parents[0] : commit.commit_id
}

async function repositoryChanges(context, signal, baseSha) {
  if (context.vcs !== "jj") {
    return parseStatus((await makeGit(context.root, signal)(["status", "--porcelain=v1", "--untracked-files=all"])).stdout)
  }
  const paths = await runJj(context.root, ["diff", "--from", baseSha, "--to", "@", "--name-only"], signal)
  return paths.split(/\r?\n/).filter(Boolean).map((path) => ({ code: " M", path: path.replace(/\\/g, "/") }))
}

async function checkJjBookmark(context, baseSha, releaseSha, signal) {
  const revset = `bookmarks(${JSON.stringify(`exact:${context.branch}`)})`
  const targets = (await runJj(context.root, ["log", "--no-graph", "-r", revset, "-T", 'commit_id ++ "\\n"'], signal)).split(/\r?\n/).filter(Boolean)
  if (targets.length > 1) throw new DacotaError(`Bookmark ${context.branch} is conflicted. Resolve it before releasing.`, { code: EXIT.PREFLIGHT })
  if (targets.length === 1 && targets[0] !== releaseSha) {
    const ancestor = await makeGit(context.root, signal, context.gitDir)(["merge-base", "--is-ancestor", targets[0], baseSha], { allowFailure: true })
    if (ancestor.code !== 0) throw new DacotaError(`Bookmark ${context.branch} has unrelated or unpushed commits. Push or resolve them before releasing.`, { code: EXIT.PREFLIGHT })
  }
}

export async function prepareJjWorkingCopy(context, signal) {
  if (context.vcs !== "jj") return
  const commit = await jjWorkingCopy(context, signal)
  if (commit.commit_id === context.baseSha) {
    await runJj(context.root, ["new", context.baseSha], signal)
  } else if (commit.parents[0] !== context.baseSha || commit.description !== "") {
    throw new DacotaError("The jj working copy changed before the release started.", { code: EXIT.PREFLIGHT })
  }
}

function ghError(result) {
  const text = cleanOutput(result.stderr || result.stdout)
  const status = /\(HTTP (\d{3})\)/.exec(text)?.[1]
  const rateLimit = /rate limit/i.test(text)
  const auth = status === "401" || result.code === 4
  return { text, status: status ? Number(status) : undefined, rateLimit, auth }
}

async function ghJson(path, { signal, allow404 = false, maxBuffer = 4 * 1024 * 1024, body } = {}) {
  let lastError
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await abortableSleep(nextPollDelay(attempt - 1, 1000, 8000), signal)
    const args = ["api", path]
    if (body !== undefined) args.push("--method", "PATCH", "--input", "-")
    const result = await runCommand("gh", args, {
      timeoutMs: 60000, maxBuffer, signal, env: { GH_HOST: "github.com" },
      input: body === undefined ? undefined : JSON.stringify(body),
    })
    if (result.aborted) throw interruptError()
    if (result.timedOut) {
      lastError = new DacotaError("GitHub CLI did not respond in time.", { code: EXIT.GITHUB })
      continue
    }
    if (result.code === 0) {
      try {
        return JSON.parse(result.stdout)
      } catch {
        throw new DacotaError("GitHub API did not return JSON.", { code: EXIT.GITHUB, details: tail(cleanOutput(result.stdout), 1000) })
      }
    }
    const error = ghError(result)
    if (error.status === 404 && allow404) return null
    if (error.auth) {
      throw new DacotaError("gh authorization expired or is not configured.", {
        code: EXIT.GITHUB,
        next: "Run gh auth login and retry. Tokens are never written to the log.",
      })
    }
    if (error.rateLimit) {
      const wait = await rateLimitWait(signal)
      lastError = new DacotaError("GitHub API rate limit reached.", { code: EXIT.GITHUB })
      await abortableSleep(wait, signal)
      continue
    }
    if (error.status && error.status >= 400 && error.status < 500) {
      throw new DacotaError(`GitHub API responded ${error.status}: ${error.text}`, { code: EXIT.GITHUB })
    }
    lastError = new DacotaError(`GitHub API is unavailable: ${error.text || "network error"}`, { code: EXIT.GITHUB })
  }
  throw lastError ?? new DacotaError("GitHub API is unavailable.", { code: EXIT.GITHUB })
}

async function rateLimitWait(signal) {
  // A direct request avoids recursion when the rate limit is hit again.
  const result = await runCommand("gh", ["api", "rate_limit"], {
    timeoutMs: 30000,
    maxBuffer: 1024 * 1024,
    signal,
    env: { GH_HOST: "github.com" },
  })
  if (result.aborted) throw interruptError()
  if (result.code === 0) {
    try {
      const reset = Number(JSON.parse(result.stdout)?.resources?.core?.reset) * 1000
      if (Number.isFinite(reset) && reset > Date.now()) return Math.min(15 * 60 * 1000, reset - Date.now() + 2000)
    } catch {
      // Fall back to a safe pause below.
    }
  }
  return 60000
}

async function ghRawAsset(repo, assetId, signal) {
  const result = await runCommand("gh", ["api", "-H", "Accept: application/octet-stream", `repos/${repo}/releases/assets/${assetId}`], {
    timeoutMs: 60000,
    maxBuffer: 2 * 1024 * 1024,
    signal,
    env: { GH_HOST: "github.com" },
  })
  if (result.aborted) throw interruptError()
  if (result.code !== 0)
    throw new DacotaError("Could not read latest.json from the release.", { code: EXIT.GITHUB, details: commandFailure(result) })
  return result.stdout
}

function stateFilePath(root) {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch {
    // git already validated the directory; use the original path if realpath fails.
  }
  const key = createHash("sha256")
    .update(process.platform === "win32" ? realRoot.toLowerCase() : realRoot)
    .digest("hex")
    .slice(0, 16)
  return join(base, "dacota", `${key}.json`)
}

/** Snapshot notes once per release, including when no notes were supplied. */
export function readReleaseNotes(root, resumeState) {
  if (resumeState) {
    const saved = resumeState.releaseNotes ?? null
    if (saved !== null && (typeof saved !== "string" || Buffer.byteLength(saved, "utf8") > 100 * 1024)) {
      throw new DacotaError("Invalid release notes in dacota state.", { code: EXIT.PREFLIGHT })
    }
    return saved
  }
  let text
  try {
    text = readFileSync(join(root, "release_notes.md"), "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw new DacotaError(`Could not read release_notes.md: ${errorMessage(error)}`, { code: EXIT.PREFLIGHT })
  }
  if (Buffer.byteLength(text, "utf8") > 100 * 1024) {
    throw new DacotaError("release_notes.md must be at most 100 KiB.", { code: EXIT.PREFLIGHT })
  }
  return text.replace(/^\uFEFF/, "").trim() || null
}

/** Update only the description after the workflow finishes creating the release. */
export async function publishReleaseNotes(context, published, signal, api = ghJson) {
  const notes = context.state.releaseNotes
  if (!notes || context.state.notesPublished) return false
  const release = published.release
  if (!Number.isSafeInteger(release.id) || release.id <= 0 || release.tag_name !== context.tag) {
    throw new DacotaError("Cannot publish notes: release identity is invalid.", { code: EXIT.RELEASE })
  }
  if (release.body !== notes) {
    const updated = await api(`repos/${context.repo}/releases/${release.id}`, { signal, body: { body: notes } })
    if (updated.id !== release.id || updated.tag_name !== context.tag || updated.body !== notes) {
      throw new DacotaError("GitHub did not confirm the release notes. Retry the same dacota version.", { code: EXIT.RELEASE })
    }
  }
  context.state = { ...context.state, notesPublished: true }
  writeState(context.statePath, context.state)
  published.release = { ...release, body: notes }
  return true
}

/** Clear only published text, once per release; preserve notes written during the build. */
export function clearPublishedNotes(context) {
  if (!context.state.notesPublished || context.state.notesCleanupDone || !context.state.releaseNotes) return null
  const path = join(context.root, "release_notes.md")
  let message
  try {
    let text
    try {
      text = readFileSync(path, "utf8")
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    if (text === undefined) {
      message = "release_notes.md is already absent."
    } else if (text.replace(/^\uFEFF/, "").trim() !== context.state.releaseNotes) {
      message = "Kept release_notes.md: its contents changed after the release started."
    } else {
      writeFileSync(path, "", "utf8")
      message = "Cleared release_notes.md; ready for the next release."
    }
  } catch (error) {
    return `Release notes are published, but release_notes.md could not be cleared: ${errorMessage(error)}`
  }
  context.state = { ...context.state, notesCleanupDone: true }
  writeState(context.statePath, context.state)
  return message
}

function readState(path) {
  if (!existsSync(path)) return null
  try {
    const state = JSON.parse(readFileSync(path, "utf8"))
    if (!state || state.schema !== 1 || state.tool !== "dacota") {
      throw new DacotaError(`dacota state file has an unknown format: ${path}`, { code: EXIT.PREFLIGHT })
    }
    return state
  } catch (error) {
    if (error instanceof DacotaError) throw error
    throw new DacotaError(`Could not read dacota state: ${path}`, {
      code: EXIT.PREFLIGHT,
      next: "Check the state file; remove it manually only if you are sure the release has not started.",
    })
  }
}

function writeState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const payload = `${JSON.stringify({ ...state, schema: 1, tool: "dacota", updatedAt: new Date().toISOString() }, null, 2)}\n`
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, payload, { mode: 0o600 })
    try {
      renameSync(temporary, path)
    } catch {
      writeFileSync(path, payload, { mode: 0o600 })
      rmSync(temporary, { force: true })
    }
  } catch (error) {
    throw new DacotaError(`Could not save dacota state: ${errorMessage(error)}`, {
      code: EXIT.ERROR,
      next: `Check permissions for ${dirname(path)} and free disk space, then retry.`,
    })
  }
}

function removeState(path) {
  rmSync(path, { force: true })
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function acquireLock(root) {
  const path = `${stateFilePath(root)}.lock`
  mkdirSync(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), {
        flag: "wx",
        mode: 0o600,
      })
      return path
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw new DacotaError(`Could not create dacota lock: ${errorMessage(error)}`, { code: EXIT.ERROR })
      }
      let owner
      try {
        owner = JSON.parse(readFileSync(path, "utf8"))
      } catch {
        owner = null
      }
      if (owner && processAlive(Number(owner.pid))) {
        throw new DacotaError(`Another dacota is already running (pid ${owner.pid}).`, {
          code: EXIT.PREFLIGHT,
          next: "Wait for the other run to finish or stop it; do not run two releases at once.",
        })
      }
      rmSync(path, { force: true })
    }
  }
  throw new DacotaError(`Could not acquire dacota lock: ${path}`, { code: EXIT.ERROR })
}

function releaseLock(path) {
  if (!path) return
  try {
    const owner = JSON.parse(readFileSync(path, "utf8"))
    if (Number(owner.pid) === process.pid) rmSync(path, { force: true })
  } catch {
    // Leave someone else's or already removed lock alone.
  }
}

function phaseIndex(phase) {
  const index = PHASES.indexOf(phase)
  return index < 0 ? -1 : index
}

function reached(state, phase) {
  return phaseIndex(state.phase) >= phaseIndex(phase)
}

async function remoteRef(git, kind, name) {
  const result = await git(["ls-remote", `--${kind}`, "origin", `refs/${kind}/${name}`])
  const refs = result.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
  if (refs.length === 0) return null
  const peeled = refs.find(([, ref]) => ref.endsWith("^{}"))
  return (peeled ?? refs[0])[0]
}

async function releaseByTag(repo, tag, signal, allow404 = true) {
  return ghJson(`repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { signal, allow404 })
}

async function latestRelease(repo, signal) {
  return ghJson(`repos/${repo}/releases/latest`, { signal, allow404: true })
}

async function readManifestFromRelease(repo, release, signal) {
  const asset = release?.assets?.find((item) => item.name === "latest.json")
  if (!asset || !Number.isSafeInteger(asset.id) || asset.state !== "uploaded") return null
  if (Number(asset.size) <= 0 || Number(asset.size) > 2 * 1024 * 1024) return null
  const text = await ghRawAsset(repo, asset.id, signal)
  try {
    return JSON.parse(text)
  } catch {
    throw new DacotaError("latest.json in the release is invalid.", { code: EXIT.RELEASE })
  }
}

async function fetchPreviousRelease(repo, signal) {
  const release = await latestRelease(repo, signal)
  if (!release) return null
  const manifest = await readManifestFromRelease(repo, release, signal)
  return { release, manifest }
}

function parseDacotaConfig(pkg) {
  const config = pkg.dacota
  if (config === undefined) return {}
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new DacotaError("The dacota field in package.json must be an object.", { code: EXIT.PREFLIGHT })
  }
  const result = {}
  if (config.repository !== undefined) {
    if (typeof config.repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)) {
      throw new DacotaError("dacota.repository must be owner/repo.", { code: EXIT.PREFLIGHT })
    }
    result.repository = config.repository
  }
  if (config.branch !== undefined) {
    if (typeof config.branch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(config.branch) || config.branch.includes("..")) {
      throw new DacotaError("dacota.branch contains an invalid branch name.", { code: EXIT.PREFLIGHT })
    }
    result.branch = config.branch
  }
  return result
}

function readJsonFile(path, label) {
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    throw new DacotaError(`Cannot find ${label}: ${path}`, { code: EXIT.PREFLIGHT })
  }
  try {
    return { text, value: JSON.parse(text) }
  } catch {
    throw new DacotaError(`${label} contains invalid JSON.`, { code: EXIT.PREFLIGHT })
  }
}

function lockVersions(lock) {
  return {
    top: lock?.version,
    root: lock?.packages?.[""]?.version,
  }
}

function checkVersionConsistency(version, lock) {
  const versions = lockVersions(lock)
  if (versions.top !== version || versions.root !== version) {
    throw new DacotaError("package.json and package-lock.json versions differ.", {
      code: EXIT.PREFLIGHT,
      next: 'Make version, packages[""].version, and package.json match, then commit it.',
    })
  }
}

function replaceLockVersion(text, previous, version) {
  return replaceJsonPath(replaceJsonPath(text, ["version"], previous, version), ["packages", "", "version"], previous, version)
}

async function verifyVersionFiles(git, baseSha, revision, version) {
  const [basePackage, baseLock, pkg, lock] = await Promise.all([
    git(["show", `${baseSha}:package.json`]),
    git(["show", `${baseSha}:package-lock.json`]),
    git(["show", `${revision}:package.json`]),
    git(["show", `${revision}:package-lock.json`]),
  ])
  const previous = JSON.parse(basePackage.stdout).version
  const expectedPackage = replaceJsonPath(basePackage.stdout, ["version"], previous, version)
  const expectedLock = replaceLockVersion(baseLock.stdout, previous, version)
  const summary = revision ? ["diff", "--summary", baseSha, revision] : ["diff", "--cached", "--summary", baseSha]
  if (pkg.stdout !== expectedPackage || lock.stdout !== expectedLock || (await git(summary)).stdout.trim()) {
    throw new DacotaError("Release files must change only the version fields in package.json and package-lock.json.", {
      code: EXIT.PREFLIGHT,
    })
  }
}

async function verifyReleaseCommit({ git, releaseSha, baseSha, version }) {
  if (!/^[0-9a-f]{40}$/i.test(releaseSha))
    throw new DacotaError("dacota state has an invalid release commit SHA.", { code: EXIT.PREFLIGHT })
  const type = await git(["cat-file", "-t", releaseSha], { allowFailure: true })
  if (type.code !== 0 || type.stdout.trim() !== "commit") {
    throw new DacotaError(`Release commit ${releaseSha} was not found.`, { code: EXIT.PREFLIGHT })
  }
  const subject = (await git(["log", "-1", "--format=%s", releaseSha])).stdout.trim()
  if (subject !== `release ${version}`) {
    throw new DacotaError(`Commit ${releaseSha} does not look like a release commit: "${subject}".`, { code: EXIT.PREFLIGHT })
  }
  const parents = (await git(["rev-list", "--parents", "-n", "1", releaseSha])).stdout.trim().split(/\s+/)
  if (parents.length !== 2 || parents[1] !== baseSha) {
    throw new DacotaError("Release commit has an unexpected parent.", { code: EXIT.PREFLIGHT })
  }
  const files = (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", releaseSha])).stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort()
  if (files.length !== 2 || files[0] !== "package-lock.json" || files[1] !== "package.json") {
    throw new DacotaError("Release commit changes more than the version.", {
      code: EXIT.PREFLIGHT,
      details: files.join("\n"),
    })
  }
  await verifyVersionFiles(git, baseSha, releaseSha, version)
}

function parseStatus(text) {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => ({ code: line.slice(0, 2), path: line.slice(3).trim() }))
}

function onlyVersionFiles(changes) {
  const paths = changes.map((change) => change.path).sort()
  return paths.length === 2 && paths[0] === "package-lock.json" && paths[1] === "package.json"
}

function validateStateShape(state, version, repo, branch, tag) {
  if (state.version !== version || String(state.tag) !== tag) {
    throw new DacotaError("State file belongs to a different version.", { code: EXIT.PREFLIGHT })
  }
  if (String(state.repo).toLowerCase() !== repo.toLowerCase()) {
    throw new DacotaError("State file belongs to a different repository.", { code: EXIT.PREFLIGHT })
  }
  if (state.branch !== branch) throw new DacotaError("State file belongs to a different branch.", { code: EXIT.PREFLIGHT })
  if (!/^[0-9a-f]{40}$/i.test(String(state.baseSha)))
    throw new DacotaError("dacota state has an invalid base SHA.", { code: EXIT.PREFLIGHT })
  if (!PHASES.includes(state.phase)) throw new DacotaError("dacota state has an unknown stage.", { code: EXIT.PREFLIGHT })
  parseVersion(state.previousVersion)
  if (compareVersions(state.previousVersion, version) >= 0)
    throw new DacotaError("dacota state has a new version that is not greater than the previous one.", { code: EXIT.PREFLIGHT })
}

async function releaseIsOnRemoteBranch({ git, releaseSha, remoteMain, remoteTag, compareRemote }) {
  if (!releaseSha || remoteTag !== releaseSha || !remoteMain) return false
  if (remoteMain === releaseSha) return true
  const ancestry = await git(["merge-base", "--is-ancestor", releaseSha, remoteMain], { allowFailure: true })
  if (ancestry.code === 0) return true
  // The new tip (or part of its history in a shallow clone) may not be available locally.
  return compareRemote ? compareRemote(releaseSha, remoteMain) : false
}

function remoteComparison(repo, signal) {
  return async (releaseSha, remoteMain) => {
    const result = await ghJson(`repos/${repo}/compare/${releaseSha}...${remoteMain}?per_page=1`, { signal, allow404: true })
    return result?.status === "ahead" && result.merge_base_commit?.sha === releaseSha
  }
}

export async function assessResume(state, context) {
  const { git, version, repo, branch, tag, headSha, remoteMain, localTag, remoteTag, packageVersion, lockVersion, lockTopVersion = lockVersion } = context
  validateStateShape(state, version, repo, branch, tag)
  if (reached(state, "committed")) {
    if (!state.releaseSha) throw new DacotaError("dacota state has no release commit SHA.", { code: EXIT.PREFLIGHT })
    await verifyReleaseCommit({ git, releaseSha: state.releaseSha, baseSha: state.baseSha, version })
  } else {
    if (state.releaseSha) throw new DacotaError("dacota state has a SHA but no commit.", { code: EXIT.PREFLIGHT })
    const allowed = state.phase === "version-written" ? [version] : [state.previousVersion, version]
    if (!allowed.includes(packageVersion) || !allowed.includes(lockVersion) || lockTopVersion !== lockVersion) {
      throw new DacotaError("Version files do not match the unfinished release.", { code: EXIT.PREFLIGHT })
    }
    if (headSha !== state.baseSha) {
      // The process may have crashed between commit and state write. Accept only the expected commit shape.
      if (packageVersion !== version || lockVersion !== version) {
        throw new DacotaError("HEAD changed after the release started.", {
          code: EXIT.PREFLIGHT,
          next: "Move HEAD back to the baseSha from the state file or restart after checking.",
        })
      }
      try {
        await verifyReleaseCommit({ git, releaseSha: headSha, baseSha: state.baseSha, version })
        state.releaseSha = headSha
        state.phase = localTag === headSha ? "tagged" : "committed"
        state.recovered = true
      } catch {
        throw new DacotaError("HEAD changed after the release started.", {
          code: EXIT.PREFLIGHT,
          next: "Move HEAD back to the baseSha from the state file or restart after checking.",
        })
      }
    }
  }
  if (reached(state, "committed") && !reached(state, "pushed")) {
    // Both refs can have reached GitHub before we saved "pushed". HEAD and main may have moved on.
    if (await releaseIsOnRemoteBranch({ git, releaseSha: state.releaseSha, remoteMain, remoteTag, compareRemote: context.compareRemote })) {
      state.phase = "pushed"
      state.pushedAt ??= new Date().toISOString()
      state.recovered = true
    } else {
      if (packageVersion !== version || lockVersion !== version || lockTopVersion !== version) {
        throw new DacotaError("Working tree version does not match the unfinished release.", { code: EXIT.PREFLIGHT })
      }
      if (headSha !== state.releaseSha) {
        throw new DacotaError("There are commits on top of the release commit. Not continuing automatically.", {
          code: EXIT.PREFLIGHT,
          next: "Move HEAD back to the release commit or finish the release manually; existing tags are never moved.",
        })
      }
    }
  }
  if (!reached(state, "pushed") && remoteMain !== state.baseSha && remoteMain !== state.releaseSha) {
    throw new DacotaError("origin/main changed during the release. Publication stopped.", {
      code: EXIT.PUSH,
      next: "Do not force-push. Check origin/main and retry dacota; existing tags are never overwritten.",
    })
  }
  if (localTag && localTag !== state.releaseSha) {
    throw new DacotaError("Local tag already exists and points to a different commit.", { code: EXIT.PREFLIGHT })
  }
  if (remoteTag && remoteTag !== state.releaseSha) {
    throw new DacotaError("Tag already exists on GitHub and points to a different commit. Tags are never moved.", { code: EXIT.PREFLIGHT })
  }
  if (reached(state, "pushed") && !remoteTag) {
    throw new DacotaError("State says the tag was pushed, but GitHub does not have it.", {
      code: EXIT.PUSH,
      next: "Check the tag manually; dacota does not recreate deleted tags automatically.",
    })
  }
  return { mode: "resume", phase: state.phase, releaseSha: state.releaseSha }
}

async function configuredRemoteUrl(git, key) {
  const result = await git(["config", "--get-all", key], { allowFailure: true })
  if (result.code !== 0) return null
  const values = result.stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean)
  if (values.length > 1) {
    throw new DacotaError(`${key} has multiple URLs. dacota does not choose a repository for you.`, { code: EXIT.PREFLIGHT })
  }
  return values[0] ?? null
}

async function prepareProject({ version }, ui, signal, repository) {
  if (ui.stage("preflight")?.state === "running") ui.update("preflight", "Node.js, git, and GitHub CLI")
  else ui.start("preflight", "Node.js, git, and GitHub CLI")
  const nodeMajor = Number(process.versions.node.split(".")[0])
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    throw new DacotaError(`Node.js 20 or newer is required, current version is ${process.versions.node}.`, { code: EXIT.PREFLIGHT })
  }
  const gitProbe = await runCommand("git", ["--version"], { timeoutMs: 15000 })
  if (gitProbe.code !== 0) throw new DacotaError("git was not found. Install Git and retry.", { code: EXIT.PREFLIGHT })
  const ghProbe = await runCommand("gh", ["--version"], { timeoutMs: 15000 })
  if (ghProbe.code !== 0) {
    throw new DacotaError("GitHub CLI (gh) was not found. Install gh and run gh auth login.", { code: EXIT.PREFLIGHT })
  }

  repository ??= await discoverRepository(process.cwd(), signal)
  const { root, vcs, gitDir } = repository
  const git = makeGit(root, signal, gitDir)
  const packagePath = join(root, "package.json")
  const lockPath = join(root, "package-lock.json")
  const packageFile = readJsonFile(packagePath, "package.json")
  const lockFile = readJsonFile(lockPath, "package-lock.json")
  const config = parseDacotaConfig(packageFile.value)
  // config --get reads the configured URL without expanding git insteadOf rewrites.
  const originRaw = await configuredRemoteUrl(git, "remote.origin.url")
  if (!originRaw) throw new DacotaError("origin has no URL.", { code: EXIT.PREFLIGHT })
  const origin = parseGitHubRemote(originRaw)
  const pushRaw = (await configuredRemoteUrl(git, "remote.origin.pushurl")) ?? originRaw
  const pushOrigin = parseGitHubRemote(pushRaw)
  const repo = config.repository ?? origin.fullName
  if (origin.fullName.toLowerCase() !== repo.toLowerCase() || pushOrigin.fullName.toLowerCase() !== repo.toLowerCase()) {
    throw new DacotaError(`origin points to ${origin.fullName}, but the release is configured for ${repo}.`, {
      code: EXIT.PREFLIGHT,
      next: "Check origin and dacota.repository; dacota does not publish to another repository.",
    })
  }
  const branch = config.branch ?? "main"

  ui.update("preflight", "checking gh authorization and write access")
  const user = await ghJson("user", { signal })
  const repoInfo = await ghJson(`repos/${repo}`, { signal })
  if (!repoInfo || String(repoInfo.full_name).toLowerCase() !== repo.toLowerCase()) {
    throw new DacotaError("GitHub API returned a different repository.", { code: EXIT.GITHUB })
  }
  if (repoInfo.archived || repoInfo.disabled) throw new DacotaError("Repository is archived or disabled.", { code: EXIT.PREFLIGHT })
  if (repoInfo.private || String(repoInfo.visibility).toUpperCase() !== "PUBLIC") {
    throw new DacotaError("Repository must be public: the updater workflow requires it.", { code: EXIT.PREFLIGHT })
  }
  if (repoInfo.default_branch !== branch) {
    throw new DacotaError(`Default branch is ${repoInfo.default_branch}, but dacota is configured for ${branch}.`, { code: EXIT.PREFLIGHT })
  }
  if (repoInfo.permissions?.push !== true) {
    throw new DacotaError("Current gh authorization does not have push access to this repository.", {
      code: EXIT.GITHUB,
      next: "Sign in with an account that has write access: gh auth login.",
    })
  }

  ui.update("preflight", "checking branch, clean tree, and origin/main")
  if (vcs !== "jj") {
    const currentBranch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true })
    if (currentBranch.code !== 0 || !currentBranch.stdout.trim()) {
      throw new DacotaError("HEAD is not on a branch (detached HEAD).", {
        code: EXIT.PREFLIGHT,
        next: `Switch to ${branch} with normal git and retry.`,
      })
    }
    if (currentBranch.stdout.trim() !== branch) {
      throw new DacotaError(`Current branch is ${currentBranch.stdout.trim()}, but releases can only be made from ${branch}.`, {
        code: EXIT.PREFLIGHT,
      })
    }
  }
  const remoteMain = await remoteRef(git, "heads", branch)
  if (!remoteMain) throw new DacotaError(`origin has no branch ${branch}.`, { code: EXIT.PREFLIGHT })

  const packageVersion = packageFile.value.version
  if (typeof packageVersion !== "string") throw new DacotaError("package.json has no string version.", { code: EXIT.PREFLIGHT })
  parseVersion(packageVersion)
  const lock = lockVersions(lockFile.value)
  const tag = `v${version}`
  const localTagResult = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{}`], { allowFailure: true })
  const localTag = localTagResult.code === 0 ? localTagResult.stdout.trim() : null
  const remoteTag = await remoteRef(git, "tags", tag)
  const statePath = stateFilePath(root)
  const state = readState(statePath)
  const sameReleaseState = state?.version === version && String(state.repo).toLowerCase() === repo.toLowerCase() ? state : null
  if (sameReleaseState && (sameReleaseState.vcs ?? "git") !== vcs) {
    throw new DacotaError("Continue this release using the same Git or Jujutsu workspace mode it started in.", { code: EXIT.PREFLIGHT })
  }
  const headSha = await repositoryHead(repository, signal, sameReleaseState?.releaseSha ?? sameReleaseState?.baseSha ?? remoteMain)
  let resume = null
  let versionScratch = []

  if (state) {
    const sameRelease = state.version === version && String(state.repo).toLowerCase() === repo.toLowerCase()
    if (sameRelease) {
      resume = await assessResume(state, {
        git,
        version,
        repo,
        branch,
        tag,
        headSha,
        remoteMain,
        localTag,
        remoteTag,
        packageVersion,
        lockVersion: lock.root,
        lockTopVersion: lock.top,
        compareRemote: remoteComparison(repo, signal),
      })
    } else if (state.phase !== "completed") {
      throw new DacotaError(`There is an unfinished release ${state.version}. Not starting ${version} on top of it.`, {
        code: EXIT.PREFLIGHT,
        next: `First finish dacota ${state.version} or resolve the state file: ${statePath}`,
      })
    }
  }

  if (vcs === "jj" && (!resume || !reached(state, "pushed"))) {
    await checkJjBookmark({ ...repository, branch }, resume ? state.baseSha : remoteMain, resume?.releaseSha, signal)
  }

  if (!resume) {
    checkVersionConsistency(packageVersion, lockFile.value)
    const comparison = compareVersions(version, packageVersion)
    if (comparison <= 0) {
      throw new DacotaError(`New version ${version} must be greater than the current version ${packageVersion}.`, { code: EXIT.PREFLIGHT })
    }
    if (headSha !== remoteMain) {
      throw new DacotaError("Local HEAD does not match origin/" + branch + ".", {
        code: EXIT.PREFLIGHT,
        next: vcs === "jj" ? `Run jj git fetch, then jj new ${branch}@origin after saving your work, and retry.` : "Run git pull (without force), check, and retry.",
      })
    }
    const status = await repositoryChanges(repository, signal, headSha)
    if (status.length > 0) {
      throw new DacotaError("Working tree is not clean.", {
        code: EXIT.PREFLIGHT,
        next: "Commit or remove extra files. dacota never adds unrelated files to the release commit.",
        details: status.map((change) => `${change.code} ${change.path}`).join("\n"),
      })
    }
    if (localTag) throw new DacotaError(`Local tag ${tag} already exists.`, { code: EXIT.PREFLIGHT })
    if (remoteTag) throw new DacotaError(`Tag ${tag} already exists on GitHub.`, { code: EXIT.PREFLIGHT })
    const existingRelease = await releaseByTag(repo, tag, signal)
    if (existingRelease) {
      throw new DacotaError(`Release ${tag} already exists.`, {
        code: EXIT.PREFLIGHT,
        next: "Choose the next version; dacota never overwrites releases.",
      })
    }
  } else if (resume.phase === "started" || resume.phase === "version-written") {
    const status = await repositoryChanges(repository, signal, state.baseSha)
    versionScratch = await checkPendingVersionFiles({
      git, root, vcs, status, baseSha: state.baseSha, previousVersion: state.previousVersion, version,
      packageText: packageFile.text, lockText: lockFile.text,
    })
  }

  const workflow = discoverWorkflow(root)
  const previous = await fetchPreviousRelease(repo, signal)
  const tauriPath = join(root, "src-tauri", "tauri.conf.json")
  let productName = ""
  if (existsSync(tauriPath)) {
    try {
      productName = JSON.parse(readFileSync(tauriPath, "utf8")).productName ?? ""
    } catch {
      throw new DacotaError("src-tauri/tauri.conf.json contains invalid JSON.", { code: EXIT.PREFLIGHT })
    }
  }
  const previousVersion = resume ? state.previousVersion : packageVersion
  const plan = createReleasePlan({ workflow, previous, productName, version, previousVersion })
  const releaseNotes = readReleaseNotes(root, resume ? state : null)
  ui.done("preflight", `repository ${repo}, ${vcs === "jj" ? "jj bookmark" : "branch"} ${branch}, gh: @${user.login ?? "unknown"}`)
  ui.write(releaseNotes
    ? `\nRelease notes: ${resume ? "saved snapshot" : "release_notes.md"} (${Buffer.byteLength(releaseNotes, "utf8")} bytes); will replace the release description.\n`
    : "\nRelease notes: no nonempty release_notes.md; keeping the workflow description.\n")

  return {
    ...repository,
    packagePath,
    lockPath,
    packageText: packageFile.text,
    lockText: lockFile.text,
    packageJson: packageFile.value,
    lockJson: lockFile.value,
    currentVersion: packageVersion,
    lockVersion: lock.root,
    previousVersion,
    version,
    repo,
    branch,
    tag,
    headSha,
    baseSha: resume ? state.baseSha : headSha,
    releaseSha: resume?.releaseSha ?? null,
    remoteMain,
    state,
    statePath,
    resume,
    versionScratch,
    workflow,
    plan,
    previous,
    releaseNotes,
  }
}

export async function checkPendingVersionFiles(context) {
  const { git, root, vcs, status, baseSha, previousVersion, version, packageText, lockText } = context
  const [basePackage, baseLock] = await Promise.all([
    git(["show", `${baseSha}:package.json`]),
    git(["show", `${baseSha}:package-lock.json`]),
  ])
  const normalize = (text) => text.replace(/\r\n/g, "\n")
  const nextPackage = replaceJsonPath(basePackage.stdout, ["version"], previousVersion, version)
  const nextLock = replaceLockVersion(baseLock.stdout, previousVersion, version)
  const expectedFiles = {
    "package.json": [basePackage.stdout, nextPackage, packageText],
    "package-lock.json": [baseLock.stdout, nextLock, lockText],
  }
  for (const [file, [before, after, actual]] of Object.entries(expectedFiles)) {
    const matches = (text) => [before, after].some((candidate) => normalize(candidate) === normalize(text))
    const staged = vcs === "git" && status.some((change) => change.path === file && change.code[0] !== " ")
    if (!matches(actual) || (staged && !matches((await git(["show", `:${file}`])).stdout))) {
      throw new DacotaError(`${file} contains unrelated changes. Refusing to resume.`, { code: EXIT.PREFLIGHT })
    }
  }
  const scratch = []
  for (const change of status) {
    if (change.path === "package.json" || change.path === "package-lock.json") continue
    // Older versions left a prepared temporary file in the working tree if interrupted between renames.
    const match = /^(package(?:-lock)?\.json)\.\d+\.tmp$/.exec(change.path)
    if (match && (vcs === "jj" || change.code === "??")) {
      const tracked = await git(["cat-file", "-e", `${baseSha}:${change.path}`], { allowFailure: true })
      const path = join(root, change.path)
      const text = lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8") : null
      const expected = match[1] === "package.json" ? nextPackage : nextLock
      if (tracked.code !== 0 && text !== null && normalize(text) === normalize(expected)) {
        scratch.push({ path, text })
        continue
      }
    }
    throw new DacotaError("Working tree has unrelated changes.", {
      code: EXIT.PREFLIGHT,
      next: "Remove them or restore the version files to the unfinished release state.",
      details: `${change.code} ${change.path}`,
    })
  }
  return scratch
}

export function writeVersionFiles(context, scratchDir) {
  const { packagePath, lockPath, packageText, lockText, currentVersion, lockVersion, previousVersion, version } = context
  const nextPackage = replaceJsonPath(packageText, ["version"], currentVersion, version)
  const nextLock = replaceLockVersion(lockText, lockVersion, version)
  const beforePackage = JSON.parse(packageText)
  const beforeLock = JSON.parse(lockText)
  const afterPackage = JSON.parse(nextPackage)
  const afterLock = JSON.parse(nextLock)
  assertOnlyVersionChanged(beforePackage, afterPackage, ["version"], version)
  const expectedLock = JSON.parse(JSON.stringify(beforeLock))
  expectedLock.version = version
  expectedLock.packages[""].version = version
  if (JSON.stringify(expectedLock) !== JSON.stringify(afterLock)) {
    throw new DacotaError("The package-lock.json change affected other fields.", { code: EXIT.PREFLIGHT })
  }
  const written = {
    nextPackage, nextLock,
    previousPackage: currentVersion === previousVersion ? packageText : replaceJsonPath(packageText, ["version"], currentVersion, previousVersion),
    previousLock: lockVersion === previousVersion ? lockText : replaceLockVersion(lockText, lockVersion, previousVersion),
  }
  if (readFileSync(packagePath, "utf8") !== packageText || readFileSync(lockPath, "utf8") !== lockText) {
    throw new DacotaError("Version files changed during preflight. Run dacota again.", { code: EXIT.PREFLIGHT })
  }
  const packageTemporary = join(scratchDir, `dacota-package.${process.pid}.tmp`)
  const lockTemporary = join(scratchDir, `dacota-lock.${process.pid}.tmp`)
  try {
    writeFileSync(packageTemporary, nextPackage)
    writeFileSync(lockTemporary, nextLock)
    renameSync(packageTemporary, packagePath)
    renameSync(lockTemporary, lockPath)
  } catch (error) {
    rmSync(packageTemporary, { force: true })
    rmSync(lockTemporary, { force: true })
    rollbackVersionFiles(context, written)
    throw new DacotaError(`Could not write version files: ${errorMessage(error)}`, { code: EXIT.PREFLIGHT })
  }
  return written
}

function rollbackVersionFiles(context, written) {
  try {
    if (readFileSync(context.packagePath, "utf8") === written.nextPackage) writeFileSync(context.packagePath, written.previousPackage)
  } catch {
    // The file has already changed - leave it alone.
  }
  try {
    if (readFileSync(context.lockPath, "utf8") === written.nextLock) writeFileSync(context.lockPath, written.previousLock)
  } catch {
    // The file has already changed - leave it alone.
  }
}

async function npmCliPath() {
  const candidates = []
  if (process.env.npm_execpath && /npm-cli\.js$/i.test(process.env.npm_execpath)) candidates.push(process.env.npm_execpath)
  candidates.push(join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"))
  candidates.push(join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new DacotaError("Could not find npm-cli.js next to Node.js.", {
    code: EXIT.CHECKS,
    next: "Check the Node.js/npm installation and run npm run check manually.",
  })
}

async function runProjectChecks(context, signal, timeoutMs) {
  const npmCli = await npmCliPath()
  const result = await runCommand(process.execPath, [npmCli, "run", "check"], {
    cwd: context.root,
    timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    signal,
    env: { NO_COLOR: "1" },
  })
  if (result.aborted) throw interruptError()
  if (result.timedOut) {
    throw new DacotaError("npm run check did not finish in time.", {
      code: EXIT.CHECKS,
      next: "Run npm run check manually and inspect the hanging test.",
    })
  }
  if (result.code !== 0) {
    const details = tail(cleanOutput(`${result.stdout}\n${result.stderr}`), 6000)
    throw new DacotaError("Project checks failed: npm run check.", {
      code: EXIT.CHECKS,
      details,
      next: "Fix the errors, commit the changes, and retry dacota.",
    })
  }
}

async function rollbackBeforeCommit(context, written, git, statePath) {
  if (context.vcs === "jj") {
    if (written) rollbackVersionFiles(context, written)
    await runJj(context.root, ["log", "--no-graph", "-r", "@", "-T", "commit_id"], undefined)
    if (statePath) removeState(statePath)
    return
  }
  const staged = await git(["diff", "--cached", "--name-only"], { allowFailure: true, timeoutMs: 15000 })
  if (staged.code === 0 && staged.stdout.trim()) {
    await git(["restore", "--staged", "--", "package.json", "package-lock.json"], { allowFailure: true, timeoutMs: 15000 })
  }
  if (written) rollbackVersionFiles(context, written)
  if (statePath) removeState(statePath)
}

export async function finalizeJjRelease(context, signal) {
  if (context.vcs !== "jj") return
  const commit = await jjWorkingCopy(context, signal)
  if (commit.commit_id === context.releaseSha) {
    await runJj(context.root, ["new", context.releaseSha], signal)
  } else {
    const changes = await repositoryChanges(context, signal, context.releaseSha)
    if (commit.parents[0] !== context.releaseSha || commit.description !== "" || changes.length !== 0) {
      throw new DacotaError("The jj working copy changed after the release commit. Not pushing.", { code: EXIT.PUSH })
    }
  }
  await checkJjBookmark(context, context.baseSha, context.releaseSha, signal)
  await runJj(context.root, ["bookmark", "set", context.branch, "-r", context.releaseSha], signal)
  await runJj(context.root, ["git", "export"], signal)
}

export async function createCommitAndTag(context, ui, signal) {
  const { root, version, tag, baseSha } = context
  const git = makeGit(root, signal, context.gitDir)
  ui.start("commit", `release ${version}`)
  const status = await repositoryChanges(context, signal, baseSha)
  if (!onlyVersionFiles(status)) {
    throw new DacotaError("Unrelated files appeared before commit. Commit was not created.", {
      code: EXIT.CHECKS,
      details: status.map((change) => `${change.code} ${change.path}`).join("\n"),
      next: "Check git status. dacota never adds unrelated files to the release.",
    })
  }
  const headBefore = await repositoryHead(context, signal, baseSha)
  if (headBefore !== baseSha) {
    throw new DacotaError("HEAD changed during the release. Commit was not created.", {
      code: EXIT.PREFLIGHT,
      next: "Check git log and return the working tree to baseSha; do not move existing tags.",
    })
  }
  let headAfter
  if (context.vcs === "jj") {
    const commit = await jjWorkingCopy(context, signal)
    if (commit.parents[0] !== baseSha || commit.description !== "") {
      throw new DacotaError("Expected an unnamed jj working-copy commit directly above the release base.", { code: EXIT.PREFLIGHT })
    }
    await verifyVersionFiles(git, baseSha, commit.commit_id, version)
    await runJj(root, ["describe", "-m", `release ${version}`], signal)
    headAfter = (await jjWorkingCopy(context, signal)).commit_id
  } else {
    await git(["add", "--", "package.json", "package-lock.json"])
    const staged = (await git(["diff", "--cached", "--name-only"])).stdout.trim().split(/\r?\n/).filter(Boolean).sort()
    if (staged.length !== 2 || staged[0] !== "package-lock.json" || staged[1] !== "package.json") {
      await git(["restore", "--staged", "--", "package.json", "package-lock.json"], { allowFailure: true })
      throw new DacotaError("The index contains files other than the version files. Commit was not created.", { code: EXIT.CHECKS })
    }
    await verifyVersionFiles(git, baseSha, "", version)
    const commit = await git(["commit", "-m", `release ${version}`], { allowFailure: true, code: EXIT.CHECKS })
    headAfter = (await git(["rev-parse", "HEAD"])).stdout.trim()
    if (headAfter === headBefore) {
      throw new DacotaError(`git commit did not create a commit: ${commandFailure(commit)}`, {
        code: EXIT.CHECKS,
        next: "Check git status and hooks, then retry dacota.",
      })
    }
  }
  await verifyReleaseCommit({ git, releaseSha: headAfter, baseSha, version })
  context.releaseSha = headAfter
  context.state = { ...context.state, releaseSha: headAfter, phase: "committed" }
  writeState(context.statePath, context.state)
  await finalizeJjRelease(context, signal)

  const existingTag = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{}`], { allowFailure: true })
  if (existingTag.code === 0) {
    if (existingTag.stdout.trim() !== headAfter)
      throw new DacotaError("Tag already exists and points to a different commit.", { code: EXIT.PREFLIGHT })
  } else {
    await git(["tag", tag, headAfter], { allowFailure: true, code: EXIT.PREFLIGHT })
    const tagged = (await git(["rev-parse", "--verify", `refs/tags/${tag}^{}`])).stdout.trim()
    if (tagged !== headAfter) throw new DacotaError("Tag was created on the wrong commit.", { code: EXIT.PREFLIGHT })
  }
  context.state = { ...context.state, phase: "tagged" }
  writeState(context.statePath, context.state)
  ui.done("commit", `commit ${headAfter.slice(0, 8)} and tag ${tag}`)
}

export async function pushRelease(context, ui, signal, lookupRelease = releaseByTag) {
  const { root, repo, branch, tag } = context
  const git = makeGit(root, signal, context.gitDir)
  await finalizeJjRelease(context, signal)
  ui.start("push", "checking that origin has not changed")
  const head = await repositoryHead(context, signal, context.releaseSha)
  if (head !== context.releaseSha) throw new DacotaError("HEAD changed before push.", { code: EXIT.PUSH })
  const localTag = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{}`], { allowFailure: true })
  if (localTag.code !== 0) {
    await git(["tag", tag, context.releaseSha], { allowFailure: true, code: EXIT.PUSH })
    context.state = { ...context.state, phase: "tagged" }
    writeState(context.statePath, context.state)
  }
  const tagSha = (await git(["rev-parse", `refs/tags/${tag}^{}`])).stdout.trim()
  if (tagSha !== context.releaseSha) throw new DacotaError("Local tag does not point to the release commit.", { code: EXIT.PUSH })
  let remoteMain = await remoteRef(git, "heads", branch)
  let remoteTag = await remoteRef(git, "tags", tag)
  if (remoteTag && remoteTag !== context.releaseSha) {
    throw new DacotaError("GitHub already has a tag with a different SHA. Tags are never moved.", { code: EXIT.PUSH })
  }
  const compareRemote = remoteComparison(repo, signal)
  const published = () => releaseIsOnRemoteBranch({ git, releaseSha: context.releaseSha, remoteMain, remoteTag, compareRemote })
  if (await published()) {
    context.state = { ...context.state, phase: "pushed", pushedAt: context.state.pushedAt ?? new Date().toISOString() }
    writeState(context.statePath, context.state)
    if (context.vcs === "jj") await runJj(root, ["git", "import"], signal)
    ui.done("push", "branch and tag are already on GitHub")
    return
  }
  if (remoteMain !== context.baseSha && remoteMain !== context.releaseSha) {
    throw new DacotaError("origin/main changed during the release. Publication stopped.", {
      code: EXIT.PUSH,
      next: "Do not force-push. Check origin/main and retry dacota; the local commit and tag are preserved.",
    })
  }
  const existingRelease = await lookupRelease(repo, tag, signal)
  if (existingRelease && context.state.phase !== "pushed" && context.state.phase !== "completed") {
    throw new DacotaError(`Release ${tag} was already created by someone else. Refusing to overwrite.`, {
      code: EXIT.PUSH,
      next: "Choose the next version. Remove the local tag and state file manually only after confirming the release is not yours.",
    })
  }
  let pushResult
  if (remoteMain === context.releaseSha) {
    pushResult = await git(["push", "origin", `refs/tags/${tag}`], { allowFailure: true, code: EXIT.PUSH })
  } else {
    pushResult = await git(["push", "--atomic", "origin", `${context.releaseSha}:refs/heads/${branch}`, `refs/tags/${tag}`], {
      allowFailure: true,
      code: EXIT.PUSH,
    })
  }
  let confirmed = false
  for (let attempt = 0; attempt < 3; attempt += 1) {
    remoteMain = await remoteRef(git, "heads", branch)
    remoteTag = await remoteRef(git, "tags", tag)
    if (await published()) {
      confirmed = true
      break
    }
    if (attempt < 2) await abortableSleep(1000 * (attempt + 1), signal)
  }
  if (!confirmed) {
    const pushError = pushResult && pushResult.code !== 0 ? commandFailure(pushResult) : ""
    throw new DacotaError("origin does not match the release commit after push.", {
      code: EXIT.PUSH,
      details: pushError,
      next: "Do not force-push. Check origin and retry dacota: it will resume monitoring if the tag is in place.",
    })
  }
  context.state = { ...context.state, phase: "pushed", pushedAt: context.state.pushedAt ?? new Date().toISOString() }
  writeState(context.statePath, context.state)
  if (context.vcs === "jj") await runJj(root, ["git", "import"], signal)
  ui.done("push", `origin/${branch} and ${tag} pushed atomically`)
}

function safeReleaseUrl(release, repo, tag) {
  const value = String(release?.html_url ?? "")
  return /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/tag\/[^/?#]+$/.test(value)
    ? value
    : `https://github.com/${repo}/releases/tag/${tag}`
}

function workflowMatches(run, workflow) {
  const path = String(run.path ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
  return path === workflow.path || path.endsWith(`/${workflow.name}`) || path.endsWith(`/${basename(workflow.path)}`)
}

async function findRun(repo, context, signal) {
  const runs = await ghJson(`repos/${repo}/actions/runs?event=push&head_sha=${encodeURIComponent(context.releaseSha)}&per_page=50`, {
    signal,
  })
  const candidates = (runs.workflow_runs ?? []).filter(
    (run) =>
      run &&
      Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      run.event === "push" &&
      run.head_sha === context.releaseSha &&
      run.head_branch === context.tag &&
      workflowMatches(run, context.workflow),
  )
  if (candidates.length === 0) return null
  candidates.sort((left, right) => (right.run_number ?? right.id ?? 0) - (left.run_number ?? left.id ?? 0))
  return candidates[0]
}

async function fetchRun(repo, runId, signal) {
  return ghJson(`repos/${repo}/actions/runs/${runId}`, { signal })
}

async function fetchJobs(repo, runId, signal) {
  const data = await ghJson(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, { signal })
  return data.jobs ?? []
}

function statusText(status) {
  return (
    {
      queued: "queued",
      in_progress: "in progress",
      completed: "completed",
      waiting: "waiting",
      requested: "requested",
      pending: "waiting",
    }[status] ?? String(status)
  )
}

function conclusionText(conclusion) {
  return (
    {
      success: "success",
      failure: "error",
      cancelled: "cancelled",
      skipped: "skipped",
      timed_out: "timed out",
      action_required: "action required",
      startup_failure: "startup failed",
      neutral: "neutral",
      stale: "stale",
    }[conclusion] ?? String(conclusion)
  )
}

function jobsSummary(jobs) {
  if (!jobs.length) return ""
  return jobs
    .map((job) => {
      const name = String(job.name ?? "job")
      const short = name.length > 28 ? `${name.slice(0, 27)}...` : name
      const icon = job.conclusion === "success" ? "+" : job.conclusion ? "x" : job.status === "in_progress" ? ">" : "."
      return `${short} ${icon}`
    })
    .join(" | ")
}

async function failedLogs(repo, runId, signal) {
  const result = await runCommand("gh", ["run", "view", String(runId), "--repo", repo, "--log-failed"], {
    timeoutMs: 60000,
    maxBuffer: 1024 * 1024,
    signal,
    env: { GH_HOST: "github.com" },
  })
  if (result.aborted) throw interruptError()
  if (result.code !== 0) return ""
  return tail(cleanOutput(result.stdout), 6000)
}

async function waitForActions(context, ui, signal, deadline) {
  const { repo } = context
  ui.start("queue", "waiting for a run for this tag and SHA")
  let attempt = 0
  let run
  while (!run) {
    if (Date.now() >= deadline) {
      throw new DacotaError("GitHub Actions did not create a run for this tag and SHA.", {
        code: EXIT.BUILD,
        next: `Check the workflow triggers ${context.workflow.path} and the Actions page. The local commit and tag were pushed; rerunning dacota will resume monitoring.`,
      })
    }
    run = await findRun(repo, context, signal)
    if (!run) {
      const delay = nextPollDelay(attempt)
      ui.update("queue", `waiting for a run | attempt ${attempt + 1} | next poll in ${formatDuration(delay)}`)
      attempt += 1
      await sleepWithin(delay, deadline, signal)
    }
  }
  const runUrl = /^https:\/\/github\.com\//.test(String(run.html_url)) ? run.html_url : `https://github.com/${repo}/actions/runs/${run.id}`
  context.runId = run.id
  context.runUrl = runUrl
  context.state = { ...context.state, runId: run.id, runUrl }
  writeState(context.statePath, context.state)
  ui.update("queue", `run found: ${runUrl}`)

  let detail = run
  attempt = 0
  while (detail.status !== "in_progress" && detail.status !== "completed") {
    if (Date.now() >= deadline) {
      throw new DacotaError(`Run ${run.id} never started: ${statusText(detail.status)}.`, {
        code: EXIT.BUILD,
        details: runUrl,
        next: "Check runners and the Actions queue; rerunning dacota will resume monitoring.",
      })
    }
    const delay = nextPollDelay(attempt)
    ui.update("queue", `run ${run.id}: ${statusText(detail.status)} | next poll in ${formatDuration(delay)}`)
    attempt += 1
    await sleepWithin(delay, deadline, signal)
    detail = await fetchRun(repo, run.id, signal)
  }
  ui.done("queue", `run ${run.id} ${statusText(detail.status)}`)
  ui.start("build", `build ${run.id}`)
  return { runId: run.id, runUrl, detail }
}

async function waitForBuild(context, ui, signal, runInfo, deadline) {
  const { repo } = context
  const { runId, runUrl } = runInfo
  let detail = runInfo.detail
  let attempt = 0
  let lastJobsAt = 0
  let jobs = []
  while (detail.status !== "completed") {
    if (Date.now() >= deadline) {
      throw new DacotaError(`Build ${runId} did not finish in time.`, {
        code: EXIT.BUILD,
        details: runUrl,
        next: "The GitHub build is still running. Rerunning dacota will resume monitoring; there is no need to cancel it.",
      })
    }
    const delay = nextPollDelay(attempt)
    await sleepWithin(delay, deadline, signal)
    attempt += 1
    detail = await fetchRun(repo, runId, signal)
    if (detail.status === "in_progress" && Date.now() - lastJobsAt >= 30000) {
      jobs = await fetchJobs(repo, runId, signal)
      lastJobsAt = Date.now()
    }
    const summary = jobsSummary(jobs)
    ui.update("build", summary ? `${summary}` : `run ${runId}: ${statusText(detail.status)}`)
  }
  jobs = await fetchJobs(repo, runId, signal)
  if (detail.conclusion !== "success") {
    const logs = await failedLogs(repo, runId, signal)
    throw new DacotaError(`Build finished: ${conclusionText(detail.conclusion)}.`, {
      code: EXIT.BUILD,
      details: [runUrl, logs].filter(Boolean).join("\n\n"),
      next: "Fix the cause and rerun the workflow manually; do not move the tag.",
    })
  }
  ui.done(
    "build",
    jobs.length ? jobs.map((job) => `${job.name}: ${conclusionText(job.conclusion ?? job.status)}`).join(" | ") : "build succeeded",
  )
  return { detail, jobs }
}

async function waitForRelease(context, ui, signal, timeoutMs) {
  const { repo, version, tag, plan } = context
  const deadline = Date.now() + timeoutMs
  let attempt = 0
  let release = null
  let lastIssues = []
  while (Date.now() < deadline) {
    release = await releaseByTag(repo, tag, signal)
    if (!release) {
      ui.update("publish", `release ${tag} is not published yet | attempt ${attempt + 1}`)
    } else if (release.draft) {
      ui.update("publish", `draft ${tag} created, waiting for publication`)
    } else if (release.prerelease) {
      throw new DacotaError("Release was published as a prerelease, but a normal release was expected.", {
        code: EXIT.RELEASE,
        details: safeReleaseUrl(release, repo, tag),
      })
    } else {
      if (release.tag_name !== tag) throw new DacotaError("GitHub returned a release with a different tag.", { code: EXIT.RELEASE })
      const manifestAsset = release.assets?.find((asset) => asset.name === "latest.json")
      if (!manifestAsset || manifestAsset.state !== "uploaded" || Number(manifestAsset.size) <= 0) {
        ui.update("publish", "release published, waiting for latest.json")
        attempt += 1
        await sleepWithin(nextPollDelay(attempt, 2000, 15000), deadline, signal)
        continue
      }
      const manifest = await readManifestFromRelease(repo, release, signal)
      const validation = validateRelease({ release, manifest, repo, version, tag, plan })
      lastIssues = validation.issues
      context.lastRows = validation.rows
      if (validation.ok) {
        const releaseUrl = safeReleaseUrl(release, repo, tag)
        ui.done("publish", releaseUrl)
        return { release: { ...release, html_url: releaseUrl }, manifest, rows: validation.rows }
      }
      if (validation.fatal) {
        throw new DacotaError("Release is published, but its contents are invalid.", {
          code: EXIT.RELEASE,
          details: validation.issues.map((issue) => issue.message).join("\n"),
          next: "Do not overwrite the release. Check latest.json and signatures in the workflow.",
        })
      }
      ui.update("publish", `waiting for assets: ${validation.issues.length} | ${validation.issues[0]?.message ?? ""}`)
    }
    attempt += 1
    await sleepWithin(nextPollDelay(attempt, 2000, 15000), deadline, signal)
  }
  throw new DacotaError("Release was not published or assets were not ready in time.", {
    code: EXIT.RELEASE,
    details:
      lastIssues.map((issue) => issue.message).join("\n") ||
      (release ? safeReleaseUrl(release, repo, tag) : `https://github.com/${repo}/releases/tag/${tag}`),
    next: "The build may still be running. Rerunning dacota will resume verification; do not delete or overwrite the tag.",
  })
}

function printRows(rows, stream, useColor) {
  const names = rows.map((row) => stripAnsi(row.name))
  const nameWidth = Math.min(62, Math.max(20, ...names.map((name) => name.length)))
  const statusWidth = 9
  const sizeWidth = 10
  const header = `${"File".padEnd(nameWidth)}  ${"Status".padEnd(statusWidth)}  ${"Size".padStart(sizeWidth)}`
  const line = "-".repeat(header.length)
  stream.write(`\n${header}\n${line}\n`)
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    const name = names[index]
    const status = row.ready ? "Ready" : "Pending"
    const color = row.ready ? "\u001b[32m" : "\u001b[33m"
    const reset = "\u001b[0m"
    const shownStatus = useColor ? `${color}${status.padEnd(statusWidth)}${reset}` : status.padEnd(statusWidth)
    const shownName = name.length > nameWidth ? `${name.slice(0, nameWidth - 1)}...` : name.padEnd(nameWidth)
    stream.write(`${shownName}  ${shownStatus}  ${formatBytes(row.size).padStart(sizeWidth)}\n`)
  }
}

class Ui {
  constructor(stream = process.stdout) {
    this.stream = stream
    this.interactive = Boolean(stream.isTTY) && process.env.TERM !== "dumb"
    this.color = this.interactive && !process.env.NO_COLOR
    this.stages = STAGES.map((stage) => ({ ...stage, state: "pending", detail: stage.description, durationMs: null }))
    this.rendered = false
    this.closed = false
    this.blockHeight = 0
    this.frame = 0
    this.animation = null
  }

  ensureAnimation() {
    if (!this.interactive || this.animation) return
    if (!this.stages.some((stage) => stage.state === "running")) return
    this.animation = setInterval(() => {
      this.frame = (this.frame + 1) % 4
      this.render()
    }, 150)
    this.animation.unref?.()
  }

  stopAnimation() {
    if (!this.animation) return
    if (this.stages.some((stage) => stage.state === "running")) return
    clearInterval(this.animation)
    this.animation = null
  }

  write(text) {
    this.stream.write(text)
  }

  paint(code, text) {
    return this.color ? `\u001b[${code}m${text}\u001b[0m` : text
  }

  header(subtitle) {
    this.write(`${this.paint("1", `dacota ${TOOL_VERSION}`)}${subtitle ? ` | ${subtitle}` : ""}\n\n`)
    if (this.interactive) this.write("\u001b[?25l")
  }

  stage(id) {
    return this.stages.find((stage) => stage.id === id)
  }

  line(stage, index) {
    const frames = ["|", "/", "-", "\\"]
    const icons = {
      pending: "[ ]",
      running: `[${frames[this.frame % frames.length]}]`,
      success: "[+]",
      error: "[x]",
      skipped: "[-]",
    }
    const labels = {
      pending: "waiting",
      running: "running",
      success: "success",
      error: "error",
      skipped: "skipped",
    }
    const color = {
      pending: "2",
      running: "36",
      success: "32",
      error: "31",
      skipped: "2",
    }[stage.state]
    const icon = this.paint(color, icons[stage.state])
    const duration = stage.durationMs === null ? (stage.state === "running" ? "..." : "") : formatDuration(stage.durationMs)
    const prefix = `${String(index + 1).padStart(2)} ${icon} ${stage.label.padEnd(23)} ${labels[stage.state].padEnd(10)} ${duration.padStart(9)}`
    const columns = this.stream.columns || 120
    const room = Math.max(10, columns - prefix.length - 2)
    const cleanDetail = stripAnsi(stage.detail)
    const detail = cleanDetail.length > room ? `${cleanDetail.slice(0, room - 3)}...` : cleanDetail
    return `${prefix}  ${detail}`
  }

  render() {
    if (this.closed) return
    if (!this.interactive) return
    const lines = this.stages.map((stage, index) => this.line(stage, index))
    if (!this.rendered) {
      this.write(`${lines.join("\n")}\n`)
      this.rendered = true
      this.blockHeight = lines.length
      return
    }
    this.write(`\u001b[${this.blockHeight}A`)
    for (const line of lines) this.write(`\u001b[2K${line}\n`)
  }

  start(id, detail) {
    const stage = this.stage(id)
    if (!stage) return
    stage.state = "running"
    stage.startedAt = Date.now()
    stage.detail = detail ?? stage.description
    if (!this.interactive) this.write(`[${this.stages.indexOf(stage) + 1}/${this.stages.length}] ${stage.label}...\n`)
    this.render()
    this.ensureAnimation()
  }

  update(id, detail) {
    const stage = this.stage(id)
    if (!stage) return
    if (stage.detail === detail) return
    stage.detail = detail
    if (!this.interactive && stage.state === "running") this.write(`  ... ${detail}\n`)
    this.render()
  }

  done(id, detail) {
    const stage = this.stage(id)
    if (!stage) return
    stage.state = "success"
    stage.durationMs = Date.now() - (stage.startedAt ?? Date.now())
    stage.detail = detail ?? stage.description
    if (!this.interactive) {
      this.write(
        `[${this.stages.indexOf(stage) + 1}/${this.stages.length}] ${stage.label} - success (${formatDuration(stage.durationMs)})\n`,
      )
      if (detail) this.write(`  ${detail}\n`)
    }
    this.render()
    this.stopAnimation()
  }

  skip(id, detail) {
    const stage = this.stage(id)
    if (!stage) return
    stage.state = "skipped"
    stage.detail = detail
    if (!this.interactive) this.write(`[${this.stages.indexOf(stage) + 1}/${this.stages.length}] ${stage.label} - skipped: ${detail}\n`)
    this.render()
    this.stopAnimation()
  }

  fail(id, detail) {
    const stage = this.stage(id)
    if (!stage) return
    stage.state = "error"
    stage.durationMs = Date.now() - (stage.startedAt ?? Date.now())
    if (detail) stage.detail = detail
    this.render()
    this.stopAnimation()
  }

  failRunning(detail) {
    const stage = [...this.stages].reverse().find((item) => item.state === "running")
    if (stage) this.fail(stage.id, detail)
  }

  close() {
    if (this.closed) return
    this.render()
    this.closed = true
    if (this.animation) {
      clearInterval(this.animation)
      this.animation = null
    }
    if (this.interactive) this.write("\u001b[?25h")
  }
}

function printError(ui, error, context, pushed) {
  ui.close()
  const next =
    error.next ??
    (pushed
      ? "The GitHub build was not cancelled. Rerunning dacota with the same version will resume monitoring; do not move the tag."
      : isInterrupt(error)
        ? "Stopped before push: no remote changes were made, so it is safe to retry dacota."
        : "Fix the cause and retry. Before push, the run can be safely cancelled.")
  ui.write(`\n${ui.paint("31", "[x] " + error.message)}\n`)
  if (error.details) ui.write(`\n${cleanOutput(error.details)}\n`)
  if (context?.state?.releaseSha) {
    ui.write(`\nAlready done: local commit ${context.state.releaseSha.slice(0, 12)}, tag ${context.tag}`)
    if (context.state.phase === "pushed" || pushed) ui.write(", branch and tag pushed")
    ui.write(".\n")
  } else if (context?.state && phaseIndex(context.state.phase) >= phaseIndex("version-written")) {
    ui.write(`\nAlready done: version ${context.version} written to package.json and package-lock.json.\n`)
  }
  ui.write(`\nNext safe step: ${next}\n`)
  if (context?.runUrl) ui.write(`Build: ${context.runUrl}\n`)
  if (context?.plan) printRows(context.lastRows ?? plannedRows(context.plan, context.version), ui.stream, ui.color)
}

async function executeRelease(context, ui, signal) {
  const { root, version, tag, repo } = context
  // Validate timeout settings before making any repository changes.
  const checksTimeout = numericTimeout("DACOTA_CHECKS_TIMEOUT_MS", 20 * 60 * 1000, 60000, 60 * 60 * 1000)
  const actionsTimeout = numericTimeout("DACOTA_ACTIONS_TIMEOUT_MS", 45 * 60 * 1000, 10000, 4 * 60 * 60 * 1000)
  const releaseTimeout = numericTimeout("DACOTA_RELEASE_TIMEOUT_MS", 5 * 60 * 1000, 5000, 60 * 60 * 1000)
  if (!context.resume) {
    context.state = {
      schema: 1,
      tool: "dacota",
      repo,
      branch: context.branch,
      vcs: context.vcs,
      version,
      previousVersion: context.currentVersion,
      baseSha: context.baseSha,
      releaseSha: null,
      releaseNotes: context.releaseNotes,
      notesPublished: false,
      tag,
      phase: "started",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    writeState(context.statePath, context.state)
  }

  if (context.resume?.recovered) writeState(context.statePath, context.state)
  for (const { path, text } of context.versionScratch) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || readFileSync(path, "utf8") !== text) {
      throw new DacotaError("A leftover version temporary file changed during preflight. Run dacota again.", { code: EXIT.PREFLIGHT })
    }
    rmSync(path)
  }
  if (phaseIndex(context.state.phase) < phaseIndex("committed")) await prepareJjWorkingCopy(context, signal)

  let written = null
  const versionAlreadyWritten = context.currentVersion === version && context.lockVersion === version
  if (!versionAlreadyWritten) {
    ui.start("version", `${context.previousVersion} -> ${version}`)
    // Keep temporary files outside the working tree, including after an abrupt exit.
    const scratchDir = context.vcs === "jj"
      ? join(root, ".jj")
      : (await makeGit(root, signal)(["rev-parse", "--absolute-git-dir"])).stdout.trim()
    written = writeVersionFiles(context, scratchDir)
    context.state = { ...context.state, phase: "version-written" }
    writeState(context.statePath, context.state)
    ui.done("version", "version updated in package.json and package-lock.json")
  } else {
    ui.skip(
      "version",
      phaseIndex(context.state.phase) >= phaseIndex("committed")
        ? "version is already in the release commit"
        : "version was already written by a previous run",
    )
  }

  if (phaseIndex(context.state.phase) < phaseIndex("committed")) {
    try {
      ui.start("checks", "npm run check")
      await runProjectChecks(context, signal, checksTimeout)
      ui.done("checks", "tsc, oxlint, prettier, and vitest passed")
    } catch (error) {
      if (written) {
        // Rollback is local and must work after Ctrl+C, so it runs without the abort signal.
        const git = makeGit(root, undefined, context.gitDir)
        await rollbackBeforeCommit(context, written, git, context.statePath)
        context.state = null
      }
      throw error
    }
    await createCommitAndTag(context, ui, signal)
  } else {
    ui.skip("checks", "checks already passed before commit")
    ui.skip("commit", `commit ${context.state.releaseSha.slice(0, 8)} and tag ${tag}`)
  }

  if (phaseIndex(context.state.phase) < phaseIndex("pushed")) {
    await pushRelease(context, ui, signal)
  } else {
    const git = makeGit(root, signal, context.gitDir)
    const remoteTag = await remoteRef(git, "tags", tag)
    if (remoteTag !== context.state.releaseSha) {
      throw new DacotaError("GitHub tag does not match the release commit.", { code: EXIT.PUSH })
    }
    ui.skip("push", "branch and tag already pushed")
  }

  if (context.state.phase === "completed") {
    ui.skip("queue", "release already completed, not looking for a run")
    ui.skip("build", "build already completed")
    const published = await waitForRelease(context, ui, signal, releaseTimeout)
    await finishReleaseNotes(context, published, ui, signal)
    context.state = { ...context.state, phase: "completed", releaseUrl: published.release.html_url }
    writeState(context.statePath, context.state)
    ui.start("done", "checking result")
    ui.done("done", published.release.html_url)
    return published
  }

  const deadline = Date.now() + actionsTimeout
  const runInfo = await waitForActions(context, ui, signal, deadline)
  await waitForBuild(context, ui, signal, runInfo, deadline)
  const published = await waitForRelease(context, ui, signal, releaseTimeout)
  await finishReleaseNotes(context, published, ui, signal)
  context.state = { ...context.state, phase: "completed", releaseUrl: published.release.html_url }
  writeState(context.statePath, context.state)
  ui.start("done", "checking result")
  ui.done("done", published.release.html_url)
  return published
}

async function finishReleaseNotes(context, published, ui, signal) {
  if (!context.state.releaseNotes) {
    ui.skip("notes", "no release notes supplied")
  } else if (context.state.notesPublished) {
    ui.skip("notes", "release notes already published")
  } else {
    ui.start("notes", "updating GitHub release description")
    await publishReleaseNotes(context, published, signal)
    ui.done("notes", "release notes published")
  }
  const cleanup = clearPublishedNotes(context)
  if (cleanup) ui.write(`\n${cleanup}\n`)
}

function numericTimeout(name, fallback, minimum, maximum) {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new DacotaError(`${name} must be a number from ${minimum} to ${maximum}.`, { code: EXIT.USAGE })
  }
  return value
}

function dryRunOutput(context, ui) {
  ui.start("version", `${context.currentVersion} -> ${context.version}`)
  ui.skip("version", "dry-run: files were not changed")
  ui.start("checks", "npm run check")
  ui.skip("checks", "dry-run: checks were skipped to keep files unchanged")
  ui.start("commit", `release ${context.version}`)
  ui.skip("commit", `dry-run: would create commit and tag ${context.tag}`)
  ui.start("push", "atomic push")
  ui.skip("push", "dry-run: nothing was pushed")
  ui.start("queue", "looking for a run")
  ui.skip("queue", "dry-run: no run was created")
  ui.start("build", "build")
  ui.skip("build", "dry-run: no build was started")
  ui.start("publish", "asset verification")
  ui.skip("publish", "dry-run: no release was created")
  ui.skip("notes", context.releaseNotes ? "dry-run: would publish saved release notes" : "no release notes supplied")
  ui.start("done", "result")
  ui.done("done", "plan is ready, no changes made")
  ui.close()
  printRows(plannedRows(context.plan, context.version), ui.stream, ui.color)
  ui.write(`\nRepository: ${context.repo}\nWorkflow: ${context.workflow.path}\nVersion: ${context.currentVersion} -> ${context.version}\n`)
}

async function run(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    const message = errorMessage(error)
    process.stderr.write(`[x] ${message}\n`)
    if (error instanceof DacotaError && error.showUsage) process.stderr.write(`\n${HELP}`)
    return error instanceof DacotaError ? error.code : EXIT.USAGE
  }
  if (args.mode === "help") {
    process.stdout.write(HELP)
    return EXIT.OK
  }
  if (args.mode === "version") {
    process.stdout.write(`dacota ${TOOL_VERSION}\n`)
    return EXIT.OK
  }

  const ui = new Ui(process.stdout)
  const startedAt = Date.now()
  let context = null
  let lockPath = null
  let pushed = false
  const controller = new AbortController()
  let interrupted = false
  const onSigint = () => {
    if (interrupted) {
      process.stdout.write("\u001b[?25h")
      process.exit(EXIT.INTERRUPTED)
    }
    interrupted = true
    controller.abort()
  }
  process.on("SIGINT", onSigint)
  try {
    ui.header(args.dryRun ? `${args.version} | dry-run` : args.version)
    ui.start("preflight", args.dryRun ? "Node.js, git, and GitHub CLI" : "checking for another running release")
    const repository = await discoverRepository(process.cwd(), controller.signal)
    if (!args.dryRun) lockPath = acquireLock(repository.root)
    context = await prepareProject(args, ui, controller.signal, repository)
    if (args.dryRun) {
      dryRunOutput(context, ui)
      return EXIT.OK
    }
    pushed = phaseIndex(context.state?.phase ?? "started") >= phaseIndex("pushed")
    const published = await executeRelease(context, ui, controller.signal)
    pushed = true
    ui.close()
    ui.write(`\n${ui.paint("32", `OK: release ${args.version} published`)}\n`)
    ui.write(`Release: ${published.release.html_url}\n`)
    if (context.runUrl) ui.write(`Build: ${context.runUrl}\n`)
    ui.write(`Time: ${formatDuration(Date.now() - startedAt)}\n`)
    printRows(published.rows, ui.stream, ui.color)
    return EXIT.OK
  } catch (error) {
    const normalized = error instanceof DacotaError ? error : new DacotaError(errorMessage(error), { code: EXIT.ERROR })
    if (controller.signal.aborted || isInterrupt(normalized)) {
      ui.failRunning("stopped by user")
      printError(ui, normalized, context, pushed || phaseIndex(context?.state?.phase ?? "started") >= phaseIndex("pushed"))
      return EXIT.INTERRUPTED
    }
    ui.failRunning(normalized.message)
    printError(ui, normalized, context, pushed || phaseIndex(context?.state?.phase ?? "started") >= phaseIndex("pushed"))
    return normalized.code
  } finally {
    releaseLock(lockPath)
    process.off("SIGINT", onSigint)
    ui.close()
  }
}

function isEntryPoint() {
  const entry = process.argv[1]
  if (!entry) return false
  const normalize = (value) => (process.platform === "win32" ? realpathSync(value).toLowerCase() : realpathSync(value))
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}

export { EXIT, DacotaError, Ui, run }
