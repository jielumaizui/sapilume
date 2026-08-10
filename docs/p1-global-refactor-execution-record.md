# Sapilume P1 全局认知空间局部重构执行记录

> 日期：2026-08-10
> 当前切片：`P1R-03`
> 当前事实：`G3_PRODUCT_IMPLEMENTATION_AUTHORIZED / P1R_03_PRODUCT_VERIFIED / PROJECT_RUNTIME_BASELINE / GLOBAL_COGNITION_SPACE_NOT_IMPLEMENTED`
> 产品基线：`main@ba5a9af03a7159ff13df4b89079170f8781b9e82`
> 蓝图基线：`main@a8dfead8a3b56ce283881b085228a47544674a06`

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
| 2026-08-10-P1R01-final-review | 2（P1R-01 周期） | 当前 G2 P1R-01/02、产品执行记录、完整工作树 diff、owner/consumer/test、旧路径删除与回归证据 | P1R-01 只做等价结构重构；Project/schema/wire不变；被替代路径与重复MCP语义已在同切片清零 |
| 2026-08-10-P1R02-reread | 2（跨 P1R-01/02 checkpoint） | v2.2 全文、当前 G1 全文、当前 G2 全文、产品执行记录、双仓库 HEAD/status；产品 `886dd632747a27d0c5a116dd981c7719aa92c032`、蓝图 `7d91c483c11fe7928823daa151bcb2884d2aa406` 均 clean | 继续 P1R-02 等价去耦；不提前改变 Project/schema/wire；先冻结 Gateway、跨 owner SQL、HTTP/Web vertical、SCC 与 focused runtime 分母 |
| 2026-08-10-P1R03-reread | 3（跨 P1R-02/03 checkpoint） | v2.2 全文、当前 G1 全文、当前 G2 全文、产品执行记录、根 README/AGENTS/CONTEXT/退役裁决、双仓库 HEAD/status；产品 `ba5a9af03a7159ff13df4b89079170f8781b9e82`、蓝图 `a8dfead8a3b56ce283881b085228a47544674a06` 均 clean | 只关闭 P1-35/P1-36；P1-34 等待 P1R-04 global schema；不提前修改 Project/schema/wire，且被替代读取路径与旧 E2E 安全假设必须同切片删除 |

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
| P1R-01 | PRODUCT_VERIFIED | Cognition组合化、配置中性owner、命令单一语义owner；旧路径同切片清零 |
| P1R-02 | PRODUCT_VERIFIED | Gateway/HTTP/Web client/跨 owner 等价去耦；SCC=0；focused 自包含 |
| P1R-03 | PRODUCT_VERIFIED | LLM transport cap + browser security headers；旧无界读取与跨端口页面 fetch 假设同切片删除 |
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

## 11. P1R-01 冻结分母与 change ledger

本切片先完成一次有界全量发现，再按同一依赖批次修改；不得在实现中临时发明第二 owner、兼容分支或转发 wrapper。Project、wire、schema 与用户可见行为保持不变。

### 11.1 冻结分母

| 分母 | 当前事实 | 目标 owner / 组合 | 同切片删除或归零 |
|---|---|---|---|
| Cognition orchestration | `Cognition → ExplicitPipeline → DirectPipeline → AdmissionOrchestrator → AutomaticCoverage`，4 条生产继承边；owner 回调、准入、关系候选、来源删除屏障和状态推进交叉调用 | `Cognition` 保持唯一 `cg_*` owner；显式协调器、自动 worker、准入策略、关系策略、来源 provenance 策略、既有 Context read facade 通过窄端口组合 | 4 条继承边=0；被替代的 abstract hook/父类入口=0；无旧/新选择器、转发 facade 或兼容路径 |
| ConfigurationStore | 通用 `StoredConfigurationValue`、revision、CAS error、`ConfigurationStore` 由 `SourceEvidence` contract 导出，并被 Cognition、Context、Model、Catalog、SQLite adapter 反向依赖 | neutral application configuration boundary 拥有存储 contract/CAS/value error；各 Module 只保留 typed key validation 与 consumer | SourceEvidence 对通用配置 contract 的定义/转发导出=0；生产 import from SourceEvidence=0 |
| explicit command contract | Connector、Browser、Cognition submit 各自维护 operation/target/scope refinement；Hook 检测后走同一 owner，但没有逐通道等价矩阵 | shared contracts 拥有 operation/scope/target 语义 refinement；transport 只拥有自身 envelope/身份字段；Cognition submit 是唯一最终 acceptance owner | 三份语义分支归一；重复 enum/refinement=0；不得保留旧 schema fallback |

