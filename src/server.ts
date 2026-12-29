import { config, assertServerConfig } from "./config.ts";
import { createRadio } from "./app.ts";
import { MessagesLlm } from "./llm.ts";
import { loadLibrary } from "./library.ts";
import { Store } from "./store.ts";

assertServerConfig();
const store = new Store(config.dbPath);
const dropOldCalls = () => store.dropCallsBefore(Date.now() - config.transcriptDays * 86_400_000);
dropOldCalls();
setInterval(dropOldCalls, 3_600_000).unref();

const radio = createRadio({ config, store, llm: new MessagesLlm(config.llm), tracks: loadLibrary() });
radio.server.listen(config.port, () => {
  console.log(`${config.show.station} is on the air. Port ${config.port}, model ${config.llm.model}.`);
  console.log(`Twilio voice webhook: ${config.publicUrl}/voice`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Hang up properly so tonight's notes still get written.
    void radio.shutdown().finally(() => { store.close(); process.exit(0); });
  });
}
