import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export interface EmbeddedRuntimePaths {
  root: string;
  extension: string;
  plugin: string;
  pi: string;
  prompts: string;
}

const MAGIC = Buffer.from("SDPK0001", "ascii");
const READY = ".ready";

let registeredPackPath: string | undefined;
let cachedPaths: EmbeddedRuntimePaths | undefined;

/** registerEmbeddedRuntime registers the Bun-embedded runtime archive path inside a compiled CLI binary. */
export function registerEmbeddedRuntime(packPath: string | undefined): void {
  registeredPackPath = packPath;
  cachedPaths = undefined;
}

/** isCompiledBinary reports whether this process is running from a compiled single-binary CLI. */
export function isCompiledBinary(): boolean {
  return registeredPackPath !== undefined;
}

/** packDir archives all regular files under srcDir into a gzip-compressed binary buffer. */
export function packDir(srcDir: string): Buffer {
  const chunks: Buffer[] = [MAGIC];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, nextRel);
      } else if (entry.isFile()) {
        const nameBuf = Buffer.from(nextRel, "utf8");
        const data = readFileSync(full);
        const mode = statSync(full).mode & 0o777;
        const header = Buffer.alloc(12);
        header.writeUInt32BE(nameBuf.length, 0);
        header.writeUInt32BE(mode, 4);
        header.writeUInt32BE(data.length, 8);
        chunks.push(header, nameBuf, data);
      }
    }
  };
  walk(srcDir, "");
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

/** unpackTo extracts a packDir archive into destDir, rejecting any path that escapes destDir. */
export function unpackTo(packed: Buffer, destDir: string): void {
  const raw = gunzipSync(packed);
  if (raw.length < MAGIC.length || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("corrupt embedded runtime archive");
  }
  const root = path.resolve(destDir);
  mkdirSync(root, { recursive: true });
  let off = MAGIC.length;
  while (off < raw.length) {
    if (off + 12 > raw.length) throw new Error("truncated embedded runtime header");
    const nameLen = raw.readUInt32BE(off);
    const mode = raw.readUInt32BE(off + 4);
    const dataLen = raw.readUInt32BE(off + 8);
    off += 12;
    if (off + nameLen + dataLen > raw.length) throw new Error("truncated embedded runtime entry");
    const rel = raw.subarray(off, off + nameLen).toString("utf8");
    off += nameLen;
    const data = raw.subarray(off, off + dataLen);
    off += dataLen;
    const target = path.resolve(root, rel);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error(`embedded runtime path escapes destination: ${rel}`);
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data);
    if (mode) chmodSync(target, mode);
  }
}

function cacheParent(): string {
  const base = process.env.SEIDROID_CACHE_DIR || process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  try {
    const dir = path.join(base, "seidroid");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    const dir = path.join(tmpdir(), `seidroid-cache-${uid}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
}

/** ensureEmbeddedRuntime extracts the embedded pi/plugin/prompts runtime once to a content-hashed cache dir. */
export function ensureEmbeddedRuntime(): EmbeddedRuntimePaths | undefined {
  if (!registeredPackPath) return undefined;
  if (cachedPaths) return cachedPaths;
  const packed = readFileSync(registeredPackPath);
  const hash = createHash("sha256").update(packed).digest("hex").slice(0, 16);
  const parent = cacheParent();
  const root = path.join(parent, `runtime-${hash}`);
  const ready = path.join(root, READY);
  if (!existsSync(ready)) {
    const staging = path.join(parent, `.runtime-${hash}-${process.pid}-${randomBytes(4).toString("hex")}`);
    try {
      unpackTo(packed, staging);
      writeFileSync(path.join(staging, READY), `${hash}\n`);
      try {
        renameSync(staging, root);
      } catch {
        if (!existsSync(ready)) throw new Error(`could not place runtime at ${root}`);
        rmSync(staging, { recursive: true, force: true });
      }
    } catch (e) {
      rmSync(staging, { recursive: true, force: true });
      throw e;
    }
  }
  cachedPaths = {
    root,
    extension: path.join(root, "extension.mjs"),
    plugin: path.join(root, "plugin"),
    pi: path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    prompts: path.join(root, "prompts"),
  };
  return cachedPaths;
}
