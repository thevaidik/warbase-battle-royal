import { TacticalFuzzyBrain, insertNearestCandidate } from '../bot-simulation.js';
import { stepHumanoidMovement, type HumanoidMoveInput } from './humanoid-movement.js';
import type { Vec3, WorldGeometry } from '../world-geometry.js';
import { getWeapon } from './weapons.js';

export interface BotActor {
  username: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  health: number;
  armor: number;
  kills: number;
  deaths: number;
  team: string;
  is_dead: boolean;
  is_crouching: boolean;
  is_bot: boolean;
  driving_vehicle?: string;
  weapon_id: string;
  ammo: number;
  reserve_ammo: number;
  animation: string;
  animation_code: number;
  animation_time: number;
}

export interface BotShotEvent {
  shooter: string;
  target: string;
  weapon: string;
  origin: Vec3;
  endpoint: Vec3;
  shotId: number;
}

type MutableVec3 = [number, number, number];

export type HumanoidTacticalState = 'PATROL' | 'ATTACK' | 'FLANK' | 'TAKE_COVER' | 'SEARCH';

interface NavNode {
  position: Vec3;
  edges: number[];
}

interface BotBrainState {
  role: number; // 0: Assaulter, 1: Flanker, 2: Anchor
  state: HumanoidTacticalState;
  patrolTarget: Vec3;
  path: number[];
  waypoint: number;
  repathAt: number;
  planAt: number;
  nextFireAt: number;
  burstUntil: number;
  shotsInBurst: number;
  reloadUntil: number;
  scanNextAt: number;
  lastTarget: string;
  lastKnown: MutableVec3;
  targetPrevPos: MutableVec3;
  targetVelocity: MutableVec3;
  visible: boolean;
  seenUntil: number;
  acquiredAt: number;
  reactAt: number;
  aimSettledAt: number;
  firstShotGrace: boolean;
  trackingNoise: number;
  trackingNoiseAt: number;
  strafeSign: number;
  strafeFlipAt: number;
  shotId: number;
  clipStartedAt: number;
  currentClip: string;
  respawnAt: number;
  lastProgressPos: MutableVec3;
  lastProgressAt: number;
  coverPoint?: Vec3;
}

const BOT_CALLSIGNS = [
  '[BOT] Viper',
  '[BOT] Ghost',
  '[BOT] Nomad',
  '[BOT] Titan',
  '[BOT] Kestrel',
  '[BOT] Spectre',
  '[BOT] Atlas',
  '[BOT] Valkyrie',
  '[BOT] Striker',
  '[BOT] Apex',
  '[BOT] Razor',
  '[BOT] Echo',
];

const MAX_VISION_RANGE = 55;
const MAX_VISION_RANGE_SQ = MAX_VISION_RANGE * MAX_VISION_RANGE;
const PROXIMITY_SENSE_SQ = 13 * 13;
const LOS_SCAN_INTERVAL_MS = 120;
const NAV_NEIGHBORS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

const CLIP_TO_CODE: Record<string, number> = {
  idle: 0,
  run: 1,
  sprint: 2,
  firing: 3,
  firing_walk: 4,
  strafe_left: 6,
  strafe_right: 7,
  walk_back: 8,
  crouch: 9,
};

class MinHeap {
  private readonly items: { node: number; score: number }[] = [];
  get size(): number { return this.items.length; }
  push(item: { node: number; score: number }): void {
    let i = this.items.push(item) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent].score <= item.score) break;
      this.items[i] = this.items[parent];
      i = parent;
    }
    this.items[i] = item;
  }
  pop(): { node: number; score: number } | undefined {
    const root = this.items[0];
    const last = this.items.pop();
    if (!root || !last || this.items.length === 0) return root;
    let i = 0;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      if (left >= this.items.length) break;
      const child = right < this.items.length && this.items[right].score < this.items[left].score ? right : left;
      if (this.items[child].score >= last.score) break;
      this.items[i] = this.items[child];
      i = child;
    }
    this.items[i] = last;
    return root;
  }
}

const sharedHumanoidNavigation = new Map<string, NavNode[]>();

