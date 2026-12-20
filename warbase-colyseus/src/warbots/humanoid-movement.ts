import type { Vec3, WorldGeometry } from '../world-geometry.js';
import { getWeapon } from './weapons.js';

export const PLAYER_RADIUS = 0.40;
export const STAND_HEIGHT = 1.80;
export const CROUCH_HEIGHT = 1.00;
export const SLIDE_HEIGHT = 0.85;
export const WALK_SPEED = 6.20;
export const BACKWARD_MULT = 0.60;
export const SPRINT_SPEED = 8.80;
export const SLIDE_BURST_SPEED = 11.40;
export const SLIDE_DURATION_S = 0.55;
export const SLIDE_COOLDOWN_S = 1.15;
export const CROUCH_SPEED = 2.50;
export const ADS_SPEED = 4.00;
export const GRAVITY = 15.328;
export const JUMP_SPEED = 6.20;
export const GROUND_ACCEL = 40.0;
export const GROUND_DECEL = 55.0;
export const AIR_ACCEL = 22.0;
export const COYOTE_TIME_S = 0.12;

export interface HumanoidMoveInput {
  move_x: number; // -1..1 right
  move_z: number; // -1..1 forward
  yaw: number;
  jump: boolean;
  sprint: boolean;
  crouch: boolean;
  ads: boolean;
  weapon_id: string;
}

export interface HumanoidMoveExtras {
  slideTimer?: number;
  slideCooldown?: number;
  slideDirX?: number;
  slideDirZ?: number;
  coyoteTimer?: number;
  wasSprinting?: boolean;
  wasCrouching?: boolean;
}

export interface HumanoidMoveState {
  position: [number, number, number];
  velocity: [number, number, number];
  crouching: boolean;
  grounded: boolean;
  sliding: boolean;
  sprinting: boolean;
  slideTimer: number;
  slideCooldown: number;
  slideDirX: number;
  slideDirZ: number;
  coyoteTimer: number;
}

function clampAxis(v: number): number {
  return Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
}

function canStandAt(geometry: WorldGeometry, feet: Vec3): boolean {
  const probeStart: Vec3 = [feet[0], feet[1] + 0.5, feet[2]];
  const probeEnd: Vec3 = [feet[0], feet[1] + STAND_HEIGHT + 0.05, feet[2]];
  return !geometry.rayBlocked(probeStart, probeEnd);
}

/**
 * Deterministic Bullet-Force-tuned capsule movement matching Unity FirstPersonController.
 * Enforces max speed, sprint-slide, coyote time, counter-strafe accel/decel,
 * weapon weight, crouch ceiling clearance, and BVH wall/floor contacts.
 */
