import {
  asciiToGrid,
  DEFAULT_MATRIX_CALIBRATION,
  DEFAULT_MOTOR_CALIBRATION,
  MATRIX_COLS,
  MATRIX_ROWS,
  PRESET_FACES,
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
  AUTO_CONNECT: 'r1_native_auto_connect_v1',
  RELEASE_ON_BG: 'r1_native_release_bg_v1',
} as const;

export const DEFAULT_PHRASES = [
  '你好呀',
  '你太棒了！',
  '我要出发啦！',
  '过来跟我玩吧！',
  '哈哈哈哈真好玩',
];

const VALID_DIRS = new Set<MoveDirection>(['forward', 'backward', 'left', 'right']);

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

function safeSave(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore quota / private mode errors
  }
}

export function loadMotorCalibration(): MotorCalibration {
  const v = safeLoad<Partial<MotorCalibration>>(KEYS.MOTOR_CAL, {});
  return {
    invertLeft: Boolean(v?.invertLeft ?? DEFAULT_MOTOR_CALIBRATION.invertLeft),
    invertRight: Boolean(v?.invertRight ?? DEFAULT_MOTOR_CALIBRATION.invertRight),
    swapLR: Boolean(v?.swapLR ?? DEFAULT_MOTOR_CALIBRATION.swapLR),
  };
}

export function saveMotorCalibration(cal: MotorCalibration): void {
  safeSave(KEYS.MOTOR_CAL, cal);
}

export function loadMatrixCalibration(): MatrixCalibration {
  const v = safeLoad<Partial<MatrixCalibration>>(KEYS.MATRIX_CAL, {});
  return {
    flipX: Boolean(v?.flipX ?? DEFAULT_MATRIX_CALIBRATION.flipX),
    flipY: Boolean(v?.flipY ?? DEFAULT_MATRIX_CALIBRATION.flipY),
  };
}

export function saveMatrixCalibration(cal: MatrixCalibration): void {
  safeSave(KEYS.MATRIX_CAL, cal);
}

export function loadCustomPhrases(): string[] {
  const arr = safeLoad<unknown>(KEYS.PHRASES, []);
  if (!Array.isArray(arr)) return [];
  return arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 12);
}

export function saveCustomPhrases(phrases: string[]): void {
  safeSave(KEYS.PHRASES, phrases.slice(0, 12));
}

export function loadVoice(): string {
  const v = safeLoad<unknown>(KEYS.VOICE, 'longqiang_v2');
  return typeof v === 'string' && v ? v : 'longqiang_v2';
}

export function saveVoice(voice: string): void {
  safeSave(KEYS.VOICE, voice);
}

export function loadSpeed(): number {
  const v = safeLoad<unknown>(KEYS.SPEED, 55);
  return typeof v === 'number' && v >= 20 && v <= 100 ? Math.round(v) : 55;
}

export function saveSpeed(speed: number): void {
  safeSave(KEYS.SPEED, Math.max(20, Math.min(100, Math.round(speed))));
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

export function saveMatrixGrid(grid: boolean[][]): void {
  safeSave(KEYS.GRID, grid);
}

function isValidStep(item: unknown): item is SequenceStep {
  if (!item || typeof item !== 'object') return false;
  const s = item as Record<string, unknown>;
  if (typeof s.id !== 'string' || typeof s.type !== 'string') return false;
  if (s.type === 'move') {
    return (
      VALID_DIRS.has(s.direction as MoveDirection) &&
      typeof s.speed === 'number' &&
      Number.isFinite(s.speed) &&
      typeof s.durationSec === 'number' &&
      Number.isFinite(s.durationSec)
    );
  }
  if (s.type === 'speak') {
    return (
      typeof s.text === 'string' &&
      typeof s.voice === 'string' &&
      typeof s.waitSec === 'number' &&
      Number.isFinite(s.waitSec)
    );
  }
  if (s.type === 'face') {
    return (
      typeof s.faceId === 'string' &&
      typeof s.brightness === 'number' &&
      Number.isFinite(s.brightness)
    );
  }
  if (s.type === 'text') {
    return (
      typeof s.message === 'string' &&
      typeof s.brightness === 'number' &&
      Number.isFinite(s.brightness) &&
      typeof s.waitSec === 'number' &&
      Number.isFinite(s.waitSec)
    );
  }
  if (s.type === 'wait') {
    return typeof s.durationSec === 'number' && Number.isFinite(s.durationSec);
  }
  return false;
}

export function loadSequenceSteps(): SequenceStep[] {
  const res = safeLoadRaw(KEYS.STEPS);
  // Allow user-cleared empty array [] to persist across reloads; only fall back if key missing or corrupted
  if (res.found && Array.isArray(res.value)) {
    return res.value.filter(isValidStep);
  }
  return BUILTIN_PROGRAMS.greet_hello.steps.map((s) => ({ ...s }));
}

export function saveSequenceSteps(steps: SequenceStep[]): void {
  safeSave(KEYS.STEPS, steps);
}

export function loadNativeAutoConnect(): boolean {
  const v = safeLoad<unknown>(KEYS.AUTO_CONNECT, true);
  return typeof v === 'boolean' ? v : true;
}

export function saveNativeAutoConnect(enabled: boolean): void {
  safeSave(KEYS.AUTO_CONNECT, Boolean(enabled));
}

export function loadReleaseBleOnBackground(): boolean {
  const v = safeLoad<unknown>(KEYS.RELEASE_ON_BG, true);
  return typeof v === 'boolean' ? v : true;
}

export function saveReleaseBleOnBackground(enabled: boolean): void {
  safeSave(KEYS.RELEASE_ON_BG, Boolean(enabled));
}
