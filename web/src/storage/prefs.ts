import { VALID_MUSIC_TRACK_IDS, type MusicTrackId } from '../audio/danceMusic';
import {
  asciiToGrid,
  DEFAULT_MATRIX_CALIBRATION,
  DEFAULT_MOTOR_CALIBRATION,
  MATRIX_COLS,
  MATRIX_ROWS,
  MAX_PAYLOAD_BYTES,
  PRESET_FACES,
  SOFT_TTS_TEXT_BYTES,
  utf8ByteLength,
  VOICES,
  type MatrixCalibration,
  type MotorCalibration,
} from '../protocol/blufi';
import { BUILTIN_PROGRAMS, type MoveDirection, type SequenceStep } from '../sequencer/runner';

const KEYS = {
  MOTOR_CAL: 'r1_motor_cal_v1',
  MATRIX_CAL: 'r1_matrix_cal_v1',
  PHRASES: 'r1_custom_phrases_v1',
  VOICE: 'r1_voice_v1',
  SPEED: 'r1_speed_v1',
  GRID: 'r1_matrix_grid_v1',
  STEPS: 'r1_seq_steps_v1',
  SEQ_META: 'r1_seq_meta_v1',
  SAVED_PROGRAMS: 'r1_saved_programs_v1',
  AI_ROLE: 'r1_ai_role_v1',
  AUTO_CONNECT: 'r1_native_auto_connect_v1',
  RELEASE_ON_BG: 'r1_native_release_bg_v1',
} as const;

export const MAX_SAVED_PROGRAMS = 30;
export const MAX_SEQUENCE_STEPS = 60;
export const MAX_PROGRAM_NAME_LEN = 24;

export interface SavedProgram {
  id: string;
  name: string;
  bgmId: MusicTrackId;
  steps: SequenceStep[];
  updatedAt: number;
}

export interface SequenceDraftMeta {
  name: string;
  bgmId: MusicTrackId;
}

export const DEFAULT_PHRASES = [
  '你好呀',
  '你太棒了！',
  '我要出发啦！',
  '过来跟我玩吧！',
  '哈哈哈哈真好玩',
];

const VALID_DIRS = new Set<MoveDirection>([
  'forward',
  'backward',
  'left',
  'right',
  'arc_left',
  'arc_right',
]);
const VALID_VOICES = new Set(VOICES.map((v) => v.id));
const VALID_FACES = new Set(PRESET_FACES.map((f) => f.id));

function safeLoadRaw(key: string): { found: boolean; value: unknown } {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return { found: false, value: null };
    return { found: true, value: JSON.parse(raw) };
  } catch {
    return { found: false, value: null };
  }
}

function safeLoad<T>(key: string, fallback: T): T {
  const res = safeLoadRaw(key);
  return res.found ? (res.value as T) : fallback;
}

function safeSave(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function clampNum(v: number, min: number, max: number, decimals = 1): number {
  const factor = Math.pow(10, decimals);
  return Math.max(min, Math.min(max, Math.round(v * factor) / factor));
}

export function sanitizeProgramName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Strip ASCII control characters and collapse whitespace
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, MAX_PROGRAM_NAME_LEN);
}

export function sanitizeMusicTrackId(raw: unknown): MusicTrackId {
  if (typeof raw === 'string' && VALID_MUSIC_TRACK_IDS.has(raw as MusicTrackId)) {
    return raw as MusicTrackId;
  }
  return 'none';
}

