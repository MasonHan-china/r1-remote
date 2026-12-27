import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DanceMusicPlayer,
  MUSIC_TRACKS,
  type AudioContextLike,
  type AudioParamLike,
  type BufferSourceNodeLike,
  type GainNodeLike,
  type OscillatorNodeLike,
} from '../src/audio/danceMusic';

function createFakeAudioParam(initial = 0): AudioParamLike & {
  ramps: Array<{ target: number; endTime: number }>;
  sets: Array<{ value: number; startTime: number }>;
} {
  const ramps: Array<{ target: number; endTime: number }> = [];
  const sets: Array<{ value: number; startTime: number }> = [];
  const param = {
    value: initial,
    ramps,
    sets,
    setValueAtTime(v: number, t: number) {
      param.value = v;
      sets.push({ value: v, startTime: t });
    },
    linearRampToValueAtTime(v: number, t: number) {
      param.value = v;
      ramps.push({ target: v, endTime: t });
    },
    exponentialRampToValueAtTime(v: number, t: number) {
      param.value = v;
      ramps.push({ target: v, endTime: t });
    },
    cancelScheduledValues() {},
  };
  return param;
}

function createFakeAudioContext(opts?: {
  initialState?: AudioContextState;
  holdResume?: () => Promise<void>;
  rejectResume?: boolean;
}) {
  let state: AudioContextState = opts?.initialState ?? 'running';
  let currentTime = 0;
  let resumeCalls = 0;
  const gains: Array<GainNodeLike & { gain: ReturnType<typeof createFakeAudioParam> }> = [];
  const startedNodes: Array<{ stopped: boolean; disconnected: boolean; when?: number }> = [];

  const ctx: AudioContextLike = {
    get state() {
      return state;
    },
    get currentTime() {
      return currentTime;
    },
    sampleRate: 44100,
    destination: {},
    async resume() {
      resumeCalls++;
      if (opts?.holdResume) {
        await opts.holdResume();
      }
      if (opts?.rejectResume) {
        throw new Error('autoplay blocked');
      }
      state = 'running';
    },
    createGain() {
      const g = {
        gain: createFakeAudioParam(1),
        connect: () => {},
        disconnect: () => {},
      };
      gains.push(g);
      return g;
    },
    createOscillator(): OscillatorNodeLike {
      const rec = { stopped: false, disconnected: false, when: undefined as number | undefined };
      startedNodes.push(rec);
      const node: OscillatorNodeLike = {
        type: 'sine',
        frequency: createFakeAudioParam(440),
        onended: null,
        connect: () => {},
        disconnect() {
          rec.disconnected = true;
        },
        start(when?: number) {
          rec.when = when;
        },
        stop() {
          rec.stopped = true;
        },
      };
      return node;
    },
    createBuffer(_ch, len) {
      const arr = new Float32Array(len);
      return { getChannelData: () => arr };
    },
    createBufferSource(): BufferSourceNodeLike {
      const rec = { stopped: false, disconnected: false, when: undefined as number | undefined };
      startedNodes.push(rec);
      return {
        buffer: null,
        onended: null,
        connect: () => {},
        disconnect() {
          rec.disconnected = true;
        },
        start(when?: number) {
          rec.when = when;
        },
        stop() {
          rec.stopped = true;
        },
      };
    },
  };

  return {
    ctx,
    gains,
    startedNodes,
    getResumeCalls: () => resumeCalls,
    setTime: (t: number) => {
      currentTime = t;
    },
    setState: (s: AudioContextState) => {
      state = s;
    },
  };
}

