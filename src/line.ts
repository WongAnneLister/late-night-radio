import { randomBytes } from "node:crypto";

type Holder = { callSid: string; token: string; live: boolean; timer: NodeJS.Timeout | null };
type Waiter = { callSid: string; queueSid: string; lastSeen: number };

/**
 * The one phone line. Exactly one caller holds it; everyone else waits in order.
 * A caller holds it from the moment we answer them until their conversation closes.
 */
export class PhoneLine {
  private holder: Holder | null = null;
  private waiters: Waiter[] = [];
  private pulling = false;
  private opts: { pull: (w: { callSid: string; queueSid: string }) => Promise<void>; claimMs: number; staleMs: number };

  constructor(opts: {
    /** Moves a waiting call out of the Twilio queue and on to the air. */
    pull: (w: { callSid: string; queueSid: string }) => Promise<void>;
    /** How long an answered call may take to open its conversation. */
    claimMs?: number;
    /** A waiting call that hasn't asked for hold audio in this long has gone. */
    staleMs?: number;
  }) {
    this.opts = { claimMs: 25_000, staleMs: 120_000, ...opts };
  }

  /** Takes the line if it's this caller's turn. Returns the token their conversation must present. */
  claim(callSid: string): string | null {
    this.dropStale();
    if (this.holder) return this.holder.callSid === callSid && !this.holder.live ? this.holder.token : null;
    if (this.waiters.length && this.waiters[0]!.callSid !== callSid) return null;
    this.waiters = this.waiters.filter((w) => w.callSid !== callSid);
    const holder: Holder = { callSid, token: randomBytes(24).toString("base64url"), live: false, timer: null };
    holder.timer = setTimeout(() => { if (this.holder === holder && !holder.live) this.release(callSid); }, this.opts.claimMs);
    holder.timer.unref();
    this.holder = holder;
    return holder.token;
  }

  /** The conversation opened. Each token works once. */
  goLive(callSid: string, token: string): boolean {
    const h = this.holder;
    if (!h || h.live || h.callSid !== callSid || h.token !== token) return false;
    h.live = true;
    if (h.timer) clearTimeout(h.timer);
    return true;
  }

  release(callSid: string): void {
    if (this.holder?.callSid !== callSid) return;
    if (this.holder.timer) clearTimeout(this.holder.timer);
    this.holder = null;
    void this.next();
  }

  /** Called each time a waiting caller asks for hold audio. Returns how many people are ahead. */
  wait(callSid: string, queueSid: string): number {
    this.dropStale();
    let w = this.waiters.find((x) => x.callSid === callSid);
    if (!w) {
      w = { callSid, queueSid, lastSeen: 0 };
      this.waiters.push(w);
    }
    w.queueSid = queueSid || w.queueSid;
    w.lastSeen = Date.now();
    return this.waiters.indexOf(w) + (this.holder ? 1 : 0);
  }

  leave(callSid: string): void {
    const wasFirst = this.waiters[0]?.callSid === callSid;
    this.waiters = this.waiters.filter((w) => w.callSid !== callSid);
    if (wasFirst) void this.next();
  }

  get busy(): boolean { return this.holder !== null; }
  get waiting(): number { return this.waiters.length; }

  private dropStale(): void {
    const cutoff = Date.now() - this.opts.staleMs;
    this.waiters = this.waiters.filter((w) => w.lastSeen >= cutoff);
  }

  private async next(): Promise<void> {
    if (this.pulling) return;
    this.pulling = true;
    try {
      this.dropStale();
      while (!this.holder && this.waiters.length) {
        const first = this.waiters[0]!;
        try {
          await this.opts.pull(first);
          return; // They claim the line when Twilio asks for their next TwiML.
        } catch (err) {
          console.warn(`[line] could not bring ${first.callSid} on air, trying the next caller:`, (err as Error).message);
          this.waiters = this.waiters.filter((w) => w !== first);
        }
      }
    } finally {
      this.pulling = false;
    }
  }
}
