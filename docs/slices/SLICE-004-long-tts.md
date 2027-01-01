# Slice 004 — 小帮 R1 长语音升级（BluFi 多包分片 + 长文分段连播）

- 状态：Ready for Merge（Gate 1–3 全部通过，待审批合并与发布）
- 对应分支：`feat/004-long-tts`（本地隔离工作树 `slice-004-long-tts`）
- 创建日期：2027-01-01
- 遵循规范：`memory-common/01_RULES/软件开发流程.md`（@ `c0c1221`）、仓内 `AGENTS.md`

## 1. 目标
解除小帮 R1（帮帮号）原有的 `0x43` 语音单帧 180 字节硬限制，一次性完成**协议层 + 应用层**两层长语音升级：

1. **协议层：标准 ESP32 BluFi 多包分片（`FRAG 0x10`）**
   - 统一为前端协议层与双蓝牙通道（`NativeBleTransport` 安卓原生 BLE、`WebBluetoothTransport` 网页直连）、Mac 局域网 BLE 桥接（`bridge/server.py` + `bridge/blufi.py`）与命令行工具（`r1.py`）补齐标准 ESP32 BluFi 多包分片编码与原子发送逻辑。
   - 严格对齐已在真机小帮 R1 实测通过（255B 文本 / 269B payload 分 2 包秒回 `43 00` 且完整念完）的官方 BluFi 分片格式：
     - 单帧（`payload.length <= maxChunk`）：`[0x4D, 0x00, seq & 0xFF, len, ...payload]`，零回归兼容全部既有短指令；
     - 非末片（`remaining > maxChunk`）：`ctrl = 0x10`，`data = [remaining & 0xFF, (remaining >> 8) & 0xFF, ...payload[offset : offset + maxChunk - 2]]`，每片帧总长 `<= maxChunk + 4`；
     - 末片（`remaining <= maxChunk`）：`ctrl = 0x00`，无 2 字节长度前缀，`data = payload[offset:]`；
     - 每片 `seq` 仅在底层 BLE 写入确认成功后严格自增 `(seq + 1) & 0xFF`；物理连接建立/重连时归零 `seq = 0`。
   - **并发与原子性护栏**：
     - 同一逻辑指令的全部 BluFi 分片在串行锁（前端 `CommandQueue.inFlight`、Mac 桥接 `R1BridgeCore._ble_lock`）内原子连续写出，严禁被 200ms 电机心跳帧穿插打断；
     - 单次 BLE 分片写入各自受 `1500ms` 超时保护（多片任务每完成一片自动刷新空闲超时，避免低 MTU 多分片误超时，同时任意单片卡死仍在 1500ms 内触发熔断）；
     - 急停、断开连接、写入超时或分片中途异常时立刻中止后续分片；若已有 `FRAG=0x10` 分片发出（`partialSent = true`），强制断开/重置物理 BLE 连接与 `seq = 0`，杜绝 ESP32 BluFi 重组缓冲区残留半包污染后续通信。

