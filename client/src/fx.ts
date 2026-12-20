import {
    CELL_SIZE,
    MAX_AMMO,
    MAX_HP,
    TANK_RADIUS,
    TURRET_RADIUS,
    type BulletState,
    type GameEvent,
    type PowerUpItem,
    type PowerUpType,
    type TankState,
    type TurretState,
    type WallRect,
} from "./shared/types";
import { sfx } from "./sound";

interface Particle {
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    color: string;
    life: number;
    maxLife: number;
    square?: boolean;
}

interface Ring {
    x: number;
    y: number;
    r: number;
    maxR: number;
    color: string;
    life: number;
    maxLife: number;
}

interface TrackStamp {
    x: number;
    y: number;
    angle: number;
    life: number;
}

/**
 * Pre-renders the textured concrete/grid floor + soft wall shadows + beveled walls
 * onto a single offscreen canvas so every animation frame stays locked at 60–120fps.
 */
export function buildArenaBackdrop(walls: WallRect[], width: number, height: number): HTMLCanvasElement {
    const off = document.createElement("canvas");
    off.width = width;
    off.height = height;
    const ctx = off.getContext("2d")!;

    // 1. Base brushed-slate floor
    ctx.fillStyle = "#e6e8ec";
    ctx.fillRect(0, 0, width, height);

    // Subtle surface grain
    for (let i = 0; i < 3200; i++) {
        const gx = Math.random() * width;
        const gy = Math.random() * height;
        ctx.fillStyle = i % 2 === 0 ? "rgba(0,0,0,0.025)" : "rgba(255,255,255,0.045)";
        ctx.fillRect(gx, gy, 2, 2);
    }

    // Subtle tactical grid + tile intersection dots
    ctx.strokeStyle = "rgba(40, 50, 65, 0.075)";
    ctx.lineWidth = 1;
    for (let x = CELL_SIZE; x < width; x += CELL_SIZE) {
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, height);
        ctx.stroke();
    }
    for (let y = CELL_SIZE; y < height; y += CELL_SIZE) {
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(width, y + 0.5);
        ctx.stroke();
    }

    ctx.fillStyle = "rgba(40, 50, 65, 0.14)";
    for (let x = CELL_SIZE; x < width; x += CELL_SIZE) {
        for (let y = CELL_SIZE; y < height; y += CELL_SIZE) {
            ctx.fillRect(x - 1, y - 1, 2, 2);
        }
    }

    // 2. Soft drop shadow beneath all walls
    ctx.fillStyle = "rgba(18, 24, 34, 0.22)";
    for (const w of walls) {
        ctx.fillRect(w.x + 4, w.y + 5, w.w, w.h);
    }

    // 3. Textured dark-slate walls with top highlight bevel
    for (const w of walls) {
        ctx.fillStyle = "#4b525c";
        ctx.fillRect(w.x, w.y, w.w, w.h);

        // Subtle metallic top/left bevel
        ctx.fillStyle = "rgba(255,255,255,0.16)";
        ctx.fillRect(w.x, w.y, w.w, 2);
        ctx.fillRect(w.x, w.y, 2, w.h);

        // Subtle bottom/right shade
        ctx.fillStyle = "rgba(0,0,0,0.28)";
        ctx.fillRect(w.x, w.y + w.h - 2, w.w, 2);
        ctx.fillRect(w.x + w.w - 2, w.y, 2, w.h);
    }

    // Fine noise speckles on wall faces
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    for (const w of walls) {
        const dots = Math.max(2, Math.floor((w.w * w.h) / 140));
        for (let i = 0; i < dots; i++) {
            ctx.fillRect(w.x + 2 + Math.random() * Math.max(1, w.w - 4), w.y + 2 + Math.random() * Math.max(1, w.h - 4), 1.5, 1.5);
        }
    }

    return off;
}

export class FxManager {
    particles: Particle[] = [];
    rings: Ring[] = [];
    tracks: TrackStamp[] = [];
    hitFlash = new Map<string, number>();
    lastTrackPos = new Map<string, { x: number; y: number }>();
    shake = 0;

