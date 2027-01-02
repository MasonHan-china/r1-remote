import {
  streamChatCompletion,
  transcribeAudio,
  type ChatMessage,
} from './client';
import {
  getAiPersona,
  isAiConfigReady,
  redactSecret,
  type AiByokConfig,
} from './config';
import { StreamingReplyParser } from './streamParser';
import { estimateSegmentSpeakMs } from '../tts/longTts';

export type AiChatPhase = 'idle' | 'recording' | 'transcribing' | 'thinking' | 'speaking';

export interface AiChatBubble {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  personaId?: string;
  moodFace?: string | null;
  streaming?: boolean;
}

export interface AiChatSnapshot {
  phase: AiChatPhase;
  personaId: string;
  messages: readonly AiChatBubble[];
  spokenSegments: number;
  currentSpeechPreview: string;
  lastMoodFace: string | null;
}

export interface AiHardwareBridge {
  isConnected: () => boolean;
  speak: (text: string, voice: string) => Promise<void>;
  showFace: (faceId: string) => Promise<void>;
  wiggleCelebrate?: () => Promise<void>;
  stopWiggle?: () => Promise<void> | void;
  resetSpeechIfSafe?: () => Promise<void>;
}

export interface AiChatControllerDeps {
  transcribe?: typeof transcribeAudio;
  streamChat?: typeof streamChatCompletion;
  estimateSpeakMs?: (segmentText: string) => number;
  waitLastSegment?: boolean;
  maxHistoryTurns?: number;
}