2. **应用层：长文按标点智能分段连播 + 进度展示 + 随时中止**
   - 解除前端语音输入框 180 字节硬卡口，上限设为 **`2000` 字**（按 Unicode 码点计）：足以容纳一篇完整小学课文或睡前故事（约 10–15 分钟播报），同时防止误粘贴数十万字导致内存/计时器失控。
   - 单段 `0x43` 安全文本上限设为 **`240` 字节 UTF-8**（含最长音色名 `longjielidou_v2` 15B + 2B 头 = `257B` payload，严格处于实机已验证通过的 `269B` 安全包络内，在 macOS MTU 185 与安卓 MTU 247+ 下稳定仅 2 个 BLE 分片，且每段约 10–25 秒便于进度展示与随时停播）。
   - 智能分段优先级：
     1. 强句末标点：`。！？；\n` 及英文 `!? ;`、句末 `.`（附带紧跟的后引号/括号并尽量合并短句至 `<= 240B`，减少云端 TTS 停顿）；
     2. 弱停顿标点：`，、：,:…`；
     3. 空白符（英文/混合词边界）；
     4. Unicode 码点安全切分（绝不截断多字节中文或 4 字节 emoji）。
   - 稳健连播调度器（`LongTtsPlayer`）：
     - 实时显示字符数（`X / 2000 字`）与预计分段数（`预计 N 段`）；
     - 播报中显示 **「正在播报第 X / N 段」** 进度条与醒目红色 **「⏹ 停止播报」** 按钮；
     - 因小车固件仅回接收确认 `43 00`、无播完回包，基于每段中文字数、英文字符与标点停顿动态估算播报时长并保留缓冲间隔；
     - 手动点击「停止播报」立即递增 `epoch` 取消全部后续段与计时器，并在当前未驾驶/未运行编排时安全发送一次 `0x40` 复位尝试中止当前残音（不破坏已建立的蓝牙连接）；
     - 全链路 `epoch` / generation 守卫：再次点击播报、点击停止、触发本端/远端急停、启动/中止编排、切换 Tab/页面隐藏（`blur`/`visibilitychange`/`pagehide`/原生退后台）、打开设置抽屉或断开连接时，旧分段计时器彻底作废，绝无幽灵续播。
   - 编排（Sequencer）说话步骤兼容：解除 180 字节拦截，支持长台词自动复用协议分片与多段连播（受编排 `AbortSignal` 与伴舞音乐 `duckGain` 完整控制），既有 6 套预设、节目库与单测零回归。

## 2. 明确不做什么
- **不修改 AI 对话相关功能（`0x48` / `0x42` / AI 面板逻辑）**，保持现状不动；
- 不顺手重构无关老代码（如发现技术债记入 `docs/TECH_DEBT.md`）；
- 不执行 `git push`、不合并 `main`、不触发云端部署、不接触本地签名密钥；
- 不写入任何个人姓名/昵称、邮箱、手机号、局域网 IP、蓝牙 MAC 或设备 UUID。

## 3. 影响面与文件清单
- 新增：`bridge/blufi.py`（Python 侧 BluFi 多包分片编码与长文分段单一真源）
- 修改：`bridge/server.py`（`0x43` 白名单放行至 `1024B`、`_write_payload_unlocked` 锁内原子多包分片与中途急停/失败重置、`BleakR1Adapter.mtu_size`）
- 修改：`r1.py`（复用 `bridge/blufi.py` 实现 BluFi 多包分片发送与长文本分段连播）
- 修改：`web/src/protocol/blufi.ts`（新增 `BLUFI_CTRL_FRAG`、`encodeBlufiFrames`、`MAX_FRAGMENTED_PAYLOAD_BYTES`、`SAFE_TTS_SEGMENT_BYTES`、`MAX_LONG_TTS_CHARS`，扩展 `encodeSpeakPayload` 支持分片长度）
- 新增：`web/src/tts/longTts.ts`（标点优先 + UTF-8 码点安全分段、`estimateSegmentSpeakMs`、`LongTtsPlayer` `epoch` 守卫调度器）
- 修改：`web/src/transport/errors.ts`、`web/src/transport/types.ts`、`web/src/transport/queue.ts`、`web/src/transport/nativeBle.ts`、`web/src/transport/webBluetooth.ts`、`web/src/transport/bridgeClient.ts`、`web/src/controller/r1Controller.ts`（多包分片写出、按片刷新超时、急停/断连中途熔断与半包重置）
- 修改：`web/src/sequencer/runner.ts`、`web/src/storage/prefs.ts`（编排长说话步骤多段连播与合法性放行）
- 修改：`web/src/main.ts`、`web/src/styles.css`（长语音 UI、字数/分段提示、进度条与「停止播报」按钮、全链路取消钩子）
- 测试：扩充 `web/tests/protocol.test.ts`、`web/tests/native_ble.test.ts`、`web/tests/transports.test.ts`、`web/tests/sequencer_mode.test.ts`、`web/tests/prefs.test.ts`，新增 `web/tests/long_tts.test.ts`，扩充 `tests/test_bridge.py`
- 文档：更新 `docs/current/PRD.md`、`docs/current/ARCHITECTURE.md`、`README.md`

