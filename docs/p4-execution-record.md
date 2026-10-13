# Sapilume P4 执行记录

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。

> 当前执行投影：`P4_09_IN_PROGRESS / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0042 / CONNECTOR_V15`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v7","currentSlice":"P4_09_IN_PROGRESS","nextSlice":"NEXT_SLICE_NOT_STARTED","migrationRange":"0001-0042","connectorContract":"CONNECTOR_V15","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED","07":"IMPLEMENTED","08":"IMPLEMENTED","09":"IN_PROGRESS"}}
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
| 03 | 完整 Context 对照/远程执行/shadow | IMPLEMENTED | 0039、EXACT_SOURCE/受控输入、两arm远程preview、QA资格、attempt/预算/shadow与退出反例完成本地验收；平台和真实内容独立 |
| 04 | CG guidance 与失败重试预算 | IMPLEMENTED | 0040、真实CG调用事实、guidance提案/对照/批准/消费与失败前缀重试评价、组合续评、删除/恢复已通过本地验收；平台和真实用户内容独立 |
| 05 | UC 上的 LLM 路线 | IMPLEMENTED | 0041、备用B三用途评价、UC原子切换/回退、手工C、restore与本地验收完成；平台和真实内容独立 |
| 06 | 提示频率与整包生命周期 | IMPLEMENTED | 0042、真实展示/明确反馈、NORMAL/QUIET双向、整包续评及本地验收完成；见第9节 |
| 07 | 产品成熟度与界面完整性 | IMPLEMENTED | 原owner的改进旅程、双语离线帮助、容量软提醒、清理与恢复指引完成本地验收；见第10节 |
| 08 | 完整本地验证与交付 | IMPLEMENTED | 第 11 节已记录本地完整门；不代签平台 |
| 09 | 当前候选平台回归 | IN_PROGRESS | 仅 Windows x64 正在施工；第 12 节逐 cell 记录，尚未闭合 |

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

## 6. P4-03 完整 Context 对照、远程执行与 shadow

本片沿原 Context selector/renderer 实现完整 weight、route、optional budget；0039只保存实际 consumer 所需的 Context 模型调用事实与 EV attempt。EXACT_SOURCE 从冻结的 Source revision、USER span、Agent、cwd 重新构造输入；CONTROLLED_NEW 由用户选择已有消息，独立冻结验证 unit，不继承旧 Exposure 质量标签。需要远程能力时，EV 在原 MODEL lane 中先共享一次 query embedding，再由 CT 在同一 SQLite 只读 snapshot 对两 arm 使用原召回、rerank、QA 路径；冻结有界 refs 与资源事实，不持久化 query、cwd 或 query vector。手动创建、取消、续评与受控输入均有原 Web session/CSRF 的 typed API 和实际页面入口。

`EVOLUTION_EVALUATION` 按 LLM/EMBEDDING/RERANKER 的 exact profile、generation、destination 和 grant 校验；已验证备用 profile 可做评价 preview，生产 resolver 仍只取 active。EV 每 claim 至多一个逻辑模型调用，原 CG 在同一 MODEL pass 先执行；attempt 为 RESERVED/SENT/COMPLETED/FAILED/UNKNOWN，跨日预算释放 claim 到下一个 UTC 日，时钟回拨不增加额度。共同 deadline 跨 claim 累计，传输在忽略 abort 的迟到成功上仍返回 timeout，最终 preview 过时不能存 READY。取消阻止后续 egress，已发出的结果按事实结算；崩溃后 UNKNOWN 不自动重发。

CT 原资格 owner 将具体 policy payload、算法版本、QA mode 与 provider 指纹纳入 qualification。候选使用 exact 已验证资格，Run 快路径读取当前资格与 EV 有效性 token；激活和恢复仍逐项复核 Source/Pack/权限。QA 资格到期暂停后，须对同 payload 重新合成资格并由用户显式恢复；provider 漂移会拒绝。隔离 Core 全链以 12 个原生 Run 与反馈形成冻结 cut，执行 4 次 EV 资格、12 次共享 embedding 和两 arm 各 12 次 QA；20 次每日预算在次日继续，所有合格 QA 结果保留 evidence 引用。另有 23 天后的 fresh holdout 续评、删除后失效与重新准入反例，均只使用临时数据库及合成模型响应。

shadow 只在正常 Run 捕获既有结果，不额外从 Hook 发模型请求；之后由同一 EV MODEL work 做独立 preview。7 天或 50 个真实 unit 达到上限时，待处理/在途 work 有界终结，未完成 attempt 记 UNKNOWN，结果分母区分 total、evaluable、technical violation、unknown 与未判断。Source/Run 删除在首事务让 token 和 shadow 失效，远程晚返不能写入仍有效的结果。页面可阅读计数和失败原因，候选判断、批准、暂停及恢复均仍是独立用户动作。

真实 owner 修复：shadow 捕获补全 Pack/Source 反向依赖；共享模型传输拒绝超 deadline 的迟到成功；策略 Run 热路径避免重复扫描完整 Source/Pack，资格仍由 CT 实时核对；评价详情与受控输入的分页、判断、批准和 shadow 操作已用真实组件交互验证。

| P4-03被替换路径 | 原owner与真实consumer | 归零证据 |
| --- | --- | --- |
| D09 候选QA沿用无具体payload/算法binding的资格 | CT资格receipt；EV评价与Run策略 | 候选结果保存mode/binding/provider指纹，激活和消费重新读取CT exact receipt；同payload重获资格须显式恢复，provider漂移拒绝；无候选generic资格fallback |
| D10 每claim重置deadline或另开模型client/预算 | EV work、CT preview、共享remote transport | remaining budget随work落库；迟到response与最终preview超时都失败；EV attempt与生产CT调用事实分属唯一owner，共用原transport |
| D11 持claim等待预算/人工判断或一claim跑完整评价 | EV ev_work、原MODEL runner | UTC次日`nextDue`、人工判断释放claim；每claim一逻辑调用，CG每pass先于EV；PENDING/CLAIMED shadow到期有界终结 |

| 验收范围 | P4-03 本地结果 |
| --- | --- |
| G | 锁定 Node 24.19.0 / pnpm 10.30.3 的根 `test` exit 0：Core 2274通过/423条件跳过，Web 460通过，六Connector与shared bridge通过；`typecheck`、`check:source-quality` exit 0，Web带coverage分支80.39% ≥80% |
| T04/T06/T07/T08 | 原 Core/SQLite/HTTP 合成全链覆盖EXACT_SOURCE、CONTROLLED_NEW、QA两arm、每日预算续行、同payload再资格与显式恢复、删除及远程晚返；独立反例覆盖三route/weight/budget、160refs、期限/时钟/claim/UNKNOWN、手动命令、shadow 7天/50unit 与CG先行公平性 |
| M | 当前0039 restore schema分类156对象/177索引及触发器通过；`test:p2-portable` 8个adverse mutation和`test:p2-restore` 13个adverse mutation均被杀；0039新旧库升级、事务回滚与restore路径通过根测试 |
| Web/性能 | 稳定runtime构建后P4两条真实Chromium路径2/2；P4性能leaf以真实Core/SQLite/HTTP通过，策略读取p95 0.106ms、p99 0.226ms（门限5/10ms）；入口gzip 143358/143360字节 |

这些结果只证明本机隔离合成数据和测试模型响应。真实远程费用/用户内容、当前用户Agent profile、平台候选、用户视觉签收、push、cutover、production signing与release仍各按原授权边界处理。下一命令按计划§8进入P4-04：先在原CG operation/model-call owner完成0040事实、冻结binding和只读preview，再接guidance候选与真实失败序列的重试预算。

