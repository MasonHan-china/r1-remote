# 技术债与后续演进登记（TECH_DEBT）

| 编号 | 事项 | 原因/背景 | 建议时机 |
|---|---|---|---|
| TD-01 | Capacitor 封装独立 Android APK | **已于 Slice 002 收口**：采用 Capacitor 8.7.2 + `@capacitor-community/bluetooth-le@8.4.0` + GitHub Actions Release 签名构建 | Done (Slice 002) |
| TD-02 | Mac 桥接端接入大模型语音互动 | 桥接服务已在 Mac 侧运行，未来可叠加 ASR/LLM 让孩子直接对话驱动小车编排 | 首版遥控稳定后按需迭代 |
| TD-03 | 中文滚动文字在 15×8 点阵上的实际显示能力校验 | 公开资料未明确 `0x46` 对中文 UTF-8 的固件字库支持程度，需真机 UAT 实测后补全前端提示 | Gate 3 真机实测时验证 |
