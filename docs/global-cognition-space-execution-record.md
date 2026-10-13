# Sapilume 全局认知空间与 Project 退出执行记录

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。

> 当前效力（2026-08-13）：`HISTORICAL_FAILED_ROUTE / SUPERSEDED_BY_P1R / DO_NOT_EXECUTE / NON_GOVERNING`。本文冻结的是 2026-08-09 失败 GCS 路线的现场证据；现行实现已由 P1R-00—09、后续审计根修复和 SAPBK02 响应性根修复取代，见 `p1-global-refactor-execution-record.md`。
> 原冻结点 standing：`GCS_00_VERIFIED / GCS_01_NOT_STARTED / GLOBAL_COGNITION_SPACE_NOT_IMPLEMENTED / REAL_DATA_MIGRATION_NOT_AUTHORIZED / CUTOVER_NOT_STARTED`；它不是当前产品 standing，不得据此继续 GCS-01—11。
> 设计真值：`/Users/zhuwei/Desktop/sapilume系统蓝图`
> 产品真值：`/Users/zhuwei/sapilume`
> 用途：保留失败路线的真实起点、RED→GREEN、inventory、门禁、复审和限制；本文件不复制设计，不把测试数据库 migration 冒充正式 cutover，也不再提供活动“下一步”。

## 授权与边界

- 2026-08-09 用户明确把当前任务更正为“从 GCS-00 开始”，因此产品实施授权从 GCS-00 生效；F1-11 不重做。
- 严格串行 `GCS-00 → GCS-01 → … → GCS-11`。GCS-00 只冻结事实和机器 inventory，不改变产品语义，不创建 migration `0040`，不升级 Connector contract，不隐藏 Project。
- 不读取真实用户内容，不迁移或修改真实 Source/Cognition/Obsidian，不触碰当前用户 Codex profile、LaunchAgent、Keychain 或正式 Core/data-dir，不 cutover、release 或 push。
- 普通测试继续使用临时 data-dir、隔离 CODEX_HOME、合成内容和测试 credential seam；本切片没有运行默认拒绝的 `pnpm test:macos-real`。

## GCS-00：冻结真实起点与可执行 inventory

### 真实双仓起点

| 对象 | 现场事实 |
|---|---|
| 产品仓库 | clean `main@d61379c749fa0a890ec98f294866289fa6c2500d`；与实施计划冻结点完全一致 |
| 蓝图仓库 | clean `main@9ee2b650966ebd9f9a8082c97b67c2a482fbc86b`；相对计划写作时的 `2dff0ae...` 只新增并同步已经用户确认的 GCS 架构增补、详细设计和 execution-ready 计划 |
| schema | migration `0001`—`0039` 连续；无 `0040` |
| Connector | `CONNECTOR_CONTRACT_VERSION = 11` |
| Node / pnpm / Codex CLI | `v26.5.0` / `10.30.3` / `codex-cli 0.146.0` |
| Playwright / Chromium | `1.62.1` / `151.0.7922.34` |
| SQLite | `3.53.2`，`ENABLE_FTS5=true` |
| refined expected | SHA-256 `2f7f6e68295efc404433718b0b4b068681d8f874a77b6ad8caedf24c86a253ab` |
| 蓝图完整性 | `manifest.json` 可解析，活动 `SHA256SUMS` 全部通过 |

`pnpm check:f1-standing` 的首次现场运行只失败于旧 receipt 仍指向 GCS 设计提交之前的蓝图 commit `2dff0ae...`。复审进一步证明，把 receipt 永远等同“当前蓝图 HEAD”会让“一个产品提交→一个蓝图证据提交”循环失败。根因修复已形成唯一 handoff 蓝图提交 `1fdf835198e96fbc9d0e2144a3234a695b290875`：它是 `9ee2b65...` 在 main 第一父链上的直接后继，manifest SHA-256 为 `1de8514f4a8a596013a467f7a13e6b3ace1d109526a77410d777a1f6b44d2cc1`，精确钉住 package 与 F1/GCS 六个 verifier blob。F1 从该 commit 读取不可变 manifest并要求其继续是当前蓝图祖先；GCS 独立交叉校验同一六项。后代 manifest、空 pin、缺一项或 wrapper no-op 都会失败；F1 结论、reviewed product commit、旧 gate receipt 和产品语义均未改写。