## 7. P4-04 Cognition guidance 与失败重试预算本地闭合

本片目标按计划§8固定：从获准纠正生成具体guidance，由原interpretation消费；仅用真实完整失败序列比较1—3轮的重试cap。施工顺序为0040与CG真实事实/只读preview、EV提案和独立评价、重试前缀比较、同一整包的批准/消费/观察/恢复及界面。P4-04已完成本地切片验收；在本片闭合时P4-05尚未开始。

| 必须删除的旧路径 | 原owner与真实consumer | 退出证据 |
| --- | --- | --- |
| D12 每次retry读取当前配置/profile/guidance，成功后仍追加解释轮 | CG operation/模型prepare与原interpretation | 创建时冻结有效cap，首次prepare冻结模型与输入；成功仅apply，失败按已发生轮次推进 |
| D13 新调用usage恒null、仅终态call汇总HTTP attempt | 原CG adapter、model-call及operation附属attempt事实 | 每次发送前记录占用，失败保留已知usage与UNKNOWN；新call真实reported tokens及完整性，旧null仍为历史unknown |
| D14 prompt复制或preview写CG head/coverage/index | CG唯一prompt builder与只读preview，EV仅持结果refs | 固定安全规则不被guidance覆盖；preview零业务效果；训练来源删除清asset正文并失效 |

本片已按原owner完成0040与两种真实consumer。CG operation创建时冻结策略与失败重试上限，首次prepare冻结exact模型、输入和时间；每次HTTP发送在CG attempt表占用并结算已知用量，崩溃未终态保留UNKNOWN。唯一prompt builder承接production、synthetic smoke与只读preview；首次成功直接apply，临时失败才按冻结上限续轮。EV只读获准纠正与完整终态失败序列：guidance由明确勾选的CORRECT、独立训练/验证cut及真实远程proposal生成，经两arm preview和用户盲评后批准；重试候选只用相同输入绑定的真实前缀证明收益，删掉较高cap的实际晚轮恢复会FAIL，未发生的更高轮次记CENSORED。批准后原CG消费该bundle，观察、shadow、续评、删除与重新取得资格沿原EV/DL/UC owner运作，不新增第二模型client或状态机。

真实组合链覆盖guidance批准→在该guidance下用13条完整CG失败/成功序列批准2轮cap→在同一完整bundle下以13条新序列续评guidance和retry→用户判断/再批准→下一CG真实使用→三次明确纠正触发退回上一代→删除原guidance训练Source立即暂停并清除asset正文。纯retry链另覆盖新证据续评、Source删除后的重新取得资格、零远程预算shadow、晚轮恢复反例和用户max_rounds变化。真实浏览器从13条Core/SQLite CG操作产生失败证据，批准后下一条失败命令确实只产生2轮、6个HTTP attempt事实；另两条P4 Context/授权浏览器旅程保持通过。

| P4-04 验收项 | 当前实测结果 |
| --- | --- |
| G/F局部 | 锁定Node 24.19.0 / pnpm 10.30.3；根`test` exit 0：Core 347文件通过、16条件跳过，2314通过/423条件跳过；Control Center 70文件、463通过；六Connector和shared bridge通过。`typecheck`、`check:source-quality` exit 0。 |
| T05/T06/T08 | CG attempt/部分usage/崩溃孤儿、真实proposal、两arm只读preview、9attempt上限、独立用户判断、相同bundle续评、late recovery回退、Source清除和restore回归由Core/SQLite集成及原owner单测覆盖。 |
| T07 | 稳定runtime构建后，`p4-cognition-retry.spec.ts`、`p4-evolution-lifecycle.spec.ts`、`p4-evolution.spec.ts`真实Chromium 3/3通过；浏览器前置Google Chrome没有fallback。 |
| M | `check:p2-restore-schema`：158个分类对象、182个索引/触发器通过；`test:p2-portable`通过且8/8原变异被杀；`test:p2-restore`通过且13/13原变异被杀。 |
| I | 完整`check:p1-global-invariants`最终exit 0：原adverse behavior、526/526 mutation杀变异及末尾P1静态检查均PASS。五处旧mutation定位已在原测试owner重锚，CT提交检查器识别现役policy digest参数并以新反例确认错误提交值仍会失败。 |
| 性能 | 根P4 Context性能leaf仍通过，策略读取p95 0.177ms、p99 0.233ms；当前叶只覆盖Context，P4-08按计划扩至五个consumer与完整1000 Run分母。 |

首次浏览器复跑曾因根`test`的干净构建移除`stable-runtime`而在fixture启动时ENOENT；执行既定`build:stable-runtime`后原三条测试3/3通过，没有放宽断言。全局门第一轮将526个变异全部杀死，但末尾静态检查器未识别CT现役`isCurrent(..., policyPayloadDigest)`调用；修正检查器并补正确/错误提交值反例后，完整命令第二轮以526/526及末尾静态PASS返回exit 0。真实远程费用/用户内容、当前用户Agent profile、平台候选、用户视觉签收、push、cutover、production signing与release均未由本机合成结果代签。

## 8. P4-05 原 UC 上的 LLM 路线

本片目标按计划§9固定：用户保留手工 active A，添加最多两个备用模型；B 经合成 smoke、exact 用途授权和每个已启用用途的独立评价后，才可由 EV 批准并在原 UC 事务中切入。手工选 C 始终优先；退化时只恢复具体合格的上一模型或手工基础模型。0041 只为原 UC、CG、CT、EV 和 AR owner 增加这一真实路线所需事实，没有新业务状态 owner。

| 必须删除的旧路径 | 原 owner 与真实 consumer | 归零方式 |
| --- | --- | --- |
| D15 role GET 用 latest-pending 覆盖 active、Settings 单卡协议 | UC ModelProfileService、Settings | active 与至多两个备用分开列示；新备用以无 profileId 创建，exact ID 编辑、smoke、授权、移除；生产 resolver 只读 active |
| D16 EV 另存 active、先 UC 后 EV 两事务、任意 retired fallback | UC activation provenance 与 EV 批准/策略 | 同一 SQLite 事务核验 CG/CT busy 并切换 UC/EV/approval/owner refs；回退只接受同代次、凭据与授权仍有效的 exact 已批准模型 |
| D17 继承路线丢 UC origin、restore 将 EV active 当手工基础 | UC 手工基础与 EV bundle lineage、SAPBK02 restore | Context 子 bundle/续评承接原 EV 来源；手工 C 暂停 EV；恢复按当前安全快照保 C、从 B 回 A、失格 A 留无 active、空目标不激活 archive 候选 |

备用 B 在评价前不进入生产。EV 冻结 A/B 的 generation、credential、destination、用途授权与实际调用事实；当前启用的 interpretation、consolidation、Evidence QA 各取 8 条训练和 4 条独立验证，整体不超过 100 条，并保留训练依赖。QA 另走真实获准 query 的两臂 preview；EV 实验 attempt 只由 EV 计量，CG/CT 正常消费事实仍归原 owner。已冻结的旧 Run 仍可读取历史 Exposure；全局模型切换后旧 Run 的新 Context refresh 明确拒绝。

切换和恢复前在原事务检查旧 profile 绑定的 CG 非终态操作与 CT 在途 prepare/QA；忙碌返回 `MODEL_ROUTE_BUSY` 和原操作身份，不写 UC、EV 或成功回执。用户撤权、删除、暂停和手工变更立即阻止新 token/egress。A→B 后新增 Context bundle、完整续评和暂停后的重新取得资格都保留原 UC 来源与训练血缘；同一 B 的子 bundle 不退役/重新激活 B。Source 删除会使依赖它的评价与 A/B/C 历史 token 同时失效。

