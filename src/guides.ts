import { execFileSync } from "node:child_process";
import { byteLength, clip } from "./text.ts";

/** MAX_AGENT_GUIDES is the UTF-8 byte budget for base-commit AGENTS.md/CLAUDE.md guides combined. */
export const MAX_AGENT_GUIDES = 48 * 1024;

/** MAX_BLOB_BYTES bounds any single guide blob read from git so an oversized file cannot exhaust memory. */
const MAX_BLOB_BYTES = 1024 * 1024;

/** MAX_SHIM_BYTES bounds a prose-only pointer to AGENTS.md inside a CLAUDE.md that imports @AGENTS.md. */
const MAX_SHIM_BYTES = 400;

/** MAX_NOTE_OMITTED bounds how many omitted paths are listed explicitly in the truncation note. */
const MAX_NOTE_OMITTED = 5;

/** MAX_HEADING_PATHS bounds how many identical-content paths are listed in one guide heading. */
const MAX_HEADING_PATHS = 20;

/** ROOT_BUDGET_SHARE is the share of maxBytes reserved for root guides when nested guides also compete for budget. */
const ROOT_BUDGET_SHARE = 0.25;

const GUIDE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const AGENTS_IMPORT = /^\s*@(?:\.\/)?AGENTS\.md\s*$/im;
const AGENTS_IMPORT_GLOBAL = /^\s*@(?:\.\/)?AGENTS\.md\s*$/gim;
const LS_TREE_CHUNK = 500;
const SEP = "\n\n---\n\n";

