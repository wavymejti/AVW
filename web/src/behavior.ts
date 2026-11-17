// Sniffer's behaviour between and around replies: greeting, listening while the user types,
// thinking before the first word, reactions from the reply, idle ear twitches, back to neutral.
//
// Each state is a layer of fixed morph values plus a head tilt and ear-bone offsets. Layers
// have priorities; for each morph the highest active layer wins, keys no layer sets are
// released back to TalkingHead (setFixedValue null). Tilt and ears are eased every frame.
import * as THREE from 'three';

interface LayerSpec {
  /** Fixed morph values (any TalkingHead key, incl. eyesRotateX/Y). */
  morphs?: Record<string, number>;
  /** Head roll in degrees (+ = towards the character's left shoulder). */
  tilt?: number;
  /** Ear bone rotation offsets in degrees around the bone's local X axis. */
  earLeft?: number;
  earRight?: number;
  /** 0..1 happy closed-eye shape (^^), used with eyeBlink 1. */
  happy?: number;
  /** Pant: jawOpen driven every frame around PANT_BASE (bypasses TalkingHead's slow easing). */
  pant?: boolean;
  /** Slow head sway amplitude in degrees, added to tilt. */
  sway?: number;
}

interface Layer extends LayerSpec {
  prio: number;
  until: number; // performance.now() time, Infinity = until cleared
}

// Higher wins.
const PRIO = { idle: 10, listening: 20, thinking: 30, brows: 35, greeting: 40, reaction: 50, petted: 60, dev: 90 } as const;
type LayerName = keyof typeof PRIO;

// earsUp/earsBack are full poses: they look right only at 1 (mid-way the ear tip is blunt and
// hooked), so use them at 1 or not at all. Partial perks rotate the ear bones instead.
const STATES = {
  greeting: { morphs: { mouthSmileLeft: 0.5, mouthSmileRight: 0.5, browInnerUp: 0.4, earsUp: 1 }, tilt: 8 },
  listening: { morphs: { browInnerUp: 0.2 }, tilt: 9, earLeft: 15, earRight: 15 },
  // Pondering: one brow down, lips pressed, a glance up and aside (eyes follow it when not speaking).
  thinking: {
    morphs: { browInnerUp: 0.3, browDownLeft: 0.35, mouthPressLeft: 0.3, eyesRotateY: 0.35, eyesRotateX: -0.3 },
    tilt: -6, earLeft: 6, earRight: 6,
  },
  surprise: {
    morphs: { earsUp: 1, browInnerUp: 1, browOuterUpLeft: 1, browOuterUpRight: 1, eyeWideLeft: 1, eyeWideRight: 1, jawOpen: 0.45 },
  },
  ears_up: { morphs: { earsUp: 1 } },
  ears_back: { morphs: { earsBack: 1 }, tilt: -4 },
  // Happy dog being petted: eyes closed in a smile (^^), tongue out, panting, swaying, ears relaxed.
  // tongueOut is shaped for jawOpen ~0.45 (the pant keeps it there); at jawOpen 0 it cuts the lip.
  petted: {
    morphs: { mouthSmileLeft: 1, mouthSmileRight: 1, tongueOut: 1, eyeBlinkLeft: 1, eyeBlinkRight: 1, browInnerUp: 0.3 },
    happy: 1, pant: true, tilt: 10, sway: 4, earLeft: -8, earRight: -8,
  },
} satisfies Record<string, LayerSpec>;

const GREETING_MS = 2500;
const LISTENING_MS = 1500; // after the last keystroke
const REACTION_MS: Record<string, number> = { surprise: 2500, ears_up: 3000, ears_back: 3000 };
const NEUTRAL_AFTER_MS = 2500; // after the reply has been spoken
const PETTED_MS = 3200;
const PETTED_AFTER_SPEECH_MS = 300; // a 'petted' reaction plays once Sniffer has finished talking
const PANT_BASE = 0.45;
const PANT_AMP = 0.06;
const PANT_HZ = 2.7;
const SWAY_HZ = 0.45;
const PANT_SMOOTH_MS = 120; // fade of the pant envelope
const HAPPY_SMOOTH_MS = 90;
const TWITCH_EVERY_MS: [number, number] = [4000, 9000];
const TWITCH_MS = 220;
const TWITCH_DEG = 14;
// With the ears up (earsUp > 0.5) bone rotation stacks on the morph, so keep it small.
const EAR_MAX_WITH_EARS_UP = 8;
const TWITCH_DEG_EARS_UP = 8;
// earsUp/earsBack switch fast so their in-between shape only flashes by (~200 ms; TalkingHead's
// default acceleration takes ~800 ms, blinks use 10x).
const EAR_MORPH_ACC = 0.15 / 1000;
// Same fast switch for the tongue (0 or 1 only, like the ears).
// Ear bones (Ear1, local X: + raises the ear on both sides). Ear1 base blends into the head
// skin, so stay within the safe range. Ear2 (outer half) follows at half the angle, a bit later.
const EAR_RANGE: [number, number] = [-15, 25];
const EAR2_FACTOR = 0.5;
const EAR2_SMOOTH_MS = 110;
// Brows: speech cues need this much space between them; idle gestures come this often.
const BROW_GAP_MS = 800;
const IDLE_BROWS_EVERY_MS: [number, number] = [7000, 14000];
const TILT_SMOOTH_MS = 250;
const EAR_SMOOTH_MS = 50;

