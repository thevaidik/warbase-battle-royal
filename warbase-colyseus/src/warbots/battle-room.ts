import { Room, Client } from 'colyseus';
import { ServerError, type AuthContext } from '@colyseus/core';
import { findOneRoomAvailable } from '@colyseus/core/MatchMaker';
import { Schema, StateView, defineTypes } from '@colyseus/schema';
import { RewindView } from '@colyseus/core/Rewind';
import {
  WarBotsBattleState as BattleState,
  WARBOTS_PROTOCOL_VERSION as GAME_PROTOCOL_VERSION,
  LootItemState,
  PRIVATE_VIEW_TAG,
  WarBotsPlayerState as PlayerState,
  WarBotsProjectileState as ProjectileState,
} from './schema.js';
import { loadWorldGeometry, WARBOTS_MAPS, type Vec3, type WorldGeometry } from '../world-geometry.js';
import { traceSoldierHit, type HitZone } from './soldier-hitboxes.js';
import { stepHumanoidMovement } from './humanoid-movement.js';
import { computeWeaponDamage, getWeapon, WEAPONS } from './weapons.js';
import { grenadeDamageAt, GrenadeSimulation, validateGrenadeLaunch, type ThrowableKind } from '../grenade-simulation.js';
import { HumanoidBotDirector, type BotActor, type BotShotEvent } from './bot-ai.js';
import { anonymousJoinLimiter, canonicalizeUsername, gameMessageLimiter, roomCreationLimiter } from '../abuse-protection.js';
import { getConfiguredBattleAdmission } from '../admission.js';
import { CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS, normalizeChatChannel, pushChatHistory, sanitizeChatText, visibleChatHistoryForPlayer, type ChatMessageEntry } from '../chat.js';

class WarBotsMoveInput extends Schema {
  move_x = 0;
  move_z = 0;
  yaw = 0;
  pitch = 0;
  jump = 0;
  sprint = 0;
  crouch = 0;
  ads = 0;
}
defineTypes(WarBotsMoveInput, {
  move_x: 'float32',
  move_z: 'float32',
  yaw: 'float32',
  pitch: 'float32',
  jump: 'number',
  sprint: 'number',
  crouch: 'number',
  ads: 'number',
});

export const MAX_PENDING_MOVEMENT_INPUTS = 10;
const MAX_JITTER_CATCHUP_TICKS = 6;
const EMPTY_INPUT_JITTER_GRACE_TICKS = 8;

const BR_ZONE_PHASES = [
  { waitS: 20, shrinkS: 25, targetFraction: 0.65, dps: 3 },
  { waitS: 15, shrinkS: 22, targetFraction: 0.40, dps: 6 },
  { waitS: 12, shrinkS: 20, targetFraction: 0.18, dps: 10 },
  { waitS: 10, shrinkS: 18, targetFraction: 0.04, dps: 16 },
];

type RoomMode = 'BR' | 'TDM' | 'FFA';

interface PlayerRuntime {
  username: string;
  ammoByWeapon: Record<string, number>;
  reserveByWeapon: Record<string, number>;
  lastShotAt: number;
  reloadUntil: number;
  reloadToken: number;
  reloadTimer?: { clear(): void };
  protectedUntil: number;
  spawnAt: number;
  grenadeLastThrow: number;
  emptyInputStreak: number;
  jitterStepDebt: number;
  zoneTickAccum: number;
  lastMovementAt: number;
  slideTimer: number;
  slideCooldown: number;
  slideDirX: number;
  slideDirZ: number;
  coyoteTimer: number;
  wasSprinting: boolean;
  wasCrouchingInput: boolean;
  isSliding: boolean;
}

export const warbotsActiveRooms = new Map<string, {
  id: string;
  name: string;
  map: string;
  mode: string;
  clients: number;
  bots: number;
  maxClients: number;
}>();

function aimDirection(yaw: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch);
  return [Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp];
}

function clamp(v: unknown, lo: number, hi: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : 0;
}

export class WarBotsBattleRoom extends Room<{ state: BattleState; input: WarBotsMoveInput }> {
  maxClients = 24;
  state = new BattleState();
  inputs = this.defineInput(WarBotsMoveInput, {
    bufferMaxSize: 64,
    sanitize: {
      move_x: [-1, 1],
      move_z: [-1, 1],
      yaw: [-Math.PI * 16, Math.PI * 16],
      pitch: [-1.52, 1.52],
      jump: [0, 1],
      sprint: [0, 1],
      crouch: [0, 1],
      ads: [0, 1],
    },
  });
  private geometry!: WorldGeometry;
  private grenadeSim!: GrenadeSimulation;
  private botDirector!: HumanoidBotDirector;
  private readonly runtimeBySession = new Map<string, PlayerRuntime>();
  private readonly sessionByUsername = new Map<string, string>();
  private readonly botZoneAccum = new Map<string, number>();
  private readonly chatHistory: ChatMessageEntry[] = [];
  private rewind: any;
  private roomMode: RoomMode = 'BR';
  private roomKey = '';
  private roomDisplayName = '';
  private nextLootId = 1;
  private zonePhaseElapsed = 0;
  private zoneShrinking = false;
  private zoneStartX = 0;
  private zoneStartZ = 0;
  private zoneStartRadius = 85;
  private mapRadius = 85;
  private mapCenterX = 0;
  private mapCenterZ = 0;
  private botSyncAt = 0;

