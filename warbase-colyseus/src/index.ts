import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Server } from 'colyseus';
import { createRoom } from '@colyseus/core/MatchMaker';
import { WebSocketTransport } from '@colyseus/ws-transport';
import express from 'express';
import { GAME_PROTOCOL_VERSION } from './schema.js';
import { BattleRoom } from './battle-room.js';
import { WarBotsBattleRoom } from './warbots/battle-room.js';
import { WARBOTS_PROTOCOL_VERSION } from './warbots/schema.js';
import { prewarmBotNavigation } from './bot-simulation.js';
import { loadWorldGeometry, PLAYABLE_MAPS, releaseWorldGeometry, WARBOTS_MAPS } from './world-geometry.js';
import { configureBattleAdmission, loadAdmissionGatewaySecret, loadAdmissionSecret } from './admission.js';
import { configureRealtimeLobby } from './lobby.js';
import { ConquestQueue } from './conquest-queue.js';
import { createRoomInfrastructure } from './room-infrastructure.js';
import { applyPublicCorsMiddleware } from './cors.js';
import { mountOperationsTools } from './operations-tools.js';
import { createPrivateAdmin, privateAdminOnly } from './private-admin.js';
import { registerPublicApiRoutes } from './http/routes.js';
import { mountStaticCandidateAssets } from './http/static-assets.js';

const port = Number(process.env.PORT ?? 8081);
const host = process.env.HOST ?? '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';
const localMonitorEnabled = process.env.ENABLE_LOCAL_MONITOR === '1';
const privateMonitorEnabled = process.env.ENABLE_PRIVATE_MONITOR === '1';
const isLoopbackHost = host === '127.0.0.1' || host === '::1';

if (localMonitorEnabled && (isProduction || !isLoopbackHost)) {
  throw new Error('The Colyseus monitoring panel is local-only; use a non-production server bound to 127.0.0.1 or ::1.');
}
if (privateMonitorEnabled && !isProduction) {
  throw new Error('ENABLE_PRIVATE_MONITOR is reserved for the production candidate behind its Tailscale-only host binding.');
}

const positiveLimit = (key: string, fallback: number): number => {
  const raw = String(process.env[key] ?? '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer.`);
  return value;
};

const admissionSecretPath = String(process.env.ADMISSION_JWT_SECRET_FILE ?? '').trim();
const admissionGatewaySecretPath = String(process.env.ADMISSION_GATEWAY_SECRET_FILE ?? '').trim();
const admissionTrustedProxyCidrs = String(process.env.ADMISSION_TRUSTED_PROXY_CIDRS ?? '')
  .split(',')
  .map((cidr) => cidr.trim())
  .filter(Boolean);

if (isProduction && !admissionSecretPath) {
  throw new Error('ADMISSION_JWT_SECRET_FILE is required in production for anonymous gameplay admission.');
}
if (isProduction && !admissionGatewaySecretPath) {
  throw new Error('ADMISSION_GATEWAY_SECRET_FILE is required in production for trusted proxy attribution.');
}
if (isProduction && admissionTrustedProxyCidrs.length === 0) {
  throw new Error('ADMISSION_TRUSTED_PROXY_CIDRS must pin the immediate gateway peer in production.');
}

const admission = configureBattleAdmission({
  secret: admissionSecretPath ? loadAdmissionSecret(process.env) : randomBytes(32).toString('base64url'),
  gatewaySecret: admissionGatewaySecretPath ? loadAdmissionGatewaySecret(process.env) : undefined,
  trustedProxyCidrs: admissionTrustedProxyCidrs,
  perCallerLimit: positiveLimit('ADMISSION_ISSUE_PER_CALLER_PER_MINUTE', 30),
  globalLimit: positiveLimit('ADMISSION_ISSUE_GLOBAL_PER_MINUTE', 300),
  playerJoinLimit: positiveLimit('ADMISSION_PLAYER_JOINS_PER_MINUTE', 30),
  playerRoomCreateLimit: positiveLimit('ADMISSION_PLAYER_ROOM_CREATES_PER_MINUTE', 4),
});

const privateAdmin = await createPrivateAdmin(process.env);
const staticDirectory = String(process.env.STATIC_DIR ?? '').trim() ? resolve(String(process.env.STATIC_DIR).trim()) : '';
const publicAddress = String(process.env.PUBLIC_ADDRESS ?? '').trim() || undefined;
const operationsTokenFile = String(process.env.OPS_METRICS_TOKEN_FILE ?? '').trim();
const operationsToken =
  (operationsTokenFile ? readFileSync(operationsTokenFile, 'utf8').trim() : '') || String(process.env.OPS_METRICS_TOKEN ?? '');

const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
if (operationsToken) eventLoopDelay.enable();

const roomInfrastructure = await createRoomInfrastructure(process.env);
const gameServer = new Server({
  ...roomInfrastructure,
  transport: new WebSocketTransport(),
  greet: false,
  publicAddress,
  express: (app) => {
    app.set('trust proxy', 1);
    app.use(express.json({ limit: '16kb' }));
    applyPublicCorsMiddleware(app);
    if (privateAdmin) {
      app.use(['/admin', '/admin-api'], privateAdminOnly);
      app.use(privateAdmin.middleware);
    }
    mountOperationsTools(app, {
      monitorEnabled: localMonitorEnabled || privateMonitorEnabled,
      localPlaygroundEnabled: localMonitorEnabled,
      host,
      production: isProduction,
      adminGuard: privateAdmin?.guard,
    });
    registerPublicApiRoutes(app, {
      admission,
      operationsToken,
      getEventLoopStats: () => ({
        p95_ms: eventLoopDelay.percentile(95) / 1e6,
        max_ms: eventLoopDelay.max / 1e6,
      }),
    });
    mountStaticCandidateAssets(app, staticDirectory);
  },
});

const battleHandler = gameServer.define('battle', BattleRoom).filterBy(['room']);
gameServer.define('warbots_battle', WarBotsBattleRoom).filterBy(['room']);
configureRealtimeLobby(gameServer, battleHandler);
gameServer.define('conquest_queue', ConquestQueue).filterBy(['map']);

let shuttingDown = false;
async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => {
    console.error('Colyseus shutdown exceeded 5 seconds; exiting');
    process.exit(1);
  }, 5_000);
  forceExit.unref();
  try {
    await gameServer.gracefullyShutdown(false);
    if (privateAdmin) await privateAdmin.database.shutdown();
  } catch (error) {
    console.error('Failed to shut down Colyseus cleanly', error);
    exitCode = 1;
  } finally {
    clearTimeout(forceExit);
  }
  process.exitCode = exitCode;
}

