import type { WorldGeometry } from '../world-geometry.js';
import { LootItemState, type WarBotsBattleState, type WarBotsPlayerState } from './schema.js';
import { getWeapon } from './weapons.js';

const BR_LOOT_TABLE: ReadonlyArray<{ kind: string; item: string; amount: number }> = [
  { kind: 'weapon', item: 'm4', amount: 30 },
  { kind: 'weapon', item: 'dmr', amount: 20 },
  { kind: 'weapon', item: 'm2010', amount: 5 },
  { kind: 'weapon', item: 'mp5', amount: 30 },
  { kind: 'medkit', item: 'medkit', amount: 40 },
  { kind: 'armor', item: 'plate', amount: 50 },
  { kind: 'ammo', item: 'ammo_box', amount: 60 },
  { kind: 'grenade', item: 'frag', amount: 1 },
];

/** Populate deterministic Battle Royale pickups snapped onto authored floor geometry. */
export function spawnInitialBrLoot(geometry: WorldGeometry, state: WarBotsBattleState): void {
  const spawns = geometry.spawns;
  const total = Math.min(24, spawns.length * 2);
  let nextId = 1;

  for (let i = 0; i < total; i++) {
    const s = spawns[i % spawns.length];
    const angle = (i * 2.39996) % (Math.PI * 2);
    const offset = 1.6 + (i % 3) * 1.1;
    const candX = s[0] + Math.cos(angle) * offset;
    const candZ = s[2] + Math.sin(angle) * offset;
    const y = geometry.floorHeight(candX, candZ, s[1] + 2.0) ?? s[1];
    const spec = BR_LOOT_TABLE[i % BR_LOOT_TABLE.length];

    const loot = new LootItemState();
    loot.id = `loot_${nextId++}`;
    loot.kind = spec.kind;
    loot.item_id = spec.item;
    loot.x = candX;
    loot.y = y + 0.15;
    loot.z = candZ;
    loot.amount = spec.amount;
    loot.active = true;
    state.loot.set(loot.id, loot);
  }
}

export interface LootPlayerRuntime {
  ammoByWeapon: Record<string, number>;
  reserveByWeapon: Record<string, number>;
}

/** Authoritative proximity + unobstructed line-of-sight check before applying a loot pickup. */
export function tryPickupLoot(
  geometry: WorldGeometry,
  state: WarBotsBattleState,
  player: WarBotsPlayerState,
  runtime: LootPlayerRuntime,
  lootId: string,
): LootItemState | null {
  const loot = state.loot.get(lootId);
  if (player.is_dead || !loot || !loot.active) return null;

  const dx = loot.x - player.x;
  const dy = loot.y - (player.y + 0.9);
  const dz = loot.z - player.z;
  if (dx * dx + dy * dy + dz * dz > 3.2 * 3.2) return null;
  if (geometry.rayBlocked([player.x, player.y + 0.9, player.z], [loot.x, loot.y + 0.1, loot.z])) return null;

  loot.active = false;
  switch (loot.kind) {
    case 'medkit':
      player.health = Math.min(100, player.health + loot.amount);
      break;
    case 'armor':
      player.armor = Math.min(100, player.armor + loot.amount);
      break;
    case 'ammo':
      player.reserve_ammo += loot.amount;
      runtime.reserveByWeapon[player.weapon_id] = player.reserve_ammo;
      break;
    case 'grenade':
      player.grenades = Math.min(4, player.grenades + loot.amount);
      break;
    case 'weapon': {
      const w = getWeapon(loot.item_id);
      if (w) {
        player.primary_weapon = w.id;
        player.weapon_id = w.id;
        player.ammo = w.magazine;
        player.reserve_ammo = w.reserveMax;
        runtime.ammoByWeapon[w.id] = w.magazine;
        runtime.reserveByWeapon[w.id] = w.reserveMax;
      }
      break;
    }
  }
  return loot;
}
