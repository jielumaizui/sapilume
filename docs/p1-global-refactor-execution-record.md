# Sapilume P1 全局认知空间局部重构执行记录

> 日期：2026-08-10
> 当前切片：`P1R-00`
> 当前事实：`G3_PRODUCT_IMPLEMENTATION_AUTHORIZED / P1R_00_PRODUCT_VERIFIED / PROJECT_RUNTIME_BASELINE / GLOBAL_COGNITION_SPACE_NOT_IMPLEMENTED`
> 产品基线：`main@f2ff050caddcf6df6688f19ba447a64b909b5d8a`
> 蓝图基线：`main@ff1920a54b581e72f5b0a583f09d59b40fa406b0`

本文件只记录产品实施事实、命令、分母和限制。设计真值是桌面蓝图仓库的 G1 详细设计与 G2 实施计划；完整问题证据仍在桌面 `Sapilume-P1全量问题与根因审核报告-2026-08-10.md`，不在产品仓库复制第二份设计真值。

## 1. 授权和不可越界对象

- 用户已明确授权按 G1/G2 从 P1R-00 开始 G3 产品代码、普通隔离测试、审核和本地提交。
- 不读取真实用户内容；不触碰当前用户 Codex profile、LaunchAgent、登录 Keychain、Obsidian 或正式 data-dir；不 cutover、release、push。
- 不运行 `pnpm test:macos-real`，不调用真实外部模型或当前 Agent 业务链，不代签用户视觉验收。
- G3 只允许实现 test-data reset/reseed 能力，不允许实际 reset。任何实际 reset 前必须另列精确 realpath、文件清单、字节、DB hash、恢复副本策略和 plan digest，并取得单独批准。
- 不启用 `shenji-xiufu`；审核使用普通 bounded-exhaustive review。
- 用户新增硬门：被替代的生产路径、第二 owner、兼容分支和临时 wrapper 必须随所属切片删除，不能积压到最后；残留一项即该切片未完成。

## 2. 上下文恢复 checkpoint

| checkpoint | 压缩计数 | 已复核内容 | 结论 |
|---|---:|---|---|
| 2026-08-10-G3-start | 0 | v2.2、退役裁决、CONTEXT、G1、G2、完整系统设计/路线图、F0/F1 设计与记录、Lumen Garden、失败 GCS 计划、46 项报告、产品记录 | v2.2 整体不变；只重构 P1 认知域与邻接合同 |
| 2026-08-10-P1R00-reread | 2 | 当前 G1/G2、v2.2 增补、CONTEXT、产品 README/AGENTS/F0/F1/GCS 历史记录、双仓 HEAD/status | 继续 P1R-00；旧 F0/F1 只作能力分母；旧 GCS/trust 不再治理 |
| 2026-08-10-P1R00-final-review | 3 | G1 owner/验收/授权、G2 P1R-00/退出门、产品 AGENTS/执行记录、完整工作树 diff、全量回归证据 | P1R-00 未改生产代码；活动旧治理入口已归零；产品侧可提交并同步蓝图 |

后续每 2—3 次上下文压缩完整复读；单次压缩只复核当前 checkpoint、授权、双仓 HEAD/status、完整 diff、当前切片 owner/consumer/test 和最近证据。出现 owner 漂移、两次不同修复仍失败、连续三个 blocker、第二 owner/fallback 或 diff 超出 ledger 时立即复读并重新判断 repair/refactor/rewrite。

## 3. 46 项问题冻结分母

