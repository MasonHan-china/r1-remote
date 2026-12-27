# Slice 002 — 独立安卓 APK（Capacitor 8 + 原生蓝牙自动回连 + 云端构建）

- 状态：Completed（Gate 1–4 全部通过，正式签名 APK 已由 GitHub Actions 云端编包并下载核验交付）
- 对应分支：`feat/002-android-apk-native-ble`
- 创建日期：2026-12-27

## 1. 目标
在不重复维护代码的前提下，将现有 `web/` 遥控器封装为独立安装的安卓 `.apk`（兼容安卓手机与安卓平板，脱离浏览器与外网依赖），实现三模统一架构：
1. **`capacitor-ble`（安卓 APK 原生蓝牙）**：通过 `Capacitor.isNativePlatform()` 优先识别，绝不注册 PWA Service Worker；首次连接验证服务成功后记住小帮 R1 的 `deviceId`（MAC）与名称，后续冷启动自动静默回连一次或点击按钮直接回连（无需系统弹窗挑设备）。
2. **`web-bluetooth` / `bridge` 零回归**：通过动态导入隔离原生插件，确保 GitHub Pages 网页 PWA 包体积与同步点击手势链零回归，Mac 桥接模式零回归。
3. **GitHub Actions 云端签名编译**：在 `ubuntu-latest`（Node 22 + Temurin JDK 21 + `gradle/actions/setup-gradle`）自动构建固定 Release 证书签名的 `r1-remote-android.apk`，支持后续版本免卸载覆盖升级，并用 `apksigner` 与合并 Manifest 校验出包质量。

## 2. Gate 1（Codex 对抗讨论）核心修订汇总
- **C1（物理断连统一与强类型错误）**：`R1Controller.onWriteError` 改为按 `transport.mode !== 'bridge'` 区分物理 BLE 持有者，引入强类型 `TransportTimeoutError` / `PayloadTooLargeError`（严禁靠字符串匹配 `'超时'`）；原生写超时设 `{ timeout: 1200 }`（内层）+ 队列 `1500ms`（外层），超时立即作废 `connGen`、清队列、停心跳并安全断开，断开清理未完成前禁止重连。
- **C2（退后台先停后断）**：统一幂等生命周期停机链：`冻结驾驶输入 → 中止编排/微动/心跳 → 清待发非零帧 → 优先发 (0, 0) 并等待确认或超时（1600ms） → 断开释放`。`App.pause` 立即停车，`appStateChange(false)` 在默认开启的「切后台自动释放蓝牙」下立即安全释放连接（返回前台不自动抢连，提供一键回连，方便手机/平板双端换手）。
- **C3（单连接锁 + 双代次状态机）**：`NativeBleTransport` 维护全局单连接任务锁、独立 `attemptId`（管连接/扫描流程）与 `connGen`（管物理 GATT 写入）。状态流：`Idle → initialize(androidNeverForLocation: true) → MAC 直连(5s) → [失败清理旧 GATT → requestLEScan 3.5s 精确匹配原 MAC → finally 必停扫描 → 重连一次(5s)] → 校验 FFFF/FF01/FF02 + startNotifications + getMtu → Ready`。每次 `await` 后校验 `attemptId`，过期连接必须安全释放；自动回连失败静默结束绝不弹选择器；手动断开后本次运行禁止自动回连。
- **C4（实际 MTU 硬校验）**：连接成功后调用 `BleClient.getMtu(deviceId)`，发帧前强校验 `payload.length <= Math.min(255, mtu - 7)`（ATT 3B + BluFi 4B），超限抛出非致命 `PayloadTooLargeError` 清晰提示，绝不静默截断或误触发断连。
- **I1（8.4.0 精确 API）**：`requestDevice({ namePrefix: '小帮R1' })`、`requestDevice({})`（扫全部）、`requestLEScan({}, cb)` 精确按 `deviceId` 匹配（不传 `services: [FFFF]`）、`write` 传 `DataView` 且 `{ timeout: 1200 }`、`startNotifications` 直接读 `DataView(buffer, byteOffset, byteLength)`。校验完服务并订阅成功后才持久化记住设备。
- **I2（权限与合并 Manifest 核验）**：同时将 `ACCESS_FINE_LOCATION` 与 `ACCESS_COARSE_LOCATION` 限制 `android:maxSdkVersion="30"`（`tools:replace`），Android 12+ 使用 `BLUETOOTH_SCAN(neverForLocation)` + `BLUETOOTH_CONNECT`，并在 CI 检查合并后 Manifest。
- **I3（安全区与动态加载）**：原生插件动态导入；补横屏左右安全区 `env(safe-area-inset-left/right)`，启用 Capacitor 8 `SystemBars` `insetsHandling: 'native'`。
- **I4（版本锁死与安全签名）**：固定 `@capacitor/core@8.7.2`、`@capacitor/cli@8.7.2`、`@capacitor/android@8.7.2`、`@capacitor/app@8.1.3`、`@capacitor-community/bluetooth-le@8.4.0`。Release 签名 keystore 仅存离线加密备份（`~/.cato/secrets/`）与 GitHub Actions Secrets（`storeType 'PKCS12'`），Release 构建缺 Secrets 强制失败不回退 Debug，PR 仅跑 Debug 构建；CI 用 `apksigner verify` 校验签名。

