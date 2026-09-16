# Sapilume P4 执行记录

> 当前执行投影：`P4_02_IMPLEMENTED / P4_03_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0038 / CONNECTOR_V15`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v7","currentSlice":"P4_02_IMPLEMENTED","nextSlice":"P4_03_NOT_STARTED","migrationRange":"0001-0038","connectorContract":"CONNECTOR_V15","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02":"IMPLEMENTED","03":"NOT_STARTED","04":"NOT_STARTED","05":"NOT_STARTED","06":"NOT_STARTED","07":"NOT_STARTED","08":"NOT_STARTED","09":"NOT_STARTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

> 本文件记录 P4 产品施工的实际进度与证据。设计真值为桌面蓝图中的 P4 详细设计修订 3；执行顺序为同日 P4 实施计划。计划、旧候选测试和文件存在不等于功能已实现。

## 1. P4-00 冻结起点

| 对象 | 本次核对结果 |
| --- | --- |
| 施工授权 | 用户于 2026-09-16 要求按桌面 P4 设计和计划顺序实施普通产品代码；真实用户对象、远程费用、平台实测、push、cutover、production signing、release 仍分别授权 |
| 产品仓 | `/Users/zhuwei/sapilume`，`main`，起点 `55de43a53d95b41bf78a1a01b5d58741ff6670f4`；起点工作树干净 |
| 蓝图仓 | `/Users/zhuwei/Desktop/sapilume系统蓝图`，`main`，起点 `3df723a1c338ebc61fc0a89936c6bcb120603c33`；起点工作树干净 |
| 详细设计 | `02-P4详细设计/2026-09-16-Sapilume-P4受控Evolution与产品成熟度详细设计-v1.md`，SHA-256 `c856b1faa7a07ac68488e87e1b95a1c1ae932e9f9aa71b5d96523c1a80074e57` |
| 实施计划 | `03-P4实施计划/2026-09-16-Sapilume-P4受控Evolution与产品成熟度实施计划-v1.md`，SHA-256 `c3144263f2a25062a0dacb1c60c99da47eeaa7b86d9cb2349e2ad6b3e7fe9d42` |
| 活动产品合同 | `sapilume-global-v1` 迁移 `0001—0036`；Connector v15；P4 前向迁移预留 `0037—0041`，仅随真实 consumer 落地 |
| 锁定工具链 | 已发布 Node.js `24.19.0` 与 pnpm `10.30.3`；两个版本命令均 exit 0 |
| 起点 standing 门 | 原 `check:p2-standing --blueprint-root /Users/zhuwei/Desktop/sapilume系统蓝图` exit 0：34 pass、1 个显式 Windows 条件 skip；蓝图根 receipt 的 HEAD 为 `3df723a` |
| P3 前提 | 蓝图记录用户声明 P3 的 macOS/Windows 验证与安全闭合，本轮按计划进入 P4；现有产品 standing 和历史平台回执不改写、不拿不同 SHA 证据代签 P4 |

本轮目标是完整五表面的受控 Evolution 慢环及产品成熟度：真实事实自动产生候选、独立评价、用户逐次批准、正常业务消费、观察/回退、下一代。Context 先形成完整闭环，再按计划接 Cognition guidance/失败重试、Sapilume LLM 路线与提示频率。Action 无真实外部写需求，不建空实现；Mnemos 只通过现有中立文件导入。六 native Agent 的既有能力保留。

## 2. 顺序和当前状态

| 顺序 | 切片 | 状态 | 事实边界 |
| --- | --- | --- | --- |
| 00 | 启动与冻结起点 | IMPLEMENTED | 完成双仓、设计、schema、wire、工具链与起点 standing 核对；随首个完整功能切片提交 |
| 01 | 反馈、Context 保护与解释 | IMPLEMENTED | schema 0037、原 owner 读写链及 Run Inspector 已落地；本节记录本地切片验收 |
| 02 | 首个完整 Context Evolution 闭环 | IMPLEMENTED | 0038、真实反馈→候选→盲评→批准→下一Run消费→观察/回退、两代与续评、删除/恢复已通过本地验收；平台验证仍独立 |
| 03 | 完整 Context 对照/远程执行/shadow | NOT_STARTED | 需 02 完整通过 |
| 04 | CG guidance 与失败重试预算 | NOT_STARTED | 需 03 完整通过 |
| 05 | UC 上的 LLM 路线 | NOT_STARTED | 需 04 完整通过 |
| 06 | 提示频率与整包生命周期 | NOT_STARTED | 需 05 完整通过 |
| 07 | 产品成熟度与界面完整性 | NOT_STARTED | 需 06 完整通过 |
| 08 | 完整本地验证与交付 | NOT_STARTED | 需 07 完整通过 |
| 09 | 当前候选平台回归 | NOT_STARTED | 需 08 与独立平台对象授权 |

