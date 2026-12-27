# 系统架构文档（ARCHITECTURE）

> 状态：Active（Slice 001 已合入 main，已通过三视角与 Codex 异构审查）

## 1. 总体分层与职责边界
```
+---------------------------------------------------------------+
|                PWA 前端 (web/, Vite base:'./' + TS)           |
|   Views: Drive | Voice | Matrix(15x8) | Sequencer | Settings  |
+------------------------------+--------------------------------+
                               |
                R1Controller (状态机 + 编排器 + 心跳)
                               |
         CommandQueue (单发串行 + 1500ms超时 + 急停抢占)
                               |
         Payload Encoder (TS 唯一真源: [opcode, ...args])
                               |
             +-----------------+-----------------+
             |                                   |
   WebBluetoothTransport                 BridgeTransport
   (本地持有 seq=0..255                  (WebSocket /ws?token=xxx
    封装 4B BluFi 帧头)                   仅传 payload / stop)
             |                                   |
             v                                   v
       小帮 R1 (BLE)                    bridge/server.py (aiohttp+bleak)
                                        - 唯一权威 seq=0..255 + BluFi帧头
                                        - 600ms 电机看门狗 + active_driver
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
- 传输层帧头（仅由物理 BLE 持有者封装）：`[0x4D, 0x00, seq & 0xFF, payload.length, ...payload]`
  - 每次 BLE 物理连接建立时 `seq = 0`；仅在写入成功后递增 `seq = (seq + 1) & 0xFF`。
- 业务 Payload 规格（TS 唯一真源，`payload[0]` 必为 opcode，`payload.length <= 255`）：
  - `0x40` 复位：`[0x40]`（1B）
  - `0x41` 电机：`[0x41, int8(left), int8(right)]`（3B，范围 `-100..100`）
  - `0x43` 语音：`[0x43, voiceBytes.length, ...voiceBytes, ...textUtf8Bytes]`
    - 协议硬上限：`textUtf8Bytes.length <= 255 - 2 - voiceBytes.length`
    - UI 保守软上限：`textUtf8Bytes.length <= 180`（防范安卓 BLE MTU 247 静默丢包）
  - `0x44` 清屏：`[0x44]`（1B）
  - `0x45` 单点：`[0x45, x, y, on]`（4B）
  - `0x46` 滚动文字：`[0x46, brightness, ...textUtf8Bytes]`（硬上限 `textUtf8Bytes.length <= 253`）
  - `0x47` 自定义 15×8 图案：`[0x47, brightness, ...15Bytes]`（17B）

## 3. 模式判定与 PWA 缓存策略
1. **唯一判定顺序**：
   - 若 `location.protocol === 'http:'`：先以 `800ms` 超时请求同源 `/api/health`，仅当 HTTP 200、`Content-Type` 含 `application/json` 且 `mode === 'bridge'` 时进入 **Mac 桥接模式**；否则若 `isSecureContext` 且支持 `navigator.bluetooth` 进入直连模式，否则给出清晰指引（提示用 HTTPS 或开启 Mac 桥接）。
   - 若 `location.protocol === 'https:'`：不请求 `/api/health`，直接进入 **Web Bluetooth 直连模式**（零 Mixed Content 问题）。
2. **Service Worker 边界**：
   - 仅在 `isSecureContext && mode !== 'bridge'` 下注册 `./sw.js`；
   - `./sw.js` 显式放行 `/api/`、`/ws` 与非 GET 请求；HTML 采用 Network-First，静态资产采用 Cache-First；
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
5. **局域网访问令牌与物理网卡选择**：
   - `bridge/server.py` 启动生成 6 位随机 `token`，终端打印 `http://<物理局域网IP>:<port>/?token=<token>` 及 ASCII 二维码；
   - 选 IP 优先物理私网段，显式排除 `198.18.0.0/15`（FlClash TUN）、`127.*`、`169.254.*`，支持 `--host` / `--port` 覆盖。
