import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadAiRoleId,
  loadMatrixGrid,
  loadMotorCalibration,
  loadSavedPrograms,
  loadSequenceMeta,
  loadSequenceSteps,
  makeUniqueCopyName,
  MAX_SAVED_PROGRAMS,
  MAX_SEQUENCE_STEPS,
  saveAiRoleId,
  saveSavedPrograms,
  saveSequenceMeta,
  saveSequenceSteps,
  type SavedProgram,
} from '../src/storage/prefs';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
  };
}

describe('storage/prefs resilience', () => {
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = createMemoryStorage();
  });

  afterEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = origStorage;
  });

  it('persists empty [] sequence list without resurrecting default program, and filters malformed/NaN steps', () => {
    // Missing key falls back to default greet_hello program
    expect(loadSequenceSteps().length).toBeGreaterThan(0);

    // User clearing all steps persists legitimate empty array []
    saveSequenceSteps([]);
    expect(loadSequenceSteps()).toEqual([]);

    // Corrupted JSON falls back cleanly without throwing
    localStorage.setItem('r1_seq_steps_v1', '{broken-json');
    expect(loadSequenceSteps().length).toBeGreaterThan(0);
    localStorage.setItem('r1_motor_cal_v1', '{broken');
    expect(loadMotorCalibration()).toEqual({
      invertLeft: false,
      invertRight: false,
      swapLR: false,
    });
    localStorage.setItem('r1_matrix_grid_v1', '[1,2,3]');
    expect(loadMatrixGrid().length).toBe(8);

    // Invalid step entries (e.g., missing fields, invalid voice/face, >2000-char TTS, or null brightness) are filtered out safely;
    // long TTS speak steps within 2000 chars (>180B) are now preserved!
    const longSpeak = '这是一段超过两百字节的编排长台词，用来验证小帮机器人长语音分段连播支持。'.repeat(3);
    localStorage.setItem(
      'r1_seq_steps_v1',
      JSON.stringify([
        { id: 'ok1', type: 'wait', durationSec: 1.5 },
        { id: 'ok2', type: 'move', direction: 'arc_left', speed: 150, durationSec: 99 },
        { id: 'ok3', type: 'speak', text: longSpeak, voice: 'longqiang_v2', waitSec: 45 },
        { id: 'bad1', type: 'text', message: 'HI', brightness: null, waitSec: 2 },
        { id: 'bad2', type: 'move', direction: 'warp', speed: 50, durationSec: 1 },
        { id: 'bad3', type: 'speak', text: '   ', voice: 'longqiang_v2', waitSec: 3 },
        { id: 'bad4', type: 'speak', text: '你好', voice: 'unknown_voice', waitSec: 3 },
        { id: 'bad5', type: 'speak', text: '你'.repeat(2001), voice: 'longqiang_v2', waitSec: 3 },
        { id: 'bad6', type: 'face', faceId: 'nonexistent', brightness: 3 },
      ])
    );
    expect(loadSequenceSteps()).toEqual([
      { id: 'ok1', type: 'wait', durationSec: 1.5 },
      { id: 'ok2', type: 'move', direction: 'arc_left', speed: 100, durationSec: 10 },
      { id: 'ok3', type: 'speak', text: longSpeak, voice: 'longqiang_v2', waitSec: 45 },
    ]);
  });

  it('persists saved programs with strict caps/sanitization, unique copy names, meta/AI role, and surfaces quota failure', () => {
    const manySteps = Array.from({ length: MAX_SEQUENCE_STEPS + 10 }, (_, i) => ({
      id: `s${i}`,
      type: 'wait' as const,
      durationSec: 0.5,
    }));
    const programs: SavedProgram[] = Array.from({ length: MAX_SAVED_PROGRAMS + 5 }, (_, i) => ({
      id: `p${i}`,
      name: `舞曲\u0007 ${i}`,
      bgmId: i % 2 === 0 ? 'disco_party' : ('invalid_bgm' as unknown as 'none'),
      steps: i === 0 ? manySteps : [{ id: 'w1', type: 'wait', durationSec: 1 }],
      updatedAt: 1000 + i,
    }));

    expect(saveSavedPrograms(programs)).toBe(true);
    const loaded = loadSavedPrograms();
    expect(loaded.length).toBe(MAX_SAVED_PROGRAMS);
    expect(loaded[0].name).toBe('舞曲 0'); // control char stripped
    expect(loaded[0].steps.length).toBe(MAX_SEQUENCE_STEPS);
    expect(loaded[0].bgmId).toBe('disco_party');
    expect(loaded[1].bgmId).toBe('none'); // invalid bgm sanitized

    expect(makeUniqueCopyName('快乐舞', ['快乐舞', '快乐舞(2)'])).toBe('快乐舞(3)');

    // Draft meta & AI role persistence (default AI role is 1 when empty)
    expect(loadAiRoleId()).toBe(1);
    expect(saveSequenceMeta({ name: '周末狂欢', bgmId: 'cyber_robot' })).toBe(true);
    expect(loadSequenceMeta()).toEqual({ name: '周末狂欢', bgmId: 'cyber_robot' });
    expect(saveAiRoleId(3)).toBe(true);
    expect(loadAiRoleId()).toBe(3);
    expect(saveAiRoleId(99)).toBe(true);
    expect(loadAiRoleId()).toBe(15);

    // Storage QuotaExceededError returns false instead of silently succeeding
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
      clear: () => {},
    };
    expect(saveSavedPrograms(loaded)).toBe(false);
  });
});
