import { execFileSync } from "node:child_process";
import { byteLength, clip } from "./text.ts";

/** MAX_AGENT_GUIDES is the UTF-8 byte budget for base-commit AGENTS.md/CLAUDE.md guides combined. */
export const MAX_AGENT_GUIDES = 48 * 1024;

/** MAX_BLOB_BYTES bounds any single guide blob read from git so an oversized file cannot exhaust memory. */
const MAX_BLOB_BYTES = 1024 * 1024;

/** MAX_SHIM_BYTES bounds a prose-only pointer to AGENTS.md inside a CLAUDE.md that imports @AGENTS.md. */
const MAX_SHIM_BYTES = 400;

const GUIDE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const AGENTS_IMPORT = /^\s*@(?:\.\/)?AGENTS\.md\s*$/im;
const AGENTS_IMPORT_GLOBAL = /^\s*@(?:\.\/)?AGENTS\.md\s*$/gim;
const LS_TREE_CHUNK = 500;
const SEP = "\n\n---\n\n";

export interface CandidateDir {
  /** dir is the repository-relative POSIX directory path, or "" for the repository root. */
  dir: string;
  /** minDist is the fewest directory hops from any changed file's directory to dir (Infinity when no paths changed). */
  minDist: number;
  /** depth is the number of path segments in dir (0 for root). */
  depth: number;
}

export interface GuideFile {
  path: string;
  content: string;
}

export interface SelectedGuides {
  text: string;
  included: string[];
  truncated?: string;
  omitted: string[];
}

interface BlobEntry {
  oid: string;
  size: number;
}