  onCreate(options: any) {
    const requestedMap = String(options?.map ?? options?.map_name ?? 'industrial').trim().toLowerCase();
    this.geometry = loadWorldGeometry(requestedMap, WARBOTS_MAPS) ?? loadWorldGeometry('industrial', WARBOTS_MAPS)!;
    const modeRaw = String(options?.mode ?? 'BR').trim().toUpperCase();
    this.roomMode = modeRaw === 'TDM' ? 'TDM' : modeRaw === 'FFA' ? 'FFA' : 'BR';
    this.roomKey = String(options?.room ?? `${this.roomMode.toLowerCase()}-${this.geometry.name}`).trim();
    this.roomDisplayName = String(options?.name ?? `${this.geometry.name.toUpperCase()} (${this.roomMode})`).trim().slice(0, 48);

    const state = this.state;
    state.map_name = this.geometry.name;
    state.room_mode = this.roomMode;
    state.room_state = 'active';
    this.computeMapBounds(state);
    this.rewind = this.allowRewindState({ maxRewindMs: 400 });
    this.rewind.attachAll(this.state.players, { fields: ['x', 'y', 'z', 'pitch'], mode: 'snapshot', interpolate: 'linear' });
    this.rewind.attachAll(this.state.players, { fields: ['health', 'is_crouching'], mode: 'snapshot', interpolate: 'step' });

    this.grenadeSim = new GrenadeSimulation(this.geometry);
    const botFill = Number.isFinite(Number(options?.bots)) ? Math.max(0, Math.min(16, Number(options.bots))) : 6;
    this.botDirector = new HumanoidBotDirector(this.geometry, botFill);

    this.spawnInitialLoot();
    this.patchRate = 50; // 20 Hz Colyseus patch broadcast

    this.onMessage('fire', (client, raw) => this.handleFire(client, raw));
    this.onMessage('hit', (_client, _raw) => {
      // Anti-cheat: client-claimed hits are ignored; server traces via RewindView.
    });
    this.onMessage('reload', (client) => this.handleReload(client));
    this.onMessage('select_weapon', (client, raw) => this.handleSelectWeapon(client, raw));
    this.onMessage('grenade', (client, raw) => this.handleGrenade(client, raw));
    this.onMessage('pickup_loot', (client, raw) => this.handlePickupLoot(client, raw));
    this.onMessage('respawn', (client) => this.handleRespawn(client));
    this.onMessage('chat', (client, raw) => this.handleChat(client, raw));
    this.onMessage('ping', (client, raw) => client.send('pong', { ts: Number(raw?.ts ?? 0), server_ts: Date.now() }));

    this.setFixedTimestep((ctx) => this.stepSimulation(ctx.dt * 1000));
    this.syncBots();
    this.updateRoomListing();
  }

  static async onAuth(token: string | undefined, options: any, _context: AuthContext) {
    const protocol = Number(options?.protocol_version ?? GAME_PROTOCOL_VERSION);
    if (protocol !== GAME_PROTOCOL_VERSION) {
      throw new ServerError(409, `Unsupported protocol version ${protocol}`);
    }
    const admission = getConfiguredBattleAdmission();
    if (admission) {
      const resolvedToken = (token && token.trim()) || (typeof options?.admission_token === 'string' ? options.admission_token.trim() : '');
      const claims = admission.authorizeJoin(resolvedToken);
      if (!claims) throw new ServerError(401, 'Invalid or rate-limited admission ticket');
      let existingRoom;
      try {
        existingRoom = await findOneRoomAvailable('warbots_battle', options ?? {});
      } catch {
        throw new ServerError(503, 'Room lookup unavailable');
      }
      if (!existingRoom && !admission.authorizeRoomCreate(resolvedToken)) {
        throw new ServerError(429, 'Room creation rate limited');
      }
    } else if (!anonymousJoinLimiter.allow(String(options?.cid ?? 'anon'), 20, 60_000)) {
      throw new ServerError(429, 'Too many join attempts');
    }
    return true;
  }

