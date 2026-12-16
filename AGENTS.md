# GKD 个人订阅规范与流水线 - 工作区入口

本工作区维护已实现的去中心化 GKD 个人订阅流水线（找活源 -> 审核入池 -> 按 App 聚合与个人分发）。设计已放行，不要按历史计划重新搭建项目。

## 新会话先做什么

1. 读 [CONTEXT.md](CONTEXT.md) 确认当前任务和未验收项，再读[项目定界](_shared/vision-and-framing.md)。运行 `git status -sb`、`git remote -v`，辨别官方模板、个人实例和未提交的工作；不要覆盖用户修改。
2. 查[验收记录](docs/acceptance/mvp-v0.3.0.md)核对事实，查[路线图](docs/roadmap.md)区分当前目标与候选优化。优先完成 MVP；没有用户确认，不把待办视为授权，不自行扩大范围。
3. 开发遵循[协作流程](docs/development-workflow.md)：一个独立问题一个分支和 PR，CI 通过后等维护者确认再合并。不要把个人实例中的配置、规则或发布文件同步回官方模板。
4. 交接时更新 `CONTEXT.md` 的下一步和对应记录，写清已验证、未验证、证据和阻塞项。不要记录凭据、个人邮箱、快照或机器专属临时路径。

## 目录导航

| 路径 | 职责 |
|---|---|
| `CONTEXT.md` | 一屏总览：三阶段流水线结构与状态判定规则 |
| `_shared/` | 稳定参考（Factory）：跨阶段不变的项目定界、红线原则与共享规范 |
| `stages/` | 按顺序编号的 3 个工作阶段，每阶段自带 `CONTEXT.md` 契约与 `output/` 产物目录 |
| `_tools/` | 工作区校验脚本；`links.py` 校验所有相对链接与输入路径 |

## 按当前任务路由

| 场景 | 先读这里 | 停在何处 |
|---|---|---|
| 确认实现与交付进度 | [CONTEXT.md](CONTEXT.md) 与[验收记录](docs/acceptance/mvp-v0.3.0.md) | 对照当前工作区和证据，说明下一步 |
| 细化 Step 1（找活源） | [01_discover](stages/01_discover/CONTEXT.md) | 该阶段 `## Check` |
| 细化 Step 2（审核入可选池） | [02_audit](stages/02_audit/CONTEXT.md) | 该阶段 `## Check` |
| 细化 Step 3（按 App 聚合与分发） | [03_aggregate-distribute](stages/03_aggregate-distribute/CONTEXT.md) | 该阶段 `## Check` |
| 校验工作区链接完整性 | 运行 `python -I _tools/links.py` | 确认输出 `0 broken` |

## 两条硬约束

1. **检查门禁**：上一阶段的 `## Check` 未通过前，不进入下一阶段，也不提前编写实现代码。
2. **中立与隐私红线**：本仓库不内置任何商业 App 广告规则；不向公网上传任何个人手机快照；不执行陌生仓库的构建脚本。
