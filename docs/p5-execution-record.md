# Sapilume P5 执行记录

> 当前执行投影：`P5_07_IMPLEMENTED / P5_08_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0050 / CONNECTOR_V15`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v8","currentSlice":"P5_07_IMPLEMENTED","nextSlice":"P5_08_NOT_STARTED","migrationRange":"0001-0050","connectorContract":"CONNECTOR_V15","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED","07":"IMPLEMENTED","08":"NOT_STARTED","09":"NOT_STARTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

> 本文件记录 P5 产品施工的实际进度与本地证据。设计真值为桌面蓝图中的 P5 详细设计，执行顺序为 P5 实施计划；蓝图 manifest 是跨仓 standing owner。本文件不把计划、文件存在、局部测试或用户对 P4-09 的入口裁决写成 P5 功能完成证据。

## 1. P5-00 起点与授权边界

| 对象 | 冻结事实 |
| --- | --- |
| 用户目标 | 先完整读取当前架构与 P1—P5 设计/施工，再按 P5-00→09 顺序实施；代码须最简、模块化、无废弃/孤岛/绕过，测试不得假绿，必须验证完整链路 |
| P4-09 入口 | 用户于 2026-09-20 明确确认 P4-09 已通过并要求直接施工；入口记为 `SUPERSEDED_BY_USER`，不改写历史固定候选 Windows x64 0/4 正式回执，不伪造 `CLOSED_EXACT_SHA` |
| 产品起点 | commit `c5482d91d5bddb04161b3d904a3b34fe4f388005`；tree `0098930651128ae7f9f17eb83f7037607d32b104`；`main`；工作树干净 |
| 蓝图施工输入 | P5-00 基线提交 `cf37200582eef83aa1c10c523e882f45ffc4a4e6`；tree `5b03ce0d31800425123edb668950e2314cf9bea1` |
| P4 历史候选 | 产品 commit `674d7233b322d14f088d6a8ca0af980010d66dd3`；tree `11676089121045213e8798b4944a7edb13322e56`；仅作 P5 入口历史证据 |
| P5 provider 基线 | Tavily 官方合同规范化快照 SHA-256 `9ae9d7d9cf6ce7234e1aa8c0501dbda893f73f208f64b693e66ff3477eba3bb3`；P5-01 不消费 provider |
| 已授权 | 普通本地产品实现、migration、合成数据、公开文档只读核验、本地测试、产品与蓝图本地提交 |
| 未授权 | 真实 Tavily/远程模型费用、真实 key、当前用户 profile/内容、真实 Keychain/launchd、remote CI、物理 Windows、production signing、push、actual reset、cutover、release |

P5-00 只完成非规范事实冻结，没有改产品 standing、schema 或 runtime。P5-01 是首个真实 consumer；后续切片没有因本次施工而预建。

## 2. 顺序与当前状态

| 顺序 | 切片 | 状态 | 当前事实 |
| --- | --- | --- | --- |
| 00 | 启动、边界与基线冻结 | IMPLEMENTED | 双仓身份、P4-09 用户裁决、架构/schema/owner、工具链、provider 公开合同与权限边界已冻结 |
| 01 | 直接用户判断标准 | IMPLEMENTED | 结构化 `UserDecision` 的创建、纠正、Workshop/Hive 阅读、成熟度投影、proposal-only portable 与 0043 已完成本地全链验证 |
| 02 | Evidence proposal、准入、成熟度、关系与基础 EvidenceGap | IMPLEMENTED | exact-purpose 本地 Source 提案只进 Workshop；结构门、关系/组合成熟度与标准 requirement gap 经 0044 原子持久化及全链验证 |
| 03 | DecisionSituation、统一 Context selector 与诚实 presentation | IMPLEMENTED | 0045 记录有界判断支持、独立handoff/render事实与共享干预预算；整链验收见§10 |
| 04 | exact 自然语言反馈、UserReferenceFact 与 outcome 分离 | IMPLEMENTED | 0046沿现役 Run反馈事务写入 exact Cognition signal/reference；V05、V15、V16 的本地整链见§11 |
| 05 | 主动复盘、answer-first 与 finding→gap | IMPLEMENTED | 0047 在原 owner 内交付真实触发、Workshop 安全呈现、exact 回答先存与 finding→gap；本地整链见§12 |
| 06 | EvidenceGap 驱动的安全外部证据闭环 | IMPLEMENTED | 06A本地准入与逐次公开query确认；06B合成search/fetch、声明CC0的Web Source入库及独立gap结算已通过本地整链，见§13—14 |
| 07 | DecisionSupportDelivery、一次性包络与 V1/V2 policy 演进 | NOT_STARTED | 未建 P5 policy target、automation envelope 或 V2 bundle consumer |
| 08 | 完整本地机制、全局回归和可交接交付 | NOT_STARTED | P5-01 仅扩展首个 canonical object 的 portable/restore；P5 全量收口尚未开始 |
| 09 | 平台与真实边界 | NOT_STARTED | 未运行 remote CI、物理 Windows、真实 provider、当前用户内容或发行操作 |

## 3. P5-01 change ledger

| 用户结果 | canonical owner 与真实 consumer | 必须删除或不得存在的路径 | 归零/证明 |
| --- | --- | --- | --- |
| 直接创建、纠正结构化判断标准 | SourceEvidence 保存 exact `USER` 命令；Cognition 保存 `UserDecision` revision/head；1:1 payload companion 保存结构 | 第二 Cognition store、自由文本反推结构、用通用 Cognition JSON 夹带 payload、模型生成入口 | 0043 只增加两个 typed companion 并扩现有命令 receipt；11 条真实 SQLite 集成覆盖原子创建/纠正、幂等、CAS、rollback 与 portable corruption，另有 5 条 Source 删除级联集成用例 |
| 默认关闭与显式启用 | UserControl 现有 configuration CAS owner；两个 P5 键默认 false | 新配置表、无 revision 的开关、页面本地假启用 | GET/POST settings 返回实际 revision 与 restore epoch；过期 settings/restore/permission/deletion generation 均在写 Source 前拒绝 |
| Workshop/Hive 阅读同一事实 | 现有 Workshop operation history 与 Hive detail；二者读取同一 Cognition revision payload | 第二 read model、请求侧补写、只在 UI 保存草稿/结构 | Workshop 按 operation result revision 显示历史结构，Hive 显示 current revision；HTTP 与 E2E 同链验证 |
| 成熟度只作派生 | `judgment-standard-maturity.ts` 单一纯函数 | maturity/trust 持久列、第二评分引擎、把用户输入当已验证外部事实 | tentative/ineligible、excluded cues、optional move、objective observation 与无观察分支均有组件测试 |
| portable import 只成为候选 | 现有 Cognition portable export/restore owner；专用 `JUDGMENT_STANDARD_PROPOSAL` record | 导入后直接 current、复制 trust/maturity、generic Cognition 导出重复同一结构 | export 排除对应 generic current Cognition；restore 生成确定性 completed trigger/operation、`cg_proposals.DEFERRED` 与 companion，不产生 current head；完整加密 export→staging restore 通过 |
| 浏览器可用且错误诚实 | 现有 session/CSRF transport、Workshop/Hive Inspector、lazy i18n | 第二 client、吞掉 settings/enable 错误、失败后仍展示 editor、预建 P5-02 页面 | 组件失败路径、HTTP auth/CSRF、真实浏览器 Workshop→Hive→纠正全链通过；新增 contract 有 source alias，不读取陈旧 workspace dist |

