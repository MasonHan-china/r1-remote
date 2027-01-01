import { bytesToHex, MAX_FRAGMENTED_PAYLOAD_BYTES } from '../protocol/blufi';
import { FragmentTransferError, PayloadTooLargeError, TransportTimeoutError } from './errors';
import type { ConnectOptions, R1Transport, TransportWriteOptions } from './types';

const TOKEN_STORAGE_KEY = 'r1_bridge_token';
const CONNECT_BLE_TIMEOUT_MS = 22000;
const PAYLOAD_RPC_TIMEOUT_MS = 2200;

interface PendingAck {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: unknown; code?: number }) => void, opts?: { once?: boolean }): void;
  removeEventListener(type: string, listener: (ev: { data?: unknown; code?: number }) => void): void;
}

export function resolveBridgeToken(
  search: string = typeof location !== 'undefined' ? location.search : ''
): string {
  const params = new URLSearchParams(search);
  const fromUrl = params.get('token')?.trim();
  if (fromUrl) {
    try {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl);
    } catch {
      // ignore storage errors
    }
    return fromUrl;
  }
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function stripBridgeTokenFromUrl(): void {
  if (typeof window === 'undefined' || typeof location === 'undefined') return;
  const url = new URL(location.href);
  if (!url.searchParams.has('token')) return;
  url.searchParams.delete('token');
  const clean = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '') + url.hash;
  try {
    window.history.replaceState(null, '', clean);
  } catch {
    // ignore history errors
  }
}

export class BridgeTransport implements R1Transport {
  readonly mode = 'bridge' as const;

  private readonly wsFactory?: (url: string) => WebSocketLike;
  private readonly tokenProvider?: () => string;

  private ws: WebSocketLike | null = null;
  private connectingPromise: Promise<void> | null = null;
  private bleConnected = false;
  private _deviceName: string | null = null;
  private myClientId: string | null = null;
  private connGen = 0;
  private reqCounter = 0;
  private pendingAcks = new Map<string, PendingAck>();

  private notifyListeners = new Set<(hex: string) => void>();
  private disconnectListeners = new Set<(reason?: string) => void>();
  private statusListeners = new Set<
    (connected: boolean, deviceName: string | null, message?: string) => void
  >();
  private estopListeners = new Set<(source: string, isSelf: boolean) => void>();

  constructor(opts?: {
    wsFactory?: (url: string) => WebSocketLike;
    tokenProvider?: () => string;
  }) {
    this.wsFactory = opts?.wsFactory;
    this.tokenProvider = opts?.tokenProvider;
  }

  private get wsOpen(): boolean {
    const OPEN = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1;
    return this.ws !== null && this.ws.readyState === OPEN;
  }

  get isConnected(): boolean {
    return this.wsOpen && this.bleConnected;
  }

  get deviceName(): string | null {
    return this._deviceName;
  }

  canEmergencyStop(): boolean {
    return this.isConnected;
  }

  async initSession(): Promise<void> {
    try {
      await this.ensureSocket();
    } catch {
      // Allow UI to stay usable and retry when user clicks Connect
    }
  }

  async connect(_options?: ConnectOptions): Promise<void> {
    this.connGen++;
    await this.ensureSocket();
    await this.sendRpc({ type: 'connect_ble' }, CONNECT_BLE_TIMEOUT_MS);
  }

  async disconnect(): Promise<void> {
    const gen = ++this.connGen;
    if (this.wsOpen) {
      try {
        await this.sendRpc({ type: 'disconnect_ble' }, 4000);
      } catch {
        // ignore on teardown
      }
    }
    if (gen === this.connGen) {
      this.bleConnected = false;
      this._deviceName = null;
    }
  }

  async sendPayload(payload: Uint8Array, options?: TransportWriteOptions): Promise<void> {
    if (!this.isConnected) {
      throw new Error('桥接蓝牙尚未连接');
    }
    if (payload.length === 0 || payload.length > MAX_FRAGMENTED_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError(
        `单条指令超限：最多允许 ${MAX_FRAGMENTED_PAYLOAD_BYTES} 字节，本次 ${payload.length} 字节`
      );
    }
    if (options?.signal?.aborted) {
      throw new FragmentTransferError('桥接分片发送已被急停中止', false);
    }
    // Scale WS RPC timeout smoothly when Mac bridge sends multi-fragment BluFi frames
    const estFrags = Math.max(1, Math.ceil(payload.length / 160));
    const timeoutMs =
      estFrags > 1 ? Math.min(15000, PAYLOAD_RPC_TIMEOUT_MS + (estFrags - 1) * 1800) : PAYLOAD_RPC_TIMEOUT_MS;
    await this.sendRpc({ type: 'payload', hex: bytesToHex(payload) }, timeoutMs, options?.signal);
  }

  async sendEmergencyStop(): Promise<void> {
    if (!this.wsOpen) return;
    await this.sendRpc({ type: 'emergency_stop' }, PAYLOAD_RPC_TIMEOUT_MS);
  }

  onNotify(cb: (hex: string) => void): () => void {
    this.notifyListeners.add(cb);
    return () => this.notifyListeners.delete(cb);
  }

