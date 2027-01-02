export const MAX_RECORD_DURATION_MS = 30_000;
export const MIN_RECORD_DURATION_MS = 350;
export const DEFAULT_STOP_TIMEOUT_MS = 1_500;

export type VoiceStopReason =
  | 'ok'
  | 'not_started'
  | 'too_short'
  | 'empty'
  | 'cancelled'
  | 'error'
  | 'timeout';

export interface MediaTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaTrackLike[];
}

export interface MediaRecorderLike {
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((ev: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((ev: { error?: Error }) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface MediaRecorderCtorLike {
  isTypeSupported?: (mimeType: string) => boolean;
  new (stream: MediaStreamLike, options?: { mimeType?: string }): MediaRecorderLike;
}

export interface VoiceRecorderDeps {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStreamLike>;
  MediaRecorderCtor?: MediaRecorderCtorLike;
  maxDurationMs?: number;
  minDurationMs?: number;
  stopTimeoutMs?: number;
  now?: () => number;
}

export interface RecordedAudioResult {
  blob: Blob;
  durationMs: number;
  autoStopped: boolean;
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Encode mono Float32 PCM samples into standard 16-bit PCM WAV Blob (universally accepted by
 * DashScope, SiliconFlow, Zhipu, and OpenAI-compatible ASR endpoints).
 */
export function encodePcmToWav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function downsampleMono(
  channelData: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (fromRate <= toRate || toRate <= 0) {
    return channelData;
  }
  const ratio = fromRate / toRate;
  const newLength = Math.max(1, Math.floor(channelData.length / ratio));
  const out = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(channelData.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += channelData[j];
      count++;
    }
    out[i] = count > 0 ? sum / count : channelData[start] ?? 0;
  }
  return out;
}

export function inferAudioFormat(mimeType: string): { ext: string; format: string } {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('wav')) return { ext: 'wav', format: 'wav' };
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) {
    return { ext: 'm4a', format: 'm4a' };
  }
  if (lower.includes('ogg')) return { ext: 'ogg', format: 'ogg' };
  if (lower.includes('mpeg') || lower.includes('mp3')) return { ext: 'mp3', format: 'mp3' };
  return { ext: 'webm', format: 'webm' };
}

/**
 * Decode recorded MediaRecorder blob to 16kHz mono WAV when Web Audio is available,
 * gracefully falling back to the original blob if decoding is unsupported.
 */
export async function convertAudioBlobToWav(
  blob: Blob
): Promise<{ blob: Blob; filename: string; format: string }> {
  const inferred = inferAudioFormat(blob.type);
  if (inferred.format === 'wav') {
    return { blob, filename: 'speech.wav', format: 'wav' };
  }

  const AudioCtx =
    typeof window !== 'undefined'
      ? (window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;

  if (!AudioCtx) {
    return { blob, filename: `speech.${inferred.ext}`, format: inferred.format };
  }

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx();
    const arrayBuf = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    const mono = new Float32Array(decoded.length);
    const channels = decoded.numberOfChannels;
    for (let c = 0; c < channels; c++) {
      const ch = decoded.getChannelData(c);
      for (let i = 0; i < decoded.length; i++) {
        mono[i] += ch[i] / channels;
      }
    }
    const targetRate = 16000;
    const samples =
      decoded.sampleRate > targetRate
        ? downsampleMono(mono, decoded.sampleRate, targetRate)
        : mono;
    const outRate = decoded.sampleRate > targetRate ? targetRate : decoded.sampleRate;
    const wavBlob = encodePcmToWav(samples, outRate);
    return { blob: wavBlob, filename: 'speech.wav', format: 'wav' };
  } catch {
    return { blob, filename: `speech.${inferred.ext}`, format: inferred.format };
  } finally {
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }
}

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
] as const;

export class VoiceRecorder {
  private readonly getUserMediaFn:
    | ((constraints: MediaStreamConstraints) => Promise<MediaStreamLike>)
    | null;
  private readonly MediaRecorderCtor: MediaRecorderCtorLike | null;
  private readonly maxDurationMs: number;
  private readonly minDurationMs: number;
  private readonly stopTimeoutMs: number;
  private readonly now: () => number;

  private sessionGen = 0;
  private stream: MediaStreamLike | null = null;
  private recorder: MediaRecorderLike | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private autoStopTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private stopPromise: Promise<RecordedAudioResult | null> | null = null;
  private resolveStop: ((res: RecordedAudioResult | null) => void) | null = null;
  private autoStopped = false;
  private recording = false;
  private stopping = false;
  private _lastStopReason: VoiceStopReason | null = null;