P5-01 没有增加第九 Module、第二 SQLite、第二业务状态 bridge、通用 job、轮询服务或模型接口。`JudgmentStandard` 是结构化 `UserDecision`，不是新的 Cognition final type。P5 专用 composition 只抽出真实依赖装配；`core-stack.ts` 保持 800 行和函数 500 行质量门内，生产 import graph 仍无 SCC。

## 4. Schema、事务与 portable 合同

`0043_p5_judgment_standard.sql` 的 SHA-256 为 `33730cd6740a2b655de5da51c85665d6855eeaba1beb116a6bd0058ceac2e493`。迁移只做三件事：

1. 重建现有 `se_user_command_receipts` 检查，加入 `JUDGMENT_STANDARD_COMMAND_V1`；
2. 增加 current/historical revision 的 `cg_judgment_standard_payloads` 1:1 companion；
3. 增加 proposal-only portable 恢复的 `cg_judgment_standard_proposal_payloads` 1:1 companion。

P5-01验收时的 fresh schema 为 162 个对象、190 个 index/trigger；当时的restore分类 SHA-256 为 `3344f827c1e20c77cc6bec1e11f70534d1f2aea55ce8eb5d2038dd91d8204f30`。当时P5-M1=`0043/APPLIED`、P5-M2—M8=`PENDING/null`；当前0044事实见§9。

实现初版把 `USER_COMMAND_CAPTURE` grant 写在 Cognition outer transaction 之外，disabled/stale/payload failure 可能留下孤儿 grant。修复没有增加补偿清理器：直接把 grant 创建移入现有 `repository.transact()` canonical transaction，并在所有失败反例中断言 `dl_data_use_grants=0`。这使 Source、grant、operation、Cognition revision/head 与 payload companion 同成同败。

portable 采用现有 lazy codec 与 owner registry。结构化判断标准从 current export 中仅输出 exact refs 与 proposal payload，不输出 maturity/trust；恢复后只进入现有 Workshop proposal/decision 路径。没有双写、兼容 wrapper 或导入即信任路径。

portable 导出对 current revision 与已恢复的 deferred proposal 都执行 typed companion 完整性检查；任一缺失都直接报告 Cognition state corrupt，不能用 inner join 静默漏掉损坏 proposal。

通用 Cognition 命令不会把结构化判断标准当普通文本修改：没有 typed payload 的 `CORRECT` 会失败，通用 recall/reinforcement 不累计此类 revision，`FORGET` 通过同一 Cognition owner 创建带 companion 的 `RETRACTED` successor。Source exclusive deletion 也在同一事务内复制该 companion，并在丢失 companion、非当前 `DIRECT_USER_NORM` revision 或 payload 分母不匹配时 fail closed。

## 5. 验证中发现并直接修复的问题

| 问题 | 根因 | canonical repair | 复核 |
| --- | --- | --- | --- |
| 失败创建可能遗留 capture grant | grant 不在最外层 owner transaction | 移入同一 SQLite transaction；失败分支断言 owner 表为零 | P5 SQLite integration 11/11；根 test/coverage 通过 |
| focused UI test 解析到陈旧 dist | 新公开 judgment contract 未进入唯一 source-alias registry | 在现有 registry 增加该 public contract alias | focused test 与最终 invariant `focusedRuntimeDependencies=[]` |
| portable mutation 找不到旧 SQL 片段 | 新 proposal 排除条件改变 canonical query 文本 | 更新原 mutation 的精确搜索锚点，使其破坏新 canonical query；不加旁路用例 | 完整 adverse mutation 535/535 killed |
| restore schema checker 仍写死 160/183 | 0043 增加两个对象与七个 index/trigger | 更新唯一 checker 的精确 162/190 分母与少一/多一负例 | schema classification 8/8；162/190 PASS |
| Control Center 分支覆盖率 79.85% | 新详情与 editor 的合法分支缺行为测试 | 增加 tentative/ineligible/可选字段/无观察及 settings/enable 失败测试，不降阈值 | Control Center 491/491；branch 81.57% |
| critical coverage 有两个 stale alternate owner | 新测试让两个生产文件取得普通覆盖，旧 registry 豁免未删除 | 从唯一 registry 删除两个已失效 entry，不改 source digest 或阈值 | critical coverage 5/5；30 owners；0 stale |
| 两个 E2E mock 缺新必填字段 | Hive 公共 response 合同新增 nullable `judgmentStandard`，旧 mock 未受类型约束 | mock 改为 `satisfies CognitionDetailResponse` 并显式 `null` | 完整 E2E 100 PASS / 9 Windows-only skip |
| 通用 Cognition 路径会丢失结构语义 | `CORRECT`/recall/reinforcement/`FORGET` 原只识别文本 revision | 在现有 Cognition owner 中拒绝无 payload 纠正、排除通用增强，并让撤回 successor 带同一 typed companion | JudgmentStandard SQLite 11/11；根 test/coverage PASS |
| Source exclusive deletion 可生成无结构 companion 的 successor | 删除级联只复制通用 revision 字段 | 在 canonical deletion repository 内原子复制 companion，对缺失或非当前 typed denominator fail closed | Source cascade integration 5/5；根 test/coverage PASS |
| portable proposal 内部身份可与本地 proposal 碰撞 | restore 直接重用 archive 来源 id | 在现有 restore owner 内为 proposal 身份加 archive 命名空间，不引入第二 id owner | portable/restore 完整门与跨平台 fixture PASS |
| portable proposal 丢失 companion 时会被导出静默遗漏 | 导出查询使用 inner join，但完整性检查只覆盖 current revision | 在同一导出 repository 对 P5 portable identity 的 deferred proposal 做反向 companion 检查并 fail closed | JudgmentStandard SQLite 集成与 portable 门 PASS |
| `core-stack.ts` 接近质量门且 P5 装配与既有 quality/vector 装配混杂 | composition root 承担过多并列装配细节 | 按真实 consumer 抽出 P5、quality、vector 三个 composition 函数，不新增 owner/state | `core-stack.ts` 795 行；无 SCC；build/typecheck/invariants PASS |

## 6. P5-01 本地验收

所有正式门使用 repo-local Node `24.19.0`、pnpm `10.30.3` 与显式校验过的 Node runtime/headers artifacts；未回退到交互 shell Node 或网络工具链。

