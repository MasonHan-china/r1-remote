import { SAFE_TTS_SEGMENT_BYTES, utf8ByteLength } from '../protocol/blufi';
import { splitTextIntoTtsSegments } from '../tts/longTts';

const MOOD_FACE_ALIASES: Record<string, string> = {
  smile: 'smile',
  heart: 'heart',
  love: 'heart',
  happy: 'happy',
  star: 'star',
  wow: 'wow',
  surprise: 'wow',
  surprised: 'wow',
  music: 'music',
  cool: 'cool',
  wink: 'wink',
};

const MOOD_TAG_GLOBAL_RE = /\[\s*mood\s*:\s*([a-zA-Z_-]{1,24})\s*\]/gi;
const TRUNCATED_MOOD_TAIL_RE = /^\[\s*mood(?:\s*:\s*[a-zA-Z_-]*)?\s*$/i;
const STRONG_PUNCT = new Set(['。', '！', '？', '；', '!', '?', ';', '\n']);
const CLOSING_PUNCT = new Set(['”', '’', '」', '』', '）', ')', ']', '"', "'"]);
const CLAUSE_PUNCT = new Set(['，', '、', '：', ',', ':', '…']);
const ASCII_DIGIT_RE = /^[0-9]$/;
const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;

export function normalizeMoodToFaceId(rawMood: string | null | undefined): string | null {
  if (!rawMood) return null;
  const key = rawMood.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MOOD_FACE_ALIASES, key)
    ? MOOD_FACE_ALIASES[key]
    : null;
}

export function cleanTextForTts(text: string, opts?: { atLineStart?: boolean }): string {
  const atLineStart = opts?.atLineStart ?? true;
  let out = text
    .replace(MOOD_TAG_GLOBAL_RE, '')
    .replace(/```[\s\S]*?```/g, ' ');

  if (atLineStart) {
    out = out
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
      .replace(/^[ \t]*[-*•][ \t]+/gm, '');
  } else {
    out = out
      .replace(/\n[ \t]*#{1,6}[ \t]+/g, '\n')
      .replace(/\n[ \t]*[-*•][ \t]+/g, '\n');
  }

  return out
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_#`~]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n');
}

export function extractMoodAndStripTags(text: string): { mood: string | null; cleanText: string } {
  let mood: string | null = null;
  MOOD_TAG_GLOBAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MOOD_TAG_GLOBAL_RE.exec(text)) !== null) {
    const face = normalizeMoodToFaceId(m[1]);
    if (face && !mood) {
      mood = face;
    }
  }
  const cleanText = cleanTextForTts(text).trim();
  return { mood, cleanText };
}

function isIncompleteMoodPrefix(tail: string): boolean {
  if (!tail.startsWith('[') || tail.includes(']') || tail.length > 40) {
    return false;
  }
  const afterOpen = tail.slice(1).replace(/^\s+/, '');
  if (afterOpen.length === 0) return true;
  const lower = afterOpen.toLowerCase();
  if (lower.length < 4) {
    return 'mood'.startsWith(lower);
  }
  if (!lower.startsWith('mood')) return false;
  const afterMood = afterOpen.slice(4).replace(/^\s+/, '');
  if (afterMood.length === 0) return true;
  if (!afterMood.startsWith(':')) return false;
  const afterColon = afterMood.slice(1);
  return /^\s*[a-zA-Z_-]{0,24}\s*$/.test(afterColon);
}

/**
 * Find trailing incomplete `[mood:...` prefix (up to 40 chars, tolerating whitespace)
 * so we never leak partial tags like `[`, `[m`, `[mood: hap` to UI bubbles or TTS while streaming.
 */
function findIncompleteMoodPrefixIndex(raw: string): number {
  const lastOpen = raw.lastIndexOf('[');
  if (lastOpen === -1) return -1;
  const tail = raw.slice(lastOpen);
  return isIncompleteMoodPrefix(tail) ? lastOpen : -1;
}

