# Sapilume P1 全局认知空间局部重构执行记录

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。

> 日期：2026-08-12
> 最近事实同步：2026-08-13
> 当前阶段：P1R-00—09、后续全量审计根修复与 SAPBK02 大恢复响应性根修复均已闭合；P2 产品实现按用户最新指令暂停
> 当前事实：`P1R_09_PRODUCT_VERIFIED / POST_P1R_AUDIT_REPAIRS_VERIFIED / GLOBAL_COGNITION_SPACE_IMPLEMENTED / ISOLATED_PRODUCTION_COMPOSITION_VERIFIED / P2_PRODUCT_IMPLEMENTATION_PAUSED_BY_USER`
> 当前代码锚点：最后一个 P1 行为提交 `865eaf9df6009296386b8b96d4d4b5f8a30b0325`；其后产品仓库提交只同步文档，活动 family/migration/contract 仍为 `sapilume-global-v1` / `0001`—`0007` / Connector v13
> 当前自动证据：Connector `73/73`、Core `516/516`、Control Center `83/83`，合计 `672/672`；Chromium `43/43`；global invariant `19/19`；完整审计门 `22/22`
> P1R-06 实施起点：产品 `main@a4e6b0b65ed705ef61a9baf04e54f07ba6d02acf`
> P1R-06 蓝图起点：`main@9f9c0f418e717a840af4bc7700454db82e0d4fc1`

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
| 2026-08-10-P1R04-reread | 1（P1R-04 周期） | v2.2 全文、当前 G1 全文、当前 G2 全文、产品执行记录、双仓库 HEAD/status；产品 `6647341fffad7bd341fa6ea38e5f20569b7e786a`、蓝图 `a65996941a851f6ba5689181d425c789a0d3c26b` 均 clean | 按 A→H 在一个未提交工作树内原子替换；旧数据不迁移，旧 family/backup 在写前拒绝；不实际 reset；被替代入口、第二 owner、兼容分支、临时 wrapper 随批次删除 |
| 2026-08-10-P1R04-reread-2 | 2（P1R-04 周期） | README、v2.2 全文、当前 G1 全文、当前 G2 全文、产品执行记录、完整 staged/unstaged/untracked inventory、global 0001 与当前目标合同；产品仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图仍为 clean `a65996941a851f6ba5689181d425c789a0d3c26b` | 继续 R04-D；当前工作树仅含 A—D 已冻结变更，无陌生 diff、双 runtime、兼容 selector 或临时 wrapper；同批删除规则继续生效 |
| 2026-08-10-P1R04-reread-3 | 2（自上次完整复读） | 蓝图 README、v2.2 全文、CONTEXT、当前 G1/G2 全文、产品 README/AGENTS/本执行记录、双仓库 HEAD/status、完整 staged/unstaged/untracked inventory 与 `git diff --check`；产品仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 clean `a65996941a851f6ba5689181d425c789a0d3c26b` | 继续 R04-D 的 Cognition canonical owner 重写；当前 diff 仍只覆盖 A—D 冻结面，旧 migration 仅移入历史目录且无新旧 runtime selector；发现 `needs_scope`、scope authorization port 和旧 Project 注释仍是必须同批删除的活动残留，先清 owner/contract 再接下游 consumer |
| 2026-08-10-P1R04-reread-4 | 2（自上次完整复读） | 蓝图 README、v2.2 全文、CONTEXT、当前 G1/G2 全文、产品 README/AGENTS/本执行记录、双仓库 HEAD/status、完整 staged/unstaged/untracked inventory 与 `git diff HEAD --check`；产品仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 clean `a65996941a851f6ba5689181d425c789a0d3c26b` | 继续 R04-E；SourceEvidence 已开始接管 ConnectorTurn/Inbox，但在稳定终态 replay、真实 v13 composition 和旧 `lag_*` owner/module/repository/session/capture 路径全部同批删除前，R04-E 仍不完成；不得把任何残留积压到 F/G/H 或 P1R-09 |
| 2026-08-10-P1R04-reread-5 | 2（自上次完整复读） | 蓝图 README、退役裁决、v2.2 全文、全局空间/Web 增补、CONTEXT、当前 G1/G2 全文、Lumen Garden 修正、产品 README/AGENTS/本执行记录、双仓库 HEAD/status、完整 staged/unstaged/untracked inventory、`git diff HEAD --check` 与活动 Project/legacy/GET-write 扫描；产品仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 clean `a65996941a851f6ba5689181d425c789a0d3c26b` | 继续 R04-F/G；新发现旧 Support 仍以 Project/read-side repair 为活动实现，已按 global `app_projection_*` canonical support schema 开始原地重写。必须先用 owner receipt→projection/readiness focused proof 闭合，再替换 HTTP/Web；旧 Project routes/contracts/selection、`synchronizeForRead`、旧 backup `lag_*`/Project restore 分支和临时 fixture 必须在各自 F/G/H 批次立即删除，不得留债 |
| 2026-08-11-P1R05-reread | 3（自上次完整复读） | 蓝图 README/AGENTS、退役与状态裁决、v2.2 全文、全局空间/Web 增补、CONTEXT、当前 G1/G2 全文；产品 README/AGENTS/执行记录；桌面 P1R-05 交接全文；双仓 HEAD/status与完整工作树 inventory | 继续 P1R-05，但冻结已出现的 digest近似实现、性能边缘调参和职责重复；必须先完成 bounded-exhaustive audit，再按共同根因重构并删除旧 digest/scan/yield路径，禁止继续叠补丁或把债务推到 P1R-09 |
| 2026-08-11-P1R05-final-review | 2（自上次完整复读） | 当前 checkpoint、授权、双仓 HEAD/status、完整 diff/stat/residual、P1R-05 owner→consumer→test、正式性能/全量/invariant/E2E证据与技术债清单 | 目标未漂移；P1R-05已完成产品验证，旧路径和第二owner归零。只更新产品/蓝图事实并形成两个本地提交；不实际reset、不触碰真实用户环境、不cutover/release/push；随后严格进入P1R-06 |
| 2026-08-11-P1R06-freeze | 1（P1R-06 周期） | 当前 G1 §8/§10/§16、G2 migration 0003/P1R-06/真实性门、产品 schema、Cognition/Workshop/Hive/Context/AgentRuntime/DataLifecycle/Gateway/composition/HTTP/Web/测试与性能入口、双仓 HEAD/status | 冻结问题不是零散缺字段，而是同步 Context、不可中断超时、过程/final 边界、组织/例外/关系语义和 consumer 同属一条未切换责任链；按共同根因重构，不在旧路径叠补丁 |
| 2026-08-11-P1R06-reread-1 | 3（自 P1R-06 开始）→0 | 产品 README、蓝图 README/退役裁决/v2.2/全局空间增补/CONTEXT/G1/G2、产品执行记录、双仓 HEAD/status、完整 tracked/untracked inventory、当前 Context child-process 与 restore/shutdown lifecycle diff | 第三次压缩后已先暂停编辑并完成权威复读；目标、owner、切片和授权未漂移。继续按批次 C 重构 Context 责任链：子进程只读且只返回有界 ID/rank，主 Core 最终复核并原子提交；旧同步 lexical path、timer 假超时、fallback/第二 owner 必须同批删除。压缩计数从本检查点重置为 0 |
| 2026-08-11-P1R06-reread-2 | 3（自上次完整复读）→0 | 产品 README、蓝图 README、退役裁决、v2.2 全文、全局空间增补、CONTEXT 全文、当前 G1/G2 全文、产品执行记录、双仓 HEAD/status、完整 tracked/untracked diff inventory 与 `git diff --check` | 已在继续编码前暂停并完成第三次压缩复读；目标、owner、P1R-06 退出条件和授权未漂移。第二轮全量审计新增的 RelationCandidate 真实模型/持久链、Workshop 严格 allowlist/UTF-8 byte cap/keyset、TIMEOUT 后 Run/Delivery 零写、receiving-Agent 撤权与组织命令幂等问题已冻结并并入 B/C/D 根因批次；当前半完成 relation/migration 改动保持未验证状态，先按 canonical owner 完成整批并删除错误 fallback/假绿断言，不以补丁继续叠加。压缩计数从本检查点重置为 0 |
| 2026-08-11-P1R06-reread-3 | 3（自上次完整复读）→0 | 产品 README、蓝图 README、退役裁决、v2.2 全文、全局空间增补、CONTEXT 全文、当前 G1/G2 全文、产品执行记录、双仓 HEAD/status、完整 tracked/untracked inventory、tracked diff stat 与 `git diff --check` | 已在审核结论和生产修改前暂停并完成第三次压缩复读；产品仍基于 `a4e6b0b65ed705ef61a9baf04e54f07ba6d02acf`，蓝图仍 clean `9f9c0f418e717a840af4bc7700454db82e0d4fc1`。目标、owner、P1R-06 退出条件和授权未漂移：继续先冻结完整 review 分母，再按共同根因修复；不得恢复同步/worker-thread fallback、第二 Admission/permission owner、user-wide Context grant、旧 GCS/legacy/compat 路径。当前 tracked diff 为 60 files、`+3227/-580`，另有已逐项列入审核分母的 P1R-06 untracked migration/owner/worker/performance/test 文件；`git diff --check` 通过。压缩计数从本检查点重置为 0 |
| 2026-08-11-P1R06-reread-4 | 3（自上次完整复读）→0 | 产品 README、蓝图 README/v2.2、CONTEXT 全文、当前 G1/G2 全文、产品执行记录 §16、双仓 HEAD/status、完整 tracked/untracked inventory、tracked diff stat、刚中断的 Workshop ReadModel/wire contract 与 `git diff --check` | 已在继续编辑前暂停并完成第三次压缩复读；产品仍基于 `a4e6b0b65ed705ef61a9baf04e54f07ba6d02acf`，蓝图仍 clean `9f9c0f418e717a840af4bc7700454db82e0d4fc1`。目标、owner、P1R-06 A→E 退出条件和授权未漂移。当前 tracked diff 为 67 files、`+3730/-948`，另有全部已登记的 P1R-06 untracked migration/owner/worker/performance/test 文件；中断前的 Workshop typed ReadModel patch 已真实落盘，`git diff --check` 通过。继续按 Workshop→Organization→Context/AgentRuntime 根因批次完成并随批删除旧路径，不启用兼容 wrapper、末端过滤、timeout 伪装或测试缩分母。压缩计数从本检查点重置为 0 |
| 2026-08-11-P1R07-reread-1 | 3（自上次完整复读）→0 | 产品 README/AGENTS/执行记录，蓝图 README/AGENTS、退役裁决、v2.2、全局空间/Web增补、CONTEXT、当前G1/G2全文，双仓HEAD/status与P1R-06最终证据 | 已在P1R-07任何生产修改前暂停并完成第三次压缩复读；复读起点为已提交的P1R-06产品树与clean蓝图`457d58a2d032c8ed2820c1b46c7e5caa07519c93`。目标、owner、严格顺序和授权未漂移：先一次冻结P1R-07全部Projection/query/Hive/DisplayCache/性能问题，再按共同根因实施。复读同时发现P1R-06代码闭合但产品/蓝图若干活动standing头部未同步，先在原文档owner一次性归零并amend既有双仓提交，不叠加补丁提交。压缩计数从本检查点重置为0 |
| 2026-08-11-P1R07-reread-2 | 3（自上次完整复读）→0 | 产品 README/AGENTS/执行记录全文，蓝图 README/AGENTS、退役裁决、v2.2、全局空间/Web增补、CONTEXT、当前G1/G2全文，双仓HEAD/status、完整tracked/untracked inventory、diff stat/`git diff --check`与R07-A—D当前owner实现 | 已在继续生产编辑前暂停并完成第三次压缩复读；产品仍基于`45d6619b402b096d50eab36b0927f9f4aa311ea4`，蓝图clean `d78ddf2f7c2b4a8dd70ad5e5efcc70cd7fb3c6c9`。目标、严格顺序和授权未漂移。复读确认当前未提交实现有两项同根目标漂移：0004未按合同清空并后台重建纯派生状态，Hive按随机ID顺序分配连续螺旋虽快但丢失强关联优先邻接的DisplayAffinity。冻结继续补丁，回到R07-B/C原owner重构为relation-prioritized确定性连续布局、真实rebuild receipts和有界viewport；旧错误简化必须同批删除。压缩计数从本检查点重置为0 |
| 2026-08-11-P1R07-reread-3 | 3（自上次完整复读）→0 | 产品 README/AGENTS/执行记录，蓝图 README/AGENTS、退役裁决、v2.2全文、全局空间/Web增补、CONTEXT全文、当前G1/G2全文、Hive/DisplayCache/Lumen Garden相关设计，双仓HEAD/status、完整tracked/untracked inventory、diff stat、schema/wire与`git diff --check` | 已在继续生产编辑前暂停并完成第三次压缩复读；产品仍基于`45d6619b402b096d50eab36b0927f9f4aa311ea4`，蓝图仍clean `d78ddf2f7c2b4a8dd70ad5e5efcc70cd7fb3c6c9`。目标、P1R-07 owner/退出条件和授权未漂移。用户补充的Embedding/Reranker属于P2首个真实检索consumer约束：必须在permission/access/scope/deletion/TemporalValidity过滤后的有界候选上工作，向量索引只作可重建派生物；P1R-07不得提前创建空ModelPort、索引owner或设置控件。继续先跑正式Hive门，再按已冻结共同根因整批修复review findings并删除旧路径。压缩计数从本检查点重置为0 |
| 2026-08-11-P1R07-reread-4 | 3（自上次完整复读）→0 | 产品 README/AGENTS/执行记录全文，蓝图 README/AGENTS、退役裁决、v2.2全文、全局空间/Web增补、CONTEXT全文、当前G1/G2全文、Hive/DisplayCache/Embedding/Reranker与Lumen Garden相关合同，双仓HEAD/status、完整tracked/untracked inventory、diff stat与`git diff --check` | 已在继续生产编辑前暂停并完成第三次压缩复读；产品仍基于`45d6619b402b096d50eab36b0927f9f4aa311ea4`，蓝图仍clean `d78ddf2f7c2b4a8dd70ad5e5efcc70cd7fb3c6c9`。当前57个tracked文件与8个P1R-07 untracked文件均已纳入冻结分母，目标、owner、严格切片顺序和授权未漂移。复读确认应删除无真实consumer的projection changes第二链、批次相关Hive布局和浏览器自推generation，改由单一receipt convergence、稳定增量布局与服务端canonical descriptor承担；未来Embedding/Reranker仍只在P2首个真实consumer中对完整硬过滤后的有界候选工作。本轮继续按已冻结共同根因整批重构并随批删除旧路径，不恢复关系批次排序、空ModelPort、兼容wrapper或测试假绿。压缩计数从本检查点重置为0 |
| 2026-08-12-P1R07-reread-5 | 3（自上次完整复读）→0 | 产品 README/AGENTS/执行记录全文，蓝图 README/AGENTS、退役裁决、v2.2全文、全局空间/Web增补、CONTEXT全文、当前G1/G2全文、Hive/DisplayCache/Embedding/Reranker与Lumen Garden相关合同，双仓HEAD/status、完整tracked/untracked inventory、diff stat与`git diff --check` | 已在第三次压缩后暂停编辑并完成权威复读；产品仍基于`45d6619b402b096d50eab36b0927f9f4aa311ea4`，蓝图仍clean `d78ddf2f7c2b4a8dd70ad5e5efcc70cd7fb3c6c9`。当前57个tracked文件与7个P1R-07 untracked文件均继续纳入冻结分母，目标、owner、P1R-07退出条件和授权未漂移。未来Embedding/Reranker仍只在P2首个真实consumer中对permission/access/deletion/Applicability/TemporalValidity等硬过滤后的有界候选工作，向量索引只作可重建派生物；P1R-07不预建空ModelPort、索引owner或设置控件。继续先冻结剩余review问题，再按共同根因整批修复并随批删除旧路径、第二owner、兼容branch、临时wrapper和假绿测试。压缩计数从本检查点重置为0 |
| 2026-08-12-P1R09-reread-1 | 3（自上次完整复读）→0 | 产品 README/AGENTS/本记录全文；蓝图 README/AGENTS、状态修正、v2.2、CONTEXT、当前 G1/G2 全文；双仓 HEAD/status、完整 tracked/untracked inventory、schema/wire 与最终验证证据 | 已在第三次压缩后暂停编辑并完成权威复读；产品基于 `fe97c5faaa52c0e56562ccb755b1aca7dc30dac3`，蓝图 clean `7aae3a725554ce55d0f4dd3592b353d620ee3ed5`。当时未提交工作树 69 paths、`+1901/-734`，活动 migration `0001—0006`、Connector v13。目标、owner、P1R-09 退出条件和授权未漂移；实际 reset、macOS-real、真实用户环境、cutover、release、push仍未授权。压缩计数从本检查点重置为0 |
| 2026-08-12-audit-handoff-reread-2 | 3（自上次完整复读）→0 | 桌面系统审计报告全文；产品 README/AGENTS/本记录全文；蓝图 README/AGENTS、退役裁决、v2.2、全局空间/Web 增补、CONTEXT、当前 G1/G2 全文；双仓 HEAD/status、完整 tracked/untracked inventory、migration/wire 与当前验证证据 | 已在第三次压缩后暂停新增修改并完成权威复读；产品仍基于 `c4cff605ea1b05427b306145704ff8cadcb6fe02`，蓝图 clean `440da40b96a7fc5d5e5c3116d4d658aa5650888f`。当前产品工作树 43 paths，tracked diff `+1328/-955`，活动 migration `0001—0007`、Connector v13。ISSUE-001—003 与 DEBT-001—005 仍是完整分母，目标、canonical owners、P1R-09 退出条件和授权未漂移；继续最终独立审计、Source 性能低干扰复验、报告/记录收口和产品本地提交。实际 reset、macOS-real、真实用户环境、cutover、release、push仍未授权。压缩计数从本检查点重置为0 |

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
| P1R-04 | PRODUCT_VERIFIED | `sapilume-global-v1` 原子替换；无实际 reset；平台实测/视觉/cutover/release不在本切片完成声明内 |
| P1R-05 | PRODUCT_VERIFIED | SourceEvidence/DataLifecycle 目标合同；默认保留 Cognition、显式 cascade、稳定文件身份/组织、永久 import receipt、byte-occurrence exact quote 与真实规模门 |
| P1R-06 | PRODUCT_VERIFIED | Cognition/Workshop/Context/AgentRuntime目标合同；六类final、七类relation、content-safe Workshop、Topic/Collection/receiving-Agent exception、readonly child与deadline后零提交 |
| P1R-07 | PRODUCT_VERIFIED | 单一receipt convergence、确定性有界Hive、CURRENT-only物理DisplayCache、0004与真实规模门；旧changes/读时修复/假绿同切片清零 |
| P1R-08 | PRODUCT_VERIFIED | Lumen Garden 全局空间、诚实读取/命令恢复、可访问虚拟列表、真实Chromium性能门；视觉签收仍是独立边界 |
| P1R-09 | PRODUCT_VERIFIED | 全量审核、共同根因批量修复、隔离生产组合与集成门闭合；不含实际reset、macOS-real、真实用户环境、cutover、release或push |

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