const RULE_WORD_IN_TITLE = /\b(?:never|always|must|should|shall|do\s+not|don't|avoid|require|requires|ensure|use|run|keep|check|only|forbid|forbidden|no)\b/i;

const POINTER_PATTERNS = [
  /^(?:please\s+)?(?:see|read|refer\s+to|check|consult)\s+[`'"]?(?:\.\/)?AGENTS\.md[`'"]?(?:\s+for\s+(?:details|instructions|guidelines|rules|the\s+guide))?$/i,
  /^(?:this\s+(?:repo|repository|project|directory|file)\s+)?(?:uses|treats)\s+[`'"]?(?:\.\/)?AGENTS\.md[`'"]?\s+as\s+(?:the\s+)?(?:canonical|primary|main|single\s+source|authoritative)\s+(?:[\w/-]+\s+){0,3}(?:guide|instructions|rules|file|doc|documentation)$/i,
  /^[`'"]?(?:\.\/)?AGENTS\.md[`'"]?\s+is\s+(?:the\s+)?(?:canonical|primary|main|single\s+source|authoritative)\s+(?:[\w/-]+\s+){0,3}(?:guide|instructions|rules|file|doc|documentation)$/i,
  /^(?:the\s+)?(?:canonical|primary|main|authoritative)\s+(?:[\w/-]+\s+){0,3}(?:guide|instructions|rules|file|doc|documentation)\s+is\s+[`'"]?(?:\.\/)?AGENTS\.md[`'"]?$/i,
  /^(?:its\s+content\s+is\s+|this\s+file\s+(?:just\s+|only\s+)?)?(?:imports?|imported|includes?|included)\s+(?:[`'"]?(?:\.\/)?AGENTS\.md[`'"]?\s+)?(?:below|above|here)(?:\s+so\s+claude(?:\s+code)?\s+loads?\s+it(?:\s+automatically)?)?$/i,
  /^(?:please\s+)?(?:make\s+(?:all\s+)?edits\s+in|edit|update|modify)\s+[`'"]?(?:\.\/)?AGENTS\.md[`'"]?(?:\s*\([^)]*\))?(?:,?\s*(?:not\s+here|instead(?:\s+of\s+(?:this\s+file|[`'"]?CLAUDE\.md[`'"]?))?))?$/i,
  /^(?:please\s+)?do\s+not\s+(?:edit|modify|update)\s+(?:this\s+file|[`'"]?CLAUDE\.md[`'"]?)(?:\s+directly)?$/i,
];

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
  /** Additional repository paths with identical content, when already deduplicated. */
  paths?: readonly string[];
  content: string;
  /** Optional per-entry byte cap (used to reserve a bounded share for root guides). */
  maxEntryBytes?: number;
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

interface DedupedGuide {
  paths: string[];
  content: string;
  maxEntryBytes?: number;
}

interface PackResult {
  sections: string[];
  included: string[];
  truncated?: string;
  omitted: string[];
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

function isShimTitleHeading(line: string): boolean {
  const match = /^#\s+(.+)$/.exec(line.trim());
  if (!match) return false;
  const title = match[1]!.trim();
  if (title === "" || title.length > 40) return false;
  if (/[`;:!?]/.test(title)) return false;
  const withoutMd = title.replace(/\b(?:AGENTS|CLAUDE)\.md\b/gi, "file");
  if (withoutMd.includes(".")) return false;
  const words = withoutMd.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 4) return false;
  return !RULE_WORD_IN_TITLE.test(withoutMd);
}

function isAgentsPointerOnly(body: string): boolean {
  const hasStructure = /^#{1,}\s/m.test(body) || /^\s*(?:[-*+]|\d+\.)\s/m.test(body) || /^\s*(?:```|~~~)/m.test(body);
  if (hasStructure || byteLength(body) > MAX_SHIM_BYTES) return false;
  const collapsed = body.replace(/\s+/g, " ").trim();
  // Protect the dot in "AGENTS.md" and "CLAUDE.md" before splitting into sentences/clauses.
  const sentences = collapsed
    .replace(/\b(AGENTS|CLAUDE)\.md\b/gi, "$1\0md")
    .split(/[.!?;]+/)
    .map((s) => s.replace(/\0md/g, ".md").trim())
    .filter((s) => s !== "");
  if (sentences.length === 0) return true;
  return sentences.every((s) => POINTER_PATTERNS.some((re) => re.test(s)));
}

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
  const lines = stripped.split("\n").filter((l) => l.trim() !== "");
  if (lines.length > 0 && isShimTitleHeading(lines[0]!)) lines.shift();
  const body = lines.join("\n").trim();
  if (body === "") return undefined;
  if (isAgentsPointerOnly(body)) return undefined;
  return stripped;
}

function formatCap(maxBytes: number): string {
  return maxBytes >= 1024 && maxBytes % 1024 === 0 ? `${maxBytes / 1024} KiB` : `${maxBytes} bytes`;
}

function formatPathList(paths: readonly string[], limit: number): string {
  const shown = paths.slice(0, limit);
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join(", ")}, +${rest} more` : shown.join(", ");
}

function formatHeading(paths: readonly string[]): string {
  return `# Repository guide: ${formatPathList(paths, MAX_HEADING_PATHS)} (base commit)\n\n`;
}

function formatTruncationNote(maxBytes: number, truncated: string | undefined, omitted: readonly string[]): string {
  const lines = [`Note: Repository agent guides were capped at ${formatCap(maxBytes)} (nearest-to-change files kept first).`];
  if (truncated !== undefined) lines.push(`- Truncated: ${truncated}`);
  if (omitted.length > 0) {
    lines.push(`- Omitted (${omitted.length}): ${formatPathList(omitted, MAX_NOTE_OMITTED)}`);
  }
  return lines.join("\n");
}

function noteUpperBoundBytes(budget: number, deduped: readonly DedupedGuide[], preOmitted: readonly string[]): number {
  const allOmitted = [...deduped.flatMap((e) => e.paths), ...preOmitted];
  const longestOmitted = [...allOmitted]
    .sort((a, b) => byteLength(b) - byteLength(a))
    .slice(0, MAX_NOTE_OMITTED);
  // Pad to allOmitted.length so formatPathList includes the "+N more" suffix when applicable.
  const worstOmitted =
    allOmitted.length > MAX_NOTE_OMITTED
      ? [...longestOmitted, ...new Array<string>(allOmitted.length - MAX_NOTE_OMITTED).fill("")]
      : longestOmitted;
  let worstTruncated: string | undefined;
  for (const e of deduped) {
    const label = formatPathList(e.paths, MAX_HEADING_PATHS);
    if (worstTruncated === undefined || byteLength(label) > byteLength(worstTruncated)) {
      worstTruncated = label;
    }
  }
  const maxTruncatedCount = deduped.filter((e) => e.maxEntryBytes !== undefined).length + 1;
  const worstTruncatedLine = worstTruncated !== undefined ? new Array<string>(maxTruncatedCount).fill(worstTruncated).join(", ") : undefined;
  return byteLength(SEP) + byteLength(formatTruncationNote(budget, worstTruncatedLine, worstOmitted));
}

function dedupeGuides(entries: readonly GuideFile[]): DedupedGuide[] {
  const byContent = new Map<string, DedupedGuide>();
  const out: DedupedGuide[] = [];
  for (const entry of entries) {
    const content = normalizeNewlines(entry.content).trim();
    if (content === "") continue;
    const entryPaths = entry.paths && entry.paths.length > 0 ? entry.paths : [entry.path];
    const existing = byContent.get(content);
    if (existing) {
      for (const p of entryPaths) {
        if (!existing.paths.includes(p)) existing.paths.push(p);
      }
      continue;
    }
    const item: DedupedGuide = {
      paths: [...new Set(entryPaths)],
      content,
      ...(entry.maxEntryBytes !== undefined ? { maxEntryBytes: entry.maxEntryBytes } : {}),
    };
    byContent.set(content, item);
    out.push(item);
  }
  return out;
}

function packGuides(entries: readonly DedupedGuide[], bodyBudget: number, preOmitted: readonly string[]): PackResult {
  const sections: string[] = [];
  const included: string[] = [];
  const truncatedLabels: string[] = [];
  const omitted: string[] = [];
  let nestedTruncated = false;
  let remaining = Math.max(0, bodyBudget);
  const minExcerpt = Math.min(64, Math.max(16, Math.floor(bodyBudget / 4)));

  for (const entry of entries) {
    const prefix = `${sections.length > 0 ? SEP : ""}${formatHeading(entry.paths)}`;
    const full = `${prefix}${entry.content}`;
    const fullBytes = byteLength(full);
    const entryLimit = entry.maxEntryBytes !== undefined ? Math.min(remaining, entry.maxEntryBytes) : remaining;
    if (fullBytes <= entryLimit) {
      sections.push(full);
      included.push(...entry.paths);
      remaining -= fullBytes;
      continue;
    }
    const prefixBytes = byteLength(prefix);
    // Reserve 3 bytes for the UTF-8 ellipsis ("…") appended by clip().
    const avail = entryLimit - prefixBytes - 3;
    const canTruncate = entry.maxEntryBytes !== undefined || !nestedTruncated;
    if (canTruncate && avail >= minExcerpt) {
      const clipped = `${prefix}${clip(entry.content, avail)}`;
      sections.push(clipped);
      included.push(...entry.paths);
      truncatedLabels.push(formatPathList(entry.paths, MAX_HEADING_PATHS));
      if (entry.maxEntryBytes === undefined) nestedTruncated = true;
      remaining = entry.maxEntryBytes !== undefined ? Math.max(0, remaining - byteLength(clipped)) : 0;
    } else {
      omitted.push(...entry.paths);
      if (entry.maxEntryBytes === undefined) remaining = 0;
    }
  }

  for (const p of preOmitted) omitted.push(p);
  const truncated = truncatedLabels.length > 0 ? truncatedLabels.join(", ") : undefined;
  return { sections, included, ...(truncated !== undefined ? { truncated } : {}), omitted };
}

/**
 * selectGuides formats priority-ordered guide files into a single markdown block whose total
 * UTF-8 byte length (including any truncation note) never exceeds maxBytes, keeping earlier
 * (nearest-to-change) files first and merging identical guides under a shared heading.
 */
export function selectGuides(entries: readonly GuideFile[], maxBytes = MAX_AGENT_GUIDES, preOmitted: readonly string[] = []): SelectedGuides {
  const budget = Math.max(0, maxBytes);
  const deduped = dedupeGuides(entries);

  // Fast path: if all entries fit without any truncation or omission, use the full budget with no note.
  if (preOmitted.length === 0) {
    const full = packGuides(deduped, budget, []);
    if (full.truncated === undefined && full.omitted.length === 0) {
      return { text: full.sections.join(""), included: full.included, omitted: [] };
    }
  }

  // Reserve the truncation note's exact upper bound up front so packing finishes in one pass.
  const noteReserve = noteUpperBoundBytes(budget, deduped, preOmitted);
  if (noteReserve < budget) {
    const packed = packGuides(deduped, budget - noteReserve, preOmitted);
    const note = formatTruncationNote(budget, packed.truncated, packed.omitted);
    const body = packed.sections.join("");
    const text = body ? `${body}${SEP}${note}` : note;
    if (byteLength(text) <= budget) {
      return { text, included: packed.included, ...(packed.truncated !== undefined ? { truncated: packed.truncated } : {}), omitted: packed.omitted };
    }
  }

  const allOmitted = [...deduped.flatMap((e) => e.paths), ...preOmitted];
  const fallbackNote = formatTruncationNote(budget, undefined, allOmitted);
  const text = byteLength(fallbackNote) <= budget ? fallbackNote : budget >= 3 ? clip(fallbackNote, budget - 3) : "";
  return { text, included: [], omitted: allOmitted };
}

function listBaseBlobs(tree: string, baseSha: string, paths: readonly string[]): Map<string, BlobEntry> {
  const found = new Map<string, BlobEntry>();
  if (paths.length === 0) return found;
  const env = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };
  for (let i = 0; i < paths.length; i += LS_TREE_CHUNK) {
    const chunk = paths.slice(i, i + LS_TREE_CHUNK);
    let out: string;
    try {
      out = execFileSync("git", ["--literal-pathspecs", "-C", tree, "ls-tree", "-z", "-l", baseSha, "--", ...chunk], {
        encoding: "utf8",
        maxBuffer: 16 << 20,
        env,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`seidroid: git ls-tree failed for ${chunk.length} path(s) at ${baseSha}: ${msg}\n`);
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
  read: (tree: string, oid: string) => string | undefined = readBlob,
): string {
  const normalizedGuidelines = normalizeRelPath(guidelines) ?? "REVIEW.md";
  // Read configured guidelines and root guides separately from PR-derived paths so no PR path can drop them.
  const guidelinesBlobs = listBaseBlobs(tree, baseSha, [normalizedGuidelines]);
  const rootBlobs = listBaseBlobs(tree, baseSha, [...GUIDE_NAMES]);

  const dirs = ancestorDirs(changedPaths);
  const nestedPaths: string[] = [];
  for (const { dir } of dirs) {
    if (dir === "") continue;
    for (const name of GUIDE_NAMES) nestedPaths.push(`${dir}/${name}`);
  }
  const nestedBlobs = listBaseBlobs(tree, baseSha, [...new Set(nestedPaths)]);

  const blobs = new Map<string, BlobEntry>([...nestedBlobs, ...rootBlobs]);

  const rawByOid = new Map<string, string | undefined>();
  const readCached = (oid: string): string | undefined => {
    if (rawByOid.has(oid)) return rawByOid.get(oid);
    const raw = read(tree, oid);
    rawByOid.set(oid, raw);
    return raw;
  };

  let guidelinesText = "";
  const guidelinesBlob = guidelinesBlobs.get(normalizedGuidelines);
  if (guidelinesBlob && guidelinesBlob.size <= MAX_BLOB_BYTES) {
    guidelinesText = normalizeNewlines(readCached(guidelinesBlob.oid) ?? "").trim();
  }

  const budget = Math.max(0, maxBytes);
  const rootShare = Math.floor(budget * ROOT_BUDGET_SHARE);
  const rootEntries: DedupedGuide[] = [];
  const nestedEntries: DedupedGuide[] = [];
  const agentsEntryByOid = new Map<string, DedupedGuide>();
  const entryByContent = new Map<string, DedupedGuide>();
  const preOmitted: string[] = [];
  let rootBytes = 0;
  let nestedBytes = 0;

  const entrySize = (item: DedupedGuide, isFirst: boolean): number =>
    byteLength(formatHeading(item.paths)) + byteLength(item.content) + (isFirst ? 0 : byteLength(SEP));

  const recordGuide = (filePath: string, content: string, isRoot: boolean, agentsOid?: string): void => {
    if (guidelinesText !== "" && content === guidelinesText) return;
    const existing = entryByContent.get(content);
    if (existing) {
      if (!existing.paths.includes(filePath)) existing.paths.push(filePath);
      if (agentsOid) agentsEntryByOid.set(agentsOid, existing);
      return;
    }
    const item: DedupedGuide = { paths: [filePath], content };
    const target = isRoot ? rootEntries : nestedEntries;
    target.push(item);
    entryByContent.set(content, item);
    if (agentsOid) agentsEntryByOid.set(agentsOid, item);
    const size = entrySize(item, target.length === 1);
    if (isRoot) rootBytes += size;
    else nestedBytes += size;
  };

  const loadDir = (dir: string, isRoot: boolean, stopAt: number): void => {
    const agentsPath = dir ? `${dir}/AGENTS.md` : "AGENTS.md";
    const claudePath = dir ? `${dir}/CLAUDE.md` : "CLAUDE.md";
    const agentsBlob = blobs.get(agentsPath);
    const claudeBlob = blobs.get(claudePath);
    const currentBytes = () => (isRoot ? rootBytes : nestedBytes);

    let agentsText: string | undefined;
    const hasAgentsInDir = agentsBlob !== undefined;
    if (agentsBlob) {
      if (agentsPath === normalizedGuidelines || (guidelinesBlob && agentsBlob.oid === guidelinesBlob.oid)) {
        agentsText = guidelinesText;
      } else if (agentsEntryByOid.has(agentsBlob.oid)) {
        const existing = agentsEntryByOid.get(agentsBlob.oid)!;
        if (!existing.paths.includes(agentsPath)) existing.paths.push(agentsPath);
        agentsText = existing.content;
      } else if (agentsBlob.size === 0) {
        // Empty file; nothing to include or report as omitted.
      } else if (agentsBlob.size > MAX_BLOB_BYTES || (currentBytes() >= stopAt && !rawByOid.has(agentsBlob.oid))) {
        preOmitted.push(agentsPath);
      } else {
        const raw = readCached(agentsBlob.oid);
        const trimmed = raw !== undefined ? normalizeNewlines(raw).trim() : undefined;
        if (trimmed) {
          agentsText = trimmed;
          recordGuide(agentsPath, trimmed, isRoot, agentsBlob.oid);
        }
      }
    }

    if (claudeBlob && claudePath !== normalizedGuidelines) {
      if (guidelinesBlob && claudeBlob.oid === guidelinesBlob.oid) return;
      if (agentsBlob && claudeBlob.oid === agentsBlob.oid) return;
      if (claudeBlob.size === 0) return;
      if (claudeBlob.size > MAX_BLOB_BYTES || (currentBytes() >= stopAt && !rawByOid.has(claudeBlob.oid))) {
        preOmitted.push(claudePath);
      } else {
        const raw = readCached(claudeBlob.oid);
        const extra = raw !== undefined ? extractClaudeExtra(raw, hasAgentsInDir, agentsText) : undefined;
        if (extra) recordGuide(claudePath, extra, isRoot);
      }
    }
  };

  // Load root guides first so a large nested guide cannot exhaust the budget before repo-wide rules are read.
  loadDir("", true, budget);
  const rootReserve = Math.min(rootBytes, rootShare);
  const nestedStopAt = Math.max(0, budget - rootReserve);
  for (const { dir } of dirs) {
    if (dir === "") continue;
    loadDir(dir, false, nestedStopAt);
  }

  // Keep nearest-to-change order when everything fits; when over budget with both root and nested guides,
  // place root first capped to its reserved share so repo-wide rules survive without starving nested guides.
  const combinedTotal =
    nestedBytes + rootBytes + (nestedEntries.length > 0 && rootEntries.length > 0 ? byteLength(SEP) : 0);
  let ordered: GuideFile[];
  if (rootEntries.length > 0 && nestedEntries.length > 0 && (combinedTotal > budget || preOmitted.length > 0)) {
    let remainingRootShare = rootShare;
    const cappedRoot: GuideFile[] = rootEntries.map((e, i) => {
      const cap = Math.max(0, remainingRootShare);
      remainingRootShare = Math.max(0, remainingRootShare - entrySize(e, i === 0));
      return { path: e.paths[0]!, paths: e.paths, content: e.content, maxEntryBytes: cap };
    });
    ordered = [...cappedRoot, ...nestedEntries.map((e) => ({ path: e.paths[0]!, paths: e.paths, content: e.content }))];
  } else {
    ordered = [...nestedEntries, ...rootEntries].map((e) => ({ path: e.paths[0]!, paths: e.paths, content: e.content }));
  }

  const guides = selectGuides(ordered, budget, preOmitted);
  if (guidelinesText && guides.text) return `${guidelinesText}${SEP}${guides.text}`;
  return guidelinesText || guides.text;
}
