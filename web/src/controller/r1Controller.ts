import {
  DEFAULT_MATRIX_CALIBRATION,
  DEFAULT_MOTOR_CALIBRATION,
  encodeBitmapPayload,
  encodeClearScreenPayload,
  encodeMotorPayload,
  encodeResetPayload,
  encodeScrollTextPayload,
  encodeSpeakPayload,
  encodeStopPayload,
  type MatrixCalibration,
  type MotorCalibration,
} from '../protocol/blufi';
import { CommandQueue } from '../transport/queue';
import type { ConnectOptions, ConnectionState, R1Transport } from '../transport/types';
import { UserCancelError } from '../transport/webBluetooth';

export interface R1ControllerOptions {
  heartbeatMs?: number;
  motorIntervalMs?: number;
  writeTimeoutMs?: number;
  motorCalibration?: MotorCalibration;
  matrixCalibration?: MatrixCalibration;
}

export class R1Controller {
  readonly transport: R1Transport;
  readonly queue: CommandQueue;

  private readonly heartbeatMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pulseAbort: AbortController | null = null;
  private currentMotor = { left: 0, right: 0 };
  private _state: ConnectionState = 'disconnected';
  private motorCal: MotorCalibration;
  private matrixCal: MatrixCalibration;
  private handlingWriteDisconnect = false;

  private stateListeners = new Set<(state: ConnectionState, reason?: string, isError?: boolean) => void>();
  private logListeners = new Set<(line: string) => void>();
  private estopListeners = new Set<(source: string, isSelf: boolean) => void>();

