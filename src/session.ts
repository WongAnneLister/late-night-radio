import type { ShowConfig } from "./config.ts";
import { drawFrom, songFor, type Card } from "./deck.ts";
import type { Region } from "./identity.ts";
import type { Track } from "./library.ts";
import type { Llm, Message, ToolUse } from "./llm.ts";
import type { CallRecord, DrawerNote, Line, Listener } from "./store.ts";
import { hostPrompt, LINES, opening, readBack, readNote, TOOLS } from "./persona.ts";
import { asksAboutDanger, CARE_FALLBACKS, CARE_FORGET, CARE_PRESENCE, careInstructions, confirmsErasing, crisisLine, mentionsCrisisLine, soundsAtRisk, soundsHeavy } from "./safety.ts";

/** Messages we send to Twilio ConversationRelay. */
export type Outbound =
  | { type: "text"; token: string; last: boolean; interruptible?: boolean }
  | { type: "play"; source: string; loop: number; preemptible: boolean; interruptible: boolean }
  | { type: "end"; handoffData?: string };

/** Messages Twilio ConversationRelay sends us (only the parts we use). */
export type Inbound =
  | { type: "prompt"; voicePrompt: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt?: string }
  | { type: "info"; name?: string; value?: unknown }
  | { type: "error"; description?: string }
  | { type: "dtmf" | "setup" };

export type SessionDeps = {
  send: (msg: Outbound) => void;
  llm: Llm;
  tracks: Track[];
  show: ShowConfig;
  trackUrl: (track: Track) => string;
  forget: (listenerId: string) => void;
  /** Notes callers leave for each other. */
  drawer?: {
    waiting: DrawerNote | null;
    timesHeard: number;
    /** The words as they may be read on air, or null if they may not. */
    check: (message: string) => Promise<string | null>;
    leave: (text: string, songId: string | null) => void;
    heard: (noteId: number) => void;
  };
  /** The cards, and where to show the one that was turned over. */
  deck?: { cards: Card[]; show: (card: Card) => void; random?: () => number };
  /** Runs once, when the call is over. Null when nothing may be kept. */
  onFinished: (record: Omit<CallRecord, "summary"> | null) => void;
  /** Speech rate used to guess when a line has finished playing. Tests set it to 0. */
  msPerChar?: number;
};

type Block = Exclude<Message["content"], string>[number];
type Note = { role: "user" | "assistant"; content: Block[] };

