import { query } from '@colyseus/core/MatchMaker';
import { WARBOTS_MAPS } from '../world-geometry.js';
import { sortDirectoryEntries, sumOnlinePlayers } from '../shared/room-directory-helpers.js';

export const WARBOTS_MAP_NAMES: Record<string, string> = {
  football: 'Football Stadium',
  industrial: 'Industrial Zone',
  canyon: "Devil's Canyon",
  military_base: 'Military Base',
  cosmodrome: 'Titan Cosmodrome',
  dam: 'Black Rock Dam',
  skyline: 'Neo Skyline',
};

export interface LiveWarBotsRoom {
  id: string;
  room: string;
  name: string;
  map: string;
  mode: string;
  game: 'warbots';
  clients: number;
  bots: number;
  maxClients: number;
  roomState: string;
}

export interface WarBotsRoomDirectoryEntry {
  id: string;
  name: string;
  map: string;
  mapName: string;
  mode: string;
  game: 'warbots';
  playerCount: number;
  botCount: number;
  capacity: number;
  roomState: string;
  isDefault: boolean;
}

export async function listLiveWarBotsRooms(): Promise<LiveWarBotsRoom[]> {
  const cached = await query({ name: 'warbots_battle', private: false });
  return cached
    .filter((room) => WARBOTS_MAPS.includes(String(room.metadata?.map ?? '') as (typeof WARBOTS_MAPS)[number]))
    .map((room) => ({
      id: room.roomId,
      room: String(room.metadata?.room ?? room.roomId),
      name: String(
        room.metadata?.name ?? `${WARBOTS_MAP_NAMES[String(room.metadata?.map)] ?? room.metadata?.map} ${room.metadata?.mode ?? 'BR'}`,
      ),
      map: String(room.metadata?.map ?? 'industrial'),
      mode: String(room.metadata?.mode ?? 'BR'),
      game: 'warbots' as const,
      clients: Number(room.clients ?? 0),
      bots: Number(room.metadata?.botCount ?? 0),
      maxClients: Number(room.maxClients ?? 24),
      roomState: String(room.metadata?.roomState ?? 'active'),
    }));
}

export function buildWarBotsRoomDirectory(
  live: LiveWarBotsRoom[],
): { game: 'warbots'; online_players: number; rooms: WarBotsRoomDirectoryEntry[] } {
  const activeLive = live.filter((r) => r.roomState !== 'finished');
  const byRoomId = new Map(activeLive.map((item) => [item.room, item]));
  const defaultIds = new Set<string>();

  const defaults: WarBotsRoomDirectoryEntry[] = WARBOTS_MAPS.map((map) => {
    const mode =
      map === 'football' || map === 'cosmodrome' || map === 'skyline'
        ? 'TDM'
        : map === 'canyon'
          ? 'FFA'
          : map === 'military_base' || map === 'dam'
            ? 'CONQUEST'
            : 'BR';
    const id = `${mode.toLowerCase()}-${map}`;
    defaultIds.add(id);
    const room = byRoomId.get(id);
    return {
      id,
      name: room?.name ?? `${WARBOTS_MAP_NAMES[map] ?? map} (${mode})`,
      map,
      mapName: WARBOTS_MAP_NAMES[map] ?? map,
      mode: room?.mode ?? mode,
      game: 'warbots',
      playerCount: room?.clients ?? 0,
      botCount: room ? room.bots : 6,
      capacity: room?.maxClients ?? 24,
      roomState: room?.roomState ?? 'open',
      isDefault: true,
    };
  });

  const custom: WarBotsRoomDirectoryEntry[] = activeLive
    .filter((room) => !defaultIds.has(room.room))
    .map((room) => ({
      id: room.room,
      name: room.name,
      map: room.map,
      mapName: WARBOTS_MAP_NAMES[room.map] ?? room.map,
      mode: room.mode,
      game: 'warbots',
      playerCount: room.clients,
      botCount: room.bots,
      capacity: room.maxClients,
      roomState: room.roomState,
      isDefault: false,
    }));

  return {
    game: 'warbots',
    online_players: sumOnlinePlayers(activeLive),
    rooms: sortDirectoryEntries([...defaults, ...custom]),
  };
}
