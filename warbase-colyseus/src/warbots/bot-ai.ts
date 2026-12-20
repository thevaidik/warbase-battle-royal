import { stepHumanoidMovement } from './humanoid-movement.js';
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
  '[BOT] Viper', '[BOT] Ghost', '[BOT] Nomad', '[BOT] Titan',
  '[BOT] Kestrel', '[BOT] Spectre', '[BOT] Atlas', '[BOT] Valkyrie',
  '[BOT] Striker', '[BOT] Apex', '[BOT] Razor', '[BOT] Echo',
];

export class HumanoidBotDirector {
  private readonly brains = new Map<string, BotBrainState>();
  private readonly botNames: string[] = [];
  private serial = 0;

  constructor(private readonly geometry: WorldGeometry, private readonly targetCount = 6) {}

  syncRoster(
    players: Map<string, BotActor>,
    mode: string,
    now: number,
  ): { joined: BotActor[]; removed: string[] } {
    const humans = [...players.values()].filter((p) => !p.is_bot);
    const desiredBots = mode === 'BR'
      ? Math.max(0, this.targetCount - humans.length)
      : humans.length > 0
        ? Math.max(0, Math.min(this.targetCount, this.targetCount - humans.length))
        : 0;

    const removed: string[] = [];
    while (this.botNames.length > desiredBots) {
      const name = this.botNames.pop()!;
      this.brains.delete(name);
      removed.push(name);
    }

    const joined: BotActor[] = [];
    while (this.botNames.length < desiredBots) {
      const idx = this.serial++;
      const baseName = BOT_CALLSIGNS[idx % BOT_CALLSIGNS.length];
      const username = idx < BOT_CALLSIGNS.length ? baseName : `${baseName}-${idx}`;
      const team = mode === 'TDM' ? (idx % 2 === 0 ? 'A' : 'B') : `BR_${idx}`;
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
        patrolTarget: this.pickWaypoint(spawn),
        repathAt: now + 3000,
        nextFireAt: now + 1200 + Math.random() * 800,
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
  ): void {
    for (const name of this.botNames) {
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

      const eye: Vec3 = [bot.x, bot.y + 1.55, bot.z];
      let target: BotActor | undefined;
      let targetDist = 55;
      for (const other of players.values()) {
        if (other.username === bot.username || other.is_dead) continue;
        if (mode === 'TDM' && other.team === bot.team) continue;
        const d = Math.hypot(other.x - bot.x, other.y - bot.y, other.z - bot.z);
        if (d > targetDist) continue;
        const otherEye: Vec3 = [other.x, other.y + (other.is_crouching ? 0.95 : 1.5), other.z];
        if (!this.geometry.rayBlocked(eye, otherEye)) {
          targetDist = d;
          target = other;
        }
      }

      const distToZoneCenter = Math.hypot(bot.x - zoneCenter[0], bot.z - zoneCenter[1]);
      const outsideSafeZone = mode === 'BR' && distToZoneCenter > Math.max(6, zoneRadius - 4);

      if (now >= brain.strafeFlipAt) {
        brain.strafeSign *= -1;
        brain.strafeFlipAt = now + 1200 + Math.random() * 1400;
      }

      let moveX = 0;
      let moveZ = 0;
      let sprint = false;
      let firing = false;

      if (outsideSafeZone) {
        const toCenterX = zoneCenter[0] - bot.x;
        const toCenterZ = zoneCenter[1] - bot.z;
        bot.yaw = Math.atan2(toCenterX, toCenterZ);
        bot.pitch = 0;
        moveZ = 1;
        sprint = true;
      } else if (target) {
        if (brain.lastTarget !== target.username) {
          brain.lastTarget = target.username;
          brain.acquiredAt = now;
          brain.burstLeft = 2 + Math.floor(Math.random() * 3);
          brain.nextFireAt = Math.max(brain.nextFireAt, now + 650 + Math.random() * 450);
        }
        const dx = target.x - bot.x;
        const dy = (target.y + (target.is_crouching ? 0.95 : 1.45)) - eye[1];
        const dz = target.z - bot.z;
        bot.yaw = Math.atan2(dx, dz);
        bot.pitch = Math.atan2(dy, Math.hypot(dx, dz));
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
            const dirLen = Math.hypot(dx, dy, dz) || 1;
            const dirX = dx / dirLen + (Math.random() - 0.5) * spread;
            const dirY = dy / dirLen + (Math.random() - 0.5) * spread;
            const dirZ = dz / dirLen + (Math.random() - 0.5) * spread;
            const norm = Math.hypot(dirX, dirY, dirZ) || 1;
            const range = weapon.range;
            onShot({
              shooter: bot.username,
              target: target.username,
              weapon: bot.weapon_id,
              origin: eye,
              endpoint: [
                eye[0] + (dirX / norm) * range,
                eye[1] + (dirY / norm) * range,
                eye[2] + (dirZ / norm) * range,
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
        const distToPatrol = Math.hypot(brain.patrolTarget[0] - bot.x, brain.patrolTarget[2] - bot.z);
        if (distToPatrol < 2.2 || now >= brain.repathAt) {
          brain.patrolTarget = this.pickWaypoint([bot.x, bot.y, bot.z]);
          brain.repathAt = now + 4000 + Math.random() * 3000;
        }
        const dx = brain.patrolTarget[0] - bot.x;
        const dz = brain.patrolTarget[2] - bot.z;
        bot.yaw = Math.atan2(dx, dz);
        bot.pitch = 0;
        moveZ = 1;
      }

      const prevX = bot.x;
      const prevZ = bot.z;
      const next = stepHumanoidMovement(
        this.geometry,
        [bot.x, bot.y, bot.z],
        [bot.vx, bot.vy, bot.vz],
        bot.is_crouching,
        {
          move_x: moveX,
          move_z: moveZ,
          yaw: bot.yaw,
          jump: false,
          sprint,
          crouch: false,
          ads: Boolean(target),
          weapon_id: bot.weapon_id,
        },
        dt,
      );
      bot.x = next.position[0];
      bot.y = next.position[1];
      bot.z = next.position[2];
      bot.vx = next.velocity[0];
      bot.vy = next.velocity[1];
      bot.vz = next.velocity[2];

      const moved = Math.hypot(bot.x - prevX, bot.z - prevZ) > 0.015;
      if (!moved) {
        brain.strafeSign *= -1;
        brain.strafeFlipAt = now + 900;
        if (!target && now > brain.repathAt - 2500) {
          brain.patrolTarget = this.pickWaypoint([bot.x, bot.y, bot.z]);
          brain.repathAt = now + 3500;
        }
      }

      let clip: string;
      if (firing) clip = moved ? 'firing_walk' : 'firing';
      else if (sprint) clip = 'sprint';
      else if (moved && Math.abs(moveX) > Math.abs(moveZ) * 0.72) clip = moveX < 0 ? 'strafe_left' : 'strafe_right';
      else if (moved && moveZ < -0.25) clip = 'walk_back';
      else if (moved) clip = 'run';
      else clip = 'idle';
      if (brain.currentClip !== clip) {
        brain.currentClip = clip;
        brain.clipStartedAt = now;
      }
      bot.animation = clip;
      bot.animation_code =
        clip === 'idle' ? 0 :
        clip === 'run' ? 1 :
        clip === 'sprint' ? 2 :
        clip === 'firing' ? 3 :
        clip === 'firing_walk' ? 4 :
        clip === 'strafe_left' ? 6 :
        clip === 'strafe_right' ? 7 :
        clip === 'walk_back' ? 8 : 0;
      bot.animation_time = clip === 'idle' ? 0 : (now - brain.clipStartedAt) / 1000;
    }
  }

  private pickWaypoint(near: Vec3): Vec3 {
    const spawns = this.geometry.spawns;
    const candidate = spawns[Math.floor(Math.random() * spawns.length)];
    if (Math.hypot(candidate[0] - near[0], candidate[2] - near[2]) > 4) return candidate;
    return spawns[(Math.floor(Math.random() * spawns.length) + 1) % spawns.length];
  }
}