| 门 | 最终结果 |
| --- | --- |
| build/type/source | `build`、strict `typecheck`、`check:source-quality`、`git diff --check` PASS；Control Center 初始入口 459099 raw / 143042 gzip，未提高阈值 |
| 根测试 | `pnpm test` 单次完整 PASS：Core 360 files PASS / 17 platform-conditioned skipped，2396 tests PASS / 424 skipped；Control Center 80 files、491/491；六 connectors 与 shared bridge 同命令通过 |
| coverage | `pnpm test:coverage` 单次完整 PASS；P5 owner/HTTP/UI 分支进入全仓分母；critical coverage 5/5，30 个有效 alternate owners，0 stale owner |
| 浏览器整链 | `pnpm test:e2e`：100 PASS / 9 Windows-only IndexedDB skip / 0 fail，10.9 分钟；包含真实系统 Chrome zoom、a11y、restart、portable restore 及 P5 Workshop 创建→Hive 阅读→纠正 |
| P5 owner | contract/maturity、settings、0043 migration 正反路径、JudgmentStandard SQLite 原子纵切 11/11、Source 删除级联 5/5、HTTP auth/CSRF/public chain、UI 成功与失败分支全部 PASS |
| restore/portable | `check:p2-restore-schema` 8/8 与 162/190 PASS；`test:p2-restore`、`test:p2-portable` 均完整 exit 0，包含真实加密 archive→staging restore 与 proposal-only 断言 |
| 架构/假绿 | `check:p1-global-invariants` 单次完整 exit 0：28/28 rule tests、146 executable behavior files、535/535 mutations killed；最终 43 migrations、822 production files、3773 dependency edges、346 workspace edges、0 SCC/legacy/request-side repair/large file/focused dist dependency |
| standing unit | standing consistency unit 32/32 PASS；跨仓 canonical standing 在产品提交和蓝图 manifest 同步后由蓝图 owner按双方最终 SHA 执行，不在本文件预写 PASS |

上述 skip 全为原有平台条件分母；没有新增 `.skip`、`.only`、阈值放宽或用 slice test 代替根链路。真实 Keychain/launchd、remote provider、当前用户内容和 Windows 平台均未在本轮调用。

## 7. 回退、边界与下一步

- 代码回退单位是本地 P5-01 产品提交；0043 为 forward-only migration，真实数据恢复继续只走现有 SAPBK02/SAPPA01 owner，不执行手写 downgrade。
- P5-01 不提供跨设备 current trust：portable 数据只能由用户在 Workshop 后续判断。
- P4-09 历史证据仍按原执行记录解释；用户入口裁决只允许进入 P5，不重写平台回执。
- `P5_PLATFORM_VERIFIED`、真实 Tavily/模型费用、真实 profile/内容、production signing、push、cutover、actual reset 与 release 均未关闭。
- P5-01 完成时的下一切片固定为 P5-02；其后续施工继续遵守当前架构、P5 设计/计划与蓝图 manifest。

## 8. P5-02 change ledger 与本地边界

| 用户结果 | canonical owner 与真实 consumer | 必须删除或不得存在的路径 | 归零/证明 |
| --- | --- | --- | --- |
| 合资格本地 Source 形成结构化提案 | Cognition 现役 explicit operation、`JUDGMENT_STANDARD_EXTRACTION` 模型用途与原有 profile/permission/attempt/transport；Workshop 读取 typed proposal companion | 第二模型 client、自动 current、无 grant 的远程替代路线、模型 confidence 准入 | form/author/applicability/temporal/influence/引用窗口在适配器和 Cognition 写前复核；幂等重放与真实 SQLite→HTTP→浏览器链均有反例 |
| 独立来源与成熟度诚实 | SourceEvidence 现役 exact span read 派生 episode/group/cut；唯一 `deriveJudgmentStandardProjectionV1` 派生结构门、contested/reviewDue | 按 URL、文件路径、重复 span、镜像/未知上游扩票；持久化总分或第二 maturity owner | 同源重复只计一次；无 canonical lineage 的本地文件为 UNKNOWN、不增加独立来源组；挑战 relation candidate 与删除后失效由 Workshop 读链复算；direct signals 尚无 producer，所有模型 proposal 保持 Workshop-only |
| 标准 requirement 的真实缺口 | Cognition-owned `cg_evidence_gaps`，直接 current standard 事务内物化；Hive/标准详情读取同一 gap | 预建 review/search target、claim/lease、把本地未知写成 CLOSED_UNRESOLVED、请求侧补写 | 0044 只准 `STANDARD_REQUIREMENT` 与四个本地合法状态；digest、generation CAS、转换约束、来源删除失效及 portable proposal-only 有测试 |
| 删除与便携边界 | Source delete generation/barrier、Cognition 事务内 relation/gap 失效；现有 portable record V2 保留 exact basis refs，restore 仍只成 proposal | 迟到来源再准入、复制成熟度/信任、导入即 current、只在 UI 隐藏已失效来源 | 删除源后提案 evidenceEligible=false、挑战消失；加密 archive→staging restore、旧 record 兼容与无 current head 断言通过 |

P5-02 没有添加第九 Module、第二 SQLite、第二业务状态 bridge、通用 job、主动 review/search worker 或 Tavily credential。`AcceptedInputCut` 继续由现役模型 attempt owner 在发送/未知结果边界记录，prepared 不伪称远程接受。P5-04 的 canonical direct signals、P5-03 DecisionSituation 和 P5-06 外部证据用途均未预建；本地验证只用合成模型端点，不构成真实 provider、平台或用户内容签收。

复核时直接修复了四个原责任点：SourceEvidence 不再把缺 canonical lineage 的不同文件路径当成独立来源；Workshop proposal 的 `contested` 读取 live `CONTRADICTS` relation candidate，并在删除后从同一投影回落；P4 远程 Context 测试 fixture 不再以瞬间 30 次空轮询代替 MODEL lane 的最终收敛，而是在有界时间内等待真实 `CURRENT` 状态且保留硬断言；Workshop 详情在真实浏览器链发现内部 challenge 标记泄漏到严格公开 HTTP 契约，直接修正原输出投影，补上 SQLite→domain→wire 契约回归测试，focused 浏览器链重新通过。没有新增回避路径或放宽测试门。

## 9. P5-02 本地验收与下一边界

产品施工输入为 `71648ce166f4dbec15dfde9af7eac21ea270f5cd` / tree `5d46739d1d640efe5d908e138478023069cab46f`；蓝图输入为 `72b8154e22795775831ce23d69560f06f650139c`。`0044_p5_evidence_proposal_and_gap.sql` SHA-256 为 `a3ffe6bdf6a4c8678d47f59c86877f7089655c0be88a8d35f18d6e746267b58f`，restore 分类 registry SHA-256 为 `36363d24fe5a0f9cbe7c7af0c10c79053b304ee43d8f7316681ee66ad743fa4d`。P5-M2=`0044/APPLIED`；M3—M8仍为`PENDING/null`。本文件不预写包含自身的产品结果 commit/tree 或未来蓝图 commit；它们由蓝图 manifest 在产品提交后单向记录。

| 最终门 | 同一代码候选的实测结果 |
| --- | --- |
| 构建与质量 | `pnpm test` 完整 exit 0，Core 365 files / 2419 passed / 424 platform-conditioned skipped，Control Center 82 files / 504 passed，六个 connectors 与 shared bridge 同命令通过；`pnpm typecheck`、`pnpm check:source-quality`、`git diff --check` PASS。初始 JS 459382 raw / 143125 gzip，未提高阈值 |
| 覆盖率 | `pnpm test:coverage` 完整 exit 0；critical coverage 5/5，30个有效 alternate owner，0 stale owner |
| 浏览器整链 | `pnpm test:e2e` 最终 101 passed / 9个既有Windows-only条件跳过 / 0 fail，11.1分钟；包含本地合成模型授权→精确Source→结构化Workshop-only proposal→HTTP/Inspector、Hive纠正、备份恢复及旧链路 |
| 性能 | 根 `pnpm test:performance` 完整 exit 0；30万Source、20万Hive、1000 Run × 3 Exposure/60k Context refs、浏览器30样本与平台可靠性均保留既有阈值；Workshop cold/hot p95约844/823ms、无long task |
| 便携与恢复 | `pnpm test:p2-portable` exit 0且8/8 mutation killed；`pnpm test:p2-restore` exit 0且13/13 mutation killed；`pnpm check:p2-restore-schema` 8/8，163 objects / 198 indexes/triggers PASS。现役加密archive→staging restore仍只恢复proposal，不恢复current成熟度或授权 |
| 全局反例 | `pnpm check:p1-global-invariants` 完整 exit 0：28/28 rule tests、146个行为文件、539/539 mutations killed、44个活动migration、无第二owner/旧路径/生产import SCC；没有新增skip/only、缩分母或失败后降低阈值 |

