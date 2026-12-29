import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export type Track = {
  id: string;
  title: string;
  artist: string;
  /** File name inside public/audio. */
  file: string;
  /** Length of the file. The host comes back when this runs out. */
  seconds: number;
  moods: string[];
  /** One line the host can draw on. */
  feel: string;
  license: string;
  source: string;
};

export const audioDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/audio");

export function loadLibrary(dir = audioDir): Track[] {
  const tracks = JSON.parse(readFileSync(path.join(dir, "library.json"), "utf8")) as Track[];
  const ids = new Set<string>();
  for (const t of tracks) {
    for (const key of ["id", "title", "artist", "file", "feel", "license", "source"] as const) {
      if (typeof t[key] !== "string" || !t[key]) throw new Error(`library.json: "${t.id}" is missing ${key}`);
    }
    if (!(t.seconds > 0)) throw new Error(`library.json: "${t.id}" needs its length in seconds`);
    if (!Array.isArray(t.moods) || !t.moods.length) throw new Error(`library.json: "${t.id}" needs moods`);
    if (ids.has(t.id)) throw new Error(`library.json: duplicate id "${t.id}"`);
    if (!existsSync(path.join(dir, path.basename(t.file)))) throw new Error(`library.json: ${t.file} not found`);
    ids.add(t.id);
  }
  if (!tracks.length) throw new Error("library.json is empty");
  return tracks;
}
