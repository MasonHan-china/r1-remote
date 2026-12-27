import { asciiToGrid, estimateSpeakDurationSec, PRESET_FACES } from '../protocol/blufi';

export type MoveDirection = 'forward' | 'backward' | 'left' | 'right';
export type SequenceRunResult = 'completed' | 'aborted';

export type SequenceStep =
  | {
      id: string;
      type: 'move';
      direction: MoveDirection;
      speed: number;
      durationSec: number;
    }
  | {
      id: string;
      type: 'speak';
      text: string;
      voice: string;
      waitSec: number;
    }
  | {
      id: string;
      type: 'face';
      faceId: string;
      brightness: number;
    }
  | {
      id: string;
      type: 'text';
      message: string;
      brightness: number;
      waitSec: number;
    }
  | {
      id: string;
      type: 'wait';
      durationSec: number;
    };

export interface SequencerTarget {
  drive(left: number, right: number): Promise<void>;
  emergencyStop(source?: string): Promise<boolean | void>;
  speak(text: string, voice: string): Promise<void>;
  scrollText(message: string, brightness: number): Promise<void>;
  sendBitmap(grid: boolean[][], brightness: number): Promise<void>;
}

export const BUILTIN_PROGRAMS: Record<string, { name: string; steps: SequenceStep[] }> = {
  greet_hello: {
    name: '帮帮号打招呼',
    steps: [
      { id: 'g1', type: 'face', faceId: 'smile', brightness: 3 },
      {
        id: 'g2',
        type: 'speak',
        text: '你好呀，我是帮帮号，今天一起玩吧！',
        voice: 'longjielidou_v2',
        waitSec: estimateSpeakDurationSec('你好呀，我是帮帮号，今天一起玩吧！'),
      },
      { id: 'g3', type: 'face', faceId: 'happy', brightness: 4 },
      { id: 'g4', type: 'move', direction: 'left', speed: 55, durationSec: 0.45 },
      { id: 'g5', type: 'move', direction: 'right', speed: 55, durationSec: 0.45 },
      { id: 'g6', type: 'face', faceId: 'heart', brightness: 4 },
    ],
  },
  happy_dance: {
    name: '开心扭扭舞',
    steps: [
      { id: 'd1', type: 'face', faceId: 'heart', brightness: 4 },
      {
        id: 'd2',
        type: 'speak',
        text: '看我给你跳个扭扭舞！',
        voice: 'longhua_v2',
        waitSec: estimateSpeakDurationSec('看我给你跳个扭扭舞！'),
      },
      { id: 'd3', type: 'move', direction: 'left', speed: 55, durationSec: 0.35 },
      { id: 'd4', type: 'move', direction: 'right', speed: 55, durationSec: 0.35 },
      { id: 'd5', type: 'move', direction: 'left', speed: 55, durationSec: 0.35 },
      { id: 'd6', type: 'move', direction: 'right', speed: 55, durationSec: 0.35 },
      { id: 'd7', type: 'move', direction: 'left', speed: 60, durationSec: 0.8 },
      { id: 'd8', type: 'face', faceId: 'star', brightness: 4 },
      {
        id: 'd9',
        type: 'speak',
        text: '跳完啦，给我鼓掌吧！',
        voice: 'longhua_v2',
        waitSec: estimateSpeakDurationSec('跳完啦，给我鼓掌吧！'),
      },
    ],
  },
};

export function directionToMotor(dir: MoveDirection, speed: number): { left: number; right: number } {
  const s = Math.max(0, Math.min(100, Math.round(speed)));
  switch (dir) {
    case 'forward':
      return { left: s, right: s };
    case 'backward':
      return { left: -s, right: -s };
    case 'left':
      return { left: -s, right: s };
    case 'right':
      return { left: s, right: -s };
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface SequenceAbortOptions {
  stopRobot?: boolean;
  emitEstop?: boolean;
}

interface ActiveRunState {
  ctrl: AbortController;
  stopRobot: boolean;
  emitEstop: boolean;
}

export class SequenceRunner {
  private activeRun: ActiveRunState | null = null;

  get isRunning(): boolean {
    return this.activeRun !== null;
  }

  abort(opts: SequenceAbortOptions = {}): void {
    if (this.activeRun) {
      const runState = this.activeRun;
      this.activeRun = null;
      runState.stopRobot = opts.stopRobot ?? true;
      runState.emitEstop = opts.emitEstop ?? true;
      runState.ctrl.abort();
    }
  }

  async run(
    steps: readonly SequenceStep[],
    target: SequencerTarget,
    onStepChange?: (index: number | null) => void
  ): Promise<SequenceRunResult> {
    if (this.activeRun) {
      throw new Error('编排正在运行中');
    }
    // Snapshot steps and bind isolated per-run abort state so concurrent/restarted runs never collide
    const snapshot = steps.map((s) => ({ ...s }));
    const runState: ActiveRunState = {
      ctrl: new AbortController(),
      stopRobot: true,
      emitEstop: true,
    };
    this.activeRun = runState;
    const { signal } = runState.ctrl;

    try {
      for (let i = 0; i < snapshot.length; i++) {
        if (signal.aborted) return 'aborted';
        onStepChange?.(i);
        const step = snapshot[i];

        if (step.type === 'move') {
          const durationSec = Math.max(0.1, Math.min(10, step.durationSec));
          const { left, right } = directionToMotor(step.direction, step.speed);
          try {
            await target.drive(left, right);
            await abortableSleep(durationSec * 1000, signal);
          } finally {
            // Normal stop after move; skip redundant stop if aborted with stopRobot=false
            if (!signal.aborted || runState.stopRobot) {
              await target.drive(0, 0).catch(() => {});
            }
          }
        } else if (step.type === 'speak') {
          await target.speak(step.text, step.voice);
          const waitSec = Math.max(0.5, Math.min(30, step.waitSec));
          await abortableSleep(waitSec * 1000, signal);
        } else if (step.type === 'face') {
          const face = PRESET_FACES.find((f) => f.id === step.faceId) ?? PRESET_FACES[0];
          await target.sendBitmap(asciiToGrid(face.art), step.brightness);
          await abortableSleep(400, signal);
        } else if (step.type === 'text') {
          await target.scrollText(step.message, step.brightness);
          const waitSec = Math.max(0.5, Math.min(20, step.waitSec));
          await abortableSleep(waitSec * 1000, signal);
        } else if (step.type === 'wait') {
          const waitSec = Math.max(0.1, Math.min(20, step.durationSec));
          await abortableSleep(waitSec * 1000, signal);
        }
      }
      return signal.aborted ? 'aborted' : 'completed';
    } catch (err) {
      // Check signal.aborted FIRST: if this run was already aborted (e.g. manual takeover),
      // any late async rejection MUST respect this run's isolated emitEstop flag.
      if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        if (runState.emitEstop) {
          await target.emergencyStop('sequencer_abort').catch(() => {});
        }
        return 'aborted';
      }
      await target.emergencyStop('sequencer_error').catch(() => {});
      throw err;
    } finally {
      if (this.activeRun === runState) {
        this.activeRun = null;
      }
      onStepChange?.(null);
    }
  }
}