| P4-05 验收项 | 当前实测结果 |
| --- | --- |
| G/F 局部 | 锁定 Node 24.19.0 / pnpm 10.30.3；根 `test` exit 0：Core 350 文件通过、16 条件跳过，2338 通过/423 条件跳过；Control Center 70 文件、469 通过；六 Connector 和 shared bridge 通过。`typecheck`、`check:source-quality` exit 0。 |
| T06/T08/T09 | 原 UC/CG/CT/EV/AR 组合测试覆盖 A→B、三用途独立评价、Context 子 bundle/完整续评、busy 零写、旧 Run refresh 拒绝、手工 C、Source 删除、B 凭据缺失及 A 凭据缺失；SAPBK02 七个反例覆盖 C 保留、B→A、无 grant/凭据则无 active、空目标和损坏来源行拒绝。 |
| M | 0041 restore schema 分类 160 对象、182 索引/触发器通过；`test:p2-portable` exit 0 且 8/8 原变异被杀；`test:p2-restore` exit 0 且 13/13 原变异被杀。 |
| Web | 完整 `test:e2e` exit 0：真实 Chromium 96 通过、9 条件跳过；包含备用 B 保存/smoke/重载、原 Settings CAS、便携恢复、P4 Context/CG 真实浏览器链。 |
| 性能 | 原 P4 leaf 在真实 Core/SQLite/HTTP 的 12 Run Context 闭环外增加 active A+verified B 模型路线读取：30 次采样 p95 0.757ms、响应 1818 bytes、零额外模型调用；完整 1000 Run/五 consumer 分母仍在 P4-08。 |
| I | 完整 `check:p1-global-invariants` exit 0：原 adverse behavior、526/526 变异被杀，末尾静态全局检查通过。 |

在 P4-05 闭合时，P4-06 提示频率与整包生命周期尚未开始；真实远程费用/用户内容、当前用户 Agent profile、平台候选、用户视觉签收、push、cutover、production signing 与 release 均不由本地合成结果代签。

## 9. P4-06 真实提示频率与整包生命周期

本片沿原 EV、SE、DL、UC 与 Control Center owner 完成。0041 的 EV target CHECK 无法容纳第五个真实 target，因此 0042 前向迁移在原候选、评价和观察表扩充 `IMPROVEMENT_NUDGE_V1`，保留已有外键和历史行；没有通知服务、第二策略 owner 或额外远程调用。提示只在改进页实际进入视口后确认展示，重复确认保持同一展示 ID。明确反馈作为 SE Source 修订，页面按钮同时说明这份反馈将用于本次改进分析，原 DL 在同一事务授予该 Source 的 exact EV 用途；沉默、仅 eligible、关闭页面都不产生好坏标签。

NORMAL 每 7 天最多 1 次，QUIET 每 14 天最多 1 次，用户 OFF/QUIET 上限优先。至少 3 次不同日期的真实展示与明确反馈形成 2 条训练、1 条独立验证；NORMAL→QUIET 需要重复 TOO_FREQUENT，QUIET→NORMAL 需要重复 NORMAL_BETTER，漏必要提示只触发安全回退，不作训练样本。批准后下一次 eligible 展示才使用新频率；风险、失败、暂停和 NeedsAttention 仍由原页面及原 owner 呈现。观察至 30 天或第 3 次真实展示先到，只有至少两次明确更合适且无漏必要提示才标 HELPFUL，其余保持 INCONCLUSIVE。晚到的漏必要提示会沿候选血缘定位当前仍生效的 QUIET 版本并回退，已结算观察不会屏蔽安全信号。

续评继续使用原 EV 三 intent 与整包 CAS。nudge-only 用 3 条新展示专用 cut；包含 Context、CG guidance/retry 或 LLM route 的整包仍分别满足每个非默认 consumer 的门与 union≤100，不能用提示评价代替任务质量。QUIET 49 天仅为容纳 14 天间隔下的新展示，NORMAL 与其他 component 仍受自身 30 天及更早 Source/Pack 期限限制；混合 QUIET bundle 若到期前收不齐新展示会暂停并从用户基础重新取得整包资格。重新取得资格明确保存 2 训练/1 验证划分，继承训练来源仍须可用。RENEW 只记 CONTINUATION_ACCEPTABLE，不重新捏造收益。

评价结果把独立 WIN/LOSS 的数值预测误差、TIE/BOTH_BAD/UNKNOWN 分母分开。只有候选在验证前冻结数值预测才计算 Brier 和偏差；目前真实 producer 冻结的是 NOT_ESTIMATED，页面诚实显示不可计算。可靠性图至少需要跨评价 20 条不重复二元判断，分 5 个固定概率区间；nudge 不计任务校准。

| 必须删除的旧路径 | 原 owner 与消费 | 归零证据 |
| --- | --- | --- |
| D18 把 eligible、沉默或关闭页面当正面评价 | EV 提示展示、SE 明确反馈与 DL exact 用途 | 仅可见后的幂等 ack 计展示；只有绑定 Source revision 的明确反馈进入冻结 cut，旧时间提示不再推断满意度 |
| 只续评已有任务 consumer 或把新提示成功顶替失败的其他 consumer | EV 单一整包续评/恢复与 UC 批准 | 混合 retry+QUIET 的真实 13 条新 CG 序列缺新提示时拒绝部分续评、到期暂停；各 consumer 专用门和总 100 unit 在原评价路径执行 |
| 观察 HELPFUL 后或续评后忽略旧提示的晚到漏报 | EV 观察与 policy 回退 | 同一旧展示反馈修订使当前 QUIET 策略退回基础，当前评价失效；无需新策略 owner |

| P4-06 本地验收项 | 当前实测结果 |
| --- | --- |
| 功能与回归 | 锁定 Node 24.19.0 / pnpm 10.30.3；串行根 `test` exit 0：Core 354 文件通过、16 条件跳过，2352 通过/423 条件跳过；Control Center 70 文件、469 通过；六 Connector 与 shared bridge 通过。nudge 的跨日、双向、两代、重启幂等、到期重获资格、晚到漏报及混合 retry 整包缺提示证据的反例均在真实 Core/SQLite owner 链验证。 |
| 浏览器、构建与源码 | 最终 `build`、`typecheck`、`check:source-quality` exit 0；真实 Chromium P4 相关 3/3。首个提示来自真实 Context 评价；第二候选仅在隔离测试库构造，用于验证同一页面连续两次展示 ID 与明确反馈落库；用户提示上限、Context 与 CG 既有路径同时通过。 |
| 迁移与恢复 | 0042 restore schema 分类 160 对象、183 索引/触发器通过；`test:p2-portable` exit 0、8/8 变异被杀；`test:p2-restore` exit 0、13/13 变异被杀。 |
| 性能 | 原 P4 真实 Core/SQLite/HTTP leaf exit 0：30 次采样的 policy p95 0.143ms、Context compare p95 0.242ms、scan p95 2.988ms、Inspector p95 0.835ms/6478 bytes、模型路线 p95 0.635ms/1818 bytes。P4-08 的 1000 Run/五 consumer 完整性能分母仍独立待办。 |
| 全局不变量 | 完整 `check:p1-global-invariants` exit 0：原 adverse behavior、526/526 变异被杀，末尾静态全局检查通过。 |

