# R1 Remote — 仓内开发规则与护栏

## 项目定位
面向安卓手机与安卓平板的「小帮 R1（帮帮号）」三模遥控器：支持 **安卓独立 APK 原生蓝牙（免浏览器、免外网、记住设备自动回连）**、**Web Bluetooth 网页直连（PWA）** 与 **Mac 本地 BLE 桥接（局域网兜底）**，内置方向遥控、语音播报、15×8 点阵屏控制与简易编程编排四大模块。

## 技术栈
- 前端：`web/` — Vite（`base: './'`）+ TypeScript + Vitest + PWA + Capacitor 8.7.2（`@capacitor/android@8.7.2`、`@capacitor/app@8.1.3`、`@capacitor-community/bluetooth-le@8.4.0`）
- 桥接后端：`bridge/server.py` — Python 3.13 + `bleak` + `aiohttp`（WebSocket `/ws` + `/api/health` + 托管 `web/dist`）
- 协议单一真源：前端 TS 唯一负责 `0x40`–`0x49` 业务 payload 编码与 `FF02` 状态回包解析；物理 BLE 连接持有者（`NativeBleTransport`、`WebBluetoothTransport` 或 `bridge/server.py`）唯一负责封装 4 字节 BluFi 帧头与递增 `seq`。
- App 端 AI 对话模块：`web/src/ai/`（`config.ts`、`client.ts`、`streamParser.ts`、`micRecorder.ts`、`chatController.ts`）— BYOK 国内直连 ASR + 流式 SSE LLM → `0x43` 首句抢发朗读 + `0x47` 点阵表情联动。

## 硬护栏（违反即 Critical）
1. **BluFi `seq` 归属物理 BLE 连接持有者**：`R1Transport` 只传业务 payload（`[opcode, ...args]`），严禁前端预拼 BluFi 帧头。每次物理 BLE 建立连接归零 `seq=0`，仅在确认写入成功后自增。
2. **电机防暴走与双端看门狗**：
   - 前端摇杆/方向键必须绑定单 `pointerId` + `setPointerCapture` + `touch-action: none` + `user-select: none` + 禁用 `contextmenu`；在 `pointerup`/`pointercancel`/`blur`/`visibilitychange`/`pagehide` 时必发 `(0, 0)`。
   - 非零速度驾驶或编排移动期间，前端每 `200ms` 发一次保活帧；`bridge/server.py` 设 `600ms` 电机看门狗，超时、控车端 WS 断连或服务端 `SIGINT/SIGTERM` 退出时强制立即写入 `(0, 0)`。
   - 急停指令 `(0, 0)` 绕过节流与去重缓存；桥接端收到急停开启 `500ms` 冷却窗（丢弃期间非零电机帧）并向全部在线客户端广播 `emergency_stop`。