const navigationWarmStarted = performance.now();
for (const map of PLAYABLE_MAPS) {
  const geometry = loadWorldGeometry(map);
  if (!geometry) throw new Error(`Unable to load navigation geometry for ${map}`);
  prewarmBotNavigation(geometry);
  releaseWorldGeometry(map);
}
for (const wbMap of WARBOTS_MAPS) {
  if (!loadWorldGeometry(wbMap, WARBOTS_MAPS)) throw new Error(`Unable to load WarBots geometry for ${wbMap}`);
  releaseWorldGeometry(wbMap);
}
const navigationWarmMs = performance.now() - navigationWarmStarted;
const navigationMemory = process.memoryUsage();
console.log(
  `Geometry & navigation prewarmed for ${PLAYABLE_MAPS.length} WarBase + ${WARBOTS_MAPS.length} WarBots maps in ${navigationWarmMs.toFixed(0)} ms (RSS ${(navigationMemory.rss / 1024 / 1024).toFixed(1)} MiB)`,
);

gameServer
  .listen(port, host)
  .then(async () => {
    const address = (gameServer as any).transport.server?.address?.();
    const boundPort = typeof address === 'object' && address ? address.port : port;
    console.log(
      `Unified WarBase (v${GAME_PROTOCOL_VERSION}) + WarBots (v${WARBOTS_PROTOCOL_VERSION}) Colyseus server listening on ${host}:${boundPort}`,
    );
    if (localMonitorEnabled) console.log(`Local Colyseus monitor: http://${host}:${boundPort}/monitor`);
    if (privateMonitorEnabled) {
      console.log('Private Colyseus monitor enabled; expose it only through the host Tailscale address.');
    }

    const seedWarBotsRooms = [
      { game: 'warbots', room: 'conquest-industrial', name: 'Industrial Zone (CONQUEST)', map: 'industrial', mode: 'CONQUEST', bots: 6 },
      { game: 'warbots', room: 'tdm-football', name: 'Football Stadium (TDM)', map: 'football', mode: 'TDM', bots: 6 },
      { game: 'warbots', room: 'ffa-canyon', name: "Devil's Canyon (FFA)", map: 'canyon', mode: 'FFA', bots: 6 },
      { game: 'warbots', room: 'conquest-military_base', name: 'Military Base (CONQUEST)', map: 'military_base', mode: 'CONQUEST', bots: 6 },
      { game: 'warbots', room: 'tdm-cosmodrome', name: 'Titan Cosmodrome (TDM)', map: 'cosmodrome', mode: 'TDM', bots: 6 },
      { game: 'warbots', room: 'conquest-dam', name: 'Black Rock Dam (CONQUEST)', map: 'dam', mode: 'CONQUEST', bots: 6 },
      { game: 'warbots', room: 'tdm-skyline', name: 'Neo Skyline (TDM)', map: 'skyline', mode: 'TDM', bots: 6 },
    ];
    for (const seed of seedWarBotsRooms) {
      try {
        await createRoom('warbots_battle', seed);
      } catch {
        /* Ignore if already seeded on another worker. */
      }
    }
  })
  .catch(async (error) => {
    console.error('Failed to start Colyseus server', error);
    await shutdown(1);
    process.exit(1);
  });

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
