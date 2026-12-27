---
name: slice-workflow
description: 本仓库标准 5 步切片开发与 4 个 Gate 执行规程。
---

1. 任何新增功能或结构修改前，先读 `AGENTS.md`、`docs/current/PRD.md`、`docs/current/ARCHITECTURE.md`。
2. 复制 `docs/slices/_TEMPLATE.md` 创建一次性切片工单，经独立只读子 Agent 做方案级对抗审查并停在 Gate 1 请用户拍板。
3. 拍板后从 `main` 切独立分支（`feat/...` / `fix/...`），按 TDD 同步编写测试与实现。
4. 运行全部机器门禁（`web` 单测 + 类型构建 + Python 桥接单测），再触发独立对抗审查闭环至 `Critical / Important` 清零，同步活文档后在 Gate 2 请用户批准合并。
5. 浏览器双视口（手机竖屏 + 平板横屏）取证并交用户真机 UAT（Gate 3）；未经用户授权严禁 `git push` 或线上发布（Gate 4）。