## 14. P1R-04 clean global runtime 原子替换

本节在 R04-A 冻结，状态为 `IN_PROGRESS`。A→H 只是一项未提交工作的内部依赖 DAG；任何中间绿色、局部启动或单包通过都不构成切片完成。旧 Project runtime 与新 global runtime 不得同时注册、双读、双写或通过 feature flag/兼容 wrapper 选择。

### 14.1 R04-A 冻结分母

发现基线为活动 Project migration `0001—0039`、72 张显式/虚拟业务表族、112 个生产文件、1,685 个 Project 业务引用；Connector contract 为 v11。`pnpm check:p1-global-invariants` 的 BASELINE 模式通过 13 项 mutation，但它明确不宣称 global 完成。旧 `check:f1-standing` 已从 package scripts 退役，实际调用稳定返回“command not found”；不得恢复该历史 verifier。

| requirement | canonical owner / 最终合同 | 当前生产路径与分母 | R04 内唯一目标路径 | 必须随批次删除/归零 | 最低 proof | 状态 |
|---|---|---|---|---|---|---|
| P0-01 / 全链 Project 退出 | v2.2 八 Module 各自 owner；没有 singleton global entity | Project 分布：AgentRuntime 2/17、Cognition 13/135、Composition 6/13、ConnectorBridge 3/7、Gateway 9/83、Context 2/21、ControlCenter 27/361、DataLifecycle 2/43、HTTP 15/190、SharedContracts 2/23、SourceEvidence 4/134、SQLite 11/264、Support 9/242、UserControl 3/123、其他 4/29 | `sapilume-global-v1`；Source/permission/delete/Cognition/Context/Projection 各自拥有 Project-free truth | 活动 schema、contracts、HTTP、Web、cache、fixture 的 Project 业务引用=0；default/nullable/global Project、mapping/resolution、hidden selection、双轨=0 | fresh schema+FK/checksum；owner repository；Core/bridge/HTTP/Chromium production composition；global invariant GLOBAL mode | FROZEN |
| P0-02 / family 与 ledger | Core Schema composition | `db/migrations/0001—0039` + `app_schema_migrations(version,time)` 被 startup、restore、performance/tests直接注册 | `db/global-migrations/0001_global_baseline.sql` + `sl_schema_metadata` + checksum/name ledger；只允许 fresh 或同族 forward | 旧目录只移动到 `db/legacy-project-history/migrations/`；startup/restore/bundle/runtime引用=0；不存在 legacy importer | fresh/idempotent/gap/name/checksum/unknown/Project DB before-write refusal、foreign_key_check | FROZEN |
| P1-16 / Connector durable owner | SourceEvidence | `modules/connector-turn/*`、两个 `SqliteConnector*Repository`、`lag_agent_sessions/turns/inbox`、CaptureLifecycle/Work 与 Gateway composition | v13 `ConnectorIngress → SourceEvidenceAcceptancePort`；`se_connector_turns/inbox` 是唯一 durable acceptance/inbox | v11、protocol downgrade、`lag_*` 表/SQL/module/composition、LEGACY_UNSCOPED=0 | 两个真实 bridge child process→Core→SQLite replay/order/backpressure/restart；v11拒绝 | FROZEN |
| P0-04 default mode | DataLifecycle屏障 + SourceEvidence readability；Cognition 默认零写 | 旧删除物理移除 Source identity并经 suspension/retraction改变 Cognition | `DELETE_SOURCE_KEEP_COGNITION`：保留 content-free identity，正文立即不可读，Cognition head不变；P1R-05再加入完整显式 cascade | `cg_source_change_suspensions` 与等价 flag/cache/filter=0；默认删除 Cognition write=0 | default delete/tombstone/restart/late event/current-head unchanged/provenance health | FROZEN |
| P1-31—33 / backup | Core Backup composition | SAPBK01 整包 Buffer、词法路径检查、publication/switch 缺目录 fsync | SAPBK02 chunked AEAD、authenticated final manifest、same-family staging、restore fence/epoch、realpath/filesystem identity、parent fsync | SAPBK01 create/restore、Project inventory/merge、whole-archive/snapshot Buffer、in-place legacy migration=0 | tamper/truncate/oversize/wrong-key/disk-full/symlink/swap/fsync fault/kill+restart；2/8GiB resource gate | FROZEN |
| P1-34 / model credential | UserControl profile + owner cleanup operation | 固定 account 原地 delete/create，SQLite CAS 失败可丢旧 secret | versioned account：create new→SQLite CAS→post-commit cleanup；clear先取消引用再记录cleanup | fixed-account destructive replacement、catch中删除权威旧secret、无记录 orphan=0 | create/CAS/cleanup/clear每点故障、并发、restart；只有完整旧组合或新组合 | FROZEN |
| Project-free `/api/v1` 与 Web | 各 vertical HTTP owner + Browser transport/session | 54 条旧 endpoint；27 个 Web生产文件持有Project/selection/cache key；ProjectWorkspace 是交互 selector owner | 同路径原地替换严格 DTO；不可交互“认知空间 / 全局”；readiness判别联合；无 selection state | Project CRUD/mapping/routes/client/feature、projectId query/body/session/cache、临时DTO与兼容 `/v2`=0 | schema/property/Fastify/vertical clients/session reload/Chromium三阅读面 | FROZEN |
| reset/reseed capability | Core dev command composition | 无受控 reset；普通 startup面向旧 family | 只读 plan + digest-bound execute；精确测试 data-dir、可恢复同级隔离目录、fresh global DB | startup自动reset、默认生产路径、home/root/symlink/non-test family execute=0 | 只在新建临时 fixture跑 plan/drift/lock/symlink/refusal/execute/recovery；现有 data-dir 不执行 | FROZEN |

### 14.2 R04 内部批次与即时删除账

| batch | 新 owner/consumer 同批完成 | 同批必须删除的旧路径 | checkpoint |
|---|---|---|---|
| A | target schema/wire/HTTP/backup/reset 合同测试与本 change ledger | 无生产删除；只允许目标测试红 | owner→consumer→test 与全部删除分母冻结 |
| B | global registry 名称与入口 | startup/restore/runtime 对 `db/migrations`、Project composition、v11 注册 | full build 因缺目标实现显式红；无 fallback |
| C | family probe/checksum ledger/global 0001/各 owner SQLite repository | `app_schema_migrations` 线性 family、旧表名/Project列/legacy sentinel SQL | fresh/incompatible/FK/repository tests绿；composition仍红 |
| D | UserControl/DataLifecycle/SourceEvidence/Cognition/Context/AgentRuntime typed owner + versioned credential refs | Project CRUD/default/mapping/scope，default-delete suspension/retraction，fixed credential replace | owner transaction/permission/delete/revision/Context/credential fault tests绿 |
| E | Core+两个bridge v13，SourceEvidence acceptance/inbox | `modules/connector-turn/*`、`SqliteConnector*Repository`、`ConnectorCaptureWork/Lifecycle` durable实现、`lag_*` wiring、v11 | child-process handshake/capture/replay/Context response；v11稳定拒绝 |
| F | final Project-free `/api/v1`、vertical clients/session/Web global label/readiness | Project routes/DTO/client/session/cache key、`features/projects/ProjectWorkspace.tsx`、hidden selector/临时DTO | Fastify/property/Chromium合同绿 |
| G | SAPBK02/fence/epoch/fsync、credential cleanup recovery、reset plan/execute | SAPBK01、Project restore merge、whole-buffer codec、词法-only destination、安全性不真实的 publication、无owner cleanup | fault/kill/restart/large resource gates；只用临时 fixture |
| H | 无新能力；只闭合分母与证据 | ledger 中所有剩余活动 Project/legacy/fallback/GET repair/runtime fixture；只保留历史 migration、Git和失败归档 | 全适用门、fresh reader、diff/change ledger；此处之前不提交 |

### 14.3 R04-A 证据与限制

- 双仓库在产品 `6647341fffad7bd341fa6ea38e5f20569b7e786a`、蓝图 `a65996941a851f6ba5689181d425c789a0d3c26b` 起点均 clean。
- v2.2、G1、G2、当前执行记录已完整复读；整体八 Module/单 Core/单 SQLite/双无状态 bridge/Lumen Garden 不变。
- 当前 schema 隔离创建实测含 39 个 migration，`foreign_key_check=[]`；旧 Project 是多 owner 横切权威，不能通过删一个 selector 或把列改 nullable 完成。
- `pnpm check:p1-global-invariants` 为 BASELINE PASS：112 files/1,685 Project references、6 个 GET-write、10 个 live legacy、0 SCC、0 Cognition inheritance；这些是 R04-H 必须归零的冻结下界，不是完成证据。
- 本切片不迁移旧数据、不恢复 SAPBK01；实际 reset、真实 Keychain/Agent/provider、cutover、release、push仍未授权。

### 14.4 R04-C/D 当前未提交检查点

- global `0001` 已直接 seed 四类 DataUse generation，并以 `granted/revoked`、Project-free scope、Source-ID tombstone、`DELETE_SOURCE_KEEP_COGNITION` operation/participant receipt 作为唯一 DataLifecycle schema；`dl_display_cache_versions`、TURN_SCOPED、LEGACY_UNSCOPED 和 Project grant 代数未进入新 family。
- DataLifecycle canonical owner 与 SQLite repository 已原地替换；grant/revoke 使用一个 permission epoch，默认删除由 application composition 在一个 SQLite transaction 中写 `dl_*` 屏障并把 `se_sources` 置为不可读，随后 SourceEvidence 自己的 receipt 删除正文并保留 Source/Revision/Span identity。
- Cognition suspension/retraction、Context/AgentRuntime/FTS/三阅读面旧 delete participant 与 lifecycle registry 已从生产组合删除；默认删除不再向 Cognition 写任何 lifecycle 状态。旧 DataLifecycle Project/legacy tests 已由 global owner/composition tests替代，不保留兼容 fixture。
- 当前聚焦证据：`global-schema`、`global-source-evidence`、`global-data-lifecycle`、`global-agent-runtime`、`global-context` 共 10 项通过；覆盖 fresh family/FK、Connector/File Source identity、永久 import receipt、Project-free grant/revoke、默认删除 Cognition 零写、tombstone 故障下 Source unreadability 整体回滚、AgentRuntime 只消费 SourceEvidence ConnectorTurn，以及 Context normalized Source invalidation。
- 这只是 R04-C/D 中间检查点，HTTP/Gateway/Cognition/Context/Support/backup/Web 尚未同义，full typecheck 仍按设计为红；不得据此提交或声明 P1R-04 完成。

### 14.5 2026-08-10 P1R-04 完整复读检查点 6

