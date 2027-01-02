# Slice 005：App 端免按键语音 AI 对话升级与原生 `0x42/0x48/0x49` 协议修正

> 状态：Gate 1–3 已完成｜待 Gate 4 合并与发布批准  
> 分支：`MasonHan-china/slice-005-ai-upgrade`  
> 分级：M 级（核心业务、BLE 协议扩展、Android 运行时权限、前端状态机与 UI 升级）

---

## 1. 背景与实机根因结论

- 实机验证与官方安卓安装包全量只读逆向确认（**结论 B**）：小帮 R1 固件将「开启机身麦克风收音 / 触发原生 AI 对话」硬绑定在机身实体 AI 按键上。官方 BLE 协议仅有 10 条生产指令（`0x40`–`0x49`），其中与 AI 相关的 `0x40`（复位）、`0x49`（开始）、`0x48`（解锁）、`0x42 + roleId`（设置角色）均无法纯靠蓝牙代按机身实体键开麦。
- 当前 `1.0.3` 实现还存在三处协议/交互缺口：
  1. 缺少 `0x49`（`xbr1_start`）编码与 `bridge/server.py` 白名单；
  2. 默认 `roleId = 0`（官方主按钮使用 `roleId = 1`）；
  3. 未解析 `FF02` 的 `0x42 / 0x43` 状态回包（`[cmd, status, ...utf8Msg]`），且前端文案误导用户「已远程唤起收音」。

---

## 2. 本切片目标（已拍板方案 2）

1. **App 端真正免按机身键的语音 AI 对话（主体验）**：
   - **双轨输入**：按住说话（`MediaRecorder` 录音，30 秒硬上限，`finally` 释放全部麦轨）+ 底部文本输入框（支持打字与系统输入法语音直输）。
   - **BYOK 国内直连（公开仓绝对零密钥）**：内置 5 套预设模板——**阿里云百炼 DashScope / 硅基流动 SiliconFlow / 智谱 BigModel / DeepSeek / 自定义 OpenAI 兼容**（前 3 家支持单 Key 同时跑 ASR + 流式 LLM；DeepSeek 可文本或输入法语音直聊）。API Key 仅存本机 `localStorage`，表单使用 `type="password"` 掩码输入，日志/异常/Toast 严格脱敏，支持一键测试连通与一键清除本地配置。
   - **5 位儿童伴学角色**：百科小博士 / 故事大王 / 启蒙学习教练 / 英语小伙伴 / 开心果，自动绑定 CosyVoice 音色、儿童安全 System Prompt、6 轮滑窗上下文与 `[mood:...]` 表情标签（标签前端实时剥离，绝不念出或外露）。
   - **SSE 流式分句 + 首句标点抢发 `0x43` 连播**：复用 Slice 004 标准 BluFi 多包分片 `0x43` 长语音，首句落标点即抢发开声，后续分句自动按字节安全（`<= 240B/段`）排队衔接；默认联动 `0x47` 点阵屏表情（思考态 + 回复情绪表情），轮子微摆默认关闭（提供可选开关，开启时亦严守原地差速微摆 `<= 0.25s`、速度 `<= 40`、随时急停立停 `(0,0)`）。
   - **全链路打断与防幽灵续播**：单调递增 `aiChatEpoch` + `AbortController` 贯穿录音、ASR、SSE 流式请求与 `0x43` 播报队列；点击停播、急停、重按说话、运行编排、手动遥控、切换 Tab、打开设置抽屉、退后台或蓝牙断连时立即中断全部请求、释放麦轨并停播，杜绝晚到分片/语音回响。
2. **原生 `0x42 / 0x48 / 0x49` 协议补齐与折叠去误导**：
   - 前端 `blufi.ts`、`R1Controller` 与 `bridge/server.py` 补齐 `0x49`（1 字节，含白名单与控车抢占护栏）；
   - `R1Controller` 解析 `FF02` `0x42 / 0x43` 状态回包并对外发射结构化 `BlufiCommandAck` 事件；
   - 语音页底部以 `<details>` 折叠保留「🔧 原生机身按键 AI 辅助（需按小车实体键）」，支持一键按官方顺序发送 `0x40 → 0x49 → 0x48 → 0x42 + role`（默认 `role = 1`），展示真实 `FF02` 回包状态并明示需按机身 AI 键开麦。
