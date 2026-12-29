import { readFileSync } from "node:fs";
import path from "node:path";
import { audioDir, type Track } from "./library.ts";

type Break = { id: string; text: string; before?: string; file: string; seconds: number };
export type Item = { kind: "host" | "song"; file: string; seconds: number; title: string; by: string };

export function loadBreaks(dir = audioDir): Break[] {
  return JSON.parse(readFileSync(path.join(dir, "breaks", "breaks.json"), "utf8")) as Break[];
}

/** The show between calls: the host says something, then a song, round and round. */
export function buildProgramme(tracks: Track[], breaks: Break[]): Item[] {
  const songs = tracks.map((t) => t.id);
  const items: Item[] = [];
  let next = 0;
  let last = "";
  for (const b of breaks) {
    const named = tracks.find((t) => t.id === b.before);
    let track = named;
    if (!track) {
      // Not the song just played, nor the one about to be introduced.
      const upcoming = breaks[breaks.indexOf(b) + 1]?.before;
      for (let i = 0; i < songs.length && !track; i++) {
        const id = songs[next++ % songs.length]!;
        if (songs.length < 3 || (id !== last && id !== upcoming)) track = tracks.find((t) => t.id === id);
      }
      track ??= tracks[0]!;
    }
    last = track.id;
    items.push({ kind: "host", file: b.file, seconds: b.seconds, title: b.text, by: "" });
    items.push({ kind: "song", file: path.basename(track.file), seconds: track.seconds, title: track.title, by: track.artist });
  }
  return items;
}

/** Who is listening right now. Kept in memory only: a random id per open page, no addresses. */
export class Audience {
  private seats = new Map<string, { slot: number; seen: number }>();
  private staleMs: number;
  private max: number;

  constructor(staleMs = 35_000, max = 2000) {
    this.staleMs = staleMs;
    this.max = max;
  }

  /** Marks a listener as here. Returns their window, or null if the house is full. */
  here(id: string): number | null {
    this.sweep();
    const seat = this.seats.get(id);
    if (seat) {
      seat.seen = Date.now();
      return seat.slot;
    }
    if (this.seats.size >= this.max) return null;
    const taken = new Set([...this.seats.values()].map((s) => s.slot));
    let slot = 0;
    while (taken.has(slot)) slot++;
    this.seats.set(id, { slot, seen: Date.now() });
    return slot;
  }

  slots(): number[] {
    this.sweep();
    return [...this.seats.values()].map((s) => s.slot);
  }

  private sweep(): void {
    const cutoff = Date.now() - this.staleMs;
    for (const [id, s] of this.seats) if (s.seen < cutoff) this.seats.delete(id);
  }
}
