import { encodeStopPayload } from '../protocol/blufi';
import { TransportTimeoutError } from './errors';
import type { TransportWriteOptions } from './types';

export type LowLevelWriter = (
  payload: Uint8Array,
  options?: TransportWriteOptions
) => Promise<void>;

export interface CommandQueueOptions {
  motorIntervalMs?: number;
  writeTimeoutMs?: number;
  computeTimeoutMs?: (payload: Uint8Array) => number;
  now?: () => number;
  onWriteError?: (err: Error) => void;
}

interface QueuedTask {
  payload: Uint8Array;
  reliable: boolean;
  emergency: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
}

export class CommandQueue {
  private readonly writer: LowLevelWriter;
  private readonly motorIntervalMs: number;
  private readonly writeTimeoutMs: number;
  private readonly computeTimeoutMs?: (payload: Uint8Array) => number;
  private readonly now: () => number;
  private readonly onWriteError?: (err: Error) => void;

  private normalQueue: QueuedTask[] = [];
  private pendingMotor: {
    payload: Uint8Array;
    resolvers: Array<() => void>;
    rejecters: Array<(e: Error) => void>;
  } | null = null;
  private motorTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMotorSentAt = 0;
  private inFlight = false;
  private inFlightAbort: AbortController | null = null;
  private sessionGen = 0;

  constructor(writer: LowLevelWriter, options: CommandQueueOptions = {}) {
    this.writer = writer;
    this.motorIntervalMs = options.motorIntervalMs ?? 90;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 1500;
    this.computeTimeoutMs = options.computeTimeoutMs;
    this.now = options.now ?? (() => Date.now());
    this.onWriteError = options.onWriteError;
  }

  get isBusy(): boolean {
    return this.inFlight;
  }