function abortableWait(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function makeBubbleId(): string {
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export class AiVoiceChatController {
  private readonly transcribeFn: typeof transcribeAudio;
  private readonly streamChatFn: typeof streamChatCompletion;
  private readonly estimateSpeakMs: (segmentText: string) => number;
  private readonly waitLastSegment: boolean;
  private readonly maxHistoryTurns: number;

  private epoch = 0;
  private activeAbort: AbortController | null = null;
  private pendingStopWiggle: Promise<void> | null = null;
  private pendingResetOnStop = false;
  private phase: AiChatPhase = 'idle';
  private personaId = 'encyclopedia';
  private bubbles: AiChatBubble[] = [];
  private history: ChatMessage[] = [];
  private spokenSegments = 0;
  private speechDispatchedThisTurn = false;
  private currentSpeechPreview = '';
  private lastMoodFace: string | null = null;
  private listeners = new Set<(snap: AiChatSnapshot) => void>();

  constructor(deps: AiChatControllerDeps = {}) {
    this.transcribeFn = deps.transcribe ?? transcribeAudio;
    this.streamChatFn = deps.streamChat ?? streamChatCompletion;
    this.estimateSpeakMs = deps.estimateSpeakMs ?? ((seg) => estimateSegmentSpeakMs(seg));
    this.waitLastSegment = deps.waitLastSegment ?? true;
    this.maxHistoryTurns = deps.maxHistoryTurns ?? 6;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  get isBusy(): boolean {
    return this.phase !== 'idle';
  }

  get snapshot(): AiChatSnapshot {
    return {
      phase: this.phase,
      personaId: this.personaId,
      messages: this.bubbles.map((b) => ({ ...b })),
      spokenSegments: this.spokenSegments,
      currentSpeechPreview: this.currentSpeechPreview,
      lastMoodFace: this.lastMoodFace,
    };
  }

  onChange(cb: (snap: AiChatSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  setPersona(personaId: string): void {
    const valid = getAiPersona(personaId).id;
    if (this.personaId === valid) return;
    this.personaId = valid;
    this.emit();
  }

  setRecordingState(recording: boolean, hardware?: AiHardwareBridge): void {
    if (recording) {
      // Starting a new voice recording interrupts any ongoing AI turn & silences R1 immediately
      this.stop({ sendResetIfSafe: true, hardware });
      this.phase = 'recording';
      this.emit();
    } else if (this.phase === 'recording') {
      this.phase = 'idle';
      this.emit();
    }
  }

  /**
   * Immediately abort any in-flight ASR, SSE LLM stream, wiggle animation, or queued 0x43 TTS playback.
   * Monotonic epoch guarantees late async callbacks cannot emit ghost writes or mutate state.
   */
  stop(opts?: { sendResetIfSafe?: boolean; hardware?: AiHardwareBridge }): boolean {
    const wasActive = this.phase !== 'idle' || this.activeAbort !== null;
    const hadSpeech = this.phase === 'speaking' || this.speechDispatchedThisTurn;
    const stopEpoch = ++this.epoch;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.phase = 'idle';
    this.speechDispatchedThisTurn = false;
    this.currentSpeechPreview = '';
    let clearedStreaming = false;
    for (const b of this.bubbles) {
      if (b.streaming) {
        b.streaming = false;
        clearedStreaming = true;
      }
    }
    if (wasActive || clearedStreaming) {
      this.emit();
    }

    const stopWiggleResult = opts?.hardware?.stopWiggle?.();
    const stopWigglePromise =
      stopWiggleResult && typeof (stopWiggleResult as Promise<void>).then === 'function'
        ? (stopWiggleResult as Promise<void>).catch(() => {})
        : null;
    if (stopWigglePromise) {
      const tracked = stopWigglePromise.finally(() => {
        if (this.pendingStopWiggle === tracked) {
          this.pendingStopWiggle = null;
        }
      });
      this.pendingStopWiggle = tracked;
    }

    const activeWiggleWait = stopWigglePromise ?? this.pendingStopWiggle;
    if (!opts?.hardware?.isConnected()) {
      this.pendingResetOnStop = false;
    } else if (opts?.sendResetIfSafe && (hadSpeech || this.pendingResetOnStop)) {
      const runReset = () => {
        if (this.epoch !== stopEpoch || !opts.hardware?.isConnected()) return;
        this.pendingResetOnStop = false;
        void opts.hardware.resetSpeechIfSafe?.().catch(() => {});
      };
      if (activeWiggleWait) {
        this.pendingResetOnStop = true;
        void activeWiggleWait.then(runReset);
      } else {
        this.pendingResetOnStop = false;
        runReset();
      }
    }
    return wasActive;
  }

  private async waitForPendingHardwareStop(
    needsReset: boolean,
    hardware: AiHardwareBridge,
    myEpoch: number,
    signal: AbortSignal
  ): Promise<boolean> {
    const isStale = () => myEpoch !== this.epoch || signal.aborted;
    const pendingWiggle = this.pendingStopWiggle;
    if (pendingWiggle) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        void pendingWiggle.finally(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      if (isStale()) return false;
    }
    if (needsReset && hardware.isConnected()) {
      this.pendingResetOnStop = false;
      if (hardware.resetSpeechIfSafe) {
        await hardware.resetSpeechIfSafe().catch(() => {});
        if (isStale()) return false;
      }
    } else if (needsReset) {
      this.pendingResetOnStop = false;
    }
    return !isStale();
  }

  clearHistory(hardware?: AiHardwareBridge): void {
    this.stop({ sendResetIfSafe: true, hardware });
    this.bubbles = [];
    this.history = [];
    this.spokenSegments = 0;
    this.lastMoodFace = null;
    this.emit();
  }

  async sendText(
    userText: string,
    config: AiByokConfig,
    hardware: AiHardwareBridge
  ): Promise<'completed' | 'aborted'> {
    const trimmed = userText.trim();
    if (!trimmed) {
      throw new Error('请输入想问小帮 R1 的话');
    }
    if (!isAiConfigReady(config)) {
      throw new Error('请先点击右上角「配置 AI Key」填写服务商、模型与 API Key');
    }

    const wasActive = this.stop({ sendResetIfSafe: false, hardware });
    const needsReset = wasActive || this.pendingResetOnStop;
    const myEpoch = ++this.epoch;
    const ctrl = new AbortController();
    this.activeAbort = ctrl;

    try {
      return await this.runTurnWithText(trimmed, config, hardware, myEpoch, ctrl, needsReset);
    } finally {
      if (this.activeAbort === ctrl) {
        this.activeAbort = null;
      }
      this.resetToIdleIfCurrent(myEpoch);
    }
  }

  async sendVoiceBlob(
    audioBlob: Blob,
    config: AiByokConfig,
    hardware: AiHardwareBridge
  ): Promise<{ status: 'completed' | 'aborted'; transcript: string }> {
    if (!isAiConfigReady(config)) {
      throw new Error('请先点击「配置 AI Key」填写服务商与密钥');
    }

    const wasActive = this.stop({ sendResetIfSafe: false, hardware });
    const needsReset = wasActive || this.pendingResetOnStop;
    const myEpoch = ++this.epoch;
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    this.phase = 'transcribing';
    this.currentSpeechPreview = '正在识别你说的话...';
    this.emit();

    try {
      if (needsReset || this.pendingStopWiggle) {
        const ready = await this.waitForPendingHardwareStop(needsReset, hardware, myEpoch, ctrl.signal);
        if (!ready) {
          return { status: 'aborted', transcript: '' };
        }
      }
      if (hardware.isConnected()) {
        void hardware.showFace('wow').catch(() => {});
      }
      const transcript = await this.transcribeFn(audioBlob, config, { signal: ctrl.signal });
      if (myEpoch !== this.epoch || ctrl.signal.aborted) {
        return { status: 'aborted', transcript: '' };
      }
      const status = await this.runTurnWithText(transcript, config, hardware, myEpoch, ctrl, false);
      return { status, transcript };
    } catch (err) {
      if (myEpoch !== this.epoch || ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return { status: 'aborted', transcript: '' };
      }
      throw new Error(redactSecret(err instanceof Error ? err.message : String(err), config.apiKey));
    } finally {
      if (this.activeAbort === ctrl) {
        this.activeAbort = null;
      }
      this.resetToIdleIfCurrent(myEpoch);
    }
  }

  private resetToIdleIfCurrent(myEpoch: number): void {
    if (myEpoch === this.epoch) {
      this.speechDispatchedThisTurn = false;
      if (this.phase !== 'idle') {
        this.phase = 'idle';
        this.currentSpeechPreview = '';
        this.emit();
      }
    }
  }

  private async runTurnWithText(
    userText: string,
    config: AiByokConfig,
    hardware: AiHardwareBridge,
    myEpoch: number,
    ctrl: AbortController,
    needsReset = false
  ): Promise<'completed' | 'aborted'> {
    const persona = getAiPersona(this.personaId);
    const isStale = () => myEpoch !== this.epoch || ctrl.signal.aborted;

    const userBubble: AiChatBubble = {
      id: makeBubbleId(),
      role: 'user',
      text: userText,
    };
    const assistantBubble: AiChatBubble = {
      id: makeBubbleId(),
      role: 'assistant',
      text: '',
      personaId: persona.id,
      moodFace: null,
      streaming: true,
    };

    this.bubbles.push(userBubble, assistantBubble);
    if (this.bubbles.length > 24) {
      this.bubbles = this.bubbles.slice(-24);
    }

    this.phase = 'thinking';
    this.spokenSegments = 0;
    this.currentSpeechPreview = '小帮正在思考...';
    this.emit();

    if (needsReset || this.pendingStopWiggle) {
      const ready = await this.waitForPendingHardwareStop(needsReset, hardware, myEpoch, ctrl.signal);
      if (!ready) {
        assistantBubble.streaming = false;
        this.bubbles = this.bubbles.filter((b) => b.id !== assistantBubble.id);
        this.emit();
        return 'aborted';
      }
    }

    if (hardware.isConnected()) {
      void hardware.showFace('wow').catch(() => {});
    }

    const messagesToSend: ChatMessage[] = [
      { role: 'system', content: persona.systemPrompt },
      ...this.history.slice(-this.maxHistoryTurns * 2),
      { role: 'user', content: userText },
    ];

    const parser = new StreamingReplyParser({ voice: persona.voice });
    const ttsQueue: string[] = [];
    let ttsError: Error | null = null;
    let ttsDraining = false;
    let moodApplied = false;
    let streamFinished = false;
    let wakeQueue: (() => void) | null = null;

    const notifyQueue = () => {
      if (wakeQueue) {
        const fn = wakeQueue;
        wakeQueue = null;
        fn();
      }
    };

    const waitForQueueItem = () =>
      new Promise<void>((resolve) => {
        if (ttsQueue.length > 0 || streamFinished || isStale()) {
          resolve();
          return;
        }
        const onAbort = () => {
          if (wakeQueue === done) wakeQueue = null;
          resolve();
        };
        const done = () => {
          ctrl.signal.removeEventListener('abort', onAbort);
          resolve();
        };
        wakeQueue = done;
        ctrl.signal.addEventListener('abort', onAbort, { once: true });
      });

    const applyMoodAndOptionalWiggle = async (faceId: string) => {
      if (moodApplied || isStale()) return;
      moodApplied = true;
      this.lastMoodFace = faceId;
      assistantBubble.moodFace = faceId;
      this.emit();
      if (!hardware.isConnected()) return;
      await hardware.showFace(faceId).catch(() => {});
      if (config.wiggleOnSpeak && hardware.wiggleCelebrate && !isStale() && hardware.isConnected()) {
        await hardware.wiggleCelebrate().catch(() => {});
      }
    };

    const drainLoop = async () => {
      if (ttsDraining) return;
      ttsDraining = true;
      try {
        while (!isStale()) {
          if (ttsQueue.length === 0) {
            if (streamFinished) break;
            await waitForQueueItem();
            continue;
          }
          const seg = ttsQueue.shift()!;
          if (isStale()) break;

          const targetFace = parser.mood ?? persona.defaultMoodFace;
          if (!moodApplied) {
            await applyMoodAndOptionalWiggle(targetFace);
            if (isStale()) break;
          }

          if (hardware.isConnected()) {
            this.phase = 'speaking';
            this.speechDispatchedThisTurn = true;
            this.spokenSegments++;
            this.currentSpeechPreview = seg;
            this.emit();

            try {
              await hardware.speak(seg, persona.voice);
            } catch (err) {
              if (!isStale()) {
                ttsError = err instanceof Error ? err : new Error(String(err));
              }
              break;
            }
            if (isStale()) break;

            // Wait estimated playback duration so R1 finishes speaking cleanly and Stop button stays available
            const hasMoreExpected = ttsQueue.length > 0 || !streamFinished;
            if (hasMoreExpected || this.waitLastSegment) {
              const ms = this.estimateSpeakMs(seg);
              const ok = await abortableWait(ms, ctrl.signal);
              if (!ok || isStale()) break;
            }
          } else {
            // Offline screen preview: stay in thinking phase, never misreport robot speech
            this.currentSpeechPreview = seg;
            this.emit();
          }
        }
      } finally {
        ttsDraining = false;
      }
    };

    const drainPromise = drainLoop();

    try {
      await this.streamChatFn(messagesToSend, config, {
        signal: ctrl.signal,
        onDelta: (delta) => {
          if (isStale()) return;
          const res = parser.push(delta);
          assistantBubble.text = res.displayText;
          if (res.newMoodDetected && res.mood) {
            assistantBubble.moodFace = res.mood;
          }
          if (res.emittedSentences.length > 0) {
            ttsQueue.push(...res.emittedSentences);
            notifyQueue();
          }
          this.emit();
        },
      });

      if (!isStale()) {
        const finalRes = parser.flush();
        assistantBubble.text = finalRes.displayText;
        if (finalRes.mood) {
          assistantBubble.moodFace = finalRes.mood;
        }
        if (finalRes.emittedSentences.length > 0) {
          ttsQueue.push(...finalRes.emittedSentences);
        }
      }
    } catch (err) {
      const wasAborted =
        isStale() || (err instanceof DOMException && err.name === 'AbortError');
      streamFinished = true;
      ttsQueue.length = 0;
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
      notifyQueue();
      await drainPromise.catch(() => {});
      assistantBubble.streaming = false;
      if (!assistantBubble.text) {
        this.bubbles = this.bubbles.filter((b) => b.id !== assistantBubble.id);
      }
      this.emit();
      if (wasAborted) {
        return 'aborted';
      }
      throw new Error(redactSecret(err instanceof Error ? err.message : String(err), config.apiKey));
    }

    streamFinished = true;
    const finalReply = parser.displayText;
    if (!isStale() && !finalReply) {
      ttsQueue.length = 0;
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
      notifyQueue();
      await drainPromise.catch(() => {});
      this.bubbles = this.bubbles.filter((b) => b.id !== assistantBubble.id);
      this.phase = 'idle';
      this.speechDispatchedThisTurn = false;
      this.currentSpeechPreview = '';
      this.emit();
      throw new Error('AI 返回内容为空，请稍后重试');
    }

    assistantBubble.streaming = false;
    if (!isStale() && finalReply) {
      this.history.push(
        { role: 'user', content: userText },
        { role: 'assistant', content: finalReply }
      );
      if (this.history.length > this.maxHistoryTurns * 2) {
        this.history = this.history.slice(-this.maxHistoryTurns * 2);
      }
    }
    this.emit();

    notifyQueue();
    await drainPromise;

    if (isStale()) {
      this.emit();
      return 'aborted';
    }

    if (finalReply && !moodApplied) {
      await applyMoodAndOptionalWiggle(parser.mood ?? persona.defaultMoodFace);
    }

    this.phase = 'idle';
    this.speechDispatchedThisTurn = false;
    this.currentSpeechPreview = '';
    this.emit();

    if (ttsError) {
      throw ttsError;
    }
    return 'completed';
  }

  private emit(): void {
    const snap = this.snapshot;
    for (const cb of this.listeners) {
      cb(snap);
    }
  }
}
