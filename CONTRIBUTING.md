# Contributing to Defleet

Read the [README](README.md), [configuration reference](docs/configuration.md) and [operations guide](docs/operations.md) first. Open a focused issue that explains the user-visible problem and a way to reproduce it. For code changes, use a separate branch/worktree and describe the resulting behavior in your pull request.

Run `bun test` and `bunx tsc --noEmit`. Add meaningful tests for behavior changes; for UI work, use an in-process browser script, verify phone and desktop layouts, and include screenshots. Keep fixture names, addresses and data fictitious. Never commit a token or a private deployment's files.

For docs, run `bun scripts/check-doc-links.ts`; regenerate changed images with `bun scripts/shoot-readme.ts`. Each README command should be exercised by the install smoke test or recorded release checks. Keep long configuration and operational details in their reference guides, and leave the README usable by a first-time visitor.

## Release gate: a fresh install must work

Before a release or a public push, prove that a stranger's first install works. Run the gate on the exact tree you are about to publish (a git repository path or URL; it needs Docker):

```bash
scripts/verify-fresh-install.sh <path-or-url-of-the-tree-to-publish>
```

The script starts two throwaway Ubuntu containers and follows the README as a normal user: clone, `bun install`, `fleet hub init`, the web address, `/api/health` with and without the token, `fleet doctor`, a backup, and stopping a runner. The first container is bare (no optional tools, no init process). The second has `rsync`, `python3`, `sqlite3`, `ffmpeg` and `procps` and uses `--init`, and the whole test suite must pass there. It prints one PASS or FAIL line per step and ends with `RESULT: PASS` or `RESULT: FAIL`. It starts no real agent and calls no model. It leaves no container, volume or image behind except the base `ubuntu:24.04` image. Options: `--skip-tests`, `--root` (run the steps as root) and `--only bare|complete`. The cleanup check judges only this run (its containers are labelled `fleet-gate=<pid>`), so two gates can share one Docker host; do not run two full test suites at the same time, because the process-group tests use short timeouts and can fail under that load. A test that fails only in the bare container and is not explained by a named optional tool (ffmpeg, or rsync and sqlite3) fails the gate.

The gate requires network access from the Docker host and its containers. For the UI smoke check, the container downloads Node.js from `nodejs.org`, installs Playwright from the npm registry (`registry.npmjs.org`), and downloads the matching Chromium build from the Playwright CDN. Those tools are installed only inside the throwaway container. The gate cannot run on an air-gapped Docker host.

By contributing, you agree that your contribution is available under the project's [MIT license](LICENSE). Provider accounts, third-party tools and dependencies remain subject to their own terms.
