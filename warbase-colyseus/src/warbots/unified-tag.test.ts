import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { Client } from '@colyseus/sdk';
import { loadWorldGeometry, PLAYABLE_MAPS, WARBOTS_MAPS } from '../world-geometry.js';
import { configureBattleAdmission } from '../admission.js';
import { configureRealtimeLobby } from '../lobby.js';
import { BattleRoom } from '../battle-room.js';
import { buildRoomDirectory } from '../room-directory.js';
import { buildWarBotsRoomDirectory } from './room-directory.js';
import { WarBotsBattleRoom } from './battle-room.js';
import { registerPublicApiRoutes } from '../http/routes.js';
import { GAME_PROTOCOL_VERSION } from '../schema.js';
import { WARBOTS_PROTOCOL_VERSION } from './schema.js';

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
  assert.equal(loadWorldGeometry('arena', WARBOTS_MAPS), null);
  assert.deepEqual(WARBOTS_MAPS, PLAYABLE_MAPS);
  for (const map of WARBOTS_MAPS) {
    const geo = loadWorldGeometry(map, WARBOTS_MAPS);
    assert.ok(geo, `Expected WarBots geometry for ${map}`);
    assert.ok(geo.spawns.length >= 4, `Expected >= 4 spawns for Conquest on ${map}`);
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
    { id: 'r2', room: 'conquest-industrial', name: 'Industrial Zone (CONQUEST)', map: 'industrial', mode: 'CONQUEST', game: 'warbots', clients: 2, bots: 6, maxClients: 24, roomState: 'active' },
  ]);
  assert.equal(wbtDir.game, 'warbots');
  assert.ok(wbtDir.rooms.every((r) => r.game === 'warbots' && WARBOTS_MAPS.includes(r.map as any) && r.mode !== 'BR'));
  assert.equal(wbtDir.rooms.some((r) => r.mode === 'CONQUEST'), true, 'WarBots directory must advertise Conquest');
  assert.equal(wbtDir.online_players, 2);
});

test('Regression lock: LobbyRoom and HTTP /api/rooms keep WarBase and WarBots strictly invisible to each other', async (t) => {
  const port = await freePort();
  const secret = 'test-unified-admission-secret-32-bytes!';
  const controls = configureBattleAdmission({ secret })!;
  const server = new Server({
    transport: new WebSocketTransport(),
    greet: false,
    express: (app) => {
      app.use((req, _res, next) => {
        if (req.method === 'POST' && req.path === '/api/rooms') {
          let body = '';
          req.on('data', (c) => { body += c; });
          req.on('end', () => {
            try { (req as any).body = body ? JSON.parse(body) : {}; } catch { (req as any).body = {}; }
            next();
          });
        } else {
          next();
        }
      });
      registerPublicApiRoutes(app, {
        admission: controls,
        operationsToken: '',
        getEventLoopStats: () => ({ p95_ms: 0, max_ms: 0 }),
      });
    },
  });
  const battleHandler = server.define('battle', BattleRoom).filterBy(['room']);
  server.define('warbots_battle', WarBotsBattleRoom).filterBy(['room']);
  configureRealtimeLobby(server, battleHandler);
  await server.listen(port, '127.0.0.1');
  const baseHttp = `http://127.0.0.1:${port}`;
  const toClose: any[] = [];

  t.after(async () => {
    for (const r of toClose) await r.leave().catch(() => {});
    configureBattleAdmission(undefined);
    await server.gracefullyShutdown(false);
  });

  const ticketRes = await fetch(`${baseHttp}/api/admission`, { method: 'POST' });
  const { token } = (await ticketRes.json()) as { token: string };
  assert.ok(token);

  // Anonymous rejected
  const anonymous = new Client(baseHttp);
  await assert.rejects(
    anonymous.joinOrCreate('warbots_battle', { protocol_version: WARBOTS_PROTOCOL_VERSION, username: 'Anon', map: 'football', mode: 'CONQUEST', room: 'iso-conq' }),
  );

  // Signed clients join one WarBase room and one WarBots Conquest room concurrently
  const wbClient = new Client(baseHttp);
  wbClient.auth.token = token;
  const wbRoom = await wbClient.joinOrCreate('battle', { protocol_version: GAME_PROTOCOL_VERSION, username: 'WBPlayer', room: 'industrial-public' });
  wbRoom.onMessage('*', () => {});
  toClose.push(wbRoom);

  const ticket2 = ((await (await fetch(`${baseHttp}/api/admission`, { method: 'POST' })).json()) as { token: string }).token;
  const wbtClient = new Client(baseHttp);
  wbtClient.auth.token = ticket2;
  const wbtRoom = await wbtClient.joinOrCreate('warbots_battle', {
    protocol_version: WARBOTS_PROTOCOL_VERSION,
    username: 'ConqPlayer',
    map: 'military_base',
    mode: 'CONQUEST',
    bots: 4,
    room: 'conquest-iso',
    admission_token: ticket2,
  });
  wbtRoom.onMessage('*', () => {});
  toClose.push(wbtRoom);

  // Even when WarBase Godot sends empty filter {}, LobbyRoom MUST ONLY emit 'battle' rooms (never warbots_battle)
  const lobbyClient = new Client(baseHttp);
  lobbyClient.auth.token = token;
  const lobby = await lobbyClient.joinOrCreate('lobby');
  toClose.push(lobby);
  const snapshots: any[][] = [];
  lobby.onMessage('rooms', (rooms: any[]) => snapshots.push(rooms));
  lobby.onMessage('+', () => {});
  lobby.onMessage('-', () => {});
  await new Promise((r) => setTimeout(r, 100));
  lobby.send('filter', {});
  await new Promise((r) => setTimeout(r, 100));

  assert.ok(snapshots.length >= 2);
  for (const list of snapshots) {
    assert.ok(list.every((r) => r.name === 'battle'), 'LobbyRoom leaked non-battle room!');
  }

  // HTTP directories strictly separated by ?game tag
  const wbHttp = (await (await fetch(`${baseHttp}/api/rooms`)).json()) as { game: string; rooms: any[] };
  assert.equal(wbHttp.game, 'warbase');
  assert.ok(wbHttp.rooms.every((r) => r.game === 'warbase' && r.id !== 'conquest-iso'));

  const wbtHttp = (await (await fetch(`${baseHttp}/api/rooms?game=warbots`)).json()) as { game: string; rooms: any[] };
  assert.equal(wbtHttp.game, 'warbots');
  assert.ok(wbtHttp.rooms.some((r) => r.id === 'conquest-iso' && r.mode === 'CONQUEST'));
  assert.ok(wbtHttp.rooms.every((r) => r.game === 'warbots' && r.id !== 'industrial-public'));

  // Protocol cross-guard
  const badProto = new Client(baseHttp);
  badProto.auth.token = token;
  await assert.rejects(
    badProto.joinOrCreate('warbots_battle', { protocol_version: GAME_PROTOCOL_VERSION, username: 'WrongGame', map: 'football', mode: 'TDM', room: 'wrong' }),
  );

  // Verify WarBots Conquest room actually initialized 4 objectives (A, B, C, D) and 500 tickets
  const deadline = Date.now() + 2000;
  while ((wbtRoom.state as any)?.objectives?.size !== 4 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal((wbtRoom.state as any).room_mode, 'CONQUEST');
  assert.equal((wbtRoom.state as any).objectives.size, 4);
  assert.equal((wbtRoom.state as any).tickets_a, 500);
  assert.equal((wbtRoom.state as any).tickets_b, 500);
});
