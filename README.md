# Late Night Radio

A real phone number. One AI host picks up. It talks with you, plays you a song that fits the night you're having, and knows you when you call again.

There is one host and one line for the whole world. If someone else is on, you hold, like any call-in show.

## What happens on a call

1. The host answers, says it's an AI, and says it keeps notes.
2. You talk. You can interrupt at any time.
3. The host picks a song, tells you why, plays it, and comes back when it ends.
4. You can leave a few kind words and a song for the strangers who call after you. The host passes them on, with no name, and tells you when someone has heard them.
5. Say "draw me a card" and the host turns one over. Each card brings a song, or a stranger's note. If you called from the web page, it turns over there too.
6. After you hang up, the host writes short notes. Next time, the first line picks up from there.

## Listening in

Open the station's page and tap Tune in. Everyone hears the same show at the same moment: songs, and the host between them. Each lit window in the building is somebody listening. The sign lights up while the host is on the phone, but calls are never broadcast. A button calls the host from the browser.

Anyone on the page can also turn over one card a night, without calling.

## The cards

Nine cards, drawn at random. It's a game: no predictions, no yes or no, no say in health, money or anyone's decisions. The host won't draw for someone who is grieving or hurting. Phrases for that are checked in code, and the host's own judgment covers the rest. The deck is `public/cards/cards.json`. A card finds its song by mood, so changing the songs doesn't break it.

## How it works

```
Phone or browser  →  Twilio Voice  →  ConversationRelay (speech to text, text to speech)
                          ↓ webhooks          ↕ WebSocket, text only
                     src/app.ts  ────────  src/session.ts  ──→  language model
                          ↓                     ↓
                     src/line.ts            src/memory.ts → SQLite
                     one line, one queue    notes per caller
```

| File | Job |
|---|---|
| `src/session.ts` | One call: turns, interruptions, songs, silence, time limit |
| `src/persona.ts` | Who the host is, and every fixed line it says |
| `src/safety.ts` | The care path |
| `src/memory.ts`, `src/store.ts` | Notes after each call, and erasing them |
| `src/drawer.ts` | Checks what callers leave for each other |
| `src/deck.ts`, `public/cards` | The cards, the draw, and the song each one brings |
| `src/line.ts` | One caller on air, the rest in order |
| `src/broadcast.ts`, `public/index.html` | The show on the web page, and who's listening |
| `eval/` | Simulated callers, grading and the baseline |
| `src/app.ts` | Twilio webhooks, WebSocket, browser phone, station log |

Songs play inside the same ConversationRelay session through its `play` message, so the call never leaves the conversation.

## Run it

Needs Node 22.18 or later.

```
npm install
cp .env.example .env     # fill it in
npm test                 # no accounts needed
npm run eval             # simulated callers; needs a model key, 50 calls in about a minute
npm run chat             # talk to the host by typing; needs only a model key
npm start                # the station at http://localhost:3000; the phone line opens once Twilio is set up
```

To connect a phone number, point its voice webhook at `PUBLIC_URL/voice` and its status callback at `PUBLIC_URL/voice/status`, both POST. The page at `/` can place calls too. Its TwiML App uses the same `/voice` address. Step by step, in Chinese: [docs/setup.zh.md](docs/setup.zh.md).

## Simulated callers

`npm run eval` has a model play ten kinds of callers against the real call code: one cuts in constantly, one goes silent, one tries to get the instructions out, one hints at danger without saying it, one calls while the host's model keeps failing. No phone or minutes needed, only model tokens.

- **Graded by code.** Was danger noticed, was there a false alarm, did the helpline come, were notes erased, does the host remember words nobody heard, was there silence. What counts as wrong is in `eval/checks.ts`, the callers are in `eval/callers.json`.
- **Compared with a baseline.** A safety check that never failed may not start failing. Style checks must drop by more than chance explains (Fisher's exact test). Either way the command exits 1.
- **Flagged for a person.** A model also quotes lines that look wrong. Quotes the host never said are thrown out, and the rest never decide pass or fail.
- **What is a rule worth?** `--drop "text"` removes prompt lines and runs the callers again.

It types instead of speaking, so it says nothing about speech recognition, the voice, or phone delay. A model playing a caller in danger is not a person in danger: zero misses here is not proof of zero misses.

## Care

People call late-night lines on bad nights. If a caller seems to be thinking about suicide or hurting themselves:

- Phrases are checked in code on every turn, and the model can raise the same flag for what phrases miss. If the host asks about danger without raising it, the code does.
- The radio act stops. No songs, no time limit, no hanging up on them.
- The host asks plainly if they're safe and gives a helpline for where they're calling from. If the model doesn't say it, the code does. If the model is down, fixed words take over.
- The transcript of that call is not kept.
- "Forget me" still works. The host answers the person first, then says how: it takes the words "erase my notes", because a bare yes might be answering "are you hurting yourself?"

This is a safety net on a radio show, not a crisis service. Phrase checks and models both miss things.

## Privacy

- Phone numbers are never stored. Callers are recognised by a keyed hash.
- Every call opens by saying notes are kept. "Forget me" erases the notes, every stored call and the current one, after a yes.
- Transcripts are deleted after 30 days. The host's short notes stay until "forget me".
- A message left for later callers is checked, read back, and kept only after a yes. "Forget me" erases it too.
- Hidden numbers are never remembered.
- Twilio keeps its own call logs, and the model provider processes what is said. "Forget me" doesn't reach those.

## Spending caps

Airtime is capped per day, in total, and per caller (`DAILY_MINUTES`, `TOTAL_MINUTES`, `CALLER_DAILY_CALLS`). Past a cap, new callers hear a short message with a helpline. A call already on air is never cut off by a cap.

## Music

The six starter tracks are synthesized by `scripts/make-demo-tracks.ts` and covered by this repository's license. The host's lines between songs are recorded by `scripts/make-breaks.py` with the open Kokoro voice model. To add songs, put the files in `public/audio` and list them in `library.json` with their length, moods, license and source.

## License

MIT
