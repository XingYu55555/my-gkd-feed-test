# GKD 个人订阅规范与流水线 - 流水线总览

核心主线：从 GitHub 无状态直拉并验活公开订阅源 -> 确定性静态筛查与三模式安全阀入池 -> 按 App 聚合裁剪并分发至个人 GitHub 仓库。

## 交接快照（2026-12-16，上海时间）

- **当前状态（本地 `main`）**：已合入 M2 个人体验增强（按 App 审阅 `audit list-pending`/`review`、导出分片与双平台路径保护 `audit export-review`、订阅现值与交互选 App、四段漏斗 `status` 摘要、审核质量评测）与方案二精简重构（`config/audit-policy.json` 默认 `hard_only` 三模式安全阀 + 无状态每轮直拉 Discover、损坏 blob 自愈写与整轮零活源熔断），相关设计与总览文档已同步。
- **本地全量验证已通过**：`pnpm verify`（32 个测试文件 / 197 项测试）、`pnpm test:spike`（7 个测试文件 / 11 项测试）与 `python -I _tools/links.py`（`0 broken`）均已通过。
- **下一步（待主人操作确认）**：
  1. 将本地 `main` 推送至官方模板仓 `XingYu55555/gkd-personal-feed` 并确认远端 CI 通过；
  2. 将工具更新同步至个人实例 `XingYu55555/my-gkd-feed`（不把个人配置、规则或发布文件回传官方模板）；
  3. 在手机 Android GKD 上确认原有订阅 `GKD Demo Feed`（ID `882642838`）从 v2 原地更新至 v3（不删除重加、不凭 HTTP 200 替代真机观察），并将结果记入[验收记录](docs/acceptance/mvp-v0.3.0.md)。
- **随后**：按[协作流程](docs/development-workflow.md)与[路线图](docs/roadmap.md)补齐开源许可证、贡献规范后，再筹备工具 `v0.3.0` 发版（订阅 v3 不是工具发行版）。
- **仓库边界**：`XingYu55555/gkd-personal-feed` 是技术中立的官方源码模板；`XingYu55555/my-gkd-feed` 是独立的公开验收实例，只发布虚构 App。

| 阶段 | 单一职责 | 阶段契约 |
|---|---|---|
| `01_discover` | 公开订阅源无状态直拉、四维验活与整轮零活源熔断 | [CONTEXT.md](stages/01_discover/CONTEXT.md) |
| `02_audit` | 静态筛查 + 三模式安全阀（默认 `hard_only`，可选人工终审与 AI 建议）入池 | [CONTEXT.md](stages/02_audit/CONTEXT.md) |
| `03_aggregate-distribute` | 按 App 聚合、制定开放规范与个人分发 | [CONTEXT.md](stages/03_aggregate-distribute/CONTEXT.md) |

- **Factory（稳定参考）**：[vision-and-framing.md](_shared/vision-and-framing.md)
- **Product（阶段产物）**：各阶段目录内的 `output/`

设计阶段以 `output/` 中的产物和阶段 `## Check` 放行为准，`.gitkeep` 不计。实现和运行状态另以源码、测试、Actions 记录及用户真机反馈为准，不能由设计文档存在推断。
