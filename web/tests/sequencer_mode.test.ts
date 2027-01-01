import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VALID_MUSIC_TRACK_IDS } from '../src/audio/danceMusic';
import { R1Controller } from '../src/controller/r1Controller';
import {
  asciiToGrid,
  bytesToHex,
  encodeBitmapPayload,
  encodeOpenAiPayload,
  encodeUnlockAiPayload,
  MATRIX_COLS,
  MATRIX_ROWS,
  PRESET_FACES,
} from '../src/protocol/blufi';
import {
  BUILTIN_PROGRAM_LIST,
  directionToMotor,
  estimateSequenceDurationSec,
  SequenceRunner,
  type SequenceStep,
} from '../src/sequencer/runner';
import { detectAppMode } from '../src/transport/modeDetect';
import type { R1Transport } from '../src/transport/types';

function createBridgeMock(opts?: { failOnOpcode?: number }) {
  const sent: string[] = [];
  let estopSent = 0;
  const estopCbs = new Set<(source: string, isSelf: boolean) => void>();

  const transport: R1Transport & {
    sent: string[];
    estopSent: () => number;
    emitRemoteEstop: (source: string) => void;
  } = {
    mode: 'bridge',
    isConnected: true,
    deviceName: '小帮R1-BRIDGE',
    canEmergencyStop: () => true,
    sent,
    estopSent: () => estopSent,
    emitRemoteEstop: (source) => {
      for (const cb of estopCbs) cb(source, false);
    },
    async connect() {},
    async disconnect() {},
    async sendPayload(payload) {
      if (opts?.failOnOpcode !== undefined && payload[0] === opts.failOnOpcode) {
        throw new Error('simulated step error');
      }
      sent.push(bytesToHex(payload));
    },
    async sendEmergencyStop() {
      estopSent++;
      sent.push('ESTOP');
      for (const cb of estopCbs) cb('self', true);
    },
    onNotify: () => () => {},
    onDisconnect: () => () => {},
    onEmergencyStop: (cb) => {
      estopCbs.add(cb);
      return () => estopCbs.delete(cb);
    },
  };
  return transport;
}

