import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { R1Controller } from '../src/controller/r1Controller';
import { SequenceRunner } from '../src/sequencer/runner';
import {
  bytesToHex,
  encodeClearScreenPayload,
  encodeMotorPayload,
  encodeResetPayload,
} from '../src/protocol/blufi';
import { CommandQueue } from '../src/transport/queue';
import type { R1Transport, TransportWriteOptions } from '../src/transport/types';
import { UserCancelError } from '../src/transport/webBluetooth';

function createMockTransport(
  mode: 'web-bluetooth' | 'bridge' = 'web-bluetooth',
  opts?: {
    hangFirstWrite?: boolean;
    failConnectError?: Error;
    failMotorWrite?: boolean;
  }
) {
  const sent: Array<{ hex: string; opts?: TransportWriteOptions }> = [];
  let connected = true;
  let estopCount = 0;
  let disconnectCalls = 0;
  let writeCount = 0;
  const disconnectCbs = new Set<(reason?: string) => void>();
  const estopCbs = new Set<(source: string, isSelf: boolean) => void>();
  const notifyCbs = new Set<(hex: string) => void>();

  const transport: R1Transport & {
    sent: typeof sent;
    estopCount: () => number;
    disconnectCalls: () => number;
    triggerDisconnect: (reason?: string) => void;
    triggerRemoteEstop: (source: string) => void;
    triggerNotify: (hex: string) => void;
  } = {
    mode,
    get isConnected() {
      return connected;
    },
    deviceName: '小帮R1-MOCK',
    canEmergencyStop: () => connected,
    sent,
    estopCount: () => estopCount,
    disconnectCalls: () => disconnectCalls,
    triggerDisconnect: (reason) => {
      connected = false;
      for (const cb of disconnectCbs) cb(reason);
    },
    triggerRemoteEstop: (source) => {
      for (const cb of estopCbs) cb(source, false);
    },
    triggerNotify: (hex) => {
      for (const cb of notifyCbs) cb(hex);
    },
    async connect() {
      if (opts?.failConnectError) throw opts.failConnectError;
      connected = true;
    },
    async disconnect() {
      disconnectCalls++;
      connected = false;
    },
    async sendPayload(payload, writeOpts) {
      writeCount++;
      if (opts?.hangFirstWrite && writeCount === 1) {
        return new Promise<void>(() => {});
      }
      if (opts?.failMotorWrite && payload[0] === 0x41 && (payload[1] !== 0 || payload[2] !== 0)) {
        throw new Error('motor write failed');
      }
      sent.push({ hex: bytesToHex(payload), opts: writeOpts });
    },
    async sendEmergencyStop() {
      estopCount++;
      sent.push({ hex: '410000', opts: { reliable: true, emergency: true } });
    },
    onNotify: (cb) => {
      notifyCbs.add(cb);
      return () => notifyCbs.delete(cb);
    },
    onDisconnect: (cb) => {
      disconnectCbs.add(cb);
      return () => disconnectCbs.delete(cb);
    },
    onEmergencyStop: (cb) => {
      estopCbs.add(cb);
      return () => estopCbs.delete(cb);
    },
  };
  return transport;
}

