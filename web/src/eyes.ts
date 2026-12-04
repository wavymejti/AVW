// Eyes for the v9 model: eyeballs turned by the LeftEye/RightEye bones, lids (EyeLids mesh)
// recomputed every frame on the eyeball sphere. Spec: docs/sniffer-lids-format.md.
//
// TalkingHead 1.8.2 moves eyes only through eyeLook* morphs, which are empty on this model.
// We read those morph values as "where TalkingHead wants the eyes" (relative to the head) and
// compare that with the direction to the camera. Close to it (TalkingHead making eye contact,
// with its rough head compensation) -> exact eye contact. Far from it (deliberate look-away,
// idle glances) -> follow TalkingHead. Lids follow the eyeball's pitch plus blink/squint/wide.
import * as THREE from 'three';
import { createLidRig, updateLids, type EyeInput, type LidRig, type LidsData } from './lids';

// auto: eye contact while speaking (and SPEAKING_HOLD_MS after), blend otherwise.
export type GazeMode = 'auto' | 'blend' | 'camera' | 'talkinghead';

// Degrees per unit of TalkingHead's eyesRotateY/X, derived from its lookAt compensation
// (eyes -5*droty against head droty*9/4 rad; eyes -3*drotx against head drotx*40/24 rad).
const YAW_PER_UNIT = 26;
const PITCH_PER_UNIT = 32;
// Angular distance between TalkingHead's gaze and the camera: below SNAP -> eye contact,
// above RELEASE -> TalkingHead's gaze, smooth in between.
const CONTACT_SNAP = 6;
const CONTACT_RELEASE = 15;
// Aim point behind the camera, so the eyes don't cross on a close camera.
const BEHIND_M = 1.5;
// Eyeball smoothing time constant.
const SMOOTH_MS = 45;
// In auto mode, keep eye contact this long after speech stops (covers gaps between sentences).
const SPEAKING_HOLD_MS = 2000;

const DEG = Math.PI / 180;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export interface Eyes {
  mode: GazeMode;
  /** 0..1, happy closed-eye shape (^^) when blinking; set by behavior.ts. */
  happy: number;
  /** Current eyeball angles in degrees, for the dev panel. */
  readonly angles: { yaw: number; pitch: number }[];
}

/**
 * Installs eyes if the avatar has the EyeLids mesh; returns null for the old model.
 * Call after showAvatar. Wraps head.updateMorphTargets, so .applied values are fresh
 * and the bones and lids are set before the frame renders.
 */