3. **Android APK 麦克风适配与版本递进**：
   - `AndroidManifest.xml` 增加 `RECORD_AUDIO` 权限，`.github/workflows/build-android-apk.yml` 同步校验且不弱化既有 BLE/定位权限断言；
   - `MainActivity.java` 继承 `BridgeWebChromeClient` 覆写 `onPermissionRequest`，严格校验同源后动态申请 `RECORD_AUDIO` 并仅放行 `RESOURCE_AUDIO_CAPTURE`；
   - `web/android/app/build.gradle` 默认版本由 `1 / 1.0.0` 递进至 `4 / 1.0.4`（CI 构建仍可由 `-PversionCode` / `-PversionName` 覆盖）。

---

## 3. 明确不做什么（边界红线）

- 不在 APK 中内嵌本地离线 ASR 权重（防包体膨胀与内存溢出）；
- 不自建公网 AI 转发后端、不做账号系统与云端记录同步；
- 不暴露 `0xFE`（恢复出厂）或 `0xFF`（环境切换）高危调试指令；
- 不做后台常驻热词唤醒；
- 不允许语音对话触发长距离自由驾驶（严守桌面防跌落护栏）；
- 不修改 `main`、不执行 `git push`、不触碰签名密钥、不在仓库写入任何真实密钥/PII/局域网 IP/蓝牙 MAC。

---

## 4. 涉及文件清单

| 模块 | 文件路径 | 变更内容 |
|---|---|---|
| 协议与控制 | `web/src/protocol/blufi.ts` | 新增 `OPCODE.START_R1 (0x49)`、`encodeStartR1Payload()`、`parseBlufiNotifyAck()` |
| 协议与控制 | `web/src/controller/r1Controller.ts` | 新增 `startR1()`、`onCommandAck()`、`wiggleCelebrate()`（硬限 `<=40` / `<=250ms`） |
| 协议与控制 | `bridge/server.py` | 白名单/校验/中断集放行 `0x49`（1B）；CSP `connect-src` 放行 `https:` 以兼容桥接模式 BYOK |
| AI 引擎 | `web/src/ai/config.ts` | 5 家 BYOK 预设、5 位儿童伴学角色、本地持久化、URL 校验与脱敏工具 |
| AI 引擎 | `web/src/ai/streamParser.ts` | `[mood:...]` 实时剥离、Markdown 清洗、SSE 流式首句抢发分句器 |
| AI 引擎 | `web/src/ai/client.ts` | OpenAI 兼容 ASR（`/audio/transcriptions` 与百炼 `chat/completions` `input_audio`）+ SSE 流式对话 + 连通性测试 + 错误脱敏 |
| AI 引擎 | `web/src/ai/micRecorder.ts` | `MediaRecorder` 录音封装、30s 硬上限、WAV 16kHz 单声道转换、`finally` 释放麦轨 |
| AI 引擎 | `web/src/ai/chatController.ts` | `AiVoiceChatController` 全状态机、6 轮滑窗、首句抢发 `0x43` 队列、点阵表情与可选微摆、全链路 `epoch+AbortController` 打断 |
| UI 与样式 | `web/src/main.ts`、`web/src/styles.css`、`web/src/storage/prefs.ts` | AI 对话主卡、BYOK 配置抽屉/弹层、折叠原生辅助区、默认 `aiRoleId=1`、全停播/急停接入 |
| Android & CI | `web/android/app/src/main/AndroidManifest.xml`、`res/xml/data_extraction_rules.xml`、`MainActivity.java`、`build.gradle`、`.github/workflows/build-android-apk.yml` | `RECORD_AUDIO`、`allowBackup="false"` 与 Android 12+ `dataExtractionRules` 声明与 CI 双校验、严格同源 `onPermissionRequest` 动态授权、默认版本 `4 / 1.0.4` |
| 单测 | `web/tests/ai_chat.test.ts`、`web/tests/protocol.test.ts`、`web/tests/queue_controller.test.ts`、`tests/test_bridge.py` | 覆盖全部新增逻辑与回归护栏 |
| 活文档 | `docs/current/PRD.md`、`docs/current/ARCHITECTURE.md`、`AGENTS.md`、`README.md` | 同步 Slice 005 能力、协议、安全护栏与 BYOK 使用说明 |

---

## 5. 可执行验收标准（AC）

1. **协议与桥接**：
   - `encodeStartR1Payload()` 输出 `[0x49]`；`bridge/server.py` 放行 1 字节 `0x49`、拒绝多字节 `0x49 0x00` 与未知 `0x4A`，且活跃驾驶时收到 `0x49` 先原子停车再发 `0x49`。
   - `parseBlufiNotifyAck()` 准确解析 `4d 00 <seq> <len> 42 00` 与 `4d 00 <seq> <len> 43 01 <utf8>` 等 `FF02` 回包，`R1Controller.onCommandAck()` 正确回调。