### 11.2 本切片验证与验收

- 先加结构门：生产 Cognition inheritance=0、SourceEvidence generic configuration owner=0、explicit-command semantic refinement 只有一个 owner。
- 加 Browser/MCP/Hook property matrix，覆盖 REMEMBER/DISTILL/direct target、scope、agent registration、browser USER_GLOBAL confirmation 与冲突 target；三个入口最终必须由同一 Cognition submit contract 接受或拒绝。
- 复跑 explicit、automatic、retry/CAS、delete propagation、Context characterization；focused build/typecheck/test 后再跑全量 unit/integration、E2E 和旧 performance baseline。
- production LOC 必须净减少；新增生产文件不得超过 800 行；同切片退出前删除所有被替代路径、第二 owner、兼容分支和临时 wrapper。
- Project inventory 只允许结构拆分导致文件数变化且 token 总量继续下降：P1R-01 冻结后的 Cognition 为 `13 files / 135 occurrences`（原 `12 / 143`），SharedContracts 为 `2 / 23`（原 `1 / 23`）；这不是放宽语义分母，后续仍只许下降，GLOBAL 仍必须为零。

### 11.3 实现与同切片删除事实

| requirement | canonical owner / 目标组合 | 已删除或归零 | 结果 |
|---|---|---|---|
| P1-10 | `Cognition` 唯一 `cg_*` owner；automatic worker、admission/relation/provenance policy、direct/explicit coordinator通过窄owner port组合 | 删除四个旧父类文件和 `cognition-scope-contract.ts`；生产继承边、old/new selector、转发fallback均为0 | VERIFIED |
| P1-13 | `application/configuration-store.ts` 是generic store/revision/CAS/value error的中性owner；Module只保留typed validator/consumer | SourceEvidence generic定义、转发导出和生产反向import为0 | VERIFIED |
| P1-14 | `packages/contracts/src/cognition-command-contract.ts` 唯一拥有operation/scope/target refinement和公共bounds | Connector、Browser、Domain、MCP均直接消费共享schema/refinement；旧enum、重复bounds、重复语义分支和fallback为0 | VERIFIED |

旧 `CognitionSourceChangeSuspender` 只是从原 `cognition.ts` 移到独立文件，仍是同一个DataLifecycle participant和同一个Cognition repository truth；本切片为保持旧Project删除行为等价不改变其语义。它不是新owner、兼容selector或临时双轨；目标global删除语义仍只在P1R-04/05按G1原子替换。

生产LOC按相同分母净减少：旧Cognition orchestration `3,905`行，当前 `3,883`行（`-22`）；全部本切片生产变更为tracked `+283/-3,304` 加新增生产文件 `2,972`行，净值 `-49`。所有新增生产文件≤800行；最大为explicit coordinator `792`行。

### 11.4 验证证据