  onJoin(client: Client, options: any) {
    const rawName = canonicalizeUsername(options?.username) ?? `Soldier_${client.sessionId.slice(0, 4)}`;
    let username = rawName;
    let suffix = 2;
    while (this.state.players.has(username)) {
      username = `${rawName}_${suffix++}`;
    }

    const requestedPrimary = String(options?.primary ?? 'ak47').trim().toLowerCase();
    const primary = getWeapon(requestedPrimary) ? requestedPrimary : 'ak47';
    const secondary = 'pistol';
    const activeWeapon = getWeapon(primary)!;

    const p = new PlayerState();
    p.username = username;
    p.primary_weapon = primary;
    p.secondary_weapon = secondary;
    p.weapon_id = primary;
    p.ammo = activeWeapon.magazine;
    p.reserve_ammo = activeWeapon.reserveMax;
    p.grenades = 2;
    p.health = 100;
    p.armor = this.roomMode === 'BR' ? 25 : 0;
    p.team = this.pickTeam();

    const spawn = this.geometry.spawns[Math.floor(Math.random() * this.geometry.spawns.length)];
    p.x = spawn[0];
    p.y = spawn[1];
    p.z = spawn[2];

    this.state.players.set(username, p);
    this.sessionByUsername.set(username, client.sessionId);
    this.runtimeBySession.set(client.sessionId, {
      username,
      ammoByWeapon: { [primary]: activeWeapon.magazine, [secondary]: WEAPONS.pistol.magazine },
      reserveByWeapon: { [primary]: activeWeapon.reserveMax, [secondary]: WEAPONS.pistol.reserveMax },
      lastShotAt: 0,
      reloadUntil: 0,
      reloadToken: 0,
      protectedUntil: Date.now() + 4000,
      spawnAt: 0,
      grenadeLastThrow: 0,
      emptyInputStreak: 0,
      jitterStepDebt: 0,
      zoneTickAccum: 0,
      lastMovementAt: Date.now(),
      slideTimer: 0,
      slideCooldown: 0,
      slideDirX: 0,
      slideDirZ: 1,
      coyoteTimer: 0,
      wasSprinting: false,
      wasCrouchingInput: false,
      isSliding: false,
    });

    client.view = new StateView();
    client.view.add(p, PRIVATE_VIEW_TAG);
    for (const other of this.state.players.values()) {
      client.view.add(other);
    }
    for (const existing of this.clients) {
      if (existing.sessionId !== client.sessionId && existing.view) {
        existing.view.add(p);
      }
    }

    const history = visibleChatHistoryForPlayer(this.chatHistory, p.team);
    if (history.length > 0) client.send('chat_history', { messages: history });
    this.syncBots();
    this.updateAliveCount();
    this.updateRoomListing();
  }

  onLeave(client: Client) {
    const rt = this.runtimeBySession.get(client.sessionId);
    if (rt) {
      rt.reloadTimer?.clear();
      this.state.players.delete(rt.username);
      this.sessionByUsername.delete(rt.username);
      this.runtimeBySession.delete(client.sessionId);
    }
    this.syncBots();
    this.updateAliveCount();
    this.updateRoomListing();
  }

  onDispose() {
    warbotsActiveRooms.delete(this.roomId);
  }

