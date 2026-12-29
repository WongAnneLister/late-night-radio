import { createHmac } from "node:crypto";

/**
 * A caller id we can recognise again without storing the number.
 * Keyed, because phone numbers are few enough that a plain hash can be brute-forced.
 * Returns null when the caller can't be recognised (hidden number), so nobody shares a memory.
 */
export function listenerIdFor(from: string | undefined, secret: string): string | null {
  const caller = (from ?? "").trim();
  const isPhone = /^\+[1-9]\d{6,14}$/.test(caller) && !HIDDEN_NUMBERS.has(caller);
  const isSoftphone = /^client:web_[a-f0-9]{32}$/.test(caller);
  if (!isPhone && !isSoftphone) return null;
  return createHmac("sha256", secret).update(caller).digest("hex");
}

// Numbers Twilio substitutes for a withheld caller id (they spell ANONYMOUS, RESTRICTED, UNAVAILABLE...).
const HIDDEN_NUMBERS = new Set(["+266696687", "+7378742833", "+2562533", "+8656696", "+86282452253"]);

export type Region = "NANP" | "JP" | "OTHER" | "UNKNOWN";

/** Rough location from the calling code, only used to pick a crisis line. */
export function regionFor(from: string | undefined): Region {
  const caller = from ?? "";
  if (HIDDEN_NUMBERS.has(caller) || !caller.startsWith("+")) return "UNKNOWN";
  if (caller.startsWith("+1")) return "NANP";
  if (caller.startsWith("+81")) return "JP";
  return "OTHER";
}