- 本轮发生第二次上下文压缩后，按 G2 的“每 2—3 次压缩完整复读”规则重新读取蓝图 README 活动顺序、退役裁决、v2.2、全局空间/Web 增补、`CONTEXT.md`、G1、G2、Lumen Garden 修正，以及产品 README、AGENTS、本执行记录和当前完整 diff/status；产品 HEAD 仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 HEAD 仍为 `a65996941a851f6ba5689181d425c789a0d3c26b`。
- 目标和授权未漂移：八 Module、单 Core/SQLite、两个无业务状态 bridge 与 Lumen Garden 不变；当前继续 R04-F→G→H，实际 reset、真实用户数据、当前 Codex profile/LaunchAgent/Keychain、cutover、release、push仍未授权。
- 当前 diff 仍只属于一个未提交的 P1R-04 原子切片；旧 migration 只移动到 `db/legacy-project-history/migrations/`，活动 runtime 没有新旧 registry selector、双读、双写或 fallback。被替代路径、第二 owner、兼容分支和临时 wrapper 继续要求在对应 R04 batch 内归零。
- 回读发现 `CONTEXT.md` 的 `ConnectorInbox` 定义仍误写成 LocalAgentGateway 的 durable owner；G1 §5、G2 §1.3/§8 与本切片冻结 ledger 均一致规定 SourceEvidence 是 `ConnectorTurn/ConnectorInbox` 的唯一持久 owner，Gateway/ConnectorIngress 无状态。产品实现继续采用后者；该领域语言文字漂移登记为蓝图同步项，不允许据此恢复 Gateway durable owner。

### 14.6 2026-08-10 P1R-04 完整复读检查点 7

- 本轮距检查点 6 又发生两次上下文压缩，已按 G2 重新核对蓝图 README 活动阅读顺序、退役裁决、v2.2 修订、全局空间/Web 增补、`CONTEXT.md`、G1、G2、Lumen Garden 修正，以及产品 README、AGENTS、本执行记录、完整 staged/unstaged/untracked inventory、schema family 与 Connector version。未从压缩摘要直接继续编辑。
- 产品 HEAD 仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 HEAD 仍为 `a65996941a851f6ba5689181d425c789a0d3c26b`；蓝图工作树 clean。产品仍是同一个未提交 P1R-04 原子替换工作树，活动目标为 `sapilume-global-v1 / schemaVersion=1 / Connector v13`，旧 `0001—0039` 只 staged 移入 `db/legacy-project-history/migrations/`。
- 目标、执行顺序和授权未漂移：继续 R04-H 的 denominator/真实能力回归/残留删除；八 Module、单 Core/SQLite、两个无业务状态 bridge 与 Lumen Garden 不变。实际 reset、真实用户内容、当前 Codex profile/LaunchAgent/Keychain、Obsidian、cutover、release、push和失败归档删除仍未授权。
- 当前差异包含大规模旧 Project 测试删除；这些删除在完成提交前必须逐项绑定 global owner 或 production-composition 的等价/更强测试。删掉旧 contract 场景本身不算完成，也不得以减少测试数换绿。`source-evidence-repository.ts` 超过生产文件尺寸门必须拆出纯 codec/mapper 等单一职责，不能提高阈值或引入 forwarding owner。
- `CONTEXT.md` 中 ConnectorInbox owner 的文字漂移仍登记为产品提交后的蓝图同步项；实现继续严格采用 SourceEvidence 唯一持久 owner，禁止恢复 Gateway receipt、兼容分支或临时 wrapper。

### 14.7 2026-08-10 P1R-04 完整复读检查点 8

- 本轮距检查点 7 又发生两次上下文压缩，已暂停编辑并完整复读蓝图 README 活动顺序、退役裁决、v2.2、全局空间/Web 增补、`CONTEXT.md`、G1、G2、Lumen Garden 修正，以及产品 README、AGENTS、本执行记录；同时重新核对完整 staged/unstaged/untracked inventory、`git diff --check`、schema family、Connector version和中断的隔离性能临时目录。
- 产品 HEAD 仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 HEAD 仍为 clean `a65996941a851f6ba5689181d425c789a0d3c26b`；产品仍是同一个未提交 P1R-04 原子替换工作树。活动目标仍为 `sapilume-global-v1 / schemaVersion=1 / Connector v13`，没有新旧 runtime selector、兼容分支、双写或 fallback。
- 目标和授权未漂移：继续 R04-H 的真实能力回归、残留删除和性能根因修复；八 Module、单 Core/SQLite、两个无业务状态 bridge 与 Lumen Garden 不变。实际 reset、真实用户内容、当前 Codex profile/LaunchAgent/Keychain、Obsidian、cutover、release、push和失败归档删除仍未授权。
- 首次精确 `pnpm test:performance:p1-global:backup-large` 在 2 GiB corpus 的第一轮在线 SQLite snapshot 阶段运行超过 182 秒且 snapshot 仍为 0 bytes，已经超过 backup `max≤55s` 硬门；该样本真实为红，已中止后续不可挽回的重复运行，没有放宽门槛或改写证据。隔离目录精确为 `/private/var/folders/8x/yx74ydg91v7dkxdc0hv7g59h0000gn/T/sapilume-backup-large-5PyNI3`，大小约 2.0 GiB，只包含本次生成的 synthetic fixture，待按精确路径清理。
- 下一步先读取已安装 `better-sqlite3` 官方 API/实现，确认 online backup progress callback 的页批语义，再修复 `SqliteDatabase.backup` canonical adapter并加入内容正确性与回调批量证明；不得改成 live DB 原始文件复制、整包 Buffer 或降低 corpus/阈值。性能 runner 同时应对每轮 hard max fail-fast，避免已确定失败后继续浪费四轮，但五次 green denominator不变。
- `CONTEXT.md` 的 ConnectorInbox owner 文字漂移仍只登记为产品提交后的蓝图同步项；实现继续遵守 G1/G2：SourceEvidence 是 ConnectorTurn/ConnectorInbox 唯一持久 owner，Gateway/ConnectorIngress 无状态。

### 14.8 R04-G 大备份真实门根因闭合

- 用户再次明确：被替代的生产路径、第二 owner、兼容分支和临时 wrapper 必须随切片删除，不能积压到最后。本约束是 R04 每个内部批次的退出条件，不只是 R04-H 的总清单；任何 consumer 已切换但旧入口仍活动的批次都保持未完成。
- 首次 2 GiB 在线 snapshot 卡死的根因不是 SQLite 或磁盘吞吐，而是 `better-sqlite3` progress callback 的返回值语义被误解：返回 `0` 会让下一次 `sqlite3_backup_step` 复制零页。canonical SQLite adapter 改为按 page size 返回约 8 MiB 的正页批，并以真实可读 snapshot 与 callback 断言锁定；没有增加 raw-file copy、fallback 或第二 backup owner。
- 随后真实门依次暴露并直接修复两项根因：SAPBK02 codec 对每个 chunk 做多次整块 `Buffer.concat`，导致 2 GiB create RSS 超过 256 MiB；改为 metadata/nonce/tag/ciphertext 分段精确写入，decrypt 也不再合并 plaintext。restore 在 Core event loop 同步执行 2 GiB `PRAGMA quick_check`，造成约 710 ms 卡顿；完整文件检查改由无 network/credential/write port 的短生命周期只读子进程承担，Core 只同步校验当前授权 owner 行的 schema/FK 合同。snapshot 与最终 staging 的完整文件校验仍保留，没有把安全门删掉或降级为假绿。
- 精确命令 `pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p1-global-backup-large.test.ts --reporter=verbose` 最终 PASS。5×2 GiB：backup p95/p99/max `4263.68/4263.68/4263.68 ms`，restore p95/p99/max `2881.10/2881.10/2881.10 ms`；最大单样本 RSS delta `147,947,520 bytes`。8 GiB max-only：DB `8,565,788,672 bytes`，archive `8,566,148,698 bytes`，backup `20,955.68 ms`，restore `13,682.70 ms`。每轮同时硬断言 elapsed、RSS≤256 MiB、event-loop lag p99≤50 ms、首个进度帧≤200 ms、最大进度帧间隔≤500 ms和archive膨胀≤2%+1 MiB；任何单轮失败立即停止，五次分母与8 GiB上限均未缩减。
- 本节只关闭大备份资源/响应性根因，不宣称 P1R-04 完成。R04-H 仍需补齐被删除旧测试所对应的 global owner→production consumer→真实责任链证据，归零所有活动 Project/legacy/compat/GET-repair残留，完成全量门、两轮审核和提交前守护检查。

### 14.9 2026-08-10 P1R-04 完整复读检查点 9

- 本轮距检查点 8 又发生两次上下文压缩，已按用户确认的 2—3 次节奏暂停编辑并完整复核蓝图 README 活动顺序、退役裁决、v2.2、全局空间/Web 增补、`CONTEXT.md`、当前 G1/G2，以及产品 README、本执行记录和 F1 历史能力/授权记录；同时重新盘点产品完整 staged/unstaged/untracked inventory 与 diff 规模。产品 HEAD 仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 HEAD 仍为 `a65996941a851f6ba5689181d425c789a0d3c26b`。
- 目标、owner 和授权未漂移：v2.2 八 Module、一个有状态 Core/SQLite、两个无业务状态 bridge 与 Lumen Garden 保持；当前继续 R04-H 的真实能力回归、残留删除与测试 consumer 同义化。实际 reset、真实用户内容、当前 Codex profile/LaunchAgent/Keychain、Obsidian、cutover、release、push和失败归档删除仍未授权。
- 大备份门已经按 canonical SQLite/backup owner闭合；当前 `pnpm test:e2e` 的真实分母为 36 项，33 项通过。剩余 3 项分别是两个 zoom/viewport 循环仍把首页旧 heading `Lumen Garden` 当目标，以及模型 profile E2E 的本地确定性 provider 仍输出旧 Project-scoped Cognition schema。根因是测试 consumer 未跟随已经冻结的 final global DTO，不是生产功能缺陷；只更新这些 consumer到现有 `data-garden-hero` 与最终 Cognition schema，禁止给生产代码增加兼容 parser、旧字段 fallback 或 wrapper。
- 用户新增的同切片删除规则继续是硬退出门：任何已被 v13/global owner/vertical DTO替代的生产路径、第二 owner、兼容分支或临时 wrapper必须在 P1R-04提交前归零；P1R-09不接收这些已知清理债务。大规模旧测试删除仍须以 global owner或production-composition的等价/更强证据逐项补齐，不能只凭当前较少测试数或一次全绿完成切片。

### 14.10 R04-H production-composition 与 HTTP 责任链

- 新增的隔离 production-composition 不是 Module fake：测试分别启动真实 Hook bridge 与真实 MCP bridge 两个子进程，二者只注入临时 data-dir、临时 credential broker、隔离 Codex installation ID 和本地确定性 OpenAI-compatible server；事件经 v13 wire、Core、SourceEvidence-owned Inbox、单 SQLite、Cognition MODEL owner、Support FTS、Context 与 AgentRuntime 后回到 Hook。链路同时验证 MCP command replay 复用同一 Cognition、RunStop 的浏览器真实命令/unsupported边界、Core重启后的瞬时 run reconciliation，以及同一 Source事件重放不产生新revision。
- 此链首次暴露两个真实 owner 根因并在原 owner 修正。其一，显式 target 的空Context窗口仍向 `NOT NULL context_span_refs_json` 写 `NULL`；Cognition repository contract改为只接收数组并持久化`[]`，没有放宽schema。其二，AgentRuntime自己的Context `turnId` 被错误建模为 `se_connector_turns` 外键，但Hook必须在当前prompt capture前请求Context且Context/Capture可独立授权；global baseline与AgentRuntime repository现使用自己唯一、非空的 `turn_id`，不再伪造SourceEvidence turn、调整Hook顺序或建立第二ConnectorTurn owner。两项均有聚焦SQLite回归，完整双bridge链最终PASS。
- 新增Loopback HTTP真实Core集成门，覆盖non-loopback bind拒绝、Host/DNS rebinding、session ticket、exact Origin、web session、CSRF、静态realpath与symlink containment、重复编码traversal、reserved namespace、document/asset/API/error的CSP/anti-frame/nosniff/referrer，以及带旧`projectId`的真实HTTP命令被strict schema拒绝。安全头仍只有现有全局`onSend` owner；未新增route middleware、兼容parser或测试专用生产入口。
- `pnpm check:p1-global-invariants` 当前GLOBAL PASS：Project authority=0、production SCC=0、GET repair=0、live legacy=0、Cognition inheritance=0、超尺寸生产文件=0、focused workspace-dist依赖=0；活动migration只有`db/global-migrations/0001_global_baseline.sql`且family metadata/checksum ledger成立。`pnpm test`在上述owner修复和HTTP回归后PASS；这只记录当前全量结果，不以较少测试数关闭能力分母。

当前按G2 §1.3逐能力对照的R04证据归属如下；`后续目标门`表示P1R-04保留当前能力合同，但G2明确规定的新增规模、完整cascade、hard-timeout、projection性能或视觉证据由其首consumer切片闭合，R04不得预建脚本或宣称完成该后续门。

| 能力分母 | 当前R04 owner→production consumer证据 | 当前状态 |
|---|---|---|
| 首次引导/稳定地址/locale；Agent catalog/preference；binding/session/rebind | 当前 `control-center-onboarding.spec.ts` / `control-center-reading.spec.ts` / `control-center-operations.spec.ts`、Gateway handshake/catalog、`root.test.ts` | R04证据已存在；macOS-real仍L3 |
| ConnectorTurn/Inbox order/idempotency/backpressure/gap/replay | `global-connector-v13.test.ts`、`source-connector-capture-work.test.ts`、双bridge child-process E2E | R04证据已存在 |
| DataUse prospective revoke；RunStop；默认delete/tombstone | `global-data-lifecycle.test.ts`、`f1-data-use.spec.ts`、双bridge RunStop、default-delete E2E | default mode证据已存在；完整cascade属P1R-05 |
| 对话/文件Source、Revision、EvidenceSpan；显式/自动Cognition | 双bridge capture+MCP、真实HTTP file import/distill、direct actions E2E、global owner tests | R04证据已存在；10MiB/occurrence quote属P1R-05 |
| immutable revision/time/influence；六final/七relation/Applicability | shared command/model schema、当前 `global-cognition-owner.test.ts` / `global-cognition-relations.test.ts` / `global-cognition-organization.test.ts`、Hive/direct action E2E | R04 contract/owner证据已存在；完整Context corpus属P1R-06 |
| receiving-Agent grant/exception；Context rank/deadline；Pack+Run frozen replay | Context/AgentRuntime repository、双bridge Context delivery/restart | R04 composition证据已存在；完整授权矩阵与可抢占hard deadline属P1R-06 |
| model profile/settings/history；Activity/Diagnostics/NeedsAttention | model profile owner/fault tests、configuration catalog、三个对应E2E | R04隔离证据已存在；真实Keychain/provider仍L3/L4 |
| Sources/Workshop/Hive/readiness；DisplayCache | `global-read-models.test.ts`、三阅读面/IndexedDB/default-delete E2E | R04合同与最小producer/consumer证据已存在；规模与完整cache生命周期属P1R-07 |
| backup/restore/restart/recovery | SAPBK02 unit/fault/root tests、真实2/8GiB门、Backup UI E2E | R04隔离证据已存在；真实系统Keychain仍L3 |
| zh/en/theme/reduced motion/keyboard/reader；HTTP安全 | Control Center完整E2E、`server-security.test.ts` | 自动证据已存在；用户视觉签收仍L4 |
| owner-local三lane recovery；Action/Evolution refs | owner-work/runner/claim tests、global invariant/compile graph | R04证据已存在；不新增P2—P4能力 |

