import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { formatTriggerResult, parsePrArg, triggerExitCode, triggerReview, type TriggerOptions, type TriggerResult } from "./trigger.ts";

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliDeps {
  triggerReview?: (opts: TriggerOptions) => Promise<TriggerResult>;
}

const USAGE = `Usage:
  seidroid review <pr> [options]

Options:
  <pr>                   Pull request number, owner/repo#pr, or GitHub PR URL
  --repo <owner/repo>    Repository override (default: inferred from git origin)
  --head <sha>           Require the pull request head to match this commit SHA
  --deep                 Run deep review tier
  --ask <text>           Focus question or instructions for the review
  --wait                 Wait for the dispatched workflow run to complete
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
      options: {
        deep: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        ask: { type: "string" },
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

  if (positionals.length !== 1) {
    io.stderr("Error: seidroid review requires a pull request number or URL\n");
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
