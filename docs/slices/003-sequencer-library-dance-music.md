# Slice 003 — 编排节目保存/快捷载入 + 全套长时舞蹈预设 + 手机/平板离线伴舞音乐

- 状态：Completed（Gate 1–4 全部通过，新版正式签名 APK 已由 GitHub Actions 编译并下载核验交付）
- 对应分支：`feat/003-sequencer-library-dance-music`
- 创建日期：2026-12-27

## 1. 背景与目标
当前「简易编程编排」仅自动保存 1 份匿名草稿，只有 2 个短预设（「打招呼」「扭扭舞」），缺少显式保存/载入按钮，也缺少长时间舞蹈编排与伴舞音乐。本切片升级编排体验为完整「舞蹈节目单」工作台，同时保持三模架构（Android APK / Web PWA / Mac Bridge）与全部安全护栏零回归：

1. **显式保存与快捷载入（自定义节目库）**
   - 顶区增加单行轻量的 **「节目名输入 + 💾 保存节目」** 按钮（不弹 `window.prompt()` 也不套多层弹窗）：保存当前步骤 + 绑定伴舞音乐到本机（`localStorage` 键 `r1_saved_programs_v1`，上限 `30` 套、单节目上限 `60` 步）；输入同名时在原位显示一行「已存在同名节目：[覆盖] [另存为副本] [取消]」；
   - 增加 **「📂 快捷载入」** 双分组区域（「内置全套预设」+「我的保存节目」）：紧凑横滑/两栏卡片展示图标、名称、约耗时（秒）与曲目标签；点击即可一键载入当前编排区与伴舞音乐；「我的保存节目」支持一键载入与删除；
   - 统一 `sanitizeProgram / sanitizeStep` 校验入口（覆盖读盘与保存）：校验 `voice` 白名单、`utf8(text) ≤ 180B`、滚字 `≤ 253B`、所有数值上下限 clamp、重生成安全 ID；`safeSave()` 改为返回 `boolean`，遇到存储配额满时给出明确 Toast 提示。
2. **6 套内置精选预设（5 套 30–38 秒全套长舞 + 1 套打招呼）**
   - 保留 `greet_hello`（约 12s，无伴奏），新增/升级 5 套 30–38 秒完整编舞预设。针对小帮 R1 开环无编码器特性，严守物理防撞红线：**单步前进/后退/弧线 ≤ `0.6s`、速度 ≤ `55`，主动作以原地节拍扭转 + 小幅对称点步 + 360° 正反回转为主，节奏间穿插 `0.2–0.4s` 卡点停顿**（防电机正反转过热、防跑偏冲出桌面），并在界面顶部明确提示「⚠️ 长舞请放地面空旷处，勿放高桌面」；台词精简在 8–10 字内（等待 `2.5–3.5s`）且仅放开场/谢幕，避免 R1 未连 Wi-Fi 时久等僵直：
     1. `happy_dance` **💃 开心扭扭狂欢舞**（约 32s · 🎵 快乐蹦蹦跳）：开场欢呼 + 多组节拍左右扭腰 + 对称小步前进/后退 + 大圈正反旋转 + `DANCE!` 滚字 + 谢幕
     2. `disco_party` **🪩 超级迪斯科派对**（约 36s · 🪩 复古迪斯科）：对称小弧线滑步（`arc_left` / `arc_right`）+ 360° 炫转 + 前后太空点步 + 音符/墨镜表情 + `DISCO` 滚字 + 谢幕
     3. `robot_popping` **🤖 赛博机械霹雳舞**（约 35s · 🤖 赛博电音节拍）：顿挫卡点机械步（0.25s 短转向 + 0.25s 急停节拍）+ 双圈陀螺旋转 + 眨眼/音符表情 + `ROBOT` 滚字 + 谢幕
     4. `waltz_spin` **🎠 浪漫旋转华尔兹**（约 34s · 🎠 旋转八音盒）：对称轻柔小弧摆动 + 优雅慢速正反圆舞转圈 + 鞠躬点步 + 爱心/星星表情 + `WALTZ` 滚字 + 谢幕
     5. `march_parade` **🎺 小小方阵巡游秀**（约 33s · 🎺 英雄小方阵）：迷你闭合方阵巡游（短前进 + 右转 ×4）+ 敬礼左右摇头 + 箭头/星星表情 + `GO GO!` 滚字 + 谢幕
   - 扩展 `MoveDirection`：兼容既有 `forward` / `backward` / `left` / `right`，新增 `arc_left`（左弧滑步：`left = round(s * 0.35), right = s`）与 `arc_right`（右弧滑步：`left = s, right = round(s * 0.35)`），仍走标准 `0x41` 电机指令，零协议改动；
   - 扩展 `PRESET_FACES`：新增 3 个舞蹈表情 `music`（🎵 音符）、`cool`（😎 墨镜）、`wink`（😉 眨眼），点阵页与编排页通用。
