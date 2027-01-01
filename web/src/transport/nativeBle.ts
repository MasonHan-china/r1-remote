import {
  bytesToHex,
  DEFAULT_NAME_PREFIX,
  encodeBlufiFrames,
  encodeStopPayload,
  MAX_FRAGMENTED_PAYLOAD_BYTES,
  MAX_PAYLOAD_BYTES,
  UUID_NOTIFY,
  UUID_SERVICE,
  UUID_WRITE,
} from '../protocol/blufi';
import {
  ConnectStaleError,
  FragmentTransferError,
  PayloadTooLargeError,
  TeardownFailedError,
  TransportTimeoutError,
  UserCancelError,
} from './errors';
import type {
  ConnectOptions,
  R1Transport,
  RememberedBleDevice,
  TransportWriteOptions,
} from './types';

const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_SHORT_SCAN_MS = 3500;
const DEFAULT_WRITE_TIMEOUT_MS = 1200;
const ATT_WRITE_OVERHEAD = 3;
const BLUFI_HEADER_OVERHEAD = 4;

export interface NativeBleCharacteristicLike {
  uuid: string;
  properties?: {
    write?: boolean;
    writeWithoutResponse?: boolean;
    notify?: boolean;
    indicate?: boolean;
  };
}

export interface NativeBleServiceLike {
  uuid: string;
  characteristics: NativeBleCharacteristicLike[];
}

export interface NativeBleDeviceLike {
  deviceId: string;
  name?: string;
}

export interface NativeBleScanResultLike {
  device: NativeBleDeviceLike;
  localName?: string;
}

export interface NativeBleClientLike {
  initialize(options?: { androidNeverForLocation?: boolean }): Promise<void>;
  isEnabled(): Promise<boolean>;
  setDisplayStrings?(strings: {
    scanning?: string;
    cancel?: string;
    availableDevices?: string;
    noDeviceFound?: string;
  }): Promise<void>;
  requestDevice(options?: { namePrefix?: string }): Promise<NativeBleDeviceLike>;
  requestLEScan(
    options: Record<string, unknown>,
    callback: (result: NativeBleScanResultLike) => void
  ): Promise<void>;
  stopLEScan(): Promise<void>;
  connect(
    deviceId: string,
    onDisconnect?: (deviceId: string) => void,
    options?: { timeout?: number }
  ): Promise<void>;
  disconnect(deviceId: string): Promise<void>;
  getServices(deviceId: string): Promise<NativeBleServiceLike[]>;
  getMtu(deviceId: string): Promise<number>;
  write(
    deviceId: string,
    service: string,
    characteristic: string,
    value: DataView,
    options?: { timeout?: number }
  ): Promise<void>;
  startNotifications(
    deviceId: string,
    service: string,
    characteristic: string,
    callback: (value: DataView) => void,
    options?: { timeout?: number }
  ): Promise<void>;
  stopNotifications(
    deviceId: string,
    service: string,
    characteristic: string
  ): Promise<void>;
}

export interface RememberedDeviceStore {
  load(): RememberedBleDevice | null;
  save(dev: RememberedBleDevice): void;
  clear(): void;
}

export interface NativeBleTransportOptions {
  clientLoader?: () => Promise<NativeBleClientLike>;
  deviceStore?: RememberedDeviceStore;
  connectTimeoutMs?: number;
  shortScanMs?: number;
  writeTimeoutMs?: number;
}

function normalizeUuid(uuid: string): string {
  const lower = uuid.trim().toLowerCase();
  if (lower.length === 4) {
    return `0000${lower}-0000-1000-8000-00805f9b34fb`;
  }
  return lower;
}

function isPickerCancelError(err: unknown): boolean {
  if (err instanceof Error) {
    const m = err.message.toLowerCase();
    return (
      m.includes('cancel') ||
      m.includes('no device selected') ||
      m.includes('user cancelled') ||
      m.includes('aborted')
    );
  }
  return false;
}

function mapNativeWriteError(err: unknown, timeoutMs: number): Error {
  if (err instanceof TransportTimeoutError) return err;
  if (err instanceof Error) {
    const m = err.message.toLowerCase();
    if (m.includes('timeout') || m.includes('timed out')) {
      return new TransportTimeoutError(`蓝牙写入超时（>${timeoutMs}ms）`);
    }
    return err;
  }
  return new Error(String(err));
}

async function defaultClientLoader(): Promise<NativeBleClientLike> {
  const mod = await import('@capacitor-community/bluetooth-le');
  return mod.BleClient as unknown as NativeBleClientLike;
}

