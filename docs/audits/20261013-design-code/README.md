# 蓝图与代码实现对齐审查（2026-10-13）

## 冻结输入与范围

产品 `dd0827e6bf9e5b03a1f54c06fd39807a2a872300`；蓝图 `a8b57c788614ee92c318d35a62e89e90686c1b67`。本轮在修改实现前冻结以下清单。该审查覆盖八个模块、九个页面、六种原生 Agent、P1—P6 有效设计及关联生命周期边界，采用设计矩阵、生产调用链、状态/权限/失败路径与测试交叉核查。产品输入共 2352 个跟踪文件，2192 个代码/SQL/脚本文件，其中 778 个文件名含 test/spec；这些是范围清点，不代表逐行或逐分支均已验证。

[基础能力审查](foundation.md)、[认知与能力审查](cognition.md)、[页面和 Agent 审查](surfaces.md)保存原始定位、复现、修复方案及覆盖限制；[HTTP 路由快照](http-routes.md)保存接口到 owner 的定位。它们是指定输入的审查快照，不是新的设计或状态权威。下表为统一修复清单；后续验证发现的问题追加记录，不隐藏失败。

## 问题与修复清单

| ID | 已确认问题 | 修复 owner / 验收重点 | 状态 |
| --- | --- | --- | --- |
| FND-01 | 目录预览跟随目录替换后的符号链接，统计越过选定根 | 原 native DirectoryScanAnchor；root/child 身份漂移、取消和关闭 | 已修复；本地验证闭合（见末节） |
| FND-02 | 目录预览先完整 readdir 再限量，内存/枚举不受预算约束 | 同一预览改为有界 native 分页，预算前置 | 已修复；本地验证闭合（见末节） |
| FND-03 | portable 口令拒绝非 NFC 等价输入，与规范 NFC 后 UTF-8 不符 | 共享口令边界/KDF；等价输入互通、不改已有 NFC 字节 | 已修复；本地验证闭合（见末节） |
| FND-04 | portable writer/恢复预览仍报告 Connector 15，与现役 16 不符 | 当前生成采用现役常量，历史 14/15 归档兼容独立保留 | 已修复；本地验证闭合（见末节） |
| COG-01 | 生成 TASK_METHOD 缺三节点和条件 DAG，执行/调度/评价仍假定纯顺序计算 | 原 EV/Action/Context/CG/SE 全链；真实节点、分支、实验隔离、预算和恢复 | 已修复；本地验证闭合（见末节） |
| COG-02 | 用户无法纠正已接受 episode 的问题归属 | CG 关联修订、exact USER 命令、Workshop 入口；保留原执行/来源身份 | 已修复；本地验证闭合（见末节） |
| SURF-01 | 蓝图 observations 接口与实际 exact continuation 接口不符 | 蓝图纠正接口及双 revision 合同，不增加别名 | 已修复；本地验证闭合（见末节） |
| SURF-02 | L3 部分成功/响应丢失后重试重复创建问题或丢失学习请求身份 | 原组件完整命令快照，复用已创建问题，恢复原回执 | 已修复；本地验证闭合（见末节） |
| SURF-03 | Workshop 学习窗口变化后复用原请求 ID 与新内容，持续冲突 | 冻结完整请求；先恢复未知结果再接受新意图 | 已修复；本地验证闭合（见末节） |
| SURF-04 | 观察重试会被改成 outcome；outcome 重试重建 revision 导致冲突 | 冻结命令种类、目标、内容、revision；禁止重新解释用户文本 | 已修复；本地验证闭合（见末节） |
| SURF-05 | 产品改动续接/能力激活重试采用新 ID 配旧 revision，无法回执重放 | 原组件 exact 重放或 canonical readback；包括学习方法 rollback | 已修复；本地验证闭合（见末节） |
| SURF-06 | 自主设置未知提交或并发改动后不刷新 owner，继续用旧 revision | 读取当前设置并让用户审阅草稿，再显式保存；不自动追加授权 | 已修复；本地验证闭合（见末节） |

