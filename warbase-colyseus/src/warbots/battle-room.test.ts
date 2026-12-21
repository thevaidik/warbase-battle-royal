import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import test from 'node:test';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { ColyseusTestServer } from '@colyseus/testing';
import { WarBotsBattleRoom } from './battle-room.js';
import { WARBOTS_PROTOCOL_VERSION as GAME_PROTOCOL_VERSION } from './schema.js';
import { computeWeaponDamage } from './weapons.js';
import { traceSoldierHit } from './soldier-hitboxes.js';
import { loadWorldGeometry, WARBOTS_MAPS } from '../world-geometry.js';

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const addr = socket.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

async function createTestServer() {
  const port = await freePort();
  const server = new Server({ transport: new WebSocketTransport(), greet: false });
  server.define('warbots_battle', WarBotsBattleRoom);
  await server.listen(port, '127.0.0.1');
  return new ColyseusTestServer(server);
}

test('Weapons and humanoid hitboxes enforce headshot/limb multipliers', () => {
  const hitHead = traceSoldierHit([0, 1.62, -5], [0, 1.62, 5], [0, 0, 0], false);
  assert.equal(hitHead?.zone, 'head');

  const hitCrouchHead = traceSoldierHit([0, 0.96, -5], [0, 0.96, 5], [0, 0, 0], true);
  assert.equal(hitCrouchHead?.zone, 'head');

  const missAboveCrouch = traceSoldierHit([0, 1.62, -5], [0, 1.62, 5], [0, 0, 0], true);
  assert.equal(missAboveCrouch, null);

  assert.equal(computeWeaponDamage('ak47', 10, 'head'), 85);
  assert.equal(computeWeaponDamage('ak47', 10, 'torso'), 34);
  assert.ok(computeWeaponDamage('ak47', 10, 'limb') < 34);
});

test('Anti-cheat rejects legacy hit claims, enforces RPM/ammo, and resolves server-side RewindView hits', async () => {
  const colyseus = await createTestServer();
  try {
    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'cosmodrome', mode: 'FFA', bots: 0 });
    const shooter = await colyseus.connectTo(room, { username: 'Alpha', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });
    const victim = await colyseus.connectTo(room, { username: 'Bravo', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });

    const geo = loadWorldGeometry('cosmodrome', WARBOTS_MAPS)!;
    const s = geo.spawns[0];
    const pShooter = room.state.players.get('Alpha')!;
    const pVictim = room.state.players.get('Bravo')!;
    pShooter.x = s[0]; pShooter.y = s[1]; pShooter.z = s[2];
    pVictim.x = s[0]; pVictim.y = s[1]; pVictim.z = s[2] + 1.5;
    pVictim.armor = 0;
    pVictim.health = 100;

    const runtimeMap = (room as any).runtimeBySession as Map<string, { protectedUntil: number }>;
    for (const rt of runtimeMap.values()) rt.protectedUntil = 0;

    // Wait a patch so RewindView records Alpha/Bravo's updated test positions
    await room.waitForNextPatch();

    // 1. Forged client 'hit' message must NOT deal damage
    shooter.send('hit', { target: 'Bravo', damage: 999 });
    await room.waitForNextPatch();
    assert.equal(pVictim.health, 100);

    // 2. Real fire aimed at Bravo's head along +Z (yaw=0, pitch=0)
    await room.waitForNextSimulationTick();
    shooter.send('fire', { shot_id: 1, yaw: 0, pitch: 0, origin: [s[0], s[1] + 1.62, s[2]] });
    await room.waitForNextPatch();
    assert.equal(pShooter.ammo, 29);
    assert.equal(pVictim.health, 15); // 100 - 85 headshot

    // 3. Duplicate/stale shot_id rejected
    shooter.send('fire', { shot_id: 1, yaw: 0, pitch: 0, origin: [s[0], s[1] + 1.62, s[2]] });
    await room.waitForNextPatch();
    assert.equal(pShooter.ammo, 29);
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});