| ID | 问题简称 | 共同根因 | 目标切片 |
|---|---|---|---|
| P0-01 | Project 是全链业务权威 | RC-A | P1R-04 |
| P0-02 | backup 无 schema family/lineage | RC-A | P1R-04 |
| P0-03 | 活动治理绑定退役 GCS verifier | RC-C | P1R-00 |
| P0-04 | Source 默认删除抹身份并撤回 Cognition | RC-D | P1R-04/05 |
| P1-01 | final Cognition 与 Workshop artifact 边界错误 | RC-B | P1R-06 |
| P1-02 | 正式关系不完整且 Context 不带冲突 | RC-B | P1R-06 |
| P1-03 | Applicability/receiving-Agent 例外缺失 | RC-A | P1R-06 |
| P1-04 | Topic/Collection 缺失 | RC-A | P1R-06 |
| P1-05 | Workshop 形成过程合同不完整 | RC-B | P1R-06/08 |
| P1-06 | 删除 preview 未绑定 Cognition heads | RC-D | P1R-05 |
| P1-07 | 文件 Source 无稳定身份/文件夹连续性 | RC-A | P1R-05 |
| P1-08 | import replay 重复 MODEL operation | RC-D | P1R-05 |
| P1-09 | exact quote 同 Evidence 重复时误判 UNIQUE | RC-D | P1R-05 |
| P1-10 | Cognition 五级 3,768 行继承塔 | RC-B/RC-F | P1R-01 |
| P1-11 | LocalAgentGateway 聚合过多职责 | RC-F | P1R-02 |
| P1-12 | HTTP contract/client 是中央补丁点 | RC-F | P1R-02 |
| P1-13 | ConfigurationStore 错放 SourceEvidence | RC-F | P1R-01 |
| P1-14 | Cognition command codec 三份实现 | RC-F | P1R-01 |
| P1-15 | AgentRuntime repository 跨 owner 读 lag_* | RC-F | P1R-02 |
| P1-16 | LEGACY_UNSCOPED 仍在 live owner | RC-A/RC-C | P1R-04 |
| P1-17 | Hive 跨 Project 复制 USER_GLOBAL | RC-A | P1R-07 |
| P1-18 | GET 同步投影修复/Hive 首读 rebuild | RC-C | P1R-07 |
| P1-19 | failed receipt 被显示成空库 | RC-C/RC-G | P1R-07/08 |
| P1-20 | 性能 denominator 假绿 | RC-E | P1R-00/07 |
| P1-21 | 文件导入 O(P×N) Buffer/回扫 | RC-E | P1R-05 |
| P1-22 | owner 查询缺反向/调度索引 | RC-E | P1R-05/07 |
| P1-23 | Hive edge/path 无预算且逐边 BFS | RC-E | P1R-07 |
| P1-24 | Context hard timeout 不可抢占 | RC-E | P1R-06 |
| P1-25 | Context index stale 错映射 TIMEOUT | RC-C | P1R-06 |
| P1-26 | IndexedDB cache 无回收/容量/quota | RC-E | P1R-07 |
| P1-27 | 读失败与 empty/loading/command 错误混叠 | RC-G | P1R-08 |
| P1-28 | 无 timeout operationTail 冻结全局 | RC-G | P1R-08 |
| P1-29 | 已提交命令被观察失败改成未保存 | RC-D/RC-G | P1R-08 |
| P1-30 | durable operation 被组件 polling 覆盖 | RC-D/RC-G | P1R-08 |
| P1-31 | backup/restore 整包 Buffer 且无预算 | RC-E | P1R-04 |
| P1-32 | destination 可被 symlink/TOCTOU 绕过 | RC-E | P1R-04 |
| P1-33 | publication/switch 未 fsync 父目录 | RC-E | P1R-04 |
| P1-34 | credential Keychain/SQLite 切换非原子 | RC-D | P1R-04 |
| P1-35 | LLM response 无 byte/结构上限 | 安全原 owner | P1R-03 |
| P1-36 | Control Center 缺 CSP/anti-frame/nosniff | 安全原 owner | P1R-03 |
| P2-01 | 两个 Web SCC 不在现有门中 | RC-F | P1R-02 |
| P2-02 | focused test 依赖陈旧 dist | RC-F | P1R-02 |
| P2-03 | Garden 用代理计数冒充真实 summary | RC-G | P1R-08 |
| P2-04 | VirtualWindow 破坏键盘/读屏完整访问 | RC-G | P1R-08 |
| P2-05 | 待审核按钮无动作 | RC-G | P1R-08 |
| P2-06 | reduced motion 显示不可执行继续动效 | RC-G | P1R-08 |