  enqueue(payload: Uint8Array, reliable = true): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.normalQueue.push({
        payload,
        reliable,
        emergency: false,
        resolve,
        reject,
      });
      void this.pump();
    });
  }

  enqueueMotor(payload: Uint8Array): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.pendingMotor) {
        // Coalesce stale motor value: resolve older callers quietly and replace payload
        for (const r of this.pendingMotor.resolvers) r();
        this.pendingMotor = {
          payload,
          resolvers: [resolve],
          rejecters: [reject],
        };
      } else {
        this.pendingMotor = {
          payload,
          resolvers: [resolve],
          rejecters: [reject],
        };
      }
      this.schedulePump();
    });
  }

  /**
   * Normal prioritized motor stop (e.g. joystick/dpad release, sequencer move end):
   * clears stale throttled motor frame and jumps ahead of throttle,
   * WITHOUT cancelling unrelated queued tasks or triggering bridge 500ms estop cooldown.
   */
  enqueueStop(stopPayload: Uint8Array = encodeStopPayload()): Promise<void> {
    // Drop BOTH throttled pendingMotor AND any queued non-zero 0x41 frames (e.g. calibration pulse)
    // so no stale motor command can ever execute AFTER this stop frame.
    this.dropPendingMotorCommands();
    this.lastMotorSentAt = 0;
    return new Promise<void>((resolve, reject) => {
      // Insert after any active emergency tasks, ahead of regular queued tasks
      let insertIdx = 0;
      while (insertIdx < this.normalQueue.length && this.normalQueue[insertIdx].emergency) {
        insertIdx++;
      }
      this.normalQueue.splice(insertIdx, 0, {
        payload: stopPayload,
        reliable: true,
        emergency: false,
        resolve,
        reject,
      });
      void this.pump();
    });
  }

  /**
   * Hard global emergency stop: drops pending motor AND cancels all queued non-emergency tasks,
   * bypasses throttle/dedupe, and marks emergency=true (triggers bridge 500ms cooldown + broadcast).
   */
  emergencyStop(stopPayload: Uint8Array = encodeStopPayload()): Promise<void> {
    this.clearPendingMotor();
    this.lastMotorSentAt = 0;
    // Immediately signal any in-flight multi-fragment write to abort remaining fragments
    if (this.inFlightAbort && !this.inFlightAbort.signal.aborted) {
      this.inFlightAbort.abort();
    }
    const dropped = this.normalQueue.filter((t) => !t.emergency);
    this.normalQueue = this.normalQueue.filter((t) => t.emergency);
    for (const task of dropped) {
      task.reject(new Error('已被急停取消'));
    }

    return new Promise<void>((resolve, reject) => {
      this.normalQueue.unshift({
        payload: stopPayload,
        reliable: true,
        emergency: true,
        resolve,
        reject,
      });
      void this.pump();
    });
  }

  /**
   * Silently discard pending/queued motor commands (e.g. on remote emergency_stop broadcast)
   * without sending any new BLE packet or cancelling unrelated commands.
   */
  dropPendingMotorCommands(): void {
    this.clearPendingMotor();
    const kept: QueuedTask[] = [];
    for (const task of this.normalQueue) {
      const isNonZeroMotor =
        !task.emergency &&
        task.payload.length === 3 &&
        task.payload[0] === 0x41 &&
        (task.payload[1] !== 0 || task.payload[2] !== 0);
      if (isNonZeroMotor) {
        task.resolve();
      } else {
        kept.push(task);
      }
    }
    this.normalQueue = kept;
  }

  reset(reason = '连接已重置', options?: { resolveEmergency?: boolean }): void {
    // Advance sessionGen so any stale in-flight write resolving/rejecting later never fires onWriteError
    this.sessionGen++;
    if (this.inFlightAbort && !this.inFlightAbort.signal.aborted) {
      this.inFlightAbort.abort();
    }
    this.clearPendingMotor(new Error(reason));
    const pending = this.normalQueue.splice(0);
    for (const task of pending) {
      if (options?.resolveEmergency && task.emergency) {
        task.resolve();
      } else {
        task.reject(new Error(reason));
      }
    }
    this.lastMotorSentAt = 0;
  }

  private clearPendingMotor(rejectErr?: Error): void {
    if (this.motorTimer) {
      clearTimeout(this.motorTimer);
      this.motorTimer = null;
    }
    if (this.pendingMotor) {
      if (rejectErr) {
        for (const rej of this.pendingMotor.rejecters) rej(rejectErr);
      } else {
        for (const res of this.pendingMotor.resolvers) res();
      }
      this.pendingMotor = null;
    }
  }

  private schedulePump(): void {
    if (this.inFlight) return;
    if (this.normalQueue.length > 0) {
      void this.pump();
      return;
    }
    if (!this.pendingMotor) return;
    const elapsed = this.now() - this.lastMotorSentAt;
    if (elapsed >= this.motorIntervalMs) {
      void this.pump();
    } else if (!this.motorTimer) {
      this.motorTimer = setTimeout(() => {
        this.motorTimer = null;
        void this.pump();
      }, Math.max(1, this.motorIntervalMs - elapsed));
    }
  }

  private async writeWithTimeout(payload: Uint8Array, opts: TransportWriteOptions): Promise<void> {
    const stepTimeoutMs = this.computeTimeoutMs
      ? this.computeTimeoutMs(payload)
      : this.writeTimeoutMs;
    const maxTotalMs = Math.max(stepTimeoutMs, stepTimeoutMs * 32);
    const abortCtrl = new AbortController();
    if (!opts.emergency) {
      this.inFlightAbort = abortCtrl;
    }

    let stepTimer: ReturnType<typeof setTimeout> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finishResolve = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const armStepTimer = () => {
          if (stepTimer) clearTimeout(stepTimer);
          stepTimer = setTimeout(() => {
            abortCtrl.abort();
            finishReject(new TransportTimeoutError(`BLE 写入超时（>${stepTimeoutMs}ms）`));
          }, stepTimeoutMs);
        };

        armStepTimer();
        totalTimer = setTimeout(() => {
          abortCtrl.abort();
          finishReject(new TransportTimeoutError(`BLE 多分片总写入超时（>${maxTotalMs}ms）`));
        }, maxTotalMs);

        this.writer(payload, {
          ...opts,
          signal: abortCtrl.signal,
          onFragmentSent: () => {
            if (!settled) armStepTimer();
          },
        }).then(finishResolve, finishReject);
      });
    } finally {
      if (stepTimer) clearTimeout(stepTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (this.inFlightAbort === abortCtrl) {
        this.inFlightAbort = null;
      }
    }
  }

  private async pump(): Promise<void> {
    if (this.inFlight) return;

    let nextTask: QueuedTask | null = null;
    let isMotor = false;

    if (this.normalQueue.length > 0) {
      nextTask = this.normalQueue.shift()!;
    } else if (this.pendingMotor) {
      const elapsed = this.now() - this.lastMotorSentAt;
      if (elapsed < this.motorIntervalMs) {
        this.schedulePump();
        return;
      }
      const m = this.pendingMotor;
      this.pendingMotor = null;
      isMotor = true;
      nextTask = {
        payload: m.payload,
        reliable: false,
        emergency: false,
        resolve: () => m.resolvers.forEach((r) => r()),
        reject: (err) => m.rejecters.forEach((rej) => rej(err)),
      };
    }

    if (!nextTask) return;

    this.inFlight = true;
    const mySession = this.sessionGen;
    try {
      await this.writeWithTimeout(nextTask.payload, {
        reliable: nextTask.reliable,
        emergency: nextTask.emergency,
      });
      if (isMotor && mySession === this.sessionGen) {
        this.lastMotorSentAt = this.now();
      }
      nextTask.resolve();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      nextTask.reject(error);
      // Only notify controller if this error belongs to the CURRENT active session
      if (mySession === this.sessionGen) {
        this.onWriteError?.(error);
      }
    } finally {
      this.inFlight = false;
      this.schedulePump();
    }
  }
}
