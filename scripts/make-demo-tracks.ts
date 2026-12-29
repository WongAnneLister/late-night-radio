/**
 * Synthesizes the starter crate, so the line has music we fully own from day one.
 * Every note is generated here. Needs ffmpeg. Replace or extend with licensed songs any time.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RATE = 22050;
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/audio");
mkdirSync(out, { recursive: true });

type Song = {
  id: string; title: string; moods: string[]; feel: string;
  bpm: number; chords: number[][]; bars: number; bright: number; pluck: boolean; beat: boolean;
};
const C = 48; // MIDI C3
const songs: Song[] = [
  { id: "slow-tide", title: "Slow Tide", moods: ["slow", "tired", "soothing"], feel: "Long soft chords, barely moving, like breathing out.", bpm: 58, chords: [[0, 7, 16, 23], [-3, 4, 12, 19], [-7, 0, 9, 16], [-5, 2, 11, 17]], bars: 10, bright: 0.25, pluck: false, beat: false },
  { id: "porch-light", title: "Porch Light", moods: ["warm", "homesick", "soothing"], feel: "Warm plucked figure, someone left a light on for you.", bpm: 72, chords: [[-7, 0, 9, 16], [-5, 2, 11, 19], [0, 7, 16, 19], [-3, 4, 12, 19]], bars: 13, bright: 0.45, pluck: true, beat: false },
  { id: "last-train", title: "Last Train, Empty Car", moods: ["lonely", "sad", "slow"], feel: "Minor and spare, a lot of space between notes.", bpm: 63, chords: [[-3, 4, 12, 15 + 4], [-7, 0, 9, 12], [2, 9, 17, 21], [-8, -1, 8, 16]], bars: 11, bright: 0.35, pluck: true, beat: false },
  { id: "corner-store", title: "Corner Store, 2 A.M.", moods: ["light", "content", "playful"], feel: "Easy shuffle with a small smile in it.", bpm: 88, chords: [[0, 7, 16, 23], [-3, 7, 12, 19], [2, 9, 17, 24], [-5, 5, 11, 21]], bars: 16, bright: 0.55, pluck: true, beat: true },
  { id: "small-hours", title: "Small Hours", moods: ["anxious", "calm", "healing"], feel: "Steady and even, good when the head won't stop.", bpm: 66, chords: [[0, 7, 14, 16], [-5, 2, 9, 14], [-3, 4, 11, 12], [-7, 0, 7, 16]], bars: 12, bright: 0.3, pluck: true, beat: false },
  { id: "windows-down", title: "Windows Down", moods: ["upbeat", "excited", "hopeful"], feel: "Bright and moving, for good news.", bpm: 108, chords: [[0, 7, 16, 19], [-5, 7, 14, 19], [-3, 7, 12, 16], [-7, 5, 12, 21]], bars: 20, bright: 0.7, pluck: true, beat: true },
];

const hz = (semitone: number) => 440 * 2 ** ((C + semitone - 69) / 12);

function render(song: Song): Float64Array {
  const beat = 60 / song.bpm;
  const bar = beat * 4;
  const buf = new Float64Array(Math.ceil((song.bars * bar + 3) * RATE));
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

  const note = (at: number, freq: number, length: number, gain: number, attack: number, decay: number) => {
    const from = Math.floor(at * RATE);
    for (let i = 0; i < length * RATE && from + i < buf.length; i++) {
      const t = i / RATE;
      const env = Math.min(1, t / attack) * Math.exp(-t / decay) * Math.min(1, (length - t) / 0.08);
      const wobble = 1 + 0.0015 * Math.sin(2 * Math.PI * 0.6 * (at + t));
      let s = 0;
      for (let h = 1; h <= 5; h++) s += Math.sin(2 * Math.PI * freq * h * wobble * t) * song.bright ** (h - 1) / h;
      buf[from + i]! += s * env * gain;
    }
  };

  for (let b = 0; b < song.bars; b++) {
    const chord = song.chords[b % song.chords.length]!;
    const at = b * bar;
    chord.forEach((n) => note(at, hz(n), bar * 1.15, song.pluck ? 0.045 : 0.1, 0.5, bar * 1.5));
    if (song.pluck) {
      const pattern = [0, 2, 1, 3, 2, 1, 3, 2];
      pattern.forEach((p, i) => {
        if (song.moods.includes("lonely") && i % 2) return;
        note(at + i * (beat / 2) + (song.beat && i % 2 ? beat * 0.08 : 0), hz(chord[p]! + 12), beat * 1.8, 0.13, 0.006, 0.5);
      });
    }
    if (song.beat) {
      for (let k = 0; k < 4; k++) {
        const start = Math.floor((at + k * beat) * RATE);
        for (let i = 0; i < 0.18 * RATE; i++) {
          const t = i / RATE;
          buf[start + i]! += k % 2
            ? rand() * Math.exp(-t / 0.03) * 0.07
            : Math.sin(2 * Math.PI * (48 * t + 5 * (1 - Math.exp(-t / 0.03)))) * Math.exp(-t / 0.09) * 0.3;
        }
      }
    }
  }
  // Echo, then fades and level.
  const delay = Math.floor(beat * 0.75 * RATE);
  for (let i = delay; i < buf.length; i++) buf[i]! += buf[i - delay]! * 0.28;
  let peak = 0;
  for (const v of buf) peak = Math.max(peak, Math.abs(v));
  const fade = 4 * RATE;
  return buf.map((v, i) => (v / peak) * 0.75 * Math.min(1, i / (0.5 * RATE), (buf.length - i) / fade));
}

const library = songs.map((song) => {
  const samples = render(song);
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(Math.round(v * 32767), i * 2));
  const file = `${song.id}.mp3`;
  const run = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", "-", "-b:a", "64k", path.join(out, file)], { input: pcm });
  if (run.status !== 0) throw new Error(run.stderr?.toString() || String(run.error));
  return {
    id: song.id, title: song.title, artist: "the station's own machine", file, seconds: Math.round(samples.length / RATE),
    moods: song.moods, feel: song.feel, license: "MIT, same as this repository", source: "scripts/make-demo-tracks.ts",
  };
});
writeFileSync(path.join(out, "library.json"), JSON.stringify(library, null, 2) + "\n");
console.log(library.map((t) => `${t.title}: ${t.seconds}s`).join("\n"));
