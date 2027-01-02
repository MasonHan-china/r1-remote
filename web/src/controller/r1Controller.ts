import {
  type BlufiCommandAck,
  DEFAULT_MATRIX_CALIBRATION,
  DEFAULT_MOTOR_CALIBRATION,
  encodeBitmapPayload,
  encodeClearScreenPayload,
  encodeMotorPayload,
  encodeOpenAiPayload,
  encodeResetPayload,
  encodeScrollTextPayload,
  encodeSpeakPayload,
  encodeStartR1Payload,
  encodeStopPayload,
  encodeUnlockAiPayload,
  parseBlufiNotifyAck,
  type MatrixCalibration,
  type MotorCalibration,
} from '../protocol/blufi';
import {
  FragmentTransferError,
  PayloadTooLargeError,
  TransportTimeoutError,
  UserCancelError,
} from '../transport/errors';
import { CommandQueue } from '../transport/queue';
import type { ConnectOptions, ConnectionState, R1Transport } from '../transport/types';

export interface R1ControllerOptions {
  heartbeatMs?: number;
  motorIntervalMs?: number;
  writeTimeoutMs?: number;
  disconnectStopTimeoutMs?: number;
  motorCalibration?: MotorCalibration;
  matrixCalibration?: MatrixCalibration;
}

export class R1Controller {
  readonly transport: R1Transport;
  readonly queue: CommandQueue;

  private readonly heartbeatMs: number;
  private readonly disconnectStopTimeoutMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pulseAbort: AbortController | null = null;
  private wiggleActive = false;
  private currentMotor = { left: 0, right: 0 };
  private _state: ConnectionState = 'disconnected';
  private motorCal: MotorCalibration;
  private matrixCal: MatrixCalibration;
  private handlingWriteDisconnect = false;
  private disconnectingPromise: Promise<void> | null = null;
  private stopInFlight: Promise<void> | null = null;
  private stopSessionId = 0;
  private motorCommandGen = 0;
  private motorNeedsStop = false;
  private connectEpoch = 0;
  private latestConnectedEpoch = 0;
  private pendingEmergencyStops = 0;

  private stateListeners = new Set<
    (state: ConnectionState, reason?: string, isError?: boolean) => void
  >();
  private logListeners = new Set<(line: string) => void>();
  private estopListeners = new Set<(source: string, isSelf: boolean) => void>();
  private ackListeners = new Set<(ack: BlufiCommandAck) => void>();