FND-04 在修复时进一步沿预览合同追踪发现并追加；原冻结 11 项保留，不覆盖原始审查结果。

## 修复与验证纪律

先完成同根修复及针对性回归，再对稳定候选运行完整本地门。不得通过删除设计要求、降低阈值、跳过失败测试、修改历史迁移/回执或增加兼容旁路消除差异。新 schema 仅前向迁移。旧路径与固定编号假设的删除证据随结果记录。

基线只执行了锁定工具链 build，以及独立静态 global invariants/source-quality 检查，均通过；不等于根 test、coverage、E2E、性能或完整本地门已运行。目录竞态在隔离临时树已复现。所有模型测试用合成输入/模拟服务，当前真实 profile、模型费用、平台实测不在本轮修复执行范围内。

## 独立未闭合边界

当前候选 Windows/远端 CI、真实模型增益、14 天/100 任务、12 活跃能力容量、用户视觉签收、cutover/release 仍需各自证据。已知 Cline 锁文件的依赖风险继续由原依赖报告记录。本轮不会把这些未知写成 PASS，也不会用文档改名代替实现。

## 修复阶段验证记录（完整候选验收前）

这些是修复工作树的针对性验证，不合并为某个提交的完整 PASS。最终候选以之后的完整门禁回执为准。

- FND-01—03：77 PASS、1 项既有 Windows 条件跳过；目录预览单独再验 12/12。真实符号链接替换复现修复后被拒绝，分页计数有界，NFC 等价口令互通。
- schema/portable：40 文件 153/153 PASS；首次发现迁移 metadata/外键 marker 不完整，修复后重跑，保留早期失败。分类检查 214 对象、307 索引/触发器；分类测试 8/8 PASS。当前 Connector 归档语义 19/19 PASS。
- Action step owner：12/12 PASS，覆盖任意输出/观察节点及 exact TRAIN/EVALUATE 许可；旧 nested 两个无消费者方法已删除。
- COG-02 初轮 HTTP 因外键关闭 marker 缺失失败，修复后又因夹具加载旧 dist 返回 404；重新构建后 4/4，再加入反馈关联 epoch 回归后 5/5。复核发现主动复盘仍绑定旧 AC problem，已继续修复对应消费者；新的复盘回归需随最新构建运行。
- UI 精确命令恢复：针对性 27/27，关联组件与父组件 9/9；之后全量 Control Center 102 文件 634/634 PASS。模型服务均为合成模拟，不作真实用户或模型效果证明。
- 首轮统一 build 的 Core 成功，UI 因当前恢复目标夹具仍写 Connector 15 而 typecheck 失败；该夹具已更新现役 16，定向 UI 3/3 PASS。后续须重新执行完整 build，不能把此轮记成 PASS。
- COG-01 集成不断言“schema 接受即实现”：新增真实 owner 测试发现并修正了固定 node presentation、纯计算不必要模型快照、嵌套预算、TRAIN 物理许可和多个 Context 节点请求身份冲突；检查所有 continuation cuts 的资格。完整评价与升级资格回归仍需收齐结果。

归属修复的补充消费者边界：反馈按 association command 绑定，防止改回原问题时旧成功复活；删除反馈按 episode 当前 owner 更新；读取投影立即验证纠正证据；主动复盘机会冻结 exact correction ref，不迁移旧问题答案，不重新分配 episode 干预预算。这些均属于 COG-02 同根修复，不另建业务 owner。

后续聚焦结算：稳定 Core 构建上归属/复盘 14/14 PASS；旧协议/快照升级检查 2/2，随后 activation/lifecycle 整文件 15/15。L3 先前 activation-null 轮与 Core 重建重叠，输入不稳定，原因未被独立指纹对比证明；冻结产物后完整 comparison 4/4 PASS，含六个训练叶、24 个独立比较、激活、使用和 rollback。保留原异常，不把重跑通过写成已定位并修复产品根因。源码质量完整入口 PASS（规则测试 12 PASS、1 既有条件跳过），UI typecheck PASS。

