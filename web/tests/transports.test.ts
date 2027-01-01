import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { R1Controller } from '../src/controller/r1Controller';
import {
  bytesToHex,
  DEFAULT_NAME_PREFIX,
  encodeMotorPayload,
  encodeResetPayload,
  encodeSpeakPayload,
  UUID_NOTIFY,
  UUID_SERVICE,
  UUID_WRITE,
} from '../src/protocol/blufi';
import { FragmentTransferError } from '../src/transport/errors';
import {
  BridgeTransport,
  resolveBridgeToken,
  type WebSocketLike,
} from '../src/transport/bridgeClient';
import {
  type BluetoothCharacteristicLike,
  type BluetoothDeviceLike,
  type NavigatorBluetoothLike,
  UserCancelError,
  WebBluetoothTransport,
} from '../src/transport/webBluetooth';

describe('WebBluetoothTransport', () => {
  function createFakeBleEnv(opts?: {
    failWriteOnce?: boolean;
    failServiceNotFound?: boolean;
    cancelChooser?: boolean;
    supportsWriteWithoutResponse?: boolean;
    holdFirstWrite?: () => Promise<void>;
  }) {
    let lastRequestOpts: Record<string, unknown> | null = null;
    const written: Array<{ method: 'withResp' | 'withoutResp'; bytes: Uint8Array }> = [];
    let gattConnected = false;
    let disconnectCount = 0;
    let notifyStartCount = 0;
    let failWrite = opts?.failWriteOnce ?? false;
    let writeCalls = 0;
    const devListeners = new Map<string, Set<() => void>>();
    const notifyListeners = new Map<string, Set<(ev: Event) => void>>();

    const writeChar: BluetoothCharacteristicLike = {
      properties: {
        write: true,
        writeWithoutResponse: opts?.supportsWriteWithoutResponse ?? false,
      },
      async writeValueWithResponse(val: BufferSource) {
        writeCalls++;
        if (writeCalls === 1 && opts?.holdFirstWrite) {
          await opts.holdFirstWrite();
        }
        if (failWrite) {
          failWrite = false;
          throw new Error('GATT write error');
        }
        const bytes =
          val instanceof Uint8Array
            ? new Uint8Array(val)
            : new Uint8Array(val as ArrayBuffer);
        written.push({ method: 'withResp', bytes });
      },
      async writeValueWithoutResponse(val: BufferSource) {
        const bytes =
          val instanceof Uint8Array
            ? new Uint8Array(val)
            : new Uint8Array(val as ArrayBuffer);
        written.push({ method: 'withoutResp', bytes });
      },
      async startNotifications() {
        return writeChar;
      },
      async stopNotifications() {
        return writeChar;
      },
      addEventListener() {},
      removeEventListener() {},
    };

    const notifyChar: BluetoothCharacteristicLike = {
      value: null,
      async startNotifications() {
        notifyStartCount++;
        return notifyChar;
      },
      async stopNotifications() {
        return notifyChar;
      },
      addEventListener(type, fn) {
        if (!notifyListeners.has(type)) notifyListeners.set(type, new Set());
        notifyListeners.get(type)!.add(fn);
      },
      removeEventListener(type, fn) {
        notifyListeners.get(type)?.delete(fn);
      },
    };

    const gatt = {
      get connected() {
        return gattConnected;
      },
      async connect() {
        gattConnected = true;
        return gatt;
      },
      disconnect() {
        disconnectCount++;
        gattConnected = false;
      },
      async getPrimaryService(uuid: string) {
        if (opts?.failServiceNotFound) {
          throw new DOMException('No Services matching UUID', 'NotFoundError');
        }
        expect(uuid).toBe(UUID_SERVICE);
        return {
          async getCharacteristic(cuuid: string) {
            if (cuuid === UUID_WRITE) return writeChar;
            if (cuuid === UUID_NOTIFY) return notifyChar;
            throw new Error(`Unexpected char ${cuuid}`);
          },
        };
      },
    };

    const device: BluetoothDeviceLike = {
      name: '小帮R1-TEST',
      gatt,
      addEventListener(type, cb) {
        if (!devListeners.has(type)) devListeners.set(type, new Set());
        devListeners.get(type)!.add(cb);
      },
      removeEventListener(type, cb) {
        devListeners.get(type)?.delete(cb);
      },
    };

    const bt: NavigatorBluetoothLike = {
      async requestDevice(req) {
        lastRequestOpts = req;
        if (opts?.cancelChooser) {
          throw new DOMException('User cancelled the requestDevice() chooser.', 'NotFoundError');
        }
        return device;
      },
    };

    return {
      bt,
      getLastRequestOpts: () => lastRequestOpts,
      written,
      getDisconnectCount: () => disconnectCount,
      getNotifyStartCount: () => notifyStartCount,
      listenerCount: (type: string) => devListeners.get(type)?.size ?? 0,
      emitGattDisconnected: () => {
        gattConnected = false;
        for (const cb of [...(devListeners.get('gattserverdisconnected') ?? [])]) cb();
      },
      emitNotify: (raw: Uint8Array) => {
        const target = { value: new DataView(raw.buffer, raw.byteOffset, raw.byteLength) };
        for (const cb of [...(notifyListeners.get('characteristicvaluechanged') ?? [])]) {
          cb({ target } as unknown as Event);
        }
      },
    };
  }

  it('uses namePrefix filter (never 0000ffff), increments seq only on write success, rolls over 255->0, forwards FF02 notify, and resets on reconnect', async () => {
    const env = createFakeBleEnv({ failWriteOnce: true });
    const transport = new WebBluetoothTransport(() => env.bt);
    const notifies: string[] = [];
    const disconnects: string[] = [];
    transport.onNotify((hex) => notifies.push(hex));
    transport.onDisconnect((r) => disconnects.push(r || ''));

    await transport.connect();
    const req = env.getLastRequestOpts()!;
    expect(req).toEqual({
      filters: [{ namePrefix: DEFAULT_NAME_PREFIX }],
      optionalServices: [UUID_SERVICE],
    });
    expect(JSON.stringify(req.filters)).not.toContain('ffff');

    // FF02 notification forwarding
    env.emitNotify(new Uint8Array([0x4d, 0x04, 0x00, 0x02, 0x43, 0x00]));
    expect(notifies).toEqual(['4d0400024300']);

    // First write fails -> seq MUST stay 0
    await expect(transport.sendPayload(encodeResetPayload())).rejects.toThrow('GATT write error');
    await transport.sendPayload(encodeResetPayload());
    expect(bytesToHex(env.written[0].bytes)).toBe('4d00000140');

    // 255 -> 0 rollover
    for (let i = 0; i < 255; i++) {
      await transport.sendPayload(encodeResetPayload());
    }
    expect(env.written[255].bytes[2]).toBe(255);
    await transport.sendPayload(encodeResetPayload());
    expect(env.written[256].bytes[2]).toBe(0);

    // Unexpected gattserverdisconnected cleans state and notifies listener
    env.emitGattDisconnected();
    expect(transport.isConnected).toBe(false);
    expect(disconnects.length).toBe(1);

    // Reconnect with acceptAllDevices resets seq=0 and rebuilds notifications
    await transport.connect({ acceptAllDevices: true });
    expect(env.getLastRequestOpts()).toEqual({
      acceptAllDevices: true,
      optionalServices: [UUID_SERVICE],
    });
    expect(env.getNotifyStartCount()).toBe(2);
    await transport.sendPayload(encodeResetPayload());
    expect(env.written[env.written.length - 1].bytes[2]).toBe(0);
  });

  it('forces writeValueWithResponse for reliable/emergency/multi-fragment frames and aborts cleanly mid-fragment', async () => {
    const env = createFakeBleEnv({ supportsWriteWithoutResponse: true });
    const transport = new WebBluetoothTransport(() => env.bt, { maxChunk: 178 });
    await transport.connect();

    await transport.sendPayload(encodeMotorPayload(40, 40), { reliable: false });
    await transport.sendPayload(encodeResetPayload(), { reliable: true });
    await transport.sendEmergencyStop();

    // 269B TTS payload fragments into 2 frames and ALWAYS uses writeValueWithResponse even if reliable=false
    const payload269 = encodeSpeakPayload('石'.repeat(85), 'longqiang_v2');
    await transport.sendPayload(payload269, { reliable: false });

    expect(env.written.map((w) => w.method)).toEqual([
      'withoutResp',
      'withResp',
      'withResp',
      'withResp',
      'withResp',
    ]);
    expect(env.written[3].bytes[1]).toBe(0x10);
    expect(env.written[3].bytes[2]).toBe(3);
    expect(env.written[4].bytes[1]).toBe(0x00);
    expect(env.written[4].bytes[2]).toBe(4);

    // Mid-fragment abort throws FragmentTransferError with partialSent=true and stops frag#1
    let releaseFirst!: () => void;
    const abortEnv = createFakeBleEnv({
      holdFirstWrite: () => new Promise<void>((res) => { releaseFirst = res; }),
    });
    const abortT = new WebBluetoothTransport(() => abortEnv.bt, { maxChunk: 178 });
    await abortT.connect();
    const ac = new AbortController();
    const sendP = abortT.sendPayload(payload269, { signal: ac.signal });
    ac.abort();
    releaseFirst();
    await expect(sendP).rejects.toSatisfy(
      (e: unknown) => e instanceof FragmentTransferError && e.partialSent === true
    );
    expect(abortEnv.written.length).toBe(1);
  });

  it('distinguishes chooser UserCancelError from non-R1 service NotFoundError and prevents late write from bumping seq', async () => {
    const cancelEnv = createFakeBleEnv({ cancelChooser: true });
    await expect(new WebBluetoothTransport(() => cancelEnv.bt).connect()).rejects.toBeInstanceOf(
      UserCancelError
    );

    const wrongDevEnv = createFakeBleEnv({ failServiceNotFound: true });
    const wrongTransport = new WebBluetoothTransport(() => wrongDevEnv.bt);
    await expect(wrongTransport.connect()).rejects.toThrow('不是小帮 R1');
    expect(wrongDevEnv.getDisconnectCount()).toBe(1);
    expect(wrongDevEnv.listenerCount('gattserverdisconnected')).toBe(0);

    // connGen guard: late-resolving write after disconnect + reconnect MUST NOT bump new seq
    let releaseLateWrite!: () => void;
    const lateEnv = createFakeBleEnv({
      holdFirstWrite: () => new Promise<void>((res) => { releaseLateWrite = res; }),
    });
    const t = new WebBluetoothTransport(() => lateEnv.bt);
    await t.connect();
    const pendingLate = t.sendPayload(encodeResetPayload());
    await t.disconnect();
    await t.connect();
    releaseLateWrite();
    await pendingLate;
    await t.sendPayload(encodeResetPayload());
    expect(lateEnv.written[lateEnv.written.length - 1].bytes[2]).toBe(0);
  });
});

