import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AiVoiceChatController,
  type AiHardwareBridge,
} from '../src/ai/chatController';
import {
  streamChatCompletion,
  testAiConnection,
  transcribeAudio,
} from '../src/ai/client';
import {
  AI_PERSONAS,
  AI_PROVIDER_PRESETS,
  canUseVoiceAsr,
  clearAiByokConfig,
  createDefaultAiConfig,
  isAiConfigReady,
  loadAiByokConfig,
  loadAiPersonaId,
  redactSecret,
  sanitizeAiConfig,
  saveAiByokConfig,
  saveAiPersonaId,
  validateAiBaseUrl,
} from '../src/ai/config';
import {
  convertAudioBlobToWav,
  encodePcmToWav,
  inferAudioFormat,
  VoiceRecorder,
  type MediaRecorderLike,
  type MediaStreamLike,
} from '../src/ai/micRecorder';
import {
  extractMoodAndStripTags,
  StreamingReplyParser,
} from '../src/ai/streamParser';
import { SAFE_TTS_SEGMENT_BYTES, utf8ByteLength } from '../src/protocol/blufi';

function makeSseResponse(chunks: string[], delayMs = 0): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const ch of chunks) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.enqueue(encoder.encode(ch));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

describe('AI BYOK config, redaction, and presets', () => {
  it('provides 5 zero-secret presets and 5 child-friendly personas with wiggle default OFF', () => {
    expect(AI_PROVIDER_PRESETS.map((p) => p.id)).toEqual([
      'dashscope',
      'siliconflow',
      'zhipu',
      'deepseek',
      'custom',
    ]);
    expect(AI_PERSONAS.length).toBe(5);
    const cfg = createDefaultAiConfig('dashscope');
    expect(cfg.apiKey).toBe('');
    expect(cfg.model).toBe('qwen3.8-flash');
    expect(cfg.asrModel).toBe('qwen3-asr-flash');
    expect(cfg.wiggleOnSpeak).toBe(false);
    expect(isAiConfigReady(cfg)).toBe(false);

    const readyDash = { ...cfg, apiKey: 'test-token-123456' };
    expect(isAiConfigReady(readyDash)).toBe(true);
    expect(canUseVoiceAsr(readyDash)).toBe(true);

    const readyDeepSeek = { ...createDefaultAiConfig('deepseek'), apiKey: 'test-token-123456' };
    expect(readyDeepSeek.model).toBe('deepseek-flash');
    expect(isAiConfigReady(readyDeepSeek)).toBe(true);
    expect(canUseVoiceAsr(readyDeepSeek)).toBe(false);
  });

  it('validates Base URL strictly and redacts API keys & bearer tokens from errors', () => {
    expect(validateAiBaseUrl('https://api.siliconflow.cn/v1/').ok).toBe(true);
    expect(validateAiBaseUrl('http://localhost:11434/v1').ok).toBe(true);
    expect(validateAiBaseUrl('http://127.0.0.1:8000/v1').ok).toBe(true);
    expect(validateAiBaseUrl('http://example.com/v1').ok).toBe(false);
    expect(validateAiBaseUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateAiBaseUrl('https://user:pass@example.com/v1').ok).toBe(false);

    const fakeKey = 'sk-mocksecret9876543210';
    const raw = `Auth failed for Bearer ${fakeKey} with key=${fakeKey} and ${fakeKey}`;
    const safe = redactSecret(raw, fakeKey);
    expect(safe).not.toContain(fakeKey);
    expect(safe).not.toContain('mocksecret');
    expect(safe).toContain('[REDACTED]');

    // sanitizeAiConfig defaults wiggleOnSpeak to false unless strictly true
    expect(sanitizeAiConfig({ wiggleOnSpeak: 'yes' }).wiggleOnSpeak).toBe(false);
    expect(sanitizeAiConfig({ wiggleOnSpeak: true }).wiggleOnSpeak).toBe(true);
  });

  it('persists BYOK config and persona in localStorage and degrades cleanly on corrupted JSON', () => {
    const origStorage = (globalThis as { localStorage?: unknown }).localStorage;
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    };
    try {
      // Empty storage defaults
      expect(loadAiByokConfig().provider).toBe('dashscope');
      expect(loadAiByokConfig().apiKey).toBe('');
      expect(loadAiPersonaId()).toBe('encyclopedia');

      // Round-trip save & load
      const custom = {
        ...createDefaultAiConfig('siliconflow'),
        apiKey: 'sk-local-persist-1234',
        wiggleOnSpeak: true,
      };
      expect(saveAiByokConfig(custom)).toBe(true);
      expect(loadAiByokConfig()).toEqual(custom);
      expect(saveAiPersonaId('storyteller')).toBe(true);
      expect(loadAiPersonaId()).toBe('storyteller');

      // Corrupted JSON falls back cleanly without throwing
      localStorage.setItem('r1_ai_byok_v1', '{broken-json');
      expect(loadAiByokConfig()).toEqual(createDefaultAiConfig('dashscope'));
      localStorage.setItem('r1_ai_persona_v1', '{broken');
      expect(loadAiPersonaId()).toBe('encyclopedia');
      localStorage.setItem('r1_ai_persona_v1', JSON.stringify('nonexistent_persona'));
      expect(loadAiPersonaId()).toBe('encyclopedia');

      // Clear removes stored key
      saveAiByokConfig(custom);
      clearAiByokConfig();
      expect(loadAiByokConfig().apiKey).toBe('');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = origStorage;
    }
  });
});

describe('StreamingReplyParser mood stripping and first-sentence fast flush', () => {
  it('strips [mood:...] tags even when split across arbitrary SSE chunks and never leaks tags to display or TTS', () => {
    const parser = new StreamingReplyParser({ voice: 'longqiang_v2' });
    const emitted: string[] = [];

    const r1 = parser.push('[mo');
    expect(r1.displayText).toBe('');
    expect(r1.emittedSentences).toEqual([]);

    const r2 = parser.push('od:hap');
    expect(r2.displayText).toBe('');

    const r3 = parser.push('py]**太阳**其实是一颗巨大的恒星！');
    expect(r3.mood).toBe('happy');
    expect(r3.newMoodDetected).toBe(true);
    expect(r3.displayText).toBe('太阳其实是一颗巨大的恒星！');
    expect(r3.emittedSentences).toEqual(['太阳其实是一颗巨大的恒星！']);
    emitted.push(...r3.emittedSentences);

    const r4 = parser.push('它的表面温度大约有 5500 摄氏度。');
    expect(r4.emittedSentences).toEqual(['它的表面温度大约有 5500 摄氏度。']);
    emitted.push(...r4.emittedSentences);

    const r5 = parser.flush();
    expect(r5.emittedSentences).toEqual([]);
    for (const s of emitted) {
      expect(s).not.toContain('mood');
      expect(s).not.toContain('**');
      expect(utf8ByteLength(s)).toBeLessThanOrEqual(SAFE_TTS_SEGMENT_BYTES);
    }
  });

  it('keeps decimal numbers intact and caps long unpunctuated clauses under 240B UTF-8', () => {
    const parser = new StreamingReplyParser({ voice: 'longshu_v2' });
    const out: string[] = [];
    out.push(...parser.push('[mood:star]圆周率大约是 3.14 哦！').emittedSentences);
    expect(out).toEqual(['圆周率大约是 3.14 哦！']);

    const longText = '小朋友快来听故事，'.repeat(20);
    out.push(...parser.push(longText).emittedSentences);
    out.push(...parser.flush().emittedSentences);
    expect(out.length).toBeGreaterThanOrEqual(2);
    for (const seg of out) {
      expect(utf8ByteLength(seg)).toBeLessThanOrEqual(SAFE_TTS_SEGMENT_BYTES);
    }

    const parsed = extractMoodAndStripTags('[mood:love] 你好 **世界**');
    expect(parsed).toEqual({ mood: 'heart', cleanText: '你好 世界' });
  });

  it('strips whitespace-tolerant [mood: happy], preserves mid-line hyphens across chunks, and keeps trailing partial word on unpunctuated split', () => {
    // 1. Whitespace inside [mood: ...] across arbitrary chunks
    const p1 = new StreamingReplyParser({ voice: 'longqiang_v2' });
    expect(p1.push('[ mood ').displayText).toBe('');
    expect(p1.push(': happy ]你好呀！').mood).toBe('happy');
    expect(p1.displayText).toBe('你好呀！');
    expect(p1.displayText).not.toContain('mood');

    // Truncated [mood: hap at EOF is dropped cleanly
    const pTrunc = new StreamingReplyParser({ voice: 'longqiang_v2' });
    pTrunc.push('欢迎你！[mood: hap');
    const truncFlushed = pTrunc.flush();
    expect(truncFlushed.displayText).toBe('欢迎你！');

    // 2. Mid-line hyphen at chunk boundary MUST NOT be stripped as markdown list bullet,
    //    while real line-start bullets and headings ARE stripped.
    const p2 = new StreamingReplyParser({ voice: 'longqiang_v2' });
    p2.push('算式 3 ');
    p2.push('- 2 = 1！\n- 第一条\n');
    p2.push('### 第二条');
    p2.flush();
    expect(p2.displayText).toBe('算式 3 - 2 = 1！\n第一条\n第二条');

    // 3. Unpunctuated long text > maxSegmentBytes emits only full segments and holds trailing partial word
    const p3 = new StreamingReplyParser({ voice: 'longqiang_v2', maxSegmentBytes: 60 });
    const emitted: string[] = [];
    // 60 bytes + partial word "dino" -> total 65B > 60B so first full segment emits, "dino" stays pending
    const rA = p3.push('alpha bravo charlie delta echo foxtrot golf hotel india 1234 dino');
    emitted.push(...rA.emittedSentences);
    expect(emitted.length).toBe(1);
    expect(emitted[0]).not.toContain('dino');
    // Next chunk completes "dinosaur" + punctuation
    const rB = p3.push('saur is huge!');
    emitted.push(...rB.emittedSentences);
    emitted.push(...p3.flush().emittedSentences);
    expect(emitted[1]).toBe('dinosaur is huge!');
    for (const seg of emitted) {
      expect(utf8ByteLength(seg)).toBeLessThanOrEqual(60);
    }
  });
});