| 命令/复审 | 结果 | 分母与限制 |
|---|---|---|
| focused Cognition/Context/config/router/Hook | PASS | 初轮12 files / 147 tests；显式、自动、retry/CAS、delete、Context行为等价 |
| P1R-01结构/命令矩阵 | PASS | 16/16；inheritance=0、generic config owner=0、共享命令refinement；MCP非法direct intent在handler前拒绝 |
| Connector package | PASS | 7 files / 72 tests |
| `pnpm typecheck` | PASS | 四package strict + E2E/performance config |
| `pnpm test` | PASS | 979：Core 849 + Connector 72 + Control Center 58 |
| `pnpm test:e2e` | PASS | Chromium 40/40；仍只证明旧Project行为无回归，不是global证据 |
| `pnpm test:performance` | PASS | Core 11 + Chromium 1；仍是旧Project baseline，不关闭P1-20 |
| `pnpm check:p1-global-invariants` | PASS | 13/13 mutation；inheritance=0；Project 94 files/1,693 occurrences，其中Cognition 13/135、SharedContracts 2/23；两个既有Web SCC未增长 |
| `git diff --check` + residual scans | PASS | 旧类/文件活跃引用=0；重复MCP enum/bounds=0；`.only/.skip`新增=0；无新wrapper/fallback/第二owner |

本轮旧性能基线：Context p50/p95/p99/max `36.56/41.23/48.85/59.85ms`，RSS `306,364,416` bytes；Hive seed `11,366ms`、初次物化 `309ms`、RSS `375,930,880` bytes；Chromium Sources/Workshop/Hive cold `4542.43/2858.45/2875.04ms`，pan `950.33ms`，cached Hive `2908.70ms`。这些数字只证明等价重构没有破坏旧门；其已知假绿限制不变。

### 11.5 双轴与残留审核

第一轮Standards/Goals审核一次性发现一项同根残留：MCP工具仍本地重复operation/scope/长度schema，虽由Core最终拒绝非法组合，但违反单一命令语义owner。该残留已改为直接消费共享schema/refinement，并用真实MCP in-memory transport证明非法组合不会进入handler。

第二轮复审未发现未处置finding：功能语义、Project/schema/wire、用户可见行为均未改变；四个被替代父类生产路径、SourceEvidence generic config owner、重复command semantics、selector、兼容分支、临时wrapper均没有留到后续切片。当前仍是Project runtime；P1R-02尚未开始，global、cutover、release、push仍未开始。

## 12. P1R-02 冻结分母与 change ledger

本切片保持 Connector v11、Project schema、`lag_connector_turns/lag_connector_inbox` 持久实现和用户可见行为不变。发现阶段已枚举全部 Gateway 方法及 Core/bridge/test consumer、AgentRuntime 跨 owner SQL、三个中央 route registrar、中央 Core contract、中央 Web client、两个 production SCC 与 focused-test workspace runtime 依赖；不得在实现中增加 SourceEvidence forwarding receipt/table、global 分支或旧新 selector。

### 12.1 冻结分母