function distSq3(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

function buildHumanoidNavigation(geometry: WorldGeometry): NavNode[] {
  if (!geometry.spawns.length || typeof geometry.trace !== 'function') return [];
  // Probe center/spawn ground to quickly detect lightweight mock arenas without BVH triangles
  const probe = geometry.spawns[0];
  const testHit = geometry.trace([probe[0], probe[1] + 2, probe[2]], [probe[0], probe[1] - 6, probe[2]]);
  if (!testHit) return [];

  let lowX = Infinity, highX = -Infinity;
  let lowY = Infinity, highY = -Infinity;
  let lowZ = Infinity, highZ = -Infinity;
  for (let i = 0; i < geometry.spawns.length; i++) {
    const s = geometry.spawns[i];
    if (s[0] < lowX) lowX = s[0];
    if (s[0] > highX) highX = s[0];
    if (s[1] < lowY) lowY = s[1];
    if (s[1] > highY) highY = s[1];
    if (s[2] < lowZ) lowZ = s[2];
    if (s[2] > highZ) highZ = s[2];
  }

  const rawStep = Number(geometry.navStep);
  const span = Math.max(highX - lowX, highZ - lowZ, 20);
  const step = Number.isFinite(rawStep) && rawStep >= 2 ? rawStep : Math.max(2.5, Math.min(4.5, span / 26));
  const minX = Math.floor((lowX - 8) / step);
  const maxX = Math.ceil((highX + 8) / step);
  const minZ = Math.floor((lowZ - 8) / step);
  const maxZ = Math.ceil((highZ + 8) / step);

  const cells = new Map<string, number[]>();
  const nodes: NavNode[] = [];

  for (let gx = minX; gx <= maxX; gx++) {
    for (let gz = minZ; gz <= maxZ; gz++) {
      let originY = highY + 3;
      const endY = lowY - 4;
      for (let layer = 0; layer < 4 && originY > endY; layer++) {
        const hit = geometry.trace([gx * step, originY, gz * step], [gx * step, endY, gz * step]);
        if (!hit) break;
        const y = originY + (endY - originY) * hit.fraction;
        originY = y - 0.15;
        if (Math.abs(hit.normal[1]) < 0.7) continue;

        const px = gx * step;
        const pz = gz * step;
        // Verify 1.8m vertical standing headroom
        if (geometry.trace([px, y + 0.2, pz], [px, y + 1.85, pz])) continue;

        const index = nodes.length;
        nodes.push({ position: [px, y, pz], edges: [] });
        const key = `${gx},${gz}`;
        const list = cells.get(key) ?? [];
        list.push(index);
        cells.set(key, list);
      }
    }
  }

  for (const [key, indices] of cells) {
    const comma = key.indexOf(',');
    const gx = Number(key.slice(0, comma));
    const gz = Number(key.slice(comma + 1));
    for (let ii = 0; ii < indices.length; ii++) {
      const i = indices[ii];
      const a = nodes[i].position;
      for (let n = 0; n < NAV_NEIGHBORS.length; n++) {
        const [dx, dz] = NAV_NEIGHBORS[n];
        const neighbors = cells.get(`${gx + dx},${gz + dz}`);
        if (!neighbors) continue;
        for (let jj = 0; jj < neighbors.length; jj++) {
          const j = neighbors[jj];
          const b = nodes[j].position;
          if (Math.abs(a[1] - b[1]) > 1.05) continue;
          const midX = (a[0] + b[0]) * 0.5;
          const midY = (a[1] + b[1]) * 0.5;
          const midZ = (a[2] + b[2]) * 0.5;
          if (geometry.rayBlocked([a[0], a[1] + 1.0, a[2]], [b[0], b[1] + 1.0, b[2]])) continue;
          // Ensure floor continuity across step
          if (!geometry.trace([midX, midY + 0.8, midZ], [midX, midY - 1.4, midZ])) continue;
          nodes[i].edges.push(j);
        }
      }
    }
  }

  return nodes;
}

export function prewarmHumanoidNavigation(geometry: WorldGeometry): NavNode[] {
  let cached = sharedHumanoidNavigation.get(geometry.name);
  if (!cached) {
    cached = buildHumanoidNavigation(geometry);
    sharedHumanoidNavigation.set(geometry.name, cached);
  }
  return cached;
}

function wrapAngleDelta(target: number, current: number): number {
  return Math.atan2(Math.sin(target - current), Math.cos(target - current));
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Tactical Humanoid Bot AI combining WarBase's Yuka FuzzyBrain, cached A* navigation,
 * cover search, target memory, damage awareness, velocity lead, and first-shot fairness.
 */
export class HumanoidBotDirector {
  private readonly brains = new Map<string, BotBrainState>();
  private readonly botNames: string[] = [];
  private readonly fuzzy = new TacticalFuzzyBrain();
  private serial = 0;

  // Reusable per-director scratch buffers (zero allocation inside step)
  private readonly eyeScratch: MutableVec3 = [0, 0, 0];
  private readonly otherEyeScratch: MutableVec3 = [0, 0, 0];
  private readonly posScratch: MutableVec3 = [0, 0, 0];
  private readonly velScratch: MutableVec3 = [0, 0, 0];
  private readonly nearestIndices = new Int32Array(8);
  private readonly nearestDistances = new Float64Array(8);
  private readonly coverIndices = new Int32Array(32);
  private readonly coverDistances = new Float64Array(32);
  private readonly moveInputScratch: HumanoidMoveInput = {
    move_x: 0,
    move_z: 0,
    yaw: 0,
    jump: false,
    sprint: false,
    crouch: false,
    ads: false,
    weapon_id: 'ak47',
  };

  constructor(private readonly geometry: WorldGeometry, private readonly targetCount = 6) {}

  syncRoster(players: Map<string, BotActor>, mode: string, now: number): { joined: BotActor[]; removed: string[] } {
    const isTeamMode = mode === 'TDM' || mode === 'CONQUEST';
    let humanCount = 0;
    for (const p of players.values()) {
      if (!p.is_bot) humanCount++;
    }
    const finalDesired =
      mode === 'CONQUEST' && humanCount === 0
        ? this.targetCount
        : mode === 'BR'
          ? Math.max(0, this.targetCount - humanCount)
          : humanCount > 0
            ? Math.max(0, Math.min(this.targetCount, this.targetCount - humanCount))
            : 0;

    const removed: string[] = [];
    while (this.botNames.length > finalDesired) {
      const name = this.botNames.pop()!;
      this.brains.delete(name);
      removed.push(name);
    }

    const joined: BotActor[] = [];
    while (this.botNames.length < finalDesired) {
      const idx = this.serial++;
      const baseName = BOT_CALLSIGNS[idx % BOT_CALLSIGNS.length];
      const username = idx < BOT_CALLSIGNS.length ? baseName : `${baseName}-${idx}`;
      const team = isTeamMode ? (idx % 2 === 0 ? 'A' : 'B') : `BR_${idx}`;
      const spawn = this.geometry.spawns[idx % this.geometry.spawns.length];
      const weaponId = idx % 3 === 0 ? 'm4' : idx % 3 === 1 ? 'ak47' : 'mp5';
      const weapon = getWeapon(weaponId)!;
      const bot: BotActor = {
        username,
        x: spawn[0],
        y: spawn[1],
        z: spawn[2],
        vx: 0,
        vy: 0,
        vz: 0,
        yaw: 0,
        pitch: 0,
        health: 100,
        armor: mode === 'BR' ? 25 : 0,
        kills: 0,
        deaths: 0,
        team,
        is_dead: false,
        is_crouching: false,
        is_bot: true,
        weapon_id: weaponId,
        ammo: weapon.magazine,
        reserve_ammo: weapon.reserveMax,
        animation: 'idle',
        animation_code: 0,
        animation_time: 0,
      };
      this.botNames.push(username);
      this.brains.set(username, {
        role: idx % 3,
        state: 'PATROL',
        patrolTarget: this.pickWaypoint(spawn[0], spawn[2]),
        path: [],
        waypoint: 0,
        repathAt: now + 3000,
        planAt: 0,
        nextFireAt: now + 800 + Math.random() * 600,
        burstUntil: 0,
        shotsInBurst: 0,
        reloadUntil: 0,
        scanNextAt: 0,
        lastTarget: '',
        lastKnown: [spawn[0], spawn[1], spawn[2]],
        targetPrevPos: [spawn[0], spawn[1], spawn[2]],
        targetVelocity: [0, 0, 0],
        visible: false,
        seenUntil: 0,
        acquiredAt: 0,
        reactAt: now + 450,
        aimSettledAt: 0,
        firstShotGrace: true,
        trackingNoise: 0,
        trackingNoiseAt: 0,
        strafeSign: idx % 2 === 0 ? 1 : -1,
        strafeFlipAt: now + 1500,
        shotId: 0,
        clipStartedAt: now,
        currentClip: 'idle',
        respawnAt: 0,
        lastProgressPos: [spawn[0], spawn[1], spawn[2]],
        lastProgressAt: now,
      });
      joined.push(bot);
    }

    if (this.botNames.length > 0) prewarmHumanoidNavigation(this.geometry);
    return { joined, removed };
  }

  markDead(username: string, now: number): void {
    const brain = this.brains.get(username);
    if (!brain) return;
    brain.respawnAt = now + 3500;
    brain.visible = false;
    brain.lastTarget = '';
    brain.seenUntil = 0;
  }

  /** Immediate threat reaction when a bot takes gunfire damage from an attacker (even from behind/flank). */
  onBotDamaged(
    username: string,
    attacker: { username: string; x: number; y: number; z: number; is_dead?: boolean } | undefined,
    now: number,
  ): void {
    const brain = this.brains.get(username);
    if (!brain) return;
    brain.aimSettledAt = Math.max(brain.aimSettledAt, now + 180);
    brain.shotsInBurst = 0;
    brain.burstUntil = Math.max(brain.burstUntil, now + 130);
    brain.planAt = Math.min(brain.planAt, now + 40);
    if (attacker && !attacker.is_dead) {
      brain.lastTarget = attacker.username;
      brain.lastKnown = [attacker.x, attacker.y, attacker.z];
      brain.seenUntil = Math.max(brain.seenUntil, now + 4200);
      brain.scanNextAt = Math.min(brain.scanNextAt, now);
      if (!brain.visible) {
        brain.reactAt = Math.min(brain.reactAt, now + 220);
      }
    }
  }

  step(
    players: Map<string, BotActor>,
    mode: string,
    zoneCenter: readonly [number, number],
    zoneRadius: number,
    dt: number,
    now: number,
    onShot: (shot: BotShotEvent) => void,
    objectives?: ReadonlyArray<{ x: number; y: number; z: number; owner: string; capturing_team: string }>,
    vehicleBlocked?: (pos: Vec3) => boolean,
  ): void {
    if (!Number.isFinite(dt) || dt <= 0 || !Number.isFinite(now)) return;
    const safeRadius = Math.max(6, zoneRadius - 4);
    const safeRadiusSq = safeRadius * safeRadius;
    const isTeamMode = mode === 'TDM' || mode === 'CONQUEST';
    const nodes = prewarmHumanoidNavigation(this.geometry);

    for (let i = 0; i < this.botNames.length; i++) {
      const name = this.botNames[i];
      const bot = players.get(name);
      const brain = this.brains.get(name);
      if (!bot || !brain) continue;

      if (bot.is_dead) {
        if (mode !== 'BR' && brain.respawnAt > 0 && now >= brain.respawnAt) {
          this.respawnBot(bot, brain, now);
        }
        continue;
      }

      const eye = this.eyeScratch;
      eye[0] = bot.x;
      eye[1] = bot.y + (bot.is_crouching ? 0.96 : 1.55);
      eye[2] = bot.z;

      // 1. Perception (FOV + close sense + threat memory)
      const wasVisible = brain.visible;
      const target = this.selectVisibleTarget(bot, brain, players, isTeamMode, eye, dt, now);
      if (wasVisible && !target && now <= brain.seenUntil) {
        brain.planAt = Math.min(brain.planAt, now + 80);
      }

      // 2. Magazine & opportunistic reload behind cover
      const weapon = getWeapon(bot.weapon_id) ?? getWeapon('ak47')!;
      if (brain.reloadUntil > 0 && now >= brain.reloadUntil) {
        brain.reloadUntil = 0;
        bot.ammo = weapon.magazine;
        brain.shotsInBurst = 0;
      } else if (brain.reloadUntil === 0 && (bot.ammo <= 0 || (!target && bot.ammo < weapon.magazine * 0.45))) {
        brain.reloadUntil = now + weapon.reloadMs;
      }
      const isReloading = brain.reloadUntil > 0 && now < brain.reloadUntil;

      if (now >= brain.strafeFlipAt) {
        brain.strafeSign *= -1;
        brain.strafeFlipAt = now + 1100 + Math.random() * 1300;
      }

      const zDx = bot.x - zoneCenter[0];
      const zDz = bot.z - zoneCenter[1];
      const outsideSafeZone = mode === 'BR' && zDx * zDx + zDz * zDz > safeRadiusSq;

      // 3. Tactical Brain + Route Planning
      if (now >= brain.planAt) {
        this.planTactics(bot, brain, mode, nodes, zoneCenter, outsideSafeZone, target, isReloading, now, objectives, vehicleBlocked);
      }

      // 4. Locomotion, Crouch-Cover, Aim & Combat Fire
      let moveX = 0;
      let moveZ = 0;
      let sprint = false;
      let crouch = false;
      let firing = false;

      if (outsideSafeZone) {
        const goal = this.nextGoal(bot, brain, nodes, zoneCenter[0], bot.y, zoneCenter[1]);
        this.turnAim(bot, brain, goal[0] - bot.x, 0, goal[2] - bot.z, dt, 9.0, now);
        moveZ = 1;
        sprint = true;
      } else if (brain.state === 'TAKE_COVER') {
        const goalPos = this.nextGoal(bot, brain, nodes, brain.patrolTarget[0], brain.patrolTarget[1], brain.patrolTarget[2]);
        const gdx = goalPos[0] - bot.x;
        const gdz = goalPos[2] - bot.z;
        const fdx = brain.patrolTarget[0] - bot.x;
        const fdz = brain.patrolTarget[2] - bot.z;
        const finalDistSq = fdx * fdx + fdz * fdz;
        const blockedNow = this.geometry.rayBlocked(eye, [brain.lastKnown[0], brain.lastKnown[1] + 1.4, brain.lastKnown[2]]);
        const atCover = finalDistSq < (blockedNow ? 1.85 * 1.85 : 0.75 * 0.75);
        if (!atCover) {
          this.turnAim(bot, brain, gdx, 0, gdz, dt, 8.5, now);
          moveZ = 1;
          sprint = true;
        } else {
          // Crouch behind cover while reloading/healing; still suppress if healthy enough & enemy peeks closely
          crouch = true;
          if (target) {
            const dx = target.x - bot.x;
            const dy = target.y + (target.is_crouching ? 0.96 : 1.45) - eye[1];
            const dz = target.z - bot.z;
            this.turnAim(bot, brain, dx, dy, dz, dt, 7.5, now);
            if (!isReloading) {
              firing = this.tryFireAt(bot, brain, target, eye, dt, now, onShot);
            }
          }
        }
      } else if (target) {
        const leadDist = Math.hypot(target.x - bot.x, target.z - bot.z);
        const leadTime = Math.min(leadDist / (weapon.muzzleVelocity || 165), 0.18) * (1 + brain.trackingNoise);
        const aimX = target.x + brain.targetVelocity[0] * leadTime;
        const aimY = target.y + (target.is_crouching ? 0.96 : 1.45) + brain.targetVelocity[1] * leadTime * 0.4;
        const aimZ = target.z + brain.targetVelocity[2] * leadTime;

        const dx = aimX - bot.x;
        const dy = aimY - eye[1];
        const dz = aimZ - bot.z;
        const targetDist = Math.hypot(dx, dy, dz);

        if (brain.lastTarget !== target.username) {
          brain.lastTarget = target.username;
          brain.acquiredAt = now;
          brain.shotsInBurst = 0;
          brain.firstShotGrace = true;
          brain.nextFireAt = Math.max(brain.nextFireAt, now + 450 + Math.random() * 350);
          brain.reactAt = Math.max(brain.reactAt, now + 260 + Math.random() * 180);
        }

        const aligned = this.turnAim(bot, brain, dx, dy, dz, dt, 7.8, now);
        const preferred = bot.weapon_id === 'mp5' ? 7 : bot.weapon_id === 'ak47' ? 13 : 15;
        if (brain.state === 'FLANK') {
          moveZ = targetDist > preferred * 0.8 ? 0.90 : 0.35;
          moveX = (brain.role === 2 ? 1 : -1) * 0.92;
          sprint = targetDist > 22;
        } else {
          if (targetDist > preferred + 3) moveZ = 0.85;
          else if (targetDist < Math.max(4.5, preferred - 5.5)) moveZ = -0.60;
          moveX = brain.strafeSign * 0.72;
          crouch = brain.role === 2 && Math.abs(moveZ) < 0.2 && targetDist > 12;
        }

        if (!isReloading && aligned && now >= brain.reactAt) {
          firing = this.tryFireAt(bot, brain, target, eye, dt, now, onShot);
        }
      } else {
        // PATROL or SEARCH (hunting last known enemy pos or advancing on Conquest objective)
        const goalPos = this.nextGoal(bot, brain, nodes, brain.patrolTarget[0], brain.patrolTarget[1], brain.patrolTarget[2]);
        const gx = goalPos[0] - bot.x;
        const gz = goalPos[2] - bot.z;
        const gDistSq = gx * gx + gz * gz;
        if (gDistSq > 0.25) {
          this.turnAim(bot, brain, gx, 0, gz, dt, 6.8, now);
          moveZ = 1;
          sprint = brain.state === 'SEARCH' || gDistSq > 22 * 22;
        }
      }

      // Teammate separation so squads spread naturally through doors & objectives
      const worldMove = this.applySeparation(bot, players, moveX, moveZ);
      bot.is_crouching = crouch;
      const prevX = bot.x;
      const prevZ = bot.z;
      this.posScratch[0] = bot.x;
      this.posScratch[1] = bot.y;
      this.posScratch[2] = bot.z;
      this.velScratch[0] = bot.vx;
      this.velScratch[1] = bot.vy;
      this.velScratch[2] = bot.vz;
      this.moveInputScratch.move_x = worldMove.moveX;
      this.moveInputScratch.move_z = worldMove.moveZ;
      this.moveInputScratch.yaw = bot.yaw;
      this.moveInputScratch.sprint = sprint && !crouch;
      this.moveInputScratch.crouch = crouch;
      this.moveInputScratch.ads = Boolean(target) && !sprint;
      this.moveInputScratch.weapon_id = bot.weapon_id;

      const next = stepHumanoidMovement(
        this.geometry,
        this.posScratch,
        this.velScratch,
        bot.is_crouching,
        this.moveInputScratch,
        dt,
      );
      bot.x = next.position[0];
      bot.y = next.position[1];
      bot.z = next.position[2];
      bot.vx = next.velocity[0];
      bot.vy = next.velocity[1];
      bot.vz = next.velocity[2];

      const mdx = bot.x - prevX;
      const mdz = bot.z - prevZ;
      const moved = mdx * mdx + mdz * mdz > 0.015 * 0.015;
      const progDx = bot.x - brain.lastProgressPos[0];
      const progDz = bot.z - brain.lastProgressPos[2];
      if (crouch || progDx * progDx + progDz * progDz > 0.65 * 0.65) {
        brain.lastProgressPos[0] = bot.x;
        brain.lastProgressPos[1] = bot.y;
        brain.lastProgressPos[2] = bot.z;
        brain.lastProgressAt = now;
      } else if (!target && now - brain.lastProgressAt > 1400) {
        // Unstick immediately with fresh flank/patrol waypoint & flip strafe
        brain.strafeSign *= -1;
        brain.strafeFlipAt = now + 900;
        brain.patrolTarget = this.pickWaypoint(bot.x, bot.z);
        brain.path = [];
        brain.planAt = now + 100;
        brain.lastProgressAt = now;
      }

      const clip = firing
        ? (moved ? 'firing_walk' : 'firing')
        : crouch && !moved
          ? 'crouch'
          : sprint && moved
            ? 'sprint'
            : moved && Math.abs(worldMove.moveX) > Math.abs(worldMove.moveZ) * 0.72
              ? (worldMove.moveX < 0 ? 'strafe_left' : 'strafe_right')
              : moved && worldMove.moveZ < -0.25
                ? 'walk_back'
                : moved
                  ? 'run'
                  : 'idle';

      if (brain.currentClip !== clip) {
        brain.currentClip = clip;
        brain.clipStartedAt = now;
      }
      bot.animation = clip;
      bot.animation_code = CLIP_TO_CODE[clip] ?? 0;
      bot.animation_time = clip === 'idle' ? 0 : (now - brain.clipStartedAt) / 1000;
    }
  }

  private turnAim(
    bot: BotActor,
    brain: BotBrainState,
    dx: number,
    dy: number,
    dz: number,
    dt: number,
    turnRateRadPerSec: number,
    now: number,
  ): boolean {
    const horiz = Math.hypot(dx, dz);
    if (horiz < 0.001 && Math.abs(dy) < 0.001) return true;
    const desiredYaw = Math.atan2(dx, dz);
    const desiredPitch = clamp(Math.atan2(dy, Math.max(0.05, horiz)), -1.2, 1.2);
    const maxStep = turnRateRadPerSec * Math.max(0.01, dt);

    const yawErr = wrapAngleDelta(desiredYaw, bot.yaw);
    if (Math.abs(yawErr) > 0.55) {
      brain.aimSettledAt = Math.max(brain.aimSettledAt, now + 160);
    }
    bot.yaw += clamp(yawErr, -maxStep, maxStep);
    const pitchErr = desiredPitch - bot.pitch;
    bot.pitch += clamp(pitchErr, -maxStep, maxStep);

    return Math.abs(wrapAngleDelta(desiredYaw, bot.yaw)) < 0.22 && Math.abs(desiredPitch - bot.pitch) < 0.18;
  }

  private tryFireAt(
    bot: BotActor,
    brain: BotBrainState,
    target: BotActor,
    eye: Vec3,
    _dt: number,
    now: number,
    onShot: (shot: BotShotEvent) => void,
  ): boolean {
    if (now < brain.nextFireAt || now < brain.burstUntil || bot.ammo <= 0) return false;
    const weapon = getWeapon(bot.weapon_id) ?? getWeapon('ak47')!;
    const dx = target.x - eye[0];
    const dy = target.y + (target.is_crouching ? 0.96 : 1.45) - eye[1];
    const dz = target.z - eye[2];
    const targetDist = Math.hypot(dx, dy, dz) || 1;

    // Weapon-specific ballistic spread + movement/settling/burst bloom + fair first-shot grace
    let spread = weapon.id === 'm4' ? 0.048 : weapon.id === 'ak47' ? 0.058 : 0.072;
    const targetSpeed = Math.hypot(target.vx, target.vz);
    if (targetSpeed > 1.5) spread += Math.min(targetSpeed * 0.0045, 0.03);
    if (Math.hypot(bot.vx, bot.vz) > 1.5) spread *= 1.25;
    if (now < brain.aimSettledAt) spread *= 1.35;
    spread += brain.shotsInBurst * 0.008;

    let firstShotOffset = 0;
    if (brain.firstShotGrace) {
      brain.firstShotGrace = false;
      firstShotOffset = 0.045;
    }

    const totalSpread = spread + firstShotOffset;
    const dirX = dx / targetDist + (Math.random() - 0.5) * totalSpread;
    const dirY = dy / targetDist + (Math.random() - 0.5) * totalSpread + brain.shotsInBurst * 0.006;
    const dirZ = dz / targetDist + (Math.random() - 0.5) * totalSpread;
    const invNorm = 1 / (Math.hypot(dirX, dirY, dirZ) || 1);
    const range = weapon.range;

    bot.ammo--;
    brain.shotId++;
    brain.shotsInBurst++;
    onShot({
      shooter: bot.username,
      target: target.username,
      weapon: bot.weapon_id,
      origin: [eye[0], eye[1], eye[2]],
      endpoint: [
        eye[0] + dirX * invNorm * range,
        eye[1] + dirY * invNorm * range,
        eye[2] + dirZ * invNorm * range,
      ],
      shotId: brain.shotId,
    });

    const maxBurst = weapon.id === 'mp5' ? 4 : 3;
    const rangePenalty = targetDist > 26 ? 1 : 0;
    if (brain.shotsInBurst >= Math.max(1, maxBurst - rangePenalty)) {
      brain.shotsInBurst = 0;
      brain.burstUntil = now + 420 + Math.random() * 340;
    } else {
      brain.nextFireAt = now + Math.max(115, (60000 / weapon.rpm) * 1.28 + Math.random() * 65);
    }
    return true;
  }

  private planTactics(
    bot: BotActor,
    brain: BotBrainState,
    mode: string,
    nodes: readonly NavNode[],
    zoneCenter: readonly [number, number],
    outsideSafeZone: boolean,
    target: BotActor | undefined,
    isReloading: boolean,
    now: number,
    objectives?: ReadonlyArray<{ x: number; y: number; z: number; owner: string; capturing_team: string }>,
    vehicleBlocked?: (pos: Vec3) => boolean,
  ): void {
    brain.planAt = now + 550 + Math.floor(Math.random() * 250);

    if (outsideSafeZone) {
      brain.state = 'PATROL';
      brain.patrolTarget = [zoneCenter[0], bot.y, zoneCenter[1]];
      this.computeRoute(bot, brain, nodes, brain.patrolTarget, vehicleBlocked);
      return;
    }

    const weapon = getWeapon(bot.weapon_id) ?? getWeapon('ak47')!;
    const ammoRatio = isReloading ? 0 : bot.ammo / Math.max(1, weapon.magazine);
    const threatDist = Math.hypot(bot.x - brain.lastKnown[0], bot.z - brain.lastKnown[2]);
    const fuzzy = this.fuzzy.evaluate(bot.health, threatDist, ammoRatio, 100);
    const enemyRemembered = !target && brain.lastTarget.length > 0 && now <= brain.seenUntil;

    if (target || enemyRemembered) {
      if (isReloading || fuzzy.cover > 56 || bot.health < 36) {
        brain.state = 'TAKE_COVER';
        const threatEye: Vec3 = [brain.lastKnown[0], brain.lastKnown[1] + 1.4, brain.lastKnown[2]];
        let cover = brain.coverPoint;
        if (
          !cover
          || !this.geometry.rayBlocked(threatEye, [cover[0], cover[1] + 1.1, cover[2]])
          || distSq3([bot.x, bot.y, bot.z], cover) > 22 * 22
        ) {
          cover = this.findTacticalCover([bot.x, bot.y + 1.4, bot.z], threatEye, nodes);
        }
        if (cover) {
          brain.coverPoint = cover;
          brain.patrolTarget = cover;
        } else {
          brain.coverPoint = undefined;
          const awayX = bot.x - brain.lastKnown[0];
          const awayZ = bot.z - brain.lastKnown[2];
          const len = Math.max(1, Math.hypot(awayX, awayZ));
          brain.patrolTarget = [bot.x + (awayX / len) * 9, bot.y, bot.z + (awayZ / len) * 9];
        }
        this.computeRoute(bot, brain, nodes, brain.patrolTarget, vehicleBlocked);
        return;
      }
      brain.coverPoint = undefined;
      if (target) {
        brain.state = brain.role === 1 && threatDist > 11 ? 'FLANK' : 'ATTACK';
        return;
      }
      // Enemy recently broke LOS -> search / hunt to lastKnown
      brain.state = 'SEARCH';
      brain.patrolTarget = [brain.lastKnown[0], brain.lastKnown[1], brain.lastKnown[2]];
      this.computeRoute(bot, brain, nodes, brain.patrolTarget, vehicleBlocked);
      return;
    }

    brain.coverPoint = undefined;
    brain.state = 'PATROL';
    const px = brain.patrolTarget[0] - bot.x;
    const pz = brain.patrolTarget[2] - bot.z;
    if (brain.path.length === 0 || px * px + pz * pz < 4.5 * 4.5 || now >= brain.repathAt) {
      brain.patrolTarget = objectives && objectives.length > 0 && mode === 'CONQUEST'
        ? this.pickObjectiveWaypoint(bot.team, brain.role, objectives, bot.x, bot.z)
        : this.pickWaypoint(bot.x, bot.z);
      brain.repathAt = now + 4000 + Math.random() * 2500;
      this.computeRoute(bot, brain, nodes, brain.patrolTarget, vehicleBlocked);
    }
  }

  private computeRoute(bot: BotActor, brain: BotBrainState, nodes: readonly NavNode[], goal: Vec3, vehicleBlocked?: (pos: Vec3) => boolean): void {
    if (nodes.length === 0) {
      brain.path = [];
      brain.waypoint = 0;
      return;
    }
    const start = this.nearestNode(nodes, [bot.x, bot.y, bot.z]);
    const end = this.nearestNode(nodes, goal);
    if (start < 0 || end < 0 || start === end) {
      brain.path = [];
      brain.waypoint = 0;
      return;
    }
    brain.path = this.findAStarPath(nodes, start, end, vehicleBlocked);
    brain.waypoint = Math.min(1, brain.path.length);
  }

  private nextGoal(bot: BotActor, brain: BotBrainState, nodes: readonly NavNode[], fx: number, fy: number, fz: number): Vec3 {
    while (brain.waypoint < brain.path.length) {
      const idx = brain.path[brain.waypoint];
      const node = nodes[idx];
      if (!node) break;
      const dx = node.position[0] - bot.x;
      const dz = node.position[2] - bot.z;
      if (dx * dx + dz * dz < 1.8 * 1.8) {
        brain.waypoint++;
        continue;
      }
      return node.position;
    }
    return [fx, fy, fz];
  }

  private nearestNode(nodes: readonly NavNode[], point: Vec3): number {
    let count = 0;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i].position;
      if (Math.abs(point[1] - n[1]) > 7) continue;
      const dSq = distSq3(point, n);
      if (dSq < 120) {
        count = insertNearestCandidate(this.nearestIndices, this.nearestDistances, count, 8, i, dSq);
      }
    }
    for (let i = 0; i < count; i++) {
      const idx = this.nearestIndices[i];
      if (!this.geometry.rayBlocked([point[0], point[1] + 1.0, point[2]], [nodes[idx].position[0], nodes[idx].position[1] + 1.0, nodes[idx].position[2]])) {
        return idx;
      }
    }
    return count > 0 ? this.nearestIndices[0] : -1;
  }

  private findAStarPath(nodes: readonly NavNode[], start: number, goal: number, vehicleBlocked?: (pos: Vec3) => boolean): number[] {
    const frontier = new MinHeap();
    const cost = new Map<number, number>([[start, 0]]);
    const prev = new Map<number, number>([[start, -1]]);
    frontier.push({ node: start, score: 0 });
    const goalPos = nodes[goal].position;

    for (let expanded = 0; frontier.size > 0 && expanded < 2400; expanded++) {
      const current = frontier.pop()!.node;
      if (current === goal) {
        const result: number[] = [];
        for (let at = current; at !== -1; at = prev.get(at) ?? -1) result.push(at);
        return result.reverse();
      }
      const curPos = nodes[current].position;
      const edges = nodes[current].edges;
      for (let i = 0; i < edges.length; i++) {
        const next = edges[i];
        const nextPos = nodes[next].position;
        if (next !== goal && vehicleBlocked?.(nextPos)) continue;
        const candidate = cost.get(current)! + Math.sqrt(distSq3(curPos, nextPos));
        if (candidate < (cost.get(next) ?? Infinity)) {
          cost.set(next, candidate);
          prev.set(next, current);
          frontier.push({ node: next, score: candidate + Math.sqrt(distSq3(nextPos, goalPos)) });
        }
      }
    }
    return [];
  }

  private findTacticalCover(botEye: Vec3, threatEye: Vec3, nodes: readonly NavNode[]): Vec3 | undefined {
    if (nodes.length === 0) return undefined;
    const awayX = botEye[0] - threatEye[0];
    const awayZ = botEye[2] - threatEye[2];
    const threatDist = Math.max(1, Math.hypot(awayX, awayZ));
    const minAwayDot = -threatDist * 2.5;
    let count = 0;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i].position;
      if (Math.abs(n[1] - (botEye[1] - 1.4)) > 4.5) continue;
      if ((n[0] - botEye[0]) * awayX + (n[2] - botEye[2]) * awayZ < minAwayDot) continue;
      const dSq = distSq3(botEye, n);
      if (dSq >= 5 && dSq <= 324) {
        count = insertNearestCandidate(this.coverIndices, this.coverDistances, count, 32, i, dSq);
      }
    }
    let best: Vec3 | undefined;
    let bestScore = Infinity;
    const currentThreatDist = Math.sqrt(distSq3(botEye, threatEye));

    for (let i = 0; i < count; i++) {
      const candidate = nodes[this.coverIndices[i]].position;
      const candidateEye: Vec3 = [candidate[0], candidate[1] + 1.1, candidate[2]];
      if (this.geometry.rayBlocked(threatEye, candidateEye)) {
        const distFromThreat = Math.sqrt(distSq3(candidate, threatEye));
        const retreatBonus = distFromThreat >= currentThreatDist ? -2.5 : 5;
        const score = Math.sqrt(this.coverDistances[i]) + retreatBonus;
        if (score < bestScore) {
          bestScore = score;
          best = candidate;
        }
      }
    }
    return best;
  }

  private applySeparation(
    bot: BotActor,
    players: Map<string, BotActor>,
    localMoveX: number,
    localMoveZ: number,
  ): { moveX: number; moveZ: number } {
    let sepWorldX = 0;
    let sepWorldZ = 0;
    for (const other of players.values()) {
      if (other.username === bot.username || other.is_dead || !other.is_bot) continue;
      const dx = bot.x - other.x;
      const dz = bot.z - other.z;
      const dSq = dx * dx + dz * dz;
      if (dSq > 0.001 && dSq < 10.24) {
        const d = Math.sqrt(dSq);
        const weight = (3.2 - d) / 3.2;
        sepWorldX += (dx / d) * weight;
        sepWorldZ += (dz / d) * weight;
      }
    }
    if (sepWorldX === 0 && sepWorldZ === 0) return { moveX: localMoveX, moveZ: localMoveZ };

    // Convert world separation vector into bot-local (moveX right, moveZ forward)
    const sinY = Math.sin(bot.yaw);
    const cosY = Math.cos(bot.yaw);
    const localSepX = cosY * sepWorldX - sinY * sepWorldZ;
    const localSepZ = sinY * sepWorldX + cosY * sepWorldZ;
    const mx = localMoveX + localSepX * 0.65;
    const mz = localMoveZ + localSepZ * 0.65;
    const mag = Math.hypot(mx, mz);
    return mag > 1 ? { moveX: mx / mag, moveZ: mz / mag } : { moveX: mx, moveZ: mz };
  }

  private selectVisibleTarget(
    bot: BotActor,
    brain: BotBrainState,
    players: Map<string, BotActor>,
    isTeamMode: boolean,
    eye: readonly [number, number, number],
    dt: number,
    now: number,
  ): BotActor | undefined {
    const otherEye = this.otherEyeScratch;
    if (now >= brain.trackingNoiseAt) {
      brain.trackingNoise = (Math.random() - 0.5) * 0.30;
      brain.trackingNoiseAt = now + 350 + Math.random() * 250;
    }

    const fwdX = Math.sin(bot.yaw);
    const fwdZ = Math.cos(bot.yaw);

    // Fast cached target path between 120ms scans
    if (now < brain.scanNextAt) {
      if (!brain.lastTarget) {
        brain.visible = false;
        return undefined;
      }
      const cached = players.get(brain.lastTarget);
      if (cached && !cached.is_dead && !cached.driving_vehicle && !(isTeamMode && cached.team === bot.team)) {
        const dx = cached.x - bot.x;
        const dy = cached.y - bot.y;
        const dz = cached.z - bot.z;
        if (dx * dx + dy * dy + dz * dz <= MAX_VISION_RANGE_SQ) {
          otherEye[0] = cached.x;
          otherEye[1] = cached.y + (cached.is_crouching ? 0.96 : 1.5);
          otherEye[2] = cached.z;
          if (!this.geometry.rayBlocked(eye, otherEye)) {
            this.recordObservation(brain, cached, dt, now);
            return cached;
          }
        }
      }
    }

    brain.scanNextAt = now + LOS_SCAN_INTERVAL_MS;
    let target: BotActor | undefined;
    let bestScore = Infinity;

    for (const other of players.values()) {
      if (other.username === bot.username || other.is_dead || other.driving_vehicle) continue;
      if (isTeamMode && other.team === bot.team) continue;
      const dx = other.x - bot.x;
      const dy = other.y - bot.y;
      const dz = other.z - bot.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > MAX_VISION_RANGE_SQ) continue;

      // FOV cone check (125 deg forward cone; close 13m perimeter; sticky tracking for current target)
      const isSticky = other.username === brain.lastTarget;
      const forwardDot = dx * fwdX + dz * fwdZ;
      const inView = isSticky || distSq <= PROXIMITY_SENSE_SQ || (forwardDot > 0 && forwardDot * forwardDot >= distSq * 0.20);
      if (!inView) continue;

      const score = distSq * (isSticky ? 0.65 : 1.0);
      if (score >= bestScore) continue;

      otherEye[0] = other.x;
      otherEye[1] = other.y + (other.is_crouching ? 0.96 : 1.5);
      otherEye[2] = other.z;
      if (!this.geometry.rayBlocked(eye, otherEye)) {
        bestScore = score;
        target = other;
      }
    }

    if (target) {
      if (brain.lastTarget !== target.username) {
        brain.reactAt = Math.max(brain.reactAt, now + 260);
        brain.firstShotGrace = true;
      } else if (!brain.visible) {
        brain.reactAt = Math.max(brain.reactAt, now + 150);
      }
      this.recordObservation(brain, target, dt, now);
    } else {
      brain.visible = false;
    }
    return target;
  }

  private recordObservation(brain: BotBrainState, target: BotActor, dt: number, now: number): void {
    const sameTarget = brain.lastTarget === target.username;
    const invDt = sameTarget && dt > 0.005 ? 1 / dt : 0;
    const estVx = Math.abs(target.vx) > 0.05 ? target.vx : (sameTarget ? clamp((target.x - brain.targetPrevPos[0]) * invDt, -11, 11) : 0);
    const estVz = Math.abs(target.vz) > 0.05 ? target.vz : (sameTarget ? clamp((target.z - brain.targetPrevPos[2]) * invDt, -11, 11) : 0);
    brain.lastTarget = target.username;
    brain.targetPrevPos[0] = target.x;
    brain.targetPrevPos[1] = target.y;
    brain.targetPrevPos[2] = target.z;
    brain.targetVelocity[0] = estVx;
    brain.targetVelocity[1] = target.vy;
    brain.targetVelocity[2] = estVz;
    brain.lastKnown[0] = target.x;
    brain.lastKnown[1] = target.y;
    brain.lastKnown[2] = target.z;
    brain.visible = true;
    brain.seenUntil = now + 3500;
  }

  private respawnBot(bot: BotActor, brain: BotBrainState, now: number): void {
    const spawn = this.geometry.spawns[Math.floor(Math.random() * this.geometry.spawns.length)];
    const weapon = getWeapon(bot.weapon_id) ?? getWeapon('ak47')!;
    bot.x = spawn[0];
    bot.y = spawn[1];
    bot.z = spawn[2];
    bot.vx = 0;
    bot.vy = 0;
    bot.vz = 0;
    bot.health = 100;
    bot.is_dead = false;
    bot.is_crouching = false;
    bot.ammo = weapon.magazine;
    bot.animation = 'idle';
    bot.animation_code = 0;
    brain.respawnAt = 0;
    brain.reloadUntil = 0;
    brain.visible = false;
    brain.lastTarget = '';
    brain.seenUntil = 0;
    brain.path = [];
    brain.firstShotGrace = true;
    brain.state = 'PATROL';
    brain.lastProgressPos = [spawn[0], spawn[1], spawn[2]];
    brain.lastProgressAt = now;
  }

  private pickObjectiveWaypoint(
    team: string,
    role: number,
    objectives: ReadonlyArray<{ x: number; y: number; z: number; owner: string; capturing_team: string }>,
    nearX: number,
    nearZ: number,
  ): Vec3 {
    const priority: Array<{ x: number; y: number; z: number }> = [];
    for (let i = 0; i < objectives.length; i++) {
      if (objectives[i].owner !== team) priority.push(objectives[i]);
    }
    const pool = priority.length > 0 ? priority : objectives;
    const obj = pool[Math.floor(Math.random() * pool.length)];
    const angle = role * 2.1 + (Math.random() - 0.5) * 0.8;
    const radius = 2.8;
    const gx = obj.x + Math.cos(angle) * radius;
    const gz = obj.z + Math.sin(angle) * radius;
    const dx = obj.x - nearX;
    const dz = obj.z - nearZ;
    if (dx * dx + dz * dz > 9) return [gx, obj.y, gz];
    return this.pickWaypoint(nearX, nearZ);
  }

  private pickWaypoint(nearX: number, nearZ: number): Vec3 {
    const spawns = this.geometry.spawns;
    const candidate = spawns[Math.floor(Math.random() * spawns.length)];
    const dx = candidate[0] - nearX;
    const dz = candidate[2] - nearZ;
    if (dx * dx + dz * dz > 16) return candidate;
    return spawns[(Math.floor(Math.random() * spawns.length) + 1) % spawns.length];
  }
}
