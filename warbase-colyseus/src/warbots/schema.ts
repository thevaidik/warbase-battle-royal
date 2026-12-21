import { MapSchema, Schema, defineTypes, schema, t } from '@colyseus/schema';
import { VehicleState } from '../schema.js';

export const WARBOTS_PROTOCOL_VERSION = 1;
export const PRESENTATION_VIEW_TAG = 1;
export const PRIVATE_VIEW_TAG = 2;

export class WarBotsPlayerState extends schema({
  x: t.float32().default(0),
  y: t.float32().default(1),
  z: t.float32().default(0),
  vx: t.float32().default(0),
  vy: t.float32().default(0),
  vz: t.float32().default(0),
  yaw: t.float32().default(0),
  pitch: t.float32().default(0),
  username: t.string().default(''),
  animation: t.string().default('idle').view(PRESENTATION_VIEW_TAG),
  animation_code: t.number().default(0).view(PRESENTATION_VIEW_TAG),
  animation_time: t.float32().default(0).view(PRESENTATION_VIEW_TAG),
  pose_time_ms: t.number().default(0),
  weapon_id: t.string().default('ak47').view(PRESENTATION_VIEW_TAG),
  primary_weapon: t.string().default('ak47').view(PRESENTATION_VIEW_TAG),
  secondary_weapon: t.string().default('pistol').view(PRESENTATION_VIEW_TAG),
  health: t.number().default(100),
  armor: t.number().default(50),
  kills: t.number().default(0),
  deaths: t.number().default(0),
  team: t.string().default('A'),
  is_dead: t.boolean().default(false),
  is_crouching: t.boolean().default(false),
  is_ads: t.boolean().default(false),
  is_bot: t.boolean().default(false),
  ammo: t.number().default(30).view(PRIVATE_VIEW_TAG),
  reserve_ammo: t.number().default(90).view(PRIVATE_VIEW_TAG),
  grenades: t.number().default(2).view(PRIVATE_VIEW_TAG),
  ack_input_sequence: t.number().default(0).view(PRIVATE_VIEW_TAG),
  last_shot_id: t.number().default(0).view(PRIVATE_VIEW_TAG),
  alive_rank: t.number().default(0),
  driving_vehicle: t.string().default(''),
  vehicle_index: t.number().default(-1),
  vehicle_generation: t.number().default(0),
}, 'WarBotsPlayerStateBase') {}

export class LootItemState extends Schema {
  id = '';
  kind = 'weapon';
  item_id = 'ak47';
  x = 0;
  y = 0;
  z = 0;
  amount = 1;
  active = true;
}
defineTypes(LootItemState, {
  id: 'string',
  kind: 'string',
  item_id: 'string',
  x: 'float32',
  y: 'float32',
  z: 'float32',
  amount: 'number',
  active: 'boolean',
});

export class WarBotsProjectileState extends schema({
  id: t.string(),
  owner: t.string(),
  kind: t.string(),
  request_id: t.number(),
  x: t.float32(),
  y: t.float32(),
  z: t.float32(),
  vx: t.float32(),
  vy: t.float32(),
  vz: t.float32(),
  active: t.number().default(1),
}, 'WarBotsProjectileStateBase') {}

export class WarBotsObjectiveState extends Schema {
  id = '';
  x = 0;
  y = 0;
  z = 0;
  owner = '';
  capturing_team = '';
  progress = 0;
  contested = false;
  radius = 12;
}
defineTypes(WarBotsObjectiveState, {
  id: 'string',
  x: 'float32',
  y: 'float32',
  z: 'float32',
  owner: 'string',
  capturing_team: 'string',
  progress: 'float32',
  contested: 'boolean',
  radius: 'float32',
});

export class WarBotsBattleState extends Schema {
  players = new MapSchema<WarBotsPlayerState>();
  loot = new MapSchema<LootItemState>();
  grenade_projectiles = new MapSchema<WarBotsProjectileState>();
  protocol_version = WARBOTS_PROTOCOL_VERSION;
  map_name = 'industrial';
  room_mode = 'CONQUEST';
  room_state = 'active';
  winner = '';
  score_a = 0;
  score_b = 0;
  alive_count = 0;
  zone_x = 0;
  zone_z = 0;
  zone_radius = 120;
  target_zone_x = 0;
  target_zone_z = 0;
  target_zone_radius = 120;
  zone_phase = 0;
  zone_damage = 2;
  match_time_s = 0;
  objectives = new MapSchema<WarBotsObjectiveState>();
  tickets_a = 500;
  tickets_b = 500;
  vehicles = new MapSchema<VehicleState>();
}
defineTypes(WarBotsBattleState, {
  players: { map: WarBotsPlayerState },
  loot: { map: LootItemState },
  grenade_projectiles: { map: WarBotsProjectileState },
  protocol_version: 'number',
  map_name: 'string',
  room_mode: 'string',
  room_state: 'string',
  winner: 'string',
  score_a: 'number',
  score_b: 'number',
  alive_count: 'number',
  zone_x: 'float32',
  zone_z: 'float32',
  zone_radius: 'float32',
  target_zone_x: 'float32',
  target_zone_z: 'float32',
  target_zone_radius: 'float32',
  zone_phase: 'number',
  zone_damage: 'number',
  match_time_s: 'float32',
  objectives: { map: WarBotsObjectiveState },
  tickets_a: 'number',
  tickets_b: 'number',
  vehicles: { map: VehicleState },
});