第一次根测试与全局 mutation 并发时，原P4 remote Context fixture 在后台MODEL claim未真正settle时即耗尽30次瞬时轮询而失败；修复原fixture后独立根测试及覆盖率完整通过。第一次全E2E在P5 Inspector暴露内部challenge字段时失败；补上严格公开契约测试并修正原Workshop输出边界后，focused与整套101条浏览器链完整通过。这些失败均未作为最终绿色回执，且没有通过跳过、mock终态或第二读取路径绕开。

P5-02只关闭合资格本地Evidence提案、结构门、准入/关系/成熟度投影和`STANDARD_REQUIREMENT`基础gap。canonical direct/explicit use signals尚待P5-04，故自动提案始终只在Workshop待用户审阅；P5-03 DecisionSituation/Context selector尚未实现。真实远程模型/Tavily、当前用户profile/内容、Keychain/launchd、Windows平台、push、actual reset、production signing、cutover和release均未调用或授权。下一切片为P5-03，须继续按当前架构、P5设计与计划实施。

## 10. P5-03 本地闭合与验收边界

本片以产品 `726e8c3f4dc7be11f1321feb570345717ddd0d18` / tree `196847cb40b6672a5e75cbc1e28a2f3b446068f5` 和蓝图 `22c5cf7862bcc98d00bd2998cf56c63c6de7574b` 为输入。下表记录实际 owner 改动；结果产品提交/tree与本文件 SHA-256 在蓝图 manifest 中单向登记。

| 用户结果 | canonical owner 与真实消费 | 旧路径归零及反例 |
| --- | --- | --- |
| 明确选择/权衡/复核才出现有界判断支持 | Context request-local 版本化 DecisionSituation；现役单一 selector 的 top-40 候选、≤5 shortlist、≤2 render、≤3 exact EvidenceSpan 引用与同一 ContextPack | structured UserDecision 不再从普通 protected 行旁路输出；翻译/改写/控制/执行/多主题拒绝，P5 索引或 deadline 出错仅省略 block，不建立第二 selector 或 Cognition 写入 |
| 反例与缺口优先、普通 Context 不丢 | Context 只读 Cognition current 标准、relation、gap，commit 事务复核 head/资格/权限；普通受保护 anchor 优先，challenge/missing 先于 support/tentative | 不用相似度单独认定标准、不伪造 EvidenceGap；低预算、settings/head 漂移、预算拒绝回落现有普通 Pack；远程回答过期的原降级路径保留有效 block 与一致的偏移回执 |
| 默认关闭、共享干预预算 | UserControl 原 configuration CAS 扩 decision-support 开关；0045 的 `uc_p5_intervention_reservations` 在 Pack 事务内限制同会话/24h/滚动7天各1次 | 不建第二 settings/usage owner、P5-05 review 空状态或未来 cadence 引擎；失败 Pack 不消耗 reservation |
| 诚实交付和受控渲染 | Context Pack/selection frame 记 exact refs、版本、纳入/排除及有界输出；AgentRuntime handoff 只报交付；Run Inspector 真正挂载后写 content-free renderer receipt | v15 六 adapter 继续同一文本链，不加 `shown=true`；handoff、离页、aborted 响应不代签 render；Hive/Workshop 只读同一投影，不另设渲染 owner |

`0045_p5_decision_support.sql` SHA-256 为 `d23e54e8ff8ae71bd31f76db4096836c32cc67918f4339888dc23ad387ca64e3`；当前 restore 分类 registry SHA-256 为 `50ee3ff20ce8ba9f73cae744e8a9a87f36a40d09ad6372762fe915d9484eee10`。新三表均为设备本地事实，不进入 portable 可信内容；0045 是 forward-only，旧 binary 不能打开新 schema。本片不添加 P5-04 direct signal、P5-05 review 或 P5-06 搜索/provider consumer。

本地验收以同一工作树代码为分母：锁定Node 24.19.0 / pnpm 10.30.3的source quality、strict typecheck、完整build与根test通过；Core 369个文件/2453条通过，Control Center 83个文件/512条通过，六connector与shared bridge同门通过。根coverage通过，critical alternate owners 30/30有效。完整浏览器E2E为102 PASS、9条既有Windows-only条件skip；根performance、portable与restore全门通过。Context/Inspector实链验证了Pack→native handoff→真正挂载后的render，handoff-only仍为render=false；三个P5首杀变异已在现役隔离runner中实际杀死。全局不变量门完整exit 0：28/28规则测试、146个可执行对抗行为文件、542/542个变异实际被杀死，45个活动migration、0个生产依赖SCC、0个大文件和旧路径命中。

0045只新增Context判断frame、受控render receipt和UserControl intervention reservation三个本地表；没有新Module、第二selector、第二模型/搜索client、P5-04 signal、P5-05 review或P5-06 provider consumer。真实用户内容、远程模型/Tavily、平台、Keychain/launchd、push、actual reset、production signing、cutover与release不在本片授权或证据内。下一片为P5-04，按用户本次要求在P5-03闭合后暂停。

## 11. P5-04 exact 自然语言反馈施工记录

本片从产品 `04dafa036dd4f4c61f2393336589fd4ad6c4771c` / tree `2bb94dd1b139761c070fa1afd3bd78d72618d656` 与蓝图 `166dde4970bff535b6f13d1be0e7f2c2a230bbb5` 开始。正文仍由 SourceEvidence 保存为 exact USER span；`0046_p5_judgment_feedback.sql` 在现役Source命令receipt中保留反馈 origin Run ID，并在 Cognition 增加不可变 `UserReferenceFact` 与 `NaturalLanguageJudgmentSignal` 引用，不复制原话，也不创建第二反馈路由或 Action TargetObservation。migration SHA-256 为 `d8318e55b801658ed114b6fe0dfb7a68fd9076182974f5bd3c50296dbf17a6c8`，restore 分类 SHA-256 为 `d88dd29e77f17cbe2a76e03d3e755d50b775e01624fd7ea3c3155fac2aa64d1b`。

