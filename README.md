# seidroid

`seidroid[bot]` is Sei's AI reviewer for GitHub. This repository is the next generation of
its review: the same review contract, run in [pi](https://pi.dev) on the caller's GitHub
runner, with no session server, sandbox or teardown. One ref of this repository pins the
whole review.

It is in development, and runs beside the current review in
[`sei-protocol/uci`](https://github.com/sei-protocol/uci) without changing it.

## When it reviews

A pull request gets one review on its own, when it opens ready for review, turns ready or
reopens. After that, including after a change request, a team member or an allowed bot asks
for each review by commenting `@seidroid review`, unless the caller sets
`re-review-on-push: true`, which reviews every push.

## Layout

| Path | What it is |
|---|---|
| `src/verdict.ts` | The review contract: the `submit_review` schema, and how a submission becomes the recorded decision, check conclusion, placeable findings and thread plan. |
| `src/accepted.ts` | The base branch's accepted pre-existing conditions, read from its guidelines. |
| `test/` | Tests, ported from the current review driver's. |
| `chart/` | The Helm chart for the service, published to `oci://ghcr.io/sei-protocol/charts` with the image. |

## The scouts

Before the review, each model in `scout-models` reads the diff on its own as a cross-check
(`openai/gpt-6.2-sol` by default). A scout reads at `thinking` unless its entry ends in a level,
as in `google-vertex/gemini-4-neon:medium`. Only a last `:` part that is a pi thinking level counts
as one, since model ids such as Bedrock's `...-v1:0` hold `:` too, and a last part of letters that
is no level fails the job. Each scout may read for `scout-timeout-minutes`, 10 by default and never
more than the review may take; one still reading then is stopped, and the review goes on with the
others, saying that cross-check was cut off for time. Each scout's `run.json` records its thinking
level and, when it was cut off, that it timed out.

## The review's shell

The review and replies get a shell where each command the model runs is sandboxed in the
reviewed tree without the network. A caller's `prepare` runs first in that tree
with the network, to fetch what building it needs, such as `go mod download`. A review also runs
`warm`, if set, after `prepare` and offline in the review's sandbox, to build the tree while the
scouts read: `cargo test --workspace --no-run --offline` for a Rust workspace, or
`go test -run '^$' ./...` for Go. Warm stops when the scouts' time is up. The review waits for
both before it starts, and neither failing changes its verdict; `shell.json` in the run records
says how each went.

## Approval

With `approve-on-success`, a clean review approves when the pull request's author is on the
team, for the reviews a push, opening or turning ready starts, or when a team member asked for
the review by commenting `@seidroid review`. A review an allowed bot asks for, or one of an
allowed bot's pull request that no team member asked for, posts as a comment. Callers that also
set `require-verified-commits: true` get an approval only when every commit on the pull request
since the App's last approval there carries a signature GitHub verified, committed by a team
member. Callers that do not send it, such as v0.3.4, approve as if it were off.

## Local review

Developers and local agents can run seidroid locally without opening a pull request, pushing
a branch, or touching GitHub or the seidroid service:

```sh
seidroid review --local [--base <ref>] [--staged] [--deep] [--json] [--ask "..."]
```

It reviews the dirty working tree (tracked changes against `HEAD` plus untracked files), or
staged changes with `--staged`. When the working tree is clean, it reviews the current branch
against its merge-base with `--base` (origin's default branch by default). Repo guidelines
(`REVIEW.md`, or `--guidelines`) and accepted pre-existing conditions are read from the local
repository the same way CI does.

Local reviews use the same models as CI (`openai/gpt-6.2-sol` scout + `anthropic/claude-opus-5-5`
at `high` thinking, or fixed deep-tier models with `--deep`) with the developer's own credentials:
provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), ambient AWS SSO / credentials for
Bedrock, or ambient `gcloud` Application Default Credentials for Vertex. Scouts whose provider
credentials are not configured are skipped with a notice on stderr.

On Linux, the review shell runs inside `bwrap` without network access against a temporary copy of
the tree. Where `bwrap` is unavailable (such as macOS), seidroid prints a notice on stderr and
runs with read-only tools and no shell.

Output defaults to a human-readable summary with findings grouped by severity, wall time, and
cost. `--json` writes structured JSON to stdout and progress to stderr. Exit codes are `0`
(clean), `2` (blockers), and `1` (error).

### AGENTS.md snippet

Repositories can instruct local coding agents to run seidroid before pushing:

```markdown
## Pre-push review

Before pushing a branch or opening a pull request, run a local seidroid review and address any blockers:

    seidroid review --local --json

Exit code `0` means no blockers, `2` means blockers were found, and `1` means the run errored.
```

## Programmatic CI trigger

Agents and scripts can request a CI review without posting a PR comment via `POST /trigger` on
the seidroid service or the CLI wrapper:

```sh
seidroid review <pr> [--repo <owner/repo>] [--deep] [--ask "..."] [--head <sha>] [--wait] [--json]
```

Authentication uses a GitHub user token (`SEIDROID_GITHUB_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, or
`gh auth token`) — a fine-grained PAT or user-to-server token verified via `GET /user`. The login
must be a human active member of the configured team; GitHub App installation tokens and bot
accounts are rejected. The service enforces the same admission rules as comment triggers (open
non-fork PRs, `ai: skip-review`, per-repository daily deep cap with downgrade to standard) and
deduplicates heads that are already reviewed or have a review in flight.

When admitted, the service dispatches the repository's caller workflow on its default branch using
the seidroid App installation token and passes a short-lived signed ticket bound to the repository,
pull request, head SHA, tier, and requester. `/allow`, `/session`, and `/publish` verify that
ticket and require the run to be on the default branch, ignoring plain dispatch inputs and
attributing the run to the verified requester.

### Caller and App requirements

To enable `POST /trigger` on a repository:

1. Grant the seidroid GitHub App the **Actions: Read and write** (`actions: write`) repository
   permission so the service can call `workflow_dispatch`.
2. Add a `workflow_dispatch` trigger with the four inputs to the repository's `.github/workflows/seidroid.yml`:

```yaml
on:
  workflow_dispatch:
    inputs:
      pr:
        type: string
        required: true
      tier:
        type: string
        default: standard
      ask:
        type: string
        default: ''
      ticket:
        type: string
        required: true
```

## Install the CLI

Tagged releases (`vX.Y.Z`) attach standalone `seidroid` executables (no Node installation required)
and a `SHA256SUMS` file to the GitHub Release. Replace `VERSION` with a release tag such as
`v0.5.0`.

Linux (x64 or arm64):

```sh
VERSION=v0.5.0 ARCH=x64 # or arm64
curl -fsSLO "https://github.com/sei-protocol/seidroid/releases/download/${VERSION}/seidroid-linux-${ARCH}" \
  -O "https://github.com/sei-protocol/seidroid/releases/download/${VERSION}/SHA256SUMS" \
  && grep "seidroid-linux-${ARCH}$" SHA256SUMS | sha256sum -c - \
  && install -m 0755 "seidroid-linux-${ARCH}" /usr/local/bin/seidroid
```

macOS (Apple Silicon `arm64` or Intel `x64`):

```sh
VERSION=v0.5.0 ARCH=arm64 # or x64
curl -fsSLO "https://github.com/sei-protocol/seidroid/releases/download/${VERSION}/seidroid-darwin-${ARCH}" \
  -O "https://github.com/sei-protocol/seidroid/releases/download/${VERSION}/SHA256SUMS" \
  && grep "seidroid-darwin-${ARCH}$" SHA256SUMS | shasum -a 256 -c - \
  && install -m 0755 "seidroid-darwin-${ARCH}" /usr/local/bin/seidroid
```

macOS binaries are currently unsigned. If Gatekeeper blocks the downloaded executable, clear the
quarantine attribute after verifying its checksum:

```sh
xattr -d com.apple.quarantine /usr/local/bin/seidroid
```

To build a standalone executable from a local checkout (requires Bun):

```sh
npm run build:cli
```

## Development

Node 24 runs the TypeScript directly, so there is no build step.

```sh
npm ci
npm run typecheck
npm test
```
