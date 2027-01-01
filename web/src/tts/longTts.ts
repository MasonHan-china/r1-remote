import {
  MAX_FRAGMENTED_PAYLOAD_BYTES,
  MAX_LONG_TTS_CHARS,
  SAFE_TTS_SEGMENT_BYTES,
  utf8ByteLength,
} from '../protocol/blufi';

export interface SplitTtsOptions {
  voice?: string;
  maxSegmentBytes?: number;
}

export interface LongTtsProgress {
  active: boolean;
  currentIndex: number;
  total: number;
  currentText: string;
  voice: string;
}

export const IDLE_LONG_TTS_PROGRESS: Readonly<LongTtsProgress> = Object.freeze({
  active: false,
  currentIndex: 0,
  total: 0,
  currentText: '',
  voice: '',
});

const STRONG_PUNCT = new Set(['。', '！', '？', '；', '!', '?', ';']);
const CLOSING_PUNCT = new Set(['”', '’', '」', '』', '）', ')', ']']);
const CLAUSE_PUNCT = new Set(['，', '、', '：', ',', ':', '…']);
const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
const ASCII_PUNCT_SPACE_AFTER = new Set(['.', '!', '?', ';', ',', ':']);
const ASCII_OPEN_RE = /^[A-Za-z0-9("'\[]$/;
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const STRONG_PAUSE_RE = /[。！？；!?;.\n]/;
const MINOR_PAUSE_RE = /[，、：,:…]/;

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _ch of text) {
    count++;
  }
  return count;
}

function hardSplitByUtf8CodePoint(text: string, maxBytes: number): string[] {
  const out: string[] = [];
  let buf = '';
  let bufBytes = 0;
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (bufBytes + chBytes > maxBytes && buf.length > 0) {
      const piece = buf.trim();
      if (piece) out.push(piece);
      buf = ch;
      bufBytes = chBytes;
    } else {
      buf += ch;
      bufBytes += chBytes;
    }
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

function splitBySpaceOrCodePoint(text: string, maxBytes: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= 1) {
    return hardSplitByUtf8CodePoint(text, maxBytes);
  }
  const out: string[] = [];
  let buf = '';
  for (const word of words) {
    if (utf8ByteLength(word) > maxBytes) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      out.push(...hardSplitByUtf8CodePoint(word, maxBytes));
    } else if (!buf) {
      buf = word;
    } else if (utf8ByteLength(`${buf} ${word}`) <= maxBytes) {
      buf = `${buf} ${word}`;
    } else {
      out.push(buf);
      buf = word;
    }
  }
  if (buf) out.push(buf);
  return out;
}

function splitByClausePunct(text: string): string[] {
  const units: string[] = [];
  const chars = Array.from(text);
  let start = 0;
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    const isDashPair = ch === '—' && chars[i + 1] === '—';
    if (CLAUSE_PUNCT.has(ch) || isDashPair) {
      let j = i + (isDashPair ? 2 : 1);
      while (j < chars.length && (CLAUSE_PUNCT.has(chars[j]) || CLOSING_PUNCT.has(chars[j]))) {
        j++;
      }
      const seg = chars.slice(start, j).join('').trim();
      if (seg) units.push(seg);
      start = j;
      i = j;
    } else {
      i++;
    }
  }
  if (start < chars.length) {
    const tail = chars.slice(start).join('').trim();
    if (tail) units.push(tail);
  }
  return units;
}

function splitOversizedSentence(sentence: string, maxBytes: number): string[] {
  if (utf8ByteLength(sentence) <= maxBytes) {
    const trimmed = sentence.trim();
    return trimmed ? [trimmed] : [];
  }

  const clauses = splitByClausePunct(sentence);
  if (clauses.length > 1) {
    const packed: string[] = [];
    let buf = '';
    for (const clause of clauses) {
      if (utf8ByteLength(clause) > maxBytes) {
        if (buf) {
          packed.push(buf);
          buf = '';
        }
        packed.push(...splitBySpaceOrCodePoint(clause, maxBytes));
      } else if (!buf) {
        buf = clause;
      } else {
        const candidate = joinUnits(buf, false, clause);
        if (utf8ByteLength(candidate) <= maxBytes) {
          buf = candidate;
        } else {
          packed.push(buf);
          buf = clause;
        }
      }
    }
    if (buf) packed.push(buf);
    return packed;
  }

  return splitBySpaceOrCodePoint(sentence, maxBytes);
}