COG-01 最后补齐同一执行的多个观察：0061 去除 observation 表的 execution 全局唯一约束，只约束同一执行最多一个 OPEN 请求；保存连续 cut 的 parent ID 与摘要链；删除旧 ANSWERED 请求不覆盖新 OPEN 的问题等待状态。最终增加的定向回归为 generic 3/3、原 continuation 3/3、迁移 2/2。恢复分类当前为 214 对象、308 索引/触发器，前述 307 是新增 partial index 前的原始检查结果。实现及测试细目见 [COG-01 修复记录](cognition-repair.md)。

完整 build R2 发现 FND-04 常量引用带入 Node crypto，浏览器打包失败；版本值迁至单一 browser-safe contracts/version owner，原 Node 契约和浏览器预览共同引用，standing 直接检查该 owner。R3 完整 build PASS，包含 browser bundle 七项预算测试；恢复分类/standing 单元共 45/45 PASS。该修复不放宽浏览器依赖或包体预算，不在两处复制版本数字。

## 固定候选与完整门禁

此候选提交保存已完成的修复与针对性检查；完整 `check:p2-06-local` 的 17 个阶段另行执行和记录。完成前不把候选称为完整验收 PASS。

固定候选前置 standing 检查发现三项文档投影遗漏：P6 执行记录顶部文本/JSON 仍为0060，以及蓝图 portable BLOCK_IF_NONEMPTY 列表未登记新关联表。按现役分类与0062补齐，不改检查器判据；此轮保持为原始RED，不代表产品门已运行。

### 完整本地 R1：失败清单与后续修复

精确产品候选 `f69cb9e524cdfb858d770736e38964c17828ea78`（行为提交 `1073ccfe5509e7cdf99eb47c9b4626d6547bf772`），蓝图输入 `80a90a779d7d730e4bf0fa134ccd9a5b0ded00a9`。在锁定 Node 24.19.0 / pnpm 10.30.3、macOS ARM64 上，完整入口全部 17 阶段执行结束：**8 PASS / 9 RED / 0 BLOCKED**。失败期间保持候选不变，收齐全部结果后才开始下列修复。

| 追加 ID | 根因与出现位置 | 修复与验证要求 |
| --- | --- | --- |
| R1-01 | 7 个测试文件中 8 个断言/夹具仍把当前 schema 当作 60；重复导致 root test、coverage、portable、restore、package、global invariants 失败 | 只更新当前输出为 62，历史 7/50/59 输入、60 触发器及迁移语义保持；不放宽生产包一致性检查 |
| R1-02 | portable semantic 测试计划 helper 未标注类型，Connector 16 被推断为 number，产生两条 typecheck 诊断 | helper 使用现役 PortableArchiveWritePlan 类型，不放宽生产字面量合同 |
| R1-03 | 两个能力学习测试仍硬编码 CAPABILITY_BUILD_V4 | 引用现役提示词版本常量，保留生成与调用行为断言 |
| R1-04 | Action.compute 的重复后置预算检查在 claim 有效性检查前运行；取消清除 claim 后，保守预算统计遮蔽 ACTION_CLAIM_STALE | 删除重复检查，沿 executeMethod 先验证 claim 再结算预算的唯一路径；取消测试原断言不变，嵌套预算验证 owner 自动失败且无输出 |
| R1-05 | 折叠的归属纠正 details 仍永久挂载内部表单；布局检查发现确认按钮被祖先裁切 | 仅展开时挂载内部表单，状态/重试快照由原组件保留；验证折叠、展开、关闭重开，以及真实 Chrome 200%/400% |