describe('BridgeTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function createFakeWs() {
    const listeners = new Map<string, Set<(ev: { data?: unknown; code?: number }) => void>>();
    const sent: Record<string, unknown>[] = [];
    const ws: WebSocketLike & {
      readyState: number;
      sent: typeof sent;
      emit: (type: string, ev?: { data?: unknown; code?: number }) => void;
    } = {
      readyState: 0,
      sent,
      send(raw) {
        sent.push(JSON.parse(raw) as Record<string, unknown>);
      },
      close() {
        ws.readyState = 3;
        ws.emit('close', {});
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, ev = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) {
          fn(ev);
        }
      },
    };
    return ws;
  }

  it('handles connect, disconnect, sendEmergencyStop, status sync, isSelf detection, and rejects pendingAcks on WS close or timeout', async () => {
    expect(resolveBridgeToken('?token=abc789')).toBe('abc789');

    // Missing token rejects immediately
    const noTok = new BridgeTransport({ wsFactory: () => createFakeWs(), tokenProvider: () => '' });
    await expect(noTok.connect()).rejects.toThrow('令牌');

    const ws = createFakeWs();
    const transport = new BridgeTransport({
      wsFactory: () => ws,
      tokenProvider: () => 'tok123',
    });

    const statuses: boolean[] = [];
    const estops: Array<{ source: string; isSelf: boolean }> = [];
    transport.onStatusChange((conn) => statuses.push(conn));
    transport.onEmergencyStop((source, isSelf) => estops.push({ source, isSelf }));

    const connectP = transport.connect();
    ws.readyState = 1;
    ws.emit('open');
    await Promise.resolve();
    const connReq = ws.sent[0];
    expect(connReq.type).toBe('connect_ble');
    ws.emit('message', {
      data: JSON.stringify({
        type: 'status',
        clientId: 'me11',
        bleConnected: true,
        deviceName: '小帮R1-SHARED',
      }),
    });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'ack',
        id: connReq.id,
        ok: true,
        bleConnected: true,
        deviceName: '小帮R1-SHARED',
      }),
    });
    await connectP;
    expect(transport.isConnected).toBe(true);
    expect(transport.canEmergencyStop()).toBe(true);
    expect(statuses).toEqual([true]);

    // sendEmergencyStop sends emergency_stop RPC
    const estopP = transport.sendEmergencyStop();
    const estopReq = ws.sent[ws.sent.length - 1];
    expect(estopReq.type).toBe('emergency_stop');
    ws.emit('message', { data: JSON.stringify({ type: 'ack', id: estopReq.id, ok: true }) });
    await estopP;

    // Self vs remote emergency_stop identification
    ws.emit('message', { data: JSON.stringify({ type: 'emergency_stop', source: 'me11' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'emergency_stop', source: 'dad9' }) });
    expect(estops).toEqual([
      { source: 'me11', isSelf: true },
      { source: 'dad9', isSelf: false },
    ]);

    // Stalled payload RPC rejects on timeout
    const sendP = transport.sendPayload(encodeResetPayload());
    const errMsg = sendP.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(2300);
    expect(await errMsg).toContain('超时');

    // WS mid-flight close rejects pending RPCs cleanly
    const inFlightP = transport.sendPayload(encodeResetPayload());
    const closeErr = inFlightP.catch((e: Error) => e.message);
    ws.close();
    expect(await closeErr).toContain('断开');
    expect(transport.isConnected).toBe(false);
    expect(transport.canEmergencyStop()).toBe(false);
  });

  it('aborts in-flight long TTS WS RPC immediately on emergencyStop so single-client bridge estop is never HOL-blocked', async () => {
    const ws = createFakeWs();
    const transport = new BridgeTransport({
      wsFactory: () => ws,
      tokenProvider: () => 'tok123',
    });
    const ctrl = new R1Controller(transport);

    const connP = ctrl.connect();
    ws.readyState = 1;
    ws.emit('open');
    await Promise.resolve();
    const connReq = ws.sent[0];
    ws.emit('message', {
      data: JSON.stringify({
        type: 'status',
        clientId: 'solo1',
        bleConnected: true,
        deviceName: '小帮R1-BRIDGE',
      }),
    });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'ack',
        id: connReq.id,
        ok: true,
        bleConnected: true,
        deviceName: '小帮R1-BRIDGE',
      }),
    });
    await connP;

    // 1. Direct signal abort rejects immediately with FragmentTransferError(partialSent=false)
    const ac = new AbortController();
    const directP = transport.sendPayload(encodeSpeakPayload('石'.repeat(85), 'longqiang_v2'), {
      signal: ac.signal,
    });
    ac.abort();
    await expect(directP).rejects.toSatisfy(
      (e: unknown) => e instanceof FragmentTransferError && e.partialSent === false
    );

    // 2. Through R1Controller + CommandQueue: long 0x43 RPC in flight (no ack yet from bridge) ->
    //    clicking emergencyStop MUST immediately abort local RPC and send {type:'emergency_stop'} on WS!
    const speakErrP = ctrl.speak('石'.repeat(85), 'longqiang_v2').catch((e: unknown) => e);
    await Promise.resolve();
    const sentBeforeEstop = ws.sent.length;
    expect(ws.sent[sentBeforeEstop - 1].type).toBe('payload');

    const estopP = ctrl.emergencyStop('local');
    // Flush microtasks ONLY (0ms timer advance — MUST NOT wait for 15s RPC timeout!)
    await vi.advanceTimersByTimeAsync(0);

    const estopMsg = ws.sent[ws.sent.length - 1];
    expect(estopMsg.type).toBe('emergency_stop');

    // Bridge acks emergency_stop
    ws.emit('message', {
      data: JSON.stringify({ type: 'ack', id: estopMsg.id, ok: true, bleConnected: false }),
    });
    expect(await estopP).toBe(true);
    const speakErr = await speakErrP;
    expect(speakErr).toBeInstanceOf(FragmentTransferError);
    expect((speakErr as FragmentTransferError).partialSent).toBe(false);
  });
});
