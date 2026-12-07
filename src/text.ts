/** oneLine collapses every run of whitespace, newlines included, to one space. */
export const oneLine = (s: string): string => s.split(/\s+/).filter((w) => w !== "").join(" ");

/** clip cuts s to at most max UTF-8 bytes, on a character boundary, marking the cut. */
export function clip(s: string, max: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= max) return s;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + "…";
}

/** guidelinesPath is name when it is a plain path inside the repository, and REVIEW.md otherwise. */
export const guidelinesPath = (name: string | undefined): string =>
  name && !name.startsWith("/") && !name.split("/").includes("..") && /^[A-Za-z0-9._/-]+$/.test(name) ? name : "REVIEW.md";

/** byteLength is the length of s in UTF-8 bytes, the unit every budget here counts in. */
export const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

/**
 * changes marks each line of a diff that changes something: each line a hunk adds or removes, and
 * each line of a file's header that changes its mode, name or binary content, though not its
 * `diff --git`, `index`, `---` or `+++` line.
 */
export function changes(diff: string): boolean[] {
  let at: "none" | "header" | "hunk" = "none";
  return diff.split("\n").map((l) => {
    if (l.startsWith("diff --git ")) at = "header";
    else if (l.startsWith("@@")) at = "hunk";
    else if (at === "hunk") return l[0] === "+" || l[0] === "-";
    else if (at === "header") return l !== "" && !/^(index |--- |\+\+\+ )/.test(l);
    return false;
  });
}

/** opaque is whether a diff line stands for a change no read of the diff shows: a binary file's. */
export const opaque = (line: string): boolean => line.startsWith("Binary files ");

/** lineCount is how many lines the read tool finds in text. */
export const lineCount = (text: string): number => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/** changedLines counts the lines of a diff that changes marks. */
export const changedLines = (diff: string): number => changes(diff).filter(Boolean).length;