root Core 测试和 coverage Core 均为 9 failed / 461 passed / 27 skipped 文件，11 failed / 3426 passed / 381 skipped 用例。coverage 总入口因 Core 失败提前返回，下游 UI coverage 和关键覆盖率汇总未执行，不能据此称覆盖率门通过。E2E 为 128 passed / 1 failed / 9 skipped；失败为 `p6-capability-learning.spec.ts` 的归属纠正布局。性能完整 16 子门为 14 PASS / 2 RED / 0 未执行：`p1-global:web` 与 `p6-capability` 两个入口均包含同一 `p6-capability.spec.ts`，均在真实 Chrome 400% 检出该布局问题，不是两个独立根因。以上跳过均为既有测试条件，未新增跳过。

通过阶段为工具链、离线锁定安装、源码质量、build、P2 lifecycle、diagnostics、standing、platform reliability。诊断与可靠性故障注入保留预期失败及源码还原哈希；它们不属于产品测试失败。R1 原始失败回执保留，后续修复结果不能覆盖本轮 RED。

R1 后修复工作树验证：基础 source-only 6 文件 88 PASS / 10 既有平台 SKIP；统一构建后包候选/判断标准恢复 14/14，能力生成/取消/嵌套执行 30/30；UI 9/9。完整 build 与全仓 typecheck PASS。新增真实 E2E 检查在初次 build 后写入，首轮虽 3/3 功能断言通过，execution reporter 因构建身份不匹配拒绝，按失败保留；重新完整 build 后 E2E 3/3、回执正常，包含归属面板关闭/展开/再关闭的原布局检查。P6 性能入口 Core 与浏览器均 PASS，真实 Chrome 200%/400% 通过，30 次千条 corpus 页面采样无长任务。以上为工作树定向验证，下一固定候选仍须完整 17 阶段验收。

### 完整本地 R2：验证绑定漂移

产品 `b3da4875f3623a422f2edf7ccf6dd9f1f1162cc4`、蓝图 `80bb2e21149ede5be58612beea8298231e852850` 完整 17 阶段为 **15 PASS / 2 RED / 0 BLOCKED**。Core root 与 coverage 都是 3437 PASS / 381 既有条件 SKIP；UI root 与 coverage 均 634/634；E2E 129 PASS / 9 既有条件 SKIP；性能 16/16 子门全部 PASS，两个入口的 P6 真 Chrome 200%/400% 均通过。R1 的产品行为与夹具失败已消除。

剩余两个验证绑定问题是在 R1 被前序失败挡住的后续检查中发现，不能把它们隐去或称 R2 全绿：

| 追加 ID | 根因 | 修复要求 |
| --- | --- | --- |
| R2-01 | package-candidate-attestation 测试改为当前 schema 后，零直接覆盖入口的 reviewed executable evidence 摘要仍绑定旧测试；同摘要漂移也导致执行模块被判 stale | 重新核查真实 MIGRATE/ATTEST 行为断言后更新唯一覆盖率登记摘要，保持原文件/测试/平台分母，重跑覆盖率门 |
| R2-02 | 目录预览已换用 bounded native pagination，取消故障注入仍匹配旧 `for (const dirent of dirents)` 前的源码片段，preflight 拒绝运行 | 在新的枚举取消边界重新绑定同一行为注入，确认去掉检查会被原取消断言检出，不删 mutation、不换成无关失败 |

R2 原始日志与回执保存于蓝图同目录 `full-local-r2.json`、`full-local-r2.log.gz`。全局 adverse 行为集本轮 146 文件 PASS，但 mutation preflight 失败，因此其总门仍 RED；覆盖率的 Core/UI 用例与规则自检通过，但最终 evidence 校验失败，因此其总门仍 RED。

R2 后修复仅涉及 `critical-coverage-owners.v1.json` 的现役测试摘要，以及原取消 mutation 的 search/replacement 位置；产品源码、schema、依赖和业务测试断言均未改变。最终维护验证按该影响范围，在新的固定提交上重跑完整 coverage 与 global invariants（包含全部 adverse 行为/变异），并检查 standing、源码质量与差异。R2 的性能/E2E等回执仍绑定 R2，不拼接为新提交的 17/17 汇总。