describe('CommandQueue & R1Controller safety', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serializes concurrent writes strictly one at a time', async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const queue = new CommandQueue(async (payload) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((res) => setTimeout(res, 20));
      order.push(bytesToHex(payload));
      active--;
    });

    const p1 = queue.enqueue(new Uint8Array([0x40]));
    const p2 = queue.enqueue(new Uint8Array([0x44]));
    const p3 = queue.enqueue(new Uint8Array([0x46, 0x03, 0x48, 0x69]));

    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([p1, p2, p3]);

    expect(maxActive).toBe(1);
    expect(order).toEqual(['40', '44', '46034869']);
  });

  it('genuinely coalesces rapid motor writes so latest (60,60) replaces stale (40,40)', async () => {
    const sent: string[] = [];
    const queue = new CommandQueue(
      async (payload) => {
        await new Promise((res) => setTimeout(res, 10));
        sent.push(bytesToHex(payload));
      },
      { motorIntervalMs: 100, now: () => Date.now() }
    );

    const m1 = queue.enqueueMotor(encodeMotorPayload(30, 30));
    const m2 = queue.enqueueMotor(encodeMotorPayload(40, 40));
    const m3 = queue.enqueueMotor(encodeMotorPayload(60, 60));

    await vi.advanceTimersByTimeAsync(15);
    await m1;
    expect(sent).toEqual(['411e1e']);

    await vi.advanceTimersByTimeAsync(120);
    await Promise.all([m2, m3]);
    expect(sent).toEqual(['411e1e', '413c3c']);
  });

  it('clears pending throttled motor on enqueueStop & emergencyStop, bypasses throttle/dedupe, and preserves vs cancels normalQueue', async () => {
    const sent: Array<{ hex: string; emergency?: boolean }> = [];
    const queue = new CommandQueue(
      async (payload, opts) => {
        await new Promise((res) => setTimeout(res, 10));
        sent.push({ hex: bytesToHex(payload), emergency: opts?.emergency });
      },
      { motorIntervalMs: 100, now: () => Date.now() }
    );

    // 1. pendingMotor throttled + inflight write -> enqueueStop drops pendingMotor & jumps ahead of queued 0x44 WITHOUT cancelling it
    const m1 = queue.enqueueMotor(encodeMotorPayload(40, 40));
    await vi.advanceTimersByTimeAsync(15);
    await m1; // now inside 100ms throttle cooldown
    const throttledMotor = queue.enqueueMotor(encodeMotorPayload(70, 70));
    const inFlightNormal = queue.enqueue(encodeResetPayload());
    const queuedNormal = queue.enqueue(encodeClearScreenPayload());
    const stopP = queue.enqueueStop();
    await vi.advanceTimersByTimeAsync(45);
    await Promise.all([throttledMotor, inFlightNormal, queuedNormal, stopP]);
    expect(sent).toEqual([
      { hex: '412828', emergency: false },
      { hex: '40', emergency: false },
      { hex: '410000', emergency: false },
      { hex: '44', emergency: false },
    ]);

    // 2. emergencyStop drops pendingMotor AND cancels normalQueue, AND consecutive emergencyStop bypasses dedupe
    sent.length = 0;
    const m2 = queue.enqueueMotor(encodeMotorPayload(50, 50));
    await vi.advanceTimersByTimeAsync(15);
    await m2;
    const throttled2 = queue.enqueueMotor(encodeMotorPayload(80, 80));
    const inflight = queue.enqueue(encodeResetPayload());
    const droppedNormal = queue.enqueue(encodeClearScreenPayload());
    const droppedErr = droppedNormal.catch((e: Error) => e.message);
    const estop1 = queue.emergencyStop();
    await vi.advanceTimersByTimeAsync(40);
    await Promise.all([throttled2, inflight, estop1]);
    expect(await droppedErr).toContain('急停取消');

    // Second consecutive emergencyStop still sends 410000 (no dedupe)
    const estop2 = queue.emergencyStop();
    await vi.advanceTimersByTimeAsync(20);
    await estop2;
    expect(sent).toEqual([
      { hex: '413232', emergency: false },
      { hex: '40', emergency: false },
      { hex: '410000', emergency: true },
      { hex: '410000', emergency: true },
    ]);
  });

  it('recovers CommandQueue after 1500ms timeout (no deadlock) and releases physical BLE ONLY in web-bluetooth mode', async () => {
    // 1. Standalone CommandQueue continues accepting commands after a hung write times out
    let attempt = 0;
    const rawQueue = new CommandQueue(
      async () => {
        attempt++;
        if (attempt === 1) return new Promise<void>(() => {});
      },
      { writeTimeoutMs: 1500 }
    );
    const hung = rawQueue.enqueue(encodeResetPayload()).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(1510);
    expect(await hung).toContain('超时');
    await expect(rawQueue.emergencyStop()).resolves.toBeUndefined();
    expect(attempt).toBe(2);

    // 2. R1Controller in web-bluetooth mode releases physical BLE on write timeout
    const bleMock = createMockTransport('web-bluetooth', { hangFirstWrite: true });
    const bleCtrl = new R1Controller(bleMock, { writeTimeoutMs: 1500, heartbeatMs: 200 });
    const p1 = bleCtrl.resetRobot().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(1510);
    expect(await p1).toContain('超时');
    expect(bleMock.disconnectCalls()).toBe(1);

    // 3. R1Controller in bridge mode MUST NOT call global disconnect_ble on a single client timeout
    const bridgeMock = createMockTransport('bridge', { hangFirstWrite: true });
    const bridgeCtrl = new R1Controller(bridgeMock, { writeTimeoutMs: 1500, heartbeatMs: 200 });
    const p2 = bridgeCtrl.resetRobot().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(1510);
    expect(await p2).toContain('超时');
    expect(bridgeMock.disconnectCalls()).toBe(0);
  });

  it('handles 200ms heartbeat, drive(0,0) stopping heartbeat without estop, remote estop, cancel vs real connect error, and pulseWheel finally stop', async () => {
    const mock = createMockTransport('bridge');
    const ctrl = new R1Controller(mock, { heartbeatMs: 200, motorIntervalMs: 50 });

    await ctrl.drive(50, 50);
    await vi.advanceTimersByTimeAsync(620);
    expect(mock.sent.filter((s) => s.hex === '413232').length).toBeGreaterThanOrEqual(3);

    // drive(0, 0) stops heartbeat AND does NOT trigger bridge sendEmergencyStop
    await ctrl.drive(0, 0);
    expect(mock.estopCount()).toBe(0);
    expect(mock.sent[mock.sent.length - 1].hex).toBe('410000');
    const countAfterStop = mock.sent.length;
    await vi.advanceTimersByTimeAsync(600);
    expect(mock.sent.length).toBe(countAfterStop);

    // Remote emergency_stop also stops active heartbeat
    await ctrl.drive(40, 40);
    mock.triggerRemoteEstop('other_device');
    const countAfterRemote = mock.sent.length;
    await vi.advanceTimersByTimeAsync(600);
    expect(mock.sent.length).toBe(countAfterRemote);
    expect(ctrl.isDriving).toBe(false);

    // Explicit emergencyStop calls bridge sendEmergencyStop
    expect(await ctrl.emergencyStop('local')).toBe(true);
    expect(mock.estopCount()).toBe(1);

    // UserCancelError resolves quietly; real error rethrows
    const cancelMock = createMockTransport('web-bluetooth', {
      failConnectError: new UserCancelError(),
    });
    const cancelCtrl = new R1Controller(cancelMock);
    await expect(cancelCtrl.connect()).resolves.toBeUndefined();

    const realErrMock = createMockTransport('web-bluetooth', {
      failConnectError: new Error('所选设备不是小帮 R1'),
    });
    const realErrCtrl = new R1Controller(realErrMock);
    await expect(realErrCtrl.connect()).rejects.toThrow('不是小帮 R1');

    // pulseWheel failure STILL sends (0,0) in finally
    const failMotorMock = createMockTransport('web-bluetooth', { failMotorWrite: true });
    const failMotorCtrl = new R1Controller(failMotorMock);
    await expect(failMotorCtrl.pulseWheel('left', 45, 300)).rejects.toThrow('motor write failed');
    expect(failMotorMock.sent[failMotorMock.sent.length - 1].hex).toBe('410000');
  });

  it('flushes pending throttled motor on remote estop without echo, and tracks isDriving during pulseWheel', async () => {
    const mock = createMockTransport('bridge');
    const ctrl = new R1Controller(mock, { heartbeatMs: 200, motorIntervalMs: 100 });

    // Send one motor frame to arm 100ms throttle, then queue a second throttled motor frame
    await ctrl.drive(30, 30);
    const pendingMotorP = ctrl.drive(70, 70);
    // Remote emergency stop arrives before throttle expires -> must flush 70,70 silently without echo!
    mock.triggerRemoteEstop('other_phone');
    await pendingMotorP;
    await vi.advanceTimersByTimeAsync(800);
    expect(mock.sent.some((s) => s.hex === '414646')).toBe(false);
    expect(mock.estopCount()).toBe(0);

    // pulseWheel queued behind an in-flight write + lifecycle drive(0,0) -> MUST drop queued pulse (never 410000 -> 412d00!)
    let releaseBlocker!: () => void;
    let calls = 0;
    const seqSent: string[] = [];
    const slowMock: R1Transport = {
      mode: 'web-bluetooth',
      isConnected: true,
      deviceName: '小帮R1-SLOW',
      canEmergencyStop: () => true,
      async connect() {},
      async disconnect() {},
      async sendPayload(payload) {
        calls++;
        if (calls === 1) {
          await new Promise<void>((res) => {
            releaseBlocker = res;
          });
        }
        seqSent.push(bytesToHex(payload));
      },
      async sendEmergencyStop() {},
      onNotify: () => () => {},
      onDisconnect: () => () => {},
      onEmergencyStop: () => () => {},
    };
    const slowCtrl = new R1Controller(slowMock, { heartbeatMs: 200 });
    const blockerP = slowCtrl.resetRobot(); // holds inFlight
    const queuedPulseP = slowCtrl.pulseWheel('left', 45, 300); // sits in normalQueue as 412d00
    const lifecycleStopP = slowCtrl.drive(0, 0); // lifecycle pause while pulse is queued
    releaseBlocker();
    await Promise.all([blockerP, queuedPulseP, lifecycleStopP]);
    expect(seqSent).toEqual(['40', '410000']);
    expect(slowCtrl.isDriving).toBe(false);
  });

  it('supports startR1 (0x49), parses FF02 0x42/0x43 ACKs, and clamps wiggleCelebrate safely', async () => {
    const mock = createMockTransport('web-bluetooth');
    const ctrl = new R1Controller(mock, { heartbeatMs: 200 });
    const acks: Array<{ opcode: number; status: number; ok: boolean }> = [];
    ctrl.onCommandAck((a) => acks.push({ opcode: a.opcode, status: a.status, ok: a.ok }));

    await ctrl.resetRobot();
    await ctrl.startR1();
    await ctrl.unlockAi();
    await ctrl.openAiChat(1);
    expect(mock.sent.map((s) => s.hex)).toEqual(['40', '49', '48', '4201']);

    mock.triggerNotify('4d0001024200');
    mock.triggerNotify('4d0002024301');
    expect(acks).toEqual([
      { opcode: 0x42, status: 0, ok: true },
      { opcode: 0x43, status: 1, ok: false },
    ]);

    // wiggleCelebrate clamps speed <= 40 (0x28 / 0xd8) and duration <= 250ms, always stops (0,0)
    mock.sent.length = 0;
    const wiggleP = ctrl.wiggleCelebrate(99, 999);
    await vi.advanceTimersByTimeAsync(260);
    await wiggleP;
    expect(mock.sent.map((s) => s.hex)).toEqual(['4128d8', '41d828', '410000']);
    expect(ctrl.isDriving).toBe(false);

    // Aborting wiggleCelebrate mid-way via direct drive() takeover cancels wiggle cleanly without sending (0,0)
    mock.sent.length = 0;
    const wTakeover = ctrl.wiggleCelebrate(30, 220);
    await vi.advanceTimersByTimeAsync(40);
    await ctrl.drive(50, 50);
    await vi.advanceTimersByTimeAsync(240);
    await wTakeover;
    expect(mock.sent.some((s) => s.hex === '41e21e')).toBe(false); // second wiggle half NEVER ran!
    expect(mock.sent.some((s) => s.hex === '410000')).toBe(false); // wiggle finally did NOT stop active drive!
    expect(ctrl.isDriving).toBe(true);
    await ctrl.drive(0, 0);

    // Aborting wiggleCelebrate mid-way via emergencyStop stops immediately without resuming second half
    mock.sent.length = 0;
    const w2 = ctrl.wiggleCelebrate(30, 220);
    await vi.advanceTimersByTimeAsync(40);
    await ctrl.emergencyStop('local');
    await vi.advanceTimersByTimeAsync(300);
    await w2;
    expect(mock.sent.map((s) => s.hex)).toEqual(['411ee2', '410000']);

    // cancelWiggle() stops in-flight wiggle immediately (blocking second-half reverse spin)
    // and leaves controller idle so resetRobot(false) sends 0x40 cleanly
    mock.sent.length = 0;
    const w3 = ctrl.wiggleCelebrate(32, 220);
    await vi.advanceTimersByTimeAsync(40);
    expect(ctrl.isWiggling).toBe(true);
    expect(ctrl.isDriving).toBe(true);
    await ctrl.cancelWiggle();
    expect(ctrl.isWiggling).toBe(false);
    expect(ctrl.isDriving).toBe(false);
    await ctrl.resetRobot(false);
    await vi.advanceTimersByTimeAsync(300);
    await w3;
    expect(mock.sent.map((s) => s.hex)).toEqual(['4120e0', '410000', '40']);

    // cancelWiggle() is a safe no-op during normal manual driving
    mock.sent.length = 0;
    await ctrl.drive(50, 50);
    expect(ctrl.isWiggling).toBe(false);
    await ctrl.cancelWiggle();
    expect(ctrl.isDriving).toBe(true);
    expect(mock.sent.map((s) => s.hex)).toEqual(['413232']);
    await ctrl.drive(0, 0);
  });

  it('stops active sequencer move step immediately with (0,0) and clears heartbeat when interrupted by AI query', async () => {
    const mock = createMockTransport('web-bluetooth');
    const ctrl = new R1Controller(mock, { heartbeatMs: 200, motorIntervalMs: 50 });
    const runner = new SequenceRunner();

    const runP = runner.run(
      [{ id: 'm1', type: 'move', direction: 'forward', speed: 60, durationSec: 5 }],
      ctrl
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(runner.isRunning).toBe(true);
    expect(ctrl.isDriving).toBe(true);

    // Mirrors submitAiText / btnAiHoldTalk abort + explicit ensureStopped(true)
    runner.abort({ stopRobot: false, emitEstop: false });
    await ctrl.ensureStopped(true);
    const res = await runP;

    expect(res).toBe('aborted');
    expect(ctrl.isDriving).toBe(false);
    expect(mock.sent[mock.sent.length - 1].hex).toBe('410000');

    // No runaway heartbeat frames after interruption
    const countAfterStop = mock.sent.length;
    await vi.advanceTimersByTimeAsync(800);
    expect(mock.sent.length).toBe(countAfterStop);
  });
});