describe('SequenceRunner integrated with real R1Controller (Bridge mode)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('executes all step types (face, speak, consecutive moves with 200ms heartbeat & 410000 stops, text, wait) without triggering estop', async () => {
    const mock = createBridgeMock();
    const ctrl = new R1Controller(mock, { heartbeatMs: 200, motorIntervalMs: 50 });
    const runner = new SequenceRunner();

    ctrl.onEmergencyStop(() => runner.abort({ stopRobot: false, emitEstop: false }));

    const steps: SequenceStep[] = [
      { id: '1', type: 'face', faceId: 'smile', brightness: 3 },
      { id: '2', type: 'speak', text: '你好呀', voice: 'longqiang_v2', waitSec: 1.0 },
      { id: '3', type: 'move', direction: 'left', speed: 55, durationSec: 0.65 },
      { id: '4', type: 'move', direction: 'right', speed: 55, durationSec: 0.3 },
      { id: '5', type: 'text', message: 'HI', brightness: 3, waitSec: 0.5 },
      { id: '6', type: 'wait', durationSec: 0.2 },
    ];

    const visited: Array<number | null> = [];
    const runP = runner.run(steps, ctrl, (i) => visited.push(i));

    // Re-entrant run while running must reject
    await expect(runner.run(steps, ctrl)).rejects.toThrow('运行中');

    await vi.advanceTimersByTimeAsync(4500);
    const result = await runP;

    expect(result).toBe('completed');
    expect(mock.estopSent()).toBe(0);
    // face (0x47), speak (0x43), left move (41c937 >= 3 heartbeats), right move (4137c9), two 410000 stops, text (46034849)
    expect(mock.sent.some((h) => h.startsWith('4703') && h.length === 34)).toBe(true);
    expect(mock.sent.some((h) => h.startsWith('430c'))).toBe(true);
    expect(mock.sent.filter((h) => h === '41c937').length).toBeGreaterThanOrEqual(3);
    expect(mock.sent).toContain('4137c9');
    expect(mock.sent.filter((h) => h === '410000').length).toBe(2);
    expect(mock.sent).toContain('46034849');
    expect(visited).toEqual([0, 1, 2, 3, 4, 5, null]);
  });

  it('aborts silently WITHOUT echoing emergency_stop on remote broadcast, and emits estop on standalone abort()', async () => {
    const mock = createBridgeMock();
    const ctrl = new R1Controller(mock, { heartbeatMs: 200, motorIntervalMs: 50 });
    const runner = new SequenceRunner();
    ctrl.onEmergencyStop(() => runner.abort({ stopRobot: false, emitEstop: false }));

    const steps: SequenceStep[] = [
      { id: '1', type: 'move', direction: 'forward', speed: 60, durationSec: 5.0 },
      { id: '2', type: 'speak', text: '不该执行', voice: 'longqiang_v2', waitSec: 2.0 },
    ];

    // 1. Remote emergency_stop broadcast -> aborts without echoing new emergency_stop RPC!
    const runP = runner.run(steps, ctrl);
    await vi.advanceTimersByTimeAsync(250);
    mock.emitRemoteEstop('parent_phone');
    await vi.advanceTimersByTimeAsync(50);

    expect(await runP).toBe('aborted');
    expect(mock.estopSent()).toBe(0);
    expect(mock.sent.some((h) => h.startsWith('43'))).toBe(false);
    expect(ctrl.isDriving).toBe(false);

    // 2. Standalone runner.abort() -> stops motor and calls emergencyStop once
    const runP2 = runner.run(steps, ctrl);
    await vi.advanceTimersByTimeAsync(250);
    runner.abort();
    await vi.advanceTimersByTimeAsync(50);
    expect(await runP2).toBe('aborted');
    expect(mock.estopSent()).toBe(1);
  });

  it('triggers emergencyStop on unexpected step error and rethrows', async () => {
    const mock = createBridgeMock({ failOnOpcode: 0x46 });
    const ctrl = new R1Controller(mock);
    const runner = new SequenceRunner();

    const steps: SequenceStep[] = [
      { id: '1', type: 'text', message: 'BOOM', brightness: 3, waitSec: 1.0 },
    ];

    await expect(runner.run(steps, ctrl)).rejects.toThrow('simulated step error');
    expect(mock.estopSent()).toBe(1);
  });

  it('isolates per-run abort state so a late rejection from an aborted run never echoes estop or disrupts a new run', async () => {
    let rejectOldStep!: (e: Error) => void;
    let speakCalls = 0;
    let estopCalls = 0;
    const target = {
      async drive() {},
      async emergencyStop() {
        estopCalls++;
      },
      async speak() {
        speakCalls++;
        if (speakCalls === 1) {
          return new Promise<void>((_res, rej) => {
            rejectOldStep = rej;
          });
        }
      },
      async scrollText() {},
      async sendBitmap() {},
    };

    const runner = new SequenceRunner();
    const run1P = runner.run(
      [{ id: 'a', type: 'speak', text: '旧任务', voice: 'longqiang_v2', waitSec: 1.0 }],
      target
    );
    // Abort run1 silently (manual takeover) and immediately start run2
    runner.abort({ stopRobot: false, emitEstop: false });
    const run2P = runner.run([{ id: 'b', type: 'wait', durationSec: 0.2 }], target);

    // Old async step rejects with a non-AbortError after run2 has started
    rejectOldStep(new Error('late stale failure'));
    expect(await run1P).toBe('aborted');
    expect(estopCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(250);
    expect(await run2P).toBe('completed');
    expect(estopCalls).toBe(0);
  });

  it('runs all 6 built-in presets end-to-end with floor-safe bounds, validates arc_left/arc_right, and verifies all 9 preset faces', async () => {
    expect(BUILTIN_PROGRAM_LIST.length).toBe(6);
    const dances = BUILTIN_PROGRAM_LIST.filter((p) => p.id !== 'greet_hello');
    expect(dances.length).toBe(5);

    for (const p of BUILTIN_PROGRAM_LIST) {
      const est = estimateSequenceDurationSec(p.steps);
      if (p.id !== 'greet_hello') {
        expect(est).toBeGreaterThanOrEqual(30);
        expect(p.bgmId).not.toBe('none');
      }
      expect(VALID_MUSIC_TRACK_IDS.has(p.bgmId)).toBe(true);
      // Open-loop floor safety: forward/backward/arc single step <= 0.6s & speed <= 55
      for (const s of p.steps) {
        if (
          s.type === 'move' &&
          (s.direction === 'forward' ||
            s.direction === 'backward' ||
            s.direction === 'arc_left' ||
            s.direction === 'arc_right')
        ) {
          expect(s.durationSec).toBeLessThanOrEqual(0.6);
          expect(s.speed).toBeLessThanOrEqual(55);
        }
      }

      // Actually execute EVERY built-in preset end-to-end through SequenceRunner + R1Controller
      const runMock = createBridgeMock();
      const runCtrl = new R1Controller(runMock, { heartbeatMs: 200, motorIntervalMs: 50 });
      const runSeq = new SequenceRunner();
      const runP = runSeq.run(p.steps, runCtrl);
      await vi.advanceTimersByTimeAsync((est + 5) * 1000);
      expect(await runP).toBe('completed');
      expect(runMock.estopSent()).toBe(0);
      expect(runCtrl.isDriving).toBe(false);
    }

    expect(directionToMotor('arc_left', 50)).toEqual({ left: 18, right: 50 });
    expect(directionToMotor('arc_right', 50)).toEqual({ left: 50, right: 18 });

    // All 9 preset faces (including music, cool, wink) are exact 8x15 and encode to 17B
    expect(PRESET_FACES.length).toBe(9);
    for (const face of PRESET_FACES) {
      expect(face.art.length).toBe(MATRIX_ROWS);
      for (const row of face.art) {
        expect(row.length).toBe(MATRIX_COLS);
      }
      const payload = encodeBitmapPayload(asciiToGrid(face.art), 4);
      expect(payload.length).toBe(17);
      expect(payload[0]).toBe(0x47);
    }
  });

  it('restores onSpeakStateChange(false) on completion, abort & error, and enforces motor-stop before 0x48/0x42/0x40', async () => {
    const mock = createBridgeMock();
    const ctrl = new R1Controller(mock, { heartbeatMs: 200, motorIntervalMs: 100 });
    const runner = new SequenceRunner();

    // 1. Normal completion
    const normalStates: boolean[] = [];
    const okP = runner.run(
      [{ id: 'sp0', type: 'speak', text: '跳舞啦！', voice: 'longhua_v2', waitSec: 1.0 }],
      ctrl,
      { onSpeakStateChange: (s) => normalStates.push(s) }
    );
    await vi.advanceTimersByTimeAsync(1100);
    expect(await okP).toBe('completed');
    expect(normalStates).toEqual([true, false]);

    // 2. Mid-speak abort
    const abortStates: boolean[] = [];
    const abortP = runner.run(
      [{ id: 'sp1', type: 'speak', text: '跳舞啦！', voice: 'longhua_v2', waitSec: 3.0 }],
      ctrl,
      { onSpeakStateChange: (s) => abortStates.push(s) }
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(abortStates).toEqual([true]);
    runner.abort({ stopRobot: false, emitEstop: false });
    expect(await abortP).toBe('aborted');
    expect(abortStates).toEqual([true, false]);

    // 3. Speak rejection -> still restores false AND triggers estop
    const errMock = createBridgeMock({ failOnOpcode: 0x43 });
    const errCtrl = new R1Controller(errMock);
    const errStates: boolean[] = [];
    await expect(
      runner.run(
        [{ id: 'sp2', type: 'speak', text: '失败测试', voice: 'longhua_v2', waitSec: 1.0 }],
        errCtrl,
        { onSpeakStateChange: (s) => errStates.push(s) }
      )
    ).rejects.toThrow('simulated step error');
    expect(errStates).toEqual([true, false]);
    expect(errMock.estopSent()).toBe(1);

    // 4. Native AI protocol encoding & bounds
    expect(bytesToHex(encodeUnlockAiPayload())).toBe('48');
    expect(bytesToHex(encodeOpenAiPayload(0))).toBe('4200');
    expect(bytesToHex(encodeOpenAiPayload(5))).toBe('4205');
    expect(() => encodeOpenAiPayload(-1)).toThrow(RangeError);
    expect(() => encodeOpenAiPayload(256)).toThrow(RangeError);
    expect(() => encodeOpenAiPayload(1.5)).toThrow(RangeError);

    // 5. unlockAi() stops active motor + drops throttled pending motor BEFORE sending 0x48, then openAiChat sends 0x42
    await ctrl.drive(50, 50);
    const throttledMotor = ctrl.drive(70, 70); // queued in pendingMotor
    await ctrl.unlockAi();
    await throttledMotor;
    await ctrl.openAiChat(2);
    await vi.advanceTimersByTimeAsync(300);
    expect(ctrl.isDriving).toBe(false);
    expect(mock.sent.slice(-3)).toEqual(['410000', '48', '4202']);
    expect(mock.sent.some((h) => h === '414646')).toBe(false);

    // 6. resetRobot() also stops active motor + drops throttled pending motor BEFORE sending 0x40
    await ctrl.drive(55, 55);
    const throttledBeforeReset = ctrl.drive(80, 80);
    await ctrl.resetRobot();
    await throttledBeforeReset;
    await vi.advanceTimersByTimeAsync(300);
    expect(ctrl.isDriving).toBe(false);
    expect(mock.sent.slice(-2)).toEqual(['410000', '40']);
    expect(mock.sent.some((h) => h === '415050')).toBe(false);

    // 7. If STOP write fails twice, unlockAi / openAiChat / resetRobot MUST abort, disconnect BLE, and NEVER send 48/42/40!
    for (const op of ['unlockAi', 'openAiChat', 'resetRobot'] as const) {
      let connected = true;
      let disconnects = 0;
      const trace: string[] = [];
      const failStopTransport: R1Transport = {
        mode: 'web-bluetooth',
        get isConnected() {
          return connected;
        },
        deviceName: '小帮R1-FAILSTOP',
        canEmergencyStop: () => connected,
        async connect() {
          connected = true;
        },
        async disconnect() {
          disconnects++;
          connected = false;
        },
        async sendPayload(payload) {
          const hex = bytesToHex(payload);
          if (hex === '410000') {
            trace.push('STOP_FAIL');
            throw new Error('GATT stop write failed');
          }
          trace.push(hex);
        },
        async sendEmergencyStop() {},
        onNotify: () => () => {},
        onDisconnect: () => () => {},
        onEmergencyStop: () => () => {},
      };
      const failCtrl = new R1Controller(failStopTransport, { heartbeatMs: 200 });
      await failCtrl.connect();
      await failCtrl.drive(50, 50);
      // Even after a failed joystick-release drive(0, 0) sets isDriving=false, motorNeedsStop stays true!
      await failCtrl.drive(0, 0);
      expect(failCtrl.isDriving).toBe(false);
      await expect(
        op === 'openAiChat' ? failCtrl.openAiChat(0) : failCtrl[op]()
      ).rejects.toThrow('停车指令写入失败');
      expect(trace).toEqual(['413232', 'STOP_FAIL', 'STOP_FAIL', 'STOP_FAIL']);
      expect(disconnects).toBe(1);
      expect(failCtrl.state).toBe('disconnected');
    }
  });

  it('executes long multi-segment speak steps inside Sequencer with BGM ducking and immediate mid-speak abort', async () => {
    const mock = createBridgeMock();
    const ctrl = new R1Controller(mock);
    const runner = new SequenceRunner();

    const longStory =
      '从前有一只聪明的小机器人，名叫帮帮号。它最喜欢和小朋友们一起探索科学世界！' +
      '有一天早晨，阳光照进窗台，帮帮号打开了点阵屏上的大笑脸。' +
      '它说：“今天我们去院子里观察蚂蚁搬家吧！”小朋友开心地鼓起掌来。' +
      '他们沿着花坛慢慢走，看到一队小蚂蚁排着整齐的队伍搬运面包屑；每一只都特别努力。';

    const speakStates: boolean[] = [];
    const runP = runner.run(
      [{ id: 'long1', type: 'speak', text: longStory, voice: 'longqiang_v2', waitSec: 40 }],
      ctrl,
      { onSpeakStateChange: (s) => speakStates.push(s) }
    );
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await runP).toBe('completed');
    expect(mock.sent.filter((h) => h.startsWith('430c')).length).toBeGreaterThanOrEqual(2);
    expect(speakStates).toEqual([true, false]);

    // Mid-speak abort cancels remaining segments immediately and restores ducking
    const abortMock = createBridgeMock();
    const abortCtrl = new R1Controller(abortMock);
    const abortStates: boolean[] = [];
    const abortP = runner.run(
      [{ id: 'long2', type: 'speak', text: longStory, voice: 'longqiang_v2', waitSec: 40 }],
      abortCtrl,
      { onSpeakStateChange: (s) => abortStates.push(s) }
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(abortMock.sent.length).toBe(1);
    runner.abort({ stopRobot: false, emitEstop: false });
    expect(await abortP).toBe('aborted');
    expect(abortStates).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(abortMock.sent.length).toBe(1);
  });
});

