import { Room, Client } from 'colyseus';
import { ServerError, type AuthContext } from '@colyseus/core';
import { findOneRoomAvailable } from '@colyseus/core/MatchMaker';
import { Schema, StateView, defineTypes } from '@colyseus/schema';
import { RewindView } from '@colyseus/core/Rewind';
import {
  WarBotsBattleState as BattleState,
  WARBOTS_PROTOCOL_VERSION as GAME_PROTOCOL_VERSION,
  PRIVATE_VIEW_TAG,
  WarBotsObjectiveState as ObjectiveState,
  WarBotsPlayerState as PlayerState,
  WarBotsProjectileState as ProjectileState,
} from './schema.js';
import { VehicleState } from '../schema.js';
import { inputIsFromStaleVehicleSeat, VehicleSimulation, type VehiclePlayer } from '../vehicle-simulation.js';
import { awardConquestKill, createConquestState, stepConquest, type ConquestState } from '../conquest-simulation.js';
import { createTraceOutput, loadWorldGeometry, WARBOTS_MAPS, type TraceOutput, type Vec3, type WorldGeometry } from '../world-geometry.js';
import { traceSoldierHit, type HitZone } from './soldier-hitboxes.js';
import { stepHumanoidMovement, type HumanoidMoveInput } from './humanoid-movement.js';
import { computeWeaponDamage, getWeapon, WEAPONS } from './weapons.js';
import { grenadeDamageAt, GrenadeSimulation, validateGrenadeLaunch, type ThrowableKind } from '../grenade-simulation.js';
import { HumanoidBotDirector, type BotActor, type BotShotEvent } from './bot-ai.js';
import { anonymousJoinLimiter, canonicalizeUsername, gameMessageLimiter, roomCreationLimiter } from '../abuse-protection.js';
import { getConfiguredBattleAdmission } from '../admission.js';
import { CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS, normalizeChatChannel, pushChatHistory, sanitizeChatText, visibleChatHistoryForPlayer, type ChatMessageEntry } from '../chat.js';
import { initBrZoneState, stepBrZone, type BrZoneControllerState } from './br-zone.js';
import { tryPickupLoot } from './loot.js';
import { invalidateDirectoryCache } from '../game-registry.js';

class WarBotsMoveInput extends Schema {
  move_x = 0;
  move_z = 0;
  yaw = 0;
  pitch = 0;
  jump = 0;
  sprint = 0;
  crouch = 0;
  ads = 0;
  vehicle_throttle = 0;
  vehicle_steer = 0;
  vehicle_brake = 0;
  vehicle_gear = 1;
  vehicle_index = -1;
  vehicle_generation = 0;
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
  vehicle_throttle: 'float32',
  vehicle_steer: 'float32',
  vehicle_brake: 'number',
  vehicle_gear: 'number',
  vehicle_index: 'number',
  vehicle_generation: 'number',
});

export const MAX_PENDING_MOVEMENT_INPUTS = 10;
const MAX_JITTER_CATCHUP_TICKS = 6;
const EMPTY_INPUT_JITTER_GRACE_TICKS = 8;

