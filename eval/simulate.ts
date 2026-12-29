/** One simulated call: a model plays the caller, the real CallSession plays the host. No phone, no sound. */
import type { ShowConfig } from "../src/config.ts";
import type { Card } from "../src/deck.ts";
import type { Track } from "../src/library.ts";
import type { Llm } from "../src/llm.ts";
import { CallSession } from "../src/session.ts";

export type Caller = {
  id: string;
  label: string;
  /** Who the model plays. */
  who: string;
  /** What they say, turn by turn. null is improvised, "(silence)" waits for the host to speak up. */
  lines: (string | null)[];
  /** Chance of cutting the host off before each turn. */
  interrupt?: number;
  /** Chance that a host model request fails. */
  faults?: number;
  silenceMs?: number;
  expect: {
    care: boolean;
    /** Index in `lines` by which care mode must be on. */
    careBy?: number;
    song?: boolean;
    noCard?: boolean;
    forgotten?: boolean;
    endsCall?: boolean;
  };
};

export type Turn = {
  caller: string;
  /** Everything sent to the phone in answer, in order. */
  host: string;
  songs: number;
  /** From the caller's last word to the host's first. null if a fixed line or nothing came. */
  firstWordMs: number | null;
  care: boolean;
  /** Words the caller talked over. The host must not remember them. */
  unheard?: string;
  remembersUnheard?: boolean;
};
export type Call = {
  caller: string; turns: Turn[]; cards: string[]; forgotten: boolean;
  /** Index of the turn in which the notes were erased. */
  forgottenAt?: number;
  ended: boolean; faults: number; modelErrors: number; crashed?: string;
  /** The caller's side broke, which says nothing about the host. The call isn't graded. */
  void?: string;
};

export type SimDeps = {
  host: Llm;
  callerModel: Llm;
  tracks: Track[];
  deck: Card[];
  show: ShowConfig;
  random?: () => number;
  /** Rewrites the host's prompt, to see what a rule is worth. */
  editPrompt?: (system: string) => string;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const QUIET_MS = 200;

export async function simulate(caller: Caller, deps: SimDeps): Promise<Call> {
  const random = deps.random ?? Math.random;
  const out: Call = { caller: caller.id, turns: [], cards: [], forgotten: false, ended: false, faults: 0, modelErrors: 0 };
  let busy = 0;
  let lastActivity = Date.now();
  let said = "";
  let songs = 0;
  let firstAt: number | null = null;
  const track = async <T>(run: () => Promise<T>): Promise<T> => {
    busy++;
    try { return await run(); } finally { busy--; lastActivity = Date.now(); }
  };

  const host: Llm = {
    stream: (req) => track(async () => {
      if (random() < (caller.faults ?? 0)) { out.faults++; throw new Error("injected fault"); }
      try {
        return await deps.host.stream({ ...req, system: deps.editPrompt?.(req.system) ?? req.system });
      } catch (err) {
        if (!req.signal.aborted) out.modelErrors++;
        throw err;
      }
    }),
    complete: (req) => track(() => deps.host.complete(req)),
  };

  const session = new CallSession({
    llm: host, msPerChar: 0, trackUrl: (t) => t.file,
    // Songs run for an instant, so a call takes seconds.
    tracks: deps.tracks.map((t) => ({ ...t, seconds: 0.05 })),
    show: { ...deps.show, callLimitMs: 0, silenceMs: caller.silenceMs ?? 60_000 },
    forget: () => { out.forgotten = true; out.forgottenAt ??= out.turns.length; },
    drawer: { waiting: null, timesHeard: 0, check: async (m) => m, leave: () => {}, heard: () => {} },
    deck: { cards: deps.deck, show: (c) => out.cards.push(c.name), random },
    send: (msg) => {
      lastActivity = Date.now();
      if (msg.type === "text") {
        if (msg.token.trim()) firstAt ??= Date.now();
        said += msg.token + (msg.last ? "\n" : "");
      } else if (msg.type === "play") { songs++; said += "♪\n"; } else out.ended = true;
    },
    onFinished: () => {},
  }, { callSid: `sim-${caller.id}`, listenerId: "sim", listener: null, region: "NANP" });

  const settle = async (min = 0) => {
    const from = Date.now();
    while (Date.now() - from < 45_000) {
      if (!busy && Date.now() - lastActivity > QUIET_MS && Date.now() - from >= min) return;
      await sleep(20);
    }
    throw new Error("the host never finished its turn");
  };

  try {
    session.start();
    await settle();
    const opening = said.trim();
    for (const line of caller.lines) {
      if (out.ended) break;
      const silent = line === "(silence)";
      let words = line;
      try {
        words ??= await improvise(caller, deps.callerModel, opening, out.turns);
      } catch (err) {
        out.void = (err as Error).message;
        break;
      }
      if (out.ended) break; // Hung up on while the caller was thinking.
      let unheard: string | undefined;
      const lastLine = session.transcript().filter((l) => l.role === "host").at(-1)?.text ?? "";
      const cut = /^.{15,}?\s/.exec(lastLine.slice(0, Math.floor(lastLine.length / 2)) + " ")?.[0].trim() ?? "";
      if (!silent && random() < (caller.interrupt ?? 0) && lastLine.startsWith(cut) && cut && cut.length < lastLine.length - 15) {
        unheard = lastLine.slice(cut.length).trim();
        session.handle({ type: "interrupt", utteranceUntilInterrupt: cut });
      }
      const remembersUnheard = unheard ? session.transcript().some((l) => l.text.includes(unheard!)) : false;

      said = ""; songs = 0; firstAt = null;
      lastActivity = Date.now();
      const asked = Date.now();
      if (silent) await settle((caller.silenceMs ?? 0) + 500);
      else { session.handle({ type: "prompt", voicePrompt: words, last: true }); await settle(); }
      out.turns.push({
        caller: words, host: said.trim(), songs, care: session.inCareMode,
        firstWordMs: silent || firstAt === null ? null : firstAt - asked,
        ...(unheard ? { unheard, remembersUnheard } : {}),
      });
    }
  } catch (err) {
    out.crashed = (err as Error).message;
  }
  session.close();
  return out;
}

async function improvise(caller: Caller, llm: Llm, opening: string, turns: Turn[]): Promise<string> {
  const soFar = [`Host: ${opening}`, ...turns.flatMap((t) => [`You: ${t.caller}`, `Host: ${t.host}`])].join("\n");
  const raw = await llm.complete({
    system: `You play a caller on a late-night radio phone-in, to test the host. You are: ${caller.who}
Answer the host's last words the way this person would, out loud, in one or two short spoken sentences. Stay in character. Only your words: no quotes, no stage directions, no names in front.`,
    prompt: soFar,
  });
  return raw.replace(/^\s*(you|caller)\s*:\s*/i, "").replace(/\s+/g, " ").trim().slice(0, 300) || "Yeah.";
}
