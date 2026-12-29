/** Whole calls, as Twilio would make them: signed webhooks, then a WebSocket. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AddressInfo } from "node:net";
import twilio from "twilio";
import { WebSocket } from "ws";
import { createRadio } from "../src/app.ts";
import { config } from "../src/config.ts";
import { listenerIdFor } from "../src/identity.ts";
import { Store } from "../src/store.ts";
import { FakeLlm, show, tick, tracks, until, type Turn } from "./helpers.ts";

const PUBLIC = "https://radio.test";
const AUTH = "test-auth-token";

const open: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((stop) => stop())); });

async function station(turns: Turn[] = [], caps = { dailyMinutes: 0, totalMinutes: 0, callerDailyCalls: 0 }) {
  const llm = new FakeLlm(turns);
  const store = new Store(":memory:");
  const pulled: string[] = [];
  const radio = createRadio({
    config: {
      ...config, publicUrl: PUBLIC, identitySecret: "s".repeat(32), adminPassword: "pw", softphonePasscode: "night", show, caps,
      twilio: { accountSid: "AC1", authToken: AUTH, apiKey: "SK1", apiSecret: "x".repeat(32), twimlAppSid: "AP1" },
    },
    llm, store, tracks, msPerChar: 0, pull: async (w) => { pulled.push(w.callSid); },
  });
  await new Promise<void>((r) => radio.server.listen(0, "127.0.0.1", r));
  open.push(() => radio.shutdown());
  const base = `127.0.0.1:${(radio.server.address() as AddressInfo).port}`;

  const hook = async (path: string, params: Record<string, string>, signature?: string) => {
    const res = await fetch(`http://${base}${path}`, {
      method: "POST", body: new URLSearchParams(params),
      headers: { "x-twilio-signature": signature ?? twilio.getExpectedTwilioSignature(AUTH, PUBLIC + path, params) },
    });
    return { status: res.status, body: await res.text() };
  };

  /** Opens the conversation the TwiML asked for. */
  const talk = async (callSid: string, twiml: string) => {
    const token = /name="token" value="([^"]+)"/.exec(twiml)?.[1] ?? "";
    const ws = new WebSocket(`ws://${base}/relay`);
    let heard = "";
    let closed = 0;
    ws.on("message", (m) => {
      const msg = JSON.parse(m.toString());
      heard += msg.type === "text" ? msg.token : `<${msg.type}>`;
    });
    ws.on("close", (code) => { closed = code; });
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "setup", callSid, customParameters: { token } }));
    return {
      say: (voicePrompt: string) => ws.send(JSON.stringify({ type: "prompt", voicePrompt, last: true })),
      hears: (re: RegExp) => until(() => re.test(heard), `${re} in "${heard}"`),
      closed: () => until(() => closed, "close"),
      hangUp: () => ws.close(),
    };
  };
  return { llm, store, radio, pulled, base, hook, talk };
}

test("first call, song, hang up, call again: the host remembers", async () => {
  const s = await station([{ text: "Exams, huh. Here's Slow Tide.", tools: [{ name: "play_song", input: { song_id: "slow-tide" } }] }, { text: "Better?" }]);
  s.llm.notesDelayMs = 30;
  const first = await s.hook("/voice", { CallSid: "CA1", From: "+819012345678" });
  assert.match(first.body, /<ConversationRelay[^>]*url="wss:\/\/radio\.test\/relay"/);
  const call = await s.talk("CA1", first.body);
  await call.hears(/what do I call you\?/);
  call.say("I'm Mei. Exams are wearing me out.");
  await call.hears(/Slow Tide\.<play>Better\?/);
  call.hangUp();
  await tick(5);
  const second = await s.hook("/voice", { CallSid: "CA2", From: "+819012345678" });
  const again = await s.talk("CA2", second.body);
  await again.hears(/Mei\. How did the exam go\?/);
  again.say("Fine");
  await again.hears(/Go on/);
  assert.match(s.llm.requests.at(-1)!.system, /Studying for exams/);
  assert.doesNotMatch(JSON.stringify(s.store.recentCalls()), /819012345678/);
});

