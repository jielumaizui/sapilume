# Sapilume P5 执行记录

> 当前执行投影：`P5_01_IMPLEMENTED / P5_02_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0043 / CONNECTOR_V15`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v8","currentSlice":"P5_01_IMPLEMENTED","nextSlice":"P5_02_NOT_STARTED","migrationRange":"0001-0043","connectorContract":"CONNECTOR_V15","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02":"NOT_STARTED","03":"NOT_STARTED","04":"NOT_STARTED","05":"NOT_STARTED","06":"NOT_STARTED","07":"NOT_STARTED","08":"NOT_STARTED","09":"NOT_STARTED"}}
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
| 02 | Evidence proposal、准入、成熟度、关系与基础 EvidenceGap | NOT_STARTED | 未建自动提取、provenance fold、relation 或 EvidenceGap owner |
| 03 | DecisionSituation、统一 Context selector 与诚实 presentation | NOT_STARTED | 未建 DecisionSituation、DecisionSupportBlock 或 presentation receipt |
| 04 | exact 自然语言反馈、UserReferenceFact 与 outcome 分离 | NOT_STARTED | 未建 judgment signal、UserReferenceFact 或 outcome 归因路径 |
| 05 | 主动复盘、answer-first 与 finding→gap | NOT_STARTED | 无 review opportunity/finding、answer capture、worker 或 UI |
| 06 | EvidenceGap 驱动的安全外部证据闭环 | NOT_STARTED | 无 Tavily credential、quota、request、result、Web Source 或 remote data-use consumer |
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

fresh schema 现为 162 个对象、190 个 index/trigger；restore 分类 SHA-256 为 `3344f827c1e20c77cc6bec1e11f70534d1f2aea55ce8eb5d2038dd91d8204f30`。P5-M1=`0043/APPLIED`；P5-M2—M8 全部保持 `PENDING/null`。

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
- 下一切片固定为 P5-02。开始前必须重新读取当前架构、P5 设计/计划、本记录与蓝图 manifest；不得把 P5-01 的 proposal companion 扩成预建 review/search 引擎。