首次根测试误与会重建 native addon 的便携门禁并行，出现 addon 暂时缺失与 SQLite 子进程启动失败；这两个环境失败没有改业务代码绕过，改为串行后完整根测试通过。浏览器首次组合运行又因 runtime 构建顺序及第二提示测试的异步时序失败；先完成产品构建、再生成稳定 runtime，修正测试等待真实首份反馈结束并按第二展示的实际 mode 断言后，三条链路 3/3 通过。

本片仅覆盖本机隔离数据、合成模型响应和真实 Core/SQLite/HTTP/Chromium；远程真实费用、当前用户真实内容、P4-09 平台候选、视觉签收、push、cutover、production signing 与 release 保持独立授权和证据边界。

## 10. P4-07 产品成熟度与界面完整性

本片沿现有 EV、NeedsAttention、Diagnostics、DataLifecycle 与 Control Center owner 完成，没有新增迁移或 Connector wire。改进首页只读取计数、当前策略、提示与下一步；评价和历史使用稳定游标每页 25 条，详情按 5 个 unit 分页。列表不传评价正文，详情按需取五字段策略差异、完整 guidance、训练/独立验证/未知分母、有效期、调用尝试及 token 已知/未知口径、前一候选。仅 PASS 且仍有效的评价呈现批准操作。页面切换同步取消旧请求，安装/恢复身份与对象、页游标决定读结果身份；草稿只在页面内存，刷新失败保留。轮询仅在评价页可见且仍有未终态工作时进行，最短 2 秒、失败退避至 10 秒，离开或终态即停。

原 NeedsAttention registry 从 EV owner 的暂停策略与失效输入投影两种入口；dismissal 仅隐藏展示，owner 状态解除后自动关闭。原 Inspector 给出本地化原因、影响、下一步、对应评价入口和折叠的技术码。Settings 与 System 复用同一份随版本打包的中英文离线帮助，覆盖三空间、六 Agent、三模型角色、Context 与采集、停止/撤权/删除、备份恢复、升级修复卸载、改进评价及回退。Windows x64 的完整 reset 明示不可用，保留数据卸载与空目标恢复不冒充 reset。

System 的按需容量摘要只读取 DB/WAL 文件大小、同卷可用空间及现有 SQLite owner 计数，标明测量时间、Pack 期限和最近清理结果，不遍历 Agent 私有目录。DataLifecycle 原配置目录增加 `storage.warning_budget_gib`，默认 0 关闭、启用范围 1—1024 GiB；仅当 DB+WAL 达阈值显示软提醒，回落后自动解除，不阻止采集或自动删除内容。手动清理沿原 admission 在同一事务内调用 CT 到期 Pack 与 EV 未引用历史的有界 owner 清理，展示缓存仍走原可重建缓存；Source、Evidence、Cognition 保留原删除入口。中立 `.md/.txt` 继续从 Data & Privacy 的现役 Sources 导入：仅导入零模型调用，导入并提炼需要 exact remote grant；旧系统 ID 或命令只作为文件文字。

| 必须删除的旧路径 | 原 owner 与消费 | 归零证据 |
| --- | --- | --- |
| D19 第二 client/cache、无界预取与离页轮询 | 原 `BrowserSessionTransport`、EV 有界列表/详情、页面生命周期 | 新页面仍调用原 `evolutionClient` 和统一 transport；真实 HTTP 断言 25+1 稳定游标、正文不在列表、详情 5+1、超限拒绝；未终态轮询停启由组件交互测试验证，离页请求与浏览器 DOM/响应预算由性能叶断言 |
| D19 草稿进入 URL、持久缓存或支持包 | 页面内存草稿、原支持包精确 allowlist | 新页面只有 React state 保存草稿，URL 仅含评价 ID；支持包仍由 Core 的 content-free allowlist 生成，诊断变异门覆盖 envelope/内容扫描，未接入页面草稿 |
| D19 帮助或错误恢复占位页面、第二状态 owner | 原 Settings/System/NeedsAttention/Diagnostics | 真实 Core/SQLite/HTTP/Chromium 消费原状态与命令；离线帮助、软提醒、清理及恢复入口同页可达，没有新 installer、通知服务或兼容 reader |

| P4-07 本地验收项 | 当前实测结果 |
| --- | --- |
| 迁移与恢复 | 无新迁移，0042 restore schema 分类 160 对象、183 索引/触发器 PASS；`test:p2-portable` exit 0、8/8 变异被杀；`test:p2-restore` exit 0、13/13 变异被杀。 |
| 诊断 owner | `test:p2-diagnostics` exit 0、42/42 变异被杀；真实 Core/SQLite/HTTP 验证按需容量、同一原 admission 的手动清理、拒绝缺少写权限的命令与内容白名单支持包。 |
| 类型、源码与分支 | 锁定 Node 24.19.0 / pnpm 10.30.3 的 `typecheck`、`check:source-quality` exit 0；Web 完整覆盖门 80.25% branch，通过原 80% 阈值。新增测试实际验证软提醒解除、清理成败、失败后保留摘要、未终态评价离页停轮询、英中诊断恢复文案。 |
| 功能与回归 | 同一锁定工具链根 `test` exit 0：Core 354 文件通过、16 条件跳过，2357 通过/423 条件跳过；Control Center 73 文件、478 通过；六 Connector 与共享 bridge 通过。真实 Core/SQLite/HTTP 验证稳定 25+1 评价游标、5+1 详情、列表无正文、限额拒绝、存储读写准入及 EV NeedsAttention 的自动关闭。 |
| 全局不变量 | 完整 `check:p1-global-invariants` exit 0；原 adverse behavior、526/526 变异被杀，末尾静态全局检查通过。首次全局门因新增 Web 分支覆盖率 79.43% 低于原 80% 阈值而停止；补充真实状态变化与失败交互测试后，独立 Web 覆盖门 80.25%，重新执行完整全局门通过。 |
| 浏览器与可访问性 | 完整 `test:e2e` 在真实 Chromium/Chrome exit 0：108 条分母，99 通过、9 条预设条件跳过；新增 P4-07 三条全部通过。覆盖中英、晨光/月光、reduce motion、150%/200% 文字与真实 Chrome 缩放、1024/1280/1440/1728/1920 视口、离线帮助、存储清理、ImportOnly、Back 与现有三空间/Agent/隐私回归。 |
| 性能 | 改进页真实浏览器叶 30 次采样 p95 353.5ms、最长任务 0ms、最大响应 437 bytes、首屏评价正文预取 0、离页新 EV 请求 0；P4 真实 Core/SQLite/HTTP 叶 exit 0，policy p95 0.180ms/p99 0.189ms、Context compare p95 0.435ms、scan p95 3.125ms、Inspector p95 1.137ms/6860 bytes、模型路线 p95 0.955ms/1818 bytes。P4-08 的 1000 Run/五 consumer 完整性能分母仍单列。 |

本片只证明隔离数据与合成模型响应上的本地 P4-07 交付。P4-08 完整本地验证与交付、P4-09 当前候选平台回归、真实用户内容/远程费用、用户视觉签收、production signing、push、cutover 与 release 均保持各自证据边界，不由本片代签。

## 11. P4-08 完整本地交付

