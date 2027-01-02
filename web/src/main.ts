import './styles.css';
import {
  AiVoiceChatController,
  type AiChatSnapshot,
  type AiHardwareBridge,
} from './ai/chatController';
import { testAiConnection } from './ai/client';
import {
  AI_PERSONAS,
  AI_PROVIDER_PRESETS,
  canUseVoiceAsr,
  clearAiByokConfig,
  createDefaultAiConfig,
  getAiPersona,
  getProviderPreset,
  isAiConfigReady,
  loadAiByokConfig,
  loadAiPersonaId,
  redactSecret,
  saveAiByokConfig,
  saveAiPersonaId,
  validateAiBaseUrl,
  type AiByokConfig,
  type AiProviderId,
} from './ai/config';
import { MAX_RECORD_DURATION_MS, VoiceRecorder } from './ai/micRecorder';
import {
  DanceMusicPlayer,
  MUSIC_TRACKS,
  type MusicTrackId,
} from './audio/danceMusic';
import { R1Controller } from './controller/r1Controller';
import {
  asciiToGrid,
  type BlufiCommandAck,
  cloneGrid,
  createEmptyGrid,
  estimateSpeakDurationSec,
  MATRIX_COLS,
  MATRIX_ROWS,
  MAX_LONG_TTS_CHARS,
  MAX_PAYLOAD_BYTES,
  PRESET_FACES,
  SAFE_TTS_SEGMENT_BYTES,
  utf8ByteLength,
  VOICES,
} from './protocol/blufi';
import {
  BUILTIN_PROGRAM_LIST,
  BUILTIN_PROGRAMS,
  directionToMotor,
  estimateSequenceDurationSec,
  SequenceRunner,
  type MoveDirection,
  type SequenceStep,
} from './sequencer/runner';
import {
  DEFAULT_PHRASES,
  loadAiRoleId,
  loadCustomPhrases,
  loadMatrixCalibration,
  loadMatrixGrid,
  loadMotorCalibration,
  loadNativeAutoConnect,
  loadReleaseBleOnBackground,
  loadSavedPrograms,
  loadSequenceMeta,
  loadSequenceSteps,
  loadSpeed,
  loadVoice,
  makeUniqueCopyName,
  MAX_PROGRAM_NAME_LEN,
  MAX_SAVED_PROGRAMS,
  MAX_SEQUENCE_STEPS,
  sanitizeProgramName,
  sanitizeSteps,
  saveAiRoleId,
  saveCustomPhrases,
  saveMatrixCalibration,
  saveMatrixGrid,
  saveMotorCalibration,
  saveNativeAutoConnect,
  saveReleaseBleOnBackground,
  saveSavedPrograms,
  saveSequenceMeta,
  saveSequenceSteps,
  saveSpeed,
  saveVoice,
  type SavedProgram,
} from './storage/prefs';
import {
  BridgeTransport,
  resolveBridgeToken,
  stripBridgeTokenFromUrl,
} from './transport/bridgeClient';
import { detectAppMode } from './transport/modeDetect';
import { NativeBleTransport } from './transport/nativeBle';
import type { AppMode, R1Transport } from './transport/types';
import { WebBluetoothTransport } from './transport/webBluetooth';
import {
  countCodePoints,
  estimateTotalLongSpeakSec,
  LongTtsPlayer,
  type LongTtsProgress,
  splitTextIntoTtsSegments,
} from './tts/longTts';
import { mountVirtualJoystick, type JoystickHandle } from './ui/joystick';

