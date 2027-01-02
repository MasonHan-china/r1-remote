# 系统架构文档（ARCHITECTURE）

> 状态：Active（Slice 001 + Slice 002 + Slice 003 + Slice 004 + Slice 005）

## 1. 总体分层与职责边界
```
+-----------------------------------------------------------------------+
|         共享前端 (web/, Vite base:'./' + TS + Capacitor 8 壳)          |
|    Views: Drive | Voice & AI | Matrix(15x8) | Sequencer | Settings    |
|    AI Engine: web/src/ai/* (BYOK ASR + SSE LLM + Mood + MicRecorder)  |
|    Audio: DanceMusicPlayer (web/src/audio/danceMusic.ts, 离线合成器)   |
+----------------------------------+------------------------------------+
                                   |
          R1Controller (状态机 + 编排器 + 心跳 + 退后台先停后断)
                                   |
       CommandQueue (单发串行 + sessionGen 隔离 + 1500ms超时 + 急停抢占)
                                   |
            Payload Encoder (TS 唯一真源: [opcode, ...args])
                                   |
        +--------------------------+--------------------------+
        |                          |                          |
NativeBleTransport       WebBluetoothTransport          BridgeTransport
(Capacitor 8 APK:        (PWA 浏览器直连:               (WebSocket /ws?token
 记住MAC静默回连+短扫     本地持有 seq=0..255            仅传 payload / stop)
 实测MTU硬校验+GATT保护   封装 4B BluFi 帧头)                 |
 封装 4B BluFi 帧头)               |                          v
        |                          |            bridge/server.py (aiohttp+bleak)
        v                          v            - 唯一权威 seq=0..255 + BluFi帧头
  小帮 R1 (BLE)              小帮 R1 (BLE)      - 600ms 电机看门狗 + active_driver
                                                - 500ms 急停冷却 + 全局急停广播
                                                - 60s 无客户端自动释放 BLE
                                                              |
                                                              v
                                                        小帮 R1 (BLE)
```

## 2. 精确协议规格（BluFi 无加密自定义帧）
- Service UUID: `0000ffff-0000-1000-8000-00805f9b34fb`
- Write Char (`FF01`): `0000ff01-0000-1000-8000-00805f9b34fb`
- Notify Char (`FF02`): `0000ff02-0000-1000-8000-00805f9b34fb`
- 传输层帧头与标准 ESP32 BluFi 多包分片（仅由物理 BLE 持有者 `NativeBleTransport` / `WebBluetoothTransport` / `bridge/server.py` / `r1.py` 封装）：
  - 单帧（`payload.length <= maxChunk`）：`[0x4D, 0x00, seq & 0xFF, payload.length, ...payload]`；
  - 多包分片（`payload.length > maxChunk`，`maxChunk = min(255, max(16, mtu - 7))`，默认 `178` 兼容 macOS MTU 185 与安卓 MTU 247+）：
    - 非末片（`remaining > maxChunk`）：`[0x4D, 0x10, seq & 0xFF, dataLen, remaining & 0xFF, (remaining >> 8) & 0xFF, ...chunk]`（`chunkLen = maxChunk - 2`）；
    - 末片（`remaining <= maxChunk`）：`[0x4D, 0x00, seq & 0xFF, remaining, ...tail]`（无 2 字节长度前缀）；
  - 每次 BLE 物理连接建立时 `seq = 0`；仅在每片写入确认成功后递增 `seq = (seq + 1) & 0xFF`。