function normalizeRelPath(raw: string): string | undefined {
  const cleaned = raw.replace(/^\.\//, "");
  if (cleaned === "" || cleaned.startsWith("/")) return undefined;
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return undefined;
  return cleaned;
}

/**
 * ancestorDirs returns the repository root plus every ancestor directory of changedPaths,
 * ordered by nearest-to-change first, then deeper (more specific) directory, then path.
 */
export function ancestorDirs(changedPaths: readonly string[]): CandidateDir[] {
  const dists = new Map<string, number>();
  for (const raw of changedPaths) {
    const rel = normalizeRelPath(raw);
    if (!rel) continue;
    const parts = rel.split("/");
    parts.pop(); // file name -> parent directory segments
    for (let d = 0; ; d++) {
      const dir = parts.join("/");
      const prev = dists.get(dir);
      if (prev === undefined || d < prev) dists.set(dir, d);
      if (parts.length === 0) break;
      parts.pop();
    }
  }
  if (!dists.has("")) dists.set("", Infinity);
  return [...dists.entries()]
    .map(([dir, minDist]) => ({ dir, minDist, depth: dir === "" ? 0 : dir.split("/").length }))
    .sort((a, b) => a.minDist - b.minDist || b.depth - a.depth || a.dir.localeCompare(b.dir));
}

const normalizeNewlines = (s: string): string => s.replace(/\r\n/g, "\n");

/**
 * extractClaudeExtra returns the content of a CLAUDE.md file that adds value beyond an
 * AGENTS.md in the same directory, or undefined when it is empty, duplicates AGENTS.md,
 * or is only an @AGENTS.md import shim.
 */
export function extractClaudeExtra(claudeText: string, hasAgentsInDir: boolean, agentsText?: string): string | undefined {
  const trimmed = normalizeNewlines(claudeText).trim();
  if (trimmed === "") return undefined;
  if (!hasAgentsInDir) return trimmed;
  if (agentsText !== undefined && trimmed === normalizeNewlines(agentsText).trim()) return undefined;
  if (!AGENTS_IMPORT.test(trimmed)) return trimmed;
  const stripped = trimmed.replace(AGENTS_IMPORT_GLOBAL, "").replace(/\n{3,}/g, "\n\n").trim();
  if (stripped === "") return undefined;
  const body = stripped
    .split("\n")
    .filter((l) => !/^#\s+/.test(l) && l.trim() !== "")
    .join("\n")
    .trim();
  if (body === "") return undefined;
  const hasStructure = /^#{2,}\s/m.test(body) || /^\s*(?:[-*+]|\d+\.)\s/m.test(body) || /^\s*(?:```|~~~)/m.test(body);
  if (!hasStructure && /AGENTS\.md/i.test(body) && byteLength(body) <= MAX_SHIM_BYTES) return undefined;
  return stripped;
}

function formatCap(maxBytes: number): string {
  return maxBytes >= 1024 && maxBytes % 1024 === 0 ? `${maxBytes / 1024} KiB` : `${maxBytes} bytes`;
}

/**
 * selectGuides formats priority-ordered guide files into a single markdown block capped at
 * maxBytes (UTF-8), keeping earlier (nearest-to-change) files first and appending a clear
 * truncation note whenever any guide is clipped or omitted.
 */
export function selectGuides(entries: readonly GuideFile[], maxBytes = MAX_AGENT_GUIDES, preOmitted: readonly string[] = []): SelectedGuides {
  const sections: string[] = [];
  const included: string[] = [];
  const omitted: string[] = [...preOmitted];
  let truncated: string | undefined;
  let remaining = Math.max(0, maxBytes);
  const minExcerpt = Math.min(64, Math.max(16, Math.floor(maxBytes / 4)));

  for (const entry of entries) {
    const content = entry.content.trim();
    if (content === "") continue;
    const prefix = `${sections.length > 0 ? SEP : ""}# Repository guide: ${entry.path} (base commit)\n\n`;
    const full = `${prefix}${content}`;
    const fullBytes = byteLength(full);
    if (fullBytes <= remaining) {
      sections.push(full);
      included.push(entry.path);
      remaining -= fullBytes;
      continue;
    }
    const prefixBytes = byteLength(prefix);
    // Reserve 3 bytes for the UTF-8 ellipsis ("…") appended by clip().
    const avail = remaining - prefixBytes - 3;
    if (truncated === undefined && avail >= minExcerpt) {
      sections.push(`${prefix}${clip(content, avail)}`);
      included.push(entry.path);
      truncated = entry.path;
    } else {
      omitted.push(entry.path);
    }
    remaining = 0;
  }

  let text = sections.join("");
  if (truncated !== undefined || omitted.length > 0) {
    const lines = [`Note: Repository agent guides were capped at ${formatCap(maxBytes)} (nearest-to-change files kept first).`];
    if (truncated !== undefined) lines.push(`- Truncated: ${truncated}`);
    if (omitted.length > 0) lines.push(`- Omitted: ${omitted.join(", ")}`);
    const note = lines.join("\n");
    text = text ? `${text}${SEP}${note}` : note;
  }
  return { text, included, ...(truncated !== undefined ? { truncated } : {}), omitted };
}

function listBaseBlobs(tree: string, baseSha: string, paths: readonly string[]): Map<string, BlobEntry> {
  const found = new Map<string, BlobEntry>();
  if (paths.length === 0) return found;
  for (let i = 0; i < paths.length; i += LS_TREE_CHUNK) {
    const chunk = paths.slice(i, i + LS_TREE_CHUNK);
    let out: string;
    try {
      out = execFileSync("git", ["-C", tree, "ls-tree", "-z", "-l", baseSha, "--", ...chunk], { encoding: "utf8", maxBuffer: 16 << 20 });
    } catch {
      continue;
    }
    for (const record of out.split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const meta = record.slice(0, tab).trim().split(/\s+/);
      const filePath = record.slice(tab + 1);
      if (meta.length < 4) continue;
      const [mode, type, oid, rawSize] = meta;
      if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
      const size = Number(rawSize);
      if (!Number.isSafeInteger(size) || size < 0) continue;
      found.set(filePath, { oid: oid!, size });
    }
  }
  return found;
}

function readBlob(tree: string, oid: string): string | undefined {
  try {
    return execFileSync("git", ["-C", tree, "cat-file", "blob", oid], { encoding: "utf8", maxBuffer: MAX_BLOB_BYTES + 1024 });
  } catch {
    return undefined;
  }
}

/** changedPathsBetween lists every path touched between base and head, including both sides of renames. */
export function changedPathsBetween(tree: string, base: string, head: string): string[] {
  try {
    const out = execFileSync("git", ["-C", tree, "diff", "--name-only", "--no-renames", "-z", `${base}..${head}`], { encoding: "utf8", maxBuffer: 16 << 20 });
    return out.split("\0").filter((p) => p !== "");
  } catch {
    return [];
  }
}

/** changedPathsStaged lists every staged path in tree, including both sides of renames. */
export function changedPathsStaged(tree: string): string[] {
  try {
    const out = execFileSync("git", ["-C", tree, "diff", "--cached", "--name-only", "--no-renames", "-z"], { encoding: "utf8", maxBuffer: 16 << 20 });
    return out.split("\0").filter((p) => p !== "");
  } catch {
    return [];
  }
}

/**
 * loadStandards builds the combined standards.md text from baseSha: the repository's guidelines
 * file (if present) followed by applicable base-commit AGENTS.md and non-redundant CLAUDE.md
 * files from the root and every ancestor directory of changedPaths, capped at maxBytes.
 */
export function loadStandards(
  tree: string,
  baseSha: string,
  changedPaths: readonly string[],
  guidelines = "REVIEW.md",
  maxBytes = MAX_AGENT_GUIDES,
): string {
  const dirs = ancestorDirs(changedPaths);
  const candidatePaths: string[] = [];
  for (const { dir } of dirs) {
    for (const name of GUIDE_NAMES) candidatePaths.push(dir ? `${dir}/${name}` : name);
  }
  const normalizedGuidelines = normalizeRelPath(guidelines) ?? "REVIEW.md";
  const allPaths = [...new Set([normalizedGuidelines, ...candidatePaths])];
  const blobs = listBaseBlobs(tree, baseSha, allPaths);

  let guidelinesText = "";
  const guidelinesBlob = blobs.get(normalizedGuidelines);
  if (guidelinesBlob && guidelinesBlob.size <= MAX_BLOB_BYTES) {
    guidelinesText = normalizeNewlines(readBlob(tree, guidelinesBlob.oid) ?? "").trim();
  }

  const seenContent = new Set<string>();
  if (guidelinesText !== "") seenContent.add(guidelinesText);

  const entries: GuideFile[] = [];
  const preOmitted: string[] = [];

  for (const { dir } of dirs) {
    const agentsPath = dir ? `${dir}/AGENTS.md` : "AGENTS.md";
    const claudePath = dir ? `${dir}/CLAUDE.md` : "CLAUDE.md";
    const agentsBlob = blobs.get(agentsPath);
    const claudeBlob = blobs.get(claudePath);

    let agentsText: string | undefined;
    const hasAgentsInDir = agentsBlob !== undefined;
    if (agentsBlob) {
      if (agentsPath === normalizedGuidelines) {
        agentsText = guidelinesText;
      } else if (agentsBlob.size > MAX_BLOB_BYTES) {
        preOmitted.push(agentsPath);
      } else {
        const raw = readBlob(tree, agentsBlob.oid);
        const trimmed = raw !== undefined ? normalizeNewlines(raw).trim() : undefined;
        if (trimmed) {
          agentsText = trimmed;
          if (!seenContent.has(trimmed)) {
            seenContent.add(trimmed);
            entries.push({ path: agentsPath, content: trimmed });
          }
        }
      }
    }

    if (claudeBlob && claudePath !== normalizedGuidelines) {
      if (claudeBlob.size > MAX_BLOB_BYTES) {
        preOmitted.push(claudePath);
      } else {
        const raw = readBlob(tree, claudeBlob.oid);
        const extra = raw !== undefined ? extractClaudeExtra(raw, hasAgentsInDir, agentsText) : undefined;
        if (extra && !seenContent.has(extra)) {
          seenContent.add(extra);
          entries.push({ path: claudePath, content: extra });
        }
      }
    }
  }

  const guides = selectGuides(entries, maxBytes, preOmitted);
  if (guidelinesText && guides.text) return `${guidelinesText}${SEP}${guides.text}`;
  return guidelinesText || guides.text;
}
