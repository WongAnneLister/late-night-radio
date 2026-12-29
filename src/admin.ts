import type { ShowConfig } from "./config.ts";
import type { CallRecord } from "./store.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function adminPage(calls: CallRecord[], show: ShowConfig, airtime: [label: string, used: number, cap: number][]): string {
  const items = calls.map((c) => {
    const when = new Date(c.startedAt).toLocaleString("en-US", { timeZone: show.timeZone, dateStyle: "medium", timeStyle: "short" });
    const length = Math.round((c.endedAt - c.startedAt) / 1000);
    return `<details><summary><b>${esc(when)}</b>, listener ${esc(c.listenerId.slice(0, 8))}, ${Math.floor(length / 60)}m ${length % 60}s
      <p>${esc(c.summary || "No summary.")}</p></summary>
      ${c.transcript.map((l) => `<p class="${l.role}"><b>${l.role === "host" ? esc(show.host) : "Caller"}</b> ${esc(l.text)}</p>`).join("")}</details>`;
  }).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Station log</title><style>
body{font:16px/1.5 system-ui;max-width:44rem;margin:2rem auto;padding:0 1rem;background:#14161c;color:#e4e1d8}
details{border-top:1px solid #343844;padding:.8rem 0}summary{cursor:pointer}summary p{margin:.2rem 0;color:#a9a69c}
.host b{color:#e8b465}.caller b{color:#8fb8de}</style>
<h1>Station log</h1>${airtime.map(([label, used, cap]) => `<p>${label}: ${used} minutes on air${cap ? ` of ${cap}` : ", no cap"}</p>`).join("")}${items || "<p>No calls yet.</p>"}</html>`;
}