describe('detectAppMode', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('prioritizes capacitor-ble on native Capacitor runtime even on https://localhost without Web Bluetooth', async () => {
    const fetchSpy = vi.fn();
    const mode = await detectAppMode({
      isCapacitorNative: true,
      protocol: 'https:',
      isSecureContext: true,
      hasWebBluetooth: false,
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    expect(mode).toBe('capacitor-ble');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses web-bluetooth on https without probing /api/health', async () => {
    const fetchSpy = vi.fn();
    const mode = await detectAppMode({
      isCapacitorNative: false,
      protocol: 'https:',
      isSecureContext: true,
      hasWebBluetooth: true,
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    expect(mode).toBe('web-bluetooth');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns unsupported on https without Web Bluetooth', async () => {
    const mode = await detectAppMode({
      protocol: 'https:',
      isSecureContext: true,
      hasWebBluetooth: false,
    });
    expect(mode).toBe('unsupported');
  });

  it('uses bridge on http when /api/health returns valid JSON mode=bridge', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
      json: async () => ({ ok: true, mode: 'bridge' }),
    });
    const mode = await detectAppMode({
      protocol: 'http:',
      isSecureContext: false,
      hasWebBluetooth: false,
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    expect(mode).toBe('bridge');
  });

  it('rejects HTML fallback 200 responses and handles 800ms timeout & 500 error cleanly', async () => {
    const htmlFetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'text/html' }),
      json: async () => ({ ok: true, mode: 'bridge' }),
    });
    expect(
      await detectAppMode({
        protocol: 'http:',
        isSecureContext: true,
        hasWebBluetooth: true,
        fetchFn: htmlFetch as unknown as typeof fetch,
      })
    ).toBe('web-bluetooth');

    const slowFetch = vi.fn().mockImplementation(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener('abort', () =>
            rej(new DOMException('Aborted', 'AbortError'))
          );
        })
    );
    const modeP = detectAppMode({
      protocol: 'http:',
      isSecureContext: false,
      hasWebBluetooth: false,
      fetchFn: slowFetch as unknown as typeof fetch,
      healthTimeoutMs: 800,
    });
    await vi.advanceTimersByTimeAsync(850);
    expect(await modeP).toBe('unsupported');

    const errFetch = vi.fn().mockResolvedValue({ ok: false, status: 500, headers: new Headers() });
    expect(
      await detectAppMode({
        protocol: 'http:',
        isSecureContext: false,
        hasWebBluetooth: false,
        fetchFn: errFetch as unknown as typeof fetch,
      })
    ).toBe('unsupported');
  });
});