  private computeMapBounds(state: BattleState): void {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const s of this.geometry.spawns) {
      if (s[0] < minX) minX = s[0];
      if (s[0] > maxX) maxX = s[0];
      if (s[2] < minZ) minZ = s[2];
      if (s[2] > maxZ) maxZ = s[2];
    }
    this.mapCenterX = (minX + maxX) * 0.5;
    this.mapCenterZ = (minZ + maxZ) * 0.5;
    this.mapRadius = Math.max(45, Math.hypot(maxX - minX, maxZ - minZ) * 0.65);
    state.zone_x = this.mapCenterX;
    state.zone_z = this.mapCenterZ;
    state.zone_radius = this.mapRadius;
    state.target_zone_x = this.mapCenterX;
    state.target_zone_z = this.mapCenterZ;
    state.target_zone_radius = this.mapRadius * BR_ZONE_PHASES[0].targetFraction;
    state.zone_phase = 0;
    state.zone_damage = BR_ZONE_PHASES[0].dps;
    this.zoneStartX = state.zone_x;
    this.zoneStartZ = state.zone_z;
    this.zoneStartRadius = state.zone_radius;
  }

  private spawnInitialLoot(): void {
    if (this.roomMode !== 'BR') return;
    const kinds: Array<{ kind: string; item: string; amount: number }> = [
      { kind: 'weapon', item: 'm4', amount: 30 },
      { kind: 'weapon', item: 'dmr', amount: 20 },
      { kind: 'weapon', item: 'm2010', amount: 5 },
      { kind: 'weapon', item: 'mp5', amount: 30 },
      { kind: 'medkit', item: 'medkit', amount: 40 },
      { kind: 'armor', item: 'plate', amount: 50 },
      { kind: 'ammo', item: 'ammo_box', amount: 60 },
      { kind: 'grenade', item: 'frag', amount: 1 },
    ];
    const spawns = this.geometry.spawns;
    const total = Math.min(24, spawns.length * 2);
    for (let i = 0; i < total; i++) {
      const s = spawns[i % spawns.length];
      const angle = (i * 2.39996) % (Math.PI * 2);
      const offset = 1.6 + (i % 3) * 1.1;
      const candX = s[0] + Math.cos(angle) * offset;
      const candZ = s[2] + Math.sin(angle) * offset;
      const y = this.geometry.floorHeight(candX, candZ, s[1] + 2.0) ?? s[1];
      const spec = kinds[i % kinds.length];
      const loot = new LootItemState();
      loot.id = `loot_${this.nextLootId++}`;
      loot.kind = spec.kind;
      loot.item_id = spec.item;
      loot.x = candX;
      loot.y = y + 0.15;
      loot.z = candZ;
      loot.amount = spec.amount;
      loot.active = true;
      this.state.loot.set(loot.id, loot);
    }
  }

  private pickTeam(): string {
    if (this.roomMode === 'TDM') {
      let a = 0, b = 0;
      for (const p of this.state.players.values()) {
        if (p.team === 'A') a++;
        else if (p.team === 'B') b++;
      }
      return a <= b ? 'A' : 'B';
    }
    return `P_${this.state.players.size}`;
  }

  private stepSimulation(deltaMs: number): void {
    const dt = Math.min(0.05, Math.max(0.001, deltaMs / 1000));
    const now = Date.now();
    this.state.match_time_s += dt;

    if (now >= this.botSyncAt) {
      this.botSyncAt = now + 2000;
      this.syncBots();
    }

    for (const client of this.clients) {
      this.stepHumanInput(client, dt, now);
    }

    this.botDirector.step(
      this.state.players as unknown as Map<string, BotActor>,
      this.roomMode,
      [this.state.zone_x, this.state.zone_z],
      this.state.zone_radius,
      dt,
      now,
      (shot) => this.resolveBotShot(shot),
    );

    this.stepGrenades(dt);
    if (this.roomMode === 'BR') {
      this.stepBattleRoyaleZone(dt);
    }
    this.updateAliveCount();
  }

  private stepHumanInput(client: Client, dt: number, now: number): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p) return;

    const queue = this.inputs.get(client.sessionId);
    while (queue.size > MAX_PENDING_MOVEMENT_INPUTS) {
      queue.next();
    }

    let stepsDue = 0;
    if (queue.size > 0) {
      rt.emptyInputStreak = 0;
      const desired = 1 + Math.min(queue.size - 1, Math.min(2, Math.floor(rt.jitterStepDebt)));
      stepsDue = Math.min(queue.size, desired);
      rt.jitterStepDebt = Math.max(0, rt.jitterStepDebt - Math.max(0, stepsDue - 1));
    } else {
      rt.emptyInputStreak++;
      if (rt.emptyInputStreak <= EMPTY_INPUT_JITTER_GRACE_TICKS) {
        rt.jitterStepDebt = Math.min(MAX_JITTER_CATCHUP_TICKS, rt.jitterStepDebt + 1);
      }
    }

    if (p.is_dead) {
      while (queue.size > 0) {
        queue.next();
      }
      p.ack_input_sequence = queue.consumedCount;
      return;
    }

    let latestConsumed = queue.consumedCount;
    for (let i = 0; i < Math.max(1, stepsDue); i++) {
      const input = stepsDue > 0 ? queue.next() : queue.latest;
      latestConsumed = queue.consumedCount;

      const yaw = clamp(input?.yaw ?? p.yaw, -Math.PI * 16, Math.PI * 16);
      const pitch = clamp(input?.pitch ?? p.pitch, -1.52, 1.52);
      const rawCrouch = (input?.crouch ?? 0) > 0.5;
      const next = stepHumanoidMovement(
        this.geometry,
        [p.x, p.y, p.z],
        [p.vx, p.vy, p.vz],
        p.is_crouching,
        {
          move_x: input?.move_x ?? 0,
          move_z: input?.move_z ?? 0,
          yaw,
          jump: (input?.jump ?? 0) > 0.5,
          sprint: (input?.sprint ?? 0) > 0.5,
          crouch: rawCrouch,
          ads: (input?.ads ?? 0) > 0.5,
          weapon_id: p.weapon_id,
        },
        dt,
        {
          slideTimer: rt.slideTimer,
          slideCooldown: rt.slideCooldown,
          slideDirX: rt.slideDirX,
          slideDirZ: rt.slideDirZ,
          coyoteTimer: rt.coyoteTimer,
          wasSprinting: rt.wasSprinting,
          wasCrouching: rt.wasCrouchingInput,
        },
      );
      p.x = next.position[0];
      p.y = next.position[1];
      p.z = next.position[2];
      p.vx = next.velocity[0];
      p.vy = next.velocity[1];
      p.vz = next.velocity[2];
      p.yaw = yaw;
      p.pitch = pitch;
      p.is_crouching = next.crouching;
      p.is_ads = !next.sliding && (input?.ads ?? 0) > 0.5 && !((input?.sprint ?? 0) > 0.5);
      rt.slideTimer = next.slideTimer;
      rt.slideCooldown = next.slideCooldown;
      rt.slideDirX = next.slideDirX;
      rt.slideDirZ = next.slideDirZ;
      rt.coyoteTimer = next.coyoteTimer;
      rt.wasSprinting = next.sprinting;
      rt.wasCrouchingInput = rawCrouch;
      rt.isSliding = next.sliding;
      rt.lastMovementAt = now;

      const speedHoriz = Math.hypot(p.vx, p.vz);
      p.animation = next.sliding
        ? 'slide'
        : p.is_crouching
          ? (speedHoriz > 0.3 ? 'crouch_walk' : 'crouch')
          : !next.grounded
            ? 'jump'
            : speedHoriz > 6.4
              ? 'sprint'
              : speedHoriz > 0.3
                ? 'run'
                : 'idle';
      p.pose_time_ms = now;
    }
    p.ack_input_sequence = latestConsumed;
  }

  private handleFire(client: Client, raw: any): void {
    if (!gameMessageLimiter.allow(`${this.roomId}:${client.sessionId}:fire`, 40, 1000)) return;
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p || p.is_dead || this.state.room_state === 'finished') return;

    const shotId = Number(raw?.shot_id ?? 0);
    if (!Number.isSafeInteger(shotId) || shotId <= p.last_shot_id) return;
    p.last_shot_id = shotId;

    const weapon = getWeapon(p.weapon_id);
    const now = Date.now();
    if (!weapon || now < rt.reloadUntil || p.ammo <= 0) return;
    const minIntervalMs = (60000 / weapon.rpm) * 0.92; // 8% jitter slack
    if (now - rt.lastShotAt < minIntervalMs) return;

    const eyeY = rt.isSliding ? 0.72 : (p.is_crouching ? 0.96 : 1.62);
    const serverEye: Vec3 = [p.x, p.y + eyeY, p.z];
    let origin = serverEye;
    if (Array.isArray(raw?.origin) && raw.origin.length >= 3) {
      const req: Vec3 = [Number(raw.origin[0]), Number(raw.origin[1]), Number(raw.origin[2])];
      if (req.every(Number.isFinite) && Math.hypot(req[0] - serverEye[0], req[1] - serverEye[1], req[2] - serverEye[2]) <= 0.85) {
        if (!this.geometry.rayBlocked(serverEye, req)) origin = req;
      }
    }

    const yaw = clamp(raw?.yaw ?? p.yaw, -Math.PI * 16, Math.PI * 16);
    const pitch = clamp(raw?.pitch ?? p.pitch, -1.52, 1.52);
    const dir = aimDirection(yaw, pitch);
    const endpoint: Vec3 = [
      origin[0] + dir[0] * weapon.range,
      origin[1] + dir[1] * weapon.range,
      origin[2] + dir[2] * weapon.range,
    ];

    p.ammo -= 1;
    rt.ammoByWeapon[p.weapon_id] = p.ammo;
    rt.lastShotAt = now;

    // Lag-compensated hitscan via Colyseus RewindView
    const seen = this.rewind.lastSeenBy(client.sessionId, new RewindView());
    let best: { target: PlayerState; along: number; zone: HitZone } | undefined;
    for (const other of this.state.players.values()) {
      if (other.username === p.username || other.is_dead) continue;
      if (this.roomMode === 'TDM' && other.team === p.team) continue;
      const rewoundHealth = Number(seen.value(other, 'health'));
      if (Number.isFinite(rewoundHealth) && rewoundHealth <= 0) continue;
      const rx = Number(seen.value(other, 'x'));
      const ry = Number(seen.value(other, 'y'));
      const rz = Number(seen.value(other, 'z'));
      const pos: Vec3 = Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rz)
        ? [rx, ry, rz]
        : [other.x, other.y, other.z];
      const rewoundCrouch = seen.value(other, 'is_crouching');
      const otherCrouching = typeof rewoundCrouch === 'boolean' ? rewoundCrouch : Boolean(other.is_crouching);
      const hit = traceSoldierHit(origin, endpoint, pos, otherCrouching);
      if (!hit) continue;
      const along = hit.fraction * weapon.range;
      if (!best || along < best.along) best = { target: other, along, zone: hit.zone };
    }

    const wallHit = this.geometry.trace(origin, endpoint);
    const wallAlong = wallHit ? wallHit.fraction * weapon.range : Infinity;
    let visualEnd = wallHit ? wallHit.point : endpoint;

    if (best && best.along <= wallAlong && now >= (this.runtimeBySession.get(this.sessionByUsername.get(best.target.username) ?? '')?.protectedUntil ?? 0)) {
      visualEnd = [origin[0] + dir[0] * best.along, origin[1] + dir[1] * best.along, origin[2] + dir[2] * best.along];
      const dmg = computeWeaponDamage(p.weapon_id, best.along, best.zone);
      this.applyDamage(p, best.target, dmg, best.zone, client);
    }

    this.broadcast('fire', {
      shooter: p.username,
      origin,
      hit: visualEnd,
      weapon: p.weapon_id,
      shot_id: shotId,
    }, { except: client });
  }

  private resolveBotShot(shot: BotShotEvent): void {
    const shooter = this.state.players.get(shot.shooter);
    if (!shooter || shooter.is_dead || this.state.room_state === 'finished') return;
    const wallHit = this.geometry.trace(shot.origin, shot.endpoint);
    const dx = shot.endpoint[0] - shot.origin[0];
    const dy = shot.endpoint[1] - shot.origin[1];
    const dz = shot.endpoint[2] - shot.origin[2];
    const range = Math.hypot(dx, dy, dz) || 1;
    const wallAlong = wallHit ? wallHit.fraction * range : Infinity;

    let best: { target: PlayerState; along: number; zone: HitZone } | undefined;
    for (const other of this.state.players.values()) {
      if (other.username === shooter.username || other.is_dead) continue;
      if (this.roomMode === 'TDM' && other.team === shooter.team) continue;
      const hit = traceSoldierHit(shot.origin, shot.endpoint, [other.x, other.y, other.z], other.is_crouching);
      if (!hit) continue;
      const along = hit.fraction * range;
      if (!best || along < best.along) best = { target: other, along, zone: hit.zone };
    }
    if (best && best.along <= wallAlong) {
      const targetSession = this.sessionByUsername.get(best.target.username);
      const targetRt = targetSession ? this.runtimeBySession.get(targetSession) : undefined;
      if (!targetRt || Date.now() >= targetRt.protectedUntil) {
        const dmgMult = best.target.is_bot ? 0.22 : 0.38;
        const dmg = Math.max(1, Math.round(computeWeaponDamage(shot.weapon, best.along, best.zone) * dmgMult));
        this.applyDamage(shooter, best.target, dmg, best.zone);
      }
    }
    this.broadcast('fire', {
      shooter: shooter.username,
      origin: shot.origin,
      hit: wallHit ? wallHit.point : shot.endpoint,
      weapon: shot.weapon,
      shot_id: shot.shotId,
    });
  }

  private applyDamage(
    attacker: PlayerState | undefined,
    target: PlayerState,
    rawDamage: number,
    zone: HitZone | 'blast' | 'zone',
    attackerClient?: Client,
  ): void {
    if (target.is_dead || rawDamage <= 0 || this.state.room_state === 'finished') return;
    let remaining = Math.trunc(rawDamage);
    if (zone !== 'zone' && target.armor > 0) {
      const absorbed = Math.min(target.armor, Math.ceil(remaining * 0.45));
      target.armor -= absorbed;
      remaining -= absorbed;
    }
    target.health = Math.max(0, target.health - remaining);

    const targetSession = this.sessionByUsername.get(target.username);
    const targetClient = targetSession ? this.clients.find((c) => c.sessionId === targetSession) : undefined;
    targetClient?.send('damaged', { amount: rawDamage, zone, attacker: attacker?.username ?? 'STORM' });
    attackerClient?.send('hit_confirmed', { target: target.username, damage: rawDamage, zone });

    if (target.health <= 0) {
      target.is_dead = true;
      target.deaths++;
      target.animation = 'death';
      if (this.roomMode === 'BR') {
        target.alive_rank = this.countAlive() + 1;
      }
      if (target.is_bot) {
        this.botDirector.markDead(target.username, Date.now());
      } else if (targetSession) {
        const rt = this.runtimeBySession.get(targetSession);
        if (rt) {
          rt.spawnAt = Date.now() + 3000;
          rt.reloadToken++;
          rt.reloadTimer?.clear();
          rt.reloadUntil = 0;
          rt.slideTimer = 0;
          rt.isSliding = false;
          rt.coyoteTimer = 0;
        }
      }
      if (attacker && attacker.username !== target.username) {
        attacker.kills++;
        attackerClient?.send('kill_confirmed', { victim: target.username });
        this.broadcast('elimination', {
          killer: attacker.username,
          victim: target.username,
          weapon: attacker.weapon_id,
          headshot: zone === 'head',
        });
        if (this.roomMode === 'TDM') {
          if (attacker.team === 'A') this.state.score_a++;
          else if (attacker.team === 'B') this.state.score_b++;
          if (this.state.score_a >= 40 || this.state.score_b >= 40) {
            this.state.winner = this.state.score_a >= 40 ? 'TEAM A' : 'TEAM B';
            this.state.room_state = 'finished';
          }
        } else if (this.roomMode === 'FFA' && attacker.kills >= 20) {
          this.state.winner = attacker.username;
          this.state.room_state = 'finished';
        }
      } else {
        this.broadcast('elimination', { killer: 'STORM', victim: target.username, weapon: 'zone', headshot: false });
      }
      this.checkBattleRoyaleWin();
    }
  }

  private handleReload(client: Client): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    const weapon = p ? getWeapon(p.weapon_id) : undefined;
    if (!rt || !p || !weapon || p.is_dead) return;
    if (p.ammo >= weapon.magazine || p.reserve_ammo <= 0 || Date.now() < rt.reloadUntil) return;
    const token = ++rt.reloadToken;
    const reloadingWeapon = p.weapon_id;
    rt.reloadUntil = Date.now() + weapon.reloadMs;
    rt.reloadTimer = this.clock.setTimeout(() => {
      if (rt.reloadToken !== token || p.is_dead || p.weapon_id !== reloadingWeapon) return;
      rt.reloadUntil = 0;
      const needed = weapon.magazine - p.ammo;
      const take = Math.min(needed, p.reserve_ammo);
      p.ammo += take;
      p.reserve_ammo -= take;
      rt.ammoByWeapon[reloadingWeapon] = p.ammo;
      rt.reserveByWeapon[reloadingWeapon] = p.reserve_ammo;
    }, weapon.reloadMs);
  }

  private handleSelectWeapon(client: Client, raw: any): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    const nextId = String(raw?.weapon ?? '').trim();
    if (!rt || !p || p.is_dead) return;
    if (nextId !== p.primary_weapon && nextId !== p.secondary_weapon) return;
    if (nextId === p.weapon_id) return;
    const weapon = getWeapon(nextId);
    if (!weapon) return;
    rt.reloadToken++;
    rt.reloadTimer?.clear();
    rt.reloadUntil = 0;
    rt.ammoByWeapon[p.weapon_id] = p.ammo;
    rt.reserveByWeapon[p.weapon_id] = p.reserve_ammo;
    p.weapon_id = nextId;
    p.ammo = rt.ammoByWeapon[nextId] ?? weapon.magazine;
    p.reserve_ammo = rt.reserveByWeapon[nextId] ?? weapon.reserveMax;
  }

  private handleGrenade(client: Client, raw: any): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p || p.is_dead || p.grenades <= 0) return;
    const kind: ThrowableKind = raw?.kind === 'impact' ? 'impact' : 'frag';
    const pos: Vec3 = [Number(raw?.pos?.[0]), Number(raw?.pos?.[1]), Number(raw?.pos?.[2])];
    const vel: Vec3 = [Number(raw?.vel?.[0]), Number(raw?.vel?.[1]), Number(raw?.vel?.[2])];
    const eye: Vec3 = [p.x, p.y + (p.is_crouching ? 1.0 : 1.62), p.z];
    const now = Date.now();
    if (!validateGrenadeLaunch({ owner: p.username, kind, position: pos, velocity: vel }, [p.x, p.y, p.z], eye, kind, rt.grenadeLastThrow, now, p.grenades, this.geometry)) {
      return;
    }
    const grenade = this.grenadeSim.launch({ owner: p.username, kind, position: pos, velocity: vel });
    if (!grenade) return;
    rt.grenadeLastThrow = now;
    p.grenades--;
    const proj = new ProjectileState();
    proj.id = String(grenade.id);
    proj.owner = p.username;
    proj.kind = kind;
    proj.request_id = Number(raw?.request_id ?? 0) || 0;
    proj.x = grenade.position[0];
    proj.y = grenade.position[1];
    proj.z = grenade.position[2];
    proj.vx = grenade.velocity[0];
    proj.vy = grenade.velocity[1];
    proj.vz = grenade.velocity[2];
    this.state.grenade_projectiles.set(proj.id, proj);
  }

  private stepGrenades(dt: number): void {
    const explosions = this.grenadeSim.step(dt);
    for (const g of this.grenadeSim.grenades) {
      const state = this.state.grenade_projectiles.get(String(g.id));
      if (state) {
        state.x = g.position[0];
        state.y = g.position[1];
        state.z = g.position[2];
        state.vx = g.velocity[0];
        state.vy = g.velocity[1];
        state.vz = g.velocity[2];
      }
    }
    for (const exp of explosions) {
      const state = this.state.grenade_projectiles.get(String(exp.id));
      if (state) {
        state.active = 0;
        this.clock.setTimeout(() => this.state.grenade_projectiles.delete(String(exp.id)), 200);
      }
      this.broadcast('explosion', { id: exp.id, pos: exp.position, kind: exp.kind });
      const owner = this.state.players.get(exp.owner);
      const ownerSession = owner ? this.sessionByUsername.get(owner.username) : undefined;
      const ownerClient = ownerSession ? this.clients.find((c) => c.sessionId === ownerSession) : undefined;
      for (const target of this.state.players.values()) {
        if (target.is_dead) continue;
        if (owner && target.username !== owner.username && this.roomMode === 'TDM' && target.team === owner.team) continue;
        const dmg = grenadeDamageAt(exp.kind, exp.position, [target.x, target.y + 0.9, target.z], this.geometry);
        if (dmg > 0) this.applyDamage(owner, target, dmg, 'blast', ownerClient);
      }
    }
  }

  private handlePickupLoot(client: Client, raw: any): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    const lootId = String(raw?.id ?? '');
    const loot = this.state.loot.get(lootId);
    if (!rt || !p || p.is_dead || !loot || !loot.active) return;

    // Anti-cheat: enforce proximity and unobstructed pickup
    const dist = Math.hypot(loot.x - p.x, loot.y - (p.y + 0.9), loot.z - p.z);
    if (dist > 3.2) return;
    if (this.geometry.rayBlocked([p.x, p.y + 0.9, p.z], [loot.x, loot.y + 0.1, loot.z])) return;

    loot.active = false;
    if (loot.kind === 'medkit') {
      p.health = Math.min(100, p.health + loot.amount);
    } else if (loot.kind === 'armor') {
      p.armor = Math.min(100, p.armor + loot.amount);
    } else if (loot.kind === 'ammo') {
      p.reserve_ammo += loot.amount;
      rt.reserveByWeapon[p.weapon_id] = p.reserve_ammo;
    } else if (loot.kind === 'grenade') {
      p.grenades = Math.min(4, p.grenades + loot.amount);
    } else if (loot.kind === 'weapon') {
      const w = getWeapon(loot.item_id);
      if (w) {
        p.primary_weapon = w.id;
        p.weapon_id = w.id;
        p.ammo = w.magazine;
        p.reserve_ammo = w.reserveMax;
        rt.ammoByWeapon[w.id] = w.magazine;
        rt.reserveByWeapon[w.id] = w.reserveMax;
      }
    }
    client.send('loot_picked', { id: loot.id, kind: loot.kind, item_id: loot.item_id });
  }

  private stepBattleRoyaleZone(dt: number): void {
    if (this.state.room_state !== 'active') return;
    const phaseIdx = Math.min(this.state.zone_phase, BR_ZONE_PHASES.length - 1);
    const cfg = BR_ZONE_PHASES[phaseIdx];
    this.zonePhaseElapsed += dt;

    if (!this.zoneShrinking) {
      if (this.zonePhaseElapsed >= cfg.waitS) {
        this.zoneShrinking = true;
        this.zonePhaseElapsed = 0;
        this.zoneStartX = this.state.zone_x;
        this.zoneStartZ = this.state.zone_z;
        this.zoneStartRadius = this.state.zone_radius;
      }
    } else {
      const t = Math.min(1, this.zonePhaseElapsed / cfg.shrinkS);
      this.state.zone_x = this.zoneStartX + (this.state.target_zone_x - this.zoneStartX) * t;
      this.state.zone_z = this.zoneStartZ + (this.state.target_zone_z - this.zoneStartZ) * t;
      this.state.zone_radius = this.zoneStartRadius + (this.state.target_zone_radius - this.zoneStartRadius) * t;
      if (t >= 1) {
        this.zoneShrinking = false;
        this.zonePhaseElapsed = 0;
        if (this.state.zone_phase < BR_ZONE_PHASES.length - 1) {
          this.state.zone_phase++;
          const nextCfg = BR_ZONE_PHASES[this.state.zone_phase];
          this.state.target_zone_radius = Math.max(4, this.mapRadius * nextCfg.targetFraction);
          this.state.zone_damage = nextCfg.dps;
        }
      }
    }

    for (const p of this.state.players.values()) {
      if (p.is_dead) continue;
      const dist = Math.hypot(p.x - this.state.zone_x, p.z - this.state.zone_z);
      if (dist > this.state.zone_radius) {
        if (!p.is_bot) {
          const sid = this.sessionByUsername.get(p.username);
          const rt = sid ? this.runtimeBySession.get(sid) : undefined;
          if (!rt) continue;
          rt.zoneTickAccum += dt;
          if (rt.zoneTickAccum >= 1.0) {
            rt.zoneTickAccum -= 1.0;
            this.applyDamage(undefined, p, this.state.zone_damage, 'zone');
          }
        } else {
          const acc = (this.botZoneAccum.get(p.username) ?? 0) + dt;
          if (acc >= 1.0) {
            this.botZoneAccum.set(p.username, acc - 1.0);
            this.applyDamage(undefined, p, this.state.zone_damage, 'zone');
          } else {
            this.botZoneAccum.set(p.username, acc);
          }
        }
      }
    }
  }

  private handleRespawn(client: Client): void {
    if (this.roomMode === 'BR' || this.state.room_state === 'finished') return;
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p || !p.is_dead || Date.now() < rt.spawnAt) return;
    const spawn = this.geometry.spawns[Math.floor(Math.random() * this.geometry.spawns.length)];
    p.x = spawn[0];
    p.y = spawn[1];
    p.z = spawn[2];
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.health = 100;
    p.is_dead = false;
    p.is_crouching = false;
    rt.reloadToken++;
    rt.reloadTimer?.clear();
    rt.reloadUntil = 0;
    rt.slideTimer = 0;
    rt.slideCooldown = 0;
    rt.coyoteTimer = 0;
    rt.isSliding = false;
    rt.wasSprinting = false;
    rt.wasCrouchingInput = false;
    const w = getWeapon(p.weapon_id) ?? WEAPONS.ak47;
    p.ammo = w.magazine;
    p.reserve_ammo = w.reserveMax;
    rt.ammoByWeapon[p.weapon_id] = w.magazine;
    rt.reserveByWeapon[p.weapon_id] = w.reserveMax;
    rt.protectedUntil = Date.now() + 2500;
  }

  private handleChat(client: Client, raw: unknown): void {
    if (!gameMessageLimiter.allow(`${this.roomId}:${client.sessionId}:chat`, CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS)) return;
    const rt = this.runtimeBySession.get(client.sessionId);
    const sender = rt ? this.state.players.get(rt.username) : undefined;
    if (!sender || typeof raw !== 'object' || raw === null) return;
    const payload = raw as { text?: unknown; channel?: unknown };
    const text = sanitizeChatText(payload.text);
    if (!text) return;
    const channel = normalizeChatChannel(payload.channel, this.roomMode, sender.team);
    const entry: ChatMessageEntry = { sender: sender.username, team: sender.team, channel, text, ts: Date.now() };
    pushChatHistory(this.chatHistory, entry);
    this.broadcast('chat', entry);
  }

  private syncBots(): void {
    const { joined, removed } = this.botDirector.syncRoster(
      this.state.players as unknown as Map<string, BotActor>,
      this.roomMode,
      Date.now(),
    );
    for (const name of removed) {
      this.state.players.delete(name);
      this.botZoneAccum.delete(name);
    }
    for (const b of joined) {
      const bot = new PlayerState();
      Object.assign(bot, b);
      this.state.players.set(bot.username, bot);
      for (const client of this.clients) client.view?.add(bot);
    }
  }

  private countAlive(): number {
    let alive = 0;
    for (const p of this.state.players.values()) if (!p.is_dead) alive++;
    return alive;
  }

  private updateAliveCount(): void {
    this.state.alive_count = this.countAlive();
  }

  private checkBattleRoyaleWin(): void {
    if (this.roomMode !== 'BR' || this.state.room_state !== 'active') return;
    if (this.state.players.size < 2) return;
    const alive: PlayerState[] = [];
    for (const p of this.state.players.values()) if (!p.is_dead) alive.push(p);
    if (alive.length <= 1) {
      this.state.winner = alive[0]?.username ?? 'DRAW';
      if (alive[0]) alive[0].alive_rank = 1;
      this.state.room_state = 'finished';
      void this.lock();
      this.updateRoomListing();
    }
  }

  private updateRoomListing(): void {
    let bots = 0;
    for (const p of this.state.players.values()) if (p.is_bot) bots++;
    warbotsActiveRooms.set(this.roomId, {
      id: this.roomId,
      name: this.roomDisplayName || `${this.geometry.name.toUpperCase()} (${this.roomMode})`,
      map: this.geometry.name,
      mode: this.roomMode,
      clients: this.clients.length,
      bots,
      maxClients: this.maxClients,
    });
    void this.setMetadata({
      game: 'warbots',
      room: this.roomKey,
      name: this.roomDisplayName || `${this.geometry.name.toUpperCase()} (${this.roomMode})`,
      map: this.geometry.name,
      mode: this.roomMode,
      botCount: bots,
      roomState: this.state.room_state,
    });
  }
}
