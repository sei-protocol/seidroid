import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** Where a runner keeps what a command must not see: other users' homes, runtime sockets such as Docker's, and scratch disks. */
const HIDDEN = ["/tmp", "/home", "/root", "/run", "/mnt"];

export interface Jail {
  /** work is the directory the command may change, besides home. */
  work: string;
  /** readOnlyWork mounts work read-only instead of writable (e.g. for dependency downloads that must not mutate the tree). */
  readOnlyWork?: boolean;
  /** readOnly is a directory around work the command may read but not change. */
  readOnly?: string;
  /** roBinds are additional host paths mounted read-only inside the sandbox. */
  roBinds?: readonly string[];
  /** rwBinds are additional host paths mounted writable inside the sandbox. */
  rwBinds?: readonly string[];
  /** env sets additional environment variables inside the sandbox after --clearenv. */
  env?: Readonly<Record<string, string>>;
  home: string;
  path: string;
  /** net shares the runner's network, for fetching dependencies before the review. */
  net?: boolean;
}

/**
 * bwrapArgs confines a command with bubblewrap: the machine read-only, its runtime and homes
 * hidden except readOnly, only work, home, rwBinds and a fresh /tmp writable but work's .git read-only,
 * no other process visible, an empty environment, and no network unless net is set.
 */
export function bwrapArgs(j: Jail, cwd = j.work): string[] {
  return [
    "--unshare-all", ...(j.net ? ["--share-net"] : []), "--die-with-parent", "--new-session",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    ...HIDDEN.filter((d) => existsSync(d)).flatMap((d) => ["--tmpfs", d]),
    ...(j.net ? ["--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve"] : []),
    ...(j.readOnly ? ["--ro-bind", j.readOnly, j.readOnly] : []),
    "--bind", j.home, j.home, j.readOnlyWork ? "--ro-bind" : "--bind", j.work, j.work,
    ...(j.rwBinds ?? []).flatMap((d) => ["--bind", d, d]),
    ...(j.roBinds ?? []).flatMap((d) => ["--ro-bind", d, d]),
    "--ro-bind-try", path.join(j.work, ".git"), path.join(j.work, ".git"), "--chdir", cwd,
    "--clearenv", "--setenv", "PATH", j.path, "--setenv", "HOME", j.home, "--setenv", "TMPDIR", "/tmp", "--setenv", "LANG", "C.UTF-8",
    ...Object.entries(j.env ?? {}).flatMap(([k, v]) => ["--setenv", k, v]),
  ];
}

/** COMMAND_SECONDS is the longest a sandboxed command may run, whatever timeout the model asks for. */
export const COMMAND_SECONDS = 300;

/** commandTimeout is the timeout a sandboxed command runs with: the one asked for, at most COMMAND_SECONDS. */
export const commandTimeout = (asked: unknown): number =>
  typeof asked === "number" && asked > 0 && asked < COMMAND_SECONDS ? asked : COMMAND_SECONDS;

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** sandboxed is a shell command line that runs command under bwrapArgs, starting bwrap with only PATH, as its init keeps the environment it started with. */
export const sandboxed = (command: string, j: Jail, cwd = j.work): string =>
  ["exec", "env", "-i", `PATH=${j.path}`, "bwrap", ...bwrapArgs(j, cwd), "bash", "-c", command].map((a, i) => (i < 3 ? a : quote(a))).join(" ");

/** canSandbox reports whether bubblewrap can make its namespaces here. */
export const canSandbox = (): boolean =>
  spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"], { stdio: "ignore" }).status === 0;
