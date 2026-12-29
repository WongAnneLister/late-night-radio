import type { Llm, Message, TurnResult } from "../src/llm.ts";
import type { Track } from "../src/library.ts";
import type { ShowConfig } from "../src/config.ts";

export const show: ShowConfig = {
  station: "Late Night Radio", host: "Marlowe", timeZone: "America/New_York",
  callLimitMs: 0, wrapUpMs: 0, silenceMs: 60_000,
};

export const tracks: Track[] = [{
  id: "slow-tide", title: "Slow Tide", artist: "the machine", file: "slow-tide.mp3", seconds: 0.05,
  moods: ["slow"], feel: "soft", license: "MIT", source: "test",
}];

export type Turn = { text?: string; tools?: { name: string; input?: Record<string, unknown> }[]; fail?: boolean; hang?: boolean };

/** Plays back scripted turns and checks that every request is one the real API would accept. */
export class FakeLlm implements Llm {
  turns: Turn[];
  requests: { system: string; messages: Message[] }[] = [];
  notes = JSON.stringify({ name: "Mei", recent: "Studying for exams.", mood: "tired", topics: ["exams"], likedSongs: ["Slow Tide"], avoid: [], nextOpening: "Mei. How did the exam go?", summary: "Talked about exams." });
  notesDelayMs = 0;
  notesPrompts: string[] = [];
  private n = 0;

  constructor(turns: Turn[] = []) { this.turns = turns; }

  async stream({ system, messages, signal, onText }: Parameters<Llm["stream"]>[0]): Promise<TurnResult> {
    assertValid(messages);
    this.requests.push({ system, messages: structuredClone(messages) });
    const turn = this.turns.shift() ?? { text: "Mm. Go on." };
    await tick();
    if (turn.fail) throw new Error("scripted failure");
    for (const word of (turn.text ?? "").match(/\S+\s*/g) ?? []) onText(word);
    if (turn.hang) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const toolUses = (turn.tools ?? []).map((t) => ({ id: `tool_${++this.n}`, name: t.name, input: t.input ?? {} }));
    return { toolUses, stopReason: toolUses.length ? "tool_use" : "end_turn" };
  }

  async complete({ prompt }: { system: string; prompt: string }): Promise<string> {
    this.notesPrompts.push(prompt);
    await tick(this.notesDelayMs);
    return this.notes;
  }
}

function assertValid(messages: Message[]): void {
  if (messages[0]?.role !== "user" || messages.at(-1)?.role !== "user") throw new Error("must start and end with user");
  messages.forEach((m, i) => {
    const blocks = m.content as any[];
    if (!blocks.length) throw new Error("empty message");
    if (i && messages[i - 1]!.role === m.role) throw new Error("roles must alternate");
    if (blocks.some((b) => b.type === "text" && !b.text.trim())) throw new Error("empty text block");
    const uses = blocks.filter((b) => b.type === "tool_use").map((b) => b.id);
    const next = (messages[i + 1]?.content ?? []) as any[];
    const results = next.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
    if (uses.join() !== results.join()) throw new Error(`tool calls ${uses} answered by ${results}`);
    const firstOther = next.findIndex((b) => b.type !== "tool_result");
    if (uses.length && firstOther >= 0 && firstOther < results.length) throw new Error("tool results must come first");
  });
}

export const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

export async function until<T>(get: () => T | undefined | null | false, what = "condition", ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = get();
    if (v) return v;
    await tick(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}
