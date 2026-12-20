import { createRoom } from '@colyseus/core/MatchMaker';
import type { Application } from 'express';
import { performance } from 'node:perf_hooks';
import { GAME_PROTOCOL_VERSION } from '../schema.js';
import { GAME_REGISTRY, normalizeGameTag, type GameTag } from '../game-registry.js';
import { activeRooms } from '../battle-room.js';
import { warbotsActiveRooms } from '../warbots/battle-room.js';
import { WARBOTS_PROTOCOL_VERSION } from '../warbots/schema.js';
import type { BattleAdmissionControls } from '../admission.js';
import { createOperationsMetricsHandler } from '../metrics-handler.js';
import { processOperationsMetrics, processTimingSnapshot, roomOperationsMetrics, serviceOperationsMetrics } from '../operations-metrics.js';

const DIRECTORY_CACHE_TTL_MS = 750;
const HEALTH_PAYLOAD = {
  status: 'ok',
  server: 'warbase-colyseus',
  protocol: 'colyseus',
  game_protocol: GAME_PROTOCOL_VERSION,
  version: '0.18.10',
  games: {
    warbase: GAME_PROTOCOL_VERSION,
    warbots: WARBOTS_PROTOCOL_VERSION,
  },
} as const;

export interface ApiRoutesDeps {
  admission?: BattleAdmissionControls;
  operationsToken: string;
  getEventLoopStats: () => { p95_ms: number; max_ms: number };
}

/** Register tag-aware HTTP routes (/health, /api/maps, /api/rooms, /api/admission, /internal/metrics). */
export function registerPublicApiRoutes(app: Application, deps: ApiRoutesDeps): void {
  const directoryCache = new Map<GameTag, { expiresAt: number; payload: Record<string, unknown> }>();

  app.get('/health', (_req, res) => res.json(HEALTH_PAYLOAD));
  app.get('/healthcheck', (_req, res) => res.json(HEALTH_PAYLOAD));

  app.get(
    '/internal/metrics',
    createOperationsMetricsHandler(deps.operationsToken, () => {
      const roomMetrics = [...roomOperationsMetrics.values()];
      const sum = (field: keyof (typeof roomMetrics)[number]) =>
        roomMetrics.reduce((total, value) => total + (typeof value[field] === 'number' ? (value[field] as number) : 0), 0);
      const tickCount = sum('tickCount');
      const tickDuration = sum('totalTickDurationMs');
      const maxTickMs = roomMetrics.reduce((max, room) => Math.max(max, room.maxTickDurationMs), 0);
      let totalClients = 0;
      let totalBots = 0;
      for (const room of activeRooms.values()) {
        totalClients += room.clients;
        totalBots += room.bots;
      }
      for (const room of warbotsActiveRooms.values()) {
        totalClients += room.clients;
        totalBots += room.bots;
      }
      const mem = process.memoryUsage();
      return {
        service: 'warbase-colyseus',
        uptime_seconds: Math.floor(process.uptime()),
        rooms: { active: activeRooms.size, warbots_active: warbotsActiveRooms.size, clients: totalClients, bots: totalBots },
        simulation: {
          active_room_aggregates: {
            ticks: tickCount,
            over_budget_ticks: sum('tickOverruns'),
            late_ticks: sum('lateTicks'),
            average_tick_ms: tickCount ? tickDuration / tickCount : 0,
            max_tick_ms: maxTickMs,
          },
          patch_rates_hz: [...new Set(roomMetrics.map((r) => r.patchRateHz).filter(Boolean))],
          recent_window: processTimingSnapshot(),
          event_loop_delay: deps.getEventLoopStats(),
        },
        inputs: {
          active_room_aggregates: {
            consumed: sum('consumedInputs'),
            empty_steps: sum('emptyInputSteps'),
            discarded_stale: sum('discardedStaleInputs'),
            backlog_recovery_events: sum('backlogRecoveryEvents'),
            max_pending: roomMetrics.reduce((max, room) => Math.max(max, room.maxPendingInputs ?? 0), 0),
          },
        },
        validation: {
          active_room_totals: {
            joins: sum('joined'),
            leaves: sum('left'),
            rejected_admissions: sum('rejectedAdmissions'),
            rejected_messages: sum('rejectedMessages'),
            rejected_payloads: sum('rejectedPayloads'),
            rate_limited_messages: sum('rateLimitedMessages'),
          },
          process_lifetime: {
            ...processOperationsMetrics,
            rejected_room_creates: serviceOperationsMetrics.roomCreateRejected,
            rate_limited_room_creates: serviceOperationsMetrics.roomCreateRateLimited,
          },
        },
        process: { rss_bytes: mem.rss, heap_used_bytes: mem.heapUsed },
      };
    }),
  );

  app.get('/api/maps', (req, res) => {
    const descriptor = GAME_REGISTRY[normalizeGameTag(req.query?.game)];
    return res.json(descriptor.mapsPayload);
  });

  if (deps.admission) {
    app.post('/api/admission', deps.admission.issueTicket);
  }

  app.get('/api/rooms', async (req, res) => {
    const tag = normalizeGameTag(req.query?.game);
    const now = performance.now();
    const cached = directoryCache.get(tag);
    if (cached && now < cached.expiresAt) {
      return res.json(cached.payload);
    }
    try {
      const payload = await GAME_REGISTRY[tag].buildDirectory();
      directoryCache.set(tag, { expiresAt: now + DIRECTORY_CACHE_TTL_MS, payload });
      return res.json(payload);
    } catch {
      return res.status(503).json({ error: 'room_directory_unavailable' });
    }
  });

  app.get('/api/rooms/:name', async (req, res) => {
    const tag = normalizeGameTag(req.query?.game);
    try {
      const rooms = await GAME_REGISTRY[tag].listRooms();
      const room = rooms.find((item) => item.room === req.params.name || item.id === req.params.name);
      return room ? res.json(room) : res.status(404).json({ error: 'room_not_found' });
    } catch {
      return res.status(503).json({ error: 'room_directory_unavailable' });
    }
  });

  app.post('/api/rooms', deps.admission?.roomCreateMiddleware ?? ((_req, _res, next) => next()), async (req, res) => {
    if (activeRooms.size + warbotsActiveRooms.size >= 128) {
      serviceOperationsMetrics.roomCreateRejected++;
      return res.status(503).json({ error: 'room_capacity_reached' });
    }
    const tag = normalizeGameTag(req.body?.game ?? req.query?.game);
    const descriptor = GAME_REGISTRY[tag];
    const parsed = descriptor.validateAndBuildCreate(req.body as Record<string, unknown> | undefined);
    if (!parsed.ok) {
      serviceOperationsMetrics.roomCreateRejected++;
      return res.status(400).json({ error: parsed.error });
    }
    try {
      await createRoom(descriptor.colyseusRoomName, parsed.options);
      directoryCache.delete(tag);
      return res.status(201).json(parsed.responseBody);
    } catch (error) {
      if (!(error instanceof Error) || !['Room creation capacity reached', 'Room creation rate limited'].includes(error.message)) {
        serviceOperationsMetrics.roomCreateRejected++;
      }
      console.error(`Failed to create ${tag} Colyseus room`, error);
      return res.status(400).json({ error: 'room_creation_failed' });
    }
  });
}