function findSentenceSplitIndex(
  text: string,
  isFirstSentence: boolean,
  maxSegmentBytes: number,
  isFinal: boolean
): number {
  const chars = Array.from(text);
  const minChars = isFirstSentence ? 6 : 8;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const prev = i > 0 ? chars[i - 1] : '';
    const next = i + 1 < chars.length ? chars[i + 1] : '';
    // Defer splitting on a trailing '.' while streaming so cross-chunk decimals (3. + 14) or ellipses (. + ..) stay intact
    const isAsciiDotBoundary =
      ch === '.' &&
      (isFinal || i < chars.length - 1) &&
      !(ASCII_DIGIT_RE.test(prev) && ASCII_DIGIT_RE.test(next)) &&
      !(ASCII_ALNUM_RE.test(prev) && ASCII_ALNUM_RE.test(next)) &&
      prev !== '.' &&
      next !== '.';

    if (STRONG_PUNCT.has(ch) || isAsciiDotBoundary) {
      let j = i + 1;
      while (j < chars.length && (STRONG_PUNCT.has(chars[j]) || CLOSING_PUNCT.has(chars[j]))) {
        j++;
      }
      const candidate = chars.slice(0, j).join('').trim();
      if (candidate.length >= minChars) {
        return chars.slice(0, j).join('').length;
      }
    }
  }

  // Fallback for very long streamed clauses without strong punctuation so first audio starts quickly
  const softLimitBytes = Math.min(maxSegmentBytes, isFirstSentence ? 120 : 170);
  if (utf8ByteLength(text) >= softLimitBytes) {
    let lastClauseEnd = -1;
    for (let i = 0; i < chars.length; i++) {
      if (CLAUSE_PUNCT.has(chars[i])) {
        const piece = chars.slice(0, i + 1).join('');
        if (utf8ByteLength(piece) <= maxSegmentBytes && piece.trim().length >= minChars) {
          lastClauseEnd = piece.length;
        }
      }
    }
    if (lastClauseEnd > 0) {
      return lastClauseEnd;
    }
  }

  return -1;
}

export interface StreamPushResult {
  mood: string | null;
  newMoodDetected: boolean;
  displayText: string;
  emittedSentences: string[];
}

/**
 * Incremental SSE reply parser:
 * 1. Safely strips `[mood:...]` tags even when split across arbitrary chunks.
 * 2. Emits complete TTS-ready sentences as soon as punctuation arrives (first-sentence fast flush).
 * 3. Guarantees every emitted TTS segment respects SAFE_TTS_SEGMENT_BYTES (<= 240B UTF-8).
 */
export class StreamingReplyParser {
  private readonly voice: string;
  private readonly maxSegmentBytes: number;
  private rawTail = '';
  private speechPending = '';
  private fullCleanText = '';
  private detectedMood: string | null = null;
  private emittedCount = 0;
  private atLineStart = true;

  constructor(opts?: { voice?: string; maxSegmentBytes?: number }) {
    this.voice = opts?.voice ?? 'longqiang_v2';
    this.maxSegmentBytes = opts?.maxSegmentBytes ?? SAFE_TTS_SEGMENT_BYTES;
  }

  get mood(): string | null {
    return this.detectedMood;
  }

  get displayText(): string {
    return this.fullCleanText.trim();
  }

  push(delta: string): StreamPushResult {
    if (!delta) {
      return {
        mood: this.detectedMood,
        newMoodDetected: false,
        displayText: this.displayText,
        emittedSentences: [],
      };
    }

    const prevMood = this.detectedMood;
    const combined = this.rawTail + delta;
    const holdIdx = findIncompleteMoodPrefixIndex(combined);
    const readyRaw = holdIdx >= 0 ? combined.slice(0, holdIdx) : combined;
    this.rawTail = holdIdx >= 0 ? combined.slice(holdIdx) : '';

    const emittedSentences: string[] = [];
    if (readyRaw) {
      const cleaned = this.consumeReadyRaw(readyRaw);
      if (cleaned) {
        this.fullCleanText += cleaned;
        this.speechPending += cleaned;
        this.drainSentences(emittedSentences, false);
      }
    }

    return {
      mood: this.detectedMood,
      newMoodDetected: prevMood === null && this.detectedMood !== null,
      displayText: this.displayText,
      emittedSentences,
    };
  }

