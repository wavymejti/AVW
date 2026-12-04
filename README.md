# AVW — Sniffer, the talking avatar (POC)

Desktop web app where Sniffer (a 3D dog mascot) talks with the user in English.

```
user text → /api/chat (OpenAI) → sentences + mood → /tts (HeadTTS, Kokoro) → audio + visemes → TalkingHead
```

- `web/` — Vite + TypeScript page with [TalkingHead](https://github.com/met4citizen/TalkingHead) 1.8.2 and three.js 0.186.
- `server/` — FastAPI backend (OpenAI key stays here).
- `tts/` — scripts and config for the [HeadTTS](https://github.com/met4citizen/HeadTTS) server (free, runs locally on CPU).
- `public/models/sniffer_avatar_lite.glb` — the avatar. Model details: `docs/SNIFFER_AVATAR_HANDOFF.md`.

## Run locally (macOS)

Needs Node.js 20+, Python 3.11+.

```bash
cp .env.example .env            # add OPENAI_API_KEY later (stage 3)

# 1. TTS (first time: ./tts/setup.sh; first start downloads the Kokoro model)
./tts/setup.sh
./tts/start.sh                  # http://127.0.0.1:8882

# 2. Backend (stage 3 needs OPENAI_API_KEY in .env)
cd server && python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app:app --port 8000     # http://127.0.0.1:8000/api/health

# 3. Web
cd web && npm install && npm run dev   # http://localhost:5173  (add ?dev for the debug panel)
```

Vite proxies `/api` to the backend and `/tts` to HeadTTS, so the page calls both on its own origin.

To pick Sniffer's voice: with the TTS server running, `./tts/preview.sh` plays a sample of each downloaded voice.

## Stage 2: speech check (no LLM yet)

With all three processes running, type in the chat: Sniffer reads the text aloud with lipsync.
Open `http://localhost:5173/#dev` for the tuning panel:

- **voice** and **speed** — sent to HeadTTS with each sentence,
- **lips ms** — shifts mouth movement against the audio (negative = mouth earlier),
- **test sentences** with **say** / **next** — a fixed set covering lips (p/b/m), vowels, rounding, sibilants, long words and numbers,
- moods, ears and **surprise!**.

Settings are kept in the browser (localStorage). In dev mode the TalkingHead instance is `window.head` in the console.

## Stage 3: conversation

Set `OPENAI_API_KEY` (and check `OPENAI_MODEL`) in `.env`, restart uvicorn, then chat with Sniffer.

- `POST /api/chat` takes `{messages: [{role, content}]}` (the page keeps the last 20) and calls the
  OpenAI Responses API with streaming and a strict JSON schema `{mood, reaction, text}`.
- The backend reads the JSON as it streams (`server/reply_stream.py`) and returns NDJSON events:
  `mood`, `reaction`, then one `sentence` per sentence, then `done` (or `error`).
- The page sets the mood and reaction (`surprise`, `ears_up`, `ears_back`) as soon as they arrive
  and sends each sentence to TTS right away; sentences play in order while later ones synthesize.
- A new message interrupts the current reply. The persona prompt is `INSTRUCTIONS` in `server/app.py`.
- For a reasoning model, `OPENAI_REASONING_EFFORT=none` in `.env` gives the steadiest delay before Sniffer starts talking (first sentence in about 1–1.4 s with gpt-6-luna).

The dev panel's test sentences still read text aloud without the LLM.

## Eyes and behaviour

The model (`public/models/sniffer_avatar_v15_lite.glb`) has separate eyelids (`EyeLids` mesh) and a tongue
that can hang out (`TongueOut` mesh, morph `tongueOut`).
`web/src/lids.ts` computes them every frame on the eyeball sphere from `public/models/sniffer_lids_v3.json`
(format: `docs/sniffer-lids-format.md`); `web/src/eyes.ts` turns the eyeballs with the `LeftEye`/`RightEye`
bones. Gaze mode `auto` keeps eye contact while Sniffer speaks and 2 s after; when idle it also follows
TalkingHead's glances.

`web/src/behavior.ts` layers expressions on top of TalkingHead: a greeting on load, listening while the
user types, thinking until the first word, reactions from the reply, brow cues timed to the spoken words,
idle ear twitches and brow gestures, and a return to `neutral` after the reply. When the user praises or
pets Sniffer, the model answers with the reaction `petted`: after speaking, Sniffer closes his eyes in a
smile (^^), hangs his tongue out and pants for about 3 s.
`earsUp`/`earsBack` are used only at 0 or 1 (never together); partial ear lifts rotate the ear bones.

The dev panel (`#dev`) has rows for the eyes (gaze mode, blink/squint/wide/look) and the behaviour
(states, twitches, speech brows, head tilt, ear bones).