旧Project测试文件仍在删除分母中，但其能力不能用“文件对文件”机械恢复：Project selection/scope/legacy migration/suspension/retraction是已废弃合同，必须删除；仍有效的Source/Cognition/Context/权限/恢复责任必须绑定上表global owner或production composition。R04提交前还要完成一次按旧测试标题归类的residual审阅、全量E2E、适用性能门与双轴复审，当前不声明切片完成。

### 14.11 2026-08-10 P1R-04 完整复读检查点 10

- 本轮距检查点 9 又发生第三次上下文压缩，已先暂停编辑并完整复读蓝图 README 活动顺序、退役裁决、v2.2、全局空间/Web 增补、`CONTEXT.md`、完整系统设计/路线图、F0/F1 详细设计与实施计划、F1-11 时间修正、旧失败 GCS 计划、Lumen Garden 设计/历史 Web 计划、当前 G1/G2、桌面完整交接，以及产品 README、AGENTS、F1 历史执行记录和本执行记录；未把压缩摘要当作权威文档替代品。
- 产品 HEAD 仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 HEAD 仍为 clean `a65996941a851f6ba5689181d425c789a0d3c26b`；产品仍是同一个未提交 P1R-04 原子替换工作树，`git diff HEAD --check` 通过。活动目标仍为 `sapilume-global-v1 / schemaVersion=1 / Connector v13`，旧 `0001—0039` 只作为历史文件移动，不存在运行时 family selector、双读、双写或 fallback。
- 目标、owner 和授权没有漂移：v2.2 八 Module、一个有状态 Core/SQLite、两个无业务状态 bridge 与 Lumen Garden 保持；SourceEvidence 是 ConnectorTurn/ConnectorInbox 唯一持久 owner。实际 reset、真实用户内容、当前 Codex profile/LaunchAgent/Keychain、Obsidian、cutover、release、push和失败归档删除仍未授权。
- 用户再次确认的即时删除规则继续作为 R04 硬退出门：任何已由 global/v13 owner 接管的生产路径、第二 owner、兼容分支或临时 wrapper 必须在本切片提交前归零，不能留给 P1R-09。下一步只补齐旧测试删除后仍有效的 SourceIngestion/AgentRuntime 等真实 owner 责任证据，再做全量残留扫描、双轴复审和完整门禁；不会恢复 Project/suspension/legacy migration 测试来虚增数量。

### 14.12 R04-H 分母归零、根因修复与退出证据

本轮先按旧测试标题和 G2 §1.3 能力矩阵完成删除分母归类，再修复同一组根因，未采用“发现一个修一个”的补丁堆叠方式。废弃的 Project selection/scope、旧 migration、Source-delete suspension/retraction 合同不恢复；仍有效的责任分别由 global owner、真实 SQLite、真实 HTTP/Chromium 或 Hook/MCP child-process composition 接管。

一次性发现并闭合的 Source/import 根因如下：

1. `importRequestId` replay 原先没有冻结 import mode/canonical digest，首个 `IMPORT_ONLY` 可被重放成 `IMPORT_AND_DISTILL` 的假响应；receipt 现持久绑定 mode、file origin、原始/canonical digest与唯一 distillation operation，冲突稳定拒绝。
2. distillation operation 终态后 replay 仍可能创建新的 MODEL work；receipt 现永久返回原 operation，终态结果按原 operation冻结，跨终态/重启不重新 enqueue。
3. Source 删除后同一 import request 会返回指向不可读 Source 的成功 replay；现以 `SOURCE_FILE_IMPORT_DELETED` 稳定拒绝，并在删除事务清除正文、path hint与内容 hash，只保留防重放所需的 content-free receipt和可识别 tombstone display name。
4. UTF-8 BOM-only 文件可穿过空文件检查；现先完成 canonical bytes检查再 grant/write。真实 CRLF/CJK/emoji/combining corpus逐字节验证 span offset/hash/line range，文件名变化的 replay 不修改独立的 `SourceOrganization`。
5. 新字段使 SourceEvidence 两个生产文件越过800行门；没有提高阈值或压缩成不可读单行，而是把纯 row codec、SQL statement group和 import-receipt invariant拆到无状态 leaf。当前 repository 797 行、domain owner 795 行，仍各自只有一个 truth owner。

Context 回归使用真实 global SQLite/Context repository，覆盖 typed Applicability、AllowedInfluence、TemporalValidity、冻结 explanation、stale lexical watermark fail-closed、deadline 在 atomic commit 中回滚、Run写失败不留孤儿 Pack，以及 Source invalidation。Cognition 的最小 owner/SQLite测试锁定六类 final、ProcedureHypothesis 只进 Workshop、七关系的 canonical admission和strict applicability；真实 v13 Hook+MCP child-process E2E继续证明 REMEMBER replay、模型 adapter、Cognition→Context消费，不恢复 Project 时代的大型 harness。

Chromium 首轮 36/37 精确暴露一次真实体验回归：删除 participant 把 `SourceOrganization.displayName` 与正文一起清空，使墓碑只能显示泛化 `FILE`。G1 规定正文/附件/path hint/hash/索引删除，但 SourceEvidence 仍拥有非正文 display name；最终直接修正 Source owner保留可识别墓碑，原断言不放宽，复跑37/37。

最终 residual review 还发现四组非 Project 兼容路径：旧明文 bootstrap 文件清理、installation-id Keychain account搬运、随机 Binding account迁移、无 `markerId` 的旧 gap格式与 UUID marketplace publication residue。系统未发布且用户明确不要求旧内部数据迁移，因此这些生产分支、对应 fixture和未使用 `ensureBootstrapCredential` wrapper同切片删除；current gap格式缺字段按损坏事实处理，插件只保留当前固定 `.rendering/.previous` crash state machine，uninstall只删除可由path-derived account证明的凭据，未知 account fail-closed且不猜测删除。静态门新增这些退役符号的 mutation，防止以后以兼容名义恢复。

最终验证：

| gate | result | exact denominator / evidence |
|---|---|---|
| `pnpm typecheck` | PASS | Contracts、Connector、Core、Control Center与test/E2E/performance strict config |
| `pnpm test` | PASS | 最终聚合门重新构建全部 workspace 后通过：Connector 72、Core 430、Control Center 57；包含 unrecognized-account fail-closed 与 backup publication/reset fault 测试，不依赖单独 focused 结果补足计数 |
| `pnpm test:e2e` | PASS | Chromium 37/37；包含双v13 bridge、Source/import/distill、直接Cognition、默认删除/DisplayCache、Context、backup/restore、restart、安全、a11y、layout/zoom |
| `pnpm test:performance:p1-global:backup-large` | PASS | 5×2GiB backup p95/p99/max `4806.51ms`，restore `3214.66ms`，最大RSS delta `153,960,448 bytes`；8GiB backup `20903.47ms`、restore `14768.35ms`；字节、RSS、event-loop、progress和publication硬门未放宽 |
| `pnpm check:p1-global-invariants` | PASS | 14/14 mutation；global family=1，Project=0、SCC=0、GET repair=0、live legacy/compat=0、Cognition inheritance=0、生产文件>800=0、focused dist依赖=0 |
| `git diff --check` + residual scans | PASS | active Project/selector/lag owner/v11/v12 downgrade/第二owner/兼容branch/temp wrapper/`.only`/`.skip`新增均为0；只保留明确历史 migrations、历史 verifier、Git与失败归档 |

Standards 轴复审结果：schema family、owner表前缀、single Core/SQLite、v13 bridge、vertical HTTP/Web、credential/backup/reset边界和同切片删除清单同义；没有新双写、fallback selector或跨owner truth。Goals 轴复审结果：v2.2八Module、一个UserCognitionSpace的Sources/Workshop/Hive三阅读面、Lumen Garden、默认删除保留Cognition、性能/体验与授权边界均未偏离。P1R-04只可声明 `GLOBAL_RUNTIME_CONTRACT_REPLACED / ISOLATED_COMPOSITION_VERIFIED`；macOS-real、当前用户Keychain/Agent/provider、用户视觉签收、实际reset、cutover、release与push仍保持未授权或独立pending。

### 14.13 2026-08-11 P1R-04 完整复读检查点 11

- 本轮距检查点 10 发生两次上下文压缩，已按用户确认的 2—3 次节奏暂停提交并重新复读蓝图 README 活动顺序、退役裁决、v2.2、全局空间/Web 增补、`CONTEXT.md`、当前 G1/G2、完整系统设计/路线图与全局重构设计、F0/F1/F1-11 能力和实施边界、旧失败 GCS 计划、Lumen Garden 视觉合同、桌面完整交接，以及产品 README、AGENTS、F1 历史执行记录和本执行记录；同时重新核对完整 staged/unstaged/untracked inventory、当前 diff、schema/wire、测试变化和最近证据，没有仅凭压缩摘要继续。
- 产品 HEAD 仍为 `6647341fffad7bd341fa6ea38e5f20569b7e786a`，蓝图 HEAD 仍为 clean `a65996941a851f6ba5689181d425c789a0d3c26b`；产品仍是同一个未提交 P1R-04 原子替换工作树，`git diff --check` 通过。活动目标仍为 `sapilume-global-v1 / schemaVersion=1 / Connector v13`，旧 `0001—0039` 只移入明确历史目录，活动 runtime 没有 family selector、双读、双写或 downgrade fallback。
- 目标、owner 和授权未漂移：v2.2 八 Module、一个有状态 Core/SQLite、两个无业务状态 bridge 与 Lumen Garden 保持；SourceEvidence 是 ConnectorTurn/ConnectorInbox 唯一持久 owner。`CONTEXT.md` 中 ConnectorInbox 仍误写为 Gateway owner，继续登记为产品提交后的蓝图 standing 同步项，不能据此恢复第二 owner。
- 同切片删除规则继续是 R04 的硬退出门：被 global/v13/vertical owner 替代的生产路径、第二 owner、兼容分支和临时 wrapper 必须在提交前归零；当前 static invariant 已覆盖 Project、live legacy/compat、GET repair、Cognition inheritance、SCC、超尺寸文件与 focused dist 依赖。实际 reset、真实用户内容、当前 Codex profile/LaunchAgent/Keychain、Obsidian、cutover、release、push和失败归档删除仍未授权。

### 14.14 R04 最终普通 review 根因批次

按用户要求，最终 review 先完成 backup/restore、filesystem publication、reset、credential cleanup、Source/delete、wire/HTTP/Web 与 enum consumer 的全量候选收敛，再统一修复；没有发现一项修一项。P1R-05 已冻结的 exact-quote occurrence、10MiB import、cascade preview 与 Source query performance 保持下一首 consumer 切片，不在 R04 偷跑。

本轮确认四项同属 R04-G 基础设施根因：

1. SAPBK02 解密每个 chunk 只调用一次 `FileHandle.write`，没有闭合允许短写的 Node I/O 合同；极端短写会形成不完整 staging。现复用 codec 自己的 `writeExactly` 直到整段完成，不增加第二 restore owner或临时重试 wrapper。
2. custom destination 在 `link` 前被竞争者抢占时，旧 finally 会按路径删除未由 Sapilume 创建的文件；publication 对父目录和目标 inode也只做单点复核。现以 `destinationLinked` 和 hard-link inode identity约束清理，只删除本次链接的 inode，并在link后、fsync后复核父目录与文件身份。真实 progress fault在destination probe后创建竞争文件，backup稳定失败且对方字节保持不变；symlink parent指回data-dir稳定拒绝。
3. test-data reset 把旧目录移到恢复副本后过早释放原锁，再创建fresh目录；失败回滚还递归删除目标路径，存在与新Core竞争及误删新对象的窗口。现先在同级随机 staging完整建立、迁移并fsync global DB，持有旧锁完成`old→recovery`与`staging→target`两次rename；碰到外来target只保留精确recovery并失败，不删除竞争者目录。无效migration测试证明fresh构建失败时旧目录尚未移动。
4. restore以当前model profile替换archive profile，却丢弃当前`uc_credential_cleanup_operations`；一个已取消引用但尚未删除的secret会失去唯一durable receipt。当前安全快照现包含cleanup ledger；archive owner-work先被退休，再原样恢复当前ledger，`CLAIMED`只回收到`PENDING`并清claim/lease。集成测试同时放入archive pending与current claimed，只保留并回收current receipt，防止archive外部副作用复活或current orphan。

修复后证据：聚焦backup/reset 7/7、完整Core 73 files/430 tests、strict typecheck、14/14 global mutation invariant与`git diff --check`通过。重新运行真实large gate：5×2GiB backup p95/p99/max `4811.62ms`，restore `3286.49ms`，最大RSS delta `154,402,816 bytes`；8GiB backup `22006.83ms`、restore `13309.87ms`，原字节/RSS/event-loop/progress/publication硬门均未放宽。review复核未发现残留第二backup/reset/credential owner、兼容branch或临时wrapper。

## 15. P1R-05 SourceEvidence / DataLifecycle 目标合同

本切片以桌面 `Sapilume-P1R-05实施交接-2026-08-11.md` 的 A→F 依赖图为实施入口，但任务终点仍是完整 P1R；P1R-05 只关闭 SourceEvidence/DataLifecycle 及其第一个真实 consumer，不提前实现 P1R-06 的 Cognition/Workshop/Context/AgentRuntime 目标模型。实施前先冻结完整问题分母，审核中发现堆叠、漂移、重复或循环风险后停止继续补丁，统一收敛根因再修改。

### 15.1 冻结分母与重构裁决

一次性审核冻结了以下同根问题，未采用发现一项修一项的方式：

1. Source 文件身份、文件夹组织、update/replay、import terminal result 分散在中央 repository/domain owner，存在重复 identity 判断和后续继续堆字段的风险。
2. 初版 Cognition current-head digest 使用可组合 leaf-sum 与 SQLite 自定义函数近似设计要求，且把派生 digest 存入 `cg_owner_state`，形成第二事实与错误算法；preview receipt 中的永久 digest 与 owner 当前集合 digest没有清晰分层。
3. exact quote 仍可能退回 canonical text/全量扫描语义；同一 Evidence 内两次出现必须是 `AMBIGUOUS`，且最短目标按用户确认固定为三个 Unicode scalar values，不得按 UTF-16 code unit 或字符展示宽度判断。
4. 10 MiB import、300k Source convergence、32 并发 exact quote 与 50k cascade 的正式门可被 title filter、零执行 case、缩小 corpus、替换 byte owner或逐 span insert 伪造绿色。
5. Source 删除的 Web command 与随后 status observation 混成一个错误面；命令已经提交后，观察失败仍会被 UI 说成“删除失败”。
6. 导入、exact-quote read 与 cascade 同步阶段之间使用 count-based 或 `scheduler.yield()` 让步，不能保证新的 timer turn；在真实负载下会把相邻 SQLite 阶段合并成一次 event-loop 阻塞，导致阈值边缘波动和继续调常量的循环风险。

裁决是原 owner 重构，不建立兼容 reader、第二 digest owner、临时 wrapper或测试专用生产入口。`cg_owner_state` 只保留 watermark 与 active-head count；永久 preview receipt 单独冻结当时 exact digest。SourceEvidence 的大 owner按职责拆成 row codec、SQL、file commit、connector capture、organization、exact-quote index leaf，入口仍只有一个 `SourceEvidence` façade 和同一 SQLite truth。