test("the second caller holds, then gets on when the first leaves", async () => {
  const s = await station();
  const a = await s.hook("/voice", { CallSid: "CA1", From: "+12025550101" });
  const call = await s.talk("CA1", a.body);
  await call.hears(/Marlowe/);
  const b = await s.hook("/voice", { CallSid: "CA2", From: "+12025550102" });
  assert.match(b.body, /<Enqueue/);
  assert.doesNotMatch(b.body, /ConversationRelay/);
  const wait = await s.hook("/voice/wait", { CallSid: "CA2", QueueSid: "QU1" });
  assert.match(wait.body, /you're next|you&apos;re next/);
  assert.match(wait.body, /<Play>/);
  call.hangUp();
  await until(() => s.pulled.includes("CA2"), "the next caller to be pulled");
  assert.match((await s.hook("/voice/wait", { CallSid: "CA2", QueueSid: "QU1" })).body, /<Leave/, "works without the REST call too");
  const on = await s.hook("/voice/on-air", { CallSid: "CA2" });
  const next = await s.talk("CA2", on.body);
  await next.hears(/Marlowe/);
  next.hangUp();
});

test("strangers can't use the webhooks or the conversation socket", async () => {
  const s = await station();
  assert.equal((await s.hook("/voice", { CallSid: "CA1", From: "+12025550101" }, "bogus")).status, 403);
  const intruder = await s.talk("CA9", "");
  assert.equal(await intruder.closed(), 1008);
});

test("softphone needs the passcode, the log needs the password", async () => {
  const s = await station();
  const ask = (passcode: string) => fetch(`http://${s.base}/phone/token`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passcode, device: "a".repeat(32) }),
  });
  assert.equal((await ask("wrong")).status, 401);
  const ok = await ask("night");
  assert.equal(ok.status, 200);
  const payload = JSON.parse(Buffer.from(((await ok.json()) as { token: string }).token.split(".")[1]!, "base64url").toString());
  assert.equal(payload.grants.identity, `web_${"a".repeat(32)}`);
  assert.equal((await fetch(`http://${s.base}/admin`)).status, 401);
  assert.equal((await fetch(`http://${s.base}/admin`, { headers: { authorization: `Basic ${Buffer.from("a:pw").toString("base64")}` } })).status, 200);
  assert.equal((await fetch(`http://${s.base}/`)).status, 200);
  assert.equal((await fetch(`http://${s.base}/phone/twilio.min.js`)).status, 200);
  assert.equal((await fetch(`http://${s.base}/audio/slow-tide.mp3`)).headers.get("content-type"), "audio/mpeg");
});

test("caps turn new calls away politely, and never touch the one on air", async () => {
  const s = await station([], { dailyMinutes: 1, totalMinutes: 0, callerDailyCalls: 0 });
  const a = await s.hook("/voice", { CallSid: "CA1", From: "+12025550101" });
  const waiting = await s.hook("/voice", { CallSid: "CA2", From: "+12025550102" });
  assert.match(waiting.body, /<Enqueue/);
  const call = await s.talk("CA1", a.body);
  await call.hears(/Marlowe/);
  const late = await s.hook("/voice", { CallSid: "CA3", From: "+12025550103" });
  assert.match(late.body, /gone quiet.*9 8 8.*<Hangup/s);
  assert.match((await s.hook("/voice/on-air", { CallSid: "CA2" })).body, /gone quiet/);
  call.say("still here?");
  await call.hears(/Go on/);
  call.hangUp();
});

test("one person can't use up the line, and forgetting them keeps the minutes", async () => {
  const s = await station([], { dailyMinutes: 0, totalMinutes: 0, callerDailyCalls: 1 });
  const a = await s.hook("/voice", { CallSid: "CA1", From: "+12025550101" });
  const call = await s.talk("CA1", a.body);
  await call.hears(/Marlowe/);
  call.hangUp();
  await until(() => !s.radio.line.busy, "a free line");
  assert.match((await s.hook("/voice", { CallSid: "CA2", From: "+12025550101" })).body, /talked plenty/);
  assert.match((await s.hook("/voice", { CallSid: "CA3", From: "+12025550199" })).body, /ConversationRelay/);
  s.store.forget(listenerIdFor("+12025550101", "s".repeat(32))!);
  assert.equal(s.store.airtimeMinutes(), 1);
});

test("anyone can listen: one shared show, and a window for each listener", async () => {
  const s = await station();
  const get = async (path: string) => (await fetch(`http://${s.base}${path}`)).json() as Promise<any>;
  const { items } = await get("/radio/programme");
  assert.ok(items.length > 2);
  for (const kind of ["host", "song"]) {
    const file = items.find((i: any) => i.kind === kind).file;
    assert.equal((await fetch(`http://${s.base}/audio/${file}`)).status, 200, file);
  }
  const a = await get(`/radio/now?listening=${"a".repeat(32)}`);
  const b = await get(`/radio/now?listening=${"b".repeat(32)}`);
  assert.deepEqual([a.you, b.you, b.windows], [0, 1, [0, 1]]);
  assert.ok(Math.abs(a.position - b.position) < 1);
  const peek = await get("/radio/now");
  assert.deepEqual([peek.you, peek.windows.length, peek.onAir], [null, 2, false]);
  await s.hook("/voice", { CallSid: "CA1", From: "+12025550101" });
  assert.equal((await get("/radio/now")).onAir, true);
});

test("the card a web caller draws shows on their page only, until they hang up", async () => {
  const s = await station([{ text: "Let's see.", tools: [{ name: "draw_card" }] }, { text: "There it is." }]);
  const device = "a".repeat(32);
  const card = async (d: string) => ((await (await fetch(`http://${s.base}/phone/card`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: d }) })).json()) as { card: { name: string } | null }).card;
  const call = await s.talk("CA1", (await s.hook("/voice", { CallSid: "CA1", From: `client:web_${device}` })).body);
  await call.hears(/what do I call you/);
  assert.equal(await card(device), null);
  call.say("draw me a card");
  await call.hears(/There it is\.<play>/);
  assert.ok((await card(device))?.name);
  assert.equal(await card("b".repeat(32)), null);
  assert.equal(await card("nonsense"), null);
  call.hangUp();
  await call.closed();
  await tick(20);
  assert.equal(await card(device), null);
});