本片在 P4-00—07 的真实 consumer 上闭合计划 §15 的本地分母，没有改生产源码、活动 schema 或 Connector wire。测试起点为产品 `47b1cd4edafbed4e8a67cd43ec2aa7745d2420b5` / tree `490101859cbc60b071442c086a351d93d6ab9fde`；本片的测试、性能脚本及文档改动在同一最终工作树完成以下门。提交后的产品 HEAD 由蓝图 `manifest.status.current_product_head` 精确记录，不把测试起点冒充最终提交。执行机为 macOS 15.7.4 ARM64，锁定 Node 24.19.0 / pnpm 10.30.3，所有 Core、SQLite、HTTP、浏览器和模型响应测试使用隔离数据与合成内容。下表省略目录的日志名均位于 `/private/tmp/`。

| 完整分母 | 最终结果与可复核日志 |
| --- | --- |
| G | `build`、`typecheck`、`check:source-quality` 均 exit 0：`/private/tmp/p4-08-build-final.log`、`p4-08-typecheck-final.log`、`p4-08-source-quality-final.log`。 |
| M | `check:p2-restore-schema` exit 0，活动 0042 分类 160 对象、183 索引/触发器；`test:p2-portable` exit 0 且 8/8 变异被杀；`test:p2-restore` exit 0 且 13/13 变异被杀。日志为 `/private/tmp/p4-08-restore-schema-final2.log`、`p4-08-portable-final.log`、`p4-08-restore-final.log`。跨仓 `check:p2-standing` 在产品和蓝图提交后按本计划 §14 验证。 |
| I | 完整 `check:p1-global-invariants` exit 0：146 个可执行 adverse behavior 测试文件，534/534 个变异被杀，包含本片新增的 8 个 P4 边界变异，末尾静态不变量通过。日志 `/private/tmp/p4-08-invariants-final.log`。 |
| N | 六个原生 Connector 和共享 bridge 的确切包测试均 exit 0；真实 Codex stdio MCP integration 1/1 通过。日志 `/private/tmp/p4-08-connectors-final.log`。 |
| F | 根 `test` exit 0：Core 2358 通过/423 条件跳过，Control Center 480 通过，六 Connector 和 bridge 同步通过；完整 `test:coverage` exit 0，Web 分支 80.06% ≥原 80% 门槛，32 个零覆盖生产文件有可执行替代证据 owner；完整 `test:e2e` exit 0，108 条分母中 99 通过、9 条预设条件跳过；完整根 `test:performance` exit 0，保留全部 P1/P2/P3 子门并加入 P4。日志 `/private/tmp/p4-08-test-closure.log`、`p4-08-coverage-closure.log`、`p4-08-e2e-closure.log`、`p4-08-performance-complete.log`。 |
| R | `test:p2-lifecycle` exit 0，138 通过/5 条原有条件跳过；`test:p2-package` exit 0，18/18 变异被杀；`test:p2-diagnostics` exit 0，42/42 变异被杀；`test:stable-runtime` exit 0，1/1。日志 `/private/tmp/p4-08-lifecycle-closure.log`、`p4-08-package-closure.log`、`p4-08-diagnostics-closure.log`、`p4-08-stable-runtime-closure.log`。 |

P4 性能叶在真实 Core/SQLite/HTTP 上建立 1000 Run × 3 Exposure、每 Run 20 条 Context revision refs 和 5 条反馈 refs，实际得到 3000 Exposure、60000 Context refs、5000 反馈 refs、1000 个原反馈扫描信号、100 个历史评价及 10000 个评价 unit refs；另有首个 12 Run 的完整 Context 评价→批准→下一次使用及 shadow 零额外模型调用。固定 3 次 warmup / 30 次采样；policy p95/p99 为 0.145/0.150ms，Context 同池比较 p95 0.264ms，纯 100 unit evaluator p95 0.028ms、额外 heap 1.28MB，1000 信号扫描 p95 1.621ms，历史 25 条 HTTP 列表 p95 0.738ms/6133 bytes，100 refs 清理量子 p95 1.382ms；Pack 最多 20 项，实际交付逐次检验 ≤1500ms/2200 chars。真实浏览器改进页 30 次采样 p95 344.2ms、同步长任务 0，首页评价正文预取 0，离页无持续请求。MODEL 公平性、每日预算和 claim 释放仍由原 P4-03—05 Core 组合测试及本次全局变异门验证，没有拿纯 evaluator 时间代替远程服务耗时。

本片增加八个原框架变异并实际逐个杀死：最终 DL grant generation、Context frame 与 Run 绑定、producer 不读 holdout、preview 专用用途、历史 evaluation token 全部失效、模型路线 busy 零写、跨 claim 累计 deadline、UNKNOWN 不自动重发。变异 runner 原先只改 TypeScript 源码，部分 Core 组合测试却读未变的 `dist`，会假绿；现由原 runner 在隔离副本为这些变异重建 Core 并恢复基线 `dist`，未建立第二验证平台。Web 新增真实组件交互测试覆盖评价创建、备用模型和 Agent/Source exact grant；Core 新增 frame、训练集和最终 grant 反例。此前两次根性能失败均保留为失败事实：P1 Hive 测量把先跑的独立 100k star 语料 RSS 高水位带进 200k incremental 测量，已在原测试把 star 场景移至 incremental 断言之后，原 200k/100k 语料、30 样本及 512MiB 阈值不变；P2 便携性能把 33 次 preview/cancel 的高水位与随后完整 archive 的 native scrypt 峰值误算为同一被测阶段，已在原脚本先做完整 archive 再做 3+30 cut 采样，原 RSS 监控、语料、样本及阈值不变。修正后完整根性能门通过，P1 incremental RSS 519454720B，便携 cut 峰值 421953536B，均低于原 536870912B 上限。

按计划 §17 对照 V01—V30：V01—V18、V20—V30 的本地功能由前七片记录中的 T01—T11 实际 consumer、迁移/恢复/生命周期和本片完整门承接；V19 的 N/R 本地合同已过，其平台旅程仍属于 P4-09，未标为平台通过。D01—D20 逐项对照前片删旧路径表、活动 schema、端口与调用图：本片无生产代码变更，也没有恢复第二 owner/client/cache、旧 Project、`app_durable_jobs`、Action 壳、本地模型、兼容读写或旧 Connector 分支。新增测试文件由现役门真实调用；没有为绿缩小测试、浏览器、六 Agent、1000 Run 或性能分母。

P4-08 在当时的本地结论为 `P4_LOCAL_IMPLEMENTED / P4_09_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0042 / CONNECTOR_V15`。后续 P4-09 平台事实见 §12—§13；2026-09-19 用户明确把 macOS x64 从当前 P4 验证分母移除，现役分母只含 macOS ARM64 与 Windows x64。真实远程费用/当前用户内容、真实收益、用户视觉签收、production signing、push、cutover、actual reset 和 release 仍没有由本地合成或平台结果代签。

## 12. P4-09 Windows x64 当前候选平台回归

### 12.1 起点与冻结分母

2026-09-18 开始前复核：产品本地 `main`、`origin/main` 均为 `97ced7983e57916e8bb9c427bb25cfd0799744c4`（tree `d585f6ff737ba858898ab78d163f47e8c0813045`），工作区干净；蓝图本地 `main` 为 `e29210b8cf9f4da9797fd934960ccab35d44fa76`（tree `a9327672cca81fce6ccaf1782c8d90719908af9a`），工作区干净。当前机器是 Windows 10.0.19045 x64，已发布 Node 24.19.0 / pnpm 10.30.3 工具链自检通过。此身份只固定施工起点；源码或文档改变后，正式轮次另记最终产品与蓝图 SHA，不能拼接不同候选的 PASS。

