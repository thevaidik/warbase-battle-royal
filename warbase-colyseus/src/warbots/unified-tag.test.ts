import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { Client } from '@colyseus/sdk';
import { loadWorldGeometry, PLAYABLE_MAPS, WARBOTS_MAPS } from '../world-geometry.js';
import { configureBattleAdmission } from '../admission.js';
import { buildRoomDirectory } from '../room-directory.js';
import { buildWarBotsRoomDirectory } from './room-directory.js';
import { WarBotsBattleRoom } from './battle-room.js';

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const addr = socket.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

test('WorldGeometry enforces strict WarBase vs WarBots map tag boundaries', () => {
  assert.equal(loadWorldGeometry('arena'), null);
  for (const map of WARBOTS_MAPS) {
    const geo = loadWorldGeometry(map, WARBOTS_MAPS);
    assert.ok(geo, `Expected WarBots geometry for ${map}`);
    assert.ok(geo.spawns.length > 0);
  }
  for (const map of PLAYABLE_MAPS) {
    const geo = loadWorldGeometry(map);
    assert.ok(geo, `Expected WarBase geometry for ${map}`);
  }
});

test('Room directories isolate WarBase and WarBots entries cleanly by game tag', () => {
  const wbDir = buildRoomDirectory([
    { id: 'r1', room: 'industrial-public', name: 'Public Conquest', map: 'industrial', mode: 'CONQUEST', timeOfDay: 'noon', clients: 3, bots: 6, maxClients: 64 },
  ]);
  assert.equal(wbDir.game, 'warbase');
  assert.ok(wbDir.rooms.every((r) => r.game === 'warbase' && PLAYABLE_MAPS.includes(r.map as any)));

  const wbtDir = buildWarBotsRoomDirectory([
    { id: 'r2', room: 'br-industrial', name: 'Industrial Zone (BR)', map: 'industrial', mode: 'BR', game: 'warbots', clients: 2, bots: 6, maxClients: 24, roomState: 'active' },
  ]);
  assert.equal(wbtDir.game, 'warbots');
  assert.ok(wbtDir.rooms.every((r) => r.game === 'warbots' && WARBOTS_MAPS.includes(r.map as any)));
  assert.equal(wbtDir.online_players, 2);
});

test('WarBotsBattleRoom enforces Umbrel admission tickets when configured', async (t) => {
  const port = await freePort();
  const secret = 'test-unified-admission-secret-32-bytes!';
  const controls = configureBattleAdmission({ secret })!;
  const server = new Server({
    transport: new WebSocketTransport(),
    greet: false,
    express: (app) => {
      app.post('/api/admission', controls.issueTicket);
    },
  });
  server.define('warbots_battle', WarBotsBattleRoom).filterBy(['room']);
  await server.listen(port, '127.0.0.1');
  const baseHttp = `http://127.0.0.1:${port}`;
  let joinedRoom: any;

  t.after(async () => {
    if (joinedRoom) await joinedRoom.leave().catch(() => {});
    configureBattleAdmission(undefined);
    await server.gracefullyShutdown(false);
  });

  const anonymous = new Client(baseHttp);
  await assert.rejects(
    anonymous.joinOrCreate('warbots_battle', { protocol_version: 1, username: 'no-ticket', map: 'arena', mode: 'TDM', room: 'adm-test' }),
  );

  const ticketRes = await fetch(`${baseHttp}/api/admission`, { method: 'POST' });
  assert.equal(ticketRes.status, 200);
  const { token } = (await ticketRes.json()) as { token: string };
  assert.ok(token);

  const authed = new Client(baseHttp);
  authed.auth.token = token;
  joinedRoom = await authed.joinOrCreate('warbots_battle', {
    protocol_version: 1,
    username: 'SignedBot',
    map: 'arena',
    mode: 'TDM',
    bots: 0,
    room: 'adm-test',
    admission_token: token,
  });
  joinedRoom.onMessage('*', () => {});
  const deadline = Date.now() + 3000;
  while (joinedRoom.state?.map_name !== 'arena' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(joinedRoom.state.map_name, 'arena');
});