## 4. 设计与边界约束
| 参数 / 边界 | 数值 | 理由 |
|---|---|---|
| `MAX_BLUFI_FRAME_DATA_BYTES` | `255` | BluFi 协议 `data_len` 单字节上限 |
| `DEFAULT_BLUFI_MAX_CHUNK` | `178` | 同时兼容 macOS BLE MTU 185（`185 - 7 = 178`）与安卓 MTU 247+ |
| `MAX_FRAGMENTED_PAYLOAD_BYTES` | `1024` | 协议层单逻辑指令硬上限，防恶意大包与 WS 帧超限（`1024B` hex = 2048B < `MAX_WS_MSG_BYTES 4096`） |
| `SAFE_TTS_SEGMENT_BYTES` | `240` | 拼最长音色头后 `257B <= 269B`（已真机验证通过），稳定 2 包分片、约 10–25s/段 |
| `MAX_LONG_TTS_CHARS` | `2000` | 按 Unicode 码点计，覆盖整篇故事/课文，防超长误粘贴 |
| 快捷短语芯片上限 | `240` 字节 | 避免整段长文塞进芯片按钮破坏移动端排版 |

### 状态机与并发防重入
- **协议层分片写入**：`CommandQueue` 单 `inFlight` 锁（前端）与 `R1BridgeCore._ble_lock`（桥接）保证多片严格连续发送，不穿插心跳。`emergencyStop` / `disconnect` 立即中止未发分片；若 `idx > 0`（已发 `FRAG=0x10`），强制触发 BLE 断连重置 `seq = 0`，杜绝半包污染。
- **应用层连播调度**：`LongTtsPlayer` 持有单调递增 `epoch` 与 `AbortController`。任意触发源（再次播报 / 停止播报 / 急停 / 远端急停 / 编排启停 / 切 Tab / 页面隐藏 / 打开设置 / 断连 / 复位）均同步 `stop()` 递增 `epoch` 并清理定时器。

## 5. 可执行验收标准（AC）
- **AC-1 BluFi 多包分片逐字节正确**：TS 与 Python 单测验证短帧零回归、255B/269B 与 3+ 片逐字节帧头（`ctrl=0x10` + LE16 剩余长度 / 末片 `ctrl=0x00`）、`seq` 255→0 回绕与仅写入成功递增、MTU=23 低上限分片与 `>1024B` 非致命 `PayloadTooLargeError`。
- **AC-2 并发原子性与中途熔断**：前端与桥接单测验证多包分片写出期间电机心跳不得穿插；急停/断连/写入超时/写错中途立刻中止剩余分片并重置状态，绝无半包残留。
- **AC-3 长文分段与连播调度**：单测覆盖按 `。！？；\n` → `，、：` → 空白 → UTF-8 码点（含 3B 汉字与 4B emoji）安全切分，每段 `<= 240B` 无乱码；验证进度回调（`1/N .. N/N`）、手动停止、重入播报、急停、断连与页面隐藏后零幽灵续播。
- **AC-4 编排长说话兼容与零回归**：单测验证编排含超 180B / 多段台词的 `speak` 步骤可完整执行、支持中途 `abort()` 与音乐 Ducking 恢复；既有 6 套预设、节目库与 AI 对话零回归。
- **AC-5 全量门禁与双视口取证**：`cd web && npm test && npm run build`、`npx cap sync android`、Python 单测、`gitleaks` 全绿；Gate 2 三视角对抗审查 Critical/Important 清零；Orca 浏览器 `390×844` 与 `1024×768` 双视口实测长文输入、字数/分段计数、播报进度与停止按钮无溢出无报错。

## 6. 门禁与审查签核
- [x] Gate 1：用户明确授权推进 Slice 004 长语音（暂不动 AI 对话），切片单已定稿
- [x] Gate 2：全量机器门禁全绿（前端 48/48 + 后端 17/17 + `tsc`/`vite build` + `cap sync android` + `gitleaks` 0 泄漏）+ 独立三视角对抗审查 2 轮闭环收口（最终 3/3 `PASS_WITH_MINOR`，Critical 0 · Important 0）
- [x] Gate 3：Orca 内置浏览器双视口（390×844 手机竖屏 + 1024×768 平板横屏）取证通过（0 控制台报错、0 横向溢出，长文分段计数、播报进度条、「停止播报」保活连接及 >2000 字超限拦截均实测通过；待真机复测）
- [ ] Gate 4：待审批合并推送与发包