export async function installEyes(head: any, lidsUrl: string): Promise<Eyes | null> {
  let root: THREE.Object3D = head.armature;
  while (root.parent) root = root.parent;
  const lids = root.getObjectByName('EyeLids') as THREE.Mesh | undefined;
  if (!lids?.isMesh) return null;

  const res = await fetch(lidsUrl);
  if (!res.ok) throw new Error(`Could not load ${lidsUrl}: ${res.status}`);
  const data = (await res.json()) as LidsData;

  const geom = lids.geometry;
  const position = geom.attributes.position as THREE.BufferAttribute;
  const normal = geom.attributes.normal as THREE.BufferAttribute;
  const uv1 = geom.attributes.uv1 as THREE.BufferAttribute;
  if (!uv1) throw new Error('EyeLids has no second UV map (lidparam)');
  const rig: LidRig = createLidRig(data, uv1.array, position.count);
  position.setUsage(THREE.DynamicDrawUsage);
  normal.setUsage(THREE.DynamicDrawUsage);
  lids.frustumCulled = false;

  const headBone = head.armature.getObjectByName('Head') as THREE.Object3D;
  const eyeBones = rig.eyes.map((e) => head.armature.getObjectByName(e.bone) as THREE.Object3D);
  const eyeSide = rig.eyes.map((e) => (e === data.eyes.L ? 'Left' : 'Right'));

  const eyes: Eyes = { mode: 'auto', happy: 0, angles: [{ yaw: 0, pitch: 0 }, { yaw: 0, pitch: 0 }] };
  const inputs: [EyeInput, EyeInput] = [
    { blink: 0, squint: 0, wide: 0, pitch: 0 },
    { blink: 0, squint: 0, wide: 0, pitch: 0 },
  ];
  const inv = new THREE.Matrix4();
  const cam = new THREE.Vector3();
  const mid = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const mt = (name: string) => clamp01(head.mtAvatar[name]?.applied ?? 0);
  let lastSpoke = -Infinity;

  function update(dt: number) {
    // Where TalkingHead wants the eyes, relative to the head (degrees; + = character's left / up).
    const yawTH = ((mt('eyeLookOutLeft') - mt('eyeLookInLeft')) + (mt('eyeLookInRight') - mt('eyeLookOutRight'))) / 2 * YAW_PER_UNIT;
    const up = (mt('eyeLookUpLeft') + mt('eyeLookUpRight')) / 2 + mt('eyesLookUp');
    const down = (mt('eyeLookDownLeft') + mt('eyeLookDownRight')) / 2 + mt('eyesLookDown');
    const pitchTH = (up - down) * PITCH_PER_UNIT;

    // Camera aim point in Head space, pushed behind the camera.
    headBone.updateWorldMatrix(true, false);
    inv.copy(headBone.matrixWorld).invert();
    head.camera.getWorldPosition(cam).applyMatrix4(inv);
    mid.copy(eyeBones[0].position).add(eyeBones[1].position).multiplyScalar(0.5);
    const scale = headBone.matrixWorld.getMaxScaleOnAxis() || 1;
    dir.subVectors(cam, mid).normalize().multiplyScalar(BEHIND_M / scale);
    cam.add(dir);

    const camAngles = eyeBones.map((bone) => {
      dir.subVectors(cam, bone.position);
      return { yaw: Math.atan2(dir.x, dir.z) / DEG, pitch: Math.atan2(dir.y, Math.hypot(dir.x, dir.z)) / DEG };
    });

    const now = performance.now();
    if (head.isSpeaking) lastSpoke = now;
    const contact = eyes.mode === 'camera' || (eyes.mode === 'auto' && now - lastSpoke < SPEAKING_HOLD_MS);

    let w: number; // 0 = eye contact, 1 = TalkingHead's gaze
    if (contact) w = 0;
    else if (eyes.mode === 'talkinghead') w = 1;
    else {
      const dYaw = yawTH - (camAngles[0].yaw + camAngles[1].yaw) / 2;
      const dPitch = pitchTH - (camAngles[0].pitch + camAngles[1].pitch) / 2;
      w = THREE.MathUtils.smoothstep(Math.hypot(dYaw, dPitch), CONTACT_SNAP, CONTACT_RELEASE);
    }

    const k = 1 - Math.exp(-dt / SMOOTH_MS);
    const { limit_yaw, limit_pitch } = data.gaze;
    for (let e = 0; e < 2; e++) {
      const yaw = THREE.MathUtils.clamp(camAngles[e].yaw + w * (yawTH - camAngles[e].yaw), -limit_yaw, limit_yaw);
      const pitch = THREE.MathUtils.clamp(camAngles[e].pitch + w * (pitchTH - camAngles[e].pitch), -limit_pitch, limit_pitch);
      const a = eyes.angles[e];
      a.yaw += (yaw - a.yaw) * k;
      a.pitch += (pitch - a.pitch) * k;
      eyeBones[e].quaternion.setFromEuler(euler.set(-a.pitch * DEG, a.yaw * DEG, 0));

      const side = eyeSide[e];
      inputs[e].blink = clamp01(mt('eyeBlink' + side) + mt('eyesClosed'));
      inputs[e].squint = mt('eyeSquint' + side);
      inputs[e].wide = mt('eyeWide' + side);
      inputs[e].pitch = a.pitch;
      inputs[e].happy = eyes.happy;
    }

    updateLids(rig, inputs, position.array as Float32Array, normal.array as Float32Array);
    position.needsUpdate = true;
    normal.needsUpdate = true;
  }

  const previous = head.updateMorphTargets.bind(head);
  head.updateMorphTargets = (dt: number) => {
    previous(dt);
    update(dt);
  };
  return eyes;
}
