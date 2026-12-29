import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type Profile = {
  name: string;
  /** What is going on in their life, one sentence. */
  recent: string;
  mood: string;
  topics: string[];
  likedSongs: string[];
  avoid: string[];
  /** The host's first line next time, written right after the call so pickup is instant. */
  nextOpening: string;
};

export type Listener = { id: string; calls: number; lastCallAt: number; profile: Profile };
export type Line = { role: "caller" | "host"; text: string };
export type CallRecord = {
  callSid: string;
  listenerId: string;
  startedAt: number;
  endedAt: number;
  careMode: boolean;
  summary: string;
  transcript: Line[];
};

/** A few words one caller left for the strangers after them. */
export type DrawerNote = { id: number; text: string; songId: string | null };

export const emptyProfile = (): Profile => ({
  name: "", recent: "", mood: "", topics: [], likedSongs: [], avoid: [], nextOpening: "",
});

export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    // secure_delete: "forget me" has to overwrite the bytes, not just unlink the row.
    this.db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA secure_delete = ON;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS listeners (
        id TEXT PRIMARY KEY, calls INTEGER NOT NULL, last_call_at INTEGER NOT NULL, profile TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calls (
        call_sid TEXT PRIMARY KEY,
        listener_id TEXT NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
        started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
        care_mode INTEGER NOT NULL, summary TEXT NOT NULL, transcript TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS calls_by_listener ON calls(listener_id);
      CREATE TABLE IF NOT EXISTS drawer (
        id INTEGER PRIMARY KEY, author_id TEXT NOT NULL, text TEXT NOT NULL, song_id TEXT, left_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drawer_heard (
        note_id INTEGER NOT NULL REFERENCES drawer(id) ON DELETE CASCADE, listener_id TEXT, heard_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS airtime (
        id INTEGER PRIMARY KEY, listener_id TEXT, started_at INTEGER NOT NULL, minutes INTEGER NOT NULL
      );
    `);
  }

  getListener(id: string): Listener | null {
    const row = this.db.prepare("SELECT * FROM listeners WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      id, calls: row.calls, lastCallAt: row.last_call_at,
      profile: { ...emptyProfile(), ...JSON.parse(row.profile) },
    };
  }

  saveCall(call: CallRecord, profile: Profile): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`
        INSERT INTO listeners (id, calls, last_call_at, profile) VALUES (?, 1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET calls = calls + 1, last_call_at = excluded.last_call_at, profile = excluded.profile
      `).run(call.listenerId, call.endedAt, JSON.stringify(profile));
      this.db.prepare("INSERT OR REPLACE INTO calls VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        call.callSid, call.listenerId, call.startedAt, call.endedAt,
        call.careMode ? 1 : 0, call.summary, JSON.stringify(call.transcript),
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Erases the profile, every stored call, and anything they left for others. */
  forget(listenerId: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM listeners WHERE id = ?").run(listenerId);
      this.db.prepare("DELETE FROM drawer WHERE author_id = ?").run(listenerId);
      this.db.prepare("UPDATE drawer_heard SET listener_id = NULL WHERE listener_id = ?").run(listenerId);
      // Minutes still count toward the caps, but no longer belong to anyone.
      this.db.prepare("UPDATE airtime SET listener_id = NULL WHERE listener_id = ?").run(listenerId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Counts a call from the moment it goes on air. Returns the id to close it with. */
  startAirtime(listenerId: string | null): number {
    // One minute up front, so a crash never makes a call look free.
    const { lastInsertRowid } = this.db.prepare("INSERT INTO airtime (listener_id, started_at, minutes) VALUES (?, ?, 1)").run(listenerId, Date.now());
    return Number(lastInsertRowid);
  }

  /** Rounded up to whole minutes, the way calls are billed. */
  endAirtime(id: number): void {
    const row = this.db.prepare("SELECT started_at FROM airtime WHERE id = ?").get(id) as { started_at: number };
    this.db.prepare("UPDATE airtime SET minutes = ? WHERE id = ?").run(Math.max(1, Math.ceil((Date.now() - row.started_at) / 60_000)), id);
  }

  airtimeMinutes(since = 0): number {
    return (this.db.prepare("SELECT COALESCE(SUM(minutes), 0) AS n FROM airtime WHERE started_at >= ?").get(since) as { n: number }).n;
  }

  callsBy(listenerId: string, since: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM airtime WHERE listener_id = ? AND started_at >= ?").get(listenerId, since) as { n: number }).n;
  }

  leaveNote(authorId: string, text: string, songId: string | null): void {
    this.db.prepare("INSERT INTO drawer (author_id, text, song_id, left_at) VALUES (?, ?, ?, ?)").run(authorId, text, songId, Date.now());
  }

  /** The note fewest people have heard, oldest first. Never the caller's own, never one they've had. */
  noteFor(listenerId: string | null): DrawerNote | null {
    const row = this.db.prepare(`
      SELECT d.id, d.text, d.song_id FROM drawer d
      WHERE d.author_id IS NOT ?1
        AND NOT EXISTS (SELECT 1 FROM drawer_heard h WHERE h.note_id = d.id AND h.listener_id = ?1)
      ORDER BY (SELECT COUNT(*) FROM drawer_heard h WHERE h.note_id = d.id), d.left_at LIMIT 1
    `).get(listenerId) as Record<string, any> | undefined;
    return row ? { id: row.id, text: row.text, songId: row.song_id } : null;
  }

  noteHeard(noteId: number, listenerId: string | null): void {
    this.db.prepare("INSERT INTO drawer_heard VALUES (?, ?, ?)").run(noteId, listenerId, Date.now());
  }

  /** How many callers have heard what this person left. */
  timesHeard(authorId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM drawer_heard h JOIN drawer d ON d.id = h.note_id WHERE d.author_id = ?").get(authorId);
    return (row as { n: number }).n;
  }

  /** Drops call records older than this. The notes on the caller stay. */
  dropCallsBefore(time: number): void {
    this.db.prepare("DELETE FROM calls WHERE ended_at < ?").run(time);
  }

  recentCalls(limit = 50): CallRecord[] {
    const rows = this.db.prepare("SELECT * FROM calls ORDER BY started_at DESC LIMIT ?").all(limit) as Record<string, any>[];
    return rows.map((r) => ({
      callSid: r.call_sid, listenerId: r.listener_id, startedAt: r.started_at, endedAt: r.ended_at,
      careMode: r.care_mode === 1, summary: r.summary, transcript: JSON.parse(r.transcript),
    }));
  }

  close(): void {
    this.db.close();
  }
}
