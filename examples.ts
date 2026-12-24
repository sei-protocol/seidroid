import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { scout } from "./src/job.ts";
import { run, writeAtomic } from "./src/run.ts";
import { scoutsFor, DEEP_REVIEW } from "./src/scout.ts";
import { formatReconcile } from "./src/prompt.ts";
const example = Number(process.argv[2]);
const after = process.argv[3] === "after";
const work = mkdtempSync(`${tmpdir()}/example-`);
const out = mkdtempSync(`${tmpdir()}/result-`);
process.chdir(work);
mkdirSync("tree");
const ordered = example < 3;
const other = ordered
  ? `export function arrange(names) { return names.toSorted(); }\n`
  : `export function amount(cents) { return (cents / 100).toFixed(2); }\n`;
const contract = [
  "The guest list must show each name in sign-up order, including duplicates.",
  "The guest list must show each name in default JavaScript sort order, including duplicates.",
  "The receipt shows the amount in integer cents without any currency symbol.",
  "The receipt shows the amount in dollars with two decimal places and no currency symbol.",
][example-1];
const start = ordered ? `import { arrange } from "./util.js";\nexport function guests(names) {` : `import { amount } from "./util.js";\nexport function receipt(cents) {`;
const prev = ordered ? (example === 1 ? "names.slice()" : "names.slice().sort()") : (example === 3 ? "String(cents)" : "Number(cents / 100).toFixed(2)");
const next = ordered ? "arrange(names)" : "amount(cents)";
const diff = `diff --git a/display.js b/display.js
--- a/display.js
+++ b/display.js
@@ -1,4 +1,4 @@
 ${start.replace("\n","\n ")}
-  return ${prev};
+  return ${next};
 }
`;
writeFileSync("tree/display.js", `${start}\n  return ${next};\n}\n`);
writeFileSync("tree/util.js", other);
writeFileSync("tree/README.md", `${contract} ${ordered ? "Input is an array of names in sign-up order." : "Input is an integer from 0 to 100000."} Runtime: Node 24.\n`);
writeFileSync("pr.diff", diff);
writeFileSync("intent.md", "Use the shared utility in the display module.\n");
const info = { repo: "example/display", pr: 1, fileLines: 9, diffLines: 2, hasStandards: false };
const options = { timeoutMs: 240000, transcript: false };
const scoutFile = `${out}/readings.json`;
const started = Date.now();
const [readings] = await Promise.all([
  scout({ models: scoutsFor("deep", [], "high"), request: {...info, deep:after}, work, out, base:"b", head:"h", ...options,
          onReady: (r) => writeAtomic(scoutFile, JSON.stringify({text: formatReconcile(r, true, after)})) }),
  run({ role:"review", request:{...info, hasTree:true, deep:true, includeNits:false, scouts:[], threads:[]}, outDir:`${out}/review`, ...DEEP_REVIEW,
        ...options, scoutFile, scoutDeadlineMs:started+230000 })
]);
const result = { example, after, ms: Date.now()-started, runs: [] };
for (const name of ["scout-0", "review"]) {
  const { submitted, cost, durationMs, input, output, cacheRead, cacheWrite } = JSON.parse(readFileSync(`${out}/${name}/run.json`, "utf8"));
  if (!submitted) throw new Error(`Missing ${name} answer`);
  const answer = JSON.parse(readFileSync(`${out}/${name}/record/submission.json`, "utf8"));
  result.runs.push({name, cost, durationMs, input, output, cacheRead, cacheWrite, answer});
}
console.log("MEASURE " + JSON.stringify(result));