## 3. P4-01 change ledger

| 需求 | 原 owner 与真实 consumer | 必须删除的旧路径 | 证明与回退 |
| --- | --- | --- | --- |
| typed 结果反馈、修订、最多 20 Run 关联 | SourceEvidence 的 USER_COMMAND 正文与元数据；AgentRuntime 的 Run link；Run Inspector 读写 | `command_id` 单 Run 唯一及只取一行的 `findLink`；从普通自由文本推断质量标签 | T01：旧 0036 迁移、多 Run 幂等/冲突、CAS 修订、grant→SE→AR 同事务，某 Run 删除整笔失败。0037 forward-only；隔离库可重建，真实数据只走原 backup/restore owner |
| 策略无关的指令/决定/偏好/确认冲突保护 | Context 原 filter-first worker、唯一选择器和 renderer；原 native Context 交付 | 先按总分截断再保护、第二套 preview 排序、QA answer-only 丢整份 list | T02：保护预算/超长行、vector/rerank 顺序、QA 三分支、Search 保持原语义；N 组 native/bridge 回归 |
| 精确 frame/queryBinding 与有界 Pack 保留 | Context Pack repository/维护 participant；AR B 事务与 Inspector 阅读 | 无界 purge、仅启动清理、期限只靠物理清理；任何持久临时 query/cwd/hash | T02/T06：提交前所有 frame refs 复核、旧 Pack 无 frame 可读、错 cwd/refresh/晚 Source 明确 UNAVAILABLE、缩短后调大不复活、每量子最多 3 Pack |
| 实际可用 Web 反馈和解释 | 既有 Run Inspector、typed client/session transport/i18n | 空页面、第二 client/cache、草稿持久化与旧响应污染 | T07：真实 HTTP/Core/SQLite/Web，中英、键盘、切换目标后草稿和响应隔离 |

P4-01 迁移仅建当片真实 consumer 所需对象；现役 schema、restore 分类与 standing 检查按 0037 同步。首次真实浏览器运行暴露构建顺序错误：应用构建覆盖了稳定 runtime 产物；按既有 `build`→`build:stable-runtime` 顺序重跑通过。保留期反例的首次失败来自测试 fixture 把 Pack 的创建时间误认为 prepare 时间；以数据库的真实提交时间建立两天前 Pack 后，原 owner 的期限收紧和读门通过。复核又发现 Source 绑定在异步选择后执行会接受检索期间晚到的 Source，已直接将绑定移到异步步骤前并添加该时序反例。

## 4. P4-01 本地验收与边界

| 范围 | 实际结果 |
| --- | --- |
| G | 已发布 Node 24.19.0 / pnpm 10.30.3：`build`、`typecheck`、`check:source-quality` 全部 exit 0；最终源码变更后重新执行 |
| T01/T02/T06 | Core 九个原owner测试文件共 74/74 PASS；含0036→0037迁移回滚、20 Run/第21个拒绝、CAS、grant/Source/link事务、保护/QA、晚 Source、固定期限与frame提交前复核 |
| Web | Run Inspector 组件 23/23 PASS；`build`后`build:stable-runtime`，真实 Chromium `p3-agent-runs.spec.ts --grep 'specific outcome'` 1/1 PASS，走Core/SQLite/HTTP与原Source阅读 |
| M | `check:p2-restore-schema` 141 objects、160 indexes/triggers PASS；`test:p2-portable`与`test:p2-restore`分别串行PASS，保留原mutation分母；原`check:p2-standing`的P4工作树投影 35 PASS、1个显式Windows条件SKIP |
| N | 六个native connector与shared bridge各包测试，以及Core真实Codex stdio MCP integration PASS；未改Connector v15 |

