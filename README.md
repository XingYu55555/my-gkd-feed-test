# GKD Personal Feed

用你自己的 GitHub 仓库，全自动发现、安全筛查并按需聚合专属的 [GKD](https://github.com/gkd-kit/gkd) 个人订阅。

> [!NOTE]
> **规则中立与公私分仓声明**：本仓库仅作为官方源码模板提供自动化流水线，不内置、不托管、不直接分发任何商业 App 广告规则，也不包含任何第三方商业包名。请通过 **Use this template** 或 **Fork** 创建你自己的独立个人实例仓库生成订阅，不要把个人配置、`custom/` 规则或发布产物同步回官方模板。

[核心特性](#核心特性) · [工作原理](#工作原理) · [快速上手](#快速上手) · [常用 CLI 命令](#常用-cli-命令) · [完整文档](#完整文档) · [免责声明](#免责声明)

---

## 为什么需要它

- **订阅源经常失联**：社区大订阅库时常归档或停更，失效后只能反复重找链接。
- **陌生源不敢直接用**：网上搜到的第三方规则质量参差不齐，直接导入担心误触支付、账号或系统权限界面。
- **只想订自己装的 App**：大订阅动辄覆盖几百个 App，你其实只需要自己常用的那十几个，顺便叠加几条自己写的规则。

将本模板建为你自己的独立 GitHub 仓库，由 GitHub Actions 每天定时完成 **无状态找活源 -> 三模式静态安全筛查 -> 按 App 裁剪打包**，手机 GKD 直接订阅你自己的仓库即可。

---

## 核心特性

- **无状态直拉 + 整轮零活源熔断**：每轮直拉 `pinned`、`seeds` 与可选 GitHub Search 候选源，按 4 级协议定位静态产物，全程 SSRF 防护且绝不执行陌生仓库脚本；本地损坏 blob 自动校验并原子自愈写；单源瞬断跳过不复活旧缓存，全网故障致零活源时触发整轮熔断，保护历史发布不被清空。
- **三模式安全阀，默认开箱即同步**：默认 `hard_only` 模式自动拦截 `HR-01..10` 硬红线（防崩溃、系统安全包、高危资金与权限动作等），存疑 `MR-01..08` 仅输出提醒而不阻断入池——**不人工逐条审也能全量同步到手机，在 GKD 内按需开关**；也可按需切至 `off` 或零信任 `strict` 模式。
- **无需 AI API Key，AI 永不越权**：核心筛查 100% 确定性离线运行；想复查存疑项时可用 `audit list-pending`、`audit review` 或 `audit export-review` 导出脱敏审核包交给网页版 AI 辅助分析，即便接入可选 AI 也永远仅作纯建议，对静态 `REJECT` 零可见且永不自动覆写。
- **按 App 精准裁剪 + 私人规则优先 + 零空提交**：叠加本地 `custom/` 私有规则（最高优先级），按当前订阅配置裁剪并执行原子依赖簇去重；规则无实质变化时不产生空提交，也不空刷版本号。
- **公私分仓 + 隐私红线**：绝不向公网上传任何个人手机快照；不想公开订阅清单可直接建 Private 仓库（见 [公有与私有仓库指南](docs/private-repo.md)）。

---

## 工作原理

```mermaid
flowchart LR
  S["pinned / seeds / 可选 GitHub Search"] --> D["Step 1: discover\n无状态直拉 + 4级定位\nSSRF防护 + 零活源熔断"]
  D --> A["Step 2: audit\n三模式安全阀 (默认 hard_only)"]
  A -->|"硬红线 HR-01..10 / 人工 REJECT"| X["拦截并记报告"]
  A -->|"通过入池\n(hard_only 下含存疑提醒)"| P["安全规则池"]
  A -->|"存疑 MR-01..08\n默认提醒 / strict 阻断"| R["审阅清单 .audit/"]
  R -.->|"可选人工复核"| DEC["config/audit-decisions.json"]
  DEC --> A
  P --> G["Step 3: aggregate\n离线按 App 裁剪 + 原子簇去重"]
  C["config/subscribe.json\n+ custom/"] --> G
  G --> O["dist/gkd.json5\n+ dist/audit-report.md"]
  O --> M["零空提交发布 -> 手机 GKD 订阅"]
```

### 三阶段摘要

1. **Step 1（Discover）**：从 `pinned`、`seeds` 与可选 GitHub Search 三通道（含活跃源跨轮续活）收集候选，按 4 级定位协议只读拉取静态 `gkd.json5`（全链路 SSRF 与零脚本执行防护），落盘本地内容寻址 blob（支持损坏 blob 自愈写），单源瞬断跳过不复活旧缓存；若整轮零活源且存在历史活源，直接熔断不写盘、不 GC，避免全网故障覆盖旧发布。支持 `--budget-ms`、`--source-timeout-ms`、`--progress` 与 `--quiet`。
2. **Step 2（Audit）**：在 `config/audit-policy.json` 中通过 `mode` 选择安全阀模式（缺省默认 `hard_only`）：

| 模式 | 拦截范围 | 存疑 `MR-01..08` 行为 | 适用场景 |
|---|---|---|---|
| `hard_only`（默认） | `HR-01..10` 硬红线 + 人工 `REJECT` | 直接入池并输出提醒至 `.audit/`（不阻断同步） | 不想手工审批也能全量同步到手机由 GKD 自行开关，按需再抽查提醒 |
| `off` | `HR-01/02/08/10` 防崩溃底线 + 人工 `REJECT` | 跳过 `MR` 检查，不生成待审包 | 仅信自己筛选的上游源，追求最快透传与最低约束 |
| `strict` | `HR-01..10` 硬红线 + 人工 `REJECT` | 阻断入池，必须人工 `APPROVE` 后才入池 | 零信任场景，要求所有存疑规则经人类显式终审 |

3. **Step 3（Aggregate & Distribute）**：100% 离线消费审核池并叠加本地 `custom/` 规则，按当前 `config/subscribe.json` 订阅配置裁剪并执行原子依赖簇去重，仅在实质内容变更时升版提交，产出 `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md` 与可选 `feed.meta.json`。配套 `subscribe` 命令管订阅、`status` 查看四段漏斗摘要。

---

## 快速上手

### 方式一：GitHub 网页端（无需本地环境）

1. **创建个人实例仓库**：点击右上角 **Use this template**（或 **Fork**）创建你的独立仓库。想直接在线自动更新选 Public；注重隐私请看 [公有与私有仓库指南](docs/private-repo.md)。不要把个人配置、规则或发布文件提交回官方模板仓。
2. **开启写入权限**：进入个人仓库的 `Settings -> Actions -> General -> Workflow permissions`，勾选 **Read and write permissions** 并保存。
3. **初始化配置**：将 `config/*.example.json` 复制为去掉 `.example` 的同名文件，在 `config/subscribe.json` 的 `apps.allowlist` 填入你想订阅的包名（默认 `audit-policy.json` 为 `hard_only` 模式，无需额外审阅即可同步；完整示例与查包名技巧见 [配置与日常使用指南](docs/guide.md)）。
4. **首次运行**：进入 `Actions -> Personal GKD Feed Pipeline -> Run workflow` 触发首轮构建（之后每日定时自动运行）。
5. **手机导入**：打开生成的 `dist/audit-report.md`，复制订阅链接并在手机 GKD 中导入，在 GKD 内部按需开关规则组即可。

### 方式二：本地运行（Node.js `24.x`，最低 `24.16.0` + `pnpm@12.15.0`）

```bash
# 1. 安装依赖并编译
pnpm install
pnpm build

# 2. 从 config/*.example.json 初始化缺失的活跃配置
node build/composition/cli/index.js init

# 3. 串联运行三阶段流水线（discover -> audit -> aggregate）
node build/composition/cli/index.js run

# 4. 查看候选 -> 审核 -> 订阅 -> 已发布四段漏斗摘要
node build/composition/cli/index.js status
```

---

## 常用 CLI 命令

所有命令均通过 `node build/composition/cli/index.js <command>` 调用（完整参数说明见 [docs/cli.md](docs/cli.md)）：

| 命令 | 常用参数与说明 |
|---|---|
| `init` | 从 `config/*.example.json` 初始化缺失的活跃 `config/*.json` |
| `run` | 串联执行 `discover -> audit -> aggregate`；支持 `--force-bump`、`--allow-empty-output`、`--budget-ms <ms>`、`--source-timeout-ms <ms>`、`--progress`、`--quiet`、`--json` |
| `status` | 只读查看四段漏斗摘要（候选发现 -> 审核入池与提醒/待审 -> 订阅池 -> 已发布产物）；支持 `--json` |
| `discover` | Step 1：无状态直拉探测与 4 级定位；支持 `--budget-ms <ms>`、`--source-timeout-ms <ms>`、`--progress`、`--quiet`、`--json` |
| `audit` | Step 2：按当前策略模式执行静态筛查与账本增量复用；支持 `--json` |
| `audit list-pending` | 按 App/全局/已订阅/MR 检索 `.audit/pending-review.json`；支持 `--app <appId>`、`--scope <app\|global>`、`--subscribed`、`--mr <code>`、`--query <kw>`、`--limit <n>`、`--json` |
| `audit review` | 终端交互式（TTY）逐条审阅并写回 `config/audit-decisions.json`；支持与 `list-pending` 相同的过滤参数与 `--json` |
| `audit export-review` | 按需导出脱敏 Markdown 审核包；支持过滤参数及 `--out <path>`、`--max-items <n>`、`--max-bytes <n>`、`--json` |
| `audit import-decisions <file>` | 导入人工或网页版 AI 产出的决断 JSON（自动剥离高危特权字段）；支持 `--json` |
| `audit prune-decisions` | 清理失效或过期的决断记录；支持 `--older-than-days <days>`、`--json` |
| `subscribe list-apps` | 查看可用 App、当前订阅状态与待审计数；支持 `--query <kw>`、`--category <key>`、`--source <id>`、`--subscribed\|--unsubscribed`、`--custom`、`--json` |
| `subscribe select` / `add <appId...>` / `remove <appId...>` | 交互式多选或命令行增删 `config/subscribe.json` 订阅包名（`add`/`remove` 支持 `--json`） |
| `subscribe preview` / `refresh-catalog` | 只读干跑聚合预览，或重建 `.cache/aggregate/pool-catalog.json`；均支持 `--json` |
| `aggregate` | Step 3：100% 离线聚合编译输出 `dist/` 与 `feed.meta.json`；支持 `--force-bump`、`--allow-empty-output`、`--strict-custom`、`--json` |
| `print-policy-hash` | 输出 `auditPolicyVersion` 确定性指纹，用于 CI 滚动缓存隔离 |

---

## 完整文档

| 文档 | 内容 |
|---|---|
| [配置与日常使用指南](docs/guide.md) | 4 份配置速查、`subscribe.json` 示例、查包名技巧、人工审核流程、`custom/` 私有规则与 GitHub Pages 开启 |
| [公有与私有仓库指南](docs/private-repo.md) | Public vs Private 对比、关闭联邦声明、离线导入与私有静态托管（R2 / WebDAV / 自建站） |
| [本地运行与 CLI 参考](docs/cli.md) | Node.js 本地安装运行、交互式选 App / 终审与完整 CLI 命令表 |
| [常见问题（FAQ）](docs/faq.md) | 规则中立原因、免 AI API Key 用法、安全性、防空刷版本号与单条规则屏蔽 |

想了解底层五层架构、安全红线或 Open Spec v1 联邦规范，可进一步查阅设计文档：[项目构想](_shared/vision-and-framing.md) · [工程架构](_shared/implementation-plan.md) · [Step 1 设计](stages/01_discover/output/design.md) · [Step 2 设计](stages/02_audit/output/design.md) · [Step 3 设计](stages/03_aggregate-distribute/output/design.md)。

---

## 免责声明

- 本项目按“现状”提供，仅作为技术中立的官方模板，用于个人学习与构建个人 GKD 订阅聚合工作流，不内置也不分发任何商业 App 规则。
- 请在独立个人实例仓库中维护你的订阅配置、自定义规则与发布产物，切勿将个人实例文件同步回官方模板。
- 用户自行配置的外部源、个人自定义规则与审核决断由用户自行负责；默认配置下不向第三方上传任何个人手机快照或隐私数据。
