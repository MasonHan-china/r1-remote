export const UUID_SERVICE = '0000ffff-0000-1000-8000-00805f9b34fb';
export const UUID_WRITE = '0000ff01-0000-1000-8000-00805f9b34fb';
export const UUID_NOTIFY = '0000ff02-0000-1000-8000-00805f9b34fb';
export const DEFAULT_NAME_PREFIX = '小帮R1';

export const BLUFI_CUSTOM_DATA_TYPE = 0x4d;
export const BLUFI_CTRL_NONE = 0x00;
export const BLUFI_CTRL_FRAG = 0x10;
export const MAX_PAYLOAD_BYTES = 255;
export const MAX_BLUFI_FRAME_DATA_BYTES = 255;
export const DEFAULT_BLUFI_MAX_CHUNK = 178;
export const MAX_FRAGMENTED_PAYLOAD_BYTES = 1024;
export const SOFT_TTS_TEXT_BYTES = 180;
export const SAFE_TTS_SEGMENT_BYTES = 240;
export const MAX_LONG_TTS_CHARS = 2000;
export const MATRIX_COLS = 15;
export const MATRIX_ROWS = 8;

export const OPCODE = {
  RESET: 0x40,
  MOTOR: 0x41,
  OPEN_AI: 0x42,
  SPEAK: 0x43,
  CLEAR_SCREEN: 0x44,
  PIXEL: 0x45,
  SCROLL_TEXT: 0x46,
  BITMAP: 0x47,
  UNLOCK_AI: 0x48,
  START_R1: 0x49,
} as const;

export interface BlufiCommandAck {
  opcode: 0x42 | 0x43;
  status: number;
  ok: boolean;
  message: string;
  rawHex: string;
}

export interface VoiceOption {
  id: string;
  label: string;
  desc: string;
}

export const VOICES: readonly VoiceOption[] = [
  { id: 'longqiang_v2', label: '龙强', desc: '沉稳男声（默认）' },
  { id: 'longxiaochun_v2', label: '龙小淳', desc: '知性女声' },
  { id: 'longxiaoxia_v2', label: '龙小夏', desc: '温柔女声' },
  { id: 'longwan_v2', label: '龙婉', desc: '清新甜美' },
  { id: 'longcheng_v2', label: '龙橙', desc: '阳光少年' },
  { id: 'longhua_v2', label: '龙华', desc: '活力童声' },
  { id: 'longjielidou_v2', label: '龙杰力豆', desc: '卡通萌音' },
  { id: 'longshu_v2', label: '龙书', desc: '讲故事腔' },
] as const;

export interface MotorCalibration {
  invertLeft: boolean;
  invertRight: boolean;
  swapLR: boolean;
}

export const DEFAULT_MOTOR_CALIBRATION: MotorCalibration = {
  invertLeft: false,
  invertRight: false,
  swapLR: false,
};

export interface MatrixCalibration {
  flipX: boolean;
  flipY: boolean;
}

export const DEFAULT_MATRIX_CALIBRATION: MatrixCalibration = {
  flipX: false,
  flipY: false,
};

export interface PresetFace {
  id: string;
  name: string;
  icon: string;
  art: readonly string[];
}

export const PRESET_FACES: readonly PresetFace[] = [
  {
    id: 'smile',
    name: '笑脸',
    icon: '😊',
    art: [
      '...............',
      '...##.....##...',
      '...##.....##...',
      '...............',
      '..#.........#..',
      '...#.......#...',
      '....#######....',
      '...............',
    ],
  },
  {
    id: 'heart',
    name: '爱心',
    icon: '❤️',
    art: [
      '...............',
      '...###...###...',
      '..#####.#####..',
      '..###########..',
      '...#########...',
      '....#######....',
      '.....#####.....',
      '.......#.......',
    ],
  },
  {
    id: 'happy',
    name: '开心',
    icon: '😆',
    art: [
      '...............',
      '..#.........#..',
      '...#.......#...',
      '....#.....#....',
      '...#.......#...',
      '..#...#.#...#..',
      '.....#...#.....',
      '...............',
    ],
  },
  {
    id: 'star',
    name: '星星',
    icon: '⭐',
    art: [
      '.......#.......',
      '......###......',
      '..###########..',
      '....#######....',
      '.....#####.....',
      '....###.###....',
      '...##.....##...',
      '...............',
    ],
  },
  {
    id: 'arrow',
    name: '前进',
    icon: '⬆️',
    art: [
      '.......#.......',
      '......###......',
      '.....#####.....',
      '....#######....',
      '......###......',
      '......###......',
      '......###......',
      '...............',
    ],
  },
  {
    id: 'wow',
    name: '惊讶',
    icon: '😮',
    art: [
      '...............',
      '...##.....##...',
      '...##.....##...',
      '...............',
      '......###......',
      '.....#...#.....',
      '.....#...#.....',
      '......###......',
    ],
  },
  {
    id: 'music',
    name: '音符',
    icon: '🎵',
    art: [
      '.....#########.',
      '.....##.....##.',
      '.....##.....##.',
      '.....##.....##.',
      '...####...####.',
      '..#####..#####.',
      '...###....###..',
      '...............',
    ],
  },
  {
    id: 'cool',
    name: '墨镜',
    icon: '😎',
    art: [
      '...............',
      '.#############.',
      '..#####.#####..',
      '..#####.#####..',
      '...###...###...',
      '...............',
      '.....#####.....',
      '...............',
    ],
  },
  {
    id: 'wink',
    name: '眨眼',
    icon: '😉',
    art: [
      '...............',
      '...##.....#....',
      '...##......#...',
      '..........#....',
      '..#.........#..',
      '...#.......#...',
      '....#######....',
      '...............',
    ],
  },
] as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

