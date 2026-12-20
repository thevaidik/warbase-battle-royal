import { randomUUID } from 'node:crypto';
import { GAME_PROTOCOL_VERSION } from './schema.js';
import { PLAYABLE_MAPS, WARBOTS_MAPS, type Vec3 } from './world-geometry.js';
import { buildRoomDirectory, listLiveBattleRooms } from './room-directory.js';
import { buildWarBotsRoomDirectory, listLiveWarBotsRooms, WARBOTS_MAP_NAMES } from './warbots/room-directory.js';
import { WARBOTS_PROTOCOL_VERSION } from './warbots/schema.js';

export type GameTag = 'warbase' | 'warbots';

export interface GameTagDescriptor {
  tag: GameTag;
  colyseusRoomName: 'battle' | 'warbots_battle';
  protocolVersion: number;
  mapsPayload: Record<string, unknown>;
  listRooms: () => Promise<Array<{ id: string; room: string }>>;
  buildDirectory: () => Promise<Record<string, unknown>>;
  validateAndBuildCreate: (
    body: Record<string, unknown> | undefined,
  ) => { ok: true; roomId: string; options: Record<string, unknown>; responseBody: Record<string, unknown> } | { ok: false; error: string };
}

export function normalizeGameTag(raw: unknown): GameTag {
  return String(raw ?? '').trim().toLowerCase() === 'warbots' ? 'warbots' : 'warbase';
}

const VALID_TIMES_OF_DAY = new Set(['dawn', 'noon', 'dusk', 'overcast']);

const warbaseMapsPayload = {
  maps: PLAYABLE_MAPS.map((map) => ({ id: map, mode: 'CONQUEST' })),
};

const warbotsMapsPayload = {
  game: 'warbots',
  maps: WARBOTS_MAPS.map((map) => ({ id: map, name: WARBOTS_MAP_NAMES[map] ?? map })),
};

export const GAME_REGISTRY: Record<GameTag, GameTagDescriptor> = {
  warbase: {
    tag: 'warbase',
    colyseusRoomName: 'battle',
    protocolVersion: GAME_PROTOCOL_VERSION,
    mapsPayload: warbaseMapsPayload,
    listRooms: () => listLiveBattleRooms(),
    buildDirectory: async () => buildRoomDirectory(await listLiveBattleRooms()),
    validateAndBuildCreate(body) {
      const map = String(body?.map ?? '').trim().toLowerCase();
      if (!PLAYABLE_MAPS.includes(map as (typeof PLAYABLE_MAPS)[number])) {
        return { ok: false, error: 'unsupported_map' };
      }
      const mode = String(body?.mode ?? 'CONQUEST').trim().toUpperCase();
      if (mode !== 'TDM' && mode !== 'FFA' && mode !== 'CONQUEST') {
        return { ok: false, error: 'unsupported_mode' };
      }
      const rawTime = String(body?.timeOfDay ?? body?.time_of_day ?? 'noon').trim().toLowerCase();
      const timeOfDay = rawTime === 'night' ? 'overcast' : rawTime;
      if (!VALID_TIMES_OF_DAY.has(timeOfDay)) {
        return { ok: false, error: 'unsupported_time_of_day' };
      }
      const roomId = randomUUID();
      const name = String(body?.name ?? '').trim().slice(0, 48) || `${map} ${mode}`;
      return {
        ok: true,
        roomId,
        options: { game: 'warbase', room: roomId, name, map, mode, time_of_day: timeOfDay },
        responseBody: { room_id: roomId },
      };
    },
  },
  warbots: {
    tag: 'warbots',
    colyseusRoomName: 'warbots_battle',
    protocolVersion: WARBOTS_PROTOCOL_VERSION,
    mapsPayload: warbotsMapsPayload,
    listRooms: () => listLiveWarBotsRooms(),
    buildDirectory: async () => buildWarBotsRoomDirectory(await listLiveWarBotsRooms()),
    validateAndBuildCreate(body) {
      const map = String(body?.map ?? '').trim().toLowerCase();
      if (!WARBOTS_MAPS.includes(map as (typeof WARBOTS_MAPS)[number])) {
        return { ok: false, error: 'unsupported_map' };
      }
      const mode = String(body?.mode ?? 'BR').trim().toUpperCase();
      if (mode !== 'BR' && mode !== 'TDM' && mode !== 'FFA' && mode !== 'CONQUEST') {
        return { ok: false, error: 'unsupported_mode' };
      }
      const roomKey = `custom-${randomUUID().slice(0, 8)}`;
      const name = String(body?.name ?? '').trim().slice(0, 48) || `${WARBOTS_MAP_NAMES[map] ?? map} (${mode})`;
      return {
        ok: true,
        roomId: roomKey,
        options: { game: 'warbots', room: roomKey, name, map, mode, bots: 6 },
        responseBody: { room_id: roomKey, game: 'warbots', name, map, mode },
      };
    },
  },
};

const directoryCache = new Map<GameTag, { expiresAt: number; payload: Record<string, unknown> }>();

export function invalidateDirectoryCache(tag?: GameTag): void {
  if (tag) directoryCache.delete(tag);
  else directoryCache.clear();
}

export async function getCachedDirectory(tag: GameTag, ttlMs = 750): Promise<Record<string, unknown>> {
  const now = performance.now();
  const cached = directoryCache.get(tag);
  if (cached && now < cached.expiresAt) return cached.payload;
  const payload = await GAME_REGISTRY[tag].buildDirectory();
  directoryCache.set(tag, { expiresAt: now + ttlMs, payload });
  return payload;
}

// Re-export Vec3 type convenience check so game-registry stays self-contained
export type { Vec3 };
