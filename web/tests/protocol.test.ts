import { describe, expect, it } from 'vitest';
import {
  asciiToGrid,
  bytesToHex,
  createEmptyGrid,
  encodeBitmapPayload,
  encodeClearScreenPayload,
  encodeMotorPayload,
  encodePixelPayload,
  encodeResetPayload,
  encodeScrollTextPayload,
  encodeSpeakPayload,
  estimateSpeakDurationSec,
  gridToBitmap15,
  joystickToMotor,
  PRESET_FACES,
  SOFT_TTS_TEXT_BYTES,
  wrapBlufiFrame,
} from '../src/protocol/blufi';

describe('BluFi protocol encoder', () => {
  it('wraps scroll text "Hi" into exact verified R1 frame 4d00000446034869', () => {
    const payload = encodeScrollTextPayload('Hi', 3);
    const frame = wrapBlufiFrame(payload, 0);
    expect(bytesToHex(frame)).toBe('4d00000446034869');
  });

  it('wraps TTS "你好呀" with longqiang_v2 into exact verified R1 frame', () => {
    const payload = encodeSpeakPayload('你好呀', 'longqiang_v2');
    const frame = wrapBlufiFrame(payload, 0);
    expect(bytesToHex(frame)).toBe(
      '4d000017430c6c6f6e677169616e675f7632e4bda0e5a5bde59180'
    );
  });

  it('wraps seq with 8-bit rollover (255 -> 0) and rejects payload 0 or > 255', () => {
    expect(wrapBlufiFrame(encodeResetPayload(), 255)[2]).toBe(255);
    expect(wrapBlufiFrame(encodeResetPayload(), 256)[2]).toBe(0);
    expect(() => wrapBlufiFrame(new Uint8Array(0), 0)).toThrow();
    expect(() => wrapBlufiFrame(new Uint8Array(256), 0)).toThrow();
  });

  it('encodes signed int8 motor speeds, handles NaN/Infinity, and applies invert BEFORE swapLR', () => {
    expect(Array.from(encodeMotorPayload(-50, 50))).toEqual([0x41, 0xce, 0x32]);
    expect(Array.from(encodeMotorPayload(-150, 180))).toEqual([0x41, 156, 100]);
    expect(Array.from(encodeMotorPayload(Number.NaN, Number.POSITIVE_INFINITY))).toEqual([0x41, 0, 0]);

    // Logical left=+60, right=+20 -> invertLeft makes logical (-60, 20) -> swapLR emits wire (20, -60)
    expect(
      Array.from(
        encodeMotorPayload(60, 20, { invertLeft: true, invertRight: false, swapLR: true })
      )
    ).toEqual([0x41, 20, 256 - 60]);
    // Pulse left (45, 0) with swapLR + invertLeft reverses physical left wheel (on right wire)
    expect(
      Array.from(
        encodeMotorPayload(45, 0, { invertLeft: true, invertRight: false, swapLR: true })
      )
    ).toEqual([0x41, 0, 256 - 45]);

    expect(
      Array.from(
        encodeMotorPayload(0, 0, { invertLeft: true, invertRight: true, swapLR: true })
      )
    ).toEqual([0x41, 0, 0]);
  });

  it('enforces UTF-8 byte limits including 4-byte emoji, empty text, invalid voice, and NaN brightness fallback', () => {
    expect(encodeSpeakPayload('🚀'.repeat(45), 'longqiang_v2').length).toBe(2 + 12 + 180);
    expect(() => encodeSpeakPayload('🚀'.repeat(46), 'longqiang_v2')).toThrow(/180/);
    expect(() => encodeSpeakPayload('石'.repeat(61), 'longqiang_v2')).toThrow(/180/);
    expect(encodeSpeakPayload('石'.repeat(80), 'longqiang_v2', { enforceSoftCap: false }).length).toBe(254);
    expect(() =>
      encodeSpeakPayload('石'.repeat(81), 'longqiang_v2', { enforceSoftCap: false })
    ).toThrow(/超长/);

    expect(() => encodeSpeakPayload('   ', 'longqiang_v2')).toThrow();
    expect(() => encodeSpeakPayload('你好', '')).toThrow();
    expect(() => encodeSpeakPayload('你好', 'v'.repeat(65))).toThrow();
    expect(() => encodeScrollTextPayload('   ', 3)).toThrow();

    expect(encodeScrollTextPayload('Hi', Number.NaN)[1]).toBe(3);
    expect(encodeScrollTextPayload('a'.repeat(253), 5).length).toBe(255);
    expect(() => encodeScrollTextPayload('a'.repeat(254), 5)).toThrow(/超长/);
    expect(SOFT_TTS_TEXT_BYTES).toBe(180);
  });

  it('encodes clear, reset, pixel, and 15x8 bitmap with flipX/flipY, NaN brightness, and dimension validation', () => {
    expect(Array.from(encodeResetPayload())).toEqual([0x40]);
    expect(Array.from(encodeClearScreenPayload())).toEqual([0x44]);
    expect(Array.from(encodePixelPayload(14, 7, true))).toEqual([0x45, 14, 7, 1]);
    expect(() => encodePixelPayload(15, 0, true)).toThrow();
    expect(() => encodePixelPayload(0, 8, true)).toThrow();
    expect(() => gridToBitmap15([[true]])).toThrow();

    const grid = createEmptyGrid();
    grid[0][0] = true; // top-left -> MSB-top bit 7 (0x80)
    grid[7][14] = true; // bottom-right -> LSB bit 0 (0x01)

    const normal = gridToBitmap15(grid);
    expect(normal[0]).toBe(0x80);
    expect(normal[14]).toBe(0x01);

    const flippedX = gridToBitmap15(grid, { flipX: true, flipY: false });
    expect(flippedX[14]).toBe(0x80);
    expect(flippedX[0]).toBe(0x01);

    const flippedY = gridToBitmap15(grid, { flipX: false, flipY: true });
    expect(flippedY[0]).toBe(0x01);
    expect(flippedY[14]).toBe(0x80);

    const payload = encodeBitmapPayload(asciiToGrid(PRESET_FACES[0].art), 4);
    expect(payload.length).toBe(17);
    expect(payload[0]).toBe(0x47);
    expect(payload[1]).toBe(4);
    expect(encodeBitmapPayload(grid, Number.NaN)[1]).toBe(3);
  });

  it('applies joystick deadzone (<0.15 -> 0,0) and tank-drive mixing', () => {
    expect(joystickToMotor(0.05, 0.08, 60)).toEqual({ left: 0, right: 0 });
    expect(joystickToMotor(0, 1, 60)).toEqual({ left: 60, right: 60 });
    expect(joystickToMotor(0, -1, 60)).toEqual({ left: -60, right: -60 });
    expect(joystickToMotor(1, 0, 60)).toEqual({ left: 60, right: -60 });
    expect(joystickToMotor(-1, 0, 60)).toEqual({ left: -60, right: 60 });
    expect(estimateSpeakDurationSec('你好呀！')).toBe(3.8);
  });
});
