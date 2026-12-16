# 迭代路线图

基线：2026-12-16。先看[当前交接](../CONTEXT.md)和[MVP 验收证据](acceptance/mvp-v0.3.0.md)。下列编号是本地计划编号，不是 GitHub Issue 号；版本是建议目标，不是发行承诺。`[x]` 注明实际验证边界（本地 `main` 落地 vs 远端推送/真机确认），`[ ]` 表示尚未闭合。

## M1：MVP 收尾（拟发布工具 v0.3.0）

按顺序完成。不要为了后续优化延迟验收，也不要在没有授权时建仓、改设置、合并或发版。

- [x] M1-00：官方 CI、个人实例真实探测、自动升版与推送、重复运行不空提交、手机首次导入。
- [ ] M1-01：确认原有手机订阅从 v2 原地更新至 v3。待主人推送本地 `main` 到官方模板仓、同步个人实例 `my-gkd-feed` 并在手机 GKD 确认实际刷新方式（不用首次导入替代原地更新）。
- [ ] M1-02：将验收记录、路线图、协作流程和工作区入口一起送审。已合并至本地 `main`（`62172ab`）并同步最新文档，待主人推送远端并完成审阅后勾选。
- [ ] M1-03：维护者选择许可证并确认适用范围后，再在 `chore/open-source-license` 落地。公开可读不等于已授权再分发。
- [ ] M1-04：`docs/contributing` 补充贡献说明、Issue 和 PR 模板。由维护者决定官方 `main` 保护策略，不要把阻止机器人写入的规则照搬到运行实例。
- [ ] M1-05：`chore/release-v0.3.0` 核对包版本、CLI、标签、变更说明和已知限制。通过 CI 并获批准后，从合并后的提交打标签、发 Release，记录链接。不能将手机订阅 v3 当成工具版本。

截至基线，`package.json` 是 `0.1.0`，已有工具标签 `v0.2.0`；下一次发布前必须重新核对二者。M1 的交付边界是可复现的工具和虚构 App 更新闭环，不宣称所有第三方规则都通过真机验证。

## M2：个人使用体验（候选 v0.4.0）

**保留余量设计。** 用户以后可能安装新 App，不应只为减少待审数量就把来源或规则池裁成当前已安装列表。覆盖哪些 App 与是否人工复核存疑项是两个独立决策。

- [ ] `feat/review-focus`：先设计覆盖策略与关注范围的关系。已有 `allowlist`、`all_except`；当前已通过三模式安全阀（默认 `hard_only`）与按 App 检索/导出缓解人工审批阻塞，暂不将 `reviewFocus`、`hybrid` 写进活跃配置。
- [x] `feat/review-by-app`、`feat/review-export`：已落地本地 `main`（`d40b404`、`9171701`）并通过本地全量测试（`pnpm verify` 32 文件 / 197 测试、`pnpm test:spike` 7 文件 / 11 测试）。支持按 App、全局、已订阅或 MR 检索与交互审阅，以及分片脱敏导出与双平台路径保护；远端推送与实例同步待主人确认。
- [x] `feat/subscription-selection`、`feat/build-summary`：已落地本地 `main`（`945d809`、`ff8d7a0`）并通过本地全量测试。支持实时订阅现值查询、`subscribe` 交互选 App 与 `status` 四段漏斗摘要；远端推送与实例同步待主人确认。
- [x] `test/audit-quality`：已落地本地 `main`（`5d05c37`）并通过本地全量测试（`tests/audit/audit-quality-benchmark.test.ts`）。以标注样本独立评测硬红线拦截与存疑识别质量，不把 PASS 比例当准确率；远端推送待主人确认。
- [x] `feat/audit-policy-mode`（方案二精简重构）：已落地本地 `main`（`9876919`）并通过本地全量测试。在 `config/audit-policy.json` 引入 `mode: "hard_only" | "off" | "strict"`（默认 `hard_only` 仅拦 `HR-01..10` 硬红线，存疑 `MR-01..08` 提醒不阻断入池），同时保留 ADR-05（AI 仅作纯建议且对静态 `REJECT` 零可见）；远端推送、实例同步与手机真机原地更新待主人确认。

## M3：长期稳定性（候选 v0.5.0）

- [x] `test/multi-round`、`test/network-resilience` & `refactor/discover-stateless-probe`（方案二精简重构）：已落地本地 `main`（`53b63d4`、`255350b`）并通过本地全量测试（含 `tests/e2e/multi-round-resilience.test.ts`）。将 Step 1 收敛为无状态每轮直拉 + 损坏 blob 自愈写 + 整轮零活源熔断，覆盖部分源超时、故障恢复、归档与零活源熔断保护；远端推送、实例同步与线上多轮观察待主人确认。
- [x] `feat/discovery-progress`、`feat/discovery-budget`：已落地本地 `main`（含 `tests/discover/budget-and-progress.test.ts`）并通过本地全量测试。支持 `--budget-ms`（耗尽免计失败次数）、`--source-timeout-ms`（单源超时计 `ERR_TIMEOUT`）与 `stderr` `--progress` / `--quiet`（不污染 `--json` 标准输出）；远端推送与实例同步待主人确认。
- [ ] `test/device-performance`：测量解析时间、内存、耗电和大规模规则的实际影响。文件大小不等于运行成本。
- [ ] `chore/upgrade-actions`：处理 Action 自身的 Node 20 弃用警告，分别验收官方 CI 和实例 CD。不要与项目 Node 24 基线混淆。

## M4：产品化（候选 v1.0.0）

- [ ] `feat/upstream-update`、`feat/version-management`：设计 Template 实例可审查、可回退的工具升级方式，保留原有配置、订阅 ID 和版本历史。
- [ ] `feat/easy-deployment`：降低首次部署门槛。是否拆分独立 Action 或 npm 包，待实际需求决定。
- [ ] `docs/open-spec-v1`、`docs/migration-guide`：补齐开放规范、兼容约束和迁移演练，再评估是否具备稳定发布条件。

每次只选一个可独立验收的问题，依[开发流程](development-workflow.md)推进。完成时附 PR、提交或实测证据；若优先级改变，注明原因并更新交接快照。