### RED → GREEN

RED：先新增 `scripts/check-global-cognition-cutover.test.mjs`，运行 `node --test scripts/check-global-cognition-cutover.test.mjs`，因 `check-global-cognition-cutover.mjs` 不存在稳定失败为 `ERR_MODULE_NOT_FOUND`。

GREEN：实现 `scripts/check-global-cognition-cutover.mjs` 后，同一命令当前 `14/14` 通过。mutation matrix 覆盖：

1. baseline 只能接受精确 Project-scoped 现状，不能把“引用减少了一部分”冒充 cutover；
2. GCS-00 之后出现业务源码变更必须失败；
3. schema 39、contract 11、蓝图完整性、双仓 ancestor、迁移连续性任一漂移必须失败；
4. 门禁命令缺失、重复、发明新命令，真实 `package.json` 子门或 `check:gcs-cutover` wrapper 替换为 `echo pass` 必须失败；child gate runner 必须真实执行精确命令并传播失败；
5. cutover mode 只允许 production Project owner/ref 为零，但不会把测试、历史 migration 和蓝图中的历史词误报为生产 owner；
6. 空/删减 checksum 分母、`../` 路径、摘要漂移必须失败，读取目标必须留在蓝图 realpath 内；
7. dependency graph 同时解析 relative import、workspace package exports 和单节点自环；cutover mode 要求 schema ≥40、contract 12 和 production import SCC 为零。

### Project 横切面机器 inventory

扫描器只读取 Git tracked 文本，并按 production、tests、history migrations、blueprint 四类分开；production 固定为 `apps/*/src` 与 `packages/*/src` 的非测试文件。baseline 使用路径、owner、occurrence 和行号的 canonical SHA-256，不用宽 glob 白名单或只看总数。

| 分类 | 含 Project token 的文件 | occurrence | GCS-00 语义 |
|---|---:|---:|---|
| production | 92 | 1709 | 精确冻结；减少或增加都失败，避免部分切换假绿 |
| tests / fixtures / performance | 66 | 1831 | 单独盘点；含本切片 mutation test，不冒充业务 owner |
| history migrations `0001`—`0039` | 22 | 311 | 历史不可改写；GCS-01 以后允许保留 |
| active blueprint（排除 `99-暂停参考`） | 37 | 742 | 设计与历史语义；不冒充运行时 owner |

production canonical digest：`606ae4d0bf068ac1d1d832cbcbb6a2ad61e3eb7414de4bd3e57bbcf55a71d847`。

| production owner/path group | files | occurrences |
|---|---:|---:|
| UserControl | 3 | 123 |
| ConnectorGateway | 6 | 83 |
| ConnectorBridge | 3 | 11 |
| SharedContracts | 1 | 23 |
| SourceEvidence | 4 | 134 |
| DataLifecycle | 2 | 43 |
| Cognition | 12 | 143 |
| Context | 2 | 21 |
| AgentRuntime | 2 | 17 |
| SupportProjection | 9 | 242 |
| LoopbackHttp | 5 | 194 |
| ControlCenter | 22 | 369 |
| SqliteAdapters | 11 | 264 |
| CompositionPlatform | 6 | 13 |
| OtherProduction | 4 | 29 |

该表与实施计划第 2.2 节的人工 owner 横切面一致，并补出了实际路径/occurrence 数。它不是“完成百分比”；GCS-01 必须一次性把 production 归零，不能按数字逐步宣告切换。

### 依赖图基线与新发现的结构债