export function sanitizeStep(item: unknown, fallbackId?: string): SequenceStep | null {
  if (!item || typeof item !== 'object') return null;
  const s = item as Record<string, unknown>;
  const id =
    typeof s.id === 'string' && s.id.trim().length > 0
      ? s.id.trim().slice(0, 40)
      : (fallbackId ?? '');
  if (!id || typeof s.type !== 'string') return null;

  if (s.type === 'move') {
    if (
      !VALID_DIRS.has(s.direction as MoveDirection) ||
      typeof s.speed !== 'number' ||
      !Number.isFinite(s.speed) ||
      typeof s.durationSec !== 'number' ||
      !Number.isFinite(s.durationSec)
    ) {
      return null;
    }
    return {
      id,
      type: 'move',
      direction: s.direction as MoveDirection,
      speed: Math.max(20, Math.min(100, Math.round(s.speed))),
      durationSec: clampNum(s.durationSec, 0.1, 10, 2),
    };
  }

  if (s.type === 'speak') {
    if (
      typeof s.text !== 'string' ||
      typeof s.voice !== 'string' ||
      typeof s.waitSec !== 'number' ||
      !Number.isFinite(s.waitSec)
    ) {
      return null;
    }
    const text = s.text.trim();
    const voice = s.voice.trim();
    if (!text || !VALID_VOICES.has(voice)) return null;
    const textBytes = utf8ByteLength(text);
    const voiceBytes = utf8ByteLength(voice);
    if (textBytes > SOFT_TTS_TEXT_BYTES || 2 + voiceBytes + textBytes > MAX_PAYLOAD_BYTES) {
      return null;
    }
    return {
      id,
      type: 'speak',
      text,
      voice,
      waitSec: clampNum(s.waitSec, 0.5, 30, 1),
    };
  }

  if (s.type === 'face') {
    if (
      typeof s.faceId !== 'string' ||
      !VALID_FACES.has(s.faceId) ||
      typeof s.brightness !== 'number' ||
      !Number.isFinite(s.brightness)
    ) {
      return null;
    }
    return {
      id,
      type: 'face',
      faceId: s.faceId,
      brightness: Math.max(1, Math.min(15, Math.round(s.brightness))),
    };
  }

  if (s.type === 'text') {
    if (
      typeof s.message !== 'string' ||
      typeof s.brightness !== 'number' ||
      !Number.isFinite(s.brightness) ||
      typeof s.waitSec !== 'number' ||
      !Number.isFinite(s.waitSec)
    ) {
      return null;
    }
    const message = s.message.trim();
    if (!message || utf8ByteLength(message) > MAX_PAYLOAD_BYTES - 2) return null;
    return {
      id,
      type: 'text',
      message,
      brightness: Math.max(1, Math.min(15, Math.round(s.brightness))),
      waitSec: clampNum(s.waitSec, 0.5, 20, 1),
    };
  }

  if (s.type === 'wait') {
    if (typeof s.durationSec !== 'number' || !Number.isFinite(s.durationSec)) return null;
    return {
      id,
      type: 'wait',
      durationSec: clampNum(s.durationSec, 0.1, 20, 2),
    };
  }

  return null;
}

export function sanitizeSteps(raw: unknown): SequenceStep[] {
  if (!Array.isArray(raw)) return [];
  const out: SequenceStep[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_SEQUENCE_STEPS; i++) {
    const clean = sanitizeStep(raw[i]);
    if (clean) out.push(clean);
  }
  return out;
}

export function sanitizeSavedProgram(raw: unknown): SavedProgram | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim().slice(0, 48) : '';
  const name = sanitizeProgramName(p.name);
  const steps = sanitizeSteps(p.steps);
  if (!id || !name || steps.length === 0) return null;
  const updatedAt =
    typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? p.updatedAt : Date.now();
  return {
    id,
    name,
    bgmId: sanitizeMusicTrackId(p.bgmId),
    steps,
    updatedAt,
  };
}

export function makeUniqueCopyName(baseName: string, existingNames: readonly string[]): string {
  const set = new Set(existingNames);
  const base = sanitizeProgramName(baseName) || '我的舞蹈';
  for (let n = 2; n <= 99; n++) {
    const suffix = `(${n})`;
    const candidate = `${base.slice(0, MAX_PROGRAM_NAME_LEN - suffix.length)}${suffix}`;
    if (!set.has(candidate)) return candidate;
  }
  return `${base.slice(0, MAX_PROGRAM_NAME_LEN - 4)}_${Date.now().toString(36).slice(-3)}`;
}

export function loadMotorCalibration(): MotorCalibration {
  const v = safeLoad<Partial<MotorCalibration>>(KEYS.MOTOR_CAL, {});
  return {
    invertLeft: Boolean(v?.invertLeft ?? DEFAULT_MOTOR_CALIBRATION.invertLeft),
    invertRight: Boolean(v?.invertRight ?? DEFAULT_MOTOR_CALIBRATION.invertRight),
    swapLR: Boolean(v?.swapLR ?? DEFAULT_MOTOR_CALIBRATION.swapLR),
  };
}

export function saveMotorCalibration(cal: MotorCalibration): boolean {
  return safeSave(KEYS.MOTOR_CAL, cal);
}

export function loadMatrixCalibration(): MatrixCalibration {
  const v = safeLoad<Partial<MatrixCalibration>>(KEYS.MATRIX_CAL, {});
  return {
    flipX: Boolean(v?.flipX ?? DEFAULT_MATRIX_CALIBRATION.flipX),
    flipY: Boolean(v?.flipY ?? DEFAULT_MATRIX_CALIBRATION.flipY),
  };
}

export function saveMatrixCalibration(cal: MatrixCalibration): boolean {
  return safeSave(KEYS.MATRIX_CAL, cal);
}

export function loadCustomPhrases(): string[] {
  const arr = safeLoad<unknown>(KEYS.PHRASES, []);
  if (!Array.isArray(arr)) return [];
  return arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 12);
}

export function saveCustomPhrases(phrases: string[]): boolean {
  return safeSave(KEYS.PHRASES, phrases.slice(0, 12));
}

