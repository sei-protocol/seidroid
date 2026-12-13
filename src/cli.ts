import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isCompiledBinary } from "./embedded.ts";
import { exitCodeFor, formatLocalResult, localReview, type LocalReviewOptions, type LocalReviewResult } from "./local.ts";
import type { TriggerOptions, TriggerResult } from "./trigger.ts";

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliDeps {
  localReview?: (opts: LocalReviewOptions) => Promise<LocalReviewResult>;
  triggerReview?: (opts: TriggerOptions) => Promise<TriggerResult>;
}

const USAGE = `Usage:
  seidroid review --local [options]
  seidroid review <pr> [options]

Local options:
  --local                Review local changes without touching GitHub
  --base <ref>           Base ref for clean branch diff (default: origin's default branch)
  --staged               Review only staged changes
  --guidelines <path>    Path to repo guidelines file (default: REVIEW.md)
  --nits                 Include nit-level findings
  --timeout <seconds>    Review timeout in seconds (default: 1800)

Remote CI trigger options:
  <pr>                   Pull request number, owner/repo#pr, or GitHub PR URL
  --repo <owner/repo>    Repository override (default: inferred from git origin)
  --head <sha>           Require the pull request head to match this commit SHA
  --wait                 Wait for the dispatched workflow run to complete
  --service <url>        Seidroid service URL (default: $SEIDROID_SERVICE_URL)

Common options:
  --deep                 Run deep review tier
  --json                 Write structured JSON to stdout (progress to stderr)
  --ask <text>           Focus question or instructions for the review
  -h, --help             Show this help
`;

export async function runCli(
  argv: string[],
  io: CliIO = { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) },
  deps: CliDeps = {},
): Promise<number> {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    io.stdout(USAGE);
    return 0;
  }
  if (argv[0] !== "review") {
    io.stderr(`Unknown command: ${argv[0]}\n${USAGE}`);
    return 1;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        local: { type: "boolean", default: false },
        base: { type: "string" },
        staged: { type: "boolean", default: false },
        deep: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        ask: { type: "string" },
        guidelines: { type: "string" },
        nits: { type: "boolean", default: false },
        timeout: { type: "string" },
        repo: { type: "string" },
        head: { type: "string" },
        wait: { type: "boolean", default: false },
        service: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    io.stderr(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }

  if (values.local) {
    if (positionals.length > 0) {
      io.stderr(`Error: unexpected argument(s): ${positionals.join(" ")}\n`);
      return 1;
    }
    if (values.staged && values.base) {
      io.stderr("Error: --staged and --base cannot be combined\n");
      return 1;
    }
    if (values.wait || values.service || values.repo || values.head) {
      io.stderr("Error: --wait, --service, --repo, and --head cannot be combined with --local\n");
      return 1;
    }

    let timeoutMs: number | undefined;
    if (typeof values.timeout === "string") {
      const secs = Number(values.timeout);
      if (!Number.isFinite(secs) || secs <= 0) {
        io.stderr(`Error: --timeout must be a positive number of seconds, not ${JSON.stringify(values.timeout)}\n`);
        return 1;
      }
      timeoutMs = secs * 1000;
    }

    try {
      const exec = deps.localReview ?? localReview;
      const result = await exec({
        base: typeof values.base === "string" ? values.base : undefined,
        staged: Boolean(values.staged),
        deep: Boolean(values.deep),
        ask: typeof values.ask === "string" ? values.ask : undefined,
        guidelines: typeof values.guidelines === "string" ? values.guidelines : undefined,
        includeNits: Boolean(values.nits),
        timeoutMs,
        log: (line) => io.stderr(`${line}\n`),
      });
      if (values.json) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout(formatLocalResult(result));
      }
      return exitCodeFor(result);
    } catch (e) {
      io.stderr(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }

  if (positionals.length !== 1) {
    io.stderr(`Error: pass --local or a single <pr> argument\n${USAGE}`);
    return 1;
  }
  if (values.staged || values.base || values.guidelines || values.nits) {
    io.stderr("Error: --staged, --base, --guidelines, and --nits are only valid with --local\n");
    return 1;
  }

  try {
    const triggerMod = await import("./trigger.ts");
    const { repo, pr } = triggerMod.parsePrArg(positionals[0]!, typeof values.repo === "string" ? values.repo : undefined);
    const exec = deps.triggerReview ?? triggerMod.triggerReview;
    const result = await exec({
      repo,
      pr,
      deep: Boolean(values.deep),
      ask: typeof values.ask === "string" ? values.ask : undefined,
      head: typeof values.head === "string" ? values.head : undefined,
      wait: Boolean(values.wait),
      serviceUrl: typeof values.service === "string" ? values.service : undefined,
      log: (line) => io.stderr(`${line}\n`),
    });
    if (values.json) {
      io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout(triggerMod.formatTriggerResult(result));
    }
    return triggerMod.triggerExitCode(result);
  } catch (e) {
    io.stderr(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (!isCompiledBinary() && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