export function utf8Bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function wrapBlufiFrame(
  payload: Uint8Array,
  seq: number,
  frameCtrl = BLUFI_CTRL_NONE
): Uint8Array<ArrayBuffer> {
  if (payload.length === 0 || payload.length > MAX_BLUFI_FRAME_DATA_BYTES) {
    throw new RangeError(
      `BluFi payload length must be 1..${MAX_BLUFI_FRAME_DATA_BYTES}, got ${payload.length}`
    );
  }
  const frame = new Uint8Array(4 + payload.length);
  frame[0] = BLUFI_CUSTOM_DATA_TYPE;
  frame[1] = frameCtrl & 0xff;
  frame[2] = seq & 0xff;
  frame[3] = payload.length & 0xff;
  frame.set(payload, 4);
  return frame;
}

/**
 * Standard ESP32 BluFi multi-packet fragmentation encoder:
 * - Single frame when payload.length <= maxChunk (ctrl = 0x00, no length prefix).
 * - Non-last fragments: ctrl = 0x10, 2-byte LE total remaining length prefix + chunk.
 * - Last fragment: ctrl = 0x00, no length prefix.
 * - seq increments strictly mod 256 per fragment.
 */
export function encodeBlufiFrames(
  payload: Uint8Array,
  startSeq: number,
  maxChunk = DEFAULT_BLUFI_MAX_CHUNK
): Uint8Array<ArrayBuffer>[] {
  const total = payload.length;
  if (total === 0 || total > 65535) {
    throw new RangeError(`BluFi payload length must be 1..65535, got ${total}`);
  }
  if (!Number.isInteger(maxChunk) || maxChunk < 3 || maxChunk > MAX_BLUFI_FRAME_DATA_BYTES) {
    throw new RangeError(
      `BluFi maxChunk must be an integer in 3..${MAX_BLUFI_FRAME_DATA_BYTES}, got ${maxChunk}`
    );
  }

  let seq = startSeq & 0xff;
  if (total <= maxChunk) {
    return [wrapBlufiFrame(payload, seq, BLUFI_CTRL_NONE)];
  }

  const frames: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  while (offset < total) {
    const remaining = total - offset;
    if (remaining > maxChunk) {
      const chunkLen = maxChunk - 2;
      const fragData = new Uint8Array(2 + chunkLen);
      fragData[0] = remaining & 0xff;
      fragData[1] = (remaining >> 8) & 0xff;
      fragData.set(payload.subarray(offset, offset + chunkLen), 2);
      frames.push(wrapBlufiFrame(fragData, seq, BLUFI_CTRL_FRAG));
      offset += chunkLen;
    } else {
      const fragData = payload.subarray(offset);
      frames.push(wrapBlufiFrame(fragData, seq, BLUFI_CTRL_NONE));
      offset = total;
    }
    seq = (seq + 1) & 0xff;
  }
  return frames;
}

function clampSpeed(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-100, Math.min(100, Math.round(v)));
}

function toInt8Byte(v: number): number {
  const clamped = Math.max(-128, Math.min(127, Math.round(v)));
  return clamped < 0 ? 256 + clamped : clamped;
}

export function encodeResetPayload(): Uint8Array {
  return new Uint8Array([OPCODE.RESET]);
}

export function encodeUnlockAiPayload(): Uint8Array {
  return new Uint8Array([OPCODE.UNLOCK_AI]);
}

export function encodeStartR1Payload(): Uint8Array {
  return new Uint8Array([OPCODE.START_R1]);
}

