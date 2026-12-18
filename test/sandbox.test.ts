import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bwrapArgs, canSandbox, sandboxed } from "../src/sandbox.ts";

test("bwrapArgs mounts roBinds read-only, rwBinds writable, keeps .git read-only last, and appends env after clearenv", () => {
  const args = bwrapArgs({
    work: "/w/tree",
    readOnly: "/w",
    roBinds: ["/cache/mod"],
    rwBinds: ["/cache/out"],
    env: { GOPROXY: "off", GOTOOLCHAIN: "local" },
    home: "/h",
    path: "/usr/bin:/bin",
  });
  const roIdx = args.indexOf("/cache/mod");
  const rwIdx = args.indexOf("/cache/out");
  const gitIdx = args.indexOf("/w/tree/.git");
  const clearIdx = args.indexOf("--clearenv");
  const proxyIdx = args.indexOf("GOPROXY");
  const homeIdx = args.indexOf("/h");
  const workIdx = args.indexOf("/w/tree");
  assert.equal(args[roIdx - 1], "--ro-bind");
  assert.equal(args[rwIdx - 1], "--bind");
  assert.ok(roIdx > homeIdx && roIdx > workIdx && roIdx > rwIdx, "roBinds must come after writable binds");
  assert.ok(gitIdx > roIdx, ".git read-only bind must come last");
  assert.ok(proxyIdx > clearIdx, "extra env must come after --clearenv");
  assert.equal(args[proxyIdx + 1], "off");
  assert.equal(args[args.indexOf("GOTOOLCHAIN") + 1], "local");

  const roWork = bwrapArgs({ work: "/w/tree", readOnlyWork: true, home: "/h", path: "/usr/bin:/bin" });
  assert.equal(roWork[roWork.indexOf("/w/tree") - 1], "--ro-bind");
});

test("a sandboxed command sees no credential, network, process or file outside its jail, and cannot change the checkout's git metadata", { skip: !canSandbox() && "bubblewrap cannot sandbox here" }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "jail-"));
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  mkdirSync(path.join(work, ".git"), { recursive: true });
  mkdirSync(home);
  writeFileSync(path.join(root, "token"), "secret");
  const jail = { work, home, path: process.env.PATH! };
  const sh = (command: string) =>
    spawnSync("bash", ["-c", sandboxed(command, jail)], { env: { PATH: process.env.PATH, SECRET: "s3cr3t" }, encoding: "utf8" });

  const r = sh(`echo "it's $PWD"; env; tr '\\0' '\\n' </proc/1/environ; awk -F: 'NR>2{print "if"$1}' /proc/net/dev; ls /proc | grep -c '^[0-9]'; touch out "$HOME/cache"; cat ${root}/token; touch /usr/x .git/config`);
  assert.match(r.stdout, new RegExp(`^it's ${work}$`, "m"));
  assert.doesNotMatch(r.stdout, /s3cr3t|secret/);
  assert.deepEqual(r.stdout.match(/^if.*$/gm)?.map((l) => l.replace(/\s/g, "")), ["iflo"]);
  assert.ok(Number(r.stdout.match(/^(\d+)$/m)?.[1]) < 5, "host processes are visible");
  assert.ok(spawnSync("test", ["-f", path.join(work, "out")]).status === 0 && spawnSync("test", ["-f", path.join(home, "cache")]).status === 0);
  assert.match(r.stderr, /token: No such file/);
  assert.match(r.stderr, /\/usr\/x'?: Read-only file system/);
  assert.match(r.stderr, /\.git\/config'?: Read-only file system/);
  assert.equal(sh("exit 3").status, 3);
});
