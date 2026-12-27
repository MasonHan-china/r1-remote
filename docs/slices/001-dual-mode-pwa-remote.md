# Slice 001 — 小帮 R1 双模 PWA 遥控器与 Mac 桥接服务

- 状态：Done（已通过三视角与 Codex 异构复核、双视口取证与点阵实测校准，并经授权发布 GitHub Pages）
- 对应分支：`feat/001-dual-mode-pwa-remote`
- 创建日期：2026-12-27

## 1. 目标
交付面向安卓手机（竖屏）与安卓平板（横屏）的小帮 R1 双模 PWA 遥控器：
1. **双模稳定连接**：安卓 Chrome/Edge **Web Bluetooth 蓝牙直连**（可添加到主屏幕离线使用）+ **Mac 本地 WebSocket 桥接**（扫码即用，支持手机和平板同时打开，带看门狗与全局急停同步）。
2. **四大模块完整可用（首版去冗余版）**：
   - **方向遥控**：虚拟摇杆（死区 0.15）+ 十字方向键/原地转圈 + 低/中/高三档速度（35/55/80）+ 松手急停 + 醒目急停键 + 设置内左右轮 0.3s 微动校准与方向反转；
   - **语音播报**：文本 + 字节计数（软上限 180B）+ 8 种 CosyVoice 音色 + 预设短语与轻量自定义芯片（自动本地保存）；
   - **15×8 点阵屏**：滚动文字 + 亮度 + 清屏 + 6 个预设可爱表情 + 15×8 触摸涂画板（当前画作自动暂存）+ 垂直/水平翻转校准；
   - **简易编程编排**：移动/说话（含自动估算等待时长）/点阵/等待 4 类步骤增删改序、2 套内置示例节目（「帮帮号打招呼」「开心扭扭舞」）、当前编排自动暂存、运行高亮与随时中止急停。

## 2. 明确不做什么
- 不打包 `.apk`（留作 TD-01）；
- 不做多列表 CRUD 管理弹窗；
- 前端 TS 作为唯一 payload 编码真源，Python 桥接端不重复编写 `0x40`–`0x47` 编码器；
- 未经用户授权绝不 `git push` 或线上发布。

## 3. 影响面与文件清单
- `web/`：Vite（`base: './'`）+ TypeScript + Vitest
  - `src/protocol/blufi.ts`：业务 payload 编码（`0x40`–`0x47`）、UTF-8 长度校验、BluFi 帧头封装函数、15×8 位图编码与水平/垂直翻转
  - `src/transport/types.ts`、`src/transport/queue.ts`：串行队列、1500ms 写入超时、摇杆节流与合并、急停绕过节流与去重强发
  - `src/transport/webBluetooth.ts`：`namePrefix: '小帮R1'` + 全设备兜底、连接归零 `seq`、重连重建 GATT 特征与 Notify 日志
  - `src/transport/bridgeClient.ts`：`/api/health` 800ms 探测、WS `/ws?token=...` 连接、接收全局 `emergency_stop` 广播
  - `src/controller/r1Controller.ts`：状态机、200ms 驾驶保活心跳、校准参数（`localStorage`）
  - `src/sequencer/runner.ts`：可取消编排引擎（含移动保活心跳与收尾自动停车、说话自动估算等待时长）
  - `src/ui/*`：手机竖屏 / 平板横屏自适应遥控界面、指针捕获摇杆/方向键、15×8 触摸画板、设置与排障日志抽屉
  - `public/manifest.webmanifest`、`public/sw.js`、`public/icons/icon-192.png`、`public/icons/icon-512.png`
  - `tests/*.test.ts`：协议、队列/急停/超时、编排、模式判定全量单测
- `bridge/`：
  - `bridge/server.py`：`aiohttp` + `bleak`（静态托管 `web/dist`、`/api/health`、`/ws` 令牌校验、权威 `seq` 封装、600ms 电机看门狗、`active_driver_id`、500ms 全局急停冷却窗与广播、60s 空闲断 BLE、物理局域网 IP 选择与终端二维码打印）
  - `bridge/net.py`：局域网物理私网 IP 选址（过滤 `198.18.0.0/15` 等虚拟地址）
- `tests/`：Python 桥接端 `seq` 递增与归零、600ms 看门狗、500ms 急停冷却、多端广播、IP 过滤与 token 鉴权单测

## 4. Gate 1 审查修正汇总（全部已吸收）
- **C1**：`seq` 下沉到物理 BLE 持有者（`WebBluetoothTransport` 与 `bridge/server.py`），前后端仅传业务 payload。
- **C2**：桥接唯一采用 WS `/ws` + 前端 200ms 驾驶心跳 + 服务端 600ms 看门狗 + 断连/退出强停。
- **C3**：桥接新增 `active_driver_id` + 500ms 急停冷却窗 + `emergency_stop` 全局广播。
- **C4**：明确 `payload = [opcode, ...args]` 精确公式与 TTS 180B 保守软上限。
- **C5**：`setPointerCapture` + 禁用 `contextmenu` + 急停绕过节流与去重 + 1500ms BLE 写入超时防死锁。
- **I1–I4 & M1–M3**：`base: './'` + 真 PNG 图标 + 明确模式判定顺序 + SW 放行 `/api/` `/ws` + 断开释放蓝牙 + 60s 桥接释放 BLE + 水平翻转与微动校准 + 说话自动估算等待 + 砍 Python 冗余编码与 CRUD 弹窗 + 过滤 FlClash IP + 6 位随机二维码 token + 摇杆死区 0.15。

## 5. 可执行验收标准（AC）
- **AC-1 协议与帧头**：TS 单测覆盖 `0x40`–`0x47` payload、`seq` 回绕与仅写入成功自增、负数 int8、UTF-8 溢出拦截与 180B 软上限、15×8 位图与垂直/水平翻转。
- **AC-2 队列、急停与防死锁**：TS 单测验证严格串行、1500ms 写超时释放、高频摇杆合并、急停绕过节流与去重强发、200ms 驾驶保活心跳。
- **AC-3 编排器可控性**：TS 单测验证 4 类步骤执行、说话默认等待估算、移动步保活与结束补停、中止或收到全局 `emergency_stop` 立即停步并停车。
- **AC-4 桥接服务安全机制**：Python 单测覆盖 `seq` 跨端唯一递增与重连归零、600ms 看门狗超时自动停、多端急停 500ms 冷却与广播、token 鉴权拒绝非法连接、过滤 `198.18.x.x` 虚拟 IP。
- **AC-5 浏览器双视口取证**：手机竖屏（390×844）与平板横屏（1024×768）验证四大模块渲染、点阵涂画、编排操作、无控制台报错并截图。
- **AC-6 真机实测**：手机/平板实测直连与桥接，验证前进/转向/松手急停、语音播报、15×8 表情与手绘（已实测校准为高位在上 MSB-top）、运行组合动作节目。

## 6. 门禁与审查签核
- [x] Gate 1：方案对抗审查通过 + 用户拍板
- [x] Gate 2：机器门禁全绿 + 独立对抗审查与 Codex 异构复核 Critical/Important 清零
- [x] Gate 3：双视口浏览器取证通过 + 真机实测校准点阵 MSB-top
- [x] Gate 4：获用户明确授权，发布 GitHub Pages HTTPS 托管