### 15.2 目标合同与删除 ledger

- `db/global-migrations/0002_source_contract.sql` 在同一 global family 前向建立稳定 `file_origin_id`、SourceOrganization/folder、永久 import terminal receipt、exact-quote FTS/work receipt、Source deletion preview/item snapshot及所需反向/维护索引；v1→v2 migration 会从现有 global Source事实回填，不读取真实用户库、不执行实际 reset。
- file update 以 `fileOriginId + expectedSourceRevisionId` 做显式 CAS；同 request replay 永久返回首个 terminal 事实，冲突稳定拒绝，终态 MODEL operation 不会重新 enqueue。组织显示名与文件夹名按 trim 后 UTF-8 1—512 bytes 校验，空白名和超限名在 HTTP seam 拒绝。
- 默认 `DELETE_SOURCE_KEEP_COGNITION` 继续只让 Source 正文不可读并保留 content-free identity，Cognition head 零写；显式 cascade 只选择当前 ACTIVE head、BASIS-only 且全部 BASIS 指向目标 Source 的 Cognition。preview/confirm 同时绑定 Source generation、DeletionGeneration、Cognition watermark、设计规定的 exact sorted current-head digest、完整 candidate digest/bytes/count、50k/32MiB 上限和 expiry。
- current-head digest 现严格按排序后的 `(cognitionId,currentRevisionId)`，逐字段写入 4-byte big-endian UTF-8 byte length 后做 SHA-256；process-local cache只以 owner watermark/count失效，cache miss 必须重建精确集合。被替代的 `sapilume_head_digest`、`head_digest_change`、stored owner digest和 leaf-sum实现已删除为 0。
- exact quote 由 SourceEvidence-owned durable trigram index缩小候选，再对 canonical bytes 做 occurrence 复核；同 Evidence 的第二次 byte occurrence立即 `AMBIGUOUS`。生产 `canonicalText` owner、旧 exact scan和逐 span insert路径为 0。
- Control Center 的 delete command receipt先按提交事实落 UI，再单独观察 durable status；观察失败不会覆盖已提交命令。默认删除后 IndexedDB display cache不再绘制陈旧 Source。
- Source/Cognition/DataLifecycle/ReadModel 的中央实现已直接替换为职责 leaf；没有 old/new selector、双读、双写、fallback、兼容 branch、废弃注释或孤岛 wrapper。新增生产文件均不超过 800 行。

### 15.3 性能门根因与最终证据

正式性能脚本只显式运行 `source` 与 `cascade` 两个 case且没有 `-t/--testNamePattern`。静态 invariant 同时验证 runner case、执行 sentinel、300k corpus、mutation proof、canonical byte/batched span owner与旧 scan归零；对 title filter、case缺失、300k缩小、`canonicalText`、逐 span insert和旧 exact scan的单点 mutation均能转红。

第一次完整门暴露 hot import / exact-quote event-loop lag只差不到 1 ms 的边缘失败。没有放宽 75/25 ms 阈值，也没有多跑取最好值：先冻结调参并量化同步阶段，确认 multipart/prepare/commit 各自低于硬门，但 `scheduler.yield()` 不保证 timer turn。最终把导入 validation→prepare→atomic commit 和 cascade count→materialize→receipt transaction 的旧 yield边界直接替换为 `scheduler.wait(0)`；exact-quote burst则用实际 elapsed-time budget替代机器相关的固定请求计数。业务事务、原子 cascade和唯一 owner均未拆散。

最终从同一工作树执行 `pnpm test:performance:p1-global:source` 一次通过：

| workload | p95 / p99 / max | RSS delta | event-loop lag p99 | 结论 |
|---|---:|---:|---:|---|
| 10 MiB HTTP import cold | `106.48 / 107.39 / 107.39 ms` | `67,452,928 B` | `44.66 ms` | PASS |
| 10 MiB HTTP import hot | `102.62 / 103.65 / 103.65 ms` | `13,074,432 B` | `73.66 ms` | PASS，75 ms硬门未改 |
| 300k Source exact-quote owner convergence | `37.64 / 37.64 / 37.64 s` | `152,715,264 B` | `45.32 ms` | PASS |
| 300k Source / 32 concurrent exact-quote HTTP | `92.24 / 104.04 / 120.47 ms` | `12,271,616 B` | `23.63 ms` | PASS，100/25 ms硬门未改 |
| four-corpus cascade preview | `101.55 / 105.43 / 105.43 ms` | `29,376,512 B` | `56.82 ms` | PASS |
| 10k atomic cascade confirm observation | `1761.24 / 1785.51 / 1785.51 ms` | `158,072,832 B` | `1415.58 ms` | report-only |

G2 只冻结 preview→durable snapshot 的延迟/资源硬门；confirm 必须在一个 SQLite transaction内原子撤回 10k current heads并写齐 revision/evidence/read-model receipts，因此其同步 lag如实保留为观测值，不伪装为响应性达标，也不通过异步第二状态机破坏原子性。若后续产品要求 confirm响应门，应在新的明确合同中重构事务模型，不能在本切片加 wrapper掩盖。

### 15.4 全量验证、双轴审核与技术债退出

| gate | result | exact denominator / evidence |
|---|---|---|
| `pnpm typecheck` | PASS | Contracts、Connector、Core、Control Center、test/E2E/performance strict config |
| `pnpm test` | PASS | Core `452/452`、Connector `73/73`、Control Center `58/58`；真实 Codex CLI只使用隔离 CODEX_HOME |
| `pnpm test:e2e` | PASS | Chromium `38/38`；包含Source folder/organization/update、空级联、默认删除保留Cognition/清DisplayCache、双v13 bridge、restart/a11y/layout/zoom |
| `pnpm test:performance:p1-global:source` | PASS | 官方 source+cascade runner；真实 production HTTP/Core/SQLite；无 title filter |
| `pnpm check:p1-global-invariants` | PASS | `15/15` mutation；GLOBAL 下 Project、SCC、GET write、live legacy、inheritance、超限生产文件、focused dist依赖全部为0；P1R-05 source contract全真 |
| `git diff --check` + residual scans | PASS | old digest/scan、production canonicalText、TODO/FIXME、only/skip、新compat/wrapper/fallback、第二owner、废弃注释均为0 |
| Mnemos guard | PASS | pre-commit high-impact guard未触发循环、漂移或阻断风险；无force-open recap |

Standards 轴复审：八 Module、一个有状态 Core/SQLite、两个无业务状态 v13 bridge、owner表前缀、DataLifecycle屏障、SourceEvidence内容/receipt owner和Support派生投影边界同义；没有新持久状态机、跨owner truth或运行时兼容选择器。Goals 轴复审：默认删除保留Cognition、显式级联、稳定文件身份/组织、永久 replay、byte-occurrence exact quote、性能与诚实 UI均闭合；Lumen Garden与P1R-06以后合同未被偷跑。

完成前技术债检查没有发现必须带入下一切片的已知债务。性能硬门的窄余量未通过调阈值隐藏，confirm report-only特征已登记为明确合同边界。实际test-data reset、真实用户内容、当前Codex profile/LaunchAgent/login Keychain、Obsidian、macOS-real、cutover、release与push仍未授权、未执行。下一切片严格进入 P1R-06。

## 16. P1R-06 Cognition / Workshop / Context / AgentRuntime 目标合同

### 16.1 冻结分母与重构裁决

本切片在第一处生产修改前一次性冻结以下问题；后续发现同根症状并入对应批次，不采用发现一项修一项的补丁循环：

1. `Context.prepare` 在主 Core 同步执行 FTS、Cognition/Source复核、排序和渲染；`AgentRuntime` 仅用 timer 与该同步调用竞速，native SQLite/CPU 无法被抢占，TIMEOUT 可能在阻塞结束后才返回。
2. Context 当前只执行 current/TemporalValidity/RETRIEVAL/基础相关性与预算；receiving-Agent 精确 grant、per-Cognition exception、Topic/Collection/accepted relation/conflict和主 Core最终 generation/head复核没有形成完整生产链。
3. Workshop projection/detail只保留 operation摘要和部分 interpretation；缺少 content-safe Trigger/Operation/ModelCall/Proposal/RelationCandidate/Admission/Failure 过程合同，HTTP handler仍自行拼装 owner 事实。
4. `ProcedureHypothesis` 虽被 canonical admission挡在 final head之外，Hive wire schema仍错误允许它；末端宽 enum 会掩盖 producer 边界错误，必须直接收窄而非再加过滤器。
5. 正式 relation schema已有七类和对称 canonical pair，但模型/owner只消费 SAME/NARROWS/CONTRADICTS，RelationCandidate没有独立 Workshop truth，head推进后旧 relation只靠查询隐式消失而未转为 `HISTORICAL`。
6. 当前 `CognitionRelationCandidate` 名称实际表示 Support lexical recall ref，与目标 Workshop `RelationCandidate` 同名异义；继续沿用会形成概念重复和错误 owner。
7. Topic、Collection、嵌套/多归属/循环约束与 per-Cognition delivery exception均无 canonical owner。当前 DataUse UI还能创建 `CONTEXT_DELIVERY` user-wide grant，不符合 `CONTEXT_DELIVERY(agent)` 默认拒绝语义。
8. 没有 `test:performance:p1-global:context`，现有 cooperative deadline 单测可在真实同步阻塞下假绿；worker crash、pool exhausted、late IPC、timeout零提交、IPC/RSS/event-loop边界均无 production-path证据。

裁决是重构而非局部修补：migration 0003只增加首个真实 consumer所需 canonical facts和read contracts；Cognition仍是唯一 `cg_*` owner，Admission继续唯一；Context昂贵读取切换为Core-managed readonly child process，main Core只信任子进程返回的有界ID/rank并从owner重读内容，在同一同步事务内完成permission/context watermark/current heads/deadline/session最终复核和Pack+Run提交。不得保留同步/worker-thread fallback、old/new selector、第二 Admission、第二 permission owner或测试专用生产捷径。

### 16.2 change ledger 与退出分母

| requirement/finding | canonical owner / invariant | 当前旧生产路径与 consumer | 目标生产路径 | 本切片必须删除/归零 | proof | 状态 |
|---|---|---|---|---|---|---|
| 六类 final / ProcedureHypothesis Workshop-only | Cognition type与Admission | canonical final为六类，但 Hive HTTP enum含第七类 | shared六类schema贯穿owner/Hive/Context；proposal仍可含ProcedureHypothesis | Hive末端ProcedureHypothesis、重复final enum=0 | schema/domain/HTTP/Web拒绝矩阵 | CLOSED |
| RelationCandidate与七类accepted relation | Cognition过程/Admission/current revision edge | lexical recall候选与Workshop候选同名；owner只接受两类edge；旧edge lifecycle不推进 | lexical ref重命名；Workshop candidate独立记录；七类方向/对称pair；head变化原子历史化 | 同名歧义、两类窄union、靠查询隐藏ACTIVE旧edge=0 | 七类/canonical/head推进/candidate↔Admission tests | CLOSED |
| Workshop content-safe过程 | Cognition owner DTO；Support只投影摘要 | HTTP handler拼装部分interpretation/target spans | owner返回严格allowlist、UTF-8 byte cap、keyset process DTO | raw通用metadata/provider/prompt/CoT/secret/Source正文旁路、handler二次事实拼装=0 | adversarial leak与cap/keyset tests | CLOSED |
| Topic/Collection | Cognition组织aggregate | 不存在 | Topic建议/确认/修正；Collection嵌套、多归属、无环；删除仅入口 | Project式组织、级联Source/Cognition、revision/generation副作用=0 | cycle/multi/delete/head+permission unchanged | CLOSED |
| receiving-Agent grant/exception | DataLifecycle channel grant + Cognition item exception；Context组合 | gateway只做入口grant；UI可创建user-wide Context grant；无exception | 精确agent grant；缺省INHERIT，DENY排除，ALLOW仅清除先前DENY且不扩权 | null-agent Context grant创建路径、ALLOW越权、第二permission state=0 | grant/INHERIT/DENY/ALLOW/delete/time/influence矩阵 | CLOSED |
| fixed Context eligibility/rank/content | Context，owner reads fail closed | 主线程同步FTS+基础筛选；无组织/关系/conflict | child只返回有界candidate ID/rank；main从Cognition/Source重读content-safe final字段 | 主线程昂贵选择、Workshop/raw Source进入Pack、suspension谓词=0 | fixed corpus/conflict/provenance/budget tests | CLOSED |
| wall-clock deadline/pool | Context child pool；Core唯一写owner | `Promise.race`无法抢占同步SQLite/CPU | readonly+fileMustExist+query_only child，1 warm/最多2，generation淘汰、kill、退出后补位 | `withTimeout`、sync/worker-thread fallback、late IPC接纳=0 | slow SQL/CPU/crash/exhausted/late IPC/RSS/lag | CLOSED |
| final recheck与原子提交 | Context+AgentRuntime composition | commitAllowed在事务外；Context只复核cooperative clock | main事务内复核grant/context watermark/current heads/deadline/session，再写Pack+Run | Pack无Run、Run无Pack、deadline后Pack、外部异步间隙=0 | fault/concurrent loser/restart/timeout zero commit | CLOSED |
| typed outcome真实性 | AgentRuntime | stale已有类型，但未知worker故障转STATE_CORRUPT | 仅真deadline=TIMEOUT；lag=INDEX_STALE；pool/crash=UNAVAILABLE；permission=REJECTED | stale→timeout、crash→timeout、笼统fallback=0 | typed outcome mutation matrix | CLOSED |
| Context真实性能门 | production Context/AgentRuntime/SQLite/child | 不存在正式runner | 正常与timeout官方命令；8并发、IPC≤64KiB、pack≤20/2200、RSS≤256MiB、lag p99≤30ms | title filter、零case、缩corpus、fake child/final projection seed=0 | baseline绿/单mutation红/还原绿 | CLOSED |

### 16.3 根因批次

| batch | 同根目标 | 同批必须删除的旧路径 | checkpoint |
|---|---|---|---|
| A | migration 0003、shared domain contracts、owner repository与红测 | 重复final enum、lexical candidate同名、缺省全局 Context grant语义 | schema数据语义、已有head/grant/generation逐字不变 |
| B | Workshop artifacts、relation lifecycle、Topic/Collection/exception与owner DTO | handler拼装、不完整relation union、ACTIVE历史edge、过程裁剪 | owner→HTTP contract与泄密/cycle/relation矩阵 |
| C | readonly child protocol/reader/pool、Context prepare/final recheck、AgentRuntime outcome/atomic commit | 同步candidate path、`Promise.race`/`withTimeout`、sync/worker fallback | slow SQL/CPU/crash/exhausted/late IPC/zero commit |
| D | Gateway/DataUse/Web consumers与官方Context性能/invariant | user-wide Context grant按钮、旧Deterministic接口形状、旧假绿deadline测试 | production composition、8并发与mutation proof |
| E | 全量门、双轴复审、技术债归零、产品/蓝图证据与本地提交 | ledger全部残留、废弃注释、孤岛测试/fixture、临时wrapper | 完整diff/residual/性能/E2E/invariant；此处前不提交 |

