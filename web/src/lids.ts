// Eyelid geometry for the EyeLids mesh, computed every frame on the eyeball sphere.
// Pure math with no three.js dependency, so it can be checked in Node against the GLB.
// Spec: docs/sniffer-lids-format.md (data: public/models/sniffer_lids.json, version 2).

type Vec3 = [number, number, number];

export interface EyeData {
  bone: string;
  eye_index: number;
  center: Vec3;
  A: Vec3; // horizontal axis, pointing out of the head
  F: Vec3; // facial axis of the eye (not the gaze)
  U: Vec3; // up
  rest_gaze: Vec3;
  table?: [number, number, number][]; // version 3: this eye's opening curve [phi, u, l]
}

export interface LidsData {
  version: number;
  phis: number[];
  nr: number;
  r_eyeball: number;
  r_up: number;
  r_lo: number;
  r_lip: number;
  table?: [number, number, number][]; // version 2: [phi, u, l] in degrees, shared by both eyes
  rest: { up_offset: number; lo_offset: number };
  fold: { up_top: number; lo_bottom: number };
  poses: {
    blink: { mid_frac: number; gap: number };
    squint: { up_delta: number; lo_frac: number };
    wide: { up_delta: number };
  };
  gaze: { up_follow: number; lo_follow: number; limit_yaw: number; limit_pitch: number };
  eyes: { L: EyeData; R: EyeData };
}

/** Per-eye input: morph values 0..1 and the eyeball's vertical rotation in degrees (+ up). */
export interface EyeInput {
  blink: number;
  squint: number;
  wide: number;
  pitch: number;
  /** 0..1: closure line arched upward, so a closed eye smiles (^^). 0 = plain blink. */
  happy?: number;
}

// Happy closure line (from the Blender preview): m_h = l + 0.45 span + 14° bump(phi), kept
// below the upper opening edge; bump(phi) = sin(pi * clamp((phi + 52) / 140, 0, 1))^1.5.
const HAPPY_FRAC = 0.45;
const HAPPY_ARCH = 14;
const HAPPY_PHI0 = -52;
const HAPPY_PHI_SPAN = 140;
const HAPPY_TOP_MARGIN = 0.5;

export interface LidRig {
  data: LidsData;
  eyes: [EyeData, EyeData]; // by eye_index: 0 = L (+X), 1 = R
  count: number;
  // Per eye and column (index e * cols + c): skin-opening edges u, l in degrees.
  colU: Float64Array;
  colL: Float64Array;
  // Per column (phi).
  colSin: Float64Array;
  colCos: Float64Array;
  colBump: Float64Array; // happy arch shape per column
  // Per vertex, decoded from the lidparam UV map.
  vEye: Uint8Array;
  vPart: Uint8Array; // 0 = upper, 1 = lower
  vCol: Uint8Array;
  vRow: Uint8Array; // 0 = lip edge, 1..nr = surface
  // Edge angle per eye, part and column, refreshed by updateLids.
  edges: Float64Array;
}

const DEG = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Skin-opening edges (upper u, lower l) at phi, linear between table rows, flat outside. */
function opening(table: [number, number, number][], phi: number): [number, number] {
  if (phi <= table[0][0]) return [table[0][1], table[0][2]];
  const last = table[table.length - 1];
  if (phi >= last[0]) return [last[1], last[2]];
  let i = 1;
  while (table[i][0] < phi) i++;
  const [p0, u0, l0] = table[i - 1];
  const [p1, u1, l1] = table[i];
  const t = (phi - p0) / (p1 - p0);
  return [u0 + (u1 - u0) * t, l0 + (l1 - l0) * t];
}