## 4. 七个共同根因

| 根因 | 原因 | 决策 |
|---|---|---|
| RC-A | Project 被复用为组织、权限、来源、认知 scope、Context、删除、缓存、恢复多种权威 | 按 G1 合同重写；不做 global/default/nullable Project |
| RC-B | 过程、准入、最终认知和关系混叠 | 先组合式去耦，再冻结 Proposal→AdmissionDecision→final aggregate |
| RC-C | 为即时显示/兼容把维修和历史分支塞进当前 owner | 删除 request-side repair/live legacy；后台 readiness 和 typed failure |
| RC-D | 幂等、删除、命令、credential switch 没有正确 durable owner | owner-owned receipt/snapshot/digest/CAS；失败状态可恢复 |
| RC-E | 规模门按表和数字而非真实责任路径 | 真实 owner→consumer workload、硬预算、资源指标和单 mutation |
| RC-F | 中央大文件、继承与重复 transport seam 扩大修改面 | 行为等价拆分、窄 port、vertical HTTP/Web、全 production SCC 门 |
| RC-G | Web 把合法空、加载、失败、提交、观察和生命周期混成 boolean | 服务端事实驱动判别联合；提交和观察分离 |

## 5. owner → consumer → proof 冻结

| 事实 | canonical owner | production consumer | 最低真实 proof |
|---|---|---|---|
| onboarding/stable address/locale | UserControl + launcher | Browser/AppShell | 临时 Core + Chromium restart |
| Agent catalog/preference | UserControl；Gateway只观察 | Agents/bridge handshake | catalog/handshake + E2E；当前 Agent 链另授权 |
| binding/session/rebind | UserControl授权 + Gateway瞬时 session | 两个 bridge/AgentRuntime | 临时 credential broker + production composition |
| ConnectorTurn/Inbox/gap/replay | SourceEvidence | Cognition/Diagnostics | bridge child→Ingress→SQLite restart/replay |
| grant/revoke/delete generation | DataLifecycle | Ingress/Cognition/Context/cache | claim 前后、delete work、restart/restore |
| Source/Revision/EvidenceSpan | SourceEvidence | Workshop/provenance/Context | HTTP 10MiB + bridge capture + byte/hash回读 |
| command/coverage/revision/relation | Cognition | MCP/Browser/Hive/Context | 单 codec + production adapter→本地 provider |
| applicability/topic/collection/exception | Cognition + DataLifecycle组合 | Hive/Context | grant/time/influence/conflict矩阵 |
| Context eligibility/Pack | Context | AgentRuntime/bridge | readonly child + slow SQL/CPU + final recheck |
| Run commit/frozen replay | AgentRuntime + Context composition | bridge/Diagnostics | fault/concurrent loser/restart |
| configuration/model profile | neutral ConfigurationStore + UserControl profile | Model adapter/Settings | CAS/history/fault + 本地 provider |
| activity/diagnostics/needs attention | owning Module事件 + Support projection | System/Garden/Inspector | production failure→issue→browser action |
| Sources/Workshop/Hive/readiness | Support projection；详情回 owner | 三阅读面 | owner receipt→MAINTENANCE→HTTP→Chromium |
| DisplayCache | Support descriptor/epoch + Browser IDB record | 三阅读面 | Chromium IDB physical enumeration/cleanup |
| backup/restore | Core composition + owner reconciliation | Backup UI/startup | SAPBK02 large/fault/fsync/symlink/restart |
| browser security | Loopback HTTP/Platform | Browser/bridge | Host/Origin/session/CSRF/CSP/static tests |

Action/Evolution 本轮只消费 Project-free typed refs，不新增 P2—P4 能力，也不得成为 P1 权限或认知第二 owner。

## 6. P1R 状态与依赖

