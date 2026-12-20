import assert from 'node:assert/strict';
import test from 'node:test';
import { computeWeaponDamage, WEAPONS } from './weapons.js';
import { traceSoldierHit } from './soldier-hitboxes.js';
import { grenadeDamageAt, GrenadeSimulation, validateGrenadeLaunch } from '../grenade-simulation.js';
import type { Vec3, WorldGeometry } from '../world-geometry.js';

function createBoxRoomGeometry(wallAtZ: number | null = null): WorldGeometry {
  return {
    name: 'box_test',
    spawns: [[0, 0, 0]],
    floorHeight: () => 0,
    isGrounded: (p: Vec3) => p[1] <= 0.05,
    rayBlocked: (a: Vec3, b: Vec3) => {
      if (wallAtZ !== null && ((a[2] < wallAtZ && b[2] > wallAtZ) || (a[2] > wallAtZ && b[2] < wallAtZ))) {
        return true;
      }
      return false;
    },
    trace: (a: Vec3, b: Vec3) => {
      if (a[1] > 0 && b[1] <= 0) {
        const f = a[1] / (a[1] - b[1]);
        return { fraction: f, point: [a[0] + (b[0] - a[0]) * f, 0, a[2] + (b[2] - a[2]) * f], normal: [0, 1, 0] };
      }
      if (wallAtZ !== null && ((a[2] < wallAtZ && b[2] > wallAtZ) || (a[2] > wallAtZ && b[2] < wallAtZ))) {
        const f = (wallAtZ - a[2]) / (b[2] - a[2]);
        return { fraction: f, point: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, wallAtZ], normal: [0, 0, a[2] < wallAtZ ? -1 : 1] };
      }
      return null;
    },
    resolveMove: (_f: Vec3, t: Vec3) => [t[0], Math.max(0, t[1]), t[2]],
  } as unknown as WorldGeometry;
}

test('All weapons have valid ballistic specs and monotonic damage falloff', () => {
  for (const [id, spec] of Object.entries(WEAPONS)) {
    assert.ok(spec.damage > 0 && spec.rpm > 0 && spec.magazine > 0, `${id} invalid stats`);
    assert.ok(spec.muzzleVelocity > 80 && spec.gravityScale > 0, `${id} invalid ballistics`);
    const near = computeWeaponDamage(id, 5, 'torso');
    const mid = computeWeaponDamage(id, (spec.falloffStart + spec.falloffEnd) * 0.5, 'torso');
    const far = computeWeaponDamage(id, spec.falloffEnd + 10, 'torso');
    assert.ok(near >= mid && mid >= far, `${id} falloff not monotonic: ${near}/${mid}/${far}`);
    assert.ok(computeWeaponDamage(id, 10, 'head') > near, `${id} head > torso`);
    assert.ok(computeWeaponDamage(id, 10, 'limb') < near, `${id} limb < torso`);
  }
});

test('Soldier hitbox covers torso, limbs, standing head, and crouch head accurately', () => {
  assert.equal(traceSoldierHit([0, 1.62, -5], [0, 1.62, 5], [0, 0, 0], false)?.zone, 'head');
  assert.equal(traceSoldierHit([0, 1.15, -5], [0, 1.15, 5], [0, 0, 0], false)?.zone, 'torso');
  assert.equal(traceSoldierHit([0, 0.35, -5], [0, 0.35, 5], [0, 0, 0], false)?.zone, 'limb');
  assert.equal(traceSoldierHit([0, 0.96, -5], [0, 0.96, 5], [0, 0, 0], true)?.zone, 'head');
  assert.equal(traceSoldierHit([0, 1.62, -5], [0, 1.62, 5], [0, 0, 0], true), null);
});

test('Grenade validation enforces cooldown, speed, distance, ammo, and wall checks', () => {
  const geo = createBoxRoomGeometry(2.0);
  const ok = validateGrenadeLaunch(
    { owner: 'A', kind: 'frag', position: [0, 1.5, 0.8], velocity: [0, 4, 15] },
    [0, 0, 0], [0, 1.62, 0], 'frag', 0, 5000, 2, geo,
  );
  assert.equal(ok, true);

  // Blocked through wall at z=2.0
  assert.equal(validateGrenadeLaunch(
    { owner: 'A', kind: 'frag', position: [0, 1.5, 2.8], velocity: [0, 4, 10] },
    [0, 0, 0], [0, 1.62, 0], 'frag', 0, 5000, 2, geo,
  ), false);

  // Cooldown < 1000ms
  assert.equal(validateGrenadeLaunch(
    { owner: 'A', kind: 'frag', position: [0, 1.5, 0.8], velocity: [0, 4, 10] },
    [0, 0, 0], [0, 1.62, 0], 'frag', 4500, 5000, 2, geo,
  ), false);

  // Speed > 30
  assert.equal(validateGrenadeLaunch(
    { owner: 'A', kind: 'frag', position: [0, 1.5, 0.8], velocity: [0, 0, 45] },
    [0, 0, 0], [0, 1.62, 0], 'frag', 0, 5000, 2, geo,
  ), false);

  // Zero grenades left
  assert.equal(validateGrenadeLaunch(
    { owner: 'A', kind: 'frag', position: [0, 1.5, 0.8], velocity: [0, 4, 10] },
    [0, 0, 0], [0, 1.62, 0], 'frag', 0, 5000, 0, geo,
  ), false);
});

test('Grenade bounces deterministically, detonates on fuse, and walls block blast damage', () => {
  const geo = createBoxRoomGeometry(2.0);
  const sim = new GrenadeSimulation(geo);
  sim.launch({ owner: 'A', kind: 'frag', position: [0, 1.5, 0], velocity: [0, 0, 5] });
  let exploded = 0;
  for (let i = 0; i < 190; i++) {
    const exps = sim.step(1 / 60);
    exploded += exps.length;
  }
  assert.equal(exploded, 1);

  assert.ok(grenadeDamageAt('frag', [0, 1, 0], [0, 1, 1], geo) > 60);
  assert.equal(grenadeDamageAt('frag', [0, 1, 0], [0, 1, 3], geo), 0); // wall at z=2 blocks damage
});
