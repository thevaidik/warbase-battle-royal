import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanoidBotDirector, type BotActor, type BotShotEvent } from './bot-ai.js';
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