  constructor(transport: R1Transport, options: R1ControllerOptions = {}) {
    this.transport = transport;
    this.heartbeatMs = options.heartbeatMs ?? 200;
    this.motorCal = { ...(options.motorCalibration ?? DEFAULT_MOTOR_CALIBRATION) };
    this.matrixCal = { ...(options.matrixCalibration ?? DEFAULT_MATRIX_CALIBRATION) };

    const defaultTimeout = transport.mode === 'bridge' ? 2300 : 1500;

    this.queue = new CommandQueue(
      (payload, opts) => {
        if (opts?.emergency && this.transport.mode === 'bridge') {
          return this.transport.sendEmergencyStop();
        }
        return this.transport.sendPayload(payload, opts);
      },
      {
        motorIntervalMs: options.motorIntervalMs ?? 90,
        writeTimeoutMs: options.writeTimeoutMs ?? defaultTimeout,
        onWriteError: (err) => {
          this.log(`写入异常: ${err.message}`);
          if (err.message.includes('超时') || !this.transport.isConnected) {
            if (this.handlingWriteDisconnect) return;
            this.stopHeartbeat();
            this.currentMotor = { left: 0, right: 0 };
            this.queue.reset('蓝牙写入超时或已断连');

            if (this.transport.mode === 'web-bluetooth') {
              // Release local physical GATT handle so single-connection R1 is freed
              this.handlingWriteDisconnect = true;
              this.setState('disconnected', err.message, true);
              void this.transport
                .disconnect()
                .catch(() => {})
                .finally(() => {
                  this.handlingWriteDisconnect = false;
                });
            } else {
              // Bridge mode: NEVER send global disconnect_ble on a single client's RPC timeout;
              // backend authoritatively owns BLE timeout and broadcasts status to all clients.
              if (!this.transport.isConnected) {
                this.setState('disconnected', err.message, true);
              }
            }
          }
        },
      }
    );

    this.transport.onNotify((hex) => this.log(`NOTIFY FF02: ${hex}`));
    this.transport.onDisconnect((reason) => {
      if (this.handlingWriteDisconnect) return;
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };
      this.queue.reset(reason || '蓝牙已断开');
      if (this._state !== 'disconnected') {
        this.setState('disconnected', reason, true);
      }
      this.log(`已断开: ${reason || 'disconnect'}`);
    });
    this.transport.onStatusChange?.((connected, deviceName, message) => {
      if (connected && this._state !== 'connected') {
        this.setState('connected');
        this.log(`同步已连接 ${deviceName || '小帮R1'}`);
      } else if (!connected && this._state === 'connected') {
        this.stopHeartbeat();
        this.currentMotor = { left: 0, right: 0 };
        this.queue.reset(message || '小帮 R1 已断开');
        const isManual = Boolean(message && message.includes('释放蓝牙'));
        this.setState('disconnected', message, !isManual);
      }
    });
    this.transport.onEmergencyStop((source, isSelf) => {
      this.cancelPulse();
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };
      // Silently flush any pending/queued non-zero motor frames so nothing restarts after cooldown
      this.queue.dropPendingMotorCommands();
      this.log(`收到全局急停广播 (${source})`);
      for (const cb of this.estopListeners) cb(source, isSelf);
    });
  }

  get state(): ConnectionState {
    return this._state;
  }

  get deviceName(): string | null {
    return this.transport.deviceName;
  }

  get isDriving(): boolean {
    return this.currentMotor.left !== 0 || this.currentMotor.right !== 0;
  }

  getMotorCalibration(): MotorCalibration {
    return { ...this.motorCal };
  }

  setMotorCalibration(cal: MotorCalibration): void {
    this.motorCal = { ...cal };
  }

  getMatrixCalibration(): MatrixCalibration {
    return { ...this.matrixCal };
  }

  setMatrixCalibration(cal: MatrixCalibration): void {
    this.matrixCal = { ...cal };
  }

  onStateChange(
    cb: (state: ConnectionState, reason?: string, isError?: boolean) => void
  ): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onLog(cb: (line: string) => void): () => void {
    this.logListeners.add(cb);
    return () => this.logListeners.delete(cb);
  }

  onEmergencyStop(cb: (source: string, isSelf: boolean) => void): () => void {
    this.estopListeners.add(cb);
    return () => this.estopListeners.delete(cb);
  }

  async connect(options?: ConnectOptions): Promise<void> {
    const prevState = this._state;
    this.setState('connecting');
    try {
      await this.transport.connect(options);
      this.setState('connected');
      this.log(`已连接 ${this.transport.deviceName || '小帮R1'} (${this.transport.mode})`);
    } catch (err) {
      if (err instanceof UserCancelError) {
        // Restore previous state silently without firing duplicate connected or error toasts
        const restored: ConnectionState =
          prevState === 'connected' && this.transport.isConnected ? 'connected' : 'disconnected';
        this._state = restored;
        for (const cb of this.stateListeners) cb(restored, undefined, false);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.setState('disconnected');
      this.log(`连接失败: ${msg}`);
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.cancelPulse();
    this.stopHeartbeat();
    this.currentMotor = { left: 0, right: 0 };
    if (this.transport.isConnected) {
      try {
        await Promise.race([
          this.queue.enqueueStop(encodeStopPayload()),
          new Promise<void>((res) => setTimeout(res, 400)),
        ]);
      } catch {
        // Best-effort stop before disconnect
      }
    }
    this.queue.reset('手动断开连接');
    await this.transport.disconnect();
    this.setState('disconnected', '已断开释放蓝牙', false);
    this.log('已手动断开释放蓝牙');
  }

  drive(left: number, right: number): Promise<void> {
    const l = Math.round(left);
    const r = Math.round(right);
    if (l === 0 && r === 0) {
      this.cancelPulse();
    }
    this.currentMotor = { left: l, right: r };

    if (l === 0 && r === 0) {
      this.stopHeartbeat();
      return this.queue.enqueueStop(encodeStopPayload());
    }

    this.ensureHeartbeat();
    const payload = encodeMotorPayload(l, r, this.motorCal);
    return this.queue.enqueueMotor(payload);
  }

  async emergencyStop(source = 'local'): Promise<boolean> {
    this.cancelPulse();
    this.stopHeartbeat();
    this.currentMotor = { left: 0, right: 0 };
    this.queue.dropPendingMotorCommands();
    for (const cb of this.estopListeners) cb(source, true);
    if (!this.transport.canEmergencyStop()) {
      return false;
    }
    this.log('触发急停 (0, 0)');
    await this.queue.emergencyStop(encodeStopPayload());
    return true;
  }

  async pulseWheel(wheel: 'left' | 'right', speed = 45, durationMs = 300): Promise<void> {
    this.cancelPulse();
    const ctrl = new AbortController();
    this.pulseAbort = ctrl;
    const l = wheel === 'left' ? speed : 0;
    const r = wheel === 'right' ? speed : 0;
    try {
      // Reuse controlled drive() so isDriving=true, heartbeat runs, and lifecycle pause stops it
      this.currentMotor = { left: l, right: r };
      this.ensureHeartbeat();
      await this.queue.enqueue(encodeMotorPayload(l, r, this.motorCal), true);
      await new Promise<void>((resolve) => {
        if (ctrl.signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          ctrl.signal.removeEventListener('abort', onAbort);
          resolve();
        }, durationMs);
        ctrl.signal.addEventListener('abort', onAbort, { once: true });
      });
    } finally {
      if (this.pulseAbort === ctrl) {
        this.pulseAbort = null;
      }
      if (!ctrl.signal.aborted) {
        await this.drive(0, 0).catch(() => {});
      }
    }
  }

  async speak(text: string, voice = 'longqiang_v2'): Promise<void> {
    const payload = encodeSpeakPayload(text, voice);
    this.log(`语音(${voice}): ${text.trim()}`);
    await this.queue.enqueue(payload, true);
  }

  async scrollText(message: string, brightness = 3): Promise<void> {
    const payload = encodeScrollTextPayload(message, brightness);
    this.log(`滚动文字(亮度${brightness}): ${message.trim()}`);
    await this.queue.enqueue(payload, true);
  }

  async clearScreen(): Promise<void> {
    this.log('清空点阵屏');
    await this.queue.enqueue(encodeClearScreenPayload(), true);
  }

  async sendBitmap(grid: boolean[][], brightness = 3): Promise<void> {
    const payload = encodeBitmapPayload(grid, brightness, this.matrixCal);
    this.log(`发送 15×8 图案(亮度${brightness})`);
    await this.queue.enqueue(payload, true);
  }

  async resetRobot(): Promise<void> {
    this.stopHeartbeat();
    this.currentMotor = { left: 0, right: 0 };
    this.log('发送复位指令');
    await this.queue.enqueue(encodeResetPayload(), true);
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.transport.isConnected) {
        this.stopHeartbeat();
        return;
      }
      const { left, right } = this.currentMotor;
      if (left === 0 && right === 0) {
        this.stopHeartbeat();
        return;
      }
      const payload = encodeMotorPayload(left, right, this.motorCal);
      void this.queue.enqueueMotor(payload).catch(() => {
        // handled by queue onWriteError
      });
    }, this.heartbeatMs);
  }

  private cancelPulse(): void {
    if (this.pulseAbort) {
      this.pulseAbort.abort();
      this.pulseAbort = null;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private setState(next: ConnectionState, reason?: string, isError = false): void {
    if (next === this._state && !reason) return;
    this._state = next;
    for (const cb of this.stateListeners) cb(next, reason, isError);
  }

  private log(msg: string): void {
    const ts = new Date().toTimeString().slice(0, 8);
    const line = `[${ts}] ${msg}`;
    for (const cb of this.logListeners) cb(line);
  }
}
