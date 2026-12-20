import { useEffect, useRef, useState } from "react";
import PartySocket from "partysocket";
import { resolveTankCollision } from "./shared/maze";
import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  FIRE_COOLDOWN,
  MAX_AMMO,
  TANK_RADIUS,
  TANK_SPEED,
  TANK_TURN_SPEED,
  type BulletState,
  type GameSnapshot,
  type InputState,
  type LaserBeam,
  type WallRect,
} from "./shared/types";
import {
  FxManager,
  buildArenaBackdrop,
  drawBullet,
  drawPowerUpCrate,
  drawTank,
  drawTurret,
} from "./fx";
import { sfx } from "./sound";

const HOST = import.meta.env.VITE_PARTYSERVER_HOST || "localhost:8787";

const POWERUP_GUIDE: [string, string][] = [
  ["GAT", "Rapid-fire burst"],
  ["SHG", "5-way shotgun spread (2x)"],
  ["LAS", "Instant piercing laser"],
  ["FRG", "Explosive frag shrapnel"],
  ["RIC", "Bouncing ricochet shells (3x)"],
  ["SHD", "Shield (blocks 1 hit)"],
  ["SPD", "Speed boost (7s)"],
];

interface TimedSnapshot {
  serverTime: number;
  snap: GameSnapshot;
}

interface PredSample {
  time: number;
  x: number;
  y: number;
  angle: number;
}

interface GhostBullet extends BulletState {
  spawnedAt: number;
  hitWall?: boolean;
}

interface LocalBulletVis {
  x: number;
  y: number;
  vx: number;
  vy: number;
  bouncesLeft: number;
}

