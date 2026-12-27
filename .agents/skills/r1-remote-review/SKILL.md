---
name: r1-remote-review
description: 小帮 R1 双模 PWA 遥控器专项对抗审查清单。
---

按以下维度逐条对抗审查 `git diff` 与切片工单，分级输出 `Critical / Important / Minor`：

1. **安全与急停护栏（Critical）**：
   - 摇杆/方向键在 `pointerup`、`pointercancel`、`blur`、`visibilitychange`、卸载页面时是否必定触发 `(0, 0)` 急停？
   - 急停指令是否能绕过节流并清空待发摇杆帧？
   - 编排器移动步骤结束、取消或异常时是否必定补发 `(0, 0)`？
2. **BLE 协议与队列正确性（Critical）**：
   - 是否存在绕过串行队列直接调用 `writeValue*` 的并发风险？
   - Web Bluetooth 是否误将 `0000ffff` 放入 `filters`（实测 R1 广播包 `uuids=[]`，必须按 `namePrefix: '小帮R1'` + `optionalServices`）？
   - UTF-8 字节长度校验是否准确（含中文 3 字节与 emoji 4 字节），严禁静默截断或长度字节溢出 `>255`？
   - 电机速度 int8 有符号编码是否正确（负数补码、幅值限幅 `-100..100`）？
3. **双模与 PWA 可靠性（Important）**：
   - HTTPS 与 HTTP 桥接模式是否存在 Mixed Content 冲突？
   - Service Worker 缓存策略是否会拦截 `/api/` 或 `/ws` 导致桥接模式失效？
   - `bridge/server.py` 是否存在并发客户端同时写 BLE 引发崩溃或异常断开后锁死的问题？
4. **移动触控体验（Important/Minor）**：
   - 摇杆与方向键、15×8 画板是否加了 `touch-action: none` 与 `user-select: none`，防止安卓触摸拖动触发页面滚动/下拉刷新？
   - 手机竖屏与平板横屏是否无横向溢出、遮挡或过小点按目标？