2. **AI 流式与表情链路**：
   - SSE 流式收到首句标点即触发首条 `0x43` 播报，不等待全文结束；
   - `[mood:happy]` 等标签在跨 chunk 拆分时也能完整剥离，绝不进入 `0x43` 文本或气泡正文，且驱动对应 `0x47` 预设表情；
   - `MediaRecorder` 超过 30 秒自动停止，并在正常结束、取消或异常时 `finally` 停止全部 `MediaStreamTrack`；
   - 停播/急停/重按/编排/切 Tab/设抽屉/退后台/断连均递增 `aiChatEpoch` 并 abort 当前请求，杜绝幽灵续播；
   - BYOK Key 经 `redactSecret()` 严格脱敏，不会出现在日志/异常/Toast 中；非法 URL（如 `javascript:` / 非本地 `http:`）被拒绝。
3. **硬件安全**：
   - 说话微摆默认关闭；开启时速度硬限 `<= 40`、总时长 `<= 250ms`、急停/断连立即发 `(0,0)`；
   - 既有电机遥控、急停、编排与长语音功能 0 回归。
4. **门禁与验证**：
   - 全量前端单测 + TypeScript/Vite 构建 + `npx cap sync android` + Python 桥接单测 + `gitleaks` 100% 通过；
   - Gate 2 三视角并行对抗审查 `Critical / Important` 清零；
   - Gate 3 Orca 内置浏览器双视口（`390×844` & `1024×768`）0 控制台报错、0 横向溢出。

---

## 6. Gate 检查记录

- [x] **Gate 1**：调研定性（结论 B）与方案 2 已由用户正式拍板批准
- [x] **Gate 2**：全量机器门禁通过（前端 69/69 单测 + `tsc`/`vite build` + `cap sync android` + 桥接 17/17 单测 + `gitleaks` 0 泄露）+ 多轮三视角并行对抗审查全部 Critical/Important 清零并复跑门禁通过
- [x] **Gate 3**：Orca 内置浏览器手机竖屏 (`390×844`) + 平板横屏 (`1024×768`) 交互验真通过（0 控制台报错、0 横向溢出，角色选择/BYOK 掩码配置与连通测试/SSE 流式回复去标签/停播打断/折叠原生辅助区均已实测截图验证），待真机安装 UAT
- [ ] **Gate 4**：待用户批准合并 `main` 与推送发布

---

## 7. `1.0.5` 真机热修复记录（Xiaomi Pad 7 实测 `logcat` 闭环）

- **根因**：真机实测 `1.0.4` 点击「按住说话」报 `Could not start audio source`，ADB `logcat` 确认 `RECORD_AUDIO` 已授权但 Chromium `AudioManagerAndroid` 强制要求同时声明普通权限 `android.permission.MODIFY_AUDIO_SETTINGS`。
- **修复内容**：
  1. `AndroidManifest.xml` 补齐 `MODIFY_AUDIO_SETTINGS`，`.github/workflows/build-android-apk.yml`（PR Debug 与 Release 双任务）同步断言校验；
  2. `web/src/ai/micRecorder.ts` 对 `NotReadableError` / `OverconstrainedError` 增加一次 `getUserMedia({ audio: true })` 降级回退，提升国产安卓 ROM 兼容性；
  3. 更新默认推荐模型名：阿里云百炼 `dashscope.defaultModel` → `qwen3.8-flash`，DeepSeek `deepseek.defaultModel` → `deepseek-flash`，并在 `web/src/ai/client.ts`（`buildProviderChatExtras`）针对默认开启思考模式的混合模型显式关闭 thinking（`enable_thinking: false` / `thinking: { type: "disabled" }`），避免连通测试 `max_tokens: 16` 耗尽与首句 TTS 延迟；
  4. `web/src/ai/client.ts` 对 HTTP `401` / `403` 保留脱敏后的上游摘要（如 `Free quota exhausted`），同时严守 `redactSecret()` 绝不泄露密钥；`web/src/main.ts` 在 `not_started` 提前松手分支递增 `holdTalkGen` 防止迟到异常双 Toast；
  5. `web/android/app/build.gradle` 默认版本递进至 `versionCode 5` / `versionName "1.0.5"`，并在 `AGENTS.md` 已知雷区记录 WebView 录音双权限要求。