export function encodeOpenAiPayload(roleId = 1): Uint8Array {
  if (!Number.isInteger(roleId) || roleId < 0 || roleId > 255) {
    throw new RangeError(`AI 角色号需为 0..255 整数，收到 ${roleId}`);
  }
  return new Uint8Array([OPCODE.OPEN_AI, roleId & 0xff]);
}

/**
 * Parse FF02 BluFi custom-data notification ACK frames for 0x42 (AI) and 0x43 (TTS).
 * Format after 4-byte BluFi header [0x4d, ctrl, seq, len]: [opcode, status, ...utf8Msg].
 * Also supports raw unframed [opcode, status, ...utf8Msg] payloads.
 */
export function parseBlufiNotifyAck(hex: string): BlufiCommandAck | null {
  let bytes: Uint8Array;
  try {
    bytes = hexToBytes(hex);
  } catch {
    return null;
  }
  if (bytes.length < 2) return null;

  let body: Uint8Array | null = null;
  if (bytes.length >= 6 && bytes[0] === BLUFI_CUSTOM_DATA_TYPE) {
    // Ignore fragmented notification packets for simple status ACKs
    if ((bytes[1] & BLUFI_CTRL_FRAG) !== 0) return null;
    const dataLen = bytes[3];
    if (dataLen < 2 || bytes.length < 4 + dataLen) return null;
    body = bytes.subarray(4, 4 + dataLen);
  } else if (bytes[0] === OPCODE.OPEN_AI || bytes[0] === OPCODE.SPEAK) {
    body = bytes;
  }

  if (!body || body.length < 2) return null;
  const opcode = body[0];
  if (opcode !== OPCODE.OPEN_AI && opcode !== OPCODE.SPEAK) return null;

  const status = body[1];
  const rawMsg = body.length > 2 ? decoder.decode(body.subarray(2)) : '';
  const message = rawMsg.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return {
    opcode,
    status,
    ok: status === 0,
    message,
    rawHex: bytesToHex(bytes),
  };
}

export function encodeMotorPayload(
  left: number,
  right: number,
  cal: MotorCalibration = DEFAULT_MOTOR_CALIBRATION
): Uint8Array {
  let l = clampSpeed(left);
  let r = clampSpeed(right);
  if (l === 0 && r === 0) {
    return new Uint8Array([OPCODE.MOTOR, 0, 0]);
  }
  if (cal.invertLeft) l = -l;
  if (cal.invertRight) r = -r;
  if (cal.swapLR) {
    [l, r] = [r, l];
  }
  return new Uint8Array([OPCODE.MOTOR, toInt8Byte(l), toInt8Byte(r)]);
}

export function encodeStopPayload(): Uint8Array {
  return new Uint8Array([OPCODE.MOTOR, 0, 0]);
}

export function encodeSpeakPayload(
  text: string,
  voice = 'longqiang_v2',
  opts: { enforceSoftCap?: boolean; maxTextBytes?: number; maxPayloadBytes?: number } = {}
): Uint8Array {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('播报文本不能为空');
  }
  const voiceBytes = utf8Bytes(voice.trim());
  if (voiceBytes.length === 0 || voiceBytes.length > 64) {
    throw new Error('音色名无效');
  }
  const textBytes = utf8Bytes(trimmed);
  if (opts.enforceSoftCap === true && textBytes.length > SOFT_TTS_TEXT_BYTES) {
    throw new RangeError(
      `播报文本超过单帧软上限 ${SOFT_TTS_TEXT_BYTES} 字节（当前 ${textBytes.length} 字节）`
    );
  }
  if (opts.maxTextBytes !== undefined && textBytes.length > opts.maxTextBytes) {
    throw new RangeError(
      `播报文本超过上限 ${opts.maxTextBytes} 字节（当前 ${textBytes.length} 字节）`
    );
  }
  const maxPayload = opts.maxPayloadBytes ?? MAX_FRAGMENTED_PAYLOAD_BYTES;
  const totalLen = 2 + voiceBytes.length + textBytes.length;
  if (totalLen > maxPayload) {
    throw new RangeError(`TTS 载荷超长（${totalLen} > ${maxPayload} 字节）`);
  }
  const payload = new Uint8Array(totalLen);
  payload[0] = OPCODE.SPEAK;
  payload[1] = voiceBytes.length;
  payload.set(voiceBytes, 2);
  payload.set(textBytes, 2 + voiceBytes.length);
  return payload;
}

export function encodeClearScreenPayload(): Uint8Array {
  return new Uint8Array([OPCODE.CLEAR_SCREEN]);
}

