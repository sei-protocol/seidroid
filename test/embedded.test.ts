import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { ensureEmbeddedRuntime, isCompiledBinary, packDir, registerEmbeddedRuntime, unpackTo } from "../src/embedded.ts";

describe("embedded runtime archive", () => {
  it("packs and unpacks nested files preserving contents and executable mode", () => {
    const work = mkdtempSync(path.join(tmpdir(), "seidroid-emb-"));
    try {
      const src = path.join(work, "src");
      const dst = path.join(work, "dst");
      mkdirSync(path.join(src, "nested", "bin"), { recursive: true });
      writeFileSync(path.join(src, "a.txt"), "hello\n");
      const binPath = path.join(src, "nested", "bin", "run.sh");
      writeFileSync(binPath, "#!/bin/sh\necho ok\n");
      chmodSync(binPath, 0o755);

      const packed = packDir(src);
      unpackTo(packed, dst);

      assert.equal(readFileSync(path.join(dst, "a.txt"), "utf8"), "hello\n");
      assert.equal(readFileSync(path.join(dst, "nested", "bin", "run.sh"), "utf8"), "#!/bin/sh\necho ok\n");
      assert.equal(statSync(path.join(dst, "nested", "bin", "run.sh")).mode & 0o111, 0o111);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("rejects corrupt headers and path-traversal entries", () => {
    const work = mkdtempSync(path.join(tmpdir(), "seidroid-emb-bad-"));
    try {
      assert.throws(() => unpackTo(gzipSync(Buffer.from("BADMAGIC")), path.join(work, "out1")), /corrupt/);

      const magic = Buffer.from("SDPK0001", "ascii");
      const evilName = Buffer.from("../escape.txt", "utf8");
      const data = Buffer.from("nope", "utf8");
      const header = Buffer.alloc(12);
      header.writeUInt32BE(evilName.length, 0);
      header.writeUInt32BE(0o644, 4);
      header.writeUInt32BE(data.length, 8);
      const evil = gzipSync(Buffer.concat([magic, header, evilName, data]));

      assert.throws(() => unpackTo(evil, path.join(work, "out2")), /escapes destination/);
      assert.equal(existsSync(path.join(work, "escape.txt")), false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("extracts registered runtime once into SEIDROID_CACHE_DIR and reuses it", () => {
    const work = mkdtempSync(path.join(tmpdir(), "seidroid-emb-cache-"));
    const prevCache = process.env.SEIDROID_CACHE_DIR;
    try {
      const src = path.join(work, "runtime");
      mkdirSync(path.join(src, "prompts"), { recursive: true });
      writeFileSync(path.join(src, "extension.mjs"), "export default () => {};\n");
      writeFileSync(path.join(src, "prompts", "review.md"), "review\n");
      const packPath = path.join(work, "runtime.pack.gz");
      writeFileSync(packPath, packDir(src));

      process.env.SEIDROID_CACHE_DIR = path.join(work, "cache");
      registerEmbeddedRuntime(packPath);
      assert.equal(isCompiledBinary(), true);

      const first = ensureEmbeddedRuntime();
      assert.ok(first);
      assert.equal(existsSync(first.extension), true);
      assert.equal(readFileSync(path.join(first.prompts, "review.md"), "utf8"), "review\n");
      assert.equal(existsSync(path.join(first.root, ".ready")), true);

      const second = ensureEmbeddedRuntime();
      assert.deepEqual(second, first);
    } finally {
      // Reset module state so other tests run in normal source mode.
      registerEmbeddedRuntime(undefined);
      if (prevCache === undefined) delete process.env.SEIDROID_CACHE_DIR;
      else process.env.SEIDROID_CACHE_DIR = prevCache;
      rmSync(work, { recursive: true, force: true });
    }
  });
});