    reset() {
        this.particles = [];
        this.rings = [];
        this.tracks = [];
        this.hitFlash.clear();
        this.lastTrackPos.clear();
        this.shake = 0;
    }

    recordTrack(id: string, x: number, y: number, angle: number) {
        const prev = this.lastTrackPos.get(id);
        if (!prev || Math.hypot(x - prev.x, y - prev.y) > 9) {
            this.lastTrackPos.set(id, { x, y });
            this.tracks.push({ x, y, angle, life: 2.5 });
            if (this.tracks.length > 70) this.tracks.shift();
        }
    }

    processEvents(events: GameEvent[]) {
        for (const ev of events) {
            sfx.play(ev.kind);

            switch (ev.kind) {
                case "shot":
                case "turret_shot": {
                    const a = ev.angle ?? 0;
                    const mx = ev.x + Math.cos(a) * 18;
                    const my = ev.y + Math.sin(a) * 18;
                    this.burst(mx, my, 5, "#ffb703", 110, 0.16, 3);
                    this.shake = Math.max(this.shake, 1.8);
                    break;
                }
                case "gatling": {
                    const a = ev.angle ?? 0;
                    this.burst(ev.x + Math.cos(a) * 18, ev.y + Math.sin(a) * 18, 2, "#ffd166", 90, 0.1, 2.2);
                    break;
                }
                case "shotgun": {
                    const a = ev.angle ?? 0;
                    this.burst(ev.x + Math.cos(a) * 18, ev.y + Math.sin(a) * 18, 10, "#ff9f1c", 160, 0.22, 3.2);
                    this.shake = Math.max(this.shake, 4.0);
                    break;
                }
                case "laser": {
                    this.rings.push({ x: ev.x, y: ev.y, r: 4, maxR: 28, color: ev.color || "#ff3b30", life: 0.2, maxLife: 0.2 });
                    this.shake = Math.max(this.shake, 4.5);
                    break;
                }
                case "frag": {
                    this.burst(ev.x, ev.y, 24, "#ff6b00", 220, 0.45, 4);
                    this.burst(ev.x, ev.y, 12, "#343a40", 130, 0.5, 4.5, true);
                    this.rings.push({ x: ev.x, y: ev.y, r: 6, maxR: 52, color: "#ff6b00", life: 0.3, maxLife: 0.3 });
                    this.shake = Math.max(this.shake, 7.5);
                    break;
                }
                case "ricochet":
                    this.burst(ev.x, ev.y, 7, "#ff922b", 130, 0.2, 2.5);
                    break;
                case "wall_hit":
                    this.burst(ev.x, ev.y, 5, "#adb5bd", 80, 0.18, 2.2);
                    break;
                case "hit":
                    this.burst(ev.x, ev.y, 9, ev.color || "#ffffff", 140, 0.24, 3);
                    if (ev.targetId) this.hitFlash.set(ev.targetId, 0.14);
                    this.shake = Math.max(this.shake, 3.0);
                    break;
                case "shield_break":
                    this.burst(ev.x, ev.y, 16, "#4dabf7", 170, 0.35, 3.2);
                    this.rings.push({ x: ev.x, y: ev.y, r: 10, maxR: 36, color: "#339af0", life: 0.25, maxLife: 0.25 });
                    this.shake = Math.max(this.shake, 3.5);
                    break;
                case "kill":
                    this.burst(ev.x, ev.y, 22, ev.color || "#e03131", 210, 0.65, 5, true);
                    this.burst(ev.x, ev.y, 16, "#ff922b", 180, 0.45, 4);
                    this.rings.push({ x: ev.x, y: ev.y, r: 6, maxR: 48, color: ev.color || "#ff6b00", life: 0.35, maxLife: 0.35 });
                    this.shake = Math.max(this.shake, 8.5);
                    break;
                case "pickup":
                    this.burst(ev.x, ev.y, 12, ev.color || "#51cf66", 110, 0.3, 2.8);
                    this.rings.push({ x: ev.x, y: ev.y, r: 6, maxR: 28, color: "#ffd43b", life: 0.25, maxLife: 0.25 });
                    break;
            }
        }
    }

