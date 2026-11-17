import { TalkingHead } from '@met4citizen/talkinghead/modules/talkinghead.mjs';
import { LipsyncEn } from '@met4citizen/talkinghead/modules/lipsync-en.mjs';
import { synthesize, splitSentences, TtsError, VOICES, TEST_SENTENCES, type TtsSettings } from './tts';
import { streamChat, ChatError, type ChatMessage } from './chat';
import { installEyes, type Eyes, type GazeMode } from './eyes';
import { Behavior } from './behavior';

// A host page may provide the model itself (e.g. as a blob: URL) via window.SNIFFER_MODEL_URL.
const MODEL_URL: string = (window as any).SNIFFER_MODEL_URL ?? 'models/sniffer_avatar_v15_lite.glb';
// Eyelid and eye parameters for the v9 model (docs/sniffer-lids-format.md).
const LIDS_URL: string = (window as any).SNIFFER_LIDS_URL ?? 'models/sniffer_lids_v3.json';
const BODY_BONES = ['Hips', 'Spine', 'Spine1', 'Spine2'] as const;

const avatarEl = document.getElementById('avatar') as HTMLElement;
const loadingEl = document.getElementById('loading') as HTMLElement;
const logEl = document.getElementById('log') as HTMLElement;
const formEl = document.getElementById('form') as HTMLFormElement;
const inputEl = document.getElementById('input') as HTMLInputElement;

const DEV = new URLSearchParams(location.search).has('dev') || location.hash === '#dev';

function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { return false; }
}
if (!hasWebGL()) {
  loadingEl.textContent = 'This browser has no WebGL, so Sniffer cannot be shown.';
  throw new Error('WebGL not available');
}

const head = new TalkingHead(avatarEl, {
  ttsEndpoint: null,
  // Lipsync is attached below by a static import, so it also works in the production build.
  lipsyncModules: [],
  cameraView: 'upper',
  modelFPS: 30,
  // Body lock runs every frame; bodyRest is filled in after the model loads.
  update: (dt: number) => { lockBody(); behavior.update(dt); },
});

head.lipsync['en'] = new LipsyncEn();

const behavior = new Behavior(head);

// Blink correction (handoff 5.3), only for the old model whose lids are morph targets.
// The v9 model computes lids in eyes.ts and switches this off after loading.
let blinkFix = true;
const originalUpdateMorphTargets = head.updateMorphTargets.bind(head);
head.updateMorphTargets = (dt: number) => {
  originalUpdateMorphTargets(dt);
  if (!blinkFix) return;
  for (const side of ['Left', 'Right']) {
    const blink = head.mtAvatar['eyeBlink' + side];
    if (!blink) continue;
    const k = 1 - Math.min(1, Math.max(0, blink.applied));
    for (const name of ['eyeWide', 'eyeSquint']) {
      const morph = head.mtAvatar[name + side];
      if (!morph) continue;
      const v = Math.min(1, Math.max(0, morph.applied)) * k;
      morph.ms.forEach((infl: any, i: number) => { infl[morph.is[i]] = v; });
    }
  }
};

// Body lock (handoff 5.2): keep Hips/Spine at their glTF rest pose.
let bodyRest: { o: any; p: any; q: any }[] | null = null;
const gltfRest: Record<string, { p: any; q: any }> = {};

function lockBody() {
  if (!bodyRest) return;
  for (const r of bodyRest) {
    r.o.position.copy(r.p);
    r.o.quaternion.copy(r.q);
  }
}

async function loadAvatar() {
  try {
    await head.showAvatar(
      { url: MODEL_URL, body: 'M', avatarMood: 'neutral', lipsyncLang: 'en' },
      (ev: ProgressEvent) => {
        if (ev.total) loadingEl.textContent = `Loading Sniffer… ${Math.round((ev.loaded / ev.total) * 100)}%`;
      },
      (gltf: any) => {
        for (const n of BODY_BONES) {
          const o = gltf.scene.getObjectByName(n);
          gltfRest[n] = { p: o.position.clone(), q: o.quaternion.clone() };
        }
      },
    );
    bodyRest = BODY_BONES.map((n) => {
      const o = head.armature.getObjectByName(n);
      return { o, p: gltfRest[n].p.clone(), q: gltfRest[n].q.clone() };
    });
    loadingEl.remove();
  } catch (err) {
    loadingEl.textContent = 'Could not load Sniffer. Check the connection and reload.';
    console.error(err);
    return;
  }
  try {
    eyes = await installEyes(head, LIDS_URL);
    if (eyes) blinkFix = false;
  } catch (err) {
    addMessage('system', `Eyes could not start: ${(err as Error).message}`);
    console.error(err);
  }
  behavior.init();
  behavior.eyes = eyes;
  behavior.greet();
}

let eyes: Eyes | null = null;

// Browsers keep audio suspended until the first user gesture; resume it then.
function resumeAudio() {
  if (head.audioCtx?.state === 'suspended') head.audioCtx.resume();
}
document.addEventListener('pointerdown', resumeAudio);
document.addEventListener('keydown', resumeAudio);

