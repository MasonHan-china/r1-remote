import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadMatrixGrid,
  loadMotorCalibration,
  loadSequenceSteps,
  saveSequenceSteps,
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

    // Invalid step entries (e.g., missing fields or null brightness/waitSec) are filtered out safely
    localStorage.setItem(
      'r1_seq_steps_v1',
      JSON.stringify([
        { id: 'ok1', type: 'wait', durationSec: 1.5 },
        { id: 'bad1', type: 'text', message: 'HI', brightness: null, waitSec: 2 },
        { id: 'bad2', type: 'move', direction: 'warp', speed: 50, durationSec: 1 },
      ])
    );
    expect(loadSequenceSteps()).toEqual([{ id: 'ok1', type: 'wait', durationSec: 1.5 }]);
  });
});