export function encodePixelPayload(x: number, y: number, on: boolean): Uint8Array {
  if (!Number.isInteger(x) || x < 0 || x >= MATRIX_COLS) {
    throw new RangeError(`x 需在 0..${MATRIX_COLS - 1} 范围内`);
  }
  if (!Number.isInteger(y) || y < 0 || y >= MATRIX_ROWS) {
    throw new RangeError(`y 需在 0..${MATRIX_ROWS - 1} 范围内`);
  }
  return new Uint8Array([OPCODE.PIXEL, x, y, on ? 1 : 0]);
}

export function encodeScrollTextPayload(text: string, brightness = 3): Uint8Array {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('滚动文字不能为空');
  }
  const textBytes = utf8Bytes(trimmed);
  const totalLen = 2 + textBytes.length;
  if (totalLen > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`滚动文字超长（最多 ${MAX_PAYLOAD_BYTES - 2} 字节，当前 ${textBytes.length} 字节）`);
  }
  const b = Number.isFinite(brightness) ? Math.max(1, Math.min(15, Math.round(brightness))) : 3;
  const payload = new Uint8Array(totalLen);
  payload[0] = OPCODE.SCROLL_TEXT;
  payload[1] = b;
  payload.set(textBytes, 2);
  return payload;
}

export function createEmptyGrid(): boolean[][] {
  return Array.from({ length: MATRIX_ROWS }, () => Array<boolean>(MATRIX_COLS).fill(false));
}

export function cloneGrid(grid: boolean[][]): boolean[][] {
  return grid.map((row) => row.slice());
}

export function asciiToGrid(lines: readonly string[]): boolean[][] {
  const grid = createEmptyGrid();
  for (let y = 0; y < Math.min(MATRIX_ROWS, lines.length); y++) {
    const line = lines[y];
    for (let x = 0; x < Math.min(MATRIX_COLS, line.length); x++) {
      grid[y][x] = line[x] !== '.' && line[x] !== ' ';
    }
  }
  return grid;
}

export function gridToBitmap15(
  grid: boolean[][],
  cal: MatrixCalibration = DEFAULT_MATRIX_CALIBRATION
): Uint8Array {
  if (grid.length !== MATRIX_ROWS || grid.some((r) => r.length !== MATRIX_COLS)) {
    throw new RangeError(`点阵尺寸必须为 ${MATRIX_ROWS}×${MATRIX_COLS}`);
  }
  // Physical 小帮 R1 15x8 matrix is MSB-top (bit 7 = top row 0, bit 0 = bottom row 7)
  const out = new Uint8Array(MATRIX_COLS);
  for (let col = 0; col < MATRIX_COLS; col++) {
    const srcX = cal.flipX ? MATRIX_COLS - 1 - col : col;
    let byte = 0;
    for (let row = 0; row < MATRIX_ROWS; row++) {
      if (grid[row][srcX]) {
        const bit = cal.flipY ? row : MATRIX_ROWS - 1 - row;
        byte |= 1 << bit;
      }
    }
    out[col] = byte;
  }
  return out;
}

export function encodeBitmapPayload(
  grid: boolean[][],
  brightness = 3,
  cal: MatrixCalibration = DEFAULT_MATRIX_CALIBRATION
): Uint8Array {
  const b = Number.isFinite(brightness) ? Math.max(1, Math.min(15, Math.round(brightness))) : 3;
  const bitmap = gridToBitmap15(grid, cal);
  const payload = new Uint8Array(2 + MATRIX_COLS);
  payload[0] = OPCODE.BITMAP;
  payload[1] = b;
  payload.set(bitmap, 2);
  return payload;
}

export function estimateSpeakDurationSec(text: string): number {
  const len = text.trim().length;
  return Math.max(3.5, Math.round((2.0 + len * 0.45) * 10) / 10);
}

export function joystickToMotor(
  nx: number,
  ny: number,
  maxSpeed: number,
  deadzone = 0.15
): { left: number; right: number } {
  const cx = Math.max(-1, Math.min(1, nx));
  const cy = Math.max(-1, Math.min(1, ny));
  const mag = Math.hypot(cx, cy);
  if (mag < deadzone) {
    return { left: 0, right: 0 };
  }
  const clampedMag = Math.min(1, mag);
  const scale = (clampedMag - deadzone) / (1 - deadzone);
  const ux = (cx / mag) * scale;
  const uy = (cy / mag) * scale;

  let left = uy + ux;
  let right = uy - ux;
  const peak = Math.max(1, Math.abs(left), Math.abs(right));
  left = (left / peak) * maxSpeed;
  right = (right / peak) * maxSpeed;
  return {
    left: clampSpeed(left),
    right: clampSpeed(right),
  };
}