| 用户结果 | canonical owner 与真实 consumer | 必须删除的旧路径及归零证据 |
| --- | --- | --- |
| 普通自然语言反馈的唯一归因 | 现役 `RunFeedbackCommand` 外层事务在 Source/Run link 后调用 Cognition observer；只读 exact USER span 与当前可读的标准 revision/Pack | 删除 P5-02 Workshop 中写死的 `canonicalDirectSignalCount=0`；没有第二入口、第二幂等 owner、请求侧补写或模型提案自动 current |
| DIRECT/REFERENTIAL 与展示事实分开 | 原话明确包含唯一标准正文才是 DIRECT；指代反馈仅在当前 Exposure 的唯一受控 render Pack target 上归因；`UserReferenceFact` 可记录用户 exact 引用但不改写 render/handoff | 弱词、仅 outcome、时间邻近、多卡片歧义、handoff-only 无 signal；未证明展示时不写 `RENDER_CONFIRMED` |
| 纠正、撤销与删除即时生效 | Run Inspector显示归因状态并通向现有 Source 删除与标准纠正；Source/标准 basis 删除使归因不可读，后续已删除的反对反馈不再压住先前肯定信号 | 不建撤销旁路或保留已删除 Source 的票；信号只存 span/target/version，正文和客观 outcome 仍由原 owner 持有 |
| V05 的 canonical 明确信号门 | Workshop 只在所引 exact span 中计入与规范正文、payload digest、TemporalValidity 相容、未被后续有效反例解除的不同 decision episode；DIRECT 肯定或唯一受控展示的 REFERENTIAL 明确有用都可计入，proposal 仍留 Workshop | 删除固定零计数；不扫描旁边会话，同一 Run 的重复反馈不扩 episode、group 或 signal 票；合成模型→真实 Run 反馈 signal→Workshop 投影整链通过且不移动 current head，不预建 P5-05 review owner |
| 否定后的主动展示保护 | Cognition 从目标 revision 最新可读的 `REJECTS_STANDARD`/`AFFIRMS_STANDARD` 派生 `presentationHold`；Context 同一 selector 的初选和提交前复核都读取该值 | 不建可变暂停旗标；拒绝后真实 Run→Context 不再给出该标准，后续精确肯定或反馈 Source 删除才按当前事实恢复 |

本片没有模型辅助解释调用，因此没有空置的 `JUDGMENT_SIGNAL_INTERPRETATION` 远程 client/purpose/grant。无精确解释能力时只运行保守的本地 exact-cue 规则，含糊语句仅保存 Source；真实远程模型费用仍须单独授权。Run Inspector 在内存中的保存结果上显示被归因标准的原文，只读展开自现有 Cognition revision，不在 signal 表中复制正文。复核时直接修复了否定/不确定词误判、已删除反对反馈继续压票，以及 0046 造成的恢复分类、包候选当前 schema 夹具等原测试责任点。整链复核还发现同一 Run 的多个 feedback source 原会被按不同 stable origin 算成三个独立 episode；若只读现存 Run link，Run 删除后又会反弹成多票。修复在 SourceEvidence 原receipt中原子保存单Run origin ID；新多Run汇总不任取一个Run，0046也仅回填唯一可证明的历史 Run 身份，历史多Run歧义及无法证明的旧来源保守折入未知组。Source provenance 与 Cognition signal 计数共享该事实。Workshop资格继续按当前可读 Source 重算 episode/group，不盲信旧接收回执的缓存计数。已补同 Run 三条反馈在真实 Run 删除后仍不合格、跨三个 Run 才合格、新旧多Run不任取origin、模拟旧3/2回执也不误升格的纵切测试。全量测试还发现删除Source后成熟度原因被结构门抢先覆盖；现役唯一成熟度函数改为先报告已失效的用户依据并补反例。未增加兼容 fallback、降低门槛或把失败尝试记为通过。

`REQUESTS_MORE_EVIDENCE` 仅记录有 exact USER span 和唯一标准 target 的请求；当原话没有确定到具体 evidence requirement 时，不猜测 requirementOrdinal，不以此重开 gap 或触发 P5-06 搜索。现役 gap 重开仍须有明确的 requirement 和新的合资格 source cut。完整 E2E 首轮也发现旧 P5-02 测试夹具把三次没有真实 Run/link 的直接 Source 写入当作三个独立 episode；修复该夹具为三个真实且不同的 Run 经现役反馈命令提交后，focused 浏览器链已通过。旧夹具的错误预期不作为产品回归或绿色证明。

本地最终验收保持同一工作树和原有门槛：完整 `pnpm test`、`pnpm typecheck` 与 `pnpm check:source-quality` 通过；`pnpm test:coverage` 完整退出0，Core 373文件/2476条通过，Control Center 83文件/512条通过，critical coverage 5/5、30个有效alternate owner、0 stale；`pnpm check:p2-restore-schema` 8/8，活动0046为168 objects/205 indexes和triggers；`pnpm test:p2-portable` 与 `pnpm test:p2-restore` 完整退出0，后者13/13变异被杀死；`pnpm check:p1-global-invariants` 完整退出0。根 `pnpm test:performance` 完整退出0，保留30万Source、20万Hive、1000 Run×3 Exposure/6万Context refs、浏览器30样本、lifecycle与平台可靠性原有分母和阈值。修正夹具后的完整 `pnpm test:e2e` 为102 PASS、9项既有Windows-only条件skip、0 fail（11.2分钟），覆盖合成模型→真实Run反馈→exact归因→Workshop结构门，以及原有受控render、Source删除、恢复与UI链路。完整根测试在最后的E2E夹具修复后于同一工作树重跑，未把先前失败或中断尝试记为绿色。

P5-04仅闭合本地产品能力与V05/V15/V16，不代表真实远程模型/Tavily、当前用户profile/内容、macOS Keychain/launchd、Windows平台、push、actual reset、production signing、cutover或release已获授权或完成。P5-05主动复盘/answer-first/finding、P5-06搜索及后续策略consumer未预建；下一切片为P5-05。

## 12. P5-05 主动复盘施工事实

本片从产品 `5074f5a104cdab2cd5a6040084c85591c6ebada4` / tree `9e01dcddb3ae9484492a4974293c5ba36c668256` 与蓝图 `5aa3e6da24b9e4750702d59aac4afb9d97079dd0` 开始。`0047_p5_judgment_review.sql` SHA-256 为 `4f0ed1602c09e17509a0ac68b084378517574d8592ad34e74e5da684939a2aee`，restore 分类 SHA-256 为 `d956a45156ec8a7c0e0d72d6c895c2d6128a8850c760e0b7f8a2221013471320`；活动 schema 由 0046 前进至 0047，Connector 保持 v15。