    private burst(
        x: number,
        y: number,
        count: number,
        color: string,
        speed: number,
        life: number,
        size: number,
        square = false
    ) {
        for (let i = 0; i < count; i++) {
            if (this.particles.length >= 120) break;
            const a = Math.random() * Math.PI * 2;
            const spd = speed * (0.35 + Math.random() * 0.75);
            const l = life * (0.65 + Math.random() * 0.5);
            this.particles.push({
                x,
                y,
                vx: Math.cos(a) * spd,
                vy: Math.sin(a) * spd,
                size: size * (0.7 + Math.random() * 0.6),
                color,
                life: l,
                maxLife: l,
                square,
            });
        }
    }

    update(dt: number) {
        this.shake = Math.max(0, this.shake - dt * 24);

        for (const [id, t] of this.hitFlash) {
            if (t - dt <= 0) this.hitFlash.delete(id);
            else this.hitFlash.set(id, t - dt);
        }

        for (let i = this.tracks.length - 1; i >= 0; i--) {
            this.tracks[i].life -= dt;
            if (this.tracks[i].life <= 0) this.tracks.splice(i, 1);
        }

        for (let i = this.particles.length - 1; i >= 0; i--) {
            const p = this.particles[i];
            p.life -= dt;
            if (p.life <= 0) {
                this.particles.splice(i, 1);
                continue;
            }
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.vx *= 0.93;
            p.vy *= 0.93;
        }

        for (let i = this.rings.length - 1; i >= 0; i--) {
            const r = this.rings[i];
            r.life -= dt;
            if (r.life <= 0) {
                this.rings.splice(i, 1);
                continue;
            }
            const prog = 1 - r.life / r.maxLife;
            r.r = r.maxR * prog;
        }
    }

    drawTracks(ctx: CanvasRenderingContext2D) {
        for (const tr of this.tracks) {
            const alpha = Math.min(0.14, (tr.life / 2.5) * 0.14);
            ctx.save();
            ctx.translate(tr.x, tr.y);
            ctx.rotate(tr.angle);
            ctx.fillStyle = `rgba(35, 42, 52, ${alpha})`;
            ctx.fillRect(-3, -10, 5, 3);
            ctx.fillRect(-3, 7, 5, 3);
            ctx.restore();
        }
    }