// --- Speech: sentences -> HeadTTS -> speakAudio, in order ----------------------------------------

const SETTINGS_KEY = 'sniffer.tts';
const settings: TtsSettings = { voice: 'am_echo', speed: 1, visemeOffsetMs: 0, ...loadSettings() };

function loadSettings(): Partial<TtsSettings> {
  try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'); } catch { return {}; }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* storage unavailable */ }
}

/**
 * One reply being spoken. Each sentence is sent to TTS as soon as it arrives, so later
 * sentences synthesize while earlier ones play; speakAudio is still called in order.
 * Starting a new turn aborts the previous one (fetches, pending TTS and current speech).
 */
interface Turn { abort: AbortController; chain: Promise<void>; ttsFailed: boolean; reply: string; committed: boolean }
let turn: Turn | null = null;

function newTurn(): Turn {
  if (turn) commit(turn);
  turn?.abort.abort();
  head.stopSpeaking();
  resumeAudio();
  turn = { abort: new AbortController(), chain: Promise.resolve(), ttsFailed: false, reply: '', committed: false };
  return turn;
}

function stopTurn() {
  turn?.abort.abort();
  head.stopSpeaking();
}

function speak(t: Turn, text: string) {
  for (const sentence of splitSentences(text)) {
    const t0 = performance.now();
    const job = synthesize(sentence, settings, head.audioCtx, t.abort.signal);
    job.catch(() => {}); // handled in the chain below; avoids an unhandled rejection meanwhile
    t.chain = t.chain.then(async () => {
      try {
        const payload = await job;
        if (t.abort.signal.aborted) return;
        if (DEV) console.info(`TTS ${Math.round(performance.now() - t0)} ms: ${sentence}`);
        head.speakAudio({ ...payload, ...behavior.browCues(payload.words, payload.wtimes, payload.wdurations) }, { lipsyncLang: 'en' });
      } catch (err) {
        if ((err as Error).name === 'AbortError' || t.ttsFailed) return;
        t.ttsFailed = true; // report once per reply, not once per sentence
        addMessage('system', err instanceof TtsError ? err.message : `Speech failed: ${(err as Error).message}`);
        console.error(err);
      }
    });
  }
}

/** Reads text aloud without the LLM (dev panel test sentences). */
function say(text: string) {
  speak(newTurn(), text);
}

// --- Conversation (stage 3): text -> /api/chat -> mood, reaction, sentences ----------------------

const MAX_HISTORY = 20; // messages sent to the backend (10 exchanges)
const history: ChatMessage[] = [];

/** Adds what Sniffer said (also when interrupted) to the history, once, before any newer message. */
function commit(t: Turn) {
  if (t.committed) return;
  t.committed = true;
  if (t.reply) history.push({ role: 'assistant', content: t.reply });
}

async function ask(text: string) {
  const t = newTurn();
  history.push({ role: 'user', content: text });
  const bubble = addMessage('sniffer', '…');
  bubble.classList.add('pending');
  behavior.replyStarted();
  try {
    await streamChat(history.slice(-MAX_HISTORY), (ev) => {
      if (t.abort.signal.aborted) return;
      switch (ev.type) {
        case 'mood': head.setMood(ev.mood); break;
        case 'reaction': behavior.react(ev.reaction); break;
        case 'sentence':
          if (!t.reply) behavior.speechStarting();
          t.reply = t.reply ? `${t.reply} ${ev.text}` : ev.text;
          bubble.textContent = t.reply;
          bubble.classList.remove('pending');
          logEl.scrollTop = logEl.scrollHeight;
          speak(t, ev.text);
          break;
        case 'done': t.reply = ev.text || t.reply; break;
        case 'error': throw new ChatError(ev.message);
      }
    }, t.abort.signal);
  } catch (err) {
    if ((err as Error).name !== 'AbortError') {
      addMessage('system', err instanceof ChatError ? err.message : `Chat failed: ${(err as Error).message}`);
      console.error(err);
    }
  } finally {
    if (!t.reply) bubble.remove();
    commit(t);
    // An interrupted turn ends after the next one started; don't end that one's thinking.
    if (t === turn) behavior.replyEnded();
  }
}

// --- Chat log -------------------------------------------------------------------------------------

function addMessage(who: 'user' | 'sniffer' | 'system', text: string): HTMLElement {
  const msg = document.createElement('div');
  msg.className = `msg ${who}`;
  msg.textContent = text;
  logEl.append(msg);
  logEl.scrollTop = logEl.scrollHeight;
  return msg;
}

inputEl.addEventListener('input', () => { if (inputEl.value.trim()) behavior.typing(); });

formEl.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = inputEl.value.trim();
  if (!text) return;
  inputEl.value = '';
  addMessage('user', text);
  ask(text);
});

// --- Dev panel, shown only with ?dev or #dev: moods, ears, surprise, speech tuning --------------

