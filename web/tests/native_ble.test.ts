import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { R1Controller } from '../src/controller/r1Controller';
import {
  bytesToHex,
  DEFAULT_NAME_PREFIX,
  encodeResetPayload,
  encodeScrollTextPayload,
  encodeSpeakPayload,
  MAX_FRAGMENTED_PAYLOAD_BYTES,
  UUID_NOTIFY,
  UUID_SERVICE,
  UUID_WRITE,
} from '../src/protocol/blufi';
import {
  FragmentTransferError,
  PayloadTooLargeError,
  TeardownFailedError,
  TransportTimeoutError,
  UserCancelError,
} from '../src/transport/errors';
import {
  maxPayloadForMtu,
  type NativeBleClientLike,
  type NativeBleScanResultLike,
  NativeBleTransport,
  type RememberedDeviceStore,
} from '../src/transport/nativeBle';
import type { RememberedBleDevice } from '../src/transport/types';

function createMemoryDeviceStore(initial: RememberedBleDevice | null = null): RememberedDeviceStore {
  let saved = initial ? { ...initial } : null;
  return {
    load: () => (saved ? { ...saved } : null),
    save: (d) => {
      saved = { ...d };
    },
    clear: () => {
      saved = null;
    },
  };
}

function createFakeNativeBle(opts?: {
  btEnabled?: boolean;
  mtu?: number;
  failDirectConnectCount?: number;
  scanMatchesTarget?: boolean;
  missingService?: boolean;
  writeWithoutRespOnly?: boolean;
  cancelPicker?: boolean;
  failWriteOnce?: boolean;
  hangFirstWrite?: boolean;
  holdWrite?: () => Promise<void>;
  holdConnect?: () => Promise<void>;
  holdScanStart?: () => Promise<void>;
  disconnectDuringGetMtu?: boolean;
  failDisconnect?: boolean;
}) {
  let stopScanCalls = 0;
  let requestDeviceOpts: unknown = null;
  let requestDeviceCalls = 0;
  let connectCalls = 0;
  let failDirectLeft = opts?.failDirectConnectCount ?? 0;
  let failWriteOnce = opts?.failWriteOnce ?? false;
  let writeCount = 0;

  const events: string[] = [];
  const connectedIds = new Set<string>();
  const disconnectedIds: string[] = [];
  const writtenFrames: Uint8Array[] = [];
  let onDisconnectCb: ((id: string) => void) | undefined;
  let onNotifyCb: ((val: DataView) => void) | undefined;

  const client: NativeBleClientLike = {
    async initialize() {},
    async isEnabled() {
      return opts?.btEnabled ?? true;
    },
    async setDisplayStrings() {},
    async requestDevice(options) {
      requestDeviceCalls++;
      requestDeviceOpts = options;
      if (opts?.cancelPicker) {
        throw new Error('User cancelled device chooser');
      }
      return { deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' };
    },
    async requestLEScan(_options, cb: (r: NativeBleScanResultLike) => void) {
      events.push('scan_start');
      if (opts?.holdScanStart) {
        await opts.holdScanStart();
      }
      if (opts?.scanMatchesTarget) {
        setTimeout(() => {
          cb({ device: { deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' } });
        }, 10);
      }
    },
    async stopLEScan() {
      stopScanCalls++;
      events.push('scan_stop');
    },
    async connect(deviceId, onDisconnect) {
      connectCalls++;
      events.push(`connect:${deviceId}`);
      if (opts?.holdConnect) {
        await opts.holdConnect();
      }
      if (failDirectLeft > 0) {
        failDirectLeft--;
        throw new Error('GATT error 133');
      }
      connectedIds.add(deviceId);
      onDisconnectCb = onDisconnect;
    },
    async disconnect(deviceId) {
      events.push(`disconnect:${deviceId}`);
      if (opts?.failDisconnect) {
        throw new Error('GATT disconnect failed');
      }
      connectedIds.delete(deviceId);
      disconnectedIds.push(deviceId);
    },
    async getServices() {
      if (opts?.missingService) {
        return [{ uuid: '00001800-0000-1000-8000-00805f9b34fb', characteristics: [] }];
      }
      return [
        {
          uuid: UUID_SERVICE,
          characteristics: [
            {
              uuid: UUID_WRITE,
              properties: opts?.writeWithoutRespOnly
                ? { write: false, writeWithoutResponse: true }
                : { write: true },
            },
            { uuid: UUID_NOTIFY, properties: { notify: true } },
          ],
        },
      ];
    },
    async getMtu(deviceId) {
      if (opts?.disconnectDuringGetMtu) {
        // Simulate physical drop mid-getMtu where getMtu throws and plugin fires onDisconnect
        connectedIds.delete(deviceId);
        onDisconnectCb?.(deviceId);
        throw new Error('GATT disconnected during getMtu');
      }
      return opts?.mtu ?? 247;
    },
    async write(_deviceId, _service, _char, value) {
      writeCount++;
      if (writeCount === 1 && opts?.hangFirstWrite) {
        return new Promise<void>(() => {});
      }
      if (writeCount === 1 && opts?.holdWrite) {
        await opts.holdWrite();
      }
      if (failWriteOnce) {
        failWriteOnce = false;
        throw new Error('transient native write failure');
      }
      const frame = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      writtenFrames.push(frame);
      events.push(`write:${bytesToHex(frame.slice(4))}`);
    },
    async startNotifications(_deviceId, _service, _char, cb) {
      onNotifyCb = cb;
    },
    async stopNotifications() {},
  };

  return {
    client,
    events,
    getStopScanCalls: () => stopScanCalls,
    getRequestDeviceCalls: () => requestDeviceCalls,
    getRequestDeviceOpts: () => requestDeviceOpts,
    getConnectCalls: () => connectCalls,
    connectedIds,
    disconnectedIds,
    writtenFrames,
    emitDisconnect: (id: string) => onDisconnectCb?.(id),
    emitNotify: (bytes: Uint8Array, offset = 0) => {
      const padded = new Uint8Array(offset + bytes.length + 2);
      padded.set(bytes, offset);
      onNotifyCb?.(new DataView(padded.buffer, offset, bytes.length));
    },
  };
}

describe('NativeBleTransport (Capacitor 8)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('picks via native namePrefix, enforces seq on write success + rollover, disconnects old GATT even on same MAC, and forwards offset notify', async () => {
    const fake = createFakeNativeBle({ failWriteOnce: true, mtu: 247 });
    const store = createMemoryDeviceStore(null);
    const transport = new NativeBleTransport({
      clientLoader: async () => fake.client,
      deviceStore: store,
    });

    const notifies: string[] = [];
    transport.onNotify((h) => notifies.push(h));

    await transport.connect();
    expect(fake.getRequestDeviceOpts()).toEqual({ namePrefix: DEFAULT_NAME_PREFIX });
    expect(store.load()).toEqual({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' });
    expect(transport.negotiatedMtu).toBe(247);

    fake.emitNotify(new Uint8Array([0x4d, 0x04, 0x00, 0x02, 0x43, 0x00]), 3);
    expect(notifies).toEqual(['4d0400024300']);

    await expect(transport.sendPayload(encodeResetPayload())).rejects.toThrow('transient');
    await transport.sendPayload(encodeResetPayload());
    expect(bytesToHex(fake.writtenFrames[0])).toBe('4d00000140');

    for (let i = 0; i < 255; i++) {
      await transport.sendPayload(encodeResetPayload());
    }
    expect(fake.writtenFrames[255][2]).toBe(255);
    await transport.sendPayload(encodeResetPayload());
    expect(fake.writtenFrames[256][2]).toBe(0);

    // Re-selecting SAME MAC MUST disconnect old physical GATT first before seq resets to 0
    const disconnectsBefore = fake.disconnectedIds.length;
    await transport.connect({ acceptAllDevices: true, forcePicker: true });
    expect(fake.getRequestDeviceOpts()).toEqual({});
    expect(fake.disconnectedIds.length).toBe(disconnectsBefore + 1);
    await transport.sendPayload(encodeResetPayload());
    expect(fake.writtenFrames[fake.writtenFrames.length - 1][2]).toBe(0);
  });

  it('recovers remembered MAC via short scan, stops scan even when cancelled before requestLEScan resolves, and keeps manualDisconnected latched', async () => {
    const fakeOk = createFakeNativeBle({ failDirectConnectCount: 1, scanMatchesTarget: true });
    const store = createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' });
    const tOk = new NativeBleTransport({
      clientLoader: async () => fakeOk.client,
      deviceStore: store,
      shortScanMs: 200,
    });

    const p = tOk.connect();
    await vi.advanceTimersByTimeAsync(50);
    await p;
    expect(tOk.isConnected).toBe(true);
    expect(fakeOk.getConnectCalls()).toBe(2);
    expect(fakeOk.getStopScanCalls()).toBe(1);
    expect(fakeOk.getRequestDeviceCalls()).toBe(0);

    // Manual disconnect latches session auto-connect off even after manual reconnect
    await tOk.disconnect();
    await tOk.connect({ silentAuto: true });
    expect(tOk.isConnected).toBe(false);
    await tOk.connect(); // manual reconnect succeeds
    await tOk.disconnect();
    await tOk.connect({ silentAuto: true });
    expect(tOk.isConnected).toBe(false);

    // Scan cancelled BEFORE requestLEScan resolves MUST STILL invoke stopLEScan
    let releaseScanStart!: () => void;
    const cancelScanFake = createFakeNativeBle({
      failDirectConnectCount: 5,
      holdScanStart: () => new Promise<void>((res) => { releaseScanStart = res; }),
    });
    const tScan = new NativeBleTransport({
      clientLoader: async () => cancelScanFake.client,
      deviceStore: store,
      shortScanMs: 200,
    });
    const scanP = tScan.connect({ silentAuto: true });
    await vi.advanceTimersByTimeAsync(10);
    tScan.cancelPendingConnect();
    releaseScanStart();
    await scanP;
    expect(cancelScanFake.getStopScanCalls()).toBe(1);
    expect(tScan.isConnected).toBe(false);
  });

  it('enforces real negotiated MTU as non-fatal PayloadTooLargeError and rejects FF01 without write capability', async () => {
    expect(maxPayloadForMtu(23)).toBe(16);
    expect(maxPayloadForMtu(247)).toBe(240);

    // FF01 lacking properties.write (writeWithoutResponse only) must be rejected & disconnected
    const noWriteFake = createFakeNativeBle({ writeWithoutRespOnly: true });
    const noWriteStore = createMemoryDeviceStore(null);
    const noWriteT = new NativeBleTransport({
      clientLoader: async () => noWriteFake.client,
      deviceStore: noWriteStore,
    });
    await expect(noWriteT.connect()).rejects.toThrow('有响应写特征');
    expect(noWriteFake.disconnectedIds).toContain('AA:BB:CC:DD:EE:FF');
    expect(noWriteStore.load()).toBeNull();

    // MTU=23 automatically BluFi-fragments an 18B payload into 2 frames <= 20B ATT limit!
    const fake = createFakeNativeBle({ mtu: 23 });
    const transport = new NativeBleTransport({
      clientLoader: async () => fake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const ctrl = new R1Controller(transport);
    await ctrl.connect();

    await expect(ctrl.scrollText('0123456789ABCDEF')).resolves.toBeUndefined();
    expect(fake.writtenFrames.length).toBe(2);
    expect(fake.writtenFrames[0][1]).toBe(0x10);
    expect(fake.writtenFrames[0][2]).toBe(0);
    expect(fake.writtenFrames[0].length).toBeLessThanOrEqual(20);
    expect(fake.writtenFrames[1][1]).toBe(0x00);
    expect(fake.writtenFrames[1][2]).toBe(1);
    expect(fake.writtenFrames[1].length).toBeLessThanOrEqual(20);

    // Oversized payload (> MAX_FRAGMENTED_PAYLOAD_BYTES) through CommandQueue + R1Controller.onWriteError
    // MUST throw non-fatal PayloadTooLargeError WITHOUT disconnecting BLE!
    await expect(
      ctrl.queue.enqueue(new Uint8Array(MAX_FRAGMENTED_PAYLOAD_BYTES + 1).fill(0x43), true)
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(ctrl.state).toBe('connected');
    expect(fake.disconnectedIds.length).toBe(0);
    await expect(ctrl.scrollText('HELLO')).resolves.toBeUndefined();
    expect(fake.writtenFrames.length).toBe(3);
    expect(fake.writtenFrames[2][2]).toBe(2);
  });

  it('sends BluFi multi-fragment TTS atomically without motor heartbeat interleaving and disconnects cleanly on mid-fragment estop', async () => {
    // 1. Atomic multi-fragment send: motor heartbeat fires during frag#0 -> MUST wait until ALL fragments finish!
    let releaseFrag0!: () => void;
    let writeIdx = 0;
    const atomicFake = createFakeNativeBle({
      mtu: 185,
      holdWrite: () => new Promise<void>((res) => { releaseFrag0 = res; }),
    });
    const origWrite = atomicFake.client.write.bind(atomicFake.client);
    atomicFake.client.write = async (d, s, c, v, o) => {
      writeIdx++;
      return origWrite(d, s, c, v, o);
    };
    const atomicT = new NativeBleTransport({
      clientLoader: async () => atomicFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const atomicCtrl = new R1Controller(atomicT, { heartbeatMs: 100, motorIntervalMs: 50 });
    await atomicCtrl.connect();

    const longSpeakP = atomicCtrl.speak('石'.repeat(85), 'longqiang_v2'); // 269B payload -> 2 frags at MTU=185
    await vi.advanceTimersByTimeAsync(20);
    // Queue motor drive while frag#0 is still in flight
    const motorP = atomicCtrl.drive(50, 50);
    await vi.advanceTimersByTimeAsync(150);
    releaseFrag0();
    await Promise.all([longSpeakP, motorP]);
    await atomicCtrl.drive(0, 0);

    // Written frames: frag#0 (ctrl=0x10, seq=0), frag#1 (ctrl=0x00, seq=1), then motor (413232, seq=2), then stop (410000, seq=3)
    expect(writeIdx).toBe(4);
    expect(atomicFake.writtenFrames[0][1]).toBe(0x10);
    expect(atomicFake.writtenFrames[0][2]).toBe(0);
    expect(atomicFake.writtenFrames[1][1]).toBe(0x00);
    expect(atomicFake.writtenFrames[1][2]).toBe(1);
    expect(bytesToHex(atomicFake.writtenFrames[2].slice(4))).toBe('413232');
    expect(atomicFake.writtenFrames[2][2]).toBe(2);

    // 2. Mid-fragment emergency stop (after frag#0 written): aborts frag#1 AND disconnects BLE so zero half-packet remains!
    let releaseMidFrag0!: () => void;
    const abortFake = createFakeNativeBle({
      mtu: 185,
      holdWrite: () => new Promise<void>((res) => { releaseMidFrag0 = res; }),
    });
    const abortT = new NativeBleTransport({
      clientLoader: async () => abortFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const abortCtrl = new R1Controller(abortT);
    const abortStates: Array<{ state: string; reason?: string; isError?: boolean }> = [];
    abortCtrl.onStateChange((state, reason, isError) => {
      abortStates.push({ state, reason, isError });
    });
    await abortCtrl.connect();

    const speakAbortP = abortCtrl.speak('石'.repeat(85), 'longqiang_v2').catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(10);
    // Mid-fragment emergencyStop MUST resolve cleanly as true (never reject with misleading write-timeout error)
    const estopP = abortCtrl.emergencyStop('local');
    releaseMidFrag0();
    const err = await speakAbortP;
    const estopOk = await estopP;

    expect(err).toBeInstanceOf(Error);
    expect(estopOk).toBe(true);
    // Only frag#0 reached wire; frag#1 was aborted and physical BLE disconnected to wipe half-packet!
    expect(abortFake.writtenFrames.length).toBe(1);
    expect(abortFake.writtenFrames[0][1]).toBe(0x10);
    expect(abortFake.disconnectedIds).toContain('AA:BB:CC:DD:EE:FF');
    expect(abortCtrl.state).toBe('disconnected');
    const lastState = abortStates[abortStates.length - 1];
    expect(lastState).toEqual({
      state: 'disconnected',
      reason: '急停已中止分片并安全释放蓝牙',
      isError: false,
    });

    // 3. Per-fragment timeout refresh: 4 fragments at 600ms each (2400ms total > 1500ms) succeeds cleanly!
    const slowStepFake = createFakeNativeBle({ mtu: 23 }); // maxChunk=16
    const origSlowWrite = slowStepFake.client.write.bind(slowStepFake.client);
    slowStepFake.client.write = async (d, s, c, v, o) => {
      await new Promise((res) => setTimeout(res, 600));
      return origSlowWrite(d, s, c, v, o);
    };
    const slowStepT = new NativeBleTransport({
      clientLoader: async () => slowStepFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const slowStepCtrl = new R1Controller(slowStepT, { writeTimeoutMs: 1500 });
    await slowStepCtrl.connect();

    const payload50 = encodeSpeakPayload('一二三四五六七八九十十二', 'longqiang_v2'); // 2+12+36=50B -> 4 frags at maxChunk=16
    const multiP = slowStepCtrl.queue.enqueue(payload50, true);
    await vi.advanceTimersByTimeAsync(2600);
    await expect(multiP).resolves.toBeUndefined();
    expect(slowStepFake.writtenFrames.length).toBe(4);
    expect(slowStepCtrl.state).toBe('connected');

    // 4. Mid-fragment stall on frag#2 (> writeTimeoutMs): triggers TransportTimeoutError, aborts frag#3..4, and disconnects BLE!
    const stallFake = createFakeNativeBle({ mtu: 23 }); // 4 frags for payload50
    let stallCall = 0;
    const origStallWrite = stallFake.client.write.bind(stallFake.client);
    stallFake.client.write = async (d, s, c, v, o) => {
      stallCall++;
      if (stallCall === 2) {
        // Hang frag#2 forever until queue step timeout fires
        return new Promise<void>(() => {});
      }
      return origStallWrite(d, s, c, v, o);
    };
    const stallT = new NativeBleTransport({
      clientLoader: async () => stallFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const stallCtrl = new R1Controller(stallT, { writeTimeoutMs: 1500 });
    await stallCtrl.connect();

    const stallErrP = stallCtrl.queue.enqueue(payload50, true).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1600);
    const stallErr = await stallErrP;
    expect(stallErr).toBeInstanceOf(TransportTimeoutError);
    expect(stallCall).toBe(2);
    expect(stallFake.writtenFrames.length).toBe(1); // only frag#1 succeeded before frag#2 stalled
    expect(stallFake.disconnectedIds).toContain('AA:BB:CC:DD:EE:FF');
    expect(stallCtrl.state).toBe('disconnected');

    // 5. Pre-fragment abort (partialSent=false): link stays healthy and connected (no false disconnect)!
    const preAbortFake = createFakeNativeBle({ mtu: 185 });
    const preAbortT = new NativeBleTransport({
      clientLoader: async () => preAbortFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const preAbortCtrl = new R1Controller(preAbortT);
    await preAbortCtrl.connect();

    const origSendPayload = preAbortT.sendPayload.bind(preAbortT);
    let throwPreAbortOnce = true;
    preAbortT.sendPayload = async (payload, opts) => {
      if (throwPreAbortOnce) {
        throwPreAbortOnce = false;
        throw new FragmentTransferError('预发送阶段已被中止', false);
      }
      return origSendPayload(payload, opts);
    };
    await expect(
      preAbortCtrl.queue.enqueue(encodeSpeakPayload('预中止测试', 'longqiang_v2'), true)
    ).rejects.toSatisfy((e: unknown) => e instanceof FragmentTransferError && e.partialSent === false);
    expect(preAbortCtrl.state).toBe('connected');
    expect(preAbortFake.disconnectedIds.length).toBe(0);
    await expect(preAbortCtrl.scrollText('ALIVE')).resolves.toBeUndefined();
    expect(preAbortFake.writtenFrames.length).toBe(1);
  });

  it('aborts Ready if disconnected mid-getMtu, blocks concurrent connect, guards late write from bumping seq, and handles picker cancel', async () => {
    // 1. Mid-getMtu physical disconnect aborts setup, never commits Ready, never saves lastDevice
    const dropStore = createMemoryDeviceStore(null);
    const dropFake = createFakeNativeBle({ disconnectDuringGetMtu: true });
    const dropT = new NativeBleTransport({
      clientLoader: async () => dropFake.client,
      deviceStore: dropStore,
    });
    await expect(dropT.connect()).rejects.toThrow('建立连接期间蓝牙已断开');
    expect(dropT.isConnected).toBe(false);
    expect(dropStore.load()).toBeNull();

    // 2. Concurrent connect() rejected cleanly while connectLock is held
    let releaseConn!: () => void;
    const concFake = createFakeNativeBle({
      holdConnect: () => new Promise<void>((res) => { releaseConn = res; }),
    });
    const concT = new NativeBleTransport({
      clientLoader: async () => concFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const c1 = concT.connect();
    await expect(concT.connect()).rejects.toThrow('正在连接中');
    await vi.advanceTimersByTimeAsync(10);
    releaseConn();
    await c1;

    // 3. Late-resolving native write after disconnect + reconnect MUST NOT bump new seq
    let releaseLateWrite!: () => void;
    const lateFake = createFakeNativeBle({
      holdWrite: () => new Promise<void>((res) => { releaseLateWrite = res; }),
    });
    const lateT = new NativeBleTransport({
      clientLoader: async () => lateFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    await lateT.connect();
    const lateP = lateT.sendPayload(encodeResetPayload());
    await lateT.disconnect();
    await lateT.connect();
    releaseLateWrite();
    await lateP;
    await lateT.sendPayload(encodeResetPayload());
    expect(lateFake.writtenFrames[lateFake.writtenFrames.length - 1][2]).toBe(0);

    // 4. Picker cancel throws UserCancelError
    const cancelFake = createFakeNativeBle({ cancelPicker: true });
    await expect(
      new NativeBleTransport({
        clientLoader: async () => cancelFake.client,
        deviceStore: createMemoryDeviceStore(null),
      }).connect()
    ).rejects.toBeInstanceOf(UserCancelError);
  });

  it('freezes drive & pulse during disconnect, deduplicates pause+disconnect STOP, isolates stale timeout across reconnect, and tears down on real 1500ms queue timeout', async () => {
    // 1. Real outer 1500ms queue timeout on hung native write stops 200ms heartbeat & disconnects physical BLE
    const hungFake = createFakeNativeBle({ hangFirstWrite: true });
    const hungT = new NativeBleTransport({
      clientLoader: async () => hungFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const hungCtrl = new R1Controller(hungT, { heartbeatMs: 200, writeTimeoutMs: 1500 });
    await hungCtrl.connect();
    const driveP = hungCtrl.drive(50, 50).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1510);
    expect(await driveP).toBeInstanceOf(TransportTimeoutError);
    expect(hungCtrl.state).toBe('disconnected');
    expect(hungCtrl.isDriving).toBe(false);
    expect(hungFake.disconnectedIds).toContain('AA:BB:CC:DD:EE:FF');

    // 2. Old in-flight write timing out AFTER fast reconnect does NOT tear down the new connection
    const isoFake = createFakeNativeBle({ hangFirstWrite: true });
    const isoT = new NativeBleTransport({
      clientLoader: async () => isoFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const isoCtrl = new R1Controller(isoT, { writeTimeoutMs: 1500 });
    await isoCtrl.connect();
    const staleWriteP = isoCtrl.resetRobot().catch(() => {});
    // Simulate unexpected drop at 200ms, then immediate reconnect at 250ms
    await vi.advanceTimersByTimeAsync(200);
    isoFake.emitDisconnect('AA:BB:CC:DD:EE:FF');
    await isoCtrl.connect();
    expect(isoCtrl.state).toBe('connected');
    // Advance past 1500ms so stale write from old session times out -> new connection MUST stay connected!
    await vi.advanceTimersByTimeAsync(1400);
    await staleWriteP;
    expect(isoCtrl.state).toBe('connected');
    expect(isoT.isConnected).toBe(true);

    // 3. During disconnect() wait (>400ms), drive/pulse are FROZEN and pause+disconnect emit only ONE 410000 STOP!
    let releaseFirst!: () => void;
    const freezeFake = createFakeNativeBle({
      holdWrite: () => new Promise<void>((res) => { releaseFirst = res; }),
    });
    const freezeT = new NativeBleTransport({
      clientLoader: async () => freezeFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const freezeCtrl = new R1Controller(freezeT, { writeTimeoutMs: 1500, disconnectStopTimeoutMs: 1600 });
    await freezeCtrl.connect();

    const firstWrite = freezeCtrl.scrollText('HI');
    // Back-to-back pause (ensureStopped) + appStateChange (disconnect)
    const pauseStopP = freezeCtrl.ensureStopped();
    const discP = freezeCtrl.disconnect('切后台已自动释放蓝牙');

    // New non-zero drive and pulseWheel during disconnect wait MUST be frozen!
    await freezeCtrl.drive(80, 80);
    await expect(freezeCtrl.pulseWheel('left', 45, 300)).rejects.toThrow('冻结');

    await vi.advanceTimersByTimeAsync(500);
    expect(freezeFake.disconnectedIds.length).toBe(0);

    releaseFirst();
    await Promise.all([firstWrite, pauseStopP, discP]);

    // Exact event sequence: write HI -> single 410000 STOP -> disconnect (ZERO post-stop motor frames!)
    const writes = freezeFake.events.filter((e) => e.startsWith('write:') || e.startsWith('disconnect:'));
    expect(writes).toEqual([
      `write:${bytesToHex(encodeScrollTextPayload('HI', 3))}`,
      'write:410000',
      'disconnect:AA:BB:CC:DD:EE:FF',
    ]);
  });

  it('handles cold-start silentAuto when robot is off, rejects missing FFFF service without saving, and cleans up GATT if disconnect cancels pending connect', async () => {
    // 1. Cold-start silentAuto when robot is off -> scans, calls stopLEScan, never opens picker
    const offFake = createFakeNativeBle({ failDirectConnectCount: 5, scanMatchesTarget: false });
    const offStore = createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' });
    const offT = new NativeBleTransport({
      clientLoader: async () => offFake.client,
      deviceStore: offStore,
      shortScanMs: 200,
    });
    const offP = offT.connect({ silentAuto: true });
    await vi.advanceTimersByTimeAsync(250);
    await offP;
    expect(offT.isConnected).toBe(false);
    expect(offFake.getStopScanCalls()).toBe(1);
    expect(offFake.getRequestDeviceCalls()).toBe(0);

    // 2. Missing 0000ffff service -> disconnects GATT and does NOT save lastDevice
    const badFake = createFakeNativeBle({ missingService: true });
    const badStore = createMemoryDeviceStore(null);
    const badT = new NativeBleTransport({
      clientLoader: async () => badFake.client,
      deviceStore: badStore,
    });
    await expect(badT.connect()).rejects.toThrow('不是小帮 R1');
    expect(badT.isConnected).toBe(false);
    expect(badFake.disconnectedIds).toContain('AA:BB:CC:DD:EE:FF');
    expect(badStore.load()).toBeNull();

    // 3. Stale connect() cancelled by disconnect() mid-connect -> cleans up newly opened GATT immediately
    let releaseConn!: () => void;
    const staleFake = createFakeNativeBle({
      holdConnect: () => new Promise<void>((res) => { releaseConn = res; }),
    });
    const staleStore = createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' });
    const staleT = new NativeBleTransport({
      clientLoader: async () => staleFake.client,
      deviceStore: staleStore,
    });
    const staleCtrl = new R1Controller(staleT);
    const connP = staleCtrl.connect().catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    const discP = staleCtrl.disconnect('用户取消连接');
    releaseConn();
    await Promise.all([connP, discP]);
    expect(staleCtrl.state).toBe('disconnected');
    expect(staleT.isConnected).toBe(false);
    expect(staleFake.disconnectedIds).toContain('AA:BB:CC:DD:EE:FF');
  });

  it('preserves emergencyStop during disconnect wait, isolates stopInFlight across reconnect, deduplicates completed pause+disconnect STOP, and aborts if old GATT disconnect fails', async () => {
    // 1. emergencyStop() fired DURING disconnect() waiting on an in-flight write + queued normal STOP
    //    MUST NOT be cancelled by disconnect(); replacement emergency 410000 completes BEFORE GATT disconnect!
    let releaseFirst!: () => void;
    const estopFake = createFakeNativeBle({
      holdWrite: () => new Promise<void>((res) => { releaseFirst = res; }),
    });
    const estopT = new NativeBleTransport({
      clientLoader: async () => estopFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const estopCtrl = new R1Controller(estopT, { writeTimeoutMs: 1500, disconnectStopTimeoutMs: 1600 });
    await estopCtrl.connect();

    const firstWrite = estopCtrl.scrollText('HI');
    const normalStopP = estopCtrl.ensureStopped(false);
    const discP = estopCtrl.disconnect('切后台已自动释放蓝牙');
    // User taps red emergency stop while disconnect() is waiting on normalStopP!
    const estopP = estopCtrl.emergencyStop('local');

    await vi.advanceTimersByTimeAsync(50);
    expect(estopFake.disconnectedIds.length).toBe(0);

    releaseFirst();
    const [estopSent] = await Promise.all([estopP, firstWrite, normalStopP, discP]);
    expect(estopSent).toBe(true);
    const estopEvents = estopFake.events.filter(
      (e) => e.startsWith('write:') || e.startsWith('disconnect:')
    );
    expect(estopEvents).toEqual([
      `write:${bytesToHex(encodeScrollTextPayload('HI', 3))}`,
      'write:410000',
      'disconnect:AA:BB:CC:DD:EE:FF',
    ]);

    // 2. Old connection's hanging stopInFlight is NEVER reused after disconnect timeout + fast reconnect
    let releaseOldStop!: () => void;
    const staleStopFake = createFakeNativeBle({
      holdWrite: () => new Promise<void>((res) => { releaseOldStop = res; }),
    });
    const staleStopT = new NativeBleTransport({
      clientLoader: async () => staleStopFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const staleStopCtrl = new R1Controller(staleStopT, {
      writeTimeoutMs: 1500,
      disconnectStopTimeoutMs: 100,
    });
    await staleStopCtrl.connect();
    const oldStopP = staleStopCtrl.ensureStopped(false);
    const oldDiscP = staleStopCtrl.disconnect('超时释放');
    await vi.advanceTimersByTimeAsync(120);
    await oldDiscP;
    expect(staleStopCtrl.state).toBe('disconnected');

    // Fast reconnect before old stop write resolves
    await staleStopCtrl.connect();
    releaseOldStop();
    await oldStopP;
    // New session MUST still emit a fresh 410000 on ensureStopped(false) (neither reusing old stopInFlight nor cleared by it!)
    const writesBefore = staleStopFake.writtenFrames.length;
    await staleStopCtrl.ensureStopped(false);
    expect(staleStopFake.writtenFrames.length).toBe(writesBefore + 1);
    expect(bytesToHex(staleStopFake.writtenFrames[staleStopFake.writtenFrames.length - 1].slice(4))).toBe('410000');

    // 3. pause (ensureStopped) completing BEFORE appStateChange (disconnect) emits ONLY ONE 410000 STOP
    const seqPauseFake = createFakeNativeBle();
    const seqPauseT = new NativeBleTransport({
      clientLoader: async () => seqPauseFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const seqPauseCtrl = new R1Controller(seqPauseT);
    await seqPauseCtrl.connect();
    await seqPauseCtrl.drive(60, 60);
    await seqPauseCtrl.ensureStopped(false); // pause completes first
    await vi.advanceTimersByTimeAsync(80);
    await seqPauseCtrl.disconnect('切后台已自动释放蓝牙'); // appStateChange(false) arrives later
    const stopFrames = seqPauseFake.writtenFrames.filter((f) => bytesToHex(f.slice(4)) === '410000');
    expect(stopFrames.length).toBe(1);

    // 4. Old GATT disconnect() failure inside BOTH connectAndSetup AND explicit disconnect() MUST
    //    preserve the active handle & seq, never scan/reconnect with seq=0, until teardown succeeds!
    const failDiscFake = createFakeNativeBle({ failDisconnect: true, scanMatchesTarget: true });
    const failDiscT = new NativeBleTransport({
      clientLoader: async () => failDiscFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
      shortScanMs: 200,
    });
    const failDiscCtrl = new R1Controller(failDiscT);
    await failDiscCtrl.connect();
    await failDiscCtrl.drive(0, 0); // seq 0 -> 1
    // Reconnect attempt via saved-device path MUST throw TeardownFailedError and NEVER scan!
    await expect(failDiscCtrl.connect()).rejects.toBeInstanceOf(TeardownFailedError);
    // Explicit manual disconnect() failing MUST ALSO throw TeardownFailedError and preserve live handle!
    await expect(failDiscCtrl.disconnect()).rejects.toBeInstanceOf(TeardownFailedError);
    // Subsequent reconnect attempt STILL blocked until physical GATT is actually disconnected!
    await expect(failDiscCtrl.connect()).rejects.toBeInstanceOf(TeardownFailedError);
    expect(failDiscFake.events).not.toContain('scan_start');
    expect(failDiscT.isConnected).toBe(true);
    expect(failDiscCtrl.state).toBe('connected');
    // Subsequent write on preserved GATT continues at seq=1 (never silently reset to 0!)
    await failDiscCtrl.drive(0, 0);
    expect(failDiscFake.writtenFrames.map((f) => f[2])).toEqual([0, 1]);

    // 5. Previous in-flight STOP completing AFTER a new drive(60, 60) MUST NOT clear motorNeedsStop,
    //    so disconnect() still emits a final 410000 STOP!
    let releasePriorStop!: () => void;
    const raceFake = createFakeNativeBle({
      holdWrite: () => new Promise<void>((res) => { releasePriorStop = res; }),
    });
    const raceT = new NativeBleTransport({
      clientLoader: async () => raceFake.client,
      deviceStore: createMemoryDeviceStore({ deviceId: 'AA:BB:CC:DD:EE:FF', name: '小帮R1-DEMO' }),
    });
    const raceCtrl = new R1Controller(raceT);
    await raceCtrl.connect();
    const priorStopP = raceCtrl.drive(0, 0);
    const nextDriveP = raceCtrl.drive(60, 60);
    releasePriorStop();
    await Promise.all([priorStopP, nextDriveP]);
    await raceCtrl.disconnect();
    expect(raceFake.events).toEqual([
      'connect:AA:BB:CC:DD:EE:FF',
      'write:410000',
      'write:413c3c',
      'write:410000',
      'disconnect:AA:BB:CC:DD:EE:FF',
    ]);
  });
});