| 用户结果 | 现役 owner 与真实 consumer | 必须删除或不得存在的旧路径 |
| --- | --- | --- |
| 到条件才有复盘机会 | Cognition 的单一 opportunity owner 只接 P5-04 exact USER 挑战、明确用户报告的 task outcome，以及现役标准的真实 TemporalValidity 到期；同一 trigger/generation/restore epoch 幂等。tentative 也只在用户明确设定的到期边界触发，不从页面打开、Run ENDED、handoff、沉默或任意“过了 N 天”猜造成功复盘 | 不预建没有现役 producer 的 Action TargetObservation、独立日历、搜索或通知状态机；不让模型提案直接 current |
| 可忽略且不抢焦点的受控呈现 | Workshop 是本片首个主动 card；不安全边界、预算拒绝、稍后各以 Cognition 的 `DEFERRED` 和确定时间/reason 保存。UserControl 唯一共享 intervention reservation 按每次 presentation generation 计费，同一次重试幂等，稍后再展示不能免费绕过会话/日/周上限；Context 只在组件实际 render commit 后记录无正文回执 | AgentRuntime v15 handoff 仍只报交付，不能代签 `OFFERED`；没有第二预算、轮询推送或后台通知服务 |
| 回答先安全落库 | application façade 在同一最外层 SQLite transaction 内重查设置、target、restore/deletion/permission，SourceEvidence 写 exact USER command Source/Revision/EvidenceSpan 和 typed receipt，随后 Cognition CAS 推进 `ANSWERED`；失败全回滚，重复 command 只返回同一回答 | 回答正文不复制进 Cognition、Context、URL、日志或浏览器存储；不能把回答保存与模型分析绑成一笔会丢原话的事务 |
| 分析与缺口原子落地 | Cognition MODEL lane 只 claim 已回答机会；无新远程授权时做确定性本地分析或引用原回答的 `INSUFFICIENT` finding。真实 `JUDGMENT_REVIEW` grant/profile 在 socket 前重验，durable send intent 崩溃按 `SENT_UNKNOWN` 结算且不重发；finding 中每个结构化 `MISSING` item 与 `REVIEW_FINDING_ITEM` gap 同事务写入 | 不建通用 job、第二模型 client、无凭据远程兜底、query/search operation；非 MISSING 不造 gap，finding 不自动移动标准 head |
| 关闭、删除与恢复边界 | UserControl 关闭 P5/review/单类复盘时，未回答对象统一 `DISMISSED/DISABLED_BY_USER`；已回答对象保留 Source 并完成无需新调用的分析。标准纠正、Source 删除和 restore epoch 阻止过期 target 继续呈现/结算，portable restore 继续不导入主动机会、模型 attempt、预算或 renderer receipt | 不复活已关闭对象，不把已删除正文从 finding/read model 恢复，不改 P4-09 历史平台回执 |

复核直接修复了五个原责任问题：TEMPORAL 关闭期间跨过到期边界后重新开启不会复活旧 trigger；关闭单类复盘后已回答对象不再启动新模型请求；不安全 Workshop 进入明确 `DEFERRED` 而非悬在 `PENDING`；`SENT_UNKNOWN` 的时间字段不冒充 accepted cut；稍后再呈现按新 generation 重新占共享预算。另补 tentative 显式到期的真实触发、模型 profile 解析失败的 answer-first 终局，以及 UI 失败时保留卡片/草稿和 command identity 的测试。旧输入预算 mutation 的搜索锚点因新增 review 调用而不再唯一，已在原 mutation 目标处收紧为同一个生产调用，不减少 mutation 分母。

本片当前只触及具有现役 canonical producer 的触发；没有 Action owner 的 TargetObservation、独立用户日历安排、P5-06 外部证据和 P5-07 cadence 自动调节均未伪造为已实现。最终本地验收在锁定 Node 24.19.0 / pnpm 10.30.3 下完成：根测试、全仓覆盖率与关键覆盖审查、103 条通过的全量浏览器 E2E（9 条既有平台条件 skip）、根性能、portable、restore、strict typecheck、源码质量和 restore schema 分类全部通过；全局不变量的 542/542 变异被杀死。E2E 首轮发现新设置 checkbox 点击区不足，已在该组件原样式修至 44px；复盘 E2E 对后台 worker 的合法完成竞态改为核验 exact Source 回答与终态 finding/gap，而非假定短暂 ANSWERED 状态。两项均经修复后全量 E2E 重跑通过。P5-05 只构成本地产品能力，不代表真实远程模型/Tavily、当前用户内容、平台、push、cutover 或 release 已完成；跨仓 standing 仍由蓝图 manifest 在产品提交后精确绑定并独立检查。下一片为 P5-06。

## 13. P5-06A 本地外部证据准入施工事实

本批从产品 `f21e06de525c7498190caac858aea7d4a06826c2` / tree `229eea44a1a7f80eb35ef1760f338752282e4404` 与蓝图设计修订 `bcf1fd6cb7e580c7130ba6ee171372a66cc0d3b9` 开始。`0048_p5_external_search_admission.sql` SHA-256 为 `cb9cfcea84627b50072f373e540ac10aa0b52311e7489c021fee3e4584a40471`；restore 分类 SHA-256 为 `a6d85ce356d9c7549c6ea83bc9a515cca7ee16764f663ba94c71077bed183708`。P5-M6=`0048/APPLIED`，父切片仍为`P5_06_IN_PROGRESS`；06A结果产品提交/tree及本记录digest由蓝图manifest的`local_slice_receipts["06A"]`单向登记，本文件不预写自身commit。

| 用户结果 | canonical owner 与真实消费 | 旧路径与未建路径 |
| --- | --- | --- |
| exact USER请求先形成gap和受保护Round1计划 | SourceEvidence保存exact USER请求span；Cognition原gap、checkpoint与query plan owner事务内准入，普通进度只读安全摘要 | 无gapless搜索、第二query正文owner、请求侧补写、从URL/log/read model泄露公开问题 |
| 第2/3/6/9次真实交付各守边界 | Context/AgentRuntime沿现役handoff/render事实提供稳定DecisionSituation key；Cognition只在distinct已交付计数后保存precheck或自动checkpoint，并从canonical refs重建summary | 不把Pack纳入、同key重试/双surface/lineage变化计成多次，不将旧revision或已删来源摘要迁移到新检查点 |
| 自动检查点不擅自公布用户原话 | S3/S6/S9只保存目标gap/generation和summary，结果`PUBLIC_QUERY_APPROVAL_REQUIRED`；用户在exact checkpoint输入并单独确认公开query后，Cognition才持久化受保护Round1 plan；编辑问题即撤销勾选 | 不把私有gap字段自动拼成query；无未确认plan、隐式全局同意或模型规划旁路；认证/CSRF与exact checkpoint read实测 |
| 用户可见的配置、授权及最坏预算预览 | UserControl唯一search profile与设置CAS；DataLifecycle exact USER approval Source、search/fetch两类独立grant及授权包络同事务提交/撤销；现役credential store保管key，预算仅不扣减估算 | 不复制credential/额度、不预建operation、持久reservation或第二预算owner；profile、授权、grant、删除/restore漂移均默认拒绝 |
| 删除、备份与恢复仍一致 | Cognition query随exact Source/gap/standard失效，DataLifecycle删除水位、backup/portable/restore分类沿原owner扩展 | 删除USER请求Source后无孤儿query；不从导入恢复启用profile或授权；无第二级联owner/AgentRuntime import环 |

本批只实现本地 admission 和受保护计划，未创建或调用 Tavily search/fetch adapter、socket发送意图、Web Source ingestion、gap搜索终局、Round2 successor或真实operation队列。Round2终局/reopen与bounded aging随06B真实operation验证；仅通过06A局部门不等于P5-06闭合。用户确认后自动公开query必须逐次确认，不能用私有gap的deterministic/model改写代替。真实Tavily、当前用户profile/内容、远程模型费用、Keychain/launchd、Windows平台、push、actual reset、production signing、cutover与release均未在本批执行。

