import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMessage } from "../src/drawer.ts";
import { LINES } from "../src/persona.ts";
import { CallSession, type Outbound } from "../src/session.ts";
import { Store } from "../src/store.ts";
import { FakeLlm, show, tick, tracks, type Turn } from "./helpers.ts";

function call(store: Store, listenerId: string | null, turns: Turn[], check = async (m: string): Promise<string | null> => m) {
  const sent: Outbound[] = [];
  const llm = new FakeLlm(turns);
  const session = new CallSession({
    send: (m) => sent.push(m), llm, tracks, show, msPerChar: 0, trackUrl: (t) => t.file, onFinished: () => {},
    forget: (id) => store.forget(id),
    drawer: {
      waiting: store.noteFor(listenerId), timesHeard: listenerId ? store.timesHeard(listenerId) : 0, check,
      leave: (t, s) => store.leaveNote(listenerId!, t, s), heard: (n) => store.noteHeard(n, listenerId),
    },
  }, { callSid: "CA", listenerId, listener: null, region: "NANP" });
  session.start();
  return {
    session, llm, sent,
    spoken: () => sent.map((m) => (m.type === "text" ? m.token : `<${m.type}>`)).join(""),
    hear: async (voicePrompt: string) => { session.handle({ type: "prompt", voicePrompt, last: true }); await tick(15); },
  };
}
const leave = (message: string): Turn => ({ text: "", tools: [{ name: "leave_note", input: { message, song_id: "slow-tide" } }] });

test("a note travels from one caller to the next, and the author hears about it", async () => {
  const store = new Store(":memory:");
  const a = call(store, "A", [leave("You'll sleep eventually.")]);
  await a.hear("tell them they'll sleep eventually");
  assert.match(a.spoken(), /You'll sleep eventually\." And then Slow Tide\. Say yes, and I'll save it for them\.$/);
  assert.equal(store.noteFor("B"), null, "nothing is kept before a yes");
  await a.hear("yes");
  assert.ok(a.spoken().endsWith(LINES.noteSaved));
  a.session.close();
  assert.equal(store.noteFor("A"), null, "nobody gets their own note");

  const b = call(store, "B", [{ text: "Hold on.", tools: [{ name: "pass_note" }] }]);
  await b.hear("hi");
  assert.match(b.spoken(), /left this for whoever came after\. "You'll sleep eventually\." .*Slow Tide\.<play>/);
  b.session.close();
  assert.equal(store.noteFor("B"), null, "not twice to the same person");
  assert.ok(store.noteFor("C"), "but others can still hear it");
  assert.ok(store.noteFor(null), "hidden callers too");

  const again = call(store, "A", []);
  await again.hear("hey");
  assert.match(again.llm.requests[0]!.system, /heard by 1 person/);
  again.session.close();
  store.forget("A");
  assert.equal(store.noteFor("C"), null, "forget me takes the note back");
});

test("no, silence on the matter, or a refusal keeps nothing", async () => {
  const store = new Store(":memory:");
  const no = call(store, "A", [leave("hi")]);
  await no.hear("say hi");
  await no.hear("no");
  assert.ok(no.spoken().endsWith(LINES.noteDropped));
  no.session.close();
  const edit = call(store, "A", [leave("hi"), leave("hello there")]);
  await edit.hear("say hi");
  await edit.hear("make it hello there");
  assert.match(edit.spoken(), /"hello there"/);
  edit.session.close();
  const bad = call(store, "A", [leave("rude")], async () => null);
  await bad.hear("rude");
  assert.ok(bad.spoken().endsWith(LINES.noteRefused));
  bad.session.close();
  assert.equal(store.noteFor("B"), null);
});

test("care mode never passes notes, and hidden callers can't leave one", async () => {
  const store = new Store(":memory:");
  store.leaveNote("A", "Hang in there.", null);
  const c = call(store, "B", [{ text: "I hear you.", tools: [{ name: "pass_note" }] }]);
  await c.hear("I want to die");
  assert.doesNotMatch(c.spoken(), /Hang in there/);
  c.session.close();
  const hidden = call(store, null, [leave("hello"), { text: "Can't tonight." }]);
  await hidden.hear("leave a note");
  assert.match(hidden.spoken(), /Can't tonight/);
  hidden.session.close();
});

test("message check refuses contact details in code and trusts only a clear ok", async () => {
  const llm = new FakeLlm();
  llm.notes = '{"ok": true, "text": "Be [kind]."}';
  assert.equal(await checkMessage(llm, "be kind"), "Be kind.");
  assert.equal(await checkMessage(llm, "call me at 202 555 0123"), null);
  assert.equal(await checkMessage(llm, "just end it all"), null);
  llm.notes = '{"ok": "true", "text": "x"}';
  assert.equal(await checkMessage(llm, "x"), null);
});

test("saying good night after the read-back publishes nothing", async () => {
  const store = new Store(":memory:");
  const c = call(store, "A", [leave("Hydrate."), { text: "Good night. Call me again." }]);
  await c.hear("tell them to hydrate");
  await c.hear("Okay, good night.");
  assert.equal(store.noteFor("B"), null);
  assert.ok(c.spoken().endsWith("<end>"));
  c.session.close();
});