  constructor(transport: R1Transport, options: R1ControllerOptions = {}) {
    this.transport = transport;
    this.heartbeatMs = options.heartbeatMs ?? 200;
    this.disconnectStopTimeoutMs = options.disconnectStopTimeoutMs ?? 1600;
    this.motorCal = { ...(options.motorCalibration ?? DEFAULT_MOTOR_CALIBRATION) };
    this.matrixCal = { ...(options.matrixCalibration ?? DEFAULT_MATRIX_CALIBRATION) };

    const defaultTimeout = transport.mode === 'bridge' ? 2300 : 1500;
    const baseTimeout = options.writeTimeoutMs ?? defaultTimeout;

    this.queue = new CommandQueue(
      (payload, opts) => {
        if (opts?.emergency && this.transport.mode === 'bridge') {
          return this.transport.sendEmergencyStop();
        }
        return this.transport.sendPayload(payload, opts);
      },
      {
        motorIntervalMs: options.motorIntervalMs ?? 90,
        writeTimeoutMs: baseTimeout,
        computeTimeoutMs:
          transport.mode === 'bridge'
            ? (payload) => {
                const estFrags = Math.max(1, Math.ceil(payload.length / 160));
                return estFrags > 1
                  ? Math.min(16000, baseTimeout + (estFrags - 1) * 1800)
                  : baseTimeout;
              }
            : undefined,
        onWriteError: (err) => {
          this.log(`写入异常: ${err.message}`);
          // MTU/payload-size error is NON-fatal: never tear down healthy BLE connection
          if (err instanceof PayloadTooLargeError) {
            return;
          }
          // Clean pre-fragment abort (0 frames sent on wire): link stays healthy
          if (err instanceof FragmentTransferError && !err.partialSent) {
            return;
          }
          const isTimeout = err instanceof TransportTimeoutError;
          const isPartialFragFault = err instanceof FragmentTransferError && err.partialSent;
          if (isTimeout || isPartialFragFault || !this.transport.isConnected) {
            if (this.handlingWriteDisconnect || this.disconnectingPromise) return;
            const isEstopPartialReset =
              isPartialFragFault &&
              this.pendingEmergencyStops > 0 &&
              this.transport.mode !== 'bridge';
            this.cancelPulse();
            this.stopHeartbeat();
            this.currentMotor = { left: 0, right: 0 };
            if (isEstopPartialReset) {
              const estopReason = '急停已中止分片并安全释放蓝牙';
              this.queue.reset(estopReason, { resolveEmergency: true });
              this.handlingWriteDisconnect = true;
              this.stopSessionId++;
              this.stopInFlight = null;
              this.motorNeedsStop = false;
              this.connectEpoch++;
              this.setState('disconnected', estopReason, false);
              const teardown = this.transport
                .disconnect()
                .catch(() => {})
                .finally(() => {
                  this.handlingWriteDisconnect = false;
                  if (this.disconnectingPromise === teardown) {
                    this.disconnectingPromise = null;
                  }
                });
              this.disconnectingPromise = teardown;
              return;
            }
            this.queue.reset('蓝牙写入超时或已断连');

            if (this.transport.mode !== 'bridge') {
              // Covers BOTH 'web-bluetooth' AND 'capacitor-ble': release physical GATT handle
              this.handlingWriteDisconnect = true;
              this.stopSessionId++;
              this.stopInFlight = null;
              this.motorNeedsStop = false;
              this.connectEpoch++;
              this.setState('disconnected', err.message, true);
              const teardown = this.transport
                .disconnect()
                .catch(() => {})
                .finally(() => {
                  this.handlingWriteDisconnect = false;
                  if (this.disconnectingPromise === teardown) {
                    this.disconnectingPromise = null;
                  }
                });
              this.disconnectingPromise = teardown;
            } else {
              // Bridge mode: NEVER send global disconnect_ble on a single client's RPC timeout
              if (!this.transport.isConnected) {
                this.setState('disconnected', err.message, true);
              }
            }
          }
        },
      }
    );

    this.transport.onNotify((hex) => {
      this.log(`NOTIFY FF02: ${hex}`);
      const ack = parseBlufiNotifyAck(hex);
      if (ack) {
        const opHex = `0x${ack.opcode.toString(16)}`;
        const detail = ack.message ? `: ${ack.message}` : '';
        this.log(`回包 ${opHex} 状态=${ack.status}${ack.ok ? ' (成功)' : ' (异常)'}${detail}`);
        for (const cb of this.ackListeners) cb(ack);
      }
    });
    this.transport.onDisconnect((reason) => {
      if (this.handlingWriteDisconnect || this.disconnectingPromise) return;
      this.stopSessionId++;
      this.stopInFlight = null;
      this.motorNeedsStop = false;
      this.cancelPulse();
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
        this.stopSessionId++;
        this.stopInFlight = null;
        this.motorNeedsStop = true;
        this.setState('connected');
        this.log(`同步已连接 ${deviceName || '小帮R1'}`);
      } else if (!connected && this._state === 'connected') {
        this.stopSessionId++;
        this.stopInFlight = null;
        this.motorNeedsStop = false;
        this.cancelPulse();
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
      this.motorNeedsStop = false;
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

  get isWiggling(): boolean {
    return this.wiggleActive;
  }

  get isDisconnecting(): boolean {
    return this.disconnectingPromise !== null;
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

  onCommandAck(cb: (ack: BlufiCommandAck) => void): () => void {
    this.ackListeners.add(cb);
    return () => this.ackListeners.delete(cb);
  }

  async connect(options?: ConnectOptions): Promise<void> {
    if (this.disconnectingPromise) {
      if (options?.silentAuto) return;
      throw new Error('正在释放上一条蓝牙连接，请稍后重试');
    }

    const prevState = this._state;
    const myEpoch = ++this.connectEpoch;
    this.setState('connecting');
    try {
      await this.transport.connect(options);
      // If disconnect() invalidated this connect attempt mid-flight, only release if NO newer connect won
      // and NEVER send global disconnect_ble in bridge mode from a stale connect!
      if (myEpoch !== this.connectEpoch) {
        if (
          this.transport.mode !== 'bridge' &&
          this.latestConnectedEpoch < myEpoch &&
          this.transport.isConnected &&
          !this.disconnectingPromise
        ) {
          await this.transport.disconnect().catch(() => {});
        }
        return;
      }
      if (!this.transport.isConnected) {
        this.setState('disconnected');
        return;
      }
      this.latestConnectedEpoch = myEpoch;
      this.stopSessionId++;
      this.stopInFlight = null;
      this.motorNeedsStop = true;
      this.setState('connected');
      const mtuInfo = this.transport.negotiatedMtu ? `, MTU=${this.transport.negotiatedMtu}` : '';
      this.log(`已连接 ${this.transport.deviceName || '小帮R1'} (${this.transport.mode}${mtuInfo})`);
    } catch (err) {
      if (myEpoch !== this.connectEpoch) {
        return;
      }
      if (err instanceof UserCancelError) {
        const restored: ConnectionState =
          prevState === 'connected' && this.transport.isConnected ? 'connected' : 'disconnected';
        this._state = restored;
        for (const cb of this.stateListeners) cb(restored, undefined, false);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const restoredState: ConnectionState =
        prevState === 'connected' && this.transport.isConnected ? 'connected' : 'disconnected';
      this.setState(restoredState);
      this.log(`连接失败: ${msg}`);
      if (options?.silentAuto) {
        return;
      }
      throw err;
    }
  }

  /**
   * Idempotent stop helper bound strictly to current connection session:
   * - Explicit calls (force=true, e.g. user drive(0,0)) always send STOP (never deduped after prior stop).
   * - Lifecycle calls (force=false, e.g. pause followed by background disconnect) reuse an in-flight STOP
   *   and skip sending a duplicate STOP if motorNeedsStop is already false.
   */
  ensureStopped(force = false): Promise<void> {
    this.cancelPulse();
    this.stopHeartbeat();
    this.currentMotor = { left: 0, right: 0 };
    if (!this.transport.isConnected) {
      this.motorNeedsStop = false;
      this.queue.dropPendingMotorCommands();
      return Promise.resolve();
    }
    const mySession = this.stopSessionId;
    const myMotorGen = this.motorCommandGen;
    if (this.stopInFlight) {
      this.queue.dropPendingMotorCommands();
      return this.stopInFlight;
    }
    if (!force && !this.motorNeedsStop) {
      this.queue.dropPendingMotorCommands();
      return Promise.resolve();
    }
    const p = this.queue
      .enqueueStop(encodeStopPayload())
      .then(() => {
        if (this.stopSessionId === mySession && this.motorCommandGen === myMotorGen) {
          this.motorNeedsStop = false;
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.stopInFlight === p) {
          this.stopInFlight = null;
        }
      });
    this.stopInFlight = p;
    return p;
  }

  async disconnect(reason = '已断开释放蓝牙'): Promise<void> {
    if (this.disconnectingPromise) {
      return this.disconnectingPromise;
    }

    const task = (async () => {
      // 1. Synchronously freeze ALL new drive/pulse inputs and abort pending connect/pulse/heartbeat
      this.connectEpoch++;
      this.transport.cancelPendingConnect?.();
      this.cancelPulse();
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };

      // 2. Wait for active STOP (including an emergencyStop replacing a queued STOP mid-disconnect!)
      if (this.transport.isConnected) {
        const deadline = Date.now() + this.disconnectStopTimeoutMs;
        if (!this.stopInFlight && this.motorNeedsStop) {
          void this.ensureStopped(false);
        }
        while (this.stopInFlight) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          const activeStop = this.stopInFlight;
          let stopTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              activeStop,
              new Promise<void>((res) => {
                stopTimer = setTimeout(res, remaining);
              }),
            ]);
          } catch {
            // Continue checking if emergencyStop installed a replacement stopInFlight
          } finally {
            if (stopTimer) clearTimeout(stopTimer);
          }
          if (this.stopInFlight === activeStop) {
            break;
          }
        }
      }

      // 3. Invalidate queue session & stop handle, then release physical transport
      this.stopSessionId++;
      this.stopInFlight = null;
      this.queue.reset(reason);
      try {
        await this.transport.disconnect();
      } catch (err) {
        if (this.transport.isConnected) {
          this.motorNeedsStop = true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`断开失败: ${msg}`);
        throw err;
      }
      this.motorNeedsStop = false;
      this.setState('disconnected', reason, false);
      this.log(reason);
    })().finally(() => {
      if (this.disconnectingPromise === task) {
        this.disconnectingPromise = null;
      }
    });

    this.disconnectingPromise = task;
    return task;
  }

