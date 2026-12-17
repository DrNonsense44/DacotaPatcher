# DacotaPatcher

**A small CLI for shipping desktop apps with GitHub Actions.**

Run `dacota 1.2.3` to bump the version, run your checks, and push the release commit and tag together. Dacota then watches the matching build and checks that the expected installers, signature files, and `latest.json` are published.

[Quick start](#quick-start) · [Project requirements](#project-requirements) · [MIT license](LICENSE)

## Quick start

Install from source with Node.js 22.12+, Git, and an authenticated [GitHub CLI](https://cli.github.com/).

```sh
git clone https://github.com/DrNonsense44/DacotaPatcher.git
cd DacotaPatcher
npm ci
npm link
```

In the project you want to release:

```sh
dacota 1.2.3 --dry-run   # Preview the release without changing files or pushing
dacota 1.2.3             # Start or resume the release
```

If a release is interrupted, rerun the same version to continue. Dacota never force-pushes, moves tags, or replaces release assets.

## Project requirements

- A public GitHub `origin`, push access, and a clean checkout of the default branch (`main` unless configured otherwise).
- `package.json`, `package-lock.json`, and an `npm run check` script.
- One release workflow with `v*` under `on.push.tags`, a `release` job, `contents: write`, and desktop build commands with `--bundles`. The workflow builds and publishes the assets; Dacota monitors and verifies them.

`--dry-run` still checks GitHub access. It does not run the project's checks or publish anything.

<details>
<summary>Jujutsu and release notes</summary>

**Jujutsu:** Both colocated and standalone workspaces are supported. After saving and pushing your work, run `jj git fetch` and `jj new main@origin`, then run `dacota` as usual. A detached Git HEAD is normal here.

**Release notes:** Put UTF-8 Markdown in `release_notes.md` at the target project's root. Dacota uses a snapshot of the file to update the GitHub release description after verification. It clears the file only after publication and leaves edits made during the build intact. Add `/release_notes.md` to the target project's `.gitignore` if you want to keep it local.

</details>

## Development

```sh
npm ci
npm test
```

The test suite uses real local Git and Jujutsu repositories. Install `jj` to run the full suite.