- 业务 Payload 规格（TS 唯一真源，`payload[0]` 必为 opcode；常规指令 `payload.length <= 255`，`0x43` 语音支持分片最高 `MAX_FRAGMENTED_PAYLOAD_BYTES = 1024` 字节；Mac 桥接白名单仅放行 `0x40`–`0x49` 严格长度校验）：
  - `0x40` 复位：`[0x40]`（1B）
  - `0x41` 电机：`[0x41, int8(left), int8(right)]`（3B，范围 `-100..100`）
  - `0x42` 设置原生 AI 角色：`[0x42, roleId]`（2B，`roleId` 范围 `0..255`，默认 `1`；需配合机身实体 AI 键开麦；Mac 桥接白名单严格校验 2 字节）
  - `0x43` 语音：`[0x43, voiceBytes.length, ...voiceBytes, ...textUtf8Bytes]`
    - 协议分片硬上限：`totalPayload <= 1024` 字节（通过 BluFi `FRAG 0x10` 自动按 MTU 分包写出）
    - 应用层安全分段上限：`SAFE_TTS_SEGMENT_BYTES = 240` 字节 UTF-8（含最长音色头后 `257B <= 269B` 真机实测包络），单次输入支持最高 `2000` 字（Unicode 码点）按标点自动分段连播
  - `0x44` 清屏：`[0x44]`（1B）
  - `0x45` 单点：`[0x45, x, y, on]`（4B）
  - `0x46` 滚动文字：`[0x46, brightness, ...textUtf8Bytes]`（硬上限 `textUtf8Bytes.length <= 253`）
  - `0x47` 自定义 15×8 图案：`[0x47, brightness, ...15Bytes]`（17B；实机验证为列优先、**MSB 顶部**：`bit 7 = 第 0 行`，`bit 0 = 第 7 行`）
  - `0x48` 解锁原生 AI 模式：`[0x48]`（1B；Mac 桥接白名单严格校验 1 字节）
  - `0x49` 开始指令（`xbr1_start`）：`[0x49]`（1B；官方原生 AI 预置序列 `0x40 → 0x49 → 0x48 → 0x42`，Mac 桥接白名单严格校验 1 字节）
  - `FF02` 状态回包解析（`parseBlufiNotifyAck`）：解析固件经 `FF02` 回传的 `[0x4D, 0x00, seq, len, cmd, status, ...utf8Msg]`（覆盖 `0x42 / 0x43`）并由 `R1Controller.onCommandAck()` 派发给 UI 展示。

## 3. 模式判定与缓存策略
1. **唯一判定顺序（`detectAppMode()`）**：
   - 最优先：`window.Capacitor?.isNativePlatform?.() === true` → 进入 **`capacitor-ble` 原生蓝牙模式**（动态加载 `@capacitor-community/bluetooth-le` 与 `@capacitor/app`，绝不注册 Service Worker，不影响 Web 包同步点击手势链）；
   - 其次若 `location.protocol === 'http:'`：以 `800ms` 超时请求同源 `/api/health`，仅当 HTTP 200、`Content-Type` 含 `application/json` 且 `mode === 'bridge'` 时进入 **Mac 桥接模式**；否则若 `isSecureContext` 且支持 `navigator.bluetooth` 进入直连模式，否则给出清晰指引；
   - 若 `location.protocol === 'https:'`：不请求 `/api/health`，直接进入 **Web Bluetooth 直连模式**（零 Mixed Content 问题）。
2. **Service Worker 边界**：
   - 仅在 `mode === 'web-bluetooth' && isSecureContext` 下注册 `./sw.js`（原生 APK 与桥接模式均不注册）；
   - `./sw.js` 显式放行 `/api/`、`/ws` 与非 GET 请求；HTML 采用 Network-First，静态资产采用 Cache-First，带原子预缓存回滚与前缀隔离；
   - `manifest.webmanifest` 使用相对路径与真实 `192×192` / `512×512` PNG 图标，确保 GitHub Pages 子路径与根目录均可安装。

## 4. 关键安全与可靠性机制
1. **前端触控与防暴走**：
   - 摇杆与方向键绑定单 `pointerId` + `setPointerCapture` + `touch-action: none` + `user-select: none` + `contextmenu.preventDefault()`；
   - 摇杆死区 `< 0.15` 归零 `(0, 0)`；
   - 任何 `pointerup`/`pointercancel`/`blur`/`visibilitychange`/`pagehide` 立刻触发急停；
   - 急停 `(0, 0)` 绕过节流与去重缓存强发。
2. **200ms 驾驶保活 + 600ms 服务端看门狗**：
   - 前端任意非零速度期间每 `200ms` 补发当前电机帧（含摇杆按住、方向键长按与编排移动步）；
   - `bridge/server.py` 监控 `payload[0] == 0x41`：收到非零速度记录 `active_driver_id` 并刷新 `600ms` 看门狗定时器；超时、当前 `active_driver` 断连或服务收到 `SIGINT/SIGTERM` 立即发 `(0, 0)`。
3. **多端急停仲裁与广播**：
   - 任一客户端发送 `emergency_stop` 时，桥接服务端立即清空排队帧并写入 `(0, 0)`、开启 `500ms` 冷却窗（丢弃期间非零电机指令）、清空 `active_driver_id`，并向所有在线 WS 客户端广播 `emergency_stop`（前端收到后立即中止编排并归零摇杆）。
4. **BLE 队列超时防死锁与重连重建**：
   - 前端串行队列单次写入超时 `1500ms`（`Promise.race`）；优先根据 `char.properties` 选择 `writeValueWithResponse`（急停与非电机强制有响应写）；
   - 每次连接/重连必须重新获取 `service`、`FF01`、`FF02` 并订阅 `startNotifications`，记录 `FF02` 原始 hex 到可展开的排障日志栏；
   - 桥接端所有 WS 断开 `60s` 后自动断开 `BleakClient` 释放蓝牙给手机直连。
