import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { R1Controller } from '../src/controller/r1Controller';
import { bytesToHex } from '../src/protocol/blufi';
import { SequenceRunner, type SequenceStep } from '../src/sequencer/runner';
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