全 production TypeScript 图为 197 files / 786 import edges，其中 79 条为按 workspace package exports 解析的跨包边；默认拒绝的 `macos-real.integration.ts` 明确归入 tests，不污染 production 分母。Core 既有架构测试只扫描 `apps/core/src`，因此旧证据所称 `0 SCC` 没覆盖 Control Center。GCS-00 的全生产扫描发现 2 个真实既有 SCC：

1. `route-registry.ts ↔ GardenPage.tsx ↔ GardenExperience.tsx`；
2. `GardenCanvas.tsx ↔ GardenIllustration.tsx ↔ garden-canvas-renderer.ts`。

GCS-00 不提前重构产品代码，因此 baseline mode 精确冻结这两组，任何新增/变化都失败；cutover mode 要求为零。GCS-01 应在既定 AppShell/Control Center owner 重构中把 route metadata 与 garden shared types/renderer contract 下沉到无反向依赖的叶节点，不能以 dynamic import、barrel 或复制类型掩盖循环。

### 门禁结果

| 命令 | 结果 | 证据 |
|---|---|---|
| `node --test scripts/check-global-cognition-cutover.test.mjs` | PASS | 14/14 mutation tests；最初 RED 为缺 owner script |
| `pnpm build` | PASS | contracts → codex-connector/core → control-center |
| `pnpm typecheck` | PASS | 四 package strict typecheck + E2E/performance TypeScript |
| `pnpm test` | PASS | Core 833 + Connector 71 + Control Center 58 = 962 |
| `pnpm test:e2e` | PASS | Playwright 40/40，真实临时 Core/Chromium/IndexedDB |
| `pnpm test:performance` | PASS | 11 fixed-scale owner tests + 1 Chromium；300k Source / 500k EvidenceSpan / 250k Operation / 200k active revision；Context p50/p95/p99/max `36.21/37.39/48.12/50.89ms`，Hive 200k `305ms`；Control Center cold Sources/Workshop/Hive `4219.35/2797.59/2857.65ms` |
| `git diff --check d61379c749fa0a890ec98f294866289fa6c2500d..HEAD` | PASS | 检查完整 GCS-00 commit range；不是空 worktree diff |
| `pnpm check:f1-standing` | PASS | clean 产品/蓝图提交上验证唯一 handoff、祖先关系、当前蓝图完整性、gate receipt 与 exact six pins |
| `pnpm check:gcs-cutover` | PASS | 从真实 package 入口执行 F1 standing、build、typecheck、962 tests、40 E2E、11+1 performance、range diff，并在 child gates 后重采完整 inventory |

### GCS-00 双轴复审

前三轮 staged diff 复审累计抓到门禁只看命令、checksum 空分母/越界、workspace import 与自环遗漏、wrapper 自证、F1 双仓循环、空 pin/receipt 前移、range diff 空门、child 后 TOCTOU、symlink 读取和 standing 提前闭合等根因。所有问题均回到原 owner 修复，没有放宽断言或新增旁路。

当前实现真实执行 child gates，并在结束后重采完整 inventory；range diff 固定 `d61379c..HEAD`；F1/GCS 只读 clean commit 的 regular Git blobs或受限 realpath；checksum 覆盖精确 tracked 分母；依赖图解析 workspace exports、自环和相对 import；唯一 handoff + exact six pins 形成不可前移信任根。双轴独立复审最终均为 `PASS / 0 Blocker / 0 Major / 0 Minor`，focused tests 为 F1 `33/33` + GCS `14/14`；clean 总门的最终 outcome 为 `PASS`，失败项为空。

**当前结论**：`GCS_00_VERIFIED / CLEAN_GATES_PASS / INDEPENDENT_REVIEW_PASS`。GCS-00 已退出；GCS-01 尚未开始且未获授权。

## 下一切片

GCS-01 是 `Connector v12 + migration 0040 + 全局 authority` 的不可拆原子切换。开始前必须以本记录的 92-file/1709-occurrence inventory 为删除分母，并把上面两组 Web SCC 一并修到零；真实用户数据库 migration、正式 Core 激活和 cutover 仍未授权。
