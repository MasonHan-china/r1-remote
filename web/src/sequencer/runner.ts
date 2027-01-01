import type { MusicTrackId } from '../audio/danceMusic';
import { asciiToGrid, estimateSpeakDurationSec, PRESET_FACES } from '../protocol/blufi';
import { estimateSegmentSpeakMs, splitTextIntoTtsSegments } from '../tts/longTts';

export type MoveDirection = 'forward' | 'backward' | 'left' | 'right' | 'arc_left' | 'arc_right';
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

export interface BuiltinProgram {
  id: string;
  icon: string;
  name: string;
  bgmId: MusicTrackId;
  desc: string;
  steps: SequenceStep[];
}

export interface SequencerTarget {
  drive(left: number, right: number): Promise<void>;
  emergencyStop(source?: string): Promise<boolean | void>;
  speak(text: string, voice: string): Promise<void>;
  scrollText(message: string, brightness: number): Promise<void>;
  sendBitmap(grid: boolean[][], brightness: number): Promise<void>;
}

export function estimateSequenceDurationSec(steps: readonly SequenceStep[]): number {
  let total = 0;
  for (const s of steps) {
    if (s.type === 'move') {
      total += Math.max(0.1, Math.min(10, Number.isFinite(s.durationSec) ? s.durationSec : 0.5));
    } else if (s.type === 'speak') {
      total += Math.max(0.5, Math.min(600, Number.isFinite(s.waitSec) ? s.waitSec : 3));
    } else if (s.type === 'face') {
      total += 0.4;
    } else if (s.type === 'text') {
      total += Math.max(0.5, Math.min(20, Number.isFinite(s.waitSec) ? s.waitSec : 2));
    } else if (s.type === 'wait') {
      total += Math.max(0.1, Math.min(20, Number.isFinite(s.durationSec) ? s.durationSec : 0.5));
    }
  }
  return Math.round(total * 10) / 10;
}

// Helper for concise symmetric dance choreography (open-loop safe: forward/backward/arc <= 0.6s & speed <= 55)
function mv(id: string, direction: MoveDirection, speed: number, durationSec: number): SequenceStep {
  return { id, type: 'move', direction, speed, durationSec };
}
function fc(id: string, faceId: string, brightness = 4): SequenceStep {
  return { id, type: 'face', faceId, brightness };
}
function wt(id: string, durationSec: number): SequenceStep {
  return { id, type: 'wait', durationSec };
}
function sp(id: string, text: string, voice: string, waitSec: number): SequenceStep {
  return { id, type: 'speak', text, voice, waitSec };
}
function tx(id: string, message: string, waitSec = 2.4, brightness = 4): SequenceStep {
  return { id, type: 'text', message, brightness, waitSec };
}