describe('DanceMusicPlayer (Offline Web Audio Synthesizer)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses a single AudioContext across sessions, rebuilds ONLY when closed on the SAME player, plays all 5 tracks, and cleans up active nodes', () => {
    let createdCount = 0;
    const fake1 = createFakeAudioContext();
    const fake2 = createFakeAudioContext();
    const player = new DanceMusicPlayer({
      createContext: () => {
        createdCount++;
        return createdCount === 1 ? fake1.ctx : fake2.ctx;
      },
    });

    expect(player.start('none', 'preview')).toBe(0);
    expect(player.isPlaying).toBe(false);

    for (const track of MUSIC_TRACKS) {
      if (track.id === 'none') continue;
      const beforeNodes = fake1.startedNodes.length;
      const token = player.start(track.id, 'preview');
      expect(token).toBeGreaterThan(0);
      expect(player.mode).toBe('preview');
      expect(player.trackId).toBe(track.id);
      expect(fake1.startedNodes.length).toBeGreaterThan(beforeNodes);

      player.stop();
      expect(player.mode).toBe('idle');
      expect(fake1.startedNodes.every((n) => n.stopped && n.disconnected)).toBe(true);
    }

    // Singleton AudioContext reused across all 5 start/stop sessions!
    expect(createdCount).toBe(1);

    // Rebuilt on the SAME player instance ONLY when previous context became 'closed'
    fake1.setState('closed');
    expect(player.start('happy_bounce', 'program')).toBeGreaterThan(0);
    expect(createdCount).toBe(2);
    expect(fake2.startedNodes.length).toBeGreaterThan(0);
    player.stop();
  });

  it('prevents zombie playback when stop() fires before async AudioContext.resume() resolves', async () => {
    let releaseResume!: () => void;
    const fake = createFakeAudioContext({
      initialState: 'suspended',
      holdResume: () => new Promise<void>((res) => { releaseResume = res; }),
    });
    const player = new DanceMusicPlayer({ createContext: () => fake.ctx });

    const token = player.start('disco_party', 'preview');
    expect(token).toBeGreaterThan(0);
    expect(fake.getResumeCalls()).toBe(1);
    expect(fake.startedNodes.length).toBe(0);

    // User locks screen / hits stop BEFORE resume() resolves
    player.stop();
    expect(player.mode).toBe('idle');

    // Now async resume resolves -> MUST NOT start oscillators or raise masterGain!
    releaseResume();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);

    expect(player.mode).toBe('idle');
    expect(fake.startedNodes.length).toBe(0);
    expect(fake.gains[0].gain.value).toBe(0); // masterGain stays 0
  });

  it('isolates speak ducking on duckGain and rejects stale tokens from raising gain', () => {
    const fake = createFakeAudioContext();
    const player = new DanceMusicPlayer({
      createContext: () => fake.ctx,
      masterVolume: 0.4,
      duckLevel: 0.2,
    });

    const token1 = player.start('happy_bounce', 'program');
    const masterGain = fake.gains[0];
    const duckGain = fake.gains[1];
    expect(masterGain.gain.value).toBeCloseTo(0.4);
    expect(duckGain.gain.value).toBeCloseTo(1.0);

    // Speak starts -> duckGain drops to 0.2 while masterGain remains 0.4
    player.setDucked(true, token1);
    expect(duckGain.gain.value).toBeCloseTo(0.2);
    expect(masterGain.gain.value).toBeCloseTo(0.4);

    // Speak finishes -> duckGain returns to 1.0
    player.setDucked(false, token1);
    expect(duckGain.gain.value).toBeCloseTo(1.0);

    // Stop and start new session; stale token1 MUST NOT alter new session's duckGain
    const token2 = player.start('waltz_spin', 'program');
    player.setDucked(true, token2);
    expect(duckGain.gain.value).toBeCloseTo(0.2);
    player.setDucked(false, token1); // stale!
    expect(duckGain.gain.value).toBeCloseTo(0.2);

    // Stop silences masterGain and ignores further duck calls
    player.stop();
    expect(masterGain.gain.value).toBe(0);
    player.setDucked(false, token2);
    expect(masterGain.gain.value).toBe(0);
  });

  it('preserves setDucked(true) applied while suspended AudioContext.resume() is still pending', async () => {
    let releaseResume!: () => void;
    const fake = createFakeAudioContext({
      initialState: 'suspended',
      holdResume: () => new Promise<void>((res) => { releaseResume = res; }),
    });
    const player = new DanceMusicPlayer({
      createContext: () => fake.ctx,
      masterVolume: 0.4,
      duckLevel: 0.2,
    });

    const token = player.start('happy_bounce', 'program');
    // Opening speak step calls setDucked(true) BEFORE resume() finishes!
    player.setDucked(true, token);
    releaseResume();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30);

    const duckGain = fake.gains[1];
    expect(duckGain.gain.value).toBeCloseTo(0.2);
    player.setDucked(false, token);
    expect(duckGain.gain.value).toBeCloseTo(1.0);
    player.stop();
  });

  it('clamps large currentTime jumps without bursting stacked notes and degrades gracefully without Web Audio', async () => {
    const fake = createFakeAudioContext();
    const player = new DanceMusicPlayer({ createContext: () => fake.ctx });
    player.start('cyber_robot', 'program');
    const initialNodes = fake.startedNodes.length;

    // Simulate WebView stall jumping currentTime forward by 15 seconds
    fake.setTime(15.0);
    await vi.advanceTimersByTimeAsync(30);
    const delta = fake.startedNodes.length - initialNodes;
    expect(delta).toBeLessThan(30); // clamped, not 15s worth of hundreds of notes!
    player.stop();

    // Unavailable AudioContext degrades silently without throwing
    const noAudio = new DanceMusicPlayer({ createContext: () => null });
    expect(noAudio.start('happy_bounce', 'program')).toBe(0);
    expect(noAudio.isPlaying).toBe(false);

    // Rejected resume() returns cleanly to idle
    const blockedFake = createFakeAudioContext({ initialState: 'suspended', rejectResume: true });
    const blockedPlayer = new DanceMusicPlayer({ createContext: () => blockedFake.ctx });
    blockedPlayer.start('happy_bounce', 'preview');
    await Promise.resolve();
    await Promise.resolve();
    expect(blockedPlayer.mode).toBe('idle');
  });
});