| requirement/finding | canonical owner/invariant | 旧生产路径与全部 consumer | 目标生产路径 | 本切片必须删除/归零 | proof | 状态 |
|---|---|---|---|---|---|---|
| P1-11 | LocalAgentGateway 是无持久业务状态 façade；UserControl 拥有 registration/binding，ConnectorTurn/Inbox 保持当前唯一 durable owner | `local-agent-gateway.ts` 1,345 行同时实现 catalog/status、binding/session、preflight、capture acceptance、inbox drain、Context façade；consumer 为 `connector-routes.ts`、Control Center routes、composition/root、CAPTURE runner及 Gateway/composition tests | catalog/status、binding-session、capture acceptance、inbox drain、既有 Context coordinator 各自承担单一职责；`LocalAgentGateway` 只组合与转发稳定入口 | 原 1,345 行聚合实现=0；facade 默认≤600、所有新增生产文件≤800；无第二 durable receipt/table/owner、无 old/new selector、无临时 forwarding wrapper | handshake/rebind/order/backpressure/gap/replay/Context production composition characterization + size/owner scan | VERIFIED |
| P1-15 | AgentRuntime repository 只访问 `ar_*`；ConnectorTurn 是 turn lifecycle read owner | `agent-runtime-repository.ts::purgeRunsForClosedTurns` 用 correlated `lag_connector_turns` SQL；Gateway 在 epoch/session/rebind/preference 路径触发 | ConnectorTurn/CaptureStatus read port提供 closed turn identities；composition 将 identity 传给 AgentRuntime owner 删除自己的 run/delivery | AgentRuntime module/repository 的 `lag_*` 引用=0；repository cross-owner join=0；不得复制 turn state到 `ar_*` | closed/open/missing turn、restart、session end、rebind characterization；table-prefix architecture test | VERIFIED |
| P1-12 | 七个 HTTP vertical 各拥有 DTO/route/client；共享层只拥有 BrowserSessionTransport、CSRF、serialization/error envelope | Core `control-center-contract.ts` 917 行；`browser-control-routes.ts`、`operations-routes.ts`、`source-cognition-routes.ts`；Web `control-center-client.ts` 973 行；29 个生产 contract consumer、20 个生产 client consumer | `contracts/`、`routes/` 与 Web `api/` 按 UserControl/DataLifecycle/Sources/Workshop/Hive/Context/System 拆分，consumer直接依赖对应 leaf | 五个中央业务聚合文件全部删除；中央 contract/client 业务 re-export/forwarding shell=0；唯一 transport 不含业务方法 | vertical 独立 typecheck/contract tests、全 HTTP/client characterization、production import graph | VERIFIED |
| P2-01 | production import graph 无 SCC | Garden route registry↔GardenExperience↔GardenPage；GardenCanvas↔GardenIllustration↔renderer 两组 SCC | route path metadata与 GardenGrowthKey 分别下沉到无反向依赖 leaf | 两组旧反向边=0；Core+Web+packages production SCC=0；不以动态字符串或 barrel隐藏环 | invariant graph + targeted render/navigation tests | VERIFIED |
| P2-02 | focused tests直接解析受控 source，不依赖先前 workspace dist | 20 个 runtime dependency：Connector tests→contracts dist、Core tests→contracts dist、Control Center settings test→Core contract dist | package-local relative source或显式测试 source alias；production package exports不改成TS runtime | focused runtime dist dependencies=0；无 dist、陈旧 dist、fresh checkout结果一致 | 删除/篡改 dist 后 focused tests + normal build/full test；invariant mutation | VERIFIED |

### 12.2 批次与退出硬门

固定顺序为：characterization/architecture tests → AgentRuntime owner port → Gateway 职责拆分 → Core contract/routes vertical → Web transport/vertical client → SCC leaf 修复 → focused source composition。每批 consumer 切换后立即删除被替代生产路径；P1R-09 不接收本节任何清理债务。

切片退出必须同时满足：Gateway 无 durable content/receipt 且所有文件尺寸合格；AgentRuntime adapter 无 `lag_*`；五个中央业务聚合文件不存在；七 vertical 直接被真实 consumer 使用；production SCC=0；focused runtime dependency=0；Project/schema/wire/HTTP 行为等价；focused/package/build/typecheck/full/E2E/旧 performance 全绿；Standards/Goals 两轮审核无未处置 finding。

### 12.3 实现与同切片删除事实