function splitByStrongSentences(text: string): Array<{ text: string; hadNewlineAfter: boolean }> {
  const units: Array<{ text: string; hadNewlineAfter: boolean }> = [];
  const chars = Array.from(text);
  let start = 0;
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    let isBreak = false;
    if (STRONG_PUNCT.has(ch) || ch === '\n') {
      isBreak = true;
    } else if (ch === '.') {
      const next = chars[i + 1];
      if (next === undefined || /\s/.test(next) || CLOSING_PUNCT.has(next)) {
        isBreak = true;
      }
    }

    if (isBreak) {
      let j = i + 1;
      let sawNewline = ch === '\n';
      while (j < chars.length) {
        const c = chars[j];
        if (c === '\n') {
          sawNewline = true;
          j++;
        } else if (STRONG_PUNCT.has(c) || CLOSING_PUNCT.has(c)) {
          j++;
        } else {
          break;
        }
      }
      const seg = chars.slice(start, j).join('').trim();
      if (seg) {
        units.push({ text: seg, hadNewlineAfter: sawNewline });
      }
      start = j;
      i = j;
    } else {
      i++;
    }
  }
  if (start < chars.length) {
    const tail = chars.slice(start).join('').trim();
    if (tail) {
      units.push({ text: tail, hadNewlineAfter: false });
    }
  }
  return units;
}

function joinUnits(prev: string, prevHadNewline: boolean, next: string): string {
  if (!prev) return next;
  const lastCh = prev[prev.length - 1];
  const firstCh = next[0];
  if (prevHadNewline && !STRONG_PUNCT.has(lastCh) && lastCh !== '.') {
    return `${prev}\n${next}`;
  }
  if (
    (ASCII_ALNUM_RE.test(lastCh) && ASCII_ALNUM_RE.test(firstCh)) ||
    (ASCII_PUNCT_SPACE_AFTER.has(lastCh) && ASCII_OPEN_RE.test(firstCh))
  ) {
    return `${prev} ${next}`;
  }
  return `${prev}${next}`;
}

/**
 * Split long text into UTF-8 byte-safe TTS segments:
 * Priority: strong sentence punctuation / newline -> clause punctuation -> whitespace -> Unicode code point.
 * Never truncates multi-byte Chinese characters or 4-byte emoji.
 */
export function splitTextIntoTtsSegments(text: string, opts: SplitTtsOptions = {}): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const voiceBytes = opts.voice ? utf8ByteLength(opts.voice.trim()) : 15;
  const maxByPayload = MAX_FRAGMENTED_PAYLOAD_BYTES - 2 - Math.min(64, Math.max(1, voiceBytes));
  const maxBytes = Math.min(opts.maxSegmentBytes ?? SAFE_TTS_SEGMENT_BYTES, maxByPayload);
  if (maxBytes < 4) {
    throw new RangeError(`分段字节上限无效: ${maxBytes}`);
  }

  if (utf8ByteLength(normalized) <= maxBytes) {
    return [normalized];
  }

  const units = splitByStrongSentences(normalized);
  const segments: string[] = [];
  let buf = '';
  let bufHadNewline = false;

  for (const unit of units) {
    if (utf8ByteLength(unit.text) > maxBytes) {
      if (buf) {
        segments.push(buf);
        buf = '';
        bufHadNewline = false;
      }
      segments.push(...splitOversizedSentence(unit.text, maxBytes));
    } else if (!buf) {
      buf = unit.text;
      bufHadNewline = unit.hadNewlineAfter;
    } else {
      const candidate = joinUnits(buf, bufHadNewline, unit.text);
      if (utf8ByteLength(candidate) <= maxBytes) {
        buf = candidate;
        bufHadNewline = unit.hadNewlineAfter;
      } else {
        segments.push(buf);
        buf = unit.text;
        bufHadNewline = unit.hadNewlineAfter;
      }
    }
  }
  if (buf) segments.push(buf);
  return segments;
}

/**
 * Estimate playback duration (ms) for one TTS segment on 小帮 R1 (cloud CosyVoice fetch + speech + buffer).
 * Deliberately slightly conservative so segment N+1 never cuts off the tail of segment N.
 */
export function estimateSegmentSpeakMs(segment: string): number {
  const trimmed = segment.trim();
  if (!trimmed) return 3000;

  let cjk = 0;
  let ascii = 0;
  let other = 0;
  let strongPauses = 0;
  let minorPauses = 0;

  for (const ch of trimmed) {
    if (CJK_CHAR_RE.test(ch)) {
      cjk++;
    } else if (ASCII_ALNUM_RE.test(ch)) {
      ascii++;
    } else if (STRONG_PAUSE_RE.test(ch)) {
      strongPauses++;
    } else if (MINOR_PAUSE_RE.test(ch)) {
      minorPauses++;
    } else if (!/\s/.test(ch)) {
      other++;
    }
  }

  const sec = 2.0 + cjk * 0.27 + ascii * 0.09 + other * 0.18 + strongPauses * 0.35 + minorPauses * 0.18;
  const clampedSec = Math.max(3.0, Math.min(60.0, sec));
  return Math.round(clampedSec * 1000);
}

