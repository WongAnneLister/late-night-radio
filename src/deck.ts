import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Track } from "./library.ts";

export type Card = {
  id: string;
  name: string;
  /** What the card says. True on any night, never a prediction. */
  line: string;
  /** Used to find the song that goes with it, so the deck survives a change of songs. */
  moods: string[];
  /** This one brings a stranger's words from the drawer instead of a song. */
  note?: boolean;
};

export const cardsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/cards");

export const loadDeck = (dir = cardsDir): Card[] =>
  JSON.parse(readFileSync(path.join(dir, "cards.json"), "utf8")) as Card[];

/** The draw is real chance. When a stranger's note is waiting, its card comes up half the time. */
export function drawFrom(deck: Card[], noteWaiting: boolean, random = Math.random): Card {
  const note = deck.find((c) => c.note);
  if (note && noteWaiting && random() < 0.5) return note;
  const rest = deck.filter((c) => !c.note);
  return rest[Math.floor(random() * rest.length)]!;
}

/** The song sharing the most moods with the card, skipping what was already played if possible. */
export function songFor(card: Card, tracks: Track[], played: ReadonlySet<string> = new Set()): Track {
  const fresh = tracks.filter((t) => !played.has(t.id));
  const score = (t: Track) => t.moods.filter((m) => card.moods.includes(m)).length;
  return (fresh.length ? fresh : tracks).reduce((best, t) => (score(t) > score(best) ? t : best));
}