3. **100% 离线伴舞音乐合成器（手机 / 平板扬声器外放）**
   - **硬件边界**：小帮 R1 蓝牙协议（`0x40`–`0x47`）无音频流或内置音乐指令，仅支持云端语音播报（`0x43`）；伴舞音乐由手机/平板端 Web Audio API 离线实时合成（轻量步进音序：主旋律 + Bass + 轻快鼓点，零外部 MP3、零外网依赖、不拖慢 200ms BLE 保活）；
   - 内置 5 首循环舞曲（`happy_bounce` / `disco_party` / `march_parade` / `waltz_spin` / `cyber_robot`）+ `none`（无伴奏）；编排区提供「伴舞音乐选择器 + 🎵 试听/停止」按钮；
   - **Gate 1 音频安全护栏**：
     - 全局单例 `AudioContext`（仅 `closed` 时重建），在「运行 / 试听」同步点击手势内创建/唤醒 `resume()`，并配单调递增 `playToken` 杜绝异步 `resume()` 完成后「诈尸开播」；
     - 互斥状态机（`idle | preview | program`），编排运行期间禁用试听与切曲；100ms lookahead 调度 + 切回前台大时间跳变夹断 + 停音主动停掉并断开所有活跃音频节点；
     - 双级 Gain 隔离：`masterGain` 管启停（`0 ↔ 1`），`duckGain` 管 `speak` 压低（`0.2 ↔ 1.0`）；`runner.ts` 在 `speak` 步骤用 `try/finally` 通知 `onSpeakStateChange(false)`，旧 token 不得拉起音量；
     - **全量停机链必停音乐**：将幂等 `stopAllMusic()` 置于 `stopLocalActivityOnly()` 首行（`if (!active) return` 之前），覆盖切后台/锁屏/`blur`/`pagehide`/`App.pause`/`appStateChange(false)`、蓝牙断连、本端/远端急停、手动摇杆接管、切换 Tab、打开设置抽屉、复位/微动/切设备。
4. **原生 AI 对话远程一键唤起（路线 A：`0x48` 解锁 + `0x42` 开启，免按机身按键）**
   - 在「🗣️ 说话」页顶部新增「🤖 小帮 R1 原生 AI 对话」卡片：大号主按钮 **「🎙️ 开始 AI 对话 / 下一句」**；
   - 每次蓝牙连接后首次点击自动先发 `0x48`（解锁 AI 模式）停顿 `150ms` 再发 `0x42 + roleId`（打开 AI 对话）；后续点同一按钮直接重发 `0x42 + roleId` 续聊下一轮，无需再去按小车机身顶部按键；
   - 提供角色号快捷切换（`0`–`5`，持久化到 `localStorage` `r1_ai_role_v1`）、独立「🔓 仅解锁 AI (`0x48`)」与「⏹ 退出/复位 (`0x40`)」按钮；开启 AI 对话前自动停掉正在运行的编排、伴舞音乐与电机，避免吵闹干扰小车收音；
   - 同步在 `bridge/server.py` 白名单放行严格长度校验后的 `0x42`（2 字节）与 `0x48`（1 字节），确保 APK / Web / Mac 桥接三模一致。
5. **手机竖屏防超长优化**
   - 顶部紧凑摆放「▶ 运行 / ⏹ 中止」+「🎵 伴舞选择 + 试听」+「保存与快捷载入」；步骤列表设置独立滚动区（`max-height`）并在运行时自动滚动到当前高亮步骤，避免 25+ 步长舞把主按钮顶出屏幕。

## 2. 明确不做什么
- 不向小帮 R1 硬件推送 MP3/PCM（R1 硬件协议不支持）；
- 不依赖外网 CDN 加载音频文件（确保平板离线 APK 100% 可播）；
- 本切片不做 JSON 文本导入/导出与复杂 DSP 混响效果器（保持手机/平板操作极简，如后续需要跨机导出可单独再加）；
- 不改动底层 BluFi 协议、BLE 队列、原生连接状态机或 Android 权限清单。

