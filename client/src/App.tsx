import { useEffect, useRef, useState } from "react";
import PartySocket from "partysocket";
import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  type GameSnapshot,
  type InputState,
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
const INTERP_DELAY_MS = 65;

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
  time: number;
  snap: GameSnapshot;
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

export default function App() {
  const urlRoom = new URLSearchParams(window.location.search).get("room") || "";

  const [nickname, setNickname] = useState(
    () => localStorage.getItem("tank_nickname") || ""
  );
  const [roomInput, setRoomInput] = useState(urlRoom.toUpperCase());
  const [activeRoom, setActiveRoom] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [muted, setMuted] = useState(false);
  const [showTouch, setShowTouch] = useState(
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia("(pointer: coarse)").matches || "ontouchstart" in window)
  );
  const [canvasSize, setCanvasSize] = useState({ w: ARENA_WIDTH, h: ARENA_HEIGHT });

  const [myId, setMyId] = useState<string>("");
  const [hud, setHud] = useState<{
    timeLeft: number;
    tanks: GameSnapshot["tanks"];
    winnerName: string | null;
  }>({ timeLeft: 180, tanks: [], winnerName: null });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const backdropRef = useRef<HTMLCanvasElement | null>(null);
  const bufferRef = useRef<TimedSnapshot[]>([]);
  const fxRef = useRef<FxManager>(new FxManager());
  const myIdRef = useRef<string>("");

  // Touch control refs (avoid React re-renders while dragging)
  const joyBaseRef = useRef<HTMLDivElement | null>(null);
  const joyKnobRef = useRef<HTMLDivElement | null>(null);
  const joyPointerId = useRef<number | null>(null);
  const joyVecRef = useRef({ active: false, dx: 0, dy: 0, mag: 0 });
  const touchFireRef = useRef(false);
  const touchReverseRef = useRef(false);

  // Fit maze canvas cleanly inside remaining viewport with zero scroll
  useEffect(() => {
    if (!activeRoom || !stageRef.current) return;
    const el = stageRef.current;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const availW = Math.max(120, rect.width - pad);
      const availH = Math.max(100, rect.height - pad);
      const scale = Math.min(availW / ARENA_WIDTH, availH / ARENA_HEIGHT);
      setCanvasSize({
        w: Math.floor(ARENA_WIDTH * scale),
        h: Math.floor(ARENA_HEIGHT * scale),
      });
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeRoom, showTouch]);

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
    bufferRef.current = [];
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
    });

    socket.addEventListener("message", (event) => {
      const data = JSON.parse(event.data);
      if (data.type === "welcome") {
        myIdRef.current = data.id;
        setMyId(data.id);
        backdropRef.current = buildArenaBackdrop(
          (data.walls || []) as WallRect[],
          ARENA_WIDTH,
          ARENA_HEIGHT
        );
      } else if (data.type === "maze") {
        backdropRef.current = buildArenaBackdrop(
          (data.walls || []) as WallRect[],
          ARENA_WIDTH,
          ARENA_HEIGHT
        );
        bufferRef.current = [];
        fxRef.current.reset();
      } else if (data.type === "state") {
        const snap = data as GameSnapshot;
        if (snap.events && snap.events.length > 0) {
          fxRef.current.processEvents(snap.events);
        }

        const now = performance.now();
        const buf = bufferRef.current;
        buf.push({ time: now, snap });
        if (buf.length > 15) buf.shift();

        setHud({
          timeLeft: snap.timeLeft,
          tanks: snap.tanks,
          winnerName: snap.winnerName,
        });
      }
    });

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
        socket.send(JSON.stringify({ type: "input", input: merged }));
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

    const render = () => {
      const now = performance.now();
      const dt = Math.min((now - lastFrame) / 1000, 0.05);
      lastFrame = now;

      const fx = fxRef.current;
      fx.update(dt);

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      const buf = bufferRef.current;

      // Merge keyboard + aim-drive touch joystick inputs
      const latestSnap = buf.length > 0 ? buf[buf.length - 1].snap : null;
      let tUp = false;
      let tDown = touchReverseRef.current;
      let tLeft = false;
      let tRight = false;

      const joy = joyVecRef.current;
      if (joy.active && joy.mag > 0.18 && latestSnap) {
        const myTank = latestSnap.tanks.find((t) => t.id === myIdRef.current && t.alive);
        if (myTank) {
          const desired = Math.atan2(joy.dy, joy.dx);
          const diff = normalizeAngle(desired - myTank.angle);
          if (diff > 0.14) tRight = true;
          else if (diff < -0.14) tLeft = true;
          // Push past halfway to drive forward; inner ring aims in place
          if (joy.mag > 0.48 && Math.abs(diff) < Math.PI * 0.65) {
            tUp = true;
          }
        }
      }

      syncInput({
        up: keyInput.up || tUp,
        down: keyInput.down || tDown,
        left: keyInput.left || tLeft,
        right: keyInput.right || tRight,
        fire: keyInput.fire || touchFireRef.current,
      });

      if (canvas && ctx && buf.length > 0) {
        const renderTime = now - INTERP_DELAY_MS;
        let s0 = buf[0];
        let s1 = buf[buf.length - 1];
        let alpha = 1;

        if (buf.length >= 2) {
          if (renderTime <= buf[0].time) {
            s0 = s1 = buf[0];
          } else if (renderTime >= buf[buf.length - 1].time) {
            s0 = s1 = buf[buf.length - 1];
          } else {
            for (let i = 0; i < buf.length - 1; i++) {
              if (buf[i].time <= renderTime && buf[i + 1].time >= renderTime) {
                s0 = buf[i];
                s1 = buf[i + 1];
                alpha = (renderTime - s0.time) / Math.max(1, s1.time - s0.time);
                break;
              }
            }
          }
        }

        const snap0 = s0.snap;
        const snap1 = s1.snap;

        ctx.save();
        // Micro screen shake
        if (fx.shake > 0.2) {
          const sx = (Math.random() - 0.5) * fx.shake * 2;
          const sy = (Math.random() - 0.5) * fx.shake * 2;
          ctx.translate(sx, sy);
        }

        // 1. Baked textured floor + shadowed beveled walls
        if (backdropRef.current) {
          ctx.drawImage(backdropRef.current, 0, 0);
        } else {
          ctx.fillStyle = "#e6e8ec";
          ctx.fillRect(0, 0, ARENA_WIDTH, ARENA_HEIGHT);
        }

        // 2. Tire tracks
        fx.drawTracks(ctx);

        // 3. Power-up crates
        for (const p of snap1.powerUps) {
          drawPowerUpCrate(ctx, p, now);
        }

        // 4. Arena turrets (with telegraph sightlines)
        const prevTurrets = new Map((snap0.turrets || []).map((tu) => [tu.id, tu]));
        for (const tu of snap1.turrets || []) {
          const tu0 = prevTurrets.get(tu.id);
          const angle = tu0 ? lerpAngle(tu0.angle, tu.angle, alpha) : tu.angle;
          drawTurret(ctx, { ...tu, angle }, now);
        }

        // 5. Laser beams with glow
        for (const l of snap1.lasers) {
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

        // 6. Interpolated bullets
        const prevBullets = new Map(snap0.bullets.map((b) => [b.id, b]));
        for (const b1 of snap1.bullets) {
          const b0 = prevBullets.get(b1.id);
          const near = b0 && Math.hypot(b1.x - b0.x, b1.y - b0.y) < 85;
          const bx = near ? lerp(b0.x, b1.x, alpha) : b1.x;
          const by = near ? lerp(b0.y, b1.y, alpha) : b1.y;
          drawBullet(ctx, b1, bx, by);
        }

        // 7. Interpolated tanks
        const prevTanks = new Map(snap0.tanks.map((t) => [t.id, t]));
        for (const t of snap1.tanks) {
          if (!t.alive) continue;

          const t0 = prevTanks.get(t.id);
          const canInterp = t0 && t0.alive && Math.hypot(t.x - t0.x, t.y - t0.y) < 120;
          const tx = canInterp ? lerp(t0.x, t.x, alpha) : t.x;
          const ty = canInterp ? lerp(t0.y, t.y, alpha) : t.y;
          const tangle = canInterp ? lerpAngle(t0.angle, t.angle, alpha) : t.angle;

          fx.recordTrack(t.id, tx, ty, tangle);
          drawTank(
            ctx,
            t,
            tx,
            ty,
            tangle,
            t.id === myIdRef.current,
            fx.hitFlash.has(t.id),
            now
          );
        }

        // 8. Explosion particles & shockwave rings
        fx.drawParticlesAndRings(ctx);
        ctx.restore();
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
      socket.close();
    };
  }, [activeRoom]);

  // --- Virtual Joystick pointer handlers ---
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

  // --- LOBBY VIEW ---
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

  // --- ARENA VIEW (STRICT 100dvh, ZERO SCROLL) ---
  const me = hud.tanks.find((t) => t.id === myId);
  const mins = Math.floor(hud.timeLeft / 60);
  const secs = String(hud.timeLeft % 60).padStart(2, "0");

  const btnStyle: React.CSSProperties = {
    background: "#2b313c",
    color: "#f1f3f5",
    border: "1px solid #495057",
    borderRadius: 5,
    padding: "4px 9px",
    fontSize: 12,
    cursor: "pointer",
  };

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
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "center",
          gap: "6px 12px",
          padding: "6px 10px",
          background: "#20242c",
          borderBottom: "1px solid #303640",
          fontSize: 13,
        }}
      >
        <strong style={{ color: "#ffd43b" }}>ROOM {activeRoom}</strong>
        <span>⏱ {mins}:{secs}</span>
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
          {muted ? "🔇 Muted" : "🔊 SFX"}
        </button>
        <button
          style={btnStyle}
          onClick={(e) => {
            setShowTouch((v) => !v);
            e.currentTarget.blur();
          }}
        >
          {showTouch ? "📱 Pad On" : "📱 Pad"}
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

      {/* Responsive Maze Stage */}
      <div
        ref={stageRef}
        style={{
          flex: "1 1 0",
          minHeight: 0,
          width: "100%",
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

          {me && !me.alive && (
            <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", pointerEvents: "none" }}>
              <div
                style={{
                  background: "rgba(18, 22, 28, 0.82)",
                  color: "#fff",
                  padding: "10px 18px",
                  borderRadius: 8,
                  border: "1px solid #495057",
                  fontSize: 16,
                  fontWeight: "bold",
                }}
              >
                Respawning in {Math.ceil(me.respawnTimer)}...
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
                <div style={{ fontSize: 13, color: "#ffd43b", letterSpacing: 2 }}>MATCH OVER</div>
                <h2 style={{ margin: "6px 0 0" }}>Winner: {hud.winnerName}</h2>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Scoreboard Bar */}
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
        {hud.tanks.map((t) => (
          <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span
              style={{
                width: 12,
                height: 12,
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
        ))}
      </div>

      {/* Multi-Touch Mobile Controls */}
      {showTouch && (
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
          {/* Left Aim-Drive Joystick */}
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
              width: 108,
              height: 108,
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
                width: 44,
                height: 44,
                borderRadius: "50%",
                background: "rgba(255,255,255,0.38)",
                border: "2px solid #ffffff",
                pointerEvents: "none",
              }}
            />
          </div>

          {/* Right Reverse + Fire Buttons */}
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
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
                width: 58,
                height: 58,
                borderRadius: "50%",
                background: "#2b313c",
                color: "#ced4da",
                border: "2px solid #6c757d",
                fontWeight: "bold",
                fontSize: 12,
                touchAction: "none",
              }}
            >
              REV
            </button>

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
                width: 84,
                height: 84,
                borderRadius: "50%",
                background: "radial-gradient(circle at 35% 35%, #ff6b6b, #c92a2a)",
                color: "#ffffff",
                border: "3px solid #ffc9c9",
                fontWeight: "bold",
                fontSize: 15,
                boxShadow: "0 4px 16px rgba(224,49,49,0.45)",
                touchAction: "none",
              }}
            >
              FIRE
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