test('WarBots keeps ground free of loot crates (matching WarBase) and rejects bogus loot pickups', async () => {
  const geo = loadWorldGeometry('cosmodrome', WARBOTS_MAPS);
  assert.ok(geo && geo.spawns.length > 0);
  const colyseus = await createTestServer();
  try {
    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'cosmodrome', mode: 'TDM', bots: 1 });
    const client = await colyseus.connectTo(room, { username: 'RoyaleOne', protocol_version: GAME_PROTOCOL_VERSION });
    const player = room.state.players.get('RoyaleOne')!;
    assert.equal(room.state.loot.size, 0);

    const ammoBefore = player.reserve_ammo;
    client.send('pickup_loot', { id: 'loot_1' });
    await room.waitForNextPatch();
    assert.equal(player.reserve_ammo, ammoBefore);
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});

test('RewindView respects crouching posture, TDM blocks friendly fire, and reload cancels on switch', async () => {
  const colyseus = await createTestServer();
  try {
    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'cosmodrome', mode: 'TDM', bots: 0 });
    const a1 = await colyseus.connectTo(room, { username: 'Red1', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });
    const b1 = await colyseus.connectTo(room, { username: 'Blue1', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });
    const pA = room.state.players.get('Red1')!;
    const pB = room.state.players.get('Blue1')!;
    const geo = loadWorldGeometry('cosmodrome', WARBOTS_MAPS)!;
    const s = geo.spawns[0];

    const runtimeMap = (room as any).runtimeBySession as Map<string, { protectedUntil: number }>;
    for (const rt of runtimeMap.values()) rt.protectedUntil = 0;

    // Position Blue1 crouching in front of Red1 using real Colyseus binary input
    pA.team = 'A'; pB.team = 'B';
    pA.x = s[0]; pA.y = s[1]; pA.z = s[2];
    pB.x = s[0]; pB.y = s[1]; pB.z = s[2] + 1.5;
    pB.armor = 0; pB.health = 100;
    const bInput = (b1 as any).input({ mode: 'reliable' });
    bInput.data.move_x = 0; bInput.data.move_z = 0; bInput.data.yaw = 0; bInput.data.pitch = 0;
    bInput.data.jump = 0; bInput.data.sprint = 0; bInput.data.crouch = 1; bInput.data.ads = 0;
    bInput.send();
    await room.waitForNextPatch();
    await room.waitForNextPatch();
    assert.equal(pB.is_crouching, true);

    // Shot aimed at STANDING head height (1.62m) must MISS crouching Blue1
    a1.send('fire', { shot_id: 1, yaw: 0, pitch: 0, origin: [s[0], s[1] + 1.62, s[2]] });
    await room.waitForNextPatch();
    assert.equal(pB.health, 100);

    // Friendly fire check: make Blue1 same team -> shot at crouch head still does 0 dmg
    pB.team = 'A';
    await new Promise((r) => setTimeout(r, 130));
    a1.send('fire', { shot_id: 2, yaw: 0, pitch: 0, origin: [s[0], s[1] + 0.96, s[2]] });
    await room.waitForNextPatch();
    assert.equal(pB.health, 100);

    // Rapid-fire RPM anti-cheat rejects shot fired immediately (< 92ms for AK-47)
    const ammoBefore = pA.ammo;
    a1.send('fire', { shot_id: 3, yaw: 0, pitch: 0, origin: [s[0], s[1] + 1.62, s[2]] });
    await room.waitForNextPatch();
    assert.equal(pA.ammo, ammoBefore);

    // Reload then switch weapon immediately -> cancels reload & preserves sidearm ammo
    a1.send('reload');
    await room.waitForNextPatch();
    a1.send('select_weapon', { weapon: 'pistol' });
    await room.waitForNextPatch();
    assert.equal(pA.weapon_id, 'pistol');
    assert.equal(pA.ammo, 12);

    // Protocol mismatch must fail join
    await assert.rejects(() => colyseus.connectTo(room, { username: 'Old', protocol_version: 999 }));
    void b1;
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});