  flush(): StreamPushResult {
    const prevMood = this.detectedMood;
    const emittedSentences: string[] = [];

    if (this.rawTail) {
      // Drop incomplete truncated `[mood:...` tag at EOF; keep normal text
      const tailToUse = TRUNCATED_MOOD_TAIL_RE.test(this.rawTail.trim()) ? '' : this.rawTail;
      this.rawTail = '';
      if (tailToUse) {
        const cleaned = this.consumeReadyRaw(tailToUse);
        if (cleaned) {
          this.fullCleanText += cleaned;
          this.speechPending += cleaned;
        }
      }
    }

    this.drainSentences(emittedSentences, true);

    const remaining = this.speechPending.trim();
    this.speechPending = '';
    if (remaining) {
      const segs = splitTextIntoTtsSegments(remaining, {
        voice: this.voice,
        maxSegmentBytes: this.maxSegmentBytes,
      });
      emittedSentences.push(...segs);
      this.emittedCount += segs.length;
    }

    return {
      mood: this.detectedMood,
      newMoodDetected: prevMood === null && this.detectedMood !== null,
      displayText: this.displayText,
      emittedSentences,
    };
  }

  private consumeReadyRaw(readyRaw: string): string {
    MOOD_TAG_GLOBAL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MOOD_TAG_GLOBAL_RE.exec(readyRaw)) !== null) {
      const face = normalizeMoodToFaceId(m[1]);
      if (face && !this.detectedMood) {
        this.detectedMood = face;
      }
    }
    const cleaned = cleanTextForTts(readyRaw, { atLineStart: this.atLineStart });
    if (cleaned.length > 0) {
      const lastNl = cleaned.lastIndexOf('\n');
      if (lastNl >= 0) {
        this.atLineStart = /^[ \t]*$/.test(cleaned.slice(lastNl + 1));
      } else if (this.atLineStart) {
        this.atLineStart = /^[ \t]*$/.test(cleaned);
      }
    }
    return cleaned;
  }

  private drainSentences(out: string[], isFinal: boolean): void {
    while (true) {
      const idx = findSentenceSplitIndex(
        this.speechPending,
        this.emittedCount === 0,
        this.maxSegmentBytes,
        isFinal
      );
      if (idx > 0) {
        const chunk = this.speechPending.slice(0, idx).trim();
        this.speechPending = this.speechPending.slice(idx).replace(/^\s+/, '');
        if (!chunk) continue;
        const segs = splitTextIntoTtsSegments(chunk, {
          voice: this.voice,
          maxSegmentBytes: this.maxSegmentBytes,
        });
        out.push(...segs);
        this.emittedCount += segs.length;
        continue;
      }

      // Unpunctuated over-limit fallback: emit only complete full segments and keep trailing tail
      // in speechPending so partial words across SSE chunks are never chopped in half.
      if (utf8ByteLength(this.speechPending) >= this.maxSegmentBytes) {
        const hadTrailingSpace = /[ \t]$/.test(this.speechPending);
        const segs = splitTextIntoTtsSegments(this.speechPending, {
          voice: this.voice,
          maxSegmentBytes: this.maxSegmentBytes,
        });
        if (segs.length >= 2) {
          const fullSegs = segs.slice(0, -1);
          out.push(...fullSegs);
          this.emittedCount += fullSegs.length;
          this.speechPending = segs[segs.length - 1] + (hadTrailingSpace ? ' ' : '');
        }
      }
      break;
    }
  }
}