export function maxPayloadForMtu(mtu: number): number {
  const safeMtu = Number.isFinite(mtu) && mtu >= 23 ? Math.floor(mtu) : 23;
  return Math.min(
    MAX_PAYLOAD_BYTES,
    Math.max(0, safeMtu - ATT_WRITE_OVERHEAD - BLUFI_HEADER_OVERHEAD)
  );
}

export class NativeBleTransport implements R1Transport {
  readonly mode = 'capacitor-ble' as const;

  private readonly clientLoader: () => Promise<NativeBleClientLike>;
  private readonly deviceStore: RememberedDeviceStore;
  private readonly connectTimeoutMs: number;
  private readonly shortScanMs: number;
  private readonly writeTimeoutMs: number;

  private client: NativeBleClientLike | null = null;
  private initPromise: Promise<void> | null = null;
  private connectLock: Promise<void> | null = null;

  private attemptId = 0;
  private connGen = 0;
  private activeConnGen = 0;
  private activeDeviceId: string | null = null;
  private activeDeviceName: string | null = null;

  // Track candidate physical connection so mid-setup disconnect callbacks abort Ready commit
  private candidateGen = 0;
  private candidateDeviceId: string | null = null;
  private candidateDisconnected = false;
  private suppressPlannedDisconnectGen = 0;

  private seq = 0;
  private mtu = 23;
  private manualDisconnectedThisSession = false;

  private activeScanCancel: (() => void) | null = null;

  private notifyListeners = new Set<(hex: string) => void>();
  private disconnectListeners = new Set<(reason?: string) => void>();
  private estopListeners = new Set<(source: string, isSelf: boolean) => void>();

  constructor(options: NativeBleTransportOptions = {}) {
    this.clientLoader = options.clientLoader ?? defaultClientLoader;
    this.deviceStore = options.deviceStore ?? createLocalDeviceStore();
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.shortScanMs = options.shortScanMs ?? DEFAULT_SHORT_SCAN_MS;
    this.writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  }

  get isConnected(): boolean {
    return this.activeDeviceId !== null;
  }

  get deviceName(): string | null {
    return this.activeDeviceName;
  }

  get negotiatedMtu(): number | null {
    return this.activeDeviceId ? this.mtu : null;
  }

  canEmergencyStop(): boolean {
    return this.isConnected;
  }

  getRememberedDevice(): RememberedBleDevice | null {
    return this.deviceStore.load();
  }

  clearRememberedDevice(): void {
    this.deviceStore.clear();
  }

  cancelPendingConnect(): void {
    this.attemptId++;
    if (this.activeScanCancel) {
      const cancel = this.activeScanCancel;
      this.activeScanCancel = null;
      cancel();
    }
  }

  async connect(options: ConnectOptions = {}): Promise<void> {
    if (options.silentAuto && this.manualDisconnectedThisSession) {
      return;
    }

    if (this.connectLock) {
      if (options.silentAuto) return;
      throw new Error('正在连接中，请稍候');
    }

    const myAttempt = ++this.attemptId;
    const task = this.runConnectFlow(options, myAttempt);
    this.connectLock = task;
    try {
      await task;
    } catch (err) {
      if (err instanceof ConnectStaleError) {
        return;
      }
      throw err;
    } finally {
      if (this.connectLock === task) {
        this.connectLock = null;
      }
    }
  }

  async disconnect(): Promise<void> {
    // Keep manualDisconnectedThisSession latched for the remainder of this app session
    this.manualDisconnectedThisSession = true;
    this.cancelPendingConnect();

    const ble = this.client;
    if (!this.activeDeviceId || !ble) {
      this.connGen++;
      this.activeConnGen = 0;
      this.activeDeviceId = null;
      this.activeDeviceName = null;
      this.seq = 0;
      this.mtu = 23;
      return;
    }

    await this.teardownActiveGatt(ble, true);
  }

