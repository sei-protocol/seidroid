import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { formatLocalReview, localExitCode, runLocalReview, type LocalReviewOptions, type LocalReviewResponse } from "./local.ts";
import { formatTriggerResult, parsePrArg, triggerExitCode, triggerReview, type TriggerOptions, type TriggerResult } from "./trigger.ts";

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliDeps {
  triggerReview?: (opts: TriggerOptions) => Promise<TriggerResult>;
  runLocalReview?: (opts: LocalReviewOptions) => Promise<LocalReviewResponse>;
}

const USAGE = `Usage:
  seidroid review --local [options]
  seidroid review <pr> [options]

Local review options (--local):
  --local                Upload local patch for private CI review and print verdict locally
  --base <ref>           Base ref for merge-base (default: origin's default branch)
  --staged               Review only staged changes (requires HEAD to exist on origin)
  --resume <id>          Resume polling an existing local review by id without re-uploading
  --wait / --no-wait     Wait for the verdict (default: on for --local, off for <pr>)

Pull request options (<pr>):
  <pr>                   Pull request number, owner/repo#pr, or GitHub PR URL
  --head <sha>           Require the pull request head to match this commit SHA

Common options:
  --repo <owner/repo>    Repository override (default: inferred from git origin)
  --deep                 Run deep review tier
  --ask <text>           Focus question or instructions for the review
  --service <url>        Seidroid service URL (default: $SEIDROID_SERVICE_URL)
  --json                 Write structured JSON to stdout (progress to stderr)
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
      allowNegative: true,
      options: {
        local: { type: "boolean", default: false },
        base: { type: "string" },
        staged: { type: "boolean", default: false },
        resume: { type: "string" },
        deep: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        ask: { type: "string" },
        repo: { type: "string" },
        head: { type: "string" },
        wait: { type: "boolean" },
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
      io.stderr("Error: --local does not take a pull request argument\n");
      return 1;
    }
    if (typeof values.head === "string") {
      io.stderr("Error: --head cannot be combined with --local\n");
      return 1;
    }
    if (typeof values.resume === "string" && (values.staged || typeof values.base === "string")) {
      io.stderr("Error: --resume cannot be combined with --base or --staged\n");
      return 1;
    }
    try {
      const exec = deps.runLocalReview ?? runLocalReview;
      const res = await exec({
        repo: typeof values.repo === "string" ? values.repo : undefined,
        base: typeof values.base === "string" ? values.base : undefined,
        staged: Boolean(values.staged),
        resume: typeof values.resume === "string" ? values.resume : undefined,
        deep: Boolean(values.deep),
        ask: typeof values.ask === "string" ? values.ask : undefined,
        wait: values.wait === undefined ? true : Boolean(values.wait),
        serviceUrl: typeof values.service === "string" ? values.service : undefined,
        log: (line) => io.stderr(`${line}\n`),
      });
      if (values.json) {
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        io.stdout(`${formatLocalReview(res)}\n`);
      }
      return localExitCode(res);
    } catch (e) {
      io.stderr(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }

  if (values.staged || typeof values.base === "string" || typeof values.resume === "string") {
    io.stderr("Error: --base, --staged, and --resume require --local\n");
    return 1;
  }

  if (positionals.length !== 1) {
    io.stderr("Error: seidroid review requires --local or a pull request number or URL\n");
    return 1;
  }

  try {
    const target = parsePrArg(positionals[0]!, typeof values.repo === "string" ? values.repo : undefined);
    const exec = deps.triggerReview ?? triggerReview;
    const result = await exec({
      repo: target.repo,
      pr: target.pr,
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
      io.stdout(`${formatTriggerResult(result)}\n`);
    }
    return triggerExitCode(result);
  } catch (e) {
    io.stderr(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
