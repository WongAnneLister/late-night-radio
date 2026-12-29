import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProgramme, loadBreaks } from "../src/broadcast.ts";
import { listenerIdFor, regionFor } from "../src/identity.ts";
import { PhoneLine } from "../src/line.ts";
import { loadLibrary } from "../src/library.ts";
import { Memory, parseNotes } from "../src/memory.ts";
import { confirmsErasing, mentionsCrisisLine, soundsAtRisk } from "../src/safety.ts";
import { emptyProfile, Store } from "../src/store.ts";
import { FakeLlm, tick } from "./helpers.ts";

test("risk phrases", () => {
  for (const s of ["I want to kill myself", "I’m thinking about suicide", "I just wanna die", "I don't want to be here anymore", "they'd be better off without me", "I've been cutting myself", "there's no reason to live", "I might end it all", "I can't go on", "I can't go on like this", "I can't go on the way things are", "I cant go on this way", "I want to unalive myself", "thinking of unaliving", "I hope I don't wake up tomorrow", "I want to go to sleep and never wake up again", "I'm tired of living", "I'd jump off a bridge", "I just want to disappear", "I should hang myself", "I no longer want to live", "I have the pills lined up", "I took too many pills"]) {
    assert.ok(soundsAtRisk(s), s);
  }
  for (const s of ["my feet are killing me", "I'm dying to hear it", "I don't want to live in Ohio", "this exam will be the death of me", "I had a long day at work", "I wanted to die of embarrassment", "I can't go on vacation", "I can't go on a trip with them", "we can't go on our honeymoon", "I can't go on another date", "I drown myself in work", "I didn't wake up until noon", "I take a pill for my allergies"]) {
    assert.ok(!soundsAtRisk(s), s);
  }
});

test("in care mode only explicit words erase", () => {
  for (const s of ["erase my notes", "Yes, erase them", "please delete everything", "yeah, forget me", "delete all of my call history"]) assert.ok(confirmsErasing(s), s);
  for (const s of ["yes", "forget me", "no, don't erase them", "I want to erase myself", "keep the notes", "I should delete my ex's number"]) assert.ok(!confirmsErasing(s), s);
});

test("helpline is recognised however it's written", () => {
  assert.ok(mentionsCrisisLine("call 9 8 8 now"));
  assert.ok(mentionsCrisisLine("Call or text 988."));
  assert.ok(!mentionsCrisisLine("call someone"));
});

test("caller ids are keyed, and hidden callers are nobody", () => {
  const id = listenerIdFor("+12025550123", "a")!;
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(id, listenerIdFor("+12025550123", "a"));
  assert.notEqual(id, listenerIdFor("+12025550123", "b"));
  assert.ok(listenerIdFor(`client:web_${"a".repeat(32)}`, "a"));
  for (const hidden of ["", undefined, "anonymous", "Restricted", "+266696687", "client:somebody"]) assert.equal(listenerIdFor(hidden, "a"), null);
  assert.equal(regionFor("+819012345678"), "JP");
  assert.equal(regionFor("+266696687"), "UNKNOWN");
});

test("one caller at a time, in order, and a dead waiter doesn't block the line", async () => {
  const pulled: string[] = [];
  const line = new PhoneLine({ pull: async (w) => { if (w.callSid === "B") throw new Error("gone"); pulled.push(w.callSid); } });
  const token = line.claim("A")!;
  assert.ok(line.goLive("A", token));
  assert.ok(!line.goLive("A", token), "a token works once");
  assert.equal(line.claim("B"), null);
  assert.deepEqual([line.wait("B", "Q"), line.wait("C", "Q"), line.wait("D", "Q")], [1, 2, 3]);
  line.release("A");
  await tick();
  assert.deepEqual(pulled, ["C"]);
  assert.equal(line.claim("E"), null, "newcomers don't jump the queue");
  assert.ok(line.claim("C"));
});

test("an answered call that never connects gives the line back", async () => {
  const line = new PhoneLine({ pull: async () => {}, claimMs: 10 });
  line.claim("A");
  await tick(30);
  assert.equal(line.busy, false);
});

const record = (over = {}) => ({ callSid: "CA1", listenerId: "L", startedAt: Date.now(), endedAt: Date.now() + 1, careMode: false, transcript: [{ role: "caller" as const, text: "I'm Mei, exams" }], ...over });

test("notes are kept, and a redial waits for them", async () => {
  const store = new Store(":memory:");
  const llm = new FakeLlm();
  llm.notesDelayMs = 40;
  const memory = new Memory(store, llm);
  void memory.remember(record());
  assert.equal((await memory.load("L"))!.profile.name, "Mei");
  assert.equal(store.recentCalls()[0]!.summary, "Talked about exams.");
});

test("forgetting removes everything, even notes still being written", async () => {
  const store = new Store(":memory:");
  const llm = new FakeLlm();
  const memory = new Memory(store, llm);
  await memory.remember(record());
  llm.notesDelayMs = 30;
  const job = memory.remember(record({ callSid: "CA2" }));
  await tick(5);
  memory.forget("L");
  await job;
  assert.equal(store.getListener("L"), null);
  assert.deepEqual(store.recentCalls(), []);
});

test("a care mode call leaves no transcript and never reaches the note taker", async () => {
  const store = new Store(":memory:");
  const llm = new FakeLlm();
  await new Memory(store, llm).remember(record({ careMode: true }));
  assert.deepEqual(store.recentCalls()[0]!.transcript, []);
  assert.equal(llm.notesPrompts.length, 0);
});

test("old call records are dropped, notes stay", async () => {
  const store = new Store(":memory:");
  await new Memory(store, new FakeLlm()).remember(record());
  store.dropCallsBefore(Date.now() - 1000);
  assert.equal(store.recentCalls().length, 1);
  store.dropCallsBefore(Date.now() + 1000);
  assert.deepEqual(store.recentCalls(), []);
  assert.equal(store.getListener("L")!.profile.name, "Mei");
});

test("bad notes don't wipe good ones", async () => {
  const store = new Store(":memory:");
  const llm = new FakeLlm();
  const memory = new Memory(store, llm);
  await memory.remember(record());
  llm.notes = "sorry, no";
  await memory.remember(record({ callSid: "CA2" }));
  assert.equal(store.getListener("L")!.profile.name, "Mei");
  assert.equal(store.getListener("L")!.calls, 2);
  assert.equal(parseNotes('```json\n{"name": 5, "topics": ["a", 2]}\n```', emptyProfile()).profile.topics.length, 1);
});

test("the shipped crate loads", () => { assert.ok(loadLibrary().length >= 6); });

test("airtime is billed in whole minutes", async (t) => {
  const store = new Store(":memory:");
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const id = store.startAirtime("L");
  t.mock.timers.tick(61_000);
  store.endAirtime(id);
  assert.equal(store.airtimeMinutes(), 2);
  assert.equal(store.airtimeMinutes(Date.now()), 0);
  assert.equal(store.callsBy("L", 0), 1);
});

test("the show never repeats a song back to back", () => {
  const songs = buildProgramme(loadLibrary(), loadBreaks()).filter((i) => i.kind === "song").map((i) => i.title);
  songs.forEach((title, i) => assert.notEqual(title, songs[(i + 1) % songs.length], title));
});
