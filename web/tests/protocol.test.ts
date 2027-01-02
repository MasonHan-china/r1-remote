import { describe, expect, it } from 'vitest';
import {
  asciiToGrid,
  BLUFI_CTRL_FRAG,
  BLUFI_CTRL_NONE,
  bytesToHex,
  createEmptyGrid,
  encodeBitmapPayload,
  encodeBlufiFrames,
  encodeClearScreenPayload,
  encodeMotorPayload,
  encodeOpenAiPayload,
  encodePixelPayload,
  encodeResetPayload,
  encodeScrollTextPayload,
  encodeSpeakPayload,
  encodeStartR1Payload,
  encodeUnlockAiPayload,
  estimateSpeakDurationSec,
  gridToBitmap15,
  joystickToMotor,
  MAX_FRAGMENTED_PAYLOAD_BYTES,
  parseBlufiNotifyAck,
  PRESET_FACES,
  SOFT_TTS_TEXT_BYTES,
  wrapBlufiFrame,
} from '../src/protocol/blufi';

function reassembleBlufiFrames(frames: Uint8Array[], expectedStartSeq: number): Uint8Array {
  expect(frames.length).toBeGreaterThan(0);
  const chunks: Uint8Array[] = [];
  let expectedTotal: number | null = null;
  let collected = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    expect(f[0]).toBe(0x4d);
    expect(f[2]).toBe((expectedStartSeq + i) & 0xff);
    const dataLen = f[3];
    expect(f.length).toBe(4 + dataLen);
    const body = f.subarray(4);
    const isLast = i === frames.length - 1;

    if (!isLast) {
      expect(f[1]).toBe(BLUFI_CTRL_FRAG);
      const remaining = body[0] | (body[1] << 8);
      if (expectedTotal === null) {
        expectedTotal = remaining;
      } else {
        expect(remaining).toBe(expectedTotal - collected);
      }
      const chunk = body.subarray(2);
      chunks.push(chunk);
      collected += chunk.length;
    } else {
      expect(f[1]).toBe(BLUFI_CTRL_NONE);
      if (expectedTotal !== null) {
        expect(body.length).toBe(expectedTotal - collected);
      }
      chunks.push(body);
      collected += body.length;
    }
  }

  const merged = new Uint8Array(collected);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  return merged;
}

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

  it('enforces UTF-8 byte limits including 4-byte emoji, fragmented 0x43 payloads up to 1024B, invalid voice, and NaN brightness fallback', () => {
    expect(encodeSpeakPayload('🚀'.repeat(45), 'longqiang_v2').length).toBe(2 + 12 + 180);
    // Explicit legacy soft cap still works when requested
    expect(() =>
      encodeSpeakPayload('🚀'.repeat(46), 'longqiang_v2', { enforceSoftCap: true })
    ).toThrow(/180/);
    // Default BluFi fragmented mode allows 255B text (269B payload, hardware-verified) and up to 1024B payload
    const verified255 = encodeSpeakPayload('石'.repeat(85), 'longqiang_v2');
    expect(verified255.length).toBe(2 + 12 + 255);
    expect(encodeSpeakPayload('a'.repeat(MAX_FRAGMENTED_PAYLOAD_BYTES - 14), 'longqiang_v2').length).toBe(
      MAX_FRAGMENTED_PAYLOAD_BYTES
    );
    expect(() =>
      encodeSpeakPayload('a'.repeat(MAX_FRAGMENTED_PAYLOAD_BYTES - 13), 'longqiang_v2')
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

  it('fragments payloads using standard ESP32 BluFi FRAG 0x10 matching hardware trace byte-for-byte with seq rollover', () => {
    // 1. Hardware-verified 269B payload at maxChunk=178, startSeq=9 (matches real R1 trace!)
    const longText =
      '这是一段超过两百七十个字节的长语音分片测试。' +
      '如果你能完整听到从头到尾的每一句话，并且最后听到结束两个字，' +
      '就说明小帮机器人已经完美支持多包分片播报超长文本啦，现在测试结束！';
    const payload269 = encodeSpeakPayload(longText, 'longqiang_v2');
    expect(payload269.length).toBe(269);

    const frames = encodeBlufiFrames(payload269, 9, 178);
    expect(frames.length).toBe(2);
    // frag#0: ctrl=0x10, seq=9, dataLen=178, LE16(269)=0x0d,0x01, frame_len=182
    expect(frames[0][0]).toBe(0x4d);
    expect(frames[0][1]).toBe(0x10);
    expect(frames[0][2]).toBe(9);
    expect(frames[0][3]).toBe(178);
    expect(frames[0][4]).toBe(269 & 0xff);
    expect(frames[0][5]).toBe((269 >> 8) & 0xff);
    expect(frames[0].length).toBe(182);
    // frag#1: ctrl=0x00, seq=10, dataLen=93, frame_len=97
    expect(frames[1][0]).toBe(0x4d);
    expect(frames[1][1]).toBe(0x00);
    expect(frames[1][2]).toBe(10);
    expect(frames[1][3]).toBe(93);
    expect(frames[1].length).toBe(97);
    expect(reassembleBlufiFrames(frames, 9)).toEqual(payload269);

    // 2. Boundary checks: exact maxChunk stays single frame; maxChunk+1 splits into 2
    const exact178 = new Uint8Array(178).fill(0x55);
    const fExact = encodeBlufiFrames(exact178, 0, 178);
    expect(fExact.length).toBe(1);
    expect(fExact[0][1]).toBe(0x00);

    const over179 = new Uint8Array(179).map((_, i) => i & 0xff);
    const fOver = encodeBlufiFrames(over179, 255, 178);
    expect(fOver.length).toBe(2);
    expect(fOver[0][2]).toBe(255);
    expect(fOver[1][2]).toBe(0);
    expect(reassembleBlufiFrames(fOver, 255)).toEqual(over179);

    // 3. Multi-fragment (4+ frames) at low MTU maxChunk=16 with seq rollover 254->255->0->1
    const payload60 = new Uint8Array(60).map((_, i) => (i * 7) & 0xff);
    const fLow = encodeBlufiFrames(payload60, 254, 16);
    expect(fLow.length).toBe(5); // 14+14+14+14+4? wait: 60->rem 60(14)->46(14)->32(14)->18(14)->4(last) = 5 frags
    for (const fr of fLow) {
      expect(fr.length).toBeLessThanOrEqual(20); // MTU=23 ATT limit
    }
    expect(reassembleBlufiFrames(fLow, 254)).toEqual(payload60);

    // 4. Rejects invalid maxChunk or empty payload
    expect(() => encodeBlufiFrames(new Uint8Array(0), 0)).toThrow(RangeError);
    expect(() => encodeBlufiFrames(new Uint8Array([0x40]), 0, 2)).toThrow(RangeError);
    expect(() => encodeBlufiFrames(new Uint8Array([0x40]), 0, 256)).toThrow(RangeError);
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

  it('encodes 0x49/0x48/0x42 payloads and parses FF02 0x42/0x43 status ACKs', () => {
    expect(Array.from(encodeStartR1Payload())).toEqual([0x49]);
    expect(Array.from(encodeUnlockAiPayload())).toEqual([0x48]);
    expect(Array.from(encodeOpenAiPayload())).toEqual([0x42, 1]);
    expect(Array.from(encodeOpenAiPayload(3))).toEqual([0x42, 3]);

    // Framed 0x42 success: 4d 00 03 02 42 00
    const ack42 = parseBlufiNotifyAck('4d0003024200');
    expect(ack42).toEqual({
      opcode: 0x42,
      status: 0,
      ok: true,
      message: '',
      rawHex: '4d0003024200',
    });

    // Framed 0x43 error with UTF-8 message
    const errPayload = new Uint8Array([0x43, 0x02, ...new TextEncoder().encode('net_err')]);
    const framed43 = bytesToHex(wrapBlufiFrame(errPayload, 7));
    const ack43 = parseBlufiNotifyAck(framed43);
    expect(ack43).toMatchObject({
      opcode: 0x43,
      status: 2,
      ok: false,
      message: 'net_err',
    });

    // Raw unframed 0x42 ACK also supported
    expect(parseBlufiNotifyAck('4200')).toMatchObject({ opcode: 0x42, status: 0, ok: true });

    // Non-ACK opcodes, fragmented frames, invalid hex return null
    expect(parseBlufiNotifyAck('4d00010140')).toBeNull();
    expect(parseBlufiNotifyAck('4d10010402004200')).toBeNull();
    expect(parseBlufiNotifyAck('zzzz')).toBeNull();
  });
});