替代路径归零：D01 的单command单Run约束和单行读取已删；D03 的QA answer-only分支已删；D04 的无界Pack清理改为固定expiresAt读门与每量子至多3 Pack的现有维护lane。D02在P4-01采用现有Context selector的保护优先路径，P4-02/03继续在同一路径加入策略和完整preview；Search仍用原独立consumer分支。P4平台回归、真实远程费用/用户内容、当前用户环境、push、cutover、signing及release均未由本地结果代签。

## 5. P4-02 施工清单

| 用户结果 | 原owner与真实consumer | 必须删除的旧路径 | 主要反例 |
| --- | --- | --- | --- |
| 获准事实自动生成Context候选与冻结cut | SE/AR/CT exact refs，DL用途，EV唯一慢环；改进页呈现 | 任意手填候选、无标签算收益、无授权扫描、第二检索算法 | ≥12独立unit/≥3组、训练与holdout隔离、缺QA输入诚实不足 |
| 用户盲评、逐次批准与下一Run真实消费 | SE判断、UC批准、EV policy、AR A/B和CT唯一selector | 只切EV pointer、旧Run静默取latest、candidate自评自上线 | baseline CAS、同Run refresh、旧token、B并发loser、HARMFUL回退 |
| 生命周期、删除和恢复 | 原DL participant/restore、EV反向依赖与有界清理 | 两participant假完成、只清refs留正文、restore复活策略 | 10k refs量子、反馈修订、grant撤销、到期、四恢复分支 |
| 有限续评和本机shadow | EV同一evaluation/work/观察owner | 新建续评引擎、偷换验证集、shadow多发Hook模型请求 | NEW/RENEW/REQUALIFY、两代新holdout、7天/50unit |

0038已在原Core/SQLite中建立默认关闭、零远程预算的EV programme、候选、冻结评价、unit、依赖、policy、work、观察和回执；DL增加精确EV用途。EV从SE acceptedSeq无正文头、AR Run links及CT Pack/frame组成有界cut，按组冻结8训练/4独立验证，训练最多选择一个相邻Context预算候选。未知、缺QA输入、权限缺失和无质量标签不能充PASS。SE保存盲评正文，UC保存逐次批准；激活后AR冻结policy token，CT同一选择器在下一native Run实际应用，观察HARMFUL会暂停或回退。Control Center的改进页已能授权、评判、批准、查看现役和历史、暂停、回退、发起/取消本机shadow与处理续评。

本片同一路径实现RENEW_ACTIVE与REQUALIFY_SUSPENDED、前代和第二代fresh holdout。DL的Source/Run删除首事务使相关token失效，EV→CT→AR三项Run删除与Source boolean PARTIAL清理按量子推进；Pack期限收紧、Context选择设置、QA资格变化、反馈修订、CG撤回及restore同步失效。普通Source追加修订和CG successor保留历史精确输入，不误伤仍有效的旧cut。历史容量到限时按100条清理未pin的观察、回执、批准、依赖和unit；pin满则明确停止新评价。此前完整测试揭出一个用例把Source删除的首事务失效误认为物理清理已完成；现已改为验证即时暂停、后续量子完成和EV失败次数保持0，复跑通过。

本地验证：`build`、`typecheck`、`check:source-quality`、根`test` exit 0（Core 2234通过/423条件跳过，Web 452通过；六Connector和共享bridge随根命令通过）；0038 restore schema分类154对象/174索引及触发器PASS；`test:p2-portable`、`test:p2-restore`均exit 0，后者13个mutation被杀；P4真实浏览器两条路径2/2 PASS；真实Codex stdio MCP 1/1 PASS。`check:p1-global-invariants`完整exit 0，旧P2 adverse 526/526 mutation被杀，最终静态检查PASS。P2 lifecycle 138通过/5条件跳过、P2 package 18/18 mutation PASS，P3 Run性能叶2/2 PASS。P4性能leaf以真实12 Run Context闭环通过，策略解析p95 0.052ms、同池比较p95 0.509ms、扫描p95 0.416ms、HTTP Inspector p95 2.045ms；Web leaf 30采样p95 339.7ms、最长任务0、首页eager evaluation读取0。计划§12.5完整1000 Run等最终分母留在P4-08。本片不代签完整P4、平台、真实远程费用/用户内容或发行。

跨仓standing首次检查发现根性能命令新增P4叶后，正式Windows串行性能计划尚未收录该叶；已直接扩原计划分母与总时限，`p2-performance-command-plan`及蓝图根专项测试11通过/1个既有条件跳过。完成修正后重新运行完整standing，不把首次失败记为通过。
