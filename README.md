# WarBase + Unified Multiplayer Server

Multiplayer combat platform powered by **Colyseus 0.18** (`Node 22` / `TypeScript`) supporting both **WarBase** (`game=warbase`) and **WarBots** (`game=warbots`) from a single Umbrel backend (`warbase-colyseus`).

## Server Architecture (`warbase-colyseus/src/`)

- `src/index.ts` — Server bootstrap, Colyseus transport, map prewarming, seed rooms, graceful shutdown
- `src/game-registry.ts` — Tag-based routing registry (`'warbase'` vs `'warbots'`)
- `src/http/routes.ts` & `src/http/static-assets.ts` — Health, metrics, cached `/api/rooms`, `/api/maps`, `/api/admission`
- **Shared Core:** `world-geometry.ts`, `capsule-contact.ts`, `grenade-simulation.ts`, `admission.ts`, `abuse-protection.ts`, `chat.ts`, `shared/room-directory-helpers.ts`
- **WarBase (`battle`, protocol v16):** `battle-room.ts`, `vehicle-simulation.ts`, `drone-flight.ts`, `conquest-simulation.ts`, `bot-simulation.ts`
- **WarBots (`warbots_battle`, protocol v1):** `warbots/{battle-room,bot-ai,br-zone,loot,humanoid-movement,soldier-hitboxes,weapons,room-directory,schema}.ts`

## Quick Start

```bash
cd warbase-colyseus
npm ci
npm run build
npm test
npm start
```

- **WarBase:** `GET /api/rooms` · `POST /api/rooms` (`CONQUEST` / `TDM` / `FFA`)
- **WarBots:** `GET /api/rooms?game=warbots` · `POST /api/rooms` with `game: "warbots"` (`BR` / `TDM` / `FFA`)
- **Production Umbrel:** Deploy via `warbase-colyseus/deploy/compose.backend.yml`