describe('VoiceRecorder 30s hard cap and guaranteed track release', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto-stops at 30s and stops all MediaStreamTracks on stop, cancel, and error', async () => {
    const trackStop = vi.fn();
    const fakeStream: MediaStreamLike = {
      getTracks: () => [{ stop: trackStop }],
    };

    let lastRec: MediaRecorderLike | null = null;
    class FakeMediaRecorder implements MediaRecorderLike {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      constructor(_s: MediaStreamLike) {
        lastRec = this;
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }

    let autoResult: unknown = null;
    const rec = new VoiceRecorder({
      getUserMedia: async () => fakeStream,
      MediaRecorderCtor: FakeMediaRecorder,
      maxDurationMs: 30_000,
      minDurationMs: 300,
      now: () => Date.now(),
    });

    await rec.start({
      onAutoStop: (res) => {
        autoResult = res;
      },
    });
    expect(rec.isRecording).toBe(true);
    expect(lastRec).not.toBeNull();

    await vi.advanceTimersByTimeAsync(30_100);
    expect(rec.isRecording).toBe(false);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(autoResult).toMatchObject({ autoStopped: true });

    // Cancel BEFORE getUserMedia resolves MUST immediately stop the late-arriving track!
    let resolveGuc!: (s: MediaStreamLike) => void;
    const lateTrackStop = vi.fn();
    const rec2 = new VoiceRecorder({
      getUserMedia: () =>
        new Promise<MediaStreamLike>((res) => {
          resolveGuc = res;
        }),
      MediaRecorderCtor: FakeMediaRecorder,
    });
    const startP = rec2.start();
    rec2.cancel();
    resolveGuc({ getTracks: () => [{ stop: lateTrackStop }] });
    await startP;
    expect(lateTrackStop).toHaveBeenCalledTimes(1);
    expect(rec2.isRecording).toBe(false);

    // WAV encoder produces valid RIFF/WAVE header
    const wav = encodePcmToWav(new Float32Array([0, 0.5, -0.5, 0]), 16000);
    expect(wav.type).toBe('audio/wav');
    expect(wav.size).toBe(44 + 8);
  });

  it('handles normal stop, <350ms discard, permission-pending stop, rec.onerror, rec.stop throw, hung onstop timeout, and NotAllowedError', async () => {
    const makeStream = () => {
      const stopSpy = vi.fn();
      return { stream: { getTracks: () => [{ stop: stopSpy }] } as MediaStreamLike, stopSpy };
    };

    // 1. Normal stop >= 350ms returns blob and releases track
    let currentTime = 1000;
    const s1 = makeStream();
    class NormalRec implements MediaRecorderLike {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob([new Uint8Array([9, 8, 7])], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }
    const rNormal = new VoiceRecorder({
      getUserMedia: async () => s1.stream,
      MediaRecorderCtor: NormalRec,
      minDurationMs: 350,
      now: () => currentTime,
    });
    await rNormal.start();
    currentTime += 600;
    const resOk = await rNormal.stop();
    expect(resOk).not.toBeNull();
    expect(resOk?.autoStopped).toBe(false);
    expect(resOk?.durationMs).toBe(600);
    expect(rNormal.lastStopReason).toBe('ok');
    expect(s1.stopSpy).toHaveBeenCalledTimes(1);

    // 2. Recording < 350ms returns null with lastStopReason === 'too_short'
    const s2 = makeStream();
    const rShort = new VoiceRecorder({
      getUserMedia: async () => s2.stream,
      MediaRecorderCtor: NormalRec,
      minDurationMs: 350,
      now: () => currentTime,
    });
    await rShort.start();
    currentTime += 120;
    const resShort = await rShort.stop();
    expect(resShort).toBeNull();
    expect(rShort.lastStopReason).toBe('too_short');
    expect(s2.stopSpy).toHaveBeenCalledTimes(1);

    // 3. Releasing while getUserMedia permission prompt is still pending marks 'not_started' & stops late track
    let resolvePerm!: (s: MediaStreamLike) => void;
    const sPerm = makeStream();
    const rPerm = new VoiceRecorder({
      getUserMedia: () => new Promise<MediaStreamLike>((res) => (resolvePerm = res)),
      MediaRecorderCtor: NormalRec,
    });
    const permStartP = rPerm.start();
    const permStopRes = await rPerm.stop();
    expect(permStopRes).toBeNull();
    expect(rPerm.lastStopReason).toBe('not_started');
    resolvePerm(sPerm.stream);
    await permStartP;
    expect(sPerm.stopSpy).toHaveBeenCalledTimes(1);

    // 4. rec.onerror releases mic track and settles pending stop()
    const sErr = makeStream();
    let errRecInstance!: MediaRecorderLike;
    class ErrorRec implements MediaRecorderLike {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      constructor() {
        errRecInstance = this;
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.onerror?.({ error: new Error('encoder crash') });
      }
    }
    const rErr = new VoiceRecorder({
      getUserMedia: async () => sErr.stream,
      MediaRecorderCtor: ErrorRec,
    });
    await rErr.start();
    expect(errRecInstance.state).toBe('recording');
    expect(await rErr.stop()).toBeNull();
    expect(rErr.lastStopReason).toBe('error');
    expect(sErr.stopSpy).toHaveBeenCalledTimes(1);

    // 5. rec.stop() throwing InvalidStateError never hangs stop() and releases mic tracks immediately
    const sThrow = makeStream();
    class ThrowStopRec implements MediaRecorderLike {
      state = 'recording';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        throw new DOMException('InvalidStateError', 'InvalidStateError');
      }
    }
    const rThrow = new VoiceRecorder({
      getUserMedia: async () => sThrow.stream,
      MediaRecorderCtor: ThrowStopRec,
    });
    await rThrow.start();
    expect(await rThrow.stop()).toBeNull();
    expect(rThrow.lastStopReason).toBe('error');
    expect(rThrow.isRecording).toBe(false);
    expect(sThrow.stopSpy).toHaveBeenCalledTimes(1);

    // 6. Hung MediaRecorder whose onstop never fires settles via stopTimeoutMs and releases tracks
    const sHung = makeStream();
    class HungStopRec implements MediaRecorderLike {
      state = 'recording';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        // Never invokes onstop
      }
    }
    const rHung = new VoiceRecorder({
      getUserMedia: async () => sHung.stream,
      MediaRecorderCtor: HungStopRec,
      stopTimeoutMs: 500,
    });
    await rHung.start();
    const hungStopP = rHung.stop();
    await vi.advanceTimersByTimeAsync(550);
    expect(await hungStopP).toBeNull();
    expect(rHung.lastStopReason).toBe('timeout');
    expect(rHung.isRecording).toBe(false);
    expect(sHung.stopSpy).toHaveBeenCalledTimes(1);

    // 7. NotAllowedError yields clear Chinese permission error
    const rDenied = new VoiceRecorder({
      getUserMedia: async () => {
        throw new DOMException('Permission denied', 'NotAllowedError');
      },
      MediaRecorderCtor: NormalRec,
    });
    await expect(rDenied.start()).rejects.toThrow(/未获得麦克风权限/);
    expect(rDenied.isRecording).toBe(false);
  });

  it('guards async onstop races: rapid restart before old onstop, 29.95s release before maxTimer, and 30s auto-stop hung onstop', async () => {
    // 1. Rapid restart while previous async onstop is still pending MUST NOT wipe new session state or leak new tracks
    let currentTime = 1_000;
    const stream1Stop = vi.fn();
    const stream2Stop = vi.fn();
    let getUserMediaCall = 0;
    let resolveSecondGuc!: (s: MediaStreamLike) => void;
    const createdRecorders: AsyncOnstopRec[] = [];

    class AsyncOnstopRec implements MediaRecorderLike {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      constructor() {
        createdRecorders.push(this);
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        // Async onstop: fired manually later (simulates real browser / Android WebView)
      }
      fireAsyncStop(payload: number[] = [1, 2, 3, 4]) {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(payload)], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }

    const recRace = new VoiceRecorder({
      getUserMedia: () => {
        getUserMediaCall++;
        if (getUserMediaCall === 1) {
          return Promise.resolve({ getTracks: () => [{ stop: stream1Stop }] });
        }
        return new Promise<MediaStreamLike>((res) => {
          resolveSecondGuc = res;
        });
      },
      MediaRecorderCtor: AsyncOnstopRec,
      maxDurationMs: 30_000,
      minDurationMs: 350,
      stopTimeoutMs: 500,
      now: () => currentTime,
    });

    await recRace.start();
    currentTime += 800;
    const firstStopP = recRace.stop(); // Waiting on async onstop!
    // Immediately re-press hold-to-talk BEFORE first async onstop fires
    const secondStartP = recRace.start();
    // Old stop() resolves (cancelled) and runs its finally block in microtasks
    expect(await firstStopP).toBeNull();
    // Session 2 MUST still be recording while awaiting getUserMedia
    expect(recRace.isRecording).toBe(true);
    expect(stream1Stop).toHaveBeenCalledTimes(1);

    // Late onstop from session 1 fires -> must be ignored
    createdRecorders[0].fireAsyncStop();
    expect(recRace.isRecording).toBe(true);

    // Now session 2 getUserMedia resolves and starts recording normally
    resolveSecondGuc({ getTracks: () => [{ stop: stream2Stop }] });
    await secondStartP;
    expect(recRace.isRecording).toBe(true);
    expect(createdRecorders.length).toBe(2);
    expect(createdRecorders[1].state).toBe('recording');

    // Stopping session 2 MUST stop recorder 2, return valid blob, and release stream 2 track (no mic leak!)
    currentTime += 700;
    const secondStopP = recRace.stop();
    expect(createdRecorders[1].state).toBe('inactive');
    createdRecorders[1].fireAsyncStop([5, 6, 7, 8]);
    const secondRes = await secondStopP;
    expect(secondRes).not.toBeNull();
    expect(secondRes?.durationMs).toBe(700);
    expect(recRace.isRecording).toBe(false);
    expect(stream2Stop).toHaveBeenCalledTimes(1);

    // 2. Releasing at 29.95s with async onstop arriving at 30.05s MUST NOT be clobbered by maxTimer
    const sBoundaryStop = vi.fn();
    let boundaryRec!: AsyncOnstopRec;
    class BoundaryAsyncRec extends AsyncOnstopRec {
      constructor() {
        super();
        boundaryRec = this;
      }
    }
    const onAutoStopSpy = vi.fn();
    const recBoundary = new VoiceRecorder({
      getUserMedia: async () => ({ getTracks: () => [{ stop: sBoundaryStop }] }),
      MediaRecorderCtor: BoundaryAsyncRec,
      maxDurationMs: 30_000,
      minDurationMs: 350,
      stopTimeoutMs: 1_500,
      now: () => Date.now(),
    });
    await recBoundary.start({ onAutoStop: onAutoStopSpy });
    await vi.advanceTimersByTimeAsync(29_950);
    const boundaryStopP = recBoundary.stop();
    // Advance past the 30.00s mark while onstop is still pending!
    await vi.advanceTimersByTimeAsync(100);
    expect(onAutoStopSpy).not.toHaveBeenCalled();
    boundaryRec.fireAsyncStop([10, 20, 30, 40]);
    const boundaryRes = await boundaryStopP;
    expect(boundaryRes).not.toBeNull();
    expect(boundaryRes?.autoStopped).toBe(false);
    expect(recBoundary.lastStopReason).toBe('ok');
    expect(sBoundaryStop).toHaveBeenCalledTimes(1);

    // 3. 30s maxTimer auto-stop with hung onstop MUST stop tickTimer, release mic tracks via stopTimeoutMs, and fire onAutoStop(null)
    const sHungAutoStop = vi.fn();
    const tickSpy = vi.fn();
    const autoStopResult = vi.fn();
    class HungAsyncAutoRec implements MediaRecorderLike {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        // Never invokes onstop (simulates hung Android WebView MediaRecorder)
      }
    }
    const recHungAuto = new VoiceRecorder({
      getUserMedia: async () => ({ getTracks: () => [{ stop: sHungAutoStop }] }),
      MediaRecorderCtor: HungAsyncAutoRec,
      maxDurationMs: 30_000,
      minDurationMs: 350,
      stopTimeoutMs: 500,
      now: () => Date.now(),
    });
    await recHungAuto.start({
      onTick: tickSpy,
      onAutoStop: autoStopResult,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const ticksAtAutoStop = tickSpy.mock.calls.length;
    // Advance past stopTimeoutMs: tickTimer must NOT keep firing, tracks MUST be released, onAutoStop(null) MUST fire
    await vi.advanceTimersByTimeAsync(600);
    expect(tickSpy.mock.calls.length).toBe(ticksAtAutoStop);
    expect(sHungAutoStop).toHaveBeenCalledTimes(1);
    expect(recHungAuto.isRecording).toBe(false);
    expect(recHungAuto.lastStopReason).toBe('timeout');
    expect(autoStopResult).toHaveBeenCalledTimes(1);
    expect(autoStopResult).toHaveBeenCalledWith(null);
  });

  it('infers audio formats, converts stereo 48kHz audio to 16kHz mono WAV with AudioContext cleanup, and falls back cleanly on missing/failing AudioContext', async () => {
    expect(inferAudioFormat('audio/wav')).toEqual({ ext: 'wav', format: 'wav' });
    expect(inferAudioFormat('audio/mp4')).toEqual({ ext: 'm4a', format: 'm4a' });
    expect(inferAudioFormat('audio/aac')).toEqual({ ext: 'm4a', format: 'm4a' });
    expect(inferAudioFormat('audio/ogg;codecs=opus')).toEqual({ ext: 'ogg', format: 'ogg' });
    expect(inferAudioFormat('audio/mpeg')).toEqual({ ext: 'mp3', format: 'mp3' });
    expect(inferAudioFormat('audio/webm;codecs=opus')).toEqual({ ext: 'webm', format: 'webm' });
    expect(inferAudioFormat('')).toEqual({ ext: 'webm', format: 'webm' });

    // WAV passthrough
    const existingWav = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
    expect(await convertAudioBlobToWav(existingWav)).toEqual({
      blob: existingWav,
      filename: 'speech.wav',
      format: 'wav',
    });

    // Without AudioContext (Node / unsupported environment): falls back to original blob + inferred ext/format
    const webmBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], {
      type: 'audio/webm;codecs=opus',
    });
    const noCtxRes = await convertAudioBlobToWav(webmBlob);
    expect(noCtxRes.blob).toBe(webmBlob);
    expect(noCtxRes.filename).toBe('speech.webm');
    expect(noCtxRes.format).toBe('webm');

    // With mocked window.AudioContext: stereo 48kHz -> 16kHz mono WAV & ctx.close() called in finally
    const closeSpy = vi.fn(async () => {});
    const left = new Float32Array(480).fill(0.5);
    const right = new Float32Array(480).fill(-0.1); // avg = 0.2
    class MockAudioContext {
      async decodeAudioData(_buf: ArrayBuffer) {
        return {
          length: 480,
          numberOfChannels: 2,
          sampleRate: 48000,
          getChannelData: (c: number) => (c === 0 ? left : right),
        };
      }
      close = closeSpy;
    }

    vi.stubGlobal('window', { AudioContext: MockAudioContext });
    try {
      const converted = await convertAudioBlobToWav(webmBlob);
      expect(converted.filename).toBe('speech.wav');
      expect(converted.format).toBe('wav');
      expect(converted.blob.type).toBe('audio/wav');
      expect(closeSpy).toHaveBeenCalledTimes(1);

      const buf = await converted.blob.arrayBuffer();
      const view = new DataView(buf);
      const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
      const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
      expect(riff).toBe('RIFF');
      expect(wave).toBe('WAVE');
      expect(view.getUint16(22, true)).toBe(1); // mono
      expect(view.getUint32(24, true)).toBe(16000); // downsampled 48kHz -> 16kHz
      expect(view.getUint32(40, true)).toBe(160 * 2); // 480 / 3 = 160 samples * 2 bytes
      const firstSample = view.getInt16(44, true) / 0x7fff;
      expect(firstSample).toBeCloseTo(0.2, 2);

      // decodeAudioData throws -> falls back to original webm blob AND still closes AudioContext
      const failCloseSpy = vi.fn(async () => {});
      class FailingAudioContext {
        async decodeAudioData() {
          throw new Error('Unsupported codec');
        }
        close = failCloseSpy;
      }
      vi.stubGlobal('window', { AudioContext: FailingAudioContext });
      const fallbackRes = await convertAudioBlobToWav(webmBlob);
      expect(fallbackRes.blob).toBe(webmBlob);
      expect(fallbackRes.filename).toBe('speech.webm');
      expect(fallbackRes.format).toBe('webm');
      expect(failCloseSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('AI client (ASR, SSE stream, connectivity test, failure branches & secret redaction)', () => {
  it('supports SiliconFlow multipart ASR, DashScope chat_audio ASR, and cross-chunk SSE streaming', async () => {
    const sfCfg = { ...createDefaultAiConfig('siliconflow'), apiKey: 'sk-test-sf-999999' };
    const fetchSf = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.siliconflow.cn/v1/audio/transcriptions');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-test-sf-999999');
      expect(init?.body).toBeInstanceOf(FormData);
      return new Response(JSON.stringify({ text: '天空为什么是蓝色的' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const sfText = await transcribeAudio(new Blob([new Uint8Array(16)], { type: 'audio/wav' }), sfCfg, {
      fetchImpl: fetchSf as unknown as typeof fetch,
      skipWavConvert: true,
    });
    expect(sfText).toBe('天空为什么是蓝色的');

    const dsCfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-ds-888888' };
    const fetchDs = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('qwen3-asr-flash');
      expect(body.messages[0].content[0].type).toBe('input_audio');
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '给我讲一个恐龙故事' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const dsText = await transcribeAudio(new Blob([new Uint8Array(16)], { type: 'audio/wav' }), dsCfg, {
      fetchImpl: fetchDs as unknown as typeof fetch,
      skipWavConvert: true,
    });
    expect(dsText).toBe('给我讲一个恐龙故事');

    // Cross-chunk SSE line splitting parses deltas accurately
    const deltas: string[] = [];
    const fetchSse = vi.fn(async () =>
      makeSseResponse([
        'data: {"choices":[{"del',
        'ta":{"content":"[mood:smile]你好呀！"}}]}\n\ndata: {"choices":[{"delta":{"content":"我是小帮。"}}]}\n\n',
        'data: [DONE]\n\n',
      ])
    );
    const full = await streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
      fetchImpl: fetchSse as unknown as typeof fetch,
      onDelta: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(['[mood:smile]你好呀！', '我是小帮。']);
    expect(full).toBe('[mood:smile]你好呀！我是小帮。');

    // Non-streaming JSON fallback in streamChatCompletion
    const jsonDeltas: string[] = [];
    const fetchJsonFallback = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: '非流式回退回复。' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    const fullJson = await streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
      fetchImpl: fetchJsonFallback as unknown as typeof fetch,
      onDelta: (d) => jsonDeltas.push(d),
    });
    expect(fullJson).toBe('非流式回退回复。');
    expect(jsonDeltas).toEqual(['非流式回退回复。']);
  });

  it('disables thinking mode for DashScope and DeepSeek chat/test payloads without polluting SiliconFlow, Zhipu, or Custom gateways', async () => {
    const captureBodies = async (
      cfg: ReturnType<typeof createDefaultAiConfig>
    ): Promise<{ streamBody: Record<string, unknown>; testBody: Record<string, unknown> }> => {
      const seenBodies: Record<string, unknown>[] = [];
      const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        seenBodies.push(parsed);
        if (parsed.stream) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"你好！"}}]}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '连接成功' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const out = await streamChatCompletion([{ role: 'user', content: 'hi' }], cfg, {
        fetchImpl: mockFetch as unknown as typeof fetch,
        onDelta: () => {},
      });
      expect(out).toBe('你好！');

      const conn = await testAiConnection(cfg, {
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      expect(conn.ok).toBe(true);
      expect(conn.replyPreview).toBe('连接成功');
      expect(seenBodies.length).toBe(2);
      return { streamBody: seenBodies[0], testBody: seenBodies[1] };
    };

    // 1. DashScope (default qwen3.8-flash): sends enable_thinking: false, no DeepSeek thinking object
    const dsBodies = await captureBodies({
      ...createDefaultAiConfig('dashscope'),
      apiKey: 'sk-test-ds-thinking',
    });
    expect(dsBodies.streamBody.model).toBe('qwen3.8-flash');
    expect(dsBodies.streamBody.enable_thinking).toBe(false);
    expect('thinking' in dsBodies.streamBody).toBe(false);
    expect(dsBodies.testBody.model).toBe('qwen3.8-flash');
    expect(dsBodies.testBody.enable_thinking).toBe(false);
    expect('thinking' in dsBodies.testBody).toBe(false);

    // 2. DeepSeek (default deepseek-flash): sends thinking: { type: 'disabled' }, no enable_thinking
    const deepseekBodies = await captureBodies({
      ...createDefaultAiConfig('deepseek'),
      apiKey: 'sk-test-deepseek-thinking',
    });
    expect(deepseekBodies.streamBody.model).toBe('deepseek-flash');
    expect(deepseekBodies.streamBody.thinking).toEqual({ type: 'disabled' });
    expect('enable_thinking' in deepseekBodies.streamBody).toBe(false);
    expect(deepseekBodies.testBody.model).toBe('deepseek-flash');
    expect(deepseekBodies.testBody.thinking).toEqual({ type: 'disabled' });
    expect('enable_thinking' in deepseekBodies.testBody).toBe(false);

    // 3. SiliconFlow, Zhipu, and Custom gateways MUST NOT receive vendor-private thinking fields
    for (const cfg of [
      { ...createDefaultAiConfig('siliconflow'), apiKey: 'sk-test-sf-clean' },
      { ...createDefaultAiConfig('zhipu'), apiKey: 'sk-test-zhipu-clean' },
      {
        ...createDefaultAiConfig('custom'),
        baseUrl: 'https://gateway.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-custom-clean',
      },
    ]) {
      const bodies = await captureBodies(cfg);
      for (const body of [bodies.streamBody, bodies.testBody]) {
        expect('enable_thinking' in body).toBe(false);
        expect('thinking' in body).toBe(false);
      }
    }
  });

  it('handles 401/403/429/500 redaction, SSE stream-embedded error, timeoutMs, AbortSignal, empty ASR, and asrMode=none', async () => {
    const dsCfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-ds-888888' };

    // 401 & 403 auth/quota mapping preserves redacted upstream detail while never leaking API key
    const fetch401 = vi.fn(async () => new Response('invalid sk-test-ds-888888', { status: 401 }));
    await expect(
      testAiConnection(dsCfg, { fetchImpl: fetch401 as unknown as typeof fetch })
    ).rejects.toThrow(/认证或权限\/额度受限（HTTP 401）：invalid \[REDACTED\]/);
    await expect(
      testAiConnection(dsCfg, { fetchImpl: fetch401 as unknown as typeof fetch })
    ).rejects.not.toThrow(/sk-test-ds-888888/);

    const fetch403 = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: 'Free quota exhausted for sk-test-ds-888888' },
          }),
          { status: 403 }
        )
    );
    await expect(
      streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
        fetchImpl: fetch403 as unknown as typeof fetch,
        onDelta: () => {},
      })
    ).rejects.toThrow(/认证或权限\/额度受限（HTTP 403）：Free quota exhausted for \[REDACTED\]/);
    await expect(
      streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
        fetchImpl: fetch403 as unknown as typeof fetch,
        onDelta: () => {},
      })
    ).rejects.not.toThrow(/sk-test-ds-888888/);

    // 429 rate limit mapping
    const fetch429 = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'quota exceeded for sk-test-ds-888888' } }), {
          status: 429,
        })
    );
    await expect(
      testAiConnection(dsCfg, { fetchImpl: fetch429 as unknown as typeof fetch })
    ).rejects.toThrow(/HTTP 429/);

    // 500 error redaction never leaks API key
    const fetch500 = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'bad key sk-test-ds-888888' } }), {
          status: 500,
        })
    );
    await expect(
      testAiConnection(dsCfg, { fetchImpl: fetch500 as unknown as typeof fetch })
    ).rejects.toThrow(/\[REDACTED\]/);
    await expect(
      testAiConnection(dsCfg, { fetchImpl: fetch500 as unknown as typeof fetch })
    ).rejects.not.toThrow(/sk-test-ds-888888/);

    // HTTP 200 SSE stream-embedded error object throws redacted error instead of returning ""
    const fetchStreamErr = vi.fn(async () =>
      makeSseResponse([
        'data: {"error":{"message":"rate limit hit with sk-test-ds-888888"}}\n\n',
      ])
    );
    await expect(
      streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
        fetchImpl: fetchStreamErr as unknown as typeof fetch,
        onDelta: () => {},
      })
    ).rejects.toThrow(/\[REDACTED\]/);

    // timeoutMs rejection
    const fetchSlow = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () =>
            rej(new DOMException('Aborted', 'AbortError'))
          );
        })
    );
    await expect(
      streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
        fetchImpl: fetchSlow as unknown as typeof fetch,
        timeoutMs: 30,
        onDelta: () => {},
      })
    ).rejects.toThrow(/AI 回复超时/);

    // External AbortSignal rejects with AbortError
    const abortCtrl = new AbortController();
    const abortP = streamChatCompletion([{ role: 'user', content: 'hi' }], dsCfg, {
      fetchImpl: fetchSlow as unknown as typeof fetch,
      signal: abortCtrl.signal,
      timeoutMs: 5000,
      onDelta: () => {},
    });
    abortCtrl.abort();
    await expect(abortP).rejects.toMatchObject({ name: 'AbortError' });

    // ASR empty text & asrMode='none'
    const fetchEmptyAsr = vi.fn(
      async () =>
        new Response(JSON.stringify({ text: '   ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const sfCfg = { ...createDefaultAiConfig('siliconflow'), apiKey: 'sk-test-sf-999999' };
    await expect(
      transcribeAudio(new Blob([new Uint8Array(8)], { type: 'audio/wav' }), sfCfg, {
        fetchImpl: fetchEmptyAsr as unknown as typeof fetch,
        skipWavConvert: true,
      })
    ).rejects.toThrow(/没听清/);

    const deepseekCfg = { ...createDefaultAiConfig('deepseek'), apiKey: 'sk-test-ds-only' };
    await expect(
      transcribeAudio(new Blob([new Uint8Array(8)], { type: 'audio/wav' }), deepseekCfg, {
        skipWavConvert: true,
      })
    ).rejects.toThrow(/未配置语音识别模型/);
  });

  it('runs default transcribeAudio production path (without skipWavConvert) for both WAV conversion and fallback MIME/format', async () => {
    const sfCfg = { ...createDefaultAiConfig('siliconflow'), apiKey: 'sk-test-sf-prod' };
    const dsCfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-ds-prod' };
    const webmBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], {
      type: 'audio/webm;codecs=opus',
    });

    // 1. Without AudioContext: default path falls back to speech.webm / webm & preserves MIME
    const fetchSfFallback = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const uploaded = form.get('file') as File;
      expect(uploaded.name).toBe('speech.webm');
      expect(uploaded.type).toContain('audio/webm');
      return new Response(JSON.stringify({ text: '回退格式识别成功' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const textSfFallback = await transcribeAudio(webmBlob, sfCfg, {
      fetchImpl: fetchSfFallback as unknown as typeof fetch,
    });
    expect(textSfFallback).toBe('回退格式识别成功');

    const fetchDsFallback = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const inputAudio = body.messages[0].content[0].input_audio;
      expect(inputAudio.format).toBe('webm');
      expect(inputAudio.data).toMatch(/^data:audio\/webm;codecs=opus;base64,/);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '百炼回退识别成功' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const textDsFallback = await transcribeAudio(webmBlob, dsCfg, {
      fetchImpl: fetchDsFallback as unknown as typeof fetch,
    });
    expect(textDsFallback).toBe('百炼回退识别成功');

    // 2. With AudioContext available: default path converts webm to 16kHz WAV and uploads speech.wav / format='wav'
    const closeSpy = vi.fn(async () => {});
    class MockAudioContext {
      async decodeAudioData() {
        return {
          length: 96,
          numberOfChannels: 2,
          sampleRate: 48000,
          getChannelData: () => new Float32Array(96).fill(0.25),
        };
      }
      close = closeSpy;
    }
    vi.stubGlobal('window', { AudioContext: MockAudioContext });
    try {
      const fetchDsWav = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const inputAudio = body.messages[0].content[0].input_audio;
        expect(inputAudio.format).toBe('wav');
        expect(inputAudio.data).toMatch(/^data:audio\/wav;base64,/);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '已转码WAV识别成功' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });
      const textDsWav = await transcribeAudio(webmBlob, dsCfg, {
        fetchImpl: fetchDsWav as unknown as typeof fetch,
      });
      expect(textDsWav).toBe('已转码WAV识别成功');
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('AiVoiceChatController fast first-sentence TTS, mood sync, wiggle safety, and epoch/abort interrupt', () => {
  it('speaks first sentence immediately before stream completes, applies mood face, and respects wiggle toggle', async () => {
    const events: string[] = [];
    let releaseSecondChunk!: () => void;

    const controller = new AiVoiceChatController({
      estimateSpeakMs: () => 10,
      streamChat: async (_msgs, _cfg, opts) => {
        events.push('llm:start');
        opts.onDelta('[mood:happy]你好呀小朋友，很高兴认识你！');
        await new Promise<void>((res) => {
          releaseSecondChunk = res;
        });
        opts.onDelta('今天想听什么故事呢？');
        events.push('llm:end');
        return '[mood:happy]你好呀小朋友，很高兴认识你！今天想听什么故事呢？';
      },
    });

    const hardware: AiHardwareBridge = {
      isConnected: () => true,
      speak: async (text, voice) => {
        events.push(`tts:${voice}:${text}`);
        // Release second LLM chunk ONLY AFTER first TTS sentence has already been sent!
        if (text.includes('很高兴认识你')) {
          releaseSecondChunk();
        }
      },
      showFace: async (faceId) => {
        events.push(`face:${faceId}`);
      },
      wiggleCelebrate: async () => {
        events.push('wiggle');
      },
    };

    const cfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-1234', wiggleOnSpeak: false };
    const status = await controller.sendText('你好', cfg, hardware);
    expect(status).toBe('completed');

    // First TTS fired BEFORE llm:end (fast first-sentence flush!)
    const firstTtsIdx = events.findIndex((e) => e.startsWith('tts:longqiang_v2:你好呀'));
    const llmEndIdx = events.indexOf('llm:end');
    expect(firstTtsIdx).toBeGreaterThan(-1);
    expect(firstTtsIdx).toBeLessThan(llmEndIdx);
    expect(events).toContain('face:happy');
    expect(events).not.toContain('wiggle');

    // When wiggleOnSpeak is explicitly enabled, wiggle fires once
    events.length = 0;
    const controller2 = new AiVoiceChatController({
      estimateSpeakMs: () => 5,
      streamChat: async (_msgs, _cfg, opts) => {
        opts.onDelta('[mood:star]太棒啦！');
        return '[mood:star]太棒啦！';
      },
    });
    await controller2.sendText('棒不棒', { ...cfg, wiggleOnSpeak: true }, hardware);
    expect(events).toContain('wiggle');
    expect(events).toContain('face:star');
  });

  it('aborts in-flight SSE & queued TTS via aiChatEpoch + AbortController so zero ghost speech is emitted', async () => {
    const spoken: string[] = [];
    let resetCalls = 0;
    let streamSignal: AbortSignal | undefined;

    const controller = new AiVoiceChatController({
      estimateSpeakMs: () => 5000,
      streamChat: async (_msgs, _cfg, opts) => {
        streamSignal = opts.signal;
        opts.onDelta('[mood:smile]第一句话先开始播报啦！');
        opts.onDelta('第二句话排在队列里等待播报。');
        await new Promise<void>((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          setTimeout(resolve, 10_000);
        });
        return '';
      },
    });

    const hardware: AiHardwareBridge = {
      isConnected: () => true,
      speak: async (text) => {
        spoken.push(text);
      },
      showFace: async () => {},
      resetSpeechIfSafe: async () => {
        resetCalls++;
      },
    };

    const cfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-1234' };
    const turnP = controller.sendText('讲个长故事', cfg, hardware);
    await new Promise((r) => setTimeout(r, 20));

    // First sentence was sent; now stop/estop interrupts immediately!
    expect(spoken.length).toBe(1);
    const epochBefore = controller.currentEpoch;
    controller.stop({ sendResetIfSafe: true, hardware });
    const res = await turnP;

    expect(res).toBe('aborted');
    expect(streamSignal?.aborted).toBe(true);
    expect(controller.currentEpoch).toBeGreaterThan(epochBefore);
    expect(spoken.length).toBe(1); // Second sentence NEVER leaked!
    expect(resetCalls).toBe(1);
    expect(controller.isBusy).toBe(false);
  });

  it('keeps speaking state through last/single segment, cancels wiggle before 0x40 reset, and silences previous turn on re-record', async () => {
    const order: string[] = [];
    const controller = new AiVoiceChatController({
      estimateSpeakMs: () => 2000,
      streamChat: async (_msgs, _cfg, opts) => {
        opts.onDelta('[mood:happy]小帮来回答你啦！');
        return '[mood:happy]小帮来回答你啦！';
      },
    });

    const hardware: AiHardwareBridge = {
      isConnected: () => true,
      speak: async (text) => {
        order.push(`speak:${text}`);
      },
      showFace: async () => {},
      wiggleCelebrate: async () => {
        order.push('wiggle:start');
      },
      stopWiggle: async () => {
        order.push('wiggle:stop');
      },
      resetSpeechIfSafe: async () => {
        order.push('reset:0x40');
      },
    };

    const cfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-1234', wiggleOnSpeak: true };
    const turnP = controller.sendText('你好', cfg, hardware);
    await new Promise((r) => setTimeout(r, 20));

    // Even after SSE finished on a single short sentence, phase MUST stay 'speaking' during estimateSpeakMs!
    expect(controller.snapshot.phase).toBe('speaking');
    expect(controller.isBusy).toBe(true);

    // Pressing hold-to-talk (setRecordingState(true, hardware)) interrupts speaking, stops wiggle FIRST, then sends 0x40
    controller.setRecordingState(true, hardware);
    const res = await turnP;
    expect(res).toBe('aborted');
    await new Promise((r) => setTimeout(r, 10));
    expect(order.indexOf('wiggle:stop')).toBeGreaterThan(-1);
    expect(order.indexOf('reset:0x40')).toBeGreaterThan(order.indexOf('wiggle:stop'));
  });

  it('guards stale async stopWiggle callbacks by epoch and enforces 410000 -> 0x40 -> 0x47(wow) ordering across turn interrupts', async () => {
    const events: string[] = [];
    let delayNextStopWiggle = false;
    let releaseStopWiggle!: () => void;

    const controller = new AiVoiceChatController({
      estimateSpeakMs: () => 2000,
      transcribe: async () => '语音第二问',
      streamChat: async (msgs, _cfg, opts) => {
        const userMsg = msgs.at(-1)?.content ?? '';
        opts.onDelta(`[mood:happy]回答${userMsg}！`);
        return `[mood:happy]回答${userMsg}！`;
      },
    });

    const hardware: AiHardwareBridge = {
      isConnected: () => true,
      speak: async (text) => {
        events.push(`speak:${text}`);
      },
      showFace: async (faceId) => {
        events.push(`face:${faceId}`);
      },
      wiggleCelebrate: async () => {
        events.push('wiggle:start');
      },
      stopWiggle: () => {
        if (delayNextStopWiggle) {
          delayNextStopWiggle = false;
          events.push('wiggle:stop:begin');
          return new Promise<void>((res) => {
            releaseStopWiggle = () => {
              events.push('wiggle:stop:done');
              res();
            };
          });
        }
        return undefined;
      },
      resetSpeechIfSafe: async () => {
        events.push('reset:0x40');
      },
    };

    const cfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-test-1234', wiggleOnSpeak: true };

    // Case A: stop({ sendResetIfSafe: true }) while stopWiggle is pending, immediately followed by sendText()
    const turn1 = controller.sendText('第一问', cfg, hardware);
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.snapshot.phase).toBe('speaking');

    events.length = 0;
    delayNextStopWiggle = true;
    controller.stop({ sendResetIfSafe: true, hardware });
    const turn2 = controller.sendText('第二问', cfg, hardware);
    await new Promise((r) => setTimeout(r, 15));

    // Turn 2 must NOT have emitted face:wow or speak yet while stopWiggle is still in-flight
    expect(events).toEqual(['wiggle:stop:begin']);

    // Release stopWiggle: strict ordering must be wiggle:stop:done -> reset:0x40 -> face:wow -> speak
    // and ZERO stale second reset:0x40 after face:wow / speak!
    releaseStopWiggle();
    expect(await turn1).toBe('aborted');
    await new Promise((r) => setTimeout(r, 30));

    const stopDoneIdx = events.indexOf('wiggle:stop:done');
    const resetIndices = events
      .map((e, i) => (e === 'reset:0x40' ? i : -1))
      .filter((i) => i >= 0);
    const wowIdx = events.indexOf('face:wow');
    const speakIdx = events.findIndex((e) => e.startsWith('speak:回答第二问'));

    expect(stopDoneIdx).toBeGreaterThan(-1);
    expect(resetIndices.length).toBe(1);
    expect(resetIndices[0]).toBeGreaterThan(stopDoneIdx);
    expect(wowIdx).toBeGreaterThan(resetIndices[0]);
    expect(speakIdx).toBeGreaterThan(wowIdx);

    // Case B: direct sendVoiceBlob() interrupting active turn 2 while stopWiggle is pending
    events.length = 0;
    delayNextStopWiggle = true;
    const turn3 = controller.sendVoiceBlob(new Blob([new Uint8Array(8)], { type: 'audio/wav' }), cfg, hardware);
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toEqual(['wiggle:stop:begin']);

    releaseStopWiggle();
    expect(await turn2).toBe('aborted');
    await new Promise((r) => setTimeout(r, 30));

    const bStopDoneIdx = events.indexOf('wiggle:stop:done');
    const bResetIndices = events
      .map((e, i) => (e === 'reset:0x40' ? i : -1))
      .filter((i) => i >= 0);
    const bWowIdx = events.indexOf('face:wow');
    const bSpeakIdx = events.findIndex((e) => e.startsWith('speak:回答语音第二问'));

    expect(bStopDoneIdx).toBeGreaterThan(-1);
    expect(bResetIndices.length).toBe(1);
    expect(bResetIndices[0]).toBeGreaterThan(bStopDoneIdx);
    expect(bWowIdx).toBeGreaterThan(bResetIndices[0]);
    expect(bSpeakIdx).toBeGreaterThan(bWowIdx);

    controller.stop({ sendResetIfSafe: false, hardware });
    await turn3;
  });

  it('supports sendVoiceBlob full flow, ASR abort/error, 6-turn sliding window, offline preview, TTS failure, empty reply, and fast SSE error abort', async () => {
    const cfg = { ...createDefaultAiConfig('dashscope'), apiKey: 'sk-secret-voice-999' };
    const receivedHistories: number[] = [];
    const spoken: string[] = [];
    const faces: string[] = [];

    // 1. sendVoiceBlob full flow + sliding window truncation (maxHistoryTurns: 2)
    const vc = new AiVoiceChatController({
      maxHistoryTurns: 2,
      estimateSpeakMs: () => 5,
      transcribe: async () => '为什么月亮会发光',
      streamChat: async (msgs, _cfg, opts) => {
        receivedHistories.push(msgs.length);
        opts.onDelta('[mood:star]月亮其实是反射太阳的光哦！');
        return '[mood:star]月亮其实是反射太阳的光哦！';
      },
    });
    const hw: AiHardwareBridge = {
      isConnected: () => true,
      speak: async (text) => void spoken.push(text),
      showFace: async (f) => void faces.push(f),
    };
    const voiceRes = await vc.sendVoiceBlob(new Blob([new Uint8Array(8)], { type: 'audio/wav' }), cfg, hw);
    expect(voiceRes).toEqual({ status: 'completed', transcript: '为什么月亮会发光' });
    expect(spoken).toEqual(['月亮其实是反射太阳的光哦！']);
    expect(faces).toContain('star');

    // Run 3 more turns -> sliding window caps at 1 system + 2*2 history + 1 user = 6 messages
    await vc.sendText('第二轮', cfg, hw);
    await vc.sendText('第三轮', cfg, hw);
    await vc.sendText('第四轮', cfg, hw);
    expect(receivedHistories).toEqual([2, 4, 6, 6]);

    // 2. sendVoiceBlob aborted during ASR never invokes LLM
    let llmCalled = false;
    const vcAbort = new AiVoiceChatController({
      transcribe: async (_b, _c, opts) =>
        new Promise<string>((_res, rej) => {
          opts?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
        }),
      streamChat: async () => {
        llmCalled = true;
        return '';
      },
    });
    const asrTurnP = vcAbort.sendVoiceBlob(new Blob([new Uint8Array(4)]), cfg, hw);
    await new Promise((r) => setTimeout(r, 10));
    vcAbort.stop({ sendResetIfSafe: false, hardware: hw });
    expect(await asrTurnP).toEqual({ status: 'aborted', transcript: '' });
    expect(llmCalled).toBe(false);

    // 3. sendVoiceBlob ASR failure redacts secret
    const vcAsrErr = new AiVoiceChatController({
      transcribe: async () => {
        throw new Error('ASR failed with sk-secret-voice-999');
      },
    });
    await expect(
      vcAsrErr.sendVoiceBlob(new Blob([new Uint8Array(4)]), cfg, hw)
    ).rejects.toThrow(/\[REDACTED\]/);

    // 4. Disconnected offline preview updates bubbles without calling hardware speak/showFace
    const offlineSpeak = vi.fn();
    const offlineFace = vi.fn();
    const offlineSnaps: Array<{ phase: string; spokenSegments: number }> = [];
    const vcOffline = new AiVoiceChatController({
      estimateSpeakMs: () => 5,
      streamChat: async (_m, _c, opts) => {
        opts.onDelta('[mood:smile]离线预览正常！');
        return '[mood:smile]离线预览正常！';
      },
    });
    vcOffline.onChange((snap) => {
      offlineSnaps.push({ phase: snap.phase, spokenSegments: snap.spokenSegments });
    });
    const offlineRes = await vcOffline.sendText('测试离线', cfg, {
      isConnected: () => false,
      speak: offlineSpeak,
      showFace: offlineFace,
    });
    expect(offlineRes).toBe('completed');
    expect(offlineSpeak).not.toHaveBeenCalled();
    expect(offlineFace).not.toHaveBeenCalled();
    expect(offlineSnaps.length).toBeGreaterThan(0);
    expect(offlineSnaps.every((s) => s.phase !== 'speaking' && s.spokenSegments === 0)).toBe(true);
    expect(vcOffline.snapshot.messages.at(-1)?.text).toBe('离线预览正常！');

    // 4b. stop({ sendResetIfSafe: true }) MUST NOT send 0x40 when only in recording state,
    //     and MUST send 0x40 when actively speaking!
    const resetSpy = vi.fn(async () => {});
    const vcPhaseReset = new AiVoiceChatController({
      estimateSpeakMs: () => 5000,
      streamChat: async (_m, _c, opts) => {
        opts.onDelta('开始播报一句测试！');
        return '开始播报一句测试！';
      },
    });
    const resetHw: AiHardwareBridge = {
      isConnected: () => true,
      speak: async () => {},
      showFace: async () => {},
      resetSpeechIfSafe: resetSpy,
    };
    vcPhaseReset.setRecordingState(true, resetHw);
    vcPhaseReset.stop({ sendResetIfSafe: true, hardware: resetHw });
    expect(resetSpy).not.toHaveBeenCalled();

    const speakTurn = vcPhaseReset.sendText('播报测试', cfg, resetHw);
    await new Promise((r) => setTimeout(r, 20));
    vcPhaseReset.stop({ sendResetIfSafe: true, hardware: resetHw });
    await speakTurn;
    expect(resetSpy).toHaveBeenCalledTimes(1);

    // 4b-2. After a normal speaking turn completes and returns to idle, subsequent idle stop() or
    //       setRecordingState(true) MUST NOT emit a stray 0x40 reset!
    resetSpy.mockClear();
    const vcIdleAfterSpeak = new AiVoiceChatController({
      estimateSpeakMs: () => 5,
      streamChat: async (_m, _c, opts) => {
        opts.onDelta('播报正常结束啦！');
        return '播报正常结束啦！';
      },
    });
    const doneRes = await vcIdleAfterSpeak.sendText('正常结束测试', cfg, resetHw);
    expect(doneRes).toBe('completed');
    const idleEmitSpy = vi.fn();
    vcIdleAfterSpeak.onChange(idleEmitSpy);
    vcIdleAfterSpeak.stop({ sendResetIfSafe: true, hardware: resetHw });
    // Idle stop() MUST NOT emit spurious UI redraws (e.g. during 60Hz joystick driving)!
    expect(idleEmitSpy).not.toHaveBeenCalled();
    vcIdleAfterSpeak.setRecordingState(true, resetHw);
    vcIdleAfterSpeak.stop({ sendResetIfSafe: true, hardware: resetHw });
    expect(resetSpy).not.toHaveBeenCalled();

    // 4c. validateAiBaseUrl rejects query/hash (including bare ?/#); redactSecret strips Base64 Bearer tokens
    expect(validateAiBaseUrl('https://api.example.com/v1?api_key=abc').ok).toBe(false);
    expect(validateAiBaseUrl('https://api.example.com/v1?').ok).toBe(false);
    expect(validateAiBaseUrl('https://api.example.com/v1#').ok).toBe(false);
    const b64Safe = redactSecret('Authorization: Bearer Abc+/1234== end');
    expect(b64Safe).not.toContain('Abc+/1234==');
    expect(b64Safe).toContain('Bearer [REDACTED]');

    // 4d. Streaming cross-chunk decimal (3. + 14) & ellipsis (. + ..) stay intact; prototype mood keys ignored
    const crossParser = new StreamingReplyParser({ voice: 'longqiang_v2' });
    expect(crossParser.push('[mood:constructor][mood:__proto__]圆周率大约是 3.').emittedSentences).toEqual([]);
    expect(crossParser.mood).toBeNull();
    expect(crossParser.push('14 哦！').emittedSentences).toEqual(['圆周率大约是 3.14 哦！']);
    const ellParser = new StreamingReplyParser({ voice: 'longqiang_v2' });
    expect(ellParser.push('让我好好想想.').emittedSentences).toEqual([]);
    expect(ellParser.push('..答案就在这里！').emittedSentences).toEqual(['让我好好想想...答案就在这里！']);

    // 4e. SSE [DONE] finishes immediately even if upstream keeps stream open
    const neverClosingDoneResp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"完结啦！"}}]}\n\n'));
          controller.enqueue(enc.encode('data: [DONE]\n\n'));
          // Intentionally do NOT call controller.close()
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
    const doneDeltas: string[] = [];
    const doneFull = await streamChatCompletion([{ role: 'user', content: 'hi' }], cfg, {
      fetchImpl: (async () => neverClosingDoneResp) as unknown as typeof fetch,
      onDelta: (d) => doneDeltas.push(d),
      timeoutMs: 2000,
    });
    expect(doneFull).toBe('完结啦！');
    expect(doneDeltas).toEqual(['完结啦！']);

    // 4f. VoiceRecorder.onError notifies caller immediately & unsupported env reports isSupported=false
    vi.stubGlobal('MediaRecorder', undefined);
    try {
      const unsupportedRec = new VoiceRecorder({ getUserMedia: undefined, MediaRecorderCtor: undefined });
      expect(unsupportedRec.isSupported).toBe(false);
      await expect(unsupportedRec.start()).rejects.toThrow(/不支持麦克风录音/);
    } finally {
      vi.unstubAllGlobals();
    }
    let errRecInstance: MediaRecorderLike | null = null;
    const errTrackStop = vi.fn();
    class ErroringMediaRecorder implements MediaRecorderLike {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: { error?: Error }) => void) | null = null;
      constructor() {
        errRecInstance = this;
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
      }
    }
    const onRecErr = vi.fn();
    const errRec = new VoiceRecorder({
      getUserMedia: async () => ({ getTracks: () => [{ stop: errTrackStop }] }),
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    expect(errRec.isSupported).toBe(true);
    await errRec.start({ onError: onRecErr });
    errRecInstance!.onerror?.({ error: new Error('mic hardware fault') });
    expect(onRecErr).toHaveBeenCalledTimes(1);
    expect(errTrackStop).toHaveBeenCalledTimes(1);
    expect(errRec.isRecording).toBe(false);

    // 4g. VoiceRecorder falls back to plain `{ audio: true }` on NotReadableError / OverconstrainedError
    const expectedPrimaryConstraints: MediaStreamConstraints = {
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    };
    const fallbackTrackStop = vi.fn();
    const gumConstraints: MediaStreamConstraints[] = [];
    const fallbackGum = vi.fn(async (constraints: MediaStreamConstraints) => {
      gumConstraints.push(constraints);
      if (gumConstraints.length === 1) {
        throw new DOMException('Could not start audio source', 'NotReadableError');
      }
      return { getTracks: () => [{ stop: fallbackTrackStop }] };
    });
    const fallbackRec = new VoiceRecorder({
      getUserMedia: fallbackGum,
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    await fallbackRec.start();
    expect(fallbackRec.isRecording).toBe(true);
    expect(gumConstraints).toEqual([expectedPrimaryConstraints, { audio: true }]);
    fallbackRec.cancel();
    expect(fallbackTrackStop).toHaveBeenCalledTimes(1);
    expect(fallbackRec.isRecording).toBe(false);

    // When fallback `{ audio: true }` ALSO fails (e.g. OverconstrainedError -> NotReadableError), state resets cleanly
    const alwaysFailConstraints: MediaStreamConstraints[] = [];
    const alwaysFailGum = vi.fn(async (constraints: MediaStreamConstraints) => {
      alwaysFailConstraints.push(constraints);
      throw new DOMException('overconstrained', 'OverconstrainedError');
    });
    const failFallbackRec = new VoiceRecorder({
      getUserMedia: alwaysFailGum,
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    await expect(failFallbackRec.start()).rejects.toThrow(/overconstrained/);
    expect(alwaysFailGum).toHaveBeenCalledTimes(2);
    expect(alwaysFailConstraints).toEqual([expectedPrimaryConstraints, { audio: true }]);
    expect(failFallbackRec.isRecording).toBe(false);

    // Non-fallback permission denial (NotAllowedError) does NOT retry getUserMedia
    const deniedGum = vi.fn(async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    });
    const deniedRec = new VoiceRecorder({
      getUserMedia: deniedGum,
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    await expect(deniedRec.start()).rejects.toThrow(/未获得麦克风权限/);
    expect(deniedGum).toHaveBeenCalledTimes(1);
    expect(deniedRec.isRecording).toBe(false);

    // Race 1: cancel() while 1st getUserMedia is pending, then 1st rejects with NotReadableError
    // -> MUST NOT trigger 2nd fallback call AND MUST silently resolve (no stale error leak)
    let rejectFirstPending!: (err: unknown) => void;
    const cancelOnFirstGum = vi.fn(
      (_constraints: MediaStreamConstraints) =>
        new Promise<MediaStreamLike>((_res, rej) => {
          rejectFirstPending = rej;
        })
    );
    const cancelFirstRec = new VoiceRecorder({
      getUserMedia: cancelOnFirstGum,
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    const cancelFirstStartP = cancelFirstRec.start();
    cancelFirstRec.cancel();
    rejectFirstPending(new DOMException('Could not start audio source', 'NotReadableError'));
    await expect(cancelFirstStartP).resolves.toBeUndefined();
    expect(cancelOnFirstGum).toHaveBeenCalledTimes(1);
    expect(cancelFirstRec.isRecording).toBe(false);

    // Race 1b: stop() while 1st getUserMedia is pending ('not_started'), then 1st rejects with NotReadableError
    // -> MUST NOT trigger 2nd fallback call AND MUST silently resolve (no dual toast in UI)
    let rejectStopPending!: (err: unknown) => void;
    const stopOnFirstGum = vi.fn(
      (_constraints: MediaStreamConstraints) =>
        new Promise<MediaStreamLike>((_res, rej) => {
          rejectStopPending = rej;
        })
    );
    const stopFirstRec = new VoiceRecorder({
      getUserMedia: stopOnFirstGum,
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    const stopFirstStartP = stopFirstRec.start();
    expect(await stopFirstRec.stop()).toBeNull();
    expect(stopFirstRec.lastStopReason).toBe('not_started');
    rejectStopPending(new DOMException('Could not start audio source', 'NotReadableError'));
    await expect(stopFirstStartP).resolves.toBeUndefined();
    expect(stopOnFirstGum).toHaveBeenCalledTimes(1);
    expect(stopFirstRec.isRecording).toBe(false);

    // Race 2: cancel() while 2nd fallback getUserMedia({ audio: true }) is pending, then 2nd late-resolves
    // -> MUST immediately stop late-arriving MediaStreamTrack and keep isRecording === false
    let resolveFallbackPending!: (stream: MediaStreamLike) => void;
    let fallbackStarted!: () => void;
    const fallbackStartedP = new Promise<void>((res) => {
      fallbackStarted = res;
    });
    const lateFallbackTrackStop = vi.fn();
    const cancelOnSecondConstraints: MediaStreamConstraints[] = [];
    const cancelOnSecondGum = vi.fn((constraints: MediaStreamConstraints) => {
      cancelOnSecondConstraints.push(constraints);
      if (cancelOnSecondConstraints.length === 1) {
        return Promise.reject(new DOMException('Could not start audio source', 'NotReadableError'));
      }
      fallbackStarted();
      return new Promise<MediaStreamLike>((res) => {
        resolveFallbackPending = res;
      });
    });
    const cancelSecondRec = new VoiceRecorder({
      getUserMedia: cancelOnSecondGum,
      MediaRecorderCtor: ErroringMediaRecorder,
    });
    const cancelSecondStartP = cancelSecondRec.start();
    await fallbackStartedP;
    expect(cancelOnSecondConstraints).toEqual([expectedPrimaryConstraints, { audio: true }]);
    cancelSecondRec.cancel();
    resolveFallbackPending({ getTracks: () => [{ stop: lateFallbackTrackStop }] });
    await expect(cancelSecondStartP).resolves.toBeUndefined();
    expect(lateFallbackTrackStop).toHaveBeenCalledTimes(1);
    expect(cancelSecondRec.isRecording).toBe(false);

    // 5. hardware.speak failure surfaces error
    const vcTtsFail = new AiVoiceChatController({
      estimateSpeakMs: () => 5,
      streamChat: async (_m, _c, opts) => {
        opts.onDelta('播报测试！');
        return '播报测试！';
      },
    });
    await expect(
      vcTtsFail.sendText('测播报失败', cfg, {
        isConnected: () => true,
        speak: async () => {
          throw new Error('BLE write failed');
        },
        showFace: async () => {},
      })
    ).rejects.toThrow(/BLE write failed/);

    // 6. Empty reply (e.g. only [mood:happy]) removes empty assistant bubble & throws friendly error
    const vcEmpty = new AiVoiceChatController({
      estimateSpeakMs: () => 5,
      streamChat: async (_m, _c, opts) => {
        opts.onDelta('[mood:happy]');
        return '[mood:happy]';
      },
    });
    await expect(vcEmpty.sendText('空回复测试', cfg, hw)).rejects.toThrow(/AI 返回内容为空/);
    expect(vcEmpty.snapshot.messages.filter((m) => m.role === 'assistant').length).toBe(0);

    // 7. Mid-stream SSE error clears queued TTS and aborts drainPromise immediately (never waits 10s!)
    const startedAt = Date.now();
    const vcMidErr = new AiVoiceChatController({
      estimateSpeakMs: () => 10_000,
      streamChat: async (_m, _c, opts) => {
        opts.onDelta('第一句先入队啦！第二句也入队啦！');
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('SSE stream broke mid-flight');
      },
    });
    await expect(vcMidErr.sendText('中断测试', cfg, hw)).rejects.toThrow(/SSE stream broke/);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});