| 切片 | 状态 | 退出事实 |
|---|---|---|
| P1R-00 | PRODUCT_VERIFIED | 基线、46/7、owner map、真实 invariant/mutation gate、旧治理退役 |
| P1R-01 | NOT_STARTED | Cognition/配置/命令等价去耦；无语义改变 |
| P1R-02 | NOT_STARTED | Gateway/HTTP/Web client/跨 owner 等价去耦；SCC=0；focused 自包含 |
| P1R-03 | NOT_STARTED | LLM transport cap + browser security headers |
| P1R-04 | NOT_STARTED | `sapilume-global-v1` 原子替换；无实际 reset |
| P1R-05 | NOT_STARTED | SourceEvidence/DataLifecycle 目标合同 |
| P1R-06 | NOT_STARTED | Cognition/Workshop/Context/AgentRuntime 目标合同 |
| P1R-07 | NOT_STARTED | Projection/query/Hive/cache/真实性能 |
| P1R-08 | NOT_STARTED | Lumen Garden 全局空间与诚实交互 |
| P1R-09 | NOT_STARTED | 全量审计、根因批量修复、集成闭合 |

## 7. P1R-00 现场基线

### 7.1 环境与仓库

| 项目 | 现场事实 |
|---|---|
| 产品 | clean `main@f2ff050caddcf6df6688f19ba447a64b909b5d8a`（修改前） |
| 蓝图 | clean `main@ff1920a54b581e72f5b0a583f09d59b40fa406b0` |
| Node / pnpm | `v26.5.0` / `10.30.3` |
| schema / Connector | 旧 migration `0001—0039` / v11 |
| G3 边界 | 普通临时数据和隔离测试可运行；macOS-real/真实数据/reset/cutover/release/push 不允许 |

### 7.2 旧功能门（只作 BASELINE）

| 命令 | 结果 | 说明 |
|---|---|---|
| `pnpm check:f1-standing` | PASS | 33/33 mutation；执行后已从活动 package 入口退役，历史文件保留 |
| `pnpm build` | PASS | contracts → connector/core → Control Center |
| `pnpm typecheck` | PASS | 四 package strict + E2E/performance config |
| `pnpm test` | PASS | 旧回归分母 962（Core 833 + Connector 71 + Control Center 58） |
| `pnpm test:e2e` | PASS | 40/40；含 Project CRUD/default/routing，因此不是 global 证据 |
| `pnpm test:performance` | PASS | Core 11 + Chromium 1；只记录旧 Project baseline |

性能现场值：Context p50/p95/p99/max `36.40/37.32/48.11/48.81ms`，RSS `301,957,120` bytes；Hive 200k 初次物化 `304ms`，seed `10,836ms`，RSS `363,888,640` bytes；Chromium Sources/Workshop/Hive cold `4253.59/2827.33/2910.09ms`，pan `1096.90ms`，cached Hive `2989.91ms`。

这些结果不能证明新目标：Hive 只用 `expect.any(Number)`；Context 使用 `Number.MAX_SAFE_INTEGER` 绕过真实 deadline；固定 corpus 直接 SQL seed owner/final tables；没有 many-paragraph import、high fanout delete、queue claim、exact quote、large backup 或 worker preemption。新 gate 将其明确标成 `performance.mode=BASELINE` 与三项 limitation，不宣称 global pass。

### 7.3 P1R-00 最终回归与复审

| 命令/复审 | 结果 | 真实分母或限制 |
|---|---|---|
| `pnpm check:p1-global-invariants` | PASS | 13/13 mutation fixtures；工作树真实 inventory 通过 |
| `pnpm build` | PASS | 四个 workspace package |
| `pnpm typecheck` | PASS | 四 package strict + E2E/performance config |
| `pnpm test` | PASS | 962：Core 833 + Connector 71 + Control Center 58 |
| `pnpm test:e2e` | PASS | Chromium 40/40；仍包含 Project 基线路径，只证明无回归 |
| `pnpm test:performance` | PASS | Core 11 + Chromium 1；只证明旧基线仍可运行，不关闭 P1-20 |
| `git diff --check` + 三个 `node --check` | PASS | 无 whitespace error；新 `.mjs` 语法有效 |
| bounded-exhaustive static review | PASS | package/README/AGENTS 活动旧 verifier=0；生产代码/schema/contract/data改动=0；新文件均≤800行 |

