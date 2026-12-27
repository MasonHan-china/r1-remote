export type MusicTrackId =
  | 'none'
  | 'happy_bounce'
  | 'disco_party'
  | 'march_parade'
  | 'waltz_spin'
  | 'cyber_robot';

export interface MusicTrackInfo {
  id: MusicTrackId;
  icon: string;
  name: string;
  bpm: number;
  desc: string;
}

export const MUSIC_TRACKS: readonly MusicTrackInfo[] = [
  { id: 'none', icon: '🔇', name: '无伴奏', bpm: 0, desc: '仅执行小车动作与语音' },
  { id: 'happy_bounce', icon: '🎵', name: '快乐蹦蹦跳', bpm: 124, desc: '明快儿童流行舞曲' },
  { id: 'disco_party', icon: '🪩', name: '复古迪斯科', bpm: 128, desc: '四拍重鼓与动感滑步' },
  { id: 'cyber_robot', icon: '🤖', name: '赛博电音节拍', bpm: 132, desc: '卡点电子机械节拍' },
  { id: 'waltz_spin', icon: '🎠', name: '旋转八音盒', bpm: 126, desc: '3/4 拍清脆圆舞曲' },
  { id: 'march_parade', icon: '🎺', name: '英雄小方阵', bpm: 116, desc: '明快进行曲巡游鼓点' },
] as const;

export const VALID_MUSIC_TRACK_IDS: ReadonlySet<MusicTrackId> = new Set(
  MUSIC_TRACKS.map((t) => t.id)
);

export type MusicPlayMode = 'idle' | 'preview' | 'program';

interface StepPattern {
  bpm: number;
  stepsPerBeat: number; // 2 = eighth notes
  leadWave: OscillatorType;
  leadGain: number;
  bassGain: number;
  lead: readonly (number | null)[];
  bass: readonly (number | null)[];
  kick: readonly number[];
  snare: readonly number[];
  hat: readonly number[];
}