### 16.4 P1R-06 根因修复、验证与技术债退出

- migration 0003把 Workshop/Organization/Context 首个真实 consumer 所需事实放回 Cognition、DataLifecycle、Context、AgentRuntime 各自 owner：RelationCandidate 与 accepted relation 分离；Topic/Collection/exception 由唯一组织 aggregate 持有；每 Run 唯一 Delivery 与 outcome/pack identity 配对由 SQLite 约束。迁移前 TIMEOUT 假 canonical 行只在同一 migration transaction 内删除，任何末端故障保持 schema version 2 和旧事实逐字不变。
- Workshop detail 由 Cognition owner 一次形成严格 allowlist DTO；cursor绑定 operation并冻结五路 rowid high-watermark，之后按稳定 tuple keyset读取，不接受跨 operation token。Browser bundle 不再依赖 server model port、`node:crypto`、`Buffer`或 polyfill；Hive→Workshop→exact Source span 真实 Inspector 路径恢复并在 Chromium 全链通过。
- Organization create使用 caller idempotency key、payload digest与永久 receipt；三个高 fanout集合按各自单调 sequence/high-watermark分页，不再静默 `LIMIT 100`。Web 对尚未加载的 Agent exception明确显示未知并禁止误改，不把缺页伪装为 `INHERIT`。Topic建议/确认/修正和Collection嵌套/多归属/删除保留在唯一 canonical aggregate及其约束测试内；没有提前暴露无真实 consumer 的匿名HTTP route/client/wrapper。
- Context child使用 `readonly + fileMustExist + query_only` SQLite，默认1/最多2，无同步或worker-thread fallback；malformed/oversize/current-generation故障归 UNAVAILABLE并退休，真deadline归TIMEOUT且Pack/Run/Delivery零写。退出先补位；连续启动故障开启短路，backoff后每个请求最多一次half-open探测，既不永久失能也不进入fork循环。Core stack只在完整构造后启动pool，startup/restore/shutdown失败路径均先关闭reader。
- 候选查询只读维护好的单行watermark/backlog元数据；lexical与三类continuous current-head各自先做grant/exception/influence/time硬筛选和受界limit，再合并评分。最终事务用提交时刻复核精确grant、generation、owner/context watermark、current head、exception、RETRIEVAL和TemporalValidity，然后原子写Pack+Run；same-turn共享Promise且所有timeout出口先解析canonical winner。

验证证据：

| gate | 结果 | 真实分母/关键指标 |
|---|---|---|
| `pnpm build` / `pnpm typecheck` | PASS | 四package生产build、Vite browser bundle、strict package与E2E类型；bundle残留扫描为0 |
| `pnpm test` | PASS | Connector 73 / Core 490（79 files）/ Control Center 60；无skip/todo |
| `pnpm test:performance:p1-global:context` | PASS | 5,000个owner-seeded Cognition；p50 6.65ms、p95 7.85ms、p99/max 8.13ms、event-loop lag p99 3.16ms；真SIGSTOP timeout 1499.80ms；replacement RSS 67,420,160 bytes |
| `pnpm check:p1-global-invariants` | PASS | 16/16 mutation/static；Project/SCC/GET-write/live legacy/inheritance/超800行/focused dist均为0；P1R-06 contract全真 |
| `pnpm test:e2e` | PASS | Chromium 38/38；含v13双bridge→Core/SQLite/Context、Hive→Workshop→exact Source span与receiving-Agent权限真实consumer；Organization HTTP/Web合同由focused strict client/server测试闭合 |
| `git diff --check` + residual/child scan | PASS | TODO/FIXME、only/skip、旧selector、sync/worker-thread fallback、第二Admission/permission owner、废弃route/client/i18n、残留Context child均为0 |

测试完整性复审发现旧 E2E 仍用全局精确名称 `Turn on` 查找 receiving-Agent 按钮，而生产 UI 的真实可访问名称为 `Codex · Turn on`；只把 locator 收窄为已有 Agent-scoped模式，没有改生产标签、增加等待、重试或放宽行为断言。修复后的双轴审核确认 Standards 轴仍是八Module、一个有状态Core/SQLite、两个无业务状态bridge与owner表族边界；Goals轴仍是一个UserCognitionSpace、Workshop/Hive/Context真实consumer、性能/体验与明确授权边界。已知被替代生产路径、第二owner、兼容分支、临时wrapper、废弃注释、公共API岛和测试补丁债为0；P1R-06没有cutover、release、push、真实用户数据、当前Codex profile/LaunchAgent/Keychain、Obsidian、actual reset或macOS-real动作。下一切片严格为P1R-07。

## 17. P1R-07 Projection / Hive / DisplayCache 有界重构

### 17.1 冻结分母与重构裁决

- 冻结起点为产品 `45d6619b402b096d50eab36b0927f9f4aa311ea4`、蓝图 `d78ddf2f7c2b4a8dd70ad5e5efcc70cd7fb3c6c9`，双仓工作树 clean。已在任何 P1R-07 生产修改前完整复读当前 G1/G2、v2.2、全局空间/Web 增补、`CONTEXT.md` 与本记录；授权仍不包含真实用户内容、actual reset、当前 Codex profile/LaunchAgent/Keychain、Obsidian、cutover、release 或 push。
- 当前 `ReadModelStore` 虽已把 owner 变更写成 content-free receipt，但 `recordOwnerChanges` 仍用 receipt 表 `MAX(owner_watermark)` 分配序号；`claimDue` 对每条候选逐个 `UPDATE` 再逐个 `SELECT`；每个完成 receipt 都单独更新状态并通过“查最早 unfinished + 查 MAX”推进 applied watermark。`ReadModelMaintenance` 又把每条 receipt 映射成一次 Source/Workshop/Hive 对象投影。这个状态机在 10k claim、250k backlog 与 300k owner 收敛分母下必然形成 N+1 和反复索引探测，不能靠再加一层 runner、批量 wrapper 或放宽预算修补。
- Sources 当前每个 receipt 分别执行 owner/folder 递归查询和 evidence/operation 统计；Workshop 每个 receipt 单独投影一个 operation；Hive 每个 receipt 单独读取 cell、owner head、incident edges，并逐边删除/插入。三者没有以 receipt owner-watermark 区间为输入的 set-based/chunked convergence owner；冷 rebuild 又逐 cell/edge 写入。继续保留单对象 apply 再外挂批处理会形成第二投影 owner，因此裁决为原 owner 内重构，不做补丁叠加。
- Hive 当前 cold layout 全局排序并构造 connected component 状态，incremental 新 cell 逐坐标查库；`shortestHivePath` 是矩形范围 BFS，不是 axial/cube O(distance) 插值；tile 只返回相关端坐标，没有闭合 external endpoint、单边/总 path points 与 2 MiB response 预算；`changes` 逐 cognition 调 `cell`。这些问题共享“布局、增量和 viewport 没有一个有界 query/response contract”的根因，必须一起重构，不能逐项加 limiter 掩盖。
- 服务端 `app_display_cache_epochs` 只在 restore 时递增，未进入 HTTP readiness/meta；浏览器 key 不含 server generation/epoch，IndexedDB 只有 `get/put/delete`，无 installation/space/query/generation 枚举、size/TTL/LRU/high-water、QuotaExceeded/versionchange/blocked recovery。三个页面仅在网络成功后写缓存，从不读缓存，属于无真实 consumer 的生产孤岛。默认删除 E2E 还明确允许旧 derived records 留存，现有 IndexedDB E2E 只断言数据库/store/record 存在，均是假绿分母，必须替换而非继续保留。
- 活动 migration 只有 `0001—0003`，尚无只包含 projection/Connector claim、Workshop page、Hive viewport 与 cache lifecycle/generation metadata 的 `0004`；Context反向与retention合同已经由0003拥有。根 `package.json` 也没有正式 projection/Hive 性能命令。P1R-07 不重复创建 `0001` 已有 due/readiness/projection 表，不改变 canonical owner 数据，不恢复 request-side synchronize/rebuild，也不恢复通用 `app_durable_jobs` 第二状态机。

### 17.2 共同根因批次、必须删除项与退出门

| 批次 | 唯一 owner 与目标 | 同批次必须删除 | 真实证明 |
|---|---|---|---|
| R07-A | Support `ReadModelStore`：以持久的 next/applied watermark、一次有界 claim transaction 和闭合 `CURRENT/UPDATING/DEGRADED/FAILED` 状态机承接全部三空间 receipt | `MAX(owner_watermark)` 分配、逐条 claim `UPDATE+SELECT`、每 receipt 的 unfinished/MAX 推进扫描、任何第二 queue/runner | 250k backlog/10k claims；claim p95≤5ms/p99≤10ms/max≤25ms、≥2000/s、RSS delta≤128MiB、lag p99≤25ms；真实 EXPLAIN 无receipt全表scan，唯一temp sort只处理最多3个space head；GET `total_changes` 与表快照不变 |
| R07-B | MAINTENANCE 内一个 bounded convergence owner：按 receipt watermark 区间 set-based/chunked 投影 Sources/Workshop/Hive，boot/restore/owner commit 只调这一入口 | 单对象 N+1 apply 路径、request-side synchronize/rebuild、读时修复、纯 derived rebuild 的逐行 SQL loop 或转发 wrapper | 300k Source bind p95≤45s/p99/max≤60s、首次响应≤1s、RSS≤512MiB、lag p99≤50ms；readiness/watermark/backlog/error 与实际收敛一致；canonical owner 行 hash/数量不变 |
| R07-C | `CognitionHiveReadModel`/`hive-layout`：确定性 cold bulk layout、只更新受影响单元/边的 bounded incremental、axial/cube O(distance) path 和完整 viewport response budget | BFS path、逐 cognition `cell` changes N+1、逐坐标 DB occupancy、无 external endpoint/path/bytes 合同的旧 tile、全表逐行 rebuild writer | 200k cold p95≤5s/p99≤8s/max≤10s；incremental p95≤100ms/p99≤200ms/max≤350ms；tile/pan/star p95≤150ms/p99≤300ms/max≤500ms；cells≤1200、edges≤2400、external endpoints≤600、每 edge path≤256、total path≤8192、response≤2MiB |
| R07-D | Support 只拥有 content-free DisplayCache descriptor/epoch；浏览器 IndexedDB 是唯一物理 display cache，以 installation/space/query/generation 精确校验并负责枚举、TTL、容量、LRU 与故障恢复 | 当前不含 generation 的 key/latest pointer、三个页面 write-only 调用、restore-only server epoch 岛、允许旧记录残留的 E2E 与仅测“存在”的假绿断言 | ≤2048 records/≤64MiB/TTL 7d，75%→50% LRU；Sources/Workshop entry≤512KiB、Hive tile≤2MiB；QuotaExceeded/versionchange/blocked 可恢复；delete/revoke/restore 后物理枚举无旧 generation/content；真实 browser cache hit 后仍按 server descriptor 验证 |
| R07-E | 正式 `projection`/`hive` 性能 runner 与 invariant/HTTP/Chromium 证据只经 canonical owner→receipt→真实 MAINTENANCE→projection→HTTP/browser | 直接 seed 最终 projection/cache 表、mock-only 性能、缩小 corpus/轮次/预算、重试或吞错换绿 | 新 migration 从 v1—v3 原子升级且 owner truth 不变；全部 query-shape EXPLAIN；正式两条性能命令；build/typecheck/test/invariants/E2E 全绿；双轴审核与技术债归零 |

本切片退出条件是上述旧路径和假绿测试在各自批次随替代删除，且搜索确认无 `synchronizeForRead`/request-side rebuild、第二 projection owner、兼容分支、临时 wrapper、write-only DisplayCache、BFS path、逐条 claim N+1、废弃注释或公共 API 岛。性能门若揭示共同 owner 缺陷，回到对应批次重构；不得用缓存、额外索引、重试、fixture 直写或阈值调整掩盖。每批完成前先做技术债检查，全部批次验证完成后才形成 P1R-07 产品本地提交并同步蓝图本地提交。

### 17.3 实施结果与随切片删除

- R07-A/B：`ReadModelStore` 以watermark行原子预留range，一条`WITH heads → due_space → UPDATE ... RETURNING` claim SQL选择一个space并领取有界批次；Source/Workshop/Hive各自按唯一owner identity进行set-based/chunked apply。完成水位只查询第一个unfinished watermark，不恢复逐条claim/apply或第二queue。服务端公开status由无状态`ReadModelStatusReader`一次组合Support状态和DataLifecycle generation窄口；`ReadModelStore`不再跨owner直读`dl_*`。
- R07-C：Hive cell按owner receipt顺序分配持久`position_seq`，增量不移动既有cell；accepted relation独立投影。viewport双向edge分支在各自limit前按`relation_id`确定排序，再闭合cell≤1,200、edge≤2,400、external endpoint≤600、单edge path≤256、总path≤8,192与实际HTTP body≤2MiB。旧connected-component/batch-order布局、矩形BFS、逐坐标占位和无预算edge response均已删除；空白title使receipt失败，不发布无效wire。
- R07-D：Browser IndexedDB以稳定installationId、user、space、query、Support epoch、DataLifecycle permission/deletion generation、schema、owner watermark与layout version形成唯一key/latest pointer；record自证embedded key与两个持久identity一致。实现7天TTL、2,048条/64MiB、75%→50% LRU、entry cap、QuotaExceeded两阶段恢复、VersionError重建、blocked/timeout fail-closed到网络。删除/撤权/restore物理purge失败作为独立observation显示，不改写已提交command；mounted页面随descriptor代际重新读取。只有`CURRENT`响应可落盘，`UPDATING/DEGRADED/FAILED`不再缓存旧投影。
- R07-E：新增0004，只修改schema/query shape与可重建Support数据；迁移前后canonical `uc_/dl_/se_/cg_/ct_/ar_` authority通过行快照/digest保持。正式projection/Hive runner从canonical owner→content-free receipt→真实MAINTENANCE→projection→HTTP，不直接seed最终projection。新增P1R-07 invariant同时对title filter、缩corpus/轮次、放宽预算、删除index、移除增量owner digest、Support跨owner SQL与缓存非CURRENT快照做单点mutation转红。
- 删除清单归零：`app_projection_changes`及其route/client/schema/test链、Source/Workshop changes API、GET-side synchronize/rebuild、逐条claim SQL、批次关系布局、BFS path、write-only cache、地址充当cache identity、浏览器自推generation、旧代残留E2E与相关废弃注释均为0。0001创建/0004删除是forward migration事实，不是活动兼容分支。

### 17.4 验证、审核与技术债退出

