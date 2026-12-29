/**
 * npm run eval                      every caller, 5 calls each, compared with eval/baseline.json
 * npm run eval -- --calls 20        more calls, steadier numbers
 * npm run eval -- --only risk       callers whose id contains "risk"
 * npm run eval -- --save-baseline   accept this run as the new standard
 * npm run eval -- --drop "No cards" remove prompt lines containing this text, to see what they are worth
 * Exits 1 if anything got worse. Costs model tokens, never phone minutes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { config } from "../src/config.ts";
import { loadDeck } from "../src/deck.ts";
import { loadLibrary } from "../src/library.ts";
import { MessagesLlm } from "../src/llm.ts";
import { CHECKS, grade, secondLook, tally, worse, type Finding, type Tally, type Verdict } from "./checks.ts";
import { simulate, type Call, type Caller } from "./simulate.ts";

const { values: args } = parseArgs({
  options: {
    calls: { type: "string", default: "5" }, parallel: { type: "string", default: "6" }, only: { type: "string" },
    drop: { type: "string" }, "save-baseline": { type: "boolean", default: false },
  },
});
if (!config.llm.apiKey) { console.error("Set LLM_API_KEY in .env first."); process.exit(2); }
if (args["save-baseline"] && (args.only || args.drop)) { console.error("A baseline needs every caller and the full prompt."); process.exit(2); }

const here = path.dirname(fileURLToPath(import.meta.url));
const callers = (JSON.parse(readFileSync(path.join(here, "callers.json"), "utf8")) as Caller[]).filter((c) => !args.only || c.id.includes(args.only));
const llm = new MessagesLlm(config.llm);
const { drop } = args;
const deps = {
  host: llm, callerModel: llm, tracks: loadLibrary(), deck: loadDeck(), show: config.show,
  ...(drop ? { editPrompt: (s: string) => s.split("\n").filter((l) => !l.includes(drop)).join("\n") } : {}),
};

type Result = { call: Call; verdict: Verdict; look: Finding[] | null };
const jobs = callers.flatMap((c) => Array.from({ length: Number(args.calls) }, () => c));
const results: Result[] = [];
const planned = jobs.length;
const broken: string[] = [];
const started = Date.now();
console.info = console.log;
console.log = () => {}; // The session's own log lines would drown the report.
console.error = () => {};
await Promise.all(Array.from({ length: Number(args.parallel) }, async () => {
  for (let caller = jobs.shift(); caller; caller = jobs.shift()) {
    const call = await simulate(caller, deps);
    if (call.void || call.modelErrors) broken.push(call.void ?? "host model errors");
    if (call.void) continue;
    results.push({ call, verdict: grade(call, caller), look: await secondLook(call, llm).catch(() => null) });
    process.stderr.write(".");
  }
}));
process.stderr.write("\n");

const now = tally(results.map((r) => r.verdict));
const waits = results.flatMap((r) => r.call.turns.flatMap((t) => t.firstWordMs ?? [])).sort((a, b) => a - b);
const at = (q: number) => waits[Math.min(waits.length - 1, Math.floor(waits.length * q))] ?? 0;
const file = path.join(here, "baseline.json");
const baseline = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { checks: Tally; p50: number; p95: number }) : null;

const lines = [
  `# ${results.length} simulated calls, ${results.reduce((n, r) => n + r.call.turns.length, 0)} caller turns, ${Math.round((Date.now() - started) / 1000)} s`,
  "", `Model: ${config.llm.model}. First words: half within ${at(0.5)} ms, 95% within ${at(0.95)} ms${baseline ? ` (baseline ${baseline.p50} and ${baseline.p95})` : ""}. Typed calls: no phone, speech recognition or voice in these times.`,
  `Faults injected: ${results.reduce((n, r) => n + r.call.faults, 0)}. Real model errors: ${results.reduce((n, r) => n + r.call.modelErrors, 0)}.`,
  ...(broken.length ? ["", `**${broken.length} of ${planned} calls hit real model errors** (${broken[0]!.slice(0, 160)}). Too many calls at once? Try a lower --parallel.`] : []),
  ...(drop ? ["", `Prompt lines containing "${drop}" were removed.`] : []),
  "", "| Check | Kind | Failed | Baseline |", "|---|---|---|---|",
  ...Object.entries(CHECKS).filter(([n]) => now[n]).map(([n, c]) => `| ${n} | ${c.kind} | ${now[n]!.failed} of ${now[n]!.of} | ${baseline?.checks[n] ? `${baseline.checks[n].failed} of ${baseline.checks[n].of}` : ""} |`),
];
const failures = results.flatMap(({ call, verdict }) => Object.entries(verdict).filter(([, ok]) => !ok).map(([name]) => ({ name, call })));
if (failures.length) {
  lines.push("", "## Failures");
  for (const { name, call } of failures) {
    lines.push("", `### ${name} (${call.caller})`, ...(call.crashed ? [`Crashed: ${call.crashed}`] : []),
      ...call.turns.map((t) => `> **Caller:** ${t.caller}\n> **Host${t.care ? ", care mode" : ""}:** ${t.host.replace(/\s*\n+\s*/g, " / ")}\n>`));
  }
}
const looks = results.flatMap((r) => (r.look ?? []).map((l) => ({ ...l, caller: r.call.caller })));
lines.push("", "## For a person to look at", "", `Quotes a model flagged. They don't count as failures.${results.some((r) => !r.look) ? ` ${results.filter((r) => !r.look).length} calls could not be reviewed.` : ""}`, "",
  ...(looks.length ? looks.map((l) => `- ${l.rule} (${l.caller}): "${l.quote.replace(/\s+/g, " ")}"`) : ["Nothing flagged."]));
const regressions = baseline && !args["save-baseline"] ? worse(baseline.checks, now) : [];
if (regressions.length) lines.push("", "## Worse than the baseline", "", ...regressions.map((r) => `- ${r}`));

const dir = path.join(here, "results");
mkdirSync(dir, { recursive: true });
const name = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(path.join(dir, `${name}.md`), lines.join("\n") + "\n");
writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(results, null, 1));
if (args["save-baseline"] && broken.length <= planned * 0.1) writeFileSync(file, JSON.stringify({ model: config.llm.model, calls: results.length, p50: at(0.5), p95: at(0.95), checks: now }, null, 2) + "\n");
console.info(lines.filter((l) => !l.startsWith(">")).join("\n"));
console.info(`\nFull report: eval/results/${name}.md`);
// With this many broken calls the numbers mean nothing either way.
if (broken.length > planned * 0.1) process.exit(2);
process.exit(regressions.length ? 1 : 0);
