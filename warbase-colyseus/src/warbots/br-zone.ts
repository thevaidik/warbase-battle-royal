import type { WorldGeometry } from '../world-geometry.js';
import type { WarBotsBattleState, WarBotsPlayerState } from './schema.js';

export const BR_ZONE_PHASES = Object.freeze([
  { waitS: 20, shrinkS: 25, targetFraction: 0.65, dps: 3 },
  { waitS: 15, shrinkS: 22, targetFraction: 0.40, dps: 6 },
  { waitS: 12, shrinkS: 20, targetFraction: 0.18, dps: 10 },
  { waitS: 10, shrinkS: 18, targetFraction: 0.04, dps: 16 },
] as const);

export interface BrZoneControllerState {
  mapRadius: number;
  zonePhaseElapsed: number;
  zoneShrinking: boolean;
  zoneStartX: number;
  zoneStartZ: number;
  zoneStartRadius: number;
}

/** Compute playable bounding circle from authored spawns and initialize zone phase 0. */
export function initBrZoneState(geometry: WorldGeometry, state: WarBotsBattleState): BrZoneControllerState {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const spawns = geometry.spawns;
  for (let i = 0; i < spawns.length; i++) {
    const s = spawns[i];
    if (s[0] < minX) minX = s[0];
    if (s[0] > maxX) maxX = s[0];
    if (s[2] < minZ) minZ = s[2];
    if (s[2] > maxZ) maxZ = s[2];
  }
  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;
  const mapRadius = Math.max(45, Math.hypot(maxX - minX, maxZ - minZ) * 0.65);

  state.zone_x = centerX;
  state.zone_z = centerZ;
  state.zone_radius = mapRadius;
  state.target_zone_x = centerX;
  state.target_zone_z = centerZ;
  state.target_zone_radius = mapRadius * BR_ZONE_PHASES[0].targetFraction;
  state.zone_phase = 0;
  state.zone_damage = BR_ZONE_PHASES[0].dps;

  return {
    mapRadius,
    zonePhaseElapsed: 0,
    zoneShrinking: false,
    zoneStartX: centerX,
    zoneStartZ: centerZ,
    zoneStartRadius: mapRadius,
  };
}

/** Advance storm shrinking phases and emit per-second storm damage for players outside radius. */
export function stepBrZone(
  state: WarBotsBattleState,
  zone: BrZoneControllerState,
  dt: number,
  getPlayerZoneAccum: (player: WarBotsPlayerState) => number,
  setPlayerZoneAccum: (player: WarBotsPlayerState, next: number) => void,
  applyZoneDamage: (player: WarBotsPlayerState, damage: number) => void,
): void {
  if (state.room_state !== 'active') return;
  const phaseIdx = Math.min(state.zone_phase, BR_ZONE_PHASES.length - 1);
  const cfg = BR_ZONE_PHASES[phaseIdx];
  zone.zonePhaseElapsed += dt;

  if (!zone.zoneShrinking) {
    if (zone.zonePhaseElapsed >= cfg.waitS) {
      zone.zoneShrinking = true;
      zone.zonePhaseElapsed = 0;
      zone.zoneStartX = state.zone_x;
      zone.zoneStartZ = state.zone_z;
      zone.zoneStartRadius = state.zone_radius;
    }
  } else {
    const t = Math.min(1, zone.zonePhaseElapsed / cfg.shrinkS);
    state.zone_x = zone.zoneStartX + (state.target_zone_x - zone.zoneStartX) * t;
    state.zone_z = zone.zoneStartZ + (state.target_zone_z - zone.zoneStartZ) * t;
    state.zone_radius = zone.zoneStartRadius + (state.target_zone_radius - zone.zoneStartRadius) * t;
    if (t >= 1) {
      zone.zoneShrinking = false;
      zone.zonePhaseElapsed = 0;
      if (state.zone_phase < BR_ZONE_PHASES.length - 1) {
        state.zone_phase++;
        const nextCfg = BR_ZONE_PHASES[state.zone_phase];
        state.target_zone_radius = Math.max(4, zone.mapRadius * nextCfg.targetFraction);
        state.zone_damage = nextCfg.dps;
      }
    }
  }

  const radiusSq = state.zone_radius * state.zone_radius;
  const zx = state.zone_x;
  const zz = state.zone_z;

  for (const p of state.players.values()) {
    if (p.is_dead) continue;
    const dx = p.x - zx;
    const dz = p.z - zz;
    if (dx * dx + dz * dz <= radiusSq) continue;

    let acc = getPlayerZoneAccum(p) + dt;
    if (acc >= 1.0) {
      acc -= 1.0;
      applyZoneDamage(p, state.zone_damage);
    }
    setPlayerZoneAccum(p, acc);
  }
}