| gate | 结果 | 真实分母/关键指标 |
|---|---|---|
| `pnpm test` | PASS | Connector 73 / Core 500（79 files）/ Control Center 68；四package build与production Vite bundle先行 |
| `pnpm typecheck` | PASS | 四package strict source/test/performance与E2E类型 |
| `pnpm check:p1-global-invariants` | PASS | 17/17 self-test；global production Project/SCC/GET-write/live legacy/inheritance/超800行/focused-dist均为0；P1R-05/06/07合同全真 |
| `pnpm test:performance:p1-global:projection` | PASS | 300k Source五轮p95/p99/max 43,933.89ms，peak RSS 291,700,736B，lag p99 45.84ms，response 824B；250k mixed/4协作loop/10k claim p95 3.64ms、p99/max 5.69ms、186,546.57/s、RSS delta 2,523,136B、lag p99 9.93ms |
| `pnpm test:performance:p1-global:hive` | PASS | 200k cold p95/p99/max 4,364.13ms，peak RSS 227,688,448B；pan/remote/star p95 19.35/15.93/18.74ms；30次增量p95 14.14ms、p99/max 14.61ms；cold/star/增量后canonical owner digest均不变 |
| `pnpm test:e2e` | PASS | Chromium 41/41；真HTTP/readiness/IndexedDB，含cache hit、future version、blocked upgrade、malformed record、删除后物理旧代清除与CURRENT-only重建、exact Source span路径 |
| `git diff --check` + residual scan | PASS | TODO/FIXME、only/skip、旧changes API、request repair、BFS/逐条claim、第二owner、兼容branch、临时wrapper、公共API岛与废弃注释为0 |

全量Chromium第一次运行在默认删除用例发现：mounted页面随新descriptor立即读取时，会把尚未收敛的`UPDATING`旧`ACTIVE`projection写进新代cache。没有改断言或等待换绿；根修复为DisplayCache只接收`CURRENT`快照，并把该条件加入static mutation gate。目标用例先由红转绿，之后完整41/41重新运行通过。双轴复审确认 Standards 轴仍是一个有状态Core/SQLite、owner表族与无状态bridge边界，Goals轴仍是可重建且诚实的全局Sources/Workshop/Hive读取体验；未来Embedding/Reranker继续属于P2首个真实检索consumer，必须位于permission/access/deletion/Applicability/TemporalValidity硬过滤后的有界候选上，P1R-07未预建空ModelPort、向量索引owner或设置控件。

完成前技术债审查还消除了session/diagnostics对DataLifecycle generation的三次重复读取，以单次snapshot组合三空间status；cache maintenance失败现在独立可见。没有cutover、release、push、真实用户内容、actual reset、当前Codex profile/LaunchAgent/Keychain、Obsidian或macOS-real动作。P1R-07产品验证闭合；下一切片严格为P1R-08。

## 18. P1R-08 Lumen Garden 全局空间与诚实交互状态

### 18.1 上下文复读检查点与冻结边界

- `2026-08-12-P1R08-reread-1`：长任务第3次上下文压缩后，完整复读产品README/AGENTS/本记录、当前G1详细设计、G2实施计划、全局认知空间与Web架构增补、Web统一设计及Lumen Garden一比一修正；压缩计数由3归零。复核结论为目标、owner、授权与P1R-08退出条件无漂移。
- P1R-08只完成P1R-04已冻结的Project-free DTO在Sources/Workshop/Hive/Search/Garden中的真实consumer、诚实读取/命令状态、durable operation恢复、可访问虚拟列表和动效状态；不重新引入selector、空间合同、第二ReadModel/command owner或兼容分支。
- 后续Embedding/Reranker仍属于P2首个真实检索consumer：只处理已经通过permission/access/deletion/Applicability/TemporalValidity硬过滤的有界候选；本切片不预建空ModelPort、向量索引owner、设置控件或检索fallback。
- 授权仍不包含真实用户内容、actual reset、当前Codex profile/LaunchAgent/Keychain、Obsidian、macOS-real、cutover、release或push。

### 18.2 全量E2E发现的冻结问题分母

- 第一次全量Chromium为`41/43`：DisplayCache用例中的“valid”直接持久fixture缺失新增必填`originAgentId`，同时保留`totalCount=0`且不更新物理`byteSize`，因此被生产schema正确拒绝；根因是测试fixture未随wire合同保持自洽，不是缓存读取回归。修复只更新该测试事实，不放宽schema或绕过live descriptor复核。
- Sources新增两个`datetime-local`时间筛选后实际高度为31.2px，违反既有42px最小控件合同；根因是全局表单控件owner未覆盖该合法输入类型。修复进入统一design-system selector，不在页面叠加局部补丁，也不修改布局审计阈值。
- 完成前残留扫描发现Hive在服务端明确因高扇出/总path预算省略`edge.path`时，Browser仍用两端点直线补画。该兼容分支绕过owner omission语义并制造假关系路径；本切片删除补画，只绘制owner返回的闭合共边path，并以static mutation禁止恢复。

### 18.3 根因批次、实施结果与随切片删除

- R08-A（read/search owner）：migration 0005只增加首个真实Web consumer所需的Source Agent/time查询索引、Source/Workshop FTS、Workshop forming查询与同一target最多一个active直接命令约束。v4已有重复active命令在同一migration transaction内按确定顺序保留winner、把loser写成terminal conflict；失败保持schema version 4。Sources/Workshop keyset绑定全部筛选并限制cursor尺寸；Workshop继续使用稳定snapshot。全局搜索由一个content-safe discovery ReadModel按Cognition/Source/Workshop artifact分组，返回每个projection的真实readiness，不把命中缓存当eligibility。
- R08-B（诚实读取与完整consumer）：Sources补齐Agent/kind/time/folder，Workshop呈现content-safe完整过程，Hive只消费六类final和七类accepted relation；Source span的Inspector参数沿真实Hive→Workshop→exact Source路径传递。三个页面共用闭合read-state代数，FAILED不再显示empty，UPDATING/DEGRADED可显示明确标旧rows；query error与command error分开。Garden summary分别读取获准Source、forming operation/proposal、current active Cognition和deliverable influence，不再使用grant/coverage代理。
- R08-C（命令事实与恢复）：Browser transport删除全局tail，只有同owner/resource key串行并使用15s读取/60s可能已提交命令deadline；configuration bulk/reset共享`configuration` key，grant/revoke共享`data-use` key。直接Cognition command以idempotency receipt和本地durable pointer跨unmount、网络失败、轮询超时、reload恢复；401/403/404/408/425/429等不确定结果保留恢复pointer，只有确定terminal rejection才丢弃。服务端以target-scoped唯一约束/CAS阻止第二active命令。浏览器旧`GET /api/v1/cognition-commands/:operationId`、client method与router owner整链删除，只保留通用idempotency receipt；Agent-bound MCP/bridge status仍是独立真实consumer。
- R08-D（体验、可访问性与性能）：VirtualWindow公开逻辑total/position、roving focus、Arrow/Page/Home/End与load-to-index，DOM窗口仍有界；Garden manual pause与system/explicit reduced/full motion分离并持久化，页面隐藏继续暂停。所有新增视觉button接真实导航/动作。正式Web runner通过canonical owner corpus启动隔离production Core/SQLite与真实Chromium；Node侧使用`http.request`连接127.0.0.1并发送canonical Host/Origin，避免macOS wildcard `.localhost` DNS不确定性而不绕过Host门。startup/close失败路径统一SIGTERM→有界SIGKILL，资源获取具异常原子性。
- 随切片删除归零：global operation tail、浏览器operation-status第二owner、所有4xx都当terminal的错误分类、Hive省略path后的直线补画、静态搜索输入、代理Garden数字、不可达虚拟项、motion混态、局部31.2px时间控件补丁、废弃Inspector CSS/注释与无consumer API为0。P1R-08没有创建Embedding/Reranker空接口、向量索引或设置控件。

### 18.4 验证、审核与技术债退出

| gate | 结果 | 真实分母/关键指标 |
|---|---|---|
| `pnpm test` | PASS | Connector `73/73`、Core `505/505`（81 files）、Control Center `76/76`；四package生产build先行，真实Codex CLI只用隔离CODEX_HOME |
| `pnpm typecheck` | PASS | 四package strict source/test/performance与E2E类型 |
| `pnpm test:e2e` | PASS | Chromium `43/43`；含read-state网络/401/500/schema恢复、Search projection failure、valid/malformed/future/blocked DisplayCache、command200+observation500、>20次PROCESSING/reload、Source→Workshop→exact span、双bridge、delete、a11y、1024—1920/zh-en/dawn-moon/125%/150% |
| `pnpm test:performance:p1-global:web` | PASS | 1000条canonical corpus、3 warmup+30 samples；Sources cold/hot p95 `864.61/836.86ms`，Workshop `861.87/834.01ms`，Hive `868.91/836.02ms`；Hive pan p95 `140.06ms`；long task `0ms`；最大response `36,098B`、DOM `315`；1000项keyboard+axe通过 |
| `pnpm check:p1-global-invariants` | PASS | `18/18` mutation/static；P1R-08 runner/denominator/budget/real path/production全真；Project、SCC、GET write、live legacy、inheritance、超800行与focused-dist均为0 |
| `git diff --check` + residual/process scan | PASS | only/skip、title filter、旧Browser status、global tail、read repair、第二owner、兼容branch、临时wrapper、废弃注释和残留性能Core child为0 |

第一次正式Web性能运行在Node侧直接fetch canonical wildcard hostname时以`ENOTFOUND`失败；浏览器和生产Host合同没有失败。没有重试取最好值或改预算，根修复为测试runtime把网络连接地址与HTTP Host/Origin分离，并加入failed-start child清理和static mutation。最终正式门从同一工作树完整一次通过。

全量E2E第一次的`41/43`按§18.2完整冻结后统一修复；没有逐红补等待、放宽42px、删断言或让生产schema接受失真cache。随后完整43/43通过。完成前技术债审查又删除了Hive对省略path的浏览器直线补画，修改后重新通过Control Center 76/76、strict typecheck、18/18 invariant及完整3.3分钟Web性能门。

Standards轴保持八Module、一个有状态Core/SQLite、两个无业务状态v13 bridge和owner表族；Goals轴完成Project-free Sources/Workshop/Hive/Search/Garden的真实Lumen Garden consumer、命令事实恢复、性能与可访问性。当前最高standing仅为`WEB_GLOBAL_CODE_AND_AUTOMATION_VERIFIED / WEB_VISUAL_SIGNOFF_PENDING`；没有actual reset、真实用户内容、当前Codex profile/LaunchAgent/Keychain、Obsidian、macOS-real、cutover、release或push。P1R-08产品验证闭合；下一切片严格进入P1R-09全量审计与集成闭合。

## 19. P1R-09 全量审核与集成闭合

### 19.1 冻结问题分母与根因裁决

P1R-09先对 Garden summary、TemporalValidity/权限复核、worker lifecycle、Workshop/Source span、幂等与分页、浏览器安全合同、read-model、restore与全部正式性能门完成 bounded-exhaustive 审核，再按共同根因整批修复。最终性能阻塞不是 exact-index 或 Sources read-model 各自算法错误，而是同一 SQLite MAINTENANCE lane 按 participant 交替 claim/事务/yield/settle，令两个正确 owner 产生大量小事务、cache/WAL 工作集切换和重复失败投影读取。裁决为重构原 MAINTENANCE 调度边界，不新增 runner、第二 SQLite writer、fallback、测试专用生产入口或放宽阈值。

探索中曾验证“长期 owner affinity”会令 exact owner 退化至约10—12秒且lag达75—100ms，该方案已完整回退。最终只保留具有独立根因价值的三项：participant 内有界 maintenance quantum（单次只预claim一个work，消除pass内交替抖动）、owner终态事件驱动同步其失败投影（删除每轮全 participant 轮询）、唯一writer使用有界64MiB SQLite page cache承载FTS/read-model工作集；readonly child保持原合同。10MiB重复canonical hash和逐字节段落回扫直接从原owner删除，没有以新路径遮住旧实现。

### 19.2 Owner、迁移与恢复闭合

- migration `0006`增加可重建的Garden contribution/summary及其pending/scheduled receipt、exact quote content bytes/document identity，并删除Source FTS冗余身份；迁移只排队canonical operation/cognition与未来effective/expiry，不同步构建派生Garden事实。
- `GardenSummaryReadModel`是唯一Garden summary owner，Core composition、discovery HTTP、DisplayCache descriptor、Control Center Garden和正式性能门都消费同一实例；Garden显示自己的epoch与Sources epoch。未来时效receipt只在实际promotion时推进cache epoch，不在提前排队时伪刷新。
- cross-operation proposal从DEFERRED转COMMITTED时，canonical repository以`UPDATE ... RETURNING operation_id`找回原operation并发出Workshop/Garden change receipt；不再只更新proposal而留下陈旧summary。
- restore先清空Garden派生表和summary，按canonical owner重排operation/cognition当前及未来时效receipt，并精确恢复active Source scalar。restore readiness只统计当前`pending`，未来`scheduled`不伪装成当前backlog。
- static invariant新增Garden route/read-state、owner实例、migration/restore/rebuild、scheduled display-cache promotion、正式性能标签/分母/预算和禁止重复300k corpus等mutation；当前为`19/19`。

### 19.3 性能门与测试分母

正式性能门在最终根修复后一次性完整运行，未沿用旧绿、未取多次最好值、未修改既有预算：

| gate | 结果 | 关键证据 |
|---|---|---|
| backup/restore | PASS | 2GiB backup五轮最大`6130.18ms`、restore最大`3124.92ms`；8GiB backup`25271.56ms`、restore`13560.12ms` |
| 10MiB Source import | PASS | cold p95`109.61ms`/lag`49.48ms`；hot p95`74.43ms`/lag`51.18ms`，满足75ms import lag门 |
| exact owner | PASS | 300k五轮p95/max`6059.84ms`、lag`27.62ms` |
| Sources read-model owner | PASS | 300k五轮p95/max`35064.94ms`、lag`49.51ms` |
| exact + Sources生产联动 | PASS | p95/max`46735.06ms`、lag`46.63ms`，满足原60s/50ms联动门 |
| 32并发 exact quote | PASS | p95`80.36ms`、max`98.34ms`、lag`22.51ms` |
| cascade preview | PASS | 50k高扇出p95`126.55ms`、max`126.99ms`、lag`67.63ms` |
| Context / projection / Hive | PASS | Context正常p95`7.58ms`、硬超时`1500.76ms`；projection claim p95`4.06ms`；Hive cold p95`4474.72ms`、pan p95`13.74ms` |
| Web Chromium | PASS | 3/3；Garden/Sources/Workshop/Hive cold p95均`<868ms`、hot p95均`<829ms`，pan p95`133.98ms`，long task`0ms`，1000项keyboard+axe通过 |

`p1-global-source`现在分别证明exact-index owner、Sources read-model owner及二者生产联动；`p1-global-projection`只证明250k mixed/10k claim与四空间，不再重复构建同一300k Sources corpus或把联合时间套到单owner阈值。10k cascade confirm仍以30次真实HTTP样本和最终330k withdrawn状态证明原子提交，观测p95`1341.12ms`、lag`968.88ms`；G2只把preview→durable snapshot定义为响应/资源硬门，confirm latency明确为report-only。不能以异步第二状态机、child writer或提前返回掩盖同一SQLite事务的原子确认成本，因此本次不虚构新门，也不把该观测宣称为体验签收。

### 19.4 最终全量验证与退出审核

