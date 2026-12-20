export type WeaponSlot = 'primary' | 'secondary';

export interface WeaponSpec {
  id: string;
  name: string;
  slot: WeaponSlot;
  fireMode: 'auto' | 'semi' | 'bolt';
  damage: number;
  headshotMultiplier: number;
  limbMultiplier: number;
  rpm: number;
  magazine: number;
  reserveMax: number;
  reloadMs: number;
  range: number;
  falloffStart: number;
  falloffEnd: number;
  minFraction: number;
  moveSpeedMult: number;
  adsFov: number;
  baseSpreadDeg: number;
  adsSpreadMult: number;
  muzzleVelocity: number;
  gravityScale: number;
}

export const WEAPONS: Record<string, WeaponSpec> = {
  ak47: {
    id: 'ak47',
    name: 'AK-47',
    slot: 'primary',
    fireMode: 'auto',
    damage: 34,
    headshotMultiplier: 2.5,
    limbMultiplier: 0.75,
    rpm: 600,
    magazine: 30,
    reserveMax: 120,
    reloadMs: 2500,
    range: 140,
    falloffStart: 25,
    falloffEnd: 110,
    minFraction: 0.60,
    moveSpeedMult: 0.95,
    adsFov: 55,
    baseSpreadDeg: 1.5,
    adsSpreadMult: 0.35,
    muzzleVelocity: 165,
    gravityScale: 1.0,
  },
  m4: {
    id: 'm4',
    name: 'M4A1',
    slot: 'primary',
    fireMode: 'auto',
    damage: 28,
    headshotMultiplier: 2.5,
    limbMultiplier: 0.75,
    rpm: 800,
    magazine: 30,
    reserveMax: 120,
    reloadMs: 2300,
    range: 130,
    falloffStart: 25,
    falloffEnd: 100,
    minFraction: 0.60,
    moveSpeedMult: 0.95,
    adsFov: 55,
    baseSpreadDeg: 1.2,
    adsSpreadMult: 0.32,
    muzzleVelocity: 195,
    gravityScale: 0.9,
  },
  mp5: {
    id: 'mp5',
    name: 'MP5',
    slot: 'primary',
    fireMode: 'auto',
    damage: 24,
    headshotMultiplier: 2.0,
    limbMultiplier: 0.80,
    rpm: 850,
    magazine: 30,
    reserveMax: 150,
    reloadMs: 1800,
    range: 75,
    falloffStart: 12,
    falloffEnd: 60,
    minFraction: 0.45,
    moveSpeedMult: 1.0,
    adsFov: 60,
    baseSpreadDeg: 1.8,
    adsSpreadMult: 0.40,
    muzzleVelocity: 125,
    gravityScale: 1.25,
  },
  dmr: {
    id: 'dmr',
    name: 'MK14 DMR',
    slot: 'primary',
    fireMode: 'semi',
    damage: 52,
    headshotMultiplier: 2.2,
    limbMultiplier: 0.80,
    rpm: 240,
    magazine: 20,
    reserveMax: 80,
    reloadMs: 2600,
    range: 190,
    falloffStart: 45,
    falloffEnd: 160,
    minFraction: 0.75,
    moveSpeedMult: 0.90,
    adsFov: 40,
    baseSpreadDeg: 0.9,
    adsSpreadMult: 0.20,
    muzzleVelocity: 220,
    gravityScale: 0.75,
  },
  m2010: {
    id: 'm2010',
    name: 'M2010 Sniper',
    slot: 'primary',
    fireMode: 'bolt',
    damage: 95,
    headshotMultiplier: 2.2,
    limbMultiplier: 0.75,
    rpm: 48,
    magazine: 5,
    reserveMax: 25,
    reloadMs: 3200,
    range: 240,
    falloffStart: 80,
    falloffEnd: 220,
    minFraction: 0.85,
    moveSpeedMult: 0.85,
    adsFov: 26,
    baseSpreadDeg: 2.5,
    adsSpreadMult: 0.05,
    muzzleVelocity: 280,
    gravityScale: 0.55,
  },
  pistol: {
    id: 'pistol',
    name: 'M1911',
    slot: 'secondary',
    fireMode: 'semi',
    damage: 25,
    headshotMultiplier: 3.0,
    limbMultiplier: 0.80,
    rpm: 400,
    magazine: 12,
    reserveMax: 60,
    reloadMs: 1500,
    range: 65,
    falloffStart: 12,
    falloffEnd: 55,
    minFraction: 0.50,
    moveSpeedMult: 1.0,
    adsFov: 65,
    baseSpreadDeg: 1.0,
    adsSpreadMult: 0.25,
    muzzleVelocity: 115,
    gravityScale: 1.35,
  },
};

export function getWeapon(weaponId: string): WeaponSpec | undefined {
  return Object.hasOwn(WEAPONS, weaponId) ? WEAPONS[weaponId] : undefined;
}

export function computeWeaponDamage(weaponId: string, distanceMetres: number, zone: 'head' | 'torso' | 'limb'): number {
  const weapon = getWeapon(weaponId) ?? WEAPONS.ak47;
  let falloff = 1.0;
  if (distanceMetres > weapon.falloffStart && weapon.falloffEnd > weapon.falloffStart) {
    const t = Math.min(1, Math.max(0, (distanceMetres - weapon.falloffStart) / (weapon.falloffEnd - weapon.falloffStart)));
    falloff = 1 - t * (1 - weapon.minFraction);
  }
  const zoneMult = zone === 'head'
    ? weapon.headshotMultiplier
    : zone === 'limb'
      ? weapon.limbMultiplier
      : 1.0;
  return Math.max(1, Math.round(weapon.damage * falloff * zoneMult));
}