const DEG = Math.PI / 180;

export class Behavior {
  private layers = new Map<LayerName, Layer>();
  private applied = new Map<string, number>();
  private headBone: THREE.Object3D | null = null;
  private ears: {
    bone: THREE.Object3D; rest: THREE.Quaternion; side: 'earLeft' | 'earRight'; now: number;
    outer: THREE.Object3D | null; outerRest: THREE.Quaternion | null; outerNow: number;
  }[] = [];
  private tiltNow = 0;
  private replyActive = false;
  private lastSpoke = -Infinity;
  private moodReset = false;
  private nextTwitch = performance.now() + 5000;
  private nextIdleBrows = performance.now() + 8000;
  private q = new THREE.Quaternion();
  private pendingPetted = false;
  private pantEnv = 0;
  private happyNow = 0;
  /** Eyes module (for the happy closed-eye shape); set after installEyes. */
  eyes: { happy: number } | null = null;
  private axisZ = new THREE.Vector3(0, 0, 1);
  private axisX = new THREE.Vector3(1, 0, 0);
  /** Idle ear twitches and brow gestures on/off (dev panel). */
  twitches = true;
  /** Brow cues while speaking on/off (dev panel). */
  speechBrows = true;

  constructor(private head: any) {}

  /** Call after showAvatar. */
  init() {
    const arm = this.head.armature;
    for (const k of ['earsUp', 'earsBack', 'tongueOut']) {
      const m = this.head.mtAvatar?.[k];
      if (m) m.acc = EAR_MORPH_ACC;
    }
    this.headBone = arm.getObjectByName('Head');
    for (const [name, outerName, side] of [['LeftEar1', 'LeftEar2', 'earLeft'], ['RightEar1', 'RightEar2', 'earRight']] as const) {
      const bone = arm.getObjectByName(name);
      const outer = arm.getObjectByName(outerName) ?? null;
      if (bone) this.ears.push({ bone, rest: bone.quaternion.clone(), side, now: 0, outer, outerRest: outer?.quaternion.clone() ?? null, outerNow: 0 });
    }
  }

  // --- Events from the page ----------------------------------------------------------------------

  greet() { this.set('greeting', STATES.greeting, GREETING_MS); }

  typing() { this.set('listening', STATES.listening, LISTENING_MS); }

  /** The user sent a message: stop listening, think until the first sentence arrives. */
  replyStarted() {
    this.clear('listening');
    this.set('thinking', STATES.thinking);
    this.replyActive = true;
    this.moodReset = false;
  }

  /** First sentence (or an error/abort): stop thinking. */
  speechStarting() { this.clear('thinking'); }

  /** The reply stream has ended (done, error or aborted). */
  replyEnded() {
    this.clear('thinking');
    this.replyActive = false;
    this.moodReset = true;
  }

  react(reaction: string) {
    // Being petted needs the mouth (tongue out, panting), so it waits until Sniffer stops talking.
    if (reaction === 'petted') { this.pendingPetted = true; return; }
    const spec = STATES[reaction as keyof typeof STATES];
    if (!spec || !(reaction in REACTION_MS)) return;
    this.set('reaction', spec, REACTION_MS[reaction]);
  }

  /** Dev panel: hold a spec on top of everything, or clear it with null. */
  dev(spec: LayerSpec | null) {
    if (spec) this.set('dev', spec);
    else this.clear('dev');
  }

  /** Happy dog now (dev panel), regardless of speech. */
  petted() { this.set('petted', STATES.petted, PETTED_MS); }

