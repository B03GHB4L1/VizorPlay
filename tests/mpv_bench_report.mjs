// Turn tests/mpv_bench.py results into the PoC's text report and a summary table.
//
//   node tests/mpv_bench_report.mjs RESULTS_DIR [LABEL]
//
// Writes RESULTS_DIR/<video>.txt for each <video>.json and prints a Markdown table.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatReport, keyframeGap, landing, summarize, verdict } from "../ui/mpv-poc-report.js";

export const toReportData = (raw) => ({
  ...raw,
  keyframe: raw.kf ? summarize(raw.kf.map((r) => r.ms)) : null,
  keyframeGap: raw.kf ? keyframeGap(raw.kf) : null,
  exact: raw.ex ? summarize(raw.ex.map((r) => r.ms)) : null,
  exactLanding: raw.ex ? landing(raw.ex, raw.status?.fps) : null,
  stepForward: raw.fwd ? summarize(raw.fwd, 100) : null,
  stepBack: raw.back ? summarize(raw.back) : null,
});

const ms = (v) => (Number.isFinite(v) ? `${Math.round(v)}` : "—");

export const tableRow = (d) =>
  `| ${d.fileName} | ${d.status?.hwdec || "software"} | ${ms(d.openFirst?.first_frame_ms)} | ` +
  `${ms(d.reopens?.find((r) => !r.lean)?.first_frame_ms)} / ${ms(d.reopens?.find((r) => r.lean)?.first_frame_ms)} | ` +
  `${ms(d.keyframe?.median)} / ${ms(d.keyframe?.max)} | ${ms(d.exact?.median)} / ${ms(d.exact?.max)} | ` +
  `${ms(d.stepBack?.median)} | ${verdict(d.exact, d.exactLanding).split(":")[0]} |`;

const VARIANTS = ["standard", "software", "no-framedrop", "reverse", "demuxer-offset"];

/** Median back step per option; "!" marks an option where a step did not move exactly one frame. */
export const backStepRow = (d) => {
  const cells = VARIANTS.map((name) => {
    const v = d.backStepVariants?.[name];
    if (!v) return "—";
    if (v.error && !(v.ms || []).length) return "error";
    const s = summarize(v.ms || []);
    const wrong = (v.frames || []).some((f) => !Number.isFinite(f) || Math.abs(f - 1) > 0.5);
    return `${ms(s.median)}${wrong ? " !" : ""}`;
  });
  return `| ${d.fileName} | ${cells.join(" | ")} |`;
};

const main = (dir, label = "") => {
  const rows = [];
  const backRows = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const data = toReportData(JSON.parse(readFileSync(join(dir, name), "utf8")));
    const text = formatReport(data);
    writeFileSync(join(dir, name.replace(/\.json$/, ".txt")), text);
    console.error(text);
    rows.push(tableRow(data));
    backRows.push(backStepRow(data));
  }
  console.log(`### libmpv worst-case files${label ? ` · ${label}` : ""}`);
  console.log("");
  console.log("Null video output: reading and decoding, not drawing. Times in ms.");
  console.log("");
  console.log("| File | Decoding | First open | Reopen lean off / on | Keyframe seek median / max | Exact seek median / max | Back step median | Result |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const r of rows) console.log(r);
  console.log("");
  console.log("Back step, median ms (! = a step did not land exactly one frame back)");
  console.log("");
  console.log(`| File | ${VARIANTS.join(" | ")} |`);
  console.log(`|---|${VARIANTS.map(() => "---").join("|")}|`);
  for (const r of backRows) console.log(r);
};

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("mpv_bench_report.mjs")) {
  main(process.argv[2], process.argv[3]);
}
