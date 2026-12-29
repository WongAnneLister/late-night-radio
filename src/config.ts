import { randomBytes } from "node:crypto";

const env = process.env;

function int(name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
}

export const config = {
  port: int("PORT", 3000),
  /** Public https origin Twilio reaches us on, no trailing slash. */
  publicUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
  dbPath: env.DB_PATH ?? "data/radio.db",
  /** Call transcripts and summaries are deleted after this many days. */
  transcriptDays: int("TRANSCRIPT_DAYS", 30),

  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID ?? "",
    authToken: env.TWILIO_AUTH_TOKEN ?? "",
    apiKey: env.TWILIO_API_KEY ?? "",
    apiSecret: env.TWILIO_API_SECRET ?? "",
    twimlAppSid: env.TWILIO_TWIML_APP_SID ?? "",
  },

  /** Spending caps. 0 turns one off. */
  caps: {
    /** Minutes on air in any 24 hours, all callers together. */
    dailyMinutes: int("DAILY_MINUTES", 40),
    /** Minutes on air since the database was created. */
    totalMinutes: int("TOTAL_MINUTES", 160),
    /** Calls one person can make in any 24 hours. */
    callerDailyCalls: int("CALLER_DAILY_CALLS", 4),
  },

  tts: { provider: env.TTS_PROVIDER ?? "", voice: env.TTS_VOICE ?? "" },

  llm: {
    /** Any endpoint that speaks the Anthropic Messages API. */
    baseUrl: env.LLM_BASE_URL || "https://api.deepseek.com/anthropic",
    apiKey: env.LLM_API_KEY ?? "",
    model: env.LLM_MODEL || "deepseek-flash",
  },

  /** Secret key for turning caller numbers into anonymous ids. Changing it forgets everybody. */
  identitySecret: env.IDENTITY_SECRET ?? "",
  softphonePasscode: env.SOFTPHONE_PASSCODE ?? "",
  adminPassword: env.ADMIN_PASSWORD ?? "",

  show: {
    station: env.STATION_NAME ?? "Late Night Radio",
    host: env.HOST_NAME ?? "Marlowe",
    timeZone: env.STATION_TZ ?? "America/New_York",
    callLimitMs: int("CALL_LIMIT_SECONDS", 300) * 1000,
    wrapUpMs: int("WRAP_UP_SECONDS", 45) * 1000,
    silenceMs: int("SILENCE_SECONDS", 15) * 1000,
  },
};

export type ShowConfig = typeof config.show;

/** False means radio only: people can listen, but nobody can call. */
export const phoneConfigured = !!(config.twilio.accountSid || config.twilio.authToken);

/** Refuse to start a public phone line with a missing secret. */
export function assertServerConfig(): void {
  if (!phoneConfigured) return;
  const missing: string[] = [];
  if (!config.publicUrl.startsWith("https://")) missing.push("PUBLIC_URL (must start with https://)");
  if (!config.twilio.authToken) missing.push("TWILIO_AUTH_TOKEN");
  if (!config.twilio.accountSid) missing.push("TWILIO_ACCOUNT_SID");
  if (!config.llm.apiKey) missing.push("LLM_API_KEY");
  if (config.identitySecret.length < 32) {
    missing.push(`IDENTITY_SECRET (32+ characters, for example ${randomBytes(24).toString("hex")})`);
  }
  if (missing.length) throw new Error(`Missing or invalid settings:\n  - ${missing.join("\n  - ")}`);
}