  async sendPayload(payload: Uint8Array, options: TransportWriteOptions = {}): Promise<void> {
    const gen = this.activeConnGen;
    const devId = this.activeDeviceId;
    const ble = this.client;
    if (!devId || !ble || gen === 0) {
      throw new Error('小帮 R1 尚未连接');
    }

    if (payload.length === 0 || payload.length > MAX_FRAGMENTED_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError(
        `单条指令超限：最多允许 ${MAX_FRAGMENTED_PAYLOAD_BYTES} 字节，本次 ${payload.length} 字节`
      );
    }

    // Hard per-frame MTU alignment (ATT 3B + BluFi 4B = 7B overhead); BluFi splits payloads > maxChunk
    const maxChunk = maxPayloadForMtu(this.mtu);
    if (maxChunk < 3) {
      throw new PayloadTooLargeError(
        `当前蓝牙 MTU(${this.mtu}) 过小，无法发送 BluFi 帧`
      );
    }

    const frames = encodeBlufiFrames(payload, this.seq, maxChunk);
    const maxAttValueLen = Math.max(0, this.mtu - ATT_WRITE_OVERHEAD);
    for (const f of frames) {
      if (f.length > maxAttValueLen) {
        throw new PayloadTooLargeError(
          `分片帧长超限：帧长 ${f.length} > ATT 上限 ${maxAttValueLen}（MTU=${this.mtu}）`
        );
      }
    }

    for (let i = 0; i < frames.length; i++) {
      if (gen !== this.activeConnGen || this.activeDeviceId !== devId) {
        throw i > 0
          ? new FragmentTransferError('分片发送期间蓝牙已断开', true)
          : new Error('小帮 R1 尚未连接');
      }
      if (options.signal?.aborted) {
        throw new FragmentTransferError('分片发送已被中止', i > 0);
      }

      const frame = frames[i];
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

      try {
        await ble.write(devId, UUID_SERVICE, UUID_WRITE, view, {
          timeout: this.writeTimeoutMs,
        });
      } catch (err) {
        const mapped = mapNativeWriteError(err, this.writeTimeoutMs);
        if (i > 0 && !(mapped instanceof TransportTimeoutError)) {
          throw new FragmentTransferError(mapped.message, true);
        }
        throw mapped;
      }

      // Increment seq ONLY if write succeeded AND still belongs to the exact same physical connection
      if (gen === this.activeConnGen && this.activeDeviceId === devId) {
        this.seq = (this.seq + 1) & 0xff;
      }
      options.onFragmentSent?.();
    }
  }

  async sendEmergencyStop(): Promise<void> {
    if (!this.isConnected) return;
    await this.sendPayload(encodeStopPayload(), { reliable: true, emergency: true });
  }

  onNotify(cb: (hex: string) => void): () => void {
    this.notifyListeners.add(cb);
    return () => this.notifyListeners.delete(cb);
  }

  onDisconnect(cb: (reason?: string) => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  onEmergencyStop(cb: (source: string, isSelf: boolean) => void): () => void {
    this.estopListeners.add(cb);
    return () => this.estopListeners.delete(cb);
  }

  private assertAttempt(myAttempt: number): void {
    if (myAttempt !== this.attemptId) {
      throw new ConnectStaleError();
    }
  }

  private async ensureInitialized(silentAuto: boolean): Promise<NativeBleClientLike> {
    if (!this.client) {
      this.client = await this.clientLoader();
    }
    const ble = this.client;

    if (!this.initPromise) {
      const p = (async () => {
        await ble.initialize({ androidNeverForLocation: true });
        if (ble.setDisplayStrings) {
          await ble
            .setDisplayStrings({
              scanning: '正在扫描小帮 R1...',
              cancel: '取消',
              availableDevices: '选择小帮 R1 设备',
              noDeviceFound: '未找到小帮 R1，请确认已开机且未被其他设备占用',
            })
            .catch(() => {});
        }
      })().catch((err) => {
        if (this.initPromise === p) this.initPromise = null;
        throw err;
      });
      this.initPromise = p;
    }

    await this.initPromise;

    const enabled = await ble.isEnabled().catch(() => false);
    if (!enabled) {
      if (silentAuto) {
        throw new ConnectStaleError('蓝牙未开启');
      }
      throw new Error('手机蓝牙未开启，请先打开系统蓝牙');
    }
    return ble;
  }

  private async runConnectFlow(options: ConnectOptions, myAttempt: number): Promise<void> {
    const silentAuto = Boolean(options.silentAuto);
    const ble = await this.ensureInitialized(silentAuto);
    this.assertAttempt(myAttempt);

    const saved = this.deviceStore.load();
    const shouldTrySaved = !options.forcePicker && !options.acceptAllDevices && saved !== null;

    if (shouldTrySaved && saved) {
      try {
        await this.connectAndSetup(ble, saved.deviceId, saved.name, myAttempt);
        return;
      } catch (err) {
        if (err instanceof ConnectStaleError || err instanceof TeardownFailedError) throw err;
        await ble.disconnect(saved.deviceId).catch(() => {});
        this.assertAttempt(myAttempt);

        const found = await this.shortScanForDevice(ble, saved.deviceId, myAttempt);
        this.assertAttempt(myAttempt);

        if (found) {
          try {
            await this.connectAndSetup(ble, saved.deviceId, saved.name, myAttempt);
            return;
          } catch (retryErr) {
            if (retryErr instanceof ConnectStaleError || retryErr instanceof TeardownFailedError) {
              throw retryErr;
            }
            await ble.disconnect(saved.deviceId).catch(() => {});
            this.assertAttempt(myAttempt);
          }
        }

        if (silentAuto) {
          return;
        }
      }
    }

    if (silentAuto) {
      return;
    }

    let picked: NativeBleDeviceLike;
    try {
      picked = await ble.requestDevice(
        options.acceptAllDevices ? {} : { namePrefix: DEFAULT_NAME_PREFIX }
      );
    } catch (err) {
      if (isPickerCancelError(err)) {
        throw new UserCancelError();
      }
      throw err;
    }

    this.assertAttempt(myAttempt);
    await this.connectAndSetup(
      ble,
      picked.deviceId,
      picked.name || DEFAULT_NAME_PREFIX,
      myAttempt
    );
  }

  private async shortScanForDevice(
    ble: NativeBleClientLike,
    targetDeviceId: string,
    myAttempt: number
  ): Promise<boolean> {
    this.assertAttempt(myAttempt);
    let scanInvoked = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const normalizedTarget = targetDeviceId.trim().toLowerCase();

    try {
      return await new Promise<boolean>((resolve, reject) => {
        let settled = false;
        const finish = (hit: boolean) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (this.activeScanCancel === onCancel) {
            this.activeScanCancel = null;
          }
          resolve(hit);
        };
        const onCancel = () => finish(false);
        this.activeScanCancel = onCancel;

        timer = setTimeout(() => finish(false), this.shortScanMs);

        // Mark invoked BEFORE awaiting requestLEScan so even early cancel/hit/timeout ALWAYS stops scan
        scanInvoked = true;
        ble
          .requestLEScan({}, (result) => {
            if (settled) return;
            if (result?.device?.deviceId?.trim().toLowerCase() === normalizedTarget) {
              finish(true);
            }
          })
          .then(() => {
            if (myAttempt !== this.attemptId) {
              finish(false);
            }
          })
          .catch((err) => {
            if (settled) return;
            settled = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            if (this.activeScanCancel === onCancel) {
              this.activeScanCancel = null;
            }
            reject(err);
          });
      });
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      this.activeScanCancel = null;
      if (scanInvoked) {
        // Plugin internal queue serializes stopLEScan right after requestLEScan even if cancelled early
        await ble.stopLEScan().catch(() => {});
      }
    }
  }

