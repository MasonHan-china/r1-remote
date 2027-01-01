import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSpeakPayload,
  MAX_LONG_TTS_CHARS,
  SAFE_TTS_SEGMENT_BYTES,
  utf8ByteLength,
} from '../src/protocol/blufi';
import {
  countCodePoints,
  estimateSegmentSpeakMs,
  estimateTotalLongSpeakSec,
  LongTtsPlayer,
  type LongTtsProgress,
  splitTextIntoTtsSegments,
} from '../src/tts/longTts';

describe('Long TTS segmentation & epoch-guarded scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps short text as 1 segment and splits long stories by strong punctuation, clauses, spaces, and Unicode code points', () => {
    expect(splitTextIntoTtsSegments('   ')).toEqual([]);
    expect(splitTextIntoTtsSegments('你好呀！')).toEqual(['你好呀！']);

    // Multi-sentence story (~420B): splits cleanly on 。！？ and greedily packs <= 240B per segment
    const story =
      '从前有一只聪明的小机器人，名叫帮帮号。它最喜欢和小朋友们一起探索科学世界！' +
      '有一天早晨，阳光照进窗台，帮帮号打开了点阵屏上的大笑脸。' +
      '它说：“今天我们去院子里观察蚂蚁搬家吧！”小朋友开心地鼓起掌来。' +
      '他们沿着花坛慢慢走，看到一队小蚂蚁排着整齐的队伍搬运面包屑；每一只都特别努力。' +
      '帮帮号认真记录下路线，还给小朋友讲了许多关于昆虫协作的小知识！';

    const segs = splitTextIntoTtsSegments(story, { voice: 'longjielidou_v2' });
    expect(segs.length).toBeGreaterThanOrEqual(2);
    for (const seg of segs) {
      expect(seg.length).toBeGreaterThan(0);
      expect(utf8ByteLength(seg)).toBeLessThanOrEqual(SAFE_TTS_SEGMENT_BYTES);
      // Every segment must encode cleanly into a valid 0x43 payload <= 257B
      const payload = encodeSpeakPayload(seg, 'longjielidou_v2');
      expect(payload.length).toBeLessThanOrEqual(2 + 15 + SAFE_TTS_SEGMENT_BYTES);
    }
    // Should prefer breaking after strong punctuation (。！？；) rather than mid-word
    expect(/[。！？；”」』]$/.test(segs[0])).toBe(true);

    // Oversized single sentence with commas -> breaks cleanly at Chinese commas
    const longSentence = Array.from({ length: 14 }, (_, i) => `第${i + 1}个小分句很有趣`).join('，');
    const clauseSegs = splitTextIntoTtsSegments(longSentence);
    expect(clauseSegs.length).toBeGreaterThanOrEqual(2);
    for (const s of clauseSegs) {
      expect(utf8ByteLength(s)).toBeLessThanOrEqual(SAFE_TTS_SEGMENT_BYTES);
    }
    expect(clauseSegs[0].endsWith('，')).toBe(true);

    // Decimal numbers like 3.14 stay intact within short text
    expect(splitTextIntoTtsSegments('圆周率约等于3.14，非常好记。')).toEqual([
      '圆周率约等于3.14，非常好记。',
    ]);

    // English sentences preserve spacing after ASCII punctuation when merged
    const enStory =
      'Hello world. How are you today? ' +
      'This is a long English paragraph, with commas, colons: and multiple sentences! '.repeat(4);
    const enStorySegs = splitTextIntoTtsSegments(enStory);
    expect(enStorySegs.length).toBeGreaterThanOrEqual(2);
    expect(enStorySegs[0]).toContain('Hello world. How are you today?');
    expect(enStorySegs[0]).not.toContain('world.How');

    // English words split on whitespace boundaries
    const english = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ');
    const enSegs = splitTextIntoTtsSegments(english);
    expect(enSegs.length).toBeGreaterThanOrEqual(2);
    for (const s of enSegs) {
      expect(utf8ByteLength(s)).toBeLessThanOrEqual(SAFE_TTS_SEGMENT_BYTES);
    }

    // 4-byte emoji run-on (100 rockets = 400B) splits strictly on code-point boundary (60 + 40), zero lone surrogates!
    const rockets = '🚀'.repeat(100);
    expect(countCodePoints(rockets)).toBe(100);
    const rocketSegs = splitTextIntoTtsSegments(rockets);
    expect(rocketSegs).toEqual(['🚀'.repeat(60), '🚀'.repeat(40)]);
    for (const s of rocketSegs) {
      expect(utf8ByteLength(s)).toBeLessThanOrEqual(SAFE_TTS_SEGMENT_BYTES);
      expect(/[\uD800-\uDFFF]/.test(s.replace(/\p{Emoji}/gu, ''))).toBe(false);
    }

    // Duration estimator sanity
    expect(estimateSegmentSpeakMs('你好呀！')).toBeGreaterThanOrEqual(3000);
    const est = estimateTotalLongSpeakSec(story);
    expect(est.segments.length).toBe(segs.length);
    expect(est.totalSec).toBeGreaterThan(15);
  });

  it('plays segments sequentially with progress updates, stops cleanly with zero ghost timers, and guards re-entrancy via epoch', async () => {
    const sent: string[] = [];
    const progressLog: Array<{ active: boolean; cur: number; total: number }> = [];
    const player = new LongTtsPlayer({
      maxSegmentBytes: 30, // small limit for fast deterministic multi-segment test
      estimateDurationMs: () => 1000,
    });
    player.onProgress((p: LongTtsProgress) => {
      progressLog.push({ active: p.active, cur: p.currentIndex, total: p.total });
    });

    // 1. Complete 3-segment playback
    const p1 = player.play('第一句内容。第二句内容。第三句内容。', 'longqiang_v2', async (seg) => {
      sent.push(seg);
    });
    await vi.advanceTimersByTimeAsync(3100);
    expect(await p1).toBe('completed');
    expect(sent).toEqual(['第一句内容。', '第二句内容。', '第三句内容。']);
    expect(progressLog).toEqual([
      { active: true, cur: 1, total: 3 },
      { active: true, cur: 2, total: 3 },
      { active: true, cur: 3, total: 3 },
      { active: false, cur: 0, total: 0 },
    ]);
    expect(player.isPlaying).toBe(false);

    // 2. Manual stop after segment 1 -> cancels segment 2 & 3 forever (zero ghost continuation)
    sent.length = 0;
    const p2 = player.play('第一句内容。第二句内容。第三句内容。', 'longqiang_v2', async (seg) => {
      sent.push(seg);
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toEqual(['第一句内容。']);
    expect(player.isPlaying).toBe(true);
    expect(player.stop()).toBe(true);
    expect(player.isPlaying).toBe(false);
    expect(await p2).toBe('aborted');
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toEqual(['第一句内容。']);

    // 3. Re-entrant play() while old sender is still pending -> old run aborts silently, only new run continues!
    sent.length = 0;
    let releaseOldSend!: () => void;
    let callNum = 0;
    const oldRun = player.play('旧的第一句内容。旧的第二句内容。', 'longqiang_v2', async (seg) => {
      callNum++;
      sent.push(seg);
      if (callNum === 1) {
        await new Promise<void>((res) => {
          releaseOldSend = res;
        });
      }
    });
    const newRun = player.play('新的第一句内容。新的第二句内容。', 'longxiaoxia_v2', async (seg) => {
      sent.push(seg);
    });
    // Old sender resolves AFTER newRun started -> MUST NOT emit '旧的第二句内容。'!
    releaseOldSend();
    await vi.advanceTimersByTimeAsync(2500);
    expect(await oldRun).toBe('aborted');
    expect(await newRun).toBe('completed');
    expect(sent).toEqual(['旧的第一句内容。', '新的第一句内容。', '新的第二句内容。']);

    // 4. Stopping during in-flight first segment send MUST NOT fire onSegmentSent (no stale start toast overwriting stop toast!)
    const sentEvents: Array<{ index: number; total: number }> = [];
    let releaseSeg1!: () => void;
    let capturedSignal: AbortSignal | null = null;
    const stopRaceRun = player.play(
      '第一句内容。第二句内容。',
      'longqiang_v2',
      async (_seg, _voice, meta) => {
        capturedSignal = meta.signal;
        await new Promise<void>((res) => {
          releaseSeg1 = res;
        });
      },
      {
        onSegmentSent: ({ index, total }) => {
          sentEvents.push({ index, total });
        },
      }
    );
    expect(player.stop()).toBe(true);
    expect(capturedSignal!.aborted).toBe(true);
    releaseSeg1();
    expect(await stopRaceRun).toBe('aborted');
    expect(sentEvents).toEqual([]);

    // 5. Rejects empty and > MAX_LONG_TTS_CHARS input, and resets active state on sender error
    await expect(player.play('   ', 'longqiang_v2', async () => {})).rejects.toThrow('不能为空');
    await expect(
      player.play('字'.repeat(MAX_LONG_TTS_CHARS + 1), 'longqiang_v2', async () => {})
    ).rejects.toThrow(RangeError);
    await expect(
      player.play('第一句内容。第二句内容。', 'longqiang_v2', async () => {
        throw new Error('BLE write failed');
      })
    ).rejects.toThrow('BLE write failed');
    expect(player.isPlaying).toBe(false);
  });
});
