import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWarBotsRoomDirectory as buildRoomDirectory, WARBOTS_MAP_NAMES as OFFICIAL_MAP_NAMES, type LiveWarBotsRoom as LiveBattleRoom } from './room-directory.js';
import { WARBOTS_MAPS } from '../world-geometry.js';

test('buildWarBotsRoomDirectory includes all playable maps plus live custom rooms sorted by players', () => {
  const live: LiveBattleRoom[] = [
    {
      id: 'r1',
      room: 'conquest-industrial',
      name: 'Industrial Zone (CONQUEST)',
      map: 'industrial',
      mode: 'CONQUEST',
      game: 'warbots',
      clients: 3,
      bots: 3,
      maxClients: 24,
      roomState: 'active',
    },
    {
      id: 'r2',
      room: 'custom-abcd1234',
      name: 'Friday Scrim',
      map: 'football',
      mode: 'TDM',
      game: 'warbots',
      clients: 8,
      bots: 0,
      maxClients: 24,
      roomState: 'active',
    },
    {
      id: 'r3',
      room: 'custom-dead0000',
      name: 'Finished Match',
      map: 'cosmodrome',
      mode: 'FFA',
      game: 'warbots',
      clients: 1,
      bots: 0,
      maxClients: 24,
      roomState: 'finished',
    },
  ];

  const dir = buildRoomDirectory(live);
  assert.equal(dir.online_players, 11, 'Finished rooms must not inflate online_players');
  assert.equal(dir.rooms[0].id, 'custom-abcd1234', 'Most populated room should sort first');
  assert.equal(dir.rooms[0].playerCount, 8);
  assert.equal(dir.rooms.some((r) => r.id === 'custom-dead0000'), false, 'Finished custom room must be hidden');
  for (const mapId of WARBOTS_MAPS) {
    assert.ok(OFFICIAL_MAP_NAMES[mapId], `Missing official name for ${mapId}`);
    assert.ok(dir.rooms.some((r) => r.map === mapId), `Missing directory entry for ${mapId}`);
  }
});
