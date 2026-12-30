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

A review a push starts runs only when both the pull request's author and whoever pushed are on
the team or in `allowed-bots`; otherwise it is skipped, and a team member can ask for it by comment.
No review started this way, or by opening, reopening or turning ready, is published once anyone
else pushes. The service must allow the bots too.

## Layout

| Path | What it is |
|---|---|
| `src/verdict.ts` | The review contract: the `submit_review` schema, and how a submission becomes the recorded decision, check conclusion, placeable findings and thread plan. |
| `src/accepted.ts` | The base branch's accepted pre-existing conditions, read from its guidelines. |
| `test/` | Tests, ported from the current review driver's. |
| `chart/` | The Helm chart for the service, published to `oci://ghcr.io/sei-protocol/charts` with the image. |

## The scouts

In a standard review, each model in `scout-models` reads the diff on its own as a cross-check
(`openai/gpt-6.2-sol` by default). A scout reads at `thinking` unless its entry ends in a level,
as in `google-vertex/gemini-4-neon:medium`. Only a last `:` part that is a pi thinking level counts
as one, since model ids such as Bedrock's `...-v1:0` hold `:` too, and a last part of letters that
is no level fails the job. Each scout may read for `scout-timeout-minutes`, 10 by default and never
more than the review may take; one still reading then is stopped, and the review goes on with the
others, saying that cross-check was cut off for time. Each scout's `run.json` records its thinking
level and, when it was cut off, that it timed out.

Deep reviews use a dedicated scout instead. It starts from the full diff every time and
checks the behavior callers, documentation and tests rely on against the read-only source
tree. It neither uses nor replaces cached standard readings. The reviewer checks each
claim against the code before deciding whether it holds and still reviews the whole change.

## The review's shell

The review and replies get a shell where each command the model runs is sandboxed in the
reviewed tree without the network. For public Go repositories with a root `go.mod` and no custom
`prepare`, `go-toolchain` (`auto` by default; `on` to opt in for private repos or with `prepare`,
`off` to disable) installs the Go version pinned by `go.mod` (or `go.work`, taking the higher
`toolchain`/`go` version), restores any default-branch `seidroid-go-mod-*` cache, pre-downloads
missing modules inside a read-only-tree sandbox while the scouts read (replies are restore-only so
comments never block on a cold download, and `pull_request` runs do not save per-PR module caches so
open PRs cannot exhaust the Actions cache quota), and mounts the cache read-only during offline
steps with `GOPROXY=off`, `GOSUMDB=off`, and `GOTOOLCHAIN=local`. A caller's `prepare` runs first in
that tree with the network, to fetch what building it needs, such as `cargo fetch --locked`, or to
configure `go env -w GOPRIVATE=...` in the shared sandbox home before `go mod download` runs under
`go-toolchain: on`. A review also runs `warm`, if set, after `prepare` and module download, offline
in the review's sandbox, to build the tree while the scouts read: `cargo test --workspace --no-run
--offline` for a Rust workspace, or `go test -run '^$' ./...` for Go. Warm stops when the scouts'
time is up. The review waits for both before it starts, and neither failing changes its verdict;
`shell.json` in the run records says how each went.

Callers whose builds or caches exhaust the ~14 GB free on GitHub-hosted Ubuntu runners (such as
Rust workspaces) can set `free-disk-space: true` to remove unused preinstalled toolchains and prune
Docker images before checkout in `review` and `reply`. It defaults to `false` because the cleanup
takes 2–3 minutes per run.

To warm reviews and enable Go modules in `reply` without per-PR cache growth, a caller can seed the
default-branch cache on pushes to `main` using the exact path (`${{ runner.temp }}/seidroid-go/mod`)
and key (`seidroid-go-mod-${{ runner.os }}-${{ runner.arch }}-<version>-${{ hashFiles('go.mod', 'go.sum') }}`,
where `<version>` is the `toolchain goX.Y[.Z]` or `go X.Y[.Z]` version from `go.mod` / `go.work`):

```yaml
on:
  push:
    branches: [main]
    paths: [go.mod, go.sum, go.work]