type TabKey = 'drive' | 'voice' | 'matrix' | 'seq';
type DriveStyle = 'joystick' | 'dpad';
type AddStepKind = 'move' | 'speak' | 'face' | 'text' | 'wait';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeStepId(): string {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

async function bootstrap() {
  const appEl = document.getElementById('app')!;
  const mode: AppMode = await detectAppMode();

  if (mode === 'bridge') {
    // Extract token to sessionStorage and wipe ?token= from address bar immediately
    resolveBridgeToken();
    stripBridgeTokenFromUrl();
    // Unregister any leftover SW on bridge origin so /api and /ws stay untouched
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .catch(() => {});
    }
  } else if (mode === 'web-bluetooth' && 'serviceWorker' in navigator && window.isSecureContext) {
    // Register Service Worker ONLY on pure web PWA mode (NEVER inside Capacitor native APK!)
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  const bridgeTransport = mode === 'bridge' ? new BridgeTransport() : null;
  const nativeTransport = mode === 'capacitor-ble' ? new NativeBleTransport() : null;
  const transport: R1Transport =
    nativeTransport ?? bridgeTransport ?? new WebBluetoothTransport();

  const controller = new R1Controller(transport, {
    motorCalibration: loadMotorCalibration(),
    matrixCalibration: loadMatrixCalibration(),
  });
  const runner = new SequenceRunner();
  const danceMusic = new DanceMusicPlayer();
  const longTts = new LongTtsPlayer();
  const aiChat = new AiVoiceChatController();
  const voiceRecorder = new VoiceRecorder();

  // App UI State
  let activePhoneTab: TabKey = 'drive';
  let activeTabletRightTab: Exclude<TabKey, 'drive'> = 'voice';
  let driveStyle: DriveStyle = 'joystick';
  let maxSpeed = loadSpeed();
  let selectedVoice = loadVoice();
  let customPhrases = loadCustomPhrases();
  let matrixBrightness = 3; // Aligns with PRD §3.3 and blufi.ts default
  let matrixGrid = loadMatrixGrid();
  let seqSteps: SequenceStep[] = loadSequenceSteps();
  const initialSeqMeta = loadSequenceMeta();
  let seqName = initialSeqMeta.name;
  let seqBgmId: MusicTrackId = initialSeqMeta.bgmId;
  let savedPrograms: SavedProgram[] = loadSavedPrograms();
  let pendingOverwriteName: string | null = null;
  let activeSeqIndex: number | null = null;
  let seqRunGen = 0;
  let seqSpeaking = false;
  let addStepType: AddStepKind | null = null;
  let aiConfig: AiByokConfig = loadAiByokConfig();
  let aiPersonaId: string = loadAiPersonaId();
  aiChat.setPersona(aiPersonaId);
  let recordElapsedMs = 0;
  let holdTalkPointerId: number | null = null;
  let holdTalkGen = 0;
  let aiCfgTestAbort: AbortController | null = null;
  let lastNativeAckText = '未收到 FF02 回包';
  let lastNativeAckClass = '';
  let aiRoleId = loadAiRoleId();
  let aiUnlockedThisConn = false;
  let aiTurnCount = 0;
  let aiBusy = false;
  let aiFlowEpoch = 0;
  let logs: string[] = [];
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let joystickHandle: JoystickHandle | null = null;
  let resetDpadFn: (() => void) | null = null;
  let pulseBusy = false;
  let nativeAutoConnect = loadNativeAutoConnect();
  let releaseBleOnBg = loadReleaseBleOnBackground();
  let bgReleasePending = false;

  function showToast(msg: string, isError = false) {
    let el = document.querySelector<HTMLElement>('.toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.toggle('error', isError);
    el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.style.display = 'none';
    }, 2600);
  }

  function modeLabel(): string {
    if (mode === 'capacitor-ble') return '原生蓝牙';
    if (mode === 'bridge') return 'Mac 桥接';
    if (mode === 'web-bluetooth') return '蓝牙直连';
    return '需 HTTPS/桥接';
  }

  function resetDriveControl() {
    joystickHandle?.reset();
    resetDpadFn?.();
    motorReadout.textContent = '当前速度：左 0 / 右 0';
  }

  // Static shell layout
  appEl.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class="status-dot" id="status-dot"></span>
          <span class="brand-title" id="brand-title">小帮 R1</span>
          <span class="mode-badge" id="mode-badge">${modeLabel()}</span>
        </div>
        <div class="topbar-actions">
          <button class="btn btn-primary btn-sm" id="btn-connect">连接小帮 R1</button>
          <button class="btn btn-icon" id="btn-settings" aria-label="设置与校准">⚙️</button>
        </div>
      </header>

      <div class="estop-strip">
        <button class="estop-btn" id="btn-estop-top">⛔ 急 停 STOP</button>
      </div>

      <main class="workspace">
        <!-- LEFT / DRIVE PANEL -->
        <section class="panel active" data-tab="drive" id="panel-drive">
          <button class="estop-btn drive-tablet-estop" id="btn-estop-tablet">⛔ 急 停 STOP</button>
          <div id="connect-guide"></div>
          <div class="card">
            <div class="card-header">
              <span class="card-title">方向遥控</span>
              <div class="seg">
                <button id="style-joy" class="active">摇杆</button>
                <button id="style-dpad">方向键</button>
              </div>
            </div>

            <div class="drive-stage">
              <div id="drive-control-host"></div>
              <div class="motor-readout" id="motor-readout">当前速度：左 0 / 右 0</div>
            </div>

            <div>
              <div class="row-between" style="margin-bottom:6px">
                <span class="hint">速度上限</span>
                <span class="hint" id="speed-val">${maxSpeed}</span>
              </div>
              <div class="speed-row">
                <button class="speed-pill" data-speed="35">慢 35</button>
                <button class="speed-pill" data-speed="55">中 55</button>
                <button class="speed-pill" data-speed="80">快 80</button>
              </div>
              <input type="range" id="speed-slider" min="20" max="100" value="${maxSpeed}" style="margin-top:8px" />
            </div>
          </div>
        </section>

        <!-- RIGHT COLUMN (TABLET) / OTHER TABS (PHONE) -->
        <div class="right-column">
          <div class="tablet-tabs">
            <button class="tablet-tab-btn active" data-rtab="voice">🗣️ 说话与AI</button>
            <button class="tablet-tab-btn" data-rtab="matrix">✨ 15×8 点阵</button>
            <button class="tablet-tab-btn" data-rtab="seq">🧩 简易编排</button>
          </div>

          <div class="right-panels">
            <!-- VOICE PANEL -->
            <section class="panel" data-tab="voice" id="panel-voice">
              <div class="card ai-chat-card">
                <div class="card-header">
                  <span class="card-title">🤖 AI 伴学对话（免按机身键）</span>
                  <div class="row" style="gap:6px;flex-wrap:wrap">
                    <span class="ai-status-pill" id="ai-chat-phase-badge">待配置</span>
                    <button class="btn btn-sm" id="btn-ai-config">⚙️ 配置 AI Key</button>
                    <button class="btn btn-sm" id="btn-ai-clear" aria-label="清空对话历史">清空</button>
                  </div>
                </div>

                <div class="chip-grid" id="ai-persona-chips"></div>
                <div class="hint" id="ai-persona-subtitle"></div>

                <div class="ai-unconfigured-box" id="ai-unconfigured-banner" style="display:none">
                  <span>尚未配置 API Key（仅存本机，推荐阿里云百炼或硅基流动，单 Key 同时支持语音识别+对话）。</span>
                  <button class="btn btn-primary btn-sm" id="btn-ai-quick-setup">立即配置</button>
                </div>

                <div class="ai-chat-log" id="ai-chat-log"></div>

                <div class="tts-progress-bar" id="ai-chat-progress" style="display:none">
                  <div class="tts-progress-top">
                    <span class="tts-progress-label" id="ai-chat-progress-label">正在思考...</span>
                    <button class="btn btn-danger btn-sm" id="btn-ai-stop">⏹ 停止打断</button>
                  </div>
                  <div class="tts-progress-preview" id="ai-chat-progress-preview"></div>
                </div>

                <button class="btn btn-primary ai-hold-btn" id="btn-ai-hold-talk">🎙️ 按住说话（最长 30 秒，松开发送）</button>

                <div class="row">
                  <input class="text-input" id="ai-text-input" placeholder="打字或用手机输入法语音提问..." />
                  <button class="btn btn-primary" id="btn-ai-send">发送</button>
                </div>

                <div class="hint" id="ai-conn-hint">
                  提示：连接小帮 R1 后，AI 回答会首句抢发通过小车朗读并同步点阵表情（默认关闭轮子微摆，安全防跌落）。
                </div>
              </div>

              <div class="card">
                <div class="card-header">
                  <span class="card-title">让小帮 R1 说话</span>
                  <span class="hint" id="tts-bytes">0 / ${MAX_LONG_TTS_CHARS} 字 · 0 段</span>
                </div>
                <textarea class="textarea textarea-long" id="tts-input" placeholder="输入想让小帮 R1 说的话，支持长故事/课文（最多 ${MAX_LONG_TTS_CHARS} 字，自动按标点分段连播）">你好呀</textarea>
                <div class="tts-progress-bar" id="tts-progress-bar" style="display:none">
                  <div class="tts-progress-top">
                    <span class="tts-progress-label" id="tts-progress-label">正在播报第 1/1 段</span>
                    <button class="btn btn-danger btn-sm" id="btn-stop-speak">⏹ 停止播报</button>
                  </div>
                  <div class="tts-progress-track">
                    <div class="tts-progress-fill" id="tts-progress-fill" style="width:0%"></div>
                  </div>
                  <div class="tts-progress-preview" id="tts-progress-preview"></div>
                </div>
                <div class="row">
                  <button class="btn btn-primary" style="flex:1" id="btn-speak">🗣️ 发送播报</button>
                  <button class="btn btn-sm" id="btn-save-phrase">+ 存快捷语</button>
                </div>
                <div class="hint">提示：支持长文本自动分片与按标点分段连播；语音由小车走 Wi-Fi 拉取，若收到回包但无声，请确认 R1 已连网。</div>
              </div>

              <div class="card">
                <span class="card-title">音色选择（8 种）</span>
                <div class="chip-grid" id="voice-chips"></div>
              </div>

              <div class="card">
                <span class="card-title">一键快捷短语</span>
                <div class="chip-grid" id="phrase-chips"></div>
              </div>

              <details class="card native-ai-details" id="native-ai-details">
                <summary>
                  <span>🔧 原生机身按键 AI 辅助（需按小车实体键）</span>
                  <span class="ai-status-pill" id="ai-status-badge">展开</span>
                </summary>
                <div class="native-ai-body">
                  <div class="row-between">
                    <span class="hint">FF02 硬件回包状态</span>
                    <span class="ai-status-pill" id="native-ai-ack-badge">未收到 FF02 回包</span>
                  </div>
                  <button class="btn btn-sm" id="btn-ai-chat">🚀 一键预设官方角色 (0x40→0x49→0x48→0x42)</button>
                  <div class="row" style="flex-wrap:wrap">
                    <div class="chip-grid" id="ai-role-chips" style="flex:1"></div>
                  </div>
                  <div class="row">
                    <button class="btn btn-sm" style="flex:1" id="btn-ai-unlock">🔓 仅解锁 (0x48)</button>
                    <button class="btn btn-sm btn-outline-danger" style="flex:1" id="btn-ai-exit">⏹ 复位小车 (0x40)</button>
                  </div>
                  <div class="hint" id="ai-chat-hint">
                    实机固件将原生开麦绑定在机身实体 AI 键。本区仅用于提前发送官方序列解锁并预置角色（默认角色 1），收到 0x42 成功回包后仍需短按机身 AI 按键开麦；日常免按键对话请直接使用上方「AI 伴学对话」。
                  </div>
                </div>
              </details>
            </section>

            <!-- MATRIX PANEL -->
            <section class="panel" data-tab="matrix" id="panel-matrix">
              <div class="card">
                <div class="card-header">
                  <span class="card-title">滚动文字</span>
                  <span class="hint">亮度：<strong id="brightness-val">${matrixBrightness}</strong></span>
                </div>
                <input type="range" id="brightness-slider" min="1" max="15" value="${matrixBrightness}" />
                <div class="row">
                  <input class="text-input" id="scroll-text-input" value="HI" placeholder="推荐英文/数字/符号，如 HI >w<" />
                  <button class="btn btn-primary" id="btn-scroll-text">滚动</button>
                  <button class="btn" id="btn-clear-screen">清屏</button>
                </div>
                <div class="hint">提示：8 像素点阵屏优先推荐英文/数字/表情符号，中文显示视机身内置字库而定。</div>
              </div>

              <div class="card">
                <span class="card-title">预设可爱表情（点击即显示）</span>
                <div class="face-grid" id="face-grid"></div>
              </div>

              <div class="card">
                <div class="card-header">
                  <span class="card-title">15×8 触摸点阵画板</span>
                  <span class="hint">手指点击或滑动涂画</span>
                </div>
                <div class="matrix-wrap">
                  <div class="matrix-grid" id="matrix-grid"></div>
                </div>
                <div class="row">
                  <button class="btn btn-primary" style="flex:1" id="btn-send-bitmap">✨ 推送到小车</button>
                  <button class="btn btn-sm" id="btn-invert-bitmap">反色</button>
                  <button class="btn btn-sm" id="btn-clear-bitmap">清空</button>
                </div>
              </div>
            </section>

            <!-- SEQUENCER PANEL -->
            <section class="panel" data-tab="seq" id="panel-seq">
              <div class="card">
                <div class="card-header">
                  <span class="card-title">简易编程与舞蹈编排</span>
                  <span class="seq-meta-badge" id="seq-summary-badge">0 步 · 约 0s</span>
                </div>

                <div class="row">
                  <button class="btn btn-primary" style="flex:1" id="btn-run-seq">▶ 运行节目</button>
                  <button class="btn btn-danger" id="btn-abort-seq" disabled>⏹ 中止并急停</button>
                </div>

                <div class="row">
                  <select class="select-input" id="seq-bgm-select" aria-label="伴舞背景音乐">
                    ${MUSIC_TRACKS.map((t) => `<option value="${t.id}">${t.icon} ${t.name}${t.bpm ? ` (${t.bpm} BPM)` : ''}</option>`).join('')}
                  </select>
                  <button class="btn btn-sm" id="btn-preview-bgm">🎵 试听</button>
                </div>

                <div class="seq-safety-hint" id="seq-safety-hint">
                  ⚠️ 长舞请放地面空旷处，勿放高桌面；伴舞音乐由本机扬声器离线播放，小车说话时自动压低音量。
                </div>

                <div class="row">
                  <input class="text-input" id="seq-name-input" maxlength="${MAX_PROGRAM_NAME_LEN}" placeholder="给当前编排起个名字，如：周末扭扭舞" />
                  <button class="btn btn-primary btn-sm" id="btn-save-program">💾 保存节目</button>
                </div>
                <div id="seq-conflict-host"></div>
              </div>

              <div class="card">
                <div class="card-header">
                  <span class="card-title">📂 快捷载入 · 内置全套舞蹈预设</span>
                  <span class="hint">点击即载入</span>
                </div>
                <div class="preset-grid" id="builtin-presets-grid"></div>

                <div class="card-header" style="margin-top:4px">
                  <span class="card-title" id="saved-programs-title">⭐ 我保存的节目 (0/${MAX_SAVED_PROGRAMS})</span>
                </div>
                <div class="saved-prog-list" id="saved-programs-list"></div>
              </div>

              <div class="card">
                <div class="card-header">
                  <span class="card-title">动作步骤编辑</span>
                  <button class="btn btn-sm btn-outline-danger" id="btn-clear-seq">清空步骤</button>
                </div>

                <div class="step-list" id="seq-list"></div>

                <div class="row" style="flex-wrap:wrap" id="seq-toolbar">
                  <button class="btn btn-sm" data-add="move">+ 移动</button>
                  <button class="btn btn-sm" data-add="speak">+ 说话</button>
                  <button class="btn btn-sm" data-add="face">+ 表情</button>
                  <button class="btn btn-sm" data-add="text">+ 滚字</button>
                  <button class="btn btn-sm" data-add="wait">+ 等待</button>
                </div>

                <div id="seq-add-host"></div>
              </div>
            </section>
          </div>
        </div>
      </main>

      <nav class="bottom-nav">
        <button class="nav-btn active" data-nav="drive"><span class="ico">🕹️</span>遥控</button>
        <button class="nav-btn" data-nav="voice"><span class="ico">🗣️</span>说话</button>
        <button class="nav-btn" data-nav="matrix"><span class="ico">✨</span>点阵</button>
        <button class="nav-btn" data-nav="seq"><span class="ico">🧩</span>编排</button>
      </nav>
    </div>

    <!-- Settings & Calibration Drawer -->
    <div class="drawer-backdrop" id="drawer-backdrop">
      <div class="drawer" role="dialog" aria-label="设置与校准">
        <div class="row-between">
          <strong style="font-size:16px">设置与真机校准</strong>
          <button class="btn btn-sm" id="btn-close-drawer">关闭</button>
        </div>

        <div class="card">
          <span class="card-title">1. 电机方向校准</span>
          <div class="hint">先点下方 0.3 秒微动测试，如轮子反转或左右颠倒，直接勾选开关即可。</div>
          <div class="row">
            <button class="btn btn-sm" style="flex:1" id="btn-pulse-left">测试左轮 0.3s</button>
            <button class="btn btn-sm" style="flex:1" id="btn-pulse-right">测试右轮 0.3s</button>
          </div>
          <label class="toggle-row">
            <span>左轮反转</span>
            <input type="checkbox" id="cal-inv-left" />
          </label>
          <label class="toggle-row">
            <span>右轮反转</span>
            <input type="checkbox" id="cal-inv-right" />
          </label>
          <label class="toggle-row">
            <span>左右轮互换</span>
            <input type="checkbox" id="cal-swap-lr" />
          </label>
        </div>

        <div class="card">
          <span class="card-title">2. 15×8 点阵方向校准</span>
          <div class="hint">若推送箭头或图案上下/左右颠倒，勾选翻转开关即可实时生效。</div>
          <label class="toggle-row">
            <span>水平翻转（左右镜像）</span>
            <input type="checkbox" id="cal-flip-x" />
          </label>
          <label class="toggle-row">
            <span>垂直翻转（上下颠倒）</span>
            <input type="checkbox" id="cal-flip-y" />
          </label>
        </div>

        <div class="card">
          <span class="card-title">3. 设备工具与排障</span>
          ${
            mode === 'capacitor-ble'
              ? `
          <div class="hint" id="native-remembered-info">上次记住的设备：无</div>
          <label class="toggle-row">
            <span>启动时自动回连上次设备</span>
            <input type="checkbox" id="opt-native-auto" />
          </label>
          <label class="toggle-row">
            <span>切后台立即释放蓝牙（方便手机/平板换手）</span>
            <input type="checkbox" id="opt-native-bg-release" />
          </label>
          <div class="row" style="flex-wrap:wrap">
            <button class="btn btn-sm" id="btn-native-pick">更换 / 扫描小帮 R1</button>
            <button class="btn btn-sm" id="btn-connect-all">搜全部蓝牙设备</button>
            <button class="btn btn-sm btn-outline-danger" id="btn-native-forget">清除记住设备</button>
          </div>
          `
              : ''
          }
          <div class="row">
            <button class="btn btn-sm" id="btn-reset-robot">复位小车 (0x40)</button>
            ${
              mode === 'web-bluetooth'
                ? '<button class="btn btn-sm" id="btn-connect-all">搜全部蓝牙设备</button>'
                : ''
            }
          </div>
          <div class="warn-box">
            ${
              mode === 'capacitor-ble'
                ? `<strong>安卓原生蓝牙提示：</strong><br />
            1. 安卓 12+ 需允许「附近设备」权限；安卓 11 以下需开启系统定位；<br />
            2. 小帮 R1 仅支持单设备连接，切后台默认自动释放蓝牙方便手机与平板切换；<br />
            3. 若更换另一台小帮 R1，点上方「更换 / 扫描小帮 R1」即可重新配对记住。`
                : `<strong>安卓直连排障 3 条：</strong><br />
            1. 必须用安卓 <strong>Chrome 或 Edge</strong> 打开 HTTPS 网址；<br />
            2. 安卓 11 以下需开系统定位，安卓 12+ 需允许「附近设备」权限；<br />
            3. 小帮 R1 仅支持单设备连接，如另一台手机/Mac/官方 App 占着，请先点「断开释放蓝牙」。`
            }
          </div>
        </div>

        <div class="card">
          <div class="row-between">
            <span class="card-title">通信与 FF02 原始日志</span>
            <button class="btn btn-sm" id="btn-clear-logs">清空</button>
          </div>
          <div class="log-box" id="log-box">暂无日志</div>
        </div>
      </div>
    </div>

    <!-- AI BYOK Configuration Drawer -->
    <div class="drawer-backdrop" id="ai-config-backdrop">
      <div class="drawer" role="dialog" aria-label="AI 语音对话 BYOK 配置">
        <div class="row-between">
          <strong style="font-size:16px">🤖 AI 语音对话配置（自带 Key）</strong>
          <button class="btn btn-sm" id="btn-close-ai-config">关闭</button>
        </div>

        <div class="card">
          <label class="field-item">
            <span>1. 选择服务商预设（国内直连免梯子）</span>
            <select class="select-input" id="ai-cfg-provider">
              ${AI_PROVIDER_PRESETS.map((p) => `<option value="${p.id}">${p.name} · ${p.badge}</option>`).join('')}
            </select>
          </label>
          <div class="hint" id="ai-cfg-provider-hint"></div>

          <label class="field-item">
            <span>2. 接口地址（Base URL，须 https://）</span>
            <input class="text-input" id="ai-cfg-base-url" type="url" placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1" autocomplete="off" spellcheck="false" />
          </label>

          <label class="field-item">
            <span>3. API Key（仅存本机，严禁外传）</span>
            <div class="ai-key-wrap">
              <input class="text-input" id="ai-cfg-api-key" type="password" placeholder="粘贴你的 API Key" autocomplete="off" spellcheck="false" />
              <button class="btn btn-sm" type="button" id="btn-ai-key-toggle" aria-label="切换显示密钥">👁️</button>
            </div>
          </label>

          <label class="field-item">
            <span>4. 对话模型（LLM Model）</span>
            <input class="text-input" id="ai-cfg-model" type="text" placeholder="qwen3.8-flash" autocomplete="off" spellcheck="false" />
          </label>

          <label class="field-item">
            <span>5. 语音识别模型（ASR Model，留空则仅用输入框/输入法语音）</span>
            <input class="text-input" id="ai-cfg-asr-model" type="text" placeholder="qwen3-asr-flash / FunAudioLLM/SenseVoiceSmall" autocomplete="off" spellcheck="false" />
          </label>

          <label class="toggle-row">
            <span>说话时原地轻摆身体（默认关闭 · ≤0.25s · 桌面慎开）</span>
            <input type="checkbox" id="ai-cfg-wiggle" />
          </label>

          <div class="row" style="flex-wrap:wrap">
            <button class="btn btn-sm" style="flex:1" id="btn-ai-cfg-test">🔌 测试连通</button>
            <button class="btn btn-primary btn-sm" style="flex:1" id="btn-ai-cfg-save">💾 保存配置</button>
          </div>
          <button class="btn btn-outline-danger btn-sm" id="btn-ai-cfg-clear">🗑️ 清除本地配置与密钥</button>
          <div class="hint" id="ai-cfg-test-result"></div>
        </div>

        <div class="warn-box">
          <strong>隐私与安全承诺：</strong><br />
          1. API Key 仅保存在当前设备本地 <code>localStorage</code>（不上传本软件任何服务器；请勿在公共设备上长期保留，用完可一键清除），本软件公开仓库零内置密钥；<br />
          2. 语音与文本请求由本机直连你配置的大模型接口，不经过任何第三方中转；<br />
          3. 异常提示与日志均自动脱敏，绝不打印完整密钥。
        </div>
      </div>
    </div>
  `;

  // Element references
  const statusDot = document.getElementById('status-dot')!;
  const brandTitle = document.getElementById('brand-title')!;
  const btnConnect = document.getElementById('btn-connect') as HTMLButtonElement;
  const connectGuide = document.getElementById('connect-guide')!;
  const driveHost = document.getElementById('drive-control-host')!;
  const motorReadout = document.getElementById('motor-readout')!;
  const speedSlider = document.getElementById('speed-slider') as HTMLInputElement;
  const speedVal = document.getElementById('speed-val')!;
  const ttsInput = document.getElementById('tts-input') as HTMLTextAreaElement;
  const ttsBytesEl = document.getElementById('tts-bytes')!;
  const ttsProgressBar = document.getElementById('tts-progress-bar')!;
  const ttsProgressLabel = document.getElementById('tts-progress-label')!;
  const ttsProgressFill = document.getElementById('tts-progress-fill')!;
  const ttsProgressPreview = document.getElementById('tts-progress-preview')!;
  const btnStopSpeak = document.getElementById('btn-stop-speak') as HTMLButtonElement;
  const btnSpeak = document.getElementById('btn-speak') as HTMLButtonElement;
  const btnAiChat = document.getElementById('btn-ai-chat') as HTMLButtonElement;
  const btnAiUnlock = document.getElementById('btn-ai-unlock') as HTMLButtonElement;
  const btnAiExit = document.getElementById('btn-ai-exit') as HTMLButtonElement;
  const aiRoleChipsEl = document.getElementById('ai-role-chips')!;
  const aiStatusBadge = document.getElementById('ai-status-badge')!;
  const nativeAiAckBadge = document.getElementById('native-ai-ack-badge')!;
  const aiChatHint = document.getElementById('ai-chat-hint')!;
  const aiChatPhaseBadge = document.getElementById('ai-chat-phase-badge')!;
  const aiPersonaChipsEl = document.getElementById('ai-persona-chips')!;
  const aiPersonaSubtitle = document.getElementById('ai-persona-subtitle')!;
  const aiUnconfiguredBanner = document.getElementById('ai-unconfigured-banner')!;
  const aiChatLogEl = document.getElementById('ai-chat-log')!;
  const aiChatProgressEl = document.getElementById('ai-chat-progress')!;
  const aiChatProgressLabel = document.getElementById('ai-chat-progress-label')!;
  const aiChatProgressPreview = document.getElementById('ai-chat-progress-preview')!;
  const btnAiStop = document.getElementById('btn-ai-stop') as HTMLButtonElement;
  const btnAiHoldTalk = document.getElementById('btn-ai-hold-talk') as HTMLButtonElement;
  const aiTextInput = document.getElementById('ai-text-input') as HTMLInputElement;
  const btnAiSend = document.getElementById('btn-ai-send') as HTMLButtonElement;
  const aiConnHint = document.getElementById('ai-conn-hint')!;
  const aiConfigBackdrop = document.getElementById('ai-config-backdrop')!;
  const aiCfgProvider = document.getElementById('ai-cfg-provider') as HTMLSelectElement;
  const aiCfgProviderHint = document.getElementById('ai-cfg-provider-hint')!;
  const aiCfgBaseUrl = document.getElementById('ai-cfg-base-url') as HTMLInputElement;
  const aiCfgApiKey = document.getElementById('ai-cfg-api-key') as HTMLInputElement;
  const btnAiKeyToggle = document.getElementById('btn-ai-key-toggle') as HTMLButtonElement;
  const aiCfgModel = document.getElementById('ai-cfg-model') as HTMLInputElement;
  const aiCfgAsrModel = document.getElementById('ai-cfg-asr-model') as HTMLInputElement;
  const aiCfgWiggle = document.getElementById('ai-cfg-wiggle') as HTMLInputElement;
  const btnAiCfgTest = document.getElementById('btn-ai-cfg-test') as HTMLButtonElement;
  const btnAiCfgSave = document.getElementById('btn-ai-cfg-save') as HTMLButtonElement;
  const btnAiCfgClear = document.getElementById('btn-ai-cfg-clear') as HTMLButtonElement;
  const aiCfgTestResult = document.getElementById('ai-cfg-test-result')!;
  const voiceChipsEl = document.getElementById('voice-chips')!;
  const phraseChipsEl = document.getElementById('phrase-chips')!;
  const brightnessSlider = document.getElementById('brightness-slider') as HTMLInputElement;
  const brightnessVal = document.getElementById('brightness-val')!;
  const scrollTextInput = document.getElementById('scroll-text-input') as HTMLInputElement;
  const faceGridEl = document.getElementById('face-grid')!;
  const matrixGridEl = document.getElementById('matrix-grid')!;
  const seqListEl = document.getElementById('seq-list')!;
  const seqAddHost = document.getElementById('seq-add-host')!;
  const seqSummaryBadge = document.getElementById('seq-summary-badge')!;
  const seqBgmSelect = document.getElementById('seq-bgm-select') as HTMLSelectElement;
  const btnPreviewBgm = document.getElementById('btn-preview-bgm') as HTMLButtonElement;
  const seqSafetyHint = document.getElementById('seq-safety-hint')!;
  const seqNameInput = document.getElementById('seq-name-input') as HTMLInputElement;
  const btnSaveProgram = document.getElementById('btn-save-program') as HTMLButtonElement;
  const seqConflictHost = document.getElementById('seq-conflict-host')!;
  const builtinPresetsGrid = document.getElementById('builtin-presets-grid')!;
  const savedProgramsTitle = document.getElementById('saved-programs-title')!;
  const savedProgramsList = document.getElementById('saved-programs-list')!;
  const btnRunSeq = document.getElementById('btn-run-seq') as HTMLButtonElement;
  const btnAbortSeq = document.getElementById('btn-abort-seq') as HTMLButtonElement;
  const btnClearSeq = document.getElementById('btn-clear-seq') as HTMLButtonElement;
  const drawerBackdrop = document.getElementById('drawer-backdrop')!;
  const logBox = document.getElementById('log-box')!;

  const stopAllMusic = () => {
    danceMusic.stop();
  };
  const stopPreviewMusicOnly = () => {
    if (danceMusic.mode === 'preview') {
      danceMusic.stop();
    }
  };
  const aiHardware: AiHardwareBridge = {
    isConnected: () => controller.state === 'connected',
    speak: async (seg, voice) => {
      await controller.speak(seg, voice);
    },
    showFace: async (faceId) => {
      const face = PRESET_FACES.find((f) => f.id === faceId);
      if (!face || controller.state !== 'connected') return;
      await controller.sendBitmap(asciiToGrid(face.art), matrixBrightness);
    },
    wiggleCelebrate: async () => {
      if (
        !aiConfig.wiggleOnSpeak ||
        controller.state !== 'connected' ||
        controller.isDriving ||
        runner.isRunning
      ) {
        return;
      }
      await controller.wiggleCelebrate(32, 220);
    },
    stopWiggle: () => {
      if (!controller.isWiggling) return;
      return controller.cancelWiggle();
    },
    resetSpeechIfSafe: async () => {
      if (controller.state === 'connected' && !controller.isDriving && !runner.isRunning) {
        aiFlowEpoch++;
        aiUnlockedThisConn = false;
        aiTurnCount = 0;
        syncAiControls();
        await controller.resetRobot(false);
      }
    },
  };

  const resetHoldTalkButton = () => {
    const pid = holdTalkPointerId;
    holdTalkPointerId = null;
    recordElapsedMs = 0;
    btnAiHoldTalk.classList.remove('recording');
    if (pid !== null) {
      try {
        if (btnAiHoldTalk.hasPointerCapture(pid)) {
          btnAiHoldTalk.releasePointerCapture(pid);
        }
      } catch {}
    }
  };

  const stopAiChat = (opts?: { sendResetIfSafe?: boolean }): boolean => {
    holdTalkGen++;
    const wasRecording = voiceRecorder.isRecording;
    voiceRecorder.cancel();
    resetHoldTalkButton();
    const wasChatActive = aiChat.stop({
      sendResetIfSafe: opts?.sendResetIfSafe,
      hardware: aiHardware,
    });
    return wasRecording || wasChatActive;
  };

  const stopLongTts = (opts?: { sendResetIfSafe?: boolean }): boolean => {
    const wasPlaying = longTts.stop();
    if (
      opts?.sendResetIfSafe &&
      wasPlaying &&
      controller.state === 'connected' &&
      !controller.isDriving &&
      !runner.isRunning
    ) {
      aiFlowEpoch++;
      aiUnlockedThisConn = false;
      aiTurnCount = 0;
      syncAiControls();
      // Safely send 0x40 reset to silence current robot speech without dropping BLE connection
      void controller.resetRobot(false).catch(() => {});
    }
    return wasPlaying;
  };

  // Sync tabs across phone & tablet breakpoints
  function syncTabs() {
    const isTablet = window.matchMedia('(min-width: 840px)').matches;
    document.querySelectorAll<HTMLElement>('.panel').forEach((p) => {
      const tab = p.dataset.tab as TabKey;
      if (isTablet) {
        p.classList.toggle('active', tab === 'drive' || tab === activeTabletRightTab);
      } else {
        p.classList.toggle('active', tab === activePhoneTab);
      }
    });
    document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.nav === activePhoneTab);
    });
    document.querySelectorAll<HTMLButtonElement>('.tablet-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.rtab === activeTabletRightTab);
    });
  }

  window.addEventListener('resize', syncTabs);
  document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTab = btn.dataset.nav as TabKey;
      // Switching away from Drive tab on phone MUST stop active motor & reset stick
      if (activePhoneTab === 'drive' && nextTab !== 'drive') {
        resetDriveControl();
        if (controller.isDriving) {
          void controller.drive(0, 0).catch(() => {});
        }
      }
      if (activePhoneTab === 'seq' && nextTab !== 'seq') {
        stopLocalActivityOnly();
      }
      if (activePhoneTab === 'voice' && nextTab !== 'voice') {
        stopAiChat({ sendResetIfSafe: true });
        stopLongTts({ sendResetIfSafe: true });
      }
      activePhoneTab = nextTab;
      if (activePhoneTab !== 'drive') activeTabletRightTab = activePhoneTab;
      syncTabs();
    });
  });
  document.querySelectorAll<HTMLButtonElement>('.tablet-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextRight = btn.dataset.rtab as Exclude<TabKey, 'drive'>;
      if (activeTabletRightTab === 'seq' && nextRight !== 'seq') {
        stopLocalActivityOnly();
      }
      if (activeTabletRightTab === 'voice' && nextRight !== 'voice') {
        stopAiChat({ sendResetIfSafe: true });
        stopLongTts({ sendResetIfSafe: true });
      }
      activeTabletRightTab = nextRight;
      activePhoneTab = activeTabletRightTab;
      syncTabs();
    });
  });

  // Connection state UI
  function renderRememberedInfo() {
    const el = document.getElementById('native-remembered-info');
    if (!el || !nativeTransport) return;
    const dev = nativeTransport.getRememberedDevice();
    el.textContent = dev ? `上次记住的设备：${dev.name} (${dev.deviceId})` : '上次记住的设备：无';
  }

  function renderConnectionState() {
    const st = controller.state;
    statusDot.className = `status-dot ${st}`;
    brandTitle.textContent =
      st === 'connected' && controller.deviceName ? controller.deviceName : '小帮 R1';
    renderRememberedInfo();
    aiConnHint.textContent =
      st === 'connected'
        ? `已连接 ${controller.deviceName || '小帮 R1'}：AI 回答将首句抢发通过小车朗读并同步点阵表情${aiConfig.wiggleOnSpeak ? '（已开启≤0.25s原地轻摆）' : '（轮子微摆默认关闭）'}。`
        : '当前未连接小帮 R1：AI 对话可先在屏幕预览测试；连接小车后自动开口播报并联动点阵表情。';

    if (st === 'connected') {
      btnConnect.textContent = '断开释放蓝牙';
      btnConnect.className = 'btn btn-outline-danger btn-sm';
      btnConnect.disabled = false;
      connectGuide.innerHTML = '';
    } else if (st === 'connecting') {
      btnConnect.textContent = '连接中...';
      btnConnect.className = 'btn btn-sm';
      btnConnect.disabled = true;
    } else {
      const remembered = nativeTransport?.getRememberedDevice() ?? null;
      btnConnect.textContent =
        mode === 'bridge'
          ? '经 Mac 连接'
          : mode === 'capacitor-ble' && remembered
            ? '一键回连'
            : '连接小帮 R1';
      btnConnect.className = 'btn btn-primary btn-sm';
      btnConnect.disabled = mode === 'unsupported';
      if (mode === 'unsupported') {
        connectGuide.innerHTML = `
          <div class="warn-box">
            当前页面无法启用直连蓝牙，也未检测到 Mac 桥接服务。<br/>
            • 若要<strong>免电脑直连</strong>：请用安卓 <strong>Chrome / Edge</strong> 打开 HTTPS 托管网址，或安装独立安卓 APK。<br/>
            • 若要<strong>局域网桥接</strong>：请在 Mac 运行 <code>./start_bridge.sh</code> 并扫描终端二维码。
          </div>
        `;
      } else if (mode === 'capacitor-ble' && remembered) {
        connectGuide.innerHTML = `
          <div class="warn-box">
            已记住设备 <strong>${escapeHtml(remembered.name)}</strong>。点击右上角「<strong>一键回连</strong>」免弹窗直连（如需换车，点 ⚙️ →「更换 / 扫描小帮 R1」）。
          </div>
        `;
      } else {
        connectGuide.innerHTML = `
          <div class="warn-box">
            尚未连接小帮 R1。点击右上角「<strong>${btnConnect.textContent}</strong>」即可开始遥控${
              mode === 'web-bluetooth' || mode === 'capacitor-ble'
                ? '（若列表里没看到小车，点右上角 ⚙️ →「搜全部蓝牙设备」）。'
                : '。'
            }
          </div>
        `;
      }
    }
  }

  function appendLog(line: string) {
    logs.push(line);
    if (logs.length > 40) logs = logs.slice(-40);
    logBox.textContent = logs.join('\n');
    logBox.scrollTop = logBox.scrollHeight;
  }

  let prevRenderedState = controller.state;
  controller.onLog(appendLog);
  controller.onCommandAck((ack: BlufiCommandAck) => {
    const opHex = `0x${ack.opcode.toString(16)}`;
    lastNativeAckClass = ack.ok ? 'ok' : 'err';
    lastNativeAckText = ack.ok
      ? `${opHex} 成功 (status=0)`
      : `${opHex} 异常 (status=${ack.status}${ack.message ? ` · ${ack.message}` : ''})`;
    nativeAiAckBadge.textContent = lastNativeAckText;
    nativeAiAckBadge.className = `ai-status-pill ${lastNativeAckClass}`;
  });
  controller.onStateChange((state, reason, isError) => {
    const changed = state !== prevRenderedState;
    prevRenderedState = state;
    renderConnectionState();
    if (state === 'disconnected') {
      aiFlowEpoch++;
      stopAiChat();
      stopLongTts();
      stopAllMusic();
      resetDriveControl();
      aiUnlockedThisConn = false;
      aiTurnCount = 0;
      lastNativeAckText = '未收到 FF02 回包';
      lastNativeAckClass = '';
      nativeAiAckBadge.textContent = lastNativeAckText;
      nativeAiAckBadge.className = 'ai-status-pill';
      syncAiControls();
      if (runner.isRunning) {
        // Already disconnected: do NOT emit ghost estop or extra drive(0,0)
        runner.abort({ stopRobot: false, emitEstop: false });
        syncSeqButtons();
      }
      if (reason) {
        showToast(reason, isError !== false);
      }
    } else if (state === 'connected' && changed && isError !== false) {
      showToast(`已连接 ${controller.deviceName || '小帮 R1'}`);
    } else if (state === 'connected' && changed && reason === undefined) {
      // Genuine fresh connection (not silent cancel restore where prevRenderedState was already 'connecting')
      showToast(`已连接 ${controller.deviceName || '小帮 R1'}`);
    }
  });
  controller.onEmergencyStop((_source, isSelf) => {
    aiFlowEpoch++;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    motorReadout.textContent = '当前速度：左 0 / 右 0（已急停）';
    if (runner.isRunning) {
      // Emergency stop already happened locally or remotely: never echo emergency_stop back!
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    if (!isSelf) {
      showToast('另一台设备已触发急停！', true);
    }
  });

  // Connect / Disconnect button (CRITICAL: Web Bluetooth must keep sync call into requestDevice)
  btnConnect.addEventListener('click', () => {
    if (controller.state === 'connected') {
      aiFlowEpoch++;
      stopAiChat();
      stopLongTts();
      stopAllMusic();
      resetDriveControl();
      if (runner.isRunning) {
        runner.abort({ stopRobot: false, emitEstop: false });
        syncSeqButtons();
      }
      void controller.disconnect().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(msg, true);
      });
      return;
    }
    if (controller.state === 'connecting' || controller.isDisconnecting) return;
    void controller.connect().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, true);
    });
  });

  // Emergency stop buttons + lifecycle dead-man's switch
  const triggerEstop = async (source = 'local') => {
    aiFlowEpoch++;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    if (runner.isRunning) {
      // triggerEstop itself dispatches emergencyStop below; avoid duplicate stop/estop from runner
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    try {
      const sent = await controller.emergencyStop(source);
      if (source === 'local') {
        if (sent) {
          showToast('已触发急停 (0, 0)', true);
        } else {
          showToast('当前未连接小帮 R1，无法下发停车指令', true);
        }
      }
    } catch (err) {
      if (source === 'local') {
        showToast(err instanceof Error ? err.message : '急停发送失败', true);
      }
    }
  };

  document.getElementById('btn-estop-top')!.addEventListener('click', () => void triggerEstop('local'));
  document
    .getElementById('btn-estop-tablet')!
    .addEventListener('click', () => void triggerEstop('local'));

  // Lifecycle stop & native background release (ALWAYS stop preview & program music FIRST!)
  const stopLocalActivityOnly = () => {
    aiFlowEpoch++;
    // Re-mask plaintext API key if user leaves app or switches window
    if (aiCfgApiKey.type !== 'password') {
      aiCfgApiKey.type = 'password';
      btnAiKeyToggle.textContent = '👁️';
    }
    stopAiChat({ sendResetIfSafe: true });
    stopLongTts({ sendResetIfSafe: true });
    stopAllMusic();
    const active = controller.isDriving || runner.isRunning;
    resetDriveControl();
    if (!active) return;
    if (runner.isRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    if (controller.state === 'connected') {
      void controller.ensureStopped();
    }
  };

  const handleNativeBackgroundRelease = () => {
    stopLocalActivityOnly();
    if (mode !== 'capacitor-ble') return;
    if (controller.state === 'connecting') {
      nativeTransport?.cancelPendingConnect();
    }
    if (!releaseBleOnBg || bgReleasePending) return;
    if (controller.state === 'connected' || controller.state === 'connecting') {
      bgReleasePending = true;
      void controller
        .disconnect('切后台已自动释放蓝牙')
        .catch(() => {})
        .finally(() => {
          bgReleasePending = false;
        });
    }
  };

  window.addEventListener('blur', stopLocalActivityOnly);
  window.addEventListener('pagehide', handleNativeBackgroundRelease);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) handleNativeBackgroundRelease();
  });

  if (mode === 'capacitor-ble') {
    void import('@capacitor/app')
      .then(({ App }) => {
        void App.addListener('pause', () => {
          stopLocalActivityOnly();
        });
        void App.addListener('appStateChange', ({ isActive }) => {
          if (!isActive) {
            handleNativeBackgroundRelease();
          }
        });
      })
      .catch(() => {});
  }

  // Drive helpers (manual takeover aborts active sequencer so tablet dual-hand never fights)
  function sendDrive(left: number, right: number) {
    if (left !== 0 || right !== 0) {
      aiFlowEpoch++;
      if (aiChat.isBusy || voiceRecorder.isRecording) {
        stopAiChat();
      }
    }
    if ((left !== 0 || right !== 0) && runner.isRunning) {
      stopAllMusic();
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
      showToast('已手动接管，编排已中止');
    } else if (left !== 0 || right !== 0) {
      stopPreviewMusicOnly();
    }
    motorReadout.textContent = `当前速度：左 ${left} / 右 ${right}`;
    if (controller.state !== 'connected') return;
    void controller.drive(left, right).catch(() => {});
  }

  function renderDriveControl() {
    if (joystickHandle) {
      joystickHandle.unmount();
      joystickHandle = null;
    }
    resetDpadFn = null;

    if (driveStyle === 'joystick') {
      joystickHandle = mountVirtualJoystick(driveHost, {
        getMaxSpeed: () => maxSpeed,
        onDrive: sendDrive,
        onRelease: () => sendDrive(0, 0),
      });
    } else {
      driveHost.innerHTML = `
        <div class="dpad-grid" id="dpad-grid">
          <div></div>
          <button class="dpad-btn" data-dir="forward">⬆️<span>前进</span></button>
          <div></div>
          <button class="dpad-btn" data-dir="left">↩️<span>左转</span></button>
          <button class="dpad-btn stop-center" data-dir="stop">⛔<span>停</span></button>
          <button class="dpad-btn" data-dir="right">↪️<span>右转</span></button>
          <div></div>
          <button class="dpad-btn" data-dir="backward">⬇️<span>后退</span></button>
          <div></div>
        </div>
      `;

      // Container-level single pointerId prevents two-finger directional conflicts
      const grid = driveHost.querySelector<HTMLElement>('#dpad-grid')!;
      let activePointerId: number | null = null;
      let activeBtn: HTMLButtonElement | null = null;

      const clearDpad = (notifyStop: boolean) => {
        const pid = activePointerId;
        const btn = activeBtn;
        activePointerId = null;
        activeBtn = null;
        if (btn) {
          btn.classList.remove('pressed');
          if (pid !== null) {
            try {
              if (btn.hasPointerCapture(pid)) btn.releasePointerCapture(pid);
            } catch {}
          }
        }
        if (notifyStop) sendDrive(0, 0);
      };

      resetDpadFn = () => clearDpad(false);

      grid.querySelectorAll<HTMLButtonElement>('.dpad-btn').forEach((btn) => {
        const dir = btn.dataset.dir!;
        const onEnd = (e: PointerEvent) => {
          if (activePointerId !== e.pointerId) return;
          e.preventDefault();
          clearDpad(true);
        };

        btn.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          if (dir === 'stop') {
            clearDpad(false);
            void triggerEstop('local');
            return;
          }
          if (activePointerId !== null) return;
          activePointerId = e.pointerId;
          activeBtn = btn;
          try {
            btn.setPointerCapture(e.pointerId);
          } catch {}
          btn.classList.add('pressed');
          const { left, right } = directionToMotor(dir as MoveDirection, maxSpeed);
          sendDrive(left, right);
        });
        btn.addEventListener('pointerup', onEnd);
        btn.addEventListener('pointercancel', onEnd);
        btn.addEventListener('lostpointercapture', onEnd);
        btn.addEventListener('contextmenu', (e) => e.preventDefault());
      });
    }
  }

  const styleJoyBtn = document.getElementById('style-joy')!;
  const styleDpadBtn = document.getElementById('style-dpad')!;
  const switchDriveStyle = (next: DriveStyle) => {
    if (driveStyle === next) return;
    const wasDriving = controller.isDriving;
    resetDriveControl();
    if (wasDriving) sendDrive(0, 0);
    driveStyle = next;
    styleJoyBtn.classList.toggle('active', next === 'joystick');
    styleDpadBtn.classList.toggle('active', next === 'dpad');
    renderDriveControl();
  };
  styleJoyBtn.addEventListener('click', () => switchDriveStyle('joystick'));
  styleDpadBtn.addEventListener('click', () => switchDriveStyle('dpad'));

  function updateSpeedUI(val: number) {
    maxSpeed = Math.max(20, Math.min(100, Math.round(val)));
    saveSpeed(maxSpeed);
    speedSlider.value = String(maxSpeed);
    speedVal.textContent = String(maxSpeed);
    document.querySelectorAll<HTMLButtonElement>('.speed-pill').forEach((p) => {
      p.classList.toggle('active', Number(p.dataset.speed) === maxSpeed);
    });
  }
  speedSlider.addEventListener('input', () => updateSpeedUI(Number(speedSlider.value)));
  document.querySelectorAll<HTMLButtonElement>('.speed-pill').forEach((p) => {
    p.addEventListener('click', () => updateSpeedUI(Number(p.dataset.speed)));
  });

  // App-Side Hands-Free AI Voice Chat (BYOK ASR + Streaming SSE LLM -> 0x43 Long TTS + 0x47 Face)
  function renderAiPersonas() {
    const active = getAiPersona(aiPersonaId);
    aiPersonaChipsEl.innerHTML = AI_PERSONAS.map(
      (p) =>
        `<button class="chip ${p.id === active.id ? 'active' : ''}" data-persona="${p.id}">${p.icon} ${p.name}</button>`
    ).join('');
    aiPersonaSubtitle.textContent = `当前角色：${active.icon} ${active.name}（${active.subtitle}）`;
    aiPersonaChipsEl.querySelectorAll<HTMLButtonElement>('[data-persona]').forEach((b) => {
      b.addEventListener('click', () => {
        if (aiChat.isBusy) {
          stopAiChat({ sendResetIfSafe: true });
        }
        aiPersonaId = b.dataset.persona!;
        saveAiPersonaId(aiPersonaId);
        aiChat.setPersona(aiPersonaId);
        renderAiPersonas();
      });
    });
  }

  function renderAiChatUI(snap: AiChatSnapshot = aiChat.snapshot) {
    const ready = isAiConfigReady(aiConfig);
    const asrReady = canUseVoiceAsr(aiConfig);
    aiUnconfiguredBanner.style.display = ready ? 'none' : 'flex';

    // Phase badge
    let badgeText = ready ? '就绪' : '未配置 Key';
    let badgeClass = ready ? 'ok' : '';
    if (snap.phase === 'recording') {
      const sec = (recordElapsedMs / 1000).toFixed(1);
      badgeText = `录音中 ${sec}s`;
      badgeClass = 'err';
    } else if (snap.phase === 'transcribing') {
      badgeText = '语音识别中';
      badgeClass = 'busy';
    } else if (snap.phase === 'thinking') {
      badgeText = '思考中...';
      badgeClass = 'busy';
    } else if (snap.phase === 'speaking') {
      badgeText = `播报第 ${Math.max(1, snap.spokenSegments)} 段`;
      badgeClass = 'busy';
    }
    aiChatPhaseBadge.textContent = badgeText;
    aiChatPhaseBadge.className = `ai-status-pill ${badgeClass}`.trim();

    // Active progress bar & Stop button
    if (snap.phase !== 'idle' && snap.phase !== 'recording') {
      aiChatProgressEl.style.display = 'flex';
      aiChatProgressLabel.textContent =
        snap.phase === 'transcribing'
          ? '正在转写语音...'
          : snap.phase === 'thinking'
            ? '小帮正在思考回复...'
            : `正在通过小车朗读（第 ${Math.max(1, snap.spokenSegments)} 段）`;
      aiChatProgressPreview.textContent = snap.currentSpeechPreview;
    } else {
      aiChatProgressEl.style.display = 'none';
      aiChatProgressPreview.textContent = '';
    }

    // Hold-to-talk button label & touch-action mode
    const micSupported = voiceRecorder.isSupported;
    const holdTalkReady = ready && asrReady && micSupported;
    btnAiHoldTalk.classList.toggle('hold-active', holdTalkReady || snap.phase === 'recording');
    if (snap.phase === 'recording') {
      const sec = (recordElapsedMs / 1000).toFixed(1);
      btnAiHoldTalk.textContent = `🔴 正在录音 ${sec}s / ${MAX_RECORD_DURATION_MS / 1000}s（松开发送）`;
      btnAiHoldTalk.classList.add('recording');
    } else if (!ready) {
      btnAiHoldTalk.textContent = '🎙️ 按住说话（请先配置 AI Key）';
      btnAiHoldTalk.classList.remove('recording');
    } else if (!micSupported) {
      btnAiHoldTalk.textContent = '⌨️ 当前为 HTTP 桥接/无麦环境（点此用输入框或输入法语音）';
      btnAiHoldTalk.classList.remove('recording');
    } else if (!asrReady) {
      btnAiHoldTalk.textContent = '⌨️ 仅文本模式（点此用输入法语音）';
      btnAiHoldTalk.classList.remove('recording');
    } else {
      btnAiHoldTalk.textContent = '🎙️ 按住说话（最长 30 秒，松开发送）';
      btnAiHoldTalk.classList.remove('recording');
    }

    // Chat bubbles
    if (snap.messages.length === 0) {
      const persona = getAiPersona(snap.personaId);
      aiChatLogEl.innerHTML = `<div class="ai-chat-empty">按住下方按钮说话，或在底部输入框提问，${escapeHtml(persona.icon)} ${escapeHtml(persona.name)}会立刻通过小帮 R1 回答你！</div>`;
    } else {
      aiChatLogEl.innerHTML = snap.messages
        .map((m) => {
          if (m.role === 'user') {
            return `<div class="ai-bubble user"><div class="ai-bubble-meta">我</div>${escapeHtml(m.text)}</div>`;
          }
          const bubblePersona = getAiPersona(m.personaId ?? snap.personaId);
          const faceObj = m.moodFace ? PRESET_FACES.find((f) => f.id === m.moodFace) : null;
          const moodBadge = faceObj ? ` ${faceObj.icon}` : '';
          const body = m.text ? escapeHtml(m.text) : m.streaming ? '正在思考...' : '';
          return `<div class="ai-bubble assistant"><div class="ai-bubble-meta">${escapeHtml(bubblePersona.icon)} ${escapeHtml(bubblePersona.name)}${moodBadge}</div>${body}</div>`;
        })
        .join('');
      aiChatLogEl.scrollTop = aiChatLogEl.scrollHeight;
    }

    btnAiSend.disabled = snap.phase === 'recording';
  }

  function updateRecordingTickUI(ms: number) {
    recordElapsedMs = ms;
    const sec = (ms / 1000).toFixed(1);
    aiChatPhaseBadge.textContent = `录音中 ${sec}s`;
    aiChatPhaseBadge.className = 'ai-status-pill err';
    btnAiHoldTalk.textContent = `🔴 正在录音 ${sec}s / ${MAX_RECORD_DURATION_MS / 1000}s（松开发送）`;
  }

  aiChat.onChange((snap) => renderAiChatUI(snap));

  function openAiConfigDrawer() {
    aiFlowEpoch++;
    drawerBackdrop.classList.remove('open');
    stopAllMusic();
    const wasRunning = runner.isRunning;
    const wasDriving = controller.isDriving;
    if (wasRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    resetDriveControl();
    if (wasDriving || wasRunning) {
      void controller.ensureStopped(true).catch(() => {});
    }
    stopAiChat({ sendResetIfSafe: true });
    stopLongTts({ sendResetIfSafe: true });
    aiCfgProvider.value = aiConfig.provider;
    aiCfgBaseUrl.value = aiConfig.baseUrl;
    aiCfgApiKey.value = aiConfig.apiKey;
    aiCfgApiKey.type = 'password';
    btnAiKeyToggle.textContent = '👁️';
    aiCfgModel.value = aiConfig.model;
    aiCfgAsrModel.value = aiConfig.asrModel;
    aiCfgWiggle.checked = aiConfig.wiggleOnSpeak;
    aiCfgProviderHint.textContent = getProviderPreset(aiConfig.provider).hint;
    aiCfgTestResult.textContent = '';
    aiConfigBackdrop.classList.add('open');
  }

  function closeAiConfigDrawer() {
    if (aiCfgTestAbort) {
      aiCfgTestAbort.abort();
      aiCfgTestAbort = null;
    }
    aiCfgApiKey.type = 'password';
    aiCfgApiKey.value = '';
    btnAiKeyToggle.textContent = '👁️';
    btnAiCfgTest.disabled = false;
    btnAiCfgTest.textContent = '🔌 测试连通';
    aiConfigBackdrop.classList.remove('open');
  }

  function readDraftAiConfig(): AiByokConfig {
    const provider = aiCfgProvider.value as AiProviderId;
    const preset = getProviderPreset(provider);
    const asrModel = aiCfgAsrModel.value.trim();
    const asrMode = !asrModel
      ? 'none'
      : provider === 'dashscope'
        ? 'chat_audio'
        : preset.asrMode === 'none'
          ? 'transcriptions'
          : preset.asrMode;
    return {
      provider,
      baseUrl: aiCfgBaseUrl.value.trim().replace(/\/+$/, ''),
      apiKey: aiCfgApiKey.value.trim(),
      model: aiCfgModel.value.trim(),
      asrModel,
      asrMode,
      wiggleOnSpeak: aiCfgWiggle.checked,
    };
  }

  function isCrossOriginReusedSavedKey(draftKey: string, nextValidUrl: string): boolean {
    if (!draftKey || !aiConfig.apiKey || draftKey !== aiConfig.apiKey || !aiConfig.baseUrl) {
      return false;
    }
    try {
      const oldOrigin = new URL(aiConfig.baseUrl).origin;
      const newOrigin = new URL(nextValidUrl).origin;
      return oldOrigin !== newOrigin;
    } catch {
      return false;
    }
  }

  aiCfgProvider.addEventListener('change', () => {
    if (aiCfgTestAbort) {
      aiCfgTestAbort.abort();
      aiCfgTestAbort = null;
      btnAiCfgTest.disabled = false;
      btnAiCfgTest.textContent = '🔌 测试连通';
    }
    const nextProvider = aiCfgProvider.value as AiProviderId;
    const preset = getProviderPreset(nextProvider);
    aiCfgProviderHint.textContent = preset.hint;
    if (nextProvider !== aiConfig.provider) {
      // Never carry a masked API Key from one provider to another!
      aiCfgApiKey.value = '';
      aiCfgApiKey.type = 'password';
      btnAiKeyToggle.textContent = '👁️';
    } else {
      aiCfgApiKey.value = aiConfig.apiKey;
      aiCfgApiKey.type = 'password';
      btnAiKeyToggle.textContent = '👁️';
    }
    if (preset.id !== 'custom') {
      aiCfgBaseUrl.value = preset.baseUrl;
      aiCfgModel.value = preset.defaultModel;
      aiCfgAsrModel.value = preset.defaultAsrModel;
    } else if (aiConfig.provider !== 'custom') {
      aiCfgBaseUrl.value = '';
      aiCfgModel.value = '';
      aiCfgAsrModel.value = '';
    } else {
      aiCfgBaseUrl.value = aiConfig.baseUrl;
      aiCfgModel.value = aiConfig.model;
      aiCfgAsrModel.value = aiConfig.asrModel;
    }
    aiCfgTestResult.textContent = '';
  });

  btnAiKeyToggle.addEventListener('click', () => {
    const isHidden = aiCfgApiKey.type === 'password';
    aiCfgApiKey.type = isHidden ? 'text' : 'password';
    btnAiKeyToggle.textContent = isHidden ? '🙈' : '👁️';
  });

  btnAiCfgSave.addEventListener('click', () => {
    const draft = readDraftAiConfig();
    const urlCheck = validateAiBaseUrl(draft.baseUrl);
    if (!urlCheck.ok) {
      showToast(urlCheck.error, true);
      return;
    }
    if (!draft.apiKey) {
      showToast('请填写 API Key', true);
      return;
    }
    if (isCrossOriginReusedSavedKey(draft.apiKey, urlCheck.url)) {
      showToast('检测到接口域名已变更，请重新填写新接口对应的 API Key（防止旧密钥外发）', true);
      aiCfgApiKey.value = '';
      aiCfgApiKey.focus();
      return;
    }
    if (!draft.model) {
      showToast('请填写对话模型名称', true);
      return;
    }
    aiConfig = { ...draft, baseUrl: urlCheck.url };
    const saved = saveAiByokConfig(aiConfig);
    renderAiChatUI();
    renderConnectionState();
    closeAiConfigDrawer();
    if (saved) {
      showToast('AI 配置已保存在本机');
    } else {
      showToast('配置仅本次会话生效（本机存储受限，刷新后需重填）', true);
    }
  });

  btnAiCfgTest.addEventListener('click', async () => {
    const draft = readDraftAiConfig();
    const urlCheck = validateAiBaseUrl(draft.baseUrl);
    if (!urlCheck.ok) {
      aiCfgTestResult.textContent = `❌ ${urlCheck.error}`;
      return;
    }
    if (!draft.apiKey || !draft.model) {
      aiCfgTestResult.textContent = '❌ 请先填写 API Key 和对话模型';
      return;
    }
    if (isCrossOriginReusedSavedKey(draft.apiKey, urlCheck.url)) {
      aiCfgTestResult.textContent = '❌ 接口域名已变更，请先替换为新接口的 API Key 再测试';
      aiCfgApiKey.value = '';
      aiCfgApiKey.focus();
      return;
    }
    if (aiCfgTestAbort) aiCfgTestAbort.abort();
    const ctrl = new AbortController();
    aiCfgTestAbort = ctrl;
    btnAiCfgTest.disabled = true;
    btnAiCfgTest.textContent = '⏳ 测试中...';
    aiCfgTestResult.textContent = '正在直连模型接口测试...';
    try {
      const res = await testAiConnection({ ...draft, baseUrl: urlCheck.url }, { signal: ctrl.signal });
      aiCfgTestResult.textContent = `✅ 连接成功（${res.latencyMs}ms，回复：${res.replyPreview}）`;
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), draft.apiKey);
      aiCfgTestResult.textContent = `❌ ${safeMsg}`;
    } finally {
      if (aiCfgTestAbort === ctrl) {
        aiCfgTestAbort = null;
        btnAiCfgTest.disabled = false;
        btnAiCfgTest.textContent = '🔌 测试连通';
      }
    }
  });

  btnAiCfgClear.addEventListener('click', () => {
    if (aiCfgTestAbort) {
      aiCfgTestAbort.abort();
      aiCfgTestAbort = null;
      btnAiCfgTest.disabled = false;
      btnAiCfgTest.textContent = '🔌 测试连通';
    }
    clearAiByokConfig();
    aiConfig = createDefaultAiConfig('dashscope');
    aiCfgProvider.value = aiConfig.provider;
    aiCfgBaseUrl.value = aiConfig.baseUrl;
    aiCfgApiKey.value = '';
    aiCfgApiKey.type = 'password';
    btnAiKeyToggle.textContent = '👁️';
    aiCfgModel.value = aiConfig.model;
    aiCfgAsrModel.value = aiConfig.asrModel;
    aiCfgWiggle.checked = false;
    aiCfgProviderHint.textContent = getProviderPreset(aiConfig.provider).hint;
    aiCfgTestResult.textContent = '已清除本机保存的 AI 配置与 API Key';
    renderAiChatUI();
    renderConnectionState();
    showToast('已清除本机 AI 配置');
  });

  document.getElementById('btn-ai-config')!.addEventListener('click', openAiConfigDrawer);
  document.getElementById('btn-ai-quick-setup')!.addEventListener('click', openAiConfigDrawer);
  document.getElementById('btn-close-ai-config')!.addEventListener('click', closeAiConfigDrawer);
  aiConfigBackdrop.addEventListener('click', (e) => {
    if (e.target === aiConfigBackdrop) closeAiConfigDrawer();
  });

  document.getElementById('btn-ai-clear')!.addEventListener('click', () => {
    holdTalkGen++;
    voiceRecorder.cancel();
    resetHoldTalkButton();
    aiChat.clearHistory(aiHardware);
    showToast('已清空 AI 对话历史');
  });

  btnAiStop.addEventListener('click', () => {
    if (stopAiChat({ sendResetIfSafe: true })) {
      showToast('已停止 AI 对话与播报');
    }
  });

  async function submitAiText(raw: string) {
    const text = raw.trim();
    if (!text) return;
    if (!isAiConfigReady(aiConfig)) {
      showToast('请先配置 AI Key', true);
      openAiConfigDrawer();
      return;
    }
    aiTextInput.value = '';
    aiFlowEpoch++;
    holdTalkGen++;
    voiceRecorder.cancel();
    resetHoldTalkButton();
    stopAllMusic();
    const wasSeqRunning = runner.isRunning;
    if (wasSeqRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    if (wasSeqRunning || controller.isDriving) {
      resetDriveControl();
      if (controller.state === 'connected') {
        void controller.ensureStopped(true).catch(() => {});
      }
    }
    stopLongTts({ sendResetIfSafe: true });
    try {
      await aiChat.sendText(text, aiConfig, aiHardware);
    } catch (err) {
      const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), aiConfig.apiKey);
      showToast(safeMsg, true);
    }
  }

  btnAiSend.addEventListener('click', () => {
    const txt = aiTextInput.value.trim();
    if (!txt) {
      showToast('请输入想问小帮 R1 的问题');
      return;
    }
    void submitAiText(txt);
  });

  aiTextInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const txt = aiTextInput.value.trim();
      if (!txt) return;
      void submitAiText(txt);
    }
  });

  async function submitRecordedBlob(blob: Blob, expectedHoldGen: number, expectedChatEpoch: number) {
    if (expectedHoldGen !== holdTalkGen || aiChat.currentEpoch !== expectedChatEpoch) {
      return;
    }
    try {
      await aiChat.sendVoiceBlob(blob, aiConfig, aiHardware);
    } catch (err) {
      const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), aiConfig.apiKey);
      showToast(safeMsg, true);
    }
  }

  btnAiHoldTalk.addEventListener('contextmenu', (e) => e.preventDefault());
  btnAiHoldTalk.addEventListener('click', () => {
    if (!isAiConfigReady(aiConfig)) {
      showToast('请先配置 AI Key 再使用按住说话', true);
      openAiConfigDrawer();
      return;
    }
    if (!voiceRecorder.isSupported) {
      showToast('当前环境不支持网页麦克风（如 HTTP 桥接），请点底部输入框使用系统输入法语音');
      aiTextInput.focus();
      return;
    }
    if (!canUseVoiceAsr(aiConfig)) {
      showToast('当前服务商不含语音转写，请直接点底部输入框用系统输入法语音输入');
      aiTextInput.focus();
      return;
    }
  });
  btnAiHoldTalk.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) {
      return;
    }
    if (!isAiConfigReady(aiConfig) || !voiceRecorder.isSupported || !canUseVoiceAsr(aiConfig)) {
      return;
    }
    e.preventDefault();
    if (holdTalkPointerId !== null) return;

    aiFlowEpoch++;
    stopAllMusic();
    const wasSeqRunning = runner.isRunning;
    if (wasSeqRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    if (wasSeqRunning || controller.isDriving) {
      resetDriveControl();
      if (controller.state === 'connected') {
        void controller.ensureStopped(true).catch(() => {});
      }
    }
    stopLongTts({ sendResetIfSafe: true });

    const myHoldGen = ++holdTalkGen;
    holdTalkPointerId = e.pointerId;
    recordElapsedMs = 0;
    try {
      btnAiHoldTalk.setPointerCapture(e.pointerId);
    } catch {}
    aiChat.setRecordingState(true, aiHardware);
    const myChatEpoch = aiChat.currentEpoch;

    void voiceRecorder
      .start({
        onTick: (ms) => {
          if (myHoldGen !== holdTalkGen || aiChat.currentEpoch !== myChatEpoch) return;
          updateRecordingTickUI(ms);
        },
        onAutoStop: (res) => {
          if (myHoldGen !== holdTalkGen || aiChat.currentEpoch !== myChatEpoch) return;
          resetHoldTalkButton();
          aiChat.setRecordingState(false);
          if (res?.blob) {
            showToast('已达 30 秒录音上限，自动发送识别');
            void submitRecordedBlob(res.blob, myHoldGen, myChatEpoch);
          } else if (voiceRecorder.lastStopReason === 'empty') {
            showToast('未录到有效声音，请检查麦克风后重试', true);
          } else if (voiceRecorder.lastStopReason === 'error' || voiceRecorder.lastStopReason === 'timeout') {
            showToast('录音未能正常结束，请重试', true);
          }
        },
        onError: (err) => {
          if (myHoldGen !== holdTalkGen) return;
          holdTalkGen++;
          resetHoldTalkButton();
          if (aiChat.currentEpoch === myChatEpoch) {
            aiChat.setRecordingState(false);
          }
          showToast(redactSecret(err.message, aiConfig.apiKey), true);
        },
      })
      .catch((err) => {
        if (myHoldGen !== holdTalkGen) return;
        resetHoldTalkButton();
        if (aiChat.currentEpoch === myChatEpoch) {
          aiChat.setRecordingState(false);
        }
        const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), aiConfig.apiKey);
        showToast(safeMsg, true);
      });
  });

  const finishHoldTalk = async (e: PointerEvent, cancelled: boolean) => {
    if (holdTalkPointerId !== e.pointerId) return;
    e.preventDefault();
    const myHoldGen = holdTalkGen;
    const myChatEpoch = aiChat.currentEpoch;
    resetHoldTalkButton();
    if (cancelled) {
      holdTalkGen++;
      voiceRecorder.cancel();
      if (aiChat.currentEpoch === myChatEpoch) {
        aiChat.setRecordingState(false);
      }
      return;
    }
    const recorded = await voiceRecorder.stop();
    if (myHoldGen !== holdTalkGen || aiChat.currentEpoch !== myChatEpoch) {
      return;
    }
    aiChat.setRecordingState(false);
    if (!recorded?.blob) {
      if (voiceRecorder.lastStopReason === 'not_started') {
        holdTalkGen++;
        showToast('请授予麦克风权限后再按住说话');
      } else if (voiceRecorder.lastStopReason === 'too_short') {
        showToast('说话时间太短，请按住说话再松手');
      } else if (voiceRecorder.lastStopReason === 'error' || voiceRecorder.lastStopReason === 'timeout') {
        showToast('录音未能正常结束，请重试', true);
      }
      return;
    }
    void submitRecordedBlob(recorded.blob, myHoldGen, myChatEpoch);
  };

  btnAiHoldTalk.addEventListener('pointerup', (e) => void finishHoldTalk(e, false));
  btnAiHoldTalk.addEventListener('pointercancel', (e) => void finishHoldTalk(e, true));
  btnAiHoldTalk.addEventListener('lostpointercapture', (e) => {
    if (holdTalkPointerId === e.pointerId && voiceRecorder.isRecording) {
      void finishHoldTalk(e, true);
    }
  });

  // Collapsible Native Hardware AI Helper (0x40 -> 0x49 -> 0x48 -> 0x42 + role; physical button still required)
  const AI_ROLE_IDS = [0, 1, 2, 3, 4, 5] as const;

  const nativeAiDetails = document.getElementById('native-ai-details') as HTMLDetailsElement;

  function syncAiControls() {
    btnAiChat.disabled = aiBusy;
    btnAiUnlock.disabled = aiBusy;
    btnAiExit.disabled = aiBusy;
    btnRunSeq.disabled = runner.isRunning || aiBusy || seqSteps.length === 0;
    if (aiBusy) {
      btnAiChat.textContent = '⏳ 正在发送官方序列...';
    } else {
      btnAiChat.textContent = `🚀 一键预设官方角色 ${aiRoleId} (0x40→0x49→0x48→0x42)`;
    }
    aiStatusBadge.textContent =
      aiTurnCount > 0
        ? `已预置角色 ${aiRoleId}`
        : aiUnlockedThisConn
          ? '已解锁 0x48'
          : nativeAiDetails.open
            ? '收起'
            : '展开';
  }

  nativeAiDetails.addEventListener('toggle', () => syncAiControls());

  function renderAiRoleChips() {
    aiRoleChipsEl.innerHTML = AI_ROLE_IDS.map(
      (id) =>
        `<button class="chip ${id === aiRoleId ? 'active' : ''}" data-ai-role="${id}">角色 ${id}${id === 1 ? '（官方默认）' : ''}</button>`
    ).join('');
    aiRoleChipsEl.querySelectorAll<HTMLButtonElement>('[data-ai-role]').forEach((b) => {
      b.addEventListener('click', () => {
        if (aiBusy) return;
        aiRoleId = Number(b.dataset.aiRole);
        saveAiRoleId(aiRoleId);
        renderAiRoleChips();
        syncAiControls();
      });
    });
  }

  btnAiChat.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    if (aiBusy) return;
    const myAiEpoch = ++aiFlowEpoch;
    const wasSeqRunning = runner.isRunning;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    if (wasSeqRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    aiBusy = true;
    syncAiControls();
    try {
      const forceStop = controller.isDriving || wasSeqRunning;
      const waitStep = () => new Promise<void>((res) => setTimeout(res, 120));
      await controller.resetRobot(forceStop);
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      await waitStep();
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      await controller.startR1(false);
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      await waitStep();
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      await controller.unlockAi(false);
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      aiUnlockedThisConn = true;
      await waitStep();
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      await controller.openAiChat(aiRoleId, false);
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      aiTurnCount++;
      aiChatHint.textContent = `已按官方顺序发送 0x40→0x49→0x48→0x42（角色 ${aiRoleId}）。请查看上方 FF02 回包状态，并短按小帮 R1 机身实体 AI 键开始原生对话。`;
      showToast(`已预置官方角色 ${aiRoleId}，请按机身 AI 键开麦`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      aiBusy = false;
      syncAiControls();
    }
  });

  btnAiUnlock.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    if (aiBusy) return;
    const myAiEpoch = ++aiFlowEpoch;
    const wasSeqRunning = runner.isRunning;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    if (wasSeqRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    aiBusy = true;
    syncAiControls();
    try {
      await controller.unlockAi(controller.isDriving || wasSeqRunning);
      if (myAiEpoch !== aiFlowEpoch || controller.state !== 'connected') return;
      aiUnlockedThisConn = true;
      showToast('已发送解锁 AI 模式 (0x48)');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      aiBusy = false;
      syncAiControls();
    }
  });

  btnAiExit.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    if (aiBusy) return;
    aiFlowEpoch++;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    if (runner.isRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    aiBusy = true;
    syncAiControls();
    try {
      await controller.resetRobot();
      aiUnlockedThisConn = false;
      aiTurnCount = 0;
      aiChatHint.textContent =
        '已复位小车 (0x40)。如需使用原生机身 AI，可点上方按钮重新预设角色后再按机身实体键。';
      showToast('已复位小车 (0x40)');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      aiBusy = false;
      syncAiControls();
    }
  });

  // Voice panel (long TTS with BluFi fragmentation + punctuation segmentation + stop)
  function renderTtsProgress(p: LongTtsProgress) {
    if (p.active) {
      ttsProgressBar.style.display = 'flex';
      ttsProgressLabel.textContent = `正在播报第 ${p.currentIndex}/${p.total} 段`;
      const pct = Math.min(100, Math.max(8, Math.round((p.currentIndex / Math.max(1, p.total)) * 100)));
      ttsProgressFill.style.width = `${pct}%`;
      ttsProgressPreview.textContent = p.currentText;
      btnSpeak.textContent = '🗣️ 重新播报';
    } else {
      ttsProgressBar.style.display = 'none';
      ttsProgressFill.style.width = '0%';
      ttsProgressPreview.textContent = '';
      btnSpeak.textContent = '🗣️ 发送播报';
    }
  }

  longTts.onProgress(renderTtsProgress);

  function updateTtsCounter() {
    const trimmed = ttsInput.value.trim();
    const chars = countCodePoints(trimmed);
    const over = chars > MAX_LONG_TTS_CHARS;
    if (chars === 0) {
      ttsBytesEl.textContent = `0 / ${MAX_LONG_TTS_CHARS} 字 · 0 段`;
    } else if (over) {
      ttsBytesEl.textContent = `${chars} / ${MAX_LONG_TTS_CHARS} 字（超出上限）`;
    } else {
      const { segments, totalSec } = estimateTotalLongSpeakSec(trimmed, { voice: selectedVoice });
      const segInfo =
        segments.length > 1
          ? `预计 ${segments.length} 段 · 约 ${Math.round(totalSec)}s`
          : `1 段 · ${utf8ByteLength(trimmed)} 字节`;
      ttsBytesEl.textContent = `${chars} / ${MAX_LONG_TTS_CHARS} 字 · ${segInfo}`;
    }
    ttsBytesEl.classList.toggle('byte-over', over);
    btnSpeak.disabled = chars === 0 || over;
  }

  async function doSpeak(text: string) {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      showToast('播报文本不能为空', true);
      return;
    }
    const chars = countCodePoints(trimmed);
    if (chars > MAX_LONG_TTS_CHARS) {
      showToast(`长文本超出 ${MAX_LONG_TTS_CHARS} 字上限（当前 ${chars} 字）`, true);
      return;
    }
    aiFlowEpoch++;
    stopAiChat();
    let totalSegments = 0;
    try {
      const result = await longTts.play(
        trimmed,
        selectedVoice,
        async (seg, voice) => {
          await controller.speak(seg, voice);
        },
        {
          onSegmentSent: ({ index, total }) => {
            totalSegments = total;
            if (index === 1) {
              if (total > 1) {
                showToast(`开始长语音连播（共 ${total} 段）`);
              } else {
                showToast(`已发送播报：${trimmed.slice(0, 12)}`);
              }
            }
          },
        }
      );
      if (result === 'completed' && totalSegments > 1) {
        showToast(`长语音连播完成（共 ${totalSegments} 段）`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  ttsInput.addEventListener('input', updateTtsCounter);
  btnSpeak.addEventListener('click', () => void doSpeak(ttsInput.value));
  btnStopSpeak.addEventListener('click', () => {
    if (stopLongTts({ sendResetIfSafe: true })) {
      showToast('已停止播报');
    }
  });

  document.getElementById('btn-save-phrase')!.addEventListener('click', () => {
    const text = ttsInput.value.trim();
    if (!text) {
      showToast('请先输入快捷语内容', true);
      return;
    }
    const bytes = utf8ByteLength(text);
    if (bytes > SAFE_TTS_SEGMENT_BYTES) {
      showToast(`快捷语超过 ${SAFE_TTS_SEGMENT_BYTES} 字节上限`, true);
      return;
    }
    if (DEFAULT_PHRASES.includes(text) || customPhrases.includes(text)) {
      showToast('该快捷语已存在');
      return;
    }
    customPhrases = [text, ...customPhrases].slice(0, 12);
    saveCustomPhrases(customPhrases);
    renderPhrases();
    showToast('已保存到快捷短语');
  });

  function renderVoices() {
    voiceChipsEl.innerHTML = VOICES.map(
      (v) =>
        `<button class="chip ${v.id === selectedVoice ? 'active' : ''}" data-voice="${v.id}">${v.label} · ${v.desc}</button>`
    ).join('');
    voiceChipsEl.querySelectorAll<HTMLButtonElement>('[data-voice]').forEach((b) => {
      b.addEventListener('click', () => {
        selectedVoice = b.dataset.voice!;
        saveVoice(selectedVoice);
        renderVoices();
        updateTtsCounter();
      });
    });
  }

  function renderPhrases() {
    const presetsHtml = DEFAULT_PHRASES.map(
      (p) =>
        `<button class="chip" data-phrase="${escapeHtml(p)}" title="${escapeHtml(p)}"><span class="chip-text">${escapeHtml(p)}</span></button>`
    ).join('');
    const customHtml = customPhrases
      .map(
        (p, idx) =>
          `<span class="chip" data-phrase="${escapeHtml(p)}" title="${escapeHtml(p)}"><span class="chip-text">${escapeHtml(p)}</span><button class="chip-del" data-del-phrase="${idx}" aria-label="删除">×</button></span>`
      )
      .join('');
    phraseChipsEl.innerHTML = presetsHtml + customHtml;

    phraseChipsEl.querySelectorAll<HTMLElement>('[data-phrase]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).dataset.delPhrase !== undefined) return;
        const txt = el.dataset.phrase!;
        ttsInput.value = txt;
        updateTtsCounter();
        void doSpeak(txt);
      });
    });
    phraseChipsEl.querySelectorAll<HTMLButtonElement>('[data-del-phrase]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.delPhrase);
        customPhrases.splice(idx, 1);
        saveCustomPhrases(customPhrases);
        renderPhrases();
      });
    });
  }

  // Matrix panel
  brightnessSlider.addEventListener('input', () => {
    matrixBrightness = Number(brightnessSlider.value);
    brightnessVal.textContent = String(matrixBrightness);
  });

  document.getElementById('btn-scroll-text')!.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    try {
      await controller.scrollText(scrollTextInput.value, matrixBrightness);
      showToast('已发送滚动文字');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  });

  document.getElementById('btn-clear-screen')!.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    try {
      await controller.clearScreen();
      showToast('已清屏');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  });

  function renderPresetFaces() {
    faceGridEl.innerHTML = PRESET_FACES.map(
      (f) => `<button class="face-btn" data-face="${f.id}">${f.icon} ${f.name}</button>`
    ).join('');
    faceGridEl.querySelectorAll<HTMLButtonElement>('[data-face]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const face = PRESET_FACES.find((f) => f.id === btn.dataset.face);
        if (!face) return;
        matrixGrid = asciiToGrid(face.art);
        saveMatrixGrid(matrixGrid);
        renderMatrixGrid();
        if (controller.state === 'connected') {
          try {
            await controller.sendBitmap(matrixGrid, matrixBrightness);
            showToast(`已显示：${face.name}`);
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), true);
          }
        } else {
          showToast(`已载入「${face.name}」到画板，请先连接小帮 R1 推送显示`);
        }
      });
    });
  }

  function renderMatrixGrid() {
    const cells: string[] = [];
    for (let y = 0; y < MATRIX_ROWS; y++) {
      for (let x = 0; x < MATRIX_COLS; x++) {
        cells.push(
          `<div class="led-cell ${matrixGrid[y][x] ? 'on' : ''}" data-x="${x}" data-y="${y}"></div>`
        );
      }
    }
    matrixGridEl.innerHTML = cells.join('');
  }

  let paintingPointerId: number | null = null;
  let paintValue = true;

  const paintCellAt = (clientX: number, clientY: number) => {
    const target = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
    if (!target || !target.classList.contains('led-cell')) return;
    const x = Number(target.dataset.x);
    const y = Number(target.dataset.y);
    if (Number.isNaN(x) || Number.isNaN(y)) return;
    if (matrixGrid[y][x] !== paintValue) {
      matrixGrid[y][x] = paintValue;
      target.classList.toggle('on', paintValue);
    }
  };

  matrixGridEl.addEventListener('pointerdown', (e) => {
    if (paintingPointerId !== null) return;
    const target = (e.target as HTMLElement).closest<HTMLElement>('.led-cell');
    if (!target) return;
    e.preventDefault();
    paintingPointerId = e.pointerId;
    try {
      matrixGridEl.setPointerCapture(e.pointerId);
    } catch {}
    const x = Number(target.dataset.x);
    const y = Number(target.dataset.y);
    paintValue = !matrixGrid[y][x];
    matrixGrid[y][x] = paintValue;
    target.classList.toggle('on', paintValue);
  });
  matrixGridEl.addEventListener('pointermove', (e) => {
    if (e.pointerId !== paintingPointerId) return;
    e.preventDefault();
    paintCellAt(e.clientX, e.clientY);
  });
  const endPaint = (e: PointerEvent) => {
    if (e.pointerId !== paintingPointerId) return;
    const pid = paintingPointerId;
    paintingPointerId = null;
    try {
      if (matrixGridEl.hasPointerCapture(pid)) {
        matrixGridEl.releasePointerCapture(pid);
      }
    } catch {}
    saveMatrixGrid(matrixGrid);
  };
  matrixGridEl.addEventListener('pointerup', endPaint);
  matrixGridEl.addEventListener('pointercancel', endPaint);
  matrixGridEl.addEventListener('lostpointercapture', endPaint);
  matrixGridEl.addEventListener('contextmenu', (e) => e.preventDefault());

  document.getElementById('btn-send-bitmap')!.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    try {
      await controller.sendBitmap(matrixGrid, matrixBrightness);
      showToast('已推送自定义图案');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  });
  document.getElementById('btn-clear-bitmap')!.addEventListener('click', () => {
    matrixGrid = createEmptyGrid();
    saveMatrixGrid(matrixGrid);
    renderMatrixGrid();
  });
  document.getElementById('btn-invert-bitmap')!.addEventListener('click', () => {
    matrixGrid = cloneGrid(matrixGrid).map((row) => row.map((v) => !v));
    saveMatrixGrid(matrixGrid);
    renderMatrixGrid();
  });

  // Sequencer panel
  const dirLabelMap: Record<MoveDirection, string> = {
    forward: '前进',
    backward: '后退',
    left: '原地左转',
    right: '原地右转',
    arc_left: '左弧滑步',
    arc_right: '右弧滑步',
  };

  function musicTrackLabel(id: MusicTrackId): string {
    const t = MUSIC_TRACKS.find((x) => x.id === id) ?? MUSIC_TRACKS[0];
    return `${t.icon} ${t.name}`;
  }

  function persistSeqDraft() {
    if (!saveSequenceSteps(seqSteps)) {
      showToast('本机存储空间不足，部分步骤可能未保存', true);
    }
    saveSequenceMeta({ name: seqName, bgmId: seqBgmId });
  }

  function stepSummary(s: SequenceStep): { title: string; sub: string } {
    if (s.type === 'move') {
      return {
        title: `🚗 ${dirLabelMap[s.direction]}`,
        sub: `速度 ${s.speed} · 持续 ${s.durationSec}s`,
      };
    }
    if (s.type === 'speak') {
      const vLabel = VOICES.find((v) => v.id === s.voice)?.label || s.voice;
      return {
        title: `🗣️ ${s.text}`,
        sub: `音色 ${vLabel} · 等待 ${s.waitSec}s`,
      };
    }
    if (s.type === 'face') {
      const f = PRESET_FACES.find((x) => x.id === s.faceId);
      return {
        title: `✨ 表情：${f ? `${f.icon} ${f.name}` : s.faceId}`,
        sub: `亮度 ${s.brightness}`,
      };
    }
    if (s.type === 'text') {
      return {
        title: `🔤 滚字：${s.message}`,
        sub: `亮度 ${s.brightness} · 等待 ${s.waitSec}s`,
      };
    }
    return { title: `⏱️ 等待 ${s.durationSec}s`, sub: '暂停节奏' };
  }

  function syncMusicControls() {
    const running = runner.isRunning;
    const previewing = danceMusic.mode === 'preview';
    seqBgmSelect.value = seqBgmId;
    seqBgmSelect.disabled = running;
    btnPreviewBgm.disabled = running || seqBgmId === 'none';
    btnPreviewBgm.textContent = previewing ? '⏹ 停试听' : '🎵 试听';
    btnPreviewBgm.classList.toggle('btn-outline-danger', previewing);

    seqSafetyHint.classList.toggle('speaking', running && seqSpeaking);
    seqSafetyHint.textContent =
      running && seqSpeaking
        ? '🗣️ 正在等待小车说话（伴舞已自动压低音量；若无声请确认 R1 已连 Wi-Fi）'
        : '⚠️ 长舞请放地面空旷处，勿放高桌面；伴舞音乐由本机扬声器离线播放，小车说话时自动压低音量。';
  }

  danceMusic.onStateChange(() => syncMusicControls());

  function renderSaveConflict() {
    if (!pendingOverwriteName) {
      seqConflictHost.innerHTML = '';
      return;
    }
    seqConflictHost.innerHTML = `
      <div class="seq-conflict-bar">
        <span>已存在同名节目「<strong>${escapeHtml(pendingOverwriteName)}</strong>」：</span>
        <button class="btn btn-primary btn-sm" id="btn-conflict-overwrite">覆盖更新</button>
        <button class="btn btn-sm" id="btn-conflict-copy">另存副本</button>
        <button class="btn btn-sm" id="btn-conflict-cancel">取消</button>
      </div>
    `;
    document.getElementById('btn-conflict-overwrite')!.addEventListener('click', () => {
      if (pendingOverwriteName) commitSaveProgram(pendingOverwriteName, 'overwrite');
    });
    document.getElementById('btn-conflict-copy')!.addEventListener('click', () => {
      if (pendingOverwriteName) commitSaveProgram(pendingOverwriteName, 'copy');
    });
    document.getElementById('btn-conflict-cancel')!.addEventListener('click', () => {
      pendingOverwriteName = null;
      renderSaveConflict();
    });
  }

  function commitSaveProgram(rawName: string, modeOpt: 'overwrite' | 'copy' | 'new') {
    const cleanSteps = sanitizeSteps(seqSteps);
    if (cleanSteps.length === 0) {
      showToast('当前编排为空，请先添加步骤或载入预设', true);
      return;
    }
    const baseName = sanitizeProgramName(rawName);
    if (!baseName) {
      showToast('请先输入节目名称', true);
      return;
    }

    const existingIdx = savedPrograms.findIndex((p) => p.name === baseName);
    let finalName = baseName;
    let nextList = savedPrograms.slice();

    if (modeOpt === 'overwrite' && existingIdx >= 0) {
      nextList[existingIdx] = {
        ...nextList[existingIdx],
        name: finalName,
        bgmId: seqBgmId,
        steps: cleanSteps.map((s) => ({ ...s, id: makeStepId() })),
        updatedAt: Date.now(),
      };
    } else {
      if (nextList.length >= MAX_SAVED_PROGRAMS) {
        showToast(`最多保存 ${MAX_SAVED_PROGRAMS} 套节目，请先删除不需要的旧节目`, true);
        return;
      }
      if (modeOpt === 'copy' || existingIdx >= 0) {
        finalName = makeUniqueCopyName(
          baseName,
          nextList.map((p) => p.name)
        );
      }
      nextList.unshift({
        id: `prog_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name: finalName,
        bgmId: seqBgmId,
        steps: cleanSteps.map((s) => ({ ...s, id: makeStepId() })),
        updatedAt: Date.now(),
      });
    }

    if (!saveSavedPrograms(nextList)) {
      showToast('保存失败：本机存储空间已满，请先清理部分旧节目', true);
      return;
    }
    savedPrograms = loadSavedPrograms();
    seqName = finalName;
    seqNameInput.value = seqName;
    pendingOverwriteName = null;
    persistSeqDraft();
    renderSaveConflict();
    renderProgramLibrary();
    showToast(modeOpt === 'overwrite' ? `已覆盖保存「${finalName}」` : `已保存节目「${finalName}」`);
  }

  function loadProgramIntoEditor(name: string, bgmId: MusicTrackId, steps: readonly SequenceStep[]) {
    if (runner.isRunning) return;
    stopPreviewMusicOnly();
    seqSteps = steps.map((s) => ({ ...s, id: makeStepId() }));
    seqName = sanitizeProgramName(name) || '我的编排';
    seqBgmId = bgmId;
    seqNameInput.value = seqName;
    pendingOverwriteName = null;
    persistSeqDraft();
    renderSaveConflict();
    renderProgramLibrary();
    renderSeqList();
    syncMusicControls();
    const sec = estimateSequenceDurationSec(seqSteps);
    showToast(`已载入「${seqName}」（约 ${sec}s · ${musicTrackLabel(seqBgmId)}）`);
  }

  function renderProgramLibrary() {
    const running = runner.isRunning;

    builtinPresetsGrid.innerHTML = BUILTIN_PROGRAM_LIST.map((p) => {
      const sec = Math.round(estimateSequenceDurationSec(p.steps));
      const isActive = seqName === p.name && seqBgmId === p.bgmId;
      return `
        <button class="preset-card ${isActive ? 'active' : ''}" data-builtin-id="${escapeHtml(p.id)}" ${running ? 'disabled' : ''}>
          <span class="preset-card-title">${escapeHtml(p.icon)} ${escapeHtml(p.name)}</span>
          <span class="preset-card-sub">约 ${sec}s · ${escapeHtml(musicTrackLabel(p.bgmId))}</span>
        </button>
      `;
    }).join('');

    builtinPresetsGrid.querySelectorAll<HTMLButtonElement>('[data-builtin-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = BUILTIN_PROGRAMS[btn.dataset.builtinId!];
        if (!preset) return;
        loadProgramIntoEditor(preset.name, preset.bgmId, preset.steps);
      });
    });

    savedProgramsTitle.textContent = `⭐ 我保存的节目 (${savedPrograms.length}/${MAX_SAVED_PROGRAMS})`;
    if (savedPrograms.length === 0) {
      savedProgramsList.innerHTML = `<div class="hint" style="padding:4px 2px">还没有保存的节目，调好步骤后点上方「💾 保存节目」即可加入快捷载入。</div>`;
      return;
    }

    savedProgramsList.innerHTML = savedPrograms
      .map((p) => {
        const sec = Math.round(estimateSequenceDurationSec(p.steps));
        const isActive = seqName === p.name && seqBgmId === p.bgmId;
        return `
          <div class="saved-prog-item ${isActive ? 'active' : ''}">
            <button class="saved-prog-load" data-saved-load="${escapeHtml(p.id)}" ${running ? 'disabled' : ''}>
              <span class="preset-card-title">📁 ${escapeHtml(p.name)}</span>
              <span class="preset-card-sub">${p.steps.length} 步 · 约 ${sec}s · ${escapeHtml(musicTrackLabel(p.bgmId))}</span>
            </button>
            <button class="btn btn-sm btn-outline-danger" data-saved-del="${escapeHtml(p.id)}" ${running ? 'disabled' : ''} aria-label="删除节目">删除</button>
          </div>
        `;
      })
      .join('');

    savedProgramsList.querySelectorAll<HTMLButtonElement>('[data-saved-load]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const found = savedPrograms.find((p) => p.id === btn.dataset.savedLoad);
        if (!found) return;
        loadProgramIntoEditor(found.name, found.bgmId, found.steps);
      });
    });
    savedProgramsList.querySelectorAll<HTMLButtonElement>('[data-saved-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (runner.isRunning) return;
        const target = savedPrograms.find((p) => p.id === btn.dataset.savedDel);
        if (!target) return;
        const nextList = savedPrograms.filter((p) => p.id !== target.id);
        if (!saveSavedPrograms(nextList)) {
          showToast('删除失败，请稍后重试', true);
          return;
        }
        savedPrograms = loadSavedPrograms();
        if (pendingOverwriteName === target.name) {
          pendingOverwriteName = null;
          renderSaveConflict();
        }
        renderProgramLibrary();
        showToast(`已删除「${target.name}」`);
      });
    });
  }

  function syncSeqButtons() {
    const running = runner.isRunning;
    const totalSec = estimateSequenceDurationSec(seqSteps);
    seqSummaryBadge.textContent = `${seqSteps.length} 步 · 约 ${totalSec}s`;
    btnRunSeq.disabled = running || aiBusy || seqSteps.length === 0;
    btnAbortSeq.disabled = !running;
    btnSaveProgram.disabled = running || seqSteps.length === 0;
    seqNameInput.disabled = running;
    btnClearSeq.disabled = running;
    document.querySelectorAll<HTMLButtonElement>('#seq-toolbar [data-add]').forEach((b) => {
      b.disabled = running || seqSteps.length >= MAX_SEQUENCE_STEPS;
    });
    if (running) {
      if (addStepType !== null) {
        addStepType = null;
        renderAddStepForm();
      }
      if (pendingOverwriteName !== null) {
        pendingOverwriteName = null;
        renderSaveConflict();
      }
    }
    syncMusicControls();
    renderProgramLibrary();
  }

  function renderSeqList() {
    const running = runner.isRunning;
    if (seqSteps.length === 0) {
      seqListEl.innerHTML = `<div class="hint" style="text-align:center;padding:12px">还没有动作步骤，点下方按钮添加，或从上方快捷载入一套舞蹈预设。</div>`;
      syncSeqButtons();
      return;
    }
    seqListEl.innerHTML = seqSteps
      .map((s, i) => {
        const info = stepSummary(s);
        return `
          <div class="step-card ${activeSeqIndex === i ? 'running' : ''}">
            <span class="step-num">${i + 1}</span>
            <div class="step-body">
              <div class="step-title">${escapeHtml(info.title)}</div>
              <div class="step-sub">${escapeHtml(info.sub)}</div>
            </div>
            <div class="step-ops">
              <button class="btn btn-sm" data-move-up="${i}" ${running || i === 0 ? 'disabled' : ''}>↑</button>
              <button class="btn btn-sm" data-move-dn="${i}" ${running || i === seqSteps.length - 1 ? 'disabled' : ''}>↓</button>
              <button class="btn btn-sm btn-outline-danger" data-del-step="${i}" ${running ? 'disabled' : ''}>×</button>
            </div>
          </div>
        `;
      })
      .join('');

    if (activeSeqIndex !== null) {
      const runningCard = seqListEl.querySelector<HTMLElement>('.step-card.running');
      runningCard?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    seqListEl.querySelectorAll<HTMLButtonElement>('[data-move-up]').forEach((b) => {
      b.addEventListener('click', () => {
        if (runner.isRunning) return;
        const idx = Number(b.dataset.moveUp);
        if (idx <= 0) return;
        [seqSteps[idx - 1], seqSteps[idx]] = [seqSteps[idx], seqSteps[idx - 1]];
        persistSeqDraft();
        renderSeqList();
      });
    });
    seqListEl.querySelectorAll<HTMLButtonElement>('[data-move-dn]').forEach((b) => {
      b.addEventListener('click', () => {
        if (runner.isRunning) return;
        const idx = Number(b.dataset.moveDn);
        if (idx >= seqSteps.length - 1) return;
        [seqSteps[idx], seqSteps[idx + 1]] = [seqSteps[idx + 1], seqSteps[idx]];
        persistSeqDraft();
        renderSeqList();
      });
    });
    seqListEl.querySelectorAll<HTMLButtonElement>('[data-del-step]').forEach((b) => {
      b.addEventListener('click', () => {
        if (runner.isRunning) return;
        const idx = Number(b.dataset.delStep);
        seqSteps.splice(idx, 1);
        persistSeqDraft();
        renderSeqList();
      });
    });
    syncSeqButtons();
  }

  function renderAddStepForm() {
    if (!addStepType) {
      seqAddHost.innerHTML = '';
      return;
    }
    if (addStepType === 'move') {
      seqAddHost.innerHTML = `
        <div class="step-add-form">
          <div class="field-row">
            <label class="field-item"><span>方向</span>
              <select class="select-input" id="add-move-dir">
                <option value="forward">前进</option>
                <option value="backward">后退</option>
                <option value="left">原地左转</option>
                <option value="right">原地右转</option>
                <option value="arc_left">左弧滑步</option>
                <option value="arc_right">右弧滑步</option>
              </select>
            </label>
            <label class="field-item"><span>速度(20-100)</span>
              <input class="text-input" id="add-move-speed" type="number" min="20" max="100" value="${maxSpeed}" />
            </label>
            <label class="field-item"><span>持续(秒)</span>
              <input class="text-input" id="add-move-dur" type="number" step="0.1" min="0.1" max="10" value="0.5" />
            </label>
          </div>
          <div class="row">
            <button class="btn btn-primary btn-sm" id="btn-confirm-add">确认添加移动</button>
            <button class="btn btn-sm" id="btn-cancel-add">取消</button>
          </div>
        </div>
      `;
      document.getElementById('btn-confirm-add')!.addEventListener('click', () => {
        if (seqSteps.length >= MAX_SEQUENCE_STEPS) {
          showToast(`单个节目最多 ${MAX_SEQUENCE_STEPS} 个步骤`, true);
          return;
        }
        const dir = (document.getElementById('add-move-dir') as HTMLSelectElement)
          .value as MoveDirection;
        const spd = Number((document.getElementById('add-move-speed') as HTMLInputElement).value);
        const dur = Number((document.getElementById('add-move-dur') as HTMLInputElement).value);
        seqSteps.push({
          id: makeStepId(),
          type: 'move',
          direction: dir,
          speed: Math.max(20, Math.min(100, Math.round(spd || 55))),
          durationSec: Math.max(0.1, Math.min(10, Number((dur || 0.5).toFixed(2)))),
        });
        persistSeqDraft();
        addStepType = null;
        renderAddStepForm();
        renderSeqList();
      });
    } else if (addStepType === 'speak') {
      const defaultSpeak = '你真棒！';
      const defaultWait = estimateSpeakDurationSec(defaultSpeak);
      seqAddHost.innerHTML = `
        <div class="step-add-form">
          <label class="field-item"><span>播报台词（支持长文本，最多 ${MAX_LONG_TTS_CHARS} 字，自动分片分段连播）</span>
            <textarea class="textarea" id="add-speak-text" rows="2">${defaultSpeak}</textarea>
          </label>
          <div class="field-row">
            <label class="field-item"><span>音色</span>
              <select class="select-input" id="add-speak-voice">
                ${VOICES.map((v) => `<option value="${v.id}" ${v.id === selectedVoice ? 'selected' : ''}>${v.label}</option>`).join('')}
              </select>
            </label>
            <label class="field-item"><span>等待播完(秒)</span>
              <input class="text-input" id="add-speak-wait" type="number" step="0.5" min="0.5" max="600" value="${defaultWait}" />
            </label>
          </div>
          <div class="row">
            <button class="btn btn-primary btn-sm" id="btn-confirm-add">确认添加说话</button>
            <button class="btn btn-sm" id="btn-cancel-add">取消</button>
          </div>
        </div>
      `;
      const txtEl = document.getElementById('add-speak-text') as HTMLTextAreaElement;
      const voiceEl = document.getElementById('add-speak-voice') as HTMLSelectElement;
      const waitEl = document.getElementById('add-speak-wait') as HTMLInputElement;
      const syncSeqSpeakEstimate = () => {
        const val = txtEl.value.trim();
        if (!val) return;
        const segs = splitTextIntoTtsSegments(val, { voice: voiceEl.value });
        if (segs.length <= 1) {
          waitEl.value = String(estimateSpeakDurationSec(val));
        } else {
          const { totalSec } = estimateTotalLongSpeakSec(val, { voice: voiceEl.value });
          waitEl.value = String(Math.min(600, Math.ceil(totalSec)));
        }
      };
      txtEl.addEventListener('input', syncSeqSpeakEstimate);
      voiceEl.addEventListener('change', syncSeqSpeakEstimate);
      document.getElementById('btn-confirm-add')!.addEventListener('click', () => {
        if (seqSteps.length >= MAX_SEQUENCE_STEPS) {
          showToast(`单个节目最多 ${MAX_SEQUENCE_STEPS} 个步骤`, true);
          return;
        }
        const text = txtEl.value.trim();
        if (!text) {
          showToast('台词不能为空', true);
          return;
        }
        const chars = countCodePoints(text);
        if (chars > MAX_LONG_TTS_CHARS) {
          showToast(`台词超过 ${MAX_LONG_TTS_CHARS} 字上限（当前 ${chars} 字）`, true);
          return;
        }
        const voice = voiceEl.value;
        const parsedWait = Number(waitEl.value);
        const fallbackWait =
          splitTextIntoTtsSegments(text, { voice }).length > 1
            ? estimateTotalLongSpeakSec(text, { voice }).totalSec
            : estimateSpeakDurationSec(text);
        const waitSec = Math.max(
          0.5,
          Math.min(600, Number.isFinite(parsedWait) && parsedWait > 0 ? parsedWait : fallbackWait)
        );
        seqSteps.push({ id: makeStepId(), type: 'speak', text, voice, waitSec });
        persistSeqDraft();
        addStepType = null;
        renderAddStepForm();
        renderSeqList();
      });
    } else if (addStepType === 'face') {
      seqAddHost.innerHTML = `
        <div class="step-add-form">
          <select class="select-input" id="add-face-id">
            ${PRESET_FACES.map((f) => `<option value="${f.id}">${f.icon} ${f.name}</option>`).join('')}
          </select>
          <div class="row">
            <button class="btn btn-primary btn-sm" id="btn-confirm-add">确认添加表情</button>
            <button class="btn btn-sm" id="btn-cancel-add">取消</button>
          </div>
        </div>
      `;
      document.getElementById('btn-confirm-add')!.addEventListener('click', () => {
        if (seqSteps.length >= MAX_SEQUENCE_STEPS) {
          showToast(`单个节目最多 ${MAX_SEQUENCE_STEPS} 个步骤`, true);
          return;
        }
        const faceId = (document.getElementById('add-face-id') as HTMLSelectElement).value;
        seqSteps.push({ id: makeStepId(), type: 'face', faceId, brightness: matrixBrightness });
        persistSeqDraft();
        addStepType = null;
        renderAddStepForm();
        renderSeqList();
      });
    } else if (addStepType === 'text') {
      seqAddHost.innerHTML = `
        <div class="step-add-form">
          <div class="field-row">
            <label class="field-item" style="flex:2"><span>滚动文字（推荐英文/符号）</span>
              <input class="text-input" id="add-text-msg" value="HELLO" />
            </label>
            <label class="field-item"><span>停留(秒)</span>
              <input class="text-input" id="add-text-wait" type="number" step="0.5" min="0.5" max="20" value="2.5" />
            </label>
          </div>
          <div class="row">
            <button class="btn btn-primary btn-sm" id="btn-confirm-add">确认添加滚字</button>
            <button class="btn btn-sm" id="btn-cancel-add">取消</button>
          </div>
        </div>
      `;
      document.getElementById('btn-confirm-add')!.addEventListener('click', () => {
        if (seqSteps.length >= MAX_SEQUENCE_STEPS) {
          showToast(`单个节目最多 ${MAX_SEQUENCE_STEPS} 个步骤`, true);
          return;
        }
        const message = (document.getElementById('add-text-msg') as HTMLInputElement).value.trim();
        if (!message) {
          showToast('滚动文字不能为空', true);
          return;
        }
        const bytes = utf8ByteLength(message);
        if (bytes > MAX_PAYLOAD_BYTES - 2) {
          showToast(`滚动文字超过 ${MAX_PAYLOAD_BYTES - 2} 字节上限`, true);
          return;
        }
        const parsedWait = Number(
          (document.getElementById('add-text-wait') as HTMLInputElement).value
        );
        const waitSec = Math.max(0.5, Math.min(20, Number.isFinite(parsedWait) && parsedWait > 0 ? parsedWait : 2.5));
        seqSteps.push({
          id: makeStepId(),
          type: 'text',
          message,
          brightness: matrixBrightness,
          waitSec,
        });
        persistSeqDraft();
        addStepType = null;
        renderAddStepForm();
        renderSeqList();
      });
    } else if (addStepType === 'wait') {
      seqAddHost.innerHTML = `
        <div class="step-add-form">
          <label class="field-item"><span>等待时长(秒)</span>
            <input class="text-input" id="add-wait-sec" type="number" step="0.2" min="0.2" max="20" value="1.0" />
          </label>
          <div class="row">
            <button class="btn btn-primary btn-sm" id="btn-confirm-add">确认添加等待</button>
            <button class="btn btn-sm" id="btn-cancel-add">取消</button>
          </div>
        </div>
      `;
      document.getElementById('btn-confirm-add')!.addEventListener('click', () => {
        if (seqSteps.length >= MAX_SEQUENCE_STEPS) {
          showToast(`单个节目最多 ${MAX_SEQUENCE_STEPS} 个步骤`, true);
          return;
        }
        const dur = Number((document.getElementById('add-wait-sec') as HTMLInputElement).value);
        seqSteps.push({
          id: makeStepId(),
          type: 'wait',
          durationSec: Math.max(0.1, Math.min(20, Number((dur || 1).toFixed(2)))),
        });
        persistSeqDraft();
        addStepType = null;
        renderAddStepForm();
        renderSeqList();
      });
    }
    document.getElementById('btn-cancel-add')?.addEventListener('click', () => {
      addStepType = null;
      renderAddStepForm();
    });
  }

  seqNameInput.value = seqName;
  seqNameInput.addEventListener('input', () => {
    seqName = sanitizeProgramName(seqNameInput.value);
    pendingOverwriteName = null;
    renderSaveConflict();
    saveSequenceMeta({ name: seqName, bgmId: seqBgmId });
  });

  seqBgmSelect.addEventListener('change', () => {
    if (runner.isRunning) return;
    const nextBgm = seqBgmSelect.value as MusicTrackId;
    const wasPreviewing = danceMusic.mode === 'preview';
    seqBgmId = nextBgm;
    saveSequenceMeta({ name: seqName, bgmId: seqBgmId });
    if (wasPreviewing) {
      if (seqBgmId === 'none') {
        danceMusic.stop();
      } else {
        danceMusic.start(seqBgmId, 'preview');
      }
    }
    syncMusicControls();
    renderProgramLibrary();
  });

  btnPreviewBgm.addEventListener('click', () => {
    if (runner.isRunning) return;
    if (danceMusic.mode === 'preview') {
      danceMusic.stop();
      return;
    }
    if (seqBgmId === 'none') {
      showToast('请先选择一首伴舞音乐');
      return;
    }
    const token = danceMusic.start(seqBgmId, 'preview');
    if (!token) {
      showToast('当前环境不支持 Web Audio 播放', true);
    }
  });

  btnSaveProgram.addEventListener('click', () => {
    if (runner.isRunning) return;
    const name = sanitizeProgramName(seqNameInput.value || seqName);
    if (!name) {
      showToast('请先在左侧输入节目名称', true);
      seqNameInput.focus();
      return;
    }
    if (seqSteps.length === 0) {
      showToast('当前编排为空，请先添加步骤或载入预设', true);
      return;
    }
    const exists = savedPrograms.some((p) => p.name === name);
    if (exists) {
      pendingOverwriteName = name;
      renderSaveConflict();
      return;
    }
    commitSaveProgram(name, 'new');
  });

  document.querySelectorAll<HTMLButtonElement>('#seq-toolbar [data-add]').forEach((b) => {
    b.addEventListener('click', () => {
      if (runner.isRunning) return;
      if (seqSteps.length >= MAX_SEQUENCE_STEPS) {
        showToast(`单个节目最多 ${MAX_SEQUENCE_STEPS} 个步骤`, true);
        return;
      }
      addStepType = b.dataset.add as AddStepKind;
      renderAddStepForm();
    });
  });
  btnClearSeq.addEventListener('click', () => {
    if (runner.isRunning) return;
    seqSteps = [];
    persistSeqDraft();
    renderSeqList();
  });
  btnRunSeq.addEventListener('click', async () => {
    if (aiBusy) return;
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    const cleanSteps = sanitizeSteps(seqSteps);
    if (cleanSteps.length === 0) {
      showToast('没有可执行的有效步骤', true);
      return;
    }
    aiFlowEpoch++;
    stopAiChat();
    stopLongTts();
    const myRunGen = ++seqRunGen;
    // Synchronously unlock & start AudioContext inside user click gesture (Android WebView autoplay requirement)
    const musicToken = seqBgmId !== 'none' ? danceMusic.start(seqBgmId, 'program') : 0;
    if (seqBgmId === 'none') {
      stopAllMusic();
    }
    try {
      const promise = runner.run(cleanSteps, controller, {
        onStepChange: (idx) => {
          if (myRunGen !== seqRunGen) return;
          activeSeqIndex = idx;
          renderSeqList();
        },
        onSpeakStateChange: (speaking) => {
          if (myRunGen !== seqRunGen) return;
          seqSpeaking = speaking;
          if (musicToken) {
            danceMusic.setDucked(speaking, musicToken);
          }
          syncMusicControls();
        },
      });
      syncSeqButtons();
      const result = await promise;
      if (myRunGen === seqRunGen && result === 'completed') {
        showToast('节目运行完成！');
      }
    } catch (err) {
      if (myRunGen === seqRunGen) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      if (musicToken && danceMusic.currentToken === musicToken) {
        danceMusic.stop();
      }
      if (myRunGen === seqRunGen) {
        seqSpeaking = false;
        activeSeqIndex = null;
        renderSeqList();
      }
    }
  });
  btnAbortSeq.addEventListener('click', () => void triggerEstop('local'));

  // Settings Drawer
  const calInvLeft = document.getElementById('cal-inv-left') as HTMLInputElement;
  const calInvRight = document.getElementById('cal-inv-right') as HTMLInputElement;
  const calSwapLr = document.getElementById('cal-swap-lr') as HTMLInputElement;
  const calFlipX = document.getElementById('cal-flip-x') as HTMLInputElement;
  const calFlipY = document.getElementById('cal-flip-y') as HTMLInputElement;
  const btnPulseLeft = document.getElementById('btn-pulse-left') as HTMLButtonElement;
  const btnPulseRight = document.getElementById('btn-pulse-right') as HTMLButtonElement;
  const btnResetRobot = document.getElementById('btn-reset-robot') as HTMLButtonElement;

  const syncCalibrationInputs = () => {
    const mc = controller.getMotorCalibration();
    calInvLeft.checked = mc.invertLeft;
    calInvRight.checked = mc.invertRight;
    calSwapLr.checked = mc.swapLR;
    const xc = controller.getMatrixCalibration();
    calFlipX.checked = xc.flipX;
    calFlipY.checked = xc.flipY;
  };
  syncCalibrationInputs();

  const onMotorCalChange = () => {
    const next = {
      invertLeft: calInvLeft.checked,
      invertRight: calInvRight.checked,
      swapLR: calSwapLr.checked,
    };
    controller.setMotorCalibration(next);
    saveMotorCalibration(next);
  };
  calInvLeft.addEventListener('change', onMotorCalChange);
  calInvRight.addEventListener('change', onMotorCalChange);
  calSwapLr.addEventListener('change', onMotorCalChange);

  const onMatrixCalChange = () => {
    const next = { flipX: calFlipX.checked, flipY: calFlipY.checked };
    controller.setMatrixCalibration(next);
    saveMatrixCalibration(next);
  };
  calFlipX.addEventListener('change', onMatrixCalChange);
  calFlipY.addEventListener('change', onMatrixCalChange);

  const runPulse = async (wheel: 'left' | 'right') => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    if (pulseBusy) return;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    if (runner.isRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    pulseBusy = true;
    btnPulseLeft.disabled = true;
    btnPulseRight.disabled = true;
    try {
      await controller.pulseWheel(wheel, 45, 300);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '微动测试失败', true);
    } finally {
      pulseBusy = false;
      btnPulseLeft.disabled = false;
      btnPulseRight.disabled = false;
    }
  };
  btnPulseLeft.addEventListener('click', () => void runPulse('left'));
  btnPulseRight.addEventListener('click', () => void runPulse('right'));

  btnResetRobot.addEventListener('click', async () => {
    if (controller.state !== 'connected') {
      showToast('请先连接小帮 R1', true);
      return;
    }
    aiFlowEpoch++;
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    if (runner.isRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    try {
      await controller.resetRobot();
      aiUnlockedThisConn = false;
      aiTurnCount = 0;
      syncAiControls();
      showToast('已发送复位指令');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '复位失败', true);
    }
  });

  const optNativeAuto = document.getElementById('opt-native-auto') as HTMLInputElement | null;
  const optNativeBgRelease = document.getElementById(
    'opt-native-bg-release'
  ) as HTMLInputElement | null;
  if (optNativeAuto) {
    optNativeAuto.checked = nativeAutoConnect;
    optNativeAuto.addEventListener('change', () => {
      nativeAutoConnect = optNativeAuto.checked;
      saveNativeAutoConnect(nativeAutoConnect);
    });
  }
  if (optNativeBgRelease) {
    optNativeBgRelease.checked = releaseBleOnBg;
    optNativeBgRelease.addEventListener('change', () => {
      releaseBleOnBg = optNativeBgRelease.checked;
      saveReleaseBleOnBackground(releaseBleOnBg);
    });
  }
  const switchNativeDevice = async (opts: { acceptAllDevices?: boolean }) => {
    if (controller.state === 'connecting' || controller.isDisconnecting) return;
    drawerBackdrop.classList.remove('open');
    closeAiConfigDrawer();
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    // Stop & safely disconnect old R1 BEFORE picking/switching device so old robot cannot keep moving!
    if (controller.state === 'connected') {
      resetDriveControl();
      if (runner.isRunning) {
        runner.abort({ stopRobot: false, emitEstop: false });
        syncSeqButtons();
      }
      await controller.disconnect('更换设备，已释放旧连接').catch(() => {});
    }
    try {
      await controller.connect({ forcePicker: true, acceptAllDevices: opts.acceptAllDevices });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, true);
    }
  };

  document.getElementById('btn-native-pick')?.addEventListener('click', () => {
    void switchNativeDevice({ acceptAllDevices: false });
  });
  document.getElementById('btn-native-forget')?.addEventListener('click', () => {
    nativeTransport?.clearRememberedDevice();
    renderConnectionState();
    showToast('已清除记住的蓝牙设备');
  });

  document.getElementById('btn-connect-all')?.addEventListener('click', () => {
    if (controller.state === 'connecting' || controller.isDisconnecting) return;
    if (mode === 'capacitor-ble') {
      void switchNativeDevice({ acceptAllDevices: true });
      return;
    }
    // Web Bluetooth: MUST keep synchronous user gesture chain into requestDevice()
    drawerBackdrop.classList.remove('open');
    closeAiConfigDrawer();
    stopAiChat();
    stopLongTts();
    stopAllMusic();
    resetDriveControl();
    if (runner.isRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    void controller.connect({ acceptAllDevices: true, forcePicker: true }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg, true);
    });
  });
  document.getElementById('btn-clear-logs')!.addEventListener('click', () => {
    logs = [];
    logBox.textContent = '暂无日志';
  });

  document.getElementById('btn-settings')!.addEventListener('click', () => {
    aiFlowEpoch++;
    closeAiConfigDrawer();
    stopAllMusic();
    const wasRunning = runner.isRunning;
    const wasDriving = controller.isDriving;
    if (wasRunning) {
      runner.abort({ stopRobot: false, emitEstop: false });
      syncSeqButtons();
    }
    resetDriveControl();
    if (wasDriving || wasRunning) {
      void controller.ensureStopped(true).catch(() => {});
    }
    stopAiChat({ sendResetIfSafe: true });
    stopLongTts({ sendResetIfSafe: true });
    drawerBackdrop.classList.add('open');
  });
  document.getElementById('btn-close-drawer')!.addEventListener('click', () => {
    drawerBackdrop.classList.remove('open');
  });
  drawerBackdrop.addEventListener('click', (e) => {
    if (e.target === drawerBackdrop) drawerBackdrop.classList.remove('open');
  });

  // Initial render
  syncTabs();
  renderConnectionState();
  renderDriveControl();
  updateSpeedUI(maxSpeed);
  renderAiPersonas();
  renderAiChatUI();
  renderAiRoleChips();
  syncAiControls();
  updateTtsCounter();
  renderVoices();
  renderPhrases();
  renderPresetFaces();
  renderMatrixGrid();
  renderSeqList();

  // Auto-establish Bridge WS session on startup so multi-device status & emergency stop sync immediately
  if (bridgeTransport) {
    void bridgeTransport.initSession();
  }

  // Native Android APK: single silent auto-reconnect on cold start if device remembered & enabled
  if (nativeTransport && nativeAutoConnect && nativeTransport.getRememberedDevice()) {
    void controller.connect({ silentAuto: true });
  }
}

void bootstrap();
