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
 * changes marks each line of a diff that a hunk adds or removes, and each line of a file's entry
 * that has no hunk, such as a mode change, rename or binary change, since those lines are its change.
 */
export function changes(diff: string): boolean[] {
  const lines = diff.split("\n");
  const marks = lines.map(() => false);
  let entry = -1;
  let hunk = false;
  const close = (end: number) => {
    if (entry < 0 || hunk) return;
    for (let i = entry; i < end; i++) marks[i] = lines[i] !== "";
  };
  lines.forEach((l, i) => {
    if (l.startsWith("diff --git ")) {
      close(i);
      entry = i;
      hunk = false;
    } else if (l.startsWith("@@")) hunk = true;
    else marks[i] = hunk && (l[0] === "+" || l[0] === "-");
  });
  close(lines.length);
  return marks;
}

/** changedLines counts the lines of a diff that changes marks. */
export const changedLines = (diff: string): number => changes(diff).filter(Boolean).length;