export function loadVoice(): string {
  const v = safeLoad<unknown>(KEYS.VOICE, 'longqiang_v2');
  return typeof v === 'string' && VALID_VOICES.has(v) ? v : 'longqiang_v2';
}

export function saveVoice(voice: string): boolean {
  return safeSave(KEYS.VOICE, voice);
}

export function loadSpeed(): number {
  const v = safeLoad<unknown>(KEYS.SPEED, 55);
  return typeof v === 'number' && v >= 20 && v <= 100 ? Math.round(v) : 55;
}

export function saveSpeed(speed: number): boolean {
  return safeSave(KEYS.SPEED, Math.max(20, Math.min(100, Math.round(speed))));
}

export function loadMatrixGrid(): boolean[][] {
  const raw = safeLoad<unknown>(KEYS.GRID, null);
  if (
    Array.isArray(raw) &&
    raw.length === MATRIX_ROWS &&
    raw.every((r) => Array.isArray(r) && r.length === MATRIX_COLS)
  ) {
    return raw.map((r) => (r as unknown[]).map((c) => Boolean(c)));
  }
  return asciiToGrid(PRESET_FACES[0].art);
}

export function saveMatrixGrid(grid: boolean[][]): boolean {
  return safeSave(KEYS.GRID, grid);
}

export function loadSequenceSteps(): SequenceStep[] {
  const res = safeLoadRaw(KEYS.STEPS);
  // Allow user-cleared empty array [] to persist across reloads; only fall back if key missing or corrupted
  if (res.found && Array.isArray(res.value)) {
    return sanitizeSteps(res.value);
  }
  return BUILTIN_PROGRAMS.happy_dance.steps.map((s) => ({ ...s }));
}

export function saveSequenceSteps(steps: SequenceStep[]): boolean {
  return safeSave(KEYS.STEPS, sanitizeSteps(steps));
}

export function loadSequenceMeta(): SequenceDraftMeta {
  const res = safeLoadRaw(KEYS.SEQ_META);
  if (res.found && res.value && typeof res.value === 'object') {
    const obj = res.value as Record<string, unknown>;
    return {
      name: sanitizeProgramName(obj.name) || '开心扭扭狂欢舞',
      bgmId: sanitizeMusicTrackId(obj.bgmId),
    };
  }
  // If user already had old steps saved before Slice 003 without meta, default to happy_bounce or none cleanly
  const hasLegacySteps = safeLoadRaw(KEYS.STEPS).found;
  return {
    name: hasLegacySteps ? '我的编排' : BUILTIN_PROGRAMS.happy_dance.name,
    bgmId: hasLegacySteps ? 'none' : BUILTIN_PROGRAMS.happy_dance.bgmId,
  };
}

export function saveSequenceMeta(meta: SequenceDraftMeta): boolean {
  return safeSave(KEYS.SEQ_META, {
    name: sanitizeProgramName(meta.name),
    bgmId: sanitizeMusicTrackId(meta.bgmId),
  });
}

export function loadSavedPrograms(): SavedProgram[] {
  const raw = safeLoad<unknown>(KEYS.SAVED_PROGRAMS, []);
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const out: SavedProgram[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SAVED_PROGRAMS) break;
    const clean = sanitizeSavedProgram(item);
    if (clean && !seenIds.has(clean.id)) {
      seenIds.add(clean.id);
      out.push(clean);
    }
  }
  return out;
}

export function saveSavedPrograms(programs: readonly SavedProgram[]): boolean {
  const cleaned = programs
    .map((p) => sanitizeSavedProgram(p))
    .filter((p): p is SavedProgram => p !== null)
    .slice(0, MAX_SAVED_PROGRAMS);
  return safeSave(KEYS.SAVED_PROGRAMS, cleaned);
}

export function loadAiRoleId(): number {
  const v = safeLoad<unknown>(KEYS.AI_ROLE, 0);
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 15 ? v : 0;
}

export function saveAiRoleId(roleId: number): boolean {
  const clamped = Number.isFinite(roleId) ? Math.max(0, Math.min(15, Math.round(roleId))) : 0;
  return safeSave(KEYS.AI_ROLE, clamped);
}

export function loadNativeAutoConnect(): boolean {
  const v = safeLoad<unknown>(KEYS.AUTO_CONNECT, true);
  return typeof v === 'boolean' ? v : true;
}

export function saveNativeAutoConnect(enabled: boolean): boolean {
  return safeSave(KEYS.AUTO_CONNECT, Boolean(enabled));
}

export function loadReleaseBleOnBackground(): boolean {
  const v = safeLoad<unknown>(KEYS.RELEASE_ON_BG, true);
  return typeof v === 'boolean' ? v : true;
}

export function saveReleaseBleOnBackground(enabled: boolean): boolean {
  return safeSave(KEYS.RELEASE_ON_BG, Boolean(enabled));
}