| requirement | canonical owner / 目标组合 | 已删除或归零 | 结果 |
|---|---|---|---|
| P1-11 | `LocalAgentGateway` 只组合 catalog、binding/session、ingress、inbox drainer 与既有 Context coordinator；所有 durable truth 仍由 UserControl、ConnectorTurn/Inbox、SourceEvidence、AgentRuntime 各自拥有 | 原 1,345 行聚合实现被直接替换；facade 为 236 行，最大新增生产文件为 `connector-ingress.ts` 485 行；没有新增 table、receipt、selector、旧新双轨或 forwarding wrapper | VERIFIED |
| P1-15 | ConnectorTurn 通过批量 `openTurnIds` 提供 content-free lifecycle identity，composition 计算 closed/missing turn，AgentRuntime 只删除自己的 `ar_*` run/result | AgentRuntime repository 对 `lag_connector_turns/lag_connector_inbox` 的 SQL 和 cross-owner join 为 0；没有复制 turn state 到 `ar_*` | VERIFIED |
| P1-12 | Core DTO/route/package export 与 Web client 按 UserControl、DataLifecycle、Sources、Workshop、Hive、Context、System 七 vertical 直接组合；`BrowserSessionTransport` 是唯一 session/CSRF/serialization/error owner | `browser-control-routes.ts`、`operations-routes.ts`、`source-cognition-routes.ts`、`control-center-contract.ts`、`control-center-client.ts` 五个中央生产文件全部删除；活动生产引用、业务 re-export shell 和各 client 自建 fetch/credential path 均为 0 | VERIFIED |
| P2-01 | route path metadata 与 `GardenGrowthKey` 分别下沉到无反向依赖 leaf | 两组旧反向边删除；Core+Web+packages production SCC 从 2 组降为 0 | VERIFIED |
| P2-02 | `vitest.workspace-source-aliases.ts` 是测试 workspace source composition 的唯一 owner；生产 package `import` condition 仍指向 `dist` | 测试内跨 workspace 相对源码绕行已删除；临时移走 Contracts/Core `dist` 后 focused Connector/Core/Web 真实通过；alias 缺失或 config 未真实 import+call 均由 AST mutation 门稳定变红 | VERIFIED |

HTTP inventory 逐项比较为旧 `54`、新 `54`，method+path 差异为 0；旧 Web client 的 `52` 个业务方法在七个 client 中逐项保持且无重复。旧 contract 的 123 个 export 全部仍可由七 vertical 获得；新增的两个 export 只是跨 vertical 复用的既有内部 schema（`EvidenceCoordinatesSchema`、`ReadModelMetaSchema`），没有新 wire 字段或语义。

同一生产变更分母为 85 个文件：旧 `16,401` 行，当前 `13,386` 行，净减少 `3,015` 行。Project token 总量从 P1R-01 后 `1,693` 继续降到 `1,685`；结构拆分使 ConnectorGateway/ControlCenter/LoopbackHttp 文件数上升，但对应 occurrence 未放宽并分别为 `83/361/190`。GLOBAL 目标仍是 0。

### 12.4 验证证据

| 命令/复审 | 结果 | 分母与限制 |
|---|---|---|
| focused Gateway/server/architecture/cleanup | PASS | 6 files / 102 tests；另有 Connector 49 + Core 76 + Web 58 在 Contracts/Core `dist` 临时移走时通过 |
| `pnpm check:p1-global-invariants` | PASS | 13/13 mutation；SCC=0、focused runtime dependency=0、被替代中央路径=0、Project 112 files/1,685 occurrences |
| `pnpm build` | PASS | Contracts → Connector/Core → Control Center production package composition |
| `pnpm typecheck` | PASS | 四 package strict + test/E2E/performance config；测试 source alias helper 也在严格分母内 |
| `pnpm test` | PASS | 983：Connector 72 + Core 853 + Control Center 58 |
| `pnpm test:e2e` | PASS | Chromium 40/40；Project/wire/HTTP/Web 用户可见行为保持等价，不代表 global 已完成 |
| `pnpm test:performance` | PASS | Core 11 + Chromium 1；仍是旧 Project baseline，不关闭 P1-20 的既有假绿问题 |
| endpoint/export/client/residual scan + `git diff --check` | PASS | HTTP 54=54；旧中央生产引用、AgentRuntime `lag_*`、client 自建 transport、`.only/.skip`、临时 wrapper/compat selector 均为 0 |

本轮旧性能基线：Context p50/p95/p99/max `35.06/36.46/46.50/47.89ms`，RSS `308,641,792` bytes；Hive seed `10,453ms`、初次物化 `301ms`、RSS `378,306,560` bytes；Chromium Sources/Workshop/Hive cold `4340.36/2882.23/2951.69ms`，pan `974.29ms`，cached Hive `3202.93ms`。这些数字只证明行为等价重构未造成已知基线退化，不把旧门的已知限制包装成 global 性能完成。

