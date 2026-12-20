export interface SortableDirectoryEntry {
  playerCount: number;
  name: string;
}

/** Sort directory listings with populated rooms first, breaking ties alphabetically. */
export function sortDirectoryEntries<T extends SortableDirectoryEntry>(entries: T[]): T[] {
  return entries.sort((a, b) => b.playerCount - a.playerCount || a.name.localeCompare(b.name));
}

/** Sum active human connections across non-finished rooms in a single pass. */
export function sumOnlinePlayers<T extends { clients: number; roomState?: string }>(rooms: readonly T[]): number {
  let total = 0;
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i];
    if (room.roomState !== 'finished') total += room.clients;
  }
  return total;
}
