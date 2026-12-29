import { config, assertServerConfig, phoneConfigured } from "./config.ts";
import { createRadio } from "./app.ts";
import { MessagesLlm } from "./llm.ts";
import { loadLibrary } from "./library.ts";
import { Store } from "./store.ts";

assertServerConfig();
const store = new Store(config.dbPath);
const dropOldCalls = () => store.dropCallsBefore(Date.now() - config.transcriptDays * 86_400_000);
dropOldCalls();
setInterval(dropOldCalls, 3_600_000).unref();

const radio = createRadio({ config, store, llm: new MessagesLlm({ ...config.llm, apiKey: config.llm.apiKey || "not-set" }), tracks: loadLibrary() });
radio.server.listen(config.port, () => {
  console.log(`${config.show.station} is on the air: http://localhost:${config.port}`);
  console.log(phoneConfigured
    ? `Phone line open, model ${config.llm.model}. Twilio voice webhook: ${config.publicUrl}/voice`
    : "Listening only. Add the Twilio settings to .env to open the phone line.");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Hang up properly so tonight's notes still get written.
    void radio.shutdown().finally(() => { store.close(); process.exit(0); });
  });
}