### 12.5 Standards / Goals 双轴与残留审核

第一轮一次性发现并按根因闭合两项：

1. 初版 cleanup 在 composition 逐 turn 调 `isOpen`，形成 N+1，且遗漏 `turn_id IS NULL` 的旧 coordination row。最终改成 ConnectorTurn 500-id 批量 owner query，并由 AgentRuntime 显式清理 unlinked 与 exact closed/missing identities；单元和真实 Gateway SessionEnd/new-turn characterization 均通过。
2. 初版 focused dependency 静态门只看 test file 直接 import，无法发现 `test → production module → workspace dist` 的传递依赖。真实移走 `dist` 后稳定暴露失败；最终删除各测试的相对源码绕行，建立唯一 Vitest source resolver，并把门提升为 alias tuple 与各 config import/call 的 TypeScript AST 检查。

实现中一次机械格式化把三个新 route header 的字符串暂时替换为非法 `++`；残留扫描在任何提交和后续验证前即发现，直接恢复原 owner 文件并通过 Core strict typecheck、102 项 focused 与随后全量门。没有增加补偿代码、fallback 或第二路径。

第二轮 Standards/Goals 复审没有未处置 finding：五个被替代中央生产文件、活动引用、AgentRuntime cross-owner SQL、两组 SCC、workspace-dist test runtime dependency、兼容 selector、临时 wrapper 均为 0。`scripts/check-global-cognition-cutover*` 内的旧文件名仅作为 P1R-00 冻结历史 verifier 证据保留，未被 package/README/AGENTS 或产品运行时调用，不是活动兼容路径。

当前仍是 Project runtime 和 Connector v11；本切片没有修改 schema、wire、权限/删除语义或用户可见产品合同。global schema、Project 退出、cutover、release、push 和真实用户数据均未开始。

## 13. P1R-03 安全原 owner 闭合

本切片只关闭 P1-35 与 P1-36。P1-34 credential 原子切换需要 P1R-04 的 global schema owner，禁止在旧 Project family 上增加过渡 migration、兼容列或第二 cleanup owner。

### 13.1 冻结分母与 change ledger

| requirement | canonical owner / 旧路径 | 目标合同 | 本切片必须删除或归零 | proof | 状态 |
|---|---|---|---|---|---|
| P1-35 | OpenAI-compatible adapter 直接 `response.text()`，只把 token budget 发送给 provider；transport 对 decoded bytes、choices 和 content 没有自有资源边界 | 同一 adapter 在共享绝对 deadline 内增量读取；decoded envelope≤2MiB、choices≤8、单 content UTF-8≤1MiB；超限永久失败且立即 abort，不重试、不记录 body/prompt/secret | 无界 `response.text()`=0；chunks-array 二次放大=0；provider 遵守 token budget 的隐式信任=0；无 fallback/provider selector/wrapper | exact boundary、declared/chunked/gzip oversize、slow body、attempt count、early close、UTF-8 structure | VERIFIED |
| P1-36 | Loopback HTTP 已有 Host/Origin/session/CSRF 请求边界，但文档、asset、API、error 均无统一浏览器隔离响应策略 | 唯一全局 response hook 发出最小 CSP、`frame-ancestors 'none'`、`nosniff`、strict referrer 与 `DENY`；script/connect 均 self-only | 分散 route header=0；`unsafe-eval`/宽泛 connect=0；页面跨端口 fetch 的旧 E2E 假设=0；无临时中间件/兼容分支 | Fastify 四类 response header + Chromium 真实三阅读面/theme/Canvas/IDB/跨端口拒绝 | VERIFIED |

### 13.2 实现与同切片删除事实