export const BUILTIN_PROGRAMS: Record<string, BuiltinProgram> = {
  // 1. Happy Twist Dance (~33s, happy_bounce)
  happy_dance: {
    id: 'happy_dance',
    icon: '💃',
    name: '开心扭扭狂欢舞',
    bgmId: 'happy_bounce',
    desc: '节拍扭腰 + 对称滑步 + 正反大转圈',
    steps: [
      fc('hd01', 'music'),
      sp('hd02', '音乐响起来，跳舞啦！', 'longhua_v2', 3.0),
      fc('hd03', 'happy'),
      // Warmup left-right twists (x2)
      mv('hd04', 'left', 55, 0.45),
      mv('hd05', 'right', 55, 0.45),
      mv('hd06', 'left', 55, 0.45),
      mv('hd07', 'right', 55, 0.45),
      wt('hd08', 0.3),
      // Symmetric forward-back bounce (x2)
      fc('hd09', 'heart'),
      mv('hd10', 'forward', 48, 0.5),
      wt('hd11', 0.25),
      mv('hd12', 'backward', 48, 0.5),
      wt('hd13', 0.25),
      mv('hd14', 'forward', 48, 0.5),
      wt('hd15', 0.25),
      mv('hd16', 'backward', 48, 0.5),
      wt('hd17', 0.3),
      // Big spin left + right
      fc('hd18', 'star'),
      mv('hd19', 'left', 58, 1.5),
      wt('hd20', 0.35),
      mv('hd21', 'right', 58, 1.5),
      wt('hd22', 0.35),
      // Banner + double-time wiggle finale
      tx('hd23', 'DANCE!', 2.5),
      fc('hd24', 'wink'),
      mv('hd25', 'left', 55, 0.35),
      mv('hd26', 'right', 55, 0.35),
      mv('hd27', 'left', 55, 0.35),
      mv('hd28', 'right', 55, 0.35),
      mv('hd29', 'left', 55, 0.35),
      mv('hd30', 'right', 55, 0.35),
      wt('hd31', 0.3),
      // Symmetric step + spin + bow
      fc('hd32', 'heart'),
      mv('hd33', 'forward', 45, 0.45),
      mv('hd34', 'backward', 45, 0.45),
      mv('hd35', 'left', 58, 1.2),
      wt('hd36', 0.3),
      mv('hd37', 'right', 58, 1.2),
      wt('hd38', 0.3),
      mv('hd39', 'left', 55, 0.4),
      mv('hd40', 'right', 55, 0.4),
      mv('hd41', 'left', 55, 0.4),
      mv('hd42', 'right', 55, 0.4),
      wt('hd43', 0.3),
      mv('hd44', 'left', 58, 1.4),
      wt('hd45', 0.35),
      mv('hd46', 'right', 58, 1.4),
      wt('hd47', 0.3),
      fc('hd48', 'star'),
      sp('hd49', '跳完啦，给我鼓掌吧！', 'longhua_v2', 3.0),
    ],
  },

  // 2. Super Disco Party (~36s, disco_party)
  disco_party: {
    id: 'disco_party',
    icon: '🪩',
    name: '超级迪斯科派对',
    bgmId: 'disco_party',
    desc: '弧线摇摆 + 360°炫转 + 太空点步',
    steps: [
      fc('dp01', 'cool'),
      sp('dp02', '迪斯科时间到！', 'longcheng_v2', 2.6),
      tx('dp03', 'DISCO', 2.4),
      fc('dp04', 'music'),
      // Symmetric arc sway + return
      mv('dp05', 'arc_left', 52, 0.55),
      wt('dp06', 0.25),
      mv('dp07', 'arc_right', 52, 0.55),
      wt('dp08', 0.25),
      mv('dp09', 'backward', 48, 0.5),
      wt('dp10', 0.25),
      mv('dp11', 'backward', 48, 0.5),
      wt('dp12', 0.35),
      // 360 spin showoff
      fc('dp13', 'wow'),
      mv('dp14', 'left', 60, 1.6),
      wt('dp15', 0.35),
      mv('dp16', 'right', 60, 1.6),
      wt('dp17', 0.35),
      // Moon-step bounce (x3)
      fc('dp18', 'cool'),
      mv('dp19', 'forward', 50, 0.45),
      mv('dp20', 'backward', 50, 0.45),
      mv('dp21', 'left', 55, 0.4),
      mv('dp22', 'right', 55, 0.4),
      wt('dp23', 0.3),
      mv('dp24', 'forward', 50, 0.45),
      mv('dp25', 'backward', 50, 0.45),
      mv('dp26', 'right', 55, 0.4),
      mv('dp27', 'left', 55, 0.4),
      wt('dp28', 0.35),
      // Disco fever twist + second arc figure
      fc('dp29', 'star'),
      mv('dp30', 'arc_right', 52, 0.55),
      wt('dp31', 0.25),
      mv('dp32', 'arc_left', 52, 0.55),
      wt('dp33', 0.25),
      mv('dp34', 'backward', 48, 0.5),
      wt('dp35', 0.25),
      mv('dp36', 'backward', 48, 0.5),
      wt('dp37', 0.35),
      // Grand disco spin finale
      fc('dp38', 'happy'),
      mv('dp39', 'left', 60, 1.8),
      wt('dp40', 0.35),
      mv('dp41', 'right', 60, 1.8),
      wt('dp42', 0.35),
      mv('dp43', 'left', 55, 0.4),
      mv('dp44', 'right', 55, 0.4),
      mv('dp45', 'left', 55, 0.4),
      mv('dp46', 'right', 55, 0.4),
      wt('dp47', 0.3),
      mv('dp48', 'left', 60, 1.6),
      wt('dp49', 0.35),
      mv('dp50', 'right', 60, 1.6),
      wt('dp51', 0.3),
      fc('dp52', 'cool'),
      sp('dp53', '哇，派对太酷啦！', 'longcheng_v2', 2.8),
    ],
  },

  // 3. Cyber Robot Popping (~35s, cyber_robot)
  robot_popping: {
    id: 'robot_popping',
    icon: '🤖',
    name: '赛博机械霹雳舞',
    bgmId: 'cyber_robot',
    desc: '卡点顿挫机械步 + 双圈高速陀螺',
    steps: [
      fc('rp01', 'cool'),
      sp('rp02', '机械舞启动！', 'longqiang_v2', 2.5),
      tx('rp03', 'ROBOT', 2.4),
      // Robotic staccato hits (short 0.25s snaps + 0.25s freezes)
      fc('rp04', 'wink'),
      mv('rp05', 'left', 58, 0.25),
      wt('rp06', 0.25),
      mv('rp07', 'left', 58, 0.25),
      wt('rp08', 0.25),
      mv('rp09', 'right', 58, 0.25),
      wt('rp10', 0.25),
      mv('rp11', 'right', 58, 0.25),
      wt('rp12', 0.35),
      // Staccato forward/back lock-step
      fc('rp13', 'music'),
      mv('rp14', 'forward', 52, 0.3),
      wt('rp15', 0.25),
      mv('rp16', 'forward', 52, 0.3),
      wt('rp17', 0.3),
      mv('rp18', 'backward', 52, 0.3),
      wt('rp19', 0.25),
      mv('rp20', 'backward', 52, 0.3),
      wt('rp21', 0.35),
      // Double-spin breakdance burst
      fc('rp22', 'star'),
      mv('rp23', 'left', 62, 1.8),
      wt('rp24', 0.4),
      mv('rp25', 'right', 62, 1.8),
      wt('rp26', 0.4),
      // Second mechanical sequence
      fc('rp27', 'wow'),
      mv('rp28', 'right', 58, 0.25),
      wt('rp29', 0.25),
      mv('rp30', 'left', 58, 0.25),
      wt('rp31', 0.25),
      mv('rp32', 'forward', 52, 0.35),
      wt('rp33', 0.25),
      mv('rp34', 'backward', 52, 0.35),
      wt('rp35', 0.35),
      // High-energy freeze-spin-freeze
      fc('rp36', 'cool'),
      mv('rp37', 'left', 62, 1.4),
      wt('rp38', 0.35),
      mv('rp39', 'right', 62, 1.4),
      wt('rp40', 0.35),
      mv('rp41', 'left', 58, 0.3),
      wt('rp42', 0.25),
      mv('rp43', 'right', 58, 0.3),
      wt('rp44', 0.25),
      mv('rp45', 'left', 58, 0.3),
      wt('rp46', 0.25),
      mv('rp47', 'right', 58, 0.3),
      wt('rp48', 0.35),
      mv('rp49', 'left', 62, 1.6),
      wt('rp50', 0.4),
      mv('rp51', 'right', 62, 1.6),
      wt('rp52', 0.35),
      tx('rp53', 'COOL!', 2.2),
      fc('rp54', 'wink'),
      sp('rp55', '任务完成，酷不酷！', 'longqiang_v2', 2.8),
    ],
  },

  // 4. Romantic Music-Box Waltz (~34s, waltz_spin)
  waltz_spin: {
    id: 'waltz_spin',
    icon: '🎠',
    name: '浪漫旋转华尔兹',
    bgmId: 'waltz_spin',
    desc: '轻柔慢弧摇曳 + 优雅圆舞转圈',
    steps: [
      fc('wz01', 'heart'),
      sp('wz02', '请欣赏华尔兹！', 'longxiaoxia_v2', 2.8),
      fc('wz03', 'smile'),
      // Gentle bow step forward & back
      mv('wz04', 'forward', 40, 0.5),
      wt('wz05', 0.35),
      mv('wz06', 'backward', 40, 0.5),
      wt('wz07', 0.4),
      // Graceful slow waltz rotation left
      fc('wz08', 'music'),
      mv('wz09', 'left', 46, 2.0),
      wt('wz10', 0.4),
      // Soft arc sway + back
      mv('wz11', 'arc_left', 46, 0.55),
      wt('wz12', 0.3),
      mv('wz13', 'arc_right', 46, 0.55),
      wt('wz14', 0.3),
      mv('wz15', 'backward', 42, 0.55),
      wt('wz16', 0.3),
      mv('wz17', 'backward', 42, 0.55),
      wt('wz18', 0.4),
      // Graceful slow waltz rotation right
      fc('wz19', 'star'),
      mv('wz20', 'right', 46, 2.0),
      wt('wz21', 0.4),
      tx('wz22', 'WALTZ', 2.5),
      // Gentle swaying dance
      fc('wz23', 'heart'),
      mv('wz24', 'left', 44, 0.65),
      wt('wz25', 0.3),
      mv('wz26', 'right', 44, 0.65),
      wt('wz27', 0.3),
      mv('wz28', 'left', 44, 0.65),
      wt('wz29', 0.3),
      mv('wz30', 'right', 44, 0.65),
      wt('wz31', 0.4),
      // Second slow twin waltz circle
      fc('wz32', 'music'),
      mv('wz33', 'left', 46, 2.2),
      wt('wz34', 0.45),
      mv('wz35', 'right', 46, 2.2),
      wt('wz36', 0.4),
      // Curtain bow
      fc('wz37', 'heart'),
      mv('wz38', 'forward', 40, 0.45),
      wt('wz39', 0.35),
      mv('wz40', 'backward', 40, 0.45),
      wt('wz41', 0.35),
      sp('wz42', '谢谢大家的掌声！', 'longxiaoxia_v2', 2.8),
    ],
  },

  // 5. Little Parade March (~33s, march_parade)
  march_parade: {
    id: 'march_parade',
    icon: '🎺',
    name: '小小方阵巡游秀',
    bgmId: 'march_parade',
    desc: '闭合迷你方阵 + 敬礼摇头 + 凯旋旋转',
    steps: [
      fc('mp01', 'arrow'),
      sp('mp02', '立正，巡游出发！', 'longjielidou_v2', 2.8),
      // Mini closed square loop (4 sides, short 0.55s steps <= 0.6s)
      mv('mp03', 'forward', 48, 0.55),
      wt('mp04', 0.3),
      mv('mp05', 'right', 52, 0.65),
      wt('mp06', 0.3),
      mv('mp07', 'forward', 48, 0.55),
      wt('mp08', 0.3),
      mv('mp09', 'right', 52, 0.65),
      wt('mp10', 0.3),
      mv('mp11', 'forward', 48, 0.55),
      wt('mp12', 0.3),
      mv('mp13', 'right', 52, 0.65),
      wt('mp14', 0.3),
      mv('mp15', 'forward', 48, 0.55),
      wt('mp16', 0.3),
      mv('mp17', 'right', 52, 0.65),
      wt('mp18', 0.4),
      // Salute look left/right
      fc('mp19', 'smile'),
      mv('mp20', 'left', 48, 0.45),
      wt('mp21', 0.3),
      mv('mp22', 'right', 48, 0.9),
      wt('mp23', 0.3),
      mv('mp24', 'left', 48, 0.45),
      wt('mp25', 0.35),
      tx('mp26', 'GO GO!', 2.5),
      // Reverse mini square loop (left turns)
      fc('mp27', 'arrow'),
      mv('mp28', 'forward', 48, 0.55),
      wt('mp29', 0.3),
      mv('mp30', 'left', 52, 0.65),
      wt('mp31', 0.3),
      mv('mp32', 'forward', 48, 0.55),
      wt('mp33', 0.3),
      mv('mp34', 'left', 52, 0.65),
      wt('mp35', 0.3),
      mv('mp36', 'forward', 48, 0.55),
      wt('mp37', 0.3),
      mv('mp38', 'left', 52, 0.65),
      wt('mp39', 0.3),
      mv('mp40', 'forward', 48, 0.55),
      wt('mp41', 0.3),
      mv('mp42', 'left', 52, 0.65),
      wt('mp43', 0.4),
      // Victory spin & salute
      fc('mp44', 'star'),
      mv('mp45', 'left', 56, 1.5),
      wt('mp46', 0.35),
      mv('mp47', 'right', 56, 1.5),
      wt('mp48', 0.35),
      fc('mp49', 'happy'),
      sp('mp50', '巡游圆满结束！', 'longjielidou_v2', 2.8),
    ],
  },

  // 6. Classic Hello Greeting (~12s, none)
  greet_hello: {
    id: 'greet_hello',
    icon: '🌟',
    name: '帮帮号打招呼',
    bgmId: 'none',
    desc: '微笑问好 + 左右摇摆打招呼',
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
};

export const BUILTIN_PROGRAM_LIST: readonly BuiltinProgram[] = [
  BUILTIN_PROGRAMS.happy_dance,
  BUILTIN_PROGRAMS.disco_party,
  BUILTIN_PROGRAMS.robot_popping,
  BUILTIN_PROGRAMS.waltz_spin,
  BUILTIN_PROGRAMS.march_parade,
  BUILTIN_PROGRAMS.greet_hello,
];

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
    case 'arc_left':
      return { left: Math.round(s * 0.35), right: s };
    case 'arc_right':
      return { left: s, right: Math.round(s * 0.35) };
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

export interface SequenceRunHooks {
  onStepChange?: (index: number | null) => void;
  onSpeakStateChange?: (speaking: boolean) => void;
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
    onStepChangeOrHooks?: ((index: number | null) => void) | SequenceRunHooks
  ): Promise<SequenceRunResult> {
    if (this.activeRun) {
      throw new Error('编排正在运行中');
    }
    const hooks: SequenceRunHooks =
      typeof onStepChangeOrHooks === 'function'
        ? { onStepChange: onStepChangeOrHooks }
        : (onStepChangeOrHooks ?? {});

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
        hooks.onStepChange?.(i);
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
          hooks.onSpeakStateChange?.(true);
          try {
            const segments = splitTextIntoTtsSegments(step.text, { voice: step.voice });
            const totalTargetWaitMs = Math.max(500, Math.min(600_000, step.waitSec * 1000));
            if (segments.length <= 1) {
              await target.speak(segments[0] ?? step.text, step.voice);
              await abortableSleep(totalTargetWaitMs, signal);
            } else {
              let elapsedWaitMs = 0;
              for (let si = 0; si < segments.length; si++) {
                if (signal.aborted) break;
                await target.speak(segments[si], step.voice);
                if (signal.aborted) break;
                const estMs = estimateSegmentSpeakMs(segments[si]);
                const segWaitMs =
                  si < segments.length - 1
                    ? estMs
                    : Math.max(500, Math.max(estMs, totalTargetWaitMs - elapsedWaitMs));
                elapsedWaitMs += segWaitMs;
                await abortableSleep(segWaitMs, signal);
              }
            }
          } finally {
            hooks.onSpeakStateChange?.(false);
          }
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
      const isCurrentOrIdle = this.activeRun === null || this.activeRun === runState;
      if (this.activeRun === runState) {
        this.activeRun = null;
      }
      if (isCurrentOrIdle) {
        hooks.onStepChange?.(null);
      }
    }
  }
}