test('WarBots keeps WarBase modes only (rejects BR fallback) and finishes FFA at 20 eliminations', async () => {
  const colyseus = await createTestServer();
  try {
    const brFallback = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'cosmodrome', mode: 'BR', bots: 0 });
    assert.notEqual(brFallback.state.room_mode, 'BR');

    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'cosmodrome', mode: 'FFA', bots: 0 });
    await colyseus.connectTo(room, { username: 'Champ', protocol_version: GAME_PROTOCOL_VERSION });
    await colyseus.connectTo(room, { username: 'Target', protocol_version: GAME_PROTOCOL_VERSION });
    const champ = room.state.players.get('Champ')!;
    const target = room.state.players.get('Target')!;
    champ.kills = 19;
    target.health = 10;
    target.armor = 0;

    (room as any).applyDamage(champ, target, 25, 'torso');
    assert.equal(target.is_dead, true);
    assert.equal(champ.kills, 20);
    assert.equal(room.state.room_state, 'finished');
    assert.equal(room.state.winner, 'Champ');
    assert.equal(room.locked, true, 'Finished FFA room should lock cleanly');
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});

test('WarBots Conquest initializes objectives, captures flags, bleeds tickets, and blocks post-finish actions', async () => {
  const colyseus = await createTestServer();
  try {
    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'military_base', mode: 'CONQUEST', bots: 0 });
    const a1 = await colyseus.connectTo(room, { username: 'CapA', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });
    const b1 = await colyseus.connectTo(room, { username: 'DefB', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });
    assert.equal(room.state.objectives.size, 4);
    assert.equal(room.state.tickets_a, 500);
    assert.equal(room.state.tickets_b, 500);

    const pA = room.state.players.get('CapA')!;
    const pB = room.state.players.get('DefB')!;
    pA.team = 'A';
    pB.team = 'B';
    pB.armor = 0;

    const runtimeMap = (room as any).runtimeBySession as Map<string, { protectedUntil: number }>;
    for (const rt of runtimeMap.values()) rt.protectedUntil = 0;

    // Stand team A inside objective A and step simulation until captured
    const objA = room.state.objectives.get('A')!;
    pA.x = objA.x;
    pA.y = objA.y;
    pA.z = objA.z;
    pB.x = objA.x + 80;
    pB.y = objA.y;
    pB.z = objA.z;

    for (let i = 0; i < 60; i++) {
      (room as any).stepSimulation(50);
    }
    assert.equal(objA.capturing_team, 'A');
    assert.ok(objA.progress > 0 && objA.progress < 1);

    for (let i = 0; i < 80; i++) {
      (room as any).stepSimulation(50);
    }
    assert.equal(objA.owner, 'A');
    assert.equal(objA.capturing_team, '');
    assert.equal(objA.progress, 0);

    // Lethal kill deducts 1 ticket from victim's team B
    const ticketsBeforeKill = room.state.tickets_b;
    pA.x = objA.x; pA.y = objA.y; pA.z = objA.z;
    pB.x = objA.x; pB.y = objA.y; pB.z = objA.z + 1.5;
    pB.health = 50;
    await room.waitForNextPatch();
    a1.send('fire', { shot_id: 1, yaw: 0, pitch: 0, origin: [objA.x, objA.y + 1.62, objA.z] });
    await room.waitForNextPatch();
    assert.equal(pB.is_dead, true);
    assert.equal(room.state.tickets_b, ticketsBeforeKill - 1);

    // Exhaust team B tickets to finish Conquest cleanly and lock room
    for (let i = 0; i < 110; i++) {
      if (room.state.room_state === 'finished') break;
      if ((room as any).conquestState.ticketsB > 1) (room as any).conquestState.ticketsB = 1;
      (room as any).stepSimulation(50);
    }
    assert.equal(room.state.room_state, 'finished');
    assert.equal(room.state.winner, 'A');
    assert.equal(room.locked, true);

    // Post-finish action guard rejects reload/grenade/loot
    const grenadesBefore = pA.grenades;
    const weaponBefore = pA.weapon_id;
    a1.send('select_weapon', { weapon: 'pistol' });
    a1.send('grenade', { kind: 'frag', pos: [0, 1.5, 0], vel: [0, 1, 5] });
    await room.waitForNextPatch();
    assert.equal(pA.weapon_id, weaponBefore);
    assert.equal(pA.grenades, grenadesBefore);
    void b1;
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});

