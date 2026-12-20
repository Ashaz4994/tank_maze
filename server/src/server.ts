import { routePartykitRequest, Server, type Connection, type WSMessage } from "partyserver";
import { generateMaze, resolveTankCollision, type GeneratedMaze } from "../../client/src/shared/maze";
import {
  CELL_SIZE,
  FIRE_COOLDOWN,
  GRID_COLS,
  GRID_ROWS,
  MATCH_DURATION,
  MAX_AMMO,
  MAX_HP,
  RELOAD_TIME,
  RESPAWN_TIME,
  SPAWN_INVULN,
  TANK_COLORS,
  TANK_RADIUS,
  TANK_SPEED,
  TANK_TURN_SPEED,
  TURRET_RADIUS,
  type BulletState,
  type GameEvent,
  type GameSnapshot,
  type InputState,
  type LaserBeam,
  type PowerUpItem,
  type PowerUpType,
  type TankState,
  type TurretState,
} from "../../client/src/shared/types";

type Env = { TankRoom: DurableObjectNamespace<TankRoom> };

interface PlayerInternal {
  tank: TankState;
  input: InputState;
  fireCooldown: number;
  reloadTimer: number;
  gatlingLeft: number;
  gatlingTimer: number;
  lastAckSeq: number;
  ackAge: number;
}


interface TurretInternal {
  state: TurretState;
  cooldown: number;
  charging: boolean;
  chargeTime: number;
}

const ALL_POWERUPS: PowerUpType[] = [
  "gatling",
  "shotgun",
  "laser",
  "frag",
  "ricochet",
  "shield",
  "speed",
];

const TURRET_CHARGE_DURATION = 0.75; // telegraph window before firing
const TURRET_RANGE = 430;

function normalizeAngle(a: number): number {
  const tau = Math.PI * 2;
  return (((a % tau) + tau * 1.5) % tau) - Math.PI;
}

export class TankRoom extends Server<Env> {
  static options = { hibernate: false };

  maze: GeneratedMaze = generateMaze(GRID_COLS, GRID_ROWS);
  players = new Map<string, PlayerInternal>();
  turrets: TurretInternal[] = [];
  bullets: BulletState[] = [];
  powerUps: PowerUpItem[] = [];
  lasers: LaserBeam[] = [];
  pendingEvents: GameEvent[] = [];

  nextEntityId = 1;
  colorIndex = 0;
  timeLeft = MATCH_DURATION;
  winnerName: string | null = null;
  resetTimer = 0;
  powerUpSpawnTimer = 5;