本机只执行 Windows x64。计划 §16 的 Windows 分母在运行前固定为下列四组，所有子项均需实际结果与日志；某子项未执行时整组不写 PASS。Windows ARM64、macOS 两架构、真实用户 Agent profile/正文、真实远程内容质量、用户视觉签收、production signing、cutover、actual reset 和 release 不在本机结论内。P2 `1+7` 远端门保留原状态，不能由本轮更名代签。

| Cell | Windows x64 必须证明的旅程 | 当前结果 |
| --- | --- | --- |
| W-LIFECYCLE | 隔离 test-signed 安装、首次打开、稳定地址重开、repair、0036→0042 测试升级、失败版本回退、SAPBK02 同机恢复、SAPPA01 空目标恢复、保留数据卸载；原 InstallationLifecycleStore / PackageTrust / Task Scheduler / Credential Manager owner | WORKTREE_VERIFIED：D 盘实际 Windows 任务与浏览器完成安装/重开/repair/备份/两种恢复/保留卸载；原 package owner 的隔离测试签名场景完成 0036→0042 全六迁移、真实库 42 条 ledger、目标硬崩溃后回到 0036；最终固定 SHA 轮待运行 |
| W-EV | 本机 Context 评价→批准→下一次使用；guidance、retry、LLM route、nudge 五表面真实 consumer；busy、立即失效、EV MODEL claim 中 Core drain、restore 归一、删除正文；模型以确定性真实 HTTP fixture 验机制 | WORKTREE_VERIFIED：六个 Core 集成文件 33/33，通过真实 loopback TLS 的 EV MODEL drain；最终固定 SHA 轮待运行 |
| W-NATIVE | Claude Code、Codex、OpenClaw、Hermes、OpenCode、Cline 各自精确版本与隔离 profile；合成输入→初始 Context 受获批 P4 策略影响→原生交接→Run/反馈可读；Codex 单独 refresh 冻结/LLM 切换失效，另外五个没有 refresh | WORKTREE_VERIFIED：共享 Core 以同一真实获批策略为六个注册 Agent 各生成初始 Context/Run/反馈；六个固定版本原生宿主探针及四个 connector→真实 Core 的交接/读取用例通过；Codex stdio MCP refresh 与原 LLM 切换失效路径通过；最终固定 SHA 轮待运行 |
| W-WEB | Windows Chromium/Chrome 中反馈、盲评、批准、暂停、恢复、中英和真实缩放；请求/草稿隔离、可访问性及布局 | WORKTREE_VERIFIED：四个 P4 浏览器文件 6/6，含批准后停止/再启用不复活旧策略；最终固定 SHA 轮待运行 |

原 owner/consumer：安装链沿 `production-installation-lifecycle`、Windows platform adapter 和现有 package/backup/portable test harness；EV 沿 Core/SQLite/HTTP 的 `evolution-*` integration；native 沿六个 Windows adapter test 与原 connector/bridge；Web 沿 `tests/e2e/p4-*` 和现有 Playwright fixture。先补真实场景缺口，再按同一候选完整执行，不新建第二 Windows orchestrator。必须删除的旧路径：本批没有设计中的兼容路径；若审计发现重复 owner，应在对应原 owner 修复并记录归零证据。回退：仅清理本轮明确创建的隔离目录、Task Scheduler 条目和凭据；保留数据卸载按原生命周期执行，不执行 Windows reset。

### 12.2 本机事实、R0 问题台账与同批修复

本机为 Windows 10 Pro `10.0.19045` x64 物理机、标准权限会话。起点无 `\\Sapilume.Core` Task Scheduler 条目、默认 Sapilume 数据或对应凭据。Windows 原生 Task Scheduler / Credential Manager 隔离集成 3/3 通过，测试创建的临时任务与凭据已清理。此前误判为必须新建可登录的空白 Windows 账户：实际安装接口接受显式 `--data-dir`，稳定任务把该绝对路径写进 `--installation-root`；六个 Agent profile 可由当前账户的隔离环境变量锚定 D 盘。因此本轮在 `D:\SapilumeValidation\P4-09-1cb3fcb-Win10` 使用合成内容完成原生安装旅程，没有读取或修改当前用户默认 Agent profile。现有 `CodexSandboxOffline/Online` 账户未使用。

R0 在修改生产代码前已完成冻结范围内可执行的 Windows 基线：P4 EV Core 六文件 32/32、P4 Web 四文件 6/6、六 native 安装探针和四个 connector→Core 隔离 integration 均通过；原 `test:p2-lifecycle` 143/143、`test:p2-portable`、`test:p2-package`（24/24 mutation）通过。原 `test:p2-restore` 在空目标分类测试的一个 5 秒用例上 RED：该用例串行做八次独立迁移/检查，17 个 Core 文件中 16 通过、1 失败，152 通过、1 失败、1 条条件跳过。按同一 R0 候选继续执行剩余可执行项：Control Center 23/23、浏览器 1/1 PASS；restore mutation 因同一基线超时 RED 无法进入 18 项 mutation，记为前提阻塞。没有修改门限、重跑挑绿或把跳过项算通过。

| ID | 原 owner / 影响 | 同批修复与反例 | 当前结果 |
| --- | --- | --- | --- |
| W09-01 | `portable-restore-empty-target.test.ts`：八个独立漂移反例共用一个 5 秒计时，导致恢复门无法完成 | 原八种 bootstrap/canonical/authority/seed/SQLite sequence 漂移断言改为八个独立 `it.each`；每条仍用原默认时限，无阈值变化 | 聚焦 40/40；新完整 `test:p2-restore` 17/17 Core 文件、160 通过/1 条条件跳过，Control Center 23/23、浏览器 1/1、18/18 mutation PASS |
| W09-02 | `DurableWorkRunner.stop()` 只等 timer tick，不等已进入的前台 `runDueNow`；Core 可能在 EV MODEL claim 仍写 SQLite 时关闭 DB | 原 runner 同时 drain 已进入的 `activeForegroundPasses`；单元反例和真实 Core/SQLite/loopback TLS provider hold→close→release 反例；不加第二 scheduler | 聚焦三文件 40/40、最终 TLS 文件 6/6；六个 P4 Core 集成文件 33/33 PASS |
| W09-03 | P4 Web 原旅程未覆盖停止后的中英重启与已批准策略停止后再启用 | 扩原 `p4-evolution` 和 `p4-evolution-lifecycle` 浏览器用例：语言切换、持久启用、批准后停止、再启用不得自动复活旧策略 | Windows P4 四浏览器文件 6/6；真实 Chrome 150%/200% 缩放、布局及可访问性同轮 PASS |
| W09-04 | Windows standing 测试夹具仍用 P3 执行矩阵模拟当前蓝图；产品现已投影 P4，导致 `--run-tests` 中 1/36 RED | 在原 `p2-standing-blueprint-root.test.mjs` 中读取产品 README 的现行结构化 standing，用 P4 矩阵、P4 设计/施工文档及活动 restore 分类构造同一支持裁决反例；保留旧裁决拒绝断言 | 聚焦 Windows standing 5/5；完整 `check-p2-standing-consistency --run-tests` 36/36 及当前蓝图静态 standing PASS；最终提交后须再按双仓 SHA 核对 |
| W09-05 | Windows SAPPA01 确认后旧 Core 有序退出，但 `Sapilume.Core` 的 `TASK_INSTANCES_IGNORE_NEW` 策略没有下一次启动，医生显示 `PORTABLE_RESTORE_ACTIVATION`/barrier CLOSED | 原 Windows Task Scheduler owner 改为 QUEUE；仅当前精确拥有的任务进程能排队一次启动，恢复 HTTP 响应发出后排队并有序退休；原 Core 平台 composition 保持关闭 owner | D 盘全新空目标二次实测：确认后任务自动重启、doctor `PASS`、`PORTABLE_RESTORE_COMPLETED`、合成 Source 可见；Windows service 单测 11/11、Core/架构 55/55、原生任务/Credential Manager 3/3 PASS |
| W09-06 | LLM 路线真实 QA 集成用例串行建立 12 条 CG 与 12 条 Context 轨迹、两用途独立评价和忙碌态，Windows 上两种隔离 TEMP 与串行/并行运行均触及默认 5 秒上限 | 仅该原用例设置 20 秒上限，与同族跨模块旅程一致；保留 24 条真实轨迹、全部评价/审批/忙碌/失效断言，不改生产预算或通过条件 | 旧轮完整 EV 32/33 RED 保留；修复后原六文件完整 33/33 PASS，该用例约 9.8 秒 |