最终候选在锁定 Node 24.19.0 / pnpm 10.30.3 下完成同版本全链验收：根 `pnpm test` 中 Core 381 个文件/2517 项通过、Control Center 86 个文件/528 项通过，六 connector 与 shared bridge 同门通过；`pnpm test:coverage` 完整退出0，critical coverage 5/5、30个有效 alternate owner；strict typecheck 与 source quality 通过（1710个格式文件、1049个lint文件、9个门自测）；restore schema 8/8，活动0048为176 objects/220 indexes和triggers；portable 为 Core 272 PASS/40平台条件skip、Control Center 20/20、Chrome E2E 5/5、8/8变异；restore 为 Core 151 PASS/8平台条件skip、Control Center 23/23、Chrome E2E 1/1、13/13变异。全局不变量门完整退出0：28/28规则测试、146个可执行对抗行为文件、544/544变异被杀死、48个活动migration、882个依赖文件/4083条边/355条workspace边，且0 SCC、0 GET写入、0 legacy、0继承和0大文件违规。完整浏览器E2E为104 PASS、9项既有Windows-only条件skip、0 fail；根性能门完整退出0，其中1万Cognition级联确认p50/p95/p99=839/968/971ms、RSS 159MiB、投影lag 566ms，均低于1300/1600/1800ms、192MiB与800ms门槛，并保留30万Source、20万Hive及真实Chrome等既有分母。该级联以一次owner操作只推进一次水位并投递一个content-free operation receipt，未保留逐revision收据或诊断旁路。

## 14. P5-06B 安全外部证据闭环施工事实

本批从产品 `86768f5cf8de0cd03a93c7ebde68f6379989bb51` / tree `39eae849941bbc13828301aed03c2b6423fc7a84` 与蓝图 `eceb43d465d6d9a278e4aa56f7741ded8ded7d2c` 开始。`0049_p5_external_evidence_operation.sql` SHA-256 为 `fd58ab5d2d5d71507960a0357eac9295dadb95cdcbb78a7e93a0d4c5ee9d67f6`，restore 分类 SHA-256 为 `a590b343f27e095a3228e7a6851c00741231887afcf757519624b9a0a15f869f`；P5-M7 对应 0049，Connector 保持 v15。06B 结果提交/tree 与本记录摘要只由蓝图 manifest 的 `local_slice_receipts["06"]` 单向登记，本文件不预写自身 commit。

| 用户结果 | 现役 owner 与实际 consumer | 必须删除或不得存在的旧路径 |
| --- | --- | --- |
| 已确认的公开查询可单独启动且有界执行 | SourceEvidence 在本地 operation/claim 中冻结 exact gap、query plan、授权、profile 与预算；每次 search/fetch 先原子保留最坏额度和持久 `SEND_INTENT_DURABLE`，随后才可离开 SQLite 调用。双 worker、同 causal root、重试、额度复核与恢复均沿这一 owner；两次 Tavily send intent 是整个 operation 的上限，未知发送只 `RECONCILING`，绝不重发或换 key | 不建通用 job、第二预算、第二 operation owner、失败后自动切 credential 或联网 Context；未发送 reservation 在失效/失败时释放，已发送或未知按冻结 cut 保守结算 |
| 公开网络输入只以受控数据进入产品 | 生产仅有 Tavily Basic Search 与受保护公开网页 fetch 两个窄 adapter；公共 HTTPS transport 对 URL、DNS 全部 A/AAAA、固定目标地址、TLS peer、redirect、时间/字节上限逐跳校验。合成安全 server 仅由测试显式注入，生产拒绝 loopback；fetch 不继承浏览器 Cookie、Agent 或 Tavily 凭据。抓取前同源 robots 检查覆盖每个 redirect path；首版只有来源明确声明 CC0、未禁止保留、UTF-8/媒体/压缩比/字节均合格的页面才进入现役 Office worker 解析，外部内容不进入命令或 policy dispatcher | 无通用 provider registry、代理/SDK 绕道、全局 fetch、跨源 redirect 默许、第二 parser runtime、真实 Tavily 测试伪绿 |
| 网页证据与搜索元数据分离 | SourceEvidence 先保存 title/URL 与包含 snippet 的 metadata digest，snippet 正文不落库；只有受控抓取成功、可读且允许摘录时才创建 `WEB / WEB_FETCH_V1 / READABLE_WEB_DOCUMENT_V1` Source、Revision、Representation 和 exact EvidenceSpan。source receipt 保留 canonical URL、时间、作者/发布方、内容 hash、来源声明 `DECLARED_CC0`、保留类别与到期时间；镜像/转载按 provenance group 折叠，不以 URL 数量计独立证据 | snippet、provider rank、不可读/受限内容不成为 Evidence；operation/attempt 不复制正文；删 Source 时不能从历史搜索结果恢复内容；公开可读不能冒充许可 |
| operation 与缺口各自诚实结算 | SourceEvidence 先结束 transport aggregate；Cognition 随后只用当前合法 Source cut 和独立 `EXTERNAL_EVIDENCE_RELEVANCE` 模型用途生成 relation candidate，结构化覆盖才推进 gap。Round2 由确定性不足原因与 Round1 result-set digest 约束，最多两轮；终局不足只关闭当前 causal root，不把零结果推成反证，也不递归自动重开。Web 来源不能直接把判断标准提升为 current | 不以 `COMPLETED` 代签 `ADDRESSED`，不让模型摘要或同一 provenance 多 URL 扩票，不用另一个 gap owner 或自动 Action 解决缺口 |
| 用户可见且能恢复的完整路径 | Control Center 展示受保护公开问题、目的地、预算/费用未知状态、operation 与 gap 两种状态、独立已抓取来源组、结果及抓取时保留类别；终态 operation 仍可刷新独立 gap。Sources Inspector 显示 Web Source 的来源、授权、保留及到期信息。当前计划、Round2、已结算结果在重新打开后仍可读取 | 不把过期 UI 快照显示成最新 gap，不把历史 fetch receipt 冒充当前可读 Source，也不以成功 HTTP 响应显示空白完成卡 |
| 撤权、删除和恢复不复活外发 | 关闭开关或撤权阻止新 send/fetch；已接受 cut 独立结算，删除水位阻断迟到正文。backup/portable 仅携合法 canonical Web Source；operation、lease、key、预算与发送意图不便携，restore 后重新过 tombstone/permission/profile/budget barrier，未知 intent 不重放。到期 Web 正文由 SourceEvidence 原 owner 清理 | 不自动启用导入 profile，不从 portable 恢复在途请求，不把 content-free receipt 当作正文缓存 |

复核中发现并在原 owner 修复了两项边界：最初只检查HTTP `X-Robots-Tag: noarchive`，现在每跳抓取前同源校验robots，且对HTML meta robots、媒体/UTF-8、压缩比、附件及响应大小 fail closed；最初把“公开可读”误作许可，现首版只有来源明确声明CC0才入可读正文，未声明者只保留metadata，SQLite与Inspector均使用`DECLARED_CC0`而不冒充权利验证。合成TLS server 覆盖安全允许与拒绝路径，不把真实站点规则假定为已验证。

最终同一产品源码候选在锁定 Node 24.19.0 / pnpm 10.30.3 下完成：`pnpm build`、strict `typecheck`、`check:source-quality`（1737格式文件、1066 lint文件、9个门自测）、根 `pnpm test`（Core与六connector/bridge、Control Center 86/86文件和535/535测试）、完整`test:coverage`（critical 5/5、30个有效 alternate owner）、`test:e2e`（105 PASS、9项既有Windows-only skip、0 fail）、`test:p2-portable`和`test:p2-restore`（含真实加密archive→staging restore与Web Source不复活operation/授权/信任）、根`test:performance`、`check:p2-restore-schema`（8/8、187个对象/231个index和trigger）与`check:p1-global-invariants`（146个对抗行为文件、544/544变异）均完整退出0；`git diff --check`为零。浏览器整链实际从UI经HTTP、Core/SQLite、合成Tavily与安全网页抓取到Web Source及gap `ADDRESSED`，不是孤立mock绿。性能原分母包括30万Source exact index p95约6.89秒、Sources投影p95约20.82秒、联合约27.97秒、1万级联确认p95约957毫秒、20万Hive冷收敛p95约4.63秒、Chrome网页5/5，均未放宽阈值。