permissions: { contents: read }
jobs:
  seed-seidroid-go-cache:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with: { persist-credentials: false }
      - id: ver
        run: |
          ver() { awk '/^[[:space:]]*toolchain[[:space:]]+go[0-9]+\.[0-9]+/{sub(/^go/,"",$2); t=$2} /^[[:space:]]*go[[:space:]]+[0-9]+\.[0-9]+/{if(!g) g=$2} END{print (t?t:g)}' "$1"; }
          v=$(ver go.mod)
          if [ -f go.work ]; then w=$(ver go.work); [ -n "$w" ] && v=$(printf '%s\n%s\n' "$v" "$w" | sort -V | tail -n1); fi
          echo "version=$v" >> "$GITHUB_OUTPUT"
      - uses: actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0
        with: { go-version: "${{ steps.ver.outputs.version }}", cache: false }
      - id: cache
        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: ${{ runner.temp }}/seidroid-go/mod
          key: seidroid-go-mod-${{ runner.os }}-${{ runner.arch }}-${{ steps.ver.outputs.version }}-${{ hashFiles('go.mod', 'go.sum') }}
      - if: steps.cache.outputs.cache-hit != 'true'
        env:
          GOMODCACHE: ${{ runner.temp }}/seidroid-go/mod
          GOFLAGS: -modcacherw
          GOTOOLCHAIN: local
        run: go mod download
```

## Approval

With `approve-on-success`, a clean review approves when the pull request's author is on the
team, for the reviews a push, opening or turning ready starts, or when a team member asked for
the review by commenting `@seidroid review`. A review an allowed bot asks for, or one of an
allowed bot's pull request that no team member asked for, posts as a comment. Callers that also
set `require-verified-commits: true` get an approval only when every commit on the pull request
since the App's last approval there carries a signature GitHub verified, committed by a team
member. Callers that do not send it, such as v0.3.4, approve as if it were off.

## Local review

Developers and agents can request a review of unpushed local changes without opening a pull request
or exposing code in public GitHub Actions logs:

```sh
seidroid review --local [--base <ref>] [--staged] [--resume <id>] [--deep] [--ask "..."] [--json] [--no-wait]
```

Nothing runs on the developer's machine except git patch generation and polling. By default the CLI
computes the merge base with `origin`'s default branch (which must exist on `origin`), builds a
binary-safe patch (`git diff --binary`) covering all local commits, uncommitted changes, untracked
files, and binary files (or staged changes only with `--staged`), enforces a 4 MiB patch cap, and
uploads it to `POST /local` using the developer's GitHub user token.

The service stores the patch in its private S3 bucket under `review/<env>/local/`, applies the
per-repository daily deep cap, and dispatches the private runner workflow in `sei-protocol/platform`
(`.github/workflows/seidroid-local.yml`) with a signed ticket bound to the request ID, repository,
base SHA, patch SHA-256, tier, and requester. The reusable workflow
(`.github/workflows/local-review.yml`) checks out the target repository at the base SHA with a
short-lived `contents: read` App installation token, fetches and verifies the patch, runs the
scouts and Opus review inside `bwrap` via OIDC model federation, reports only the verdict back to
the service, and deletes the patch from S3. No reviews, checks, comments, reactions, or artifacts
are created on GitHub.

`--wait` is enabled by default; the CLI polls `GET /local?id=<id>` (authorized only to the
requester) and prints the verdict locally. Exit codes are `0` (clean or queued with `--no-wait`),
`2` (blockers / request changes), and `1` (error).

## Programmatic CI trigger

Agents and scripts can request a CI review without posting a PR comment via `POST /trigger` on
the seidroid service or the CLI wrapper:

```sh
seidroid review <pr> [--repo <owner/repo>] [--deep] [--ask "..."] [--head <sha>] [--wait] [--json]
```

Authentication uses a GitHub user token (`SEIDROID_GITHUB_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, or
`gh auth token`) — a fine-grained PAT or user-to-server token with read access to the target
repository and its pull requests (no-permission tokens are rejected). The service verifies the
token via `GET /user` and checks that it can read the target repository and pull request before
using App permissions. The login must be a human active member of the configured team; GitHub App
installation tokens and bot accounts are rejected. The service enforces the same admission rules as
comment triggers (open non-fork PRs, `ai: skip-review`, per-repository daily deep cap with
downgrade to standard) and deduplicates heads that are already reviewed or have a review in flight.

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

## Development

Node 24 runs the TypeScript directly, so there is no build step.

```sh
npm ci
npm run typecheck
npm test
```