  twitch(side?: 'earLeft' | 'earRight') {
    const s = side ?? (Math.random() < 0.5 ? 'earLeft' : 'earRight');
    const earsUp = this.head.mtAvatar?.earsUp?.applied ?? 0;
    this.set('idle', { [s]: earsUp > 0.5 ? TWITCH_DEG_EARS_UP : TWITCH_DEG }, TWITCH_MS);
  }

  // --- Frame update, called from TalkingHead's update callback (after the body lock) -------------

  update(dt: number) {
    const now = performance.now();
    for (const [name, l] of this.layers) if (l.until <= now) this.layers.delete(name);

    if (this.head.isSpeaking) this.lastSpoke = now;
    const busy = this.replyActive || now - this.lastSpoke < NEUTRAL_AFTER_MS;
    if (this.pendingPetted && !this.replyActive && !this.head.isSpeaking && now - this.lastSpoke > PETTED_AFTER_SPEECH_MS) {
      this.pendingPetted = false;
      this.petted();
    }
    if (this.moodReset && !busy) {
      this.moodReset = false;
      this.head.setMood('neutral');
    }
    if (this.twitches && !busy && this.layers.size === 0 && now > this.nextTwitch) this.twitch();
    if (now > this.nextTwitch) this.nextTwitch = now + between(TWITCH_EVERY_MS);
    if (this.twitches && !busy && this.layers.size === 0 && now > this.nextIdleBrows) this.idleBrows();
    if (now > this.nextIdleBrows) this.nextIdleBrows = now + between(IDLE_BROWS_EVERY_MS);

    // Morphs: highest-priority layer per key; release keys nobody sets.
    const sorted = [...this.layers.values()].sort((a, b) => b.prio - a.prio);
    const want = new Map<string, number>();
    for (const l of sorted) for (const [k, v] of Object.entries(l.morphs ?? {})) if (!want.has(k)) want.set(k, v);
    // earsUp and earsBack are two different rotations; summed they crumple the ear tip.
    // Only the one from the higher layer (set first above) may be active.
    if (want.has('earsUp') && want.has('earsBack')) {
      const top = sorted.find((l) => l.morphs && ('earsUp' in l.morphs || 'earsBack' in l.morphs))!;
      want.delete('earsUp' in top.morphs! ? 'earsBack' : 'earsUp');
    }
    for (const [k, v] of want) {
      if (this.applied.get(k) !== v) { this.head.setFixedValue(k, v); this.applied.set(k, v); }
    }
    for (const k of [...this.applied.keys()]) {
      if (!want.has(k)) { this.head.setFixedValue(k, null); this.applied.delete(k); }
    }

    // Head tilt and ears: highest layer that sets them, eased.
    const pick = (f: 'tilt' | 'earLeft' | 'earRight' | 'happy' | 'sway') => sorted.find((l) => l[f] !== undefined)?.[f] ?? 0;
    const t = now / 1000;
    const tiltTarget = pick('tilt') + pick('sway') * Math.sin(2 * Math.PI * SWAY_HZ * t);
    this.tiltNow += (tiltTarget - this.tiltNow) * (1 - Math.exp(-dt / TILT_SMOOTH_MS));

    // Happy closed eyes.
    this.happyNow += (pick('happy') - this.happyNow) * (1 - Math.exp(-dt / HAPPY_SMOOTH_MS));
    if (this.eyes) this.eyes.happy = this.happyNow;

    // Pant: realtime jawOpen, faded in and out by an envelope.
    const panting = sorted.some((l) => l.pant);
    this.pantEnv += ((panting ? 1 : 0) - this.pantEnv) * (1 - Math.exp(-dt / PANT_SMOOTH_MS));
    const jaw = this.head.mtAvatar?.jawOpen;
    if (jaw) {
      if (this.pantEnv > 0.005) {
        jaw.realtime = this.pantEnv * (PANT_BASE + PANT_AMP * Math.sin(2 * Math.PI * PANT_HZ * t));
        jaw.needsUpdate = true;
      } else if (jaw.realtime !== null) {
        jaw.realtime = null;
        jaw.needsUpdate = true;
      }
    }
    if (this.headBone && Math.abs(this.tiltNow) > 0.01) {
      this.headBone.quaternion.multiply(this.q.setFromAxisAngle(this.axisZ, this.tiltNow * DEG));
    }
    for (const ear of this.ears) {
      const earsUp = this.head.mtAvatar?.earsUp?.applied ?? 0;
      const max = earsUp > 0.5 ? EAR_MAX_WITH_EARS_UP : EAR_RANGE[1];
      const target = THREE.MathUtils.clamp(pick(ear.side), EAR_RANGE[0], max);
      ear.now += (target - ear.now) * (1 - Math.exp(-dt / EAR_SMOOTH_MS));
      ear.outerNow += (EAR2_FACTOR * ear.now - ear.outerNow) * (1 - Math.exp(-dt / EAR2_SMOOTH_MS));
      // Ear bones are not posed by TalkingHead, so set them absolutely from their rest pose.
      ear.bone.quaternion.copy(ear.rest).multiply(this.q.setFromAxisAngle(this.axisX, ear.now * DEG));
      if (ear.outer && ear.outerRest) {
        ear.outer.quaternion.copy(ear.outerRest).multiply(this.q.setFromAxisAngle(this.axisX, ear.outerNow * DEG));
      }
    }
  }