  onDisconnect(cb: (reason?: string) => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  onStatusChange(
    cb: (connected: boolean, deviceName: string | null, message?: string) => void
  ): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  onEmergencyStop(cb: (source: string, isSelf: boolean) => void): () => void {
    this.estopListeners.add(cb);
    return () => this.estopListeners.delete(cb);
  }

  private ensureSocket(): Promise<void> {
    if (this.wsOpen) {
      return Promise.resolve();
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = new Promise<void>((resolve, reject) => {
      const token = this.tokenProvider ? this.tokenProvider() : resolveBridgeToken();
      if (!token) {
        this.connectingPromise = null;
        reject(new Error('缺少桥接访问令牌，请重新扫描 Mac 终端二维码'));
        return;
      }

      const wsProto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = typeof location !== 'undefined' ? location.host : '127.0.0.1:8765';
      const url = `${wsProto}//${host}/ws?token=${encodeURIComponent(token)}`;
      const ws: WebSocketLike = this.wsFactory ? this.wsFactory(url) : new WebSocket(url);

      let settled = false;
      const onOpen = () => {
        if (settled) return;
        settled = true;
        this.ws = ws;
        this.connectingPromise = null;
        resolve();
      };
      const onInitErr = () => {
        if (settled) return;
        settled = true;
        this.connectingPromise = null;
        reject(new Error('无法连接 Mac 桥接服务（令牌失效或服务未启动），请重新扫描终端二维码'));
      };

      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onInitErr, { once: true });
      ws.addEventListener('message', (ev) => this.handleMessage(String(ev.data ?? '')));
      ws.addEventListener('close', () => {
        if (!settled) {
          settled = true;
          this.connectingPromise = null;
          reject(new Error('Mac 桥接握手被拒绝，请重新扫描终端二维码'));
        }
        const wasConnected = this.bleConnected;
        this.bleConnected = false;
        this._deviceName = null;
        this.myClientId = null;
        if (this.ws === ws) this.ws = null;
        this.rejectAllPending(new Error('Mac 桥接连接已断开'));
        if (wasConnected) {
          for (const cb of this.disconnectListeners) cb('Mac 桥接连接已断开');
        }
      });
    });

    return this.connectingPromise;
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'status') {
      if (typeof msg.clientId === 'string') {
        this.myClientId = msg.clientId;
      }
      const prev = this.bleConnected;
      const next = Boolean(msg.bleConnected);
      this.bleConnected = next;
      this._deviceName = typeof msg.deviceName === 'string' ? msg.deviceName : null;
      const message = typeof msg.message === 'string' ? msg.message : undefined;

      for (const cb of this.statusListeners) {
        cb(next, this._deviceName, message);
      }
      if (prev && !next) {
        for (const cb of this.disconnectListeners) cb(message || '小帮 R1 蓝牙已断开');
      }
      return;
    }

    if (msg.type === 'notify' && typeof msg.hex === 'string') {
      for (const cb of this.notifyListeners) cb(msg.hex);
      return;
    }

    if (msg.type === 'emergency_stop') {
      const source = typeof msg.source === 'string' ? msg.source : 'other';
      const isSelf = Boolean(this.myClientId && source === this.myClientId);
      for (const cb of this.estopListeners) cb(source, isSelf);
      return;
    }

    if (msg.type === 'ack' && typeof msg.id === 'string') {
      const pending = this.pendingAcks.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.cleanup?.();
      this.pendingAcks.delete(msg.id);
      if (msg.ok) {
        if (typeof msg.bleConnected === 'boolean') {
          this.bleConnected = msg.bleConnected;
        }
        if (typeof msg.deviceName === 'string') {
          this._deviceName = msg.deviceName;
        }
        pending.resolve();
      } else {
        pending.reject(new Error(typeof msg.error === 'string' ? msg.error : '桥接执行失败'));
      }
    }
  }

  private sendRpc(
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.wsOpen || !this.ws) {
      return Promise.reject(new Error('Mac 桥接未连接'));
    }
    if (signal?.aborted) {
      return Promise.reject(new FragmentTransferError('桥接分片发送已被急停中止', false));
    }
    const id = `r${++this.reqCounter}`;
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pendingAcks.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.cleanup?.();
        this.pendingAcks.delete(id);
        reject(new FragmentTransferError('桥接分片发送已被急停中止', false));
      };
      const cleanup = signal
        ? () => {
            signal.removeEventListener('abort', onAbort);
          }
        : undefined;
      const timer = setTimeout(() => {
        const pending = this.pendingAcks.get(id);
        if (!pending) return;
        pending.cleanup?.();
        this.pendingAcks.delete(id);
        reject(new TransportTimeoutError(`桥接请求超时（>${timeoutMs}ms）`));
      }, timeoutMs);
      this.pendingAcks.set(id, { resolve, reject, timer, cleanup });
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.ws!.send(JSON.stringify({ ...body, id }));
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pendingAcks) {
      clearTimeout(p.timer);
      p.cleanup?.();
      p.reject(err);
    }
    this.pendingAcks.clear();
  }
}