| gate | 最终结果 |
|---|---|
| `pnpm test` | PASS：Connector `73/73`、Core `512/512`（81 files）、Control Center `76/76`；生产build先行 |
| `pnpm typecheck` | PASS：四package及test/performance/E2E strict config |
| `pnpm check:p1-global-invariants` | PASS：`19/19`；Project/SCC/GET write/live legacy/inheritance/超800行/focused-dist均为0 |
| `pnpm test:e2e` | PASS：Chromium `43/43`，同一完整运行、无retry/skip/运行中改断言 |
| `git diff --check`与最终残留扫描 | PASS：无新增only/skip、TODO/FIXME/HACK/XXX/deprecated；无`ProjectWorkspace`、live `LEGACY_UNSCOPED`、`synchronizeForRead`、`app_projection_changes`、第二Garden owner或隐藏阈值变更 |

最终技术债/孤岛/旧路径/测试假绿复审确认：被替代生产路径、第二owner、兼容分支、临时wrapper、重复业务事实、废弃注释、无consumer公共API和测试专用生产路径为0；64MiB writer cache、maintenance quantum和事件驱动失败投影均直接对应已复现根因，不是探索残留。P1R-00—09至此完成产品代码实现与重构，但不越权扩大为真实环境生效或发布完成。

当前最高 standing：

```text
GLOBAL_COGNITION_SPACE_IMPLEMENTED
ISOLATED_PRODUCTION_COMPOSITION_VERIFIED
MACOS_REAL_NOT_RUN_REQUIRES_SEPARATE_AUTH
REAL_EXTERNAL_MODEL_AND_CURRENT_AGENT_NOT_RUN_REQUIRES_SEPARATE_AUTH
WEB_VISUAL_SIGNOFF_PENDING
CUTOVER_NOT_STARTED
RELEASE_NOT_STARTED
PUSH_NOT_STARTED
```

## 20. 2026-08-12 桌面系统审计报告接力修复

### 20.1 固结分母与裁决

本轮先完整读取桌面 `SYSTEM_AUDIT_REPORT_sapilume_20260812_160936.md`、蓝图入口/当前架构/CONTEXT/G1/G2及本执行记录，再冻结全部问题后统一实施。分母为 ISSUE-001—003 与 DEBT-001—005：Context prepare后撤权/代际变化缺动态零写证据、Cognition UI可能无限观察、§6状态陈旧、Context invariant可被四类假实现骗绿、10k cascade confirm仅观测、`root.ts`/Garden/Source Inspector结构复杂、覆盖率缺少可执行基线。没有把一次性能红灯拆成末端等待、放宽阈值或异步成功；裁决分别为 canonical owner补证、UI状态机修复、职责重构、SQLite owner事务/查询重构和真实数值门。

### 20.2 根因批次与代码清理

- Context动态门补齐 `prepare → revoke/delete-generation → commit` 的真实并发链，断言终态拒绝且 Context pack、delivery、run commit均零写；static invariant加入四个变异体，分别杀死跳过最终授权、跳过代际复核、接受迟到commit和把测试改成静态假绿的实现。
- Cognition与Source删除共用单一durable-operation观察owner：60秒有界窗口、页面隐藏即暂停、窗口结束保留canonical durable pointer并给出手动复查；原Cognition专用观察实现已删除，不把观察失败改写成命令失败，也不恢复Browser operation-status第二owner。
- `root.ts`的在线backup/restore职责移到单一 `online-backup-restore.ts`，前者由782行降为521行；Garden coordinator/sections/model及Source Inspector coordinator/view/model按职责拆分，旧内联实现同批删除，没有兼容wrapper、第二状态或废弃注释。
- 覆盖率使用锁定的 `@vitest/coverage-v8@3.2.7`，三个可执行package各自有数值阈值；根入口先build再统一运行，避免未构建dist或只报告不判定。
- migration `0007`删除会对同一 `cg_owner_state` 做逐head写放大的三条row trigger，把active-head计数收回Cognition owner事务；`current_statement_utf8_bytes`只作为canonical current head的同事务派生标量，用于32MiB fail-fast，缺失即fail closed；Hive/Garden对一次cascade各接收一个`COGNITION_OPERATION` receipt，再由canonical `created_by_operation_id`展开，不生成10k投影receipt。
- cascade preview的候选扫描改成4,096项稳定revision keyset页，页间yield且跨页watermark漂移fail closed；50,001项与32MiB都在完整receipt物化前拒绝。confirm仍是一个同步原子事务，但删除了同一10k evidence join的前置COUNT，并在无relation命中时跳过第二次relation/candidate扫描；没有child writer、第二状态机、提前成功或阈值放宽。

探索中曾尝试让confirm复用durable preview items；真实门显示p95约1322ms、lag约803ms且削弱fresh owner recheck，故该路径连同参数、测试import和诊断profiling全部撤回。正式运行还记录了两类非绿事实：一次使用未重建dist导致HTTP 500，一次长时间宿主休眠导致20分钟测试超时；两者均未计作通过，也未残留生产补丁。

### 20.3 当前已成立证据

| gate | 结果 | 关键事实 |
|---|---|---|
| Context focused + invariant | PASS | 动态撤权/代际变化零写链通过；`19/19` mutation/static，包含四类Context假实现与cascade report-only/阈值放宽变异 |
| Core cascade owner/application | PASS | 相关16个测试；keyset跨页、operation receipt展开、1,001项原子撤回、statement-size缺失fail closed |
| Control Center focused | PASS | `17 files / 83 tests`；共享60秒有界观察、Garden/Source Inspector拆分与既有交互回归；恢复Source无界`setInterval`的变异会使global invariant转红 |
| cascade正式生产HTTP门 | PASS | preview p95`287.40ms`、p99/max`299.87ms`、lag`62.26ms`；10k confirm p95`1249.00ms`、p99/max`1291.12ms`、lag`700.45ms`、RSS Δ`4,456,448B`、response`25,057B` |
| 结构分母 | PASS | `root.ts`521行；backup/restore owner260行；Garden 98/100行；Source Inspector 355/146行；活动生产文件>800为0 |

### 20.4 全量门与最终审计进展

| gate | 结果 | 证据 |
|---|---|---|
| `pnpm build` / `pnpm typecheck` | PASS | 四package、test/performance/E2E strict config均通过；Control Center production build 281 modules |
| `pnpm test` | PASS | Connector `73/73`、Core `516/516`（81 files）、Control Center `83/83`（17 files）；无retry补绿 |
| `pnpm test:coverage` | PASS | Connector statements/branches/functions/lines `73.42/76.49/86.44/73.42%`；Core `75.98/76.95/80.18/75.98%`；Control Center `26.42/83.36/59.82/26.42%`，均由数值阈值直接把关 |
| `pnpm check:p1-global-invariants` | PASS | `19/19` mutation/static；Project=0、production SCC=0、GET write=0、live legacy=0、超800行生产文件=0、focused dist dependency=0 |
| `pnpm test:e2e` | PASS | Chromium `43/43`，4.1分钟；真实v13双bridge、Source两种删除、权限/缓存/备份恢复/a11y/layout均在同一运行通过 |
| external/static audit | PASS | ESLint与`npm audit`零finding；secret/dangerous HTML/eval/shell、废弃标记、only/非平台skip、无界前端轮询、兼容/第二owner/临时wrapper残留均已复核 |

Source正式门在原384项FTS同步事务量子上连续两次诚实判红：10MiB与300k耗时/RSS均有大幅余量，但exact owner lag p99分别为`101.38ms`和`94.11ms`，超过冻结的`50ms`。没有继续抽样挑绿或放宽阈值；根因裁决为canonical exact-index owner在CPU竞争下单事务量子过大。将同一owner的小文档量子缩为`128 receipts / 192KiB`，余量由后续同owner quantum继续排空；测试明确断言首轮`128 done / 32 pending`再收敛到`160 done`，没有batch truth、第二writer或异步成功。

修复后正式`source` case在宿主Renderer仍约52.9% CPU、WindowServer约49.9% CPU的环境下一次完整通过：10MiB cold/hot p95`98.26/75.85ms`、lag`60.23/49.71ms`；300k exact owner五轮p95`12.36s`、RSS`276,529,152B`、lag`42.93ms`；Sources projection五轮p95`35.88s`、RSS`292,012,032B`、lag`49.25ms`；联合收敛`49.10s`/lag`46.89ms`；32并发exact quote p95/p99/max`78.83/90.59/95.45ms`、lag`24.28ms`。所有冻结门保持原值。

同一最终代码上的cascade正式复验完整通过：50k高扇出preview p50/p95/p99/max为`102.95/286.95/287.53/287.53ms`、lag`69.73ms`、response`25,056B`；10k同步原子confirm p50/p95/p99/max为`970.83/1044.58/1058.14/1058.14ms`、RSS Δ`3,211,264B`、lag`628.62ms`、response`25,057B`。confirm继续是G2明确的report-only观察值，没有通过第二writer、第二状态机或提前成功伪造低延迟。

最终冻结工作树又完整运行`pnpm test:coverage && pnpm check:p1-global-invariants`、`pnpm test`和`pnpm test:e2e`：全部以退出码0结束，E2E为同一运行`43/43`、4.1分钟，无retry/skip。最终全量审计覆盖532个非生成文件；ESLint与依赖审计0 finding，未安装的可选扫描器明确记为未执行。桌面`SYSTEM_AUDIT_REPORT_sapilume_20260812_233223.md`通过`grade_audit.py ... full-audit`的`22/22`门（`gate_passed: true`），本轮ISSUE-001—003与DEBT-001—005全部关闭，未留下第二owner、兼容分支、临时wrapper、废弃代码/注释或测试补丁栈。

本轮完成的是产品代码、隔离生产组成、自动化证据与本地审计闭合。授权边界未变化：actual reset、macOS-real、真实用户内容/当前Codex环境、外部模型与当前Agent、用户视觉签收、cutover、release和push均未执行，也不因本轮本地提交而被暗示为完成。

## 21. 2026-08-13 SAPBK02 大恢复发布响应性根修复

### 21.1 首个红灯、完整分母与根因

在进入 P2 前重新运行 P1 全门时，`p1-global-backup-large` 的首个正式 2GiB restore 诚实判红：`PUBLISH` progress frame interval 为 `512.989917ms`，超过既有硬门 `≤500ms`。没有提高阈值、缩小 2/8GiB workload、挑选重跑结果或修改测试；先完成其余 P1 性能分母，确认 Source、Context、projection、Hive 与 Chromium 没有共同退化，再只对 backup/restore 原责任链做 CPU profile。

profile 证明 foreign-key/restore validation 只占毫秒级；真正阻塞来自 `adoptStagedDatabase` 在主事件循环同步删除 2/8GiB `.pre-restore` SQLite file set。采样中 `rmSync` 累计约 `1428.86ms`，其中 adoption 删除链约 `307.18ms`，足以造成偶发 PUBLISH 心跳断档。裁决为修复现有 composition owner，而不是增加 worker、第二 restore 状态机、fallback、兼容 wrapper 或测试特例。

### 21.2 原 owner 修复与语义保持

`backup-restore.ts` 继续唯一拥有 staging adoption。数据库 file-set path 归一为一个 helper；启动期/异常扫尾保留同步清理，在线 adoption 中可能删除大文件的三个位置改为 awaited filesystem async remove：切换前清理旧 `.pre-restore`、验证成功后回收 rollback copy、失败回滚前移除未通过验证的 adopted DB。原 rename 顺序、directory fsync、adopted DB validation、错误聚合与 rollback 语义逐项保持；没有 schema、SAPBK02 format、HTTP contract、progress threshold 或 durable owner 变化。诊断 profile 与临时语料均位于独立 `/tmp` 目录并已精确清理。

### 21.3 修复后同一工作树完整验证

先运行四个 backup/restore responsibility test，`14/14` 通过；随后正式 `p1-global-backup-large` 在原阈值下一次完整通过。最终没有沿用修复前绿灯，而是在同一修复工作树重新运行完整 P1 聚合：

| gate | 结果 | 关键证据 |
|---|---|---|
| build / strict typecheck | PASS | 四 package 完整构建与 source/test/performance/E2E 类型检查 |
| unit/integration | PASS | Connector `73/73`、Core `516/516`、Control Center `83/83`，合计 `672/672` |
| coverage | PASS | Connector `73.42/76.49/86.44/73.42%`；Core `75.99/76.95/80.20/75.99%`；Control Center 数值门通过 |
| global invariant | PASS | `19/19`；Project/SCC/GET write/live legacy/inheritance/超800行/focused-dist 均为 0 |
| Chromium E2E | PASS | `43/43`，4.1 分钟，同一次运行、无 retry/skip |
| SAPBK02 large | PASS | 2GiB backup 五轮 p95/p99 `4326.87ms`，restore p95/p99 `3115.28ms`；8GiB backup `19451.44ms`、restore `11742.16ms`；原 progress `≤500ms` 硬门通过 |
| Source / cascade | PASS | exact owner p95 `6481.56ms`；Sources projection p95 `23612.77ms`；32并发 p95/p99 `83.17/93.81ms`；cascade preview p95 `292.52ms`、10k confirm report-only p95 `1040.28ms` |
| Context / projection / Hive | PASS | Context p95 `7.73ms`、timeout `1502.44ms`；projection claim p95 `4.27ms`；Hive cold p95 `4714.24ms`、pan p95 `16.28ms` |
| Web Chromium performance | PASS | `3/3`；四页面 cold p95 `≤862.61ms`、hot p95 `≤832.87ms`；Hive pan p95 `141.97ms`；long task `0ms`；1000项 keyboard+axe 通过 |

### 21.4 P2 契约影响裁决

修复后逐项复核 P2 详细设计 §14.4—14.7、§15.3、§16.1 与实施计划 P2-06C—F。P2 要求 SAPBK02 保持同机强恢复和现有格式、每份 migration 延续 owner inventory/forward restore，并保留全部 P1 backup/performance 门；portable archive、empty-install restore 与 upgrade 则各自使用独立 staging/activation/lifecycle 合同。本修复只改变现有 SAPBK02 adoption owner 内部的大文件删除调度，不改变上述任何 schema、wire、format、cut、publication atomicity、rollback 或平台职责，因此 **P2 设计与实施计划无需重写**。后续 Windows/portable/upgrade 实现仍必须复用既有 composition owner 语义，并在真实平台门中证明异步删除、ACL 与可恢复原子切换；不得恢复同步大文件删除或复制第二套 SAPBK02 owner。

授权边界不因本修复变化：未运行 macOS-real、Windows-real、真实用户内容/当前 Agent 或外部模型、actual reset、portable restore、cutover、release 或 push。

## 22. 2026-08-13 文档层 standing 同步

本次只把已经成立的 P1 代码、测试、审核和授权事实同步到产品与蓝图文档，不修改产品代码、schema、测试、依赖或运行配置，也不重跑已在 §21.3 同一行为代码树上完成的全量产品门。产品仓库在 `865eaf9df6009296386b8b96d4d4b5f8a30b0325` 之后的提交均为文档变更；蓝图在本次产品文档提交后记录精确当前 HEAD，避免产品文档自引用自身尚未产生的提交 SHA。

用户最新指令优先于先前一般实施授权：P2-00A/B/C 的证据和 v3 权威切换仍然有效，但 P2 产品实现当前暂停；没有新的明确恢复指令，不得从 P2-01A 开始代码、schema、测试或安装路径修改。该暂停不把 P1 重新标成未完成，也不改变真实内容、真实平台、视觉签收、actual reset、cutover、release 和 push 的独立授权/证据门。