原 transport、EV/CT/CG、native adapter 和 Mac/POSIX owner 未改；W09-05 只改 Windows Task Scheduler 策略、其受控排队入口及 Core 的最小恢复交接。确定性 HTTPS fixture 只在既有测试入口注入，并复用原 `loopback-https` 测试证书与 transport；真实远程内容质量未测。新增 fixture 的延迟和释放在用例退出时清理，避免失败后遗留服务。

### 12.3 已完成的工作树验证与未完成的正式平台轮

锁定 Node `24.19.0` / pnpm `10.30.3`、Windows x64、隔离 `TEMP/TMP` 与已有 Playwright 浏览器目录。`build`、`build:stable-runtime`、`typecheck`、`check:source-quality`、`git diff --check` 均 PASS。受 runner 改动影响的原门重新运行：`test:p2-lifecycle` 143/143，`test:p2-portable` Core 311 通过/1 条条件跳过、浏览器 5/5、20/20 mutation 与工具链 30/30，`test:p2-restore` 如上，`test:p2-package` Core 85/85、24/24 mutation，均 exit 0；这些是原 P2 owner 的回归证明，**不改变 P2-06I 原状态**。对应原始日志在本次工作目录 `work/p4-09-*-r1.log`、`work/p4-09-*-r2.log`、`work/p4-09-native-*/native-test.log`；各门的 Windows Job Object 回执均报告工作负载与清理 PASS、结束后活跃子进程 0。

六个隔离 native 版本为 Claude Code `2.1.231`（1/1）、Codex `0.146.0`（Windows native、真实 app-server、stdio Context MCP 合计 3 文件/12 用例）、OpenClaw `2026.9.4`（2/2）、Hermes `0.20.2`（1/1）、OpenCode `1.18.18`（1/1）、Cline `3.0.61`（1/1）。OpenCode 2/2、Hermes 1/1、Cline 1/1、OpenClaw 1/1 的 connector→真实 Core 隔离交接亦通过。共享 Context/AR owner 在同一获批策略下，对六个 Agent 分别产生初始 Pack、冻结 policy identity、Run 和用户反馈；六个宿主沿原 P3 native adapter 承接相同 bridge 合同，不增加另五种 Agent 的 refresh。Codex 的实际 stdio MCP 证明显式 refresh，原模型路线集成证明 LLM 切换后旧 Run 的新 refresh 以 `POLICY_CHANGED` 拒绝。

安装阶段先在 D 盘隔离 profile 完成真实任务计划程序注册、首次浏览器打开、稳定地址重开、repair、SAPBK02 同机恢复；全新 D 盘空目标通过真实 Chromium 提交 SAPPA01，确认后 Task Scheduler `Queue` 自动拉起 Core，医生 `PASS`、barrier OPEN、`PORTABLE_RESTORE_COMPLETED`、合成 Source 可见。之后仅停止该精确 D 盘任务并调用原保留数据卸载，最终 `\Sapilume.Core` 不存在。0036→0042 另用原 package-upgrade owner 与测试签名 SAPKG01 完成六个 canonical SQL/ledger 迁移和失败目标回退；该子旅程以隔离 lifecycle/test service controller 验证，不冒充 Task Scheduler 上的实包发行升级。

浏览器运行前，D 盘隔离 `LOCALAPPDATA` 缺已有 Chrome 与 Playwright 程序，预检和五条 Chromium 用例曾因程序路径阻塞；仅将程序目录 junction 到已安装二进制目录，不接入浏览器 User Data，随后四文件 6/6 PASS。EV 首轮 32/33 RED 与调整隔离 TEMP、串行执行后的第二轮 32/33 RED 均保留；W09-06 后新完整 33/33 PASS。上述为变更工作树的聚焦/整组事实，仍需冻结产品与蓝图提交后按同一双仓 SHA 运行 Windows 四 cell 完整轮；**当前正式结论仍为 0/4 固定 SHA cell PASS**。不标记全平台 `P4_PLATFORM_VERIFIED`，也不借本轮关闭 P2。

### 12.4 GitHub Windows 1+7 完整 RED 台账与 canonical repair

产品 `67e7d229d774a6bd3eb8e1a6bee216533968da48` 的 GitHub `P2 Windows validation`
两次同 SHA 运行均已完成：`main` run `35435395385` 与已删除候选分支 run
`35434942889`。完整分母都是 2 PASS / 6 RED / 0 BLOCKED：shared preflight 与 Claude Code
PASS；Codex、core-lifecycle、Cline、Hermes、OpenCode、OpenClaw RED。所有可执行 job 与 artifact
均先收集完成，未在旧 SHA 上 retry 挑绿。

| RED family | 完整事实 | canonical repair |
| --- | --- | --- |
| Codex process tree | 两个 Codex 用例在 Windows `taskkill /T /F` 的后代已自行退出竞态中返回非零；根与报告后代最终均无运行实例，Job Object cleanup PASS | 原 `windows-process-tree` 只在 stderr 至少报告一个后代 PID、根与全部报告 PID 均由 native process identity owner 确认不存在、且 helper 已关闭后接受该竞态；单根缺失、存活后代和探针异常反例仍 fail closed |
| portable archive tests | core-lifecycle 的 SAPBK02 三阶段和 SAPPA01 七阶段真实用例分别触及默认单阶段 5 秒 watchdog；本机同分母可完成 | 仅 Windows 上按实际阶段数使用 15 秒与 35 秒用例 watchdog；macOS/POSIX 仍使用原默认值，语义字节、恢复、样本和断言均不变 |
| resource-bounded Core coverage | Cline、Hermes、OpenCode、OpenClaw 的精确完整 Core coverage 命令在 15 分钟 generic child deadline 时仍在正常推进 | 仅精确 `vitest run --coverage --maxWorkers=2 --testTimeout=30000` 使用 35 分钟 owner deadline，仍严格小于 45 分钟 suite stage；其余命令继续使用原 15 分钟 deadline |
| P4 Evolution qualification | 完整覆盖暴露多日 mutable-alias QA 重新资格化时残留 `wait_reason`，且从 ordinal 1 重用唯一 attempt identity | 原 Evolution repository 在资格化开始/推进时清除旧等待原因，并从同 work/unit 已有资格化 attempt 最大 ordinal 后继续；旧 progress JSON 以 offset 0 兼容，不建第二 owner |

同批还修正了随完整 coverage 暴露的当前测试 expected 漂移：当前迁移 0033—0042、durable work
foreground drain、Context 幂等 replay、Windows package service attestation 均改为读取或断言现役 canonical
owner，不改变生产 owner、schema、Connector wire 或 Mac/POSIX 行为。OpenClaw lifecycle 静态 checker
同步到已存在的直接 cleanup-state owner，并增加对应 mutation；没有增加兼容 wrapper。