type RoomMode = 'BR' | 'TDM' | 'FFA' | 'CONQUEST';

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
      vehicle_throttle: [-1, 1],
      vehicle_steer: [-1, 1],
      vehicle_brake: [0, 1],
      vehicle_gear: [1, 2],
      vehicle_index: [-1, 1000],
      vehicle_generation: [0, Number.MAX_SAFE_INTEGER],
    },
  });

  private geometry!: WorldGeometry;
  private grenadeSim!: GrenadeSimulation;
  private vehicleSimulation!: VehicleSimulation;
  private vehicleStepCounter = 0;
  private botDirector!: HumanoidBotDirector;
  private brZone!: BrZoneControllerState;
  private conquestState?: ConquestState;
  private readonly runtimeBySession = new Map<string, PlayerRuntime>();
  private readonly sessionByUsername = new Map<string, string>();
  private readonly clientBySession = new Map<string, Client>();
  private readonly botZoneAccum = new Map<string, number>();
  private readonly chatHistory: ChatMessageEntry[] = [];
  private rewind: any;
  private roomMode: RoomMode = 'BR';
  private roomKey = '';
  private roomDisplayName = '';
  private botSyncAt = 0;

  // Reusable per-room scratch buffers (avoid allocating on 20 Hz simulation / hitscan)
  private readonly traceScratch: TraceOutput = createTraceOutput();
  private readonly posScratch: [number, number, number] = [0, 0, 0];
  private readonly velScratch: [number, number, number] = [0, 0, 0];
  private readonly zoneCenterScratch: [number, number] = [0, 0];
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
  private readonly slideScratch: NonNullable<Parameters<typeof stepHumanoidMovement>[6]> = {
    slideTimer: 0,
    slideCooldown: 0,
    slideDirX: 0,
    slideDirZ: 1,
    coyoteTimer: 0,
    wasSprinting: false,
    wasCrouching: false,
  };

  onCreate(options: any) {
    const requestedMap = String(options?.map ?? options?.map_name ?? 'industrial').trim().toLowerCase();
    this.geometry = loadWorldGeometry(requestedMap, WARBOTS_MAPS) ?? loadWorldGeometry('industrial', WARBOTS_MAPS)!;
    const modeRaw = String(options?.mode ?? 'BR').trim().toUpperCase();
    this.roomMode = modeRaw === 'TDM' ? 'TDM' : modeRaw === 'FFA' ? 'FFA' : modeRaw === 'CONQUEST' ? 'CONQUEST' : 'BR';
    this.roomKey = String(options?.room ?? `${this.roomMode.toLowerCase()}-${this.geometry.name}`).trim();
    this.roomDisplayName = String(options?.name ?? `${this.geometry.name.toUpperCase()} (${this.roomMode})`).trim().slice(0, 48);

    this.state.map_name = this.geometry.name;
    this.state.room_mode = this.roomMode;
    this.state.room_state = 'active';
    this.brZone = initBrZoneState(this.geometry, this.state);
    if (this.roomMode === 'CONQUEST') {
      this.conquestState = createConquestState(this.geometry.spawns);
      this.state.tickets_a = this.conquestState.ticketsA;
      this.state.tickets_b = this.conquestState.ticketsB;
      for (const obj of this.conquestState.objectives) {
        const s = new ObjectiveState();
        s.id = obj.id;
        s.x = obj.x;
        s.y = obj.y;
        s.z = obj.z;
        s.radius = obj.radius;
        s.owner = obj.owner;
        s.capturing_team = obj.capturing_team;
        s.progress = obj.progress;
        s.contested = obj.contested;
        this.state.objectives.set(obj.id, s);
      }
    }

    this.rewind = this.allowRewindState({ maxRewindMs: 400 });
    this.rewind.attachAll(this.state.players, { fields: ['x', 'y', 'z', 'pitch'], mode: 'snapshot', interpolate: 'linear' });
    this.rewind.attachAll(this.state.players, { fields: ['health', 'is_crouching'], mode: 'snapshot', interpolate: 'step' });

    this.grenadeSim = new GrenadeSimulation(this.geometry);
    this.vehicleSimulation = new VehicleSimulation(this.geometry);
    this.syncVehiclesToSchema();
    const botFill = Number.isFinite(Number(options?.bots)) ? Math.max(0, Math.min(16, Number(options.bots))) : 6;
    this.botDirector = new HumanoidBotDirector(this.geometry, botFill);

    this.patchRate = 50; // 20 Hz Colyseus patch broadcast

    this.onMessage('fire', (client, raw) => this.handleFire(client, raw));
    this.onMessage('hit', () => { /* Authoritative RewindView only; ignore client hit claims. */ });
    this.onMessage('reload', (client) => this.handleReload(client));
    this.onMessage('select_weapon', (client, raw) => this.handleSelectWeapon(client, raw));
    this.onMessage('grenade', (client, raw) => this.handleGrenade(client, raw));
    this.onMessage('pickup_loot', (client, raw) => this.handlePickupLoot(client, raw));
    this.onMessage('vehicle_seat', (client, raw) => this.handleVehicleSeat(client, raw));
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
    this.clientBySession.set(client.sessionId, client);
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
    this.clientBySession.delete(client.sessionId);
    const rt = this.runtimeBySession.get(client.sessionId);
    if (rt) {
      rt.reloadTimer?.clear();
      const leaving = this.state.players.get(rt.username);
      if (leaving?.driving_vehicle) {
        this.exitVehicle(leaving, true);
        this.syncVehiclesToSchema();
      }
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
    invalidateDirectoryCache('warbots');
  }

  private isTeamMode(): boolean {
    return this.roomMode === 'TDM' || this.roomMode === 'CONQUEST';
  }

  private pickTeam(): string {
    if (this.isTeamMode()) {
      let a = 0;
      let b = 0;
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

    for (let i = 0; i < this.clients.length; i++) {
      this.stepHumanInput(this.clients[i], dt, now);
    }

    if (this.vehicleSimulation.needsStep) {
      this.stepVehicles(dt, now);
    }
    if (this.vehicleSimulation.needsStep || ++this.vehicleStepCounter % 3 === 0) {
      this.syncVehiclesToSchema();
    }

    this.zoneCenterScratch[0] = this.state.zone_x;
    this.zoneCenterScratch[1] = this.state.zone_z;
    this.botDirector.step(
      this.state.players as unknown as Map<string, BotActor>,
      this.roomMode,
      this.zoneCenterScratch,
      this.state.zone_radius,
      dt,
      now,
      (shot) => this.resolveBotShot(shot),
      this.conquestState?.objectives,
      (at) => this.isPointBlockedByVehicle(at),
    );

    this.stepGrenades(dt);
    if (this.roomMode === 'BR') {
      this.stepBattleRoyaleZone(dt);
    } else if (this.roomMode === 'CONQUEST' && this.conquestState) {
      stepConquest(this.conquestState, this.state.players.values(), dt);
      this.syncConquestState();
    }
    this.updateAliveCount();
  }

  private stepHumanInput(client: Client, dt: number, now: number): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p) return;

    const queue = this.inputs.get(client.sessionId);
    while (queue.size > MAX_PENDING_MOVEMENT_INPUTS) queue.next();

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
      while (queue.size > 0) queue.next();
      p.ack_input_sequence = queue.consumedCount;
      return;
    }

    if (p.driving_vehicle) {
      let latestDrive = queue.consumedCount;
      const count = Math.max(1, stepsDue);
      for (let i = 0; i < count; i++) {
        const input = stepsDue > 0 ? queue.next() : queue.latest;
        latestDrive = queue.consumedCount;
        if (!input) continue;
        this.vehicleSimulation.input(
          p as unknown as VehiclePlayer,
          {
            throttle: clamp(input.vehicle_throttle ?? 0, -1, 1),
            steer: clamp(input.vehicle_steer ?? 0, -1, 1),
            brake: (input.vehicle_brake ?? 0) > 0.5,
            gear: Number(input.vehicle_gear ?? 1) === 2 ? 2 : 1,
            vehicleIndex: Math.trunc(Number(input.vehicle_index ?? -1)),
            vehicleGeneration: Math.trunc(Number(input.vehicle_generation ?? 0)),
          },
          now,
        );
      }
      p.ack_input_sequence = latestDrive;
      rt.lastMovementAt = now;
      return;
    }

    let latestConsumed = queue.consumedCount;
    const totalSteps = Math.max(1, stepsDue);
    for (let i = 0; i < totalSteps; i++) {
      const rawInput = stepsDue > 0 ? queue.next() : queue.latest;
      latestConsumed = queue.consumedCount;
      const input = rawInput && inputIsFromStaleVehicleSeat(
        Number(rawInput.vehicle_index ?? -1),
        Number(rawInput.vehicle_generation ?? 0),
        p.vehicle_index,
        p.vehicle_generation,
      )
        ? undefined
        : rawInput;

      const yaw = clamp(input?.yaw ?? p.yaw, -Math.PI * 16, Math.PI * 16);
      const pitch = clamp(input?.pitch ?? p.pitch, -1.52, 1.52);
      const rawCrouch = (input?.crouch ?? 0) > 0.5;

      this.posScratch[0] = p.x;
      this.posScratch[1] = p.y;
      this.posScratch[2] = p.z;
      this.velScratch[0] = p.vx;
      this.velScratch[1] = p.vy;
      this.velScratch[2] = p.vz;

      this.moveInputScratch.move_x = input?.move_x ?? 0;
      this.moveInputScratch.move_z = input?.move_z ?? 0;
      this.moveInputScratch.yaw = yaw;
      this.moveInputScratch.jump = (input?.jump ?? 0) > 0.5;
      this.moveInputScratch.sprint = (input?.sprint ?? 0) > 0.5;
      this.moveInputScratch.crouch = rawCrouch;
      this.moveInputScratch.ads = (input?.ads ?? 0) > 0.5;
      this.moveInputScratch.weapon_id = p.weapon_id;

      this.slideScratch.slideTimer = rt.slideTimer;
      this.slideScratch.slideCooldown = rt.slideCooldown;
      this.slideScratch.slideDirX = rt.slideDirX;
      this.slideScratch.slideDirZ = rt.slideDirZ;
      this.slideScratch.coyoteTimer = rt.coyoteTimer;
      this.slideScratch.wasSprinting = rt.wasSprinting;
      this.slideScratch.wasCrouching = rt.wasCrouchingInput;

      const next = stepHumanoidMovement(
        this.geometry,
        this.posScratch,
        this.velScratch,
        p.is_crouching,
        this.moveInputScratch,
        dt,
        this.slideScratch,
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
      p.is_ads = !next.sliding && this.moveInputScratch.ads && !this.moveInputScratch.sprint;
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
    if (!rt || !p || p.is_dead || p.driving_vehicle || this.state.room_state === 'finished') return;

    const shotId = Number(raw?.shot_id ?? 0);
    if (!Number.isSafeInteger(shotId) || shotId <= p.last_shot_id) return;
    p.last_shot_id = shotId;

    const weapon = getWeapon(p.weapon_id);
    const now = Date.now();
    if (!weapon || now < rt.reloadUntil || p.ammo <= 0) return;
    if (now - rt.lastShotAt < (60000 / weapon.rpm) * 0.92) return;

    const eyeY = rt.isSliding ? 0.72 : (p.is_crouching ? 0.96 : 1.62);
    const serverEye: Vec3 = [p.x, p.y + eyeY, p.z];
    let origin = serverEye;
    if (Array.isArray(raw?.origin) && raw.origin.length >= 3) {
      const reqX = Number(raw.origin[0]);
      const reqY = Number(raw.origin[1]);
      const reqZ = Number(raw.origin[2]);
      if (Number.isFinite(reqX) && Number.isFinite(reqY) && Number.isFinite(reqZ)) {
        const dx = reqX - serverEye[0];
        const dy = reqY - serverEye[1];
        const dz = reqZ - serverEye[2];
        if (dx * dx + dy * dy + dz * dz <= 0.85 * 0.85) {
          const candidate: Vec3 = [reqX, reqY, reqZ];
          if (!this.geometry.rayBlocked(serverEye, candidate)) origin = candidate;
        }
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

    // Lag-compensated hitscan via RewindView
    const seen = this.rewind.lastSeenBy(client.sessionId, new RewindView());
    let bestTarget: PlayerState | undefined;
    let bestAlong = Infinity;
    let bestZone: HitZone = 'torso';

    for (const other of this.state.players.values()) {
      if (other.username === p.username || other.is_dead || other.driving_vehicle) continue;
      if (this.isTeamMode() && other.team === p.team) continue;
      const rewoundHealth = Number(seen.value(other, 'health'));
      if (Number.isFinite(rewoundHealth) && rewoundHealth <= 0) continue;
      const rx = Number(seen.value(other, 'x'));
      const ry = Number(seen.value(other, 'y'));
      const rz = Number(seen.value(other, 'z'));
      this.posScratch[0] = Number.isFinite(rx) ? rx : other.x;
      this.posScratch[1] = Number.isFinite(ry) ? ry : other.y;
      this.posScratch[2] = Number.isFinite(rz) ? rz : other.z;
      const rewoundCrouch = seen.value(other, 'is_crouching');
      const otherCrouching = typeof rewoundCrouch === 'boolean' ? rewoundCrouch : Boolean(other.is_crouching);
      const hit = traceSoldierHit(origin, endpoint, this.posScratch, otherCrouching);
      if (!hit) continue;
      const along = hit.fraction * weapon.range;
      if (along < bestAlong) {
        bestTarget = other;
        bestAlong = along;
        bestZone = hit.zone;
      }
    }

    this.geometry.traceInto(origin, endpoint, this.traceScratch);
    const wallAlong = this.traceScratch.hit ? this.traceScratch.fraction * weapon.range : Infinity;
    const vehicleHit = this.vehicleSimulation.rayHit(origin, endpoint, p.username);
    const vehicleAlong = vehicleHit ? vehicleHit.fraction * weapon.range : Infinity;
    let visualEnd: Vec3 = this.traceScratch.hit
      ? [this.traceScratch.point[0], this.traceScratch.point[1], this.traceScratch.point[2]]
      : endpoint;

    if (vehicleHit && vehicleAlong <= Math.min(wallAlong, bestAlong)) {
      visualEnd = [origin[0] + dir[0] * vehicleAlong, origin[1] + dir[1] * vehicleAlong, origin[2] + dir[2] * vehicleAlong];
      const dmg = computeWeaponDamage(p.weapon_id, vehicleAlong, 'torso');
      this.applyVehicleDamage(p, vehicleHit.id, dmg, client);
    } else if (bestTarget && bestAlong <= wallAlong) {
      const targetSid = this.sessionByUsername.get(bestTarget.username);
      const targetProtected = targetSid ? (this.runtimeBySession.get(targetSid)?.protectedUntil ?? 0) : 0;
      if (now >= targetProtected && !this.vehicleSimulation.blocksRay(origin, [origin[0] + dir[0] * bestAlong, origin[1] + dir[1] * bestAlong, origin[2] + dir[2] * bestAlong], p.username)) {
        visualEnd = [origin[0] + dir[0] * bestAlong, origin[1] + dir[1] * bestAlong, origin[2] + dir[2] * bestAlong];
        const dmg = computeWeaponDamage(p.weapon_id, bestAlong, bestZone);
        this.applyDamage(p, bestTarget, dmg, bestZone, client);
      }
    }

    this.broadcast('fire', { shooter: p.username, origin, hit: visualEnd, weapon: p.weapon_id, shot_id: shotId }, { except: client });
  }

  private resolveBotShot(shot: BotShotEvent): void {
    const shooter = this.state.players.get(shot.shooter);
    if (!shooter || shooter.is_dead || shooter.driving_vehicle || this.state.room_state === 'finished') return;

    this.geometry.traceInto(shot.origin, shot.endpoint, this.traceScratch);
    const dx = shot.endpoint[0] - shot.origin[0];
    const dy = shot.endpoint[1] - shot.origin[1];
    const dz = shot.endpoint[2] - shot.origin[2];
    const range = Math.hypot(dx, dy, dz) || 1;
    const wallAlong = this.traceScratch.hit ? this.traceScratch.fraction * range : Infinity;
    const hitPoint: Vec3 = this.traceScratch.hit
      ? [this.traceScratch.point[0], this.traceScratch.point[1], this.traceScratch.point[2]]
      : shot.endpoint;

    let bestTarget: PlayerState | undefined;
    let bestAlong = Infinity;
    let bestZone: HitZone = 'torso';
    for (const other of this.state.players.values()) {
      if (other.username === shooter.username || other.is_dead || other.driving_vehicle) continue;
      if (this.isTeamMode() && other.team === shooter.team) continue;
      this.posScratch[0] = other.x;
      this.posScratch[1] = other.y;
      this.posScratch[2] = other.z;
      const hit = traceSoldierHit(shot.origin, shot.endpoint, this.posScratch, other.is_crouching);
      if (!hit) continue;
      const along = hit.fraction * range;
      if (along < bestAlong) {
        bestTarget = other;
        bestAlong = along;
        bestZone = hit.zone;
      }
    }
    const vehicleHit = this.vehicleSimulation.rayHit(shot.origin, shot.endpoint, shooter.username);
    const vehicleAlong = vehicleHit ? vehicleHit.fraction * range : Infinity;
    if (vehicleHit && vehicleAlong <= Math.min(wallAlong, bestAlong)) {
      const dmg = Math.max(1, Math.round(computeWeaponDamage(shot.weapon, vehicleAlong, 'torso') * 0.5));
      this.applyVehicleDamage(shooter, vehicleHit.id, dmg);
    } else if (bestTarget && bestAlong <= wallAlong) {
      const targetSession = this.sessionByUsername.get(bestTarget.username);
      const targetRt = targetSession ? this.runtimeBySession.get(targetSession) : undefined;
      if (!targetRt || Date.now() >= targetRt.protectedUntil) {
        const dmgMult = bestTarget.is_bot ? 0.22 : 0.38;
        const dmg = Math.max(1, Math.round(computeWeaponDamage(shot.weapon, bestAlong, bestZone) * dmgMult));
        this.applyDamage(shooter, bestTarget, dmg, bestZone);
      }
    }
    this.broadcast('fire', { shooter: shooter.username, origin: shot.origin, hit: hitPoint, weapon: shot.weapon, shot_id: shot.shotId });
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
    const targetClient = targetSession ? this.clientBySession.get(targetSession) : undefined;
    targetClient?.send('damaged', { amount: rawDamage, zone, attacker: attacker?.username ?? 'STORM' });
    attackerClient?.send('hit_confirmed', { target: target.username, damage: rawDamage, zone });

    if (target.health > 0) {
      if (target.is_bot) {
        this.botDirector.onBotDamaged(target.username, attacker, Date.now());
      }
      return;
    }

    target.is_dead = true;
    target.deaths++;
    target.animation = 'death';
    if (this.roomMode === 'BR') target.alive_rank = this.countAlive() + 1;

    if (target.is_bot) {
      this.botDirector.markDead(target.username, Date.now());
    } else if (targetSession) {
      if (target.driving_vehicle) {
        this.exitVehicle(target, true);
      }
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
          void this.lock();
          this.updateRoomListing();
        }
      } else if (this.roomMode === 'CONQUEST' && this.conquestState) {
        awardConquestKill(this.conquestState, attacker.team);
        this.syncConquestState();
      } else if (this.roomMode === 'FFA' && attacker.kills >= 20) {
        this.state.winner = attacker.username;
        this.state.room_state = 'finished';
        void this.lock();
        this.updateRoomListing();
      }
    } else {
      this.broadcast('elimination', { killer: 'STORM', victim: target.username, weapon: 'zone', headshot: false });
    }
    this.checkBattleRoyaleWin();
  }

  private handleReload(client: Client): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    const weapon = p ? getWeapon(p.weapon_id) : undefined;
    if (!rt || !p || !weapon || p.is_dead || p.driving_vehicle || this.state.room_state === 'finished') return;
    if (p.ammo >= weapon.magazine || p.reserve_ammo <= 0 || Date.now() < rt.reloadUntil) return;
    const token = ++rt.reloadToken;
    const reloadingWeapon = p.weapon_id;
    rt.reloadUntil = Date.now() + weapon.reloadMs;
    rt.reloadTimer = this.clock.setTimeout(() => {
      if (rt.reloadToken !== token || p.is_dead || p.weapon_id !== reloadingWeapon) return;
      rt.reloadUntil = 0;
      const take = Math.min(weapon.magazine - p.ammo, p.reserve_ammo);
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
    if (!rt || !p || p.is_dead || p.driving_vehicle || this.state.room_state === 'finished') return;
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
    if (!rt || !p || p.is_dead || p.driving_vehicle || p.grenades <= 0 || this.state.room_state === 'finished') return;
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
    const activeGrenades = this.grenadeSim.grenades;
    for (let i = 0; i < activeGrenades.length; i++) {
      const g = activeGrenades[i];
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
    for (let i = 0; i < explosions.length; i++) {
      const exp = explosions[i];
      const state = this.state.grenade_projectiles.get(String(exp.id));
      if (state) {
        state.active = 0;
        this.clock.setTimeout(() => this.state.grenade_projectiles.delete(String(exp.id)), 200);
      }
      this.broadcast('explosion', { id: exp.id, pos: exp.position, kind: exp.kind });
      const owner = this.state.players.get(exp.owner);
      const ownerSession = owner ? this.sessionByUsername.get(owner.username) : undefined;
      const ownerClient = ownerSession ? this.clientBySession.get(ownerSession) : undefined;
      for (const target of this.state.players.values()) {
        if (target.is_dead || target.driving_vehicle) continue;
        if (owner && target.username !== owner.username && this.isTeamMode() && target.team === owner.team) continue;
        const dmg = grenadeDamageAt(exp.kind, exp.position, [target.x, target.y + 0.9, target.z], this.geometry);
        if (dmg > 0) this.applyDamage(owner, target, dmg, 'blast', ownerClient);
      }
      for (const vehicle of this.vehicleSimulation.states.values()) {
        if (vehicle.health <= 0) continue;
        const center: Vec3 = [vehicle.pos[0], vehicle.pos[1] + 1, vehicle.pos[2]];
        const dmg = grenadeDamageAt(exp.kind, exp.position, center, this.geometry);
        if (dmg > 0) this.applyVehicleDamage(owner, vehicle.id, Math.round(dmg * 1.8), ownerClient);
      }
    }
  }

  private handlePickupLoot(client: Client, raw: any): void {
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p || this.state.room_state === 'finished') return;
    const loot = tryPickupLoot(this.geometry, this.state, p, rt, String(raw?.id ?? ''));
    if (loot) {
      client.send('loot_picked', { id: loot.id, kind: loot.kind, item_id: loot.item_id });
    }
  }

  private stepBattleRoyaleZone(dt: number): void {
    stepBrZone(
      this.state,
      this.brZone,
      dt,
      (player) => {
        if (player.is_bot) return this.botZoneAccum.get(player.username) ?? 0;
        const sid = this.sessionByUsername.get(player.username);
        return sid ? (this.runtimeBySession.get(sid)?.zoneTickAccum ?? 0) : 0;
      },
      (player, nextAccum) => {
        if (player.is_bot) {
          this.botZoneAccum.set(player.username, nextAccum);
        } else {
          const sid = this.sessionByUsername.get(player.username);
          const rt = sid ? this.runtimeBySession.get(sid) : undefined;
          if (rt) rt.zoneTickAccum = nextAccum;
        }
      },
      (player, dmg) => this.applyDamage(undefined, player, dmg, 'zone'),
    );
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
    p.driving_vehicle = '';
    p.vehicle_index = -1;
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
    for (let i = 0; i < removed.length; i++) {
      this.state.players.delete(removed[i]);
      this.botZoneAccum.delete(removed[i]);
    }
    for (let i = 0; i < joined.length; i++) {
      const bot = new PlayerState();
      Object.assign(bot, joined[i]);
      this.state.players.set(bot.username, bot);
      for (let j = 0; j < this.clients.length; j++) this.clients[j].view?.add(bot);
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

  private syncConquestState(): void {
    const c = this.conquestState;
    if (!c) return;
    this.state.tickets_a = c.ticketsA;
    this.state.tickets_b = c.ticketsB;
    for (let i = 0; i < c.objectives.length; i++) {
      const obj = c.objectives[i];
      const s = this.state.objectives.get(obj.id);
      if (s) {
        s.owner = obj.owner;
        s.capturing_team = obj.capturing_team;
        s.progress = obj.progress;
        s.contested = obj.contested;
      }
    }
    if (c.roomState === 'finished' && this.state.room_state !== 'finished') {
      this.state.winner = c.winner;
      this.state.room_state = 'finished';
      void this.lock();
      this.updateRoomListing();
    }
  }

  private checkBattleRoyaleWin(): void {
    if (this.roomMode !== 'BR' || this.state.room_state !== 'active' || this.state.players.size < 2) return;
    let aliveCount = 0;
    let soleSurvivor: PlayerState | undefined;
    for (const p of this.state.players.values()) {
      if (!p.is_dead) {
        aliveCount++;
        soleSurvivor = p;
        if (aliveCount > 1) return;
      }
    }
    this.state.winner = soleSurvivor?.username ?? 'DRAW';
    if (soleSurvivor) soleSurvivor.alive_rank = 1;
    this.state.room_state = 'finished';
    void this.lock();
    this.updateRoomListing();
  }

  private updateRoomListing(): void {
    let bots = 0;
    for (const p of this.state.players.values()) if (p.is_bot) bots++;
    const display = this.roomDisplayName || `${this.geometry.name.toUpperCase()} (${this.roomMode})`;
    warbotsActiveRooms.set(this.roomId, {
      id: this.roomId,
      name: display,
      map: this.geometry.name,
      mode: this.roomMode,
      clients: this.clients.length,
      bots,
      maxClients: this.maxClients,
    });
    void this.setMetadata({
      game: 'warbots',
      room: this.roomKey,
      name: display,
      map: this.geometry.name,
      mode: this.roomMode,
      botCount: bots,
      roomState: this.state.room_state,
    });
    invalidateDirectoryCache('warbots');
  }

  private handleVehicleSeat(client: Client, raw: any): void {
    if (this.state.room_state === 'finished') return;
    const rt = this.runtimeBySession.get(client.sessionId);
    const p = rt ? this.state.players.get(rt.username) : undefined;
    if (!rt || !p || p.is_dead) return;

    const wantExit = raw?.enter === false || Boolean(p.driving_vehicle);
    if (wantExit) {
      if (p.driving_vehicle) {
        this.exitVehicle(p, false);
        this.syncVehiclesToSchema();
      }
      return;
    }

    const requestedId = String(raw?.id ?? '').trim();
    if (!requestedId) return;
    if (this.vehicleSimulation.enter(p as unknown as VehiclePlayer, requestedId, Date.now())) {
      p.is_crouching = false;
      p.is_ads = false;
      p.animation = 'drive';
      p.animation_code = 5;
      p.pose_time_ms = Date.now();
      rt.reloadToken++;
      rt.reloadTimer?.clear();
      rt.reloadUntil = 0;
      this.syncVehiclesToSchema();
    }
  }

  private exitVehicle(player: PlayerState, force = false): void {
    const vehicleId = player.driving_vehicle;
    const exited = force
      ? this.vehicleSimulation.forceExit(player as unknown as VehiclePlayer)
      : this.vehicleSimulation.exit(player as unknown as VehiclePlayer);
    if (!exited) return;
    const exitedVehicle = this.vehicleSimulation.states.get(vehicleId);
    player.vehicle_index = -1;
    player.vehicle_generation = exitedVehicle?.driverGeneration ?? player.vehicle_generation + 1;
    if (!player.is_dead) {
      player.animation = 'idle';
      player.animation_code = 0;
      player.animation_time = 0;
    }
  }

  private applyVehicleDamage(attacker: PlayerState | undefined, vehicleId: string, rawDamage: number, attackerClient?: Client): void {
    if (this.state.room_state === 'finished' || rawDamage <= 0) return;
    const vehicle = this.vehicleSimulation.states.get(vehicleId);
    if (!vehicle) return;
    if (attacker && this.isTeamMode() && vehicle.driver) {
      const driver = this.state.players.get(vehicle.driver);
      if (driver && driver.team === attacker.team && attacker.username !== driver.username) return;
    }
    const res = this.vehicleSimulation.damage(vehicleId, Math.trunc(rawDamage), Date.now());
    if (!res) return;
    attackerClient?.send('hit_confirmed', { target: vehicleId, damage: Math.trunc(rawDamage), zone: 'vehicle' });
    if (res.destroyed) {
      this.broadcast('explosion', { id: 0, pos: [vehicle.pos[0], vehicle.pos[1] + 0.8, vehicle.pos[2]], kind: 'vehicle' });
      if (res.driver) {
        const driver = this.state.players.get(res.driver);
        if (driver && !driver.is_dead) {
          this.applyDamage(attacker, driver, 999, 'blast', attackerClient);
        }
      }
      this.syncVehiclesToSchema();
    }
  }

  private stepVehicles(dt: number, nowMs: number): void {
    const roadkills = this.vehicleSimulation.step(
      dt,
      nowMs,
      this.state.players as unknown as Map<string, VehiclePlayer>,
    );
    for (const impact of this.vehicleSimulation.takeImpacts()) {
      this.broadcast('vehicle_impact', impact);
    }
    for (const vehicle of this.vehicleSimulation.states.values()) {
      const driver = this.state.players.get(vehicle.driver);
      if (!driver) continue;
      driver.vx = -Math.sin(vehicle.yaw) * vehicle.speed;
      driver.vy = 0;
      driver.vz = -Math.cos(vehicle.yaw) * vehicle.speed;
      driver.yaw = vehicle.yaw;
      driver.animation = 'drive';
      driver.animation_code = 5;
      if (Math.abs(vehicle.speed) > 0.01) driver.pose_time_ms = nowMs;
    }
    for (const rk of roadkills) {
      const driver = this.state.players.get(rk.driver);
      const target = this.state.players.get(rk.target);
      if (!driver || !target || target.is_dead) continue;
      if (this.isTeamMode() && driver.team === target.team) continue;
      const targetSid = this.sessionByUsername.get(target.username);
      if (targetSid && nowMs < (this.runtimeBySession.get(targetSid)?.protectedUntil ?? 0)) continue;
      const driverSid = this.sessionByUsername.get(driver.username);
      const driverClient = driverSid ? this.clientBySession.get(driverSid) : undefined;
      this.applyDamage(driver, target, 999, 'torso', driverClient);
    }
  }

  private syncVehiclesToSchema(): void {
    const states = this.vehicleSimulation.states;
    for (const id of [...this.state.vehicles.keys()]) {
      if (!states.has(id)) this.state.vehicles.delete(id);
    }
    for (const [id, snapshot] of states) {
      let v = this.state.vehicles.get(id);
      if (!v) {
        v = new VehicleState();
        this.state.vehicles.set(id, v);
      }
      v.id = id;
      v.x = snapshot.pos[0];
      v.y = snapshot.pos[1];
      v.z = snapshot.pos[2];
      v.yaw = snapshot.yaw;
      v.speed = snapshot.speed;
      v.health = snapshot.health;
      v.driver = snapshot.driver;
      v.gear = snapshot.gear;
      v.driver_generation = snapshot.driverGeneration;
    }
  }

  private isPointBlockedByVehicle(at: Vec3): boolean {
    for (const v of this.vehicleSimulation.states.values()) {
      if (v.health <= 0) continue;
      const dx = at[0] - v.pos[0];
      const dy = at[1] - v.pos[1];
      const dz = at[2] - v.pos[2];
      if (Math.abs(dy) < 2.6 && dx * dx + dz * dz < 3.4 * 3.4) return true;
    }
    return false;
  }
}