export function stepHumanoidMovement(
  geometry: WorldGeometry,
  pos: Vec3,
  vel: Vec3,
  wasCrouching: boolean,
  input: HumanoidMoveInput,
  dt: number,
  extras?: HumanoidMoveExtras,
): HumanoidMoveState {
  const safeDt = Math.min(0.05, Math.max(0.001, dt));
  const mx = clampAxis(input.move_x);
  const mz = clampAxis(input.move_z);
  const yaw = Number.isFinite(input.yaw) ? input.yaw : 0;

  let slideTimer = Math.max(0, extras?.slideTimer ?? 0);
  let slideCooldown = Math.max(0, extras?.slideCooldown ?? 0);
  let slideDirX = extras?.slideDirX ?? 0;
  let slideDirZ = extras?.slideDirZ ?? 1;
  let coyoteTimer = Math.max(0, extras?.coyoteTimer ?? 0);
  const prevCrouching = extras?.wasCrouching ?? wasCrouching;
  const prevSprinting = extras?.wasSprinting ?? false;

  const prevHeight = slideTimer > 0 ? SLIDE_HEIGHT : (wasCrouching ? CROUCH_HEIGHT : STAND_HEIGHT);
  const wasGrounded = geometry.isGrounded(pos, PLAYER_RADIUS, prevHeight) && vel[1] <= 0.05;
  if (wasGrounded) {
    coyoteTimer = COYOTE_TIME_S;
  } else {
    coyoteTimer = Math.max(0, coyoteTimer - safeDt);
  }
  slideCooldown = Math.max(0, slideCooldown - safeDt);

  // Forward in Unity/Colyseus yaw=0 is +Z, right is +X (yaw rotates clockwise around +Y)
  const sinYaw = Math.sin(yaw);
  const cosYaw = Math.cos(yaw);
  const fwdX = sinYaw;
  const fwdZ = cosYaw;
  const rightX = cosYaw;
  const rightZ = -sinYaw;

  const crouchJustPressed = input.crouch && !prevCrouching;
  let sliding = slideTimer > 0;
  let crouching = input.crouch;

  // Trigger tactical sprint-slide on crouch edge while sprinting and grounded
  if (!sliding && crouchJustPressed && (prevSprinting || (input.sprint && mz > 0.25 && Math.abs(mx) < 0.7)) && wasGrounded && slideCooldown <= 0) {
    sliding = true;
    crouching = true;
    slideTimer = SLIDE_DURATION_S;
    slideCooldown = SLIDE_COOLDOWN_S;
    slideDirX = fwdX;
    slideDirZ = fwdZ;
  }

  if (sliding) {
    slideTimer = Math.max(0, slideTimer - safeDt);
    if (slideTimer <= 0 || input.jump) {
      sliding = false;
      slideTimer = 0;
    }
  }

  if (!sliding) {
    if (wasCrouching && !crouching && !canStandAt(geometry, pos)) {
      crouching = true;
    }
  } else {
    crouching = true;
  }

  const height = sliding ? SLIDE_HEIGHT : (crouching ? CROUCH_HEIGHT : STAND_HEIGHT);
  const weapon = getWeapon(input.weapon_id);
  const weaponMult = weapon?.moveSpeedMult ?? 0.95;

  const canSprint = !sliding && input.sprint && !crouching && !input.ads && mz > 0.25 && Math.abs(mx) < 0.7;
  let vx = vel[0];
  let vz = vel[2];

  if (sliding) {
    const t = Math.min(1, Math.max(0, slideTimer / SLIDE_DURATION_S));
    const slideSpeed = (CROUCH_SPEED + (SLIDE_BURST_SPEED - CROUCH_SPEED) * t) * weaponMult;
    vx = slideDirX * slideSpeed;
    vz = slideDirZ * slideSpeed;
  } else {
    let wishX = rightX * mx + fwdX * mz;
    let wishZ = rightZ * mx + fwdZ * mz;
    const wishLen = Math.hypot(wishX, wishZ);
    if (wishLen > 1e-4) {
      const inv = 1 / Math.max(1, wishLen);
      wishX *= inv;
      wishZ *= inv;
    }

    let baseSpeed = WALK_SPEED;
    if (crouching) baseSpeed = CROUCH_SPEED;
    else if (input.ads) baseSpeed = ADS_SPEED;
    else if (canSprint) baseSpeed = SPRINT_SPEED;
    else if (mz < -0.1) baseSpeed = WALK_SPEED * BACKWARD_MULT;

    const targetSpeed = baseSpeed * weaponMult;
    const targetVx = wishX * targetSpeed;
    const targetVz = wishZ * targetSpeed;

    const isCounterStrafe = (targetVx * vel[0] + targetVz * vel[2]) < 0 || wishLen < 1e-3;
    const accel = (wasGrounded ? (isCounterStrafe ? GROUND_DECEL : GROUND_ACCEL) : AIR_ACCEL) * safeDt;
    const dx = targetVx - vel[0];
    const dz = targetVz - vel[2];
    const dLen = Math.hypot(dx, dz);
    if (dLen <= accel || dLen < 1e-5) {
      vx = targetVx;
      vz = targetVz;
    } else {
      vx += (dx / dLen) * accel;
      vz += (dz / dLen) * accel;
    }
  }

  let vy = vel[1] - GRAVITY * safeDt;
  const canJump = (wasGrounded || coyoteTimer > 0) && (!crouching || extras?.slideTimer && extras.slideTimer > 0);
  if (canJump && input.jump) {
    vy = JUMP_SPEED;
    coyoteTimer = 0;
    sliding = false;
    slideTimer = 0;
    if (canStandAt(geometry, pos)) crouching = false;
  }

  const targetPos: Vec3 = [
    pos[0] + vx * safeDt,
    pos[1] + vy * safeDt,
    pos[2] + vz * safeDt,
  ];

  const resolved = geometry.resolveMove(pos, targetPos, PLAYER_RADIUS, height, true, 0.45, false);
  const grounded = geometry.isGrounded(resolved, PLAYER_RADIUS, height);
  if (vy < 0 && grounded) vy = 0;
  else if (vy > 0 && resolved[1] < targetPos[1] - 0.001) vy = 0;

  return {
    position: [resolved[0], resolved[1], resolved[2]],
    velocity: [vx, vy, vz],
    crouching,
    grounded,
    sliding,
    sprinting: canSprint,
    slideTimer,
    slideCooldown,
    slideDirX,
    slideDirZ,
    coyoteTimer,
  };
}