5. **原生安卓 APK（Capacitor 8）BLE 状态机、MTU 硬校验与云端签名构建**：
   - **单连接锁 + 双代次 + 句柄保护**：`NativeBleTransport` 以 `connectLock`、`attemptId`、`connGen`/`activeConnGen`/`candidateGen` 严格隔离并发与过期连接；`teardownActiveGatt()` 在底层 `ble.disconnect()` 实际成功前保留句柄与 `seq`，失败抛 `TeardownFailedError` 阻止静默以 `seq=0` 复用未释放 GATT；
   - **免弹窗回连链路**：验证 `FFFF`/`FF01(write)`/`FF02(notify)` 并完成通知订阅后才持久化 `deviceId`；后续连接优先 MAC 直连（5s），失败时清理后启动 `3.5s` 短扫（空 filters 精确匹配原 MAC，`finally` 必 `stopLEScan`）并重连一次；冷启动静默自动回连失败绝不弹选择器，手动断开后本次运行禁止自动回连；
   - **实测 MTU 分片对齐与超限防护**：连后 `getMtu()` 计算 `maxChunk = min(255, max(16, mtu - 7))`，超出单帧时自动经 BluFi `FRAG=0x10` 分片写出且校验每片 `frame.length <= mtu - 3`；超逻辑总上限（`>1024B`）抛非致命 `PayloadTooLargeError`（绝不断连）；
   - **退后台先停后断**：`R1Controller` 以 `stopSessionId` + `motorCommandGen` + `stopInFlight` 串联 `App.pause` 与 `appStateChange(false)`，冻结后续驾驶、不丢失急停、不重复发 `410000`，默认切后台停车后立即释放 BLE；
   - **云端构建与出包校验**：`.github/workflows/build-android-apk.yml` 在 `ubuntu-latest`（Node 22 + Temurin JDK 21）分离 PR Debug 校验与 `main` Release PKCS12 签名构建（`gradle.taskGraph.whenReady` 拦截无签名 Release），并通过 `apksigner verify` 核验证书 SHA-256 与 `apkanalyzer manifest print` 核验成品 APK 权限及 `android:allowBackup="false"`。
6. **局域网访问令牌与物理网卡选择**：
   - `bridge/server.py` 启动生成 6 位随机 `token`，终端打印 `http://<物理局域网IP>:<port>/?token=<token>` 及 ASCII 二维码；
   - 选 IP 优先物理私网段，显式排除 `198.18.0.0/15`（FlClash TUN）、`127.*`、`169.254.*`，支持 `--host` / `--port` 覆盖。
7. **离线伴舞音频层、原生 AI 竞态防护与全量停机链**：
   - **单 `AudioContext` + `playToken` + 双级 Gain 隔离**：`web/src/audio/danceMusic.ts`（`DanceMusicPlayer`）全局复用单一 `AudioContext`（仅 `closed` 时重建），在同步点击手势内创建/调用 `resume()`，通过单调递增 `playToken` 杜绝异步 `resume()` 解析后诈尸开播；采用 `idle | preview | program` 互斥状态机与 120ms lookahead 调度（自动夹断大时间跳变），停音时清理定时器并 `stop()` + `disconnect()` 全部活跃音频节点；`masterGain`（启停）与 `duckGain`（`speak` 压低音量至 `0.2`）严格隔离，并持久化 `isDucked` 状态避免异步 `resume()` 解析覆盖已激活 Ducking，`SequenceRunner` 在 `speak` 步骤通过 `try/finally` 必然回调 `onSpeakStateChange(false)`；
   - **全量停机链必停音乐与电机**：退后台/锁屏（`blur`/`pagehide`/`visibilitychange`/`App.pause`/`appStateChange(false)`）、蓝牙断连、本地/远端急停、手动摇杆/方向键接管、切换 Tab、打开设置抽屉、原生 AI 对话与复位/微动/切设备均统一执行全量停机停音；编排器运行状态与 `main.ts` 均采用 per-run 代次隔离（`activeRun` / `seqRunGen` + `musicToken`），防止旧运行迟到 settle 干扰新节目；
   - **复位与原生 AI 电机防暴走**：`R1Controller.resetRobot()` 发送 `0x40` 前必先 `ensureStopped(true)` 清空节流/排队非零电机帧并补发 `(0, 0)`；`unlockAi()`、`openAiChat()` 与前端 `btnAiChat`/`btnAiUnlock` 均在发指令前停机并清零心跳，前端以单调递增 `aiFlowEpoch` 守护 `unlockAi()` 与 `150ms` 延时窗口，若期间发生急停、断连、切后台、打开设置抽屉、复位或手动接管则立即取消后续 `0x42` 下发。