  tickInterval: ReturnType<typeof setInterval> | null = null;
  tickCount = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.spawnTurrets();
  }

  emit(ev: GameEvent) {
    if (this.pendingEvents.length < 32) {
      this.pendingEvents.push(ev);
    }
  }

  spawnTurrets() {
    this.turrets = [];
    const kinds: ("ammo" | "laser")[] = ["ammo", "laser", "ammo"];

    // Prefer interior tiles (not along the outer edge) so turrets control corridors
    const interior = this.maze.tileCenters.filter(
      (t) =>
        t.x > CELL_SIZE &&
        t.x < (GRID_COLS - 1) * CELL_SIZE &&
        t.y > CELL_SIZE &&
        t.y < (GRID_ROWS - 1) * CELL_SIZE
    );
    const pool = [...interior].sort(() => Math.random() - 0.5);

    for (const kind of kinds) {
      let chosen = pool.find((tile) =>
        this.turrets.every((tu) => Math.hypot(tile.x - tu.state.x, tile.y - tu.state.y) > CELL_SIZE * 2.5)
      );
      if (!chosen) chosen = pool[0];
      if (!chosen) break;

      const angle = Math.random() * Math.PI * 2;
      this.turrets.push({
        state: {
          id: this.nextEntityId++,
          x: chosen.x,
          y: chosen.y,
          angle,
          kind,
          charge: 0,
          aimX: chosen.x,
          aimY: chosen.y,
        },
        cooldown: 2.0 + Math.random() * 1.5,
        charging: false,
        chargeTime: 0,
      });
    }
  }

  ensureLoop() {
    if (this.tickInterval) return;
    let last = Date.now();
    this.tickInterval = setInterval(() => {
      const now = Date.now();
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      this.step(dt);
      this.tickCount++;
      if (this.tickCount % 2 === 0) this.broadcastState();
    }, 1000 / 60);
  }

  onConnect(conn: Connection) {
    const color = TANK_COLORS[this.colorIndex++ % TANK_COLORS.length];
    const spawn = this.findSafestSpawn();
    const tank: TankState = {
      id: conn.id,
      name: `P${this.players.size + 1}`,
      color,
      x: spawn.x,
      y: spawn.y,
      angle: Math.random() * Math.PI * 2,
      alive: true,
      hp: MAX_HP,
      ack: 0,
      ackAge: 0,
      respawnTimer: 0,
      invulnTimer: SPAWN_INVULN,
      kills: 0,
      ammo: MAX_AMMO,
      reloadProgress: 0,
      weapon: null,
      weaponCharges: 0,
      shield: false,
      speedTimer: 0,
    };

    this.players.set(conn.id, {
      tank,
      input: { up: false, down: false, left: false, right: false, fire: false },
      fireCooldown: 0,
      reloadTimer: 0,
      gatlingLeft: 0,
      gatlingTimer: 0,
      lastAckSeq: 0,
      ackAge: 0,
    });

    conn.send(JSON.stringify({ type: "welcome", id: conn.id, walls: this.maze.walls }));
    this.ensureLoop();
    this.broadcastState();
  }

  onClose(conn: Connection) {
    this.players.delete(conn.id);
    if (this.players.size === 0) {
      if (this.tickInterval) {
        clearInterval(this.tickInterval);
        this.tickInterval = null;
      }
      this.maze = generateMaze(GRID_COLS, GRID_ROWS);
      this.spawnTurrets();
      this.bullets = [];
      this.powerUps = [];
      this.lasers = [];
      this.pendingEvents = [];
      this.timeLeft = MATCH_DURATION;
      this.winnerName = null;
      this.colorIndex = 0;
    }
  }

  onMessage(conn: Connection, message: WSMessage) {
    if (typeof message !== "string") return;
    const p = this.players.get(conn.id);
    if (!p) return;

    try {
      const data = JSON.parse(message);
      if (data.type === "ping") {
        conn.send(JSON.stringify({ type: "pong", t: data.t }));
      } else if (data.type === "input") {
        p.input = data.input;
        if (typeof data.seq === "number") {
          p.lastAckSeq = data.seq;
          p.ackAge = 0;
        }
      } else if (data.type === "name" && typeof data.name === "string") {
        p.tank.name = data.name.trim().slice(0, 14) || p.tank.name;
        this.broadcastState();
      }

    } catch {
      // ignore malformed messages
    }
  }

  hasActivePowerUp(p: PlayerInternal): boolean {
    const t = p.tank;
    return t.weapon !== null || p.gatlingLeft > 0 || t.shield || t.speedTimer > 0;
  }

  step(dt: number) {
    if (this.winnerName) {
      this.resetTimer -= dt;
      if (this.resetTimer <= 0) this.startNewMatch();
      return;
    }

    if (this.players.size >= 1) {
      this.timeLeft = Math.max(0, this.timeLeft - dt);
      if (this.timeLeft === 0) {
        this.finishMatch();
        return;
      }
    }

    // Power-up spawning (avoid turret tiles)
    this.powerUpSpawnTimer -= dt;
    if (this.powerUpSpawnTimer <= 0 && this.powerUps.length < 4) {
      this.powerUpSpawnTimer = 6 + Math.random() * 2;
      const validTiles = this.maze.tileCenters.filter((tile) =>
        this.turrets.every((tu) => Math.hypot(tile.x - tu.state.x, tile.y - tu.state.y) > CELL_SIZE * 0.6)
      );
      if (validTiles.length > 0) {
        const tile = validTiles[Math.floor(Math.random() * validTiles.length)];
        const type = ALL_POWERUPS[Math.floor(Math.random() * ALL_POWERUPS.length)];
        this.powerUps.push({ id: this.nextEntityId++, type, x: tile.x, y: tile.y });
      }
    }

    // Update tanks
    for (const p of this.players.values()) {
      const t = p.tank;

      if (!t.alive) {
        t.respawnTimer -= dt;
        if (t.respawnTimer <= 0) this.respawnTank(p);
        continue;
      }

      if (p.lastAckSeq > 0) p.ackAge += dt;


      if (t.invulnTimer > 0) t.invulnTimer = Math.max(0, t.invulnTimer - dt);
      if (t.speedTimer > 0) t.speedTimer = Math.max(0, t.speedTimer - dt);
      if (p.fireCooldown > 0) p.fireCooldown = Math.max(0, p.fireCooldown - dt);

      if (t.ammo < MAX_AMMO) {
        p.reloadTimer += dt;
        if (p.reloadTimer >= RELOAD_TIME) {
          t.ammo++;
          p.reloadTimer = 0;
        }
        t.reloadProgress = t.ammo < MAX_AMMO ? p.reloadTimer / RELOAD_TIME : 0;
      } else {
        p.reloadTimer = 0;
        t.reloadProgress = 0;
      }

      const speedMult = t.speedTimer > 0 ? 1.35 : 1;
      if (p.input.left) t.angle -= TANK_TURN_SPEED * speedMult * dt;
      if (p.input.right) t.angle += TANK_TURN_SPEED * speedMult * dt;

      let move = 0;
      if (p.input.up) move += 1;
      if (p.input.down) move -= 0.7;

      if (move !== 0) {
        t.x += Math.cos(t.angle) * TANK_SPEED * speedMult * move * dt;
        t.y += Math.sin(t.angle) * TANK_SPEED * speedMult * move * dt;
        this.resolveTankWalls(t);
      }

      if (p.gatlingLeft > 0) {
        p.gatlingTimer -= dt;
        if (p.gatlingTimer <= 0) {
          p.gatlingTimer = 0.08;
          p.gatlingLeft--;
          const spread = (Math.random() - 0.5) * 0.22;
          this.spawnBullet(t.id, t.x, t.y, t.angle + spread, 340, 3, 0, 1.4, "gatling", 14, TANK_RADIUS);
          this.emit({ kind: "gatling", x: t.x, y: t.y, angle: t.angle });
        }
      }

      if (p.input.fire && p.fireCooldown <= 0) {
        this.handleFire(p);
      }

      if (!this.hasActivePowerUp(p)) {
        for (let i = this.powerUps.length - 1; i >= 0; i--) {
          const item = this.powerUps[i];
          if (Math.hypot(t.x - item.x, t.y - item.y) < TANK_RADIUS + 14) {
            this.applyPowerUp(t, item.type);
            this.emit({ kind: "pickup", x: item.x, y: item.y, color: t.color });
            this.powerUps.splice(i, 1);
            break;
          }
        }
      }
    }

    // Update arena turrets
    this.updateTurrets(dt);

    // Update bullets
    this.updateBullets(dt);

    // Decay lasers
    for (let i = this.lasers.length - 1; i >= 0; i--) {
      this.lasers[i].ttl -= dt;
      if (this.lasers[i].ttl <= 0) this.lasers.splice(i, 1);
    }
  }

  updateTurrets(dt: number) {
    for (const tu of this.turrets) {
      const s = tu.state;

      // Find nearest visible, vulnerable tank
      let nearest: TankState | null = null;
      let nearestDist = TURRET_RANGE;

      for (const p of this.players.values()) {
        const t = p.tank;
        if (!t.alive || t.invulnTimer > 0) continue;
        const d = Math.hypot(t.x - s.x, t.y - s.y);
        if (d < nearestDist && this.hasLineOfSight(s.x, s.y, t.x, t.y)) {
          nearest = t;
          nearestDist = d;
        }
      }

      if (tu.charging) {
        tu.chargeTime += dt;
        s.charge = Math.min(1, tu.chargeTime / TURRET_CHARGE_DURATION);

        // Track target during first 60% of charge, then lock angle for fair dodging
        if (nearest && s.charge < 0.6) {
          const desired = Math.atan2(nearest.y - s.y, nearest.x - s.x);
          const diff = normalizeAngle(desired - s.angle);
          s.angle += Math.sign(diff) * Math.min(Math.abs(diff), 3.6 * dt);
        }

        const hit = this.raycastWall(s.x, s.y, s.angle, TURRET_RANGE + 80);
        s.aimX = hit.x;
        s.aimY = hit.y;

        if (tu.chargeTime >= TURRET_CHARGE_DURATION) {
          this.fireTurret(tu);
          tu.charging = false;
          tu.chargeTime = 0;
          s.charge = 0;
          tu.cooldown = 3.0 + Math.random() * 1.0; // fires every 3–4 seconds
        }
      } else {
        tu.cooldown = Math.max(0, tu.cooldown - dt);
        s.charge = 0;

        if (nearest) {
          const desired = Math.atan2(nearest.y - s.y, nearest.x - s.x);
          const diff = normalizeAngle(desired - s.angle);
          s.angle += Math.sign(diff) * Math.min(Math.abs(diff), 2.5 * dt);

          if (tu.cooldown <= 0 && Math.abs(diff) < 0.45) {
            tu.charging = true;
            tu.chargeTime = 0;
          }
        } else {
          // Gentle patrol sweep when idle
          s.angle += 0.55 * dt;
        }
      }
    }
  }

  fireTurret(tu: TurretInternal) {
    const s = tu.state;
    if (s.kind === "laser") {
      this.fireLaserRay("__turret__", s.x, s.y, s.angle, TURRET_RADIUS + 4, "#ff3b30", 45);
      this.emit({ kind: "laser", x: s.x, y: s.y, angle: s.angle, color: "#ff3b30" });
    } else {
      this.spawnBullet("__turret__", s.x, s.y, s.angle, 330, 5, 0, 2.2, "turret", 30, TURRET_RADIUS);
      this.emit({ kind: "turret_shot", x: s.x, y: s.y, angle: s.angle });
    }
  }

  hasLineOfSight(x1: number, y1: number, x2: number, y2: number): boolean {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.ceil(dist / 8);
    if (steps <= 1) return true;
    const dx = (x2 - x1) / steps;
    const dy = (y2 - y1) / steps;
    for (let i = 1; i < steps; i++) {
      if (this.pointHitsWall(x1 + dx * i, y1 + dy * i, 2)) return false;
    }
    return true;
  }

  raycastWall(x: number, y: number, angle: number, maxDist: number) {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let rx = x + dx * (TURRET_RADIUS + 4);
    let ry = y + dy * (TURRET_RADIUS + 4);
    const steps = Math.ceil(maxDist / 5);
    for (let i = 0; i < steps; i++) {
      rx += dx * 5;
      ry += dy * 5;
      if (this.pointHitsWall(rx, ry, 2)) break;
    }
    return { x: rx, y: ry };
  }

  handleFire(p: PlayerInternal) {
    const t = p.tank;
    t.invulnTimer = 0;

    if (t.weapon) {
      const weapon = t.weapon;
      t.weaponCharges--;
      if (t.weaponCharges <= 0) t.weapon = null;
      p.fireCooldown = FIRE_COOLDOWN;

      if (weapon === "gatling") {
        p.gatlingLeft = 10;
        p.gatlingTimer = 0;
      } else if (weapon === "shotgun") {
        for (let i = -2; i <= 2; i++) {
          this.spawnBullet(t.id, t.x, t.y, t.angle + i * 0.13, 300, 3.5, 0, 0.75, "shotgun", 22, TANK_RADIUS);
        }
        this.emit({ kind: "shotgun", x: t.x, y: t.y, angle: t.angle, color: t.color, ownerId: t.id });
      } else if (weapon === "frag") {
        this.spawnBullet(t.id, t.x, t.y, t.angle, 195, 6.5, 0, 1.8, "frag", 55, TANK_RADIUS);
        this.emit({ kind: "shot", x: t.x, y: t.y, angle: t.angle, color: t.color, ownerId: t.id });
      } else if (weapon === "ricochet") {
        this.spawnBullet(t.id, t.x, t.y, t.angle, 290, 4.5, 5, 4.0, "ricochet", 35, TANK_RADIUS);
        this.emit({ kind: "shot", x: t.x, y: t.y, angle: t.angle, color: "#ff6b00", ownerId: t.id });
      } else if (weapon === "laser") {
        this.fireLaserRay(t.id, t.x, t.y, t.angle, TANK_RADIUS + 4, t.color, 70);
        this.emit({ kind: "shot", x: t.x, y: t.y, angle: t.angle, color: t.color, ownerId: t.id });
      }
      return;
    }

    if (t.ammo <= 0) return;
    t.ammo--;
    p.fireCooldown = FIRE_COOLDOWN;
    this.spawnBullet(t.id, t.x, t.y, t.angle, 280, 4.5, 0, 2.5, "normal", 35, TANK_RADIUS);
    this.emit({ kind: "shot", x: t.x, y: t.y, angle: t.angle, color: t.color });
  }

  spawnBullet(
    ownerId: string,
    originX: number,
    originY: number,
    angle: number,
    speed: number,
    radius: number,
    bouncesLeft: number,
    life: number,
    kind: BulletState["kind"],
    damage: number,
    originRadius: number
  ) {
    const muzzleDist = originRadius + radius + 3;
    this.bullets.push({
      id: this.nextEntityId++,
      ownerId,
      x: originX + Math.cos(angle) * muzzleDist,
      y: originY + Math.sin(angle) * muzzleDist,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      radius,
      bouncesLeft,
      bounced: false,
      life,
      damage,
      kind,
    });
  }

  fireLaserRay(
    shooterId: string,
    originX: number,
    originY: number,
    angle: number,
    offset: number,
    color: string,
    damage: number
  ) {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const startX = originX + dx * offset;
    const startY = originY + dy * offset;
    let x = startX;
    let y = startY;
    const hitIds = new Set<string>();

    for (let step = 0; step < 300; step++) {
      x += dx * 4;
      y += dy * 4;
      if (this.pointHitsWall(x, y, 2)) break;

      for (const target of this.players.values()) {
        if (!target.tank.alive || target.tank.id === shooterId || hitIds.has(target.tank.id)) {
          continue;
        }
        if (Math.hypot(target.tank.x - x, target.tank.y - y) < TANK_RADIUS) {
          hitIds.add(target.tank.id);
          this.hitTank(target.tank, shooterId, damage);
        }
      }
    }

    this.lasers.push({
      id: this.nextEntityId++,
      x1: startX,
      y1: startY,
      x2: x,
      y2: y,
      color,
      ttl: 0.25,
    });
  }

  detonateFrag(b: BulletState) {
    this.emit({ kind: "frag", x: b.x, y: b.y });
    const pellets = 10;
    for (let i = 0; i < pellets; i++) {
      const a = (Math.PI * 2 * i) / pellets;
      this.bullets.push({
        id: this.nextEntityId++,
        ownerId: b.ownerId,
        x: b.x,
        y: b.y,
        vx: Math.cos(a) * 260,
        vy: Math.sin(a) * 260,
        radius: 3.5,
        bouncesLeft: 0,
        bounced: false,
        life: 0.55,
        damage: 20,
        kind: "shrapnel",
      });
    }
  }

  updateBullets(dt: number) {
    const substeps = 2;
    const subDt = dt / substeps;

    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      b.life -= dt;
      if (b.life <= 0) {
        if (b.kind === "frag") this.detonateFrag(b);
        this.bullets.splice(i, 1);
        continue;
      }

      let destroyed = false;

      for (let s = 0; s < substeps && !destroyed; s++) {
        const nextX = b.x + b.vx * subDt;
        const nextY = b.y + b.vy * subDt;

        const hitX = this.pointHitsWall(nextX, b.y, b.radius);
        const hitY = this.pointHitsWall(b.x, nextY, b.radius);

        if (hitX || hitY) {
          if (b.kind === "frag") {
            this.detonateFrag(b);
            destroyed = true;
            break;
          }
          if (b.bouncesLeft > 0) {
            b.bouncesLeft--;
            b.bounced = true;
            if (hitX) b.vx = -b.vx;
            if (hitY) b.vy = -b.vy;
            this.emit({ kind: "ricochet", x: b.x, y: b.y });
          } else {
            this.emit({ kind: "wall_hit", x: b.x, y: b.y });
            destroyed = true;
            break;
          }
        } else {
          b.x = nextX;
          b.y = nextY;
        }

        for (const p of this.players.values()) {
          const t = p.tank;
          if (!t.alive) continue;
          if (b.ownerId === t.id && !b.bounced && b.kind !== "shrapnel") continue;
          if (Math.hypot(t.x - b.x, t.y - b.y) < TANK_RADIUS + b.radius) {
            this.hitTank(t, b.ownerId, b.damage);
            destroyed = true;
            break;
          }
        }
      }

      if (destroyed) this.bullets.splice(i, 1);
    }
  }

  hitTank(victim: TankState, killerId: string, damage: number) {
    if (victim.invulnTimer > 0) return;

    if (victim.shield) {
      victim.shield = false;
      victim.invulnTimer = 0.25;
      this.emit({ kind: "shield_break", x: victim.x, y: victim.y, targetId: victim.id });
      return;
    }

    victim.hp = Math.max(0, victim.hp - damage);
    if (victim.hp > 0) {
      this.emit({ kind: "hit", x: victim.x, y: victim.y, color: victim.color, targetId: victim.id });
      return;
    }

    victim.alive = false;
    victim.respawnTimer = RESPAWN_TIME;
    victim.weapon = null;
    victim.weaponCharges = 0;
    victim.speedTimer = 0;

    const victimPlayer = this.players.get(victim.id);
    if (victimPlayer) victimPlayer.gatlingLeft = 0;

    this.emit({ kind: "kill", x: victim.x, y: victim.y, color: victim.color, targetId: victim.id });

    if (killerId === victim.id) {
      victim.kills = Math.max(0, victim.kills - 1);
    } else if (killerId !== "__turret__") {
      const killer = this.players.get(killerId);
      if (killer) killer.tank.kills++;
    }
  }

  applyPowerUp(t: TankState, type: PowerUpType) {
    if (type === "shield") {
      t.shield = true;
    } else if (type === "speed") {
      t.speedTimer = 7.0;
    } else {
      t.weapon = type;
      t.weaponCharges = type === "ricochet" ? 3 : type === "shotgun" ? 2 : 1;
    }
  }

  respawnTank(p: PlayerInternal) {
    const pos = this.findSafestSpawn();
    p.tank.x = pos.x;
    p.tank.y = pos.y;
    p.tank.angle = Math.random() * Math.PI * 2;
    p.tank.alive = true;
    p.tank.hp = MAX_HP;
    p.tank.invulnTimer = SPAWN_INVULN;
    p.tank.ammo = MAX_AMMO;
    p.tank.speedTimer = 0;
    p.gatlingLeft = 0;
    p.reloadTimer = 0;
    p.tank.reloadProgress = 0;
  }

  findSafestSpawn() {
    const validTiles = this.maze.tileCenters.filter((tile) =>
      this.turrets.every((tu) => Math.hypot(tile.x - tu.state.x, tile.y - tu.state.y) > CELL_SIZE * 0.7)
    );
    const tiles = validTiles.length > 0 ? validTiles : this.maze.tileCenters;
    const aliveTanks = [...this.players.values()].filter((p) => p.tank.alive);
    if (aliveTanks.length === 0) {
      return tiles[Math.floor(Math.random() * tiles.length)];
    }

    let best = tiles[0];
    let bestDist = -1;
    for (const tile of tiles) {
      let minDist = Infinity;
      for (const p of aliveTanks) {
        minDist = Math.min(minDist, Math.hypot(tile.x - p.tank.x, tile.y - p.tank.y));
      }
      if (minDist > bestDist) {
        bestDist = minDist;
        best = tile;
      }
    }
    return best;
  }

  resolveTankWalls(t: TankState) {
    resolveTankCollision(
      t,
      this.maze.walls,
      this.turrets.map((tu) => tu.state)
    );
  }


  pointHitsWall(x: number, y: number, r: number): boolean {
    for (const w of this.maze.walls) {
      if (x + r > w.x && x - r < w.x + w.w && y + r > w.y && y - r < w.y + w.h) {
        return true;
      }
    }
    return false;
  }

  finishMatch() {
    const ranked = [...this.players.values()].sort((a, b) => b.tank.kills - a.tank.kills);
    this.winnerName = ranked[0] ? `${ranked[0].tank.name} (${ranked[0].tank.kills} kills)` : "Draw";
    this.resetTimer = 5;
    this.broadcastState();
  }

  startNewMatch() {
    this.maze = generateMaze(GRID_COLS, GRID_ROWS);
    this.spawnTurrets();
    this.bullets = [];
    this.powerUps = [];
    this.lasers = [];
    this.pendingEvents = [];
    this.timeLeft = MATCH_DURATION;
    this.winnerName = null;
    for (const p of this.players.values()) {
      p.tank.kills = 0;
      p.tank.shield = false;
      p.tank.speedTimer = 0;
      p.tank.weapon = null;
      this.respawnTank(p);
    }
    this.broadcast(JSON.stringify({ type: "maze", walls: this.maze.walls }));
    this.broadcastState();
  }


  broadcastState() {
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const r3 = (n: number) => Math.round(n * 1000) / 1000;

    const snapshot: GameSnapshot = {
      type: "state",
      t: Date.now(),
      timeLeft: Math.ceil(this.timeLeft),
      tanks: [...this.players.values()].map((p) => {
        const t = p.tank;
        return {
          ...t,
          x: r1(t.x),
          y: r1(t.y),
          angle: r3(t.angle),
          respawnTimer: r1(t.respawnTimer),
          invulnTimer: r1(t.invulnTimer),
          reloadProgress: r3(t.reloadProgress),
          speedTimer: r1(t.speedTimer),
          ack: p.lastAckSeq,
          ackAge: r3(p.ackAge),
        };
      }),
      turrets: this.turrets.map(({ state: tu }) => ({
        ...tu,
        angle: r3(tu.angle),
        charge: r3(tu.charge),
        aimX: r1(tu.aimX),
        aimY: r1(tu.aimY),
      })),
      bullets: this.bullets.map((b) => ({
        ...b,
        x: r1(b.x),
        y: r1(b.y),
        vx: r1(b.vx),
        vy: r1(b.vy),
        life: r1(b.life),
      })),
      powerUps: this.powerUps,
      lasers: this.lasers,
      events: this.pendingEvents,
      winnerName: this.winnerName,
    };
    this.pendingEvents = [];
    this.broadcast(JSON.stringify(snapshot));
  }

}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (
      (await routePartykitRequest(request, env)) ||
      new Response("Not Found", { status: 404 })
    );
  },
} satisfies ExportedHandler<Env>;