## 3. 影响面
- 新增：`web/src/audio/danceMusic.ts`（离线 Web Audio 伴舞合成器，可注入假时钟/Mock AudioContext 单测）
- 修改：`web/src/protocol/blufi.ts`（补充 3 个舞蹈点阵表情 `music`/`cool`/`wink`）
- 修改：`web/src/sequencer/runner.ts`（新增 `arc_left`/`arc_right`、`estimateSequenceDurationSec`、6 套内置预设、`SequenceRunner` `onSpeakStateChange` `try/finally` 回调）
- 修改：`web/src/storage/prefs.ts`（新增 `SavedProgram` 持久化、统一 `sanitizeProgram / sanitizeStep`、`safeSave()` 返回 `boolean`、草稿名称与 BGM 持久化）
- 修改：`web/src/main.ts`、`web/src/styles.css`（保存栏、同名覆盖确认、快捷载入双分组、BGM 选择与试听、全局停机链联动停音乐、步骤区独立滚动）
- 测试：扩充 `web/tests/sequencer_mode.test.ts`、`web/tests/prefs.test.ts`，新增 `web/tests/dance_music.test.ts`
- 文档：更新 `docs/current/PRD.md`、`docs/current/ARCHITECTURE.md`

## 4. 可执行验收标准（AC）
- **AC-1 保存与快捷载入**：用户可将当前编排命名保存至「我的节目」（含步骤与伴舞音乐），支持覆盖更新、另存副本、一键载入与删除；刷新/重启后完整保留；非法/超长步骤与存储配额溢出有安全兜底提示。
- **AC-2 6 套内置长舞预设**：5 套完整舞蹈预设预估时长均 ≥ 30 秒且符合防撞护栏（单步移动/弧线 ≤ 0.6s、速度 ≤ 55、对称/闭合路线），另有 1 套打招呼预设；`arc_left`/`arc_right` 编码合法差速 `0x41`；每套预设均可完整跑通单测。
- **AC-3 离线伴舞音乐与全量停音**：单测覆盖 5 首曲目调度、单 `AudioContext` 复用、异步 `resume()` 过期 `playToken` 防诈尸、`speak` 双级 Gain Ducking + `try/finally` 恢复、纯试听遇退后台/急停/断连立即停音且无泄漏；Web Audio 不可用时静默降级不阻断编排。
- **AC-4 原生 AI 对话三模打通**：`encodeUnlockAiPayload()` 生成 `[0x48]`，`encodeOpenAiPayload(roleId)` 生成 `[0x42, roleId]` 并校验 `0..255`；`bridge/server.py` 白名单仅放行合法长度的 `0x42`(2B) 与 `0x48`(1B) 并拦截非法长度与未知 opcode；开启 AI 对话前自动停电机、编排与音乐；角色号持久化有效。
- **AC-5 零回归与双视口取证**：前端全量单测 + 后端 `13/13` 单测 + `tsc`/`vite build`/`cap sync` 全绿，独立对抗审查 PASS；浏览器双视口（390×844 手机 + 1024×768 平板）截图验证无遮挡无报错。

## 5. 门禁与审查签核
- [x] Gate 1：方案只读对抗审查完成（已吸收 5 Critical + 4 Important）+ 用户已确认（含授权审完合入并出新版 APK）
- [x] Gate 2：全量单测（前端 42/42 + 后端 13/13）+ 构建 + `cap sync` + `gitleaks` 0 泄露 + 三视角审查 + Codex 异构终审 PASS（Critical 0 · Important 0）
- [x] Gate 3：双视口浏览器 UI 验证通过（390×844 手机竖屏 + 1024×768 平板横屏，0 控制台报错、0 横向溢出，保存/覆盖/另存副本/刷新持久化/删除/试听/6 套预设/9 表情/原生 AI 角色切换全通过）
- [x] Gate 4：已合入 `main`（`438476c`），GitHub Actions 云端编包全绿（Run `#52083097627`，1m41s，`apksigner` v2 + SHA-256 + `apkanalyzer` 权限校验全通过），GitHub Pages 同步更新 `HTTP/2 200`，已下载并核验最新正式签名包 `dist-apk/r1-remote-android.apk`（3.1 MB）
