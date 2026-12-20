import { LobbyRoom, ServerError, type AuthContext, type Client, type RegisteredHandler } from '@colyseus/core';
import type { Server } from 'colyseus';
import { getConfiguredBattleAdmission } from './admission.js';

interface ScopedLobbyOptions {
  filter?: { name?: string; metadata?: Record<string, unknown> };
  game?: string;
}

const DEFAULT_WARBASE_LOBBY_FILTER = Object.freeze({ name: 'battle' });

/** Lobby subscriptions use the same signed anonymous issuer as combat and lock WarBase to 'battle' listings. */
export class AuthenticatedLobbyRoom extends LobbyRoom {
  static async onAuth(token: string, _options: unknown, _context: AuthContext) {
    const admission = getConfiguredBattleAdmission();
    if (!admission) return true; // Isolated/local unsigned fixtures only.
    const claims = admission.authorizeJoin(token);
    if (!claims) throw new ServerError(401, 'valid_admission_required');
    return { id: claims.id, sub: claims.sub };
  }

  public override async onCreate(options: any) {
    await super.onCreate(options);
    // Defense-in-depth: never drop the room-type isolation filter even if a client sends filter: {}
    this.onMessage('filter', (client: Client, requested: any) => {
      const clientOptions = this.clientOptions[client.sessionId];
      if (!clientOptions) return;
      const requestedName = requested && typeof requested.name === 'string' ? requested.name : '';
      clientOptions.filter = {
        ...(requested && typeof requested === 'object' ? requested : {}),
        name: requestedName === 'warbots_battle' ? 'warbots_battle' : 'battle',
      };
      client.send('rooms', this.filterItemsForClient(clientOptions));
    });
  }

  public override onJoin(client: Client, options: ScopedLobbyOptions) {
    const safeOptions: ScopedLobbyOptions = !Array.isArray(options) && options ? { ...options } : {};
    const requestedName = safeOptions.filter?.name;
    safeOptions.filter = {
      ...(safeOptions.filter ?? {}),
      name: requestedName === 'warbots_battle' || options?.game === 'warbots'
        ? 'warbots_battle'
        : DEFAULT_WARBASE_LOBBY_FILTER.name,
    };
    super.onJoin(client, safeOptions);
  }
}

/** Register the official Colyseus realtime lobby and enable WarBase battle listings only. */
export function configureRealtimeLobby(server: Server, battle: RegisteredHandler): void {
  battle.enableRealtimeListing();
  server.define('lobby', AuthenticatedLobbyRoom);
}
