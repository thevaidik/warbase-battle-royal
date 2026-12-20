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

interface BotBrainState {
  patrolTarget: Vec3;
  repathAt: number;
  nextFireAt: number;
  scanNextAt: number;
  burstLeft: number;
  lastTarget: string;
  acquiredAt: number;
  strafeSign: number;
  strafeFlipAt: number;
  shotId: number;
  clipStartedAt: number;
  currentClip: string;
  respawnAt: number;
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
const LOS_SCAN_INTERVAL_MS = 120;

const CLIP_TO_CODE: Record<string, number> = {
  idle: 0,
  run: 1,
  sprint: 2,
  firing: 3,
  firing_walk: 4,
  strafe_left: 6,
  strafe_right: 7,
  walk_back: 8,
};

export class HumanoidBotDirector {
  private readonly brains = new Map<string, BotBrainState>();
  private readonly botNames: string[] = [];
  private serial = 0;

  // Reusable per-director scratch buffers (zero heap allocation inside step loop)
  private readonly eyeScratch: [number, number, number] = [0, 0, 0];
  private readonly otherEyeScratch: [number, number, number] = [0, 0, 0];
  private readonly posScratch: [number, number, number] = [0, 0, 0];
  private readonly velScratch: [number, number, number] = [0, 0, 0];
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
        patrolTarget: this.pickWaypoint(spawn[0], spawn[2]),
        repathAt: now + 3000,
        nextFireAt: now + 1200 + Math.random() * 800,
        scanNextAt: 0,
        burstLeft: 3,
        lastTarget: '',
        acquiredAt: 0,
        strafeSign: idx % 2 === 0 ? 1 : -1,
        strafeFlipAt: now + 1500,
        shotId: 0,
        clipStartedAt: now,
        currentClip: 'idle',
        respawnAt: 0,
      });
      joined.push(bot);
    }

    return { joined, removed };
  }

  markDead(username: string, now: number): void {
    const brain = this.brains.get(username);
    if (brain) brain.respawnAt = now + 3500;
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
  ): void {
    const safeRadius = Math.max(6, zoneRadius - 4);
    const safeRadiusSq = safeRadius * safeRadius;
    const isTeamMode = mode === 'TDM' || mode === 'CONQUEST';

    for (let i = 0; i < this.botNames.length; i++) {
      const name = this.botNames[i];
      const bot = players.get(name);
      const brain = this.brains.get(name);
      if (!bot || !brain) continue;

      if (bot.is_dead) {
        if (mode !== 'BR' && brain.respawnAt > 0 && now >= brain.respawnAt) {
          const spawn = this.geometry.spawns[Math.floor(Math.random() * this.geometry.spawns.length)];
          bot.x = spawn[0];
          bot.y = spawn[1];
          bot.z = spawn[2];
          bot.vx = 0;
          bot.vy = 0;
          bot.vz = 0;
          bot.health = 100;
          bot.is_dead = false;
          bot.animation = 'idle';
          bot.animation_code = 0;
          brain.respawnAt = 0;
        }
        continue;
      }

      const eye = this.eyeScratch;
      eye[0] = bot.x;
      eye[1] = bot.y + 1.55;
      eye[2] = bot.z;

      const target = this.selectVisibleTarget(bot, brain, players, isTeamMode, eye, now);
      const zDx = bot.x - zoneCenter[0];
      const zDz = bot.z - zoneCenter[1];
      const outsideSafeZone = mode === 'BR' && zDx * zDx + zDz * zDz > safeRadiusSq;

      if (now >= brain.strafeFlipAt) {
        brain.strafeSign *= -1;
        brain.strafeFlipAt = now + 1200 + Math.random() * 1400;
      }

      let moveX = 0;
      let moveZ = 0;
      let sprint = false;
      let firing = false;

      if (outsideSafeZone) {
        bot.yaw = Math.atan2(zoneCenter[0] - bot.x, zoneCenter[1] - bot.z);
        bot.pitch = 0;
        moveZ = 1;
        sprint = true;
      } else if (target) {
        const dx = target.x - bot.x;
        const dy = target.y + (target.is_crouching ? 0.95 : 1.45) - eye[1];
        const dz = target.z - bot.z;
        const horizDist = Math.hypot(dx, dz);
        const targetDist = Math.hypot(horizDist, dy);

        if (brain.lastTarget !== target.username) {
          brain.lastTarget = target.username;
          brain.acquiredAt = now;
          brain.burstLeft = 2 + Math.floor(Math.random() * 3);
          brain.nextFireAt = Math.max(brain.nextFireAt, now + 650 + Math.random() * 450);
        }

        bot.yaw = Math.atan2(dx, dz);
        bot.pitch = Math.atan2(dy, horizDist);
        if (targetDist > 16) moveZ = 0.85;
        else if (targetDist < 7) moveZ = -0.6;
        moveX = brain.strafeSign * 0.7;

        if (now >= brain.nextFireAt && now - brain.acquiredAt >= 600) {
          const weapon = getWeapon(bot.weapon_id) ?? getWeapon('ak47')!;
          if (bot.ammo <= 0) {
            bot.ammo = weapon.magazine;
            brain.burstLeft = 3;
            brain.nextFireAt = now + weapon.reloadMs;
          } else {
            bot.ammo--;
            firing = true;
            brain.shotId++;
            const spread = 0.088;
            const dirLen = targetDist || 1;
            const dirX = dx / dirLen + (Math.random() - 0.5) * spread;
            const dirY = dy / dirLen + (Math.random() - 0.5) * spread;
            const dirZ = dz / dirLen + (Math.random() - 0.5) * spread;
            const invNorm = 1 / (Math.hypot(dirX, dirY, dirZ) || 1);
            const range = weapon.range;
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
            brain.burstLeft--;
            if (brain.burstLeft <= 0) {
              brain.burstLeft = 2 + Math.floor(Math.random() * 3);
              brain.nextFireAt = now + 700 + Math.random() * 550;
            } else {
              brain.nextFireAt = now + Math.max(150, (60000 / weapon.rpm) * 1.45 + Math.random() * 90);
            }
          }
        }
      } else {
        brain.lastTarget = '';
        const px = brain.patrolTarget[0] - bot.x;
        const pz = brain.patrolTarget[2] - bot.z;
        if (px * px + pz * pz < 4.84 || now >= brain.repathAt) {
          brain.patrolTarget = objectives && objectives.length > 0 && mode === 'CONQUEST'
            ? this.pickObjectiveWaypoint(bot.team, objectives, bot.x, bot.z)
            : this.pickWaypoint(bot.x, bot.z);
          brain.repathAt = now + 4000 + Math.random() * 3000;
        }
        bot.yaw = Math.atan2(brain.patrolTarget[0] - bot.x, brain.patrolTarget[2] - bot.z);
        bot.pitch = 0;
        moveZ = 1;
      }

      const prevX = bot.x;
      const prevZ = bot.z;
      this.posScratch[0] = bot.x;
      this.posScratch[1] = bot.y;
      this.posScratch[2] = bot.z;
      this.velScratch[0] = bot.vx;
      this.velScratch[1] = bot.vy;
      this.velScratch[2] = bot.vz;
      this.moveInputScratch.move_x = moveX;
      this.moveInputScratch.move_z = moveZ;
      this.moveInputScratch.yaw = bot.yaw;
      this.moveInputScratch.sprint = sprint;
      this.moveInputScratch.ads = Boolean(target);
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
      if (!moved) {
        brain.strafeSign *= -1;
        brain.strafeFlipAt = now + 900;
        if (!target && now > brain.repathAt - 2500) {
          brain.patrolTarget = this.pickWaypoint(bot.x, bot.z);
          brain.repathAt = now + 3500;
        }
      }

      const clip = firing
        ? (moved ? 'firing_walk' : 'firing')
        : sprint
          ? 'sprint'
          : moved && Math.abs(moveX) > Math.abs(moveZ) * 0.72
            ? (moveX < 0 ? 'strafe_left' : 'strafe_right')
            : moved && moveZ < -0.25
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

  private selectVisibleTarget(
    bot: BotActor,
    brain: BotBrainState,
    players: Map<string, BotActor>,
    isTeamMode: boolean,
    eye: readonly [number, number, number],
    now: number,
  ): BotActor | undefined {
    const otherEye = this.otherEyeScratch;

    // Fast path: reuse cached live target between scan intervals if still in range + LOS
    if (now < brain.scanNextAt) {
      if (!brain.lastTarget) return undefined;
      const cached = players.get(brain.lastTarget);
      if (cached && !cached.is_dead && !(isTeamMode && cached.team === bot.team)) {
        const dx = cached.x - bot.x;
        const dy = cached.y - bot.y;
        const dz = cached.z - bot.z;
        if (dx * dx + dy * dy + dz * dz <= MAX_VISION_RANGE_SQ) {
          otherEye[0] = cached.x;
          otherEye[1] = cached.y + (cached.is_crouching ? 0.95 : 1.5);
          otherEye[2] = cached.z;
          if (!this.geometry.rayBlocked(eye, otherEye)) return cached;
        }
      }
    }

    brain.scanNextAt = now + LOS_SCAN_INTERVAL_MS;
    let target: BotActor | undefined;
    let bestDistSq = MAX_VISION_RANGE_SQ;

    for (const other of players.values()) {
      if (other.username === bot.username || other.is_dead) continue;
      if (isTeamMode && other.team === bot.team) continue;
      const dx = other.x - bot.x;
      const dy = other.y - bot.y;
      const dz = other.z - bot.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > bestDistSq) continue;
      otherEye[0] = other.x;
      otherEye[1] = other.y + (other.is_crouching ? 0.95 : 1.5);
      otherEye[2] = other.z;
      if (!this.geometry.rayBlocked(eye, otherEye)) {
        bestDistSq = distSq;
        target = other;
      }
    }
    return target;
  }

  private pickObjectiveWaypoint(
    team: string,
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
    const dx = obj.x - nearX;
    const dz = obj.z - nearZ;
    if (dx * dx + dz * dz > 9) return [obj.x, obj.y, obj.z];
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
