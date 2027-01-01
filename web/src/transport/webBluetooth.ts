import {
  bytesToHex,
  DEFAULT_BLUFI_MAX_CHUNK,
  DEFAULT_NAME_PREFIX,
  encodeBlufiFrames,
  encodeStopPayload,
  MAX_FRAGMENTED_PAYLOAD_BYTES,
  UUID_NOTIFY,
  UUID_SERVICE,
  UUID_WRITE,
} from '../protocol/blufi';
import { FragmentTransferError, PayloadTooLargeError, UserCancelError } from './errors';
import type { ConnectOptions, R1Transport, TransportWriteOptions } from './types';

export { UserCancelError };

export interface BluetoothCharacteristicLike {
  readonly properties?: {
    write?: boolean;
    writeWithoutResponse?: boolean;
  };
  readonly value?: DataView | null;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  writeValue?(value: BufferSource): Promise<void>;
  startNotifications(): Promise<BluetoothCharacteristicLike>;
  stopNotifications(): Promise<BluetoothCharacteristicLike>;
  addEventListener(type: string, listener: (ev: Event) => void): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
}

export interface BluetoothServiceLike {
  getCharacteristic(uuid: string): Promise<BluetoothCharacteristicLike>;
}

export interface BluetoothGattLike {
  readonly connected: boolean;
  connect(): Promise<BluetoothGattLike>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BluetoothServiceLike>;
}

export interface BluetoothDeviceLike {
  readonly name?: string;
  readonly gatt?: BluetoothGattLike;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface NavigatorBluetoothLike {
  requestDevice(options: Record<string, unknown>): Promise<BluetoothDeviceLike>;
}

function isChooserCancel(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'NotFoundError') return true;
  if (err instanceof Error) {
    const m = err.message.toLowerCase();
    return m.includes('cancel') || m.includes('no device selected');
  }
  return false;
}

export class WebBluetoothTransport implements R1Transport {
  readonly mode = 'web-bluetooth' as const;

  private readonly bluetoothProvider?: () => NavigatorBluetoothLike | undefined;
  private readonly maxChunk: number;
  private device: BluetoothDeviceLike | null = null;
  private writeChar: BluetoothCharacteristicLike | null = null;
  private notifyChar: BluetoothCharacteristicLike | null = null;
  private seq = 0;
  private connGen = 0;

  private notifyListeners = new Set<(hex: string) => void>();
  private disconnectListeners = new Set<(reason?: string) => void>();
  private estopListeners = new Set<(source: string, isSelf: boolean) => void>();

  constructor(
    bluetoothProvider?: () => NavigatorBluetoothLike | undefined,
    opts?: { maxChunk?: number }
  ) {
    this.bluetoothProvider = bluetoothProvider;
    this.maxChunk = opts?.maxChunk ?? DEFAULT_BLUFI_MAX_CHUNK;
  }

  private boundOnNotify = (ev: Event) => {
    const target = ev.target as BluetoothCharacteristicLike | null;
    const view = target?.value;
    if (!view) return;
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const hex = bytesToHex(bytes);
    for (const cb of this.notifyListeners) cb(hex);
  };

  private boundOnDisconnect = () => {
    this.connGen++;
    this.cleanupRefs();
    for (const cb of this.disconnectListeners) cb('蓝牙连接已断开');
  };

  get isConnected(): boolean {
    return Boolean(this.device?.gatt?.connected && this.writeChar);
  }

  get deviceName(): string | null {
    return this.device?.name || null;
  }

  canEmergencyStop(): boolean {
    return this.isConnected;
  }