最终现场值：Context p50/p95/p99/max `36.87/38.16/49.12/52.64ms`，RSS `316,571,648` bytes；Hive seed `10,748ms`、初次物化 `308ms`、RSS `357,138,432` bytes；Chromium Sources/Workshop/Hive cold `4380.42/2959.97/2916.58ms`，pan `1115.90ms`，cached Hive `3044.61ms`。这些值只作为后续真实门的旧基线对照。

### 7.4 新真实 invariant inventory

`pnpm check:p1-global-invariants` 当前为 BASELINE 模式并通过 13/13 mutation fixtures。工作树直接解析结果：

- Project：92 production files / 1,709 occurrences；各 owner 只能下降，不能新增或增长；global family 启用后必须为 0。
- schema：活动 `db/migrations/0001—0039` 连续；出现 `db/global-migrations` 后自动切 GLOBAL，禁止 family 混用和 ledger gap。
- import graph：197 files / 786 edges / 79 workspace edges；现有 2 个 Control Center SCC 只允许缩小/删除，禁止新增；GLOBAL 要求 0。
- GET write inventory：`synchronizeForRead`、`ensureProject`、`rebuildProject` 四个调用/定义路径族；只允许减少，GLOBAL 要求 0。
- live legacy Project paths：10 个；只允许减少，GLOBAL 要求 0。
- Cognition orchestration inheritance：4 条边、5 层链；只允许减少，GLOBAL 要求 0。
- production >800 lines：14 个精确 no-growth ceiling；新文件 >800 失败；GLOBAL 要求 0。
- focused runtime dist dependencies：20 个真实 value import；type-only import不误报；只允许减少，GLOBAL 要求 0。
- performance：2 Core files + 1 Browser file，3 declaration/10 Context batches/12 runtime cases；`.only/.skip`、corpus缺失、runner缺失均失败。

## 8. 真实性能目标矩阵

所有请求级路径至少 3 warmup + 30 samples；whole-corpus 至少 5 runs。p95/p99/max、RSS、event-loop lag 和 bytes 是硬门，不因实现不达标而放宽。

| 真实路径 | 目标硬门 |
|---|---|
| HTTP 10MiB / 5,120+ Unicode/CRLF paragraphs | p95≤1.5s，p99≤2.0s，max≤2.5s；RSS Δ≤192MiB；lag p99≤75ms；response≤64KiB |
| 300k Source projection | bind≤1s；p95≤45s，p99/max≤60s；RSS≤512MiB；chunk lag p99≤50ms |
| 250k work backlog / 10k claims | claim p95≤5ms，p99≤10ms，max≤25ms；≥2,000 claims/s；RSS Δ≤128MiB |
| 300k exact quote | p95≤100ms，p99≤200ms，max≤350ms；RSS Δ≤64MiB；2+ occurrence 恒 AMBIGUOUS |
| high-fanout delete | 10k preview p95≤1.5s，p99≤2.5s，max≤3s；receipt≤50k/32MiB；超限≤500ms |
| 200k global Hive | cold p95≤5s，p99≤8s，max≤10s；incremental p95≤100ms，p99≤200ms，max≤350ms |
| Hive tile/pan/star | p95≤150ms，p99≤300ms，max≤500ms；cells≤1200、edges≤2400、path points≤8192、response≤2MiB |
| Context normal/deadline | normal p95≤350ms，p99≤1s，max≤1.5s；TIMEOUT max≤1.75s；deadline 后 Pack/Run commit=0 |
| SAPBK02 2GiB / 8GiB cap | 2GiB backup p95≤45s/max≤55s，restore p95≤60s/max≤75s；8GiB max≤180/240s；RSS Δ≤256MiB |
| Chromium 三阅读面 | Sources/Workshop p95≤1.5s；Hive p95≤2s；pan p95≤250ms；cache reload p95≤1.2s；long task≤100ms |

