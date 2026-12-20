import { useEffect, useRef, useState } from "react";
import PartySocket from "partysocket";
import {
  CELL_SIZE,
  GRID_COLS,
  GRID_ROWS,
  MAX_AMMO,
  MAX_HP,
  TANK_RADIUS,
  type GameSnapshot,
  type InputState,
  type PowerUpType,
  type WallRect,
} from "./shared/types";

const HOST = import.meta.env.VITE_PARTYSERVER_HOST || "localhost:8787";
const INTERP_DELAY_MS = 65; // ~1.3 server ticks for smooth 60fps+ interpolation

const POWERUP_LABELS: Record<PowerUpType, string> = {
  gatling: "G",
  shotgun: "S",
  laser: "L",
  frag: "F",
  ricochet: "R",
  shield: "SH",
  speed: "SP",
};

const POWERUP_GUIDE: [string, string][] = [
  ["G", "Gatling rapid burst"],
  ["S", "Shotgun 5-way spread (2x)"],
  ["L", "Instant piercing laser"],
  ["F", "Frag bomb + shrapnel"],
  ["R", "Ricochet bouncing shells (3x)"],
  ["SH", "Shield (blocks 1 hit)"],
  ["SP", "Speed boost (7s)"],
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

function lerpAngle(a: number, b: number, t: number) {
  const tau = Math.PI * 2;
  const diff = (((b - a) % tau) + tau * 1.5) % tau - Math.PI;
  return a + diff * t;
}

export default function App() {
  const urlRoom = new URLSearchParams(window.location.search).get("room") || "";

  const [nickname, setNickname] = useState(
    () => localStorage.getItem("tank_nickname") || ""
  );
  const [roomInput, setRoomInput] = useState(urlRoom.toUpperCase());
  const [activeRoom, setActiveRoom] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [myId, setMyId] = useState<string>("");
  const [hud, setHud] = useState<{
    timeLeft: number;
    tanks: GameSnapshot["tanks"];
    winnerName: string | null;
  }>({ timeLeft: 180, tanks: [], winnerName: null });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wallsRef = useRef<WallRect[]>([]);
  const bufferRef = useRef<TimedSnapshot[]>([]);
  const myIdRef = useRef<string>("");

  const handleJoin = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanRoom = (roomInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || randomRoomCode()).slice(0, 8);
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

    wallsRef.current = [];
    bufferRef.current = [];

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
        wallsRef.current = data.walls || [];
      } else if (data.type === "maze") {
        wallsRef.current = data.walls || [];
        bufferRef.current = [];
      } else if (data.type === "state") {
        const now = performance.now();
        const buf = bufferRef.current;
        buf.push({ time: now, snap: data });
        if (buf.length > 15) buf.shift();

        setHud({
          timeLeft: data.timeLeft,
          tanks: data.tanks,
          winnerName: data.winnerName,
        });
      }
    });

    const input: InputState = { up: false, down: false, left: false, right: false, fire: false };
    const sendInput = () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "input", input }));
      }
    };

    const handleKey = (e: KeyboardEvent, down: boolean) => {
      let changed = false;
      const set = (key: keyof InputState) => {
        if (input[key] !== down) {
          input[key] = down;
          changed = true;
        }
      };

      if (e.code === "KeyW" || e.code === "ArrowUp") set("up");
      if (e.code === "KeyS" || e.code === "ArrowDown") set("down");
      if (e.code === "KeyA" || e.code === "ArrowLeft") set("left");
      if (e.code === "KeyD" || e.code === "ArrowRight") set("right");
      if (e.code === "Space" || e.code === "KeyM" || e.code === "KeyQ") {
        e.preventDefault();
        set("fire");
      }

      if (changed) sendInput();
    };

    const onDown = (e: KeyboardEvent) => handleKey(e, true);
    const onUp = (e: KeyboardEvent) => handleKey(e, false);
    const onBlur = () => {
      if (input.up || input.down || input.left || input.right || input.fire) {
        input.up = input.down = input.left = input.right = input.fire = false;
        sendInput();
      }
    };

    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);

    let rafId = 0;
    const render = () => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      const buf = bufferRef.current;

      if (canvas && ctx && buf.length > 0) {
        const renderTime = performance.now() - INTERP_DELAY_MS;

        // Pick two snapshots bracketing renderTime
        let s0 = buf[0];
        let s1 = buf[buf.length - 1];
        let alpha = 1;

        if (buf.length >= 2) {
          if (renderTime <= buf[0].time) {
            s0 = s1 = buf[0];
            alpha = 1;
          } else if (renderTime >= buf[buf.length - 1].time) {
            s0 = s1 = buf[buf.length - 1];
            alpha = 1;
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

        // 1. Flat light floor
        ctx.fillStyle = "#efefef";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // 2. Flat grey walls
        ctx.fillStyle = "#5a5a5a";
        for (const w of wallsRef.current) {
          ctx.fillRect(w.x, w.y, w.w, w.h);
        }

        // 3. Power-up crates
        for (const p of snap1.powerUps) {
          ctx.fillStyle = "#ffffff";
          ctx.strokeStyle = "#333333";
          ctx.lineWidth = 2;
          ctx.fillRect(p.x - 11, p.y - 11, 22, 22);
          ctx.strokeRect(p.x - 11, p.y - 11, 22, 22);
          ctx.fillStyle = "#111111";
          ctx.font = "bold 10px monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(POWERUP_LABELS[p.type], p.x, p.y);
        }

        // 4. Lasers
        for (const l of snap1.lasers) {
          ctx.strokeStyle = l.color;
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.moveTo(l.x1, l.y1);
          ctx.lineTo(l.x2, l.y2);
          ctx.stroke();
        }

        // 5. Interpolated bullets
        const prevBullets = new Map(snap0.bullets.map((b) => [b.id, b]));
        for (const b1 of snap1.bullets) {
          const b0 = prevBullets.get(b1.id);
          const bx = b0 && Math.hypot(b1.x - b0.x, b1.y - b0.y) < 80 ? lerp(b0.x, b1.x, alpha) : b1.x;
          const by = b0 && Math.hypot(b1.x - b0.x, b1.y - b0.y) < 80 ? lerp(b0.y, b1.y, alpha) : b1.y;

          ctx.fillStyle = b1.kind === "ricochet" ? "#d9480f" : b1.kind === "frag" ? "#212529" : "#333333";
          ctx.beginPath();
          ctx.arc(bx, by, b1.radius, 0, Math.PI * 2);
          ctx.fill();
        }

        // 6. Interpolated tanks
        const prevTanks = new Map(snap0.tanks.map((t) => [t.id, t]));
        for (const t of snap1.tanks) {
          if (!t.alive) continue;

          const t0 = prevTanks.get(t.id);
          const canInterp = t0 && t0.alive && Math.hypot(t.x - t0.x, t.y - t0.y) < 120;
          const tx = canInterp ? lerp(t0.x, t.x, alpha) : t.x;
          const ty = canInterp ? lerp(t0.y, t.y, alpha) : t.y;
          const tangle = canInterp ? lerpAngle(t0.angle, t.angle, alpha) : t.angle;

          ctx.save();
          ctx.translate(tx, ty);
          if (t.invulnTimer > 0 && Math.floor(Date.now() / 100) % 2 === 0) {
            ctx.globalAlpha = 0.45;
          }

          if (t.shield) {
            ctx.strokeStyle = "#339af0";
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.arc(0, 0, TANK_RADIUS + 5, 0, Math.PI * 2);
            ctx.stroke();
          }

          ctx.rotate(tangle);
          ctx.fillStyle = t.color;
          ctx.fillRect(-13, -11, 26, 22);
          ctx.strokeStyle = "#222222";
          ctx.lineWidth = 1.5;
          ctx.strokeRect(-13, -11, 26, 22);

          ctx.fillStyle = "#333333";
          ctx.fillRect(0, -3, 18, 6);
          ctx.restore();

          // Health bar above every living tank
          const hpBarW = 32;
          const hpBarH = 5;
          const hpX = tx - hpBarW / 2;
          const hpY = ty - TANK_RADIUS - 12;
          const hpRatio = Math.max(0, t.hp / MAX_HP);

          ctx.fillStyle = "#d9d9d9";
          ctx.fillRect(hpX, hpY, hpBarW, hpBarH);
          ctx.fillStyle = hpRatio > 0.5 ? "#2f9e44" : hpRatio > 0.25 ? "#f08c00" : "#e03131";
          ctx.fillRect(hpX, hpY, hpBarW * hpRatio, hpBarH);
          ctx.strokeStyle = "#222222";
          ctx.lineWidth = 1;
          ctx.strokeRect(hpX, hpY, hpBarW, hpBarH);

          if (t.id === myIdRef.current) {
            // 3-pip ammo bar below your tank
            const barW = 10;
            const gap = 3;
            const totalW = MAX_AMMO * barW + (MAX_AMMO - 1) * gap;
            const startX = tx - totalW / 2;
            const barY = ty + TANK_RADIUS + 8;

            for (let i = 0; i < MAX_AMMO; i++) {
              ctx.fillStyle = "#cccccc";
              ctx.fillRect(startX + i * (barW + gap), barY, barW, 4);
              if (i < t.ammo) {
                ctx.fillStyle = "#222222";
                ctx.fillRect(startX + i * (barW + gap), barY, barW, 4);
              } else if (i === t.ammo) {
                ctx.fillStyle = "#888888";
                ctx.fillRect(startX + i * (barW + gap), barY, barW * t.reloadProgress, 4);
              }
            }

            // Active power-up label above HP bar
            const activeLabel = t.weapon
              ? `${t.weapon.toUpperCase()} (${t.weaponCharges})`
              : t.shield
              ? "SHIELD"
              : t.speedTimer > 0
              ? `SPEED (${Math.ceil(t.speedTimer)}s)`
              : null;

            if (activeLabel) {
              ctx.fillStyle = "#111111";
              ctx.font = "bold 10px monospace";
              ctx.textAlign = "center";
              ctx.fillText(activeLabel, tx, hpY - 4);
            }
          } else {
            // Opponent name tag below their tank
            ctx.fillStyle = "#333333";
            ctx.font = "bold 10px monospace";
            ctx.textAlign = "center";
            ctx.fillText(t.name, tx, ty + TANK_RADIUS + 14);
          }
        }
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

  // --- LOBBY VIEW ---
  if (!activeRoom) {
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          fontFamily: "monospace",
          background: "#efefef",
          padding: 16,
        }}
      >
        <form
          onSubmit={handleJoin}
          style={{
            background: "#ffffff",
            border: "4px solid #5a5a5a",
            padding: 24,
            width: 340,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <h2 style={{ margin: 0, textAlign: "center", letterSpacing: 1 }}>TANK MAZE</h2>

          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            <span>NICKNAME</span>
            <input
              type="text"
              maxLength={14}
              placeholder="e.g. Player1"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              autoFocus
              style={{
                padding: "8px 10px",
                fontFamily: "monospace",
                fontSize: 14,
                border: "2px solid #5a5a5a",
              }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            <span>ROOM CODE (leave blank for new room)</span>
            <input
              type="text"
              maxLength={8}
              placeholder="e.g. K9F2"
              value={roomInput}
              onChange={(e) => setRoomInput(e.target.value.toUpperCase())}
              style={{
                padding: "8px 10px",
                fontFamily: "monospace",
                fontSize: 14,
                border: "2px solid #5a5a5a",
              }}
            />
          </label>

          <button
            type="submit"
            style={{
              padding: "10px 14px",
              fontFamily: "monospace",
              fontSize: 15,
              fontWeight: "bold",
              background: "#333333",
              color: "#ffffff",
              border: "none",
              cursor: "pointer",
            }}
          >
            {roomInput.trim() ? `JOIN ROOM ${roomInput.trim()}` : "CREATE ROOM & PLAY"}
          </button>

          <div style={{ borderTop: "1px solid #dddddd", paddingTop: 12, fontSize: 12, color: "#444" }}>
            <div style={{ marginBottom: 8 }}>
              <strong>CONTROLS:</strong> WASD / Arrows to drive, Space to fire
            </div>
            <strong>POWER-UPS (1 at a time):</strong>
            <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 3, marginTop: 4 }}>
              {POWERUP_GUIDE.map(([code, desc]) => (
                <div key={code}>
                  <span
                    style={{
                      display: "inline-block",
                      width: 22,
                      textAlign: "center",
                      border: "1px solid #333",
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

  // --- ARENA VIEW ---
  const me = hud.tanks.find((t) => t.id === myId);
  const mins = Math.floor(hud.timeLeft / 60);
  const secs = String(hud.timeLeft % 60).padStart(2, "0");

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", fontFamily: "monospace", padding: 16 }}>
      <div style={{ display: "flex", gap: 18, marginBottom: 10, alignItems: "center" }}>
        <strong>ROOM: {activeRoom}</strong>
        <span>TIME: {mins}:{secs}</span>
        <button
          onClick={(e) => {
            navigator.clipboard.writeText(window.location.href);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
            e.currentTarget.blur();
          }}
        >
          {copied ? "Copied!" : "Copy Invite Link"}
        </button>
        <button
          onClick={(e) => {
            e.currentTarget.blur();
            setActiveRoom(null);
          }}
        >
          Leave
        </button>
      </div>

      <div style={{ position: "relative" }}>
        <canvas
          ref={canvasRef}
          width={GRID_COLS * CELL_SIZE}
          height={GRID_ROWS * CELL_SIZE}
          style={{ border: "4px solid #5a5a5a", display: "block" }}
        />

        {me && !me.alive && (
          <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", pointerEvents: "none" }}>
            <div style={{ background: "rgba(0,0,0,0.7)", color: "#fff", padding: "10px 18px", fontSize: 18 }}>
              Respawning in {Math.ceil(me.respawnTimer)}...
            </div>
          </div>
        )}

        {hud.winnerName && (
          <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: "rgba(255,255,255,0.8)" }}>
            <h2>Winner: {hud.winnerName}</h2>
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 20, marginTop: 12, flexWrap: "wrap", justifyContent: "center" }}>
        {hud.tanks.map((t) => (
          <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ width: 14, height: 14, background: t.color, display: "inline-block", border: "1px solid #222" }} />
            <strong>{t.name}{t.id === myId ? " (You)" : ""}:</strong> {t.kills}
          </div>
        ))}
      </div>
    </div>
  );
}
