export const CELL_SIZE = 72;
export const WALL_THICKNESS = 8;
export const GRID_COLS = 11;
export const GRID_ROWS = 8;
export const ARENA_WIDTH = GRID_COLS * CELL_SIZE;
export const ARENA_HEIGHT = GRID_ROWS * CELL_SIZE;

export const TANK_RADIUS = 14;
export const TURRET_RADIUS = 13;
export const TANK_SPEED = 145;        // px/s
export const TANK_TURN_SPEED = 3.4;   // rad/s

export const MAX_HP = 100;
export const MAX_AMMO = 3;
export const FIRE_COOLDOWN = 0.25;    // seconds between shots
export const RELOAD_TIME = 1.4;       // seconds per shell
export const RESPAWN_TIME = 3.0;      // seconds
export const SPAWN_INVULN = 1.5;      // seconds
export const MATCH_DURATION = 180;    // 3-minute deathmatch

export const TANK_COLORS = [
  "#e03131", // Red
  "#1971c2", // Blue
  "#2f9e44", // Green
  "#f08c00", // Orange
  "#7048e8", // Purple
  "#0c8599", // Teal
];

export type PowerUpType =
  | "gatling"
  | "shotgun"
  | "laser"
  | "frag"
  | "ricochet"
  | "shield"
  | "speed";

export interface InputState {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  fire: boolean;
}

export interface WallRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TankState {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  angle: number;
  alive: boolean;
  hp: number;
  respawnTimer: number;
  invulnTimer: number;
  kills: number;
  ammo: number;
  reloadProgress: number; // 0..1
  weapon: Exclude<PowerUpType, "shield" | "speed"> | null;
  weaponCharges: number;
  shield: boolean;
  speedTimer: number;
  ack: number;
  ackAge: number;
}


export interface TurretState {
  id: number;
  x: number;
  y: number;
  angle: number;
  kind: "ammo" | "laser";
  charge: number; // 0 when idle/cooling, 0..1 while telegraphing before fire
  aimX: number;
  aimY: number;
}

export interface BulletState {
  id: number;
  ownerId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  bouncesLeft: number;
  bounced: boolean;
  life: number;
  damage: number;
  kind: "normal" | "gatling" | "shotgun" | "frag" | "shrapnel" | "ricochet" | "turret";
}

export interface PowerUpItem {
  id: number;
  type: PowerUpType;
  x: number;
  y: number;
}

export interface LaserBeam {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  ttl: number;
}

export interface GameEvent {
  kind:
  | "shot"
  | "gatling"
  | "shotgun"
  | "laser"
  | "frag"
  | "ricochet"
  | "wall_hit"
  | "hit"
  | "shield_break"
  | "kill"
  | "pickup"
  | "turret_shot";
  x: number;
  y: number;
  angle?: number;
  color?: string;
  targetId?: string;
  ownerId?: string;
}


export interface GameSnapshot {
  type: "state";
  t: number;
  timeLeft: number;
  tanks: TankState[];
  turrets: TurretState[];
  bullets: BulletState[];
  powerUps: PowerUpItem[];
  lasers: LaserBeam[];
  events: GameEvent[];
  winnerName: string | null;
}