// MIDI helpers: C4=60, D4=62, E4=64, F4=65, G4=67, A4=69, B4=71, C5=72, D5=74, E5=76, F5=77, G5=79, A5=81
const PATTERNS: Record<Exclude<MusicTrackId, 'none'>, StepPattern> = {
  // 1. Happy Bounce: 32 eighth-note steps (4 bars of 4/4), bright C-major kids dance pop
  happy_bounce: {
    bpm: 124,
    stepsPerBeat: 2,
    leadWave: 'triangle',
    leadGain: 0.42,
    bassGain: 0.32,
    lead: [
      72, null, 76, 79, 81, null, 79, 76,
      74, null, 76, 74, 72, null, 67, null,
      72, 74, 76, 79, 81, null, 84, 81,
      79, null, 76, 74, 72, null, null, null,
    ],
    bass: [
      48, null, 55, null, 48, null, 55, null,
      50, null, 55, null, 48, null, 55, null,
      53, null, 57, null, 48, null, 55, null,
      55, null, 50, null, 48, null, 55, null,
    ],
    kick:  [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    snare: [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 1],
    hat:   [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  },
  // 2. Disco Party: 32 eighth-note steps, groovy octave bass + four-on-the-floor kick
  disco_party: {
    bpm: 128,
    stepsPerBeat: 2,
    leadWave: 'square',
    leadGain: 0.22,
    bassGain: 0.36,
    lead: [
      76, null, 76, 79, null, 81, 79, 76,
      72, null, 74, 76, null, 74, 72, null,
      79, null, 79, 81, null, 84, 81, 79,
      76, 79, 76, 74, 72, null, 69, null,
    ],
    bass: [
      45, 57, 45, 57, 48, 60, 48, 60,
      50, 62, 50, 62, 48, 60, 47, 59,
      45, 57, 45, 57, 53, 65, 53, 65,
      55, 67, 55, 67, 45, 57, 43, 55,
    ],
    kick:  [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
    snare: [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1],
    hat:   [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
  },
  // 3. Cyber Robot: 32 eighth-note steps, D-minor crisp synth arpeggio + punchy electro beat
  cyber_robot: {
    bpm: 132,
    stepsPerBeat: 2,
    leadWave: 'square',
    leadGain: 0.21,
    bassGain: 0.34,
    lead: [
      74, 77, 81, 77, 74, null, 81, null,
      79, 77, 76, 74, 72, null, 74, null,
      74, 81, 86, 81, 84, null, 81, 79,
      77, 76, 74, 72, 74, null, null, null,
    ],
    bass: [
      50, null, 50, 50, 53, null, 50, null,
      48, null, 48, 48, 46, null, 48, null,
      50, null, 50, 50, 55, null, 53, null,
      52, null, 48, null, 50, null, 50, null,
    ],
    kick:  [1, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 1, 0, 1, 0, 1, 0, 0, 0],
    snare: [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0],
    hat:   [1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 1, 1],
  },
  // 4. Waltz Spin: 24 eighth-note steps (4 bars of 3/4 time), music-box G major waltz
  waltz_spin: {
    bpm: 126,
    stepsPerBeat: 2,
    leadWave: 'sine',
    leadGain: 0.45,
    bassGain: 0.24,
    lead: [
      79, null, 83, null, 86, null,
      83, null, 81, null, 79, null,
      76, null, 79, null, 84, null,
      83, null, 81, null, 79, null,
    ],
    bass: [
      55, null, 62, null, 62, null,
      55, null, 62, null, 62, null,
      48, null, 60, null, 60, null,
      50, null, 62, null, 55, null,
    ],
    kick:  [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0],
    snare: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    hat:   [0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 1, 0],
  },
  // 5. March Parade: 32 eighth-note steps, bright F-major parade march with crisp snare rolls
  march_parade: {
    bpm: 116,
    stepsPerBeat: 2,
    leadWave: 'triangle',
    leadGain: 0.44,
    bassGain: 0.32,
    lead: [
      77, null, 77, 79, 81, null, 77, null,
      84, null, 81, null, 79, null, null, null,
      77, null, 79, 81, 82, null, 81, 79,
      77, null, 76, null, 77, null, null, null,
    ],
    bass: [
      53, null, 48, null, 53, null, 48, null,
      53, null, 57, null, 48, null, 55, null,
      53, null, 48, null, 58, null, 53, null,
      48, null, 55, null, 53, null, 48, null,
    ],
    kick:  [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    snare: [0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 0],
    hat:   [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
  },
};

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime?(value: number, endTime: number): unknown;
  cancelScheduledValues(cancelTime: number): unknown;
}

export interface GainNodeLike {
  gain: AudioParamLike;
  connect(dest: unknown): unknown;
  disconnect(): void;
}

export interface ScheduledNodeLike {
  onended: (() => void) | null;
  connect(dest: unknown): unknown;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface OscillatorNodeLike extends ScheduledNodeLike {
  type: OscillatorType;
  frequency: AudioParamLike;
}

export interface BufferSourceNodeLike extends ScheduledNodeLike {
  buffer: unknown;
}

export interface AudioContextLike {
  readonly state: AudioContextState | 'interrupted';
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly destination: unknown;
  resume(): Promise<void>;
  createGain(): GainNodeLike;
  createOscillator(): OscillatorNodeLike;
  createBuffer?(channels: number, length: number, sampleRate: number): {
    getChannelData(channel: number): Float32Array;
  };
  createBufferSource?(): BufferSourceNodeLike;
}

export interface DanceMusicPlayerOptions {
  createContext?: () => AudioContextLike | null;
  masterVolume?: number;
  duckLevel?: number;
  lookaheadSec?: number;
  tickMs?: number;
}

function defaultCreateAudioContext(): AudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

export class DanceMusicPlayer {
  private readonly createContext: () => AudioContextLike | null;
  private readonly masterVolume: number;
  private readonly duckLevel: number;
  private readonly lookaheadSec: number;
  private readonly tickMs: number;

  private ctx: AudioContextLike | null = null;
  private masterGain: GainNodeLike | null = null;
  private duckGain: GainNodeLike | null = null;
  private noiseBuffer: unknown = null;

  private _mode: MusicPlayMode = 'idle';
  private _trackId: MusicTrackId = 'none';
  private isDucked = false;
  private playToken = 0;
  private stepIdx = 0;
  private nextStepTime = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeNodes = new Set<ScheduledNodeLike>();
  private stateListeners = new Set<(mode: MusicPlayMode, trackId: MusicTrackId) => void>();

  constructor(options: DanceMusicPlayerOptions = {}) {
    this.createContext = options.createContext ?? defaultCreateAudioContext;
    this.masterVolume = options.masterVolume ?? 0.38;
    this.duckLevel = options.duckLevel ?? 0.2;
    this.lookaheadSec = options.lookaheadSec ?? 0.12;
    this.tickMs = options.tickMs ?? 25;
  }

  get mode(): MusicPlayMode {
    return this._mode;
  }

  get trackId(): MusicTrackId {
    return this._trackId;
  }

  get isPlaying(): boolean {
    return this._mode !== 'idle';
  }

  get currentToken(): number {
    return this.playToken;
  }

  onStateChange(cb: (mode: MusicPlayMode, trackId: MusicTrackId) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  /**
   * Synchronously begins a new playback session (MUST be called directly inside user click handler
   * to satisfy Android WebView / Chrome autoplay gesture requirements).
   * Returns a monotonic playToken (> 0 when playback armed, 0 when silent/unavailable).
   */
  start(trackId: MusicTrackId, mode: Exclude<MusicPlayMode, 'idle'>): number {
    // Atomically stop any prior session (invalidates prior playToken immediately)
    this.stop();

    if (trackId === 'none' || !VALID_MUSIC_TRACK_IDS.has(trackId)) {
      return 0;
    }

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || !this.duckGain) {
      return 0;
    }

    const myToken = ++this.playToken;
    this._mode = mode;
    this._trackId = trackId;
    this.isDucked = false;
    this.stepIdx = 0;
    this.emitState();

    const beginPlayback = () => {
      if (myToken !== this.playToken || this._mode === 'idle' || this.ctx !== ctx) {
        return;
      }
      if (!this.masterGain || !this.duckGain) return;
      const now = ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setValueAtTime(0, now);
      this.masterGain.gain.linearRampToValueAtTime(this.masterVolume, now + 0.04);

      this.duckGain.gain.cancelScheduledValues(now);
      this.duckGain.gain.setValueAtTime(this.isDucked ? this.duckLevel : 1.0, now);

      this.nextStepTime = now + 0.03;
      this.scheduleAhead(myToken);
      this.tickTimer = setInterval(() => this.scheduleAhead(myToken), this.tickMs);
    };

    if (ctx.state === 'running') {
      beginPlayback();
    } else {
      try {
        const res = ctx.resume();
        if (res && typeof res.then === 'function') {
          void res
            .then(() => {
              // Guard against zombie playback if stop() fired before resume() resolved!
              if (myToken !== this.playToken || this._mode === 'idle') return;
              beginPlayback();
            })
            .catch(() => {
              if (myToken === this.playToken) {
                this.stop();
              }
            });
        } else {
          beginPlayback();
        }
      } catch {
        this.stop();
        return 0;
      }
    }

    return myToken;
  }

  /**
   * Smoothly lowers/restores BGM volume while R1 speaks (isolated on duckGain, separate from masterGain).
   * Stale tokens or idle sessions are strictly ignored.
   */
  setDucked(ducked: boolean, expectedToken?: number): void {
    if (this._mode === 'idle' || !this.ctx || !this.duckGain) return;
    if (expectedToken !== undefined && expectedToken !== this.playToken) return;
    this.isDucked = ducked;
    const now = this.ctx.currentTime;
    const current = Number.isFinite(this.duckGain.gain.value) ? this.duckGain.gain.value : 1.0;
    const target = ducked ? this.duckLevel : 1.0;
    this.duckGain.gain.cancelScheduledValues(now);
    this.duckGain.gain.setValueAtTime(current, now);
    this.duckGain.gain.linearRampToValueAtTime(target, now + 0.08);
  }

  /**
   * Immediately stops scheduling, silences masterGain, and stops/disconnects all active audio nodes.
   * Idempotent and safe to call at any time (including background/estop/disconnect).
   */
  stop(): void {
    const wasPlaying = this._mode !== 'idle';
    this.playToken++;
    this._mode = 'idle';
    this._trackId = 'none';
    this.isDucked = false;

    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }

    if (this.ctx && this.masterGain && this.duckGain) {
      try {
        const now = this.ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(0, now);
        this.duckGain.gain.cancelScheduledValues(now);
        this.duckGain.gain.setValueAtTime(1.0, now);
      } catch {
        // ignore audio param errors on closed/interrupted context
      }
    }

    for (const node of Array.from(this.activeNodes)) {
      node.onended = null;
      try {
        node.stop(0);
      } catch {
        // node may already have stopped
      }
      try {
        node.disconnect();
      } catch {
        // ignore disconnect errors
      }
    }
    this.activeNodes.clear();

    if (wasPlaying) {
      this.emitState();
    }
  }

  private ensureContext(): AudioContextLike | null {
    if (this.ctx && this.ctx.state !== 'closed') {
      return this.ctx;
    }
    const created = this.createContext();
    if (!created) return null;

    try {
      const master = created.createGain();
      const duck = created.createGain();
      master.gain.value = 0;
      duck.gain.value = 1.0;
      duck.connect(master);
      master.connect(created.destination);

      this.ctx = created;
      this.masterGain = master;
      this.duckGain = duck;
      this.noiseBuffer = this.buildNoiseBuffer(created);
      return created;
    } catch {
      this.ctx = null;
      this.masterGain = null;
      this.duckGain = null;
      return null;
    }
  }

  private buildNoiseBuffer(ctx: AudioContextLike): unknown {
    if (!ctx.createBuffer) return null;
    try {
      const length = Math.max(1, Math.floor(ctx.sampleRate * 0.06));
      const buf = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buf.getChannelData(0);
      // Deterministic lightweight pseudo-random noise (no crypto overhead)
      let seed = 0x1337beef;
      for (let i = 0; i < length; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        data[i] = (seed / 0xffffffff) * 2 - 1;
      }
      return buf;
    } catch {
      return null;
    }
  }

  private scheduleAhead(myToken: number): void {
    if (myToken !== this.playToken || this._mode === 'idle' || !this.ctx || !this.duckGain) {
      return;
    }
    if (this.ctx.state !== 'running') {
      return;
    }
    const trackKey = this._trackId;
    if (trackKey === 'none') return;
    const pat = PATTERNS[trackKey];
    const stepDur = 60 / pat.bpm / pat.stepsPerBeat;
    const now = this.ctx.currentTime;

    // Clamp large clock jumps (e.g. after WebView hiccup) so stacked notes never burst!
    if (now - this.nextStepTime > 0.25) {
      this.nextStepTime = now + 0.02;
    }

    let scheduled = 0;
    while (this.nextStepTime < now + this.lookaheadSec && scheduled < 8) {
      this.scheduleStep(pat, this.stepIdx, this.nextStepTime, stepDur);
      this.stepIdx = (this.stepIdx + 1) % pat.lead.length;
      this.nextStepTime += stepDur;
      scheduled++;
    }
  }

  private scheduleStep(pat: StepPattern, idx: number, when: number, stepDur: number): void {
    const ctx = this.ctx;
    const out = this.duckGain;
    if (!ctx || !out) return;

    const leadMidi = pat.lead[idx];
    if (leadMidi !== null && leadMidi !== undefined) {
      this.playTone(ctx, out, pat.leadWave, midiToHz(leadMidi), when, stepDur * 0.82, pat.leadGain);
    }

    const bassMidi = pat.bass[idx];
    if (bassMidi !== null && bassMidi !== undefined) {
      this.playTone(ctx, out, 'triangle', midiToHz(bassMidi), when, stepDur * 0.78, pat.bassGain);
    }

    if (pat.kick[idx]) {
      this.playKick(ctx, out, when);
    }
    if (pat.snare[idx]) {
      this.playSnare(ctx, out, when);
    }
    if (pat.hat[idx]) {
      this.playHat(ctx, out, when);
    }
  }

  private trackNode(node: ScheduledNodeLike): void {
    this.activeNodes.add(node);
    node.onended = () => {
      this.activeNodes.delete(node);
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    };
  }

  private playTone(
    ctx: AudioContextLike,
    out: GainNodeLike,
    wave: OscillatorType,
    freq: number,
    when: number,
    dur: number,
    peak: number
  ): void {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = wave;
    osc.frequency.setValueAtTime(freq, when);

    env.gain.setValueAtTime(0.0001, when);
    env.gain.linearRampToValueAtTime(peak, when + 0.014);
    env.gain.linearRampToValueAtTime(peak * 0.65, when + Math.max(0.03, dur * 0.6));
    env.gain.linearRampToValueAtTime(0.0001, when + dur);

    osc.connect(env);
    env.connect(out);
    this.trackNode(osc);
    osc.start(when);
    osc.stop(when + dur + 0.015);
  }

  private playKick(ctx: AudioContextLike, out: GainNodeLike, when: number): void {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(145, when);
    if (osc.frequency.exponentialRampToValueAtTime) {
      osc.frequency.exponentialRampToValueAtTime(46, when + 0.085);
    } else {
      osc.frequency.linearRampToValueAtTime(46, when + 0.085);
    }
    env.gain.setValueAtTime(0.45, when);
    env.gain.linearRampToValueAtTime(0.0001, when + 0.1);

    osc.connect(env);
    env.connect(out);
    this.trackNode(osc);
    osc.start(when);
    osc.stop(when + 0.11);
  }

  private playSnare(ctx: AudioContextLike, out: GainNodeLike, when: number): void {
    if (this.noiseBuffer && ctx.createBufferSource) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.18, when);
      env.gain.linearRampToValueAtTime(0.0001, when + 0.055);
      src.connect(env);
      env.connect(out);
      this.trackNode(src);
      src.start(when);
      src.stop(when + 0.06);
    } else {
      this.playTone(ctx, out, 'triangle', 210, when, 0.045, 0.18);
    }
  }

  private playHat(ctx: AudioContextLike, out: GainNodeLike, when: number): void {
    if (this.noiseBuffer && ctx.createBufferSource) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.055, when);
      env.gain.linearRampToValueAtTime(0.0001, when + 0.024);
      src.connect(env);
      env.connect(out);
      this.trackNode(src);
      src.start(when);
      src.stop(when + 0.028);
    }
  }

  private emitState(): void {
    for (const cb of this.stateListeners) {
      cb(this._mode, this._trackId);
    }
  }
}