test('WarBots armored jeeps support seat entry, driving, roadkills, and explosive destruction', async () => {
  const colyseus = await createTestServer();
  try {
    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'industrial', mode: 'TDM', bots: 0 });
    const driverClient = await colyseus.connectTo(room, { username: 'Driver1', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });
    const shooterClient = await colyseus.connectTo(room, { username: 'Shooter1', protocol_version: GAME_PROTOCOL_VERSION, primary: 'm2010' });
    const victimClient = await colyseus.connectTo(room, { username: 'Victim1', protocol_version: GAME_PROTOCOL_VERSION, primary: 'ak47' });

    const driver = room.state.players.get('Driver1')!;
    const shooter = room.state.players.get('Shooter1')!;
    const victim = room.state.players.get('Victim1')!;
    shooter.team = 'B';
    victim.team = 'B';
    driver.team = 'A';

    assert.equal(room.state.vehicles.size, 2);
    const car = room.state.vehicles.get('CAR_0')!;
    assert.equal(car.health, 1200);

    // Must be close to enter
    driver.x = car.x + 20;
    driver.z = car.z;
    driverClient.send('vehicle_seat', { id: 'CAR_0', enter: true });
    await room.waitForNextPatch();
    assert.equal(driver.driving_vehicle, '');

    // Move next to car and enter
    driver.x = car.x + 1.5;
    driver.y = car.y;
    driver.z = car.z;
    driverClient.send('vehicle_seat', { id: 'CAR_0', enter: true });
    await room.waitForNextPatch();
    assert.equal(driver.driving_vehicle, 'CAR_0');
    assert.equal(driver.vehicle_index, 0);
    assert.equal(car.driver, 'Driver1');

    // Gunfire while driving is blocked
    const ammoWhileDriving = driver.ammo;
    driverClient.send('fire', { shot_id: 1, yaw: 0, pitch: 0, origin: [driver.x, driver.y + 1.6, driver.z] });
    await room.waitForNextPatch();
    assert.equal(driver.ammo, ammoWhileDriving);

    // Drive forward into Victim1 for roadkill via real Colyseus input stream
    (room as any).runtimeBySession.get(victimClient.sessionId).protectedUntil = 0;
    victim.x = car.x - Math.sin(car.yaw) * 4.5;
    victim.y = car.y;
    victim.z = car.z - Math.cos(car.yaw) * 4.5;
    const startZ = car.z;
    const driveInput = driverClient.input<any>({ mode: 'reliable' });
    for (let i = 0; i < 45; i++) {
      Object.assign(driveInput.data, {
        move_x: 0, move_z: 0, yaw: 0, pitch: 0, jump: 0, sprint: 0, crouch: 0, ads: 0,
        vehicle_throttle: 1, vehicle_steer: 0, vehicle_brake: 0, vehicle_gear: 2,
        vehicle_index: 0, vehicle_generation: driver.vehicle_generation,
      });
      driveInput.send();
      await new Promise((r) => setTimeout(r, 25));
      if (victim.is_dead) break;
    }
    assert.ok(Math.abs(car.z - startZ) > 2.5, `Expected jeep to drive forward from ${startZ}, now ${car.z}`);
    assert.equal(victim.is_dead, true, 'Expected high-speed jeep impact to eliminate enemy pedestrian');

    // Exit seat cleanly
    driverClient.send('vehicle_seat', { enter: false });
    await room.waitForNextPatch();
    assert.equal(driver.driving_vehicle, '');
    assert.equal(driver.vehicle_index, -1);

    // Re-enter and destroy jeep from enemy sniper fire -> kills driver too
    driver.x = car.x;
    driver.y = car.y;
    driver.z = car.z;
    driverClient.send('vehicle_seat', { id: 'CAR_0', enter: true });
    await room.waitForNextPatch();
    assert.equal(driver.driving_vehicle, 'CAR_0');

    shooter.x = car.x;
    shooter.y = car.y;
    shooter.z = car.z - 12;
    (room as any).vehicleSimulation.damage('CAR_0', 1150, Date.now());
    const dx = car.x - shooter.x;
    const dy = (car.y + 1.0) - (shooter.y + 1.62);
    const dz = car.z - shooter.z;
    const aimYaw = Math.atan2(dx, dz);
    const aimPitch = Math.atan2(dy, Math.hypot(dx, dz));
    shooterClient.send('fire', { shot_id: 1, yaw: aimYaw, pitch: aimPitch, origin: [shooter.x, shooter.y + 1.62, shooter.z] });
    await room.waitForNextPatch();

    assert.equal(car.health, 0);
    assert.equal(driver.is_dead, true, 'Expected exploding jeep to eliminate driver');
    assert.equal(driver.driving_vehicle, '');
    void shooterClient;
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});

