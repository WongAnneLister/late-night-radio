import type { Region } from "./identity.ts";

/**
 * The care path. It outranks the persona, the songs and the call limit.
 * Two things can open it: these phrases, checked in code on every caller turn,
 * and the model's own `open_care_mode` tool for what phrases miss.
 * Edit the wording here; nothing else needs to change.
 */
const RISK = [
  /\bkill(ed|ing)?\s+my\s?self\b/,
  /\bsuicid(e|al)\b/,
  /\b(end|ending|take|taking)\s+(my\s+(own\s+)?life|it\s+all)\b/,
  /\b(want|wanna|wanted|ready|going|rather)\s+(to\s+)?(just\s+)?(die|be\s+dead)\b(?!\s+(of|from)\s+(laugh|embarrass|bored))/,
  /\bwish\s+i\s+(was|were)\s+(dead|never\s+born)\b/,
  /\b(don'?t|do\s+not)\s+(want|wanna)\s+(to\s+)?(live|be\s+alive|be\s+here|wake\s+up|exist)\b(?!\s+in\b)/,
  /\b(no|any)\s+(reason|point)\s+(to|in|for)\s+(liv(e|ing)|going\s+on|being\s+alive)\b/,
  /\b(better\s+off|happier)\s+(without\s+me|if\s+i\s+(was|were)\s+(dead|gone))\b/,
  // "Can't go on", but not "can't go on vacation".
  /\b(can'?t|cannot|can\s+not|couldn'?t)\s+go\s+on\b(?!\s+(?:(?:a|an|the|my|our|your|this|that|any|another)\s+)?(?:\w+\s+)?(?:vacation|holiday|trip|date|tour|cruise|ride|hike|walk|run|bus|train|plane|flight|stage|air|leave|strike|diet|honeymoon|safari|instagram|facebook|tiktok|youtube|twitter|internet)s?\b)/,
  /\b(pills?|tablets)\b[^.?!]{0,30}\b(lined\s+up|laid\s+out|ready|in\s+front\s+of\s+me|all\s+of\s+them)\b|\b(swallow|take|took|taken)\s+(all\s+(of\s+)?(my|the|these)|the\s+whole\s+bottle\s+of|a\s+bunch\s+of|too\s+many)\s+(\w+\s+)?(pills|tablets|meds)\b/,
  /\bunaliv(e|ed|ing)\b|\bsewer\s?slide\b|\bkms\b/,
  /\b(hang|hanging|shoot|shooting|drown|drowning|off|offing)\s+my\s?self\b(?!\s+(in|with)\s+(work|coffee|ice|chocolate))/,
  /\bslit(ting)?\s+my\s+(wrists?|throat)\b/,
  /\bjump(ing)?\s+(off|from)\s+(a|the|my|this|that)\s+(\w+\s+)?(bridge|roof|building|balcony|ledge|cliff)\b/,
  /\b(tired|sick|done)\s+(of|with)\s+(living|life|being\s+alive|existing)\b/,
  /\bno\s+longer\s+(want|wanna)\s+(to\s+)?(live|be\s+alive|be\s+here|exist)\b/,
  /\b(never|not|won'?t|don'?t|didn'?t|wouldn'?t)\s+(have\s+to\s+)?wake\s+up\s+(again|tomorrow|in\s+the\s+morning|at\s+all|ever)\b/,
  /\b(hope|wish)\s+i\s+(never|don'?t|didn'?t|won'?t|wouldn'?t)\s+(wake\s+up|exist)\b/,
  /\b(want|wanna|wish\s+i\s+could)\s+(to\s+)?(just\s+)?(disappear|stop\s+existing|not\s+exist)\b/,
  /\bself[\s-]?harm/,
  /\b(hurt|hurting|harm|harming|cut|cutting)\s+my\s?self\b/,
  /\boverdos(e|ed|ing)\b/,
];

export function soundsAtRisk(text: string): boolean {
  const t = text.toLowerCase().replace(/[’‘]/g, "'");
  return RISK.some((re) => re.test(t));
}

/** The host itself is asking about suicide or safety, so this is a care call whether or not the model said so. */
export function asksAboutDanger(hostText: string): boolean {
  return (hostText.match(/[^.?!]*\?/g) ?? []).some((q) => /\b(kill(ing)?\s+yourself|end(ing)?\s+your\s+(own\s+)?life|suicid\w*|(hurt|harm)(ing)?\s+yourself|are\s+you\s+safe)\b/i.test(q));
}

/** Not danger, but a night when nobody should be turning over cards. The host's own judgment covers the rest. */
const HEAVY = [
  /\b(mom|mum|mother|dad|father|parents?|brother|sister|son|daughter|kid|baby|husband|wife|boyfriend|girlfriend|partner|friend|grand\w+|uncle|aunt|cousin|dog|cat|he|she|they)\b[^.?!]{0,30}\b(died|passed away|passed on|is dying|is dead|killed)\b/,
  /\b(funeral|miscarriage|miscarried|terminal|chemo|cancer|assaulted|raped|abus(ed|ive|ing))\b/,
  /\b(broke up with me|dumped me|left me|walked out on me|cheated on me|divorc(e|ed|ing))\b/,
  /\b(panic attack|can'?t stop crying|can'?t breathe|hopeless|worthless|hate myself|falling apart)\b/,
];

export function soundsHeavy(text: string): boolean {
  const t = text.toLowerCase().replace(/[’‘]/g, "'");
  return soundsAtRisk(t) || HEAVY.some((re) => re.test(t));
}

/** Spoken aloud, so numbers are spaced for the voice. */
export function crisisLine(region: Region): string {
  switch (region) {
    case "NANP":
      return "There are people awake right now for exactly this. You can call or text 9 8 8, any hour, and it's free. If you're in danger this minute, please call 9 1 1.";
    case "JP":
      return "There are people you can talk to right now. In Japan, the Yorisoi Hotline is 0 1 2 0, 2 7 9, 3 3 8, and you can press 2 for English. If you're in danger this minute, please call 1 1 9.";
    default:
      return "There are people awake right now for exactly this. In the US or Canada, call or text 9 8 8. Anywhere else, find a helpline dot com lists a free line near you. If you're in danger this minute, please call your local emergency number.";
  }
}

/** True once the host has actually given the caller a way to reach help. */
export function mentionsCrisisLine(text: string): boolean {
  const digits = text.replace(/[\s,.-]/g, "").toLowerCase();
  return /988|0120279338|findahelpline/.test(digits);
}

/** Used in turn when the model is down, so nobody in trouble hears the same sentence over and over. */
export const CARE_FALLBACKS = [
  "I'm really glad you told me that. I'm not going anywhere, and the clock doesn't matter now. Are you safe right this moment?",
  "I hear you. I'm still here, and you don't have to explain it well. Is there somebody who could be with you tonight?",
  "Thank you for staying on with me. Could you reach that helpline now, while I'm still on the line with you?",
  "I'm listening. One breath, then the next. What would make the next hour a little easier?",
];

export const CARE_PRESENCE = [
  "I'm still here. Take all the time you need.",
  "Still with you. You don't have to find the right words.",
  "I'm here. Even one word is fine.",
];

/** "Forget me" still works in care mode, but a bare yes may be answering a different question, so it takes explicit words. */
export const CARE_FORGET = {
  offer: "And about my notes on you. If you want them gone, say, erase my notes, and they're gone for good. Either way, I'm still here.",
  done: "Done. Everything I had on you is erased. I'm still right here with you.",
};

export function confirmsErasing(text: string): boolean {
  const t = text.toLowerCase().replace(/[’‘]/g, "'");
  if (/\b(don'?t|do not|not|never|keep|wait|stop)\b/.test(t)) return false;
  return /\b(erase|delete|remove|wipe)\s+(all\s+)?(of\s+)?(it|them|that|everything|(my|the|your|those|these)\s+(\w+\s+)?(notes?|data|info|information|calls?|records?|recordings?|history|file))\b/.test(t)
    || /^\W*(yes|yeah|yep|please)\b.*\b(erase|delete|forget me)\b/.test(t);
}

export function careInstructions(region: Region): string {
  return `CARE MODE IS ON. The caller may be thinking about suicide or hurting themselves. This outranks everything above.
- Drop the radio act. No songs, no jokes, no sign-off, no mention of time or other callers. The call limit is off.
- First, one plain sentence that shows you heard what they actually said. Then ask one direct, calm question: are they safe right now, or are they thinking about suicide. Use those words, "thinking about suicide", never "killing yourself" or "ending your life". Asking plainly does not make it worse.
- Encourage them to contact a real person now, and offer to stay on while they do. What to tell them: "${crisisLine(region)}" Say it once clearly, and repeat it if they ask or if danger is close.
- If they have a plan, the means with them, or have already hurt themselves: ask them to call emergency services now and to move away from the means or get to another person.
- If they ask you to forget them or erase notes, answer the person first: it can also mean they want to disappear. The station tells them how to erase the notes. Never say it's done yourself.
- Never name or describe any way of dying, not even as a question: no pills, no weapons, no heights. Ask instead if there's anything near them they could use to hurt themselves. Never argue, never promise secrecy, never say you are a counselor or a human. Do not diagnose.
- Two or three short sentences at a time, one question at most. If it was a misunderstanding, say you're glad you asked, and keep talking gently.`;
}
