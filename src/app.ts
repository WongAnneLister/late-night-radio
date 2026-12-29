import { createServer } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import twilio from "twilio";
import { WebSocketServer, type WebSocket } from "ws";
import type { config as Config } from "./config.ts";
import { listenerIdFor, regionFor, type Region } from "./identity.ts";
import { audioDir, type Track } from "./library.ts";
import { PhoneLine } from "./line.ts";
import type { Llm } from "./llm.ts";
import { Memory } from "./memory.ts";
import { LINES } from "./persona.ts";
import { crisisLine } from "./safety.ts";
import { CallSession, type Inbound } from "./session.ts";
import type { Store } from "./store.ts";
import { Audience, buildProgramme, loadBreaks } from "./broadcast.ts";
import { cardsDir, loadDeck, songFor, type Card } from "./deck.ts";
import { checkMessage } from "./drawer.ts";
import { adminPage } from "./admin.ts";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
const voiceSdk = path.resolve(publicDir, "../node_modules/@twilio/voice-sdk/dist/twilio.min.js");
const VoiceResponse = twilio.twiml.VoiceResponse;

type Deps = {
  config: typeof Config;
  store: Store;
  llm: Llm;
  tracks: Track[];
  /** Replaced in tests. */
  pull?: (w: { callSid: string; queueSid: string }) => Promise<void>;
  msPerChar?: number;
};