function randomRoomCode() {
  return Math.random().toString(36).slice(2, 6).toUpperCase();
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function normalizeAngle(a: number) {
  const tau = Math.PI * 2;
  return (((a % tau) + tau * 1.5) % tau) - Math.PI;
}

function lerpAngle(a: number, b: number, t: number) {
  return a + normalizeAngle(b - a) * t;
}

function checkCompactLandscape() {
  if (typeof window === "undefined") return false;
  return window.innerWidth > window.innerHeight && window.innerHeight < 580;
}

function pointHitsAnyWall(x: number, y: number, r: number, walls: WallRect[]) {
  for (const w of walls) {
    if (x + r > w.x && x - r < w.x + w.w && y + r > w.y && y - r < w.y + w.h) {
      return true;
    }
  }
  return false;
}

function sampleHistory(hist: PredSample[], targetTime: number): PredSample | null {
  if (hist.length === 0) return null;
  if (targetTime <= hist[0].time) return hist[0];
  const last = hist[hist.length - 1];
  if (targetTime >= last.time) return last;

  for (let i = hist.length - 2; i >= 0; i--) {
    if (hist[i].time <= targetTime && hist[i + 1].time >= targetTime) {
      const a = hist[i];
      const b = hist[i + 1];
      const t = (targetTime - a.time) / Math.max(0.1, b.time - a.time);
      return {
        time: targetTime,
        x: lerp(a.x, b.x, t),
        y: lerp(a.y, b.y, t),
        angle: lerpAngle(a.angle, b.angle, t),
      };
    }
  }
  return last;
}

export default function App() {
  const urlRoom = new URLSearchParams(window.location.search).get("room") || "";

  const [nickname, setNickname] = useState(
    () => localStorage.getItem("tank_nickname") || ""
  );
  const [roomInput, setRoomInput] = useState(urlRoom.toUpperCase());
  const [activeRoom, setActiveRoom] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [muted, setMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isLandscape, setIsLandscape] = useState(checkCompactLandscape);
  const [showTouch, setShowTouch] = useState(
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia("(pointer: coarse)").matches || "ontouchstart" in window)
  );
  const [canvasSize, setCanvasSize] = useState({ w: ARENA_WIDTH, h: ARENA_HEIGHT });
  const [netStats, setNetStats] = useState({ ping: 0, fps: 60 });

  const [myId, setMyId] = useState<string>("");
  const [hud, setHud] = useState<{
    timeLeft: number;
    tanks: GameSnapshot["tanks"];
    winnerName: string | null;
    respawnSec: number;
  }>({ timeLeft: 180, tanks: [], winnerName: null, respawnSec: 0 });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const backdropRef = useRef<HTMLCanvasElement | null>(null);
  const wallsRef = useRef<WallRect[]>([]);
  const bufferRef = useRef<TimedSnapshot[]>([]);
  const fxRef = useRef<FxManager>(new FxManager());
  const myIdRef = useRef<string>("");
  const lastHudKeyRef = useRef<string>("");
  const clockOffsetRef = useRef<number | null>(null);
  const rttRef = useRef<number>(90);
  const jitterRef = useRef<number>(8);
  const lastPacketAtRef = useRef<number>(0);

  // Exact input-ack reconciliation refs
  const inputSeqRef = useRef<number>(0);
  const sentSeqTimeRef = useRef(new Map<number, number>());
  const predHistoryRef = useRef<PredSample[]>([]);
  const predRef = useRef({
    initialized: false,
    x: 0,
    y: 0,
    angle: 0,
  });

  // 0ms client-side shot & laser prediction refs
  const ghostBulletsRef = useRef<GhostBullet[]>([]);
  const ghostLasersRef = useRef<LaserBeam[]>([]);
  const localBulletVisualsRef = useRef(new Map<number, LocalBulletVis>());
  const seenServerBulletsRef = useRef(new Set<number>());
  const hiddenServerBulletsRef = useRef(new Set<number>());
  const recentGhostLasersRef = useRef<{ x: number; y: number; at: number }[]>([]);
  const predWeaponRef = useRef({
    ammo: MAX_AMMO,
    weaponCharges: 0,
    fireCd: 0,
    lastShotAt: 0,
    nextGhostId: -1,
  });

  // Touch control refs
  const joyBaseRef = useRef<HTMLDivElement | null>(null);
  const joyKnobRef = useRef<HTMLDivElement | null>(null);
  const joyPointerId = useRef<number | null>(null);
  const joyVecRef = useRef({ active: false, dx: 0, dy: 0, mag: 0 });
  const touchFireRef = useRef(false);
  const touchReverseRef = useRef(false);

  const landscapeTouch = showTouch && isLandscape;

  useEffect(() => {
    const onResize = () => setIsLandscape(checkCompactLandscape());
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }, []);

  useEffect(() => {
    if (!activeRoom || !stageRef.current) return;
    const el = stageRef.current;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      const pad = 6;
      const availW = Math.max(1, rect.width - pad);
      const availH = Math.max(1, rect.height - pad);
      const scale = Math.min(availW / ARENA_WIDTH, availH / ARENA_HEIGHT);
      setCanvasSize({
        w: Math.max(1, Math.floor(ARENA_WIDTH * scale)),
        h: Math.max(1, Math.floor(ARENA_HEIGHT * scale)),
      });
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeRoom, showTouch, isLandscape, isFullscreen]);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen?.();
      } else {
        await document.exitFullscreen?.();
      }
    } catch {
      // Ignore on browsers that restrict fullscreen
    }
  };

  const handleJoin = (e: React.FormEvent) => {
    e.preventDefault();
    sfx.unlock();
    const cleanRoom = (
      roomInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || randomRoomCode()
    ).slice(0, 8);
    const cleanName = nickname.trim().slice(0, 14);
    if (cleanName) localStorage.setItem("tank_nickname", cleanName);

    const params = new URLSearchParams(window.location.search);
    params.set("room", cleanRoom);
    window.history.replaceState({}, "", `?${params.toString()}`);

    setRoomInput(cleanRoom);
    setActiveRoom(cleanRoom);
  };

  useEffect(() => {
    if (!activeRoom) return;

    backdropRef.current = null;
    wallsRef.current = [];
    bufferRef.current = [];
    lastHudKeyRef.current = "";
    clockOffsetRef.current = null;
    lastPacketAtRef.current = 0;
    jitterRef.current = 8;
    inputSeqRef.current = 0;
    sentSeqTimeRef.current.clear();
    predHistoryRef.current = [];
    predRef.current.initialized = false;
    ghostBulletsRef.current = [];
    ghostLasersRef.current = [];
    localBulletVisualsRef.current.clear();
    seenServerBulletsRef.current.clear();
    hiddenServerBulletsRef.current.clear();
    recentGhostLasersRef.current = [];
    predWeaponRef.current = {
      ammo: MAX_AMMO,
      weaponCharges: 0,
      fireCd: 0,
      lastShotAt: 0,
      nextGhostId: -1,
    };
    fxRef.current.reset();

    const socket = new PartySocket({
      host: HOST,
      party: "tank-room",
      room: activeRoom,
    });

    socket.addEventListener("open", () => {
      const cleanName = nickname.trim().slice(0, 14);
      if (cleanName) {
        socket.send(JSON.stringify({ type: "name", name: cleanName }));
      }
      socket.send(JSON.stringify({ type: "ping", t: performance.now() }));
    });

    socket.addEventListener("message", (event) => {
      const data = JSON.parse(event.data);

      if (data.type === "pong" && typeof data.t === "number") {
        const sampleRtt = Math.max(1, Math.round(performance.now() - data.t));
        rttRef.current = Math.round(rttRef.current * 0.6 + sampleRtt * 0.4);
        return;
      }

      if (data.type === "welcome") {
        myIdRef.current = data.id;
        setMyId(data.id);
        wallsRef.current = (data.walls || []) as WallRect[];
        backdropRef.current = buildArenaBackdrop(wallsRef.current, ARENA_WIDTH, ARENA_HEIGHT);
      } else if (data.type === "maze") {
        wallsRef.current = (data.walls || []) as WallRect[];
        backdropRef.current = buildArenaBackdrop(wallsRef.current, ARENA_WIDTH, ARENA_HEIGHT);
        bufferRef.current = [];
        predHistoryRef.current = [];
        predRef.current.initialized = false;
        ghostBulletsRef.current = [];
        ghostLasersRef.current = [];
        localBulletVisualsRef.current.clear();
        seenServerBulletsRef.current.clear();
        hiddenServerBulletsRef.current.clear();
        recentGhostLasersRef.current = [];
        fxRef.current.reset();
      } else if (data.type === "state") {
        const snap = data as GameSnapshot;
        const localNow = performance.now();

        // Measure packet arrival jitter for adaptive interpolation delay
        if (lastPacketAtRef.current > 0) {
          const gap = localNow - lastPacketAtRef.current;
          const dev = Math.abs(gap - 33.3);
          jitterRef.current = jitterRef.current * 0.85 + Math.min(dev, 80) * 0.15;
        }
        lastPacketAtRef.current = localNow;

        // Skip replaying our own already-predicted firing SFX & flashes
        if (snap.events && snap.events.length > 0) {
          const filtered = snap.events.filter(
            (ev) =>
              !(
                ev.ownerId === myIdRef.current &&
                (ev.kind === "shot" || ev.kind === "shotgun" || ev.kind === "laser")
              )
          );
          if (filtered.length > 0) fxRef.current.processEvents(filtered);
        }

        const serverTime = typeof snap.t === "number" ? snap.t : localNow;
        const sampleOffset = localNow - serverTime;
        if (clockOffsetRef.current === null || Math.abs(sampleOffset - clockOffsetRef.current) > 1000) {
          clockOffsetRef.current = sampleOffset;
        } else {
          const blend = sampleOffset < clockOffsetRef.current ? 0.25 : 0.02;
          clockOffsetRef.current += (sampleOffset - clockOffsetRef.current) * blend;
        }

        const buf = bufferRef.current;
        if (buf.length === 0 || serverTime >= buf[buf.length - 1].serverTime) {
          buf.push({ serverTime, snap });
          if (buf.length > 20) buf.shift();
        }

        // Seamless ghost -> localVisual handoff (0px jump, strictly forward convergence)
        const currentIds = new Set<number>();
        for (const b of snap.bullets) {
          currentIds.add(b.id);
          if (!seenServerBulletsRef.current.has(b.id)) {
            seenServerBulletsRef.current.add(b.id);
            if (b.ownerId === myIdRef.current) {
              let matched = false;
              if (ghostBulletsRef.current.length > 0) {
                let bestIdx = -1;
                let bestDist = 240;
                for (let i = 0; i < ghostBulletsRef.current.length; i++) {
                  const g = ghostBulletsRef.current[i];
                  if (g.kind !== b.kind) continue;
                  const d = Math.hypot(g.x - b.x, g.y - b.y);
                  if (d < bestDist) {
                    bestDist = d;
                    bestIdx = i;
                  }
                }
                if (bestIdx !== -1) {
                  matched = true;
                  const g = ghostBulletsRef.current.splice(bestIdx, 1)[0];
                  if (g.hitWall) {
                    hiddenServerBulletsRef.current.add(b.id);
                  } else {
                    localBulletVisualsRef.current.set(b.id, {
                      x: g.x,
                      y: g.y,
                      vx: b.vx,
                      vy: b.vy,
                      bouncesLeft: b.bouncesLeft,
                    });
                  }
                }
              }
              if (!matched) {
                localBulletVisualsRef.current.set(b.id, {
                  x: b.x,
                  y: b.y,
                  vx: b.vx,
                  vy: b.vy,
                  bouncesLeft: b.bouncesLeft,
                });
              }
            }
          } else if (b.ownerId === myIdRef.current) {
            const vis = localBulletVisualsRef.current.get(b.id);
            if (vis && b.bouncesLeft < vis.bouncesLeft) {
              vis.vx = b.vx;
              vis.vy = b.vy;
              vis.bouncesLeft = b.bouncesLeft;
            }
          }
        }
        for (const id of seenServerBulletsRef.current) {
          if (!currentIds.has(id)) {
            seenServerBulletsRef.current.delete(id);
            localBulletVisualsRef.current.delete(id);
            hiddenServerBulletsRef.current.delete(id);
          }
        }

        // Exact input-ack reconciliation for local tank
        const myTank = snap.tanks.find((t) => t.id === myIdRef.current);
        const pred = predRef.current;
        const pw = predWeaponRef.current;

        if (myTank && myTank.alive) {
          if (myTank.ammo > pw.ammo || localNow - pw.lastShotAt > rttRef.current + 140) {
            pw.ammo = myTank.ammo;
            pw.weaponCharges = myTank.weaponCharges;
          }

          if (pred.initialized) {
            const rawDist = Math.hypot(myTank.x - pred.x, myTank.y - pred.y);
            if (rawDist > 120) {
              pred.x = myTank.x;
              pred.y = myTank.y;
              pred.angle = myTank.angle;
              predHistoryRef.current = [];
            } else {
              const sentAt = myTank.ack > 0 ? sentSeqTimeRef.current.get(myTank.ack) : undefined;
              const matchTime =
                sentAt !== undefined
                  ? sentAt + myTank.ackAge * 1000
                  : localNow - rttRef.current;
              const hist = sampleHistory(predHistoryRef.current, matchTime);

              if (hist) {
                const errX = myTank.x - hist.x;
                const errY = myTank.y - hist.y;
                const errAng = normalizeAngle(myTank.angle - hist.angle);

                if (Math.hypot(errX, errY) > 2.5) {
                  const dx = errX * 0.25;
                  const dy = errY * 0.25;
                  pred.x += dx;
                  pred.y += dy;
                  for (const h of predHistoryRef.current) {
                    h.x += dx;
                    h.y += dy;
                  }
                }
                if (Math.abs(errAng) > 0.04) {
                  const da = errAng * 0.25;
                  pred.angle += da;
                  for (const h of predHistoryRef.current) {
                    h.angle += da;
                  }
                }
              }
            }
          }
        } else {
          pred.initialized = false;
          predHistoryRef.current = [];
        }

        // Update React HUD only when visible HUD values change
        const respawnSec = myTank && !myTank.alive ? Math.ceil(myTank.respawnTimer) : 0;
        const hudKey = `${snap.timeLeft}|${snap.winnerName ?? ""}|${respawnSec}|${snap.tanks
          .map((t) => `${t.id}:${t.name}:${t.kills}:${t.color}`)
          .join(",")}`;

        if (hudKey !== lastHudKeyRef.current) {
          lastHudKeyRef.current = hudKey;
          setHud({
            timeLeft: snap.timeLeft,
            tanks: snap.tanks,
            winnerName: snap.winnerName,
            respawnSec,
          });
        }
      }
    });

    let frameCounter = 0;
    const statsTimer = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ping", t: performance.now() }));
      }
      const fps = Math.round(frameCounter / 2);
      frameCounter = 0;
      setNetStats({ ping: rttRef.current, fps });
    }, 2000);

    const keyInput: InputState = { up: false, down: false, left: false, right: false, fire: false };
    const lastSent: InputState = { up: false, down: false, left: false, right: false, fire: false };

    const syncInput = (merged: InputState) => {
      if (
        merged.up === lastSent.up &&
        merged.down === lastSent.down &&
        merged.left === lastSent.left &&
        merged.right === lastSent.right &&
        merged.fire === lastSent.fire
      ) {
        return;
      }
      lastSent.up = merged.up;
      lastSent.down = merged.down;
      lastSent.left = merged.left;
      lastSent.right = merged.right;
      lastSent.fire = merged.fire;
      if (socket.readyState === WebSocket.OPEN) {
        const seq = ++inputSeqRef.current;
        sentSeqTimeRef.current.set(seq, performance.now());
        if (sentSeqTimeRef.current.size > 40) {
          const oldest = sentSeqTimeRef.current.keys().next().value;
          if (oldest !== undefined) sentSeqTimeRef.current.delete(oldest);
        }
        socket.send(JSON.stringify({ type: "input", seq, input: merged }));
      }
    };

    const handleKey = (e: KeyboardEvent, down: boolean) => {
      if (down) sfx.unlock();
      if (e.code === "KeyW" || e.code === "ArrowUp") keyInput.up = down;
      if (e.code === "KeyS" || e.code === "ArrowDown") keyInput.down = down;
      if (e.code === "KeyA" || e.code === "ArrowLeft") keyInput.left = down;
      if (e.code === "KeyD" || e.code === "ArrowRight") keyInput.right = down;
      if (e.code === "Space" || e.code === "KeyM" || e.code === "KeyQ") {
        e.preventDefault();
        keyInput.fire = down;
      }
    };

    const onDown = (e: KeyboardEvent) => handleKey(e, true);
    const onUp = (e: KeyboardEvent) => handleKey(e, false);
    const onBlur = () => {
      keyInput.up = keyInput.down = keyInput.left = keyInput.right = keyInput.fire = false;
      joyVecRef.current = { active: false, dx: 0, dy: 0, mag: 0 };
      touchFireRef.current = false;
      touchReverseRef.current = false;
      syncInput(keyInput);
    };

    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);

    let rafId = 0;
    let lastFrame = performance.now();

    const spawnGhostBullet = (
      x: number,
      y: number,
      angle: number,
      speed: number,
      radius: number,
      bouncesLeft: number,
      life: number,
      kind: BulletState["kind"],
      now: number
    ) => {
      const muzzleDist = TANK_RADIUS + radius + 3;
      ghostBulletsRef.current.push({
        id: predWeaponRef.current.nextGhostId--,
        ownerId: myIdRef.current,
        x: x + Math.cos(angle) * muzzleDist,
        y: y + Math.sin(angle) * muzzleDist,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        radius,
        bouncesLeft,
        bounced: false,
        life,
        damage: 0,
        kind,
        spawnedAt: now,
      });
    };

    const render = () => {
      frameCounter++;
      const now = performance.now();
      const dt = Math.min((now - lastFrame) / 1000, 0.05);
      lastFrame = now;

      const fx = fxRef.current;
      fx.update(dt);

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      const buf = bufferRef.current;
      const latestTimed = buf.length > 0 ? buf[buf.length - 1] : null;
      const latestSnap = latestTimed ? latestTimed.snap : null;
      const latestMe = latestSnap?.tanks.find((t) => t.id === myIdRef.current) || null;
      const pred = predRef.current;
      const pw = predWeaponRef.current;

      if (pw.fireCd > 0) pw.fireCd = Math.max(0, pw.fireCd - dt);

      // Aim-drive touch joystick uses 0ms predicted angle
      let tUp = false;
      const tDown = touchReverseRef.current;
      let tLeft = false;
      let tRight = false;

      const joy = joyVecRef.current;
      if (joy.active && joy.mag > 0.18 && latestMe && latestMe.alive) {
        const currentAngle = pred.initialized ? pred.angle : latestMe.angle;
        const desired = Math.atan2(joy.dy, joy.dx);
        const diff = normalizeAngle(desired - currentAngle);
        if (diff > 0.12) tRight = true;
        else if (diff < -0.12) tLeft = true;
        if (joy.mag > 0.45 && Math.abs(diff) < Math.PI * 0.65) {
          tUp = true;
        }
      }

      const merged: InputState = {
        up: keyInput.up || tUp,
        down: keyInput.down || tDown,
        left: keyInput.left || tLeft,
        right: keyInput.right || tRight,
        fire: keyInput.fire || touchFireRef.current,
      };
      syncInput(merged);

      // 0ms Local Tank Movement & Shot Prediction
      if (latestMe && latestMe.alive && latestSnap && !latestSnap.winnerName) {
        if (!pred.initialized) {
          pred.x = latestMe.x;
          pred.y = latestMe.y;
          pred.angle = latestMe.angle;
          pred.initialized = true;
        } else {
          const speedMult = latestMe.speedTimer > 0 ? 1.35 : 1;
          if (merged.left) pred.angle -= TANK_TURN_SPEED * speedMult * dt;
          if (merged.right) pred.angle += TANK_TURN_SPEED * speedMult * dt;

          let move = 0;
          if (merged.up) move += 1;
          if (merged.down) move -= 0.7;
          if (move !== 0) {
            pred.x += Math.cos(pred.angle) * TANK_SPEED * speedMult * move * dt;
            pred.y += Math.sin(pred.angle) * TANK_SPEED * speedMult * move * dt;
            resolveTankCollision(pred, wallsRef.current, latestSnap.turrets || []);
          }
        }

        // Record history sample for exact ack reconciliation
        predHistoryRef.current.push({ time: now, x: pred.x, y: pred.y, angle: pred.angle });
        while (predHistoryRef.current.length > 0 && now - predHistoryRef.current[0].time > 1000) {
          predHistoryRef.current.shift();
        }

        // 0ms Shot Prediction (instant bullet/laser + muzzle flash + SFX)
        if (merged.fire && pw.fireCd <= 0) {
          if (latestMe.weapon && pw.weaponCharges > 0) {
            const w = latestMe.weapon;
            pw.weaponCharges--;
            pw.fireCd = FIRE_COOLDOWN;
            pw.lastShotAt = now;

            if (w === "shotgun") {
              for (let i = -2; i <= 2; i++) {
                spawnGhostBullet(pred.x, pred.y, pred.angle + i * 0.13, 300, 3.5, 0, 0.75, "shotgun", now);
              }
              fx.processEvents([{ kind: "shotgun", x: pred.x, y: pred.y, angle: pred.angle, color: latestMe.color }]);
            } else if (w === "frag") {
              spawnGhostBullet(pred.x, pred.y, pred.angle, 195, 6.5, 0, 1.8, "frag", now);
              fx.processEvents([{ kind: "shot", x: pred.x, y: pred.y, angle: pred.angle, color: latestMe.color }]);
            } else if (w === "ricochet") {
              spawnGhostBullet(pred.x, pred.y, pred.angle, 290, 4.5, 5, 4.0, "ricochet", now);
              fx.processEvents([{ kind: "shot", x: pred.x, y: pred.y, angle: pred.angle, color: "#ff6b00" }]);
            } else if (w === "laser") {
              const dx = Math.cos(pred.angle);
              const dy = Math.sin(pred.angle);
              const sx = pred.x + dx * (TANK_RADIUS + 4);
              const sy = pred.y + dy * (TANK_RADIUS + 4);
              let ex = sx;
              let ey = sy;
              for (let s = 0; s < 300; s++) {
                ex += dx * 4;
                ey += dy * 4;
                if (pointHitsAnyWall(ex, ey, 2, wallsRef.current)) break;
              }
              ghostLasersRef.current.push({
                id: pw.nextGhostId--,
                x1: sx,
                y1: sy,
                x2: ex,
                y2: ey,
                color: latestMe.color,
                ttl: 0.25,
              });
              recentGhostLasersRef.current.push({ x: sx, y: sy, at: now });
              fx.processEvents([{ kind: "laser", x: pred.x, y: pred.y, angle: pred.angle, color: latestMe.color }]);
            }
          } else if (!latestMe.weapon && pw.ammo > 0) {
            pw.ammo--;
            pw.fireCd = FIRE_COOLDOWN;
            pw.lastShotAt = now;
            spawnGhostBullet(pred.x, pred.y, pred.angle, 280, 4.5, 0, 2.5, "normal", now);
            fx.processEvents([{ kind: "shot", x: pred.x, y: pred.y, angle: pred.angle, color: latestMe.color }]);
          }
        }
      }

      // Advance ghost bullets locally until server bullet takes over
      const maxGhostAge = Math.max(220, rttRef.current + 120);
      for (let i = ghostBulletsRef.current.length - 1; i >= 0; i--) {
        const g = ghostBulletsRef.current[i];
        if (now - g.spawnedAt > maxGhostAge) {
          ghostBulletsRef.current.splice(i, 1);
          continue;
        }
        if (g.hitWall) continue;
        const nx = g.x + g.vx * dt;
        const ny = g.y + g.vy * dt;
        const hitX = pointHitsAnyWall(nx, g.y, g.radius, wallsRef.current);
        const hitY = pointHitsAnyWall(g.x, ny, g.radius, wallsRef.current);
        if (hitX || hitY) {
          if (g.bouncesLeft > 0) {
            g.bouncesLeft--;
            if (hitX) g.vx = -g.vx;
            if (hitY) g.vy = -g.vy;
          } else {
            g.hitWall = true;
          }
        } else {
          g.x = nx;
          g.y = ny;
        }
      }

      // Decay ghost lasers
      for (let i = ghostLasersRef.current.length - 1; i >= 0; i--) {
        ghostLasersRef.current[i].ttl -= dt;
        if (ghostLasersRef.current[i].ttl <= 0) ghostLasersRef.current.splice(i, 1);
      }

      if (canvas && ctx && buf.length > 0 && clockOffsetRef.current !== null) {
        const adaptiveDelay = Math.min(105, Math.max(48, jitterRef.current * 2.2 + 38));
        const estServerNow = now - clockOffsetRef.current;
        const renderServerTime = estServerNow - adaptiveDelay;

        let s0 = buf[0];
        let s1 = buf[buf.length - 1];
        let alpha = 1;
        let extraSec = 0;

        if (buf.length >= 2) {
          if (renderServerTime <= buf[0].serverTime) {
            s0 = s1 = buf[0];
          } else if (renderServerTime >= buf[buf.length - 1].serverTime) {
            s0 = s1 = buf[buf.length - 1];
            extraSec = Math.min(0.08, (renderServerTime - s1.serverTime) / 1000);
          } else {
            for (let i = 0; i < buf.length - 1; i++) {
              if (buf[i].serverTime <= renderServerTime && buf[i + 1].serverTime >= renderServerTime) {
                s0 = buf[i];
                s1 = buf[i + 1];
                alpha = (renderServerTime - s0.serverTime) / Math.max(1, s1.serverTime - s0.serverTime);
                break;
              }
            }
          }
        }

        const snap0 = s0.snap;
        const snap1 = s1.snap;

        ctx.save();
        if (fx.shake > 0.2) {
          const sx = (Math.random() - 0.5) * fx.shake * 2;
          const sy = (Math.random() - 0.5) * fx.shake * 2;
          ctx.translate(sx, sy);
        }

        if (backdropRef.current) {
          ctx.drawImage(backdropRef.current, 0, 0);
        } else {
          ctx.fillStyle = "#e6e8ec";
          ctx.fillRect(0, 0, ARENA_WIDTH, ARENA_HEIGHT);
        }

        fx.drawTracks(ctx);

        for (const p of snap1.powerUps) {
          drawPowerUpCrate(ctx, p, now);
        }

        const prevTurrets = new Map((snap0.turrets || []).map((tu) => [tu.id, tu]));
        for (const tu of snap1.turrets || []) {
          const tu0 = prevTurrets.get(tu.id);
          const angle = tu0 ? lerpAngle(tu0.angle, tu.angle, alpha) : tu.angle;
          drawTurret(ctx, { ...tu, angle }, now);
        }

        // Deduplicate our own predicted laser against the delayed server copy
        recentGhostLasersRef.current = recentGhostLasersRef.current.filter((gl) => now - gl.at < 450);
        const visibleServerLasers = snap1.lasers.filter((l) => {
          if (!latestMe || l.color !== latestMe.color) return true;
          return !recentGhostLasersRef.current.some(
            (gl) => Math.hypot(gl.x - l.x1, gl.y - l.y1) < 75
          );
        });
        const allLasers =
          ghostLasersRef.current.length > 0
            ? [...visibleServerLasers, ...ghostLasersRef.current]
            : visibleServerLasers;

        for (const l of allLasers) {
          ctx.save();
          ctx.strokeStyle = l.color;
          ctx.globalAlpha = 0.32;
          ctx.lineWidth = 10;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(l.x1, l.y1);
          ctx.lineTo(l.x2, l.y2);
          ctx.stroke();

          ctx.globalAlpha = 1;
          ctx.lineWidth = 3.5;
          ctx.beginPath();
          ctx.moveTo(l.x1, l.y1);
          ctx.lineTo(l.x2, l.y2);
          ctx.stroke();

          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(l.x1, l.y1);
          ctx.lineTo(l.x2, l.y2);
          ctx.stroke();
          ctx.restore();
        }

        // 1. Remote & turret bullets: smooth interpolated snap0 -> snap1
        const prevBullets = new Map(snap0.bullets.map((b) => [b.id, b]));
        for (const b1 of snap1.bullets) {
          if (b1.ownerId === myIdRef.current) continue;
          const b0 = prevBullets.get(b1.id);
          const near = b0 && Math.hypot(b1.x - b0.x, b1.y - b0.y) < 85;
          let bx = near ? lerp(b0.x, b1.x, alpha) : b1.x;
          let by = near ? lerp(b0.y, b1.y, alpha) : b1.y;
          if (extraSec > 0) {
            bx += b1.vx * extraSec;
            by += b1.vy * extraSec;
          }
          drawBullet(ctx, b1, bx, by);
        }

        // 2. Your own confirmed bullets: continuous local simulation + strictly forward convergence
        if (latestTimed && latestSnap) {
          const sinceSnap = Math.max(0, Math.min(0.06, (estServerNow - latestTimed.serverTime) / 1000));
          const leadSec = sinceSnap + Math.min(0.07, rttRef.current / 2000);

          for (const b of latestSnap.bullets) {
            if (b.ownerId !== myIdRef.current || hiddenServerBulletsRef.current.has(b.id)) continue;

            let vis = localBulletVisualsRef.current.get(b.id);
            if (!vis) {
              vis = { x: b.x, y: b.y, vx: b.vx, vy: b.vy, bouncesLeft: b.bouncesLeft };
              localBulletVisualsRef.current.set(b.id, vis);
            }

            // Step visual bullet forward smoothly
            const nx = vis.x + vis.vx * dt;
            const ny = vis.y + vis.vy * dt;
            const hitX = pointHitsAnyWall(nx, vis.y, b.radius, wallsRef.current);
            const hitY = pointHitsAnyWall(vis.x, ny, b.radius, wallsRef.current);
            if (hitX || hitY) {
              if (vis.bouncesLeft > 0) {
                vis.bouncesLeft--;
                if (hitX) vis.vx = -vis.vx;
                if (hitY) vis.vy = -vis.vy;
              }
            } else {
              vis.x = nx;
              vis.y = ny;
            }

            // Target = server bullet projected to real-time server position (no wall piercing)
            const projX = b.x + b.vx * leadSec;
            const projY = b.y + b.vy * leadSec;
            const clearProj = !pointHitsAnyWall(projX, projY, b.radius, wallsRef.current);
            const targetX = clearProj ? projX : b.x;
            const targetY = clearProj ? projY : b.y;

            const speed = Math.hypot(vis.vx, vis.vy);
            if (speed > 1) {
              const ux = vis.vx / speed;
              const uy = vis.vy / speed;
              const errX = targetX - vis.x;
              const errY = targetY - vis.y;
              const dist = Math.hypot(errX, errY);

              if (dist > 110) {
                vis.x = targetX;
                vis.y = targetY;
                vis.vx = b.vx;
                vis.vy = b.vy;
              } else {
                // Clamp backward pull to 25% of speed so bullet ALWAYS moves forward (>=75% speed)
                const along = errX * ux + errY * uy;
                const perp = -errX * uy + errY * ux;
                const alongStep =
                  along < 0
                    ? Math.max(along, -speed * 0.25 * dt)
                    : Math.min(along, speed * 0.35 * dt);
                const perpStep = perp * (1 - Math.exp(-10 * dt));

                const cx = vis.x + ux * alongStep - uy * perpStep;
                const cy = vis.y + uy * alongStep + ux * perpStep;
                if (!pointHitsAnyWall(cx, cy, b.radius, wallsRef.current)) {
                  vis.x = cx;
                  vis.y = cy;
                }
              }
            }

            drawBullet(ctx, b, vis.x, vis.y);
          }
        }

        // 3. Unmatched 0ms predicted local bullets
        for (const g of ghostBulletsRef.current) {
          if (!g.hitWall) drawBullet(ctx, g, g.x, g.y);
        }

        // Tanks
        const prevTanks = new Map(snap0.tanks.map((t) => [t.id, t]));
        for (const t of snap1.tanks) {
          if (!t.alive) continue;

          const isMe = t.id === myIdRef.current;
          let tx = t.x;
          let ty = t.y;
          let tangle = t.angle;

          if (isMe && pred.initialized) {
            tx = pred.x;
            ty = pred.y;
            tangle = pred.angle;
          } else {
            const t0 = prevTanks.get(t.id);
            const canInterp = t0 && t0.alive && Math.hypot(t.x - t0.x, t.y - t0.y) < 120;
            if (canInterp) {
              tx = lerp(t0.x, t.x, alpha);
              ty = lerp(t0.y, t.y, alpha);
              tangle = lerpAngle(t0.angle, t.angle, alpha);
            }
          }

          fx.recordTrack(t.id, tx, ty, tangle);
          const drawState =
            isMe && latestMe
              ? { ...latestMe, ammo: Math.min(latestMe.ammo, pw.ammo) }
              : t;
          drawTank(ctx, drawState, tx, ty, tangle, isMe, fx.hitFlash.has(t.id), now);
        }

        fx.drawParticlesAndRings(ctx);
        ctx.restore();
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(rafId);
      clearInterval(statsTimer);
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
      socket.close();
    };
  }, [activeRoom]);

  const updateJoystick = (clientX: number, clientY: number) => {
    const base = joyBaseRef.current;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.42;
    const rawX = clientX - cx;
    const rawY = clientY - cy;
    const dist = Math.hypot(rawX, rawY);
    const clamped = Math.min(dist, maxR);
    const angle = Math.atan2(rawY, rawX);
    const kx = Math.cos(angle) * clamped;
    const ky = Math.sin(angle) * clamped;

    if (joyKnobRef.current) {
      joyKnobRef.current.style.transform = `translate(${kx}px, ${ky}px)`;
    }
    joyVecRef.current = {
      active: true,
      dx: kx / maxR,
      dy: ky / maxR,
      mag: clamped / maxR,
    };
  };

  const resetJoystick = () => {
    joyPointerId.current = null;
    joyVecRef.current = { active: false, dx: 0, dy: 0, mag: 0 };
    if (joyKnobRef.current) {
      joyKnobRef.current.style.transform = "translate(0px, 0px)";
    }
  };

  if (!activeRoom) {
    return (
      <div
        style={{
          height: "100dvh",
          width: "100vw",
          overflowY: "auto",
          display: "grid",
          placeItems: "center",
          background: "radial-gradient(circle at top, #272d38 0%, #15181e 100%)",
          padding: 16,
        }}
      >
        <form
          onSubmit={handleJoin}
          style={{
            background: "#21262f",
            border: "2px solid #495057",
            borderRadius: 10,
            padding: 22,
            width: "min(360px, 100%)",
            display: "flex",
            flexDirection: "column",
            gap: 13,
            boxShadow: "0 18px 40px rgba(0,0,0,0.45)",
          }}
        >
          <div style={{ textAlign: "center" }}>
            <h2 style={{ margin: 0, letterSpacing: 2, fontSize: 22, color: "#fff" }}>TANK MAZE</h2>
            <div style={{ fontSize: 11, color: "#9aa5b1", marginTop: 4 }}>
              Online Arena • Turrets • Power-Ups
            </div>
          </div>

          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "#ced4da" }}>
            <span>NICKNAME</span>
            <input
              type="text"
              maxLength={14}
              placeholder="e.g. Player1"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              autoFocus
              style={{
                padding: "9px 11px",
                fontFamily: "inherit",
                fontSize: 14,
                borderRadius: 6,
                border: "1px solid #495057",
                background: "#161a20",
                color: "#fff",
              }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "#ced4da" }}>
            <span>ROOM CODE (blank = new room)</span>
            <input
              type="text"
              maxLength={8}
              placeholder="e.g. K9F2"
              value={roomInput}
              onChange={(e) => setRoomInput(e.target.value.toUpperCase())}
              style={{
                padding: "9px 11px",
                fontFamily: "inherit",
                fontSize: 14,
                borderRadius: 6,
                border: "1px solid #495057",
                background: "#161a20",
                color: "#fff",
              }}
            />
          </label>

          <button
            type="submit"
            style={{
              padding: "11px 14px",
              fontSize: 14,
              fontWeight: "bold",
              borderRadius: 6,
              background: "#e03131",
              color: "#ffffff",
              border: "none",
              cursor: "pointer",
            }}
          >
            {roomInput.trim() ? `JOIN ROOM ${roomInput.trim()}` : "CREATE ROOM & PLAY"}
          </button>

          <div style={{ borderTop: "1px solid #343a40", paddingTop: 10, fontSize: 11, color: "#adb5bd", lineHeight: 1.5 }}>
            <div style={{ marginBottom: 6 }}>
              <strong style={{ color: "#f8f9fa" }}>PC:</strong> WASD / Arrows + Space &nbsp;|&nbsp;{" "}
              <strong style={{ color: "#f8f9fa" }}>Phone:</strong> Aim-stick + Fire
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 3 }}>
              {POWERUP_GUIDE.map(([code, desc]) => (
                <div key={code}>
                  <span
                    style={{
                      display: "inline-block",
                      width: 30,
                      textAlign: "center",
                      border: "1px solid #495057",
                      borderRadius: 3,
                      color: "#fff",
                      fontWeight: "bold",
                      marginRight: 6,
                      fontSize: 10,
                    }}
                  >
                    {code}
                  </span>
                  {desc}
                </div>
              ))}
            </div>
          </div>
        </form>
      </div>
    );
  }

  const mins = Math.floor(hud.timeLeft / 60);
  const secs = String(hud.timeLeft % 60).padStart(2, "0");

  const btnStyle: React.CSSProperties = {
    background: "#2b313c",
    color: "#f1f3f5",
    border: "1px solid #495057",
    borderRadius: 5,
    padding: landscapeTouch ? "3px 7px" : "4px 9px",
    fontSize: landscapeTouch ? 11 : 12,
    cursor: "pointer",
    whiteSpace: "nowrap",
  };

  const joySize = landscapeTouch ? 92 : 104;
  const knobSize = landscapeTouch ? 38 : 44;
  const fireSize = landscapeTouch ? 72 : 82;
  const revSize = landscapeTouch ? 48 : 56;

  const joystickEl = (
    <div
      ref={joyBaseRef}
      onPointerDown={(e) => {
        sfx.unlock();
        e.currentTarget.setPointerCapture(e.pointerId);
        joyPointerId.current = e.pointerId;
        updateJoystick(e.clientX, e.clientY);
      }}
      onPointerMove={(e) => {
        if (joyPointerId.current === e.pointerId) {
          updateJoystick(e.clientX, e.clientY);
        }
      }}
      onPointerUp={(e) => {
        if (joyPointerId.current === e.pointerId) resetJoystick();
      }}
      onPointerCancel={(e) => {
        if (joyPointerId.current === e.pointerId) resetJoystick();
      }}
      style={{
        width: joySize,
        height: joySize,
        borderRadius: "50%",
        background: "rgba(255,255,255,0.06)",
        border: "2px solid rgba(255,255,255,0.22)",
        display: "grid",
        placeItems: "center",
        position: "relative",
        touchAction: "none",
      }}
    >
      <div
        ref={joyKnobRef}
        style={{
          width: knobSize,
          height: knobSize,
          borderRadius: "50%",
          background: "rgba(255,255,255,0.38)",
          border: "2px solid #ffffff",
          pointerEvents: "none",
        }}
      />
    </div>
  );

  const actionButtonsEl = (
    <div
      style={{
        display: "flex",
        flexDirection: landscapeTouch ? "column" : "row",
        alignItems: "center",
        gap: landscapeTouch ? 10 : 14,
      }}
    >
      <button
        type="button"
        onPointerDown={(e) => {
          sfx.unlock();
          e.currentTarget.setPointerCapture(e.pointerId);
          touchFireRef.current = true;
        }}
        onPointerUp={() => {
          touchFireRef.current = false;
        }}
        onPointerCancel={() => {
          touchFireRef.current = false;
        }}
        style={{
          width: fireSize,
          height: fireSize,
          borderRadius: "50%",
          background: "radial-gradient(circle at 35% 35%, #ff6b6b, #c92a2a)",
          color: "#ffffff",
          border: "3px solid #ffc9c9",
          fontWeight: "bold",
          fontSize: landscapeTouch ? 13 : 15,
          boxShadow: "0 4px 16px rgba(224,49,49,0.45)",
          touchAction: "none",
          order: landscapeTouch ? 1 : 2,
        }}
      >
        FIRE
      </button>

      <button
        type="button"
        onPointerDown={(e) => {
          sfx.unlock();
          e.currentTarget.setPointerCapture(e.pointerId);
          touchReverseRef.current = true;
        }}
        onPointerUp={() => {
          touchReverseRef.current = false;
        }}
        onPointerCancel={() => {
          touchReverseRef.current = false;
        }}
        style={{
          width: revSize,
          height: revSize,
          borderRadius: "50%",
          background: "#2b313c",
          color: "#ced4da",
          border: "2px solid #6c757d",
          fontWeight: "bold",
          fontSize: 11,
          touchAction: "none",
          order: landscapeTouch ? 2 : 1,
        }}
      >
        REV
      </button>
    </div>
  );

  const scoreChips = hud.tanks.map((t) => (
    <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}>
      <span
        style={{
          width: 11,
          height: 11,
          borderRadius: 3,
          background: t.color,
          display: "inline-block",
          border: "1px solid #111",
        }}
      />
      <strong>
        {t.name}
        {t.id === myId ? " (You)" : ""}:
      </strong>{" "}
      {t.kills}
    </div>
  ));

  return (
    <div
      style={{
        height: "100dvh",
        width: "100vw",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "#181b20",
        touchAction: "none",
      }}
    >
      {/* Top HUD Bar */}
      <div
        style={{
          flex: "0 0 auto",
          display: "flex",
          flexWrap: landscapeTouch ? "nowrap" : "wrap",
          overflowX: landscapeTouch ? "auto" : "visible",
          alignItems: "center",
          justifyContent: landscapeTouch ? "space-between" : "center",
          gap: landscapeTouch ? 8 : "6px 12px",
          padding: landscapeTouch ? "4px 10px" : "6px 10px",
          background: "#20242c",
          borderBottom: "1px solid #303640",
          fontSize: landscapeTouch ? 11 : 13,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, whiteSpace: "nowrap" }}>
          <strong style={{ color: "#ffd43b" }}>ROOM {activeRoom}</strong>
          <span>⏱ {mins}:{secs}</span>
          <span style={{ color: netStats.ping > 160 ? "#ff6b6b" : "#8ce99a", fontSize: 11 }}>
            {netStats.ping}ms · {netStats.fps}fps
          </span>
        </div>

        {landscapeTouch && (
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            {scoreChips}
          </div>
        )}

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            style={btnStyle}
            onClick={(e) => {
              navigator.clipboard.writeText(window.location.href);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
              e.currentTarget.blur();
            }}
          >
            {copied ? "Copied!" : "Invite"}
          </button>
          <button
            style={btnStyle}
            onClick={(e) => {
              const next = !muted;
              sfx.muted = next;
              setMuted(next);
              e.currentTarget.blur();
            }}
          >
            {muted ? "🔇" : "🔊"}
          </button>
          <button
            style={btnStyle}
            title="Toggle Fullscreen"
            onClick={(e) => {
              toggleFullscreen();
              e.currentTarget.blur();
            }}
          >
            {isFullscreen ? "⤢" : "⛶"}
          </button>
          <button
            style={btnStyle}
            onClick={(e) => {
              setShowTouch((v) => !v);
              e.currentTarget.blur();
            }}
          >
            {showTouch ? "Pad On" : "Pad"}
          </button>
          <button
            style={btnStyle}
            onClick={(e) => {
              e.currentTarget.blur();
              setActiveRoom(null);
            }}
          >
            Leave
          </button>
        </div>
      </div>

      {/* Main Arena Area */}
      <div
        style={{
          flex: "1 1 0",
          minHeight: 0,
          width: "100%",
          display: "flex",
          flexDirection: "row",
          overflow: "hidden",
        }}
      >
        {landscapeTouch && (
          <div
            style={{
              flex: "0 0 auto",
              width: 112,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              paddingLeft: "max(6px, env(safe-area-inset-left))",
              background: "#15181e",
              borderRight: "1px solid #2b313c",
            }}
          >
            {joystickEl}
          </div>
        )}

        <div
          ref={stageRef}
          style={{
            flex: "1 1 0",
            minWidth: 0,
            minHeight: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            position: "relative",
            overflow: "hidden",
          }}
        >
          <div style={{ position: "relative", width: canvasSize.w, height: canvasSize.h }}>
            <canvas
              ref={canvasRef}
              width={ARENA_WIDTH}
              height={ARENA_HEIGHT}
              style={{
                width: "100%",
                height: "100%",
                display: "block",
                border: "3px solid #495057",
                borderRadius: 6,
                boxShadow: "0 12px 30px rgba(0,0,0,0.45)",
              }}
            />

            {hud.respawnSec > 0 && (
              <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", pointerEvents: "none" }}>
                <div
                  style={{
                    background: "rgba(18, 22, 28, 0.82)",
                    color: "#fff",
                    padding: "8px 14px",
                    borderRadius: 8,
                    border: "1px solid #495057",
                    fontSize: landscapeTouch ? 13 : 16,
                    fontWeight: "bold",
                  }}
                >
                  Respawning in {hud.respawnSec}...
                </div>
              </div>
            )}

            {hud.winnerName && (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "grid",
                  placeItems: "center",
                  background: "rgba(18, 22, 28, 0.78)",
                  borderRadius: 6,
                }}
              >
                <div style={{ textAlign: "center", color: "#fff" }}>
                  <div style={{ fontSize: 12, color: "#ffd43b", letterSpacing: 2 }}>MATCH OVER</div>
                  <h2 style={{ margin: "6px 0 0", fontSize: landscapeTouch ? 16 : 22 }}>
                    Winner: {hud.winnerName}
                  </h2>
                </div>
              </div>
            )}
          </div>
        </div>

        {landscapeTouch && (
          <div
            style={{
              flex: "0 0 auto",
              width: 102,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              paddingRight: "max(6px, env(safe-area-inset-right))",
              background: "#15181e",
              borderLeft: "1px solid #2b313c",
            }}
          >
            {actionButtonsEl}
          </div>
        )}
      </div>

      {/* Bottom Scoreboard (desktop & portrait mobile only) */}
      {!landscapeTouch && (
        <div
          style={{
            flex: "0 0 auto",
            display: "flex",
            gap: "6px 16px",
            padding: "6px 12px",
            flexWrap: "wrap",
            justifyContent: "center",
            background: "#20242c",
            borderTop: "1px solid #303640",
            fontSize: 12,
          }}
        >
          {scoreChips}
        </div>
      )}

      {/* Bottom Touch Controls (portrait mobile only) */}
      {showTouch && !landscapeTouch && (
        <div
          style={{
            flex: "0 0 auto",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "8px 20px max(12px, env(safe-area-inset-bottom))",
            background: "#15181e",
            borderTop: "1px solid #2b313c",
            touchAction: "none",
          }}
        >
          {joystickEl}
          {actionButtonsEl}
        </div>
      )}
    </div>
  );
}