  async connect(options: ConnectOptions = {}): Promise<void> {
    const bt = this.bluetoothProvider
      ? this.bluetoothProvider()
      : (navigator as unknown as { bluetooth?: NavigatorBluetoothLike }).bluetooth;
    if (!bt) {
      throw new Error('当前浏览器不支持 Web Bluetooth，请使用安卓 Chrome 或 Edge 打开 HTTPS 页面');
    }

    // requestDevice MUST be the first call inside user gesture callback (no awaits before it!)
    const reqOpts = options.acceptAllDevices
      ? { acceptAllDevices: true, optionalServices: [UUID_SERVICE] }
      : { filters: [{ namePrefix: DEFAULT_NAME_PREFIX }], optionalServices: [UUID_SERVICE] };

    let dev: BluetoothDeviceLike;
    try {
      dev = await bt.requestDevice(reqOpts);
    } catch (err) {
      if (isChooserCancel(err)) {
        throw new UserCancelError();
      }
      throw err;
    }

    // Tear down any previous handle cleanly after user picks a device
    if (this.device) {
      this.connGen++;
      this.device.removeEventListener('gattserverdisconnected', this.boundOnDisconnect);
      if (this.device.gatt?.connected) {
        this.device.gatt.disconnect();
      }
      this.cleanupRefs();
    }

    if (!dev.gatt) {
      throw new Error('所选设备不支持 GATT 连接');
    }

    dev.addEventListener('gattserverdisconnected', this.boundOnDisconnect);
    let server: BluetoothGattLike | null = null;
    try {
      server = await dev.gatt.connect();
      const service = await server.getPrimaryService(UUID_SERVICE);
      const writeChar = await service.getCharacteristic(UUID_WRITE);
      const notifyChar = await service.getCharacteristic(UUID_NOTIFY);

      await notifyChar.startNotifications();
      notifyChar.addEventListener('characteristicvaluechanged', this.boundOnNotify);

      this.connGen++;
      this.seq = 0;
      this.device = dev;
      this.writeChar = writeChar;
      this.notifyChar = notifyChar;
    } catch (err) {
      dev.removeEventListener('gattserverdisconnected', this.boundOnDisconnect);
      if (server?.connected || dev.gatt.connected) {
        try {
          dev.gatt.disconnect();
        } catch {
          // ignore
        }
      }
      this.cleanupRefs();
      if (
        (err instanceof DOMException && err.name === 'NotFoundError') ||
        (err instanceof Error && err.name === 'NotFoundError')
      ) {
        throw new Error('所选设备不是小帮 R1（未找到控制服务 0000ffff）');
      }
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.connGen++;
    const dev = this.device;
    const notify = this.notifyChar;
    this.cleanupRefs();

    try {
      if (notify) {
        notify.removeEventListener('characteristicvaluechanged', this.boundOnNotify);
        try {
          await Promise.race([
            notify.stopNotifications(),
            new Promise<void>((res) => setTimeout(res, 300)),
          ]);
        } catch {
          // ignore
        }
      }
    } finally {
      if (dev) {
        dev.removeEventListener('gattserverdisconnected', this.boundOnDisconnect);
        if (dev.gatt?.connected) {
          try {
            dev.gatt.disconnect();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async sendPayload(payload: Uint8Array, options: TransportWriteOptions = {}): Promise<void> {
    const gen = this.connGen;
    const writeChar = this.writeChar;
    if (!this.isConnected || !writeChar) {
      throw new Error('小帮 R1 尚未连接');
    }
    if (payload.length === 0 || payload.length > MAX_FRAGMENTED_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError(
        `单条指令超限：最多允许 ${MAX_FRAGMENTED_PAYLOAD_BYTES} 字节，本次 ${payload.length} 字节`
      );
    }

    const frames = encodeBlufiFrames(payload, this.seq, this.maxChunk);
    // Multi-fragment transfers ALWAYS require write-with-response so no fragment is silently lost
    const reliable = frames.length > 1 || options.emergency || options.reliable !== false;
    const props = writeChar.properties;

    for (let i = 0; i < frames.length; i++) {
      if (gen !== this.connGen || !this.isConnected || this.writeChar !== writeChar) {
        throw i > 0
          ? new FragmentTransferError('分片发送期间蓝牙已断开', true)
          : new Error('小帮 R1 尚未连接');
      }
      if (options.signal?.aborted) {
        throw new FragmentTransferError('分片发送已被中止', i > 0);
      }

      const frame = frames[i];
      try {
        if (!reliable && props?.writeWithoutResponse && writeChar.writeValueWithoutResponse) {
          await writeChar.writeValueWithoutResponse(frame);
        } else if (writeChar.writeValueWithResponse) {
          await writeChar.writeValueWithResponse(frame);
        } else if (writeChar.writeValueWithoutResponse) {
          await writeChar.writeValueWithoutResponse(frame);
        } else if (writeChar.writeValue) {
          await writeChar.writeValue(frame);
        } else {
          throw new Error('蓝牙写特征不可用');
        }
      } catch (err) {
        if (i > 0) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new FragmentTransferError(msg, true);
        }
        throw err;
      }

      if (gen === this.connGen && this.isConnected) {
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

  private cleanupRefs(): void {
    if (this.notifyChar) {
      this.notifyChar.removeEventListener('characteristicvaluechanged', this.boundOnNotify);
    }
    this.writeChar = null;
    this.notifyChar = null;
    this.device = null;
    this.seq = 0;
  }
}
