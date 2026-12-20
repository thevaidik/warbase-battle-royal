import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanoidBotDirector, prewarmHumanoidNavigation, type BotActor, type BotShotEvent } from './bot-ai.js';
import type { Vec3, WorldGeometry } from '../world-geometry.js';

function createOpenArena(): WorldGeometry {
  return {
    name: 'open_arena',
    spawns: [[0, 0, 0], [10, 0, 0], [-10, 0, 0], [0, 0, 10]],
    floorHeight: () => 0,
    isGrounded: (p: Vec3) => p[1] <= 0.05,
    rayBlocked: () => false,
    trace: () => null,
    resolveMove: (_f: Vec3, t: Vec3) => [t[0], Math.max(0, t[1]), t[2]],
  } as unknown as WorldGeometry;
}

function makeHuman(name: string, x: number, z: number, team = 'A'): BotActor {
  return {
    username: name, x, y: 0, z, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0,
    health: 100, armor: 0, kills: 0, deaths: 0, team,
    is_dead: false, is_crouching: false, is_bot: false,
    weapon_id: 'ak47', ammo: 30, reserve_ammo: 90,
    animation: 'idle', animation_code: 0, animation_time: 0,
  };
}

test('Bot director fills BR/TDM rosters cleanly and balances TDM teams', () => {
  const dir = new HumanoidBotDirector(createOpenArena(), 6);
  const players = new Map<string, BotActor>();
  players.set('Human1', makeHuman('Human1', 0, 0, 'A'));

  const res = dir.syncRoster(players, 'TDM', 1000);
  assert.equal(res.joined.length, 5);
  let teamA = 0, teamB = 0;
  for (const b of res.joined) {
    assert.ok(!b.username.includes('[BOT]Spectre'), 'Typo in bot callsign');
    if (b.team === 'A') teamA++; else if (b.team === 'B') teamB++;
  }
  assert.ok(Math.abs(teamA - teamB) <= 1);
});

test('Bots sprint back into BR safe zone and fire only with unobstructed LOS', () => {
  const dir = new HumanoidBotDirector(createOpenArena(), 2);
  const players = new Map<string, BotActor>();
  const human = makeHuman('Target', 0, 12, 'A');
  players.set('Target', human);

  const { joined } = dir.syncRoster(players, 'BR', 1000);
  assert.equal(joined.length, 1);
  const bot = joined[0];
  players.set(bot.username, bot);

  // Place bot far outside safe zone -> should sprint toward center
  bot.x = 50; bot.z = 0;
  const shots: BotShotEvent[] = [];
  dir.step(players, 'BR', [0, 0], 15, 0.05, 2500, (s) => shots.push(s));
  assert.equal(bot.animation, 'sprint');
  assert.ok(bot.x < 50, 'Bot should sprint back toward safe zone');

  // Place bot inside safe zone facing target -> should fire
  bot.x = 0; bot.z = 0;
  for (let i = 0; i < 10; i++) {
    dir.step(players, 'BR', [0, 0], 40, 0.05, 3000 + i * 200, (s) => shots.push(s));
  }
  assert.ok(shots.length >= 1, 'Expected bot to fire with clear LOS');
  assert.equal(shots[0].target, 'Target');
});

function segmentHitsBox(
  a: Vec3,
  b: Vec3,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const mins = [minX, minY, minZ];
  const maxs = [maxX, maxY, maxZ];
  for (let axis = 0; axis < 3; axis++) {
    const d = b[axis] - a[axis];
    if (Math.abs(d) < 1e-8) {
      if (a[axis] < mins[axis] || a[axis] > maxs[axis]) return false;
      continue;
    }
    const inv = 1 / d;
    let tNear = (mins[axis] - a[axis]) * inv;
    let tFar = (maxs[axis] - a[axis]) * inv;
    if (tNear > tFar) { const tmp = tNear; tNear = tFar; tFar = tmp; }
    t0 = Math.max(t0, tNear);
    t1 = Math.min(t1, tFar);
    if (t0 > t1) return false;
  }
  return t0 <= t1;
}

function createWalledArena(): WorldGeometry {
  const isBlocked = (a: Vec3, b: Vec3): boolean =>
    segmentHitsBox(a, b, -5, 5, 0, 2.6, -1.2, 1.2);
  return {
    name: 'walled_test_arena',
    navStep: 3,
    spawns: [[-12, 0, -12], [12, 0, 12], [-12, 0, 12], [12, 0, -12]],
    floorHeight: () => 0,
    isGrounded: (p: Vec3) => p[1] <= 0.05,
    rayBlocked: isBlocked,
    trace: (from: Vec3, to: Vec3) => {
      // Vertical downward rays hit ground plane y = 0 or top of wall box
      if (to[1] < from[1] && Math.abs(from[0] - to[0]) < 0.01 && Math.abs(from[2] - to[2]) < 0.01) {
        const insideWallXZ = from[0] >= -5 && from[0] <= 5 && from[2] >= -1.2 && from[2] <= 1.2;
        const hitY = insideWallXZ ? 2.6 : 0;
        if (from[1] >= hitY && to[1] <= hitY) {
          const frac = (from[1] - hitY) / Math.max(0.001, from[1] - to[1]);
          return { fraction: frac, normal: [0, 1, 0], point: [from[0], hitY, from[2]] };
        }
        return null;
      }
      if (isBlocked(from, to)) {
        return { fraction: 0.5, normal: [0, 0, 1], point: [(from[0] + to[0]) * 0.5, (from[1] + to[1]) * 0.5, (from[2] + to[2]) * 0.5] };
      }
      return null;
    },
    resolveMove: (_f: Vec3, t: Vec3) => {
      const hitsWall = (x: number, y: number, z: number) =>
        x >= -5.2 && x <= 5.2 && z >= -1.4 && z <= 1.4 && y < 2.6;
      const ny = Math.max(0, t[1]);
      if (!hitsWall(t[0], ny, t[2])) return [t[0], ny, t[2]];
      if (!hitsWall(t[0], ny, _f[2])) return [t[0], ny, _f[2]];
      if (!hitsWall(_f[0], ny, t[2])) return [_f[0], ny, t[2]];
      return [_f[0], ny, _f[2]];
    },
  } as unknown as WorldGeometry;
}