  private async teardownActiveGatt(
    ble: NativeBleClientLike,
    stopNotifyFirst: boolean
  ): Promise<void> {
    const devId = this.activeDeviceId;
    const oldGen = this.activeConnGen;
    if (!devId || oldGen === 0) return;

    if (stopNotifyFirst) {
      let notifyTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          ble.stopNotifications(devId, UUID_SERVICE, UUID_NOTIFY),
          new Promise<void>((res) => {
            notifyTimer = setTimeout(res, 300);
          }),
        ]);
      } catch {
        // ignore notify stop errors
      } finally {
        if (notifyTimer) clearTimeout(notifyTimer);
      }
    }

    // If the device already physically dropped while stopping notifications, teardown is complete
    if (this.activeConnGen !== oldGen || this.activeDeviceId !== devId) {
      return;
    }

    // Preserve active handle & seq until physical disconnect actually succeeds;
    // never reset seq=0 on an unreleased physical GATT session.
    this.suppressPlannedDisconnectGen = oldGen;
    try {
      await ble.disconnect(devId);
    } catch {
      throw new TeardownFailedError('断开旧蓝牙连接失败，请先释放连接后再重试');
    } finally {
      if (this.suppressPlannedDisconnectGen === oldGen) {
        this.suppressPlannedDisconnectGen = 0;
      }
    }

    if (this.activeConnGen === oldGen) {
      this.connGen++;
      this.activeConnGen = 0;
      this.activeDeviceId = null;
      this.activeDeviceName = null;
      this.seq = 0;
      this.mtu = 23;
    }
  }

  private async connectAndSetup(
    ble: NativeBleClientLike,
    deviceId: string,
    name: string,
    myAttempt: number
  ): Promise<void> {
    this.assertAttempt(myAttempt);

    // ALWAYS tear down any currently open physical GATT (even if re-selecting the SAME MAC!)
    if (this.activeDeviceId) {
      await this.teardownActiveGatt(ble, false);
      this.assertAttempt(myAttempt);
    }

    // Allocate a globally unique physical connection generation for this attempt
    const myGen = ++this.connGen;
    this.candidateGen = myGen;
    this.candidateDeviceId = deviceId;
    this.candidateDisconnected = false;

    const assertCandidateAlive = () => {
      this.assertAttempt(myAttempt);
      if (this.candidateGen !== myGen || this.candidateDisconnected) {
        throw new Error('建立连接期间蓝牙已断开');
      }
    };

    try {
      await ble.connect(
        deviceId,
        (discId) => this.handleNativeDisconnect(discId, myGen),
        { timeout: this.connectTimeoutMs }
      );
      assertCandidateAlive();

      const services = await ble.getServices(deviceId);
      assertCandidateAlive();

      const ffff = services.find((s) => normalizeUuid(s.uuid) === UUID_SERVICE);
      if (!ffff) {
        throw new Error('所选设备不是小帮 R1（未找到控制服务 0000ffff）');
      }
      const ff01 = ffff.characteristics.find((c) => normalizeUuid(c.uuid) === UUID_WRITE);
      const ff02 = ffff.characteristics.find((c) => normalizeUuid(c.uuid) === UUID_NOTIFY);
      // Explicitly require write-with-response capability since sendPayload uses ble.write()
      if (!ff01 || !ff01.properties?.write) {
        throw new Error('所选设备缺少有响应写特征 0000ff01');
      }
      if (!ff02 || (!ff02.properties?.notify && !ff02.properties?.indicate)) {
        throw new Error('所选设备缺少状态通知特征 0000ff02');
      }

      await ble.startNotifications(
        deviceId,
        UUID_SERVICE,
        UUID_NOTIFY,
        (dataView) => {
          if (this.activeConnGen !== myGen || this.activeDeviceId !== deviceId) return;
          const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
          const hex = bytesToHex(bytes);
          for (const cb of this.notifyListeners) cb(hex);
        },
        { timeout: 3000 }
      );
      assertCandidateAlive();

      let negotiatedMtu = 23;
      try {
        const reported = await ble.getMtu(deviceId);
        if (Number.isFinite(reported) && reported >= 23) {
          negotiatedMtu = Math.floor(reported);
        }
      } catch {
        negotiatedMtu = 23;
      }
      // Final physical liveness check right after getMtu (catches mid-getMtu disconnects!)
      assertCandidateAlive();

      // Commit verified connection atomically and ONLY NOW persist remembered device
      this.activeConnGen = myGen;
      this.seq = 0;
      this.mtu = negotiatedMtu;
      this.activeDeviceId = deviceId;
      this.activeDeviceName = name;
      this.deviceStore.save({ deviceId, name });
    } catch (err) {
      await ble.disconnect(deviceId).catch(() => {});
      throw err;
    } finally {
      if (this.candidateGen === myGen) {
        this.candidateGen = 0;
        this.candidateDeviceId = null;
        this.candidateDisconnected = false;
      }
    }
  }

  private handleNativeDisconnect(deviceId: string, gen: number): void {
    if (this.suppressPlannedDisconnectGen === gen) {
      return;
    }
    // Handle disconnect arriving DURING connectAndSetup (before Ready commit)
    if (this.candidateGen === gen && this.candidateDeviceId === deviceId) {
      this.candidateDisconnected = true;
      return;
    }
    if (this.activeConnGen !== gen || this.activeDeviceId !== deviceId) {
      return;
    }
    this.connGen++;
    this.activeConnGen = 0;
    this.activeDeviceId = null;
    this.activeDeviceName = null;
    this.seq = 0;
    this.mtu = 23;
    for (const cb of this.disconnectListeners) cb('蓝牙连接已断开');
  }
}

const LAST_DEVICE_KEY = 'r1_native_last_device_v1';

export function createLocalDeviceStore(): RememberedDeviceStore {
  return {
    load(): RememberedBleDevice | null {
      try {
        const raw = localStorage.getItem(LAST_DEVICE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<RememberedBleDevice>;
        if (typeof parsed?.deviceId === 'string' && parsed.deviceId.trim()) {
          return {
            deviceId: parsed.deviceId.trim(),
            name:
              typeof parsed.name === 'string' && parsed.name.trim()
                ? parsed.name.trim()
                : DEFAULT_NAME_PREFIX,
          };
        }
        return null;
      } catch {
        return null;
      }
    },
    save(dev: RememberedBleDevice): void {
      try {
        localStorage.setItem(LAST_DEVICE_KEY, JSON.stringify(dev));
      } catch {
        // ignore storage failure
      }
    },
    clear(): void {
      try {
        localStorage.removeItem(LAST_DEVICE_KEY);
      } catch {
        // ignore storage failure
      }
    },
  };
}