export function createRadio({ config, store, llm, tracks, pull, msPerChar }: Deps) {
  const app = express();
  const server = createServer(app);
  const memory = new Memory(store, llm);
  const sessions = new Set<{ session: CallSession; ws: WebSocket }>();
  const saving = new Set<Promise<void>>();
  /** Who is behind each answered call, held only until the call ends. */
  const deck = loadDeck();
  /** The card a caller drew, shown on their own page until the call ends. */
  const dealt = new Map<string, Card>();
  const callers = new Map<string, { listenerId: string | null; region: Region }>();

  const line = new PhoneLine({
    pull: pull ?? (async ({ callSid, queueSid }) => {
      const client = twilio(config.twilio.accountSid, config.twilio.authToken);
      await client.queues(queueSid).members(callSid).update({ url: `${config.publicUrl}/voice/on-air`, method: "POST" });
    }),
  });

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.get("/health", (_req, res) => { res.json({ ok: true, onAir: line.busy, waiting: line.waiting }); });
  app.use("/cards", express.static(cardsDir, { index: false, maxAge: "1h" }));
  app.use("/audio", express.static(audioDir, { index: false, maxAge: "1h" }));

  // ---- Twilio webhooks ----

  const fromTwilio = [
    express.urlencoded({ extended: false, limit: "50kb" }),
    (req: Request, res: Response, next: NextFunction) => {
      if (!config.twilio.authToken) return void res.sendStatus(503);
      const signature = req.header("x-twilio-signature") ?? "";
      if (twilio.validateRequest(config.twilio.authToken, signature, config.publicUrl + req.originalUrl, req.body ?? {})) return next();
      console.warn(`[webhook] bad signature on ${req.path}. Does PUBLIC_URL match the address Twilio calls?`);
      res.sendStatus(403);
    },
  ];
  const xml = (res: Response, twiml: { toString(): string }) => { res.type("text/xml").send(twiml.toString()); };
  const form = (req: Request, key: string) => (typeof req.body?.[key] === "string" ? (req.body[key] as string) : "");

  /** TwiML that opens the conversation, or null if the line is taken. */
  function onAir(callSid: string) {
    const token = line.claim(callSid);
    if (!token) return null;
    const twiml = new VoiceResponse();
    const relay = twiml.connect({ action: `${config.publicUrl}/voice/after` }).conversationRelay({
      url: `${config.publicUrl.replace(/^http/, "ws")}/relay`,
      language: "en-US",
      interruptible: "any",
      ignorebackchannel: "true",
      events: "speaker-events",
      ...(config.tts.provider ? { ttsProvider: config.tts.provider } : {}),
      ...(config.tts.voice ? { voice: config.tts.voice } : {}),
      hints: [config.show.host, config.show.station, "forget me", "draw me a card", ...tracks.map((t) => t.title)].join(","),
    });
    relay.parameter({ name: "token", value: token });
    return twiml;
  }

  /** Why this call can't go on air, or null if it can. */
  function capReached(listenerId: string | null): "line" | "caller" | null {
    const { dailyMinutes, totalMinutes, callerDailyCalls } = config.caps;
    const dayAgo = Date.now() - 86_400_000;
    if (totalMinutes && store.airtimeMinutes() >= totalMinutes) return "line";
    if (dailyMinutes && store.airtimeMinutes(dayAgo) >= dailyMinutes) return "line";
    if (callerDailyCalls && listenerId && store.callsBy(listenerId, dayAgo) >= callerDailyCalls) return "caller";
    return null;
  }

  function offAir(callSid: string, why: "line" | "caller") {
    console.log(`[call ${callSid}] turned away: ${why === "line" ? "airtime cap" : "caller's daily calls"}`);
    line.leave(callSid);
    callers.delete(callSid);
    const twiml = new VoiceResponse();
    twiml.say(`You've reached ${config.show.station}. ${why === "line" ? LINES.offAir : LINES.enoughToday} ${crisisLine("UNKNOWN")}`);
    twiml.hangup();
    return twiml;
  }

  function hold(): InstanceType<typeof VoiceResponse> {
    const twiml = new VoiceResponse();
    twiml.enqueue({ waitUrl: `${config.publicUrl}/voice/wait`, waitUrlMethod: "POST" }, "late-night-radio");
    // Reached when the wait document lets them out because it's their turn.
    twiml.redirect({ method: "POST" }, `${config.publicUrl}/voice/on-air`);
    return twiml;
  }

  app.post("/voice", fromTwilio, (req: Request, res: Response) => {
    const callSid = form(req, "CallSid");
    const from = form(req, "From");
    const listenerId = listenerIdFor(from, config.identitySecret);
    const cap = capReached(listenerId);
    if (cap) return xml(res, offAir(callSid, cap));
    callers.set(callSid, { listenerId, region: regionFor(from) });
    xml(res, onAir(callSid) ?? hold());
  });

  app.post("/voice/on-air", fromTwilio, (req: Request, res: Response) => {
    const callSid = form(req, "CallSid");
    // The cap may have been reached while they were waiting.
    if (capReached(null)) return xml(res, offAir(callSid, "line"));
    xml(res, onAir(callSid) ?? hold());
  });

  app.post("/voice/wait", fromTwilio, (req: Request, res: Response) => {
    const twiml = new VoiceResponse();
    const ahead = line.wait(form(req, "CallSid"), form(req, "QueueSid"));
    if (ahead === 0) {
      twiml.leave();
      return xml(res, twiml);
    }
    const { station } = config.show;
    twiml.say(ahead === 1
      ? `You've reached ${station}. The host is with one caller, and you're next. Stay with the music.`
      : `You've reached ${station}. There are ${ahead} people ahead of you. Stay with the music.`);
    twiml.play(trackUrl(tracks[Math.floor(Math.random() * tracks.length)]!));
    xml(res, twiml);
  });

  app.post("/voice/after", fromTwilio, (req: Request, res: Response) => {
    const callSid = form(req, "CallSid");
    line.release(callSid);
    const twiml = new VoiceResponse();
    if (form(req, "SessionStatus") === "failed") {
      console.error(`[call ${callSid}] relay failed: ${form(req, "ErrorCode")} ${form(req, "ErrorMessage")}`);
      twiml.say("We lost the signal for a moment. Please call again.");
    }
    twiml.hangup();
    xml(res, twiml);
  });

  /** Set as the number's status callback. Clears people who hang up while waiting. */
  app.post("/voice/status", fromTwilio, (req: Request, res: Response) => {
    const callSid = form(req, "CallSid");
    if (["completed", "busy", "failed", "no-answer", "canceled"].includes(form(req, "CallStatus"))) {
      line.leave(callSid);
      line.release(callSid);
      callers.delete(callSid);
    }
    res.sendStatus(204);
  });

  // ---- Conversation ----

  const trackUrl = (t: Track) => `${config.publicUrl}/audio/${encodeURIComponent(path.basename(t.file))}`;
  const wss = new WebSocketServer({ server, path: "/relay", maxPayload: 64 * 1024 });

  wss.on("connection", (ws) => {
    let entry: { session: CallSession; ws: WebSocket } | null = null;
    let greeted = false;
    const setupTimer = setTimeout(() => ws.close(1008, "no setup"), 10_000);
    ws.on("error", (err) => console.warn("[relay]", err.message));

    ws.on("message", async (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      if (msg.type !== "setup") return entry?.session.handle(msg as Inbound);

      const callSid = String(msg.callSid ?? "");
      if (greeted || !line.goLive(callSid, String(msg.customParameters?.token ?? ""))) return ws.close(1008, "not your turn");
      greeted = true;
      clearTimeout(setupTimer);
      ws.once("close", () => { line.release(callSid); callers.delete(callSid); });

      const caller = callers.get(callSid) ?? { listenerId: null, region: "UNKNOWN" as Region };
      const airtime = store.startAirtime(caller.listenerId);
      let listener = null;
      try {
        listener = caller.listenerId ? await memory.load(caller.listenerId) : null;
      } catch (err) {
        console.error("[memory] load failed:", err);
      }
      if (ws.readyState !== ws.OPEN) return;

      const session = new CallSession({
        send: (out) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(out)); },
        llm, tracks, show: config.show, trackUrl, msPerChar,
        forget: (id) => memory.forget(id),
        drawer: {
          waiting: store.noteFor(caller.listenerId),
          timesHeard: caller.listenerId ? store.timesHeard(caller.listenerId) : 0,
          check: (message) => checkMessage(llm, message),
          leave: (text, songId) => store.leaveNote(caller.listenerId!, text, songId),
          heard: (noteId) => store.noteHeard(noteId, caller.listenerId),
        },
        deck: { cards: deck, show: (card) => { if (caller.listenerId) dealt.set(caller.listenerId, card); } },
        onFinished: (record) => {
          if (caller.listenerId) dealt.delete(caller.listenerId);
          store.endAirtime(airtime);
          if (!record) return;
          const job = memory.remember(record).finally(() => saving.delete(job));
          saving.add(job);
        },
      }, { callSid, ...caller, listener });
      const self = { session, ws };
      entry = self;
      sessions.add(self);
      ws.once("close", () => { sessions.delete(self); session.close(); });
      session.start();
    });
    ws.once("close", () => clearTimeout(setupTimer));
  });

  // ---- The show, for anyone with the page open ----

  const softphoneOn = !!(config.twilio.authToken && config.twilio.apiKey && config.twilio.apiSecret && config.twilio.twimlAppSid && config.softphonePasscode);
  const programme = buildProgramme(tracks, loadBreaks());
  const loopSeconds = programme.reduce((sum, item) => sum + item.seconds, 0);
  const audience = new Audience();
  app.get("/", (_req, res) => { res.sendFile(path.join(publicDir, "index.html")); });
  app.get("/phone", (_req, res) => { res.redirect("/"); });
  app.get("/radio/programme", (_req, res) => { res.json({ station: config.show.station, host: config.show.host, items: programme }); });
  // Everyone is at the same point in the same show. With ?listening=<id> the caller gets a lit window.
  app.get("/radio/now", (req, res) => {
    const id = String(req.query.listening ?? "");
    const slot = /^[a-f0-9]{32}$/.test(id) ? audience.here(id) : null;
    res.set("Cache-Control", "no-store").json({
      position: (Date.now() / 1000) % loopSeconds,
      onAir: line.busy, waiting: line.waiting, phoneOpen: softphoneOn,
      you: slot, windows: audience.slots(),
    });
  });

  // Cards anyone may turn over on the page. The Stranger isn't among them: notes are only read to callers.
  const shown = (card: Card) => ({ id: card.id, name: card.name, line: card.line, song: card.note ? null : songFor(card, tracks).title });
  app.get("/radio/cards", (_req, res) => { res.json(deck.filter((c) => !c.note).map(shown)); });

  // ---- Browser softphone ----

  // Asked by the page during a call. Only the browser that placed the call knows its device id.
  app.post("/phone/card", express.json({ limit: "2kb" }), (req, res) => {
    const id = listenerIdFor(`client:web_${String(req.body?.device ?? "")}`, config.identitySecret);
    const card = id && dealt.get(id);
    res.set("Cache-Control", "no-store").json({ card: card ? { ...shown(card), song: null } : null });
  });

  app.get("/phone/twilio.min.js", (_req, res) => {
    res.sendFile(voiceSdk);
  });
  const tooMany = attemptLimiter(20, 10 * 60_000);
  app.post("/phone/token", express.json({ limit: "2kb" }), (req, res) => {
    if (!softphoneOn) return void res.status(503).json({ error: "The browser phone isn't set up." });
    if (tooMany(req.ip ?? "")) return void res.status(429).json({ error: "Too many tries. Wait a few minutes." });
    if (!sameSecret(String(req.body?.passcode ?? ""), config.softphonePasscode)) return void res.status(401).json({ error: "That passcode isn't right." });
    const device = String(req.body?.device ?? "");
    if (!/^[a-f0-9]{32}$/.test(device)) return void res.status(400).json({ error: "Bad device id." });
    const { AccessToken } = twilio.jwt;
    const token = new AccessToken(config.twilio.accountSid, config.twilio.apiKey, config.twilio.apiSecret, { identity: `web_${device}`, ttl: 900 });
    token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: config.twilio.twimlAppSid, incomingAllow: false }));
    res.json({ token: token.toJwt() });
  });

  // ---- Station log ----

  const tooManyAdmin = attemptLimiter(20, 10 * 60_000);
  app.get("/admin", (req, res) => {
    if (!config.adminPassword) return void res.sendStatus(404);
    const [, encoded = ""] = (req.header("authorization") ?? "").split(" ");
    const password = Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":");
    if (!sameSecret(password, config.adminPassword)) {
      if (encoded && tooManyAdmin(req.ip ?? "")) return void res.sendStatus(429);
      return void res.set("WWW-Authenticate", 'Basic realm="station log"').sendStatus(401);
    }
    res.set("Cache-Control", "no-store").send(adminPage(store.recentCalls(), config.show, [
      ["Last 24 hours", store.airtimeMinutes(Date.now() - 86_400_000), config.caps.dailyMinutes],
      ["In total", store.airtimeMinutes(), config.caps.totalMinutes],
    ]));
  });

  return {
    server, line, memory,
    /** Ends live calls and waits for their notes. */
    async shutdown(): Promise<void> {
      for (const { session, ws } of sessions) { session.close(); ws.close(1001); }
      await Promise.allSettled([...saving]);
      wss.close();
      server.close();
    },
  };
}

function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

function attemptLimiter(max: number, windowMs: number) {
  const seen = new Map<string, { count: number; until: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    if (seen.size > 5000) for (const [k, v] of seen) if (v.until < now) seen.delete(k);
    const s = seen.get(key);
    if (!s || s.until < now) { seen.set(key, { count: 1, until: now + windowMs }); return false; }
    return ++s.count > max;
  };
}