    drawParticlesAndRings(ctx: CanvasRenderingContext2D) {
        for (const r of this.rings) {
            const alpha = r.life / r.maxLife;
            ctx.save();
            ctx.globalAlpha = alpha * 0.85;
            ctx.strokeStyle = r.color;
            ctx.lineWidth = 3 * alpha + 1;
            ctx.beginPath();
            ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
        }

        for (const p of this.particles) {
            const alpha = p.life / p.maxLife;
            ctx.save();
            ctx.globalAlpha = alpha;
            ctx.fillStyle = p.color;
            if (p.square) {
                ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
            } else {
                ctx.beginPath();
                ctx.arc(p.x, p.y, p.size * 0.6, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.restore();
        }
    }
}

const CRATE_COLORS: Record<PowerUpType, string> = {
    gatling: "#f59f00",
    shotgun: "#e8590c",
    laser: "#e03131",
    frag: "#495057",
    ricochet: "#fd7e14",
    shield: "#1c7ed6",
    speed: "#2f9e44",
};

export function drawPowerUpCrate(ctx: CanvasRenderingContext2D, p: PowerUpItem, now: number) {
    const bob = Math.sin(now / 260 + p.id) * 1.8;
    const accent = CRATE_COLORS[p.type];

    ctx.save();
    ctx.translate(p.x, p.y + bob);

    // Soft shadow
    ctx.fillStyle = "rgba(0,0,0,0.18)";
    ctx.fillRect(-10, 10 - bob, 20, 4);

    // Crate body
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#2b303a";
    ctx.lineWidth = 2;
    ctx.fillRect(-12, -12, 24, 24);
    ctx.strokeRect(-12, -12, 24, 24);

    // Inner colored border
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.strokeRect(-9, -9, 18, 18);

    // Custom vector icon
    ctx.fillStyle = accent;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;

    if (p.type === "gatling") {
        for (const dy of [-4, 0, 4]) {
            ctx.fillRect(-6, dy - 1, 12, 2);
        }
    } else if (p.type === "shotgun") {
        for (const a of [-0.45, 0, 0.45]) {
            ctx.beginPath();
            ctx.moveTo(-6, 0);
            ctx.lineTo(-6 + Math.cos(a) * 13, Math.sin(a) * 13);
            ctx.stroke();
        }
    } else if (p.type === "laser") {
        ctx.beginPath();
        ctx.moveTo(-7, 0);
        ctx.lineTo(7, 0);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
        ctx.fill();
    } else if (p.type === "frag") {
        ctx.beginPath();
        ctx.arc(0, 1, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#ff6b00";
        ctx.beginPath();
        ctx.moveTo(0, -4);
        ctx.lineTo(3, -8);
        ctx.stroke();
    } else if (p.type === "ricochet") {
        ctx.beginPath();
        ctx.moveTo(-6, 4);
        ctx.lineTo(0, -5);
        ctx.lineTo(6, 4);
        ctx.stroke();
    } else if (p.type === "shield") {
        ctx.beginPath();
        ctx.moveTo(0, -6);
        ctx.lineTo(6, -3);
        ctx.lineTo(5, 3);
        ctx.lineTo(0, 7);
        ctx.lineTo(-5, 3);
        ctx.lineTo(-6, -3);
        ctx.closePath();
        ctx.stroke();
    } else if (p.type === "speed") {
        ctx.beginPath();
        ctx.moveTo(2, -7);
        ctx.lineTo(-4, 1);
        ctx.lineTo(0, 1);
        ctx.lineTo(-2, 7);
        ctx.lineTo(5, -1);
        ctx.lineTo(1, -1);
        ctx.closePath();
        ctx.fill();
    }

    ctx.restore();
}

export function drawTurret(ctx: CanvasRenderingContext2D, tu: TurretState, now: number) {
    const isLaser = tu.kind === "laser";

    // Telegraph laser sightline while charging
    if (tu.charge > 0) {
        ctx.save();
        ctx.strokeStyle = isLaser
            ? `rgba(255, 59, 48, ${0.3 + tu.charge * 0.65})`
            : `rgba(255, 146, 43, ${0.25 + tu.charge * 0.55})`;
        ctx.lineWidth = isLaser ? 1.5 + tu.charge * 2.5 : 1.5;
        ctx.setLineDash(tu.charge > 0.6 ? [] : [6, 5]);
        ctx.beginPath();
        ctx.moveTo(tu.x, tu.y);
        ctx.lineTo(tu.aimX, tu.aimY);
        ctx.stroke();
        ctx.restore();
    }

    ctx.save();
    ctx.translate(tu.x, tu.y);

    // Drop shadow
    ctx.fillStyle = "rgba(0,0,0,0.22)";
    ctx.beginPath();
    ctx.arc(2.5, 3.5, TURRET_RADIUS + 2, 0, Math.PI * 2);
    ctx.fill();

    // Octagonal steel baseplate
    ctx.fillStyle = "#343a40";
    ctx.strokeStyle = "#1a1e24";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
        const a = (Math.PI * 2 * i) / 8 + Math.PI / 8;
        const px = Math.cos(a) * (TURRET_RADIUS + 1);
        const py = Math.sin(a) * (TURRET_RADIUS + 1);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Charge progress ring around turret
    if (tu.charge > 0) {
        ctx.strokeStyle = isLaser ? "#ff3b30" : "#ff922b";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(0, 0, TURRET_RADIUS + 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * tu.charge);
        ctx.stroke();
    }

    // Rotating turret head + barrel
    ctx.rotate(tu.angle);
    ctx.fillStyle = "#212529";
    if (isLaser) {
        // Dual laser prongs
        ctx.fillRect(2, -5, 16, 3);
        ctx.fillRect(2, 2, 16, 3);
        ctx.fillStyle = tu.charge > 0 && Math.floor(now / 60) % 2 === 0 ? "#ffffff" : "#ff3b30";
        ctx.fillRect(8, -1.5, 9, 3);
    } else {
        // Heavy autocannon barrel
        ctx.fillRect(2, -3.5, 17, 7);
        ctx.fillStyle = "#ff922b";
        ctx.fillRect(14, -3.5, 3, 7);
    }

    // Dome center
    ctx.fillStyle = isLaser ? "#c92a2a" : "#495057";
    ctx.strokeStyle = "#1a1e24";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Status LED
    ctx.fillStyle = tu.charge > 0 ? "#ffec99" : isLaser ? "#ff6b6b" : "#ffa94d";
    ctx.beginPath();
    ctx.arc(-2, 0, 2.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
}

export function drawTank(
    ctx: CanvasRenderingContext2D,
    t: TankState,
    tx: number,
    ty: number,
    tangle: number,
    isMe: boolean,
    flashingHit: boolean,
    now: number
) {
    ctx.save();
    ctx.translate(tx, ty);
    if (t.invulnTimer > 0 && Math.floor(now / 90) % 2 === 0) {
        ctx.globalAlpha = 0.45;
    }

    // Speed aura behind tank
    if (t.speedTimer > 0) {
        ctx.save();
        ctx.rotate(tangle);
        ctx.strokeStyle = "rgba(47, 158, 68, 0.55)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(-16, -6);
        ctx.lineTo(-24, -6);
        ctx.moveTo(-18, 0);
        ctx.lineTo(-28, 0);
        ctx.moveTo(-16, 6);
        ctx.lineTo(-24, 6);
        ctx.stroke();
        ctx.restore();
    }

    // Shield bubble
    if (t.shield) {
        ctx.fillStyle = "rgba(51, 154, 240, 0.14)";
        ctx.beginPath();
        ctx.arc(0, 0, TANK_RADIUS + 6, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#339af0";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(0, 0, TANK_RADIUS + 6, 0, Math.PI * 2);
        ctx.stroke();
    }

    ctx.rotate(tangle);

    // Tank drop shadow
    ctx.fillStyle = "rgba(0,0,0,0.22)";
    ctx.fillRect(-12, -10, 27, 25);

    // Dark treads
    ctx.fillStyle = "#262b33";
    ctx.fillRect(-14, -13, 28, 5);
    ctx.fillRect(-14, 8, 28, 5);

    // Hull body
    ctx.fillStyle = flashingHit ? "#ffffff" : t.color;
    ctx.fillRect(-12, -9, 24, 18);
    ctx.fillStyle = "rgba(255,255,255,0.18)";
    ctx.fillRect(-11, -8, 22, 4);
    ctx.strokeStyle = "#1b1f24";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(-12, -9, 24, 18);

    // Weapon-specific turret barrel
    ctx.fillStyle = "#2c323b";
    if (t.weapon === "gatling") {
        ctx.fillRect(2, -5, 17, 2.2);
        ctx.fillRect(2, -1.1, 18, 2.2);
        ctx.fillRect(2, 2.8, 17, 2.2);
    } else if (t.weapon === "shotgun") {
        ctx.beginPath();
        ctx.moveTo(2, -3);
        ctx.lineTo(17, -6);
        ctx.lineTo(17, 6);
        ctx.lineTo(2, 3);
        ctx.closePath();
        ctx.fill();
    } else if (t.weapon === "laser") {
        ctx.fillRect(2, -3, 16, 6);
        ctx.fillStyle = "#ff4d4f";
        ctx.fillRect(14, -2, 6, 4);
    } else if (t.weapon === "frag") {
        ctx.fillRect(2, -4.5, 14, 9);
        ctx.fillStyle = "#111";
        ctx.fillRect(13, -5, 4, 10);
    } else if (t.weapon === "ricochet") {
        ctx.fillRect(2, -3, 17, 6);
        ctx.fillStyle = "#ff922b";
        ctx.fillRect(13, -3, 4, 6);
    } else {
        ctx.fillRect(2, -3, 17, 6);
    }

    // Turret dome
    ctx.fillStyle = flashingHit ? "#ffffff" : t.color;
    ctx.beginPath();
    ctx.arc(0, 0, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#1b1f24";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.restore();

    // Health bar above every tank
    const hpBarW = 34;
    const hpBarH = 5;
    const hpX = tx - hpBarW / 2;
    const hpY = ty - TANK_RADIUS - 13;
    const hpRatio = Math.max(0, t.hp / MAX_HP);

    ctx.fillStyle = "rgba(0,0,0,0.45)";
    ctx.fillRect(hpX - 1, hpY - 1, hpBarW + 2, hpBarH + 2);
    ctx.fillStyle = hpRatio > 0.5 ? "#2f9e44" : hpRatio > 0.25 ? "#f08c00" : "#e03131";
    ctx.fillRect(hpX, hpY, hpBarW * hpRatio, hpBarH);

    if (isMe) {
        // 3-pip ammo bar
        const barW = 10;
        const gap = 3;
        const totalW = MAX_AMMO * barW + (MAX_AMMO - 1) * gap;
        const startX = tx - totalW / 2;
        const barY = ty + TANK_RADIUS + 8;

        for (let i = 0; i < MAX_AMMO; i++) {
            ctx.fillStyle = "rgba(0,0,0,0.22)";
            ctx.fillRect(startX + i * (barW + gap), barY, barW, 4);
            if (i < t.ammo) {
                ctx.fillStyle = "#1f242b";
                ctx.fillRect(startX + i * (barW + gap), barY, barW, 4);
            } else if (i === t.ammo) {
                ctx.fillStyle = "#7a828c";
                ctx.fillRect(startX + i * (barW + gap), barY, barW * t.reloadProgress, 4);
            }
        }

        const activeLabel = t.weapon
            ? `${t.weapon.toUpperCase()} (${t.weaponCharges})`
            : t.shield
                ? "SHIELD"
                : t.speedTimer > 0
                    ? `SPEED ${Math.ceil(t.speedTimer)}s`
                    : null;

        if (activeLabel) {
            ctx.fillStyle = "#1b1f24";
            ctx.font = "bold 10px monospace";
            ctx.textAlign = "center";
            ctx.fillText(activeLabel, tx, hpY - 4);
        }
    } else {
        ctx.fillStyle = "#1b1f24";
        ctx.font = "bold 10px monospace";
        ctx.textAlign = "center";
        ctx.fillText(t.name, tx, ty + TANK_RADIUS + 14);
    }
}

export function drawBullet(ctx: CanvasRenderingContext2D, b: BulletState, bx: number, by: number) {
    ctx.save();
    if (b.kind === "turret") {
        ctx.fillStyle = "rgba(255, 59, 48, 0.35)";
        ctx.beginPath();
        ctx.arc(bx, by, b.radius + 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#ff3b30";
    } else if (b.kind === "ricochet") {
        ctx.fillStyle = "rgba(255, 146, 43, 0.35)";
        ctx.beginPath();
        ctx.arc(bx, by, b.radius + 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#e8590c";
    } else if (b.kind === "frag") {
        ctx.fillStyle = "#212529";
    } else {
        ctx.fillStyle = "#1f242b";
    }

    ctx.beginPath();
    ctx.arc(bx, by, b.radius, 0, Math.PI * 2);
    ctx.fill();

    // Bright core highlight
    ctx.fillStyle = b.kind === "turret" ? "#fff3bf" : "rgba(255,255,255,0.45)";
    ctx.beginPath();
    ctx.arc(bx - b.radius * 0.25, by - b.radius * 0.25, b.radius * 0.38, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}