## 3. 明确不做什么
- 不打包 iOS `.ipa`；
- 不做后台定时延迟释放（WebView 后台定时器不可靠，直接采用停车后立即释放）；
- 不自建自定义原生扫描列表弹窗（复用插件原生选择器）；
- 不向仓库提交任何 keystore / 密钥 / 口令。

## 4. 可执行验收标准（AC）
- **AC-1 三模识别与零回归**：`detectAppMode()` 优先识别 `capacitor-ble` 且不注册 SW；现有 PWA 26 条前端单测与 13 条 Python 桥接单测全部通过。
- **AC-2 原生 BLE 状态机与安全护栏**：`native_ble.test.ts` 完整覆盖 `attemptId` 并发/过期取消、`connGen` 防晚写、`seq` 仅成功递增与 255→0 回绕、`getMtu` 校验抛出非致命 `PayloadTooLargeError`、直连失败→3.5s 短扫匹配原 MAC→`finally` 必 `stopLEScan`→重连一次、半途失败必断连清理、自动回连失败静默不弹选择器、手动断开不自动回连、取消选择抛 `UserCancelError`。
- **AC-3 退后台先停后断**：单测验证写入在途时调用 `disconnect()` 会等待停车帧发出（不 400ms 截断），且 `capacitor-ble` 写超时会断开底层物理 BLE 并清队列停心跳。
- **AC-4 云端编译与 APK 校验**：GitHub Actions `build-android-apk.yml` 在真实 `ubuntu-latest` 全绿通过，`apksigner verify` 校验签名有效，合并 Manifest 权限符合 Android 12+ / ≤11 约束，并成功下载最终 `r1-remote-android.apk` 至本机校验完整性。

## 5. 门禁与审查签核
- [x] Gate 1：Codex 方案对抗讨论完成并吸收全部 4 Critical + 4 Important
- [x] Gate 2：全量单测（前端 34/34 + 后端 13/13）+ 构建 + `cap sync` + `gitleaks` 0 泄露 + Codex 独立代码审查 PASS（Critical 0 · Important 0）
- [x] Gate 3：GitHub Actions 云端编包全绿（Run `#52073822883`，3m9s）+ `apksigner` v2 签名与证书 SHA-256 校验通过 + `apkanalyzer` 成品 APK Manifest 权限核验通过 + GitHub Pages `HTTP/2 200` 零回归
- [x] Gate 4：下载最终正式签名包 `dist-apk/r1-remote-android.apk`（3.0 MB）至本机并核验完整性与 SHA-256
