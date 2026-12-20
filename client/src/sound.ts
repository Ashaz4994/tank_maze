import type { GameEvent } from "./shared/types";

class SoundEngine {
    private ctx: AudioContext | null = null;
    private noiseBuffer: AudioBuffer | null = null;
    public muted = false;

    unlock() {
        if (!this.ctx) {
            const AC =
                window.AudioContext ||
                (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
            if (!AC) return;
            this.ctx = new AC();
            this.createNoiseBuffer();
        }
        if (this.ctx.state === "suspended") {
            this.ctx.resume().catch(() => { });
        }
    }

    private createNoiseBuffer() {
        if (!this.ctx) return;
        const len = this.ctx.sampleRate * 0.6;
        const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
            data[i] = Math.random() * 2 - 1;
        }
        this.noiseBuffer = buf;
    }

    private tone(
        type: OscillatorType,
        fStart: number,
        fEnd: number,
        duration: number,
        volume: number,
        delay = 0
    ) {
        if (!this.ctx || this.muted) return;
        const now = this.ctx.currentTime + delay;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(fStart, now);
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, fEnd), now + duration);

        gain.gain.setValueAtTime(volume, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + duration + 0.01);
    }

    private noise(duration: number, volume: number, cutoffFreq: number) {
        if (!this.ctx || !this.noiseBuffer || this.muted) return;
        const now = this.ctx.currentTime;
        const src = this.ctx.createBufferSource();
        src.buffer = this.noiseBuffer;

        const filter = this.ctx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.setValueAtTime(cutoffFreq, now);
        filter.frequency.exponentialRampToValueAtTime(120, now + duration);

        const gain = this.ctx.createGain();
        gain.gain.setValueAtTime(volume, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

        src.connect(filter);
        filter.connect(gain);
        gain.connect(this.ctx.destination);
        src.start(now);
        src.stop(now + duration + 0.01);
    }

    play(kind: GameEvent["kind"]) {
        if (this.muted) return;
        this.unlock();
        if (!this.ctx) return;

        switch (kind) {
            case "shot":
                this.tone("triangle", 220, 65, 0.11, 0.16);
                this.noise(0.07, 0.09, 1400);
                break;
            case "gatling":
                this.tone("square", 320, 120, 0.05, 0.07);
                this.noise(0.035, 0.06, 2200);
                break;
            case "shotgun":
                this.tone("sawtooth", 160, 42, 0.18, 0.2);
                this.noise(0.18, 0.22, 1600);
                break;
            case "laser":
                this.tone("sawtooth", 1100, 180, 0.22, 0.14);
                this.tone("sine", 820, 120, 0.22, 0.1);
                break;
            case "frag":
                this.tone("sine", 110, 28, 0.38, 0.28);
                this.noise(0.36, 0.28, 950);
                break;
            case "ricochet":
                this.tone("sine", 950 + Math.random() * 250, 1550, 0.09, 0.12);
                break;
            case "wall_hit":
                this.noise(0.04, 0.05, 900);
                break;
            case "hit":
                this.tone("square", 170, 70, 0.08, 0.13);
                break;
            case "shield_break":
                this.tone("sine", 1200, 420, 0.18, 0.18);
                this.tone("triangle", 1800, 700, 0.14, 0.12, 0.03);
                break;
            case "kill":
                this.tone("sawtooth", 150, 32, 0.42, 0.26);
                this.noise(0.42, 0.3, 1200);
                break;
            case "pickup":
                this.tone("sine", 520, 780, 0.09, 0.14);
                this.tone("sine", 780, 1080, 0.12, 0.14, 0.07);
                break;
            case "turret_shot":
                this.tone("sawtooth", 340, 95, 0.12, 0.15);
                this.noise(0.06, 0.08, 1800);
                break;
        }
    }
}

export const sfx = new SoundEngine();