  drive(left: number, right: number): Promise<void> {
    const l = Math.round(left);
    const r = Math.round(right);

    if (this.disconnectingPromise) {
      if (l === 0 && r === 0) return this.ensureStopped(false);
      return Promise.resolve();
    }

    if (l === 0 && r === 0) {
      // Explicit user stop ALWAYS sends (0,0) bypassing dedupe
      return this.ensureStopped(true);
    }

    // Direct manual driving takeover must cancel any in-flight wiggle or wheel pulse immediately
    this.cancelPulse();
    this.motorCommandGen++;
    this.motorNeedsStop = true;
    this.stopInFlight = null;
    this.currentMotor = { left: l, right: r };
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
      this.motorNeedsStop = false;
      return false;
    }
    this.log('触发急停 (0, 0)');
    const mySession = this.stopSessionId;
    const myMotorGen = this.motorCommandGen;
    // Register replacement stopInFlight BEFORE queue.emergencyStop() cancels any prior normal stop
    // so an in-progress disconnect() waits for THIS emergency STOP instead of calling queue.reset() early!
    let resolveTracked!: () => void;
    const tracked = new Promise<void>((res) => {
      resolveTracked = res;
    });
    this.stopInFlight = tracked;
    this.pendingEmergencyStops++;
    try {
      await this.queue.emergencyStop(encodeStopPayload());
      if (this.stopSessionId === mySession && this.motorCommandGen === myMotorGen) {
        this.motorNeedsStop = false;
      }
      return true;
    } finally {
      this.pendingEmergencyStops = Math.max(0, this.pendingEmergencyStops - 1);
      resolveTracked();
      if (this.stopInFlight === tracked) {
        this.stopInFlight = null;
      }
    }
  }

  async pulseWheel(wheel: 'left' | 'right', speed = 45, durationMs = 300): Promise<void> {
    if (this.disconnectingPromise) {
      throw new Error('正在断开蓝牙，已冻结电机操作');
    }
    this.cancelPulse();
    const ctrl = new AbortController();
    this.pulseAbort = ctrl;
    const l = wheel === 'left' ? speed : 0;
    const r = wheel === 'right' ? speed : 0;
    try {
      this.motorCommandGen++;
      this.motorNeedsStop = true;
      this.stopInFlight = null;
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
      if (!ctrl.signal.aborted && !this.disconnectingPromise) {
        await this.ensureStopped(true);
      }
    }
  }

  /**
   * Strictly bounded in-place differential wiggle for optional AI reply animation.
   * Hard-capped to speed <= 40 and total duration <= 250ms; immediately stops (0,0) on abort/finish.
   */
  async wiggleCelebrate(speed = 32, durationMs = 220): Promise<void> {
    if (this.disconnectingPromise || !this.transport.isConnected) {
      return;
    }
    const safeSpeed = Math.min(40, Math.max(15, Math.abs(Math.round(Number.isFinite(speed) ? speed : 32))));
    const safeTotalMs = Math.min(250, Math.max(80, Math.round(Number.isFinite(durationMs) ? durationMs : 220)));
    const halfMs = Math.floor(safeTotalMs / 2);

    this.cancelPulse();
    const ctrl = new AbortController();
    this.pulseAbort = ctrl;
    this.wiggleActive = true;

    const waitMs = (ms: number) =>
      new Promise<void>((resolve) => {
        if (ctrl.signal.aborted || ms <= 0) {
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
        }, ms);
        ctrl.signal.addEventListener('abort', onAbort, { once: true });
      });

    try {
      this.motorCommandGen++;
      this.motorNeedsStop = true;
      this.stopInFlight = null;
      this.currentMotor = { left: safeSpeed, right: -safeSpeed };
      await this.queue.enqueue(encodeMotorPayload(safeSpeed, -safeSpeed, this.motorCal), true);
      await waitMs(halfMs);

      if (!ctrl.signal.aborted && !this.disconnectingPromise && this.transport.isConnected) {
        this.motorCommandGen++;
        this.motorNeedsStop = true;
        this.stopInFlight = null;
        this.currentMotor = { left: -safeSpeed, right: safeSpeed };
        await this.queue.enqueue(encodeMotorPayload(-safeSpeed, safeSpeed, this.motorCal), true);
        await waitMs(safeTotalMs - halfMs);
      }
    } finally {
      if (this.pulseAbort === ctrl) {
        this.pulseAbort = null;
        this.wiggleActive = false;
      }
      if (!ctrl.signal.aborted && !this.disconnectingPromise) {
        await this.ensureStopped(true);
      }
    }
  }

  /**
   * Immediately abort an in-flight wiggleCelebrate() animation and ensure motors stop (0, 0).
   * No-op when not wiggling so it never interferes with manual driving.
   */
  cancelWiggle(): Promise<void> {
    if (!this.wiggleActive) {
      return Promise.resolve();
    }
    this.wiggleActive = false;
    return this.ensureStopped(true);
  }

  async speak(text: string, voice = 'longqiang_v2'): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    const payload = encodeSpeakPayload(text, voice);
    const trimmed = text.trim();
    const preview = trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed;
    this.log(`语音(${voice}, ${payload.length}B): ${preview}`);
    await this.queue.enqueue(payload, true);
  }

  async scrollText(message: string, brightness = 3): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    const payload = encodeScrollTextPayload(message, brightness);
    this.log(`滚动文字(亮度${brightness}): ${message.trim()}`);
    await this.queue.enqueue(payload, true);
  }

  async clearScreen(): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    this.log('清空点阵屏');
    await this.queue.enqueue(encodeClearScreenPayload(), true);
  }

  async sendBitmap(grid: boolean[][], brightness = 3): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    const payload = encodeBitmapPayload(grid, brightness, this.matrixCal);
    this.log(`发送 15×8 图案(亮度${brightness})`);
    await this.queue.enqueue(payload, true);
  }

  private async requireStoppedBeforeControl(): Promise<void> {
    this.cancelPulse();
    this.stopHeartbeat();
    this.currentMotor = { left: 0, right: 0 };
    this.queue.dropPendingMotorCommands();
    if (!this.transport.isConnected) {
      this.motorNeedsStop = false;
      return;
    }

    const mySession = this.stopSessionId;
    const myMotorGen = this.motorCommandGen;

    const sendStopOnce = async () => {
      await this.queue.enqueueStop(encodeStopPayload());
      if (this.stopSessionId === mySession && this.motorCommandGen === myMotorGen) {
        this.motorNeedsStop = false;
      }
    };

    try {
      await sendStopOnce();
    } catch {
      if (this.transport.isConnected && !this.disconnectingPromise) {
        try {
          await sendStopOnce();
          return;
        } catch {
          if (
            this.transport.mode !== 'bridge' &&
            !this.handlingWriteDisconnect &&
            !this.disconnectingPromise
          ) {
            this.handlingWriteDisconnect = true;
            this.stopSessionId++;
            this.stopInFlight = null;
            this.motorNeedsStop = false;
            this.connectEpoch++;
            this.queue.reset('停车指令写入失败，已安全断开蓝牙');
            this.setState('disconnected', '停车指令写入失败，已安全断开蓝牙', true);
            const teardown = this.transport
              .disconnect()
              .catch(() => {})
              .finally(() => {
                this.handlingWriteDisconnect = false;
                if (this.disconnectingPromise === teardown) {
                  this.disconnectingPromise = null;
                }
              });
            this.disconnectingPromise = teardown;
          }
          throw new Error('停车指令写入失败，已中止后续操作');
        }
      }
      throw new Error('停车指令写入失败，已中止后续操作');
    }
  }

  async resetRobot(forceStop = false): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    if (forceStop || this.isDriving || this.motorNeedsStop) {
      await this.requireStoppedBeforeControl();
    } else {
      this.cancelPulse();
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };
      this.queue.dropPendingMotorCommands();
    }
    this.log('发送复位指令');
    await this.queue.enqueue(encodeResetPayload(), true);
  }

  async unlockAi(forceStop = false): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    if (forceStop || this.isDriving || this.motorNeedsStop) {
      await this.requireStoppedBeforeControl();
    } else {
      this.cancelPulse();
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };
      this.queue.dropPendingMotorCommands();
    }
    this.log('发送解锁 AI 模式 (0x48)');
    await this.queue.enqueue(encodeUnlockAiPayload(), true);
  }

  async startR1(forceStop = false): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    if (forceStop || this.isDriving || this.motorNeedsStop) {
      await this.requireStoppedBeforeControl();
    } else {
      this.cancelPulse();
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };
      this.queue.dropPendingMotorCommands();
    }
    this.log('发送开始指令 (0x49)');
    await this.queue.enqueue(encodeStartR1Payload(), true);
  }

  async openAiChat(roleId = 1, forceStop = false): Promise<void> {
    if (this.disconnectingPromise) throw new Error('正在断开蓝牙，请稍后重试');
    if (forceStop || this.isDriving || this.motorNeedsStop) {
      await this.requireStoppedBeforeControl();
    } else {
      this.cancelPulse();
      this.stopHeartbeat();
      this.currentMotor = { left: 0, right: 0 };
      this.queue.dropPendingMotorCommands();
    }
    const payload = encodeOpenAiPayload(roleId);
    this.log(`触发原生 AI 对话 (0x42, 角色=${roleId})`);
    await this.queue.enqueue(payload, true);
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.transport.isConnected || this.disconnectingPromise) {
        this.stopHeartbeat();
        return;
      }
      const { left, right } = this.currentMotor;
      if (left === 0 && right === 0) {
        this.stopHeartbeat();
        return;
      }
      const payload = encodeMotorPayload(left, right, this.motorCal);
      this.motorCommandGen++;
      this.motorNeedsStop = true;
      this.stopInFlight = null;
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
    this.wiggleActive = false;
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
