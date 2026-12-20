import { query } from '@colyseus/core/MatchMaker';
import { PLAYABLE_MAPS } from './world-geometry.js';
import { sortDirectoryEntries, sumOnlinePlayers } from './shared/room-directory-helpers.js';

export const OFFICIAL_MAP_NAMES: Record<string, string> = {
  industrial: 'Industrial Zone',
  football: 'Football Stadium',
  canyon: 'Devil’s Canyon',
  military_base: 'Military Base',
  cosmodrome: 'Titan Cosmodrome',
  dam: 'Black Rock Dam',
  skyline: 'Neo Skyline',
};

/** Read the framework driver so HTTP fallback and realtime lobby agree across workers. */
export async function listLiveBattleRooms() {
  const cached = await query({ name: 'battle', private: false });
  return cached
    .filter((room) => PLAYABLE_MAPS.includes(room.metadata?.map))
    .map((room) => ({
      id: room.roomId,
      room: String(room.metadata.room),
      name: String(room.metadata.name),
      map: String(room.metadata.map),
      mode: String(room.metadata.mode),
      timeOfDay: String(room.metadata.timeOfDay),
      clients: room.clients,
      bots: Number(room.metadata.botCount ?? 0),
      maxClients: room.maxClients,
    }));
}

export function buildRoomDirectory(live: Awaited<ReturnType<typeof listLiveBattleRooms>>) {
  const byRoomId = new Map(live.map((item) => [item.room, item]));
  const defaultSet = new Set<string>();

  const defaults = PLAYABLE_MAPS.map((map) => {
    const id = `${map}-public`;
    defaultSet.add(id);
    const room = byRoomId.get(id);
    return {
      id,
      name: room?.name ?? 'Public Conquest',
      map,
      mapName: OFFICIAL_MAP_NAMES[map],
      mode: 'CONQUEST',
      game: 'warbase' as const,
      playerCount: room?.clients ?? 0,
      botCount: room?.bots ?? 0,
      capacity: 64,
      timeOfDay: room?.timeOfDay ?? 'dusk',
    };
  });

  const custom = live
    .filter((room) => !defaultSet.has(room.room))
    .map((room) => ({
      id: room.room,
      name: room.name,
      map: room.map,
      mapName: OFFICIAL_MAP_NAMES[room.map],
      mode: room.mode,
      game: 'warbase' as const,
      playerCount: room.clients,
      botCount: room.bots,
      capacity: room.maxClients,
      timeOfDay: room.timeOfDay,
    }));

  return {
    game: 'warbase' as const,
    online_players: sumOnlinePlayers(live),
    rooms: sortDirectoryEntries([...defaults, ...custom]),
  };
}