/** uv1: the TEXCOORD_1 array (u, v pairs) of the EyeLids geometry. */
export function createLidRig(data: LidsData, uv1: ArrayLike<number>, count: number): LidRig {
  if (data.version !== 2 && data.version !== 3) throw new Error(`sniffer_lids.json version ${data.version}, expected 2 or 3`);
  const byIndex = (k: number) => (data.eyes.L.eye_index === k ? data.eyes.L : data.eyes.R);
  const eyes: [EyeData, EyeData] = [byIndex(0), byIndex(1)];
  const cols = data.phis.length;
  const colU = new Float64Array(2 * cols), colL = new Float64Array(2 * cols);
  const colSin = new Float64Array(cols), colCos = new Float64Array(cols);
  eyes.forEach((eye, e) => {
    const table = eye.table ?? data.table; // v3: per eye, v2: shared
    if (!table) throw new Error(`sniffer_lids.json: no opening table for eye ${e}`);
    data.phis.forEach((phi, c) => { [colU[e * cols + c], colL[e * cols + c]] = opening(table, phi); });
  });
  const colBump = new Float64Array(cols);
  data.phis.forEach((phi, c) => {
    colSin[c] = Math.sin(phi * DEG);
    colCos[c] = Math.cos(phi * DEG);
    colBump[c] = Math.sin(Math.PI * clamp((phi - HAPPY_PHI0) / HAPPY_PHI_SPAN, 0, 1)) ** 1.5;
  });

  const vEye = new Uint8Array(count), vPart = new Uint8Array(count);
  const vCol = new Uint8Array(count), vRow = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const col = Math.round(uv1[2 * i]);
    const vb = Math.round(1 - uv1[2 * i + 1]); // the glTF exporter flips v
    vEye[i] = Math.floor(vb / 1000);
    vPart[i] = Math.floor((vb % 1000) / 100);
    vRow[i] = vb % 100;
    vCol[i] = col;
    if (col < 0 || col >= cols || vEye[i] > 1 || vPart[i] > 1 || vRow[i] > data.nr) {
      throw new Error(`EyeLids vertex ${i}: bad lidparam UV (${uv1[2 * i]}, ${uv1[2 * i + 1]})`);
    }
  }
  return {
    data, eyes, count,
    colU, colL, colSin, colCos, colBump, vEye, vPart, vCol, vRow,
    edges: new Float64Array(2 * 2 * cols),
  };
}

/** Writes lid vertex positions and radial normals for the given per-eye inputs. */
export function updateLids(rig: LidRig, inputs: [EyeInput, EyeInput], pos: Float32Array, nrm: Float32Array) {
  const { data, colU, colL, edges } = rig;
  const { rest, poses, gaze, fold } = data;
  const cols = data.phis.length;
  const gap = poses.blink.gap;

  for (let e = 0; e < 2; e++) {
    const blink = clamp(inputs[e].blink, 0, 1);
    const squint = clamp(inputs[e].squint, 0, 1);
    const wide = clamp(inputs[e].wide, 0, 1);
    const pitch = inputs[e].pitch;
    const happy = clamp(inputs[e].happy ?? 0, 0, 1);
    for (let c = 0; c < cols; c++) {
      const u = colU[e * cols + c], l = colL[e * cols + c], span = u - l;
      const m = l + poses.blink.mid_frac * span;
      const restU = u + rest.up_offset, restL = l + rest.lo_offset;
      const sqU = u + poses.squint.up_delta, sqL = l + poses.squint.lo_frac * span;
      const wideU = u + poses.wide.up_delta;
      let U0 = restU + squint * (sqU - restU) + wide * (wideU - restU) + gaze.up_follow * pitch;
      let L0 = restL + squint * (sqL - restL) + gaze.lo_follow * pitch;
      // Never move the rest edge: at the narrow inner corner (phi -56) the modelled rest already
      // lies past the closure line, and the GLB keeps it there.
      U0 = clamp(U0, Math.min(m - gap, restU), u + poses.wide.up_delta);
      L0 = clamp(L0, l + fold.lo_bottom + 4, Math.max(m + gap, restL));
      // Closure line, arched upward for a happy closed eye.
      let mUsed = m;
      if (happy > 0) {
        const mh = Math.min(l + HAPPY_FRAC * span + HAPPY_ARCH * rig.colBump[c], u - gap - HAPPY_TOP_MARGIN);
        mUsed = m + (mh - m) * happy;
      }
      // Blink last, so the eye always closes, also from wide.
      edges[(e * 2 + 0) * cols + c] = U0 + (mUsed - gap - U0) * blink;
      edges[(e * 2 + 1) * cols + c] = L0 + (mUsed + gap - L0) * blink;
    }
  }

  const steps = data.nr - 1;
  for (let i = 0; i < rig.count; i++) {
    const e = rig.vEye[i], part = rig.vPart[i], c = rig.vCol[i], row = rig.vRow[i];
    const edge = edges[(e * 2 + part) * cols + c];
    let psi: number, r: number;
    if (row === 0) {
      psi = edge;
      r = data.r_lip;
    } else {
      const foldAngle = part === 0 ? colU[e * cols + c] + fold.up_top : colL[e * cols + c] + fold.lo_bottom;
      psi = edge + (foldAngle - edge) * (row - 1) / steps;
      r = part === 0 ? data.r_up : data.r_lo;
    }
    const eye = rig.eyes[e];
    const sp = rig.colSin[c], cp = rig.colCos[c];
    const cs = Math.cos(psi * DEG), sn = Math.sin(psi * DEG);
    const k = 3 * i;
    for (let a = 0; a < 3; a++) {
      const d = sp * eye.A[a] + cp * (cs * eye.F[a] + sn * eye.U[a]);
      nrm[k + a] = d;
      pos[k + a] = eye.center[a] + r * d;
    }
  }
}