test('onBotDamaged alerts bot to turn toward flanker behind it and return fire', () => {
  const dir = new HumanoidBotDirector(createOpenArena(), 2);
  const players = new Map<string, BotActor>();
  const attacker = makeHuman('Flanker', 0, -14, 'A');
  players.set(attacker.username, attacker);

  const { joined } = dir.syncRoster(players, 'TDM', 1000);
  const bot = joined[0];
  players.set(bot.username, bot);
  bot.team = 'B';
  bot.x = 0; bot.z = 0;
  bot.yaw = 0; // Facing +Z, away from attacker at -Z

  // Attacker is outside forward FOV (>13m behind) until damage arrives
  dir.onBotDamaged(bot.username, attacker, 1100);

  const shots: BotShotEvent[] = [];
  for (let i = 0; i < 25; i++) {
    dir.step(players, 'TDM', [0, 0], 60, 0.05, 1150 + i * 75, (s) => shots.push(s));
  }
  assert.ok(Math.abs(bot.yaw) > 2.0, `Expected bot yaw (~PI) toward -Z attacker, got ${bot.yaw}`);
  assert.ok(shots.some((s) => s.target === 'Flanker'), 'Expected alerted bot to return fire at Flanker');
});

test('Damaged bot routes via cached A* NavGraph to blocked-LOS cover and crouches', () => {
  const world = createWalledArena();
  const nodes = prewarmHumanoidNavigation(world);
  assert.ok(nodes.length >= 20, `Expected prewarmed NavGraph nodes, got ${nodes.length}`);

  const dir = new HumanoidBotDirector(world, 2);
  const players = new Map<string, BotActor>();
  const enemy = makeHuman('Enemy', 0, 11, 'A');
  players.set(enemy.username, enemy);

  const { joined } = dir.syncRoster(players, 'TDM', 1000);
  const bot = joined[0];
  players.set(bot.username, bot);
  bot.team = 'B';
  bot.x = 8; bot.z = 6; // In open view of enemy at (0, 11)
  bot.yaw = Math.atan2(enemy.x - bot.x, enemy.z - bot.z);
  bot.health = 24; // Low HP triggers TAKE_COVER
  bot.ammo = 4;

  let crouchedBehindCover = false;
  for (let i = 0; i < 110; i++) {
    dir.step(players, 'TDM', [0, 0], 60, 0.05, 1100 + i * 50, () => {});
    const eye: Vec3 = [bot.x, bot.y + 1.4, bot.z];
    const enemyEye: Vec3 = [enemy.x, enemy.y + 1.4, enemy.z];
    if (bot.is_crouching && world.rayBlocked(eye, enemyEye)) {
      crouchedBehindCover = true;
      break;
    }
  }
  assert.ok(
    crouchedBehindCover,
    `Expected low-HP bot to take blocked-LOS cover behind wall and crouch (pos=${bot.x.toFixed(1)},${bot.z.toFixed(1)}, crouch=${bot.is_crouching})`,
  );
});

test('Bot transitions into SEARCH pursuit toward lastKnown when enemy ducks behind wall', () => {
  const world = createWalledArena();
  const dir = new HumanoidBotDirector(world, 2);
  const players = new Map<string, BotActor>();
  const enemy = makeHuman('Runner', 7, 8, 'A');
  players.set(enemy.username, enemy);

  const { joined } = dir.syncRoster(players, 'TDM', 1000);
  const bot = joined[0];
  players.set(bot.username, bot);
  bot.team = 'B';
  bot.x = 7; bot.z = -4;
  bot.yaw = 0; // Seeing Runner along +Z
  bot.health = 100;

  // Step while visible so memory latches
  for (let i = 0; i < 6; i++) {
    dir.step(players, 'TDM', [0, 0], 60, 0.05, 1100 + i * 50, () => {});
  }

  // Runner ducks behind wall to (-2, 6) out of LOS
  enemy.x = -2;
  enemy.z = 6;
  const startZ = bot.z;
  for (let i = 0; i < 20; i++) {
    dir.step(players, 'TDM', [0, 0], 60, 0.05, 1500 + i * 50, () => {});
  }

  assert.ok(bot.z > startZ + 1.0, `Expected SEARCH pursuit to advance toward wall/lastKnown (startZ=${startZ}, nowZ=${bot.z})`);
});