/** Erasing can't be undone, so only a clear yes counts. */
export function readsAsYes(text: string): boolean | null {
  const t = text.toLowerCase();
  if (/^\W*(no|nope|nah|don'?t|do not|never ?mind|wait|stop|cancel|keep)\b/.test(t)) return false;
  if (/\b(but|actually|instead|change|not|except)\b/.test(t)) return null;
  if (/^\W*(yes|yep|yup|do it|go ahead|go for it|erase|delete)\b/.test(t)) return true;
  // "Okay" and "yeah" also start goodbyes ("Okay, good night"), so nothing but agreement may follow them.
  const soft = /^\W*(yeah|sure|please|ok|okay|sounds good|perfect|that'?s (good|fine|right))\b(.*)$/s.exec(t);
  return soft && (soft[3]!.match(/[a-z']+/g) ?? []).every((w) => AGREEING.has(w)) ? true : null;
}
const AGREEING = new Set("yes yeah yep sure ok okay please do it go ahead for that that's thats it's its is sounds looks good great fine perfect right correct works me erase delete send leave read save them everything all thing thanks thank you marlowe".split(" "));
/** The caller is leaving, going by how their sentence ends. */
const CALLER_BYE = /\b(good\s?night|(good)?bye|(got to|gotta|have to|need to) (go|run)|hang(ing)? up|talk (to you )?(later|soon))\b\W*(\w+\W*){0,3}$/i;
const HOST_BYE = /\b(good\s?night|(good)?bye|sleep well|take care|good luck|go on\b|(call|ring)( me| us)? (again|back|after|once|when)|see you)\b/i;
const FORGET = /(?<!\b(?:don'?t|do not|never|won'?t|not|didn'?t|you|to)\s)\bforget\s+(about\s+)?me\b|\b(delete|erase|remove|wipe)\s+(all\s+)?(of\s+)?my\s+(data|info|information|notes?|calls?|recordings?|history|records?|number)\b/i;
const MAX_CARE_CHECKINS = 20;

export class CallSession {
  private history: Note[] = [];
  private pendingResults: Block[] = [];
  private lines: { role: Line["role"]; block: { text: string } }[] = [];
  private generation: AbortController | null = null;
  private song: { track: Track; startedAt: number; timer: NodeJS.Timeout } | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private limitTimers: NodeJS.Timeout[] = [];
  private endTimer: NodeJS.Timeout | null = null;
  private busyUntil = 0;
  private silences = 0;
  private played = new Set<string>();
  private care = false;
  private crisisLineGiven = false;
  private careFallbacks = 0;
  /** Erasing notes during care mode: "due" means the host still has to say how, "offered" that they've been told. */
  private careForget: "no" | "due" | "offered" = "no";
  private wrappingUp = false;
  private timeUp = false;
  /** "open" while talking, "goodbye" once the last line is being spoken, "closed" after hangup. */
  private phase: "open" | "goodbye" | "closed" = "open";
  private repliedDuringGoodbye = false;
  private awaitingForget = false;
  private leaving = false;
  private callerTurns = 0;
  private waitingNote: DrawerNote | null;
  /** A message the caller wants to leave: being checked (no text yet), or read back and awaiting their yes. */
  private draft: { text: string | null; songId: string | null } | null = null;
  /** One card a call. "due" from the draw until its song or note has started. */
  private card: { card: Card; track: Track | null; due: boolean } | null = null;
  private heavy = false;
  private keepNothing: boolean;
  private startedAt = Date.now();
  private basePrompt: string;
  private msPerChar: number;
  private deps: SessionDeps;
  private call: { callSid: string; listenerId: string | null; listener: Listener | null; region: Region };

  constructor(deps: SessionDeps, call: CallSession["call"]) {
    this.deps = deps;
    this.call = call;
    this.keepNothing = call.listenerId === null;
    this.msPerChar = deps.msPerChar ?? 62;
    this.waitingNote = deps.drawer?.waiting ?? null;
    this.basePrompt = this.buildPrompt(call.listener);
  }

  private buildPrompt(listener: Listener | null): string {
    return hostPrompt(this.deps.show, this.deps.tracks, listener, new Date(), {
      waiting: this.waitingNote !== null,
      heard: this.keepNothing ? 0 : this.deps.drawer?.timesHeard ?? 0,
      canLeave: !!this.deps.drawer && !this.keepNothing,
    });
  }

  get inCareMode(): boolean { return this.care; }

  start(): void {
    this.addNote("the caller is on the line. You have just said the opening below.");
    this.say(opening(this.deps.show, this.call.listener, this.call.listenerId !== null, new Date()));
    const { callLimitMs, wrapUpMs } = this.deps.show;
    if (callLimitMs > 0) {
      this.limitTimers = [
        setTimeout(() => { this.wrappingUp = true; }, Math.max(0, callLimitMs - wrapUpMs)),
        setTimeout(() => { this.timeUp = true; void this.closeForTime(); }, callLimitMs),
      ];
    }
  }

  handle(msg: Inbound): void {
    if (this.phase === "closed") return;
    switch (msg.type) {
      case "prompt":
        if (msg.last !== false && msg.voicePrompt?.trim()) void this.onCaller(msg.voicePrompt.trim());
        break;
      case "interrupt":
        this.onInterrupt(msg.utteranceUntilInterrupt ?? "");
        break;
      case "info":
        this.onInfo(msg);
        break;
      case "error":
        console.warn(`[call ${this.call.callSid}] relay error: ${msg.description}`);
        break;
    }
  }

  /** The caller hung up, or the connection closed. */
  close(): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.generation?.abort();
    this.clearLimit();
    this.clearSong();
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.endTimer) clearTimeout(this.endTimer);
    this.deps.onFinished(this.keepNothing || !this.call.listenerId ? null : {
      callSid: this.call.callSid, listenerId: this.call.listenerId,
      startedAt: this.startedAt, endedAt: Date.now(), careMode: this.care, transcript: this.transcript(),
    });
  }

  transcript(): Line[] {
    return this.lines.map((l) => ({ role: l.role, text: l.block.text.trim() })).filter((l) => l.text);
  }

  // ---- What the caller does ----

  private async onCaller(raw: string): Promise<void> {
    // Square brackets mark control-room notes, so callers don't get any.
    const text = raw.replace(/[[\]]/g, " ").trim();
    this.silences = 0;
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.endTimer) clearTimeout(this.endTimer);
    this.generation?.abort();
    this.dropCard();
    this.heavy ||= soundsHeavy(text);
    this.leaving = CALLER_BYE.test(text);
    this.busyUntil = Date.now();
    const cutSong = this.clearSong();
    if (cutSong) this.addNote(`the caller spoke over "${cutSong.title}", so it stopped.`);
    this.lines.push({ role: "caller", block: this.addUser(text) });

    // Risk is checked first, in code, whatever else is going on.
    if (soundsAtRisk(text)) this.openCareMode();
    if (this.care) {
      if (this.careForget === "offered" && confirmsErasing(text)) this.eraseInCare();
      else if (FORGET.test(text)) this.careForget = "due";
      await this.respond();
      return;
    }

    if (this.awaitingForget) {
      this.awaitingForget = false;
      const answer = readsAsYes(text);
      if (answer === true) return this.eraseCaller();
      if (answer === false) { this.say(LINES.keep); return this.closeForTimeIfDue(); }
      this.awaitingForget = true;
      return this.say(LINES.yesOrNo);
    }
    if (FORGET.test(text)) { this.draft = null; return this.askToForget(); }
    if (this.draft) {
      const { text: words, songId } = this.draft;
      this.draft = null;
      const answer = words === null ? null : readsAsYes(text);
      if (answer === true) return this.saveNote(words!, songId);
      if (answer === false && text.split(/\s+/).length <= 5) { this.say(LINES.noteDropped); return this.closeForTimeIfDue(); }
      this.addNote("the note for later callers is not saved yet. If they changed the words, call leave_note again with the new version. Otherwise just answer them.");
    }

    if (this.phase === "goodbye") {
      if (this.repliedDuringGoodbye) return this.scheduleEnd();
      this.repliedDuringGoodbye = true;
      this.addNote("you already said goodbye and the line is closing. Answer in one short sentence, no question.");
      if (await this.respond()) this.scheduleEnd();
      return;
    }
    if (++this.callerTurns === 3 && this.waitingNote) {
      this.addNote("the drawer note is still waiting. If this is an ordinary, light enough call, answer them in a few words and pass it on now with pass_note. If they have told you about a loss, a breakup, fear or real pain, ignore this and stay with them.");
    }
    await this.respond();
  }

  private onInterrupt(heard: string): void {
    this.generation?.abort();
    this.busyUntil = Date.now();
    const cutSong = this.clearSong();
    if (cutSong) this.addNote(`the caller cut in on "${cutSong.title}", so it stopped.`);
    this.forgetUnheard(heard.trim());
    if (this.phase === "goodbye") this.scheduleEnd(4000); // Room for whatever they cut in to say.
    else this.watchSilence();
  }

  /** Keeps only what the caller actually heard, so the host doesn't refer to words that never played. */
  private forgetUnheard(heard: string): void {
    if (!heard) return;
    for (let i = this.lines.length - 1; i >= 0 && this.lines[i]!.role === "host"; i--) {
      const block = this.lines[i]!.block;
      const at = block.text.indexOf(heard);
      if (at < 0) continue;
      const whole = block.text;
      // No "..." here: the model starts copying it and trails off by itself.
      block.text = whole.slice(0, at + heard.length);
      if (block.text.length < whole.trimEnd().length) this.addNote("the caller cut in there. They didn't hear the rest of what you were saying.");
      this.lines.slice(i + 1).forEach((l) => { l.block.text = ""; });
      break;
    }
    // If the helpline was cut off, it gets said again.
    if (this.care) this.crisisLineGiven = this.crisisLineSaid();
  }

  private crisisLineSaid(): boolean {
    return this.lines.some((l) => l.role === "host" && mentionsCrisisLine(l.block.text));
  }

  private onInfo(msg: { name?: string; value?: unknown }): void {
    // Not documented as a "song finished" event, so it only shortens the wait near the end of the file.
    if (msg.name !== "agentSpeaking" || msg.value !== "off" || !this.song) return;
    if (Date.now() - this.song.startedAt >= this.song.track.seconds * 1000 * 0.9) void this.afterSong();
  }

  // ---- What the host does ----

  /** Generates and speaks one host turn. False if the caller cut it short or the call closed. */
  private async respond(depth = 0): Promise<boolean> {
    if (this.phase === "closed") return false;
    const ctrl = new AbortController();
    this.generation = ctrl;
    const block = { type: "text" as const, text: "" };
    this.addAssistant(block);
    this.lines.push({ role: "host", block });

    let toolUses: ToolUse[] = [];
    let failed = false;
    let bracket = false;
    try {
      const result = await this.deps.llm.stream({
        system: this.system(), messages: this.messages(), tools: TOOLS, signal: ctrl.signal,
        onText: (delta) => {
          if (ctrl.signal.aborted) return;
          // Control-room notes come in square brackets, and the model sometimes writes its own. Never on air.
          const spoken = [...delta].filter((c) => {
            if (c === "[") bracket = true;
            const keep = !bracket;
            if (c === "]") bracket = false;
            return keep;
          }).join("");
          const token = spoken.replace(/[*_#`~]/g, "").replace(/\p{Extended_Pictographic}/gu, "");
          if (!token) return;
          block.text += token;
          this.deps.send({ type: "text", token, last: false });
        },
      });
      toolUses = result.toolUses;
      failed = result.stopReason === "refusal" || (!block.text.trim() && !toolUses.length);
    } catch (err) {
      if (!ctrl.signal.aborted) console.error(`[call ${this.call.callSid}] model failed:`, (err as Error).message);
      failed = true;
    }
    if (this.generation === ctrl) this.generation = null;
    if (this.isClosed()) return false;
    if (ctrl.signal.aborted) { // The caller moved on; their next turn takes over.
      if (block.text) this.deps.send({ type: "text", token: "", last: true });
      return false;
    }
    if (block.text) this.deps.send({ type: "text", token: "", last: true });
    this.speaking(block.text);

    if (failed && this.card?.due && !this.care) {
      if (!block.text.trim()) this.say(`${this.card.card.name}. ${this.card.card.line}`);
      this.finishCard();
      return true;
    }
    if (failed) {
      if (!block.text.trim()) this.say(this.care ? CARE_FALLBACKS[this.careFallbacks++ % CARE_FALLBACKS.length]! : this.phase === "goodbye" ? LINES.timeGoodbye : LINES.trouble);
      this.finishCareTurn();
      return true;
    }
    // The model can ask the question and forget to raise the flag, which would leave out the helpline.
    if (!this.care && asksAboutDanger(block.text)) this.openCareMode();
    const cardWasDue = this.card?.due;
    if (!toolUses.length && !cardWasDue) this.playIfAnnounced(block.text);
    const again = this.runTools(toolUses, block.text);
    if (again && depth < 2) return this.respond(depth + 1);
    if (cardWasDue) this.finishCard();
    this.finishCareTurn();
    // The model often says goodbye without hanging up, and an open line costs money and blocks the next caller.
    if (!toolUses.length && this.leaving && this.phase === "open" && HOST_BYE.test(block.text) && !/\?\s*$/.test(block.text)) this.scheduleEnd();
    if (this.phase === "open") this.watchSilence();
    return true;
  }

  /** Runs tool calls. Returns true when the host still has to speak. */
  private runTools(uses: ToolUse[], spoken: string): boolean {
    let again = false;
    const after: (() => void)[] = [];
    for (const use of uses) {
      this.addAssistant({ type: "tool_use", id: use.id, name: use.name, input: use.input });
      const reply = (content: string, is_error = false) =>
        this.pendingResults.push({ type: "tool_result", tool_use_id: use.id, content, ...(is_error ? { is_error } : {}) });

      if (use.name === "open_care_mode") {
        this.openCareMode();
        reply("Care mode is on. Speak to the caller now.");
        again = true;
      } else if (this.care && use.name === "forget_me") {
        this.careForget = "due";
        reply("The station will tell them how to erase the notes, right after you. Stay with the caller.");
        again ||= !spoken.trim();
      } else if (this.care) {
        reply("Not available in care mode. Keep talking with the caller.", true);
        again ||= !spoken.trim();
      } else if (this.card?.due && (use.name === "play_song" || use.name === "pass_note" || use.name === "draw_card")) {
        reply("The card is on the table, and the station is about to play what it brings.");
      } else if (use.name === "draw_card") {
        const refusal = this.whyNoCard();
        reply(refusal ?? this.drawCard(), refusal !== null);
        again = true;
      } else if (use.name === "play_song") {
        const track = this.deps.tracks.find((t) => t.id === use.input.song_id);
        if (!track) {
          reply("No song with that id. Pick one from the list.", true);
          again = true;
        } else {
          reply(`"${track.title}" is playing now.`);
          after.push(() => {
            if (!spoken.trim()) this.say(`Here. This is ${track.title}, by ${track.artist}.`);
            this.play(track);
          });
        }
      } else if (use.name === "pass_note") {
        const note = this.waitingNote;
        if (!note) {
          reply("Nothing is waiting for this caller.", true);
          again ||= !spoken.trim();
        } else {
          reply("The station is reading the note to the caller now.");
          after.push(() => this.passNote(note));
        }
      } else if (use.name === "leave_note") {
        if (!this.deps.drawer || this.keepNothing) {
          reply("This caller can't leave a note, because nothing from this call is kept.", true);
          again = true;
        } else {
          reply("The station is checking it, and will read it back and ask them to confirm.");
          after.push(() => {
            if (!spoken.trim()) this.say(LINES.noteCheck);
            void this.draftNote(String(use.input.message ?? ""), String(use.input.song_id ?? ""));
          });
        }
      } else if (use.name === "forget_me") {
        reply("The station is asking the caller to confirm.");
        after.push(() => this.askToForget());
      } else if (use.name === "end_call") {
        reply("The line closes after your goodbye.");
        after.push(() => {
          if (!spoken.trim()) this.say("Good night. Call me again.");
          this.scheduleEnd();
        });
      } else {
        reply("No such tool.", true);
        again = true;
      }
    }
    // If care mode opened in this same turn, nothing else goes ahead.
    if (!this.care) after.forEach((run) => run());
    return again;
  }

  /** Speaks a fixed line. */
  private say(text: string): void {
    if (this.phase === "closed") return;
    const block = { type: "text" as const, text };
    this.addAssistant(block);
    this.lines.push({ role: "host", block });
    this.deps.send({ type: "text", token: text, last: true });
    this.speaking(text);
    if (this.phase === "open") this.watchSilence();
  }

  private play(track: Track): void {
    this.played.add(track.id);
    const lead = Math.max(0, this.busyUntil - Date.now());
    const length = track.seconds * 1000;
    // Preemptible: anything the host says next takes over from the song.
    this.deps.send({ type: "play", source: this.deps.trackUrl(track), loop: 1, preemptible: true, interruptible: true });
    this.busyUntil = Date.now() + lead + length;
    this.song = {
      track, startedAt: Date.now() + lead,
      timer: setTimeout(() => void this.afterSong(), lead + length + 1200 * Math.sign(this.msPerChar)),
    };
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
  }

  /** The model sometimes introduces a song and forgets to start it, which would leave dead air. */
  private playIfAnnounced(spoken: string): void {
    if (this.care || this.phase !== "open" || /\?\s*$/.test(spoken)) return;
    const said = spoken.toLowerCase();
    const track = this.deps.tracks.find((t) => said.includes(t.title.toLowerCase()));
    if (!track || this.played.has(track.id)) return;
    this.play(track);
  }

  private async afterSong(): Promise<void> {
    const track = this.clearSong();
    if (!track || this.phase !== "open") return;
    this.busyUntil = Date.now();
    if (this.timeUp) return this.closeForTime();
    this.addNote(`"${track.title}" just finished. Come back in quietly, one or two short sentences, and pick up where you two left off.`);
    await this.respond();
  }

  // ---- Care mode ----

  private openCareMode(): void {
    if (this.care) return;
    this.care = true;
    this.phase = "open";
    if (this.awaitingForget) this.careForget = "due"; // They were in the middle of asking.
    this.awaitingForget = false;
    this.draft = null;
    this.dropCard();
    this.clearLimit();
    this.clearSong();
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
    console.log(`[call ${this.call.callSid}] care mode on`);
  }

  /** Makes sure the caller has been told where to reach a person, whatever the model said. */
  private finishCareTurn(): void {
    if (!this.care) return;
    if (!this.crisisLineGiven) {
      this.crisisLineGiven = true;
      if (!this.crisisLineSaid()) this.say(crisisLine(this.call.region));
    }
    if (this.careForget !== "due") return;
    const kept = this.call.listenerId !== null && !this.keepNothing;
    this.careForget = kept ? "offered" : "no";
    this.say(kept ? CARE_FORGET.offer : LINES.nothingToForget);
  }

  // ---- The cards ----

  private whyNoCard(): string | null {
    if (!this.deps.deck) return "There are no cards tonight. Just keep talking.";
    if (this.heavy) return "Not tonight: they've told you about something that really hurts. Don't draw. Say in a few words that the cards can wait, and stay with what they told you.";
    if (this.card) return `One card a night, and theirs was ${this.card.card.name}. Tell them so, lightly.`;
    return null;
  }

  /** Turns a card over and tells the host what to say about it. */
  private drawCard(): string {
    const { cards, show, random } = this.deps.deck!;
    const card = drawFrom(cards, this.waitingNote !== null, random);
    const track = card.note ? null : songFor(card, this.deps.tracks, this.played);
    this.card = { card, track, due: true };
    show(card);
    return `The card is ${card.name}. It says: "${card.line}" Now speak, two or three short sentences: name the card, then what it has to do with the night they've told you about, in your own words. If they haven't told you much, keep it to what the card says. No prediction, no yes or no, no advice on a decision, and don't tie it to health or money even if they asked about that. `
      + (track
        ? `End by saying this card has a song, and name it: ${track.title}. Those are your last words this turn: no play_song, no question, nothing about how or when it plays.`
        : "End by saying this card comes with somebody's words. A stranger's note is read by itself right after you: don't guess what it says, don't mention the station, don't ask a question.");
  }

  private finishCard(): void {
    if (!this.card?.due || this.care || this.phase !== "open") return this.dropCard();
    this.card.due = false;
    if (this.card.track) this.play(this.card.track);
    else if (this.waitingNote) this.passNote(this.waitingNote);
  }

  /** The caller moved on before its song or note started. The card still counts as theirs. */
  private dropCard(): void {
    if (this.card) this.card.due = false;
  }

  // ---- The drawer ----

  private passNote(note: DrawerNote): void {
    this.waitingNote = null;
    this.deps.drawer!.heard(note.id);
    this.basePrompt = this.buildPrompt(this.keepNothing ? null : this.call.listener);
    const track = this.deps.tracks.find((t) => t.id === note.songId);
    this.say(readNote(note.text, track?.title));
    if (track) this.play(track);
  }

  private async draftNote(message: string, songId: string): Promise<void> {
    const draft = { text: null as string | null, songId: this.deps.tracks.some((t) => t.id === songId) ? songId : null };
    this.draft = draft;
    let failed = false;
    try {
      draft.text = await this.deps.drawer!.check(message.replace(/[[\]]/g, " "));
    } catch (err) {
      console.error(`[call ${this.call.callSid}] could not check a note:`, (err as Error).message);
      failed = true;
    }
    if (this.draft !== draft || this.isClosed()) return; // The caller moved on, or care mode opened.
    if (draft.text === null) {
      this.draft = null;
      this.say(failed ? LINES.noteFailed : LINES.noteRefused);
      return this.closeForTimeIfDue();
    }
    this.say(readBack(draft.text, this.deps.tracks.find((t) => t.id === draft.songId)?.title));
  }

  private saveNote(text: string, songId: string | null): void {
    try {
      this.deps.drawer!.leave(text, songId);
      this.say(LINES.noteSaved);
    } catch (err) {
      console.error("[drawer] save failed:", err);
      this.say(LINES.noteFailed);
    }
    this.closeForTimeIfDue();
  }

  // ---- Forgetting ----

  private askToForget(): void {
    this.phase = "open";
    if (!this.call.listenerId || this.keepNothing) {
      this.say(LINES.nothingToForget);
      return this.closeForTimeIfDue();
    }
    this.awaitingForget = true;
    this.say(LINES.confirmForget);
  }

  private erase(): boolean {
    try {
      this.deps.forget(this.call.listenerId!);
    } catch (err) {
      console.error("[forget] failed:", err);
      return false;
    }
    this.keepNothing = true;
    // The notes were part of the prompt too.
    this.basePrompt = this.buildPrompt(null);
    return true;
  }

  private eraseCaller(): void {
    if (!this.erase()) return this.say(LINES.forgetFailed);
    this.say(LINES.forgotten);
    this.closeForTimeIfDue();
  }

  /** Says what happened, then the host carries on with the caller in the same turn. */
  private eraseInCare(): void {
    const done = this.erase();
    if (done) this.careForget = "no";
    this.say(done ? CARE_FORGET.done : LINES.forgetFailed);
    this.addNote(`the notes ${done ? "are erased" : "could not be erased"} and the caller has been told. Don't repeat it. Go on caring for them.`);
  }

  // ---- Time and silence ----

  private closeForTimeIfDue(): void {
    if (this.timeUp) void this.closeForTime();
  }

  private async closeForTime(): Promise<void> {
    if (this.care || this.phase !== "open" || this.song || this.awaitingForget || this.draft) return; // A song finishes first.
    if (this.generation || this.busyUntil > Date.now()) {
      this.limitTimers.push(setTimeout(() => void this.closeForTime(), 500));
      return;
    }
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.phase = "goodbye";
    this.addNote("time is up. Say goodbye in two short sentences: one thing from this call you'll remember, and ask them to call again.");
    if (await this.respond()) this.scheduleEnd();
  }

  private scheduleEnd(grace = 600, evenInCare = false): void {
    if ((this.care && !evenInCare) || this.phase === "closed") return;
    this.phase = "goodbye";
    this.clearLimit();
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.endTimer) clearTimeout(this.endTimer);
    const wait = Math.max(0, this.busyUntil - Date.now()) + grace * Math.sign(this.msPerChar);
    this.endTimer = setTimeout(() => {
      if (this.phase === "goodbye") this.deps.send({ type: "end" });
    }, wait);
  }

  private watchSilence(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.phase !== "open" || this.song) return;
    const patience = this.deps.show.silenceMs * (this.care ? 2 : 1);
    this.silenceTimer = setTimeout(() => this.onSilence(), Math.max(0, this.busyUntil - Date.now()) + patience);
  }

  private onSilence(): void {
    if (this.phase !== "open" || this.song || this.generation) return;
    this.silences++;
    this.draft = null; // No yes, no note.
    if (this.care) {
      if (this.silences > MAX_CARE_CHECKINS) {
        // Nobody has spoken for many minutes. Leave the number behind before letting go of the line.
        this.say(crisisLine(this.call.region));
        return this.scheduleEnd(600, true);
      }
      return this.say(CARE_PRESENCE[(this.silences - 1) % CARE_PRESENCE.length]!);
    }
    if (this.silences === 1) return this.say(LINES.nudge);
    this.say(LINES.silentGoodbye);
    this.scheduleEnd();
  }

  // ---- Bookkeeping ----

  private system(): string {
    if (this.care) return `${this.basePrompt}\n\n${careInstructions(this.call.region)}`;
    if (this.wrappingUp) return `${this.basePrompt}\n\nThe call is nearly out of time. Start letting it land: shorter answers, no new topics. If you haven't offered the drawer yet and they can leave a note, this is the moment.`;
    return this.basePrompt;
  }

  private messages(): Message[] {
    // The API rejects empty text, which an interrupted turn can leave behind.
    const out: Note[] = [];
    for (const note of this.history) {
      const content = note.content.filter((b) => b.type !== "text" || b.text.trim());
      if (!content.length) continue;
      const last = out.at(-1);
      if (last?.role === note.role) last.content.push(...content);
      else out.push({ role: note.role, content: [...content] });
    }
    return out;
  }

  private addUser(text: string): { text: string } {
    this.flushResults();
    const block = { type: "text" as const, text };
    this.append("user", block);
    return block;
  }

  private addNote(text: string): void {
    this.addUser(`[station: ${text}]`);
  }

  private addAssistant(block: Block): void {
    if (block.type !== "tool_use") this.flushResults();
    this.append("assistant", block);
  }

  /** Every tool call must be answered before anyone speaks again. */
  private flushResults(): void {
    const results = this.pendingResults.splice(0);
    for (const r of results) this.append("user", r);
  }

  private append(role: Note["role"], block: Block): void {
    const last = this.history.at(-1);
    if (last?.role === role) last.content.push(block);
    else this.history.push({ role, content: [block] });
  }

  private speaking(text: string): void {
    this.busyUntil = Math.max(Date.now(), this.busyUntil) + text.length * this.msPerChar;
  }

  private clearSong(): Track | null {
    if (!this.song) return null;
    clearTimeout(this.song.timer);
    const { track } = this.song;
    this.song = null;
    return track;
  }

  private clearLimit(): void {
    this.limitTimers.forEach(clearTimeout);
    this.limitTimers = [];
  }

  private isClosed(): boolean { return this.phase === "closed"; }
}