  // --- Brows --------------------------------------------------------------------------------------

  /**
   * Brow cues for one spoken sentence, as TalkingHead speech markers (times in ms from the
   * start of the sentence's audio). Pass the result into speakAudio({ ..., markers, mtimes }).
   */
  browCues(words: string[], wtimes: number[], wdurations: number[]): { markers: (() => void)[]; mtimes: number[] } {
    const markers: (() => void)[] = [], mtimes: number[] = [];
    if (!this.speechBrows || !words.length) return { markers, mtimes };
    let last = -Infinity;
    const cue = (i: number, strength: number, holdMs: number, oneSide = false, force = false) => {
      const at = wtimes[i];
      if (!force && at - last < BROW_GAP_MS) return;
      last = at;
      markers.push(() => this.browRaise(strength, holdMs, oneSide));
      mtimes.push(at);
    };
    const n = words.length;
    const end = wtimes[n - 1] + wdurations[n - 1];
    if (Math.random() < 0.5) cue(0, 0.3, 350);
    for (let i = 0; i < n; i++) {
      const w = words[i].trim();
      const bare = w.replace(/[^\p{L}\p{N}]/gu, '');
      if (w.endsWith('!')) cue(i, 0.65, wdurations[i] + 250);
      else if (/\d/.test(bare) || bare.length >= 7 || (bare.length > 1 && bare === bare.toUpperCase() && /\p{L}/u.test(bare))) {
        if (Math.random() < 0.35) cue(i, 0.4, wdurations[i], Math.random() < 0.25);
      }
    }
    // A question: brows up on the last word (or the last two, if the last one is short).
    if (words[n - 1].trim().endsWith('?')) {
      const i = n > 1 && words[n - 1].trim().length <= 4 ? n - 2 : n - 1;
      cue(i, 0.55, end - wtimes[i] + 300, false, true);
    }
    return { markers, mtimes };
  }

  /** One brow gesture, shaped by the current mood. */
  private browRaise(strength: number, holdMs: number, oneSide = false) {
    const mood = this.head.getMood?.() ?? 'neutral';
    let morphs: Record<string, number>;
    if (mood === 'angry' || mood === 'disgust') {
      morphs = { browDownLeft: 0.5 * strength + 0.2, browDownRight: 0.5 * strength + 0.2 };
    } else if (mood === 'sad' || mood === 'fear') {
      morphs = { browInnerUp: Math.min(1, 0.4 + strength) };
    } else if (oneSide) {
      const side = Math.random() < 0.5 ? 'Left' : 'Right';
      morphs = { ['browOuterUp' + side]: strength + 0.2, browInnerUp: strength * 0.4 };
    } else {
      morphs = { browInnerUp: strength * 0.8, browOuterUpLeft: strength, browOuterUpRight: strength };
    }
    this.set('brows', { morphs }, holdMs);
  }

  /** An idle brow gesture: a quick double flash or one quizzical brow. */
  private idleBrows() {
    if (Math.random() < 0.5) {
      this.browRaise(0.35, 220);
      setTimeout(() => this.browRaise(0.35, 220), 380);
    } else {
      this.browRaise(0.35, 700, true);
    }
  }

  private set(name: LayerName, spec: LayerSpec, ms?: number) {
    this.layers.set(name, { ...spec, prio: PRIO[name], until: ms ? performance.now() + ms : Infinity });
  }

  private clear(name: LayerName) { this.layers.delete(name); }
}

function between([lo, hi]: [number, number]) {
  return lo + Math.random() * (hi - lo);
}