本片只在隔离合成数据与测试HTTPS server上验证本地全链，父P5-06因此仅记`IMPLEMENTED`。未调用真实Tavily、未读取当前用户profile/内容，也未代签远程模型、Windows/macOS平台、真实用户收益、push、cutover或release；P5-07尚未开始。06B产品结果提交/tree及本记录digest由蓝图manifest单向绑定，不在本文件自引提交。

## 15. P5-07：受限决策支持交付与V1/V2策略兼容

本片从产品`c5d97a01258307cf8015d8c27bad7c7cff29ea83`和蓝图`690dc5a609014b0d7521da45ddf51dc56b904b40`开始。P5-M8落实为`0050_p5_decision_delivery_policy.sql`；Connector继续为v15。结果提交、tree和本文件SHA-256只在蓝图manifest的`local_slice_receipts["07"]`登记，避免本文件自引用。

| 用户结果 | 现役owner及完整链路 | 必须删除的旧路径或归零证据 |
| --- | --- | --- |
| 一次性低风险自动调节包络 | UserControl原子保存exact USER批准Source和不可变包络revision，冻结cadence/depth上限、auto允许位、共享干预预算revision和digest；默认QUIET/COMPACT且无auto。新批准用generation及P5/feature revision CAS；撤销和收窄即时压住有效交付。设置开关、formation、review、search仍独立 | 无第二permission、通用工作流或暗含费用授权；旧P4 target继续逐次USER批准；包络不改标准、query、provider、Action或Agent开关 |
| 只从真实交付与明确反馈学习 | AgentRuntime的Run/Exposure/handoff、Context Pack/block及renderer receipt与Cognition canonical UserReferenceFact/signal由Evolution仅存ref归因；Source正文不复制。三条不同session、两项标准、至少两条正向或希望更早反馈构成训练集；冻结之后的新session和不重叠refs才可充当独立holdout。沉默、handoff、render和重放都不扩正向分母 | 无第二feedback owner、nudge表复用或仅凭UI曝光升频；已用于一次upward授权的归因不会再用 |
| 有界V2激活及即时回退 | Evolution独立target`DECISION_SUPPORT_DELIVERY_V1`一次只改一个字段，真实evaluation PASS后在同事务重核包络、授权、budget、policy CAS、Source/Run/standard/grant及QA绑定，写唯一active pointer和新observation。共享每周一次干预预算下，策略有效期与Pack收据保留期分离：已通过的active/previous可在Pack自然到期后继续依靠仍有效的Source/Run/standard/grant；新候选的训练和holdout必须使用未过期Pack，不继承旧候选的过期Pack依赖。明确伤害立即回退；合法V1/V2 previous可恢复，否则BASELINE | 无候选伪造holdout、第二策略状态机、过期Pack作为新训练事实、超包络升级或绕过失效依据的回退 |
| 不改写P4历史并保持用户可见 | 单一versioned decoder读V1/V2；迁移不重写V1 candidate/evaluation/approval/active/previous/observation字节和指针，首个真实P5 candidate自然写V2。Control Center展示包络批准/撤销、候选与评价细节，Context仅渲染已有受控判断支持block；未知version、残缺授权或损坏tuple fail closed而不阻断普通Context | 无历史C2/E2/A2迁移、V1业务fallback、旧bundle双写或观察窗口重计；旧P4 renewal的exact USER授权仍保留原语义 |

复核与修复直接落在原owner：一是30天Pack收据与共享7天干预节奏使后续升频几乎不可达，现区分“历史已通过策略的自然收据到期”与“新候选需要现存Pack”；合成时间推进到第二轮训练/留出、NORMAL激活、降权及伤害回退均实跑。二是新授权视图最初错误要求P4续期candidate与evaluation target相等，已恢复P4 exact USER批准的原合同，同时继续严格限制P5自动授权target。三是旧清理测试的假digest不满足0050真实schema约束，已修测试数据而未放松约束。四是留出集单测中“重复session”样本同时早于冻结时点，使session门假绿；已把时间、session、signal、同evaluation回声及非明确反馈样本拆成独立反例，并在隔离副本完成6/6个P5-07生产变异首杀。五是旧外部证据HTTP整链测试把`runDueNow()>0`错当指定operation已结算，coverage并发暴露gap仍`OPEN`；现有界等待同一operation的`COMPLETED`及exact gap的`PARTIALLY_ADDRESSED`，保留settlement和模型次数断言，不修改生产结算逻辑。六是P1 Hive性能夹具在构造20万节点后额外映射20万个ID作为返回值，但所有调用者均忽略该值；已删除死输出，保持20万节点、30次增量及512MiB原阈值，目标用例修复后通过。七是QUIET模式原先只检查最高排序标准的material need，可能遗漏同一shortlist中另一条有真实反例或开放缺口的标准；先补失败反例，再由同一Context selector优先选择有material need的标准，维持最多2条标准和原输出预算。历史V1迁移测试在同一数据库核验零改写、真实V2激活、未知版本/授权损坏fail closed及可回退。

整仓性能总门属于P5-08完整机制验收，本片提前试跑但未取得PASS，不冒充P5-07完成证据：旧portable全程RSS门在30次cut后两次约539—541MiB超过512MiB；曾试验把归档峰值与cut峰值分开测量，但这会改变原全程分母，故已撤销该试验并保留原门。旧P1 Source 10MiB HTTP导入30次隔离样本的事件循环lag上限75ms，在不同试跑分别出现冷导入81.03ms和热导入75.98ms；冷导入另一次为43.84ms。没有调高阈值，也没有把间歇绿灯当作稳定通过。P4 Evolution目标性能门2/2通过；上述整仓性能红灯及相关旧门波动须在P5-08按根因继续处理。

最终候选在锁定Node 24.19.0 / pnpm 10.30.3下完成非P5-08整仓性能的本片验收：完整`pnpm test`为Core 393个文件/2628项通过、Control Center 86个文件/537项通过，六connector与shared bridge同门通过；完整`pnpm test:coverage`退出0，critical coverage 5/5、30个有效alternate owner；strict `typecheck`及`check:source-quality`通过（1757个格式文件、1080个lint文件、9个门自测）。完整Chrome/Chromium浏览器E2E为106 PASS、9项既有Windows-only条件skip、0 fail，包含包络批准、收窄、撤销、判断支持受控展示、外部证据、备份恢复及320px/200%布局。`check:p1-global-invariants`完整退出0：146个可执行对抗行为文件、550/550个变异被杀死（含本片6个）、50个活动migration；`check:p2-restore-schema`为8/8、190个对象/233个index与trigger。最终源码候选的`test:p2-portable`完整退出0，浏览器5/5、8/8变异；`test:p2-restore`完整退出0，13/13变异；P4 Evolution目标性能2/2通过。上述回执不替代整仓根性能门，也不代签真实平台或用户结果。

本片仅为隔离合成数据上的本地产品能力；未取得真实Tavily/模型费用、当前用户内容、平台、push、cutover、release或用户收益证据。P5-08仍是独立下一片，不以P5-07局部测试冒充其全机制验收。