- 模型 adapter 只保留一个 bounded reader。`Content-Length` 只作 fail-fast 提示，真正边界按 Fetch 解码后的流累计；Buffer 以有界倍增增长，峰值受 2MiB cap 限制，不保留攻击者可放大的 chunk 元数据数组。
- transient status、redirect 与 permanent status 不读取不可信 body；oversize 立即 abort/cancel，错误只返回稳定 code/message。新增 `MODEL_RESPONSE_TOO_LARGE` 进入既有 permanent failure contract，没有新 retry 状态、fallback 或第二 error owner。
- HTTP server 只在既有全局 `onSend` lifecycle hook 写一次安全头。当前 React layout/Canvas 仍需要 inline style，因此 `style-src 'unsafe-inline'` 是明确的最小例外；script 无 nonce/inline 例外，`unsafe-eval` 与跨源 connect 均不存在。
- CSP 落地后，旧 E2E 的页面跨端口 fetch 被正确拒绝。测试直接改为断言 CSP 拒绝，再用共享浏览器 Cookie jar 的 test request 验证无 ambient Sapilume credential；没有放宽 CSP 或增加测试旁路生产路径。
- 本切片没有 schema、migration、wire、Project、permission/deletion、credential store 或用户数据变更；P1-34 仍明确留给 P1R-04 的目标 owner。

### 13.3 验证证据

| 命令/复审 | 结果 | 分母与限制 |
|---|---|---|
| focused model adapter / loopback HTTP | PASS | adapter 30 + server 73；覆盖 exact 2MiB、chunked 64MiB tail early abort、gzip decoded cap、8 choices、1MiB UTF-8 content、slow-body deadline及四类 HTTP response |
| `pnpm check:p1-global-invariants` | PASS | 13/13 mutation；P1R-03 没有放宽 Project、SCC、focused-runtime、GET-write、legacy 或 size 分母 |
| `pnpm build` / `pnpm typecheck` | PASS | 四 package production composition 与 strict 类型门 |
| `pnpm test` | PASS | 990：Connector 72 + Core 860 + Control Center 58 |
| `pnpm test:e2e` | PASS | Chromium 40/40；首轮 39/40 精确暴露旧跨端口 fetch 假设，更新合同后全量复跑 40/40；不把重跑冒充原先成功 |
| `pnpm test:performance` | PASS | Core 11 + Chromium 1；仍只证明旧 Project baseline 未被本安全切片破坏，不关闭 P1-20 |
| residual/static review + `git diff --check` | PASS | adapter `response.text()`=0；model bounded reader=1；global CSP hook=1；`unsafe-eval`/wide connect/new wrapper/fallback/second owner=0；新增生产文件=0且生产文件均≤800行 |

本轮旧性能基线：Context p50/p95/p99/max `38.04/41.46/50.89/64.03ms`，RSS `309,116,928` bytes；Hive seed `10,965ms`、初次物化 `310ms`、RSS `351,698,944` bytes；Chromium Sources/Workshop/Hive cold `4242.44/2848.44/2913.09ms`，pan `956.63ms`，cached Hive `3167.53ms`。这些数字不宣称 global 新门已经实现。

### 13.4 Standards / Goals 双轴与残留审核

第一轮一次性发现并闭合两项同根问题：初版流读取保存 `Uint8Array[]`，攻击者可用大量微小 chunk 放大元数据；直接改为上限固定的倍增 Buffer。CSP 真实阻断了旧 E2E 的跨端口页面 fetch；直接修正测试合同为“页面请求被拒 + 共享 Cookie jar 无 credential”，没有削弱产品策略。

第二轮复审未发现未处置 finding：模型 HTTP 成功响应只有一个受限读取路径；错误响应不消费 body；choices/content 结构限额、共享 deadline 和总 attempt budget 同时成立；浏览器响应安全头只有一个 owner 并覆盖 document/asset/API/error；被替代的无界读取、旧安全假设、第二 owner、兼容分支和临时 wrapper 均未留到 P1R-04。

当前仍是 Project runtime 和 Connector v11。下一切片是 P1R-04 `sapilume-global-v1` 原子替换；实际 reset、真实用户数据、macOS-real、当前 Codex profile/LaunchAgent/Keychain、cutover、release 和 push 均未授权、未开始。