每一门必须在隔离 mutation 中证明删除索引/预算/worker/fence、恢复重复 Buffer/request repair/operationTail/failed→empty 等单一错误能使门红；还原后再绿。

## 9. P1R-00 change ledger

| requirement/finding | canonical owner/invariant | 旧活动路径 | 目标路径 | 本切片必须删除/归零 | proof | 状态 |
|---|---|---|---|---|---|---|
| P0-03 | 产品治理入口 | package `check:gcs-cutover` + F1/GCS trust pins | README/AGENTS→G1/G2/P1R；历史脚本仅 Git/历史 docs | package/README/AGENTS/蓝图 manifest 活动调用=0；不删除历史文件 | package/doc/manifest scan | IMPLEMENTED_PENDING_BLUEPRINT |
| P1-20 baseline | Performance test owner | 数字采集冒充门 | BASELINE 元数据 + limitation + mutation denominator | 不创建空 global runner/假阈值；旧数字不进入完成声明 | 13 mutation fixtures | VERIFIED_BASELINE_ONLY |
| Project inventory | 各 production owner | 92 files/1709 tokens | BASELINE ceiling→GLOBAL zero | P1R-00只冻结；P1R-04同切片删尽 active Project | working-tree scan | VERIFIED_BASELINE_ONLY |
| schema family | SQLite schema owner | `db/migrations/0001—0039` | BASELINE continuous；GLOBAL family continuous | P1R-04同切片把旧 migrations移入纯历史且 runtime registry引用=0 | gap/mixed fixture | VERIFIED_BASELINE_ONLY |
| import SCC | Module dependency | Core-only门遗漏Web | Core+Web+packages static/dynamic/type/workspace | P1R-02同切片删除两组环的反向边/旧入口 | SCC fixture | VERIFIED_BASELINE_ONLY |
| GET write | Support/HTTP | request-side repair | inventory→GLOBAL zero | P1R-07同切片删除所有 request-side mutation入口 | mutation fixture | VERIFIED_BASELINE_ONLY |
| live legacy | canonical owners | live Project sentinel/fallback | inventory→GLOBAL zero | P1R-04同切片删除 live legacy/fallback/compat分支 | mutation fixture | VERIFIED_BASELINE_ONLY |
| Cognition inheritance | Cognition | 5层继承 | inventory→GLOBAL zero | P1R-01 consumer迁完即删除全部被替代父类链 | mutation fixture | VERIFIED_BASELINE_ONLY |
| size | owning Module | 14 large files | no-growth→GLOBAL≤800 | 每切片拆分后删除旧中央生产文件/入口，不留wrapper | mutation fixture | VERIFIED_BASELINE_ONLY |
| focused runtime | test/package composition | workspace dist value import | inventory→GLOBAL zero | P1R-02/04同切片删除陈旧dist runtime依赖 | stale/new dep fixture | VERIFIED_BASELINE_ONLY |

以后每个 P1R change ledger 都必须保留“本切片必须删除/归零”列；切片复审先核对该列为零，再判断功能、性能和体验门。P1R-09 只做全量复核，不承接前序切片已知的旧路径清理债务。

P1R-00 不修改业务生产代码、schema、Connector contract、数据或测试语义；只建立执行记录、活动入口和小而有界的真实 gate。旧 `scripts/check-f1-standing*`、`scripts/check-global-cognition-cutover*`、`scripts/f1-standing-lib.mjs`、旧 receipts/record 保留为历史，不再从 package、README 或 AGENTS 活动入口运行。

## 10. 当前限制与下一步

- 当前仍是 Project runtime，不能宣称任何 global contract 已实现。
- 新 gate 是防回退与切换真实性门，不是开放世界 verifier、认证系统或完成证明。
- P1R-00 产品侧实现、全量复审、回归和本地提交已闭合；蓝图授权事实、活动入口、manifest/来源/SHA由独立设计仓库同步，不改变本产品事实。
- P1R-01 只有在 P1R-00 产品与蓝图提交均闭合后开始；只做行为等价 Cognition/配置/命令去耦。