3. **BLE 串行写入队列与超时防死锁**：单次最多 1 个 in-flight write，每次 BLE 写入带 `1500ms` 超时保护；超时或断连立即清队列并转断连态。
4. **小帮 R1 广播发现规则**：实测本机 R1 广播包 `uuids=[]`，仅广播名称 `小帮R1-...`。Web Bluetooth 必须用 `filters: [{ namePrefix: '小帮R1' }]` + `optionalServices: ['0000ffff-0000-1000-8000-00805f9b34fb']`，并提供「扫描全部设备」兜底；严禁把 `0000ffff` 放进 `filters`。`requestDevice()` 必须在同步点击回调中调用，重连须重建 `service/char/notify`。
5. **帧长度、BluFi 多包分片与 MTU 硬校验**：单帧 BluFi `data_len <= 255`；`0x43` 语音载荷支持经标准 ESP32 BluFi 多包分片（`FRAG 0x10`，非末片含 2B LE 剩余长度、末片 `FRAG=0`）突破单帧限制，协议总载荷上限 `1024` 字节，应用层长文本上限 `2000` 字并按标点/Unicode 码点安全切分至 `<= 240B/段`（绝不截断半个多字节字符或 emoji）；`0x46` 滚动文字文本 `<= 253` 字节；同一逻辑指令的全部分片须在串行锁内原子写出不穿插电机心跳，分片中途遇急停/断连/超时/写错须立刻中止剩余分片并断开重置 BLE 杜绝半包污染。
6. **PWA 与原生/桥接入口隔离**：`detectAppMode()` 必须优先检测 `Capacitor.isNativePlatform()` 进入 `capacitor-ble`；仅在 `web-bluetooth` 纯网页模式注册 SW；原生模式与桥接模式绝不注册 SW。原生模式通过 `BleClient.getMtu()` 计算 `maxChunk = min(255, max(16, mtu - 7))` 对每片校验 `frame.length <= mtu - 3`，超逻辑总上限（`>1024B`）抛非致命 `PayloadTooLargeError` 不得误断连。
7. **局域网桥接安全与网卡过滤**：启动生成 6 位随机 `token` 拼入终端二维码链接（`?token=xxx`），WS 握手校验 token，不开放 `*` CORS；选局域网 IP 时优先物理私网段，过滤 `198.18.0.0/15`（FlClash TUN）、`127.*`、`169.254.*`。
8. **安全、BYOK 密钥隔离与发布纪律**：严禁提交密钥/手机号/隐私；BYOK AI Key 仅存本机 `localStorage`（`AndroidManifest.xml` 保持 `android:allowBackup="false"` 与 `android:dataExtractionRules="@xml/data_extraction_rules"` 禁止云备份与 D2D 迁移，切换服务商清空旧密钥并拦截跨源复用，URL 强制 `https://` 或本机 `localhost` 且禁 `?/#`，异常/日志全量脱敏）；Android WebView 麦克风权限仅放行严格同源 `RESOURCE_AUDIO_CAPTURE`；AI 说话微摆默认关闭且开启时硬限速度 `<= 40`、时长 `<= 250ms`，中止 AI 或编排必立停 `(0,0)`；未经用户明确授权严禁 `git push` 或线上部署。

## 常用门禁命令
- 前端单测：`cd web && npm test`
- 前端类型检查与构建：`cd web && npm run build`
- 后端单测：`.venv/bin/python -m unittest discover -s tests -v`

## 已知雷区清单
- **Web Bluetooth 安全上下文**：安卓 Chrome/Edge 仅在 `https://` 或 `http://localhost` 暴露 `navigator.bluetooth`；局域网明文 `http://192.168.x.x` 只能走 Mac 桥接模式。
- **安卓浏览器与权限**：国内自带浏览器普遍不支持 Web Bluetooth，直连必须用 **Chrome** 或 **Edge**；安卓 11- 需开定位服务，安卓 12+ 需授「附近设备」权限。
- **Android WebView 录音权限成对声明**：Android WebView / Chromium `AudioManagerAndroid` 选择音频输入设备时强制要求同时声明 `android.permission.RECORD_AUDIO` 与 `android.permission.MODIFY_AUDIO_SETTINGS`；缺少后者会在真机触发 `Could not start audio source`（`Unable to select communication device!`），且在 CI Manifest 校验中双权限均不可缺省。
- **BLE 单连接独占**：R1 被手机/平板/Mac/官方 App 任一端连上即停止广播，需提供一键「断开释放蓝牙」，桥接端全部 WS 断开 60s 后自动释放 `BleakClient`。
- **硬件实测结论与待校对项**：真机实测确认 `0x47` 15×8 点阵为 **高位在上（MSB-top：`bit 7 = 顶行`、`bit 0 = 底行`）**，已设为默认编码；`0x41` 左右轮极性、`0x47` 水平方向、`0x46` 中文滚动字库仍在 Gate 3 真机实测核对，前端设置抽屉保留反转校准与微动测试按钮。