export function estimateTotalLongSpeakSec(
  text: string,
  opts: SplitTtsOptions = {}
): { segments: string[]; totalSec: number } {
  const segments = splitTextIntoTtsSegments(text, opts);
  const totalMs = segments.reduce((acc, s) => acc + estimateSegmentSpeakMs(s), 0);
  return {
    segments,
    totalSec: Math.round((totalMs / 1000) * 10) / 10,
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface LongTtsPlayerOptions {
  estimateDurationMs?: (segment: string) => number;
  maxSegmentBytes?: number;
}

export type LongTtsResult = 'completed' | 'aborted';

/**
 * Epoch-guarded sequential long-TTS playback scheduler.
 * Guarantees zero re-entrancy and zero ghost continuation across restarts, manual stop,
 * emergency stop, sequencer runs, tab/page switches, and disconnects.
 */
export class LongTtsPlayer {
  private readonly estimateDurationMs: (segment: string) => number;
  private readonly maxSegmentBytes: number;
  private epoch = 0;
  private activeAbort: AbortController | null = null;
  private _progress: LongTtsProgress = { ...IDLE_LONG_TTS_PROGRESS };
  private listeners = new Set<(progress: LongTtsProgress) => void>();

  constructor(options: LongTtsPlayerOptions = {}) {
    this.estimateDurationMs = options.estimateDurationMs ?? estimateSegmentSpeakMs;
    this.maxSegmentBytes = options.maxSegmentBytes ?? SAFE_TTS_SEGMENT_BYTES;
  }

  get isPlaying(): boolean {
    return this._progress.active;
  }

  get progress(): LongTtsProgress {
    return { ...this._progress };
  }

  onProgress(cb: (progress: LongTtsProgress) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  stop(): boolean {
    const wasPlaying = this._progress.active || this.activeAbort !== null;
    this.epoch++;
    if (this.activeAbort) {
      const ctrl = this.activeAbort;
      this.activeAbort = null;
      ctrl.abort();
    }
    if (this._progress.active) {
      this.setProgress(IDLE_LONG_TTS_PROGRESS);
    }
    return wasPlaying;
  }

  async play(
    text: string,
    voice: string,
    sender: (
      segmentText: string,
      voice: string,
      meta: { index: number; total: number; signal: AbortSignal }
    ) => Promise<void>,
    opts: {
      waitLastSegment?: boolean;
      onSegmentSent?: (meta: { index: number; total: number; segmentText: string }) => void;
    } = {}
  ): Promise<LongTtsResult> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('播报文本不能为空');
    }
    const charCount = countCodePoints(trimmed);
    if (charCount > MAX_LONG_TTS_CHARS) {
      throw new RangeError(
        `长文本超出上限 ${MAX_LONG_TTS_CHARS} 字（当前 ${charCount} 字）`
      );
    }

    const segments = splitTextIntoTtsSegments(trimmed, {
      voice,
      maxSegmentBytes: this.maxSegmentBytes,
    });
    if (segments.length === 0) {
      throw new Error('播报文本不能为空');
    }

    // Atomically preempt any previous playback run via monotonic epoch + abort
    const myEpoch = ++this.epoch;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    const waitLast = opts.waitLastSegment ?? true;

    try {
      for (let i = 0; i < segments.length; i++) {
        if (myEpoch !== this.epoch || ctrl.signal.aborted) {
          return 'aborted';
        }
        const seg = segments[i];
        this.setProgress({
          active: true,
          currentIndex: i + 1,
          total: segments.length,
          currentText: seg,
          voice,
        });

        await sender(seg, voice, {
          index: i + 1,
          total: segments.length,
          signal: ctrl.signal,
        });
        if (myEpoch !== this.epoch || ctrl.signal.aborted) {
          return 'aborted';
        }
        opts.onSegmentSent?.({
          index: i + 1,
          total: segments.length,
          segmentText: seg,
        });

        if (i < segments.length - 1 || waitLast) {
          const delayMs = this.estimateDurationMs(seg);
          await abortableSleep(delayMs, ctrl.signal);
        }
      }
      return myEpoch === this.epoch && !ctrl.signal.aborted ? 'completed' : 'aborted';
    } catch (err) {
      if (myEpoch !== this.epoch || ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return 'aborted';
      }
      throw err;
    } finally {
      if (this.activeAbort === ctrl) {
        this.activeAbort = null;
      }
      if (myEpoch === this.epoch && this._progress.active) {
        this.setProgress(IDLE_LONG_TTS_PROGRESS);
      }
    }
  }

  private setProgress(next: Readonly<LongTtsProgress>): void {
    this._progress = { ...next };
    for (const cb of this.listeners) {
      cb(this.progress);
    }
  }
}
