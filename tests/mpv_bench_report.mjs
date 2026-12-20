// Turn tests/mpv_bench.py results into the PoC's text report and a summary table.
//
//   node tests/mpv_bench_report.mjs RESULTS_DIR [LABEL]
//
// Writes RESULTS_DIR/<video>.txt for each <video>.json and prints a Markdown table.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatReport, keyframeGap, summarize, verdict } from "../ui/mpv-poc-report.js";

export const toReportData = (raw) => ({
  ...raw,
  keyframe: raw.kf ? summarize(raw.kf.map((r) => r.ms)) : null,
  keyframeGap: raw.kf ? keyframeGap(raw.kf) : null,
  exact: raw.ex ? summarize(raw.ex.map((r) => r.ms)) : null,
  stepForward: raw.fwd ? summarize(raw.fwd, 100) : null,
  stepBack: raw.back ? summarize(raw.back) : null,
});

const ms = (v) => (Number.isFinite(v) ? `${Math.round(v)}` : "—");

export const tableRow = (d) =>
  `| ${d.fileName} | ${d.status?.hwdec || "software"} | ${ms(d.openFirst?.first_frame_ms)} | ` +
  `${ms(d.reopens?.find((r) => !r.lean)?.first_frame_ms)} / ${ms(d.reopens?.find((r) => r.lean)?.first_frame_ms)} | ` +
  `${ms(d.keyframe?.median)} / ${ms(d.keyframe?.max)} | ${ms(d.exact?.median)} / ${ms(d.exact?.max)} | ` +
  `${ms(d.stepBack?.median)} | ${verdict(d.exact).split(":")[0]} |`;

const main = (dir, label = "") => {
  const rows = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const data = toReportData(JSON.parse(readFileSync(join(dir, name), "utf8")));
    const text = formatReport(data);
    writeFileSync(join(dir, name.replace(/\.json$/, ".txt")), text);
    console.error(text);
    rows.push(tableRow(data));
  }
  console.log(`### libmpv worst-case files${label ? ` · ${label}` : ""}`);
  console.log("");
  console.log("Null video output: reading and decoding, not drawing. Times in ms.");
  console.log("");
  console.log("| File | Decoding | First open | Reopen lean off / on | Keyframe seek median / max | Exact seek median / max | Back step median | Result |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const r of rows) console.log(r);
};

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("mpv_bench_report.mjs")) {
  main(process.argv[2], process.argv[3]);
}
