import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packDir } from "../src/embedded.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TARGETS: Record<string, string> = {
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64",
};

function hostTarget(): string {
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `${os}-${arch}`;
}

function bunExec(args: string[]): void {
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
}

function buildRuntimePack(stageDir: string): string {
  const runtimeDir = path.join(stageDir, "runtime");
  mkdirSync(path.join(runtimeDir, "plugin", "extensions"), { recursive: true });

  // Pre-bundle seidroid's extension and plugin extensions so pi's loader needs no extra node_modules.
  bunExec(["build", "--target=bun", "--format=esm", "--external", "@earendil-works/pi-coding-agent", "src/extension.ts", "--outfile", path.join(runtimeDir, "extension.mjs")]);
  bunExec(["build", "--target=bun", "--format=esm", "plugin/extensions/ergo.ts", "--outfile", path.join(runtimeDir, "plugin", "extensions", "ergo.mjs")]);
  bunExec(["build", "--target=bun", "--format=esm", "plugin/extensions/settle.ts", "--outfile", path.join(runtimeDir, "plugin", "extensions", "settle.mjs")]);

  const pluginPkg = JSON.parse(readFileSync(path.join(ROOT, "plugin", "package.json"), "utf8"));
  if (Array.isArray(pluginPkg.pi?.extensions)) {
    pluginPkg.pi.extensions = pluginPkg.pi.extensions.map((p: string) => p.replace(/\.ts$/, ".mjs"));
  }
  writeFileSync(path.join(runtimeDir, "plugin", "package.json"), `${JSON.stringify(pluginPkg, null, 2)}\n`);

  // Copy prompt templates used by both seidroid and the settle extension.
  cpSync(path.join(ROOT, "prompts"), path.join(runtimeDir, "prompts"), { recursive: true });

  // Copy pi's pre-bundled CLI/chunks and its WASM dependencies (QuickJS WASI and photon).
  const piSrc = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
  const piDst = path.join(runtimeDir, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(piDst, { recursive: true });
  const piPkg = JSON.parse(readFileSync(path.join(piSrc, "package.json"), "utf8"));
  piPkg.main = "./dist/bundle/index.js";
  if (piPkg.exports?.["."]?.import) piPkg.exports["."].import = "./dist/bundle/index.js";
  writeFileSync(path.join(piDst, "package.json"), `${JSON.stringify(piPkg, null, 2)}\n`);
  cpSync(path.join(piSrc, "dist", "bundle"), path.join(piDst, "dist", "bundle"), { recursive: true });
  cpSync(path.join(ROOT, "node_modules", "quickjs-wasi"), path.join(runtimeDir, "node_modules", "quickjs-wasi"), { recursive: true });
  cpSync(path.join(ROOT, "node_modules", "@silvia-odwyer", "photon-node"), path.join(runtimeDir, "node_modules", "@silvia-odwyer", "photon-node"), { recursive: true });

  const packFile = path.join(stageDir, "runtime.pack.gz");
  writeFileSync(packFile, packDir(runtimeDir));
  return packFile;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      all: { type: "boolean", default: false },
      "out-dir": { type: "string", default: "dist" },
    },
  });

  const outDir = path.resolve(ROOT, values["out-dir"]!);
  mkdirSync(outDir, { recursive: true });

  const selected = values.all
    ? Object.keys(TARGETS)
    : [values.target === "host" || !values.target ? hostTarget() : values.target];

  for (const t of selected) {
    if (!Object.hasOwn(TARGETS, t)) {
      throw new Error(`unknown target ${JSON.stringify(t)}; expected one of ${Object.keys(TARGETS).join(", ")}`);
    }
  }

  const stageDir = mkdtempSync(path.join(tmpdir(), "seidroid-build-"));
  try {
    const packFile = buildRuntimePack(stageDir);
    const entryFile = path.join(stageDir, "cli-entry.ts");
    const relEmbedded = path.relative(stageDir, path.join(ROOT, "src", "embedded.ts")).split(path.sep).join("/");
    const relCli = path.relative(stageDir, path.join(ROOT, "src", "cli.ts")).split(path.sep).join("/");
    writeFileSync(
      entryFile,
      [
        `import packPath from "./${path.basename(packFile)}" with { type: "file" };`,
        `import { registerEmbeddedRuntime } from ${JSON.stringify(relEmbedded)};`,
        `registerEmbeddedRuntime(packPath);`,
        `const { runCli } = await import(${JSON.stringify(relCli)});`,
        `process.exitCode = await runCli(process.argv.slice(2));`,
        "",
      ].join("\n"),
    );

    const sums: string[] = [];
    for (const t of selected) {
      const name = selected.length === 1 && !values.all && !values.target ? "seidroid" : `seidroid-${t}`;
      const outFile = path.join(outDir, name);
      bunExec([
        "build",
        "--compile",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
        `--target=${TARGETS[t]}`,
        entryFile,
        "--outfile",
        outFile,
      ]);
      const data = readFileSync(outFile);
      const digest = createHash("sha256").update(data).digest("hex");
      const mb = (statSync(outFile).size / (1024 * 1024)).toFixed(1);
      console.log(`${name}: ${mb} MiB (sha256:${digest.slice(0, 12)})`);
      sums.push(`${digest}  ${name}`);
    }
    if (selected.length > 1 || values.all) {
      writeFileSync(path.join(outDir, "SHA256SUMS"), `${sums.join("\n")}\n`);
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

main();