const devPanel = document.createElement('div');
devPanel.className = 'dev';
for (const mood of ['neutral', 'happy', 'angry', 'sad', 'fear', 'disgust', 'love', 'sleep']) {
  devPanel.append(button(mood, () => head.setMood(mood)));
}
devPanel.append(
  button('ears up', () => behavior.dev({ morphs: { earsUp: 1 } })),
  button('ears back', () => behavior.dev({ morphs: { earsBack: 1 } })),
  button('reset ears', () => behavior.dev(null)),
  button('surprise!', () => behavior.react('surprise')),
);

const speechRow = document.createElement('div');
speechRow.className = 'dev-row';
const voiceSel = select(VOICES, settings.voice, (v) => { settings.voice = v; saveSettings(); });
const speed = slider('speed', 0.7, 1.3, 0.05, settings.speed, (v) => { settings.speed = v; saveSettings(); });
const offset = slider('lips ms', -150, 150, 10, settings.visemeOffsetMs, (v) => { settings.visemeOffsetMs = v; saveSettings(); });
const testSel = select(TEST_SENTENCES, TEST_SENTENCES[0], () => {});
let testIndex = 0;
speechRow.append(
  voiceSel, speed, offset, testSel,
  button('say', () => say(testSel.value)),
  button('next', () => { testIndex = (testIndex + 1) % TEST_SENTENCES.length; testSel.value = TEST_SENTENCES[testIndex]; say(testSel.value); }),
  button('stop', stopTurn),
);
devPanel.append(speechRow);

// Eye check: fixed blink/squint/wide/look on both eyes (0 = back to TalkingHead), gaze mode.
const eyeRow = document.createElement('div');
eyeRow.className = 'dev-row';
const fix = (keys: string[]) => (v: number) => keys.forEach((k) => head.setFixedValue(k, v === 0 ? null : v));
eyeRow.append(
  select(['auto', 'blend', 'camera', 'talkinghead'], 'auto', (v) => { if (eyes) eyes.mode = v as GazeMode; }),
  slider('blink', 0, 1, 0.05, 0, fix(['eyeBlinkLeft', 'eyeBlinkRight'])),
  slider('squint', 0, 1, 0.05, 0, fix(['eyeSquintLeft', 'eyeSquintRight'])),
  slider('wide', 0, 1, 0.05, 0, fix(['eyeWideLeft', 'eyeWideRight'])),
  slider('look x', -1, 1, 0.05, 0, (v) => head.setFixedValue('eyesRotateY', v === 0 ? null : v)),
  slider('look y', -1, 1, 0.05, 0, (v) => head.setFixedValue('eyesRotateX', v === 0 ? null : v)),
);
devPanel.append(eyeRow);

// Behaviour check: states, ear twitches, head tilt and ear bones (held while non-zero).
const behaviorRow = document.createElement('div');
behaviorRow.className = 'dev-row';
const devHold = { tilt: 0, ear: 0 };
const applyHold = () => behavior.dev(devHold.tilt || devHold.ear
  ? { tilt: devHold.tilt, earLeft: devHold.ear, earRight: devHold.ear } : null);
behaviorRow.append(
  button('greet', () => behavior.greet()),
  button('listen', () => behavior.typing()),
  button('think 3s', () => { behavior.replyStarted(); setTimeout(() => behavior.replyEnded(), 3000); }),
  button('happy dog', () => behavior.petted()),
  button('twitch L', () => behavior.twitch('earLeft')),
  button('twitch R', () => behavior.twitch('earRight')),
  checkbox('idle twitches', behavior.twitches, (v) => { behavior.twitches = v; }),
  checkbox('speech brows', behavior.speechBrows, (v) => { behavior.speechBrows = v; }),
  slider('tilt°', -20, 20, 1, 0, (v) => { devHold.tilt = v; applyHold(); }),
  slider('ears°', -15, 25, 1, 0, (v) => { devHold.ear = v; applyHold(); }),
);
devPanel.append(behaviorRow);
if (DEV) document.querySelector('.chat')?.prepend(devPanel);

function button(label: string, onClick: () => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function select(options: readonly string[], value: string, onChange: (v: string) => void) {
  const s = document.createElement('select');
  for (const o of options) s.add(new Option(o, o));
  s.value = value;
  s.addEventListener('change', () => onChange(s.value));
  return s;
}

function checkbox(label: string, value: boolean, onChange: (v: boolean) => void) {
  const wrap = document.createElement('label');
  const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: value });
  input.addEventListener('change', () => onChange(input.checked));
  wrap.append(input, label);
  return wrap;
}

function slider(label: string, min: number, max: number, step: number, value: number, onChange: (v: number) => void) {
  const wrap = document.createElement('label');
  const out = document.createElement('span');
  const input = Object.assign(document.createElement('input'), { type: 'range', min, max, step, value });
  out.textContent = `${label} ${value}`;
  input.addEventListener('input', () => { const v = Number(input.value); out.textContent = `${label} ${v}`; onChange(v); });
  wrap.append(out, input);
  return wrap;
}

// Debug handle for the browser console in dev mode.
if (DEV) Object.assign(window as any, { head, get eyes() { return eyes; } });

loadAvatar();
