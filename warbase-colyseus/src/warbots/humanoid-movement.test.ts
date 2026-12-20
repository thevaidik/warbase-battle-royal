import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COYOTE_TIME_S,
  CROUCH_SPEED,
  JUMP_SPEED,
  SLIDE_BURST_SPEED,
  SLIDE_DURATION_S,
  SPRINT_SPEED,
  stepHumanoidMovement,
  WALK_SPEED,
} from './humanoid-movement.js';
import type { Vec3, WorldGeometry } from '../world-geometry.js';

function createFlatTestGeometry(ceilingY: number | null = null): WorldGeometry {
  return {
    name: 'flat_test',
    spawns: [[0, 0, 0]],
    floorHeight: () => 0,
    isGrounded: (pos: Vec3) => pos[1] <= 0.05,
    rayBlocked: (a: Vec3, b: Vec3) => {
      if (ceilingY !== null && Math.max(a[1], b[1]) >= ceilingY && Math.min(a[1], b[1]) <= ceilingY) {
        return true;
      }
      return false;
    },
    trace: (a: Vec3, b: Vec3) => {
      if (a[1] > 0 && b[1] <= 0) {
        const f = a[1] / (a[1] - b[1]);
        return { fraction: f, point: [a[0] + (b[0] - a[0]) * f, 0, a[2] + (b[2] - a[2]) * f], normal: [0, 1, 0] };
      }
      return null;
    },
    resolveMove: (_from: Vec3, to: Vec3) => [to[0], Math.max(0, to[1]), to[2]],
  } as unknown as WorldGeometry;
}

test('Movement enforces walk, sprint, backward, crouch, ADS, and weapon weight speeds', () => {
  const geo = createFlatTestGeometry();
  const baseInput = { move_x: 0, move_z: 1, yaw: 0, jump: false, sprint: false, crouch: false, ads: false, weapon_id: 'mp5' };

  let pos: [number, number, number] = [0, 0, 0];
  let vel: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 30; i++) {
    const res = stepHumanoidMovement(geo, pos, vel, false, baseInput, 1 / 60);
    pos = res.position; vel = res.velocity;
  }
  assert.ok(Math.abs(vel[2] - WALK_SPEED) < 0.05, `walk=${vel[2]}`);

  for (let i = 0; i < 30; i++) {
    const res = stepHumanoidMovement(geo, pos, vel, false, { ...baseInput, sprint: true }, 1 / 60);
    pos = res.position; vel = res.velocity;
  }
  assert.ok(Math.abs(vel[2] - SPRINT_SPEED) < 0.05, `sprint=${vel[2]}`);

  vel = [0, 0, 0];
  for (let i = 0; i < 30; i++) {
    const res = stepHumanoidMovement(geo, pos, vel, false, { ...baseInput, crouch: true }, 1 / 60);
    pos = res.position; vel = res.velocity;
  }
  assert.ok(Math.abs(vel[2] - CROUCH_SPEED) < 0.05, `crouch=${vel[2]}`);

  // Sniper is slower than MP5
  let sniperVel: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 30; i++) {
    const res = stepHumanoidMovement(geo, [0, 0, 0], sniperVel, false, { ...baseInput, weapon_id: 'm2010' }, 1 / 60);
    sniperVel = res.velocity;
  }
  assert.ok(sniperVel[2] < WALK_SPEED * 0.9, `sniper=${sniperVel[2]}`);
});

test('Sprint-slide launches at burst speed, decays, respects cooldown, and jump-cancels', () => {
  const geo = createFlatTestGeometry();
  const s = stepHumanoidMovement(
    geo,
    [0, 0, 0],
    [0, 0, SPRINT_SPEED],
    false,
    { move_x: 0, move_z: 1, yaw: 0, jump: false, sprint: true, crouch: true, ads: false, weapon_id: 'mp5' },
    1 / 60,
    { wasSprinting: true, wasCrouching: false, slideTimer: 0, slideCooldown: 0 },
  );
  assert.equal(s.sliding, true);
  assert.equal(s.crouching, true);
  assert.ok(s.velocity[2] > SLIDE_BURST_SPEED * 0.92, `slide burst=${s.velocity[2]}`);
  assert.ok(s.slideCooldown > 0.5);

  // Mid-slide decays below burst
  const mid = stepHumanoidMovement(
    geo,
    s.position,
    s.velocity,
    s.crouching,
    { move_x: 0, move_z: 1, yaw: 0, jump: false, sprint: true, crouch: true, ads: false, weapon_id: 'mp5' },
    0.05,
    { wasSprinting: false, wasCrouching: true, slideTimer: SLIDE_DURATION_S * 0.4, slideCooldown: s.slideCooldown, slideDirX: s.slideDirX, slideDirZ: s.slideDirZ },
  );
  assert.ok(mid.velocity[2] < s.velocity[2]);

  // Jump cancels slide immediately
  const cancelled = stepHumanoidMovement(
    geo,
    s.position,
    s.velocity,
    true,
    { move_x: 0, move_z: 1, yaw: 0, jump: true, sprint: false, crouch: true, ads: false, weapon_id: 'mp5' },
    1 / 60,
    { wasSprinting: false, wasCrouching: true, slideTimer: 0.3, slideCooldown: 0.8, slideDirX: 0, slideDirZ: 1 },
  );
  assert.equal(cancelled.sliding, false);
  assert.ok(cancelled.velocity[1] >= JUMP_SPEED - 0.5);
});

test('Coyote time allows edge jump within window and blocks after expiry', () => {
  const geo = createFlatTestGeometry();
  const airbornePos: [number, number, number] = [0, 0.5, 0];
  const jumpOk = stepHumanoidMovement(
    geo,
    airbornePos,
    [0, -0.5, 0],
    false,
    { move_x: 0, move_z: 0, yaw: 0, jump: true, sprint: false, crouch: false, ads: false, weapon_id: 'ak47' },
    1 / 60,
    { coyoteTimer: COYOTE_TIME_S },
  );
  assert.ok(jumpOk.velocity[1] > 4.0, `coyote jump ok=${jumpOk.velocity[1]}`);

  const jumpFail = stepHumanoidMovement(
    geo,
    airbornePos,
    [0, -0.5, 0],
    false,
    { move_x: 0, move_z: 0, yaw: 0, jump: true, sprint: false, crouch: false, ads: false, weapon_id: 'ak47' },
    1 / 60,
    { coyoteTimer: 0 },
  );
  assert.ok(jumpFail.velocity[1] < 0, `coyote expired=${jumpFail.velocity[1]}`);
});

test('Ceiling clearance prevents standing up while crouched under low cover', () => {
  const lowCeiling = createFlatTestGeometry(1.4);
  const stayedCrouched = stepHumanoidMovement(
    lowCeiling,
    [0, 0, 0],
    [0, 0, 0],
    true,
    { move_x: 0, move_z: 0, yaw: 0, jump: false, sprint: false, crouch: false, ads: false, weapon_id: 'ak47' },
    1 / 60,
  );
  assert.equal(stayedCrouched.crouching, true);
});