在锁定 Node `24.19.0` / pnpm `10.30.3`、D 盘隔离 profile 与显式已验证 Node
runtime/headers/import library 下，本 repair tree 的完整验证如下：

- `build`、`typecheck`、`check:source-quality`、`git diff --check` PASS；源码质量为 1587
  format files、971 lint files、9/9 checker tests。
- 精确完整 Core coverage：363 files PASS、9 条件跳过；2804 tests PASS、56 条件跳过；
  statements 87.22%、branches 77.76%、functions 90.59%、lines 87.22%。
- `check:p2-platform-reliability`：90/90，static PASS，302/302 platform mutations、3/3
  shared source mutations、7/7 Windows source mutations；最终 811 owned processes，cleanup 0 active。
- `test:p2-lifecycle`：143/143；`test:p2-package`：85/85、24/24 mutations；
  `test:p2-restore`：Core 160 PASS/1 条件跳过、Control Center 23/23、browser 1/1、
  18/18 mutations；`test:p2-portable`：native 20 PASS/3 条件跳过、Core 311 PASS/1
  条件跳过、Control Center 20/20、browser 5/5、20/20 mutations、toolchain 30/30。
- 隔离 `LOCALAPPDATA` 仅 junction 到已安装 Chrome `Application` 与 Playwright runtime 程序目录，
  未连接浏览器 `User Data`；补齐此前缺失的两个程序前置后，portable 完整轮从头执行并 PASS。

上述结果证明 repair tree 的 owner 回归，不自动覆盖其后形成的产品 SHA。提交后必须在同一最终产品
SHA 上重跑 Windows P4-09 四 cell，并让 `main` 以纯 fast-forward 触发新的 GitHub Windows 1+7；
只有该最终 SHA 的 8/8 全绿才可写远端 Windows CI PASS。P2 全局 standing、macOS、真实用户内容、
production signing、cutover 与 release 均未由本节关闭。

## 13. P4-09 macOS ARM64 当前候选平台回归

### 13.1 候选、支持分母与授权

2026-09-19 在产品提交 `674d7233b322d14f088d6a8ca0af980010d66dd3` / tree `11676089121045213e8798b4944a7edb13322e56` 上执行 macOS ARM64 固定候选轮；运行环境为 macOS `15.7.4` build `24G517`、Darwin ARM64，工具链为已发布 Node `24.19.0` / pnpm `10.30.3`。运行前产品 `main`、`origin/main` 与上述 SHA 一致且工作区干净。用户明确授权 P4-09 macOS ARM64 所需隔离原生宿主、临时 Keychain 和 `launchd` 实测，并明确 macOS x64 不再进入本次验证分母；因此当前 P4 平台分母为 macOS ARM64 与 Windows x64，macOS x64 记为 `NOT_REQUIRED`，不是跳过或待补。

真实系统门的冻结计划 digest 为 `sha256:10e1f545a11dc607cad8fbbde6d5721804445fd3dbc2491282d8185031e353f5`。对象严格限定为临时根 `/var/folders/8x/yx74ydg91v7dkxdc0hv7g59h0000gn/T/sapilume-macos-real-p4-09-674d723-arm64-r1`、不加入 search list 的专用 `isolated-test.keychain-db`、label `com.sapilume.core.test.p4-09-674d723-arm64-r1`、target `gui/501/com.sapilume.core.test.p4-09-674d723-arm64-r1` 及该临时根内 plist/process。未读取或修改当前用户 Agent profile、真实内容、登录 Keychain、常驻 launchd、远程模型服务、production signing、cutover 或 release。

### 13.2 四 cell 结果

| Cell | 固定候选结果 | 关键证据 |
| --- | --- | --- |
| M-LIFECYCLE | PASS | `test:p2-lifecycle`：138 PASS / 5 条件跳过；`test:p2-package`：75 PASS / 3 条件跳过、18/18 mutation；`test:p2-restore`：Core 151 PASS / 8 条件跳过、Control Center 23/23、browser 1/1、13/13 mutation；`test:p2-portable`：bridge 13 PASS / 10 条件跳过、Core 272 PASS / 40 条件跳过、Control Center 20/20、browser 5/5、8/8 mutation、toolchain 24 PASS / 6 Windows-only 跳过。授权后的 `test:macos-real` 4/4 PASS，覆盖专用临时 Keychain create/read/delete、ACL/非交互行为，以及 launchd load、kill 后 respawn、uninstall 后无进程。 |
| M-EV | PASS | P4 六个 Evolution 集成文件 6/6、33/33 PASS，覆盖真实 Core/SQLite/HTTP 的评价、批准、消费、失效、drain 与恢复边界。 |
| M-NATIVE | PASS | 四个 connector→真实隔离 Core、Codex stdio MCP 与 shared binding 共 6 文件、18/18 PASS；真实 Codex CLI 的 installer/trust + POSIX probe 43 PASS / 88 条件跳过，opt-in real app-server 1/1 PASS。隔离生产 owner probe 完成 OpenClaw/Hermes/OpenCode/Cline install/repair/probe/uninstall 与清理。版本：Claude Code `2.1.274`、Codex `0.147.0`、OpenClaw `2026.9.4`、Hermes `0.20.2`（upstream commit `f8f43c95237ca26f935be7b2d7ec41080837457d`）、OpenCode `1.18.25`、Cline `3.0.61`；实际宿主/解释器均为 ARM64。 |
| M-WEB | PASS | P4 四个 Playwright spec 在系统 Google Chrome 中 6/6 PASS，覆盖反馈、盲评、批准、暂停/恢复、中英、缩放、可访问性与布局的现役旅程。 |

同轮 `build`、`typecheck`、`check:source-quality`、`git diff --check` 与 `check:p2-standing` 均通过；standing 当时为 35 PASS / 0 FAIL / 1 个 Windows-only 条件跳过。Node runtime archive 为 27,162,556 bytes、SHA-256 `3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94`；headers archive 为 9,967,494 bytes、SHA-256 `54f14a297d47ea0794fe272363703d9dc419c96ac68f20d890f98b63754a3e4c`。OpenClaw tarball SHA-512 base64 与 lock 精确一致：`lTQpEEe1Xm3u2PCHaPEr+vP8paGk1vLdHuzdItsNToaLI6hAqRVvgJYg+GxukJhETJp4tPy/S1Gftl4KuB8n7A==`。

### 13.3 清理与未闭合边界

真实系统门 exit 0 后，冻结临时根已不存在，launchd target 查询 exit 113，专用 keychain 不在 search list；产品工作区仍保持候选 SHA/tree 干净。以上只证明 `674d7233b322d14f088d6a8ca0af980010d66dd3` 的 macOS ARM64 四 cell。GitHub Windows run `35444810835` 在同一产品 SHA 上因账户 billing/spending limit 于 job 建立前失败：shared preflight 未执行步骤，七个 suite 均未展开，因此 Windows x64 固定候选四 cell仍为 0/4，不得用 §12 的工作树结果或旧 SHA 回执代签。

当前 standing 由此进入 `P4_09_IN_PROGRESS / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0042 / CONNECTOR_V15`：macOS ARM64 4/4 PASS、macOS x64 `NOT_REQUIRED`、Windows x64 0/4 且受 GitHub 计费阻断。`P4_PLATFORM_VERIFIED`、P2 历史闭合、真实用户内容/收益、远程模型费用、用户视觉签收、production signing、push、cutover、actual reset 与 release 均未关闭。