### 最终受影响门检查：补齐专项定位与执行回执

验证登记提交 `06f2ac202c6f9538e5f0200ab84acb26c813ed35` 上，coverage 的测试摘要错误已消除，Core/UI 覆盖率测试通过，但最终 checker 拒绝复用上一候选的 Playwright 回执；因此此轮 coverage 总入口仍 RED，须补当前候选完整 E2E。global invariants 完成通用 579 项变异（576 个行为 KILLED、3 个覆盖率策略按预期拒绝）及 P6 runtime 3 个行为变异，随后在 P6 validation 专项 preflight 发现新增 `select_context` TASK 分支令旧 M05 搜索片段不唯一。本轮 quality、standing PASS。

追加 R3-01：`P6_M05_EXPERIMENT_PUBLISHES_PRODUCTION_RESULT` 必须绑定 emit_result 的生产发布判断，不能泛匹配任意 TASK 分支。已一次性复核 7 个 P6 专项共 17 个目标：仅此 1 个不唯一，其余 16 个唯一匹配，测试名称和原行为断言均仍有效。修复只扩展相邻源码定位，不改变注入效果、生产代码、断言或分母。此轮日志保留于蓝图 `validation-06f2ac20.json` 与关联压缩日志。


固定候选 `28033e27cde0d6f7367c2906b9c9ea93d3208582` 的最终关联检查：完整 E2E 129 PASS / 9 既有条件 SKIP；完整 coverage Core 3437 PASS / 381 既有条件 SKIP、UI 634/634、关键覆盖率 30 个替代执行 owner PASS；P6 七组全部 17 个变异 KILLED、目标全部还原；quality、standing PASS。通用 579 个变异的成功回执仍绑定 `06f2ac20`，不拼接成新 SHA 的全门 PASS。原始记录见蓝图 `validation-28033e27.json`。

追加 R3-02：末尾静态 global invariants 检出 `agent-connector-version` 新 leaf 缺 Vitest source alias，聚焦测试会解析到 dist。全量检查 workspace exports/alias 后补齐唯一缺失项，并删除指向已退役 `connector-contract.ts` 的悬空旧 alias；生产源码/版本值不变，不放宽不变量。该维护修复只影响测试解析，需静态不变量及自检、归档合同和 UI 聚焦回归；前述 E2E/coverage 回执保留在原候选，不因别名修复改写其 SHA。


## 最终结算（2026-10-14）

本轮确认的 12 项设计/代码差异以及后续 R1-01—05、R2-01—02、R3-01—02 共 9 项根因组均已修复，没有遗留待修复项。R3-02 在固定产品 `424f13a4a7a9219765b6c0ca37250b20c788c525` / 蓝图 `38717bf` 上通过静态 global invariants、自检 28/28、归档合同 27/27、界面 23/23、源码质量和 standing；原始日志见 `validation-424f13a4.json`。全量 workspace subpath exports/alias 核对无缺失或悬空目标。

验收证据按各自候选保留：产品行为修复候选 `b3da4875` 完整 17 阶段 15 PASS / 2 RED、性能 16/16；两个 RED 的验证绑定修复后，`06f2ac20` 的通用 579 项变异通过；`28033e27` 的完整 E2E、coverage、全部 P6 17 项变异通过；最后仅测试 source alias 修复由 `424f13a4` 的关联检查闭合。`b3da4875` 之后没有生产源码/schema/依赖/行为断言改动。以上是有明确差异范围的维护验收链，不宣称某个新 SHA 曾一次执行完整 17/17，也不覆盖当前候选独立原生平台或真实模型/用户证据。

最终归档提交仅更新本报告、P6 执行记录和蓝图事实/校验清单，不再改源码。所有原始失败保留，不修改历史回执。详细设计与实际代码已经按本报告确认范围对齐；审查不能证明不存在任何未发现缺陷。独立未闭合边界继续保持原状态。两个仓库均只做本地提交，不 push。
