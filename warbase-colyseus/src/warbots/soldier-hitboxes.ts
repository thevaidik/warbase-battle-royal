import type { Vec3 } from '../world-geometry.js';

export type HitZone = 'head' | 'torso' | 'limb';

export interface SoldierHit {
  fraction: number;
  zone: HitZone;
}

function raySphereFraction(
  origin: Vec3,
  delta: Vec3,
  center: Vec3,
  radius: number,
): number | null {
  const ocx = origin[0] - center[0];
  const ocy = origin[1] - center[1];
  const ocz = origin[2] - center[2];
  const a = delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2];
  if (a < 1e-10) return null;
  const b = 2 * (ocx * delta[0] + ocy * delta[1] + ocz * delta[2]);
  const c = ocx * ocx + ocy * ocy + ocz * ocz - radius * radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t0 = (-b - sqrtD) / (2 * a);
  const t1 = (-b + sqrtD) / (2 * a);
  if (t0 >= 0 && t0 <= 1) return t0;
  if (t1 >= 0 && t1 <= 1) return t1;
  return null;
}

function rayVerticalCapsuleFraction(
  origin: Vec3,
  delta: Vec3,
  feet: Vec3,
  yMinOffset: number,
  yMaxOffset: number,
  radius: number,
): number | null {
  const minY = feet[1] + yMinOffset + radius;
  const maxY = feet[1] + yMaxOffset - radius;
  let best: number | null = null;
  const consider = (t: number | null) => {
    if (t !== null && t >= 0 && t <= 1 && (best === null || t < best)) best = t;
  };

  // End spheres
  consider(raySphereFraction(origin, delta, [feet[0], minY, feet[2]], radius));
  consider(raySphereFraction(origin, delta, [feet[0], maxY, feet[2]], radius));

  // Infinite vertical cylinder at (feet[0], feet[2]), clamped to [minY, maxY]
  const ox = origin[0] - feet[0];
  const oz = origin[2] - feet[2];
  const a = delta[0] * delta[0] + delta[2] * delta[2];
  if (a > 1e-10) {
    const b = 2 * (ox * delta[0] + oz * delta[2]);
    const c = ox * ox + oz * oz - radius * radius;
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sqrtD = Math.sqrt(disc);
      for (const t of [(-b - sqrtD) / (2 * a), (-b + sqrtD) / (2 * a)]) {
        if (t >= 0 && t <= 1) {
          const y = origin[1] + delta[1] * t;
          if (y >= minY && y <= maxY) consider(t);
        }
      }
    }
  }
  return best;
}

/**
 * Authoritative humanoid soldier hitboxes (feet-origin coordinates).
 * Matches Bullet Force / WarBase 1.8m standing / 1.0m crouching capsules.
 */
export function traceSoldierHit(
  origin: Vec3,
  endpoint: Vec3,
  feetPos: Vec3,
  crouching: boolean,
  radiusScale = 1.0,
): SoldierHit | null {
  const delta: Vec3 = [endpoint[0] - origin[0], endpoint[1] - origin[1], endpoint[2] - origin[2]];
  let best: SoldierHit | null = null;
  const consider = (fraction: number | null, zone: HitZone) => {
    if (fraction !== null && (!best || fraction < best.fraction)) {
      best = { fraction, zone };
    }
  };

  if (crouching) {
    consider(raySphereFraction(origin, delta, [feetPos[0], feetPos[1] + 0.96, feetPos[2]], 0.18 * radiusScale), 'head');
    consider(rayVerticalCapsuleFraction(origin, delta, feetPos, 0.35, 0.88, 0.30 * radiusScale), 'torso');
    consider(rayVerticalCapsuleFraction(origin, delta, feetPos, 0.0, 0.42, 0.28 * radiusScale), 'limb');
  } else {
    consider(raySphereFraction(origin, delta, [feetPos[0], feetPos[1] + 1.62, feetPos[2]], 0.17 * radiusScale), 'head');
    consider(rayVerticalCapsuleFraction(origin, delta, feetPos, 0.82, 1.48, 0.28 * radiusScale), 'torso');
    consider(rayVerticalCapsuleFraction(origin, delta, feetPos, 0.0, 0.85, 0.25 * radiusScale), 'limb');
  }

  return best;
}
