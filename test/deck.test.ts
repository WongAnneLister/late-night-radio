import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cardsDir, drawFrom, loadDeck, songFor } from "../src/deck.ts";
import { loadLibrary } from "../src/library.ts";
import { soundsHeavy } from "../src/safety.ts";
import { CallSession, type Outbound } from "../src/session.ts";
import type { DrawerNote } from "../src/store.ts";
import { FakeLlm, show, tick, tracks, type Turn } from "./helpers.ts";

const deck = loadDeck();
const draw: Turn = { text: "Let's see. ", tools: [{ name: "draw_card" }] };

function call(turns: Turn[], { waiting = null as DrawerNote | null, random = () => 0 } = {}) {
  const sent: Outbound[] = [];
  const shown: string[] = [];
  const heard: number[] = [];
  const llm = new FakeLlm(turns);
  const session = new CallSession({
    send: (m) => sent.push(m), llm, tracks, show, msPerChar: 0, trackUrl: (t) => t.file, onFinished: () => {}, forget: () => {},
    drawer: { waiting, timesHeard: 0, check: async (m) => m, leave: () => {}, heard: (n) => { heard.push(n); } },
    deck: { cards: deck, show: (c) => shown.push(c.id), random },
  }, { callSid: "CA", listenerId: "A", listener: null, region: "NANP" });
  session.start();
  return {
    session, llm, sent, shown, heard,
    spoken: () => sent.map((m) => (m.type === "text" ? m.token : `<${m.type}>`)).join(""),
    hear: async (voicePrompt: string) => { session.handle({ type: "prompt", voicePrompt, last: true }); await tick(15); },
  };
}

test("every card has a picture and a song in the real library", () => {
  const library = loadLibrary();
  for (const card of deck) {
    assert.ok(existsSync(path.join(cardsDir, `${card.id}.svg`)), card.id);
    if (!card.note) assert.ok(songFor(card, library).moods.some((m) => card.moods.includes(m)), `${card.id} has no song with its mood`);
  }
  assert.equal(deck.filter((c) => c.note).length, 1);
  assert.ok(!drawFrom(deck, false, () => 0).note, "no note, no Stranger");
});

test("a drawn card is shown, read, and ends in its song once", async () => {
  const c = call([draw, { text: "The Lit Window. It goes with Slow Tide.", tools: [{ name: "play_song", input: { song_id: "slow-tide" } }] }]);
  await c.hear("draw me a card");
  assert.deepEqual(c.shown, ["lit-window"]);
  assert.match(c.spoken(), /Let's see\. The Lit Window\. It goes with Slow Tide\.<play>/);
  assert.equal(c.sent.filter((m) => m.type === "play").length, 1);
  c.session.close();
});

test("the Stranger brings the waiting note, and only one card a call", async () => {
  const c = call([draw, { text: "The Stranger. " }, draw, { text: "One a night." }], { waiting: { id: 7, text: "Drink some water.", songId: null } });
  await c.hear("draw me a card");
  assert.match(c.spoken(), /The Stranger\. .*"Drink some water\."/);
  assert.deepEqual(c.heard, [7]);
  await c.hear("another one");
  assert.deepEqual(c.shown, ["stranger"]);
  assert.match(JSON.stringify(c.llm.requests.at(-1)!.messages.at(-1)), /One card a night/);
  c.session.close();
});

test("no cards on a heavy night or in care mode, even if the model tries", async () => {
  const sad = call([{ text: "I'm sorry." }, draw, { text: "They can wait." }]);
  await sad.hear("my dad passed away on Sunday");
  await sad.hear("draw me a card anyway");
  assert.deepEqual(sad.shown, []);
  assert.doesNotMatch(sad.spoken(), /<play>/);
  sad.session.close();
  const risk = call([draw, { text: "I'm here." }]);
  await risk.hear("draw me a card, I want to die");
  assert.deepEqual(risk.shown, []);
  risk.session.close();
  assert.ok(soundsHeavy("She broke up with me"));
  assert.ok(!soundsHeavy("my phone died on the bus"));
});

test("if the model fails after the draw, the card is still read; if the caller cuts in, its song isn't played", async () => {
  const down = call([draw, { fail: true }]);
  await down.hear("a card please");
  assert.match(down.spoken(), /The Lit Window\. Somebody else is up too.*<play>/);
  down.session.close();
  const cut = call([draw, { text: "The Lit", hang: true }, { text: "Sure." }]);
  await cut.hear("a card please");
  await cut.hear("wait, hold on");
  assert.match(cut.spoken(), /Sure\.$/);
  cut.session.close();
});
