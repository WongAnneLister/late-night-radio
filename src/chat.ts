/** Talk to the host by typing, with no phone and no Twilio. Memory works too: run it twice.
 * To be a second caller: npm run chat -- +12025550199 */
import { createInterface } from "node:readline";
import { config } from "./config.ts";
import { loadDeck } from "./deck.ts";
import { checkMessage } from "./drawer.ts";
import { listenerIdFor } from "./identity.ts";
import { loadLibrary } from "./library.ts";
import { MessagesLlm } from "./llm.ts";
import { Memory } from "./memory.ts";
import { CallSession } from "./session.ts";
import { Store } from "./store.ts";

if (!config.llm.apiKey) {
  console.error("Set LLM_API_KEY in .env first.");
  process.exit(1);
}
const store = new Store(process.env.CHAT_DB_PATH ?? "data/chat.db");
const llm = new MessagesLlm(config.llm);
const memory = new Memory(store, llm);
const listenerId = listenerIdFor(process.argv[2] ?? "+12025550123", "local-chat-only")!;
const rl = createInterface({ input: process.stdin });

let asked = 0;
let timing = false;
let done = false;
const session = new CallSession({
  llm, tracks: loadLibrary(), show: config.show, trackUrl: (t) => t.file,
  forget: (id) => memory.forget(id),
  drawer: {
    waiting: store.noteFor(listenerId), timesHeard: store.timesHeard(listenerId),
    check: (message) => checkMessage(llm, message),
    leave: (text, songId) => store.leaveNote(listenerId, text, songId),
    heard: (noteId) => store.noteHeard(noteId, listenerId),
  },
  deck: { cards: loadDeck(), show: (card) => process.stdout.write(`\n[ ${card.name} ]\n`) },
  send: (msg) => {
    if (msg.type === "text") {
      if (timing && msg.token.trim()) { process.stdout.write(`(${Date.now() - asked} ms) `); timing = false; }
      process.stdout.write(msg.token + (msg.last ? "\n" : ""));
    } else if (msg.type === "play") process.stdout.write(`♪ ${msg.source}\n`);
    else hangUp();
  },
  onFinished: (record) => {
    void (async () => {
      if (record) {
        console.log("\nWriting notes...");
        await memory.remember(record);
        console.log(store.getListener(listenerId)?.profile ?? "Nothing kept.");
      }
      store.close();
    })();
  },
}, { callSid: `chat-${Date.now()}`, listenerId, region: "NANP", listener: store.getListener(listenerId) });

function hangUp() {
  if (done) return;
  done = true;
  rl.close();
  session.close();
}

console.log("Type to talk. Ctrl+D hangs up.\n");
session.start();
rl.on("line", (text) => {
  asked = Date.now();
  timing = true;
  session.handle({ type: "interrupt" });
  session.handle({ type: "prompt", voicePrompt: text, last: true });
});
rl.on("close", hangUp);