test('WarBots player gunfire hits and eliminates enemy bots cleanly (no idle CPU burn when empty)', async () => {
  const colyseus = await createTestServer();
  try {
    const room = await colyseus.createRoom<WarBotsBattleRoom>('warbots_battle', { map: 'cosmodrome', mode: 'CONQUEST', bots: 6 });
    const timeBeforeIdle = room.state.match_time_s;
    (room as any).stepSimulation(50);
    assert.equal(room.state.match_time_s, timeBeforeIdle, 'Empty room must skip simulation work');

    const shooterClient = await colyseus.connectTo(room, { username: 'Hunter', protocol_version: GAME_PROTOCOL_VERSION, primary: 'm2010' });
    let hitCount = 0;
    let elimCount = 0;
    shooterClient.onMessage('hit_confirmed', () => { hitCount++; });
    shooterClient.onMessage('elimination', () => { elimCount++; });

    const shooter = room.state.players.get('Hunter')!;
    let enemyBot: any;
    for (const p of room.state.players.values()) {
      if (p.is_bot && p.team !== shooter.team) {
        enemyBot = p;
        break;
      }
    }
    assert.ok(enemyBot, 'Expected an enemy team bot to spawn');

    const geo = loadWorldGeometry('cosmodrome', WARBOTS_MAPS)!;
    const s = geo.spawns[0];
    shooter.x = s[0]; shooter.y = s[1]; shooter.z = s[2];
    enemyBot.x = s[0]; enemyBot.y = s[1]; enemyBot.z = s[2] + 8;
    enemyBot.is_crouching = false;

    await room.waitForNextPatch();
    await room.waitForNextSimulationTick();

    const origin: [number, number, number] = [shooter.x, shooter.y + 1.62, shooter.z];
    const targetHeadY = enemyBot.y + 1.62;
    const dx = enemyBot.x - origin[0];
    const dy = targetHeadY - origin[1];
    const dz = enemyBot.z - origin[2];
    const yaw = Math.atan2(dx, dz);
    const pitch = Math.asin(Math.max(-0.999, Math.min(0.999, dy / Math.hypot(dx, dy, dz))));

    shooterClient.send('fire', { shot_id: 1, yaw, pitch, origin });
    await room.waitForNextPatch();

    assert.ok(hitCount >= 1, `Expected hit_confirmed against bot, got ${hitCount}`);
    assert.equal(enemyBot.is_dead, true, `Expected M2010 headshot to kill enemy bot, health=${enemyBot.health}`);
    assert.ok(elimCount >= 1, `Expected elimination broadcast, got ${elimCount}`);
  } finally {
    await colyseus.cleanup();
    await colyseus.shutdown();
  }
});