  constructor(deps: VoiceRecorderDeps = {}) {
    this.getUserMediaFn =
      deps.getUserMedia ??
      (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia
        ? (c) => navigator.mediaDevices.getUserMedia(c)
        : null);
    this.MediaRecorderCtor =
      deps.MediaRecorderCtor ??
      (typeof MediaRecorder !== 'undefined'
        ? (MediaRecorder as unknown as MediaRecorderCtorLike)
        : null);
    this.maxDurationMs = deps.maxDurationMs ?? MAX_RECORD_DURATION_MS;
    this.minDurationMs = deps.minDurationMs ?? MIN_RECORD_DURATION_MS;
    this.stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  get isSupported(): boolean {
    return Boolean(this.getUserMediaFn && this.MediaRecorderCtor);
  }

  get isRecording(): boolean {
    return this.recording;
  }

  get lastStopReason(): VoiceStopReason | null {
    return this._lastStopReason;
  }

  async start(opts?: {
    onTick?: (elapsedMs: number) => void;
    onAutoStop?: (result: RecordedAudioResult | null) => void;
    onError?: (err: Error) => void;
  }): Promise<void> {
    if (!this.getUserMediaFn || !this.MediaRecorderCtor) {
      throw new Error('当前环境不支持麦克风录音，请使用底部输入框或系统输入法语音输入');
    }

    // Cancel any leftover session first
    this.cancel();
    const myGen = ++this.sessionGen;
    this.recording = true;
    this.stopping = false;
    this.autoStopped = false;
    this.chunks = [];
    this._lastStopReason = null;

    let stream: MediaStreamLike | null = null;
    try {
      try {
        stream = await this.getUserMediaFn({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch (firstErr) {
        const errName =
          firstErr instanceof DOMException || firstErr instanceof Error ? firstErr.name : '';
        const shouldFallback =
          errName === 'NotReadableError' || errName === 'OverconstrainedError';
        if (!shouldFallback || myGen !== this.sessionGen) {
          throw firstErr;
        }
        // Fallback to plain `{ audio: true }` for domestic Android ROM compatibility
        stream = await this.getUserMediaFn({ audio: true });
      }

      // If cancel() or another start() happened while waiting for permission prompt,
      // IMMEDIATELY release the late-arriving microphone tracks!
      if (myGen !== this.sessionGen) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {}
        }
        return;
      }

      this.stream = stream;
      const mime = this.pickMimeType();
      const rec = new this.MediaRecorderCtor(stream, mime ? { mimeType: mime } : undefined);
      this.recorder = rec;
      this.startedAt = this.now();

      this.stopPromise = new Promise<RecordedAudioResult | null>((resolve) => {
        this.resolveStop = resolve;
      });

      rec.ondataavailable = (ev) => {
        if (myGen !== this.sessionGen) return;
        if (ev.data && ev.data.size > 0) {
          this.chunks.push(ev.data);
        }
      };

      rec.onerror = (ev) => {
        if (myGen !== this.sessionGen) return;
        const wasAuto = this.autoStopped;
        const resolver = this.resolveStop;
        this._lastStopReason = 'error';
        this.cleanupTracksAndTimers();
        resolver?.(null);
        if (wasAuto) {
          opts?.onAutoStop?.(null);
        } else {
          const err = ev?.error instanceof Error ? ev.error : new Error('麦克风录音异常中断，请重试');
          opts?.onError?.(err);
        }
      };

      rec.onstop = () => {
        if (myGen !== this.sessionGen) return;
        const durationMs = Math.max(0, this.now() - this.startedAt);
        const wasAuto = this.autoStopped;
        const mimeType = rec.mimeType || mime || 'audio/webm';
        const blob = new Blob(this.chunks, { type: mimeType });
        const resolver = this.resolveStop;
        this.cleanupTracksAndTimers();

        const valid =
          blob.size > 0 && durationMs >= this.minDurationMs
            ? { blob, durationMs, autoStopped: wasAuto }
            : null;
        this._lastStopReason = valid
          ? 'ok'
          : durationMs < this.minDurationMs
            ? 'too_short'
            : 'empty';
        resolver?.(valid);
        if (wasAuto) {
          opts?.onAutoStop?.(valid);
        }
      };

      rec.start(200);

      if (opts?.onTick) {
        this.tickTimer = setInterval(() => {
          if (myGen !== this.sessionGen || !this.recording) return;
          opts.onTick?.(Math.min(this.maxDurationMs, Math.max(0, this.now() - this.startedAt)));
        }, 200);
      }

      this.maxTimer = setTimeout(() => {
        if (myGen !== this.sessionGen || !this.recording || this.stopping) return;
        this.stopping = true;
        this.autoStopped = true;
        this.clearRecordingTimers();
        if (!this.stopRecorderSafely()) {
          if (myGen === this.sessionGen) {
            this.sessionGen++;
            const resolver = this.resolveStop;
            this._lastStopReason = 'error';
            this.cleanupTracksAndTimers();
            resolver?.(null);
            opts?.onAutoStop?.(null);
          }
          return;
        }
        // Guard against hung MediaRecorder.onstop on 30s auto-stop
        if (myGen === this.sessionGen && this.recording) {
          this.autoStopTimeoutTimer = setTimeout(() => {
            if (myGen !== this.sessionGen) return;
            this.sessionGen++;
            const resolver = this.resolveStop;
            this._lastStopReason = 'timeout';
            this.cleanupTracksAndTimers();
            resolver?.(null);
            opts?.onAutoStop?.(null);
          }, this.stopTimeoutMs);
        }
      }, this.maxDurationMs);
    } catch (err) {
      if (stream) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {}
        }
      }
      // If cancel()/stop() or a newer start() already invalidated this session while
      // awaiting getUserMedia, silently return (matching late-resolve behavior above)
      // instead of leaking a stale error or clobbering the newer session.
      if (myGen !== this.sessionGen) {
        return;
      }
      this.cleanupTracksAndTimers();
      if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        throw new Error('未获得麦克风权限，请在系统设置中允许录音或改用底部输入框');
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  async stop(): Promise<RecordedAudioResult | null> {
    if (!this.recording) {
      return null;
    }
    const stopGen = this.sessionGen;
    const pending = this.stopPromise;
    if (!this.recorder || !pending) {
      // Stopped while getUserMedia was still resolving -> invalidate & release on arrival
      this.cancel();
      this._lastStopReason = 'not_started';
      return null;
    }
    // Clear maxTimer/tickTimer immediately before stopping so 30s auto-stop cannot race with async onstop.
    // Also clear autoStopped so manual stop() owns delivery and onAutoStop does not duplicate it.
    this.clearRecordingTimers();
    this.autoStopped = false;
    if (!this.stopping) {
      this.stopping = true;
      if (!this.stopRecorderSafely()) {
        // Recorder was already inactive or rec.stop() threw (e.g. Android WebView InvalidStateError)
        if (stopGen === this.sessionGen) {
          this.sessionGen++;
          const resolver = this.resolveStop;
          this._lastStopReason = 'error';
          this.cleanupTracksAndTimers();
          resolver?.(null);
        }
        return null;
      }
    }
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      const timedOut = Symbol('voice_stop_timeout');
      const res = await Promise.race([
        pending,
        new Promise<typeof timedOut>((resolve) => {
          timeoutId = setTimeout(() => resolve(timedOut), this.stopTimeoutMs);
        }),
      ]);
      if (res === timedOut) {
        if (stopGen === this.sessionGen) {
          this.sessionGen++;
          const resolver = this.resolveStop;
          this._lastStopReason = 'timeout';
          this.cleanupTracksAndTimers();
          resolver?.(null);
        }
        return null;
      }
      return res;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (stopGen === this.sessionGen) {
        this.cleanupTracksAndTimers();
      }
    }
  }

  cancel(): void {
    this.sessionGen++;
    const resolver = this.resolveStop;
    this.stopRecorderSafely();
    this._lastStopReason = 'cancelled';
    this.cleanupTracksAndTimers();
    resolver?.(null);
  }

  private pickMimeType(): string | undefined {
    const isSupported = this.MediaRecorderCtor?.isTypeSupported;
    if (typeof isSupported !== 'function') return undefined;
    for (const mime of PREFERRED_MIME_TYPES) {
      try {
        if (isSupported.call(this.MediaRecorderCtor, mime)) {
          return mime;
        }
      } catch {
        // continue
      }
    }
    return undefined;
  }

  private stopRecorderSafely(): boolean {
    const rec = this.recorder;
    if (!rec || rec.state === 'inactive') {
      return false;
    }
    try {
      rec.stop();
      return true;
    } catch {
      return false;
    }
  }

  private clearRecordingTimers(): void {
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.autoStopTimeoutTimer) {
      clearTimeout(this.autoStopTimeoutTimer);
      this.autoStopTimeoutTimer = null;
    }
  }

  private cleanupTracksAndTimers(): void {
    this.recording = false;
    this.stopping = false;
    this.clearRecordingTimers();
    if (this.autoStopTimeoutTimer) {
      clearTimeout(this.autoStopTimeoutTimer);
      this.autoStopTimeoutTimer = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
    this.recorder = null;
    this.chunks = [];
    this.resolveStop = null;
    this.stopPromise = null;
  }
}