8. **BluFi 多包分片原子性、防队头阻塞与长文分段调度（Slice 004）**：
   - **锁内原子分片与半包熔断**：前端 `CommandQueue.inFlight` 与桥接 `R1BridgeCore._ble_lock` 保证同一逻辑指令的全部分片原子连续写出，严禁穿插电机心跳；每片写入独立刷新 `1500ms` 空闲超时（含总耗时上限保护）；若急停、断连、写入超时或写错发生在已发首片之后（`partialSent = true`），立即中止后续分片并断开物理 BLE 重置 `seq = 0`，彻底杜绝 ESP32 BluFi 重组缓冲区半包污染；
   - **桥接单客户端防队头阻塞**：`BridgeTransport.sendPayload()` 响应 `AbortSignal` 立即解除本地等待；`bridge/server.py` 将 WS 通道拆分为普通指令串行队列（`cmd_queue`）与优先抢占通道（`emergency_stop` / `disconnect_ble` / `(0,0)` 停车），配合 `_preempt_epoch` 确保看门狗、控车端断连、正常停车、急停与 `SIGINT/SIGTERM` 关机均可毫秒级打断正在写入的多分片长语音；
   - **长文分段与 `epoch` 防幽灵续播**：`web/src/tts/longTts.ts`（`LongTtsPlayer`）按 `。！？；\n` → `，、：` → 空白 → Unicode 码点安全切分至 `<= 240B/段`（绝不截断汉字与 4 字节 emoji），以单调递增 `epoch` + `AbortController` 守护所有异步计时器与回调；再次播报、手动停播、本端/远端急停、编排启停、AI 按钮、切换 Tab/页面隐藏/退后台、打开设置抽屉或断连时立即作废旧任务；`SequenceRunner` 同步支持长台词多段连播并保留 `try/finally` BGM Ducking 恢复。
9. **App 端 BYOK 语音 AI 对话架构与安全隔离（Slice 005）**：
   - **配置与密钥隔离（`web/src/ai/config.ts`）**：内置 5 家预设与 5 位儿童伴学角色，公开仓零内置密钥；`validateAiBaseUrl()` 强制 `https://`（仅 `localhost/127.0.0.1/[::1]` 调试放行 `http://`），拒绝内嵌账号口令；API Key 仅存本机 `localStorage`（`r1_ai_byok_v1`），Android `AndroidManifest.xml` 强制 `android:allowBackup="false"` 防止云端/ADB 备份导出；`redactSecret()` 对所有错误、日志与 Toast 脱敏。
   - **录音与 Android WebView 动态权限（`web/src/ai/micRecorder.ts`、`MainActivity.java`）**：`VoiceRecorder` 硬限 30s 自动停止，编码 16kHz 单声道 WAV，`stop()` 带 `1500ms` 兜底超时与异常防护并在 `finally` 释放全部 `MediaStreamTrack`，区分 `not_started / too_short / error / timeout`；`MainActivity.java` 覆写 `BridgeWebChromeClient.onPermissionRequest` / `onPermissionRequestCanceled`，仅放行严格同源的 `RESOURCE_AUDIO_CAPTURE` 并动态申请 `RECORD_AUDIO`（对 `grant/deny` 做 `IllegalStateException` 防护）。
   - **流式分句、全链路打断与安全微摆（`web/src/ai/client.ts`、`streamParser.ts`、`chatController.ts`）**：`streamChatCompletion()` 支持 SSE 流式解析与流内 `error` 拦截脱敏；`StreamingReplyParser` 实时剥离跨 chunk 与含空格的 `[mood:...]` 标签、按 `atLineStart` 安全去 Markdown、无标点超长段保留尾部半段防劈词；`AiVoiceChatController` 以单调递增 `epoch` + `AbortController` + 前端 `holdTalkGen` 守护录音/ASR/SSE/`0x43` 全链路，末段保持 `speaking` 状态至估算播完以保障「停止打断」可用，中止时先通过 `controller.cancelWiggle()` 立停 `(0,0)` 再安全下发 `0x40` 停声；说话微摆默认关闭，开启时硬限速度 `<= 40`、总时长 `<= 250ms`；发起文本/语音提问打断编排器时必先强制停轮 `(0,0)`。
