# P6 施工执行记录

> 阅读说明（2026-10-13 补充）：本文件保留各时点的施工与验收记录，正文中的“仍在施工”“未执行”“本轮授权”仅对所属时点和候选有效；后续结论不覆盖旧失败，旧授权不延续。顶部 standing 是受检投影，跨仓状态仍由蓝图 manifest 维护。
>
> 近期结果入口：[Mac 完整复验](#2026-10-13-macos-complete-revalidation-result)、[依赖整改本地分段证据](#2026-10-13-dependency-security-remediation)、[依赖候选 Mac 原生验证](#2026-10-13-dependency-candidate-macos-native-validation)、[历史 Windows D 盘 R3 补录](#2026-10-13-补录2026-10-11-d-盘-windows-r3-结果)。不同候选与平台分别阅读，不能拼成当前全平台 PASS。

> 当前执行投影：`P6_LOCAL_IMPLEMENTED / P6_EXTERNAL_EVIDENCE_IN_PROGRESS / SAPILUME_GLOBAL_V1_0001_TO_0075 / CONNECTOR_V17`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v9","currentSlice":"P6_LOCAL_IMPLEMENTED","nextSlice":"P6_EXTERNAL_EVIDENCE_IN_PROGRESS","migrationRange":"0001-0075","connectorContract":"CONNECTOR_V17","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02A":"IMPLEMENTED","02B":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED","07":"IMPLEMENTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

状态：`P6_LOCAL_IMPLEMENTED / P6_EXTERNAL_EVIDENCE_IN_PROGRESS`。本文件记录产品施工事实；跨仓当前状态以蓝图 `manifest.json` 为准。P5-09 的各证据轨保持原身份，本记录不继承其平台回执。


## P6-02A 开工边界（2026-10-02）

输入产品 `70c83d1f262a3d8ccd9798354a369b0fdbc7ce43`，tree `89402fe00ff0d5f663a68dd29fc9ceb3afdd5a8d`；输入蓝图 `a13c9f2d7ed4fc0836b5b3a44d5cb97a5f6b0a39`。本片按计划 §6 落地显式学习请求、同 Action executor 的内部 TRAINING permit、QuickJS 程序与实际结果视图。生产问题结果继续由已完成的 baseline 产生。本片不提前实现保护留出、slot 激活或自主调度。

关联分母冻结为 T03 实际 guest/IPC/资源/打包运行与既有 bounded child 回归、T08 本片生成内容的删除/撤权/取消/恢复/便携分类、T10 学习请求与只读预览；D05 禁止 Node eval/vm/shell/任意 host 能力。本片必要的 CAPABILITY_BUILD typed prompt/schema 与模型配置检查沿现役模型 transport。全量根门禁仍只在 P6-07 执行。

已精确安装 `quickjs-emscripten-core@0.32.0` 与 `@jitl/quickjs-wasmfile-release-sync@0.32.0`；读取官方仓库与安装包 API 源码。依赖安装不是运行器验收。必须删除的旧路径：现役没有生成程序执行路径，因此不建临时 direct execute API、第二 spawn 或训练 artifact 的生产 Source writer；最终以真实 import graph/消费者和检索归零核验。

### 02A 已取得的运行器相关证据（仍在施工）

- 真实 pinned QuickJS guest 31/31、真实 IPC/资源集成 10/10、既有 bounded-child STDIO 回归 10/10，共 51 PASS；日志 `/tmp/sapilume-p6-02a-runtime-tests.log`。包含 getter/toJSON/intrinsics 覆盖、非 JSON 值、Promise/pending job、OOM、栈溢出、deadline、取消和 quiescence。
- 首轮栈攻击暴露 V8 宿主默认栈先于 QuickJS 512KiB guard 溢出，随后释放 runtime 断言失败。修复可信 Node child 的宿主栈配置，使 guest guard 先触发；未降低 guest 分母、跳过释放或吞掉断言。首轮失败日志 `/tmp/sapilume-p6-02a-runtime-errors.log`，同分母复验见上述日志。
- 实际 Mac child 分配并触碰 300MiB，固定 `/bin/ps` 观察 RSS 越过 256MiB 后 ≤500ms 终止、PID 不存活；另有两次观测失败的 typed termination。该结果只覆盖本机 Mac ARM64。Windows runtime 未准入，未创建 VM。
- 实际稳定 app generation 中的可信 child 和 WASM 清单/哈希已验证；仅复制打包文件到隔离目录、cwd `/`、无外部 node_modules/PATH 的执行 1/1 PASS；关联 database integrity 6 PASS/3 Windows SKIP。日志 `/tmp/sapilume-p6-02a-packaged-runtime-tests.log`。
- 本片已新增0054最小学习/训练 schema，并接入既有 EV programme/work/model attempt/预算及唯一 Action executor；尚未完成本片纵链、UI、删除/恢复和分类的最终复验，不能据此标记02A完成或L2资格。

## P6-00 基线与评价准备（2026-10-01）

施工前按蓝图根 README 的入口顺序阅读 P1—P5 有效设计与实施计划、Web 设计与施工、逻辑架构/完整系统设计、`认知系统的研究.md`、2026-09-17 P5 讨论、2026-09-18 P5 调研，再阅读当前修订的 P6 设计与实施计划。历史已退役方案只用来识别禁止恢复的路径；P6 文档内的目标和阈值是待施工合同，不是已有产品结果。蓝图 P6 阅读依据记录提供输入清单，本轮以下核对以当前产品代码和已提交蓝图为准。

### 冻结输入

| 对象 | 本片输入 |
| --- | --- |
| 产品 parent | `64fb3b0d6e31c73ded94cb271b5f1c5abe114d19`，tree `7c5388e042e09249f3b2bab1531177f001c4a23a` |
| 蓝图 input | `b7cca681ebcbd9f1e768388b35c330b44d24ab4e`；P6 设计、计划和索引已在该提交，工作树干净 |
| 隔离施工工作树 | `codex/p6-implementation-20261001`；未改主产品树及 P5 平台候选 |
| 活动 schema / Connector | `sapilume-global-v1` `0001—0052` / `CONNECTOR_V15`；P6 首次 consumer 前不占用新编号 |
| 工具链 | 该工作树独立归档核验与发布：Node 24.19.0 / pnpm 10.30.3 / Node headers 24.19.0；Codex CLI 0.147.0；`pnpm install --frozen-lockfile --offline` EXIT 0 |
| 外部轨 | P6 真实模型、真实历史内容、当前用户持续使用、Windows x64 均未在 P6-00 执行；当前安装的 P5 记录 §17.83 只证明当时远程 profile 数为零，不作为 P6 新时点配置断言 |

产品主工作树在冻结时干净。另有 P5 审计和平台工作树；P6 使用自己的隔离 checkout，不吸收其他工作树修改。蓝图 P6 修订在本轮阅读期间由 `14a8f36d` 提交到上述 `b7cca681`；本记录以已提交版本为输入。

### 现役 owner 与必须替换的实际路径

| P6 首片 | 已核对的当前实现 | 所属片的替换与归零 |
| --- | --- | --- |
| 01 | `ContextRequest`、`ct_context_packs` 和 query binding 需要真实 Agent Run；`Context.prepareRegistered` 用 `taskText.slice(0, 1200)` | 同一 Context selector、worker、repository 增 `WORKSHOP_ANALYSIS` 判别分支；旧 Agent 分支保留 exact Run；无伪 Run/GLOBAL_SEARCH |
| 01 | SourceEvidence 有唯一 USER/原始 Source owner；业务 Action 尚不存在；`lifecycle-action-plan` 是安装动作 | CG 保存问题/episode，Action 保存执行/step，SE 保存报告正文；不复制正文或建 generic job |
| 02A | `runBoundedChildProcess` 是现役低层进程 owner；未有生成程序运行器 | 首个训练预览真实消费 QuickJS child；扩低层 supervisor 的 IPC/资源观察，删除任何临时直接执行入口 |
| 02B | `ev_policy_state` 主键仅 `programme_id`；`ev_one_offline_evaluation` 按 programme 排他；旧 EV bundle 有 8192 字节界 | 原 EV 状态表迁多 slot；能力正文留同 SQLite 的 EV 内容 owner，不建另一个 active 表或把程序塞旧 bundle |
| 04 | `retrieval-terms.ts` 最多 12 项、连续字母/数字匹配；普通 `renderContextLine` 只渲染 type/applicability/statement | 唯一 TaskQuery/terms 和同一 renderer 原位替换；按真实交付长度预算，旧路径同片删除 |
| 02B/05 | `evolution.enabled` 与 active 读取混合学习开关和策略使用 | UC 唯一 mode，分别投影 canLearn/canUseValidated；旧 writer/短路同片删除 |

P6 首域固定为 Workshop 的变化解释与证据分析，第二独立问题族为多来源冲突/适用条件。第一外部 consumer 为 Codex 原生 MCP；其余五 adapter 不声明 P6 工具。P6-00 不建空 Action/EV 表、运行器或 UI。

### 六 Agent 原始历史权威入口与位置

下表核对的是**现役读取器的实际来源选择**，不把可能存在的索引、摘要、私有数据库或另一产品会话当原文。此片只检查代码和先前隔离合成回执，没有打开当前用户聊天正文。P6-05 建历史 episode 时必须按 Agent、native session、exact range 对账，并对多个候选位置/不完整范围保留保真度状态；不能语义合并成“同一问题”。

| Agent | 现役原始读取入口与文件位置 | 多位置/不足的裁决 |
| --- | --- | --- |
| Codex | 优先官方 app-server `thread/read`；版本/完整 items 校验后按 native turn 读。文件来源同时枚举 `CODEX_HOME`（默认 `~/.codex`）下 `sessions/**/rollout-*.jsonl` 与 `archived_sessions/**/rollout-*.jsonl`。 | 由 `codex-native-history-source.ts` 合并同 session 身份；不同位置同身份或不完整 turn 拒绝/降保真，不读 prompt-only history、index 或私有 metadata 当原文。 |
| Claude Code | `CLAUDE_CONFIG_DIR` 或默认 `~/.claude/projects/**/<session>.jsonl`；hook 的 `transcript_path` 是 exact 来源，reader 递归查 project 子目录。 | 一个 session 多文件是歧义；`history.jsonl` 仅 prompt 索引，不代替 assistant/工具上下文。 |
| OpenClaw | 公开 `openclaw sessions --json --all-agents --limit all` 枚举；安装包 `plugin-sdk/session-transcript-runtime` 的 `readSessionTranscriptRawDelta` 按 agent/session/cursor 获取原始事件。公开 state root 为 `OPENCLAW_STATE_DIR` 或 `~/.openclaw`，其下可有多个 agent。 | SDK 拥有具体 transcript 存储路径与 cursor；Sapilume 不猜 `agents/main/sessions` 就代表全部，也不直接扫私有 store。 |
| Hermes | `hermes sessions export -` 与 `--session-id` 的公开 JSONL；profile 为 `HERMES_HOME` 或 `~/.hermes`，当前 owner 在 `state.db`。 | 不直接读 `state.db`，不以 session index/legacy JSON/title 代正文；export 的 `content` 与注入用 `api_content` 分清。 |
| OpenCode | 公开 `opencode session list --format json` 与 `opencode export <sessionId>`。 | 实际 data/config root 由 native CLI 解析；Sapilume 不抓私有 DB，也不以历史索引代 export。若多 profile/root，分别用其公开环境选择与 session 身份读。 |
| Cline | `CLINE_HOME` 或默认 `~/.cline/data/sessions/<sessionId>/<sessionId>.json` manifest，再读其 exact `messages_path`（通常同目录 `.messages.json`）。 | 检查路径仍在该 session 目录内；自定义 `--data-dir` 若不在 `CLINE_HOME/data` 需独立显式支持，不猜 cache/输入历史。 |

上述原生 surface 在 P2-00B 和当前 adapter 代码中有独立依据。P6-05 前再于隔离 profile 检查当前原生版本、多个存储 root、range 连续性和 live/backfill 去重；没有原文时不得默默用压缩候选，必须按现役预览确认边界处理。

### 冻结的合成评价分组和反例

采用 P6 实施计划 §12.1 的 F01—F12 全部行为家族与 §12.2 的跨 owner 崩溃边界。首个正式 L2 protocol **在任何候选生成前**固定训练至少 8 个独立 group、4 family；验证 20 个独立 group、四族各五例，其中两族关键条件未在训练出现；确认 10 个全新 group。时间对齐、单位、分组和冲突的合成输入由受信生成器先定结构，独立确定性 oracle 算期望；解释标签仅为可支持/不可支持/无法区分。group 以原事件/来源族/模板根身份分割，改标题、平移时间、删列或换单位的变形不重新成为隐藏独立样本。验证/确认 seed、标签和消费身份由 EV evaluator 保护，builder 只见训练输入/反馈。旧验证集一旦用于判定即已见；候选修改必须换新独立 protocol/group，不补题直到 PASS。

冻结 A 当前 P6 公共原语与旧能力、B 同模型/相同原语/权限/预算的临时组合、C 持久新能力，以及去关键新增步骤的消融。顺序按 group 轮换 ABC/BCA/CAB；随机模型每实例预先三次，实例而非调用是统计单位。阈值、一次终点、paired bootstrap 10000 次、确认 8/10 和关键失败零均按实施计划 §11.2；工程合成响应仅验机制，不代签真实生成收益。L3 使用六个独立新 gap、两族、旧新 learner 各两次独立 attempt，共 24 次；外部判据固定，任何 arm/gap 资产不得互相回灌。具体 seed、生成器版本和 protocol `valid_until_ms` 必须在 02B/06 的首个真实候选前生成并记录，P6-00 不虚构未来 case 身份。

性能比较以现役 1000 项语料为旧界，新增 1000 problem/episode、12 active 能力、1000 execution 在首次 consumer 实现后量测。机器为本机 macOS ARM64，工具链如上；现役 Web 性能叶使用 3 次 warmup、30 次样本、排序第 `ceil(0.95N)` 项求 p95。该旧页基线的 cold/hot p95（ms）分别为 Garden 841.23/814.40、Sources 848.69/816.75、Workshop 850.96/812.82、Hive 853.06/820.68；同一 1000 项语料的 Context 性能叶 1/1 PASS。浏览器测量会受同机其他门运行影响，不把这些值当新命令预算。目标：接受 ≤300ms、读取 ≤200ms、取消新本地 step ≤500ms；01 之前这些命令不存在，不填基线数字。04 的质量/召回先于节省 token 判断，unknown provider usage 不能写零。

### 预算与外部证据可行性

实施计划 §11.3 的一次模型调用/评价 effect 情景为单候选验证 180、确认 30、消融 60，共 270 次，尚不含构建/训练；按后台 8 次/自然日的初始推荐上限至少 34 日。L3 若 24 次子尝试都需相同规模则约 6480 次、至少 810 日。实际取决于方法中纯计算比例、现役更严上限、provider usage 和用户设置；这些是候选前风险估算，不是实测费用/工期。当前未建立 P6 新用途的实际 provider/profile/grant 和 protocol 截止时间，费用区间为 UNKNOWN，`SYNTHETIC_REMOTE/REAL_REMOTE/REAL_USE` 仍未运行。02B/06 必须按有效额度与截止时间冻结完整协议；不足则标 `EVIDENCE_UNAVAILABLE`，不抬额度、不缩分母。

### 本片本地门与残留清单

| 命令 | 结果 |
| --- | --- |
| 锁定归档校验、toolchain bootstrap、冻结离线 install | EXIT 0 |
| `build` | EXIT 0；十包构建和 development executable receipt 已产生 |
| `typecheck` | EXIT 0 |
| `check:p2-restore-schema` | EXIT 0；190 objects、233 indexes/triggers |
| 根 `test` | EXIT 0；Core 2800 PASS/436 平台条件 SKIP、Control Center 546 PASS；完整日志 SHA-256 `e5588d74829c776239a6662c3711b39c1dfa6d2b129d68371599771ea126cf45` |
| `test:performance:p1-global:context` | EXIT 0；1/1；日志 SHA-256 `8ffbc93efbb309268c9086fd33eefe3351034bbfc1a874a23872a11915c80229` |
| `test:performance:p1-global:web` | EXIT 0；6/6；日志 SHA-256 `5840fa4f07773a3546e327008a0f449e96d26c2a2994a8294963305894f4a77d` |
| standing 的 P6-00 身份边界定向测试 | 33/33 PASS；P5 行为候选冻结，P6 基线提交只能凭精确产品/蓝图/记录 digest 与 first-parent 链获准 |
| `check:p1-global-invariants` | EXIT 0；572/572 变异被杀，P1 全局合同通过；日志 SHA-256 `c67965940508124479c8f4e3bdef5ef3c5b8825205334756fdecabbe8d543274` |
| `check:source-quality` | EXIT 0；日志 SHA-256 `355d77b1913a26e02404cd5a19ff9c6ee69796b22f359841491fe5413ce3367a` |
| `check:p2-standing`，P5 输入快照 | EXIT 0；P6 基线提交前校验 P5 当前投影；日志 SHA-256 `d64900882f53dc227aed252b2f1a3967f2336fe7d825b2518993c0361b99301b` |

根测试、类型检查、Context/Web 性能与全局不变量是在上述已提交 parent 的隔离 checkout 上运行；P6-00 随后只增加本记录和 standing 输入核对脚本，后两者另由 32 个既有 standing 测试、1 个 P6-00 身份反例测试及完整 source-quality 复验。首次 source-quality 发现格式和将原 standing 测试文件推过长度界，移为同目录独立小测试并按 formatter 收口后，完整入口 EXIT 0；不把首次红项抹掉。

P6-00 不替换产品业务路径；D01—D18 按对应切片同提交归零。01 的首个实际落点为 CG/SE/Action、Context consumer union、DL 本地用途、Workshop HTTP/UI，逻辑 M1/M2 与 M4 首用；实际 migration 编号须在 01 提交前重核，不能预占 `0053`。P5 行为候选与平台结果不随本片 docs/standing 提交迁移，后续 P6 正式平台测试另按其精确候选运行。

## P6-01 施工分母与现役 owner 核对（进行中）

本片产品 parent 为 `b5eba0e75ae3e73d01980da4c128ae21a0e313be`，蓝图输入为 `644da32e5bb8aa8ac83ded35dafd97a0f837701c`；两仓开片均干净。按本轮第四次上下文整理要求重读 P6 设计 §3—4、§6、§14—19 和计划 §0—5、§12—16、§18 后冻结 P6-01 的 T01/T02/T07/T08 与 D01—D04、D13 首消费者分母。此节是施工中核对，不是 P6-01 通过回执。

| 根因/现役事实 | 本片必须同一 owner 修复与核验 |
| --- | --- |
| `ContextRequest`、`Context.prepareRegistered`、`ct_context_packs`、query binding、只读 worker 和 final recheck 当前都以真实 Agent Run 为唯一 consumer；P4/P5 evaluation frame 也按 Run 取样 | 原 Context 路径扩严格 `AGENT_RUN/WORKSHOP_ANALYSIS` union，旧 Agent 行原样迁移；Workshop 用真实 command/problem/execution 和 `CAPABILITY_EXECUTION` 来源范围；旧 evaluation 明确只取 Agent 分支，无伪 Run、伪 Agent、GLOBAL_SEARCH（D01/D02） |
| CG 的 `cg_conversation_episodes` 是历史蒸馏覆盖段，不能代表持续任务；当前没有 ProblemThread/ProblemEpisode | CG 原 owner 加 thread/episode、唯一 origin 与修订；同一个任务续证/纠正不增加独立经历（M1） |
| 当前无业务 Action；`lifecycle-action-plan` 只是安装动作；owner work registry 已有 MODEL/MAINTENANCE lane | Action 加真实执行/step/cut、固定六节点 baseline、幂等/CAS、取消/未知/恢复；接原 owner work 与 quiescence，不建 generic job 或伪 EV 资格（M2/D04） |
| SE `USER_COMMAND`/`runFeedback.record` 是现役 USER 正文入口；`TaskOutcomeFeedbackV1` 强制 Run；SourceKind/RevisionKind/typed receipt 有 SQL 与 TS CHECK | 增 exact 用户问题/观察/结果的 typed 分支与 `CAPABILITY_OUTPUT` 真实生成 Source；输出正文只由 SE 持有，CG/Action 存引用；问题 outcome 不伪造 Run（M1/D03） |
| DL `DataUseKind` 与 `dl_data_use_generations` 无 `CAPABILITY_EXECUTION`；`CONTEXT_DELIVERY` 要求 exact Agent | 增真实本地任务用途并绑定 execution/exact source cut，每个新 effect 检验；`MODEL_PROCESSING` 的 `PROBLEM_ANALYSIS` 仍要独立远程 grant；旧 Agent 分支规则保留（M4 首用） |
| 模型 profile catalog、JSON decoder、transport、配置卡目前无 Action 的 `PROBLEM_ANALYSIS`；CognitionModelRequest 属 CG | Action 自己的 typed prompt/schema/attempt/usage 接现役 transport/profile/grant，不把 Action 请求塞 CG 请求；前后端实际可配置、smoke/preview 一致（D13 首消费者） |
| Workshop 路由/页面只有现有 Cognition 命令与结果 | 加问题/执行/取消/观察/自然结果反馈的真实 HTTP 和 UI，列表分页、Inspector、i18n、键盘/a11y；刷新和 Core 重启后状态仍来自 owner |

升级分母包含干净新库、P4/P5 旧 Context/SE/用途行的迁移、外键与中断回退、现役 Agent Context 回归、HTTP→Action→Context/合成模型→SE→Workshop、并发同键与异文409、SENT_UNKNOWN 不重发、撤权与 Delete 对偶、旧观察不复活、backup/portable/restore 分类、相关浏览器场景与本片性能。最大活动 migration 在开片为 `0052`；实际新增文件及编号以本片最终差异为准，不用暂存 migration 名称冒充提交结果。

### 施工中局部验证（未结算切片）

P6-01 已由真实 HTTP、Action MODEL/MAINTENANCE owner、Context 只读 worker、隔离合成远程 transport、SE 单一输出正文和 CG episode 贯通 READY_RESULT 与 NEEDS_OBSERVATION 两分支。相关 HTTP 五例和 migration 两例 7/7 PASS；续证只新增一个 immutable cut，第二次请求观察转 unknown；同请求幂等和原自然结果反馈未增加 episode。这里仍是合成模型机制证据。

测试发现现役 selector 的 `DISABLED_POLICY` 未被 CT retrieval trace 的 SQL CHECK 接受，已原位迁移该表、保留旧行和 live trigger；未映射成另一虚假原因。恢复审核发现新增 Action 授权外键会阻止 DL 授权替换，改为历史内容为空的身份引用，任何新 effect 仍查询 DL 现役资格；恢复后未完成执行失效、不重放。Workshop 页面、删除与恢复的完整对偶、portable 分类及相关性能仍在施工，7/7 不作为 P6-01 退出证据。

### P6-01 关联审核问题清单（2026-10-02，修复前冻结）

本轮关联测试 47 例中的 11 个红项归为三个共同原因：portable staging 仍限定旧 schema 52（8 例）、分类计数断言未包含 11 张新表（1 例）、取消/删除清了 execution lease 但未清 step claim（2 例）。类型检查另发现测试调用的现役 grant-list 需要用途与 user 两参数，以及一个未用 import。没有发现重复发送或报告迟到复活；这不代替仍待补齐的其他切片分母。

页面审核另冻结：来源请求的迟到响应可能覆盖新选择；全局 Workshop publication 变化会清空正在输入的回答；结果直接显示内部 failure code；span 页缺返回首页；生成报告缺失时缺少可读性说明。生命周期审核补充：删除自然结果反馈来源须撤销该反馈对当前 outcome 的支持，同时保留分析执行事实；多次反馈须按真实接受 revision 排序，不能用同毫秒时间或 UUID 顺序猜最后一次。上述问题由原 owner 一批修复并作对应行为验证，后续不建立绕路状态。

局部修复复验：2026-10-02 Core 关联 40/40 PASS（Action lifecycle 9、capability HTTP 5、P6 migration 2、portable restore 11、empty-target 13）；前端问题面板与 Inspector identity 8/8 PASS；恢复分类入口的 8 个反例 PASS，当前 schema 201 objects / 246 indexes-triggers。修复前 11 个红项全部在原 owner 中结算。上述发生于未提交施工树，仍未结算 P6-01；后续新增反馈删除、来源迟到、浏览器和性能分母单独记录。格式化后的 scoped lint 找出 7 处 hooks/forEach 问题，正按真实刷新身份与回调语义收口；未跑 P6 闭合前的全量根门禁。

新一轮关联审核冻结：Context worker 的直接输入检查未覆盖生成来源的扁平血缘；自然反馈 Source 的删除屏障至 owner 清理之间仍可能展示 SATISFIED；旧 episode 的反馈可改写较新执行的 WAITING_EVIDENCE；CG 的反馈删除扫描未分页；生成报告重复展开完整 UUID 可能超过 SE 的 16KiB 正文界。统一从 SE 读取精确引用/扁平血缘，读取投影立即撤回失效支持，线程状态只由当前 episode 且无活动执行的反馈更新，删除按 25 条 owner quantum 收口，报告引用使用别名加唯一 exact legend 并显式拒绝超预算。上述不是新增切片范围，均属于 T01/T02/T07/T08 原分母，修复后的测试待本轮结算。

第八次上下文整理后完整重读本片治理范围：P6 设计 §0—7、§15、§19 及计划 §0—5、§12.1—12.3；保留原 T01/T02/T07/T08 与 D01—D04、D13 分母，未扩大到后继生成能力。新增真实便携加密导出测试揭示 SE output 血缘误带 Action cut 的 sourceGeneration；在 SE owner 写入时只投影 exact source/revision/span，执行 generation 仍归 Action cut，不放宽便携 schema。

本轮接受/清理审核追加冻结：CG episode 仅在最终报告创建，漏掉已接受但失败/停止的经历；AC 反馈删除仍 bulk 更新且缺 publication；CG goal/ref/output/request 删除仍 bulk 更新；同问题多次执行的 latest 使用毫秒+UUID 顺序有歧义。按原合同修为接任务原子建立 episode/CAS 当前引用、完成时只更新该 episode；删除每阶段最多25条且发布原 owner 变化；latest 沿 CG 唯一当前 episode 读取。首屏 bundle 仍超64字节 gzip，根因是模型配置 client 随语言/onboarding client 进入 startup；将其实际方法/preview及所有真实消费者移为同 UC 模型 client，删除旧入口，不调 bundle 门。

截图审核补充：浏览器流程已跑通但空创建表单把当前结果推到页下，正文 exact legend 的内部 ID 直接显示；当前问题/结果移到新问题表单前，创建表单在当前问题已选时收起；同一 Source 正文的 exact legend 按 status 引用匹配为证据按钮，不另存可变报告或改变来源正文。关联浏览器/a11y/layout 须重新验证。

最后一轮模型边界审核：第二次 NEEDS_OBSERVATION 在已有12条 unknown 时曾用 slice 丢掉最后一条；保留全部原 unknown 与观察问题并经同一严格 schema 复核，超过界就显式 MODEL_OUTPUT_INVALID，不丢未知条件、不再请求第二轮观察。界面接受新执行时清理旧回答 request/draft，publication 刷新仍保留当前输入。千条问题/执行/episode，3 warmup + 30样本的实际 p95 为 accept 9.04ms、read 0.18ms、cancel 0.21ms（预算300/200/500ms）；同量测1000次typed模型发送，取消不追加发送。

## P6-01 工程退出核对（2026-10-02）

实际 migration 为 `0053_p6_problem_action_execution.sql`，活动 schema `0001—0053`；Connector v15 保持。首消费者由真实 HTTP → USER Source/CG ProblemThread → Action 六节点 baseline → 真实 Context selector/worker/pack → Action typed PROBLEM_ANALYSIS/现役远程 transport → SE 单一报告正文 → CG 已接受 episode → Workshop 贯通。工程合成模型响应只证明机制。

| 关联验证 | 最终结果 |
| --- | --- |
| Core owner 回归（真实 Agent Context/worker/query、来源与模型用途） | 205 PASS / 11 平台条件 SKIP |
| 最终 Action/HTTP/migration/current schema/portable 与 empty-target cohort | 61 PASS / 10 平台条件 SKIP |
| exact 非首段 USER ref 的观察/结果、取消与删除后的迟到回答 | 3/3 PASS；没有新增孤立 Source、grant 或 episode |
| Control Center 关联 API/模型配置/问题面板/来源选择 | 69/69 PASS |
| 真实编译 Core + Web 浏览器、刷新、反馈、取消、键盘、axe/layout | 1/1 PASS；最终截图已检查，证据精确链接和当前结果优先 |
| 真实隔离生产 owner 变异 M01/M02/M03 | 3/3 baseline 通过、变异被行为断言杀死；不以编译错误计杀 |
| 1000 problem/execution/episode 性能 | 1/1 PASS；3 warmup / 30样本，p95 9.04/0.18/0.21ms |
| Core 关联类型、Web build 与 startup bundle | PASS；startup 455657 raw / 142869 gzip，未改门槛 |

D01/D02：Workshop union 是真实 command/problem/execution，无伪 Run、Agent 或 GLOBAL_SEARCH；原 Agent consumer 全部沿旧身份。D03：正文仅在 SE，CG/Action 只存 exact 引用与必要执行事实；便携生成来源恢复为无授权来源。D04：MODEL/MAINTENANCE 接现役 owner runner，无 generic job/第二调度器/伪 EV qualification。D13：PROBLEM_ANALYSIS 的 production/smoke/preview 使用同一 Action typed builder/schema/transport；未借 CognitionModelRequest。模型配置方法的原 eager UserControlClient 入口及所有旧消费者已删除，没有转发 wrapper。CT pack persist、来源血缘/删除、Context error 已抽到原职责共享 owner，没有并行生产路径；生产 import graph 无 cycle。

已接受任务原子建 episode，失败或取消仍是 UNKNOWN 同问题组；报告完成只更新已有 episode。SENT_UNKNOWN 重启不重发；撤权阻止新 effect、已发送远程结果可排空；删除立即封闭正文读取并逐25条清理；restore 替换 live authority、失效未完成执行；自然反馈删除撤回其支持，未知保持未知。首次红项和修复原因保留在上方施工记录。

本片没有运行 P6-07 的完整根 test/performance/coverage/platform 分母。真实 P6 模型收益、长期真实使用和 Windows 仍未验证；这些不由本片工程 PASS 代签。下一步直接进入 P6-02A 的真实 QuickJS 训练预览。

提交前静态收口：150个变更源码按现役生产/验证尺寸规则全部通过；scoped format/lint通过，生产依赖图无环，diff whitespace零。恢复分类8/8反例通过，201对象/247索引或触发器；之前246断言遗漏恢复的 immutable retrieval trace trigger，已改为实际247。状态/入口/性能命令计划及构建合同57 PASS / 1 Windows条件SKIP；新增P6性能叶同时加入现役Windows串行计划，未减少旧分母。E2E类型检查通过，配置卡关联复测31/31通过；只抽出实际profile facts展示组件，删除旧嵌套展示代码。SQL换行后的Action生命周期/便携/迁移16/16通过。蓝图的P6分类补充沿同一分类校验器与P5继承条款核对，不复制旧设计。

## P6-02A 工程退出核对（2026-10-02）

本片输入产品/蓝图为上述 C1/B2；实际 migration `0054_p6_capability_training.sql`，活动 schema `0001—0054`，Connector v15。Workshop 的唯一显式学习命令保存 exact USER 目标与来源 cut，经现役 EV work/model attempts/额度、CAPABILITY_BUILD typed builder/transport 生成 immutable manifest/原字节程序/view，再以 EV opaque TRAINING permit 调用同一 Action executor 和真实 pinned QuickJS。改进页只读未合格预览，刷新不重发；没有训练工件进入生产 Source、episode 或 Context。

### 关联审核与原 owner 修复

- QuickJS 宿主/guest 栈边界、JSON 字节与结构、serializer intrinsics、IPC 单响应、RSS/观测失败、取消/退出确认全部由真实 child 行为核验。无法确认 child 终止时明确 TERMINATION_UNCONFIRMED 并关闭 runtime 准入，不重试。
- SE revision 是开放字符串身份；移除误设 UUID 的新 decoder 限制。manifest 使用 CANONICAL_JSON_V1 支持合法负数/小数，程序 hash 仍是 UTF-8 原字节；实际时延/RSS统计不用非负整数 SCJ1。冻结 profile 用现役 canonical snapshot 比较，消除对象键顺序造成的假 PROFILE_CHANGED。
- 原 EV model attempt owner 对迟到取消费用只结算一次且保留 UNKNOWN，不复活候选。RESERVED 重启后计入真实 ordinal，再开新未发送 attempt；SENT 恢复 UNKNOWN 永不重放。预算容量沿唯一原方法，不重复 count。
- exact 当前删除记录优先于旧备份：EV 恢复清除相关程序正文、解释和 lineage 正文引用，保留必要无内容失效及费用事实。原模型恢复 writer 改为按 ID 协调 current authority 与 retired archive shell，修复 DELETE-ALL 被历史 attempt FK 拒绝的问题，不造第二恢复路径。
- 删除 direct/生成来源的扁平祖先都使 body/artifact 清除；同 Action 停止在途 child，清理按有界 quantum。读取在清理前即隐藏失效内容，期满预览不可见；取消、撤权和删除语义分别核验。
- 原 current-schema/upgrade/portable 的静态 ledger、target 类别数与 rebuilt column/trigger 断言按真实 0054 更新；保留历史 rollback 分母。首次最终 portable cohort 中旧 DISCARD=50 失败已修为实际55并复验，不降低门槛。
- 唯一 UC 模型预览 service 与配置卡操作按实际 purpose 共享 builder/schema/transport；旧 service 与重复操作代码删除。Action row decode/read projection 移到实际 read owner、模型恢复协调移到实际 helper，旧实现移除；不是保留转发 wrapper。

### 最终关联分母

| 关联验证 | 实际结果 |
| --- | --- |
| 学习纵链、manifest、Action/HTTP 及全当前 schema migration cohort | 125 PASS / 6 既有平台条件 SKIP，39 files |
| QuickJS guest、guest serializer、IPC/资源与原 bounded STDIO | 53/53 PASS；实际2秒 deadline约2076ms，早于父5秒终止 |
| 真实 Core restart/backup/delete-model-route 与原 Action、current-schema/upgrade 复验 | 47 PASS / 6 SKIP |
| 离线打包 child/WASM、完整 portable/empty-target/materializer、原 EV guidance/cleanup | 首轮47 PASS/1旧数量FAIL/3 Windows SKIP；该13项 empty-target 及17项原费用 owner 最终30/30 PASS，其余未改且通过 |
| 恢复分类及反例 | 8/8 PASS；206 objects / 257 indexes-triggers |
| Control Center 问题/生成view/模型用途与配置 editor | 47/47 PASS |
| 真实浏览器02A纵链＋01回归、刷新、exact Source inspector、axe/layout | 2/2 PASS；截图已检查 |
| M04 三个实际生产变异 | host callback、移除 guest deadline、放大 guest serialization bound 全被实际行为杀死；各 baseline 通过，编译错误不计杀 |
| 变更源码现役尺寸规则/format/lint | 109源码/67生产lint全部PASS；diff whitespace零 |
| 生产 import graph、Core及E2E类型、关联Core/Web构建 | PASS；graph2/2，startup455722 raw/142894 gzip，原预算未改 |

D05/D06归零：生成程序仅由 QuickJS guest 执行；adapter没有 Node eval/vm/shell 或第二 spawn/kill，原 bounded-child supervisor 唯一负责进程/IPC/资源生命周期。学习 route 不能接受代码、TRAIN用途或直接执行命令；无 production artifact writer。ResultViewSpec 按输出 schema 验证只读指针、React文本渲染、受控证据别名和50行分页，没有任意HTML/导航/授权控件。

当前 runtime 只准入本机 macOS ARM64；Windows 尚未验证且未准入。工程 provider 是明确合成响应，真实模型自主创造能力与 L2 独立收益为 NOT_RUN；短片段静态检查不构成无记忆或泛化证明。没有运行 P6-07 的完整根 test/performance/coverage/platform 门。下一步按计划进入02B的保护协议、gap、slot/UC选择、评价与显式激活。

关联日志 SHA-256（含首次红项日志，避免掩盖历史失败）：

- `sapilume-p6-02a-final-owner-closure.log`：`1a23fbebe22b2080e81cc0802274d1a0cf90d4ac28d58cd4c6aaf85b1e0564b2`
- `sapilume-p6-02a-final-runtime-tests.log`：`2dd94b9ea54b0f3b4a7def32cd216c074fc28f05de558bb2da453f859976b382`
- `sapilume-p6-02a-final-restore-schema-tests.log`：`22bf682118989909179cf46b5afe279a46dc3c281d8ec48258d760014e72ecff`
- `sapilume-p6-02a-final-packaging-owner-regression.log`：`6aaad4a296731927d6c0c4b2e358665e81022415962f7cf90986e77551959358`
- `sapilume-p6-02a-final-empty-billing-tests.log`：`7aaaf5ac89f99742d8b193412664355676bbefc5427e0ce9426122d8b8ccdce6`
- `sapilume-p6-02a-final-classification-tests.log`：`f303edc1c5ea8916074574819f624043db6062df361900b77af75aec8c302863`
- `sapilume-p6-02a-final-ui-tests.log`：`ba510c36b788763ee82903b011d4c324ca3f7905b2852bb7e2ac7451a4d266f2`
- `sapilume-p6-02a-browser-tests.log`：`9f3de18362a576f46fe32b2f0fe08540ea40e6f40367942a5adf9928e7cb81e8`
- `sapilume-p6-02a-m04-mutations.log`：`da2162a5a0a19ebcea120503bdf97c58eda7d19ee90af60aca9e8ae164efa469`
- `sapilume-p6-02a-import-graph.log`：`87e9753a35f1739d8a0f2ac8cfea9d250208ffbafb3bb9d2e746a559917750b2`
- `sapilume-p6-02a-scoped-format.log`：`0eb7fdf4562681a2e68a368f5683a9fbbdf669f361e9fef03047c03c135cce39`
- `sapilume-p6-02a-scoped-lint.log`：`2d875a1e2cc0aa08a389500e7c79de1cb7455714d46a3abcd370b93c600526da`
- `sapilume-p6-02a-final-core-typecheck.log`：`352d3afbb46172acd48564088d02dcd4891f3f8e0994b281bce786580ab48d2f`
- `sapilume-p6-02a-final-e2e-typecheck.log`：`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`
- `sapilume-p6-02a-final-core-build.log`：`814df75cf1379e7f485d854b6d9a3e54de71e34c0e353139ac3209ab90e31901`
- `sapilume-p6-02a-final-ui-build.log`：`4217ecfe5193ef762fb5055128fe1717de169dcb8563694c116158a5c0830cb0`

## P6-02B 开工与关联问题冻结（2026-10-02）

产品输入C2 `3f8ab090fcf8ddd00bd795ee189fb0f5e451c79a` / tree `4d75a65ee3b1a87854c43e6556d8472846eb05ca`；蓝图输入B3 `23986cd329f26e7fffec4eedf153f77a9b519400`。两仓开片干净。已重读设计§4.2/§7/§13.1，计划§3.2/§7/§11.2—11.3及§14—16；本片T03/T04/T05/T08、D07—D09/D16，不进入Connector16、TaskQuery或完整自动包络。

施工前冻结现役问题：EV单programme主键/所有旧join在多slot下歧义；旧configureProgramme停止事务清active/previous且route override撤回模型路由；active/frozen/token同enabled短路；evolution.enabled唯一writer须转交UC mode且保留legacy-only选择。旧units两臂和ordinal<100不能承担A/B/C/消融/确认；旧COUNT(*)与删除100条evaluation会丢group已见边界；当前学习只有显式USER目标，尚无持久CG/Action revision补扫、保护协议或资格。按共同owner分别迁移，关联测试逐步验证，不建第二active/evaluator/计费真值；本节不是本片完成回执。


### P6-02B 生成前协议接入与关联验证（进行中）

- 现役 `CapabilityLearning.accept` 在同一 SQLite 事务内先冻结 EV gap/protocol/38 个分组案例，再保存学习尝试；生成请求只读取 8 个 TRAINING 输入/反馈，不携带 protocol seed、隐藏 case identity 或隐藏正文。原 `ev_evaluations` 绑定 candidate 并投影 QUEUED；未新增结论 owner。
- 用户学习入口提供 7/30/90 天评价窗口，命令记录该选择；协议记录实际 profile token 上限、固定 runtime 资源指纹、当下库快照及每日额度下界。当前纯 compute C 的机制预算上界是 181 次模型调用、每日 8 次至少 23 天；此记录不是实际 L2 实证结果。全比较实际执行预算仍须在 Action EVALUATE consumer 完成后核验。
- 构建 NO_NEW/不足/失败、取消、SENT 重启未知及 source 删除沿原 owner 结算评价；暂停且零预算的 restore 模式条件在原 recovery owner 修正。缺失/损坏独立标签为 UNKNOWN，不暴露标签错误正文。
- 首轮关联测试 16 PASS/10 FAIL；9 项为误写旧 TASK candidate 的 `training_evaluation_id` NULL 合同，1 项为其重启表象。恢复原训练关系，由 learning attempt 的 evaluation id 和原评价 candidate 指针绑定协议，未增加兼容路径。另修复迁移测试泛型类型错误。
- 复验 `/tmp/sapilume-p6-02b-producer-owner-tests-r2.log`：5 文件 31 PASS，覆盖真实 HTTP→typed builder→同一 Action→实际 QuickJS、训练隔离、失败、取消、删除、Core reopen/restore、协议评分与 111 份清理容量。Core production build PASS；test typecheck 与 UI 的新增窗口关联验证继续。
- 尚未实现的 exit：实际 A/B/C/消融 EVALUATE 派发与 opaque permit、原费用 owner 的 Action effect、CG/Action revision 自动诊断、合格激活与 TASK 再调用、嵌套有限依赖及删除/便携分类。02B 保持进行中，不提交切片完成或 L2 PASS。

### P6-02B 同 Action 比较与原评价编排（进行中）

第16次上下文压缩后已重新完整阅读当前P6详细设计（786行）、施工计划（725行）与CONTEXT（736行），分块核对并补读工具截断部分。本轮为第17次压缩，下一次强制全量重读在第20次；目标、C2/B3输入和02B边界保持不变。

A沿现役PROBLEM_ANALYSIS路径；B只从当前案例生成暂时方法，以同一个Action和QuickJS执行，方法仅在受保护trial内；C调用候选，消融按冻结规则移除首个compute，输出合同失败仍入分母。EVALUATE不能发布Source、Workshop、episode或Context。原EV physical model attempt和原Action step在同一事务reserve/send；没有第二计费账本。每日额度耗尽由Action释放claim并等待原programme下一个UTC额度窗口，同一个CONSUMED组与permit续行，不换身份。

原ev_work的LOCAL evaluation步骤逐项派发，子执行未结束时不占claim；原ev_evaluations统一保存最终结论。验证组按ABC/BCA/CAB轮换，随后10组新确认。实际工程反例完整执行170个trial、30个隐藏分组、121次模型调用（16940 tokens），按原评分诚实FAIL/CONFIRMATION_FAILED；训练工程counter没有通用求解器，不构成真实L2收益。实际纯compute路径121次、每日8次至少16天；生成前协议仍冻结181次保守机制上界、至少23天，不混同两者。

关联分母：B/消融/额度与原Action、EV计费、0055迁移cohort为52 PASS/6 files；完整编排、protocol、TRAIN与试验纵链为27 PASS/4 files。Core生产build/typecheck及test typecheck通过。首次B类型错误为缺CapabilityBuildAccess import及其三处连带implicit-any，已同批修复。尚未执行根全量门禁。

本轮审核又冻结同一生命周期组问题：BUILD到期前缺准入检查；删除训练来源未覆盖私有评价执行/临时方法/标签；恢复仅清TRAIN工件；协议总调用/token/时间额度缺发送前检查；UNKNOWN根费用可能漏入最终资格；暂停等待理由成功后未归零；普通生成方法缺冻结问题类别一致性检查。正在原Action、EV、Learning、restore owner内统一修复及验证，不将52/27项PASS当成02B退出。

### P6-02B 删除、恢复与协议费用边界复验（进行中）

在原Action SQL invalidation中抽出一次实现，原EV容量清理和学习删除共用它：RESERVED失败，SENT成为UNKNOWN，Action步骤成为SENT_RESULT_UNKNOWN；已结算费用不退款、不重放。EV受保护内容清理按剩余quantum处理，保留permit、case/group消费身份与费用，清除TRAIN/EVALUATE工件、临时方法、结果、输入、标签和protocol正文。学习取消扩展至仍进行评价的PREVIEW_READY；原学习维护步骤负责取消后的内容清理。成功推进原Action步骤同时清除等待理由。

BUILD在claim前有界退休过期协议，发送前再核验；生成类别必须等于冻结类别。协议记录单次token上限，原EV费用事实汇总未知/未结算用量时按该上限保守预留；A/B物理effect reserve前核验总调用/token/时间预算。根费用UNKNOWN或不可执行的试验结算为INCONCLUSIVE，保持20验证/10确认的计划分母，不将未执行A/B解释为能力失败。

首次生命周期cohort为27 PASS/1 FAIL，失败是新增DL依赖使撤权后的已发送BUILD无法绑定。原EV允许已接受的BUILD body绑定但保留INVALIDATED，后续TRAIN准入仍拒绝。第二轮30 PASS/1 FAIL是将该失效误报为到期；原evidence检查改为先核验用途授权再核验protocol准入。最终生命周期/完整编排/原学习/容量与三个发送前预算边界为26 PASS/4 files；7项真实Core生命周期包含发送中删除与迟到费用、用户取消、真实备份恢复和UNKNOWN停止，不恢复已发送动作。原TRAIN两轮恢复/reopen6项及原migration4项在首轮另通过。类型检查误用tsconfig.tests.json的环境错误已改为仓库实际tsconfig.test.json；正式test types通过。

真实SE case读口已接入原冻结/训练反馈/Action输入/EV评分：输入不复制到EV正文列，USER标签只由EV读取；输入时间cut、用户、exact span、原始生成来源血缘均由SE现役接口核对。相同Source事件/同源派生case在原case身份中保留不可变无正文哈希，清理之后仍不能换UUID再次藏题。删除真实输入或独立标签要清除其支持的能力body及私有实验；这是机制实现，尚无当前用户历史或真实provider实证。

真实case首轮为28 PASS/2 FAIL，两个新case失败共因是空lineage误调用SE要求非空的exact read；另test types两处readonly fixture赋值错误。已在原读取函数允许合法空lineage，并将测试生成数组显式复制为可修改fixture；复验进行中。容量/0055分类、显式合格激活、普通TASK复用、有限嵌套、持久revision gap补扫和三候选真训练修订仍未闭合，02B继续施工。另已确认当前TRAIN预览执行使用目标cut，生成请求的8项TRAIN反馈不能代签8项实际训练case执行；后续真实训练/结构修订必须在同Action内补齐，不以counter预览冒充训练分母。

### P6-02B 八例真实TRAINING执行接入（进行中）

原EV case permit按split冻结实际用途：TRAINING只签C/一次，Action为TRAIN且experiment permit单一路径；隐藏比较为EVALUATE。两个用途的私有工件都由原EV保存，Action不发布这些私有执行到Workshop。原目标cut的TRAIN预览继续只承担用户预览；8个保护TRAINING case各自经同Action/实际QuickJS执行、按独立oracle评分。

生成前协议现明确冻结训练质量下限0.8，与首域验证质量下限一致；收完8个训练结果后统一判断训练错误和质量。工程counter实际0/8，原评价FAIL/TRAINING_FAILED，停止在隐藏输入消费之前，LearningAttempt如实FAILED；不能拿结构合法或预览有输出代替训练通过。这一修正使此前完整170个隐藏trial工程反例只成为历史机制回执，不能代签当前完整链。当前完整有限计划另验证：8 TRAINING、20组ABC轮换/消融、10新确认；全部arm为三次时278个唯一trial，纯compute C/消融一次时178个。通过训练后的实际完整隐藏比较尚未在当前候选上取得工程闭环，真实L2仍NOT_RUN。

关联cohort为21 PASS/6 files：8个真实TRAINING反例与期满、有限计划、7个生命周期、2个真实SE case、5个A/B/C/消融/额度consumer及4个0055迁移。Core build、production types和test types通过；新增冻结训练阈值字段的最终复验继续。本片仍未退出；后续有限真正结构/训练错误修订、同gap三候选上限与新事实重启、原revision gap补扫、显式合格激活/TASK复用、有限嵌套和分类收口都需要完成。

### P6-02B 同缺口有界修订与根授权（进行中）

真实SE case补验19 PASS/4 files，test types PASS；冻结训练阈值补验13 PASS/3 files。根身份首轮26项为25 PASS/1 FAIL：重复目标入口被提前的缺口检查返回422，原HTTP合同要求状态冲突409；已在原路由映射同缺口状态冲突，未削弱重复目标限制。

学习尝试保留root/generation/authorization operation与唯一前驱；后继只由原EV工作在短事务中创建，随后原CAPABILITY_BUILD步骤执行。每缺口同代最多三个候选，复用原local grant、exact cut、model及截止时间，不续授权、不扩窗口。builder只可读取前候选结构失败或八例TRAINING输入/expected/actual；隐藏题、seed、逐例标签不可进入修订。已消费隐藏评价拒绝/未知则保持HOLD，不再用隐藏结果调参。原请求GET与取消投影实际后继，修订不会成为UI孤岛。

关联cohort29 PASS/6 files；实际三候选合计24个TRAINING反例、3个物理构建费用事实，EXHAUSTED且零隐藏消费；三次确定schema错误同缺口停止；actual QuickJS输出合同失败后builder获得原失败程序，并由根请求取消实际后继；撤销原授权后不重签grant、不创建后继。Core build、production types及test types PASS。此为工程机制与反例，不构成真实模型L2收益。本片仍在补持久revision扫描、合格激活/TASK复用、有限嵌套和分类/容量收口。

### P6-02B 持久经历扫描与 GAP_REF（进行中）

CG/Action原持久owner在实际业务revision变化时推进change_seq，EV原programme保存两路seq/id游标；通知只负责提前唤醒原扫描工作。每量最多消费每owner25行，事务失败同时回滚诊断与游标，真实Core重开后可以补扫。独立性按问题、原始Source血缘和native session连通归并，同问题重跑或共享底层观察不增加独立经历。仅明确实际结果/故障进入重复不足门，不从Source数量推导经历。

首轮扫描关联23项为21 PASS/2 FAIL，原因是原Action Source ref含sourceGeneration而CapabilityGap只接受exact三字段；在原边界显式映射后23 PASS/4 files。GAP_REF首轮46项为43 PASS/3 FAIL及1处test types错误，三失败共同原因是新夹具创建问题绑定后仍以空inputRefs接受TASK；修正实际任务输入及显式fixture类型后三项通过。没有改判据或把缺资料诊断当方法缺口。

GAP_REF沿原Workshop学习入口复核gap revision/READY/BUILD_METHOD及实际支持episode revision；其支持Source及派生祖先进入原lineage，CG EPISODE依赖由原EV原子冻结。改变非主问题的USER结果会失效评价，未发送BUILD在claim前退休且零费用；删除另一诊断episode的Source会清能力body、私有TRAIN/隐藏case，同时保留消费身份。诊断Source反向索引保存在EV明细中，不以全JSON扫描代替删除索引。

诊断只冻结满足门槛的三条独立支持经历，同时记录当前独立组总数和事实cut；首次构建冻结cut，同代后继不刷新cut，重开仍需要该cut后的独立证据。超出有界诊断容量明确BLOCKED/HOLD，不丢掉复杂经历后冒充可学习。已有方法仅在当前有效库、真实输入schema及可判断的适用条件都满足时才标适用；自由文本条件保持待判断。用户修正消除重复不足时撤回未构建诊断。

上述收口关联21 PASS/5 files，Core build、production types、test types PASS，涵盖真实Core重开、游标回滚、共享观察、GAP_REF重放、非主支持变更/删除、支持不足失效、超量native lineage和Source反向索引查询。上下文压缩19；上次全量P6设计/计划/CONTEXT复读在16，下次必读在20。本片仍未退出；合格激活、普通TASK持久复用、有限嵌套、真实候选容量与生命周期/分类收口继续施工，全量门禁留在P6-07。

### P6-02B 正文容量、过期私有内容与0055分类（进行中）

同一EV保护谓词用于历史容量和过期清理：active/previous、未结束Action、仍有有效生成Source的CG结果、实际未结束修订、未结算比较与冻结初始库都保留所需正文。TASK修订parent只保留身份关系，已结束的child不永久占据父版本正文容量；旧BEHAVIOR_POLICY清理语义保持原合同。容量量子自身为短事务，清正文/降IDENTITY_ONLY的最终写入原子，已消费身份和物理费用不删。列表/计数只投影MATERIALIZED，shell没有可复用资格。

过期/CANCELLED协议经原Learning维护量子清实际Action引用、TRAIN/trial artifact、临时B方法、评分、case正文/标签与protocol正文；结算内容不可被改分或清理后重新写入。首次关联24项为23 PASS/1 FAIL，暴露过期候选被其自身未结算评价错误保护；保护谓词明确排除被清理自身评价，保留其他真实consumer。新增三个真实Core测试首轮21项为20 PASS/1 FAIL：超过100条实际生成历史揭示历史owner会重复清已CLEARED manifest，触发原不可变约束；在原清理写入加AVAILABLE条件，未放松不可变合同。两处test types缺少应用命令的evaluationWindowDays，在实际fixture显式冻结30日。

最终复验21 PASS/3 files，含111个实际合成provider生成的body、111个Action预览和111个私有trial接受/消费，达到100条时拒绝并验证零部分grant，量子清理后继续建立新评价；最终111个IDENTITY_ONLY与111个CONSUMED身份、111个物理BUILD费用事实保持，正文清空且FK零错误。模拟UTC额度日只证明维护和预算机制，不是真实自然日/provider效益回执。实际B完成后的TTL清理保留结算费用；真实结构错误后后继BUILDING保护前驱，后继已生成才回收前驱正文。

0055恢复分类按实际迁移schema扩到212个table/view、286个所属index/trigger；6个新EV受保护明细沿原DEVICE_LOCAL/DISCARD portable分类，exact SQLite backup保留合法身份和原恢复屏障。分类8项检查PASS；Core build、production/test types PASS。持久row解码移到唯一SQLite序列化文件并删除旧同文件定义，原store保持800行以内。本片仍未退出，显式激活/普通TASK持久复用、有限嵌套、当前完整TRAIN→隐藏比较机制及关联性能/最终审核仍待完成。

本轮7个生产owner文件的关联source-quality静态检查已将全部长SQL行一次列清并折行修正，最终7/7无问题；关联Biome lint无问题。激活前置已接入UC唯一有界use_choices codec（按capabilityId最多12项，ConfigStore原CAS），EV现役active library只有同时对应用户显式candidate/authorization选择才可列入。尚未提供激活写入口，本段不代表候选已激活或普通TASK已复用。

### P6-02B 显式合格激活、普通 TASK 与重启复用（进行中）

第20次上下文压缩后已完整复读当前P6详细设计786行、施工计划725行、CONTEXT736行，分块核对截断部分。本轮第21次，下一次必读在24。C2/B3未推进；02B仍在施工。

扩展原EV activation生命周期为显式slot参数，删除旧无slot `activateContextPolicy` 入口。用户命令用同一短事务保存UC use choice、UC approval/manual authorization、exact CAPABILITY_EXECUTION grant和EV TASK_CAPABILITY指针CAS，幂等回执沿原EV command owner。0055只在实际首个TASK消费者到来时建slot，并以同问题类唯一ACTIVE索引限制主版本；逻辑capabilityId冻结在协议，来自同类新gap的替代版本复用原slot，旧BEHAVIOR_POLICY/default及观察分母保持原合同。明确资格不等于使用授权；来源、runtime/model/selector/prompt、epoch失效阻止激活。

关联激活4项测试通过，覆盖不合格拒绝、slot失败的UC/DL/EV完整回滚、原命令重放、双命令CAS竞争、稳定capabilityId、暂停学习保留有效active。此处用显式标注的owner-level synthetic qualification fixture，未代签L2或真实完整学习收益。P5旧schema迁移/协议合计14项通过，评价详情页面8项通过。TASK详情不再用BehaviorPolicyBundle误解析能力manifest，HTTP只投影有界描述、适用范围、指针及可用性，不投影程序、seed、oracle或隐藏正文。

普通TASK显式接受已活跃capabilityId，冻结原版本/digest、UC authorization与local-use grant；复用唯一Action claim/运行器/计算预算。当前Workshop纯文本没有可信任务类别时，AUTO保留明确baseline，不以相同JSON输入形状臆测适用。Workshop显示真实已活跃库、所需输入/条件/排除范围；其首个真实GET consumer只请求activeOnly有界分页。确定性TASK不新增模型effect；Action的step只保存中间计算，最终唯一正文进入SE CAPABILITY_OUTPUT，并把方法训练来源和本次输入合并为exact lineage。CG与Action保存最终引用，结果组件读取这份SE正文和冻结的ResultViewSpec。取消、失败、SourceDelete、恢复沿原owner清step正文；正常升级时旧任务pin旧有效版本有限排空，新的接受读新pointer。

新SQL初次查询误用了不存在的body.learning_attempt_id；关联测试一次列出此问题及测试误引用未公开actionStore、结果文案误把计算称作模型。修复原查询为ev_candidates的实际learning_attempt_id，并以原Action adapter读取测试事实。后两次测试指出测试将CONTENT_REMOVED及NULL payload误写为DELETED/无身份行；按现役SE合同核对，保留身份、正文为NULL。

最终普通TASK 7 PASS：实际QuickJS计算/一份最终SE正文及方法lineage；实际Core关闭重开后的未结束TASK恢复；未知显式方法零部分grant；普通升级旧运行排空/新任务采用新revision；撤使用grant阻下一步及取消清中间正文；删除方法来源即时关闭派生正文、量子清最终payload；撤未来EVOLUTION_ANALYSIS仍保留已合格方法的独立TASK使用授权。撤未来学习分析的原EV dependency invalidation现在区分TASK的已结算QUALIFIED与未结算评价，未放松Source/Delete/runtime/profile安全失效。Core production build、test types、CC types通过；页面相关12 PASS，含显式选择/适用条件及声明式真实结果展示。

实际0055迁移schema复核212个table/view、287个所属index/trigger、无分类缺项/FK错误；新增1项为TASK主类唯一索引。分类测试更新实际分母后8/8 PASS。全量根门仍留在P6-07；02B有限嵌套、完整工程学习链、相关性能/审核与提交退出尚未完成。

### P6-02B 有限依赖、完整工程链与本地退出

上下文整理22、23继续原02B；全量治理文档上次复读20，下次24。原三独立经历scanner改为依实际WAITING_OBSERVATION/EvidenceGap诊断资料不足，删除Source数量启发式；一个Source中完整输入不被误当缺资料。有限invoke在同一Action执行内保存真实子step，继承opaque目的/arm/case/repeat/epoch、原权限与累计root预算；exact依赖来自冻结库，最多两层，无递归、无child新grant或预算池。实际父提交中断后关闭/重开Core复用已提交子步骤；执行因累计预算到达上限而停止。依赖Source血缘加入原EV反向索引并沿原Delete清理。九项嵌套验证包括冻结库外引用、错误digest、第三层拒绝、active父正文保护已完成依赖、EVALUATE零生产Source、真实restart及root预算。

原EV rollback生命周期扩为显式slot，删除旧rollbackContextPolicy入口；previous仅在资格、依赖及原使用授权仍有效时恢复，否则原slot回baseline，不重授grant。实际TASK三种previous有效/过期/撤权反例通过；暂停学习与撤未来学习分析继续保留独立的合法TASK使用。

MOCK_SCORER_ENGINEERING_ONLY整链由三个真实BASELINE TASK及USER不足反馈触发GAP_REF，经typed合成provider生成程序、真实QuickJS TRAIN、固定A60/B60/C38/ABL20共178次Action试验，结算QUALIFIED，显式HTTP激活，新TASK及真实Core重开成功。只修改合成评分边界，不手工补完整change-analysis solver，也不读取隐藏oracle构造答案；模型port/跨额度日均明确工程模拟。旧被重复清空的EV body在SourceDelete后续量子触发immutable约束；修复原clearDependentEvaluations写入的AVAILABLE条件。最终所有私有正文、trial artifacts及反向refs清空；30个CONSUMED隐藏身份和物理费用保留，FK无错误。

实际加密便携导出/staging restore保留合法SE正文；38个case、真实B程序及其私有产物、EV授权和Action执行均不导入。修复两处生产portable schema54校验及所有当前迁移预期为55，历史失败场景保留旧版本。schema当前212个table/view、287个所属index/trigger，8项恢复分类验证通过；没有第二export owner。改进页原详情读口修正TASK case统计，并以LEFT JOIN及实际learning/trial绑定包含BUILD和A/B费用，不改变旧行为策略选择语义。新完整链断言121物理模型调用、12100 input/4840 output tokens，未知用量不被归零。

关联验证事实：
- Action/Evolution/Context/恢复/旧路由/HTTP共50 files、277 tests的最终收集批次为270 PASS/1费用汇总FAIL/6既有平台条件SKIP；费用根因修复后的完整工程链、激活与原费用/旧路由4 files共32 PASS。先前两项恢复fixture失败已在原fixture声明BEHAVIOR_POLICY/default并复验。确认问题归零，重复测试不相加制造分母。
- 当前schema关联首次37 files为102 PASS/4 FAIL/6旧平台条件SKIP；四项分别为当前迁移名称、触发器清单、两个测试学习并发前提，全部原位修正，相关16项及最终嵌套9项通过。便携与staging共29 PASS/1旧分类数量FAIL，原分类61项核对修正后13项通过。
- CC关联14 PASS；真实浏览器P6三个路径通过（训练预览、问题分析、合成资格fixture的改进页显式激活→Workshop选用→结果/刷新），实际axe/layout及截图检查通过。浏览器合成资格不证明L2。startup455819 raw/142920 gzip，原门槛不变。
- 1000真实owner问题/episode/execution、3warmup/30采样的关联性能PASS：accept p95 10.606ms、read 0.202ms、cancel 0.227ms。有限嵌套预算反例独立通过。
- M05两个隔离/发布、M06 slot、M09 pause四个实际生产变异均被实际测试杀死；已纳入原根不变量入口，未在本片运行完整根门。
- 改动175个源文件尺寸/AST/函数质量检查归零；104个关联生产lint文件通过；Core build与production/stable/test/performance types、CC build/types通过。全量构建会清dist，因此一次误并行验证已终止作废，正式复验使用完成后的构建。
- 必须删除的旧路径：action-training-port.ts、activateContextPolicy、rollbackContextPolicy、同文件被迁移的artifact/step/恢复/observer实现。旧文件删除、旧标识全树搜索为0；原SQLite owner的物理文件拆分无重复定义或第二状态机。

本片工程状态P6_02B_IMPLEMENTED；migration0001—0055 / CONNECTOR_V15，下一片P6-03。L1/L2真实模型生成与能力收益NOT_RUN，14自然日/100真实任务、L3及Windows证据未执行；未调高产品日预算、未触及当前用户profile/真实内容、未push/cutover/release。P6整体未闭合，完整根门留在07。

## P6-03 开工边界（2026-10-02）

输入产品`a2abca97cf18ad78ef3fbe533505c81a998edd9b`/tree`2513b38d48deb872296c84a85ffacff001067498`；蓝图`472bd827bbe8d97cf8cda9b6f791ab176ce6b0d1`/tree`64570525d4eb1358075b80f21bbce38e68fcdd99`。02B跨仓standing46 PASS/1 Windows条件SKIP与333项checksum通过，两个仓工作树在03开工前均干净。首次standing指出manifest migration及恢复分类增补遗漏，已在原蓝图字段/计划内同步，无产品行为补丁。

本片只接入四个Codex原生工具及其真实AR请求身份消费者：run/status/cancel/observation。共享contracts、bridge、Core与六adapter同一次v16切换，Codex声明capabilityExecution=true，其余false；不留v15执行兼容路径。原Binding/installation/fingerprint/session/run鉴权归一caller，同CapabilityCommands与唯一Action执行器，不建新执行服务。FROM_CURRENT_USER_TURN只引用该turn已接受的USER Source；迟到capture保存在AR有界WAITING_SOURCE请求，事务绑定执行引用，固定最长5分钟不因重试延长。停止、关闭、删除、撤权、rebind、restore与过期沿原owner阻止迟到接受；新合法turn查询旧执行仍复核用途。

关联T06完整请求/竞态分母及六adapter既有capture/context/stop/repair回归，真实隔离MCP stdio四工具协议；不增加原refresh/exposure额度。观察严格区分原USER/真实工具ref/未验证Agent报告，不把工具ACK或Agent自述记为USER成功。必须删除的旧路径为v15活动wire/descriptor/fingerprint/native资产及测试消费者；不删除历史回执。本片尚未实现或验收，完整根门仍只在07。


## P6-03 关联审核与工程退出（2026-10-02）

活动migration为`0056_p6_native_capability_requests.sql`（0001—0056），Connector v16。原Action/CG origin约束只扩实际AGENT_TURN消费者；保留已有行、索引和触发器。AR新表仅保存请求身份/原Source refs与executionRef；观察幂等可引用同一执行，不能用唯一execution索引禁止多次观察。accepted记录不复制执行步骤、正文或outcome。Source通知只唤醒，持久pending索引、Core启动补扫与短事务接受/绑定沿原MAINTENANCE执行。

四个工具实际调用shared bridge/Core鉴权；Codex真实descriptor声明独立capabilityExecution，其余五个false并诚实返回UNSUPPORTED。旧v15活动wire由单一常量原子更新，HTTP明确拒绝15；历史回执不改写。原生USER目标只引用原turn完整LIVE Source与匹配原payload hash；未捕获目标不生成Problem/Action。精确USER观察沿原SE command receipt和CG episode结算，AGENT_REPORT保留未验证Source身份；伪USER、跨turn USER、无真实记录的TOOL观察均拒绝。当前SE没有新增原生工具记录生产入口，因此未把普通Agent tool文本认证为可信工具观察。

审核问题先收齐再按owner处理：原hash带sha256前缀与span裸hash不一致、额外caller字段未进入统一adapter identity投影、observations误设execution唯一约束、删除Run漏清AR新FK、schema发布metadata/升级ledger/portable上限遗漏，以及旧测试fixture的schema/consumer union。分别在原SE捕获读取、catalog identity、AR schema与Run删除、迁移/portable owner及测试输入中修正。恢复pending原epoch失效；新合法turn可查旧结果但复核CAPABILITY_EXECUTION，不解除旧Run终态。原Root组合的新增装配收回现役capability composition；删除重复createProblem路径、未使用participantId和旧MCP说明，没有兼容wrapper或第二执行器。

### 本片最终关联分母

- native四工具纵链17/17 PASS，包含capture先后、status无副作用、请求幂等冲突、固定5分钟、取消/关闭/停止/rebind/撤权/Source delete、合法后续查询、新turn观察续行、原USER成功与ACK未知、Core重启补扫、实际MCP stdio、exact backup与Run tombstone/有界删除。实际stdio使用隔离CODEX_HOME和现役生产MCP实现；未使用当前用户profile或真实远程费用。
- catalog/HTTP/UC关联cohort先为61 PASS/4 files，其中native16；增加Run删除后最终native17 PASS。六connector原包回归为174 PASS/7平台条件SKIP/18 files；六adapter capture/context/stop/原生安装repair与原stdio刷新回归为217 PASS/125平台条件SKIP/9 files。shared bridge23 PASS，旧MCP12 PASS；原refresh次数与Context exposure不扩。
- schema/Action/CG/Context/DL/restore关联45 files首次124 PASS/17 FAIL/15平台条件SKIP，完整收集17项后修正。39 files复验92 PASS/3 FAIL/15平台条件SKIP；三项均为current ledger和portable max遗漏，收齐后修正。最终5 files/27 PASS包含native17、current schema7、upgrade1、真实加密portable1和0056全事务rollback1。既有填充Action与CG行的0055后升级保持原内容与FK；失败发布恢复exact v55。
- 实际schema分类213个table/view与291个所属index/trigger，分类8/8 PASS；AR新身份按DEVICE_LOCAL/DISCARD portable分类，exact backup仍经epoch复核。
- 相关contracts、bridge、六connector、Core生产build以及Core生产/test/performance类型、CC关联类型均PASS。最终组合整理后Core build/types及native17再次PASS。73个关联源码质量及33个生产lint通过，git diff whitespace通过；没有运行完整根门。
- M07两项真实生产变异（Agent报告进入USER outcome、移除旧Run终态阻断）使用原隔离mutation runner和上述实际纵链测试，均被测试杀死；加入原根不变量入口，没有新证明系统。

本片工程状态`P6_03_IMPLEMENTED`，下一片P6-04。真实模型生成/能力收益、真实长期使用及Windows未执行；Windows按用户允许省略。当前使用合成内容与隔离native身份，不把MCP ACK、mock评分或平台条件SKIP记为真实用户效果。完整根门保留至P6-07；未push/cutover/release。


## P6-04 开工边界（2026-10-02）

输入产品`f9a2ddfa2a6805dd72cc3039b9cf8e0dc50dd50f`/tree`1af15ae999f107e8e3be5a507c7aaf15651e9f1e`；蓝图`cd1aa931057b074eed6ff394001c276f2f6b5996`/tree`9c4fa61e8f0c25c157b9ca741120ec944f805fe5`。03跨仓standing46 PASS/1 Windows条件SKIP、334项checksum通过，产品和蓝图在04开工前干净。

本片沿CT唯一selector/query/renderer、CG唯一purpose prompt/coverage/review owner施工；Action/EV已有purpose保留各自owner。必须删除旧前1200字符、12长词路径和全用途Cognition提示长串；新TaskQuery由Context/Workshop/Search及evaluation共同消费，4096句边界、首尾配额、约束/否定/末尾修正及exact原文offset。分词基于锁定Node24.19.0 / ICU78.3 / Unicode17.0，最多32个64字符terms。后续关联退出仍需短路/远程一次query用途/资格版本、真实双renderer预算、QuestionIntent/原review链、稀有信息coverage及T07同预算质量/调用/实际延迟比较；完整根门只在07。

### P6-04 施工中事实（2026-10-02，未签退出）

真实任务已沿原Problem/episode、Action执行与CG review owner形成EPISODE初问和最多一次EXECUTION必要追问。QuestionIntent绑定同一变量、分支及exact USER refs；本地模板满足表达时不调用模型，超长条件仅可在独立REVIEW_QUESTION用途授权下发送一次。问题与答案保存前复核目标/代际，答案先成Source，再按明确USER原文结算原episode/Action outcome；沉默、不知道、均不符合保持未知。原P5 session/24h/7d更严交集保持，25小时后仍受周门，合成时间推进不计自然日。已删除已报告任务结果后再创建OUTCOME_REF问题的生产入口，历史Source/机会/finding保留。

复盘真实运输的3条主路径、撤权/删除晚到响应2条均PASS；晚到不能交付问题，但原model_attempt记录保留真实已发送事实及合成transport返回的usage。三个模型协议及严格变量/ref/一问/超预算共8项PASS；这些usage是合成计量机制，不能签真实模型token收益。原P5 review18项回归及新选择4项通过。前端设置/复盘39项通过；新增用途文案沿按需设置模块加载，初始gzip143191字节，保持143360原门槛。

Context request_identity改为原查询/cwd的摘要、native consumer/purpose及Run冻结policy、认知head和依赖摘要；模型profile/generation、用途代际、delete/restore及实际prompt/selector/renderer版本从原owner读取，不保存查询正文第二份。重放沿原Context路径复核当前权限、head、自然时效、exact Source query、证据、QA资格及P5标准/策略。旧不透明identity不再交付，但历史解释和成绩保留。七种SQLite重放不利变化、当前合法重放、QA过期时正文关闭及原Context回归已通过相应修复；错误码保留原权限拒绝优先级。原生能力客户端按既有8MiB wire读取能力结果，普通响应保持256KiB；两条运输代码路径的大结果与超限拒绝及原客户端共27项PASS，这不代签Windows平台验收。

0057在原CT model-call和CG review表扩真实consumer，并重建原ct_context_packs原因约束以接受SYNTHESIS_NOT_REQUESTED。33列及原4个显式index/5个owned trigger保留；原CG机会的已答/分析/finding/render历史保留，只失效未答旧政策问题。填充v56升级和发布失败整体回退2项PASS；实际完整schema分类仍需在最终本片候选复验。M08三项真实生产变异已被原隔离runner杀死，分别为旧1200前缀、正文失去否定、Agent失去反证。121个关联源码质量通过。性能对照、最终关联build/typecheck、浏览器/原生/restore回归及本片跨仓退出尚未完成；仍为P6-04 IN_PROGRESS，不运行完整根门。

### P6-04 审核与本地工程退出（2026-10-02）

本片在上述C4/B5输入上完成T07关联纵链，不调用完整根门。第32次上下文压缩后全量复读当前P6设计786行、计划730行（含§20）及CONTEXT736行。读到的设计目标与工程/模型实证边界保持；领域语言遗漏的P6实际名词在本片蓝图原CONTEXT补齐，不增加第二定义文件。

#### 收齐后修复的根因

- CG coverage原overlap以Source而非native turn读取，同一会话Source含多个turn时会把末尾新纠正同时当target和context。删除该整段Source扩读/重分组路径，改用原stream窗口及covered cursor取得最近完整已覆盖turn。新中文稀有纠正真实发送、无重复span、cursor推进6；restart/普通coverage/来源变化关联门35 PASS/18既有平台条件SKIP，末轮稀有纠正与review19 PASS/18 SKIP。SKIP不计平台证据。
- TaskQuery发送前wrapper丢弃异步beforeSend返回值。修原wrapper使transport真实await原fence；拒绝发送测试确认零网络，最新model/worker/current-schema三文件36 PASS。旧current-schema/upgrade固定分母0056遗漏收齐后改为0057，包括名称/hash ledger；旧历史版本fixture保持原样。
- 新prompt资格读取已正确拒旧绑定，但renewal/requalification两处原producer漏填cognitionPromptVersion。补原生产记录，不放宽reader；旧PASS成绩保留，旧binding激活拒绝。实际模型路线10项、远程QA与续评6项通过。原QA fixture只有实体词、并未要求综合，按原测试意图明确为Explain请求，普通短任务仍零QA调用。
- Review model依赖类型在worker与question之间形成import SCC。定义移至已有CG review contract，删除原worker定义并更新真实消费者，无重复re-export；最终import graph2 PASS。复盘回答新增跨问题同command反例：原回答重放仍幂等，另一exact机会拒绝且Source数不增加。
- exact-ref合并SQL首次逐候选解析JSON并汇总所有FTS命中，实际对照发现延迟退步。原worker查询改为一次materialized refs、先按原排序截取有界FTS候选、再合并少量exact refs；删除前述无界查询。硬eligibility/保护条目/最终重检不变；实际worker与两种hybrid性能关联门通过。

#### 最终关联证据

| 分母 | 结果 / 本地日志 |
| --- | --- |
| Core生产build、四套严格types | EXIT0；bounded-lexical-build与final-core-types-32日志 |
| CT/CG/迁移/EV最后owner集合 | 8 files / 70 PASS；`/tmp/sapilume-p6-04-final-owner-cohort-32.log` |
| current-schema、真实worker、TaskQuery异步fence | 3 files / 36 PASS；`/tmp/sapilume-p6-04-schema-bounded-final.log` |
| 之前30文件关联集合 | 237 PASS/1旧ledger FAIL，完整失败保留；ledger及同owner后续分母已在上行闭合，不能把首轮写为全绿 |
| 原生Core gateway/真实Codex MCP | 17 PASS；final-native-cohort日志；仅隔离native身份与合成内容 |
| 浏览器P6分析/原P5单问复盘 | 2 PASS；browser-associated日志；实际条件、反证、未知、全部来源、键盘/axe、重载/反馈/stop |
| Control Center关联四文件、build/types | 45 PASS、EXIT0；初始gzip143191 bytes≤143360原限额 |
| 原桥客户端及能力响应真实byte限额 | 27 PASS；ordinary256KiB、capability8MiB，不代签Windows平台 |
| P1 Context与P2 hybrid/QA性能 | 3 files / 4 PASS；current-bounded-latency-idle与final-associated-performance-32日志 |
| scoped源码质量/格式/生产lint | 131源码文件无超限、131格式/87生产lint PASS；final-source-quality-131日志 |
| import graph / 原schema分类 | 2 PASS；分类8 PASS、213 table/view、293所属index/trigger；首轮7 PASS/1固定291计数FAIL，收齐后改原当前分母为293并完整复验 |

M08原隔离runner三项再次杀死；无新增mutant集合或证明平台。D12旧1200前缀/12词项生产路径、D13全用途长提示、D14旧statement预算与遗漏反证表达、D15前端问句owner及新已报告结果重复提问入口均在同片删除/替换。可靠本地问句是唯一CG selector的分支；历史OUTCOME_REF、已答Source/finding与旧成绩是历史事实，不是继续新派发的入口。Context frozen replay复核当前权限与事实；普通不可综合短任务SYNTHESIS_NOT_REQUESTED仍使用同selector，非外层fallback。没有第二queue、generic job、正文缓存库或autonomous递归。

#### 效率实测与外部边界

固定锁定runtime、相同canonical5000 corpus、3 warmup/30样本与2200字节预算；C4由git archive隔离物化并独立build，当前同命令在关联测试结束后测量。C4 p50/p95/p99=21.3355/23.177292/25.603167ms；首次新查询=26.493792/27.506625/27.533ms，p95+18.68%，未通过非退步目标。上述SQL根修后=22.413875/23.483334/30.341667ms，p95+1.32%，原本地预算PASS；timeout1507.982083ms、lag p99=4.4345ms。不是减少20%的结果，也不以较低event lag代签端到端提升；这一效率目标仍未验证。未做为凑绿的重复择优。原始比较`/tmp/sapilume-p6-04-paired-local-latency.log`，根修最终`/tmp/sapilume-p6-04-current-bounded-latency-idle.log`。

本片只读核对当前安装数据generation中的模型profile配置元数据：现役SQLite查询结果为[]；没有读取credential或Source正文，也没有修改当前安装。真实provider token/费用/质量对照为EVIDENCE_UNAVAILABLE，合成usage不能证明节省。工程机制和本地质量/召回/延迟门完成，据计划§18.4继续后继机制；本片IMPLEMENTED不声明优化收益、P6_CAPABILITY_VALIDATED或真实用户帮助。

下一片P6-05补完整AutonomyEnvelope、真实六Agent历史位置核对、readiness/公开求证和维护链；P6-06/07未开始。14自然日/100独立任务、实际模型学习收益和Windows未取得；Windows按用户许可省略。主产品树及P5历史候选不变，未push/cutover/release。

## P6-05 开工边界（2026-10-02）

输入产品`d4ad657af7f6fffd74d5c4e2461028d81f573c78`/tree`1e5e4e918ecff12c47419b508628cd0e75794e5e`；蓝图`b0a0fc02c540f48b5929e0c4cc0cec2d07aacdee`/tree`08a15738edfca671001b0ca2bc8b4a8ea766cc5e`。04跨仓standing46 PASS/1 Windows条件SKIP，335项checksum通过，施工前两仓干净；主产品HEAD仍`64fb3b0d`，未触及其源码。当前实际schema0057/Connector16。

本片按计划§10顺序：在原UC mode/配置owner补完整一次选择包络及DL exact grants、原费用事实上的日额度交集与合格自动激活；核对六Agent多个真实历史来源/保真范围及exact episode回填，空历史baseline保持；原CG terminal通过新generation新未发送operation恢复，不重发旧unknown；PUBLIC_ENVELOPE沿原SE search/fetch与causal-root预算；依赖失效/保护清理/产品变更提案及backup/restore/portable串联。关联T08/T09/T10、P4/P5 EV与既有history/search及M09恢复；完整根门仍留07。D16旧enabled writer已在02B删除，本片复验canLearn/canUseValidated与pause；D17旧terminal复活/无目标反思必须归零。没有consumer前不分配migration，不造新通用scheduler/费用账本或可写用户源码入口。

### 一次设置与实际授权（施工中，非切片出口）

在原`uc.autonomy.policy`中保存完整范围，并通过原EV configure命令的同一事务协调模式、额度、所选模型的exact role/purpose/profile generation/destination/content grants、programme分析授权及Agent选择。首次引导与设置页复用原模型配置、合成smoke和激活卡片；升级用户在明确确认前不获得新用途。旧P5具体关闭选择不变，学习暂停保留独立的已验证使用选择。取消选择的Agent经原gateway处理停用，错误或过期范围整体回滚。

本组实际Core/HTTP与UC/DL/EV关联测试：5文件20 PASS；新设置及既有P5设置界面：2文件10 PASS。Core生产/测试strict类型通过。最终启动静态图142,480 bytes gzip，原门限143,360未改变。关联检查发现旧role-purpose测试清单漏列已有P6 consumer用途，已按现役catalog同步。源码质量按本组27文件检查通过；随后UI依赖lint发现的两个闭包问题已共同修正，新生产文件lint及相关界面重验通过。上述仅覆盖本组，未运行P6全量门禁。

尚无P6-05完成提交或standing推进，仍以C5/B6为最近完成候选。

### 学习额度与包络派生激活（施工中，非切片出口）

0058原位扩展EV programme/物理调用与Action步骤。远程transport把实际序列化请求的输入估算和输出硬限交给原attempt observer，在发送前原子预留，返回后用provider usage结算。缺usage保留预留，旧未知费用不迁成零；重复结算被原owner拒绝，已花调用不退款。学习额度按UC选择与更严EV调用限交集，普通主动任务继续自己的预算，页面分开显示额度占用和实际token，金额未知。纯计算在原Action步骤预留有界deadline并结算实际child耗时，异常未知保留额度；不复制通用费用账本。

预算等待复用同一未发送READY步骤，不消耗实际重试；恢复嵌套步骤也不复制已完成节点。配置不足等待显式配置事件，耗尽等待下一UTC窗口，回拨时钟不重置额度。原configureProgramme唤醒匹配学习/评价等待工作，人工暂停不被日期变化解除。原Action claim和EV model methods按职责移到同一adapter继承链，旧文件里的被替代方法已删除。

相关额度门6文件59项：57项先通过，另两项真实Action纯计算测试因src/dist Error构造器身份不同改为校验真实错误码/理由后2项通过。原model/quota生产及测试strict类型通过；当时54源码质量检查无问题。本地多次等待是机制证明，不是自然日证据。

原EV scanner从三独立episode形成的READY gap进入原CapabilityLearning入口，caller为AUTONOMY、request按gap/generation去重；没有完整明确UC包络、范围不匹配、模型用途不匹配、暂停或已有未结束后台学习时不创建新尝试。既有更宽DL grant不能扩用户选择。实际builder和Action训练沿原work/permit/费用owner完成，自动触发关联Core/HTTP/预算门3文件17项通过；设置用量UI3项通过。

原CapabilityEvaluationWork在全门QUALIFIED结算后调用同一EV激活事务；原UC审批owner保存AUTONOMY_ENVELOPE_DERIVATION及实际包络revision/digest和DL用途引用，不写USER_APPROVAL、不改P5包络。合格使用在学习暂停后保留。首次slot不存在的问题与历史迁移分母清单遗漏已共同修复，自动/人工激活、完整回滚、幂等及P5历史迁移门2文件7项通过。这里使用明确标注的synthetic qualification owner fixture，不代签真实L2或自动学习收益。

可信任务类别/适用范围下的自动调用、readiness恢复、六Agent实际位置核对与历史episode回填、PUBLIC_ENVELOPE求证、单问额度和维护/恢复仍为本片未闭合项。不得凭相同JSON形状把任意问题静默交给某个能力；普通未知类别AUTO仍baseline。当前没有真实P6 provider/收益/连续使用回执。

### 原生适用类别、就绪恢复与物理费用根因修复（施工中）

第35—37次上下文工作沿原owner实施。第36次已全量复读P6设计786行、实施计划734行及CONTEXT773行；当前完成投影仍为C5/B6，0058和本节均未形成P6-05出口。

原ProblemThread保存可信GENERAL/CHANGE_EXPLANATION_V1类别；只有Workshop明确输入能选择已实施变化分析类别，native输入不能伪造。AUTO使用同时检查类别、schema、当前资格、UC选择和Source血缘；未知类别继续baseline。Core/native/HTTP三文件33项和相关界面8项通过，仅覆盖工程合成输入。

原cg_owner_state保存有界、事件驱动的readiness扫描游标，不新增queue。旧blocked_model_setup/blocked_permission保持terminal，在新profile/grant generation上为未处理subject创建一条新未发送operation，引用旧阻塞；未知已发送请求不重发。每页20，扫描完成后无变化静默；pause和restore清除待恢复扫描。FILE/STREAM × MODEL/PERMISSION × ALL/SOURCE_SET八格均通过，重复十次通知只产生一次恢复。旧coverage holes和terminal状态保持。

查出纯计算的协议成本和Action本身预算仍从成功artifact汇总，丢失“child已花费、artifact写入失败”的真实费用。删除ActionMethodPort.elapsedMs及TRAIN/EVALUATE各自artifact求和入口，统一在原Action步骤读取已结算耗时或未知预留。原EV协议成本和使用量沿同一事实读取。0058从原TASK/TRAIN/EVALUATE事实和root/nested manifest补旧计算占用，已知token保留实值、未知不变为零，迁移失败整体回滚；临时表当次删除。相关原owner九文件50项通过；新增迁移/真实child持久化失败与unknown占用两文件10项通过，测试strict类型通过。日志为`/tmp/sapilume-p6-05-cost-cohort-36.log`、`/tmp/sapilume-p6-05-cost-adverse-fixed-36.log`及相应types日志。

### 实际模型输入来源范围（施工中）

首次设置写逐Source的MODEL_PROCESSING grant，原CG和Action解析器却请求Source ANY，导致选定来源不能运行。CG现从实际target/context及召回认知BASIS完整血缘冻结每个原DL grant引用；未许可召回条目不进入请求。发送及写回前重查完整cut、原profile/grant generation与当前UC来源选择；历史v2 preparation仍沿原引用核对，不获得新授权。readiness同时投影实际可用的逐Source许可，范围/Agent选择也进入generation身份。

明确重新设置来源范围时，在原共享事务中撤回同用途/同profile和目的地上被替换的来源许可，保留新范围内原exact grant及未选择的其他用途，避免宽许可与exact许可重叠。旧P5选择不被设置打开。实际Core纵链验证选定Source发送并提交、范围外零发送、旧宽许可重新出现仍受UC范围约束。首轮8文件84 PASS/19既有条件SKIP/3恢复FAIL与两处测试types错误均保留；恢复根因为metadata仍写57，已改原当前分母58并完整复验。新合成响应另因USER类别不接受OperationalLearning导致结构修复，改为精确引用的允许WorldClaim后完整相关5文件51 PASS/18平台条件SKIP、types和15生产文件lint通过。日志`/tmp/sapilume-p6-05-source-scope-closed-tests-37.log`、`source-scope-closed-types-37.log`、`source-scope-closed-lint-37.log`；19源码质量无超限。SKIP不能代签平台。

Action在构造实际请求后按TASK currentRefs或EVALUATE受保护case的真实Source及血缘检查同一DL引用；纯合成case不伪造Source身份。Workshop Context的原输入span限制继续执行。删除原全来源解析路径，保留撤权后的已接受单步有界排空。实际任务、生命周期、保护评价、gap学习与首次设置5文件46项通过、测试strict类型通过，6个生产文件质量通过；日志`/tmp/sapilume-p6-05-action-source-scope-cohort-37.log`及types日志。能力builder及其训练材料/库元数据的完整来源cut仍待同根修复，其他实际模型用途继续纳入关联审核。

已通过原install-layout resolver及本机realpath只读核对六个当前根：Codex `/Users/zhuwei/.codex`，Claude Code `/Users/zhuwei/.claude`，OpenCode配置 `/Users/zhuwei/.config/opencode`，Hermes `/Users/zhuwei/.hermes`，Cline `/Users/zhuwei/.cline`，OpenClaw `/Users/zhuwei/.openclaw`。CLI入口均存在；本机版本Codex0.147.0、Claude2.1.283、OpenClaw2026.8.1、OpenCode1.18.33、Cline3.0.15、Hermes0.20.6(2026.8.27)已输出；Hermes原生安装目录为`/Users/zhuwei/.hermes/hermes-agent`。这只是路径与版本元数据，尚未将配置目录冒充历史正文位置，也未声称六Agent原始范围回填完成；活动/归档及公开export/SDK对象继续核对。

本片仍在施工；历史episode、公开求证、单问额度、维护与产品变更提案、T08总串联及M09恢复反例尚未闭合。未运行完整根门，未push/cutover/release；真实provider与连续使用/20%收益仍未取得。


### 第38次上下文：实际输入范围与原生历史路径继续施工

能力builder按目标、实际TRAINING输入及USER训练反馈、获准初始能力库的完整Source cut检查原DL grant；隐藏验证/确认label不进入模型输入。B臂只读当前case及获准相同初始库。完整授权引用进入原ev_dependencies，不建第二账本；发现reserveModelAttempt只从work取evaluation_id、遗漏learning绑定的evaluation_id，已在原查询用COALESCE修复，并保留learning代表授权字段。首轮4文件39 PASS/1 FAIL；根修后2文件23 PASS，训练反馈的独立许可撤销能失效原评价，隐藏Source许可不被pin。此前builder关联6文件38 PASS/1测试列名错误、修正后2文件14 PASS均保留；新查询修复日志为`/tmp/sapilume-p6-05-input-grant-pins-fixed-tests-38.log`。测试strict类型通过。

TaskQuery、查询embedding、rerank、Evidence QA删除原仅Source ANY的授权解析；按实际query及有界业务输入Source取得许可。Source/UC metadata沿原owner读取；每次物理send（含transport repair）重查整个grant cut。Source IDs和许可refs留在本地，不加入远程业务payload。QA只pin实际发送的最多100个精确quote；原device-local Context pack保存完整授权refs，缓存/最终提交重查；restore依原分类丢弃该device-local缓存。原vector worker校验函数移动到context-vector-query-access，删除旧定义，仍核对同profile/purpose的完整许可。未更改全量向量索引分母；缺少原完整INDEX用途授权时，仍明确停用可选向量路径并保留本地检索，不暗授全来源权限。

新增关联反例覆盖query/候选或证据两个不同Source许可、范围外零发送、物理send前撤权、当前QA结果撤权失效、远程payload不泄漏Source/permission identity。关联13文件126 PASS，Core build及测试strict类型通过；25生产文件biome lint通过，scoped源码质量无超限。首轮build的7处同根类型错误（一个漏传metadata port、readonly数组wire/receipt）已完整汇总并修复；eslint调用因工具不存在EXIT254，使用根package指定的biome lint复验EXIT0，未记为产品故障。日志`/tmp/sapilume-p6-05-context-source-cut-cohort-38.log`、`context-source-cut-types-38.log`、`context-source-cut-lint-fixed-38.log`及`context-source-cut-closed-build-38.log`。未跑完整根门。

本机历史位置按现役reader与公开接口核对，不按目录中文件数量猜测：

- Codex活动`/Users/zhuwei/.codex/sessions`有671个JSONL，归档`/Users/zhuwei/.codex/archived_sessions`有3个；原reader同时覆盖这两种native raw range。
- Claude Code当前`/Users/zhuwei/.claude/projects`，元数据扫描3目录/4 JSONL；读取仍按native session、角色和range。
- OpenCode公开`session list --format json`返回1个session；公开`db path`指出`/Users/zhuwei/.local/share/opencode/opencode.db`，配置根`.config/opencode`不是历史根；生产reader只调用公开list/export，没有打开私有DB。
- Hermes在当前HERMES_HOME `.hermes`的公开`sessions export -`返回141个session records；只输出数量/字段metadata，不输出或另存原始正文。生产沿公开export，不读取state.db。
- Cline公开manifest位置为`.cline/data/sessions/<nativeId>/<nativeId>.json`，15份manifest指向15份现存的精确messages_path，总578657字节，均在sessions根内。先前按manifest.json猜测所得0为错误检查方法，已废弃；实际原reader合同无须变更。
- OpenClaw公开`sessions --json --all-agents --limit all`返回4个session、hasMore=false；当前公开store metadata指向`.openclaw/agents/main/agent/openclaw-agent.sqlite`。旧`.openclaw/agents/*/sessions`没有JSONL不能推出无历史。生产只走官方session-transcript-runtime公开SDK，未直接打开该DB。

这些是当前native位置与公开输出事实，不等于产品已摄入所有真实历史或已有完整episode；原始缺事实不得补猜，压缩候选仍需逐Agent/range明确确认。本片其余历史episode/readiness总链、PUBLIC_ENVELOPE、提问额度、维护/产品变更出口、T08/M09仍继续施工。当前完成投影仍C5/B6，0058未提交。


### 第39—40次上下文：公开求证与原生历史保真度

P6-05仍IN_PROGRESS、未提交；当前完成候选仍C5/B6。第40次已按约定全量重读P6设计786行、实施计划734行及CONTEXT773行。

公开求证在原UC/DL/CG/SE链加入用户明确选择的公开WEB或exact公开span；每个实际query术语绑定原quote字符范围，不用模型去敏判断公开性。v2 query plan带EXACT_USER_QUERY或PUBLIC_ENVELOPE接受事实，历史v1不可变bytes/digest保留。S3/S6/S9检查点与设置/启动补扫复用原计划及search owner；混合私有basis、授权代次变化、预算或Source删除阻止新发送。source delete清除含复制术语的计划及后继，并由原触发器失效搜索。proof最大4096 bytes，沿原8192-byte plan限额，不扩大正文容量。设置页面按原Sources/SourceDetail分页选择exact quote，公开求证默认关闭。

单causal root两次send-intent直接汇总原SE操作事实，换gap/credential/profile不重置；额度竞态在原持久send-intent事务内拒绝第三次。主动问题日上限0/1与原session/24h/7d更严预算取交集。关联6文件98项通过，日志`/tmp/sapilume-p6-05-root-quota-question-fixed-tests-39.log`；4生产文件lint通过，SQL长行修正后第40次scoped源码质量复验无问题。

公开包络关联8文件53项通过，另新增历史v1 digest与超4096-byte proof两反例在同文件6项通过；Core实际链唯一计划/一次合成搜索、撤回前零发送、后继proof一致、删源清术语且FK完整。界面4文件19项、Core测试strict类型、CC strict类型及17生产文件lint通过；第40次生产scoped源码质量无问题。主要日志`/tmp/sapilume-p6-05-public-envelope-cohort-closed-39.log`、`public-envelope-byte-legacy-tests-39.log`、`public-envelope-ui-cohort-final-39.log`、`public-envelope-progress-build-39.log`。首次build6处wiring错误、一次旧空公开span校验错误及新增夹具类型错误均完整收集后根修；没有把首次失败改成PASS。

六Agent位置继续由实际reader/公开接口核验，不打开私有聊天DB、不改安装、不摄入用户正文或另存raw body。OpenCode公开export实际1 session/2正常turn，Cline exact messages_path实际2正常turn。OpenClaw公开四session全分母：main SDK26 events形成12 COMPLETE turn，dashboard仅header形成0 turn；两个cron identity公开SDK未返回可读delta，保持OPENCLAW_TRANSCRIPT_UNAVAILABLE，不能用旧JSONL目录为空推断无历史。Hermes公开export141 records；sampled最新三session缺compacted message及可绑定原turn identity，现役reader诚实保留HERMES_EXPORT_OMITS_COMPACTED_MESSAGES/HERMES_EXPORT_TURN_ID_UNCORRELATED holes，未用压缩候选自动替代。

Codex原reader列674 session（671活动+3归档）；两个稳定sample共54 turn，其中13 COMPLETE，其余因同turn多USER/ASSISTANT正文无法完整映射保持PARTIAL。Claude原projects reader四session；两个sample共53 turn：7 COMPLETE，其余PROMPT_ID_UNAVAILABLE、VISIBLE_TEXT_UNAVAILABLE或ASSISTANT_NOT_TERMINAL。上述只证明具体位置和sample fidelity，不声称全真实历史完整摄入或形成合资格历史episode。原始缺失不补猜，压缩确认边界保留。

第40次完整来源cut审核又确认P5复盘、问句、外部证据相关性及EV preview/proposal还有旧全来源许可假设。先完整收集这一关联问题组，再在原owner逐一替换。公开包络UI bundle/E2E、历史episode/readiness总链、维护/产品变更出口及T08/M09仍未完成。全量根门留P6-07；真实provider配置为空，模型收益及自然14天使用继续EVIDENCE_UNAVAILABLE，未push/cutover/release。


### 第41—44次上下文：历史经历、产品变更出口与维护闭合

第44次按约定全量重读P6设计786行、实施计划734行与CONTEXT773行。产品parent仍C5、蓝图输入仍B6；以下为同一P6-05工作树的关联工程事实，不合并为真实能力或平台收益。

P5复盘/问句、外部证据相关性及EV preview/proposal删除旧全来源许可假设，以实际target、回答、normative BASIS及WEB输入完整冻结DL grant。每次物理send重查，已接受单步按原撤权边界结算。关联复盘7项、EV/CT集合105 PASS/18既有平台条件SKIP；第一次53/55的两处夹具期望错误完整保留并在同owner复验。

Source原始历史保存exact range身份和不可变fidelity；只有完整原始范围形成历史episode。CG在其原coverage CLOSE事务后的有界扫描中读取exact USER目标、明确处理与独立USER结果，缺事实继续未结算；无假Run/Action。重复回填与实时native身份去重，无语义自动合并。合成reader显式synthetic-history，不冒充本机真实Agent parser。相关128项通过；readiness相关191 PASS/40过滤SKIP，新增分页20/重启/删除覆盖。

同native事件先由PARTIAL/COMPRESSED历史摄入、随后真实LIVE捕获时，SE原row保存live_observed_at_ms，正文/Source revision和历史fidelity不变。Ingress只继承原LIVE接受资格；历史row升级LIVE观察必须当前NEW_CONVERSATION_CAPTURE grant和exact payload/identity，撤权零升级。重复LIVE事件唤醒原AR pending请求，不新建queue；source cursor冲突只对同origin复查，跨origin transport cursor不改原正文。原生21项、Source capture6项、history10项与生命周期6项通过。初始12文件65项有2处Product adapter/portable边界错误，完整收齐后修复；未把首轮记全绿。

REQUIRES_PRODUCT_CHANGE保存于原ev_candidates，包含exact证据、现役owner/consumer、最小合同、替换路径、样例和effect范围；没有能力body、执行或active资格。构建V3未知alias返回MODEL_OUTPUT_INVALID，原runner允许的有界修订保留。下载重新读原EV/SE事实，结果关联developmentVersion/outcome/summary/exact验证refs，使用原learning_source_refs生命周期；删源立即关闭读取并有界清复制正文，retention沿原维护。三个真实浏览器能力/提案场景PASS，Product/Problem UI7 PASS；Product/private portable/staging19 PASS。Core维护新schema58同时修portable所有现役reader上限；未以旧上限阻断当前合法archive。

DL纯grant helper与DataEligibility类型移至原data-lifecycle-contract，删除服务旧定义并更新23实际import；浏览器不再静态引入Node crypto。Core build后按依赖顺序CC build通过；曾同时build造成Rollup缺Core文件为INVALID_PREREQUISITE，顺序重建通过，不记产品故障。

维护冻结protocol加入actual schema版本，旧不可变protocol缺字段保持历史事实但不能取得当前资格。当前评价同时检查runtime/model/schema/selector/prompt；BUILDING旧schema在claim前INVALIDATED且不发送。已接受TASK/TRIAL单步仅允许普通版本变化排空，Source/delete/restore/取消继续即时拦截；后续步骤与新调用必须重检。实际QuickJS子进程后更换模型（save/smoke/activate）或schema，原步骤RESULT_COMMITTED、cursor推进、后续拒绝且没有最终Source。最初测试误用SUCCEEDED/COMPLETED及仅保存模型草稿均完整记录；最终6文件37 PASS，四套Core strict types PASS。

T08串联8文件63 PASS/8平台条件SKIP：Action删源/撤权/stop、实际Core重启RESERVED/SENT、学习/保护评价真实backup恢复、portable staging/owner codec等；恢复提升epoch并清旧case/protocol/permit，费用及CONSUMED身份保留，旧网络effect不重发。quiescence6 PASS。M09在原隔离mutation runner中把旧blocked terminal改回received，基线通过、mutant被实际行为断言杀死，hash恢复；新增p6-autonomy-adverse入口纳入原root invariant链，不建设第二证明平台。

一次设置真实浏览器选择模型/用途/4次日调用、自动学习/激活、暂停与reload，DL实际grant和UC包络一致；公开片段选择、独立授权及包络pin实际走通，没有搜索send。新设置两项PASS（含320px/200%字号与axe）；布局首次600px溢出由原grid自动最小宽度引起，改原轨道minmax(0,1fr)及select/legend尺寸后通过，未用隐藏溢出绕开。相关UI3文件11 PASS，首次引导/语言/路由3 PASS。P5搜索setup旧期望文案已跟随真实EXACT/PUBLIC选择更新；安装夹具曾加载旧development bundle，重建后验证，失败不当作当前代码成绩。

P4/P5 EV37文件首次145 PASS/5迁移期望FAIL；五项都沿defaultMigrationsDir升级到当前库而仍断言0056，修原期望至0058，5文件17 PASS（含import graph2）。同根静态核对发现其他12文件14个旧升级数组期望，已完整列出后一起同步当前版本，历史定点迁移/失败回滚版本不改。初始本地命令错误用了不存在npm_execpath，未执行产品测试，改为实际锁定node/Vitest入口。

236关联源码质量PASS、185生产lintPASS；新增mutation长行在同文件修正。CC最终初始gzip142494 bytes<=143360门限，未提高限额。相关SQL/metadata58、分类213 table/view及295 index/trigger保持；源文件format与diff检查沿实际切片路径，不运行完整根门。

外部状态不变：实际provider配置为空，L2/L3模型实证、20% token收益、14自然日/100独立任务均EVIDENCE_UNAVAILABLE；六Agent真实位置/sample fidelity已经核清，但未摄入真实用户历史。Windows按用户允许省略；无push/cutover/release。


### 第45次上下文：恢复与便携关联门收齐修复

当前schema58的旧升级数组12文件首次24 PASS/2长度FAIL；另三处同类长度期望经完整核对后一起改为58。五个现役迁移文件11 PASS。历史定点升级、发布失败回滚和格式数字保持原语义，未批量替换历史版本。

正式P2 restore首轮17文件152 PASS/3 FAIL/8平台条件SKIP；portable首轮34文件273 PASS/3 FAIL/40平台条件SKIP。收齐两组后确认四个独立失败：两组共用的架构测试读取旧user-control客户端、依赖旧readModelPublication声明文本，另为当前数据generation仍期望56和当前archive preview仍期望53。实际vector signal由现役model-profile-client透传，publication由Core同一deps解构传到原read model builder；未恢复旧路径或放宽行为断言。按实际owner更新测试，并保留publication传递断言。相关三文件56 PASS/10平台条件SKIP；正式关联门继续复验，首轮不能记PASS。

本轮256源码质量零问题、256格式及185生产lint通过；仅覆盖实际05改动路径。完整根test/全量E2E/coverage/性能与平台门留07，遵循用户本轮切片约束。


## P6-05 审核与本地工程退出（2026-10-03）

本片在C5 `d4ad657af7f6fffd74d5c4e2461028d81f573c78`、B6 `b0a0fc02c540f48b5929e0c4cc0cec2d07aacdee`输入上完成T08/T09/T10关联机制。0058/Connector16，UC唯一包络、DL exact grants、原EV programme/attempt费用、原Action/CG/SE生命周期保持各自owner。完整根test、全量E2E、coverage、性能与平台门留P6-07，按用户本轮要求覆盖切片关联分母。

### 最终关联退出集合

| 分母 | 最终事实与日志 |
| --- | --- |
| P2 restore完整关联入口 | EXIT0；Core17文件155 PASS/8平台条件SKIP、UI23 PASS、浏览器1 PASS、13个实际mutant被杀；`/tmp/sapilume-p6-05-restore-gate-final-45.log` |
| P2 portable完整关联入口 | EXIT0；Core34文件276 PASS/40平台条件SKIP、UI20 PASS、浏览器5 PASS、8个实际mutant被杀；bridge13 PASS/10平台SKIP、锁定工具链25 PASS/6平台SKIP；`/tmp/sapilume-p6-05-portable-gate-final-45.log` |
| 新一次设置/公开范围浏览器 | 2 PASS，含320px/200%字号、axe、暂停/reload及exact公开许可；`/tmp/sapilume-p6-05-autonomy-browser-final-44.log`；该日志另一P5用例旧bundle失败，重建后的P5用例1 PASS独立见p5-search-browser-current-bundle日志 |
| 首次引导/语言/路由、设置UI | 浏览器3 PASS，UI3文件11 PASS；onboarding-regression/settings-ui-final-44日志 |
| 维护、已接受单步和失效 | 6文件37 PASS；`/tmp/sapilume-p6-05-maintenance-final-44.log` |
| 删除/撤权/stop/恢复/portable串联 | 8文件63 PASS/8平台条件SKIP，quiescence6 PASS；t08/quiescence-44日志 |
| 旧P4/P5 EV回归与当前schema消费者 | 首轮失败已收齐，按原owner修复后对应5文件17 PASS、旧升级length五文件11 PASS、restore/portable共用三文件56 PASS/10平台SKIP；不把首轮或重叠分母相加为全绿总数 |
| M09 readiness恢复 | 原source adverse runner基线绿、旧terminal复活mutant被行为断言杀死，目标hash还原；readiness-m09-44日志 |
| 最终build/types | 两个正式关联入口按原依赖顺序build/stable runtime；Core四套、Control Center及E2E strict types EXIT0；final-core/ui/browser-types-45日志 |
| 格式、源码质量、生产lint | 实际259关联源码format与质量零问题、185生产lint PASS，diff无空白错误；final-quality-45/final-lint-45日志 |
| 活动schema分类与启动体积 | 8分类测试PASS；213 table/view、295所属index/trigger；初始JavaScript gzip142494 bytes<=143360，原门未放宽 |

相关首轮失败和根修保留在前文：旧升级/长度/preview分母、旧客户端位置和声明文本、grid最小宽度、安装测试旧bundle、错误测试状态/未激活模型草稿。没有以删除用例、跳过或提高阈值代替修复；平台条件SKIP不计平台验收。

### 删除旧路径与保持的边界

D16旧evolution.enabled写入口及停学习清active路径已在02B删除，本片按UC canLearn/canUseValidated、原行为策略读取及保护维护复验。D17旧blocked terminal重置、SENT_UNKNOWN重发及无目标反思均不成为生产入口；配置变化保存新generation、新未发送operation，旧终态/费用不改。全来源模型许可假设在CG/CT/EV/Action及相关P5 consumer按实际输入cut替换；服务中旧DataEligibility/grant helper定义已删除，23个真实import改用同一纯合同。拆出的原adapter方法原位置删除，不留双读/双写或fallback。旧协议、历史成绩、原始history fidelity、既有USER意愿按各owner保留。

两类冷启动、pause/resume/revoke/delete不同语义、跨日额度/配置恢复、后台单问更严交集、保护性维护、提案导出及后续开发结果关联已覆盖实际本地consumer。六Agent实际history位置和sample fidelity已确认，只有完整原始范围才能形成历史episode；无真实用户历史摄入声明。公开query由明确公开span形成并保留原causal-root两次send-intent限制，不能由模型自称去敏扩大授权。portable只带候选/历史，exact backup恢复提升epoch；旧child排空、旧已发送未知不重放，复制正文随原内容分类清理。

P6-05只签本地工程IMPLEMENTED，P6-06/07尚未施工。当前安装模型profile元数据为空，真实L2/L3收益、20% token收益及14自然日/100独立任务均EVIDENCE_UNAVAILABLE；Windows按用户允许省略。工程入口完成不代签上述实证。主产品/P5历史树保留，未push/cutover/release。下一片沿原EV/Action实现LEARNING_METHOD、真实学习流程consumer和保护L3比较组织。


首次05跨仓standing的47合同测试为46 PASS/1 Windows条件SKIP，但当前投影检查返回两错：本记录页头文本/结构化block仍为04。统一同步本记录原页头三处当前字段，历史段落保持；未改产品行为或重跑无关门。未推送的本片提交更新后重新绑定蓝图精确commit/tree/record SHA，不能沿用旧记录hash。


## P6-06 开工边界（2026-10-03）

输入产品`6b490da51ce6cccc0858b5846eb3f93ce1c1ff85`/tree`1b3838d64f2c60911ced2ed9b9b0ecb8e5d51411`、蓝图`e6ebe3bc6123524c62b09ddebbf1e4da3bdcd1af`/tree`9f4cbd19134e963a4978ba0a01c68eb647ab9141`。05两仓干净、跨仓standing46 PASS/1 Windows条件SKIP及336项完整性通过。主产品HEAD仍`64fb3b0d`。开工前重读计划§11及设计§8/20.4，对照原EV learning/protocol/work/fee、Action methods/step及数据库约束。

本片按顺序沿原owner收集三独立已结算attempt事实、加入LEARNING_METHOD role/default slot与内部submit_candidate/run_training_trial、让下一真实构建pin BUILTIN_LEARNER或不可变LEARNED方法并运行实际程序/分支；保护外层固定oracle，24个串行leaf独立初始库/反馈/资产，ORCHESTRATOR不占leaf槽且只允许一个，等待时释放claim/lane。最窄真实T04/T11行为先验；完整P4/P5 EV、数据隔离/预算/回退及M10关联退出，完整根门留07。没有新权限或可自改evaluator的接口。

必须删除：原构建入口不读取methodRef的硬编码派发、只支持TASK_METHOD的manifest/slot假设和跨arm/gap读当前全局库的入口；新consumer接管时同片删除原路径，不增加第二EV、Action、费用或调度状态机。现役每attempt唯一training permit与active OFFLINE排他约束必须在真实learner/子任务首个consumer中原位迁移，不能以外层等待绕过。

当前仍为施工中；0059是首个真实methodRef consumer的工作树迁移，未签06退出。模型profile配置为空，正式L3收益EVIDENCE_UNAVAILABLE，本地合成模型和真实QuickJS只证明机制与实际路径，不代签学习收益。


### 06固定producer引用首组（施工中）

原LearningAttempt在受理前pin build-time BUILTIN_LEARNER身份及版本/digest，重试继承相同pin；SQL引用不可变，旧历史缺字段保留NULL而不猜测或补资格。新caller参数不能自选内部methodRef。三个独立USER请求经原EV真实接受、合成provider物理transport与原费用owner结算为INSUFFICIENT_INPUT；它们是三个不同root的实际工程尝试，不能代签三次真实模型学习收益。

新pin/原构建/有界修订/exact evidence四文件19 PASS，Core build及顺序运行的四套strict types PASS。首次types收齐一处测试父记录nullable引用，增加明确非空检查后沿原pin复制；一次并发build/types导致15个dist import暂时缺失为INVALID_PREREQUISITE，未改代码绕过，build完成后顺序复验通过。相关日志pinned-learner-first/build/types-sequential-45保留。

LEARNING_METHOD role、typed内部节点、L3外层/leaf组织与M10尚未落地，不能以固定引用或三条合成尝试声明06完成；当前0059还在同片施工，restore分类/当前schema消费者及关联退出将在实际consumer齐全后一起更新。


### P6-06 实际流程与生命周期施工进展（2026-10-03，未退出）

上下文46—48：沿原Action owner执行不可变LEARNING_METHOD程序，实际预检、TRAINING子执行与失败后前向修订已接入；submit_candidate/run_training_trial只在内部学习端口，选用者提交精确candidate/digest。生产方法固定至三候选，learner最多12个前向节点；原EV物理模型账保存Action构建费用。自动引用读取由原EV资格、独立slot及UC/DL授权判定，删除旧的宽松SQL引用读取。比较输入的时间/单位/群组条件实际改变所有8/20/10 case的结构；比较生成器单独冻结版本，旧普通生成器保持原身份。

保护oracle不能更新。47的生成测试非法改写CONFIRMATION oracle，被原不可变trigger拒绝；修正测试以实际保护case/label检查真实模型请求隔离。48的两项合成启用fixture错误假设slot revision=1，改用原owner实际baseline revision=0。最终48 Core构建、strict测试类型检查PASS，7文件45测试PASS，见 `/tmp/sapilume-p6-06-protected-owner-{build,tests,test-types}-48.log`。这仅证明工程机制。

上下文49：物理调用聚合改为按owner关联的唯一调用行计数，未知compute保留reservation；原canUseValidated、Source、schema/runtime/model/prompt与精确DL grant控制后续方法pin。取消外层比较和协议失效沿原学习/Action owner有界停止在途child；外层结束后的child不能发送新效应。ORCHESTRATOR的等待释放原work claim，过期可在busy child时取得claim并停止child。冻结worst-case需要91个已有EV materialized槽，容量和预算窗口不足都保存EVIDENCE_UNAVAILABLE，不提高100槽上限、每日调用额度或比较阈值。训练gap与六个独立新gap身份分开冻结。

49新增页面、严格公共DTO与原HTTP命令：真实结算尝试数、预算等待、已完成训练/24比较、未知token、资格/启用和learner slot回退。用户目标先保存exact USER Source，再发起流程改进。浏览器契约意外引入Core哈希计算导致Vite构建失败，根因通过纯引用契约与Core哈希计算分离修复。页面构建和bundle gate 7/7 PASS，startup gzip142489 <=143360；UI三文件7测试PASS，原tsconfig完整类型检查PASS。新增迁移保留与失败回滚以及三profile实际算术检查，Core九文件59测试PASS，strict测试类型检查PASS；日志 `/tmp/sapilume-p6-06-lifecycle-view-tests-49.log`、`/tmp/sapilume-p6-06-ui-tests-49.log`、`/tmp/sapilume-p6-06-ui-build-49c.log`。

实际L3入口四项首轮均被strict gap contract拒绝：比较consumer错传含sourceGeneration的lineage Ref给ProblemSourceRef，现只传exact source/revision/span三字段。修复后M10的真实前组资产隔离、取消与过期三项行为PASS；完整6+24组织单项运行217秒后FAIL，外部错误文本超出原64字节reason_code且遮蔽首个错误。现原failClaim统一持有machine code，异常文本不成为公开reason code；后续重验将记录原异常并继续查明。子协议直接继承外层absolute validUntilMs，避免浮点天数往返与生命周期漂移。此FAIL未改签PASS。

0059没有新增表；restore分类仍213表，已有owner的index/trigger总对象为306，旧295计数对应58。首轮分类8项7PASS/1旧计数FAIL，正在按真实schema更新及重验。全量EV回归、M10实际源码mutation、生命周期/恢复/预算剩余项和切片退出尚未完成；未提交C7/B8，06/07 standing保持未退出，根门未提前运行。当前无实际模型profile，因此真实收益、20% token实证、自然日/100任务均未签收。


## P6-06 审核与本地工程退出（2026-10-03）

本片在C6 `6b490da51ce6cccc0858b5846eb3f93ce1c1ff85`、B7 `e6ebe3bc6123524c62b09ddebbf1e4da3bdcd1af`输入上完成T04/T11与原EV/Action、数据隔离、预算、生命周期和回退关联分母。0059在原表加入LEARNING_METHOD及ORCHESTRATOR/LEAF、immutable methodRef/训练输入/比较绑定；没有第二业务owner或新表。

### 收齐的失败与原位根修

完整比较第一次外部错误被reason_code长度遮蔽；机器错误码归原failClaim。保留实际错误后查明GROUP_MIXTURE修订输入同时带完整八例与完整八例反馈，越过实际模型16000 token限制；原producer在完整八例反馈时以反馈提供修订材料，删除重复训练输入，保留全部实际输入/期望/错误，build prompt冻结V4。无反馈或不完整反馈仍带完整训练cut；未缩小独立评价分母。

生成阶段生命周期五项收齐后，原publishRevision接管TASK和LEARNING_METHOD accepted body；删除特殊publishLearningMethod writer。SENT撤权仍结算已花费和已接受body，但原evidence复查阻止下一步；取消/删除不复活，未知费用保持未知。最后完整比较发现rollback首次/重放JSON键顺序不一致，原结果序列化一次并原样重放。

当前schema整组40文件首轮14项失败集中于五文件的59版本、learner slot语义、portable metadata及旧21迁移fixture误用当前Cognition reader；按实际版本/角色更新消费者，历史定点rollback保留，旧21触发器直接用当时schema验。未加入生产fallback或删除断言。工程串联按真实CHANGE_EXPLANATION_V1域建立gap。

源码质量首轮12问题与lint依赖问题收齐后，原repository命令参数引用既有合同、原长SQL按可读行排布、实际query身份控制页面刷新。浏览器发现320px/200%字号textarea过小，原全局表单样式统一包括textarea并保留42px门槛。独立seed生成以有限31项冲突检查代替随机重试while，保持非零与全组唯一。

### 最终关联验证事实

| 分母 | 最终事实及日志 |
| --- | --- |
| 实际完整比较与next consumer | learning-method-comparison四项全部PASS；6训练+24独立root，每leaf完整8/20/10 L2，保护oracle、真实QuickJS learner程序、原HTTP激活、下一真实构建pin及幂等回退；`/tmp/sapilume-p6-06-comparison-lifecycle-50b.log`。同次四文件批次EXIT1来自portable旧58断言，后续已根修；不把该批次签EXIT0 |
| 完整EV关联回归 | 34文件143 PASS/EXIT0，`/tmp/sapilume-p6-06-evolution-associated-final-50.log`；重型完整比较另列 |
| 原P4/P5及恢复生命周期 | 17文件149 PASS/8平台条件SKIP，`/tmp/sapilume-p6-06-evolution-lifecycle-associated-50.log` |
| 完整关联schema/portable/materialization | 40文件121 PASS/6历史或平台条件SKIP，EXIT0；`/tmp/sapilume-p6-06-schema-associated-final-50.log`；六修复文件36 PASS见schema-repair-50c |
| M10实际源码mutation | 实际跨group读资产mutant被行为断言杀死，原目标还原；`/tmp/sapilume-p6-06-m10-final-50b.log`；patch SHA645c040d7d28a4cb2ee9faa45344ba237297ec64574fb6a1dd66d80528cea38b |
| 页面/UI与严格类型 | UI三文件7 PASS；Core测试、Control Center完整tsconfig及E2E strict types EXIT0，final-50日志 |
| 实际浏览器 | 新流程请求、诚实EVIDENCE_UNAVAILABLE/24分母、无启用、320px/200%字号、axe及layout：1 PASS；`/tmp/sapilume-p6-06-learner-browser-final-50b.log`；test-results/p6-06-learning-method-unavailable.png |
| 最后有限seed及当前合同回归 | fresh Core build后五文件33 PASS；`/tmp/sapilume-p6-06-core-build-final-51.log`、`/tmp/sapilume-p6-06-last-focused-51.log` |
| 最终质量与体积 | 113关联源码format/lint/source quality零问题；diff无空白错；final-50日志。Control Center startup gzip142492<=143360；8原bundle gate PASS，ui-build-final-50 |
| restore分类 | 213 table/view、306所属index/trigger；原分类consumer/schema整组通过，历史58分类保持历史身份 |

完整比较中的MOCK_SCORER_ENGINEERING_ONLY只签本地编排与真实程序机制，不能签正式L2/L3、20%收益或天然可用的learner。真实模型profile未配置，当前原预算与默认30日窗口不足时保存EVIDENCE_UNAVAILABLE，旧learner继续。所有arm/gap/repeat各自冻结初始库、seed与资产；失败/未知在完整分母内。原物理费用聚合按唯一调用行，已花费不退款、unknown不记零。

### 删除与退出边界

删除原不读取methodRef的构建派发、只认TASK的默认slot假设及特殊learner body writer；新consumer统一经过原publishRevision和Action方法端口。普通TASK不能调用内部submit/training。初始库按outer/leaf绑定读取，前group资产不能成为后group输入；没有双读、兼容writer或默认全局资产fallback。数据库immutable绑定与typed端口共同保护外层oracle，Source删除/撤权/restore沿原owner清正文而保留已消费身份和费用。

本片06签IMPLEMENTED，下一片07执行完整工程、性能与精确Mac平台分母。初始T12大数据/完整runtime/UI性能及P6现役平台runner扩展将在07完成并验证，不用本片局部门代签。真实模型、真实用户内容及14自然日/100任务仍EVIDENCE_UNAVAILABLE，Windows按用户本机豁免。主产品仍64fb3b0d，未push/cutover/release。


## P6-07 开工与分母核对（2026-10-03）

输入C7 181e442ff5f5c95e4b9424fe1454187ba7528133/tree b7b6786d12b147e7b822c8b78385eeb90aa48674、B8 63acc07bdad6d767bf02ec9cf1f20301e738b09c/tree bea70d2cfbd95515be864b93bf2a8cecd0e01878。两仓干净、standing与337完整性项通过。沿计划§13/15补全T12实际性能与现役Mac runner，随后按完整根门冻结当前工程分母，不用旧阶段绿格签P6。

核对发现：原root performance只有p6-problem-action的1000问题/episode/execution命令；缺完整P6 capability/浏览器性能。Mac exact candidate断言仍只认P5-09，Core/Codex cells尚未纳入P6 runtime/lifecycle/四工具。当前首域只开放CHANGE_EXPLANATION_V1且一类一个主能力，计划12个活跃能力与当前可达产品路径存在冲突；已向用户请求选择实际域未验证轨或独立合成域夹具，继续其余施工，未将一个域冒充12域或关闭原primary guard。


### 07首组核对与有界性能（施工中）

锁定frozen/offline install通过。原p6-problem-action性能consumer扩为p6-capability，删除旧文件/命令并同步原root command/deadline合同；新Core/浏览器共享实际owner corpus，不seed最终投影。合成provider手工程序经过真实生成/训练、全8/20/10保护oracle和实际Action步骤，再走HTTP原UC/EV激活；完整1000问题/episode/TASK均从原命令和物理合成transport形成。一活跃方法首轮Core3warmup/30sample：create9.857ms、accept11.526ms、read0.460ms、cancel0.393ms，各p95达门；simulatedQuotaDays15只证明预算机制。日志capability-performance-first-51。12活跃分母未代签。

全仓首轮质量：2044格式文件、23native格式、1253lint、9质量合同及实际质量门PASS；strict typecheck十包/E2E PASS；平台候选绑定/Windows命令/Mac ninecell/性能command合同24 PASS。直接Node执行root prerequisite因没有run-locked-pnpm注入的已校验环境被拒绝，属于INVALID_PREREQUISITE，后续正式门只用锁定入口。

浏览器第一轮把400%字号误当400%页面缩放，属于错误夹具；更正为独立Chrome profile实际设置页200%/400%页面缩放，保留320px/200%字号关联门。加入实际长JSON问题及生成表格后，第二轮在200%字号收齐网格扩宽/裁切：原implicit auto列和h3缺换行导致列最小宽度930px。原panel改minmax(0,1fr)/min-width0，原全局标题包括h3换行，无overflow隐藏补丁。修复后一次Chrome场景等待超过预期，已中断该隔离测试EXIT130并加入30秒action上限/trace继续定位；不能签该次PASS。首轮两份FAIL及后续真实状态见capability-browser-{first,second,grid,zoom}-51日志。

现役Mac runner按精确07本地candidate/树选择平台对象，不借P5历史候选；Core cell加入真实QuickJS/IPC/RSS/kill/打包/Action lifecycle/恢复/quiescence，Codex cell加入四真实stdio MCP工具，browser沿原全套test:e2e覆盖全部P6；其他五Agent保留原native合同和明确unsupported。Windows x64原suite映射同步相同runtime/生命周期/Codex MCP入口，只签本机合同，不签Windows执行。

### 07 全量失败收齐与原位修复

上下文51原根test在共享合同15断言停止；独立no-bail工作区批次52把分母跑完，收齐共享合同1、Core13、Control Center6，共20个失败、12个文件。Core489文件中3162 PASS/13 FAIL/436平台条件SKIP；界面566 PASS/6 FAIL。该批次EXIT1保持为失败。

两组真实import SCC分别是producer→learning→learner execution→producer，以及evaluation protocol→learning contract→learner protocol→evaluation protocol。模型冻结快照/访问合同移动到原capability-build-model owner，全部consumer同步；producer改为只依赖实际窄端口。原定义与主学习类反向依赖删除，无兼容reexport。实际全图包含type import检查通过。

迁移、便携元数据、打包候选fixture按实际59更新；历史v50迁移用当时物理schema保存旧record，再升级后由当前owner结算，不在生产加入旧schema fallback。SourceDelete六参与方保持实际排序，RunDelete原三参与方不混入Source分母；scan停止采用UC唯一mode/canLearn。

Reranker授权检查沿实际HTTP→application authorization→UC purpose catalog；页面旧分页测试隔离新ProblemAnalysisPanel，改进测试使用实际canLearn。界面两文件6测试全部PASS。

Context Pack路由原测试混用假prepare身份和真commit，新recheck拒绝；改为刚构建的真实Core完整prepare/commit/read生命周期，删除混合context port。Source入口无法启动真实child不是产品错误，测试运行编译入口后完整十测试通过。P4 Context反馈fixture没有原始USER query/CWD，现按原SE accept/capture/complete及AR source link保存真实输入，保持原精确权限/资格/同池检查；独立留出、激活、shadow、停止/伤害回退/续期/再资格原断言全部通过。共同同池选择helper归原P4 test-support，删除原测试文件重复实现。

首次关联11文件批次115 PASS/4 FAIL/12条件SKIP，四项包括过期授权断言、缺完整development-executable构建产物、真实child未构建测试入口、缺Source绑定。修正后打包、路由、权限三完整文件PASS；最终真实反馈大链单项PASS。筛选单项的17个未选用case不称平台SKIP，其余17case前批次已通过，最终根test将独立完整重验。

完整根test正式锁定入口EXIT0，Core460文件PASS/29条件SKIP（489文件），3175测试PASS/436平台条件SKIP，含实际全6+24比较；Control Center97文件572测试PASS。workspace合计4026测试PASS/486条件SKIP，日志`/tmp/sapilume-p6-07-root-test-53.log`。完整source quality及strict十包/测试/performance/E2E类型通过。该事实只覆盖当次实现树；后续新增验证跟随最终覆盖率/界面门。

### 07 覆盖率采集与界面缺口根修（施工中）

完整no-bail coverage分母已收齐：Codex四指标、Core全局branches、Control Center全局branches及ModelProfileCard四指标，原关键覆盖门13问题。全部功能测试通过，阈值保持原值。部分P6集成真实运行编译Core，而旧src-only采集在源码映射之前丢弃dist脚本。原Core Vitest coverage加入编译模块后映射回同一src，排除包含其他package/第三方实现的development-executable打包副本；focused核验868个源码文件、零dist条目，不把重复副本加入业务分母。完整Core覆盖正在运行。

Codex原MCP测试直接验证四工具真实生产client/TCP派发、服务端身份补全、opaque输入不变、REJECTED/UNSUPPORTED typed error与伪造身份/程序入参拒绝。70 PASS/3原条件SKIP，coverage statements70.41/branches62.13/functions78.26/lines71.73，原四门通过，日志codex-coverage-repair-54。

界面补四用途合成预览与精确profile/CAS、无真实grant、拒绝/无需提问/旧响应丢弃；材料scope保留跨页选择、删除项不选、128上限可撤、取消/迟到/失败重试；execution inspector精确方法和步骤、不把分析完成签问题解决；首次引导按原两步骤显式完成且保留scope入口。撤回学习/已验证使用会关闭自动激活，初始scope失败不保存。101文件598 PASS，coverage statements68.27/branches64.83/functions62.74/lines71.04；ModelProfileCard四原门均通过，日志cc-coverage-closure-54。真实WASM/bootstrap与进程child的V8外执行证据只登记在原critical coverage owners，不建立第二验证系统。

Mac/Windows/性能命令合同24 PASS，restore分类213对象/306所属index或trigger PASS；未签实际平台或12活跃性能。

### 07 静态合同与完整编译执行覆盖率收口（2026-10-03）

首轮完整静态检查收齐11项：根命令未纳入已有P6 adverse门、private projection命名误触旧Project残留规则、两个P6 Web合同缺focused源码alias、模型用途/授权已移入UC catalog与共享input permission owner、Web模型client/copy/settings拆分、Context trace persist已移入原repository helper、旧Context性能夹具假设20项正文可塞入2200字节。统一追随真实调用归属修正原检查器和历史合成夹具；private `projectOutcome`及全部调用原位更名`outcomeView`。未加Project白名单、未恢复v2授权fallback、未放宽Context硬maxItems20或UTF8字节/延迟预算。新增负例继续拒绝遗漏Source fence、Reranker输入scope及HTTP当前profile用途检查。

锁定Node24.19.0运行静态合同28 PASS，当前全局静态检查PASS：1069生产文件、5180边、SCC零、Project/legacy/GET写/large files/focused dist依赖零。日志`/tmp/sapilume-p6-07-static-contracts-55.log`及`/tmp/sapilume-p6-07-static-current-55.log`；此前system Node26首轮只作诊断，未作正式PASS证据。

Core完整覆盖率运行EXIT0：460文件3175测试PASS，29文件/436平台条件SKIP；statements81.60、branches73.81、functions79.39、lines85.02，保留原70/66.6/70/70阈值。采集同时包含src及dist并在source map后排除测试支持与独立development executable bundle，最终只报告source owner；QuickJS实际WASM/child外执行仍由原可执行证据登记。采集补全后decision-support及external-search-scope-digest已有直接覆盖，删除两项旧alternate owner；原critical coverage门PASS。完整根coverage重新运行，最终事实以该根入口为准。

静态合同关联复验补齐Source前/后fence、Reranker input scope与HTTP当前profile purpose缺失反例后，原28case全通过。完整质量门首轮查到原检查器拆分后遗留的一个unused解构变量，删除该旧引用后完整source quality EXIT0；strict workspace/E2E类型EXIT0。

原变异定义全落点只读核对收齐14个失效锚点（589项采样定义，含P6 variants）：EMBEDDING/RERANKER用途→UC catalog、exact grant→DL纯合同、Vector Query fence→原worker访问helper、Agent registry→原gateway composition、模型UI→model-profile-client、历史EV invalidation及unknown→原模型attempt仓储、Source deletion barrier→原span view。统一更新原metadata，不删旧behavior反例、不增fallback、不缩小现役mutation分母；正式根invariant入口正在重新执行全部原adverse行为与变异。该只读锚点核对不称mutation被杀证据。

界面恢复审核确认材料列表首次读失败时没有直接重试，只能切换到全部材料再切回才重读；原位在AutonomySourceScope统一分页/重试请求状态和双语Retry按钮。旧请求继续Abort保护，重读保留原sourceScope/selection/cursor，不扩大材料许可。先改原失败反例，修复前6 PASS/1 FAIL（按钮缺失）；修复后原文件含中英文反例8 PASS，日志material-retry-before/after-55及material-retry-final-56。首版重读revision被原lint指出冗余Hook依赖，最终用同一请求对象触发并删除该独立revision状态；全源码质量和strict types EXIT0。该改动发生在根coverage的Core运行期间，Core源码/build未变，Control Center阶段尚未开始；后续正式E2E重新build。

上下文56完成本轮P6设计1—786行、计划1—746行全量复读。根coverage正式入口EXIT0，workspace合计4057 PASS/486原平台条件SKIP；Core四指标81.60/73.81/79.39/85.02，Control Center68.29/64.84/62.77/71.05，全部原阈值及33个原critical alternate owner通过。日志`/tmp/sapilume-p6-07-root-coverage-55.log`。最终材料请求状态变更限于Control Center，关联8测试及完整界面coverage单独重验；Core及其他九包源码未变，后续以最终界面结果补齐当前树事实。

最终Control Center完整coverage EXIT0，101文件599测试PASS，statements68.28/branches64.84/functions62.75/lines71.05；原阈值未变，最终critical coverage检查33个owner PASS。日志`/tmp/sapilume-p6-07-cc-coverage-final-56.log`、`/tmp/sapilume-p6-07-critical-final-56.log`。完整source quality和strict typecheck均EXIT0，日志quality-final-56、types-final-56。

根invariants首轮正式全入口在原P2 mutation处EXIT1：28静态合同及145 adverse行为文件先通过，22个mutation被实际反例杀死；retrieval deletion generation final fence存活。该失败未作PASS。原runner原先首个存活即停止，现于原owner改为每个mutant恢复源码/dist后收集失败集合，最后统一拒绝；launcher/构建错误仍不是被杀证据，清理失败立即停止避免污染后继。原runner合同8 PASS，包括两个存活依次报告并统一EXIT1、产品源码未变的真实隔离执行反例，日志mutation-runner-contracts-56。完整反例集合将收齐后统一根修，不先把这一项改绿。浏览器完整根E2E已开始，原mutation分母继续核对。

P6七个原adverse入口独立EXIT0，共17个mutant实际被指定行为反例杀死并恢复源码/dist，覆盖M01—M10及M04/M06/M08/M09变体；日志`/tmp/sapilume-p6-07-p6-*-adverse-56.log`。原P2完整变异分母继续收集，不能将这七项局部PASS写成根invariants PASS。

12活跃容量与首域同类一个主能力的矛盾，按计划§18.3采用不扩大产品域/权限的最小范围澄清，已同步设计§19.2/计划§13.3。本轮性能完整执行实际1000问题/episode、1000历史execution和一个首域合格活跃能力；12活跃容量目标仍单列UNVERIFIED，不删目标、不冒充已测。原阈值、P1—P5根性能与真实owner构造保持；未来多域consumer可达后由同一入口补齐容量证据。此项范围澄清不把真实模型收益或自然使用结果改为本地工程PASS。

### 07 交付映射（最终根门尚在执行）

计划测试落点按真实现役文件映射，未另建测试世界。以下Core/connector/组件行为均已被完整根test/coverage执行；浏览器、性能和平台的当前结果分别待各自完整入口结算。

| 组 | 实际主要入口 | 证明范围 |
|---|---|---|
| T01 | `modules/action/action-acceptance.test.ts`、`adapters/loopback-http/capability-routes.test.ts`、原Context tests | 问题/真实consumer/20并发幂等、来源与权限 |
| T02 | `modules/action/action-continuation.test.ts`、`action-lifecycle.test.ts`、`action-capability-task.test.ts` | step/观察cut/unknown/取消、费用与恢复 |
| T03 | `adapters/capability-runtime/quickjs-{runtime,bootstrap,child.integration,packaged-runtime}.test.ts` | 真实guest/IPC/资源/打包，不用mock冒充平台 |
| T04 | `modules/evolution/capability-{evaluation,trial-execution,case-evidence,engineering-chain}.test.ts` | 合成A/B/C/8+20+10/消融、保护cut与oracle |
| T05 | `modules/evolution/capability-activation.test.ts`、`capability-retention.test.ts`、原policy/schema tests | UC/DL/EV原子激活、slot CAS/previous/保护清理 |
| T06 | Codex `src/mcp-main.test.ts`、Core `adapters/agent-connector/agent-connector-capability-exchange.test.ts`、六native合同 | 四工具真实派发、身份/反馈、其他五明确unsupported |
| T07 | `modules/context/task-query.test.ts`、原prompt/retrieval/renderer、`modules/cognition/review-question-selection.test.ts` | 实际正文/末尾否定/纠正/一次必要问句、计量边界 |
| T08 | `modules/action/action-lifecycle.test.ts`、`modules/evolution/capability-learning-lifecycle.test.ts`、原backup/portable/delete/quiescence | accepted单步与后续、删除迟到、恢复epoch、无重放 |
| T09 | `modules/user-control/autonomy-{policy,envelope}.test.ts`、`application/autonomy-setup.test.ts`、原history/readiness/公开search tests | 唯一mode/范围/额度、空历史/原始history、配置恢复 |
| T10 | `tests/e2e/p6-{problem-analysis,capability-learning,autonomy,learning-method}.spec.ts`、新原组件/client tests及原全UI suite | 实际用户流程、只读结果view、误绑定拒绝与首设置 |
| T11 | `modules/evolution/learning-method-{work,generation,comparison,protocol,spec}.test.ts` | 实际learner节点/下一构建pin、24独立leaf、失败回退 |
| T12 | `apps/core/performance/p6-capability.test.ts`、`tests/performance/p6-capability.spec.ts`及原runner合同 | 1000 canonical corpus、真实首域活跃能力、原阈值；12活跃容量UNVERIFIED |

V01—V04对应T04/T05/T11：具体gap、真实生成程序/持久复用和learner流程均可运行，正式模型L1/L2/L3收益仍EVIDENCE_UNAVAILABLE。V05/V12/V13/V16对应T07/T09/T10：typed用途、TaskQuery/双renderer/一问实际路径；20%真实token/延迟收益未获证明。V06—V10/V17/V18对应T02/T03/T05/T08/T09：费用、guest、删除/撤权/stop/restore、cut隔离、slot依赖及总预算；平台RSS/进程收口由精确平台轨结算。V11对应T01/T06的真Workshop/原生Codex身份；V14/V15对应T09的双冷启动和公开包络。V19由T10/T12与原P1—P5 UI/性能总回归结算。V20的机制在T09，真实14自然日/100任务/跨3日5次复用及人工负担保持EVIDENCE_UNAVAILABLE，合成时钟不能代签。

D01—D04/13在01归零，D05—D06在02A，D07—D09/16在02B，D10—D11在03，D12—D15在04，D16复验/D17在05，D18在06；具体唯一owner、删除路径和反例见各片收口段。07又删除旧p6-problem-action性能入口、两组type-import SCC的反向依赖、旧v15/v50/v51测试假设、两个已有直接覆盖的alternate owner登记及原静态检查器unused引用；无兼容reexport、Project白名单、第二runtime/调度器/权限writer。


### 07 浏览器回归与检索说明根修（上下文57）

完整原根E2E首轮EXIT1，127项收齐为94 PASS/24 FAIL/9原Windows条件SKIP，日志`/tmp/sapilume-p6-07-e2e-full-56.log`。24项按共同原因修复八个现役测试文件：通过真实summary展开模型配置（含reload后重开）；11用途独立开关与CAPABILITY_EXECUTION有界入口；Connector16；三态自动程度与暂停保留已验证策略；当前公开求证授权文案。删除已无consumer的四个旧改进启停翻译及Settings里“模型owner未到位”的旧说明。未恢复被替换控件，也未缩小权限/效果断言。

P4真实Context回归共享同一原始USER采集、inbox完成、Run Source绑定与同池预算对照夹具；从原Vitest专用continuation提取最小无Vitest依赖fixture，原Core消费者和浏览器共同使用，原定义及重复selector删除，无兼容reexport。原Core反馈链18 PASS；关联界面3 PASS；E2E/界面类型及源码质量EXIT0。八文件44项复验收齐为41 PASS/3 FAIL，日志`/tmp/sapilume-p6-07-e2e-ui-batch-57.log`。两项状态标签定位同时匹配隐藏option，统一收紧至真实状态badge后P4浏览器2 PASS（含批准、后续Run、暂停/恢复保留策略），日志`/tmp/sapilume-p6-07-p4-browser-final-57.log`。

剩余真实全局搜索失败沿原浏览器反例增加实际HTTP状态/body核对，确认500来自原检索说明合同拒绝现役owner的DISABLED_POLICY；同时审核发现界面两张穷尽映射也缺该状态，直接渲染会TypeError。修复前原wire反例2 FAIL/5 PASS/9原条件SKIP，界面反例1 FAIL/4 PASS，真实HTTP反例500；日志policy-wire-before-57、policy-ui-before-57、search-http-before-57。原位补齐历史/当前wire enum和vector/rerank界面映射，合法本地策略不冒充降级；不加fallback、不绕过响应校验。修复后原wire7 PASS/9原条件SKIP，原说明与搜索并发10 PASS，日志policy-wire-after-57、policy-ui-after-57。实际浏览器与完整根E2E须在最新build后重验。

原P2 mutation完整分母持续收集，尚未结算；已报告的存活项保持失败，未将局部P6/覆盖率结果拼成根PASS。未经完整门和平台验证，本阶段仍未形成07完成提交。


原P2本轮完整572项已全部结算为570 KILLED/2 FAILED，全部targetRestored=true，最终AggregateError 2/572、EXIT1，日志`/tmp/sapilume-p6-07-p2-mutations-complete-56.log`。收齐后统一处理两项重叠fence掩盖：原删除cut case先验证真实仓储正向OK，再保持当前请求/owner/cache identity而单独令冻结trace cut过期，最后保留原public commit拒绝与零Pack断言；原consolidation夹具用真实独立Source grant身份/代次，新增非首个InputCut授权单独漂移、零提案/解释/结果的原post-I/O反例。旧header反例仍保留，原授权mutation迁至现役DL model-input-permission代次owner，不生产v2 snapshot、不改变产品授权规则、不减572分母。关联完整两文件52 PASS；原runner有界复验两项均由实际行为失败KILLED且恢复，日志fence-fixtures-57、fence-mutations-57。完整源码质量及Core类型EXIT0（quality-fences-57、core-types-policy-57）；最终根coverage已重新从fresh build开始，完整根invariants、浏览器和性能须分别取得最新完整入口结果，不能合并历史570与局部2为根PASS。

### 07 平台记录继承协议补齐（上下文58）

按计划§16.2审核平台结果追加时，确认原候选继承协议仅接受P5记录，P6 docs-only结果既不被standing接受，也会被Mac runner拒绝。两个现役consumer一起沿同一原检查器收口为productDocumentationDescendant，显式绑定当前P5/P6 execution record；删除旧函数名/常量与全部引用，无兼容export。P6只在07本地完成后接受该候选的first-parent文档后继，当前行为候选/树仍由07回执约束。记录仅允许严格追加，另一阶段记录、任意路径、源码修改、merge及历史改写仍被拒绝；README/AGENTS仅允许原standing投影变化。

修复前原测试完整收齐4 PASS/2 FAIL（P6合法追加被拒绝、当前记录身份未绑定），日志`/tmp/sapilume-p6-07-doc-successor-before-58.log`；修复后P5/P6继承、standing/baseline及Mac scope五文件48 PASS，日志`/tmp/sapilume-p6-07-doc-successor-after-58.log`。此改动只在脚本协议层，当前正在运行的workspace coverage源码及dist未改；完整根test将在此修复后重新运行脚本合同。P6真实平台执行尚未开始。

最终fresh-build根coverage EXIT0：工作区4059 PASS/486原平台条件SKIP；Core460文件3176测试PASS、29文件/436条件SKIP，四指标81.59/73.81/79.37/85.01；Control Center101文件600 PASS，四指标68.28/64.84/62.75/71.05。原阈值和33个原critical alternate owner全部通过，日志`/tmp/sapilume-p6-07-root-coverage-final-57.log`。本次完整入口独立覆盖检索policy修复和两处fence反例，不拼接前次结果。平台继承脚本修复不改变此workspace采集树；完整根test将从fresh build重新验证当前脚本合同。最后完整源码质量EXIT0，日志`/tmp/sapilume-p6-07-quality-doc-successor-58.log`。

按计划完整根test和五个原P2功能入口已在当前工作树串行启动；每项保存其原始exit和完整日志，独立门失败也保留，并收齐其余可独立运行的门，避免同机重建共享dist干扰。尚未将07标完成。

当前完整根test从fresh build独立EXIT0，33个原build合同PASS、development executable 1 PASS/1原Windows条件SKIP；workspace4059 PASS/486原平台条件SKIP（Core3176、Control Center600），日志`/tmp/sapilume-p6-07-test-final-58.log`。随后原test:p2-portable、test:p2-lifecycle、test:p2-restore均EXIT0，日志`/tmp/sapilume-p6-07-test-p2-{portable,lifecycle,restore}-final-58.log`；恢复入口包含13/13 mutation KILLED并恢复target，未代签Windows实际执行。打包升级与诊断入口继续串行结算；最终根浏览器、invariants和performance尚须完整执行。

当前五个原P2功能入口全部EXIT0；最后打包升级18/18、诊断42/42 mutation均KILLED并恢复target，日志`/tmp/sapilume-p6-07-test-p2-{package,diagnostics}-final-58.log`。全部串行原exit收据为`/tmp/sapilume-p6-07-functional-sequence-58.json`，未替换原入口或制造成功alias。完整根E2E已重新fresh-build启动，日志`/tmp/sapilume-p6-07-e2e-final-58.log`；待该build结束后并行运行只读/隔离scratch的完整根invariants，期间不再重建共享dist。

最新原根test:e2e完整EXIT0，127项为118 PASS/9原Windows条件SKIP、零失败，16.0分钟；日志`/tmp/sapilume-p6-07-e2e-final-58.log`。fresh build独立验证模型展开、11用途、三态自动程度、真实Source绑定、全局搜索DISABLED_POLICY HTTP/界面链及P1—P6全部原UI回归，不拼接八文件复验。完整原根invariants正在执行，28静态合同及145原adverse行为文件已通过；当前仍待原572 mutation、七个P6 adverse入口及最终源码图完整结算。期间共享dist保持不重建，性能门在当前功能/变异门全部结束后单独执行。


上下文59完成原根check:p1-global-invariants完整入口，EXIT0；28静态合同、145原adverse行为文件、572/572原P2变异与17/17 P6变异均通过，全部targetRestored=true，最后全局源码图检查通过。完整日志`/tmp/sapilume-p6-07-invariants-final-58.log`，SHA-256 `eab6ce09a6bf88d4e6f4424b1d80b2cf2db5ad9fd7476ac54a0feaac78332059`。该入口独立验证最新源码及两处fence反例，不拼接历史570和有界2。

最终生产差异复核确认type/schema归原build-model owner、producer只依赖其真实所需端口，删除反向依赖与旧reexport；检索wire和界面穷尽映射统一当前policy状态；材料分页/重试只有同一请求与Abort guard。完整diff --check通过。原根test:performance现已在变异门结束后单独启动，日志`/tmp/sapilume-p6-07-performance-final-59.log`；P6-07仍待完整性能、候选提交与独立精确Mac平台结果，不提前标完成。

## P6-07 最终完整工程门汇总（性能与平台另行结算）

以下各项均为当前07工作树的完整原入口，日志SHA-256用于定位原始输出；不把平台条件SKIP或合成transport写成实际平台/真实模型结果。代码变更及首轮故障在上方保留，输入parent为C7、蓝图输入B8。

| 入口 | 当前结果（EXIT0） | 完整日志SHA-256 |
|---|---|---|
| `P test` | 4059 PASS /486 原平台条件SKIP；33 build合同；1 development executable PASS /1原条件SKIP | `8bde1d1d80d15fff59b9af8294834f17a75935d826dee6c3b4185c56636d9f49` |
| `P test:coverage` | 4059 PASS /486 原条件SKIP；全部原阈值和33 critical owner通过 | `076a04ac96ebda98061960d1a1092e282d71bffef443b1a9e3c8c614e6503a4e` |
| `P test:e2e` | 118 PASS /9 原Windows条件SKIP /0 FAIL | `73193b5857b2ee9827855d0c864d11720c004b5156222d4540291b5b824ee3c0` |
| `P check:source-quality` | 完整原format/lint/质量阈值通过 | `e14099df93f4ffebc8a0a3e7cad58d740463fa99e0fee463670104b944bc446e` |
| `P typecheck` | 十包strict workspace及E2E类型通过 | `41827ee3b952405e45618190dba85a165a85d8902d8ad517ae58773dffe28040` |
| `P test:p2-portable` | 原完整入口EXIT0；独立原exit收据functional-sequence-58.json | `5f4e977464232179ea964542da8f082eeb66521224bf681fbafcb68a27e2adc1` |
| `P test:p2-lifecycle` | 原完整入口EXIT0；独立原exit收据functional-sequence-58.json | `e326ba5b0d2913fbbf9246c4a5fc7673b78e49280cb4427bc8d18fad5cdd78e9` |
| `P test:p2-restore` | 原完整入口EXIT0；独立原exit收据functional-sequence-58.json | `632c9a13430d59971422e90ad4c75e19f85665aeda2d71d78b5a5945830de09f` |
| `P test:p2-package` | 原完整入口EXIT0；独立原exit收据functional-sequence-58.json | `2e70c1ea48b314b9b0e07e748c1576b0e1dba799d674f7b8f941d1d169842a53` |
| `P test:p2-diagnostics` | 原完整入口EXIT0；独立原exit收据functional-sequence-58.json | `5a02f4a14cd91ccd344630d5359287e67a22754bdf33d3dc2fdcaac2105a9809` |
| `P check:p1-global-invariants` | 28静态合同、145 adverse文件、572+17实际mutant全部KILLED且恢复；1069生产文件/5180边/SCC0 | `eab6ce09a6bf88d4e6f4424b1d80b2cf2db5ad9fd7476ac54a0feaac78332059` |

Core coverage为81.59/73.81/79.37/85.01；Control Center为68.28/64.84/62.75/71.05（statements/branches/functions/lines）。restore分类当前0001—0059、213表或view、306所属index/trigger，与分类SHA-256 `be7eefb279bb633e60320694c261becac8abf8accfcc521bf11977a35e411aa7`一致。P6记录继承与standing/Mac scope关联48合同PASS。

完整性能入口仍在运行，随后才提交07并同步manifest/standing，再执行精确候选Mac九单元。12活跃容量为UNVERIFIED；真实L1/L2/L3、20%效率收益及14自然日/100独立任务EVIDENCE_UNAVAILABLE，Windows本机按用户许可省略。


上下文59按§16.2/16.3补齐最终治理输入冻结：07最初开片蓝图为B8 `63acc07bdad6d767bf02ec9cf1f20301e738b09c`；此前已记录的性能范围澄清现在先独立提交为`2b131a6b37258def7edf5ebc1ae3cf7ab96a8c71`（parent B8）。最终07回执的blueprint_input_commit绑定该已提交澄清输入，产品parent仍是C7。此文档commit只同步设计§19.2/计划§13.3、12容量UNVERIFIED和三处当前入口由05更正06；活动slice/schema/Connector及P5历史不变。337完整checksum及diff --check均EXIT0，蓝图工作树干净，日志`/tmp/sapilume-p6-07-blueprint-clarification-integrity-59.log`。原测试行为源码未变，完整性能入口仍在持续运行；没有用新文档代签任何性能或平台结果。


原根test:performance首轮EXIT1，日志performance-final-59：大数据备份、Source完整3+1分支、Context、三空间投影均通过；Hive冷/热/高扇出延迟/RSS/lag/响应字节全部达标，原canonical owner digest前后对账失败（6个观察摘要变化）。该入口保持FAIL，不把既通过叶拼成根PASS。按用户“先查齐再修”要求，当前串行执行跳过的Hive incremental和其余11个原性能入口；原独立exit和日志收据为`/tmp/sapilume-p6-07-performance-remaining-59.json`。未改产品源码/阈值/夹具，收齐后再归因批修并重新完整根入口。


性能剩余分母收集中：Hive incremental完整通过；原P1-global:web七项收齐6PASS/1FAIL，P6真实1000问题/执行UI、键盘、axe和Chrome200%/400%全部通过（list p95 865.51ms/detail50.29ms/最大响应12288 bytes/longtask0），P4旧Off文案在当前Arrange only badge中不存在。P2 consolidation/hybrid/quality/evidence-answer/agents完整入口均通过。P3七项为6PASS/1FAIL（首个Context UNAVAILABLE），P4两项均FAIL（evaluation work缺失、facts21000而非60000），P5标准性能FAIL（review opportunities0而非500）；这些原失败和被硬断言阻止的后续子入口均保留，未缩分母、未改阈值。P6与P2平台可靠性仍在串行执行；待所有可独立子入口收齐后统一诊断批修。Hive夹具在摘要后继续收敛仅是待验证线索，未认定根因。

上下文60完整重读P6当前设计与施工（冻结输入2b131a6），相关全文复核计数重新起算。原剩余12个性能入口已全部结算为8 PASS/4 FAIL；加首轮Hive为5类故障、6个断言，所有原exit保存在performance-remaining-59.json。原P6 Core/browser和原P2平台可靠性完整通过；被P5首断言挡住的原Web corpus另完整执行EXIT0，不将这些叶结果拼为根PASS。

Hive的3节点实际Core启动复现确认：冻结前digest一致，启动后仅cg_owner_state.history_episode_after_rowid从0变null，canonical内容未变；临时诊断日志performance-diagnostics-59保存前后真实行，该临时测试已删除。夹具改为通过原CG历史store完成空历史扫描后冻结，摘要仍对账全部12 canonical表，不排除游标或改断言。

P3的真实commit诊断为ContextIndexStale：旧p3-performance字符串无法满足已上线context-request-v2依赖绑定；夹具改用唯一contextRequestIdentity和实际repository.cacheBinding，不放松owner重检。P4训练缺exact USER查询Source，复用已在实际owner测试通过的source-bound原生capture/helper；界面性能改断言当前可见Arrange only badge。P5原反馈为counterexample/affirmation及已知任务结果，当前合同不会仅据这些事实生成500待问机会；容量夹具通过SE保存500真实合成条件变化挑战，再由CG observeMaterialChallenge创建500机会，保留原1000标准/500信号/成熟度分母，不直接seed复盘投影。

P4大规模关联仍要求1000 Run/3000交付/60000 exact认知关联及2200输出预算。原renderer重复JSON STANDING和完整UUID造成必要正文预算不足；同一renderer改为紧凑STANDING和UUID短引用，typed Pack/持久化仍保留完整revision。版本升至global-context-v5，原cache/evaluation依赖自动失效，不继承旧正文资格。真实模型夹具使用20条简短独立Blue事实，原模型/REMEMBER/selector/renderer链及预算保持。全部根因收齐后集中修复，当前执行完整相关Context和三个受影响Core性能文件，未先记PASS。


### 上下文61：完整性能失败收齐与关联复验

P4大规模fixture保留独立`Blue`查询词，短summary为`B`；原P4完整两项EXIT0，日志`p4-performance-final-61`，原1000 Run/3000交付/60000认知关联、2200输出预算保持。原P3完整七项也在本轮独立入口全部通过。

普通根性能入口`/tmp/sapilume-p6-07-performance-final-61.log`为EXIT1：Source完整3+1分支收齐，32并发精确引用p95为108.818417ms超过100ms；其余quote指标、导入、索引、投影及cascade通过。原门槛未改。随后14个完整原入口收齐为12 PASS/2 FAIL，收据`performance-remaining-61.json`：Context旧STANDING文本断言及P2 portable archive RSS 569016320 bytes超标。Hive全部owner digest与增量、七项浏览器、P2五Core、P3/P4/P5/P6完整入口均通过。

Context旧文本改为当前`time=STANDING`，后继硬编码9项也更新为当前同一语料实际可容纳10项；硬maxItems20/2200字节、concurrency/deadline/atomic commit/RSS原分母不变。原完整文件最终EXIT0，日志`context-performance-repair-final-61`。前两次FAIL保持。

Source诊断用真实300000 owner corpus及原32并发、3 warmup/30 group，在实际Core子进程采集CPU profile；热点为现役认知状态转换与投影持久化，目前未确认新增Source源码缺陷。CPU证据`/tmp/sapilume-p6-07-source-quote-cpu-61.cpuprofile`，诊断日志`source-quote-diagnostic-61`，临时测试已删除；诊断不代签普通根性能。

Archive分段观测使用同一现役coordinator及原1000 Source/64KiB、一次真实archive往返、3 warmup/30 preview-cancel，保持原阈值和整个生命周期RSS采样。加载owner后RSS221331456，archive前244219904，完成archive363200512，样本25后467009536，整个诊断peak489652224；全部原断言通过，日志`portable-rss-diagnostic-61`。此前同代码普通入口PASS的peak为510427136，本轮普通FAIL的569016320仍保持FAIL，未把资源差异认定为已确认产品缺陷。临时脚本已删除。

被portable首错挡住的四个原平台性能子门另完整执行，lifecycle/restore/package/diagnostics全部EXIT0，收据`performance-remaining-platform-61.json`。这些叶结果不拼为根PASS；下一步普通原根性能完整复验，之后才做当前renderer覆盖率/相关adverse复验及候选、精确Mac平台冻结。07仍未签完成。

### 恢复闭合：Source 并发性能根因与相关门禁同步

用户暂停前，普通完整性能复验 `performance-final-recheck-61` 的 Source 并发引用 p95 为101.571208ms，超过原100ms；Source前三项为2 PASS/1 FAIL，随后cascade因用户暂停被中断，根入口EXIT130。该结果不记PASS。用户随后授权继续P6-07闭合并明确Windows验证暂缓。

使用真实300000 Source、同一Core HTTP链、3 warmup/30组/32并发建立可复用诊断语料。补回原四条边界请求后p95约88.5—92.4ms；SQL计时、缓存命中、同连接集中写入和临时工作区单变量对照定位到SQLite默认磁盘临时工作区成本。JSON插入改直接参数插入无收益，实验已撤销；缓存未失效，也没有临时触发器。仅改临时工作区为MEMORY后，三次p95为54.168750/53.590667/54.666375ms，RSS增量约28—32MiB。诊断日志分别为`quote-probes-63`、`quote-sql-63`、`quote-direct-insert-63`、`quote-statement-63`、`quote-live-63`、`quote-groups-63`和`quote-temp-store-63`，均位于`/tmp/sapilume-p6-07-`前缀下；诊断不代签完整根入口。

正式修正位于唯一SQLite writer初始化：设置并验证MEMORY临时工作区，删除Windows writer重复设置。WAL/FULL同步与原事务owner保持，嵌套事务失败回滚及重启持久化由现役完整性测试验证。正式代码上同一诊断请求链p95为54.424916/54.686791/53.873583ms，原延迟/RSS/lag/字节门槛均通过，日志`quote-owner-fix-63`。临时测试与source-core-process计时改动已删除，未新增生产旁路。

关联七文件首次99 PASS/1 FAIL/14条件skip；唯一失败是旧静态门仍要求在冻结Hive摘要后收敛质量。已收齐该规则的架构测试、P1 invariant、fixture及adverse引用，统一要求质量和历史游标先收敛、再冻结摘要，防止恢复此前owner digest漂移。两文件复验45 PASS/3条件skip，日志`sqlite-focused-recheck-63`；P1完整静态合同28 PASS；两个受影响P2 adverse及三个P6 M08 adverse均KILLED且恢复，日志`related-adverse-63`。当前开始整仓覆盖率、类型/质量及原完整性能退出，尚未签P6-07完成或Mac平台通过。

本轮全局静态检查另检出旧Context夹具的9项计数投影；已在原invariant及其测试输入处同步为当前2200预算实际容纳的10项，20项硬上限、2200字节及原延迟/RSS阈值均未改。多余空行格式问题同时修正。`static-final-recheck-63`、`static-contracts-final-63`（28项）、`types-final-63`、`quality-final-recheck-63`全部EXIT0；初次失败日志保留。Windows仍按用户最新要求暂缓。


### 当前完整覆盖门发现的案例独立性缺陷

`/tmp/sapilume-p6-07-coverage-final-63.log` 原入口 EXIT1，Core为3176 PASS/1 FAIL/436条件skip；唯一失败是训练反馈中存在与隐藏case完全相同的输入，不能记成全量通过。独立最小复现固定seed41的CONFIRMATION与seed53的TRAINING产生同一个INCOMPARABLE输入，旧root_group_id只用seed/序号，不能识别内容重合。

修复原EV案例生成器：以底层输入规范内容的SHA256作为root group，同内容跨seed/比较变形保持固定split；每例最多128次有界抽样，失败明确报错，不递归或无限重试。仍保持8训练/20验证/10确认、四family和两个未见条件，不改oracle/统计阈值。现役EV repository按已有dataset/root索引检查已登记身份，生成前排除；不新增表、第二身份账本或生产内容副本。普通及比较生成器版本升级V2，旧生成路径删除。

首次相关门25 PASS/1 FAIL揭示旧111协议清理fixture默认不同seed必然不同group；按现役repository身份读口生成真正新组后，四文件26 PASS，包含跨seed固定反例、完整三候选真实反馈及111协议清理/保留3330已消费身份。日志`/tmp/sapilume-p6-07-case-split-64.log`与`case-split-recheck-64.log`保留失败和复验。完整coverage已从原根入口重新开始，结果尚待结算。当前完整P6设计788行和实施计划748行已再次全部阅读，相关全文复核计数重新起算。


生成器升级后，现役protocol reader对已冻结但不再支持的生成器返回不可执行，而不抛出schema解析异常或重写历史正文；独立repository七测试通过（`protocol-history-64`），旧V1仅保留在历史输入反例，不保留生产生成分支。此reader收口发生在完整coverage运行期间；后续以该owner的最终覆盖率复验补齐，不能将旧dist的结果冒充新分支已测。源码质量、类型与静态门本轮初次均EXIT0（`quality-final-64`、`types-final-64`、`static-final-64`）。


本轮相关adverse原入口全部通过：`capability-adverse-64`四项（M05两变体、M06、M09）及`learning-adverse-64`的M10均由指定行为断言KILLED，全部targetRestored=true。原全589项完整结果保持在`invariants-final-58`，没有扩大mutant集合或把编译错误记成检出。


`coverage-final-64`完整Core为3178 PASS/1 FAIL/436条件skip、根EXIT1：唯一失败是运行中加入的旧生成器历史反例仍命中开始时已构建/缓存的parse reader，源码位置已是safeParse；单独最新源码七测试PASS不能覆盖本次根失败。全部其余Core场景含原三候选反馈隔离均通过。停止在全量门期间修改行为；先完成fresh build与尚未解决的性能分母，最后再完整覆盖率退出，不拼接此失败根为PASS。


### 便携归档内存分配根修

fresh build后的原`test:performance:p2-portable`仍EXIT1：peak RSS540262400超过536870912，日志`portable-final-64`。锁定语料仍为1000 Source/64KiB、一次完整writer/独立reader往返、3 warmup/30 preview-cancel；prewire的原30次scrypt及1GiB/8GiB流式门通过。临时分段内存与V8分配采样定位到重复preview的SCJ1排序/中间数组字符串及ASCII别名排序Buffer分配；没有将诊断PASS冒充普通入口，也没有调GC、降低密码学参数或放宽512MiB。

原SCJ1序列化删除map/join中间数组，保留原Unicode/数字/深度/循环校验；原别名排序直接比较其base64url ASCII，不为每个比较创建Buffer。采样分配由1971391144降至1681018208字节，首轮普通门仍546095104、EXIT1（`portable-owner-fix-64`）。进一步在原portable-owner-records将两个重复的固定7字段envelope序列化收为唯一固定SCJ1顺序函数，任意正文和每个动态字段仍经原SCJ1校验；删除重复外层排序，不建缓存/第二格式writer。四个关联文件19测试通过，包含独立SAPPA01向量双向字节一致及错误口令、变异、乱序、拼接、截断与尾随数据拒绝。

最终原便携性能入口EXIT0（`/tmp/sapilume-p6-07-portable-envelope-final-64.log`）：peak RSS528482304，archive往返1070.585917ms，cut preparation p95 50.757250ms，drain p95 0.003375ms；全部原阈值保持。临时性能脚本/采样instrumentation已恢复，原脚本git diff零。性能根入口及最终全量覆盖率尚待完成；不将该叶PASS写作根PASS。


固定envelope复核补齐外层深度反例：body单独序列化会把总深度少计一层，先以254/255层的边界反例取得FAIL，再让body连同其一层envelope由原SCJ1序列化；所有动态字段仍用原函数，深度上限不扩大。最终相关四文件20 PASS，且逐条将owner记录字节与原完整canonicalJsonScj1 envelope比较。日志`portable-envelope-depth-before-64`、`portable-envelope-final-focused-64`。同时间仍在执行的便携功能门读到修复前版本，276 PASS/1 FAIL/40条件skip，唯一失败正是该新深度反例，原失败记录保留；最终代码现在冻结，完整便携功能门fresh build复验后才进入全性能/全覆盖率。

最终便携功能原入口 `portable-functional-recheck-64` EXIT0：34文件277 PASS/40条件skip，八个原adverse全部KILLED且恢复。并行类型检查碰到构建正在重建dist，源码质量检出固定envelope一行275字符超过160；整理该行后停止并行构建与类型检查。顺序原入口 `types-recheck-65`、`quality-recheck-65`、锁定运行时 `static-recheck-65` 全部EXIT0，`git diff --check`通过。随后冻结生产代码和测试，启动完整原性能入口 `performance-final-65`；本段不预先签该运行结果。

`performance-final-65` 最终EXIT1：此前的备份、Source（冷/热导入、300k引用/投影、级联）、Context、projection、Hive及增量、全部七项Web、P2认知/检索/质量/证据/Agent、P3七项、P4两项、P5完整Core/Web、P6 Core/Web均通过；末段portable RSS为573276160，超过536870912。失败根保持FAIL，后面的平台子门未被该次根执行。

分配采样中的SCJ1排序仍占显著成本，现役序列化器对已按SCJ1顺序构造的ASCII键直接遍历；未排序ASCII与非ASCII仍按原规则排序，删除已排序对象的冗余sort。四文件20项关联测试通过，原`test:performance:p2-portable`入口 `scj1-order-performance-65` EXIT0，peak530628608，preparation p95 49.855958ms。为核验前次波动，预先固定三次独立进程原便携性能脚本，`portable-stability-65-1/2/3`全部EXIT0，peak488292352/521863168/472956928；阈值、语料、密码学参数与GC均未改。该三次为稳定性补证，不拼接为根PASS。生产代码和测试再次冻结，顺序启动完整coverage、types、quality、static和原完整performance复验。

最终整仓 `coverage-final-65` 原入口EXIT0：十包共4063 PASS/486条件skip；Core460文件3180 PASS/436条件skip，Control Center101文件600 PASS；33个关键可执行owner覆盖门通过。运行期间生产代码和测试保持不变，旧生成器历史与新SCJ1分支均纳入同一完整退出。后续 `types-final-65`、`quality-final-65`、锁定运行时 `static-final-65` 均EXIT0。原完整性能已以 `performance-final-recheck-65` 开始，尚未结算。

## P6-07 本地工程闭合（2026-10-03）

最终原始完整 `test:performance` 入口 `performance-final-recheck-65` EXIT0。它从备份大语料开始，顺序覆盖全部P1—P6 Core/Web及P2平台可靠性性能子门，不拼接前次失败根。便携归档peak RSS529547264 bytes、准备p95 49.629125ms、完整往返1069.954875ms，均通过未修改的原阈值。此后只整理事实和当前投影，生产源码与测试保持该通过版本。

输入产品parent `181e442ff5f5c95e4b9424fe1454187ba7528133`，最终蓝图输入 `2b131a6b37258def7edf5ebc1ae3cf7ab96a8c71`。P6-00—07本地工程现已完成，活动migration0001—0059、Connector16。以下最新完整退出替代前文对应进行中状态，前次失败和修复过程保留。

| 最终入口 | 结果 | 日志SHA-256 |
|---|---|---|
| `P test:coverage` | 十包4063 PASS/486条件skip；33关键owner覆盖门PASS | `a6d112bba543f98d80d6406567156ea2a6f1f30faf57c6db97a9476e050aa1d8` |
| `P test:performance` | 完整原根EXIT0，所有原Core/Web/平台可靠性性能子门通过 | `5e08f1d8c1a2de81becacb159b7515ce3c8b13103e61fdf165bc17a8c86f4a11` |
| `P typecheck` | 十包及E2E严格类型EXIT0 | `38b6faa9805763fed9fb49d1a918fafeca21b07999feb38cf1823c8fb0259c9d` |
| `P check:source-quality` | format/lint/源码质量原阈值EXIT0 | `8ae17476b3e47e9a9844117f1b11d33c0ba690447a8d0821ff945803b2a581a0` |
| 锁定运行时全局静态检查 | 现役源码/Schema/import graph EXIT0 | `46323a49adcd6615748246fbfe1164b4c19f5e8767fb4274aff6ee58fc691bbc` |

完整根test、E2E、五个P2功能门和589项变异门的独立通过回执见前文最终工程门表；其后受影响的便携功能/八变异、SQLite/Context静态合同、M05/M06/M08/M09/M10均按上文复验，最终完整coverage覆盖全部最新workspace测试。没有复用旧失败根或以条件skip冒充实际平台。后续精确Mac入口再次执行完整127项浏览器分母及其余八单元。

删除清单D01—D18与T01—T12/V01—V20映射见本记录各片及07交付映射；新增的案例生成器V2替代旧生产V1，旧版本仅作历史拒绝反例；Windows重复SQLite设置、重复便携envelope序列化及多余排序已在原owner删除。临时采样/诊断脚本不进入源码，差异检查通过。

本地工程闭合不改变独立证据状态：Mac精确平台待执行；Windows x64按用户2026-10-03最新要求暂缓；12活跃容量UNVERIFIED；真实模型L1/L2/L3、20%实际效率收益与14自然日/100任务持续使用EVIDENCE_UNAVAILABLE。当前声明的性能语料只有首域一个实际合格活跃能力。未执行push、用户环境cutover、release或实际reset。

## P6-07 精确 Mac ARM64 平台闭合（2026-10-03）

产品行为候选 `461f9f361544f6c11ebc26ca58ad9cbc2910b206` / tree `1720a2b50a3349b982742734ac620c42dd312cf0`，蓝图冻结输入 `a3f3c8b6eaee8ef9ed13cd4e0e711d52832e04dd`。macOS15.7.4 build24G517、ARM64，锁定Node24.19.0/pnpm10.30.3。原 `P test:macos-real plan` 后按用户本轮全部必要本机权限执行 `P test:macos-real execute --plan-digest ...`，同次原runner EXIT0，9/9 cell PASS；没有拼接旧平台候选。

计划digest `sha256:9f63129f2efb2297bb0e3495cbe8c9ff8d0e6bf2400d10236b98b15a88837c0f`；计划JSON SHA-256 `fc75833b7fa2d96108484fe96b7c92bff8f034b13cc5374b0e85179e46518a44`，完整执行日志SHA-256 `66d8b9bf66f05ce2fce034a7a3dc29493108b0784ae14226acb2c54b90f777ee`。原始计划、日志、清理结果保存在蓝图 `04-P6执行证据/P6-07/`，产品事实仍由本记录持有。

| 平台单元 | 实际结果 |
|---|---|
| shared-preflight | PASS；5测试通过 |
| core-lifecycle-search-safety | PASS；123通过/6条件skip，含真实Keychain/launchd及P6运行器、Action/恢复边界 |
| control-center-render-a11y | PASS；完整127项，118通过/9 Windows条件skip；含P6流程、a11y、真实Chrome缩放 |
| Claude Code 2.1.231 | PASS；42通过/12条件skip |
| Codex 0.147.0 | PASS；85通过/87条件skip，含现役P6能力交换 |
| OpenClaw 2026.9.4 | PASS；166通过 |
| Hermes 0.20.0 | PASS；28通过/32条件skip |
| OpenCode 1.18.18 | PASS；34通过 |
| Cline 3.0.61 | PASS；43通过 |

专用临时root `/var/folders/8x/yx74ydg91v7dkxdc0hv7g59h0000gn/T/sapilume-macos-real-p6-07-af886b5dd9e0` 及其中 `isolated-test.keychain-db` 均已不存在；`launchctl print gui/501/com.sapilume.core.test.p6-07-af886b5dd9e0` EXIT113且明确service不存在。原六Agent隔离安装供复验保留，未将其视为用户profile。当前用户产品主树仍为`64fb3b0d6e31c73ded94cb271b5f1c5abe114d19`，本次没有主树迁移或cutover。

此后提交仅严格追加本段平台事实，行为候选与受测树仍为上述C8；蓝图current_product_head继续绑定C8。P6-07可在本机完成的工程和精确Mac验证已闭合；Windows按用户要求暂缓。真实模型收益、12活跃容量、20%效率目标及14自然日/100任务实证仍按各自状态未验证，不声明整体实证完成。

## P6 Windows x64 首轮失败与修复候选（2026-10-04）

用户已重新授权 Windows 全部必要验证与定点修复。输入产品 parent `73783ff7c07a59c123795b040a8c3037df05d02a`，蓝图输入 `5a5dff9f4dcd0fec8b79cba98ca6565da0d26d6c`；Windows 10 Pro 10.0.19045 x64 物理机，Node24.19.0/pnpm10.30.3。完整阅读 P1—P6、架构与 Web 设计/施工后，原 Windows 1 shared＋7 suites 的 R1 为 2 PASS、4 RED、2 安装前提 BLOCKED；八单元清理通过且 activeProcessCount=0。R1 原始失败保留，不拼接为新候选通过。

本批在现役 owner 修复：Windows QuickJS 平台准入及原生进程工作集观测；Windows 浏览器命令纳入四个 P6 spec；schema53 之前回滚备份不查询尚未存在的 Action 表；迁移测试追到0059；并发 DNS 测试不假设请求到达次序。Cline 原生测试的网络隔离设施从死端口替换为立即拒绝 HTTP/CONNECT 的本地代理，生产探测和原期限不变。QuickJS child 由原构建脚本统一打包，development generation 复用该入口；SourceEvidence 提供原有 SourceRecord 检查的窄读取，11处只需元数据的消费者不再加载详情正文；DataUseGrant 解码复用仍逐次查询 SQLite 并比较完整行，同次评价依赖检查只读一次模型列表。

清理审核确认旧 Mac-only 条件、重复 child 打包调用、11处过量详情读取和旧 JSON 缓存键在原位置替换，无第二执行/权限/Source owner，无删除整文件。保留所有运行时限额、固定学习分支、权限与删除代际检查、Mac 实现和历史回执。所有相关测试随接口更新，未增 skip 或放宽阈值。P6 standing 的原“候选只能等于最后切片”假设由同 owner 的有序 repair_candidates 校验替换：历史切片回执不改，逐候选核对直接非合并父提交、tree、蓝图祖先及执行记录摘要；间隔提交只允许既有严格文档后继规则，不据此宣布完整测试通过。

局部证据（日志根为本机任务 `C:/Users/41480/Documents/Codex/2026-10-03/zh/work`）：

| 范围 | 结果 / 日志 |
|---|---|
| 真实 QuickJS/IPC/RSS/打包 | 4文件45 PASS；`w01-runtime-scoped.log` |
| 受影响上层 P6 | 14文件79 PASS；`w01-upper-scoped.log` |
| Source 窄读取及关联 Action/学习 | 9文件86 PASS；`source-record-scoped.log` |
| 权限解码、模型路由及 Context | 5文件40 PASS；`w09-cache-scoped.log` |
| 同负载模型路由＋完整L3 | 2文件5用例PASS，L3主用例555665ms<600000ms，模型路由原2000ms通过；`w09-w11-cache-coverage.log`。命令exit1仅因局部文件不满足全局coverage阈值，不记全局coverage PASS |
| 四个P6浏览器spec | 7 PASS；`p6-browser-scoped.log` |
| Cline固定原生安装及交付 | 1 PASS；`w05-cline-fixed.log` |
| Claude固定原生安装及交付 | 1 PASS；`w04-claude-native-scoped.log` |
| 旧0036→0042回滚与当前备份 | 分别1 PASS、19 PASS；`w06-packaged-scoped.log`、`w06-current-backup-scoped.log` |
| 迁移/DNS | 2文件16 PASS；`w06-w07-w10-scoped.log` |
| 构建合同及移位启动 | 6 PASS；`w11-build-contract-scoped.log` |
| P6修复追溯及P2/P5兼容合同 | 44 PASS；`w12-standing-scoped.log` |

冻结前的真实standing入口另外发现Windows路径选择测试夹具仍把当前P6矩阵填入P5。仅在原测试更新合成P5历史和当前P6记录，继续读取真实Git父链/tree/记录摘要，保留现行裁决、移除历史仍通过、伪造历史不能代替现行及缺现行即失败的全部反例；旧currentP5夹具名字原位替换。该文件5/5 PASS，原standing入口49/49且实际候选绑定PASS（`w13-candidate-standing.log`）；随后将测试和本段事实纳入同一本地修复候选，再同步最终绑定。

官方 Chrome154.0.8037.98 已按用户授权安装到当前用户，签名与真实 channel 启动通过；隔离 profile 仅映射 Application 程序目录，不映射 User Data。Claude 下载前提经原安装入口通过，未复制诊断产物绕过安装合同。

当前仅为修复候选，完整 Windows 平台及 `check:p2-06-local --blueprint-root <absolute-path>` 尚须在本提交冻结后重跑。旧 Mac PASS 仍仅绑定 C8，未代签本修复。真实模型收益、12活跃容量、持续使用、远程CI及发布继续按独立事实记录；本批未 push、cutover、release 或 reset 当前用户数据。

### 2026-10-04 Windows R2 结果及后续修复候选

固定产品 `0e5a0e9f4e72d90e669ea4fb58e3a54cdf7a752a`、蓝图输入 `7e3a920678f915362e74d8d7edddc7e196b933b7` 的 R2 已完整结束：Windows 平台 8 单元为 3 PASS、5 RED；本地完整门 17 阶段为 11 PASS、6 RED。失败结果保留，以下局部证据不替代新的完整轮次。

本批在原 owner 完成下列修复：

- 手动驱动 maintenance 的 HTTP 测试先停止自动 runner，消除中间 QUEUED 状态与后台领取之间的竞争；原断言保留。
- QuickJS、Windows Office 原构建入口输出并交付关联 source map，构建回执绑定 map 字节，修复生成依赖代码被算作第一方未覆盖代码的问题。共享 QuickJS 构建输出也增加 source map；没有修改 Mac 平台实现，也未代签 Mac 验证。
- 本地 Windows 根 test、coverage、E2E 使用覆盖构建和完整串行工作量的聚合 watchdog；分别为 95、80、135 分钟。单用例期限、性能阈值、并发数及测试分母不变。
- 原 Codex HTTP 测试夹具补齐入口 stdin/stdout、交付回执及失败路径；原真实子进程用例保留。Context 故障夹具从全部 retrieval terms 识别故障模式，覆盖工作目录词排在首位的实际输入。
- 便携恢复复用同一次确认中新生成的 staging 校验回执及 schema 版本；崩溃恢复仍完整校验，最终激活前的数据库字节证明保留。清单排序对固定缓冲内的组直接输出已验证、排序的条目；大组仍使用原有界外部归并。默认 64 MiB、64 runs 上限不变，测试用较小且不能扩大生产上限的预算覆盖真实溢出及清理失败。
- Windows 变异测试模板同步现役 `maxResponseBytes` 参数。任务外部 Windows 启动脚本改为真正删除环境变量；下一轮要求显式产品/蓝图 SHA、新隔离目录及已完成的局部审核，拒绝提前运行。

删除审核逐处核对调用、替换范围与反例：本批未删除整文件；旧重复调用、旧排序文件假设及首项词假设原位替换，无并行兼容路径。测试保留恢复后篡改、最终激活校验、排序提前退出、源文件最终校验失败与外部归并清理失败。磁盘清理另外核对了 15 个过期工具对象的绝对路径、进程与证据哈希，保留 R2 原始日志和回执。

局部结果与任务工作目录日志：

| 范围 | 结果 / 日志 |
|---|---|
| 手动调度 HTTP 场景 | 7 PASS；`r2-repair-judgment-routes.log` |
| source map、回执及实际 worker | 构建回执 5 PASS、移位交付 3 PASS、相关 worker 通过；`r2-repair-map-receipt.log`、`r2-repair-map-package-tests.log`、`r2-repair-map-workers.log`。实际 V8 remap 已验证，完整 Core coverage 仍待新轮次 |
| 聚合 watchdog | 10 PASS，平台静态合同及 lint 通过；`r2-repair-local-deadlines.log` |
| Codex 入口 | 77 PASS、4 既有条件 skip；coverage statements 83.43%、branches 67.07%、functions 94.2%、lines 84.47%，类型及 lint 通过 |
| SSD 大备份 | 原 20×2 GiB 加 1×8 GiB 门通过，724 秒；`r2-repair-backup-large.log`。新工具安装后仍须再次核对可用空间 |
| Context 故障与性能 | 10 PASS及原 1750ms 性能门通过；`r2-repair-context-worker.log` |
| 便携恢复与排序 | 恢复/激活 22 PASS；清单/语义 27 PASS；补齐两种首次返回清理后清单 15 PASS，后者不与前者重复累计；类型、owner lint 通过 |
| 便携性能 | 原 20 样本恢复门通过，92.90 秒；归档原入口通过，RSS 430592000 bytes、往返 1389.9077ms、准备 p95 78.666ms；`r2-repair-restore-performance.log`、`r2-repair-portable-performance.log` |
| 变异门 | 303 项平台变异及 3、7 项行为变异检出，原目标恢复；`r2-repair-platform-mutations.log` |

R2 的 Hive 最大 bind 2031.4555ms 超过原 2000ms、认知组织首用例超过原 5000ms，均未在后续局部诊断复现。原 Hive 用例保留 20 次冷启动、星形语料和视口断言，在外部 CPU 采样下 1/1 PASS、274.66 秒（`r2-diagnose-hive-series.log`）；其 21 次进程启动仅保留 20 份 CPU 采样，因 Windows PID 复用覆盖一份，不将采样文件集合冒充完整回执。认知组织原文件 11 PASS，随后与 relations 同时运行 17 PASS；夹具迁移约 1.44–1.51 秒，未确认业务操作根因。没有为这两项提高期限、移出首样本、缓存测试结果或加入无证据的生产改动；本次只记录未复现，最终候选原完整门仍必须独立通过。

本候选仍为完整验证待执行状态。正式结果必须来自冻结后的同一产品 SHA、蓝图输入和完整分母；不拼接旧 R2 或局部 PASS。本地当前首领域工程验证不代替 12 活跃领域容量、真实模型收益与持续使用；远程 CI、Mac、真实用户内容、push、cutover、release、reset 未在本批执行。

### 2026-10-04 Windows R3 结果与 schema 60 修复候选

固定产品 `d3e17f30d7c1cc9b03af64efe9898230c157db22`、蓝图 `8dfaaf7c350d2745d7ed5e09a4c95c2787620123` 的完整 R3 已结束：平台 8 单元为 6 PASS、2 RED，本地 17 阶段为 15 PASS、2 RED。平台八单元及本地 103 个受管进程阶段清理全部通过，剩余进程为零。原失败保持，不将本节局部结果拼接成完整通过。

本批只处理已收齐的 R3 根因和直接受影响的 schema 消费者：

- `0060_p6_capability_lineage_lookup.sql` 在迁移事务内替换原 `ev_capability_case_seen_group`。新案例 lineage 为空时跳过不可能命中的历史 lineage 扫描；同 dataset/group 的拒绝谓词始终执行，非空 lineage 的原比较不变。旧 0001—0059 字节不改，表及分类仍为 213 个 table/view、306 个所属 index/trigger。
- 当前 schema 断言、恢复 staging/空目标接受边界、导出预览及分类登记同步到 60；历史迁移测试与合成协议的历史版本保留。迁移失败回滚旧 trigger/账本、现有案例不变、重复执行及旧 build 拒绝均已验证，144 组 split/dataset/group/lineage 组合保持原判定。
- core-lifecycle 的九条串行命令在 R3 最终 diagnostics 变异期间触及 45 分钟聚合期限；该套件总预算改为 60 分钟，其他 Agent 仍 45 分钟。原进程 owner、回执、工作流与预算校验同步，job 总预算 160 分钟包含有界下载和清理余量；各业务测试和性能阈值不变。
- 备份路由、Context、全局检索用例重复重放全部迁移占据主要耗时。将现有 portable restore 的空 schema 夹具原位提取为唯一共享测试 owner，原实现删除。每个调用仍使用独立磁盘数据库、真实 driver、逐次迁移账本校验及各自数据与清理；不缓存业务结果。业务断言、5 秒用例时限及 Context 注入的 10ms 协作期限不变。
- 当前 standing 从后续修复记录的 `migration_version` 推导 schema 60；历史 `migration_after_slice`、切片回执、Mac 证据及旧修复记录不重写。缺失新版本时仍使用历史版本，非法值、回退及实际迁移不匹配均拒绝。

局部结果（任务日志根 `C:/Users/41480/Documents/Codex/2026-10-03/zh/work`）：

| 范围 | 结果 / 日志 |
|---|---|
| lineage 与迁移 | 38 文件 108 PASS；`r3-lineage-schema-scoped.log` |
| 恢复分类 | 8 PASS，213/306 实际分类通过 |
| 当前恢复消费者 | 4 文件 65 PASS；`r3-lineage-portable-scoped.log`。此前 54 PASS/1 RED 暴露旧 schema59 常量，修复后此轮通过 |
| 生命周期预算及真实进程清理 | 25 PASS；`r3-lifecycle-budget-scoped.log`；工作流 owner 通过且 mutation197 被检出 |
| 共享夹具、备份恢复及架构边界 | 4 文件 61 PASS；`r3-fixture-scoped.log` |
| Context 与检索 | 2 文件 44 PASS；`r3-fixture-context-discovery.log` |
| 六个原失败用例的覆盖率诊断 | 6 PASS；`r3-fixture-coverage-profile-corrected.log`。保持原 5 秒与 2 workers，不作为完整 coverage 结果 |
| 类型与局部 lint | Core 类型、测试类型及相关 owner 的 Biome 检查通过 |

插入 4265 个 capability case 的诊断耗时由 1868ms 降至 113ms；原 111 协议/3330 消费身份清理用例覆盖率诊断约 3.0 秒。空 schema 夹具首次完整迁移约 1.4 秒，后续独立数据库的账本校验约 8ms。均为局部诊断；完整分母必须在最终候选上重跑。分类登记 SHA-256 为 `781cfcc63aefb9c18e6cd59648250e34572006fe5c9388012834181c9b8053fe`。

清理审计确认只移除已被共享夹具接管的旧函数/缓存块及三处旧初始化调用与 imports；未删除生产文件或历史迁移。失败诊断命令意外生成的未跟踪 `apps/core/C/coverage-summary.json` 仅 333 字节、全零计数，经路径/唯一文件/无链接/未跟踪及哈希复制核验后清除；原始文件保留在任务 work，生产数据未触及。

当前为新修复候选准备阶段，完整 Windows 平台和本地门禁仍未通过；此前 R3 的 E2E127/127 与性能16/16只证明原候选。本批无远程 CI、Mac 重验、真实用户内容、付费模型、push、cutover、release 或 reset。

冻结前 standing 关联合同 49/49 PASS（r4-standing-contracts-corrected.log）；初次48 PASS/1 RED由当前支持裁决路径测试的合成schema仍固定59导致，已改为读取当前分类版本，仅测试夹具变化，四种路径选择反例保留。历史实际切片矩阵保持59，由修复记录声明60。

### 2026-10-05 Windows R4 结果与后续修复候选

固定产品 `41e9ae511d5fb07a0cd2dddf1d0ec4c62ed6f4cc`、蓝图 `8f2621b56228d0f17baf996d9ff455d554994725` 的完整 R4 已结束：Windows 平台 8 单元为 3 PASS、5 RED，本地完整门 17 阶段为 11 PASS、6 RED、0 BLOCKED。受管进程清理均通过，清理后剩余进程为零。以下是后续工作树的关联验证，不能拼接为原候选或新候选的完整通过。

本批修复范围：

- 两个当前 schema 消费测试从 59 同步为 60，保留历史迁移测试的版本断言。
- DataLifecycle、便携恢复空目标及 Evolution 重试测试复用现有空 schema 夹具。每个用例仍有独立磁盘数据库、迁移账本检查和清理；业务断言及原用例期限不变。Evolution 的空库准备放入 beforeEach，真实 Core 启动和 CG 行为仍在测试主体执行。
- 自主运行设置页面夹具等待现有页面区域完成加载，消除 bootstrap 尚未完成时继续操作的竞争。延迟真实 bootstrap 响应的反例已验证；未改变认证、CSRF 或生产 UI 行为。
- Run 删除仍按原 run、created_at_ms、link_id 顺序选择最多 500 条，只将删除定位从文本主键改为 SQLite rowid。逆序插入的测试确认删除成员按原时间顺序选择。Windows writer 使用固定 128 MiB 页缓存，保留 8 KiB 页、FULL 持久性及原检查点 owner；其他平台共享初始化器不变。4 KiB 页候选因 Hive 冷启动 P95 超标已完整撤回，限制 WAL 保留大小的诊断也未进入产品代码。
- HTTP 编译产物用例及六个 Windows 原生 Agent 夹具在模块初始化阶段导入同一个编译后的 Core，清除测试主体内约 8.7 秒的首次模块导入开销。真实 Core 启动、授权、原生进程及 handoff 仍按原断言和时限执行。未添加预热调用、vendor 补丁或放宽时限。

清理审查：本批未删除整文件；旧 SQL 定位、重复夹具初始化及被替换 imports 原位移除。DataLifecycle 的历史 v7 迁移仍由原迁移 owner 执行。Evolution 九个用例各调用一次独立夹具。生产改动只有 Run 删除及 Windows SQLite 初始化，未新增第二状态 owner、并行兼容路径或历史 SQL 修改。

局部证据（任务工作目录 outputs）：

| 范围 | 结果 |
|---|---|
| 当前 schema 投影 | 2 文件 3 PASS |
| DataLifecycle 夹具 | 2 文件 18 PASS；原文件 16 项诊断通过 |
| 空恢复目标及共享夹具 | 3 文件 16 PASS；13 项覆盖率诊断通过 |
| Evolution 重试 | 2 文件 11 PASS；9 项覆盖率诊断通过 |
| bootstrap 竞争 | 延迟响应反例及原 2 个 E2E 用例通过 |
| Run HTTP 与 capability exchange | 2 文件 31 PASS |
| Windows SQLite 完整性、备份及检查点 | 6 文件 71 PASS |
| 原 Run 性能 / Hive 性能 | 7 PASS / 2 PASS，原时间及 RSS 门槛不变 |
| 六 Agent 原生夹具 | 6 文件 7 PASS |
| OpenClaw 新配置与缓存目录、原 shim、V8 采集 | 1 PASS；配置校验 2441.7ms，测试主体 88697ms，原 15 秒 / 120 秒时限保留 |
| 测试类型与定点质量 | Core tsconfig.test.json 通过；格式检查 12 文件通过，lint 按现役仓库配置检查的 4 文件通过，git diff --check 通过 |
| 128 MiB 缓存下的大备份 | 20×2 GiB 与 8 GiB 原始回归通过，695.49 秒；2 GiB 备份/恢复 P95 为 15972.9/9886.6ms，最大 RSS 增量 230842368 bytes；8 GiB 备份/恢复为 58651.1/54502.7ms。原时间、256 MiB RSS 增量及进度门槛不变 |

OpenClaw 在 R4 的首次 CLI 15 秒超时根因仍未确认；上述新配置、新缓存及原覆盖率采集条件下未复现，不将其描述为已证明的 CLI 源码修复。完整新候选轮次仍需独立验证。R4 大备份曾受磁盘空间不足阻断，原容量保护未修改；下一轮仍须检查容量。

完整 Windows 平台与本地门禁尚未在本修复候选执行。历史 R4 失败、schema 切片矩阵和 Mac 回执保持原样。本批未执行远程 CI、Mac 重验、真实用户内容、付费模型、push、cutover、release 或 reset。

### 2026-10-05 Windows R5 结果与后续修复候选

固定产品 `0dcd33823b27e2ac62780e4ba2a1977663e08290`、蓝图 `ecb8e57b73858c987952d258b85c32fd39558f99` 的完整 R5 已结束：Windows 平台 8 单元为 7 PASS、1 RED，本地 17 阶段为 14 PASS、3 RED、0 BLOCKED。全部受管进程清理通过。原 E2E 127 项通过；性能 16 个子门为 14 PASS、2 RED。invariants 在两个失效 mutation 定位处失败，后续子命令未执行；新轮次仍须完整覆盖。

本批处理六项发现，范围为八个代码/测试文件：

- Codex rollout 身份读取改用现有 BigIntStats/statBigInt，比较精确 dev/ino/size/mtimeNs；仅对外时间投影转为 number。原大小、条目及截止时间保留。目录替换与数值 inode 碰撞反例在旧实现失败；修复后关联 3 文件 32 项、owner 覆盖率 13 项及测试类型通过。
- capability 学习夹具移除固定三次 claim，按现役计算重试上限推进同一个 execution，只有 SUCCEEDED 才返回，其他终态明确失败。生产重试次数不变。一次失败后真实计算成功及两次失败反例通过；13 个关联文件 77 项通过。
- 维护调度在恰好耗尽 quantum 后也执行原有事件循环让出，防止下一个 owner 的恢复/领取事务抢在已排队回调之前。原实现的顺序反例失败；修复后关联 3 文件 31 项通过。未改变批量、并发、事务或权限。
- Context 性能夹具写连接改接现役数据库平台选择器；Windows 启动检查点发布，关闭前排空。同一个生产只读子进程、5000 条语料、3 次预热、30 次采样、并发 8、时间/RSS/原子性断言全部保留。原完整性能用例及十项 Context 合同检查通过，其他平台启动行为不变。
- OpenClaw 和 Claude 的两个 mutation 搜索字符串按当前唯一生产语句更新；各自未变异基线通过，两个变异被杀死，sandbox 目标恢复。未修改这两个生产 owner。

维护调度修复后的原 Quality/Hive 性能为 3 文件 5 项通过（348.66 秒），包含 200k Hive 冷启动与增量；Context 原性能用例通过（20.78 秒）。Core 构建、测试类型、定点格式/lint、diff 检查通过。Hive 批次从 2000 缩至 1000 的实验因冷启动 P95 6201.8927ms 超过 6000ms 已完整撤回；保留原 2000。临时 SQL、Context 和调度测量均已清除，未删整文件，无新 wrapper 或第二 owner。

历史失败没有保存精确 inode、计算失败回执或延迟尖峰调用栈，因此不宣称已直接归因每一次历史事件。当前是可复现缺陷修复及测试生产接线校正后的关联通过；不能代替新候选完整验收。下一轮须在同一冻结候选执行平台 1+7 单元与本地 17 阶段，保留原失败记录。未运行远程 CI、Mac 验证、真实用户内容、付费模型、push、cutover、release 或 reset。

### 2026-10-05 Windows R6 结果与后续修复候选

固定产品 `74e31595a16de1e443782ba778dd9077fc8d62cf`、蓝图 `71e2218f6d81d0940e4a7ab660726e0fc321e41d` 的完整 R6 已结束：Windows 平台 8 单元为 7 PASS、1 RED，本地 17 阶段为 14 PASS、3 RED、0 BLOCKED；受管进程清理通过，残留为零。E2E 127/127 和性能 16/16 属于该历史候选；invariants 在 adverse 测试失败后的子命令尚未执行，后续完整轮次仍须覆盖。

本批限定为三个测试及配置文件，未修改生产实现：

- 为现役 `officeWorkerLaunch` 增加两个可执行单元测试，覆盖入口推导、精确读写目录、别名真实路径、堆上限、环境和禁止的额外权限。Windows 既有 pool 测试使用另一平台 launcher，因而没有执行该生成器；本批未改覆盖率排除、owner 分类或门槛。sandbox 与实际 Office pool 47/47、架构边界 6/6 通过，目标文件行覆盖率由 0% 变为 35.84%；局部覆盖率不是聚合 coverage PASS。
- Context 选择测试的写连接改接现役平台选择器，与真实编译只读子进程一致；Windows 开启检查点发布，关闭前排空。排空、关闭数据库、删除夹具分别收集失败，确保前一步失败不阻止后续清理。原 1500ms 请求期限、真实 WAL 数据与全部断言保留；最终 19/19 通过。
- Windows Core 测试调度将完整 Claude native history 文件置于后续独立 Vitest project group，普通组仍为 2 workers；macOS 原配置分母不变。实际文件清单修复前后均为 491，无遗漏、无重复；覆盖率仍在同一运行中聚合，逐用例截止、重试次数、语料规模和原 20000 文件断言不变。

用户明确批准了一次完整 Core 覆盖率诊断例外。该诊断 3634 PASS、1 RED、70 SKIP，耗时 1832.82 秒，未触及聚合超时，清理通过。四项原超时本轮通过，但能力学习过期预览回收出现新的 5 秒超时；不能用前者覆盖原失败。

原因验证使用两个相关文件和临时外部时间记录。旧调度下，20000 文件夹具与能力学习初始化实际重叠时，原删除训练来源用例、新增过期预览用例均重现 5 秒超时；模型路由也重现原 2000ms 评估断言失败。分阶段记录显示数据库迁移约 4533ms，启动监听约 5314ms；Windows 性能计数器观测到 Defender 约占 9—11 个逻辑核。Office 在受控重叠下明显变慢但仍通过，Context 原超时未直接复现；不声称每个历史尖峰均已获得唯一直接归因。

修复后两文件 26/26、五个关联文件 58/58 通过，时间记录确认 Claude 阶段与普通组没有重叠。五文件首次关联运行同时启动了类型检查，模型路由仍失败；该受额外负载影响的记录保留。停止并行编译后的独立关联运行 58/58 通过。两次子集覆盖率命令均因保持原聚合阈值而退出 1，仅用作关联测试与调度证据，不记为完整覆盖率通过。现有脚本合同 4/4、Core 测试类型、三文件定点 Biome 及 diff 检查通过。

清理审查：旧 Context writer import 和清理调用原位替换，根测试 include 按平台分支保留一次；无整文件删除、兼容双轨或新业务 owner。所有临时用例协调、计时语句及编译产物插桩已按备份字节恢复。原失败、受额外负载影响的验证及未直接复现的限制均保存于任务 `outputs/windows-r6-*.json` 和 `work/r6-*.log`。

这些结果只支持新候选完整验证准入，不是完整 Windows 通过。下一轮仍须在同一冻结候选执行平台 1+7 单元与本地 17 阶段，运行期间不并行编译、诊断或其他测试。未执行远程 CI、Mac 重验、真实用户内容、付费模型、push、cutover、release 或 reset。

## 2026-10-06 Windows R7 结果与后续限定修复

R7 固定产品 `518924ff5b5fc54812c3646cf21cbd0047a0f901`、蓝图 `942dcf3ac955d4dc2b73961f6b034e47daa9491a`，平台 8/8 PASS，本地 17 阶段为 14 PASS、3 RED、0 BLOCKED。覆盖率阶段有 guidance 整例 5000ms、model-route 结算 2000ms 两项超时；Run 性能叶发生检查点恢复失败；全局不变量父命令在 90 分钟后终止，只有前 144 项变异完成并恢复。其他结果和全部受管清理回执保留，不能将未执行的后续分母记为通过。

本批限定修复如下：

- Run 性能夹具在每个完整 Run 单元准备完后让出事件循环。局部插桩复现同类故障：首个异步检查点完成通知受连续准备工作阻塞，17284ms 后超时；第二次 PASSIVE 检查点未完整追上写入，耗尽原两次预算。原 R7 未打印内部原因，不能将局部复现冒充当时的完整堆栈。两处准备循环原位修复；1000 Runs、3000 exposures、60000 revision refs、5000 feedback refs、测量次数及全部性能预算保留。无插桩最终 7/7、性能测试类型和定点质量通过。
- Guidance 整例包含新库启动、12 组认知与纠正、提案、两臂预览、shadow、续期及删除，默认 5 秒整例看门狗与串行流程不匹配。将该整例明确为 20 秒，与既有 model-route 整例一致；内部 2000ms 操作期限和模型预算保留。关联检查另发现一个 RunFeedback 完整流程需要约 11.9 秒，亦限定为 20 秒。后续普通用例恢复默认时限后，同范围 45/45 通过；未设置全局测试超时或缩减用例。
- Guidance/CG 模型发送前原先在事务外调用 `authorized()`，随后同步进入 `reserveModelAttempt` 并在事务内重复同一个校验。删除事务外重复调用，保留预留事务内与发送前的两道现役校验、完整 Source/Revision 损坏检测、预算和 claim 校验。依赖拒绝继续由仓库的 `EVOLUTION_ATTEMPT_PERMISSION_STALE` 阻止预留与发送。补充拒绝授权时没有 attempt 行且预算仍为零的断言；关联 attempt 测试 20/20 通过。
- 全局不变量现在串行执行主门 777 项变异、483 组独立基线选择、30 次 Core 重建，随后还有 7 个 P6 门。父命令预算改为 35 分钟 adverse behavior、360 分钟主变异、7×15 分钟 P6 和 15 分钟静态检查/清理，共 515 分钟。它是总编排看门狗，不是产品延迟预算，也不保证实际运行时长。原子进程期限、性能断言及分母未变。现役合同与缩短时限变异同步更新；定点检查确认基线通过，15 分钟、旧 90 分钟及仅 Windows 应用的回归均被拒绝。

验证曾遗漏编译消费者：两项远程集成夹具加载 `dist/composition/root.js`，早期源码修改后的局部运行仍使用旧编译 owner，不能作为新实现证明。CPU 采样发现后已重新构建 Core，并核对编译后的重复校验已删除。新编译结果下，带计时的 model-route 结算为 1853.88ms，原 2000ms 断言通过；插桩按字节恢复后，两文件无插桩局部覆盖运行 2/2 通过，整例约 4933ms/4754ms。子集覆盖率仍因原全量阈值退出 1，不记为聚合覆盖率 PASS。Core 生产和测试类型、变更文件 Biome、diff 与进程清理通过。

清理审计：曾试验 SourceEvidence 单查询，但审核发现它绕过完整记录 schema 损坏检测，已拒绝并将该仓库文件和试验测试按 HEAD 字节恢复。没有整文件删除、缓存、第二 owner、授权旁路或覆盖率排除。保留全部失败和废弃试验证据于任务 outputs/work；产品中只保留上述必要改动及同文件导入排序。临时 CPU/阶段插桩均已恢复。共享 TypeScript/SQLite 修改、Node 让出行为与测试看门狗兼顾 Windows/macOS；本次仅在 Windows 执行，不代签 Mac。

上述仅为下一候选的关联验证准入。完整 Windows 目标仍未完成，须冻结新的产品与蓝图后从零执行平台 1+7 和本地 17 阶段，不能拼接 R7 或局部 PASS。未执行远程 CI、真实用户内容、付费模型、push、cutover、release 或 reset。

## 2026-10-06 Windows R8 结果与限定门禁修复

R8 固定产品 `a3f5afb7139cb985c702de9b3b1b488c8757c385`、蓝图 `7214f542e4bfc805139412082445033c1ca2fd47`。平台 8/8 PASS，本地 17 阶段为 14 PASS、3 RED、0 BLOCKED：覆盖率中的 model-route 结算超出 2000ms；Hive 冷启动 HTTP bind 最大 2050.3633ms 超出 Windows 2000ms；主 adverse mutation 的 777 项全部执行，776 KILLED、1 FAILED，全部目标恢复。主命令的 `&&` 因该失败没有执行后续 7 个 P6 门和静态不变量检查；在产品和蓝图仍为上述干净提交时完成这 8 项首次补充执行，8/8 PASS，全部进程清理 PASS、activeAfterCleanup=0。补充结果不改写原本地聚合 RED。

用户明确允许放宽或豁免 Windows 性能抖动相关门槛。本批采用有界 Windows 专属时限调整：model-route 测试结算期限由 2000ms 调为 5000ms，macOS 等平台仍为 2000ms；保留结算期限断言及后续 AWAITING_JUDGMENT、各用途 readiness、判断与激活断言。Hive Windows bind 上限由 2000ms 调为 3000ms，其他平台仍为 1000ms；其余冷启动、tile、增量、RSS、语料与采样分母不变。该授权不证明历史慢测量的唯一根因是系统抖动，也不改变产品运行预算。对应 read-model 不变量、变异搜索及基线夹具同步采用 3000ms，放宽到 20000ms 的反例仍须被拒绝。

存活变异原先只将顶层 grant 检查提前到凭据返回前。当前 V3 快照还在凭据返回后通过 `modelInputPermissionsCurrent` 重新检查同一输入授权，因此这条旧变异并没有移除现役撤权保护。将它原位替换为“模型存在时忽略失效 grant 结果”的变异，继续使用真实数据库的撤权、重新授权、不变三类状态与发送前、模型返回后、写入前三处断点，共九个用例；增加必须出现测试断言失败的判据。生产权限校验未删除或改写。

局部验证：新授权变异 KILLED 且恢复，九个未变异授权用例 9/9 PASS；完整 model-route 用例 1/1 PASS，整例约 4258ms，后续激活断言执行完成；Hive 冷启动和增量 2/2 PASS，340.56 秒；read-model 合同及反例 3/3 PASS。六个改动测试/脚本的 Biome 与 diff 检查通过，受管清理均 PASS、activeAfterCleanup=0。只调整测试与对应门禁合同，未改生产源码，沿用 R8 已构建的生产输出；没有整文件删除、新 wrapper、运行时旁路或测试分母缩减。已移除旧变异内容和旧 Windows bind 现役字面量，原始 RED 与全部局部证据保留在任务 outputs/windows-r8-*、work/r8-*。

以上仅为下一候选全量验证准入，不是 Windows 全通过。共享文件已核对其他平台分支和现役合同；未在 Mac 执行。后续仍需在新冻结产品和蓝图上运行平台 1+7 与本地 17 阶段。未执行远程 CI、真实用户内容、付费模型、push、cutover、release 或 reset。

## 2026-10-07 Windows R10 结果与后续限定修复

R10固定产品 `4e8ab75b59a14bd3a24397ad91fb2df8a6454844`、蓝图 `3f515a7d35f9b9ec1ad3fdedcd836082ce8ad132`，平台8单元为6 PASS、2 RED；本地17阶段为16 PASS、1 RED、0 BLOCKED。平台Core lifecycle在Playwright浏览器下载600000ms超时后未执行产品suite，OpenClaw完整Core覆盖率中的学习比较用例超过600000ms；本地E2E为126 PASS、1 RED，原会话用例出现launcher-done前断连。完整轮次结束后才开始修复，原始RED不改写。同候选性能16/16、主不变量777/777变异、P6专项17/17变异及平台可靠性分母通过，变异全部恢复，受管进程清理全部通过。此前R9环境依赖下载失败及未启动的本地门仍保留为独立历史。

学习比较诊断保留6个训练叶、24个独立验证叶、18000 quanta与所有内部操作/QuickJS限制，在外层30分钟诊断期限内完成全部断言，实际约568.07秒，距原600秒仅31.93秒。13500次MAINTENANCE合计约468.79秒，3255次MODEL约46.36秒；没有观察到单步长期卡死。最终6个训练、24个验证均PASS，读取、激活、下一次学习、回滚及外键检查均完成。这支持Windows时限余量不足的判断，但不能唯一证明原R10尖峰根因。依用户明确授权，仅将此完整用例的Windows外层时限改为900000ms，其他平台保持600000ms；不改产品运行预算或合成评分语义。

会话E2E诊断记录了启动、HTTP与IPC时序；原业务流程在诊断中15.08秒通过。原launcher在发送launcher-done后直接安排退出，未等待发送回调。受控延迟该消息100ms时，旧实现先退出、消息未发送，重现同类断连；现役 `tests/e2e/command-worker.mjs` 原位等待发送回调后再退出，同一注入通过。修复后移除插桩，恢复原30秒整例和消息期限，备份恢复与会话确认两例各运行两次，4/4通过；原生E2E owner边界关联1/1通过。未放宽HTTP、凭据broker或会话确认限制，未修改生产启动器。

无插桩学习方法关联测试4/4通过：完整6+24比较约550.925秒，M10历史资产隔离3483ms、取消1617ms、过期1607ms；整文件568.46秒。两修复文件格式检查通过。受管测试进程5433个全部退出，activeAfterCleanup=0。较早格式检查RED已保留，随后仅格式修正并重查PASS。

浏览器前置依赖在独立目录使用锁定Playwright官方安装器完整下载，原600000ms期限内完成；总准备约39.78秒。canonical inventory核验610个普通单链接文件、735085656字节，清单SHA256为95a5d7613525177efac349ea55094cfeb0c654ab51d080bb21f0a19ac27e641f。无头shell及完整Chromium均实际启动并完成合成页面点击，版本151.0.7922.34，进程清理通过。下一轮将复制普通浏览器文件到全新隔离目录，复制前后重新核对清单，仍执行原安装命令与全新回执；不伪造安装标记、不复用历史PASS、不改变原安装期限。系统Google Chrome已安装并有有效Google签名。

清理审核：只有上述学习测试、E2E worker及本执行记录修改；原不等待发送的launcher语句被原位替换，send辅助函数仍服务现役Core/seed消息，不能误删。临时计时与故障注入均按原字节恢复，产品中无诊断残留。语法树比较确认学习测试除Windows时限外的结构及全部功能断言未变；worker仅改变上述发送完成顺序，另有格式工具要求的导入排序与排版。没有整文件删除、第二业务owner、兼容双轨或测试分母缩减。

这些结果只允许新候选进入完整验证，不能把诊断或局部PASS拼接为Windows闭合。共享IPC语义适用于Windows和macOS，非Windows学习期限未变；未在Mac实测。下一轮固定新产品与蓝图，串行完成平台1+7与本地17阶段，期间不编辑、不并行诊断、不重试或改门槛。未执行远程CI、真实用户内容、付费模型、push、cutover、release或reset。

## 2026-10-07 全仓审核 F05：变异失败分类与目标绑定

按桌面《Sapilume全仓审核与修复优化方案》先修复测试证据判定。现役 adverse runner 使用 Vitest reporter 的用例 ID、文件、项目、完整标题、错误类型和 hook 生命周期，将目标行为断言、显式 coverage policy 拒绝、存活及无法判定分开。基线与变异必须保持同一可执行用例分母；缺失报告、空目标、skip 变化、hook/加载/超时/异常退出和无关失败不能计为行为检出。265 个原先缺少目标约束的声明补入独立失败目标字段，原 suite 选择不变；三个 coverage policy 检查保持独立分类。

既有结果日志保存基线和变异的原始 stdout/stderr、结构化结果、产品 HEAD、复制源码摘要、平台/架构/Node 与目标还原事实。没有新证明账本、业务 owner 或 durable 状态。删除了以文本失败数量认定可执行基线的旧 helper 和默认 failed-count 检出判据，原有消费者已全部迁移。三处 SQL 变异保留参数占位符，避免参数绑定错误冒充行为检出；不修改对应生产 SQL。

Windows 关联验证：runner R6 11 PASS / 0 FAIL / 0 SKIP；真实 Vitest 超时、hook 失败、同名参数化用例与存活变异还原均覆盖。102 文件的用例收集成功，265 个新增运行时绑定全部匹配，但收集不等同执行。权限用途、证据可读性、lifecycle 摘要三项代表变异 3/3 KILLED；合法 SQL 三项 R2 3/3 KILLED。SQL R1 为 2 KILLED / 1 SURVIVED，原因是 staging 时间变异错误绑定到确认时钟用例，已改绑现存完整状态链用例，不新增重复测试；原失败日志保留。runner R2 日志消费测试失败也保留，后续修正了基线/变异记录筛选。17 个变动脚本 Biome 和 diff 检查通过。

证据位于本机任务 `C:/Users/41480/Documents/Codex/2026-10-07/ge/outputs/`：`f05-runner-r6.log`、`f05-representative-r1.log`、`f05-sql-r1.log`、`f05-sql-r2.log`、`f05-target-match-r2.json`、三份 `f05-collected-*.json`、`f05-biome.log`。这些是 F05 关联证据；完整变异分母与根全量门留到全部审核项修复后运行。macOS 未实测，旧候选变异 PASS 不替代本候选验证，其他 F01—F15 事项未据此闭合。

## 2026-10-07 全仓审核 F08：生产编译与测试边界

核验 renewal fixture 的唯一现役消费者为 evolution-context-remote.integration.test.ts 后，将其完整迁至现有 test-support；只调整相对 import 并按 Biome 排序，函数正文与测试断言不变。旧 composition 源码路径删除，不留转发文件。生产 tsconfig 与 coverage 仅精确排除 platform/macos-real.integration.ts，同时移除该测试文件的生产 coverage alternate owner；测试 tsconfig、Mac 配置、Mac 入口、平台九单元 orchestrator 与计划均保持原样。

Windows 关联验证：现役 Core clean build 通过，旧 fixture、Mac 测试的 JS/声明输出均不存在；生产、stable-launcher、测试、性能四个 TypeScript 配置检查通过。真实 fixture 消费测试 6/6 PASS，构建边界与 Mac 计划合同 10/10 PASS。生产 TypeScript 依赖图无 Vitest import；现役 outputClosureManifest 收集 Core 835 个输出闭包文件，无测试框架 import。新增构建合同检查防止排除文件通过其他生产 import 再进入编译图。迁移前后正文、Mac 入口/配置/执行计划的源码身份一致。格式首轮发现 import 排序，按工具修正后检查通过。

证据：本任务 outputs/f08-core-build-r2.log、f08-core-typecheck.log、f08-renewal-test.log、f08-build-mac-contract.log、f08-boundary-check.json、f08-biome-r2.log。首次构建因未传锁定工具链归档被前置拒绝，补齐现役验证参数后成功，原日志保留。Mac Vitest list 被原授权保护拒绝，未绕过；此处仅静态核验 Mac 分母保持，不声称 Mac 执行通过。F08 标为已修复、关联验证通过、全量待验；全部审核项修复后再跑完整门。

## 2026-10-07 全仓审核 F06：生产覆盖分母与真实执行结果

现役 critical coverage 检查器从各包 TypeScript 与 coverage 配置导出运行文件，使用实际类型擦除结果区分纯类型，不另维护生产文件清单。当前清单为 1,026 个运行文件、42 个纯类型文件；首轮孤立 NodeNext 转译引入的 CommonJS 包装误计数已纠正。summary 缺项、只有 total、非生产条目、运行文件零行分母与过期执行结果均拒收，未扩大 coverage 排除范围。

32 个替代归属不再以 assertionMarkers 文本放行，而是绑定测试源码摘要和具体测试身份。Vitest 复用 F05 reporter，记录真实结果、hook/加载错误与本轮 coverage 对象的摘要；Playwright 记录实际用例身份、状态、重试和错误。结果同时绑定产品 HEAD、完整源码输入摘要、平台/架构/Node、实际受测构建摘要，并确认执行期间候选未变。构建仍由原 build-with-receipt owner 核验源码与输出闭包；增加当前回执的本地副本供执行前后校验，不新增业务证明账本或调度器。不同次有效构建可保留各自输出摘要，但源码候选和平台必须一致。本地总门仅将 E2E 前移到 coverage 之前，既有分母不变，README 同步该前置关系。

调用链核验发现原 Claude main 归属仅执行 bridge 函数，现增加实际启动编译后 CLI 的 usage/fail-open 用例。checkpoint test-support 的归属改为真正注册它的测试入口，并绑定 helper 摘要。两个仅由 Windows SQLite 平台策略消费的 backup/checkpoint 入口仍在生产分母内，平台选择器源码须保持经审核摘要；其他主机输出 NOT_APPLICABLE、未执行，不计为执行通过，Windows 仍必须取得真实结果。直接覆盖率与子进程覆盖方式可因平台不同而变化，因此已直接覆盖的生产文件可保留另一平台仍需的替代归属；缺失或不生成运行代码的陈旧归属仍失败。共享测试不能以 skip 充当替代执行。

Windows 开发关联验证：R7 检查器/变异 runner/构建合同/总门计划 37/37 PASS；随后补入跨平台归属用例的最终 checker R8 为 11/11 PASS。Claude 包 coverage R3 42/42 PASS，真实 CLI 执行后，main.ts 的普通 0% 由实际同候选替代结果获准；真实浏览器导出用例 1/1 PASS；平台选择器 8/8 PASS；Core 四配置与 Claude 两配置 typecheck 通过。32 归属、38 证据、67 个目标在 202 个收集用例中均匹配，收集不等同执行。22 变动代码文件源码质量和 Biome 检查通过，后续 checker 变动另作关联检查。F05 的一条过长日志在原 owner 内简化，判据与输出含义不变；旧 p2-mutation-reporter 路径和 assertionMarkers 判据归零。

原始 RED 保留：Claude coverage R1 的 42 项用例通过，但 reporter 在 Vitest 写 summary 之前读取文件而失败；改为从实际 coverage 对象计算摘要后 R2/R3 通过。组合小门 R5 为 36 PASS / 1 FAIL，存活变异测试未得到预期两条结果；构建结束后的单项 R6 及完整关联小门 R7 均通过，不据此断言原失败的具体原因。另保留 source-quality 首次长行失败及 stable-runtime 首次归档参数前置拒绝。没有修改正式失败历史或拼接成完整候选验收。

证据仍位于本任务 outputs：f06-focused-tests-r7.log、f06-cross-platform-coverage-r8.log、f06-claude-coverage-r3.log、f06-claude-execution.json、f06-claude-summary.json、f06-e2e-reporter-r1.log、f06-e2e-execution.json、f06-real-evidence-r3.json、f06-target-match.json、f06-platform-selector.log、f06-typecheck.log、f06-source-quality-r2.log、f06-biome-final.log 及对应原始失败日志。报告带提交前 HEAD 和当时源码摘要，是开发关联证据；全部问题修复后才冻结最终产品/蓝图并执行完整 coverage、E2E、变异与其他全量门。Mac 原生未执行，F06 不据此宣称全量或跨平台验收完成。

## 2026-10-07 全仓审核 F07：共享反例的平台适用性

按桌面审核清单调整 14 个测试文件，移除覆盖 66 个展开场景的 19 处 Windows 条件。discovery 时间反例与 conversation order migration 夹具接入现役生产数据库选择器及 SourceEvidence persistence 选择器；后者按实际 process.platform 选择策略，Windows 仍走原 Windows persistence，其他平台不再冒用硬编码 win32。两个明确验证 Windows foreground group admission 的既有用例增加 Windows 条件，它们不属于 66 个共享场景。其余原生条件、Windows Claude history 独立调度组、deadline 和 20,000 条语料均保留，无生产行为变更。

Windows 关联验证完整执行上述 14 个文件：180 PASS / 0 FAIL / 0 SKIP，包含精确匹配的 66/66 共享场景。TypeScript 测试配置、14 文件 Biome、现役 source-quality 检查通过。AST 核验全部 116 个测试声明的标题、主体、超时参数与参数矩阵保持不变；首两次 scratch 核验脚本存在普通 it 识别和 SourceFile 全文本比较误报，修正后 R3 无差异，未据此改动产品断言。结构化身份表保存每个实际用例名称、状态及文件摘要，提交前 HEAD 为 1c28d934b4f03d8653d7ab2b84d34e3f37939d4c。

本任务 outputs 证据：f07-full-files-r1.log/json、f07-identities.json、f07-preservation-r3.json、f07-typecheck.log、f07-source-quality.json、f07-biome.log。F07 代码已修复、Windows 关联验证通过；Mac 无执行器，明确 NOT_RUN，双平台验收及最终全量仍待完成，不把条件移除或 Windows PASS 当作 Mac PASS。

## 2026-10-07 全仓审核 F09：精确删除无消费者声明

在产品 fd2b6808b629a28017e865998650845ae05206d8 上重新核验审核表内 20 个声明：TypeScript language service 无消费者，Git 跟踪文件精确名称仅定义处命中，43 个包出口模块的符号表均不含这些声明。首轮 scratch 程序未将其他 package 的出口源码加入 TypeScript program，明确报 unresolved；补齐真实源码根后 R2 全部核验通过，再执行删除。只删除 15 文件内的 19 个 type 别名和 defaultOpenClawSessionsDir 函数，未删除任何文件、schema、字段或现役入口，未添加 wrapper。OpenClaw state/config/plugin helper 及其 import 保留。

删除前后全 workspace 生产/测试类型检查、现役清洁构建均通过。源码及生成声明的 20 个旧名称归零；43 个包出口模块的全部导出符号一致，12 项构建产物的运行闭包文件清单一致。14 个纯类型文件的执行结构不变，paths 文件仅少目标 helper。Biome 修正两文件既有 import/export 排序，因此最终 AST 对照忽略注释、空白及 import/export 名称顺序，不声称所有生成文件原始字节相同；有序业务语句、表达式、常量和字段仍逐项比较一致。Cognition contract 中整理顺序的两个运行 import 是 zod 与已直接依赖 zod 的现役 contracts 模块，不增加模块或依赖。除批准的 15 文件外未改动其他产品源码，公共合同及 CLI/worker/config 入口完整保留。

14 个关联测试文件完整执行：224 PASS / 0 FAIL / 4 SKIP。四项均为既有 Windows 条件：OpenClaw 安装包公共 SDK 多页夹具、POSIX path casing，以及 Claude/OpenCode symlink identity；原测试文件和条件未改，SKIP 不计 PASS。15 文件 Biome、source-quality 和 diff 检查通过。

本任务 outputs 证据：f09-before-audit-r2.json、f09-build-before.log、f09-build-after-r2.log、f09-typecheck-before.log、f09-typecheck-after.log、f09-boundary-check-r2.json、f09-build-closure-before.json、f09-build-closure-after.json、f09-tests.log/json、f09-biome-r2.log、f09-source-quality.json。F09 已修复、Windows 关联验证通过；最终全量与 Mac 原生仍待验，不将纯类型清理宣称为运行时性能收益。

## 2026-10-07 全仓审核 F15：深层 JSON 与业务错误边界

在现役 legacy JSON encoder 内改用显式容器栈和当前祖先集合；保留 UTF-16 key 排序、有限数值、转义及旧数组空槽处理，允许共享无环子对象，内部环经原错误工厂有限步拒绝。SCJ1 编码/解析实现正文摘要保持不变，不迁移持久化协议。Claude exact 比较仅检查已识别的 owned entry；foreign prestate digest 仍完整覆盖全部第三方字段。backup 与 export 的独立 reopen 先执行原 strict schema，再检查原 canonical 字节，不 strip 后接纳未知字段。

新增反例先在旧代码得到 45 PASS / 5 FAIL：10k 深树编码、内部环、真实 settings 探测/捕获和 60,001 字节认证清单均复现失败。修复后继续验证实际 repair/restore，发现三个现役 settings 写入口仍使用递归 JSON.stringify，10k 外来字段会在 applyHooks 写前溢出；保留该失败日志，同片全部替换为共享迭代 encoder 的格式化入口。普通 JSON 保持原有两空格布局和字段顺序；仅超过 32 层的子树紧凑输出，限制的是缩进膨胀而非支持深度，不截断字段，不留旧递归写入分支。Windows capture/restore 条件不外溢到 Mac；共享 install/remove 仍覆盖两平台代码路径。

Windows 关联验证：8 文件 131 PASS / 0 FAIL / 0 SKIP，包含运行 Core 的真实 Source/SQLite 备份恢复和 lifecycle 集成。随后增加共享深层 install/remove 与 strict backup unknown-field 用例，最终 4 个直接变动测试文件完整 80 PASS / 0 FAIL / 0 SKIP；不拼接为另一个虚构同轮总数。真实文件测试覆盖 0/100/1,000/10,000 层、只读字节不变、repair/restore、foreign 篡改拒绝、移除 owned 后外来内容完整保留。认证归档包括 shallow-invalid、60,001 字节 deep-root、合法 manifest 加深层未知字段，均返回 BACKUP_ARCHIVE_INVALID；export 未发布目标且 staging 已清理。TypeScript 测试配置、9 文件 Biome/source-quality/diff 检查通过。

固定语料 Windows 微基准保留原始 R1/R2。R2 将 UTF-8 materialization 纳入两实现计时，30 warmup/101 samples：宽对象 P95 约 0.56→0.55ms；depth-1,000 P50 约 0.13→0.16ms、P95 约 0.21→0.19ms；depth-10,000 原栈溢出，修复后 P50 约 2.12ms、P95 约 3.95ms。合法旧输出摘要相同。该开发微基准不是正式交替候选性能门，内存是调用后采样而非真实峰值，不能据此宣称全部无退化或 Mac 性能通过；完整性能验收留待最终冻结候选。

本任务 outputs：f15-regression-before.log、f15-deep-repair-before.log、f15-regression-r2.log、f15-associated-r1.log/json、f15-final-four-files.log/json、f15-typecheck.log、f15-biome-r2.log、f15-boundary.json、f15-benchmark-r1.json、f15-benchmark-r2.json。F15 代码已修复、Windows 关联功能验证通过；全量、正式性能及 Mac 待验。

## 2026-10-07 全仓审核 F02：损坏文件夹层级有限步拒绝

在现役 SourceEvidence values 中增加祖先链校验，当前链和拟移入父链均通过后才允许更新；删除在任何业务写入前检查当前链。visited 拒绝重复身份，缺失父记录返回原 SOURCE_FOLDER_CONFLICT，不自动断边、删除或把移出损坏环当作隐式修复。正常顶层更新复用已读取记录，不额外扫描整张文件夹表；非空父路径沿原 Map lookup，删除只按祖先查询。repository 后代 CTE 使用 UNION 去重，独立查询本身也有限步收敛；损坏判定仍由同一个 SourceEvidence owner 在 mutation 前完成。未加层级上限或新持久状态。

global-source-evidence.test.ts 增加 24 个自环/二节点环/长环/悬挂父节点 × 移入/移出/删除 × 有无 Source organization 场景，全部通过现役 TestProcessResourceOwner 管理的子进程执行真实编译 owner。watchdog 从 ready（即将调用 owner）开始计 1,500ms，超时在外部终止并回收；不能由被同步循环锁住的 Vitest timer 代替。旧代码二节点环的更新和删除各明确超时，日志保留。初次标题过滤未匹配任何测试，51 SKIP 不算通过；改为匹配实际带引号的参数化身份后得到两项真实 RED。

修复后核验全部业务表快照不变、事件循环重新运行；同子进程直接调用实际后代查询得到唯一 Source，真实 Fastify Source folder DELETE 返回 409/SOURCE_FOLDER_CONFLICT，随后 GET 仍为 200。10,000 层合法树的移动、删除重挂、Source/revision 身份和外键完整性通过。原文件 R1 52 PASS；最终包括投影和 HTTP 合同的 3 文件 R2 77 PASS / 0 FAIL / 0 SKIP。第一轮类型检查发现 fork 的声明不支持 windowsHide，改用现役 spawn + IPC + windowsHide 并保留相同资源 owner 后 R2 通过。Core 清洁构建、5 文件 Biome/source-quality、diff 检查通过，结束时无该 fixture 子进程残留。

相邻路径复核：Cognition collectionEdgeWouldCycle 已使用递归 UNION；portable semantic 的 folder/collection 图使用 VISITING/VISITED 检查并拒绝缺失父节点，无此处无限重复缺陷，保持原样。原文件中的 darwin strategy 参数用例仍只是 Windows 上的共享策略回归，不计 Mac 实测。

本任务 outputs：f02-watchdog-before-r2.log、f02-owner-r1.log/json、f02-associated-r2.log/json、f02-core-build-r2.log、f02-typecheck-r2.log、f02-biome-r2.log、f02-spawn-format.log、f02-final-source-quality.json。F02 已修复、Windows 关联验证通过；正式全量、性能与 Mac 保留最终待验边界。

## 2026-10-08 全仓审核 F03：文件夹迭代遍历与大树选择

现役 source-folder-state 增加显式栈前序遍历，沿用原 localeCompare 及相等名称的稳定顺序；所选节点只遍历一次后代集合后线性过滤父目标。删除 SourcesPage 内递归 visit、逐候选祖先循环和全树路径字符串 Map；Source 路径仅由实际可见行请求，保留完整路径。重复身份/断链有限步收敛；损坏文件夹仍可筛选并显示诊断，禁作修改目标，不自动断边修复。深度不设上限；深标签只限制缩进展示并显示真实 Level，不截断数据。

旧页面在 100/1k 对照通过、10k 深链 RangeError。初版迭代实现通过 43 项组件/页面测试，但真实浏览器 10k 深树 End 约678ms、最长任务494ms；缓存 option 渲染后仍约660ms/487ms，未产生实质收益，该 memo 实验已删除。因此只在超过1,000个候选时用现役 Dialog + VirtualWindow 组合搜索选择，小树保留原生下拉；不新建树状态、通用缓存或虚拟化框架。大树保留 Home/End/方向键、完整搜索、禁选后代、Esc与焦点返回；每次仅挂载可见行，两个字段共用同一组件。会话代次清空搜索/弹窗而不为此重建正常控件，大小模式切换保留焦点。删除后仅在原操作仍占焦点或因禁用而退到 body 时返回筛选控件，不抢用户的新焦点。

最终 Windows 关联 R3：4文件51 PASS / 0 FAIL / 0 SKIP；含原会话/权限/删除/缓存失效、CAS、取消及错误回归，新增10k深链、广树、坏图、可见路径、1,001→1,000控件切换和焦点不抢占。E2E R7：9 PASS / 0 FAIL / 0 SKIP / 0 RETRY，真实 Core 工作流验证创建/移动/删除/重挂/焦点及文件更新；独立受控 folder-read 规模用例覆盖两种树形×100/1k/10k、搜索、End/Home/方向键/Back、父目标、自身禁选、Esc和两种10k对话框完整axe。后一组是浏览器渲染输入 seam，不冒充10k SQLite创建成本或Mac实测。

最终单样本浏览器10k deep/broad End约23.1/13.8ms，这两项所测阶段无长任务；1k deep仍记录52ms长任务，未筛除样本。全量axe在有界DOM下约0.40秒，原10k原生选项约35秒；工具扫描从交互预算独立计时，不变更现役性能门阈值。31次交替纯计算样本：1k深树P50约10.13→0.42ms；10k旧实现栈溢出，新约4.63ms；有效旧输出逐项一致。CPU/调用后堆及浏览器指标保留；它们是开发诊断，不是正式双平台P95/P99/峰值内存无退化结论。

失败原样保留：focused R1中删除夹具在删除后重读仍返回旧parentId，改为模拟真实Core结果后原断言通过；build R1使用超出ES2022的测试数组方法，改为标准复制反转；E2E R1焦点失败及混合axe总时限超时，R2归档路径拼写前置失败，R3遗漏stable-runtime构建导致全部启动失败，R6为刷新重挂焦点与Back错误清空预期。各轮均完成可执行小范围分母后修正，未将这些失败当作PASS或拼接为完整轮。

当前workspace清洁构建R5、stable-runtime R5、E2E类型检查R3、Biome与source-quality通过；边界核验确认loadToIndex正文与前提交一致，F11留给下一独立修复。证据为本任务outputs下f03-page-before.log、f03-associated-r3.log/json、f03-e2e-r7.log/json、f03-e2e-r7-execution.json、f03-browser-final-measurements.json、f03-browser-measurements.json、f03-browser-memo-measurements.json、f03-calculation-benchmark.json/mjs、f03-boundary.json、f03-workspace-build-r5.log、f03-e2e-typecheck-r3.log、f03-final2-source-quality.json。F03代码已修复，Windows关联验证通过；全量、正式性能与Mac均待最终统一验收。

## 2026-10-08 全仓审核 F11：深分页局部累计与一次发布

SourcesPage 的 loadToIndex 在一次调用内只复制初始 rows 一次，以局部数组逐行追加后续页，全部成功后一次发布新的 state。删除每页展开全部历史 rows 的旧语句；未改变已有 state/响应数组、cursor/seenCursors、abort、resetKey、generation、错误投影和 VirtualWindow 接口。没有分页块框架、第二缓存或数据回收裁剪；仍可导航全部已加载数据。使用逐行 push，避免将大页展开成函数参数。

最终 SourcesPage + VirtualWindow 关联 R2 为46 PASS / 0 FAIL / 0 SKIP。新增30k/300k真实React虚拟导航，冻结初始和各页响应并核对完整请求数、末行焦点、Home及有界DOM；请求失败/循环cursor保留原1行state，中途取消/筛选/卸载不发布已累计页、不继续下一请求。旧实现规模和失败语义对照R2为4 PASS；R1两项失败源于测试错误地要求错误状态仍展示旧行，已改为核对实际旧state数量，产品错误展示合同未改。该缺陷是冗余复制成本，不把旧功能对照PASS伪称性能已达标。

真实Chrome回调对照用同一100行分页seam、3 warmup和11测量交替样本，300k累计P50/P95约1547.5/1580ms降至13.6/14.2ms；校验行序、总数、原数组不变和一次发布。这不含HTTP/React/Core成本。原F03构建经输出摘要及实际文件核验保持一致后，执行旧页面基线；新构建的同语料真实页面HTTP测试2/2通过、0 retry，执行绑定inputDigest c644076902f480189743b815a6a0351b9547fb6def4cc351c6fbfbb95731c767且candidateUnchanged=true。30k/300k请求恰300/3000次，字节恰11,887,669/119,482,669，前后完全一致；均挂载10行，End/Home/PageDown正确，所测阶段无长任务。单样本End约1346.7/9946.1ms变为827.9/7894.8ms，300k调用后堆约129.9MB变为82.5MB；堆为快照而非峰值，30k Home新样本约40ms的抖动原样保留，不据此声称正式双平台P95/P99无退化。HTTP规模通过受控Source summaries响应实现，不冒充300k SQLite写入性能。

原P1R-08 Web性能文件完整4/4 PASS，同一新构建和输入摘要、0 retry；20次冷启动、四路径各3 warmup/30 samples、Hive pan与1000项键盘/axe/DOM分母及阈值均未修改。Sources冷/热P95约968.7/943.4ms；四路径最大长任务0，Hive pan P95约196.3ms。原日志保留所有既有报告字段；未把新增规模用例替代原1k基准。workspace与stable-runtime构建、E2E类型检查R2、3文件Biome/source-quality及diff检查通过。首次E2E类型检查因根包不拥有Core包别名失败，测试type import改为现役相对源码路径后通过。

本任务outputs：f11-associated-r2.log/json、f11-page-before.log、f11-page-before-r2.log、f11-browser-callback-compare.json、f11-browser-benchmark.mjs、f11-baseline-bundle.json、f11-e2e-before.log/json、f11-e2e-after.log/json、f11-e2e-after-execution.json、f11-http-comparison.json、f11-web-performance-r1.log/json、f11-web-performance-r1-execution.json、f11-workspace-build-r1.log、f11-stable-runtime-r1.log、f11-e2e-typecheck-r2.log、f11-biome-r2.log、f11-source-quality.json。F11代码已修复，Windows关联功能及原Web性能通过；Mac和最终同候选全量仍待验。

## 2026-10-08 全仓审核 F12：保留分母并记录现役变异成本

现役 mutation runner 原位记录 target/baseline selection、materialize、build、artifact copy、baseline/mutation test、target restore、compiled output remove 和 scratch cleanup 时长；completed 只代表该调用返回，测试裁决仍由原结构化分类器独立决定。materialize 字节/文件数来自原摘要读取，恢复字节与 original/restored SHA 来自原恢复读取；没有增加文件读取。copy 保留原生 cpSync 原路径/选项；目录字节核算保存在本次独立诊断证据，不在每次恢复时追加全树扫描。没有构建缓存、复用、第二选择去重或调度器；未证明不变输入可复用，保留原编译过程。Windows 四 cell coverage 和 1+7 合同、全部 compiled 标记及执行身份不变。

两个额外统计实验均删除：cpSync filter 计数在同一Core产物、3 warmup/11交替对照中使copy P50约1292→1795ms；独立目录扫描仍为1289→1383ms。各次产物均逐文件重新摘要一致，开销不是减少数据导致。最终只对原生复制计时，最终copy P50为1258.93→1264.82ms（约0.47%差异），但新样本保留一次1563.86ms尖峰，P95高于旧1287.40ms，不能据此宣称尾延迟已无退化；最终copy路径没有额外I/O，原因未归因，最终正式轮继续观察。2772文件/163,201,486字节的每次完整内容摘要相同；详细最终样本见 f12-copy-benchmark-final.json。R2 scratch 曾因提取函数的 readdirSync 注入缺失退出，修正的是仓外测量脚本；原失败日志保留。Biome R2仅两行格式问题已修正，未覆盖旧日志。

最终三组关联测试24 PASS /0 FAIL /0 SKIP；两项SURVIVED的反例仍完整执行、最终失败且原源码恢复，新增计时收据不混入mutation verdict。实际compiled代表用例仍为P5 M02 contested second standard cannot bypass the challenge floor，旧/新均基线1 PASS、目标1 KILLED；baseline和mutation的file/project/name/id/state、旧receipt字段逐一一致，原/恢复目标SHA均223bf14fde78981517339aba17cf929a5fbcfe9805679b4bdf8ce16f965df873。source inventory包含runner变更，因此旧新输入摘要不同，未声称不同源码是同一候选。分类器、runSuite、buildPackage、baselineSelectionKey、目标替换及preflight函数原文不变；Windows合同/本地总门/平台测试分母三个文件原始字节不变。

代表性单次全链墙钟74.24→72.11秒，不宣称统计提速；最终分段为materialize约18.28秒（2329文件/22,953,789字节）、bridge/Core初始build约20.31/12.60秒、mutation build约12.78秒、baseline/mutation test约2.36/2.58秒、baseline/restore copy约1.14/1.16秒、清理约0.60秒。它仅说明此例成本，不沿用历史777变异总耗时，也不外推四个远端coverage cell。

本任务outputs：f12-associated-r2.log、f12-compiled-before.log、f12-compiled-after-r1.log、f12-compiled-after-r2.log、f12-boundary-r2.json/log、f12-copy-benchmark-r1.json/log、f12-copy-benchmark-r2.log、f12-copy-benchmark-r3.json/log、f12-copy-benchmark-final.json/log、f12-biome-r3.log、f12-final-source-quality.json。正式完整变异、Windows远端/原生cell、Mac与最终同候选全量仍待验；这里只完成本项日志核算与Windows关联验证。
## 2026-10-08 全仓审核 F04：底层取消修复检查点，性能尚未闭合

现役 staging 将同一个 signal 贯穿归档读取、owner receipts、exact/lexical/read-model 重建，在批次及 await 后检查，并在 COMMIT 前让出及检查。取消沿原事务 ROLLBACK；公开协调器仍只允许 preview 取消，未新增 durable job、激活路径或 UI。词法分页由现役外层事务消费迭代器，正常同步 rebuild 仍在原事务内消费；所有消费者已核验。旧局部 AbortController 和不让出的批处理路径移除，不留第二实现。既有 SQL、immutable migrations 与协调器保持，边界核验见 f04-boundary.json。

旧实现九个反例失败；修复后最初两文件30/30通过。最终真实平台数据库覆盖八个取消阶段，逐表（含 shadow/sequence）快照证明回滚，无活动事务/FK异常，同一 fresh 库取消后正常恢复成功；2501条词法任务在1000条批后允许 timer 取消，剩余1501可正常收敛。Windows 关联完整恢复专项 R2：schema CLI 8测试及213对象/306索引触发器通过，Core17文件174 PASS/1既有平台SKIP，Web23 PASS，恢复E2E1 PASS。18变异完整执行为15 KILLED/3 INCONCLUSIVE，因此该轮整门保持RED，未拼接成PASS。

三个变异的测试判据随后补正：Windows 文件移动失败先显式断言文件存在再读字节；恢复正例在同一次Promise上显式断言PASSED，不增加调用或重试；schema计数和新增取消场景的实际断言补入目标绑定。分类器、变异替换内容、suite及执行分母不变。R3重新完整执行18变异，18 KILLED/0 INCONCLUSIVE，每个目标原/恢复SHA相同。最终Core测试类型检查、Biome与现役源码质量通过。

性能未闭合：原恢复门3 warmup/20样本，修改前确认/重建交接P95=3333.70ms，修改后3410.99ms，均超过原3000ms；修改后总P95=4303.87ms超过4200ms。中位3177.94→3174.85ms不能消除RED。诊断显示derived约20ms、新库迁移约1447ms；三次迁移SQL本身1338–1368ms，不据此跳过历史迁移/校验、复制schema或放宽阈值。便携性能原入口另完整执行通过（含prewire及30样本），只证明其各自分母，不替代恢复性能。健康HTTP尾延迟、Mac和最终候选全量仍待验。

证据位于本任务outputs：f04-cancellation-before-r2.log、f04-associated-r1.log、f04-restore-associated-r2.log、f04-restore-mutations-r2.json、f04-restore-mutations-r3.log、f04-boundary.json/log、f04-typecheck-r2.log、f04-biome-r3.log、f04-final-source-quality.json、f04-restore-performance-before.json、f04-restore-performance-after-r2.json、f04-profile-summary.json、f04-migrations-profile.json、f04-portable-performance-r1.log。F04状态为取消缺陷已修复、Windows关联功能通过、恢复性能RED，整项未闭合；这是可回退实现检查点，不是全目标完成。
## 2026-10-08 全仓审核 F14：HTML 栈安全与 XML 深度诊断

现役 office-worker-parsers 原位替换三处 HTML 递归为显式栈；保留 block/inline、隐藏标签、空白、顺序与 sibling ordinal。路径用父链接，仅在产生 block 时串联，避免沿深度反复复制。旧递归正文删除，没有备用解析器或新的 HTML 深度上限。首版全树预扫描/WeakSet在混合广树实测中位增加约10%，已完整删除，回到原找到 block 即停止的判定，仅消除递归。XML显式 maxNestedTags=100，保持锁定库实际总深度101接受/102拒绝边界；超限沿原typed INVALID返回准确原因，其余XML转换递归受既有边界约束，不扩大重构。

原实现新增44项parser分母为30 PASS/14 FAIL（2个HTML栈溢出、12个XML诊断），原日志保留。最终7文件133 PASS/0 FAIL/0 SKIP，含四格式×0/64/100/1000/10000的直接入口与真实平台worker→SourceEvidence→SQLite链路、XML边界两侧、广树/跳过规则、ZIP预算、pool deadline/close/错误回收。实际worker矩阵放在现有office-file-import.test消费者中，复用真实pool和持久化harness，未复制第二套pool搭建。超限无业务写入，随后正常HTML成功，staging无输入/输出/locator残留，原afterEach关闭并回收专属资源。1万层block的库级测试只证明遍历有限，其超长locator仍受原1024字符协议限制；没有提高或截断该限制。

真实Chromium上传两项均PASS/零重试：原DOCX对照及一万层HTML上传、导入、刷新后正文和html v1可见。工作区和stable-runtime构建通过，Core测试配置/E2E类型检查通过。E2E后仅格式化新用例与整理旧import顺序；正式同候选全量尚未开始。边界核验确认除五个目标函数外全部原parser函数原文相同，protocol、locator schema、worker入口、两平台pool与lockfile原始字节不变，三处HTML自递归调用归零。

Windows直接parser微基准3 warmup/31交替样本，所有旧实现可接受语料输出SHA相同。最终浅层1k P50 12.30→11.75ms、混合广树1k 23.38→22.32ms、inline1k 6.25→5.97ms、block1k 6.81→6.57ms；其P95均下降，混合广树P99单个尖峰30.04→32.21ms保留、不归因为系统。inline10k旧RangeError，新P50 38.93ms/P95 44.29ms。RSS/heap为同进程快照，不是独立峰值或真实worker总链路性能证明；Mac和最终正式性能待验。首次仓外benchmark因banner命名与esbuild内部符号冲突失败，只修测量脚本，保留原日志。

证据在本任务outputs：f14-parser-before.log、f14-parser-after-r1.log、f14-associated-r1.log、f14-associated-r2.log、f14-core-build-r2.log、f14-workspace-build-r1.log、f14-stable-build-r1.log、f14-e2e-r1.log、f14-typecheck-r2.log、f14-e2e-typecheck.log、f14-boundary.json/log、f14-benchmark-r2.json/log、f14-benchmark.json、f14-benchmark-r3.log、f14-biome-r3.log、f14-final-source-quality.json。初次source-quality两条测试长行与Biome排序/格式失败保留，已修正。F14实现已修复、Windows关联验证通过；Mac/最终同候选全量及性能仍待验。

## 2026-10-08 全仓审核 F10：目录扫描让出与 Windows 检查点协作（实现检查点，联合验收未闭合）

当前实现基于产品1173e866f66a541bd3f43b1413e25499394033be的17文件工作树候选。F10尚未整项闭合：原Source性能完整入口R1为3 PASS/1 RED，F01根/祖先身份修复后的同语料联合验收仍待完成。

原SourceEvidence每文件prepare的timer等待改为事件循环让出，保留prepareSpans批次计时与其他timer政策。历史目录记录每256项分页后让出，排队取消在下一页之前生效。删除重复observedPaths Set及其临时spread，复用现有文件Map和唯一非文件Set，保留unsupported/gap占用receipt key与MISSING判定。

大目录实测发现持续写入时Windows PASSIVE检查点完成的cut之后仍有尾部写入，WAL无法及时复用。修复沿WindowsSqliteDatabase原owner增加只等待已启动检查点的可取消入口，复用原fixed-generation等待与子进程回收。取消仅移除调用方waiter，不抛弃检查点子进程。生产平台策略注入目录读取端，包含恢复后新DB重新绑定；Mac基础策略直接使用原readDirectoryFileAtCut。原子事务、检查点child协议、burst限制、调度间隔、SQL、migration及原Source性能分母/阈值未改。同步尾checkpoint实验有事件循环长停顿，未进入产品，无第二检查点owner。

必须删除及归零：旧每文件scheduler.wait(0)片段、重复全路径Set、原组合层多余fileRead转发已移除；保留原逐span等待及所有其他业务入口。outputs/f10-boundary.json绑定16文件hash并核验这些边界；gitdiff--check通过。此处不是运行时闭环或Mac证明。

关联验证：f10-checkpoint-associated-r1.log七文件108PASS，含实际SQLite检查点子进程、late write、取消后回收/后续可用、运行时平台/恢复换库绑定；f10-directory-associated-r2.log四文件89PASS，含目录、Office、HTTP和在线恢复；f10-associated-r3.log原样保留136PASS/1静态字符串断言FAIL，更新受影响精确断言后f10-architecture-r4.log完整39PASS。Core typecheck R4、16文件Biome R4、source-quality R4通过。较早TS7006及源码行数检查失败保留并已修复，未改检查阈值。

实际生产平台策略规模诊断R11两项PASS，10k首次22023.73ms/复扫581.50ms；100k首次227275.81ms/复扫6689.46ms，初次全部接纳、零gap，复扫零读取、完整摘要一致。100k WAL峰值1,528,471,808bytes，事件循环P99约15.999/14.459ms。源码只插观察点，生产读策略没有行为替身。单次样本不代表统计性能；完整runtime-policy导入图比早期夹具大，RSS不能作不等条件下的无退化比较。f10-production-profile-evidence.json说明准确范围。

保留原失败：首轮平台DB夹具漏启自动检查点，不算正式Core基线；补齐后R2至34245项/WAL约13.3GB主动终止保护系统盘。R3yield和R4原timer都触发2GiB诊断保护线，因此不将问题只归因于yield或漏接。R8/R9为隔离机制原型；R10误用win32选择器参数而绕过Windows策略，诊断失败保留；R11参数纠正后使用实际策略通过。原Source性能门的300k语料准备发生磁盘满，冷/热导入和cascade通过，整轮RED保留。所有原始日志、代码及样本在本任务outputs。

后续修复同类夹具生命周期缺口：source-performance-fixture在既有1000条批次及准备claim完成后调用原同步checkpoint，仅用于独立夹具准备，不进入生产Core或测量区间。2001条三个检查点前后完整owner digest相同；300k实际语料216041.731ms准备完成，300次检查点后WAL均归零，检查点前最高127627376bytes。两个定向验证通过，Core四配置typecheck R5及fixture Biome R2通过；首次Biome import顺序失败保留，已排序。完整Source门尚未重跑，F01联合验证、Mac和最终全量待验。证据索引outputs/f10-fixture-repair-index.json。

用户新增D盘存储要求已落实为后续进程TEMP/TMP、缓存与产物路径；真实SQLite主库/WAL与子进程tmpdir预检通过。当前300k准备测试启动早于要求，允许原地结束。预检脚本曾因Windows file URL/namespace路径与未显式启用WAL失败，修正后才取得路径证明，不将这些预检失败当成产品故障。

## 2026-10-08 全仓审核 F01：目录句柄绑定、接纳/删除身份围栏与关联验证

在现役 bridge 中增加最小目录扫描句柄能力：按 dev/ino 固定根与子目录，复用 Windows 64KiB/POSIX 256项分页枚举，基于父句柄 stat/open，不新增文件访问框架。常规文件打开复用原身份校验与 fd owner；原7参数消费者保留，目录读取传入已观察身份和父句柄。POSIX 使用非阻塞打开避免 FIFO 替换挂起；Windows 原始 UTF-16 名称在原生层保留。Core 以显式栈遍历，共享父链接元数据，只保留当前祖先链句柄；根与祖先身份在读取后、prepare 后及 MOVED/MISSING 效果前复核，异常/取消/期限退出均 finally 关闭。旧递归枚举、按绝对子路径读取和每文件 rawSegments 数组已删除；授权前只读 preview 保留其原有独立合同。

目录 receipt 必须是无损 Unicode 文本。无效 UTF-8/孤立 UTF-16 单元只形成目录 gap，不能通过替换字符与另一合法文件名混成同一 SQLite key；合法替换字符文件仍可正常导入。绑定根或祖先更换不接受新 Source、不移动旧 receipt、不误删原 Source。读取前原生身份不符保持原 ENTRY_DRIFT 错误分类，没有把它降为普通不可读。

原 owner 的17项确定性反例为7 FAIL/10 PASS；新实现同分母17 PASS。最终5文件关联130 PASS/0 FAIL/0 SKIP，包含 root/ancestor × 普通目录/链接 × stat/read/prepare断点，临时空目录恢复、MOVED/MISSING、合法 Unicode 对照、原文件导入/HTTP以及每例零未关闭扫描句柄断言。Windows 原生构建通过，桥接层130 PASS/15 SKIP；其中新增 POSIX FIFO watchdog 在 Windows 明确跳过，不能代签 Mac。Core四类型配置及后续全工作区类型检查通过。11条精确目录变异完整重跑R3为11 KILLED，原/恢复SHA逐项相同，源码目标与本候选一致；非全量变异验收。

F01/F10联合规模诊断两项通过：10k首次21046.97ms/复扫317.19ms；100k首次211814.99ms/复扫4037.78ms，全部接纳、零gap、复扫零文件读取，与F10基线同规模语料的receipt digest完全相同。100k采样RSS峰值629551104bytes，WAL峰值1614871264bytes；初扫/复扫事件循环P99约16.007/16.171ms。每规模只有一次初扫与复扫，且本轮临时存储改为D盘，不宣称统计性能/内存无退化，不替代最终正式样本。

测试存储补齐：变异runner支持显式绝对SAPILUME_MUTATION_TEMP_ROOT，保留原默认短路径；12个Vitest配置通过唯一测试缓存helper支持SAPILUME_TEST_CACHE_ROOT，按checkout/config分开，未指定时保留默认。实测D盘缓存生成、C盘原结果缓存mtime不变；相关单测挂入现役test:build-contract，不留孤立测试。此项仅改变测试存储，不代替F10生产WAL修复。旧Context变异元数据17项移到现有context-evidence组并从旧位置删除，113条合并元数据按名称排序摘要前后相同；长pattern仅字符串等值换行，源码质量阈值不变。最终Biome、原生格式、现役源码质量、diff检查通过。

失败记录均保留：原生R1根/子句柄同持有时Windows不允许根重命名，测试改为根先移动后通过已固定根打开子目录，未改share权限；R3特殊文件名夹具经Node被替换字符改写，改用Windows UTF-16 API真实创建并核验。Core关联R3为128PASS/1错误分类FAIL，修复后R4完整130PASS。变异R1因参数化名称引号导致目标未执行，被基线拒收；修正匹配式后R2/R3完整11条均KILLED。缓存类型检查首次因显式undefined不满足exactOptionalPropertyTypes失败，改为未配置时不设置属性，R3全工作区通过。早期函数长度/元数据行长与工具链归档前置失败均保留，未放宽门槛或删除断言。

小型索引与候选文件hash在本任务outputs/f01-integration-evidence.json、f01-candidate-boundary.json；本轮原日志、原生/Core JSON、11条变异、缓存落点和规模样本在D:/sapilume-audit-20261008/evidence/f01-*。F01实现已修复、Windows关联验证通过；Mac与最终冻结候选的完整功能/性能仍待验。F10的旧Source完整性能RED仍须重跑，不用本项规模诊断代替；F04恢复性能按用户顺序最后处理，F13随后绑定真实候选与分平台结果。
## 2026-10-08 Audit F10 performance completion and final test storage preparation

The original Source performance entry completed on product `55568cd8ed6d2342914ad7b7f18f3801b84e3610`: all four unique cold/hot import, 300k convergence/read, and cascade tests PASS, exit 0. Both original runner selections completed; their intentionally unselected cases are complementary, not missing tests. Corpus, sample counts and thresholds are unchanged. Exact-quote 20-sample P95 7846.60ms, Sources projection 20-sample P95 22469.05ms, joint convergence 30293.80ms. The earlier fixture disk-full RED remains in the audit evidence. This is Windows associated validation, not current-candidate Mac or full closure.

The final coverage binding review found one stale Office test hash after F14 added deep-format cases. The original real-worker assertion and worker production source are unchanged; refresh only the reviewed test hash. Checker/cache contracts 12 PASS and the exact real-worker target 1 PASS. No execution report is fabricated or carried into final coverage.

Playwright normal/performance configs now accept `SAPILUME_TEST_OUTPUT_DIR`, retaining the existing default when unset. On this host the selected output, TEMP/TMP, cache and archived reports are on D. Existing ignored coverage and Playwright reports were preserved with file hashes before their root paths were linked to dedicated D report directories. Contracts coverage 10 PASS (all four metrics 100%), actual restore E2E 1 PASS, build/stable-runtime and Biome PASS; actual report files on D verified, old C test-results timestamp unchanged. The first coverage command was rejected for missing locked archive arguments before executing; corrected invocation passed. No product runtime logic, test denominator, thresholds or reporter identity changed.

Evidence: task outputs `f10-source-performance-r2-result.json` and `final-test-storage-evidence.json`; raw logs and storage receipt under `D:\sapilume-audit-20261008\evidence`. F04 restore performance and F13 final candidate/platform binding remain pending. Full tests have not begun.
## 2026-10-08 Audit F04 original-budget run and performance receipt visibility

The complete original `test:performance:p2-restore` entry passed on clean `10d91ba82db4110c71368ca28e9f1df377cd7a72`, with three warmups and all twenty Windows samples, unchanged corpus and thresholds. Both build and test process receipts report PASS and zero active owned processes after cleanup. The historical restore RED results remain preserved.

The locked Vitest 4.1.11 automatically selects its agent reporter when no reporter is specified in an agent environment. This suppressed the successful test's console measurement receipt in the captured log. The existing Core performance config now selects the default reporter explicitly so original performance entries retain successful raw receipts on both platforms. This changes reporting only; all budgets, sample counts and runtime code remain unchanged. A fresh original-entry run will retain the full distribution before F04 is marked repaired. No claim attributes the observed pass to a specific optimization or to D-drive speed.
## 2026-10-08 Audit repair candidate ready for complete validation

F04 original-entry final R2 passed on clean `232fc5f23ebad11d835613d170516e415f18b293` with the default reporter retaining the complete measurement receipt. Three warmups and twenty samples: preview P95 614.6913ms, confirm/rebuild/handoff P95 2879.4614ms, activation P95 67.3756ms, total P95 3530.3286ms, peak RSS 593375232 bytes. Original Windows budgets 1100/3000/125/4200ms and 805306368 bytes unchanged; Darwin budgets unchanged. Both final R1 and R2 passed the entire original entry; earlier REDs remain historical observations. No attribution of the faster samples to a proven code improvement or storage speed is made. Evidence: task output `f04-restore-performance-final-r2.json`, raw D-drive final-r1/final-r2 logs, successful owned-process cleanup receipts.

F01–F12/F14/F15 repairs and their Windows associated validation are complete. F13 now freezes the actual product candidate and blueprint input through the existing standing owner before full validation; no prior platform result is inherited. Current-candidate Windows full validation has not yet run; current-candidate Mac shared/native/full validation has not run and an execution host has been requested. Platform coexistence is not closed. The desktop audit retains per-item results and original failures. Full validation will use one frozen product/blueprint pair, D-drive isolated test storage, original complete denominators, no edits or threshold changes during the round, and separate PASS/RED/prerequisite-BLOCKED states. Remote CI, real user profiles/content, paid providers, release and push remain outside this local run.
## 2026-10-08 F13 associated gate synchronization before final freeze

The first standing entry recorded 48 PASS/1 RED: F06 correctly runs E2E before the coverage consumer, but the static denominator checker still expected the old order. Its existing ordered list now matches the actual dependency; a counterexample checks that reversing or omitting either gate is rejected. The build checker also still named the old `repositoryRoot` variable after the receipt owner gained an explicit `root`; synchronize its literal without changing the path-containment implementation.

The complete associated platform checker run then exposed three inconclusive behavior proofs under F05's strict classifier. All original executable groups completed before repair: 303 static KILLED; 7 behavior KILLED/3 INCONCLUSIVE, all targets restored. The missing-launcher recovery test now explicitly asserts the restored file exists before reading its bytes, so a publication failure is an assertion rather than incidental ENOENT. Two Windows transport mutation identities now include their actual response-bound and foreign-runtime health assertions. No classifier weakening, runtime mutation, denominator reduction or retry of the original failed round.

The fresh complete associated entry passed 303 static + 3 shared + 7 Windows behavior mutations, all original/restored hashes equal. Launcher file 5 PASS, blueprint-root/order tests 6 PASS, full standing tests 50 PASS and binding PASS, static source quality and formatting PASS. Original REDs preserved in task outputs `f13-associated-red-r1.json`; fresh result `f13-associated-r2.json` binds the working source inventory and mutation patch hashes. The final product and blueprint will advance together before any full round. F04 and F10 original-budget associated PASS results remain bound to their original candidate identities, not relabeled as this final candidate.

## 2026-10-08 Complete Windows audit R1 RED and canonical repair

Frozen product `8da564751ebe89629e21ca53edcaede9e83f41d3` / blueprint `8f03eef1854e14719fb06a43a3ad576e9c8c2b75` remained clean through the entire executable round. Shared preflight passed; seven platform suite cells were RED. The local aggregate finished 9 PASS / 8 RED / 0 BLOCKED across 17 stages. Independent suffixes were completed without edits: local supplement 16 PASS / 6 RED / one exact archived E2E report restoration; platform supplement 10 PASS / 8 RED. Every process cleanup passed with zero active owned processes. The 138 E2E tests and all 16 performance leaves passed on the original budgets, including restore preview/confirm/activation/total P95 610.8996/2847.7036/71.6026/3518.1661ms. Those successes do not cancel the round's failures or prove Mac compatibility.

Canonical owners and removals: replace the unnecessary SourceFolderRecord dependency in source-evidence-values with its actual readonly parentFolderId input shape, eliminating the type import SCC. Replace the obsolete Windows enumeration assertion with restart/continuation semantics; scope exact-quote scheduling checks to the actual method, retaining deadline and no-scan guards; replace removed rawSegments checks with current anchor parent/identity/close wiring. Update the three stale JSON/Claude/folder-CAS mutation anchors. Remove the stale numeric mutation-count comment without changing the watchdog.

The strict mutation classifier is unchanged. Diagnostic tests now exercise schema-valid content leakage, complete wrong-check facts, and a real completed archive missing publication facts; the old wrong-table mutation is replaced with a valid SQL counterexample. Doctor, portable preview, package cleanup and protected Action tests explicitly assert successful domain operations before checking outputs. No business owner, runtime fallback, data format, performance budget or test selection is removed. The only production edit is the narrow type dependency repair.

Associated validation: checker tests 39 PASS and static global invariants PASS; Core build/typecheck and source quality PASS. The first 13-file functional run recorded 209 PASS / 27 RED because the focused harness rebuilt Core but omitted the generated development executable; the original RED is preserved. After canonical full build and stable-runtime generation, the two affected package files passed all 27 tests. Fourteen affected P2 mutations retained their canonical suite selections: 13 KILLED / one Claude INCONCLUSIVE. After completing that group and the P6 group, the Claude test gained explicit restore/idempotence success assertions; its full file passed 28 tests and its original mutation was KILLED. All four P6 validation mutations were KILLED. Every mutated file was restored with matching hashes. Final Core typecheck and source quality passed. Canonical target preflight resolves all 782 P2 targets uniquely; this is not execution proof for the full mutation denominator.

Evidence: task outputs `windows-audit-full-r1-final.json`, `r1-repair-validation.json`, `r1-repair-known-mutations.json`, `r1-repair-known-mutation-reds.json`, `r1-repair-claude-mutation.json`, and `r1-repair-p6-mutations.json`; raw logs remain under `D:\sapilume-audit-20261008\evidence` with hashes in the validation index. This commit is an associated repair candidate. A new product/blueprint pair must run the complete Windows denominator from zero; Mac and dual-platform closure remain unverified. No remote CI, paid model use, real user profile action, push, cutover or release occurred.

## 2026-10-09 R2 root-cause repairs and R3 input

R2 product 93be5e8219006253ba266d88fd337298eb987000 / blueprint 2fa41fc69ef99f240140125d12bb51abe08069f9 remains RED: local 17 stages 14 PASS / 3 RED; platform preflight and six suites PASS, Hermes installer deadline failure prevented its product suite. Performance 15/16, E2E 138/138 and mutation 703 KILLED / 3 COVERAGE_REJECTED / 76 INCONCLUSIVE retain their original identities. All executable independent suffixes and process cleanup were completed. Later exact-revision Hermes downloads completed with object/file integrity checks; per the user, slow successful download is not a product defect.

Canonical repairs: the existing shared coverage digest normalizes only legal empty branchesTrue Unknown/100 representations without changing input or dropping other fields. The 76 mutation evidence failures retain canonical test selections and the strict classifier: precise expected identities replace stale sets; valid counterexamples replace undefined Reranker and malformed ABSTAIN mutations; success assertions, immediate Promise observers and independently owned fixture cleanup replace bare exceptions and self-dependent cleanup. Remove the old thrownBy helper and obsolete fake-service throw sentinel. No production domain owner, safety check, fallback, retry or threshold changed.

The performance harness now records startup phase and sample identity, bounds stderr to 16 KiB, ignores unused stdout and observes bind rejection on both platforms. Source sample directories enter cleanup ownership before startup on both platforms. The 15000ms startup deadline, sample denominator and all import budgets remain unchanged. Historical R2 startup phase was not recorded, so its exact transient stall is not retrospectively proven. No startup-system redesign is claimed.

Focused mutation batches: patterns-a 15/15 KILLED; assertions-a 31/32 KILLED with one direct executeClaim bare-exception failure preserved; lifecycle-context 27/30 KILLED, including the repaired executeClaim case, with Context commit/decision, Claude prepare and checkpoint fake-clock failures preserved. Final-context-checkpoint reran those three and two affected selections: 5/5 KILLED. Together all 76 identities have positive baselines and target assertions, no unhandled/hook errors in accepted results, and matching restored hashes. The checkpoint case aligns imported node:perf_hooks time with fake timers and advances the existing bounded background cadence during cleanup; production scheduling remains unchanged.

Other associated checks: coverage checker 12/12 and real locked-Vitest two-directory coverage experiment PASS; startup/lifecycle/platform-owner tests 52/52 PASS; affected Core, Control Center, bridge and OpenClaw typechecks PASS; changed-source policy, formatting and applicable lint PASS. Document review verifies 76 entries, 14 untouched original artifacts/logs and desktop/output equality. Detailed log hashes and source inventory identities are in task outputs r2-repair-progress.json, r2-repair-validation.json and r2-repair-document-review.json. These are scoped working-tree proofs, not full-candidate or macOS results.

This commit must be paired with the next blueprint freeze before a fresh complete Windows R3 (platform 1+7 and local 17-stage denominator). macOS native validation, real model value and sustained usage remain independently unverified. No remote CI, real user profile/content, paid model, push, cutover or release action occurred.

## 2026-10-09 R3 complete results and coverage evidence repair

Frozen product e471106046a867a583b8c0337fe1a65b72ace75c / blueprint f527a85cefb3e8194f9741f8072a4f4dee19d106 completed the entire Windows denominator: platform preflight plus seven suites PASS; local 17 stages 16 PASS / 1 RED (coverage); E2E 138/138 with zero retries; performance 16/16 at unchanged budgets; full 782 adverse mutations 779 KILLED / 3 COVERAGE_REJECTED / zero INCONCLUSIVE or SURVIVED. All subsequent P6/static checks executed within the original global stage. Eight platform cleanup receipts and 155 local process receipts passed with zero active processes. Original R3 remains RED. Evidence: task outputs windows-audit-full-r3-final.json and its hashed evidence/log index.

The coverage failure was two stale reviewed test digests in scripts/critical-coverage-owners.v1.json after R2 assertion/fixture repairs: database-integrity.test.ts and database-checkpoint-process-drain-cases.ts. The actual modules passed 9 and 36 tests, respectively. Update only these two evidence hashes after semantic review; keep production digests, exact selectors, runtime platform selectors, and all checks unchanged. Associated validation: both SQLite files 45/45 PASS; coverage checker 12/12 PASS; all 32 alternate owners and 67 exact test patterns match current sources and actual R3 execution. A malformed PowerShell suite-array invocation ran zero tests and remains archived; corrected invocation passed. See r3-coverage-owner-repair.json and r3-coverage-owner-review.json.

The successor must run fresh full Windows R4 under a newly frozen product/blueprint pair. Mac native execution remains NOT_RUN; shared contract review and Windows execution do not sign Mac. No remote CI, real data/model, push, cutover or release.

## 2026-10-10 R4失败项关联修复（全量仍未闭合）

- 基于产品26276b480b1a8b1f7e0b2363031e954ac5913a63恢复施工。用户确认解除暂停；本次不改变R4原始15/17 PASS、2 RED事实。
- R4-02/R4-03：导出读取测试的64 MiB payload在200次变异读取下被spy保留，潜在12.5 GiB。现将该行为夹具约束为1 MiB，保留200引用及真实SQLite/返回内容/读取次数断言，移除强制64 MiB的旧架构测试约束。整组5变异KILLED，3文件84/84关联测试PASS；第一次遗漏旧架构约束造成的基线失败保留。
- 冷导入：性能测试进程增加固定大小的GC计数/总时长/最长时长、CPU/RSS/直方图统计及逐样本ordinal/时间日志，Win/macOS共用，原预算和采样数不变；没有新增产品状态或生产实现。关联52/52 PASS。
- 原backup-large前序和随后120冷样本均PASS，lag P99=82.733439ms、最大84.568447ms；此前260个诊断样本也未复现171ms，历史尖峰仍未定位，不能标已修复。未启动新全量。
- 精确日志/源摘要/原失败见本机工作输出r4-repair-progress.json及r4-source-after-backup-diagnostic.json（C:/Users/41480/Documents/Codex/2026-10-07/ge/outputs），大型测试产物位于D:/sapilume-audit-20261008；桌面审核及根因报告已同步。Mac原生、远端CI、真实内容/模型、push/cutover/release均未执行。

## 2026-10-10 R4文件准备调度的机制修复与关联验收

- 原SourceFileCommitService.prepareSpans按128段固定等待，10MiB/5121段交替对照产生40次timer等待。已在原owner替换为4ms实际计算时间预算、在段间让出；不拆原子事务、不改变正文/段落/哈希，无第二实现。4ms不是整次导入或单段同步工作的硬上限。
- 同机旧HEAD/新实现交替20对（另2对预热）：prepare中位616.376→38.437ms，等待40→2次、等待中位549.093→21.888ms；CPU中位均15ms，全部段落/哈希/正文一致。这是prepare阶段证据，不冒充HTTP全路径。
- 真实HTTP冷/热各120样本及原3次热预热全部完成：耗时P50为137.398/135.597ms，lag P99为55.733/60.779ms，最大lag56.683/62.745ms；原150ms及耗时/RSS/内容/响应标准均不变，两项PASS。原R4历史171ms尖峰具体归因仍未证实，不反写原R4失败。
- 正常关联三文件95项PASS；最终5组正常基线及7条变异全KILLED、原摘要恢复；最终Core类型检查、统一构建、7文件格式与6文件源码质量通过。首次便宜span变异超时已通过可控wait返回值修正测试；一次Core单独构建缺少development-executable前置失败，经统一构建补齐再串行运行。两次失败日志保留，未改阈值/分类。
- 证据owner：本机任务outputs/r4-span-repair-evidence.json、r4-span-preparation-ab.json、r4-span-performance-observation.json及桌面Sapilume-R4关联修复与性能验证-2026-10-10.md；原R4分母保持782，新加入2条调度变异的后续候选须冻结784。关联PASS不等于新候选全量PASS；Mac原生NOT_RUN。下一步冻结新的产品/蓝图配对，从零执行完整Windows分母。

## 2026-10-11 D-drive validation R1 and scoped tooling repairs

This task's R1 froze product `15e4175de8c1dc8ee2dc26bea15a972fddd9596a` and blueprint `e8ccdfb70b314c9c06068f0648d9680b0a737e0c`. The local aggregate completed all 17 stages: 6 PASS, 11 RED, no executor blocker. The independent unexecuted-tail collection completed 29 entries: 22 PASS, 7 RED. Full E2E passed 138/138; performance passed 15/16 leaves. Windows shared preflight failed its source denominator before execution, so its seven dependent suites remain prerequisite-BLOCKED. These are separate denominators, not an aggregate claim of Windows closure. Original logs, full browser/coverage artifacts, and findings are retained under `D:/sapilume-validation-20261010/evidence`.

The D Git distribution's `core.autocrlf=true` rewrote unpinned text inputs. Ten sampled failing inputs become byte-identical to committed blobs after in-memory CRLF normalization; all 71 alternate-coverage source/test/support hash bindings match their unchanged reviewed hashes under the same comparison. Multiline source assertions, mutation target matching, lock inventory, workflow checks, package applicability and restore classification share this cause. The canonical `.gitattributes` now pins automatically detected text to LF on both platforms, retaining the explicit Node-version and SQL text contracts. Real Git checkout tests cover both autocrlf defaults and unchanged binary bytes. Remove the obsolete CRLF CI comment and its per-reader conversion, rather than adding normalization to every consumer.

The isolated D Visual Studio installation already contains the exact pinned clang-format 19.1.5, but the formatter selector ignored `VSINSTALLDIR` and required the installer locator. The existing Windows selector now honors the explicitly selected absolute installation and fails closed if it is unavailable. Unselected Visual Studio discovery, Darwin xcrun ownership, and both exact version checks are retained. Tests exercise selected/unselected ownership, invalid selected roots, and the Darwin branch. Focused validation passed the complete source-quality gate, 25 native files, 13 source-quality tests, Windows lock/inventory/denominator contracts, platform static and standing checks, and 44 architecture tests. No production domain owner, threshold, worker count, retry policy or assertion denominator changed.

Two R1 architecture tests exceeded their existing 5000ms timeout, and Hive incremental P95/lag P99 exceeded their original 100ms limits. Subsequent diagnostic/scoped runs did not reproduce those failures; their historical causes remain unproven and they are NOT marked repaired. The user explicitly accepted retaining those unresolved classifications while starting a fresh complete round on a new frozen candidate after bounded diagnostics. No partial PASS cancels R1. macOS actual-machine verification remains NOT_COMPLETED by user direction. Source, tools, dependencies, profiles, caches, temporary data and evidence remain on D; existing Windows system components are allowed. Remote CI, real user profiles/content, paid models, push, cutover and release were not performed.

## 2026-10-11 D-drive R2 complete collection and scoped repair

R2 froze product `cc4e7ec033b04ab908559f54b7899c94d88b3633` and blueprint `420a4c7a8d1d05a5b959835d1da4dba617dcf603`. All collection completed before root audit or repairs: local 17 stages 16 PASS / 1 RED; four independent coverage/script supplements 3 PASS / 1 RED; Windows local shared preflight plus seven suites 7 PASS / 1 RED (Hermes). All eight platform cleanup receipts passed. Full E2E passed 138/138, performance passed 16/16, and global mutations produced 781 KILLED / 3 COVERAGE_REJECTED with all 784 targets restored. Subsequent P6/static gates passed independently. These local counts do not sign hosted CI or macOS.

Core coverage failed when the capability-case-evidence fixture randomly regenerated an already-frozen root. Production already supplies the generator's unavailable-root predicate; this fixture did not. Reusing the prior protocol seed deterministically reproduced all three fixture cases with CAPABILITY_CASE_GROUP_ALREADY_SEEN. The fixture now deliberately reuses that seed and calls the existing repository predicate, including before injecting the intended duplicate in the negative test. The obsolete random seed import is removed; production uniqueness and source-lineage rejection remain unchanged on Windows and macOS. Three related files passed all 25 tests, both ordinary and coverage-instrumented. A stale-build attempt and the partial-coverage global-percentage failures remain recorded; neither is reported as a successful full coverage gate. The missing Core coverage input caused the separate critical-coverage RED and requires fresh complete validation.

The task-only platform orchestrator incorrectly redirected PowerShell script streams around an in-process native Job Object owner. Native children inherited the outer OS handles; console logs were merged and two tool responses were truncated. Therefore R2 platform evidence cannot claim complete separate native stdout/stderr, despite independent workload/cleanup receipts. The D task harness now starts the unchanged canonical owner in a separate pinned PowerShell process with native stream redirection. A sentinel experiment proved separated streams and zero remaining owned processes. The original orchestrator and deficient evidence remain archived; this is not a product-process workaround.

Hermes native Context handoff failed with no receipt and only a CLIXML header. Ordinary and coverage-instrumented bounded replays passed, so the original cause remains UNATTRIBUTED_NOT_CLAIMED_FIXED. Its existing assertion now includes child closed/exit/signal state and elapsed time captured before cleanup. The 45000ms handoff wait, 90000ms test timeout and canonical process deadlines are unchanged. User choice on carrying this unresolved failure into the next full round is pending; no R3 has started. Source quality and full workspace typecheck passed after these scoped changes.

The two historical architecture timeouts did not recur in R2; no timeout was relaxed. The user's conditional relaxation applies only to those two cases after recurrence and inconclusive root audit, not to Hive or Hermes. R2 Hive incremental P95 was 8.7196ms and lag P99 9.854975ms at unchanged budgets; historical causes remain unproven. All task-owned paths remain on D, existing Windows OS components excepted. macOS actual-machine validation is NOT_COMPLETED. Evidence is under `D:/sapilume-validation-20261010/evidence`; no remote CI, real user content/profile, paid model, push, cutover or release was performed.


## 2026-10-12 macOS validation R1 and canonical repairs

R1 froze product `27ddd0fca19783cfdb084c4a05fd3ff31cad42e5` and blueprint `6ded92792b0edfc9dc22b2a153d1e9c0812b72ee`. The original local aggregate was 5 PASS / 1 RED / 11 BLOCKED because its Darwin root-test watchdog stopped at 15 minutes. All independently executable tails were collected before repair: 28 primary commands and 13 supplemental commands. Core tests and coverage reproduced seven directory-fixture failures; E2E was 124 PASS / 5 FAIL / 9 platform skips. All 16 performance leaves passed unchanged. P2 mutation preflight was 327 PASS / 1 FAIL across 328 groups, so no mutations ran. All seven P6 adverse gates passed. Critical coverage remained incomplete because Core coverage was missing and later browser runs superseded its execution artifacts. These independent results do not turn the original aggregate green. Native Mac execution was blocked at candidate admission before platform effects.

The seven findings and their canonical repairs are:

- MAC-R1-001, Mac-only candidate admission: the Mac runner now admits the latest P6 repair candidate with exact SHA/tree binding, retaining the original P6-07 and P5 paths and rejecting malformed repair metadata. Historical receipts remain unchanged.
- MAC-R1-002, Mac orchestration in a shared script: use the existing aggregate command budgets on Darwin as on Windows. Windows budgets and all product latency thresholds are unchanged. Candidate and dispatch regressions passed 20/20, including both platform branches.
- MAC-R1-003, shared directory test fixture exposed by macOS path aliases: canonicalize the temporary root in the existing fixture, matching the production realpath owner. The obsolete raw-path assumption is removed; fault injection and all production assertions remain. Related directory tests passed 65 with one platform skip.
- MAC-R1-004, shared UI language: replace internal transport/implementation labels in Garden and delivery feedback with user-facing localized text. Semantics and actions remain unchanged.
- MAC-R1-005, shared Hive empty/loading feedback: position its existing status before the canvas so it is visible in the initial viewport. Keep the canvas and accessible list. UI tests passed 622/622; three focused browser layout/accessibility cases passed after a clean rebuild, and current screenshots were inspected. An earlier source-fingerprint failure caused by formatting during execution remains recorded, not counted as PASS.
- MAC-R1-006, shared folder selector exposed by Mac native keyboard behavior: use one bounded navigation handler for native and large-tree controls. Preserve native selection, hierarchy labels, dialog search, and modified keyboard shortcuts. Remove the duplicated button-only handler.
- MAC-R1-007, shared route state: retain selected folder in the existing router query string with replace semantics, and derive untouched editor values from the canonical folder response. Replace the three unmount-sensitive selection/editor states with URL selection and a folder-keyed edit draft; no global cache or keep-alive wrapper. The E2E now waits for actual Garden mount and Sources unmount before going back, checks restored selection and name, and checks reload.

The final folder cluster passed 43 focused unit tests, full workspace build, and all eight real-browser cases covering deep/broad 100, 1,000 and 10,000 folders plus accessibility. Scoped source lint/format and diff review passed. Each change removes the superseded path in place; no second owner, fallback, recursive traversal or unbounded retry was added. Shared changes retain Windows-compatible DOM/router behavior; the prior Windows R3 proof signs only its original candidate, not this repaired one. The next step is a fresh complete local gate and exact-candidate Mac nine-cell execution. No current user profile/content, paid provider, push, cutover or release was used. Evidence and the full finding ledger are under `/Users/zhuwei/sapilume-mac-validation-20261011`.


## 2026-10-12 macOS validation R2 and follow-up repairs

R2 froze product `7672a197c07ebc901f1b4dc5386cffcf081f8ee3` and blueprint `b1dbc1f14e6a7eace1b072aa0aa71b6e91c82114`. The complete local aggregate finished 13 PASS / 4 RED / 0 BLOCKED. Root Core tests passed 3394 with 381 platform skips; UI passed 623. E2E was 128 PASS / 1 FAIL / 9 platform skips. All remaining independently executable tails were collected before repairs: four platform performance leaves, seven P6 adverse gates and final static invariants passed 12/12. Original aggregate failures remain failures; supplemental passes do not replace them. The full P2 mutation baseline could not admit five platform-mismatched target patterns, so its complete mutation denominator still awaits R3.

- MAC-R2-008, shared browser assertion: `8dda1a0e` updates the old AllowedInfluence label in the existing direct-cognition chain. All original behavior assertions remain; focused browser 1/1 PASS.
- MAC-R2-009, shared alternate-coverage bindings: `439fe26f` refreshes reviewed source/test identities for the five existing Garden owners. The changed GardenExperienceSections additionally binds its existing appearance test, now asserting both languages' statistics and permission link. Original four required test identities remain. Focused browser 5/5 and coverage-checker tests 12/12 PASS; complete candidate coverage awaits R3.
- MAC-R2-011, shared mutation catalog with platform-specific cases: `5b65fb79` includes Windows-only expected targets only on Windows. All existing active Darwin targets and all original Windows targets remain, with actual baseline pass-state comparison. The five behavior mutations were killed by their real suites. The runner, baseline strictness and mutation acceptance were unchanged; target-selection emulation is not Windows native proof.
- MAC-R2-010, non-Windows crypto baseline in a shared owner: `6b891c71` replaces the borrowed alias Buffer representation with one reusable native KeyObject. Allocation sampling and pinned Node 24.19.0 source inspection traced repeated HMAC Buffer brand checks through throwing/catching key-slot probes. Windows already uses KeyObject and its policy is unchanged. Baseline derived buffers still have explicit disposal zeroization; borrowed caller bytes remain unchanged. Archive format, KDF, AEAD, full corpus and every performance threshold remain unchanged. Three preliminary serializer experiments did not produce stable improvement and were fully reverted; no serializer, fallback, GC trigger or extra runtime path remains.

MAC010's unchanged 1000-source archive performance denominator passed three times with peak RSS 475103232 / 525647872 / 488423424 bytes, against 536870912 bytes; preparation p95 was 42.39 / 38.60 / 40.89 ms against 100 ms, archive round-trip about one second against ten seconds. The original R2 568229888-byte failure remains recorded. Focused format/semantic/origin/architecture tests passed 67/67. The complete portable functional gate then passed: bridge 13 PASS / 10 platform skips, Core 301 PASS / 36 platform skips across 34 files, UI 20/20, browser 5/5, all eight actual mutations killed, and toolchain contract tests passed. Reference-vector, cross-policy archive-byte equivalence, borrowed-key reuse and caller ownership, derived-key clearing, cancellation and failure cleanup remain exercised. Scoped format and diff review passed.

All eleven recorded findings now have local repairs and relevant passing checks. This is not a full new-candidate PASS: R3 complete local aggregate and exact-candidate native Mac nine cells remain required. Earlier Windows R3 signs only `27ddd0fc`; it does not sign this new candidate. Evidence remains under `/Users/zhuwei/sapilume-mac-validation-20261011`. No current profile/content, paid provider, push, cutover or release was used.


## 2026-10-12 macOS validation R3 and import-owner repair

R3 froze product `392f834f1f4f2622e66288ae5b924cd3c762e9f1` and blueprint `92ca41039acaa0c05e0f86ca91d105a4d03b0e27`. Complete local collection finished 16 PASS / 1 RED / 0 BLOCKED. Core passed 3397 with 381 platform skips; UI 623; E2E 129 with nine Windows-only skips. Coverage passed, including 30 alternate owners and two Darwin-not-applicable owners. The full P2 adverse denominator passed 576 behavior mutations and three rejected coverage-policy mutations; subsequent P6 and static gates passed. Performance passed 15/16 leaves; portable archive RSS was 555679744 bytes against the unchanged 536870912-byte limit. All four independently executable performance suffixes passed. R3 remains RED; earlier focused passes do not close MAC010.

On that same exact pair, native macOS 15.7.4 ARM64 passed all nine cells: shared preflight, Core lifecycle/search/safety, Control Center render/accessibility, and six native Agent integrations. Native browser execution passed 129 with nine Windows-only skips. Plan digest `sha256:1ebf2c0f6810bf6fc078369de531f00168e06bf245012362811cf7dda7846771`; dedicated temporary root and keychain were absent afterward, and launchd could not find the dedicated service. The native log SHA-256 is `417ebee6f7bafc25891169d519567ac60d4290d8d150d167cb59e5aa509c0fba`. This proves only the recorded isolated candidate and objects, not a successor, real profile, cutover or release.

All collection completed before the next repair. Diagnostics found all 37 observed SQLite connections closed with empty statement caches; phase comparisons separated archive and repeated-preview allocation. Serializer allocation experiments still exceeded the original RSS limit in fixed repetition groups and were fully reverted, including their temporary tests. No GC trigger, threshold relaxation, reduced corpus, retry admission or alternate serializer remains.

MAC010's shared dependency repair removes an unnecessary runtime edge: online restore imported a logging re-export from core-stack, and Windows restore also imported its startup failure class, causing platform-policy consumers to load the full Core composition. Both now reference the existing activity-log-support owner directly. CoreStackStartupFailure moves unchanged to the existing core-stack-contract; construction, root cleanup, Windows candidate retirement and tests use that one class. The old class and runtime re-export are deleted. No domain operation, protocol, key ownership, platform selector, startup/retirement behavior or archive algorithm changes. This helps isolated platform-policy consumers; it is not a measurement of total memory in a running user Core.

Associated validation: full build and workspace typecheck PASS; nine startup/restore/platform/lifecycle files 111 PASS / seven platform skips, including all 44 restore cases exercising Windows partial-candidate/fallback retirement. Original full portable performance passed five predetermined runs at 395083776 / 407470080 / 391315456 / 382451712 / 428310528 bytes, preparation P95 49.76 / 42.95 / 42.04 / 40.79 / 42.12ms and archive round-trip 0.98–1.02s, all on unchanged budgets. Complete portable functional gate passed: bridge 13 PASS / ten platform skips, Core 301 PASS / 36 platform skips, UI 20/20, browser 5/5, all eight mutations killed; toolchain checks and full source quality PASS. Diff review confirms one unchanged error identity, no stale runtime import/re-export and no new recursion, fallback or state owner.

These are scoped working-tree results. The next exact product/blueprint candidate requires fresh complete local and native Mac validation. Historical Windows proof remains bound to 27ddd0fc; shared logic tests are not current-candidate Windows native proof. Original failures and experiments remain under `/Users/zhuwei/sapilume-mac-validation-20261011/evidence`. No paid provider, real user content/profile, remote CI, push, cutover or release was used.

### 2026-10-12 macOS R5 collection and native dependency prerequisite repair

R4 and the original R5 aggregate on product `06377146bfc76de3e9125691444446748e532dd4`, blueprint `69d5bd5f19257c2816a5f5b8ee2b99254312d46f`, were interrupted at the user's explicit pauses. Neither is a completed 17-stage PASS. R5 root tests passed Core 3397 with 381 platform skips and UI 623; E2E passed 129 with nine Windows-only skips; coverage and its critical-owner checks passed. R5 performance was RED: 15 outer leaves passed and the platform-reliability leaf failed on portable restore confirmation/rebuild/handoff P95 2534.312ms against 2500ms (MAC-R5-012). Portable archive itself passed at RSS 379256832 bytes. An earlier progress statement that all performance passed was incorrect and was corrected after inspecting the aggregate receipt.

Collection finished before repairs. Same-candidate supplements passed the entire interrupted global-invariant stage and platform-reliability check, including 328 admitted baselines, 576 killed behavior mutations and three rejected coverage policies. The unexecuted package and diagnostics performance suffixes both passed independently. Native R5 passed seven cells then failed OpenCode (MAC-R5-013); the independent unchanged Cline tail passed all 43 tests. This is eight collected passing cells and one failing cell, not a canonical nine-cell PASS. Dedicated root/keychain/launchd cleanup was verified; original receipts and interruptions remain intact.

MAC012 diagnosis retained the complete corpus, three warmups, five samples and every threshold. The original isolated entry measured confirmation P95 2018.041ms. CPU profiling and temporary per-migration timing showed stable schema-creation work as the dominant confirmation cost, without an established removable defect; garbage collection was a small fraction. Three predetermined unchanged measurements passed at P95 1982.850 / 1994.472 / 1998.051ms and RSS 541310976 / 535560192 / 529547264 bytes. These observations do not explain away the original overrun or prove a performance fix. No migration, restore algorithm, sample count or budget was changed. All timing probes were removed; acceptance still requires the fresh full gate.

MAC013 is a Mac native-test prerequisite defect, not an established shared production adapter defect. The unchanged failure reproduced: the native OpenCode 1.18.18 process was still downloading npm dependencies while its 60-second handoff deadline elapsed, before the Sapilume plugin loaded. The installed native executable explicitly installs `@opencode-ai/plugin` during startup. A single-variable experiment copying a real, complete official SDK 1.18.18 installation made the original handoff and all 34 associated tests pass. The canonical Mac plan now binds the isolated prerequisite's package-lock SHA-256; execution checks its installation boundary and version. The test copies its real manifest, lock and node_modules into fresh isolated config directories, and makes native npm resolution offline. The real CLI, actual Sapilume plugin, Core exposure assertion and original 60-second handoff / 90-second test deadlines remain unchanged. No shared production or Windows source changed.

Associated verification: final offline native OpenCode cell 34/34 PASS, isolated root removed; plan regression first failed for absent dependency binding, then all seven scope tests passed. Workspace typecheck and full source-quality checks passed. Review found no new domain owner, runtime fallback, recursion or test skip. Deleted experimental paths: migration timing probes, hardcoded dependency-copy experiment and an ineffective native debug-agent preparation hook. None remains in the active source. README documents the real dependency prerequisite. Evidence is under `/Users/zhuwei/sapilume-mac-validation-20261011/evidence/mac012-*` and `mac013-*`. Fresh complete local and native Mac gates remain required; Windows proof remains bound to its historical candidate. No user profile/content, paid model, push, remote CI, cutover or release was used.


## 2026-10-13 macOS complete revalidation result

The tested product is `2bcc3af56302d2ef13f1c1a882dd0726f92f5f76`, tree `90a2dba226f7e5cfdb6eec2c22ae9f38dc68dc29`, with frozen blueprint `81f1fa141fe22f4002fa4605fcbabd0232075be8`. R7 completed the original `check:p2-06-local` aggregate with exit 0: **17 PASS / 0 RED / 0 BLOCKED**. Its original performance aggregate completed **16/16 PASS**, with no unexecuted leaves. The entire candidate remained unchanged during validation. This entry is an append-only documentation result, not a new tested behavior candidate.

- Root and coverage each passed Core 3397 tests with 381 platform skips, and UI 623 tests. Critical-owner coverage passed. E2E passed 129 tests with nine Windows-only skips. No new skips or reduced denominator were introduced.
- All 328 mutation baselines passed; the complete global-invariant mutation gate killed 576 behavior mutations and rejected all three coverage-policy mutations. All seven P6 adverse gates and the final platform reliability stage passed. Across the aggregate's separate mutation stages, 677 behavior mutation records were killed and three coverage-policy records rejected; every original/restored source hash matched. These counts include repeated targets in different stages and are not unique production defects.
- Portable archive peak RSS was 439861248 bytes against 536870912; preparation P95 45.265ms against 100ms; archive round trip 1027.127ms against 10000ms. Restore confirmation/rebuild/handoff P95 was 2057.979ms against 2500ms, total P95 2553.496ms against 3500ms and RSS 527220736 against 805306368 bytes. All original corpora, samples and performance thresholds remained unchanged.
- The same exact product and blueprint completed R6 native macOS ARM64 **9/9 PASS**, exit 0: shared preflight, Core lifecycle/search safety, full Control Center rendering/accessibility, Claude Code, Codex, OpenClaw, Hermes, OpenCode and Cline. Its full browser cell passed 129 with nine Windows-only skips. Plan digest `sha256:59f1b50077a52475402f751d5ec19398eaff61cd5a6eba4fc5efcc297061cc24`. Native versions: Claude Code 2.1.231, Codex 0.147.0, OpenClaw 2026.9.4, Hermes 0.20.0, OpenCode 1.18.18 and Cline 3.0.61; macOS 15.7.4 ARM64, locked Node 24.19.0 / pnpm 10.30.3. Dedicated temp root, keychain and plist were absent, and launchd reported the dedicated label absent. This native proof is reusable for unchanged R7 identity; no different behavior SHAs were combined.
- R7's 38 browser artifacts and 20 coverage artifacts were archived with SHA inventories. Garden Chinese/moon 1024px and Hive English/dawn 1440px screenshots were inspected: localized content and controls remain legible, and Hive's empty state is visible before the canvas. Full browser layout, accessibility, folder navigation/back/reload and performance tests passed; assistant visual review is not user visual sign-off.

R6's original aggregate remains **16 PASS / 1 RED / 0 BLOCKED**. MAC-R6-014 was ordinary Context enabled P95 16.541166ms above the original relative 11.109129ms budget. Both unexecuted P5 performance suffixes were collected and passed before diagnosis. Bounded diagnostics reproduced intermittent relative tails, but did not establish a Mac-only or shared production defect. Parent CPU measurements exclude the selector worker and cannot establish an environmental-only cause. Three predetermined alternate-order pairs produced one relative failure and two passes; stage instrumentation did not show a stable P5 cost increase. Temporary source probes were fully removed. No speculative code change, threshold relaxation, sample filtering or retry-to-green wrapper was added. One complete unchanged-candidate R7 revalidation passed: disabled P95/P99 11.188458/13.791292ms, enabled 10.695583/13.302333ms. MAC012's earlier restore overrun likewise remains recorded; R6 and R7 full restore gates passed. These are observed full-gate passes, not claims that either intermittent cause was identified and fixed.

Canonical repair review remains bound to the same 30 changed files. The final hash comparison found no drift; product and blueprint trees were clean before this documentation update. Superseded logging re-export/error class, duplicated folder handler and unmount-sensitive folder state were removed; serializer experiments, migration timing probes and ineffective native preparation hooks do not remain. No additional production recursion, unbounded retry, second owner or runtime fallback was introduced. Shared repairs retain Windows logic coverage; historical Windows native results remain bound to their original candidate and do not sign this one. Mac-native prerequisite/admission changes remain platform-specific.

Evidence root: `/Users/zhuwei/sapilume-mac-validation-20261011/evidence`. R7 raw log SHA-256 `5de70291af8589254e281a0b8099cda3d4dd95a2057a381a6397a916cbc68ee2`; R6 native raw log SHA-256 `6df04686ac98681aca35eeb89746a571c894d4565c283a97c13239330593ea29`. Exact receipts are `round-7-local-plan-receipt.json`, `round-7-performance-plan-receipt.json`, `round-7-terminal-result.json`, `round-6-native-plan.json`, `round-6-native-result.json` and `mac014-diagnosis-review.json`; the blueprint's Mac validation record indexes the durable receipt copies. All historical failed/interrupted runs remain available. Local checkout integration follows this docs-only result; no push, remote CI, actual user profile/content, paid provider, production signing, cutover or release is claimed.


## 2026-10-13 dependency security remediation

The desktop report freezes 45 alert locations. Six reviewed local repair commits from `ad0d5373` to `243b181ec1f46d0b1860fb5afa29c69cd4a47c7c` remediate 23 npm dependency locations; 22 Cline locations remain blocked by actual upstream parent constraints or an unreleased node-forge fix. Shared Fastify/multipart, MCP, TOML and build dependencies were updated through compatible parent ranges. Independent Windows Cline/OpenClaw frozen graphs and installer identities were updated separately; OpenClaw moved to the first patched compatible release 2026.9.9 in both platform contracts. Obsolete glob/nanoid overrides were deleted. No new override, runtime wrapper, provider removal, fallback or weakened threshold was introduced.

The tested behavior candidate is `243b181ec1f46d0b1860fb5afa29c69cd4a47c7c`. R1's original aggregate was interrupted by the user (exit 130) during global invariants and remains incomplete. Its stages 0–13 passed, including root/coverage Core 3399 PASS with 381 existing platform skips, UI 623 PASS, E2E 129 PASS with nine existing Windows skips, and the original 16/16 performance receipt. Stage 14 standing was RED: six dependency repair receipts were missing from the blueprint ordered repair chain. An earlier progress claim that standing passed was incorrect. The six canonical direct-commit identities were added without changing checker or product behavior; the subsequent standing command passed. Blueprint validation input changed only for this fact-record correction.

On resume, the complete global-invariant stage and final platform reliability stage each exited 0. All 17 local denominators therefore have passing segmented evidence on this same product candidate; this is not an unbroken aggregate PASS. Global invariants include 342 passing baselines, 593 killed behavior mutations and three rejected coverage policies across the main and seven P6 groups; final platform reliability killed three more. All source restoration hashes matched. The original standing RED and aggregate interruption are retained. The report and bounded evidence are `docs/dependency-security-remediation-20261013.md` and `docs/dependency-security-remediation-20261013-evidence.json`; raw logs are compressed in blueprint `04-P6执行证据/P6-07/dependency-security-20261013/` with digests.

Formal current-candidate macOS nine-cell and Windows x64 native proof remain unexecuted; historical native receipts do not transfer. Mac ordinary tests and isolated official CLI smoke passed. Cline's five repaired npm locations do not attest packages embedded inside its compiled Bun binary. No actual user profile/content, paid provider, push, remote CI, production signing, cutover or release was used. This entry records local dependency remediation and upstream blockers, not global vulnerability elimination.


## 2026-10-13 dependency candidate macOS native validation

After the user approved the exact plan, the unchanged clean product `9c2b2a91b4e6e25ab6e05ff7bc881eeb0c86e2bd` (tree `7e1a4aae207c6b9657b88b0a289eb1be76d813dc`) with blueprint `9c5f55812e3b9de6ad1d64d64b433918623de953` completed one uninterrupted native Mac run: **9/9 cells PASS, exit 0**. Plan digest: `sha256:dd40a356ce87426d6ae169eb04322eb7c81b0a54bba82cb3abab0ba2ca7b1ecd`. This supersedes the pending Mac disposition above; historical local gate interruptions and Windows boundaries remain unchanged.

| Cell | Passed tests | Existing skipped tests |
| --- | ---: | ---: |
| Shared preflight | 5 | 0 |
| Core lifecycle/search safety | 123 | 7 |
| Control Center rendering/accessibility | 129 | 9 |
| Claude Code 2.1.231 | 53 | 11 |
| Codex 0.147.0 | 85 | 87 |
| OpenClaw 2026.9.9 | 166 | 0 |
| Hermes 0.20.0 | 28 | 32 |
| OpenCode 1.18.18 | 34 | 0 |
| Cline 3.0.61 | 43 | 0 |

The runner used macOS 15.7.4 ARM64 (24G517), locked Node 24.19.0 / pnpm 10.30.3, separate official Agent installations and synthetic profiles. No source/test/threshold changes or new skips were introduced. Existing skips belong to shared suites' platform conditions; they are not additional native Mac cell passes or Windows proof. The browser cell retained all 138 cases, including nine existing Windows-only skips, real Chrome zoom, accessibility, 10,000-entry/depth folder selectors and 30,000-row pagination.

Cleanup was verified after exit: the exact temp root, dedicated keychain and plist were absent; `launchctl print gui/501/com.sapilume.core.test.dependency-20261013-r1` exited 113 with the service absent. The tested checkout remained clean. Raw log SHA-256: `4ffadd1de6ae936ac1dcfc43de07359f7d6d66643ac81c95417c37038c0e9780`. Plan, result, preparation/version records and compressed logs are archived in blueprint `04-P6执行证据/P6-07/dependency-security-20261013/`.

This entry records exact-candidate Mac verification. Windows x64 native remains unverified; all 22 Cline upstream blockers remain open, and npm graph repairs do not attest dependencies embedded in the compiled Cline executable. No actual user profile/content, paid provider, push, remote CI, production signing, cutover or release was used. No production paths were replaced in this verification-only slice, so the old-path deletion ledger is not applicable.


## 2026-10-13 补录：2026-10-11 D 盘 Windows R3 结果

本节补齐产品记录中 D 盘 R2 与后续 macOS 记录之间遗漏的结果。来源是独立蓝图 `04-P6执行证据/P6-07/p6-d-drive-r3-windows-result-20261011.md`（本次只读核验蓝图 HEAD `dbefda77c05b7c9f19796a078b6a2536dddb64c9`）。蓝图位置和获取方法见[架构导航](architecture.md)。这是历史事实补录，不是本轮重新执行的测试。

R3 于 `2026-10-11T13:09:20.227Z` 完成，固定产品 `27ddd0fca19783cfdb084c4a05fd3ff31cad42e5` / tree `dc467de2a1c7844b78d156340ddb589d5b7b7380`，蓝图输入 `5c4486347ca2346ecf50cc349b87be4022df9ef5` / tree `2857b58343747ac7e56c669fad3b1c0f45e5b2d5`。R2 后用户已针对未归因的 Hermes 失败明确批准完整 R3；R2 节中的“等待选择、未开始 R3”保留为当时事实。

- Windows 本地完整门：17 PASS / 0 RED / 0 BLOCKED；独立补充 5 文件、18 测试 PASS。
- Windows **本地** shared preflight + 七个 suite：8/8 PASS；八项清理回执均通过，24 项 stage 回执校验通过，无残留受管进程。
- E2E 138/138、根 coverage、performance 16/16 通过；490 个 baseline group 通过；784 项变异包含 781 KILLED、3 COVERAGE_REJECTED，全部恢复。后续 P6/static 门纳入同轮完整执行。
- 原始结果索引 `D:/sapilume-validation-20261010/evidence/round-3-result.json`，SHA-256 `17b1ab9188b0fc9e500db6ff8c0c7013a4d0f08bdc735d935e4ae5778b49c06e`，报告记载其索引 197 个证据文件。本次读取已归档报告，未在 macOS 上重新校验异机原日志集合。

R1 的架构 timeout/Hive 波动及 R2 Hermes handoff 失败仍为 `UNATTRIBUTED_NOT_CLAIMED_FIXED`；R3 未复现不能证明根因已修复。原预算、失败和 R2 日志不足保持不变。该结果只证明 `27ddd0fc` 的 Windows 本地候选，不代签之后的 macOS/依赖修复候选，也不是 hosted CI；当时 macOS 为 NOT_COMPLETED、hosted CI 为 NOT_RUN。真实用户、付费模型、cutover 和 release 不在该验收内。

来源报告还记录了验收结束后单独授权的 main 快进与 GitHub push；这不改变 R3 的冻结输入，也不向当前文档任务授予 push 权限。


## 2026-10-13 蓝图与代码语义对齐修复候选

用户要求先核对设计与真实代码、列齐问题、逐项修复并本地提交。冻结输入是产品 `dd0827e6bf9e5b03a1f54c06fd39807a2a872300` / 蓝图 `a8b57c788614ee92c318d35a62e89e90686c1b67`。完整清单、原始审查和验证过程见 [设计/代码审查](audits/20261013-design-code/README.md)。最初 11 项，沿 portable 预览追踪补列 FND-04，共 12 项；补充回归发现的跨消费者遗漏记录在各原问题下。

修复回到现役 owner：目录预览复用 native 有界无跟随扫描，口令按规范 NFC 后派生；当前档案报告 Connector 16。生成 TASK_METHOD 支持七节点前向图、条件分支和按步恢复，沿 Action/Context/SE 原调用链执行，EV 预先冻结重复策略和预算包络。CG 新增用户明确纠正经历归属的事务，保留 AC 执行与独立经历身份，反馈与复盘绑定当次关联。浏览器未知命令重放冻结的 exact payload；自主设置先重读再审阅。Schema 0061/0062 为前向迁移，不改写原迁移。

旧路径删除：目录预览 path-based 全量枚举被原 native 扫描取代；TASK_METHOD 四节点连续编号假设、固定输出/观察编号和无消费者 nested reserve/commit 方法退役；页面丢失响应时生成新 ID 或用新 revision 重写旧请求的路径删除。历史 portable 14/15 格式读取是档案兼容，不是恢复旧 Connector 生产双轨。

本节记录修复候选，不宣称完整根门、当前候选原生平台或真实模型效益通过。针对性检查与完整本地验收分别在审查报告结算；先前候选的 Mac/Windows/依赖回执不能代签本次行为改变。所有模型验证使用合成输入与模拟服务；本轮未授权 push、付费模型、真实用户内容、原生 Keychain/launchd 或远端 Windows/CI、cutover/release。


### 2026-10-14 对齐修复本地结算

上述 12 项对齐问题及验收追加的 9 项根因组已修复，完整问题/删除证据/原始失败与后续验证范围见同一审查报告末节。生产行为最终改变为 `b3da4875f3623a422f2edf7ccf6dd9f1f1162cc4`；后续仅验证摘要、变异定位和测试 source alias 修复，最后验证候选 `424f13a4a7a9219765b6c0ca37250b20c788c525`。R2 完整本地门为 15/17，剩余验证问题经完整 E2E/coverage、通用及 P6 变异与最终 alias 聚焦检查分别闭合；不拼接不同 SHA 为一次完整 17/17。精确原始回执在蓝图 `04-P6执行证据/P6-07/design-code-alignment-20261013/`。当前原生平台、真实模型/用户、cutover/release 边界不变，本轮仅本地提交。

## 2026-10-14 Node / dependencies / Agent compatibility maintenance

Input product `164d6594410187ab9551757a3340324a2d9023a3`, blueprint `e732a8c21b041732e29b81ce7666087aafba4fb0`. User authorized compatibility review, implementation, related validation and local commits, including macOS and Windows x64. Work is isolated on `codex/node-forward-compatibility`; the paused export-retirement changes remain in the original checkout.

The runtime and Agent admission owners now use supported release ranges instead of historical exact-version ceilings. Existing installations retain their own exact runtime identity. The dependency consumers were migrated for TypeScript 7 and native pnpm 12, including an explicit node-gyp build dependency; package-manager calls preserve argv without a shell and Windows Job Object cleanup. Build receipts bind Node/ABI/platform/architecture. No permission, deletion, history-fidelity or build-budget thresholds were relaxed.

Inventory, official-source observations, removed paths and validation boundaries are maintained in [the compatibility audit](audits/20261014-runtime-dependencies/README.md). The implementation candidate is prepared for final ordinary tests on Node 26.11.1 / pnpm 12.13.0 and focused Node 24.21.0 verification. Earlier failed attempts remain recorded there; this entry is not a new full aggregate, Mac 9/9, Windows 8-cell, latest-Agent native or release PASS. The formal reference toolchain and historical native receipts remain distinct from compatibility admission.

### Compatibility maintenance validation completion

Main repair `74f069f90ff6051bb0d1587240861f4144329296` / tree `4c0eb626f90569b35612d48a9ef3c91447ec728e` completed the ordinary root `pnpm test` on macOS ARM64, Node 26.11.1 and native pnpm 12.13.0: 4,495 package tests passed, 432 platform-conditioned tests skipped, zero failed; build-contract 45/45 and development-executable 2/2 also passed. This is the ordinary root test denominator, not a 17-stage aggregate or native platform gate.

Follow-up `6362820445bd531e1e420eb95e34d9ca237f9204` / tree `18b4132296ef21084061ec9152aacd463d740cac` changes only the mutation runner/tests and launcher integration fixture. Node 26.11.1 and LTS 24.21.0 each passed build-contract 45/45 and the same 16 Core files (155 passed / 4 platform skips), with builds, typechecks and exact-runtime relocation checks. The published reference Node 24.19.0 / pnpm 10.30.3 also passed frozen installation, build, typecheck and build-contract 45/45 through its own verified runner. Final platform checks killed 303 static and 3 behavioral mutations; static invariants and source quality passed. Ordinary full-root results remain bound to 74f069f9 rather than being relabeled as another full run on 63628204.

The [audit](audits/20261014-runtime-dependencies/README.md) contains the issue/remediation list, 31 dependencies across 66 declarations, current six-Agent official-interface observations, failed attempts and precise remaining boundaries. Windows x64 native/shared-preflight/eight-cell evidence, macOS x64, current six-Agent native handoff, Mac 9/9, real-user/model benefit, cutover and release remain unverified by this maintenance. The paused export-retirement work and original checkout remain unchanged. Product and blueprint changes are local; no push or main checkout merge was performed.

## 2026-10-14 兼容性第二轮根因修复候选

用户再次要求覆盖依赖、六 Agent 最新正式版本的向上兼容、macOS/Windows x64、根因修复、复审、关联测试、本地提交和完整门禁。输入产品 `506708e1e2416487d436886380491a481175f0a7`，原蓝图 `ccce2af91973060f0d4c88429f2238cfa53e812a`；原生定义维护设计输入已本地提交为 `b1eb5a533842962e7931cce85f58e1b6114c48da`。完整问题、修复建议、实际消费者、删除清单与失败记录见[重新审查](audits/20261014-runtime-dependencies/reaudit.md)。

十个根因组包括 Cline 合成 user/真实 afterRun、Hermes exact turn 配对、完整正式版本判断、OpenClaw 数字修订与 Windows SDK 入口、OpenCode dataDir、两平台 Hook 字面参数、Hermes Python 运行要求，以及已安装定义/资产的 receipt-authenticated REPAIR。普通 D/F pair swap 保持原外部资产合同；修复继续复用原 store/artifact/action 与权限边界，不建第二状态机。依赖 latest 复核仍为同一 31 项；版本准入没有最新样本上限，原生样本和正式工具链身份保持独立。

候选前相关验证：完整构建、类型检查、源码质量、全局不变量通过；扩大 Core 关联 1,360 PASS / 249 条件 SKIP / 1 清单遗漏 FAIL，修正后相关 5 文件 22 PASS / 1 Windows 条件 SKIP；Cline/Hermes bridge 全量 38 PASS，脚本 21 PASS。静态平台检查的 Codex 旧锚点同步到新字面参数 owner。此处不宣称一次完整门 PASS，精确候选提交后执行新版 Node 相关链路和正式 17-stage 门禁，再追加实际结果。原主 checkout 三个暂停中导出生命周期文件未变；未 push、未合并 main、未使用真实用户 profile 或付费模型。

候选冻结前平台反例补充：303 个静态反例及 3 个实际行为反例全部被拒绝，baseline 通过且 source 恢复；源码质量和类型检查最终复跑通过。直接调用时缺少 npm_execpath 的前置错误保留，使用本克隆验证入口后闭合。


## 2026-10-14 兼容性完整 R2 与原生准备后续修复

产品 1b07f2f8 / 蓝图 ebba2eb0 的完整 17-stage 为 14 PASS / 3 RED / 0 BLOCKED，原回执保留。普通测试/全局不变量的两个架构拒绝与 contracts 覆盖缺口已修；实际 Hermes 0.22 原生准备进一步复现 release tag 缺失及多行版本输出拒绝，已在安装 owner 和 probe 根因修复。删除当前 Codex 过时 version-pinned 限制，更新六 Agent Mac 验证样本。UI 全包覆盖发现的错误分支缺口补充交互测试，阈值不变。完整问题、删除与证据见 [复审记录](audits/20261014-runtime-dependencies/reaudit.md)。

本轮后续关联检查：完整构建、Core 45、UI 全包 637/coverage、构建契约 45、类型检查、源码质量、307 static / 3 behavior mutations 均通过。新候选完整 17-stage 和 Mac 原生九格待执行，不继承旧 SHA 的 PASS。Windows 原生由用户明确暂缓，记 NOT_RUN_USER_DEFERRED；主 checkout 暂停中的导出生命周期修改保持独立。尚未接入真实 profile、付费模型、cutover 或发布。


## 2026-10-14 Mac 原生门的导出夹具根因修正

Mac R1 在 5acd9f5b / c9e2b62 上为两格 PASS、浏览器一格 RED、六 Agent 未运行；浏览器 128 PASS / 1 FAIL / 9 Windows 条件 SKIP。导出成功夹具删除了私有父目录，在 TMPDIR=/tmp 时触发正确的公共可写目录拒绝；最小探测确认 `/tmp` 与 `/private/tmp` 均被拒绝。成功与碰撞夹具改为保留私有父目录下的子目标，不变更产品防护。完整构建后导出浏览器 3/3、Core 47/6 平台跳过、类型与质量通过；首次漏重建的执行器拒绝保持 RED。详见兼容性复审记录。独立 Keychain、launchd 和临时根已清理；原主目录生命周期修改未动。


## 2026-10-14 最新 Agent Mac 原生兼容根修

Mac R2（473fa2b / 106bff0）为三格 PASS、Claude RED、五格未运行；随后独立原生检查发现 Hermes 与 Cline 两条失败。修复 Cline 编译宿主的 connector-only Keychain 身份解析、Hermes 新增 JSON 元数据的向前兼容与 macOS 回滚清理/错误保留，并更新 Claude 交互输入和 Hermes 合成 provider 夹具。官方 Hermes 0.22 独立 PM/launcher 完整准备替代仅凭 venv/version/list 判断安装完成；产品权限、超时、覆盖阈值与原生 surface 不放宽。

复审及定向结果：完整构建、Core 42/31 平台跳过、类型、质量通过；Claude 原生53/11、Cline43/0、Hermes29/31通过。Codex/OpenClaw/OpenCode 的先前独立原生通过仍绑定473fa2b。详见[审查与原始结果](audits/20261014-runtime-dependencies/reaudit.md)；下一步提交后按同一候选重跑 Mac 九格及完整17-stage，不把这些定向结果拼接成完整 PASS。Windows 原生按用户决定暂缓，其 Hermes 验证安装前提需在恢复时补齐；原目录暂停中的导出生命周期修改未动。


## 2026-10-15 Mac R3 新 profile 准备根因修正

Mac R3（da71cd61 / 8dac49c）六格PASS，Hermes版本前检RED，两格未运行，所有专用系统对象已清理。Hermes 0.22的metadata命令不初始化全新data root；官方插件列表命令准备后，同一profile版本探测成功。现役计划显式登记该准备argv，原生前检统一按准备→精确版本顺序执行；保留30秒准备/15秒版本预算和失败即停，没有修改上游或产品Agent适配逻辑。此前定向Hermes29项业务PASS与其versionExitCode=1分别记录，不能当完整前提通过。

完整构建、质量、三种Node各9项脚本回归通过；真实隔离Hermes29/31条件跳过、OpenCode35、Cline43通过，全部版本检查退出0。问题、原失败、对比复现和修复后回执见[复审记录](audits/20261014-runtime-dependencies/reaudit.md)。待提交后完整Mac9/本地17验收；Windows实机继续由用户暂缓，主checkout暂停中的生命周期修改未动。


## 2026-10-15 完整 R3 检查清单同步

候选66282ccd/蓝图d31407b的Mac R4九格全部通过，独立系统对象清理完成；完整R3为15 PASS/2 RED/0 BLOCKED，普通测试4451/431条件跳过、浏览器129/9、性能16/16、全局门通过。失败来自critical coverage四处旧摘要与平台检查旧内联版本调用锚点。逐项复核真实执行证据后更新摘要；平台检查沿现役probe调用链，补四项绕过反例，未改变产品行为、阈值或分母。

关联完整构建、21项契约、质量与平台门通过（311 static/3 behavior反例均被拒绝）；首次引号格式拒绝及原完整失败保留。具体根因、删除路径和回执见[复审记录](audits/20261014-runtime-dependencies/reaudit.md)。后继候选待完整本地17与Mac9同提交重验；Windows原生用户暂缓，主checkout导出生命周期修改仍暂停。


## 2026-10-15 兼容性候选完整验收

代码 `4deaf0476dac561cdc912752ba1fe7b9dc461a0d` / tree `112b753dcc911cd95d5a398e9210aecc079105d1`、蓝图 `5edc4b92ec2273b90606130ad2f60178fb0df4a5` 完整本地17/17、性能16/16、同提交Mac原生9/9全部PASS；普通4451/431条件跳过，浏览器129/9 Windows条件跳过。六个本轮最新正式Agent样本原生通过，独立Keychain/launchd/临时资料清理完成。最终同提交Node26.11.1与24.21.0/native pnpm12.13各9步骤关联矩阵通过，随后参考工具链恢复与质量通过。具体分母、官方样本、旧失败及当前原始回执见[最终审查结算](audits/20261014-runtime-dependencies/reaudit.md)和[机器摘要](audits/20261014-runtime-dependencies/final-verification.json)。

当前记录后继仅文档，测试继续绑定原代码候选；Windows原生用户暂缓、macOS x64未实测，主checkout人类可读导出生命周期仍暂停。兼容性证据支持受控Mac试用，尚不批准日常主环境切换或正式发布；未合并main、push或读取真实profile。


## 2026-10-15 导出关闭／在线恢复与 Agent 交付链路维护

在兼容性后继80bc9146上恢复本轮生命周期任务。确认并修复：baseline漏排空人类可读导出及fail-fast关闭、资源未退出便释放实例锁/清理凭据、在线恢复暂停/部分退役失败恢复错误、失败候选丢失资源及不安全文件回滚；三个长驻Agent插件删除Context正文缓存，每次实际注入走现役Core exact replay。其余三个Agent对应路径未发现同类正文缓存。旧架构测试和反例中“Mac不得停止导出”的错误约束同步删除，Windows checkpoint owner保持独立。

源码复审、完整构建/稳定runtime、类型/质量、生命周期124 PASS/8平台跳过、三插件65 PASS/4条件跳过、另三桥接包、判断/交付/架构53项、导出退役7反例、浏览器认知/可见性8项关联验证通过。失败过程及清单见[本轮审查](audits/20261015-export-agent-chain/README.md)。新增Mac原生用例验证本地合成provider的输入与可见终端输出对照，尚待原生执行，不代表真实模型收益。下一步固定候选，跑完整本地17-stage及同提交Mac9；Windows原生仍用户暂缓，不push、不读取真实profile，不作主环境切换结论。


## 2026-10-15 Mac 原生复跑发现 OpenCode 同轮多调用缺口

d787d9ee/150fa0aa完整本地17/17、性能16/16通过。Mac R1分页DNS失败；网络恢复后未改源码关联3/3及R2界面129/9通过，原失败保留。R2前六格通过、Hermes准备超时；同30秒预算的分段Hermes和Cline通过，OpenCode主回复输出断言失败，不能标九格PASS。详见[原生跟进](audits/20261015-export-agent-chain/README.md)。

原生证据确认标题生成先消费一次性Context引用，主回复缺失Context；修复OpenCode现役turn引用生命周期，每次模型transform精确replay，首次通知，换轮/拒绝/失败清除，不缓存正文。删除一次性消费假设及重复未消费处理，新增多调用/撤权/下一轮失效回归，保留原生可见输出断言。关联全包28 PASS/4条件跳过、构建/类型通过，新候选待质量及完整验收；旧代码结果不代签。Windows原生仍用户暂缓，不push、不读取真实profile。


## 2026-10-15 导出与 Agent 链路最终验收

代码aab4aa97 / tree78f9992c、蓝图2585356，macOS15.7.4 ARM64：完整本地17/17、性能16/16、同候选完整Mac9/9全部PASS；普通4477/431条件跳过、浏览器129/9 Windows条件跳过、完整覆盖率及关键覆盖30个owner通过。六Agent原生均通过，OpenCode授权时主回复获得Context并显示合成输出、撤权后无私有Context的双路径通过；未放宽30秒Hermes准备预算或原生断言。专用Keychain/launchd/临时资料清理完成。完整清单、历次失败和机器回执见[最终审查](audits/20261015-export-agent-chain/README.md)。

后继仅归档文档，不改签受测代码。证据支持受控Mac ARM64试用；Windows原生用户暂缓，macOS x64未实测，真实模型收益及14日/100任务待实际使用积累。原主checkout暂停差异保留；未合并main、push、访问真实profile、cutover或release。


## 2026-10-16 实际运行与跨 Agent 链路有界审核

以产品 b450e4e4、蓝图 e98e4236 为基线，在 `codex/runtime-chain-audit` 审核实际运行入口、状态与信息消费者。确认并修复 OpenClaw 错会话终态提前消耗正确轮次、失败原生结束漏传停止观察、Cognition 同幂等键改变输入/调用者仍误回旧命令三项。只改两个现役生产 owner 文件；删除旧捕获方法与不完整重放判断，无协议/schema/第二状态来源或临时生产 wrapper。复审、根因、位置、RED→GREEN、覆盖缺口及标准见[完整审核](audits/20261015-runtime-chain/README.md)。

关联 Core 543 PASS/20 条件跳过，六 connector + shared bridge 305 PASS/51 条件跳过，UI 48 PASS，Context/Run 原阈值性能 8 PASS，系统 Chrome 155.0.8059.84 浏览器原测试两项 PASS，回执 candidateUnchanged=true、无 unhandled error；合计 906 PASS/71 条件跳过。构建/稳定 runtime/类型/源码质量/静态不变量通过。六到六新集成测试覆盖 36 组合，使用合成模型、真实 Core/SQLite/Context worker 和现役 REMEMBER 命令；验证来源、接收身份、原文不外泄、跨身份 replay 拒绝及 B 撤权不影响 C。

默认 Playwright Chromium 1248 缓存缺失、官方下载 TLS 重置，原命令 2 failed 按环境前置 BLOCKED 保留；不宣称默认浏览器门 PASS。系统 Chrome 首轮 reporter 因构建后文档改动拒绝候选，重新构建后同断言完整通过。没有修改测试阈值、重试或 checker。最终原始日志与文件 hash 见[验证清单](audits/20261015-runtime-chain/verification.json)。本次不是完整 17-stage / Mac 九格；其他五 Agent 等价原生输入到可见输出对照、真实收益/用户观察/长期使用仍有证据缺口，Windows 原生继续用户暂缓。历史 aab4aa97 回执不代签本次；无 push/main 合并/cutover，主 checkout 暂停差异保留。

## 2026-10-16 链路验证补齐与自进化续审

基于产品 f1ad30cd、蓝图 5b49d1a3，用户授权完成范围内修复、关联验证及两仓本地提交，完整根门和 Mac/Windows 原生执行明确暂缓。六 Agent × 两平台现役 native 测试均补齐完整 Context 模型输入、对应新回复在 stdout/PTY 可见、撤权新会话基线对照；删除旧 Mac OpenCode 重复 provider，统一使用仅测试的有界三协议 fixture。十二个文件通过类型检查，fixture 11 条验证随 Core 关联套件通过；原生执行没有代签。默认 Chromium 1248 官方下载已成功，原两条关联浏览器测试在默认配置通过。

真实远程合成实验发现统一 Chat parser 将合法 HTTP 200 的空 `system_fingerprint` 当错误，影响 Cognition/Context/Evolution 共用入口。原 owner 接受空 optional metadata 并归一为 null；模型身份、业务 schema、refusal/tool/length 与字段长度约束保留。旧实现回归 2 FAIL/29 PASS，修复后 31/31 PASS。DeepSeek-V3.2 的实际 Core 跨 Agent 实验 5 次 HTTP 200、5123 已知 tokens，无 Context→有 Context→撤权得到 UNKNOWN→BETA→UNKNOWN。Qwen3.8 超时与 Qwen3 Instruct 的越界 relation 引用失败分别保留，不能把一次成功推为所有模型兼容或普遍收益。

追加自进化审核覆盖事实诊断、精确权限、候选/训练/独立评估、学习方法固定 24 比较、资格/激活 CAS、新 TASK/输出消费者、反馈回退、暂停/撤权/删除/重启/恢复与费用预算。没有确认需另改生产路径的新问题；授权游标疑点由现有 grant digest 重置机制排除，并补一条完整权限变更回归。工程模拟和 mock scorer 不作为真实 L2/L3 证明。

构建、稳定 runtime、全 workspace 类型、质量和静态不变量通过。按各命令分别计：Core 22 文件 265 PASS/1 付费条件 SKIP；六 Connector+bridge 305 PASS/51 条件 SKIP；Evolution/Action 等 55 文件 311 PASS/1 Windows 条件 SKIP；其余自进化跨模块边界 11 文件 45 PASS；默认 Chromium 两条原链 + 三条自进化链 PASS；P6 Core/浏览器性能各 1 PASS，1000 条负载及原阈值/200%/400% 缩放通过。不同命令有交叉覆盖，不相加冒充全量门。证据、复审、删除清单、执行命令、源文件 hash 和剩余真实证据见[续审文档](audits/20261016-chain-completion/README.md)及[验证记录](audits/20261016-chain-completion/verification.json)。

本轮仅一份生产文件变化，其余为测试及文档；无新 owner/schema/调度循环/生产 fallback，无真实 profile/内容访问。14 自然日/100 合资格任务、已学能力跨三日五次新任务复用及真实 L2/L3 收益仍无归档实证，不能在修复会话中制造自然时间或用户反馈。完整根门、Mac/Windows 原生按用户要求未运行；未 push、未合并主 checkout、未 cutover/release。主 checkout 的原暂停差异保持不变。


## 2026-10-16 完整门与六 Agent 原生输入／可见输出验证修复候选

以 d597fa90 / 蓝图 9aca5f15 执行完整本地门：16 PASS / 1 RED / 0 BLOCKED，普通 4504 PASS / 432 条件 SKIP、浏览器129/9 Windows条件跳过、性能16/16、覆盖率通过。全局变异正常基线328通过，579项中575 KILLED、3覆盖策略拒绝、1 INCONCLUSIVE；后接七个P6子门及末尾静态检查未执行。唯一异常是新增空元数据模型身份回归未登记进原变异期望失败集合，旧三协议与新断言均正确拦截变异；现役清单追加精确参数名称，分类器与生产身份校验不变。

Mac R1 前五格PASS、OpenClaw RED、后三格未运行，原回执保留。OpenClaw原生完整提示超过夹具声明的8192窗口；无Sapilume插件的官方gateway/agent对照同样发送前溢出，单独改窗口32768后发送53271字节合成请求并显示新回复，输出上限1024不变。Mac/Windows两份原生夹具原位修正声明，保留完整提示、超时、Context/可见新响应/撤权断言及provider请求上限。原批准计划内Hermes/OpenCode/Cline另做3/3诊断子集，不能拼成九格PASS。专用系统对象两次均清理完成。

复审及关联验证：完整构建、类型、质量、分类器11项、模型/fixture42项通过；实际身份变异由四个目标断言杀死并恢复文件。独立命令遗漏npm_execpath和临时selector引用旧TypeScript路径的调用错误已定位、更正并保留，不修改生产路径。具体问题、证据、修复/删除范围、验证标准见[本轮报告](audits/20261016-full-native/README.md)。仅三个测试/门禁文件与证据文档变化，无生产逻辑或性能阈值变化；后续在精确修复候选运行完整受影响全局门和Mac九格，不把旧候选结果改签。Windows原生仍用户暂缓，未push/main合并/真实profile访问/cutover。


### 2026-10-16 修复候选 Mac 内存夹具边界复核

`0833685d` / 蓝图 `fcb67447` 的完整受影响全局门通过：149 adverse behavior 文件、328 正常基线、579 变异（576 KILLED / 3 COVERAGE_REJECTED），七个 P6 子门再含 14 基线 / 17 变异，最终静态、平台可靠性、standing 均通过；不是新 17 阶段全量聚合。同候选 Mac 九格为 1 PASS / 1 RED / 7 NOT_RUN：QuickJS 顶层大数组 OOM 用例被合法 RSS 保护先终止。原始回执保持 RED，隔离 Keychain/launchd/临时根已清理。

根因与证据见 [F3 审核记录](audits/20261016-full-native/README.md)：原输入同时触及 guest 堆和 RSS 保护；临时 5ms 诊断采样捕获 270123008 字节 RSS、3.124ms 终止；正常 100ms 采样 140 次 OOM 不足以排除这个竞争。原位替换共享测试表的顶层/函数内两处输入为固定 64 MiB 单次 ArrayBuffer 分配，保持唯一 OUT_OF_MEMORY 断言和所有生产限额、时限、采样不变。0 生产文件变化，旧两处大数组路径删除，无 wrapper/fallback/retry。

差异复审、构建、类型、源码质量通过；原失败格关联 124 PASS / 7 条件 SKIP，移除 guest 堆限制的实际变异被两目标断言杀死，现役 P6 runtime 3/3 变异通过。修复后的精确候选完整受影响门与 Mac 九格待执行；Windows、真实模型收益、长期使用、cutover/release 不代签，不 push，主 checkout 暂停差异未动。


### 2026-10-16 同候选受影响门与 Mac 原生九格闭合

精确受测产品 `90c0b47475ac7b93fea95b2408475371e15c94fb` / tree `352e07bca6aed6ba70a6d23881b5c0157d6d8a42`、蓝图 `eadd4c113cf189a5454f749e104eb7c6ef100254`，macOS 15.7.4 ARM64，Node24.19.0/pnpm10.30.3。构建、stable runtime、完整受影响全局门（149 adverse behavior 文件；328 基线、579 变异：576 KILLED/3 COVERAGE_REJECTED；七个P6子门再含14基线/17变异；最终静态）、平台可靠性及standing全部PASS，变异目标全部恢复。

同一干净候选的 Mac 九格连续9/9 PASS，计划 `sha256:9fadb127f6c71822cbd51d4adb148c995f804c3475f72bd0451400d863d99ead`。六个官方原生Agent均通过实际主模型精确Context输入、对应新用户可见输出、精确撤权后新会话无Context且有新基线回复。界面129 PASS/9 Windows条件SKIP，30000与300000条分页通过；Core124 PASS/7平台条件SKIP。隔离临时根/Keychain/plist消失，launchctl print113，未读真实profile或付费模型。详细分母、原始日志及原生版本见[最终审核报告](audits/20261016-full-native/README.md)。

d597原17阶段16 PASS/1 RED和前两次Mac RED均保留；本轮最终结论是90c0b474完整受影响门与原生九格PASS，不拼成一次17/17。后继提交仅归档报告和证据，原测试身份不变。三项根因均为现役测试/门禁输入，0生产改动；全部旧输入原位删除，无wrapper/fallback/重试或阈值放宽。Windows原生暂缓，无push/main合并/cutover，主checkout暂停差异未改。可进入受控Mac ARM64试用；真实收益、14日/100任务、无人值守和发布仍待独立证据。


### 2026-10-16 完整17阶段续跑与覆盖登记根因修复

按用户追加要求，对干净产品f3917d85/蓝图068ed60从头执行完整本地17阶段。普通4504 PASS/432条件SKIP、浏览器129 PASS/9 Windows条件SKIP；覆盖率执行用例通过，但关键覆盖门发现QuickJS测试修复后的两处审核摘要仍旧，4项错误来自两个既有owner的摘要/执行匹配检查。确认根因后停止已判红的剩余聚合，记录7 PASS/1 RED/1 INTERRUPTED/8 NOT_RUN；原始日志、明确中断和不存在最终聚合回执均保留。

复核两个生产源码摘要不变、QuickJS32项全部实际passed；只在内存中更新两处摘要的原检查器对照即30个替代owner通过，排除未执行、陈旧运行回执或生产源码变更。修复只原位重绑critical-coverage-owners.v1.json的两个testSourceSha256，保持owner/断言/阈值/检查器不变。构建与质量通过，检查器原回归12/12、QuickJS32/32通过；未增生产路径或重复测试。详见[F4报告](audits/20261016-full-native/README.md)。

后继精确候选完整17阶段待执行，不把诊断或前轮通过项拼成全量PASS；前轮90c0b474/eadd4c1的Mac9/9仍保持原身份。Windows暂缓，无push/main合并/cutover，主checkout暂停差异未动。


### 2026-10-16 最终完整 17 阶段验收：bb85b2cf / bc0eea1

用户要求后继最终候选独立跑完全部 17 阶段。F4 两处已审核 QuickJS 测试摘要登记修复后，产品 `bb85b2cfd34baed735fe0347eeb2c6583ce84053` / tree `6c1e5dd17b88d502de88ee3a7057aa85eff06e50`、蓝图 `bc0eea1bd407a08ca73c05793d39e01384fd3149` 在 macOS ARM64、正式锁定 Node 24.19.0 / pnpm 10.30.3 上连续完成完整本地门。2026-10-16 17:04:14—19:52:13 UTC，两仓候选与干净状态不变，聚合 **17 PASS / 0 RED / 0 BLOCKED**，未复用先前分项。

普通测试 4504 PASS / 432 条件 SKIP；浏览器 129 PASS / 9 Windows 条件 SKIP；覆盖率全部阈值及 30 个执行型替代 owner 通过，2 个 Windows 专用 owner 不适用；性能 16/16。完整全局包含 149 个行为文件、328 正常基线、579 变异（576 KILLED / 3 COVERAGE_REJECTED）、全部七个 P6 子门（14 基线 / 17 KILLED）和末尾静态检查。平台可靠性包含 311 静态变异及 3 行为基线 / 3 KILLED；standing 49 PASS / 1 Windows 条件 SKIP。所有变异目标恢复。

[报告与完整证据](audits/20261016-full-native/README.md)保留 R1 原始 RED/中断、F4 根因/复审/关联检查，以及本轮精确结果、聚合回执、浏览器、覆盖、QuickJS、性能和原始压缩日志。本轮验收确认 F4 修复闭环，0 生产代码变动、无规则放宽或补丁替代路径。后继提交仅归档文档和证据；Mac 原生 9/9 继续绑定旧 `90c0b474 / eadd4c1`，没有改签为本轮候选。Windows 原生按用户要求暂缓；主 checkout 暂停差异保持原 hash；未 push、合并 main、接入真实 profile 或发布。


## 2026-10-16 bb85 Mac 原生续验与准备进程根因修复

按用户授权，干净 bb85b2cf / bc0eea1 完整 Mac 九格实际执行为 RED：前六格通过，Hermes 冷依赖准备触发原 30 秒时限；后代继续写隔离目录，使 finally 清理 ENOTEMPTY 覆盖原错误。后三原生 suite 未运行，六格不拼为完整通过。原日志、精确计划、机械摘要、浏览器回执与残留清单均保留在 [F5 审核记录](audits/20261016-full-native/README.md)。

最小实进程复现确认超时返回时后代存活并迟到写入；修复前两个回归分别拒绝该现象及原错误丢失。修复在 Mac runner 准备/版本 owner：异步独立进程组，先有限 TERM/KILL 并确认退出再清理，保留执行及清理错误；冷准备 120 秒、版本查询 15 秒。官方 Hermes 新 profile 准备 49.111 秒、版本查询 0.619 秒成功。原生交接、六 Agent 输入/可见输出/撤权断言、产品行为和性能门槛未改。

复审与构建、源码质量、51 项 build-contract、平台 80 PASS/17 条件 SKIP、311 静态变异及 3 行为基线/变异全部通过。旧同步准备/30秒冷准备/信号立即删目录路径删除，所有现役调用者及静态消费者同步更新，无 fallback 或重试。后继干净候选完整九格待执行；bb85 的17/17保持原身份，不改签成新候选全量。Windows原生继续暂缓，无push、main合并或真实环境接入。主checkout暂停差异保持原hash。


## 2026-10-16 准备进程修复候选完整 Mac 原生九格验收

产品 `69810e06e3129c93a5f586e2367f34a459059440` / tree `c0ce9450af1bcc539b230467591d1483c1bb50a8`，蓝图 `81f7d22dc53b0aa6d51d7368351589d32a3dae17`；Mac ARM64、Node24.19.0/pnpm10.30.3。2026-10-17 04:16:09—04:38:31 UTC，同一干净精确候选完整九格 **9 PASS/0 FAIL/0 NOT_RUN**。[完整报告](audits/20261016-full-native/README.md)、[结果](audits/20261016-full-native/macos-process-fixed-result.json)、[分母与六Agent核对](audits/20261016-full-native/macos-process-fixed-summary.json)及原始日志已归档。

共享前检6/6、Core124 PASS/7条件SKIP、UI129 PASS/9 Windows条件SKIP，3万/30万分页通过。Claude Code2.1.299、Codex0.162.1、OpenClaw2026.10.3、Hermes0.22.0、OpenCode1.19.0、Cline3.0.71六原生交接均实际执行：精确Context进入主模型输入、对应新回复可见、撤权新会话全部请求无Context且显示新基线回复。Hermes冷准备通过，F5闭环；合成模型不代签真实收益。

最终复审无新增发现、修复源文件与已审摘要一致、0生产修改；临时根/Keychain/plist清理且launchd对象不存在，旧失败及诊断目录清理完成，主checkout暂停差异保持。此后本地提交只归档证据，不改写受测SHA。完整17/17仍独立绑定bb85b2cf/bc0eea1，新修复候选仅报告本轮受影响检查及完整Mac九格，不拼接。可以在本轮验证候选上进入受控个人Mac ARM64真实试用；Windows原生暂缓，长期/真实模型/正式发布仍待独立证据。未push、main合并、读取真实profile或执行cutover。

## 2026-10-16 核心链路性能方案试做：两项未采用，生产恢复基线

用户授权按桌面 v3 方案实施，限 P00 测量、P01 精确证据读取、P02 资格快照与 P04 接受；调度、模型、内容、schema、Connector 和主架构不变。隔离工作树为 `/Users/zhuwei/.codex/worktrees/core-chain-performance/sapilume`，分支 `codex/core-chain-performance`；原产品 BASE=`4e0318600f3cfcde48eccb9090d215df6a329ec0`，蓝图输入=`8bbd79f0dfb436d7bac1bfff98421ea24227a0f3`。另一线程的主 checkout 与原桌面蓝图未由本轮修改。

- P00：先于生产修改形成 H=`d411aa473d539b8c3ae9e05b9846bd25918a102c`，完整 baseline 136/136 段通过。后继 H=`b6c123cf4257168e843fbdcbf1911a06a946969b` 仅修正测试支持文件分类和双版本入口与单候选根门的边界；采样/业务oracle/阈值不变。历史采样保持其原提交身份。
- P01 实现=`038fff9f36ea7dca3828d6ada9888e64995479eb`，按 SourceEvidence 原 owner 实现范围 BLOB 读取，关联功能通过。正式对照168/168段完成：S07 Context p95 13.347750→12.461875ms，但比值95%CI上界1.027876未达0.90；S06/S14差值95%CI分别[0.565083,2.102083]ms、[0.732959,2.623666]ms，明确退步。独立大来源场景更快不能覆盖拒绝门。撤回=`a378b5e00bcb79dcc01bc71963f5c5de11ad728b`，tree与H完全一致；同夹具S06/S07/S14各30样本恢复检查，业务oracle与H相同。
- P02 实现=`c9aee832e975182166d0b889231462c502350329`，只改现役 selector 及关联测试，删除中间资格对象数组、流式计算同一摘要、pair共享一次快照并保留两次授权。35项selector完整测试、关联链路、类型、不变量及独立旧公式digest变异检查通过；11项Windows专属retirement测试条件跳过，不写成Windows PASS。正式对照24/72段完成，第25段R03 BASE资源结算失败：worker观测峰值363413504B，超过原256MiB门；其余47段未运行。已完整完成的R01/R02各12段独立统计显示selection差值95%CI分别[0.181208,0.472959]ms、[1.994084,2.711167]ms，均明确退步，Context指标为INCONCLUSIVE。未生成完整P02接受报告。撤回=`2a792552b8ac58f31fc6451a8bd34839786006e6`。

最终生产源码与原BASE一致；无新旧双读、fallback、空接口或待观察优化。测试专用SQL格式整理=`70dcff98cc76c9d585df6fb719d7a36bfaa8b11a`；隔离快照=`5be58cb73b43e2b9e35a7151b7fb2f334d1af4b1`与之tree相同。收尾build、40项原selector/合成provider测试、完整源码质量检查通过；这些结果不能代签完整P04。

原始证据持久目录：`/Users/zhuwei/Documents/Codex/sapilume-core-chain-performance-20261016/`。`raw-evidence.tar.gz`保存初始H失败、正式baseline、P01拒绝与恢复、P02阻断及关联日志；SHA-256=`2f930f4a013195e41638de1b05433b8495a8ea5305736ffa1647f85e77b1fa5f`。旁列完整报告与`p02-completed-cells-only.json`，后者仅解释已完成场景，不冒充完整矩阵。桌面方案`/Users/zhuwei/Desktop/Sapilume核心链路性能与体验优化实施方案-2026-10-16.md`§20—21记录全部决定及失败轮次。

本次结论为**已试做和核查，未采用生产优化**，没有可宣称的实际性能提升。P04完整17stage及最终全矩阵未运行；BASE持续负载资源门阻断保持原样，不提高上限、降低规模、人为GC或新增内存治理。未启用任何优化，因此没有为未经接受的候选改写蓝图当前产品身份。Mac正式九格、Windows x64原生、真实用户/模型、push、main合并、cutover、release均未执行；原有历史验收不改签。

同一收尾快照5be58cb7的SQL格式回归smoke覆盖R01、R04、L01、W02、T02及C03-HISTORY_LIVE，共6 cell/8样本PASS（T02三次）；只证明格式整理未破坏这些夹具，不代替完整性能接受。持久记录位于上述目录的`cleanup-smoke/`。


## 2026-10-17 v5 P02实施前计量阻断

用户授权仅实施桌面v5的新P02，P01不动，原门槛保持。测试专用H′=`2635e6ef9012ad977f4497a31ee15ec71ef7a74f`（前项`98b78534`）补齐已知旧A/R03 RSS失败的严格结算：保留FAILED/非零，只有完整样本、唯一RSS异常、原BASE及成功清理才继续；B及其他错误拒绝。10项脚本测试、构建、专用类型和源码质量通过，两个精确测试支持路径登记后10项再次通过。final将通过原平台owner先直接运行原17阶段根门，核对源码/蓝图身份并绑定实际重建回执，再执行原双版本矩阵；不改变原根门DAG或阈值。

生产修改前完整136段A/A基线与唯一一次同分母复测均执行完，全部业务oracle相等、段COMPLETE；报告分别INCONCLUSIVE、REJECTED，进程exit=2。第一次R02/S07 Context差值95%CI上界1.393501/1.730459ms超出原1ms等价带；复测R02 Context为[-0.836750,1.884584]ms，selection为[0.087209,0.681708]ms触发原拒绝，S07落入等价带。两标签实际为同一H′和构建，因此不能解释为尚未实施的P02回归。核对无漏样本/错序/业务差异或重复selection；具体运行时波动原因尚未证实，不以桌面应用CPU快照猜因。

依已批准前置和最多一次复测规则，当前为MEASUREMENT_BASELINE_BLOCKED。P02 production selector未修改，P01仍为原BASE；已预审的迁移草稿只在外部证据prepared目录。P02 72段、完整17stage和最终矩阵NOT_RUN，无性能接受声明，不扩等价带、不再挑样本重试。主checkout三份他项改动保持；无蓝图候选绑定、push、main合并、真实用户/模型、原生平台或发布。

证据：`/Users/zhuwei/Documents/Codex/sapilume-core-chain-performance-20261016/implementation-v5/`；桌面方案§24记录两轮精确区间、审核和后续停止点。恢复必须先具备可核实变化的空闲测量条件，再按原算法与门槛开始生产替换。


## 2026-10-17 A/A校准设计定向修复候选

按用户授权只诊断计量阻断，再继续v5 P02，P01保持原版。原两轮失败重放一致；单变量对照未证明RSS轮询、spy清理或oracle缓存能解决阻断，试验代码全部移出工作树。只读WAL时间线确认R02第21个正式请求的提交慢点是3072帧自动检查点，保留真实成本，不改SQLite/GC/调度。历史OS负载的具体来源不可由现有旧日志追认。

先冻结设计合同，再用同一旧H=2635e6ef的原harness做一次三组独立ABBA对照：24/24段、每arm每cell180正式样本、所有oracle相等，R02 Context/selection和S07 Context的差值95%CI上界0.780000/0.600584/0.882917ms，均通过原规则。相同数据逐组仍产生5个未定/回归判断；原A/A单组重采样无法估计组间波动。只删除baseline单block特例，使校准与正式门相同为3block；baseline从136增为152段，正式P02/final、全部阈值/原始成本不变。回归覆盖完整分母和持续微小变慢仍拒绝。

该候选仅测试脚本变化，生产与原BASE一致。完整新baseline待在冻结H′执行，通过前不实施P02；小规模设计对照不拼接旧预检为正式接受。桌面方案§25及外部证据calibration-diagnosis-v5记录排除实验、因果边界和顺序。无主checkout/蓝图修改、push、原生平台或真实用户/模型操作。


### 同一校准候选完整验证仍未通过，撤回试做

688f2e5c0aa4ec997e5f77784c2b8595cab3ca9e自身构建后的完整152/152段完成，全部段COMPLETE、业务oracle相等。R02 Context与selection差值95%CI分别[-2.627751,0.360875]、[-0.407124,0.175875]ms，通过原规则；S07 Context为[-0.077042,1.095125]ms，仍INCONCLUSIVE，根exit=2。小规模通过不构成修复闭环，未忽略超出量或追加复测。

原位撤回两份benchmark脚本的三组试做修改及新增回归，恢复b1ea1c90的现役代码；保留688f2e5c、完整失败、单变量诊断及桌面§25.4。当前仍MEASUREMENT_BASELINE_BLOCKED，P02与P01生产均未改，72段P02/17stage/final仍NOT_RUN。已确认单组计量限制和真实检查点/GC尾部成分，剩余S07组间波动尚未得到因果修复，不能把它确定归为OS或某个应用。没有未通过验收的生产优化或临时实验残留。

### 2026-10-17：S07 原生构建加载校准候选（尚未正式通过）

- 范围仅为 S07 测量阻断；P01、P02 和全部生产代码仍为原始 4e031860。固定小规模对照发现 `dist` 被 Vitest 再转换加载，原生加载同一构建使测量阶段 JS 堆减少约 53 MiB。原观察器另有 660 MiB BLOB 历史保留，但单变量去保留未稳定改善尾部，未采用该实验。
- 原规模、无诊断探针的 S07 A/A（3 warmup、30 formal、单组 ABBA）差值 95% 区间 `[-0.691083,0.871375] ms`，原 `nonRegression` 判定 `WITHIN_RESOLUTION`；这不是完整校准 PASS，也不证明产品提速。
- 新增仅由核心链路 runner 使用的 `vitest.core-chain-performance.config.ts`，原生加载 `apps/core/dist`，保留通用性能配置与所有产品路径。加载身份回归测试在旧配置 RED、新配置 GREEN；两臂 harness 哈希包含新配置和测试。阈值、组数、样本数、同步提交、功能/资源门均不改。
- 证据在外部 `sapilume-core-chain-performance-20261016/s07-diagnosis/`；后续必须先完整 136 段校准通过才允许 P02。所有临时探针已移出工作树。

### 2026-10-17：S07 原生加载试做完整失败，定向诊断收尾

- `ec465a36` 自身构建执行原136/136段完成，全部功能/oracle/清理通过；R02 Context/selection为NO_REGRESSION，S07 difference95=`[-3.445208,2.069750] ms`，整体INCONCLUSIVE、exit2。原生加载的小验证不能签收，已撤回所属配置、回归文件和runner试做，不保留旁路。
- 追加固定小对照确认：去DB mock历史不能消除后台GC；普通Node执行原Core和原断言也有相近live heap及后台GC成本，未证明测试运行器是剩余主因。WAL逐事务证据证明，未冻结随机ID造成页增长差异，可让约5–6ms真实自动检查点跨越prepare计时边界；固定ID使前26个请求及检查点相位一致，但后段仍有少量页差。
- 冻结ID的原规模无探针S07 A/A仍为INCONCLUSIVE：`[-1.866917,1.034375] ms`。未据此再跑完整校准，未组合未通过的实验、未改统计/阈值/样本/业务计时定义，所有临时源码均移到外部证据 `s07-diagnosis/unadopted/`。
- 当前仍MEASUREMENT_BASELINE_BLOCKED；没有经过验证可以解除阻断的修复。P02生产未实施、72段与原17stage/final均NOT_RUN；P01、产品架构和主目录不动。全部成功/失败与启动前提错误保留，不拼接接受回执。


### 2026-10-17：S07 GC与检查点相位机制复核，未启动完整校准

- 仅检查已确认的GC争用与WAL相位。起始79cb5cee，生产仍原4e031860；旧S07失败用现役比较器可重放，未改原门槛、样本/组数或计时。
- 固定UUID且保持同pair身份的两段33/33请求WAL状态相等。追加一个只改变nativeTurnId配对身份的反例，精确重现ordinal23起页差，最终差别限于request_identity唯一索引的两个叶页；修正此前把跨pair页差继续当作未知随机因素的判断。真实检查点仍发生在原事务，未移动或扣除成本。
- 统一fixture/生产模块实例的堆快照减少约6.55MiB及42371节点，但固定ABBA的后台标记仍约29–33ms CPU，原比较器difference95为[-0.112125,4.671875]ms，INCONCLUSIVE。没有把内存下降当作争用修复，没有把多个不充分试做组合碰运气。
- 7个诊断段/210正式样本业务oracle、正文、6次内容SQL及20MiB BLOB均保持；另2个快照仅作对象归因，不用于时延或RSS接受。原始数据、预定合同、启动失败和清理记录在外部s07-mechanism-v5，桌面方案§27为最新状态。全部临时源码已移出工作树。
- 当前MEASUREMENT_BASELINE_BLOCKED；尚无经验证有效的GC修复，未跑新的完整136段，P02 72段/原17stage/final仍NOT_RUN；P01不动。本轮仅补充诊断事实，无生产或正式harness改动。


### 2026-10-17：S07 分配与存活对象归因，GC 修复仍阻断

- 起点dbd26cfc、生产仍原4e031860；锁定构建成功。仅查GC，检查点沿用既有结论，没有新WAL实验或完整校准。
- 三个预定诊断段各3预热/30正式：分配采样、四阶段同进程存活快照、无快照的分配/GC触发追踪。五次4MiB读取的调用方分别为召回覆盖判断、prepare资格/打包、commit资格/打包；33请求共165次、660MiB。
- 全部165个大backing存在观察器mock.settledResults强引用；解除DB观察器后精确释放660MiB，再解除Context观察器后另有约0.62MiB旧节点消失。Zod Internals四阶段均17049，热点为行解码/解析结果及测试oracle，而非已证实的逐请求schema构造。
- 无快照段8/8增量GC起点均落在实际BLOB get内，external增量4MiB；major包含外部内存回收标志且未强制GC，后台标记31.6–34.9ms CPU。此为归因，非性能接受；不把采样/快照时延用于门禁。
- 审核90/90正式样本完整oracle/正文相等、6次内容SQL/20MiB不变。原始证据和精确调用链见外部s07-gc-allocation-v5及桌面方案§28。临时源码已转存后移除，生产与正式harness净变化零。
- 尚无满足原标准的有效修复，当前MEASUREMENT_BASELINE_BLOCKED；没有用跳过校验、复用prepare替代commit、恢复P01、改GC策略或组合失败变体来过门。P02未实施，完整136段/P02 72段/原17stage/final均NOT_RUN。


### S07 单次打包证据复用隔离原型（2026-10-17，未接受）

- 用户仅授权隔离小规模验证，通过后再确定正式实施和基线。在独立管理工作树s07-evidence-prototype实现同步Cognition证据返回给本次Context打包；prepare/commit独立重读，P01/P02及主架构不改。原版对照生产不变。
- 原型静态审核、锁定构建/类型、关联功能219/219和3个定向mutation通过；原型HEAD=dbd26cfc，精确未提交补丁/构建身份见外部identity.json，不能当正式SHA接受回执。
- 首次固定ABBA四段，120正式样本+12预热；业务oracle/正文相等，BLOB每请求20→12MiB、SQL6→4，两对major GC 8→6/8→5。Context difference95=[-2.534167,0.403667]ms，requestToCommit=[-2.987874,0.629292]ms，均WITHIN_RESOLUTION；selection=[-0.282333,1.982334]ms仍INCONCLUSIVE。
- 按预登记停止：独立确认、原型自身两次小A/A、完整136段、P02 72段、原17stage/final均NOT_RUN。未把一次单项通过当闭环，不改标准、不增组、不重复运行。
- 当前ISOLATED_PROTOTYPE_NOT_ACCEPTED / MEASUREMENT_BASELINE_BLOCKED。临时探针按hash转存后移除，原型归档供审查，正式生产及基线不变。主目录/蓝图未修改，无push/合并/发布。桌面方案最新§29；证据：/Users/zhuwei/Documents/Codex/sapilume-core-chain-performance-20261016/s07-gc-minimal-v5/。


### S07 selection 剩余波动归因（2026-10-17，修复仍阻断）

- 先离线复算上一轮selection CI，精确重现[-0.28233300000010786,1.9823339999998097]ms/INCONCLUSIVE。再预登记并运行一次固定四段诊断ABBA，仅补父子进程数字时标和GC；未重跑完整校准、未改检查点/阈值/计时。
- A仍dbd26cfc原生产；B从归档恢复为f57af58c管理快照，相对dbd26cfc完整差异与旧封存B.patch逐字节相同。锁定独立构建通过。4/4段、120正式+12预热，完整业务oracle/正文相等，所有消息同机时序因果顺序成立，子进程RSS全部小于256MiB。
- worker计算分量difference95=[-0.228626,0.118542]ms，132次selection未记录worker GC。B的7个>4ms样本均遇主进程major GC，多例worker已发送而父进程接收被GC暂停覆盖；差异定位在父进程等待，未发现对应worker计算回归。仍有约1.524ms的个别接收等待不在记录GC暂停中，不能把全部剩余等待归因GC或宣称闭环。
- 带探针原selection CI=[-0.356333,1.526333]ms仍INCONCLUSIVE；Context/外沿通过不覆盖selection失败。没有新生产修复，未重复或组合失败观察器/加载器改法；未采用会跳过损坏检查的廉价前置guard，未复用prepare替代commit。
- 当前ISOLATED_PROTOTYPE_NOT_ACCEPTED / MEASUREMENT_BASELINE_BLOCKED；无探针确认、小A/A、完整136段/P02 72段/原17stage/final均NOT_RUN，P01不动。10个临时诊断文件已校验移除，B保留隔离干净快照、未采用，正式生产/harness净修改零。主目录/蓝图未写入，无push/合并/发布。桌面方案最新§30；外部证据s07-selection-v5。


### S07 约1.52ms接收等待与RSS采样隔离（2026-10-17，候选未接受）

- 先离线复算旧1.523499ms未覆盖等待；两个不同用途的固定B1诊断段分别补回调/时钟和CPU栈，不是验收重跑。确认residentBytes虽返回Promise，spawn仍在被测主线程同步执行；两个GC后空白中实际启动耗时0.755459/0.634208ms。旧具体1.523499ms未精确重现，不能宣称已全部解释。CPU原始时钟不同原点，使用同段RSS调用约束求唯一偏移，保留原始预期不成立事实。
- 实际在隔离s07-rss-sampler修复测试采样owner：25ms轮询移入一个Node线程，原Mac/Windows读取函数、主线程5ms lag、256MiB门、失败/close排空保留；两个consumer同步适配。先审核后验证，旧实现新断言RED，最终5/5关联采样测试、类型、源码质量、C01合成功能链、原统计10/10通过。
- 首个修复性能段前切回dbd26cfc原生产并重建；A/B均同HEAD、1837 src文件/1004加载JS输出相同，B仅测试harness补丁，身份见外部rss-mechanism-identity.json。未采用旧证据复用原型，P01/P02和主架构零修改。
- 固定一次机制ABBA 4/4段、120正式+12预热：60/60对完整oracle/正文相等，20MiB/6SQL保持，child≤92.735MiB。主线程spawn两段13/13→0/0，但Context/selection/requestToCommit difference95分别[-0.576708,1.622791]/[-0.750501,1.618375]/[-0.799125,1.650500]ms，全部INCONCLUSIVE。未继续无探针确认、小A/A、136段/P02 72段/17stage/final。
- 同组数据反证：新采样无主线程spawn，仍有1.198834ms未被记录GC覆盖的接收等待；另一次2.448041ms reply有2.174458ms GC覆盖。RSS是确认的部分来源，未证明完整阻断已解除；不删外沿142.647792ms样本、不改计时，不叠加此前未通过试做。
- 当前RSS_SAMPLER_PROTOTYPE_NOT_ACCEPTED / MEASUREMENT_BASELINE_BLOCKED。18个临时探针文件已按hash移除；未采用候选四文件/补丁保存在外部证据并管理归档，不进入现役生产。主目录/桌面蓝图不动，无push/合并/发布。桌面方案最新§31；证据/审核/清理：/Users/zhuwei/Documents/Codex/sapilume-core-chain-performance-20261016/s07-reply-wait-v5/。


### S07 约1.20ms等待的回调与原生归属（2026-10-17，未形成修复）

- 范围只为上轮1.198834ms残余。先核验148文件封存、精确复算三项INCONCLUSIVE/exit2。该阻断是性能非回归前置未满足，不是功能死锁：上轮功能对照通过，但三项p95点估计慢约7.0%/4.7%/6.1%，区间跨0且上界超原1ms门，不能证明加速或不退步。
- 仅为诊断恢复未采用RSS快照20d9c8aa，独立锁定构建通过；四个harness文件及1837 src/1004加载JS与旧候选相同，生产仍原版。三个不同用途的预登记B1段各3+30、各一次：CPU/回调+真实pipe边界；V8原生GC任务；RSS线程原生启动与durable同步owner区间。90/90正式oracle/正文相等、20MiB/6SQL/原资源门保持，均不是性能接受。
- V8段的1.178208/1.877667ms等待中，1.109000/1.836959ms在pipe进入前，读取仅0.059750/0.034875ms，之后0.009458/0.005833ms。另段1.597041ms未覆盖预热等待不与RSS启动或durable同步调用相交。仍没有同次证据指认具体剩余回调/原生操作，不能归因全部GC或任意生产模块。
- CPU锚点误差±0.004209ms；原V8文件缺JSON闭合符且userTiming未输出，保留原文，只解析6881个完整对象；主线程8组GC与RSS线程1组分开，初始9组归属断言错误保留。禁止从trace缺失推断没有工作。
- 无新修复候选，用户要求的根因修复尚未完成；不凭猜测改IPC/调度，不叠加旧失败变体。完整136段/P02 72段/17stage/final NOT_RUN，P01不动。13个临时文件按副本核验删除，旧RSS候选重新归档未采用；主目录/蓝图不动，无push/合并/发布。桌面最新§32，证据s07-callback-owner-v5。


### S07 IPC读取前同次归属与participant让步隔离验证（2026-10-17，候选拒绝）

- 原148/87文件封存复核一致。旧探针晚启async hook、丢短回调、分段追踪、只量同步入口；Node24 userTiming路径无期待trace输出，Vitest SIGTERM截断文件由独立自检复现。新纯数字callback/线程CPU/ELU+V8/Node原生事件+外部Mac线程状态探针，经忙回调/原生等待自检及显式时钟校验后才进入S07；原始失败和修正保留。
- 仅一次B1/3+30诊断：ordinal13同次pipe前1.717709ms，实际onread0.034916ms；Node RunTimers约2.708ms/thread CPU2.692ms，DurableWorkRunner三个timer及Promise后续工作覆盖；内核11/11为RUNNING，无已记录GC相交。30/30完整oracle/正文相等，20MiB/6SQL保持。只能说明本次同类事件，不追认旧1.198834ms全部原因。
- 真实owner一次空闲pass仍104SQL/1.943833ms；冷/热分解首轮13次prepare0.436833ms，但首轮还推进历史恢复游标，不能把全部差归为缓存或提前跑MODEL掩盖工作。
- 用户单独批准唯一participant边界让步候选的隔离验证，实施/基线另定。候选从原dbd26cfc生产/harness开始，仅改runner、删除旧pass末让步，不叠加RSS线程/证据复用等未接受变体。源码审核后真实IPC+SQLite反例：旧RED在16个owner后读取/12.098209ms；候选在2个后读取/2.400083ms。
- 关联41项34通过/7失败（真实maintenance多一次loopback、失败streak变化及5个假时钟超时）。新增末尾/零claim让步推迟lane结算，不能修改原断言或超时绕过。按批准停止条件拒绝，候选代码/测试撤回；原实现重新构建，原关联40/40一次通过。临时探针/失败候选仅保留外部证据，旧RSS快照恢复干净并管理归档，未正式采用。
- 当前PARTICIPANT_YIELD_PROTOTYPE_REJECTED / MEASUREMENT_BASELINE_BLOCKED；C03、小ABBA、完整136段、P02 72段/17stage/final均NOT_RUN，不越过关联失败。P01、正式基线、原门及主架构不动；主checkout三份他项修改和蓝图未动。没有本地提交/push/合并/发布或真实模型/原生平台操作。桌面最新§33，证据s07-pre-read-v5。


### S07 两个真实owner之间让步的最小修复验证（2026-10-17，功能通过/性能未接受）

- 用户仅授权围绕已确认runner占用及前次7失败做新隔离验证，实施/基线另定。C恢复后撤去旧RSS四文件，tracked内容与dbd26cfc完全相同；没有叠加证据复用、去spy历史、RSS线程或P01。独立锁定构建，Mac ARM64合成测试。
- 唯一生产修改为runLanePass在两个实际participant之间让步，前后检查abort/suspension；保留首个owner同步入口、最后/唯一owner原结算和tick原pass末让步。无第二owner、缓存、timer、轮询/顺序/并发/claimLimit或主架构修改。补丁SHA256 5eec999565feb3a0d2e3557f66c71234c2619b449e81fab2db0aada157ef441d；1837 tracked src及1004构建JS各仅runner一处不同，45 harness文件同hash。
- 原真实IPC反例再次RED：16个owner后读取/24.717458ms；候选2个后读取/1.831959ms。源码审核后原40项（包括前次7失败）+IPC共41/41，新增三lane停止/暂停边界6/6，Core类型检查通过。新增测试withResolvers类型失败仅改普通Promise构造，保留失败与断言，不改生产/tsconfig。
- C03-LIVE与C03-HISTORY_LIVE各A/B一次，完整业务oracle相同，模型次数1/1和2/2。固定一次S07 ABBA，各3+30，120正式完整、60配对oracle/正文相等，20MiB/6SQL/一次selection/原RSS门保留。
- 原统计Context/selection/外沿difference95=[-0.064125,1.717667]/[-0.249709,0.367709]/[-0.936417,2.337042]ms；仅selection为WITHIN_RESOLUTION，其余INCONCLUSIVE。没有证明真实回归，也不满足非回归/加速证据。离线分量可见selection之外的尾部，本批无同次GC/原生归属，不能拼接旧根因解释新尾部。
- 当前BETWEEN_OWNER_CANDIDATE_NOT_ACCEPTED / MEASUREMENT_BASELINE_BLOCKED。候选/两个新增测试已移出活动树，外部证据保留；两臂临时harness移除，C恢复干净20d9c8aa并管理归档，所属测试/Context进程归零。主checkout他项三文件/蓝图保持原hash。P01不动，136段校准/P02 72段/17stage/final NOT_RUN，不改门、不重跑、不正式采用或提交/push。桌面最新§34；证据s07-runner-boundary-v5。


### S07 Context尾部同次归因与获准组合对照（2026-10-17，组合拒绝）

- 原§34三项区间由现役统计器离线精确复现。原A/runner B各一次3+30诊断，再B一次原生CPU/GC诊断；90/90完整oracle/正文相同，原20MiB/6SQL/一次selection/资源门保持。慢Context实际BLOB get约4.5—5.5ms，同次主线程CPU接近墙钟且后台GC标记重叠；不是全部GC暂停或IPC调度等待。
- 用户明确允许最多两次有根因依据的组合对照，实施/基线另定。预登记机制ABBA通过后才去探针确认；唯一组合为旧同次package证据复用+真实owner间让步，六生产TS/五构建JS，P01/SourceEvidence读取算法/commit独立重查/主架构不变。
- 源码审核→锁定构建/Core类型→29suite266/266（0跳过）→3行为mutation KILLED→C03-LIVE/HISTORY_LIVE各A/B一次全部通过，完整oracle相等、模型1/1与2/2。变异初始启动缺npm_execpath发生于baseline执行前；修正本checkout锁定入口后通过，失败日志保留。
- 唯一组合ABBA A1/B1/B2/A2各3+30；120正式、60对完整oracle/正文一致，BLOB20→12MiB/SQL6→4，major GC两对8→5。原Context/selection/外沿CI分别[-2.544542,0.029083]/[-1.403791,1.735584]/[-2.490750,1.561250]ms；仅Context WITHIN_RESOLUTION，其他INCONCLUSIVE。机制改善不能抵扣整体失败，拒绝组合，第二次确认NOT_RUN，无重跑/增组。
- 同批selection尾部仍与major GC同请求；B2 ordinal8外沿133.453042ms、Context10.871333ms，仅0.223375ms记录GC，缺操作级区间不能强归因。未删除样本/改计时；不重查已解决的检查点相位。独立方向限定复核未形成可验证新候选；未跨await/commit复用、未跳过核验、未重复旧观察器/loader/RSS试做。
- 当前COMBINED_CANDIDATE_REJECTED / MEASUREMENT_BASELINE_BLOCKED，修复目标未完成。候选/新增测试/探针移出活动树，C原干净快照归档；A仅本执行记录追加，主目录他项改动/蓝图保持。P01不动，P02未实施；小A/A/136段/P02 72段/17stage/final NOT_RUN，无正式采用/提交/push。桌面最新§35；完整证据s07-context-tail-v5。


### S07 独立等待归属复核（2026-10-17，尚无可采用修复）

- 用户停止旧方案组合；原A仍dbd26cfc、生产4e031860。1837份src/1004份构建JS与封存A同hash，P01/P02、正式harness/基线不变。旧失败离线重放一致。
- 一次原A2完整诊断3+30，随后仅补缺失native边界的3+9前缀；39/39正式完整oracle/Context正文相等，20MiB BLOB/6次内容SQL/一次selection、25ms采样及256MiB子进程门保持。这些是诊断和功能核查，不是候选性能接受。
- 诊断fsync helper直接Node可用，但中间shell使其未进入Vitest测试PID；修复显式fork env和目标PID加载检查，实际Vitest自测1/1通过。缺日志记MISSING不记0。最初worker临时文件名触发原RSS发现检查，在预热前失败；只改临时名字，保留失败日志和原断言。
- 同次selection ordinal15的0.959459ms回复等待中，RunTimers重叠0.919709ms、owner回调并集0.867126ms，无GC；ordinal21回复等待0.439083ms中GC覆盖0.259541ms。另有selection内GC已在worker发送前结束，不能把整个暂停都算IPC延迟。
- native前缀ordinal8原生COMMIT7.263459ms/主线程CPU3.943ms，嵌套fsync3.957209ms，其中主库fsync3.912750ms/CPU0.620708ms；SQLite原策略不改。未复现旧133.453042ms事件，不能移植新归因。旧Context外沿122.581709ms仍未知。
- 复核既有分配样本未发现逐请求schema构造；事务包装器只占估算JS分配0.91%，不据此臆造解除BLOB外部内存GC的修复。没有恢复/组合失败候选、跳过检查或改门槛。
- 本轮完成的是探针加载修复与更精确归属，独立生产修复目标仍未完成，MEASUREMENT_BASELINE_BLOCKED。完整136段/P02 72段/17stage/final均NOT_RUN。临时探针按hash转存移除，主目录/蓝图未动，无提交/push/外部平台操作。桌面最新§36，证据s07-independent-waits-v5。


### S07 独立事务执行器修复对照（2026-10-17，局部改善/候选拒绝）

- 本轮仅围绕已确认owner主线程占用与GC争用；旧133ms保持UNKNOWN，不追复现、不凭新样本倒推。无旧候选组合、P01/主架构/调度合同变动。A及隔离B从dbd26cfc开始，原A生产4e031860保持。
- 既有采样显示每事务重复构造驱动包装函数，估算占JS分配0.91%；不将其假定为主导BLOB GC根因。固定协议先做纯Node ABBA：每段3+30批×512事务，包装工厂16,896→每实例1次，合同相同，两对p95改善、差值95%CI[-1.502542,-1.109916]ms。通过后才实施独立候选。
- 共享SQLite adapter懒复用原驱动executor，Windows原frame/generation/异步屏障/检查点包装调用共享executor，事务正文/原生提交回滚不变。仅两生产TS，8增/3删；三个构建JS含既有worker打包消费者。1837 tracked src/1004 JS/48 harness冻结，harness两臂同hash。候选补丁SHA256 2ef934b9bfe1c1662384201e7dbb742ad35a07c5fe5b67f82bac4803f3c710f0。
- 源码审核→锁定构建/Core类型通过→关联43文件414项中356 PASS/0 FAIL/58原Windows条件NOT_RUN。新11项Mac通过，不代签Windows；外部汇总器零pending失败及新测试最初清理错误均保存，不改旧断言。新测试在原版最终9 PASS/2预期计数RED。C03-LIVE/HISTORY_LIVE各A/B一次oracle等价、模型次数1/1及2/2。
- 唯一真实S07 ABBA各3+30，120正式/60配对完整oracle及正文相等，20MiB/6SQL/一次selection、原RSS/资源门保持。Context/selection/请求到提交difference95分别[-1.409041,0.937042]/[-0.247667,1.700875]/[-1.243334,1.027583]ms，仅Context WITHIN_RESOLUTION，另两项INCONCLUSIVE。原统计离线重放一致，不据跨零区间称确定回归，也不将1.027583舍入为1通过。
- 两对42个owner recover/claim回调的总墙钟下降7.56%/9.79%，CPU下降7.95%/10.31%，顺序及结果一致；每段33次owner事务不变，重复工厂33→0。每段3预热+30正式仍8次major GC，BLOB分配未减，不能称解除GC争用。最慢selection请求同请求有major GC，但缺绝对selection开始时标，不扩大归因。
- 按预登记拒绝候选，去探针确认NOT_RUN，不重跑/增组/叠加。两生产源码、新测试、三个编译产物及全部失败证据外部保存，两臂10个临时文件按hash移除，B管理归档为未采用快照；A生产/harness保持，主目录他项三文件和蓝图未改。
- 当前TRANSACTION_EXECUTOR_CANDIDATE_REJECTED / MEASUREMENT_BASELINE_BLOCKED；可采用修复目标仍未完成。完整136段/P02 72段/17stage/final NOT_RUN，P02未实施、P01不动。无正式基线变更、push/merge/release或真实平台/模型操作。桌面最新§37；证据s07-transaction-executor-v5。


### S07 独立BLOB生命周期修复（2026-10-17，主要GC消失/整体门未通过）

- 本轮只围绕BLOB分配/GC争用，旧133ms保持UNKNOWN，不追复现、不重复事务包装等小占比优化。既有165次4MiB复制/660MiB和8/8外部内存GC触发复核；五次get墙钟中位3.435667ms，旧原A2 ordinal20回复等待1.507666ms与GC相交1.358083ms，不将全部尾部归于GC。
- 固定新独立候选：SourceEvidence.views完成原完整读取/哈希/UTF-8输出后，在finally中释放本次独占ArrayBuffer；不释放private view helper的借用buffer。不减少读数/范围，不复用prepare替代commit，不清观察器历史，不强制GC/调参/缓存/调度改变。P01读取算法及主架构不动。
- 能力检查0/1/4096/4MiB真实SQLite结果独立，释放不影响另一次结果/持久数据/字符串；4MiB external与arrayBuffers当次精确下降，无强制GC。预登记纯机制ABBA两对保留165结果引用、总分配660MiB，retained backing均660MiB→0，major GC均8→0。
- A/B从dbd26cfc开始，原A生产4e031860保持；B为新隔离树，无旧候选组合。三个生产TS/两个JS差异，1837 tracked src/1004 JS/48 harness冻结，harness同hash。B补丁SHA256 9d114515c146e99c1239658177459cb0251679dab2e4254401cd3a086a5cbec4。repository import排序为同文件Biome整理，worker bundle未变。
- 新10项原版预期RED→候选10通过；源码审核→构建/Core类型通过→24文件343项中333 PASS/0 FAIL/10原Windows条件NOT_RUN。Mac上两platform composition不代签Windows。初始借用buffer类型推断构建错误及身份冻结输出集合误预期均保留，未改旧断言。C03-LIVE/HISTORY_LIVE各A/B一次oracle相等、模型1/1及2/2。
- 唯一真实S07 ABBA各3+30，120正式/60配对完整oracle/正文相等，20MiB/6SQL/一次selection及原RSS/资源门保持。Context/selection/请求到提交difference95分别[-1.447749,1.663167]/[-1.304832,0.793792]/[-1.544084,1.563834]ms；仅selection WITHIN_RESOLUTION，其他INCONCLUSIVE。离线原统计逐值复现；不是确定回归，也不足接受。
- 两对原观察器仍留165个payload结果，但backing660MiB→0，major GC均8→0；B仍每段3次minor GC，总8.807043/7.962584ms。部分慢请求有minor GC、部分无任何已记录GC相交，现有探针无native或绝对Context子区间，不能臆造剩余归因。旧133ms不变。
- 按固定停止条件拒绝，去探针确认NOT_RUN，不重跑/补组/组合。候选源/测试/编译产物/回执保存在s07-blob-release-v5，10个临时文件按hash移除，B管理归档未采用快照。正式A仅执行记录追加；主目录他项三文件及蓝图保持。
- BLOB_RELEASE_CANDIDATE_REJECTED / MEASUREMENT_BASELINE_BLOCKED；可采用整体修复目标仍未完成。完整136段/P02 72段/17stage/final NOT_RUN，P01读取算法/正式基线不变，P02未实施。无生产采用、push/merge/release、真实profile/模型或外部平台操作。桌面最新§38。


### S07 独立SQLite溢出页读取对照（2026-10-17，两门改善/selection阻断）

- 本轮只查BLOB/GC实际成本。先离线复核§38，再仅恢复精确释放候选一次A/B3+30同次数字时标/线程CPU诊断；五次get合计中位A3.454313ms/B3.896043ms，释放中位0.130667ms，既有GC和无GC慢请求，诊断B另有一次flags64 major。不是旧候选性能重跑或新接受。
- Core实际cache=-65536/mmap=0，否定默认小缓存猜测。原A一个请求五次get无pread；合成同内容WAL三次无pread、主文件三次各1025pread/4197931B，pread0.606—0.718ms占get0.944—1.094ms的大项。原生探针加载/64字节自测通过；不把合成分支归属移植到旧Core或旧133ms，不改检查点策略。
- 唯一新独立原生候选：同bundled SQLite仅SQLITE_DIRECT_OVERFLOW_READ=0，使用其现有页缓存分支；无新cache/mmap/VFS/连接/owner/主架构，无旧候选组合。P01 SQL/范围/读数/校验、commit复查及原容量/耐久/调度不变。原生读取分支变化明确记录，不称所有底层算法不变。
- 同编译器A/B输入仅一define不同，固定微ABBA两对全BLOB get总耗时下降44.63%/47.49%，双方165独立结果/660MiB持有及全部字节一致；12 API对照相等。新s07-overflow-cache同dbd26cfc，1837src/1004JS原样，只原子替换本树Mac native，不动pnpm硬链接A。A库98e0e8acd01c632fe5615243e1296af0372826f8783b18fc31c506f73c47459c；候选334d78a8904c1d4ab42a0cea47c62aaab6efb2b529ee7f255beb7d54f5c6a56e。尚未产品依赖集成或新基线。
- 审核→独立锁定构建→31文件402项367PASS/0FAIL/35平台NOT_RUN，未改旧断言，不代签Windows。C03-LIVE/HISTORY_LIVE各A/B一次完整oracle相同、模型1/1与2/2。
- 唯一真实S07 ABBA各3+30，120正式/60对完整oracle/正文相等，20MiB/6SQL/一次selection、25ms/256MiB子进程门保持。Context p95 12.483583→11.264125ms、CI[-2.573959,-0.551250]；请求到提交15.644208→12.593041、CI[-3.051167,-0.149083]，两项NO_REGRESSION且明确改善。selection4.553458→4.678959、CI[-1.469667,1.152459]仍INCONCLUSIVE，不舍入、不用其他门抵扣、不称确定回归。
- 各段仍165payload/660MiB retained/8major GC；未消除BLOB分配GC。selection慢请求既有GC相交也有无GC样本，缺绝对selection子区间，不能强归因。原统计离线逐值复现，audit仅证据一致性PASS、整体候选拒绝。
- 归档未采用候选，原生binary另存s07-blob-cost-v5/candidate，全部临时探针按hash移除；A仅本记录追加，主目录他项三文件及蓝图不动。去探针确认/136段/P02 72段/17stage/final NOT_RUN，不重跑/组合/改门。OVERFLOW_CACHE_CANDIDATE_REJECTED / MEASUREMENT_BASELINE_BLOCKED；可采用整体修复目标未完成，P01/基线不变、P02未实施，旧133ms UNKNOWN。桌面最新§39，完整证据s07-blob-cost-v5。


## 2026-10-17 SQLite溢出页候选按用户决定采用，selection仍待优化

用户明确要求先采用桌面§39候选，记录待优化项并继续下一项P02。当前只集成同一better-sqlite3 13.0.3/SQLite3.53.4的SQLITE_DIRECT_OVERFLOW_READ=0；P01、SourceEvidence完整读取、业务/调度/缓存容量与主架构不改。精确pnpm补丁在安装生命周期沿原node-gyp编译并原子发布至原平台loader路径；原预编译运行路径被本机编译产物替换，不增运行时旁路，打包校验实际选项。没有提交native二进制。

审核后独立冻结安装/完整build/源码质量通过。实际Mac ARM64 native SHA256=334d78a8904c1d4ab42a0cea47c62aaab6efb2b529ee7f255beb7d54f5c6a56e，与§39隔离候选逐字节相同；SQLite其他compile_options与原A相同。12组原生API等价；31文件402项=367PASS/0FAIL/35原平台NOT_RUN；构建契约16项=15PASS/0FAIL/1原Windows条件NOT_RUN。测试加载和打包native一致，原A native与主目录三份他项修改hash不变。

§39 selection原INCONCLUSIVE以及每请求20MiB/每段8次major GC保留，仍待优化；不重跑选绿、不称完整性能PASS。旧133ms继续UNKNOWN；用户此次解除继续P02的施工顺序阻断，不改变验收阈值或历史失败。后续按桌面§23执行P02，冻结本native版本为新对照，明确与原A不同。Mac证据不代签Windows x64；无push/合并/发布/真实profile/模型/Keychain/launchd。

证据：`/Users/zhuwei/Documents/Codex/sapilume-core-chain-performance-20261016/implementation-v6/`；桌面方案§40为当前执行指令，旧§39结论保留历史身份。


## 2026-10-17 P02主键分页实现，正式性能接受待验

按桌面v5 §23执行固定算法，继承用户采用的native基线50144eae及测试身份5ef3204f；仅生产selector改变。每页最多1024个原资格评估行，在同一只读transaction按主键严格前进；分页聚合拒绝计数与完整旧格式摘要；只有向量arm保留完整ID集合。pair共享一次捕获，原授权/排名顺序和每arm证明保留。精确ID分支改UNION ALL后沿原GROUP/MIN/order/limit去重，continuous显式ACTIVE使用原索引。删除全量rows/eligible对象/tuple/大JSON旧路径，无fallback、缓存、递归、worker重启或GC策略。P01、SourceEvidence、runner、schema、协议、预算和主架构未改。

审核后正式build、全workspace typecheck、源码质量、28项静态不变量及全库静态扫描通过。关联15文件187项=176PASS/0FAIL/11原平台NOT_RUN；selector40项包括旧golden、跨页/整页拒绝、完整向量IDs、pair顺序、权限/删除/head重查、页失败回滚。新增类型声明修复原型未覆盖的TS7022，SQL夹具仅换行适配原160字门，未用any或放宽门。critical worker入口的原完整断言未变，按复审后的测试源码重绑定摘要。

4项关联突变均证明会被行为断言拒绝：摘要成员、关系最终资格、关系ACTIVE直接KILLED；influence原运行因新增正确失败测试名未登记而INCONCLUSIVE，核对同一批全部AssertionError后只补4个精确目标名，原始报告重放分类KILLED，另加无关失败仍INCONCLUSIVE。保留原失败，不改断言或重新采性能样本。构建/统计脚本18项、突变分类器11项通过；分类器首次直接Node调用缺少pnpm运行环境而失败，沿锁定入口提供正确环境后通过，未改测试。证据implementation-v6保存完整原始失败、审核与分类回放；正式根门仍将按现役入口重验。

当前只标LOCAL_IMPLEMENTED / FORMAL_PERFORMANCE_PENDING。候选将按原72段P02矩阵验收，之后才按原17stage/final；原A/R03已知RSS缺陷继续显示FAILED，新B必须满足256MiB。§39 selection/GC仍待优化，旧133ms仍UNKNOWN，旧A/A未被改签通过。没有Windows原生或真实用户/模型验证、push、merge或release。


### 核心链路性能：P02首轮正式通过与最终候选准备（2026-10-17）

P02正式72段已在A=5ef3204f87be19c498b1b4c9c67d6589eecdcf17、B=bd39d4a0bda697c82ed9adde781f8a1736c916b0完成；原每场景3组ABBA、每段3预热+30正式、全部业务oracle/序号/进程清理保持。六场景全部性能非回归，R03 selection p95 276.358791→169.256459ms、ratio95[0.60398439,0.61871005]；Context 281.428708→173.420334ms、ratio95[0.60819810,0.62229034]。B R03子进程最高175.92MiB。报告performanceStatus=PASS，status=BASE_RESOURCE_FAILED：六个旧A/R03段仍因原256MiB门FAILED，不能写双臂资源通过。candidateRepairAccepted仍false，完整17stage/final待执行；证据implementation-v6/p02-72。

新增三项关联突变实际执行完成：vector generation/ambiguity直接KILLED；reranker current eligibility的旧登记漏掉新增HEAD变化测试，该测试和两项旧测试均正确AssertionError拒绝。只补精确HEAD测试名，对同一原始报告重放分类KILLED，额外无关失败仍INCONCLUSIVE。没有改业务断言、变异、阈值或采样，原失败保留。

最终standing要求修复为正式4e031860之后的直接非merge提交，实验分支含历史拒绝/撤回/merge，因此保留其全部历史，另建交付链：native A沿用5ef3204f完整tree，P02 B沿用本次相同生产源码及上述精确测试登记修正。不改standing门，不把旧SHA结果改签新SHA。最终候选重新构建，隔离蓝图绑定其精确parent/tree/记录摘要，再沿原17stage与完整final矩阵验证。P01不动，§39 selection/GC仍待优化，旧133ms仍UNKNOWN；主目录和正式蓝图不受这次隔离绑定修改。


### 核心链路性能：完整本地门通过，final阻断与业务快照测量修复（2026-10-17）

A=fe305984b81d66ca208c0c874753290a5166680e，B=42c177ebac94b191d30101094ef5224bfdb41972，隔离蓝图b6bfca2a2c7dcfb9cf3e735aa2d80a5ab5ff15b7。B原完整17stage=17PASS/0RED/0BLOCKED；七项关联突变在现役登记下实际KILLED并全部还原。Mac ARM64本地隔离证据，平台跳过不改PASS，不代签Windows/真实用户/模型。

原final计划566段；315段通过编排校验，第316段W01 A2单测完成但与B2的ordinal=0业务oracle不等，退出1；其后250段NOT_RUN。差异仅operation.state=blocked_model_setup/received，采集内容及零模型调用相同。全部原数据和失败保留，不重跑/拼接。离线以原validateSegment/compareSegments/nonRegression复核已完整26场景38指标：15NO_REGRESSION/8WITHIN_RESOLUTION/15INCONCLUSIVE/0REGRESSION，不是完整接受。

本次R03 selection p95 287.494291→170.116291ms、ratio95上界0.61151452，Context291.344292→175.124458ms、上界0.61986852；B峰值177.4375MiB，原0.90和256MiB满足。六个旧A/R03超限仍FAILED。15个未过项为L01—L06 localEndToEnd、L03/L06 Context、S02/S04/S07/S08/S10/S12/S13 Context；不能凭点估计改善或R03收益改签。

测量根因是Source采集已完成但MODEL尚未把received变为无模型终态，harness提前读取业务快照。六种受控执行顺序直接证明此状态转换、相同最终完整oracle，并证明错误终态/意外模型调用仍被拒绝。仅测试提交ee1fc3143232aaeb59a7b34a54dfbb007b3383f0增加14行：在原计时与resourceObserver.close之后，W01及C02允许采集模式等待唯一新操作达到blocked_model_setup；原30秒期限、全部旧断言和完整业务比较不变。无生产代码、调度、计时或RSS采样变更。审核、build、typecheck、源码质量通过；实际W01+六Agent×四权限模式25用例/30正式观察样本通过并完成进程清理，W01与旧A完整oracle相等。临时探针移出源码，源和结果保留证据。

当前P02_LOCAL_IMPLEMENTED / P02_MAIN_GATE_PASS / FINAL_ACCEPTANCE_BLOCKED。17stage通过只属于42c177eb，不转签后继ee1fc314或文档提交；后继测试侧修复不能解释15项统计不确定，未再跑完整final。旧A仍是旧harness，后续正式比较必须重新冻结同hash两臂且保持原身份约束，禁止将旧部分矩阵续跑拼接成PASS。§39 selection/20MiB BLOB/GC仍待优化，旧133msUNKNOWN，P01不动。主目录、原A native和正式蓝图保持；无push/合并/发布。证据implementation-v6；桌面§40.5为最新状态。


### 核心链路性能：剩余15项归因与相位前置条件隔离修复（2026-10-17）

只复核原final的15项INCONCLUSIVE；156段原记录经原validateSegment校验，原compareSegments/nonRegression逐值重现全部区间。未重跑完整矩阵。L01—L06共432样本中181次实际到达早于名义相位；72个ordinal0中26次capture等待约3—7ms，其余约250ms。最大同ordinal配对差主要来自capture跨轮询周期，不能称P02选择器确定退步。七个S目标的selection子指标中五项WITHIN_RESOLUTION，S10/S13仍INCONCLUSIVE；这些只用于归因，不新增或替换原正式门。

固定一次L03/S02/S08/S13同次数字诊断，全部原oracle相等；L03观察到Context与既有MAINTENANCE重叠而无该区间GC，不能倒推旧L03/L06尾部。S02 ordinal11的约6.317ms数据库transaction落在真实Context commit内，另有同次GC慢点；没有修改检查点。S13新样本约8.291ms中有1.937ms minor GC，但旧B2的连续慢点仍UNKNOWN，没有为了重现再次跑它。

S08/S10/S12原样本每请求143次内容SQL、568MiB BLOB，~98% Context均值位于selection之外。S08数字诊断33请求最终external约18749.52MiB，191次major GC；Context平均203.742ms，其中内容读取186.377ms、GC pause交叠8.771ms，不能把背景GC或剩余读取成本按暂停时长简单相加。追加唯一S08只读sqlite3_db_status探针，原缓存/SQL/断言不变：30正式请求平均123237.633 cache miss、24627.4 hit、cache_used=65.813965MiB。证明页缓存未命中与GC并存，不把计数冒充物理磁盘读取量/时长。临时C扩展和两批TS探针均移至外部证据，未写入产品；未试调cache_size、mmap、GC或重试旧方案。§23.3禁止连接PRAGMA变化，database-integrity原断言固定64MiB；不能擅自扩容或改断言通过。

测试侧隔离候选仅补齐chainSample到达前置条件：观察现役runLanePass的首次CAPTURE完成，并确认原绝对相位时刻已到；观察器在t0前恢复原方法。250ms、MODEL 50ms偏移、六相位、原t0..t6计时及全部旧断言保持，W01代码完全未改，生产源码无差异。六个实际runner/fake-clock相位用例与未完成/错误传递用例7/7通过；故意去掉完成条件的反例2项正确失败。原统计脚本11项通过，双臂build、性能类型检查、源码质量通过。

固定L03/L06各一组ABBA、每段1预热+6正式，共48正式；两臂与各自旧记录完整oracle相等、全部实际相位条件成立。L03端到端CI[-5.985750,0.034708]ms为WITHIN_RESOLUTION；L06端到端[-4.173626,-2.293624]、Context[-2.460126,-0.860250]为NO_REGRESSION；L03 Context[-5.091250,1.618125]仍INCONCLUSIVE。报告保留TARGETED_NOT_ACCEPTED，不加组数、不复跑碰运气。修正相位机制得到验证，不等于15项或全部性能已接受。

此候选保存在隔离分支codex/core-chain-arrival-v7；原交付分支codex/core-chain-delivery-p02仍为58ab7fc3。临时A侧同hash测试修复已完整撤回并恢复自身build，基线fe305984未改签；未来正式比较仍须重新冻结同hash两臂。当前生产42c177eb、P01、W01、旧133ms、原15项历史判定及17stage/final证据不变。完整验收NOT_RUN，剩余Context阻断未解除；无push/merge/release或外部平台/真实profile操作。证据remaining-15-v7；桌面§41为最新接手状态。


### 核心链路性能：按用户决定采用无返回历史观察器（2026-10-18）

用户要求从此前方案中选择最优项执行后进入下一项。本次选用桌面§46的观察器修复：删除内容 get/all 的 Vitest 返回历史持有，完整读取、返回对象、异常、计数、reset 与方法恢复保持。将这一现有 owner 移到 performance/core-chain-content-reads.ts 以直接测试，原内联实现删除；原计时/业务断言无变化，新文件纳入 harness hash。不是生产链路提速或新架构。P01、W01、相位、P02/SQLite均不改。

源码逐字核对与此前候选算法一致，原计时及oracle代码逐字未改；锁定build、性能类型检查、源码质量通过（质量用例12通过、1平台条件未运行）。真实SQLite值/异常/恢复/描述符与独立子进程WeakRef回收5项、相位7项、资源2项共14通过；原统计脚本11通过。无探针S08单臂3预热+30正式，全部原断言、历史正文/oracle、143次SQL/568MiB返回和资源/进程清理通过。没有新增性能比较，未强制GC到计时进程。

本次是用户授权采用，不是§46 selection INCONCLUSIVE转PASS；原15项正式状态和旧133ms UNKNOWN保留。新harness必须同时应用到今后两臂并独立冻结身份，不能同旧spy数据拼接。完整校准和17stage/566段尚未运行；Windows x64未实测。下一项固定L03 Context，先审查§44现有worker校验候选与新测量口径，不能自动把其历史小规模PASS转签新组合或正式验收。

证据：/Users/zhuwei/Documents/Codex/sapilume-core-chain-performance-20261016/observer-adoption-v13/；桌面方案§48。无主目录合并、push、release或真实profile操作。


### 核心链路性能：下一项L03定向执行，S08仍不确定（2026-10-18）

在fda46f6d采用的同一观察器口径下，独立worktree实际实施§44精确worker解释校验候选；A仍为原worker，B仅两文件差异。先审核/锁定构建，再真实子进程错误恢复/撤权/close和Core配置隔离；关联94通过、11平台条件跳过，类型及源码质量通过。无诊断探针的一次固定L03→S08 ABBA共144正式样本，全部原业务oracle、正文、读取和资源断言保持。L03四项原门通过；S08 Context/selection/请求到提交仍INCONCLUSIVE，原差值CI分别[-4.453666,8.861750]/[-0.369625,1.609959]/[-4.425918,9.699458]ms。按事前规则S07和完整校准/正式验收NOT_RUN，不补组重跑、不采用worker候选。原统计器逐值重放7项一致。

唯一新采用项仍为fda46f6d观察器；原15项、P01排除、W01/相位/P02/SQLite及133ms UNKNOWN不改。未采用候选源码/关键编译输出/回执另存context-validation-v14，工作区收尾归档。桌面§49记录全部结果；没有主目录合并、push、release或外部平台验证。

### 2026-10-26 优化修复：R07 恢复文件提交与资源退休责任链

本次为用户明确授权的本地维护，产品基线为 aa17d8e8e17c2cbe37566039ab5d859dd4b36d26，全部源码仍未提交；不改写既有 P6 standing 或历史回执。维护范围与全部 61 项处置记录在桌面《Sapilume优化修复施工进度与验收记录-2026-10-26.md》；本片精确候选、逐文件摘要、命令与历史失败保存在 `/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-02/`。本段只记录实现与验收分母，不宣称该目录中尚未产生的最终回执已通过。

R07 直接修改现 backup/restore 文件 owner，以 `.pre-restore` 和 `.pre-restore-committed` 区分提交前恢复与提交后旧文件清理；按各平台原成员集合 main-last 移动，保留目录持久性屏障。删除预删旧库、提交后清理错误进入回滚、部分 undo 首错停止，以及 cleanupPending 被转成普通恢复失败的路径。离线/在线、Windows 分支、启动恢复、CLI/HTTP/UI 和大库 runner 同步消费提交事实及有限清理结果。无旧库不制造清理任务；冲突或不能确定完整代时保留文件。具体持久化合同及合法残留边界以蓝图 P1 §13.2 的 2026-10-26 维护补充为准。

同一链的 snapshot/staging 活句柄与未确认退出的完整性 reader 交还原 runtime/offline 退休 owner；有限 close 失败保留首因和原句柄，不先删文件或释放原锁。CLI 和大库 runner 从操作开始接入取消；操作可按原期限报告失败，reader 实际 close 前保持父进程及所持序列化资源，迟到 close 只触发原退休路径有限重试。没有新增 job、数据库或通用恢复状态机；不承诺父进程被强杀、断电后的进程容器保证。

本片验收分母包括真实 SAPBK02/current-schema 离线与在线、每阶段文件集故障与重启、实际子进程取消/迟到退出/锁、Source 删除与权限/tombstone/epoch、runtime 退休、严格 HTTP 与中英 UI、原 portable/restore 正式入口与真实变异，以及原 2/8 GiB backup-large 规模/样本/阈值。最终本地回执须绑定完整同候选；Windows x64 原生文件共享/锁/句柄/终止及平台全量分母仍未运行，不能用本机共享测试代签。未使用真实用户数据、当前 Keychain/launchd、实际 reset、付费模型、远程 CI；未提交、推送或发布。

### 2026-10-26 优化修复：R05 包 Connector 合同收敛

SAPKG01 reader 与现役测试 writer 改为共同消费 contracts 的 AGENT_CONNECTOR_CONTRACT_VERSION；删除独立 literal15。旧15公共签名向量原字节与摘要保留为拒绝反例，当前16向量由不导入产品代码的独立构造器核对。修改版本字节并重算非认证 content hash 仍不能通过原签名。portable 的历史14/15恢复格式继续支持。

aa17d8e8 基线上的源码候选 diff SHA256 为 70ae20f961b08ad2327872ba16486ae348c5555604f3f4ed7ab714651380fc5a；锁定构建后，包格式/信任/升级/崩溃/Store/激活/launcher/permission/attestation/portable semantic 共10套件61通过、6原平台条件跳过，严格类型、源码质量、构建合同及跨仓 standing 通过。合法当前包沿原隔离升级成功链，旧包在 materialize/barrier 前拒绝。此源码回执不转签后续文档或其他批次；完整最终候选和文档检查保存在外部 evidence/batch-03-r05。

本机为 macOS ARM64；测试覆盖 darwin arm64/x64 与 Windows x64 包身份元数据，未执行 Windows 原生 package upgrade，不能宣称全平台采用。R07 原功能回执与性能失败继续保留，安装恢复前置闭合后再处理其备份性能责任链。全部源码未提交，无外部发布或真实凭证操作。

### 2026-10-26 优化修复：IL-O2 retained provenance 消费者一致性

安装 provenance 两个现役值由纯合同 installation-provenance.ts 统一定义，完整 Store 的 ACTIVE/retained schema 与窄 launcher reader 共同消费；删除四处独立值域及 materializer 的单值 retained 参数副本。生产重装 materializer 直接引用原接口参数合同，原数据 generation/binding/root/restoreEpoch/provenance 保留，不新增状态、fallback 或 launcher 业务依赖。

源码候选为 aa17d8e8 + 未提交 diff 5cb74cf9be524ad59c6eb1b3d7a3614a7fdb04872b630cbf15dfe4b30507e6c6。锁定构建后12套件146通过、12原平台条件跳过；正式 lifecycle 门10套件143通过、5原跳过；类型、源码质量、构建合同、standing、平台可靠性门通过，1310个现役声明按原matcher唯一定位（不是1310个变异已杀死）。独立v2只读复核无阻断项。前轮4个测试夹具前置失败及一次额外mutation入口前置失败均保留，不覆盖为绿色。精确命令、日志、逐文件摘要、候选及回退补丁在外部 evidence/batch-03-ilo2。

新增矩阵覆盖真实retained卸载→完整编码→窄读取→同平台layout→CLI安装/修复/规划删除/执行删除；CLI状态分派与coordinator执行真实代码，native服务/凭证/materializer工厂依赖隔离。生产materializer另有两值实际材料化、DB原字节保留验证。未知provenance、malformed根、实际错误根hash/inode、runtime平台/架构/路径仍拒绝；future coordinator保持opaque exact bytes。以上不代签Windows x64 native或真实服务/凭证全链，也不替代最终整合全门。未提交或推送。

### 2026-10-26 优化修复 IL-01：固定容器、初始日志与安装恢复

在原 process-directory-lock、INSTALL preparation/action-plan/rollback 与 main 首次TARGET入口修复。固定7种容器、macOS两路初始日志先持久intent，再原native独占创建并绑定实际创建身份；原创建fd保持至CAS后。所有INSTALL材料化消费者显式接收父身份，exact-file原native create/remove也在同父句柄校验身份。prepare事实仅经原artifact绑定CAS单向移交；旧已publish未bind的MATERIALIZED artifact保持原字节和删除权。回滚保留未知对象，逆序清已拥有空容器，operations父在artifact后、Store前清；原行政control/仲裁保留，同根可再次正常安装。

新增真实coordinator故障矩阵覆盖同根重装、7个容器实际删除后恢复、创建前后及identity CAS中断、目录替换、未确认空日志拒绝、A/后生B轮转、旧artifact同字节恢复、错误action与父替换。首次TARGET使用built main、真实继承fd1/fd2的隔离子进程；Core后续入口与平台副作用只在测试中截断，不冒充launchd证明。原消费者、基线采用、retained/fresh reinstall、库存删除和新schema的关联验收须绑定最终未提交文件摘要，不能拼接中间候选。

此记录的施工验证仍在进行；中间25项协议、60项原Core消费者及23项bridge用例通过，平台跳过独立记录，原质量门曾因artifact文件805行超过800失败，现将原字节校验函数归入已有validation模块，算法和门槛不变。最终回执以桌面施工记录及本任务batch-04-il01证据为准。没有提交、push、当前用户数据/Keychain/launchd、实际reset、模型、远程CI或发布操作；Windows x64仍NOT_RUN。

### 2026-10-27 优化修复 IF-01：同operation数据材料化与资源交接

原BASELINE/PREPARING Store增加可选的source/stage/writer事实，沿原三锁协调materializer、Windows BACKUP/CHECKPOINT READY/START、真实child/DB退休、legacy Core锁后guard与main完整退休等待。删除旧无归属递归stage清理、无锁延迟清理和child未获START即开DB路径。Mac用原native writer预留0600主文件；原Windows目标预留owner保持。新旧意图只在同operation/generation/binding中转换，不复制业务状态owner。

原实际coordinator反例显示：普通失败补偿后源有合法新row，旧已publish/no-intent目标仍会被直接采用而丢行。当前对新意图先DISCARD精确退役再恢复旧service；历史unbound目标先原完整DB验证并复核root/DB身份，仅登记DISCARD专用发布身份后同IDs重建当前源。已采用pair及旧same-binding兼容分支不误删；未知历史非空stage仍保留拒绝。

v7中间候选构建、类型、质量通过，13文件118PASS/35原平台SKIP；覆盖原baseline正常/硬崩溃/退役、正常失败后同IDs新写重试、历史unbound新写保真、stage部分/完整/sidecar/外来成员/link/身份替换、DISCARD CAS与unlink故障、三锁/DB清理、actual Core guard和actual main invocation。Windows进程身份四态仅mock；真实Windows x64及当前用户服务/凭证未运行。原v1/v2/v4/v5/v6失败与v3证据runner未启动错误均保留，未拼接绿色。

为保持原验收分母，原coordinator中的三个baseline测试按责任链移入installation-lifecycle-baseline.test.ts，并同步lifecycle、Windows Core及adverse入口；新材料化/握手/CLI测试进入对应生命周期入口。完整候选关联验收、性能对照与最终复核仍在进行，以桌面61项施工记录和外部evidence/batch-05-if01精确摘要为准；未提交、推送或发布。

### 2026-10-27 优化修复 IL-02：共享根仲裁与 reset 方案复核

原 process-directory-lock 的 OS 仲裁能力与可移动 token 分离；Core、fresh install 和所有 lifecycle baton 获取在创建受保护根/control 前使用同一原默认根 sibling key。现有 token、精确 owner/residue 回收与边界不变。BASELINE 在源/child 退役、fence 和 RESTART_VERIFYING 已持久后，仅让出 OS gate 给实际 stable launcher，保留 live Core token；target 退役后只重获原 parent/file 身份，丢失或替换不得重建。旧 reset 的 relocated release 消费同一物理 token 迁移能力，不新增通用 journal 或第二状态 owner。

普通测试将 sibling 仲裁包在各自隔离容器内；性能 fixture 保留原路径深度、1000 次分母与阈值，仅在所有子进程/锁退役后精确清理本次 gate。真实子进程覆盖 moved-root 的 Core/INSTALL 拒绝且不重建根、managed handoff、原 gate 丢失/替换拒绝。新增 actual built launcher 的 imported Core 失败/锁退休断言，保留原成功、attestation、activation rollback 断言并人工复审 critical owner 绑定。

共享锁责任链尚待最终同候选关联验收；中间失败与精确命令/摘要保存在外部 evidence/batch-06-il02，不能拼接为整项绿色。reset 主体尚未改写：现 OpenClaw 公开接口不能精确恢复已删的 machine-managed install record 原 provenance，原 capture/restore 也不是 remove 的逆；原定 credential 前回滚合同因此仍缺可执行闭环。不得私写外部 SQLite、丢弃原字段或擅改不可逆边界。Codex public config inverse 可施工但尚未实现，native CLI 跨父进程退休、持久 before 容量与断点恢复也仍开放。IL-02 保持未完成，Windows x64 原生 NOT_RUN，reset 的 Windows unsupported 范围不变。未执行真实用户数据、服务、凭证或 actual reset；未提交、推送或发布。

IL-02 关联验收 v1 的完整 coverage 暴露 3 组生产 import 环和 4 项恢复用例超时；原始失败保留。将 reserved-backup-target / PreparedFreshInstall 类型归入原窄合同、布局路径函数归回 install-layout，并原子更新所有现役导入，删除旧定义且不回导出。真实原 runner 诊断确认 3387392 字节 Buffer 深比较单条耗时 4864ms；两处改用完整 Buffer.equals，保留原5秒、源字节与恢复断言。修后构建、类型、质量及6文件99 PASS/11 SKIP通过；无环断言保持原分母。最终同候选关联验收仍待执行；此处不把局部通过写成采用或 Windows 原生证明。

### 2026-10-27 优化修复 AP-01：profile 凭据回滚与清理反馈

ExternalSearchProfileCommand 在任何 native create 前准备并校验完整纯 profile（含全部 keep、allowlist 组合和连续槽位）。本次新随机账号只进入局部 attempted refs，明确 AlreadyExists 排除；创建后验证拒绝同样结算该尝试。提交仍由原 generation CAS、restoreEpoch 重查、profile 保存、未发送搜索取消及旧凭据清理入队组成一个 SQLite 事务。成功 profile 的旧凭据清理语义保持。

失败时逐项即时删除，删除失败独立尝试现 UserControl cleanup queue；入队失败也继续余项，结束后保留原保存首因和全部清理失败。删除原首错退出循环和仅 create fulfilled 才追踪的路径。没有新增预登记、状态机或跨 store 原子承诺。HTTP 仅返回 profile 未保存与最多三个非秘密 ref 的 RECORDED/NOT_RECORDED 投影；设置页中英反馈明确区分持久记录是否保存，去重成功不虚称 worker 必然重试。普通未知命令的反馈合同不变。

中间 v2 构建/类型通过，真实 SQLite、HTTP 和现有 worker 70 项通过，客户端/设置页21项通过；v1 测试 Promise.withResolvers 类型失败原样保留。v5 补充合法 allowlist/未知 keep 及有实际搜索任务的事务矩阵，8套件166项Core、4套件46项UI/客户端、原5个错误分类行为变异、质量/standing全部通过。随后等待凭据的时间戳反例v6实证前移校验导致提交时间提前，已恢复create完成后一次取得时间并用于profile/cancel/旧ref记录；v7同候选完整验收待结算。最终结果以桌面施工记录和外部 evidence/batch-08-ap01 精确候选回执为准。所有 credentials 为内存合成，SQLite/profile 隔离；macOS native Keychain 未授权未运行，Windows x64 环境缺失未运行。本片不把断电前尚未入队的 ref 描述为已持久接管；未提交或推送。


### 2026-10-27 优化修复 MG-01：query-plan 删除与原发送事实责任链

在原attempt表/trigger、codec、transport、work、claim、budget及共享CG accepted-cut guard修复，新增0065 forward migration；原0049/0064及受支持旧归档保留。严格live/REDACTED/UNKNOWN union替代清NULL与空对象fallback；删除同步清私人input/result/目的地URL，所有终态也清理，独立WEB Source与receipt引用保留。全部现役TS与JS transport消费者原子升级，费用先记、内容后验原claim/delete/restore边界；可信响应才确认发送，确认未发送保留durable intent但不计网络消费，未知沿原runner结算。迟到费用不退款、不恢复payload、不重开circuit；零费用只补attempt。原取消/撤权清claim方法归入已有claim store，发送snapshot校验归入已有领域合同，无新状态或owner。

施工中间结果保留在本任务evidence/batch-10-mg01：v42构建/类型及100关联用例通过；v43原M06/M07/M08/M09/M18-intent五项真实mutation均KILLED；v49构建/类型及75关联用例通过，含真实Core Source preview-confirm、deferred SEARCH晚回执和旧64 SAPBK02 staging。v47零费用晚回执推进预算版本的失败证据保留，原预算owner已修。不能将中间结果拼成后续候选验收。每项仅运行关联检查，全量门禁依用户要求留最终整合；macOS隔离合成范围，不代签Windows x64原生、付费服务、实际reset或发布。未提交/推送，当前提交standing仍0001—0063；完整未提交文件摘要、回退前像和全部61项状态以桌面施工记录为准。


### 2026-10-27 优化修复 EV-S02：初始预算估计与当前资源恢复

在原 LearningMethodEvaluation/SQLite EV work、CapabilityLearning revise 和激活消费者修复。删除冻结 availability 的执行早退与激活SQL资格条件；初始协议字节、效果范围、硬预算、种子/留出/初始库和截止不变。按当前有效日额度、UTC实际账、未建root与合法剩余重试计算有限等待，仍使用同work PENDING/原因及原配置唤醒；实际调用/计算/槽分配保留原owner。原revise共用资格并以successor savepoint保留已结算失败/费用，只对L3精确evaluation容量不足延期，不重放旧效果。激活核真实已知usage及硬限，完整终点不要求新资源。UI标明初始估计并显示预算/容量等待；旧历史终态解码保留。依赖类型归入已有capability-learning contract，容量异常类归入已有EV persistence contract，旧定义/导入删除，无新migration或状态机。

原4→20反例v53已在当前真实HTTP/SQLite/worker复现；v57构建、类型、28项预算/生命周期测试及关联UI通过，包括四条失败入口容量故障、真实Core重启与到期跨界runner。v53–v56失败记录保留在本任务evidence/batch-11-evs02。完整6+24/激活回退、M10、关联E2E与性能尚待稳定候选验收，不拼接中间绿色；合成评分不代签真实模型收益或长期自然日结果。仅隔离本地验证，Windows x64原生NOT_RUN，全量最终整合；未提交、推送或发布。


### 2026-10-27 优化修复 CG-03：接受时固定原会话目标

原 SE 接受事务在 durable turn 保存无正文 HookConversationCut；命令前固定 Source 的相邻 USER/ASSISTANT 与 gap/未知顺序守卫决定唯一目标或无目标。HISTORY 首次 LIVE 观察复用原分配器，保持原 acceptance/origin/revision；重放不改变顺序。0066 forward migration、当前 schema/restore、drainer/nativeTurnId、composition/CG 合同/codec/reader/resolver 同步升级；普通 claim/replay 不再解析 cut，实际意图才在原提交事务内窄读。原 accept 事务承担分配与事实原子性，删除重复内层事务/点读并合并有界分配器校验查询。删除全局 findLatestRoleSpan/findLatestSpanJoinByRole fallback 全链，明确 refs/quote/原 coverage 和真实历史范围入口保留。

原真实 Core A/B 反例 v62 证实错误跨会话冻结，显式 refs 对照成功且模型发送为零；v63 真实历史导入→LIVE 对照否决仅 origin=LIVE 的收缩方案。v70 两个真实恢复反例暴露同 scope 旧目标替换与过低未知上界，已由原校验 owner 复用纯资格规则修正；authenticated 损坏归档真实 stage 在启用前拒绝，旧合法归档保留。v74 构建/类型/局部质量与 41 项 Core、SQLite、迁移及恢复测试通过，含重放/回滚/删除/有限等待/重启和安全整数边界。中间失败原样保存，不能拼接为最终候选验收。

最终关联验收、性能与平台缺口由本任务 evidence/batch-12-cg03 的精确未提交候选回执及桌面 61 项记录结算。v69/v72/v73 性能未获采用资格；DS 前置性能失败仍单列。只用临时合成数据和本地服务，不使用真实用户或付费模型；Windows x64 与六个原生 Agent 完整现场范围 NOT_RUN，不把公共测试代签。原历史 migration、旧完整恢复格式与既有权限/delete/model 边界保留。全量门禁最终整合执行，未提交、推送或发布。


### 2026-10-28 优化修复 DS-02、SE-01 与 SUR-R1 的证据边界

DS-02 在原目录 reconcile 统一格式/大小准入，reader 在真实 FD body 分配前验证冻结 maxBytes、精确 BigInt size、取消与 deadline，保留 64 KiB 分段、post-close identity 与 Windows 同 FD 第二遍。删除重复准入分支，所有现役 reader consumer 同步。v85 原本地构建/类型/质量、136 Core 测试、6 native directory 测试、6 原 mutation、1 原目录 E2E 通过（另两处 Windows 专属跳过），真实 DB 重启与边界/取消/故障覆盖已记录。性能对照混合，不能据此声明性能不回退；Windows 原生未运行。完整精确候选和回退见本任务 batch-13-ds02；不是当前整合候选的全量绿色。

SE-01 v86 仅复现原问题：真实 native page 后跨父目录移动导致仍存在的 Source 进入 CONTENT_REMOVED；未实现或采用 SE 修复。Windows pending OVERLAPPED 的真实终结与有界取消/restore 等待、原支持文件系统与 O(D) 句柄门未闭合。反例测试原样归档到本任务 batch-14-se01，不混入成功验收；不通过永久 gap、文件系统白名单或后台遗留资源规避要求。

SUR-R1 原 Windows socket owner 推广为共享 verifiedLoopbackJson，原 raw parser 更名为 loopback-connection。Mac fetch、重复 launcher health/ticket 连接、private transport platform 与旧别名退出；platform 仍用于原目录和凭据选择。每次 health 与一个业务请求同 socket，敏感组装和 launcher credential read 在 health 后；单调绝对 deadline 补齐同步 prepare 过期窗口；error observer 保留到实际 close，主错误和 close 错误独立保留。原 6 条静态 mutation 等价迁移，原 2 条实际 socket mutation 提升到共享平台，完整入口继续消费同一集合；Windows preflight 增补实际共享边界回归，原平台分母不减少。

v87 构建通过、两原反例按预期失败；v88 构建/类型通过、原反例转绿，新增 Context 夹具的缺失 detailCode 按现合同修正。v89–v91 的测试类型和 validation-source 行长失败保留，未放宽原阈值。T01–T13 完整关联验收、性能与平台状态以本任务 batch-15-surr1 和桌面 61 项记录的最终精确未提交候选为准，不拼接中间绿色。真实回压返回 false 与 close 事件抑制的测试是原 socket 故障 seam，不伪称自然发生的内核资源故障。未访问当前 Keychain/launchd/profile、付费服务或真实用户数据；Windows 原生/真实 Agent 宿主未运行，不提交或推送；全量门禁留最终整合。


### 2026-10-28 优化修复 CG-02 / SUR-03 的直接命令责任链

本轮按已定案合同修正 Cognition.submit/direct coordinator：显式 expected 原样冻结，首次缺省仅捕获一次，幂等重放只为省略输入复用已接受目标；typed ReplayConflict 由 Browser/Codex 映射409，Windows batch 保持单项隔离。合法不存在目标原先触发 target_cognition_id 外键500，本片复用原 nullable 绑定形成持久 NEEDS_TARGET，不清空显式 hint、不自动升级后来出现的目标。旧摘要和0005迁移保持；不可达 withdrawn 分支删除，历史回执 reader 保留。

浏览器首发与404重投采用同一冻结 payload；旧用途缺省false，true/false不丢。CAS conflict 刷新详情、保留草稿和 opt-in；409只读取原回执、不把被拒 FORGET 套到旧 CORRECT 结果。原会话恢复与60秒观察合同保持；迟到响应不能更新卸载页面，排队发送在实际 dispatch 前检查取消。结构化执行保护新增专用 NEEDS_TARGET reason，并升级原应用提示及工坊双语说明。 真实 focus→session→detail 回归还确认普通 Hive 更新原先会销毁已保留草稿；现于原 Inspector 区分内容刷新与交互身份，保留 installation/user/session/permission/delete/schema 清理，并取消失效 Context 解释请求。v119 的34项关联UI检查及10项真实浏览器流程通过；最终关联候选另行冻结，不将该中间结果拼接为验收。

原反例、测试夹具类型/时序失败均保留。关联小范围验证和局部性能比较仍按同候选进行，精确未提交 diff、逐文件摘要、删除路径、命令及最终结果由桌面61项施工记录与 batch-16-cg02-sur03 证据保存。没有提交、推送、真实用户/Keychain/launchd/付费模型操作；Windows x64原生未提供，全量验收留最终整合，当前不声称全平台可采用。


### 2026-10-28 优化修复 UI-R1：完整 Hive cut 与真实缓存取消

原 ReadModelStore.completeBatch 在 Hive apply/receipt/watermark 同一事务推进现有 display epoch；原 read-model stack 同步读取 tile/status，全部 Core/HTTP 接线同步升级。组合输出采用 CoreStack 现役同名字段，删除重复属性改名。原 merge 删除最大水位选择，只接纳完整同 cut viewport；tile、列表、MOC 各自保持原责任边界。原 hook 每轮一个 timer/group，mismatch 250/500/1000/2000ms 饱和退避、成功归零；连续20轮后仍可自动恢复，CURRENT/DEGRADED/FAILED停止，不引入手动降级。

三个缓存页面消费当轮确认的 protection；原缓存异步链将 signal 传至实际 IndexedDB owner，提交与回滚只按 oncomplete/onabort。删除忽略确认失败、用取消覆盖首个底层错误、旧页面共用 tile/list 状态及手工两文件测试加载路径。Sources 的目录读附原请求 protection 和 controller；观察保护变化即清理/取消旧读和命令UI寿命，同 identity 自动重读一次，普通轮询不反复重载。Sources/Workshop 按当前显示响应比较 protection，避免旧 Provider 造成合法新行闪退。目录响应没有服务器 generation，不宣称全页原子快照；已经发出的目录命令不因 UI 取消而被伪称撤销。

v142 中间候选通过实际 Core/HTTP 在批次之间撤回认知的浏览器反例：真实缩放/pan 打开多批 viewport，自动恢复后原生缓存拥有完整新组，未绘制撤回 cell；此为显示合同验证，不是 DataLifecycle 删除泄漏证明。v145 中间候选构建/类型/局部质量、Hive27/Core44、原30项行为变异及原生缓存取消12项通过；配额1项仍因无法触发原生 quota 而 NOT_RUN。v146 修后 Sources/Workshop 62项通过，未提交 diff为0fe2d7dce13fa8958106053ab4e15cbc35a2bd7e77d9fc53edceefaebdcd1c4a；各中间候选不拼接为最终验收。

全部原失败保留，quota触发失败不改写为通过；Windows x64原生、固定前后性能及本项稳定候选关联验收仍待独立回执。P1/P5浏览器性能消费者按真实tile与列表区域更新定位，原1000 corpus、warmup/30 samples、tile+list及阈值均保留。最终结果、候选摘要、删除归零与回退前像由桌面61项施工记录及本任务 batch-17-uir1保存。SUR-O1仍后置；全量门禁留最终整合；未提交、推送、使用真实用户或付费服务。


### UI-R1 v147—v151：关联验收与取消回调复核（未采用）

v147—v149 产品未提交 diff `ba14be22e450ae0e6da43449c30c1c7f27a33bd48bab7386d21a25e62653c5d4` 的构建、类型、局部质量门、Core 91 / UI 214 测试通过；v148 补齐原 `build:stable-runtime` 后，浏览器 37 PASS / 原生 quota 1 NOT_RUN，30 个原行为变异全部 KILLED。v147 缺少稳定 runtime 的 14 个失败保留，不计功能验收。Windows x64 仅静态锚点，原生未运行。

v149 固定修复前快照与该候选的对应性能对照：两侧 30×64 增量与 5 项浏览器场景通过；20 万条冷收敛两侧失败。候选 cold p95 5239.71 ms、bind max 1910.76 ms、lag p99 83.72 ms，分别超原 5000/1000/50 ms 门；基线 cold p95 5028.71 ms、bind max 1671.76 ms。原阈值未改，不据此猜测原因或宣布性能通过。

最终 diff 复核发现原 `deleteIndexedRecord` 与 `advanceIndexedCondition` 的嵌套回调未继续检查 signal。v151 真实 Chromium 在 put/reconcile/evict 的维护请求 success 与原回调之间取消，4 个反例全部 RED：三条出现已终止事务访问异常，一条仍尝试 condition 写入。现原 helper 透传已有 signal，入口及回调均停止已取消路径，原 transaction 终态 owner、CAS 与提交后 retention 语义不变；修后证据另记，不能沿用 v149 为新候选签 PASS。

完整日志、固定采样计划和候选补丁位于外部施工证据 `evidence/batch-17-uir1`；本段保持各历史候选事实，最终整合、原生 quota 与 Windows 缺口仍独立。

v152 原位补齐维护 helper 的取消信号后，构建、UI/E2E 类型及 cache/SessionProvider 62 个测试通过；真实 Chromium 原有与新增取消分母 16 PASS，原生 quota 1 NOT_RUN。四个 v151 反例均转绿，完整 records/latest 快照回滚、零取消后写尝试、零 pageerror 断言保留。此后仍需固定候选的关联收口；v149 冷启动性能红门未定位，不能据这次取消修复宣称消失。


### 2026-10-28 SUR-O1：两 store 元数据维护候选（尚未采用）

原 v4 IndexedDB put/reconcile/purge/evict/stats 的全正文 getAll 改为 v5 原 records store 的16字段非唯一索引和 openKeyCursor；latest仍是同一个指针与condition owner，没有第三store或计数器。只有持久layoutVersion以0编码null，公共key及none编码不变。原policy共享metadata校验；count与有效索引行数不符或metadata非法时，在原事务清可重建records/latest指针，保留原snapshot并推进version；put返回false、reconcile返回null，stats返回0。condition非法或耗尽仍报原错误，不能重置制造ABA。

backend.records及全部维护getAll、三个旧索引同片删除；memory backend、stats、实际页面故障夹具、Windows更高版本测试和Core保护锚点原子升级。精确get/touch/delete仍是点操作。原TTL、容量、Unicode LRU、跨session descriptor清理、指针CAS、事务边界、quota恢复和两次有界写规则保持。v4升级丢弃可重建cache；blocked/250ms timeout关闭迟到连接并走现网络，旧客户端遇更高版本不降级。

同owner复核还发现过期刷新时，旧指针清理回调会排到新指针写入之后；当前在原body put成功回调中排入新指针，仍只由oncomplete/onabort结算。原取消、完整回滚及新过期刷新反例保留。get与touch间出现脏record时不对非法key编码，交给原facade清理。新增索引编解码/游标函数按职责拆成无状态内部文件，保留原800行质量门。

v156浏览器打包夹具缺resolveDir而未运行；v157一项新测试误判原VERSION_EXHAUSTED错误；v159原质量门888>800失败；这些历史均保留。v161真实浏览器过期刷新反例失败，同时原reporter因仅做UI构建而拒绝全候选绑定，属于诊断证据、不作正式验收。v162真实页面发现两处v4夹具残留（持久0转none、期望DB版本），已同步且保留合法记录/自动恢复断言。v163原根构建和stable-runtime、类型、局部质量、Core39/UI151/浏览器68通过，1原生quota及9 Windows用例NOT_RUN；关联变异尚未运行。

固定性能只允许post-UI v4 v155对照：0/64/96条522254-byte record另加19-byte sentinel，2warmup、10pairs、5AB/5BA与原阈值。当前未执行性能、未签署采用。后续精确候选及最终关联/性能结果维护于桌面61项施工记录和外部本批回执，不能把本段历史绿色拼接为新候选PASS。Windows x64原生、实际quota触发和最终整合门仍开放；本批无提交、推送或真实profile操作。


### 2026-10-28 AC-01：learned 输出 producer 与历史解释候选（未采用）

原 Action emit_result 不再把全部 learned 输出硬编码为 COMPUTED，也不再构造缺少 attempt 的 execution:node 引用。现沿冻结 TASK_METHOD revision、exact dependency digest 和原 RESULT_COMMITTED step 元数据追溯实际 emit.input；infer为HYPOTHESIS/null，真实compute绑定实际execution/node/成功attempt，来源不足为UNKNOWN/null。遍历限156个现有地址，禁止循环、第三层依赖和不匹配回执；不读已清理中间正文、不执行额外程序/模型、不新增表或第二状态owner。

推断输入经compute处理时，conditions及limits保留未验证限定；未采用的infer不污染输出，Context和observation重读按实际数据依赖处理。原直接output/ref/schema/view校验、预算、权限/撤销/删除、TRAIN/EVALUATE隔离及最终Source事务不变。历史Source正文/hash不重写，readStatus使用同一类型解释供HTTP、UI和native消费；旧格式不能重建来源则UNKNOWN，必要限定放不下也不伪称计算事实。

v171实际生成/训练/工程资格/激活/TASK四个反例RED保留；v172测试spy缺this类型、v173四例未接失败settling runner、v174新测试长行均记录原失败并修正，未降断言/阈值。v175构建、局部原质量门、Action49、native协议23、UI15通过；native含baseline/infer/compute隔离实际stdio MCP，未证明真实Agent应用。历史portable、关联变异与固定P6性能仍待稳定候选验收，Windows x64原生NOT_RUN。完整分母和候选diff/回退前像维护于外部batch-19-ac01及桌面61项记录；无提交、推送、真实用户数据、Keychain/launchd或付费模型操作，全量整合门仍留最后。

v176稳定关联构建/类型/质量、Core158通过（Windows专用1跳过）、Codex转发/UI/真实浏览器及10个行为变异全部通过；旧错误COMPUTED格式经真实加密portable导出/恢复后正文与hash不变且不恢复ac执行/step/权限。性能入口复核发现原Core计时读取1000条baseline执行，故在保留create/accept/read/cancel原四项、1000语料、3warmup/30samples及全部阈值的前提下补充learned readStatus计时（同200ms读取上限），冻结基线与候选使用同一测量代码。性能与包含此测量补充的最终关联回执仍待执行，不能沿用v176签新候选PASS。


v177关联验收（含补充性能入口类型检查）通过。v178首轮固定性能基线/候选四个绝对门均通过，但learned读取p95为0.297958→0.367458ms（+23.33%）、cancel为0.207125→0.251541ms（+21.44%），超过预先冻结的相对10%界限，故该候选性能未合格，原记录保留。实际SQL诊断v179证明readStatus已经读取有界step列表后又按输出依赖读取两次回执；v180在原SQLite step owner内复用同次列表返回的元数据，emit仍使用原单点读取，不新增持久缓存、状态或额外执行。原312条上限、尝试顺序、权限/输出门和公共steps结构不变。构建、Core测试类型与44项关联测试通过；取消耗时变化尚未归因，未改取消代码。新候选仍须同分母关联验收及预先冻结的独立性能对照，不能继承v177/v178结果标记采用。


### 2026-10-28 PA-02：便携递归 provenance 单值容量候选（未采用）

原临时 SQLite relationship index 的 capability-sources 单值上限与现役 provenance 合同不一致，合法两层 Action 输出在 preview 后导出失败。现有纯 provenance owner 推导 17267 bytes（refs JSON 16384 + methodVersion 128 UTF-16 单元各最多6 bytes + digest64 +结构51），原 index 的 put/replace/get/entries 均按 kind 共用此界限；其他 kind 仍4096，500000条、4GiB、key/kind和关闭清理边界不变。删除无 kind 的 parse 和全 kind 固定4KiB路径；仍是单值SCJ1，没有新关系表、持久schema迁移、兼容双读或业务owner。

v189 原代码在最大合法值及两层真实 Action 导出上失败；v190 再导出夹具目标误放受保护目录，原路径保护正确拒绝，失败保留。该次命令还含一个不存在的测试路径，实际只执行3文件，已外部更正，未计为通过。v191 构建、Core测试类型和5个实际关联文件51项通过，覆盖最大值读写替换、17268拒绝、其他kind4097拒绝、500000行、实际SQLITE_FULL及关闭，三类输出的真实加密导出/独立verify/实际SQLite恢复/再导出，错误来源/revision/span、缺祖先、重复、自引用、环仍拒绝且清理完成。4GiB仅验证实际SQLite页上限并在缩小的测试页预算下注入SQLITE_FULL，不宣称写满4GiB。

两个现役portable/restore入口同步纳入原Action portable测试，restore补入实际索引测试；新增四个行为变异保护kind容量及两个读取消费者。PA-01和PA-02共享关联门及原固定性能将在稳定候选统一结算，当前不签采用。Windows x64原生NOT_RUN；未运行跨平台归档互换、真实用户数据或Keychain/launchd。候选摘要、历史失败、前后像与回退记录保存在外部batch-20-pa01/batch-21-pa02及桌面61项记录。完整整合门留最后，未提交或推送。

v192导出专项：Core37文件339通过/36平台条件跳过、bridge13通过/10平台条件跳过、UI20和真实浏览器5通过；13个变异中10杀死、3不确定，故门失败。三个新容量变异在预期索引拒绝处抛领域异常，原严格runner不把未包装异常判为行为断言。v193只将合法最大值的原put/get/entries成功段包入显式not.toThrow断言，保留逐项值比较和全部反例；不改runner分类、不把历史不确定标PASS。恢复门及后续toolchain段在v192未运行。


### 2026-10-28 CT-01：冻结 Context 解释按 consumer 分派（候选未采用）

原 SqliteContextExplanationReader 将合法 Workshop frame 一律送入 Agent candidates parser，导致成功 Action 的认证 GET 返回500。现直接在原 reader 显式校验 pack 排他身份、frame/pack kind，按 Workshop 原 metadata/queryBinding/预算/水位/renderer 合同解释；Agent 原 selected 覆盖、投递/QA及P5 render确认不变。删除所有非Agent默认当Workshop和统一要求candidates的路径；不新增表、兼容双读、历史回写、活动execution查询或渲染。旧版本字符串只检查冻结一致性，Workshop delivery 保持合同已有null。

v195原真实Action→HTTP反例RED；v196构建/类型与三文件32项通过。v197新非空Agent测试误认为所有usedForQa均false，改为精确比较原冻结事实；v198/v199新增测试类型错误、v200空Agent错误期待PREPARED均保留失败。合法空包明确EMPTY，非空PREPARED，不放宽成任意结果。v201构建/类型、原局部质量门及三文件36项通过，含真实Source→Cognition→Workshop/Agent、空/非空/损坏/历史/过期/缺失frame以及Core关闭重开只读对照；正式关联门与性能仍待精确稳定候选验收。

当前UI实际解释入口为Run和Hive的Agent pack；未发现Workshop页面解释按钮，不新增UI或宣称已验证此按钮。macOS本地合成验证不代签Windows x64、真实Agent应用或真实模型；未运行用户profile、Keychain/launchd、实际reset或发布。原完整分母、候选diff、失败日志、前后像与最短补测范围维护于外部batch-22-ct01及桌面61项记录。无提交推送，完整整合门留最后。


### 2026-10-28 CR-01：完整限定语降级候选（关联验收中）

原2200-byte反例通过真实Context→SQLite→AgentRuntime交付重现：v216原30测试和current对照通过，stale仍丢完整适用范围、时间、assertion、uncertainty、provenance、conflict与ref。现prepare持有完整revision时沿规范renderer冻结现有P5/ordinary两个预算分支的evidence-only输出，commit只选择对应结果；finalRecheck、persist和committer仍同事务。删除手写短模板、旧正文P5范围切片和递归ordinaryFallback身份复制；Prepared合同按职责归档，原800行门不变。renderer v6复用原缓存失效机制，历史正文/解释不改写。

v217同32项转绿；v218原质量门809>800、v219/v221新夹具与实际owner语义不符、v220使用不存在的公开测试端口、v222低置信合成Cognition未达原准入门均保留失败。修正为真实编译QA窄port及合法可准入输入，不改生产阈值。v223构建/类型/局部质量、62项测试和原Context关联不变量通过：包含中英文emoji UTF-8 exact/minus-one、EXPIRES_AT/EFFECTIVE_DURING端点、protected/optional、P5首/次QA检查与政策/标准/预算交错、grant/delete/deadline/事务回滚、旧renderer失效，以及实际compiled Core/worker交付、取消准入、撤权、deadline和Core重启重放。

仍须稳定候选的完整关联测试、原真实变异runner、固定前后性能和八准则diff收口；Windows x64 native NOT_RUN。原Source/权限/Run/受控render事实边界不变，没有新增wire或持久schema。外部batch-23-cr01及桌面61项清单记录每个精确未提交候选、原失败、删除路径和回退前像。无提交、推送、真实用户profile、付费服务或当前Keychain/launchd操作；全量整合门留最后。


### 2026-10-28 关联验证入口补齐（M-GATE-01 / DS-01 / CR-01，未提交）

CR-01 固定 v228 性能对照的 P5 两组均在原 RSS 子进程失败：旧 JS 探针遗漏现役 Context 请求的 conversationCaptureGeneration，存储授权为整数而输入未定义，被原授权比较正确拒绝。直接在 scripts/p5-core-rss-probe.mjs 从 SourceEvidence connectorCapture.conversationScope 获取同 session/turn 的实际 generation，保留不可用即失败；不修改生产准入或断言。原 3 warmup、300 ordinary Context、1 decision、30 RSS、启用/禁用对照与全部阈值保持。v228 原失败和 P3 相对退化样本保留；此入口修复不能抹去或代签 CR-01 性能资格。Windows x64 原生仍 NOT_RUN，完整整合门留到最后。


### 2026-10-28 CR-02：同revision有界纯guard候选（未采用）

原builder/learner同一次模型wire生成TASK_METHOD及LEARNING_METHOD guard，由Core独立摘要；原Action在root、真实child映射及新观察cut运行原QuickJS，APPLICABLE后才执行BODY，NOT/UNKNOWN明确停止。候选筛选不再冒充实际适用；gap合入原step的exact-cut真实结果，HTTP/native/UI接受态不宣称已使用方法。不新增模型purpose、免费预计算、第二runtime或pending状态机，原质量门和任务成功断言保留。

原step七字段承担GUARD与BODY累计费用、有限重试、跨日及恢复，失效后费用仍结算且不放行。实际native fence贯穿child继承/最后close及Core/安装/恢复退休边界，未纳管分类仅接受合法空私有文件。业务256KiB/4程序/12节点不缩小；guard独立32KiB增量；0067按原SQL264KiB加32KiB为296KiB，learner提交同步，临时B沿原完整版本256KiB增至288KiB。旧body原文/digest保留，历史读取消费者单独兼容，现役执行不回落旧合同。

v252原learner比较完整分母通过；v254未纳管采用/锁边界37测试，v255历史展示29测试，v257当前失效与真实child恢复25测试通过。v258完整容量与迁移28测试通过，但恢复分类精确对象数319与新增索引后的320冲突而失败；v259同步原分类消费者后构建、类型、5文件33测试及分类门通过，含满容量真实入库/训练和learner驱动8个训练children。各轮仅是对应候选中间证据，不拼接为最终PASS；原失败及精确diff/命令/日志保存在外部batch-24-cr02及桌面61项台账。

当前仍待稳定关联验收、原变异保护、性能与最终整合；Windows x64原生及真实模型/用户收益NOT_RUN。产品HEAD/tree保持aa17d8e8/20392992，变更未提交；既有standing门要求真实有序提交链，故README/AGENTS及manifest已提交standing仍0063，工作树0067单列说明，不伪写repair commit或降低门禁。无提交、push、用户profile、Keychain/launchd、实际reset或付费模型操作。


### 2026-10-28 CG-01 引文评价解释维护（未提交）

原Cognition解释器排除唯一目标的原文引用区间，并保留完整不加引号的第一人称表态。现有Run反馈事务仅在明确重投时按解释版本纠正原DIRECT目标，旧事实保留；current/as-of/反馈时序及EV/复盘消费者同步。v283四关联套件50项通过，后续补充边界与稳定验收另由施工总账记录；固定性能、Windows x64原生与最终整合未结算，未标采用。设计真值见蓝图P5§4.6.1，完整候选/历史失败/回退见外部施工记录batch-25-cg01。

## 2026-10-28 EV-S01 Context proposal 维护（未提交候选）

原 EvolutionDiscovery 的 vector failure 不再复位 weight；needed-missing 按 route、weight 分次调整，原settle前复用完整bundle changesOnlyTarget。非法/无变化沿原NO_CANDIDATE且candidate/work零写；独立质量/激活单叶/CAS及旧成绩保留。当前v295构建、Core测试类型、局部质量和4文件34用例通过，含18组合与原真实两代Core/SQLite/USER盲评、真实PASS后的非法历史bundle拒绝、TIE拒绝及重启。v294两处新增测试fixture失败独立保留；不将此轮局部证据当最终关联或全平台验收。后续稳定候选关联、性能、Windows原生及最终整合仍待记录于桌面61项处置账。

### 2026-10-28 SQ-01：恢复 Web 用户读取维护候选

SourceEvidence 将 Web 详情和 exact spans 统一到按 revision 的正文/digest、expiry、lifecycle、deletion barrier 校验，并区分 LIVE_RECEIPT/PORTABLE_UNTRUSTED。用户可查看有效导入原文；portable 自动 cognition/Context 资格保持 false，原 live commit/provenance 与 grant 不变。HTTP/来源面板显示导入来源与原期限，旧归档没有携带的许可声明如实标缺失。删除旧 live-only expiry 和详情 helper；原 source-only 列表仍不读取正文。

真实加密恢复原用例扩展 live/portable 边界矩阵；原空安装浏览器恢复链增加导入 Web 详情与重启断言，保留 FILE/cognition、旧 session、activation 保护。构建及关联验收待运行；Windows x64 原生、最终全量门与性能分别结算，未提交/推送，无采用结论。完整前像和候选回执见外部 batch-28-sq01 及桌面61项处置记录。


### 2026-10-29 SUR-02：OpenCode 终止元数据维护候选

原prepare已拥有START边界，现将已验证assistant完成metadata在同一发送位置报告TERMINAL，随后才依capture许可读取公开正文；删除captureAssistantTurn旧terminal发送。START资格、稳定eventId、同session队列与Core的Run/固定capture Source/删除屏障均保持。边界传输失败记录RUN_BOUNDARY无正文诊断；无新状态/迁移/重试。

新增真实plugin→HTTP→编译Core的权限四组合与生命周期对照，原四个groundedContext/pendingInvalidation用例保留。构建与关联验收待运行；Mac/Windows原生OpenCode、性能和最终all61门另行结算。未提交、未采用；完整前像与失败回执见外部batch-29-sur02及桌面施工总账。

### 2026-10-29 SUR-04：既有 POSIX 文件准入维护候选

- 关联 P2 源码门发现 SUR-02 新增终止恢复 fixture 后，OpenCode 已有两个显式隔离的 `startCore` 入口，而门禁和原 probe 变异仍按单入口匹配。同步原门的固定入口数及对应隔离 spread 数，并将原变异收紧到唯一的原 capture 入口；没有删减真实测试或放宽 probe 隔离要求。最终候选仍需执行关联验收。

在secure_files_posix_base/owner原12处read-only已有leaf打开上加入O_NONBLOCK；同FD regular、owner/link/identity/size、flock、exact parent/bytes、fsync/publish/delete及资源回收均原位保留。不改Windows分支、原process fence/O_DIRECTORY/独占新建，不增public API或JS watchdog实现。新测试只在隔离child保护700ms原反例，并对published reopen做真实link后的FIFO替换；生产无测试开关。

v316原始13条FIFO阻塞反例及一个夹具错误保留；v317新增测试返回类型错误保留。v318构建/bridge与Core类型、120native场景、12真实Cline/Claude历史读取场景通过；最终稳定关联、正常文件性能、Windows原生与全61整合尚待记录。回退由本批精确差异及前像保护其他未提交修改；无提交/推送。

前批SUR02 v314完整关联功能通过、v315三项相对性能未过；SQ01 v309功能通过、v311两项相对性能未过。两批均未取得采用资格，历史原始回执不改写；完整证据见桌面61项总账及外部batch-29-sur02、batch-28-sq01。

### 2026-10-29 UI-01 A：现有操作观察维护候选

原 durable observer 与 human-readable export、当前展开目录绑定、选中历史范围接通 mount/visible/手动续查。先读现有 receipt，运行中接原有界轮询，终态展示，IDLE 不自动启动；隐藏取消本地读，60秒到期保留手动续查。对象/operation 与 App 原 installation/user/session 隔离共同丢弃晚响应；目录/历史终态的关联列表和条目读取沿同一 signal 取消。扫描响应不确定时只读原请求 binding；当前绑定位于后页时保留其已读状态，后续分页不重复追加或覆盖。原启动后才观察及忽略 PAUSED 的路径删除；Core wire/schema 和后台 owner 不变。

原正常成功/取消及压缩确认保护保留。v348 构建、UI/浏览器类型、136关联UI测试、88 API/会话测试、15真实编译Core/browser用例通过；原源码质量检查器在13个本批文件通过。保留v332原始反例、v334/v338类型失败、v339夹具失败和v342—v346关联反例/测试前提错误。v345多绑定测试曾把新授权引起的全局代次变化误当成授权固定；现分别验证固定授权双扫描完成，以及代次变化时原receipt REVOKED，Core规则与阈值未修改。

人类可读导出的 current 是进程内状态，重启后的 IDLE 不证明先前发布成败；目录/history服从原持久receipt。Portable/backup当前入口及新绑定创建响应丢失后的精确目标恢复仍需后续UI-01 owner合同切片，整个ID尚未关闭。完整关联、打包原路径、修前runner重放、性能与回退证据继续由外部batch-31-ui01和桌面61项总账维护；Windows原生NOT_RUN、最终all61门未运行、未采用。无提交/推送、真实用户/模型、Keychain/launchd或实际reset。

### 2026-10-29 UI-01 B1：未知绑定响应的当前对象恢复

SourceDirectorySync复用既有按用户/canonical root的部分唯一索引读，typed HTTP/client提供认证及CSRF保护的只读lookup。DirectorySyncPanel单一选择保存binding ID或刚预览的根路径；未知命令结果先定位当前对象，再接原detail/latestScan。删除未知结果无条件恢复旧binding的路径；无匹配保留未确认与手动续查，不重发bind/scan、不重走preview、不猜命令成功。根路径只作既有binding定位，不替代Source identity。原分页/授权、隐藏与迟到响应隔离保持，路径表单和绑定摘要为同组件文件内的纯视图。

v354原组件两条目标恢复反例失败，v355新增测试因虚构用户外键失败，均保留。v356构建、UI/Core/浏览器类型、79 UI/API用例、4 Core HTTP用例和真实编译Core/browser反例通过：101个已有绑定、丢失新建成功响应后恢复后页目标，仅一次bind、零显式rescan。v357原源码质量检查在10个文件通过，函数上限未放宽。最终稳定关联、开工前真实runner反证及固定101绑定性能对照分别由外部batch-31-ui01记录。便携归档/backup仍待施工，UI-01未关闭；Windows原生与最终全量未运行，未采用/提交/推送。


### UI-01 B2：便携归档当前回执观察（未提交、施工中）

原DataLifecycle operation新增同用户/创建时间/ID的单行current读取及0068索引；HTTP/浏览器合同和原面板同步，复用60秒观察、隐藏取消和只读续查，替换无限轮询及三次紧密重试。持久回执只展示已有总量/cut digest/期限，保留首次完整预览、显式开始/取消与结果未知时不重发口令。原v364构建通过，3组挂载恢复反例按预期失败、20项按过滤未运行；修后、性能和Windows尚未验收。B1 v362/v363通过只适用于此前候选，不拼为B2通过。证据及全61项处置仍见外部batch-31-ui01/progress.json；未提交、未推送，不推进已提交standing。

### 2026-10-30 UI-01 B3：备份观察与恢复跨页（未提交）

原BackupRestorePanel接入已有有界观察：mount/visible/手动读取当前进度，正常250ms、临时错误退避、60秒耗尽手动续查。删除busy-only无限轮询、读错误吞掉和无条件清进度；同步保护重复提交、取消迟到读并隔离已卸载view。RUNNING/IDLE无持久终态，创建/恢复完成仍只来自原命令响应与SystemClient session adoption。恢复成功的全局reload保留，不因离页遗漏；未知结果不重发命令。

真实跨页反例进一步暴露R06静态owner错归属：懒加载文件等待数据库ALL并占住浏览器连接，独立status仍能200。server按真实root/fallback路由元数据识别纯文件GET/HEAD，原transport保留请求期限、取消及handler/transport双终止跟踪，仅真正DB请求取得lease。原Host/Origin、reserved/路径边界、合法GET/HEAD body、API认证和恢复窗口保留。无会话缓存或新gate。

v405/v406进度缺失、v407恢复200后完成提示缺失均保留；v402新增“离页后不reload”的单测前提明确纠正为“不更新旧view且恢复全局刷新”，原挂载不读/重复命令两条反例仍有效。v408构建、77关联UI/API与4条真实Core/browser通过；v409构建、限定格式/原质量、Core类型及5文件53项Core关联通过，包含静态ALL、原60秒真实socket、64MiB合法上传、鉴权/rollback/断线排空。各自绑定原候选，不拼为最终PASS。

最终稳定关联、修前对照、正常备份恢复性能与回退见外部batch-33-ui01-b3及桌面61项总账。R06历史规模性能失败保留，Windows原生和最终all61根门尚未运行；整个UI-01未签署全平台采用，无提交/推送、真实数据/模型、Keychain/launchd或实际reset。

B3双平台夹具复核：既有portable与本批backup两处显式策略选择将Node `win32`映射为领域`windows`，保持macOS及原断言；旧原样参数会误选baseline，不能用于Windows采用证明。v410原26条操作恢复browser通过，两条原备份/session回归因未构建stable-runtime在启动前失败，保存前置失败并补跑原构建owner，不降低测试断言。

### 2026-10-30 UI-02：文字纠正保留当前 revision 时间边界（未提交）

原 JudgmentStandardEditor 的 commandBody 仅在新建时默认 STANDING；已有标准从 current revision 原样带回完整 temporalValidity，后续已保存 revision 与重载同样使用此映射。删除纠正路径的无条件 STANDING，不新增时间控件、草稿时间 owner 或 Core 忽略时间的分支；原 fingerprint/commandId、expectedRevisionId、P5/formation revision、restoreEpoch 与 SQLite CAS 不变。Workshop 创建和 Hive 纠正继续消费同一编辑器。

v412 原构建通过，组件与真实 built UI→production HTTP 各四类型均为 STANDING 通过、其余三种按原反例失败。v413 一行 owner 修复后，65项 UI/API、47项 Core 关联通过；四类型真实 UI/HTTP/SQLite、重载再次纠正、实际 Context selector 的 UTC 毫秒半开区间、显式时间修改/CAS/新建默认共7项 browser通过。响应丢失用例等错了文案，实际正确显示结果未知；另两项原P5用例缺 stable-runtime 在启动前失败，均保留，修正测试预期并补原构建 owner 后重新验收。

稳定候选关联、原反例、限定源码质量、真实流程性能和回退证据由外部 batch-34-ui02 与桌面全61项账本结算；不以本条代替最终验收。macOS与Windows共用该编辑器、合同及原Core/打包UI入口，无平台分叉或路径/句柄变更；Windows x64原生 NOT_RUN，仍须在同候选原生构建和执行本批browser/Core关联。全61项完整根门留到整合候选，原历史失败不覆盖，无提交/推送或外部模型调用。

### 2026-10-30 UI-03：双语外部授权告知（未提交）

仅更新权威messages的search/fetch描述和共同hint三组双语值：公开query发给已配置指定provider，结果正文需要独立fetch grant且受安全/retention约束，profile配置不等于用途授权，沿现有入口管理/撤销。删除两种语言的“当前阶段不会联网”承诺，不新增grant、按钮、隐式发送、配置owner或逐次弹窗/零保留承诺。DataUsePanel原消费者与全部权限、generation、公开query确认、发送/抓取owner不变。

v416原构建及browser类型通过；真实built UI/Core/HTTP的zh/en×search/fetch×未配置/未授权/已授权/撤权共16格均运行。8个browser测试共48处失败全部位于错误phase promise/目标文案断言；合成provider确证已授权每侧search1/fetch1，其他状态0/0，原mutation/只读访问不新增外发，320px/200%文本布局断言通过。该反例是告知错误，不是未授权外发；每格使用独立Core与合成数据、显式transport，未调用真实provider/model。

修后稳定关联、原P5授权与外部证据browser链、启动bundle对照、A1—A8及回退见外部batch-35-ui03和桌面全61项总账。Windows x64 native及全61最终整合仍分别记NOT_RUN；不以mock/本地浏览器代签原生或全平台采用，不提交/推送。


## 2026-10-30：R04 robots 匹配器根因修复（第36批，未提交）

原动态回溯正则在当前 MG-01 transport 合同下仍复现阻塞：68B robots、301字符路径使100ms取消计时无法执行，1秒父进程截止终止；旧回执未覆盖。修复在 GuardedPublicWebFetchAdapter 原 robotsAllows owner 内使用 Unicode code point 字面段与 KMP；星号不跨四种行终止符，末尾锚定、UTF16规则优先级（含尾$）、Allow同长优先及原解析语义不变。删除动态用户规则 RegExp、全匹配列表及排序，抓取权限、SSRF、redirect、许可、字节和取消 owner 未改。

v419首轮原9条保护测试与新增38条测试通过，其中29,526组有界短输入经真实 fetch 与旧语义逐例对照，四个隔离 child 导入编译后的 owner 验证原反例、长公共前缀和12,001/16,002/16,001字符路径；最密16,382B规则集约26ms。它们不是最终关联验收或 Windows native 证据。随后使用现有隔离安装/Core child/浏览器及 SourceEvidence 工作链验证响应、正文在途取消、Source入库与无入库；所有最终结果只以本批精确候选回执为准。

证据：`/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-36-r04`。仅本地合成 transport/model，不触及真实站点、用户 profile、Keychain、launchd、远程CI或提交。Windows x64 native与61项最终整合根门尚未运行；本批可按 before-v418 精确文件/模式回退，不回退已有其他修复。


## 2026-10-30 全61项维护：SUR-N1 原JSON-RPC解码和终态

原POSIX逐chunk toString路径删除；每session reader在相同原始字节预算内严格流式解码并于stdout end flush，半行EOF与非法/截断UTF-8作为协议错误。POSIX原失败/成功混合标志改为terminal error与关闭期，当前及后续waiter均受同一session准入；共用reader升级Windows消费者，平台process-group/process-tree与原deadline、结果后排空分路不变。实际client→native history→fidelity覆盖原文、不触发损坏fallback、合法替换字符及会话隔离；真实进程测试只用隔离合成Node server。

本批仅未提交实现，验证事实与所有失败保存于 `/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-37-sur-n1`；不以方案或中间局部通过代签最终候选、Windows x64 native或全61整合。回退按before-v422精确文件/模式，只撤本批差异并保留其他修复。


### CR-02 启动责任链维护候选（B330，未提交）

在原 Action root guard 删除同一同步调用内的重复输入读取后，外部 B329 试验在原 1000 项、3 warmup/30 次完整调用下得到 p95 比值 1.08253482636（原门槛 1.10），全部输出、费用与 99 个 child 退出断言通过。这只决定继续实施，不替代产品验收。

本候选将可信库初始化及固定 WASM 字节纳入原构建 owner 的 Node snapshot；每次 guard/body 仍创建独立 child 和 guest。guest 释放与 IPC 发送确认后由 child-only native success-exit 结束自身，父进程保留真实 exit/close、fence、RSS、取消和预算要求。同步原 paths、构建回执、开发/性能包、源码映射及离线搬移消费者，删除旧独立 ESM child 与单独 WASM 运行加载路径。具体设计见蓝图 P6 §6.2。

候选绑定、原反例、回退前像与关联验收记录维护在桌面施工台账指向的 `batch-330-cr02-production-startup`；本条不预签尚未执行的构建、八项性能分母或 Windows x64 原生验收。全量整合门留到剩余修复稳定后。


### CR-02 运行准备与方法校验责任链（B333—B337，最终关联验收前）

正式 snapshot 候选 v612 的原八项性能只有 4/8 合格，完整调用 p95 337.54 ms，不能用先前外部试验覆盖。实际调用追踪确认每次调用重复计算指纹 52 次，读取和 hash 中位合计约 189 ms。原指纹 owner 现以固定上限保留一份当前字节集，每次仍完整读取、逐字节和 EOF 比对，相同才复用原 SHA256；内容、长度或路径变化重新计算，文件缺失仍抛错。保留缓存上限 16 MiB、比对缓冲 64 KiB，更大的合法产物仍按原完整算法计算；同大小改写、恢复时间戳、截断、追加、缺失、大文件均经实际 owner 验证，真实旧字节复用 mutant 被杀。

Action.current 已拥有 TASK 方法绑定检查，composition 的 Action 输入 port 不再重复该检查；命令与原生 continuation 保留完整有效性检查。刚验证的 revision 交给同步执行准备，TEMPORARY 也只读取一次；所有跨 await 的新检查及 TRAIN/EVALUATE、取消、撤权、删除、预算和恢复保护保留。真实 HTTP/EUR 七种语义首个 guard 前方法读取由 9 次降至 4 次，恢复重复 callback 的 compiled mutant 被杀。

v615 关联 128 PASS / 1 Windows SKIP，构建、types、质量和平台静态通过；B337 使用正式产物的原 1000 项、3 warmup/30 次、六 quantum 完整调用 p95 为基线 127.233375 ms / 候选 129.748292 ms，比值 1.01976617 ≤ 原 1.10，原输出与费用断言通过。此结果仅是完整调用门，最终同候选的八项性能及全部关联消费者/变异由 B338 后续记录判定，不预签整项或全平台采用。Windows x64 原生仍 NOT_RUN，补测步骤见桌面台账关联的 B330 Windows 清单；全量根门留到所有剩余项稳定后。

## 2026-11-13 WorkBuddy 隔离候选补充（未合并）

WorkBuddy 增加原生多 assistant 消息身份、子任务委派输入/回复采集与父 Run 归属、MCP 原生 session/request 绑定的 Context 刷新。共享 wire 原子升级至 V17；0072 保留旧原文、不可变 cut 与序列高水位。Mac/Windows 代码共用协议与严格 UTF-8 读取，Windows 原生验证延后。范围、owner 与限制见 [WorkBuddy 适配器](workbuddy-macos-adapter.md)。

本片在冻结主树输入的独立工作树实现，未修改主树。Mac 定向验证为 814 PASS、51 SKIP（全部 Connector 543/44、Core 含 P5 对话 cut 271/7），构建、全工作区类型检查、Source quality 与 restore schema classification 通过。历史失败日志保留；这些是本片局部门，不是 P6 完整根门或发布证明。

最终构建在本机 WorkBuddy 5.9.3 完成一轮新合成桌面请求与一个子任务，新增 9 条原文逐条哈希一致；该范围历史回填前后仍为 24 条（含前候选已有 15 条）。两次链式 MCP 刷新、跨轮拒绝和重复调用幂等取得本候选原生证据。先前三轮及桌面/Core 重启证据单独保留，不拼接成最终候选的完整分母。历史枚举后子文件消失必须报错，不能冒报 ORIGINAL_COMPLETE；新增回归通过。Context 返回 EMPTY，不代签非空知识交付；子任务独立 Context、完整安装/升级/repair/卸载矩阵与 Windows x64 实测仍待验收。没有精确 WorkBuddy 版本锁定或版本上限。

本轮临时配置按原字节/不存在状态恢复，三个独立 Keychain 项核验不存在，未使用 launchd。桌面验证使用合成范围 guard，原生字节原样交给正式 bridge；guard 不是产品适配路径。完整候选 digest、构建身份、失败与通过日志、原文比对和恢复回执保存在本轮外部 `full-admission-20261113` 证据目录；未提交、未集成、未发布。

### WorkBuddy Context 与生命周期补充（独立工作树，未合并）

新增 Core 侧子原生身份委派校验：Context 授权通过后，按父公开 session 下的委派记录核对 child session/request 与 rootRequestId。子任务可实际发起自己的查询，CT/AR 产生新 pack/exposure；仍共用父 Run 的权限、预算与最新 exposure 链，不形成新的 USER/episode，不自动分叉 Run。幂等请求指纹纳入 child 身份。SubagentStart additionalContext 在观察版本未被消费，不能声称自动注入；真实子任务使用原生 MCP。

安装 owner 补齐缺失 Hook 事件/重复组的修复快照、Windows 需要的持久修复前像与并发变化拒绝；MCP 定义增加旧 receipt 约束的刷新入口。生产 registry 的安装、重复执行、定义升级、缺项修复、卸载与回滚由合成 profile 验证；不扩展为签名包、launchd 或 Windows 服务实机证据。

本轮证据独立保存在 `context-lifecycle-20261113` 外部目录，原 `full-admission-20261113` 回执不改写。合成知识通过既有 Source/Cognition fixture 和真实词法索引准备，非空 pack 由生产 CT/AR 交付；不使用远程 Sapilume 模型，也不将 fixture 称为模型抽取证明。Mac 桌面已观察到子任务和父任务两次 PREPARED，以及新 beta 知识的首次 Hook 注入。最终候选、完整定向分母、生命周期与撤场结果以本轮独立回执为准；Windows x64 实机仍 NOT_RUN，未提交、未集成或发布。


### WorkBuddy 主树受控集成（B783）

主树在保留 v831、DS-02 及此前修复的冻结输入上应用 WorkBuddy 完整 delta：143 个产品文件，Connector V17、schema 0072 与现役 producer/consumer 同步接入。两处 E2E 只读数据库 import 使用现役 composition policy。独立蓝图同步消息身份增补、manifest 与当前状态投影；不改写历史平台回执。

应用前逐项核对前像并保存完整源文件恢复归档；应用后核验交接候选 2930 个文件。产品文件应用方式为逐项 hash 验证后的后像写入，交接 patch 的新增文件头不被 git apply 接受的诊断另存。v831 未涉及本片的文件保持原字节；交叠文件保留冻结输入中的既有修复。

新主树候选的构建、类型、源码质量、全部 Connector、Core Context/采集/历史/迁移/P5 cut/生命周期及两 E2E 关联验证单独结算，实际结果以桌面施工记录所指 `batch-783-workbuddy-main-integration` 的命令回执和最终报告为准；旧隔离候选的 Mac 桌面证据不转签。整套性能验收继续暂缓，Windows x64 实机延后；本片不执行真实 profile、Keychain、launchd、远程模型、提交、push、cutover 或发布。

主树扩大关联验证发现 0072 的便携恢复采用遗漏：空目标注册表/迁移种子与 staging schema、归档上限仍停在 71，导致真实加密导出后恢复报 `PORTABLE_STAGING_SCHEMA_INVALID`。本片在原恢复 owner 同步精确 72 校验，并补齐遗漏的完整迁移与包候选/导出测试期望；不绕过空目标、归档兼容、权限和 proposal-only 断言。原失败及中止的首轮保留，最终稳定候选重新构建和验证。


## 2026-11-13 WorkBuddy Mac 剩余验收施工

从 B783 精确工作候选 `ec23faf2066cb3aa71f515905b98a1fa0d6f098c8e4bdb878dec9d9be97889d9` 在隔离树继续；主树保持冻结。当前修改只扩展原 P6 repair receipt 的单调 `connector_version`，使维护候选可在真实 Git 身份校验下采用 V17，历史切片矩阵和回执不改写。原回归可复现固定 V16 失败；修复后 standing 工具单测 49 PASS / 1 Windows 条件 SKIP。恢复分类补齐 0064 `se_conversation_heads` 的既有 BLOCK_IF_NONEMPTY 设计说明，当前分类版本为 72。

真实维护提交与分类摘要尚待候选冻结后登记；不以这条施工记录声称 standing 或根门通过。完整覆盖率、非性能根门和最终主候选 Mac 桌面复验分别执行；整套性能验收按协调继续暂停，Windows x64 实机延后。仅合成数据，不访问真实聊天或现有运行状态。

覆盖率分母复核发现全局检查仍遗漏新增 WorkBuddy workspace；现有 coverage inventory 改从 apps/packages 的实际构建声明发现包，要求每个包的生产代码、覆盖率摘要和精确执行结果进入原检查。新增回归先红后绿，缺报告的新 Connector 不能被静默漏过；没有降低阈值或删除替代证据检查。

WorkBuddy package 覆盖率初跑 13 项功能通过但覆盖率失败（lines 52%、functions 29.62%），未放宽阈值。补充真实入口组合和内存 MCP 协议传输的合成测试，覆盖原生 metadata、模型身份伪造、非空工具返回、无绑定、坏输入/超长输入、缺失凭据与 stdout 失败。最终定向 32 PASS；statements 89.53%、branches 80%、functions 96.29%、lines 90.66%，package 类型检查通过。测试只替换外部 Core/凭据边界，不读取真实 profile、Keychain 或远程数据；真实桌面仍单独验收。

完整非性能根门在隔离提交 `ecdc5431308cf18f509486aaccda4133a1956aa7` 暴露此前未覆盖的旧测试期望：迁移精确列表止于 70/71、首次 Agent 同步仍按六项计数，以及备份步长断言未随已采用的 baseline 4 MiB 更新。发现失败后停止该候选后续根门，保留失败日志；另按共同根因找出 P6 capability migration 的同类旧期望。仅将当前迁移断言补齐至 72、Agent 列表对齐权威 catalog 并断言 WorkBuddy 默认关闭、备份测试区分 baseline 4 MiB 与 Windows 1 MiB；原数据/allocator/回滚、快照完整性/单调进度/有界步长断言均保留，生产备份代码未变。

主线程只读核实 4 MiB 已随 v789 保留，B609/B615 有原规模证据；本次不重新采样性能或改变采用裁决。修复后同五文件 55 PASS / 16 SKIP，构建与 Core 类型检查通过；整套根门将绑定后续真实候选重新结算，不能将此定向结果视为完整通过。测试期间主树冻结，Windows 实机仍延后。

隔离提交 `5cc3a6fbeeb937b7c42a09d208939d16e006b1d8` 的完整 Core 测试收集为 4973 PASS / 355 SKIP / 2 FAIL（599 文件：571 PASS / 26 SKIP / 2 FAIL）。两处均为旧测试输入未随现役合同同步：SAPKG01 默认输入已是 Connector 17，但固定摘要仍属 16；Darwin CHECKPOINT 已直接执行原生 entrypoint，超时夹具却仍写非可执行 CJS，启动即 EACCES。后续 E2E/coverage/根门未执行，不拼接成通过。

保留历史 Connector 15/16 签名字节摘要及拒绝断言，采用原独立生成器扩展明确的 17 输入；生成器不导入产品代码，两个历史摘要均复核一致，schema 32 保持固定。超时夹具仅在 Mac 提供绑定绝对 Node、通过 exec 保持同 PID/IPC 的可执行合成入口；Windows 保留原 Node invocation。原生阻塞、SQLite 写锁、SIGKILL、close fence、锁释放/回滚/完整性断言均保留，生产 reader 与 supervisor 没有改动。关联四文件 23 PASS / 1 Windows 条件 SKIP，构建与 Core types 通过；其中现役 native checkpoint 孤儿进程边界测试也通过。全量根门仍须后续真实候选重新验收，不代签 Windows 实机或正式 Mac 桌面接入。

接入表面补查发现离线帮助与 CLI 完成文案仍限定“六个 Agent”，且安装/修复/卸载事前报告漏报 WorkBuddy profile。`85a882cc` 的根检查在前段主动中止以补齐输入，未把中止视为通过。原报告测试新增 WorkBuddy 路径断言先红；修复后现有报告按 Mac/Windows 路径格式显示安装器实际使用的 `.workbuddy` 目录，完成文案与帮助改为当前支持目录的开放表述，安装器/接入状态逻辑不变。AgentsPage 合成目录加入 WorkBuddy DESKTOP，fixture 的 surface kind 直接使用共享合同类型，避免另维护封闭子集。CLI 17 PASS、Agent/帮助界面 5 PASS，构建和根 types 通过；正式最终根门及 Mac 原生桌面仍须后续冻结候选验收。

隔离候选 `b36f72cb` 的完整根测试通过：Core 573 文件通过 / 26 跳过，4976 用例通过 / 355 跳过；Control Center 106 文件、823 用例通过。随后完整 E2E 为 235 PASS / 10 SKIP / 1 FAIL，唯一失败是 F1 双 bridge 重启闭环仍断言 Connector 16，而现役 bridge 返回 17。修正该测试的现役版本断言及标题，保留 binding、原文、认知、Context、重启和去重断言，生产代码不变。定向该文件 7 PASS，构建与根类型检查通过；首次定向调用遗漏 stable-runtime 构建导致的启动失败单独保留。后续完整 coverage/根门与最终 Mac 桌面尚未运行，不将不同候选局部结果拼接为通过。

隔离候选 `fd908782` 的完整根测试和 E2E 通过（E2E 236 PASS / 10 Windows 条件 SKIP），完整 coverage 初跑因 contracts 新增原生消息身份键缺少包内回归而失败。补齐精确身份、分隔符碰撞和空值边界后 contracts 12 PASS、四项 100%。随后串行收齐 11 包覆盖率：9 包通过，shared bridge 与 Claude Code 原阈值不足，所有功能测试通过；没有降阈值或缩分母。

WorkBuddy transcript 文件读取与 Hook 探针增加实际临时文件回归，覆盖原文、子任务归属、范围拒绝、链接拒绝、缺失/损坏文件和配置漂移；Claude Code 增加原生 Hook 入口及 stdout 交付/失败回执测试，原真实编译 CLI 测试保留。shared bridge 293 PASS / 37 SKIP，statements 86.44%、branches 81.66%；Claude Code 55 PASS，statements 90.37%、branches 80.34%；Hook probe 3 PASS，构建、根 types、源码质量通过。

逐文件覆盖门的既有替代证据登记经实际入口和回执复核后更新：Windows-only backup selector 及其现役测试摘要、包含 Mac native checkpoint 的 package attestor、使用独立只读数据库 owner 的 Context worker。保留原 executable test identity、平台限制与当次执行要求；Windows 专属证据仍未在 Mac 代签，最终候选必须重新取得精确执行结果。adverse 行为门补入遗漏的 WorkBuddy adapter/connector 测试，catalog 三处现役数量断言同步 Mac/Windows，关联 32 PASS。该批生产实现未改；后续完整根门及 Mac 桌面仍待冻结候选结算。

隔离候选 `f1bbdd73` 的 00–04、09–14 共 11 项根门通过，含真实提交 standing；15 全局门的 adverse behavior 为 166 executable files PASS，随后变异定位因旧六 Agent 数组失效而停止，未执行后续门。修正注册变异为实际 Cline 注册项，并新增移除 WorkBuddy 注册的行为变异；两个变异均由真实组合测试准确 KILLED。补齐 catalog、root composition、lifecycle 三组测试中残留的 Windows WorkBuddy 期望，生产实现不变。关联三文件 21 PASS / 1 Windows SKIP，构建、根类型与源码质量通过；局部 harness 首次缺失 pnpm 入口环境的调用错误单独保留，修正后使用原 runner 通过。新候选完整根门仍待结算，旧候选 11 项通过不转签；Windows 实机与性能继续延后。

隔离候选 `43dec993` 的完整 P2 变异分母 604 项收齐：599 个行为变异 KILLED、3 个覆盖率策略 COVERAGE_REJECTED、2 个 SURVIVED，故根门 FAIL，后续阶段未转签。两个旧变异均落在已被前置 owner 拦截的后段检查：删除 Source 的原文读取准入已先拒绝，Mac 原生文件 owner 已先拒绝非法 UTF-8。前者补充已接受 USER 删除后重放的拒绝断言，保留迟到 assistant 与跨 Agent 隔离断言，并将变异移至当前准入检查；后者统一变异到原生错误映射。两项基线通过、变异准确 KILLED，生产删除与读取逻辑未改。

继续收齐此前未执行的独立根检查：七组 P6 source 变异全部通过；最终静态不变量发现 WorkBuddy 本地目录变量与退役 Project 词汇混淆、Hook/原文读取类型依赖环，以及三个新增 bridge 模块漏配测试源码别名。局部变量改为 transcriptRoot/entry/directoryPath，原生 `projects` 目录字节不变；读取模块定义其实际消费的窄 port，Hook 依赖该 port；测试别名补齐 deferred-json/workbuddy-native/workbuddy-transcript-files，生产 dist 解析保持原 owner。旧循环导入与缺失别名归零，原静态门通过；不新增豁免。架构工具单测 33 PASS、Core WorkBuddy 28 PASS、bridge WorkBuddy 20 PASS、Connector 32 PASS，构建、根 types、源码质量通过。

平台静态门还停留在旧 Windows UTF-8 API 和生成器本地 executable Set，现改为核验实际共享严格字节校验、校验先于字符串构造、原分配上限，以及共享 executable 声明和完整入口清单。新增 7 个现役平台结构变异，无阈值放宽；原生 UTF-8 定向 11 PASS / 22 未选中 SKIP、executable contract 3 PASS。完整平台门 87 PASS / 17 Windows 条件 SKIP，324 个静态变异与 5 个行为变异通过。上述为修复诊断，最终 16 项非性能根门和 Mac 原生桌面须绑定后续真实候选重新验收；Windows 实机、性能采样仍延后。


## 2026-11-15 WorkBuddy 本地分支归并

- 以 main 的 339e7d99 及本轮开始时已通过修复工作树为内容基线，复核 WorkBuddy 745a6ec7 的 9 个提交与全部未提交内容。944 个净提交差异路径中，924 个已与 main 相同，20 个保留 main 后续版本；完整工作源码的 50 项差异中，44 项保留 main 修复，6 项吸收只读升级预览。迁移预览与 main 的 shrink_memory 释放组合保留。
- 保留 SE-01、IL-02、DS-02、B797、v831、归档 I/O 排空、迁移降峰值、测量入口及此前修复。SE-01 无有效原生计数的完整缺失证明、IL-02 真正原生操作待确认时的中断恢复仍未闭合，不因归并改签。
- 新增升级预览只读生命周期元数据与迁移清单，不打开业务数据库、不执行升级、不写系统服务或凭据。未建立可信包与数据库账本证明时明确 BLOCKED。
- 本地构建、类型检查及关联 57 个测试文件通过：697 项通过、38 项条件跳过。平台条件跳过不构成 Windows 原生证据；Windows 仍单列，整套性能验收未运行，不推送。当前状态校验在原 owner 中增加精确双父归并回执校验，历史单父修复与原回执规则保持。
- 逐文件处置、完整工作树备份、Git bundle、验证命令和最终 SHA/tree 见外部证据目录 /Users/zhuwei/Documents/Codex/sapilume-workbuddy-consolidation-2026-11-15。清理前复核存档与现场一致，归并提交保留两侧历史。


## 2026-11-16 完整本地门根因修复与未完成回执索引候选（B890—B900）

输入产品 `97fa96be1699f9d217146f6f24b976409d8f8bef`，蓝图 `9f0d2469cdc408b640278510027bae1894529385`；本地 darwin-arm64，锁定 Node 24.19.0 / pnpm 10.30.3。本节记录提交前资格验证；完整门最终结果以对应精确候选回执为准。

- 修复 reset 类型反向依赖：恢复资格判定留在原 reset owner，既有服务描述构造移至原 service owner；删除原位置实现，不增加第二状态/合同 owner。原生恢复仍只允许当前全局 family 的既有精确保护，未知外部 pending 不放开。
- 将稳定启动器分配策略重执行的平台准入归回原 platform-policy owner；原入口仅委托，macOS 能力检查与 Windows 拒绝语义保留。扩展原覆盖证据绑定，既有实际 bundle 分母保留。
- Agent 历史性能分母恢复为现役七 Agent（含已采用 WorkBuddy），负载、延迟及内存阈值不变。更新四类已漂移的原 owner 变异锚点及目录最终见证回归；修复变异入口，没有删除反例或放宽断言。
- checkpoint 恢复错误保留原 AggregateError cause，两个失败尝试、fence 与拒用逻辑不变。新增因果链回归及去 cause 负向变异；旧 P3 偶发失败的底层原因仍未确认，后续通过不改写其失败。
- B891 在上述候选运行完整 17 阶段，16 PASS / 1 RED；唯一红项为 30 万 Source 的 32 并发引用（p99 697.56ms / 最大 704.52ms，门限 240/420ms）。B892 私有实际 Core 重放 12 窗口中 4 次复现，捕获 WAL 帧头 pwrite 869.94ms 而线程 CPU 0.076ms；不能进一步断言物理 I/O、文件系统或内核调度的占比。B894 归属约 43% WAL frame 至原投影回执及索引。
- B895 聚簇表和 B896 广辅助索引收益不足，未采用；B897/B898 较复杂整表重建仅保留诊断证据。B899 简化为原水位索引只含 `status <> 'done'`，私有实际 Core ABBA 的 WAL frame 减少 5.815%。因此新增 forward migration `0073_unfinished_projection_watermark`：原名称/列、唯一约束、全部回执行、失败/租约/计划水位阻塞及生产查询不变，无新表、辅助索引或业务状态；原全回执索引在同迁移事务中替换。
- schema73 的当前恢复、升级预览、归档及分类消费者同步；旧迁移文件不改，历史证据保持原版本。新回归先红，首次候选因 metadata 未发布失败，修正后验证事务失败精确回滚、原行/约束/水位不变、租约恢复、未来任务、完成回执保留及重开幂等；移除部分索引条件的私有负向变异被杀死。

提交前 B900 构建、类型、源码质量、恢复分类（215 对象 / 325 索引及触发器）通过。82 个关联文件首轮 502 PASS / 2 FAIL / 12 SKIP，两项为原 5000ms 超时；未改候选、断言或超时，两个文件单独重跑 54 PASS，首轮原因尚未确认。测试期间候选清单保持不变，源清单 SHA-256 `0b078c1fd658e598fbb6210d50f34e33f721ed80be4abc609e3db02dad0c1ab9`（本节文档更新之前）。

原始 Source runner 的 source/cascade 两个分区共四项全部通过（各分区有互补过滤，合计没有遗漏）：120 次冷导入、120 次热导入、30 万 Source 索引/投影/联合收敛及 32 并发引用、四语料级联。引用 p95 54.37ms、p99 66.76ms、最大 75.24ms；1 万级联确认 p99/最大 1097.59ms，原门限不变。局部通过证明当前分母，不宣称极端存储等待消失；B891 的完整通过项不借给 schema73。

证据：外部施工目录 `sapilume-optimization-repair-2026-10-26/evidence` 下 B890—B900（尤其 B900 `REPORT.md`、候选清单、原始失败/复跑/变异/Source 性能回执）。固定后继候选将执行完整 17 阶段本地门，结果单独记录，不预签 PASS。SE-01 无有效原生计数时的完整缺失证明、IL-02 未知外部原生操作结束确认/实例绑定仍未闭合；Windows、缺文件系统环境、真实模型/用户、cutover/release 单列。未操作真实 profile、当前系统服务或凭据，不推送。


## 2026-11-16 完整门引用长尾与精确覆盖绑定修复（B901—B905）

B901 对产品 `d0099d6f`、蓝图 `a9a9116` 的完整门在已知红项后停止，不能记为完整通过。根测试 6489 PASS / 396 SKIP，E2E 236 PASS / 10 SKIP，8GiB 备份 38.092s / 恢复 24.649s；关键覆盖登记有一个过期测试摘要（两条报错），原引用 p99 347.325ms / max438.115ms 超限。Source 两分区结束后停止，后续 Context 构建中断及未执行阶段单列。B900 单次通过不覆盖该失败。

B902 复审打包候选测试的三处 schema73 数值变更及实际断言，只更新 `candidate-attestation-main.ts` owner 对应的精确测试摘要；生产 owner、用例匹配、支持源码及分母不变。原候选保存证据的只读差分由两条错误变为零错误，实际打包关联 3 项通过；此差分不代签新候选覆盖门。

B903 在四个实际 Core 合成副本中按 ABBA 仅切换已有同轮提交机制，960 请求/窗；候选 fsync 次数减少 34.30%，WAL 帧减少 25.69%。B904 将前台提交统一到现有 composition owner：同轮最多 64 项共享提交，每条命令保留领域 savepoint，返回成功仍在实际事务提交之后。Windows 原队列上限 1024 保留，Mac 原等待能力不增加拒绝上限。删除 `SerialCognitionForegroundPublisher` 实现和 Windows 专用类名，生产引用归零；原 `Cognition.submit` / 通知事实、SQL、WAL/FULL、持久 schema、API 和时间预算不变。不存在第二领域 owner 或失败后旁路重放。

新增反例先证明旧 Mac factory 不使用批量事务；共享实现通过真实 SQLite 延迟外键 COMMIT 失败、全组回滚、原键重试、幂等冲突隔离及通知提交确认。最终构建、类型、源码质量和 9 文件 101 项关联测试通过。首次质量失败是新增用例使测试文件超长及单行超限，已按现有 test-support 方式提取共享用例，规则和断言未放宽。

资格候选清单 SHA-256 `9ab953c4af60f44228da2e70d73986a098bf71c674d9907e81159243acc79b4f`（2957 文件，本节文档追加前），运行后逐文件保持一致。B905 固定 24 个实际 Core 窗口、23040 个测量请求通过全部原指标；最差窗口 p99 143.075ms / max251.810ms，仍捕获 92.696ms WAL pwrite 等待，不能声称已消灭底层等待。随后原始 Source 两分区覆盖全部四用例：冷/热各120次、30万索引/投影/联合链路、32并发引用及四语料级联全部通过。引用 p99 134.439ms / max154.545ms；1万级联确认 p95 699.920ms / max708.253ms。未改性能阈值、响应边界、断言或超时。

以上是提交前资格证据；固定后继提交仍须重新执行完整17阶段，不能拼接 B891、B901 或诊断窗口为完整 PASS。证据位于外部施工目录 B901—B905，原始失败、精确回退前像、候选清单和完整日志保留。SE-01 无有效计数时的完整缺失证明、IL-02 外部操作结束确认及数据库实例绑定仍未闭合；原偶发 checkpoint 底层原因与物理 I/O/文件系统/内核等待分账未被本次证明。Windows、缺环境、真实用户/模型、cutover/release 单列；不推送。


## 2026-11-16 完整门后继诊断与 Web 超时清理修复（B906—B910）

B906 固定产品 `4cd8b716` / 蓝图 `7e358498` 的完整17阶段实际结束：16 PASS / 1 RED；唯一红阶段是性能，16叶子14 PASS / 2 RED。根测试与覆盖均6499 PASS / 394 SKIP，E2E236 PASS / 10 SKIP，31个关键替代覆盖入口通过，其余根门通过。引用p99 300.580ms超过240ms（max388.731ms仍在420ms内）；Web首次page.goto达到原900000ms超时，随后根目录删除与Core退场并发造成二次ENOENT。候选逐文件未变，原始失败与完整回执保留，不能将B904/B905资格通过转签为完整PASS。

B907探针的目录提前查询错误阻断冷/热导入，其局部引用结果不作完整前置负载证据；B908四路132次浏览器诊断、修正后的B909原source分区均未重现原长尾或导航挂起。B909引用960次完整关联，p99约71.70ms/max81.58ms，无采集溢出。未校准的跨进程timeOrigin相减产生负等待，已从有效汇总移除；仅各进程内时长参与归因。诊断选择/采集错误和原数据均保留，不用未重现宣称根因消除。

B910仅修复已证的测试资源生命周期：现有performance runtime登记Web fixture启动中的Core，在排空时拒绝新启动，等待既有Core.close成功后才允许清理根目录；逐样本关闭成功即释放登记。启动失败或关闭失败保留相关目录与原错误，浏览器关闭错误不再跳过Core退场。原P1 Web消费者的未登记启动、直接关闭及先删根路径归零；Core生产关闭owner、SQL、WAL/FULL、API、数据、功能与体验合同不变。原导航等待、四路/冷热测量/样本数、断言、deadline与所有性能门限均逐项保持。

提交前资格候选清单SHA-256 `5de93616c93af920490972b1c418c555ca031aac716289b7e87bcf4e49c30d3e`（2958文件，本节追加前）。构建、类型、源码质量通过；四文件15关联项通过、8平台条件跳过，新增6项含真实隔离Core进程退出；另补验现有runtime/RSS两文件，9 PASS / 0 SKIP。外部漏排空变异准确触发3个保护用例失败；原始完整Web 7/7通过，原始Source两互补分区覆盖4用例通过，引用p99 55.294ms/max65.054ms。资格结果不替代固定后继提交的完整17阶段，B911仍须单独结算。

证据位于外部施工目录B906—B910，包含前像、候选清单、原始失败/诊断、变异与原入口日志。SE-01无有效计数时完整缺失证明、IL-02外部操作结束确认/实例绑定仍未闭合；历史偶发checkpoint与物理I/O/文件系统/内核等待细分亦未由本片证明。Windows、缺文件系统环境、真实用户/模型、cutover/release继续单列；保留全部此前修复，未操作真实profile/系统服务/凭据，不推送。


## 2026-11-17 级联完整头扫描与双失败证据修复（B911—B920）

输入产品 main `1a2295c8835bbd85908e76108cef144416698506`、蓝图 `7f42b6904e9f43d46ce4ec2ec14bebffd8c76ee0`，本地 darwin-arm64，锁定 Node24.19.0/pnpm10.30.3。保留 schema0073 / Connector17 和全部既有修复。

B911完整17阶段在用户暂停时未完成且已有Source红项；根测试/覆盖各6505 PASS/394 SKIP，E2E236 PASS/10 SKIP，31关键覆盖入口及原Web7项通过。引用p99 579.383ms/max658.986ms超过原240/420ms；级联主体错误被关闭异常覆盖，关闭两次PASSIVE均未完成。停止时位于P5独立性能浏览器阶段，原日志与中断事实保留，不拼接为整套PASS。

B912实际SQLite反例证明回填计数超过旧尾不等于完整发布，该方案否决；B913锁观察器以真实持读锁/释放对照校准，未重现原冲突。B914低开销完整Source诊断复现级联超限；B915摘要缓冲原级联p99 1658.034ms超过1600ms，已精确恢复。B916墙钟/线程CPU采样仍不能拆出物理I/O、文件系统内部等待与调度各自占比。B917覆盖索引仅隔离原级联试验通过，未引入生产索引或迁移。

B918定位原完整认知头SQL的次级排序使SQLite创建临时B-tree。合法cognition_id已唯一，故删除 `ORDER BY` 的current_revision_id项，不改变原SHA256长度前缀摘要、完整集合、计数/水位、缓存或腐败拒绝。原冗余排序路径归零，实际consumer仍是原Cognition Source删除身份owner，无新状态或兼容路径。独立摘要/规范删除失效/腐败count回归及原计划负向反例通过；5文件40关联项通过。原级联确认p99 810.246ms、事件循环p99 319.253ms通过原门。

B919沿用原导入样本错误保留语义，为exact-index、Sources、joint、quote、cascade五个测量生命周期保留主体与关闭异常，关闭仍由原Core.close完成。旧finally覆盖原异常路径归零；不吞错，原目录清理和进程回收规则不改。真实Core关闭后注入双失败，Vitest按预期失败并分别显示两条原异常；这属于负向证明，不算性能通过。performance类型/源码质量通过，所有采样、超时、阈值和功能断言未改变。

B920无插桩组合候选清单 `f5c1e0ef4586913de2ab04a00ca9d72eeb41a765d6620a2f11e1830466f75b3c`（2959文件，本节与测试文案整理之前），原始Source runner先构建、再执行两个互补分区，合计4 PASS/0 FAIL，无遗漏用例；引用p99 58.121ms/max67.681ms，级联确认p95 785.540ms/p99 864.266ms，所有原门限保持。运行后逐文件核验未变；后续只整理新增测试的历史缓冲方案残留文案并更新本节，生产和测量源码保持该资格候选。

本片为局部修复资格，不宣称B911偶发引用长尾/checkpoint底层根因已全部闭合。固定后继提交的完整17阶段将单独运行、单独结算。SE-01无有效计数时完整缺失证明、IL-02外部操作结束确认/实例绑定仍OPEN；Windows、缺环境、真实用户/模型、cutover/release单列。外部证据B911—B920包含否决方案、原失败、前像、清单、回执和日志；无真实profile/系统服务/凭据操作，不推送。

## 2026-11-17 完整门结果与浏览器证明入口修复（B921—B923）

B921固定产品main `d8e0443fbed2887ec626cf10ca546cc7a5b0e7bf`、蓝图 `ec0afc7ebad5d08b1f929ebe4b0aee1f89d38c6b`，darwin-arm64，原17阶段全部执行，15 PASS/2 RED/0 BLOCKED。运行后源码清单、HEAD和两仓工作树未变。根测试与覆盖各6507 PASS/394条件SKIP，E2E236 PASS/10条件SKIP，31关键覆盖通过；原Web7项及8GiB备份/恢复通过。性能16叶子15 PASS/1 RED，Source第5索引窗lag p99 94.202239ms超过原60ms；引用p99 60.819ms、级联p99 668.752ms通过。另一红项为最终静态P1R-08浏览器证明入口，平台可靠性通过。原失败与17阶段回执完整保留，不拼接为PASS。

B922在同一未改候选上执行私有300k诊断：exact-index及Sources各20窗、joint/quote各1，非原完整Source分母。原生探针3项合成校准及20窗采集完整性通过；索引lag未重现原超限，但首窗bind 2021.551ms超过1200ms，故诊断仍RED。捕获24字节WAL写入189.188ms/threadCPU0.065375ms；大量pread与Sources计数慢调用并存，具体SQL读写占比、物理I/O/文件系统/调度原因仍未分清。最终页归属不能证明历史WAL帧，未知页明确保留。未改变性能阈值或采用新的性能候选。

B923根因为静态检查仍要求Web测试直接包含startIsolatedCore，而已验证的B910生命周期改用IsolatedCoreScope。在原静态分析owner内检查现役精确导入、无替代工厂的scope构造、await启动/关闭/排空及原starter委托；删除过时的直接名称检查，不保留兼容分支。原启动失败回收、真实Core、分母、预算与功能断言保留。合成fixture读取实际runtime，新增真实Web消费者回归先红后绿，并拒绝错误导入、替代启动器、漏await、旧token注释伪装等10类反例；全部35个不变量测试和实际静态入口通过。此处没有改动产品运行时、浏览器性能测试或启动生命周期。

证据位于外部batch-921至batch-923目录；B921日志中一条基线JSON被构建输出分段，可由两个原始片段无token修改地重组，原日志未改。后继固定候选完整门仍须独立运行，B911间歇引用/checkpoint及B921索引长尾不预签闭合。SE-01/IL-02 OPEN，Windows/缺环境与本地门分列，全部旧修复保留，不推送。

## 2026-11-17 索引回执复用与级联三元组读取（B924—B928）

先前 B927 原始 Source 四项中三项通过。32 路引用 p99 56.024 ms；级联确认 p99 1718.303 ms 超过 1600 ms。B926 原生读取对照的逻辑 pread 减少 29.82%，首窗 bind 1764.741 ms 超过 1200 ms，保留诊断失败。

SourceEvidence 在同一同步事务中复用已选证据、修订及完整 64 位 SQLite 行号，删除索引写入与结算时的重复回执查找。原令牌、状态、due、数量、配对、删除保护和回滚检查保留。Cognition 级联回撤的七处三元组遍历使用 jsonb_each 读取原 JSONB 批次，省去每项先转文本再解析的路径。事务、正文、计数、持久化结构及数值预算均沿用原合同。微测覆盖引号、Unicode 与反斜杠，文本及二进制迭代逐项结果相同。

B928 在 macOS ARM64 锁定工具链上执行原级联分区，确认 p95 1151.135 ms、p99 1201.929 ms，原用例通过，另三项属互补分区。实际私有临时库内确认 33 组合成来源共 330000 个认知撤回，覆盖原溢出拒绝和事务检查。归档恢复 35 项通过，包括中断恢复、取消、篡改与回滚。初次将临时数据置于 Documents 工程证据目录时，四个归档用例触发文件身份保护；保留失败，具体修改者未知。正式系统临时目录中的原保护及断言均通过。SE-01 无有效计数的完整缺失证明与 IL-02 外部原生操作结束确认仍 OPEN。Windows 及缺测试卷单列。完整本地门另按提交结算。

## 2026-11-18 Hive 增量 WAL 主线程写入（B931—B932）

B930 在 20 万项 Hive 投影后的增量窗口测得事件循环 p99 52.854783 ms，原门限为 50 ms。B931 在同一写入路径上捕获 73.453 ms 的 WAL pwrite，调用线程 CPU 约 0.19 ms。B930 的原日志缺少系统调用明细，无法回溯该次超限的具体调用。B932 在 macOS 上把同一提交内相邻的非提交数据帧合为最多 32 KiB 的 VFS 写入。SQLite 继续独立写入最后一帧，执行原有的同步、覆盖重算、检查点及恢复。

相同 271920 字节的隔离样本中逻辑 pwrite 从 132 次降至 28 次。反向排序、无探针的 24 对扩展窗口，事件循环 p99 中位数由 6.164 降至 3.992 ms；候选仍有单组件 111.186 ms 的观测。正式冻结依赖构建、类型、源码质量通过。关联 99 项通过，7 项条件跳过。8 种页大小的帧顺序、提交边界及页内容与原绑定一致。数据帧写入途中强杀、磁盘满、短写后磁盘满均由原绑定恢复到上次提交。原 Hive 冷投影、平移、远端、星形及增量入口通过，30×64 增量事件循环 p99 4.399103 ms，组件 p99 6.068 ms。SE-01 无有效计数时的完整缺失证明和 IL-02 外部原生操作结束确认仍开放。Windows x64 及缺测试卷验证单列。

## 2026-11-20 目录扫描与外部清理恢复（B942—B943）

B943 从 main `4befdae623418a82a48f16d9f986a4215b182875` 及原有 28 路径修改继续。起始工作树与 B942 最终补丁逐字节相同，B942 实际候选 tree 为 `84a93bded6d5aa4db1a0b25da1f285c42de36acb`。B942 预检元数据仍引用 B941 候选。B938—B941 既有修复及其他修改均保留。证据在外部施工目录 `evidence/batch-943-local-reliability.iHXiXo/REPORT.md`。

**SE-01 仍开放。** 目录监听随枚举句柄关闭，文件可以两次移入已扫描且未监听的目录。APFS 固定时间夹具及 HFS+ 实际时间、计数置空的夹具均保留了磁盘 inode，但原 Source 进入 `CONTENT_REMOVED`。持续持有 vnode 见证的试验，同一候选在两个卷各 11/11 通过，包括原九项、往返、新时序，以及原 Source、修订、墓碑、无 Source 回执和真缺失自动清理。单轮变体去掉重复枚举及时间检查，APFS 对照通过。持续监听在 2,048 子目录的原分母占用 4,118 个描述符，硬限制 256 时静止树也不能完成。试验已撤回。最终工作树两个卷各 10 PASS / 1 FAIL，失败均为 B942 新时序。B941 原宽目录 ABBA 对照和本轮样本均保留。

**IL-02 局部修复。** macOS 现役 Codex marketplace owner 在 CLI 与本地渲染清理完成后，将终态写入原 reset 进度。重入先取得原归档锁并只读确认精确登记缺失，随后原子推进游标并清除 pending。实际 Codex CLI 和生产 runner 的六项隔离用例通过。两次新进程重入均保留同根重建与异根同名替代登记。CLI 已退出而终态尚未落盘时仍按原规则拒绝。原数据库实例绑定也保持开放。同一主库 inode 的两个名称，在合成 SQLite 对照中使用了不同 WAL，独立重开漏读已提交行。FileDL 合法换 inode 和字节相同副本替换的现有证据边界保留。

最终受测代码 tree 为 `379bfdea30e6ecad0e39d21bf3345d01ca6e2bc8`。构建及 16 组产物对应、类型、源码质量通过。Core 361 PASS / 98 SKIP，目录桥 6 PASS / 1 SKIP，UI 52 PASS，Chromium 1 PASS。P2 生命周期 235 PASS / 5 SKIP，原 1,000 项性能通过，CAS p95 1.069 ms，稳定启动读取 p95 0.133 ms。SE-01 仍有功能红项，完整 17 阶段根门 NOT_RUN。真实无计数卷、网络卷缺环境。未调用真实用户 profile、Keychain、launchd，未执行实际数据重置、Windows 实机、远程 CI、提交、推送或发布。此记录在验证后追加。

## 2026-11-20 其余本地性能复验与完整门（B944）

沿用 main `4befdae623418a82a48f16d9f986a4215b182875` 及进场时的 B943 工作树。SE-01、IL-02 本轮排除，进场改动逐字节保留。WorkBuddy 指南按已纳入本地 main 的 `ee448b3c` 更新源码归并状态。证据在外部施工目录 `evidence/batch-944-remaining-local-gates.ow6PyD/REPORT.md`。

- **Source 仍开放。** 原两个性能分区共 4 PASS，分区过滤的互补项各自在另一分区执行。原 240 次冷热导入、30 万项 32 路引用、高扇出级联均实际执行。该轮引用 p95 49.055 ms、p99 55.589 ms、max 66.438 ms，级联确认 p99 887.654 ms。两个分区完成后外层脚本退出 127，原日志保留。随后用同一 30 万项语料的独立副本做四对 ABBA/BAAB 复验，每窗保留 3×32 预热、30×32 测量及原功能断言。对照 1 PASS / 3 FAIL。合并无模型时目标绑定和原终态提交的试验 2 PASS / 2 FAIL，最坏 max 从 587.755 降至 273.423 ms，两窗 p95 仍分别为 153.699 和 151.136 ms，超过原 120 ms。试验和复现回归已归档撤回，响应及持久化合同沿用进场代码。
- **Hive 本轮 2 PASS，稳定性待完整门复验。** 20 万项冷投影原五窗均通过，最慢绑定 250.111 ms，门限 1000 ms。20 万项后的 30×64 增量事件循环 p99 3.860479 ms，门限 50 ms。B933、B935、B936 历史超限保留。
- **P3 本轮 7 PASS，稳定性待完整门复验。** 50 万档删除 15.988 ms，门限 20 ms。B933 的 22.480 ms 保留。
- **外部条件继续开放。** 核对 Cline CLI 3.0.74 与 OpenClaw 2026.11.6 的官方元数据，沿用 DEP-01 至 DEP-08 的 HOLD。Windows x64 同候选八格及物理机、WorkBuddy 正式签名与切换、P6 真实纵向验证未运行。

完整本地门使用既有 17 阶段入口、原分母、断言和阈值，在本轮新建的隔离数据和 profile 中复验。运行身份和各阶段结果以 `full/` 回执为准。

## 2026-11-20 Source 引用的领取与结算复验（B945—B946）

B944 候选门在浏览器阶段中断，为下一候选留出独占性能窗口。退出前浏览器 22 项通过，原分母 246，未产生完整回执，覆盖及之后阶段未运行。B944 日志与退出回执留存。SE-01、IL-02 的现有工作沿用原候选。

Cognition 在既有 MODEL 顺序和应用 mutation lease 内，将可同步结算的无活跃 LLM 精确引用、原领取、目标和终态放入同一 SQLite 事务。每次选择现役队首，四条或达到 4 ms 即停止开始新条目。现有模型路径、幂等键、精确索引、权限、删除检查、失败与续跑映射保持原合同，模型并发仍为 1，SQLite 持久化仍用 FULL。新增回归在进场版本看到独立已提交领取，候选只公开完整终态和已绑定目标。

B945 八条一组在与 B944 根测试同机的筛选中 2 PASS / 2 FAIL。独占复验仍有事件循环 p99 31.943 ms 超过 30 ms，其他窗口及候选请求延迟通过。B946 用同一份刚封存的合成 30 万项语料，按反向 BAAB/ABBA 比较每组四条和八条。每窗保持原四类功能、错令牌及错 CSRF、3×32 预热及 30×32 计时。两臂各 4 PASS。四条候选最坏 p95 38.662 ms、p99 48.758 ms、max 57.295 ms，事件循环 p99 6.630 ms。未据此推断八条试验超限的唯一根因。

B946 相关 182 项通过，浏览器 Cognition replay/CAS 10 项通过。完整本地门继续使用 17 阶段、原分母、断言和阈值。依赖采用 HOLD 和现有原生验收授权保留。证据见外部施工目录 `evidence/batch-945-close-remaining.aghGPM/STATUS.md`。

B947 将全量验收限于本轮负责的本地问题。独立候选从 main 基线和 B946 Source 改动组装，搁置的 SE-01、IL-02 工作树原封保留。B946 含待办修改的完整门已中断。静态不变量的三个报错均可追溯到在途的 `installation-reset.ts`，只替换该文件为进场 HEAD 版本即可通过。B947 同时将现役领取归属反证定位重新绑定到重构后的相同条件，沿用原断言、原替换行为。应以 B947 同候选完整回执结算本轮，其余在途修改及平台回执原样保留。

## 2026-11-21 MODEL 领取回归与全量复验（B948）

B947 暂停前的原全量日志记录了 Evolution 续签失败，恢复后的根测试另有一项 Darwin bridge fixture 在 700 ms 内未输出 ENTER。两个运行的原日志保留。Darwin 项定向复测 4 次通过，B948 原 bridge 矩阵 301 PASS / 37 SKIP，保持原超时和断言。

原 Evolution 续签用例在 B947 反复 3 次失败，进场 HEAD 对照 2 次通过。B947 对已配置活跃模型的 Cognition 也等待本地结算专用 lease，普通模型领取因此额外让出调度。B948 在申请 lease 前仅为可同步处理的本地 Source 引用提供结算入口，获取 lease 后继续确认活跃模型状态。原续签用例连续 3 次通过，关联 191 项通过，10 项 Chromium replay/CAS 通过。原 30 万、32 路、4 对配对复验的 B948 与四条上限对照均为 4 PASS，B948 最坏 p95 34.840 ms、p99 47.591 ms、max 54.742 ms，事件循环 p99 4.803 ms。

全量门继续绑定独立候选与原 17 阶段。证据及本次回执见外部施工目录 `evidence/batch-945-close-remaining.aghGPM/` 下 `b948-preflight/`、`b948-quote/` 和 `full-b948/`。进场 SE-01、IL-02 状态及原生平台授权边界沿用。


B948 独立候选 tree `1bc13f23b42ff3318fae12cff977d8e1fd5261d8` 在 macOS ARM64 锁定工具链上完成原 17 阶段全量门，17 PASS / 0 RED / 0 BLOCKED，16 个性能入口全部通过。Core 根测试 5100 PASS / 350 SKIP，浏览器 236 PASS / 10 SKIP，31 个关键覆盖率 owner 检查通过。原始失败、跳过与中断按各自候选保存。完整门在外部证据目录的回执为 `full-b948/summary.json`。

- Source 原 240 次冷热导入、索引、投影及高扇出级联通过。30 万项 32 路精确引用的 p95 82.642 ms、p99 87.839 ms、max 99.433 ms，原门限为 120 / 240 / 420 ms。事件循环 p99 16.247 ms，门限 30 ms。级联确认 p99 691.357 ms，门限 1600 ms。
- Hive 20 万项冷投影五窗通过，最慢绑定 229.807 ms，门限 1000 ms。30×64 增量事件循环 p99 3.901 ms，门限 50 ms。
- P3 50 万档原删除量子 5.863 ms，门限 20 ms，原七项通过。

已将 B948 的受测代码应用到本地产品工作树。原 SE-01、IL-02 在途变更逐字节保留，本条 17 阶段回执绑定独立候选。依赖采用 HOLD、Windows x64 和 WorkBuddy 正式签名与切换仍保留外部验收状态。

合入工作树后，构建、类型、源码质量及 Source 认知命令、Evolution 续签、MODEL runner 共 55 项关联测试通过。

## 2026-11-21 高速往返移动与 CLI 结算前异常（B949）

进场补丁与 B948 合入后的补丁逐字节一致。受测 tree 为 `3309eeb65b1fd0d9725094a7925f82c251ca2536`。功能范围限于目录同步诊断和安装重置保护。构建及 16 组产物对应、类型、源码质量、P1 原 35 项静态单元和实际分类均通过。关联 Core 362 PASS / 98 SKIP，目录 bridge 6 PASS / 1 SKIP，目录 UI 52 PASS，Chromium 1 PASS。P2 生命周期 235 PASS / 5 SKIP。原 1,000 项性能通过，CAS p95 1.010 ms、稳定启动读取 p95 0.160 ms。

**SE-01 仍开放。** 同候选的 APFS 和 HFS+ 强制无计数夹具各 10 PASS / 1 FAIL。原九项及往返通过，真实 unlink 仍触发自动清理。B942 新时序在两个卷都让同一 inode 移入已扫且监听已关闭的目录，从两轮枚举漏过，原 Source 进入 `CONTENT_REMOVED` 并写入墓碑。补充 APFS 用例的第二条硬链接也越过两轮枚举，原 Source、修订和墓碑完好，原无 Source 回执却被清除，完成游标错误推进。独立 APFS 探针中，100 次真实往返后的立即 `FSEventStreamFlushSync` 有 80 次返回时尚无事件。B943 持续保留 vnode 描述符的试验仍有宽目录资源红项。B941 的原 2048 子目录、32 文件 ABBA 对照保留。B949 两轮中位数 477.510 ms，256 硬限制对照峰值 23、结束为 17。没有采用依赖时间戳或重复枚举的完整性证明。真实无计数卷和网络卷缺环境。

**IL-02 局部修复。** macOS 现役 Codex CLI 成功、结算发布前抛错时，旧流程清除 EFFECT 意图，后续用旧计划误删同名重建对象。现在保留待确认意图。真实 CLI 修后回归只执行一次删除，重建登记及 inode 保留。原六项切点和扩展至八项的隔离验证通过。已有持久结算、游标未写时可恢复；CLI 已完成但结算尚未保存的更早切点仍安全拒绝，原根和另一根的同名对象均保留。独立观察进程原型证实调用方中断后可发布完成证据，观察进程同时中断时证据仍缺。SQLite 隔离反证确认原事务锁不覆盖同路径、同字节、同 application ID 的不同 inode 副本。Keychain 原实例的跨进程绑定和更早的 CLI 结算缺口仍开放。

证据及原始失败见外部施工目录 `evidence/batch-949-se-il.FuOvyM/REPORT.md`。当前候选完整 17 阶段根门 NOT_RUN，B948 既有回执保留在原候选。仅使用自建隔离数据与 profile。没有操作真实用户数据、Keychain 或 launchd，未执行 Windows 实机、远端 CI、切换、发布、提交或推送。

## 2026-11-21 整次扫描日志与原计划结算鉴定（B950）

受测 tree 为 `0c5b597d9452f1aa71cb38e1884fde9e47647b4c`。进场全部产品代码与 B949 候选逐字节一致。关联构建、稳定运行时、16 组产物对应、类型、源码质量通过。Core 362 PASS / 98 SKIP，目录 bridge 6 PASS / 1 SKIP，UI 52 PASS，Chromium 1 PASS。

**SE-01 仍开放。** 权威写入日志原型在真实文件操作前后由独立子进程发布记录。扫描核对根身份、起止位置和重放摘要，只枚举一次。APFS 与 HFS+ 各 12 项通过，涵盖原九项、往返、Source 误删和无 Source 回执误清，真缺失仍自动清理。日志留有未完成操作时完成游标不推进。原 2,048 子目录、32 文件的 ABBA 中位数为现役 462.407 ms、受控原型 142.617 ms。256 描述符限制下峰值 22、结束为 17。普通 POSIX 写入不经过日志写入方时，两种误判均再次出现。普通挂载尚无满足要求的全覆盖日志或可用快照，原型未采用。B941 宽目录对照继续独立保存。

**IL-02 仍开放。** 独立执行进程持原安装仲裁和原归档 Core 锁。实际 CLI 返回后强杀启动方，执行者仍可在既有进度记录写入原计划的结算回执。执行者在游标写入前退场后，新进程只推进原游标，CLI 合计执行一次。八项切点通过，包括错误计划、错误序号、替换后的发布根、同名登记保留及回执前双方中断的安全拒绝。第九项在本地递归删除调用前换入同名渲染目录，实测替代目录被误删。提前隔离原渲染目录能保护 CLI 完成后出现的替代项。但实际名称式 CLI 仍会删除调用前换入的同名登记，两次 JSON 输出相同。独立执行原型未采用。隔离 SQLite 探针可由持有的连接发现原库被替换，但新连接在同路径打开同字节替代库仍能写入，原数据库实例绑定未闭合。

完整 17 阶段根门 NOT_RUN。只使用本批创建的隔离数据、镜像和 profile。HFS+ 镜像已核对 UUID 并卸载。真实数据重置、用户 profile、Keychain、launchd、Windows 实机、远程 CI 和发布沿用各自授权边界。未提交、未推送。原始材料见外部施工目录 `evidence/batch-950-integrity-and-settlement.VGOBYU/REPORT.md`。

## B951 私有 HFS+ 原生冻结检查点

macOS ARM64，受测 tree `91d5a9f200c9769478ff1281fff6bb6ad0e7e266`。在本次创建的日志式 HFS+ 镜像中，冻结整卷后克隆 backing image，解冻后普通 POSIX 移动和删除发生在实时卷；经私有回放，独立只读副本仍有原位置及同 inode 两个硬链接。直接只读挂载冻结镜像失败。该权限属于挂载拥有者，当前普通目录绑定未取得整卷冻结权。中断时尚未接入 SourceEvidence，两种误判、真缺失和宽目录专项未在原型上执行。IL-02 两处换入及原数据库实例绑定本批也未完成。

现有候选构建、16 组产物对应、类型和质量通过，Core 362 通过 / 98 跳过，bridge 6 通过 / 1 跳过，UI 52 通过，Chromium 1 通过。两项仍开放，17 阶段全量门未启动。本批两处私有挂载已卸载。原始实验及回执见外部施工目录 `evidence/batch-951-native-cut.picocr/REPORT.md`。

## B952 其余本地问题台账复核与全量复验

61 项原台账中，SE-01、IL-02 按本轮指令暂缓，11 项已有无需修复裁决，40 项已有本地验证记录，8 项依赖的采用仍为 HOLD。B948 受测的 12 个代码路径逐文件核对一致，当前代码补丁与 B951 进场保存的补丁逐字节一致。修正了 B951 施工记录中指向开发机绝对路径的证据引用。Cline 3.0.75 将 core、llms 升至 0.2.1，本轮复核两包依赖差异，原涉及的第三方依赖声明均未改变。

本轮本地复验使用当前集成工作树的隔离副本、全新 profile 和原 17 阶段入口，保留两项暂缓问题的在途代码和全部测试。当前候选及门禁进程、逐阶段日志和退出结果由外部施工目录 `evidence/batch-952-other-local.kSnz3Q/` 记录。


B952 当前集成候选 tree `71d426395c0e45ec403f80ed7bd3f17ac0ddc667` 的 17 阶段完整执行，16 PASS / 1 RED / 0 BLOCKED。补丁前后相同。16 个原性能入口全部通过；Core 根测试 5165 PASS / 350 SKIP，浏览器 236 PASS / 10 SKIP，关键覆盖率 31 个 owner 通过。唯一失败是全局不变量门的目录移动反证仍定位旧调用 `stableFile(move.file)`，实际实现已显式传入 anchor。166 个原行为文件通过，后续反证链因预检失败未执行。B952 红项回执保留，不以独立阶段通过改签整门。

## B953 依赖实际消费者和原分母复验

本批新建隔离目录，经 npm SHA512 核对后检查 Cline 3.0.75、node-forge 1.4.3、Hono 4.13.20 和 OpenClaw 2026.11.6。原 Forge、JKS、Hono 功能矩阵 89 项通过。Hono 沿用原 38,400 次请求及断言，公共静态路径 p95 8.933→9.509 微秒，拒绝路径 4.709→4.219 微秒，POST 7.063→6.643 微秒。单轮混合结果未取得完整非退步资格。Forge 的 PEM、RSA、ASN.1 实现与原 1.4.2 相同，未重复运行同一性能候选。

Cline 当前 macOS ARM64 编译包仍包含旧 PEM 正则代码；外部库测试不能证明编译消费者已替换，未据静态内容宣称所有命令可达。OpenClaw 当前包声明的 Node 范围已包含锁定的 24.19.0。实际 resource/OAuth 导出入口的八种隔离重定向中，保护断言 6 PASS / 2 FAIL：resource 的跨源 307、308 仍向第二个合成接收方发送 POST 正文，OAuth 对照拒绝。其他五项依赖的本轮父链核查见 B952。八项采用继续 HOLD，不能计入全部闭合。夹具初次失败及最终证据均保留在外部 `evidence/batch-953-dependency-consumers.NqCL0I/REPORT.md`。产品依赖未改。

## B954 目录身份反证定位修复

修正门禁配置，使原目录移动反证定位现役的 `stableFile(anchor, move.file)`；替换仍为 `if (false)`，原祖先替换用例和断言保持不变。新增快速检查直接用现役生产源码验证四个目录身份反证的唯一目标，修前明确失败、修后通过。SE-01、IL-02 的业务代码及现有失败证据保留。关联行为反证和新候选完整门的结果由外部 `evidence/batch-954-mutation-binding.lks_dazi/` 记录。

B954 关联构建、源码质量、109 项 build-contract 及四个原目录身份行为反证通过。完整候选 tree `12f688a85e0bc52b20e50446eb95dbdf18c50303` 于 2026-11-22 05:53–08:54 PST 跑完原 17 阶段：16 PASS / 1 RED / 0 BLOCKED，入场和退出补丁完全相同。全局不变量门和平台可靠性门均通过；记录的 722 个变异结果为 719 KILLED、3 COVERAGE_REJECTED，目标全部恢复。工作区根测试合计 6581 PASS / 394 SKIP，另有根 build-contract 109 PASS、开发入口 2 PASS / 1 SKIP；E2E 236 PASS / 10 SKIP，31 个关键覆盖 owner 通过。

唯一红项为 Source 性能，16 个性能叶子为 15 PASS / 1 RED。原 300000 Source 引用 lag p99 为 30.140799ms，超过 30ms；原级联确认 p95 为 1392.040041ms，超过 1300ms。其他指标不能抵消这两个失败，B952 的性能通过也不能拼接为 B954 通过。PERF-01 当前重新开放，原历史验证保留。

## 2026-11-22 Source 性能归因与平台观测边界（B955—B956）

B955 在同一 B954 产品候选上新建合成数据和 profile。八个引用对照窗口通过，但其联合派生基线不同于原门；随后追加原 Source 完整分区，3 PASS / 1 互补分区 SKIP，保留冷热导入、300000 语料、5+5+1 收敛、FTS 删除/恢复及 960 引用计时请求。该次引用 lag p99 为 4.999551ms。四组有效原级联对照均为 1 PASS / 3 互补分区 SKIP，原 33 组确认及 330000 被撤回 Cognition 保持，p95 依次为 919.167、980.704、869.670、784.926ms。初次校准和两次探针启动失败分别保留，不能算性能失败或性能通过。

八个观测进程、十个窗口完整结束，无采样缓冲丢弃。轨迹确认完整头扫描/哈希及同步 I/O 成本，其中一次 pread 为 243.536ms、线程 CPU 为 0.0965ms；只保留了至少 0.5ms 的单次 I/O，不能据此把全部非 CPU 时间归为物理磁盘。B954 两个原失败窗口未复现，根因仍未闭合，诊断不替换完整门的 RED。查重确认摘要缓冲已在 B915 否决，B956 未重复实现或测量该方案，没有新增性能产品改动。

B956 对本批独立 SQLite 合成进程尝试 DTrace，实际退出 1：SIP 开启，初始化返回 `DTrace requires additional privileges`。该进程随后正常关闭。未提权、未修改平台保护，也未操作真实 profile、Keychain、launchd、实际 reset、Windows 实机或远端 CI。此阻断属于底层诊断，不改写 B954 根门的 0 BLOCKED。原始日志、探针、采样和校验分别归档于外部 `evidence/batch-955-source-lag-attribution.fn4c2yq2/` 和 `evidence/batch-956-cognition-head-digest.99pjgpeb/`。

当前 SE-01、IL-02 按用户指令暂缓；其余事项中仍有 PERF-01 的实际性能红项及八项依赖采用 HOLD，不能宣称全部闭合。B948–B951 及其他在途代码保留；未提交、未推送。后续文档整理独立核验，不把文档后的工作树冒充上述完整门受测 tree。

### B957—B959：Source 根因、候选淘汰与完整门（执行中）

保留 B948–B956 和入口工作树；SE-01、IL-02 按本轮指令暂缓。B957 覆盖索引消除完整 Cognition 头扫描的逐行回表；有效 ABBA 中候选级联 confirm p95 为 740.664/748.444 ms，基线为 1016.099/1072.111 ms。初轮配置实际四次均为基线，不计覆盖索引资格。forward-only 0074 迁移保留原摘要编码、完整头集合和 watermark，补齐实际恢复消费者及 schema 投影。原完整 Source 分母 35 PASS，quote lag p99 为 5.466495 ms，级联 confirm p95/p99 为 892.300167/1041.205542 ms。该结果不代签 B954 红项。

隔离正式候选冻结为提交 `3482eaaf4d7505b6fcc82ca5ea5e4d637e384cff`、tree `977794c87f4b551a444e5f57b62b4250cb5e1d2f`，父提交为主工作树 HEAD；包含入口在途改动并保留原证据。只在私有工作树提交，主工作树尚未采用。schema 扩展复验首轮 415 PASS/10 FAIL/12 SKIP、次轮 477 PASS/1 FAIL/12 SKIP，当前版本断言修正后的受影响复验 PASS；源码质量和 standing PASS。完整 17 门首轮因隔离 PATH 缺 Codex CLI 阻断根测试，已结束该次运行并保留日志；补齐已安装 CLI 路径、核验 0.147.0 和先决条件后，新隔离 profile 上重新执行原完整入口。

引用专项另出现 plain 窗口 lag p99=54.978943 ms 和原生观察窗口 51.210623 ms。早期 SQL 观察器调用数为零，明确标记无效；后续校准到实际 CheckpointSqliteDatabase，原生采样无丢弃，以事务 ID 关联 WAL pwrite/fsync 等待与事务提交。失败窗口两笔 WAL EOF 扩展写入分别等待 29.728/29.528 ms，线程 CPU 仅 0.078/0.097 ms；另捕获 24 字节帧头写入 26.880 ms。物理预分配原型仍超限且曾阻塞 107.498 ms，否决。发现本轮保留的合成数据库使卷可用空间降至 7.7 GiB；39 个本批已结束窗口的数据库按清单逐个压缩、解压字节数与 SHA256 校验后去除冗余未压缩副本，保留原始日志、采样、WAL 和基线，恢复约 29 GiB 空间。不能据此倒推 B954 的磁盘条件。

B958 在另一私有工作树尝试合并 WAL 单帧头与页内容，保留 FULL 和原同步、错误及发布 owner。构建、关联 53 PASS/7 平台 SKIP、9 项实际短写/写入/提交帧/fsync 故障注入及五种页大小恢复通过。原 quote ABBA 四窗口均过门槛，但未呈现稳定收益，因此不采用原生补丁；B957 完整门不拼接该候选证据。

依赖原 89 项 Forge/JKS/Hono 功能矩阵通过。Forge 1.4.4 三个不同扫描候选逐步缩小普通 PEM 回退，但原 99,660 操作的 PEM p95 比值仍为 1.482608、1.205754、1.074812，均未取得采用资格；第四个候选原功能及 5,024 组 string/Buffer 差分通过，原性能 PEM p95 比值 1.070149，仍否决。Hono 4.13.21 原 38,400 请求中静态路径 p95 比值 1.058275，仍未合格；去除无百分号路径冗余解码的独立候选通过原 14 项及 CJS/ESM 共 24,048 次输入差分；原 38,400 请求静态/拒绝/POST p95 比值为 0.915396/0.904102/0.963833，只构成这些库级场景不退步证据。follow-redirects 的原数组转对象丢值反例保留；保留有序数组并同步敏感 header 清理的候选通过 22 项隔离 loopback 验证，尚非原完整采用分母。官方 OpenClaw 2026.11.7 资源入口仍有跨源 POST 重放，原八场景 6 PASS/2 FAIL；同一实际 owner 的 reject 策略候选 8 PASS。Cline 编译消费者、官方父链/安装完整性及原生平台资格仍单列，8 项 HOLD 未整体闭合。

完整证据分别位于外部施工目录 `evidence/batch-957-source-and-dependency-roots.0rxn0h6s/` 和 `evidence/batch-958-wal-frame-write.yznnlpk2/`。当前完整门执行中；主工作树和真实 profile、实际 reset、Keychain、launchd、remote CI、物理 Windows、发布边界保持，未推送。

B957 第二次完整门 Core 根测试为 5163 PASS/3 FAIL/350 SKIP，失败为两个测试文件的三项完整迁移列表仍止于 73；已结束本轮进程并保留失败，不拼接后续阶段。B959 在相同生产候选上为这三项列表追加 74，保留原断言；关联 48 项、构建、源码质量及 standing 通过。私有分支候选提交 `eaf5ee4f5383c60d6223aded51abc1153d44832d`、tree `377b4a36aca6526f1a90f49458742e915a028f02`，用本轮新建隔离 profile 从头执行完整 17 门，主工作树未采用。原日志、精确身份及本轮回执位于外部 `evidence/batch-959-source-index-qualification.7l6s18y7/`。standing 中 Git 历史读取较慢但最终正常退出，未出现新的平台权限拦截。

B959 覆盖率测试执行通过，但替代覆盖owner的审查SHA仍绑定schema更新前的测试文件，正式覆盖率门RED；原Source分母随后通过：quote lag p99=6.285695 ms，级联confirm p95/p99=642.222875/660.025750 ms。该轮已结束，后续未运行阶段不拼接。B960仅同步这一个测试身份，保留全部owner与断言；关联13项、构建、源码质量和standing通过。私有候选 `77a31f4e5575211cfd3cf363ea5b0317eeb19746`、tree `86872704d6b706a033903035fae3693726758641` 在本轮新profile上从头执行完整17门，主工作树仍未采用。证据位于外部 `evidence/batch-960-coverage-binding.zgjewy46/`。

B960 原完整17门最终16 PASS/1 RED/0 BLOCKED；原16性能入口全部通过，quote lag p99=4.385151 ms，级联confirm p95/p99=592.332959/597.213917 ms。根6582 PASS/394 SKIP、E2E236 PASS/10 SKIP、31覆盖owner通过。唯一RED为恢复分类测试仍期待325个归属对象，而0074新增索引后为326。该阶段7 PASS/1 FAIL，后续恢复行为及15项变异未执行；实际707项变异为704 KILLED/3 COVERAGE_REJECTED，目标全恢复。工作树干净，进程已结束。原722分母保持，B961仅修正精确计数后先复验完整恢复专项，再从头跑原完整17门。主工作树产品代码尚未采用，历史回执保留，未推送。

B961 私有候选 `59286d9cffa0026564c2f434063ff88f5580f59a`、tree `b37edb37d901ecbe70f416a9eb592fc4e6504153` 仅更新恢复对象精确计数。完整恢复专项分类8 PASS、Core200 PASS/6 SKIP、UI34 PASS、Chromium1 PASS、15项变异全部KILLED；源码质量和standing通过。首次专项浏览器未启动即因隔离HOME缺二进制路径失败，保留原日志；显式指定已安装浏览器缓存、使用全新隔离profile后从头通过该门。原17阶段现从头执行，73个原性能文件未改。Forge第五扫描候选功能通过，原330观测/99660操作PEM p95比值1.060721仍FAIL，未采用。8项依赖HOLD及各自实际消费者/安装/原生平台缺口见外部 `evidence/batch-961-schema-count.p8u04ixn/dependency-current-disposition.json`；主工作树产品代码尚未采用，未推送。

## B961：Source 覆盖索引与同候选完整本地门（2026-11-23）

B961 隔离候选 `59286d9cffa0026564c2f434063ff88f5580f59a` / tree `b37edb37d901ecbe70f416a9eb592fc4e6504153` 在 macOS arm64、Node 24.19.0 / pnpm 10.30.3 上完成原 17 项本地门：**17 PASS / 0 RED / 0 BLOCKED**。原 722 项变异结果为 719 KILLED、3 COVERAGE_REJECTED，目标全部恢复，候选保持干净，运行进程组已收回。未拼接 B960 或任何旧候选的结果。

生产修复通过 forward-only 迁移 0074，为 ACTIVE cognition 的完整当前 head 身份扫描增加覆盖索引，消除逐行回表。完整排序、head digest、水位与 FULL 耐久语义保持；现役恢复读取、schema 分类与 standing 同步至 74，历史迁移测试仍核对各自历史截面。新增一个索引后，schema ownership 精确计数由 325 更新为 326，原深比较和负向断言保留。73 个原性能文件与本轮入口逐字节一致。

原功能、体验及性能分母：root 6582 PASS / 394 SKIP；E2E 236 PASS / 10 SKIP；31 个替代覆盖 owner PASS；原 16 项性能全部 PASS。Source quote lag p99 为 **5.745023 ms / 上限 30 ms**；cascade p95 为 **614.258208 ms / 上限 1300 ms**，p99 为 618.634959 ms。恢复门的 classification 8、Core 200（另 6 SKIP）、UI 34、browser 1 及 15 项变异均通过。跳过没有改写为通过，完整明细保存于下列证据目录。

quote 诊断曾实测 WAL 文件末尾写入的内核停顿。本轮隔离数据库造成的磁盘压力，经过逐项 manifest、无损压缩回读 hash 和文件身份核对后解除；不能倒推 B954 当时的磁盘状态，也不声明所有 OS 停顿已消除。预分配和额外单帧合并候选均未采用。本轮完整性能结果仅绑定上述精确候选及运行条件。

已验证源码先以补丁落回工作树，保留了原文件与索引；首次工作树核对发现旧 HEAD/schema 73 与现役 schema 74 不一致，standing 正确返回三项投影/候选绑定错误，失败日志完整保留。随后启用已经完成原全量门的现有提交 `59286d9cffa0026564c2f434063ff88f5580f59a` 为本地 `codex/b961-verified-repair` 分支，main 引用仍为 `4befdae623418a82a48f16d9f986a4215b182875`。没有新建提交、推送或改写 main；分支切换前后全部 2963 个受检文件 hash 相同，原有改动由该已验证候选及独立备份完整保留。更新本执行记录的当前 schema 投影后，工作树相对合格候选仅此文档不同。新鲜隔离 profile 的工作树构建、16 个产物闭包/输入 digest、source quality 与蓝图 standing 结果保存于证据目录 `workspace-validation-r2-result.json`、`workspace-build-correspondence-r2.json`，不替代原全量回执。

依赖仍有 8 项 HOLD：DEP-01～04 缺少满足原条件的已验收官方兼容父链；DEP-05 第六个库候选通过原功能门，但原 330 次观察 / 99660 次操作中 JKS/3DES p95 比基线慢 2.54%，未采用。实际 JKS owner 探针证明该转换不调用 PEM decode，不能继续改 PEM 扫描器来冒充修复此失败。DEP-06 的库 owner 修复通过原局部分母；DEP-07 的有序 header 修复通过 34 项边界；DEP-08 官方 resource consumer 仍复现两个跨源正文重放失败，隔离 owner 修复通过 8 项，完整 HTTP consumer 的依赖图准备仍不足。这些局部结果均不是官方编译 CLI、实际安装图或原生平台接受回执，没有强制更新依赖锁或私自重编官方 Agent。

Windows x64 原生同候选 8 cells 及物理实机证据仍 NOT_RUN，所需精确授权与环境未提供。SE-01、IL-02 按本轮指令继续搁置。真实用户数据/profile、实际 reset、Keychain、launchd、远程 CI、生产签名和发布边界未扩大；未推送。B949/B950、B954/B960 的历史失败和本轮全部被否决候选保持原记录。

本批证据目录：`/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-961-schema-count.p8u04ixn`；原始完整回执为 `full17/result.json`，汇总为 `completion.json`，逐项依赖状态为 `dependency-current-disposition.json`。


## B962：Forge 第七候选与受控库安装链（2026-11-24）

在保留 B961 的基础上，第七候选仅跳过 PKCS#12 派生最后一块输出后不再消费的 B/I 更新；密码编码、盐、全部哈希迭代、输出长度及非法轮数拒绝保持。沿用第六候选的 PEM owner，官方原包为 Forge 1.4.4。原 75 项功能与额外 KDF/PEM 差分共 79 项通过；原 330 观测、99660 操作的一次性能对照全部满足 p95 比值 <=1：RSA e65537 0.664722、e3 0.733528、PEM 0.934781、JKS/3DES 0.976629、AES256 0.977826。用户允许的第六候选 JKS/3DES 慢 2.54% 例外未使用；第六候选原失败记录保留。额外 KDF 为 5940 组及 9 组完整 2048 轮比较；2178 个 PEM 边界复建，5024 个确定性输入生成器为本批新证据，不重签已消失临时目录中的旧生成器结果。

受控补丁已接入 Cline 原官方 3.0.61 安装图。Forge 在原兼容范围内升级至 1.4.4，两个 lib 文件应用补丁；四个 npm Agent inventory 原子升级 V2，未打补丁者保留空集合，不保留 V1 fallback。清单校验执行 map、patch bytes/hash、官方原包 SHA512、生成的 snapshot/consumer hash；安装前两阶段核对精确补丁集合，安装后沿 Cline/SAP/JKS 的实际父上下文核对完整 Forge 后像。生成锁时曾因缺少可选平台包元数据得到不完整候选，未采用；补齐官方元数据后离线重新生成，仅 Forge 版本及补丁相关锁条目变化，其他依赖与原平台条目保持。

macOS arm64 新隔离目录的 frozen fetch、offline install 和实际外部 JKS 后像均通过；该安装中的原 75 项测试通过。第一遍安装后测试因外部 fixture 选择器字段写错而启动失败，修正 fixture 后原测试源码未改，失败日志保留。构建和源码质量通过；安装链四文件关联测试 53 项通过，另五个既有平台分母控制通过；新增 selector 缺失用例初次误改 top-level patch 声明，修正 fixture 目标后保持精确拒绝断言。完整本地 17 门尚待在稳定候选从头执行，不拼接 B961 的 17 PASS。Windows 真实 installer/失败清理/CLI/native 8 cells 与物理 x64 仍未运行；库补丁不改变官方编译体，DEP-05 总体及另外七项依赖 HOLD 不因此自动关闭。

证据目录：`/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-962-dependency-continuation.twy8drae`。本批只使用新隔离数据和 profile；SE-01、IL-02 继续搁置，授权边界保持，未提交或推送。

B962 安装链复审实测发现整个项目根目录被替换为符号链接时仍可通过原补丁校验。已在补丁读取/复制及安装后验证的实际 owner 拒绝该替换，新增三个反例；构建、61 项安装/平台分母关联检查、源码质量通过（质量自测 13 PASS/1 平台 SKIP）。第一轮完整门于根测试期间主动中止，之前 install/source-quality/build/typecheck 通过，后续均未完成；保留原日志及 interruption.json，不计为通过。修正后候选在新隔离 profile 从头重跑原完整 17 门。

DEP-08 官方 OpenClaw 2026.11.7 的真实 HTTP listener 17 项边界通过，但真实 SDK transport 四项重定向中两个跨源正文重放仍失败，原八项为 6 PASS/2 FAIL。隔离副本仅将 resource owner 的 replay 改为 reject 后，同一副本的 HTTP 17、原八项及真实 transport 四项均通过；20352 个官方文件中仅该文件变化。这是实际消费者的局部修复证据，不冒充已采用的官方 CLI 或 Windows 实装证明。

B962 修正候选的完整本地验收完成：基准 HEAD `59286d9cffa0026564c2f434063ff88f5580f59a`，受测未提交 working tree `9136fa6e173777ce6386aadfbb9bf6387fc6015c`（不是该 HEAD 的提交 tree），macOS arm64 / Node 24.19.0 / pnpm 10.30.3，原 17 门 **17 PASS/0 RED/0 BLOCKED**。root 6582 PASS/394 SKIP，E2E 236 PASS/10 SKIP，覆盖率 31 个实际替代 owner 通过；原 16 个性能入口全部 PASS。Source quote lag p99 **5.933439 ms≤30 ms**，cascade p95 **590.523167 ms≤1300 ms**、p99 596.684583 ms。原 722 项变异为 719 KILLED/3 COVERAGE_REJECTED，406 个基线组无失败，目标全部恢复，门禁进程组已回收。73 个原性能文件逐字节不变。原始回执为本批 `full17-r2/result.json`，总表为 `verification-register.json`，不覆盖第一轮中止记录。

最后另补充官方 OpenClaw 的实际 HTTP 初始化、工具列表、参数拒绝及两个合成 session 的 task 方法不可用检查：10 PASS。先决运行配置未准备的首轮 10 FAIL，以及下一轮缺 jiti 导致插件加载失败的部分图结果单独保留；按官方声明补齐 jiti 2.7.0 并走真实配置准备入口后再次通过，无插件加载错误。仅证明该 loopback 入口的行为，没有执行工具，不代替公开 OAuth audience、SDK element limit 或全包 task 不可达证明。最新 OTel Core 2.12.1 虽已发布，但兼容 ^0.214.0 范围内六个父包仍精确锁定 Core 2.6.1；Dify provider-utils 3.0.46 仍要求 undici ^5.29.0，Axios 1.21.1 仍引用 follow-redirects ^1.16.2，不能仅凭新版名称解除 HOLD。

Forge 第七候选的受控外部库修复及安装校验在本地完成，原性能例外未使用。DEP-01～08 整体接受状态仍为 HOLD：官方兼容链、编译体实际消费者或原生 Windows 接受证据尚缺，具体区别见本批 `dependency-current-disposition.json`。Windows x64 的原 8 cells 与物理 x64、macOS Keychain/launchd 等精确对象实测仍 NOT_RUN/授权与环境边界，不能用本地 17 PASS 代签。未遇到新的平台安全机制拦截；没有新建提交、推送或发布。受测源码与主工作树对应核验通过，本段为验收后文档记录，受测 snapshot 保持不变；仅 B962 的可回退补丁已在精确受测 snapshot 反向检查通过，保留入口已有 B961 文档改动。


## B963 四项依赖的本机消费者核验

2026-11-24，macOS ARM64，保留 B962 和现有工作。本轮只用新建隔离数据与 profile，未改产品运行代码、测试、锁图或门槛。DEP-03 实际父链 Langfuse5.9.1 → otel1.0.2 → ai7.0.2 仍精确保留 provider-utils5.0.0；三个旧响应处理器的大小限制反例3FAIL，安全并存5.0.40的三个处理器共30PASS，实际telemetry与合成provider3PASS。并存安全版本没有替换旧父链，采用仍HOLD。

DEP-06 当前真实安装实例已为Hono4.13.14。实际Cline MCP工厂8PASS、原Hono功能14PASS；原38400请求仅跑一次，静态/拒绝/POST的p95比值0.822218/0.980308/1.007827，2PASS/1FAIL，原比值≤1门槛未变。四个独立进程补充了原单臂19200操作的峰值RSS，不用于抵消POST失败或代签编译CLI。

DEP-07 当前1.16.0、官方1.16.3及隔离有序头候选各通过8项真实SAP/Axios消费者和TLS降级断言。Axios把输入数组转成数字键对象，该观察不计兼容接受。官方1.16.3的补充原始头矩阵5PASS/19FAIL；canonical-owner补丁24PASS。原34项历史分母保留、本轮未重跑，补充24不替代34；没有修改产品锁或把隔离后像冒充官方产物。

DEP-08 官方OpenClaw2026.11.7的完整隔离锁图436包记录、本机安装361包，冻结安装前后锁摘要一致；官方20352个文件逐个比对相同。完整图上真实HTTP17PASS、含内置工具调用的特性11PASS、真实stdio7PASS。实际两个工具分派owner的元素限制矩阵7PASS/2FAIL：100001元素合成输入仍执行。resource/OAuth原8项保护裁决6PASS/2FAIL，实际SDK transport2PASS/2FAIL，均复现跨源正文重放。完整图的单文件reject候选通过相同HTTP17、resource/OAuth8和transport4共29项，但不修复元素限制、不构成官方采用。opaque bearer端点与stdio的audience/taskStore不适用结论只限实际受测配置，不外推全产品。

四项指定本机核验已做完，依赖采用并未全部闭合。所有准备失败、保护反例、跳过及未运行范围分别归档。B963未重新执行未受影响的产品17阶段完整门；B962受测tree `9136fa6e173777ce6386aadfbb9bf6387fc6015c` 的17PASS保持原候选，不拼接第三方实验为PASS。文档更新另跑source-quality及standing。SE-01/IL-02继续按用户指令暂缓；原生Windows、真实profile/reset、Keychain、launchd、远程CI、签名与发布均未执行，无新增平台安全拦截，未提交、未推送。详细回执位于外部施工目录 `evidence/batch-963-local-consumers.sumrmo4l/REPORT.md` 与 `verification-register.json`。

## B964 四项依赖修复与锁定安装采用

2026-11-24，保留 B962/B963 及主工作树已有修改，SE-01/IL-02 继续暂缓。所有实验在新建隔离数据/profile 中执行；以下为本地受控修复，不代签官方 Cline 内嵌编译体、Windows x64 原 8 cells 或物理平台证据。没有新建提交或推送。

DEP-03 在实际 Langfuse5.9.1 → otel1.0.2 → ai7.0.2 → provider-utils5.0.0 owner 回移官方5.0.1的三个响应处理器共同大小限制，保留原版本、peer和API；由 pnpm 精确 patch 及原包/后像绑定安装。旧实例反例3FAIL保留，新安装实例30项处理器检查和3项telemetry检查通过。不能写成官方父版本已升级或静态版本告警已消失。

DEP-06 采用兼容锁图中的 Hono4.13.21，并对其 serveStatic 原 owner 做路径缓存与必要时解码，CJS/ESM同步。实际 Cline MCP 8项、原功能14项、原24048项差分均通过；原38400请求的静态/拒绝/POST p95比值0.918552/0.881534/0.994283，全部满足≤1。首次性能记录因输出路径拼接错误未能保存结果，单独记录为无有效回执，修正记录路径后执行原分母；没有按性能结果筛选重跑。

DEP-07 在 Axios允许范围内锁定 follow-redirects1.16.3，修复其原 owner 的有序原始请求头、原生set/remove语义、字面敏感字段名及安全回调快照。真实 SAP/Axios 与TLS降级8项断言、补充24项通过。原34项源码从原执行记录恢复，其中原22项与B959保存的SHA256一致；只改候选和合成证书路径，原34项在本次实际安装上全部通过。

DEP-08 升级官方 OpenClaw2026.11.8完整锁图，并只在原resource fetch owner 将跨源不安全正文重放策略从replay改为reject。原resource/OAuth8项、真实SDK transport4项、HTTP17项、实际工具特性11项及stdio7项通过。SDK实际安装为1.32.1及拆分包2.3.1。B963的100001元素可执行观察保留，但此前7PASS/2FAIL的漏洞解释需更正：GHSA-46jr-4wx8-v453明确stdio不受影响；本次HTTP入口使用自有JSON-RPC分派器，SDK schema仅校验输出，不走受影响的McpServer输入校验。原1MiB正文边界、合法工具调用、两个session的未启用task方法均实测，未添加公告没有要求的任意100000元素阈值。公开OAuth audience及SDK taskStore不适用结论仅限这些确切入口，不外推整个上游产品。

安装合同扩展到实际peer实例、不同包入口及根Agent补丁，继续核对全部原包文件。OpenClaw官方postinstall删除生命周期标记，pnpm生成21个包内启动脚本；审查额外绑定精确删除项、binary owner/目标字节和固定pnpm完整模板，其他多余、缺失和篡改文件仍拒绝。冷安装通过后的暖缓存复验又检出705个随包依赖文件缺失：pnpm side-effects记录将这些文件列为deleted。已在原locked runner的Agent安装环境禁用该缓存读写，保留下载缓存和官方生命周期执行；同一缓存再次安装通过全部包后像及启动脚本校验，没有删缓存掩盖问题。所有初次失败日志保留。

本地关联检查及完整17门正在当前稳定候选验收，未把B962的17PASS拼接为本批结果。证据：`/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-964-dependency-remediation.mwjrlg79`。真实profile/reset、Keychain、launchd、远程CI、物理Windows、生产签名、发布均未执行。

B964 首轮完整门在复审中主动停止：新增生命周期测试 fixture 只生成 POSIX shim，而 Windows 合同还要求 cmd/PowerShell 两个文件。已补全按平台生成的合成 fixture，并增加跨平台模板完整性反例；原断言保持，70项安装/runner关联检查通过。没有执行或声称通过原生 Windows。首轮日志和中断原因保留；修正后的候选从头重跑完整17门。

B964后续根门暴露原有Darwin published-leaf测试的首次加载问题：桥接根测试300PASS/1FAIL/37SKIP，唯一失败是注入新dylib后700ms内未观察到ENTER。原日志与AMFI针对该合成dylib的加载日志保留；不能仅凭AMFI文字断言系统永久拒绝。隔离诊断中新编译同语义dylib冷加载到JavaScript约589ms、热加载约27ms，32次实际FIFO操作约32ms，支持首次加载消耗watchdog预算的归因。已在原测试库构建owner加入真实进程已加载该image的就绪核验，失败则阻止发布构建产物；没有改签名、安全设置、原700ms watchdog或32次断言。首次用dyld全量日志确认image因64KiB日志缓冲失败，改为读取子进程自身已加载image列表，未扩大缓冲。修正后的构建、源码质量及原129项文件准入测试通过。第三轮完整门已停止并回收所属进程组；最终候选再次从完整入口验收，不拼接先前结果。

B964第四轮完整门取得16PASS/1RED/0BLOCKED：根测试6582PASS/394SKIP、E2E236PASS/10SKIP、31个替代覆盖owner及原16项性能均通过；最后平台合同仍固定OpenClaw2026.9.9，与已采用的2026.11.8锁图不一致而拒绝。没有把这轮记为17PASS。沿同一版本绑定核对发现两个原生Windows用例及Windows目录证据也仍固定旧版本；现将安装合同、Windows待验证版本投影、两个用例及对应合成探针原子同步到2026.11.8，保留精确等值断言。Mac历史版本、最低兼容版本和历史格式用例继续保留2026.9.9；Windows证据仍为待验证/上游平台未验证，未提升为原生通过。修正后先执行真实平台本地合同门及关联测试，再冻结候选从头执行完整17门。

B964第五轮稳定候选完成原完整本地验收：HEAD `59286d9cffa0026564c2f434063ff88f5580f59a`，未提交受测tree `3d72965f6817d16d6a0d3556f4ae047683b64d3a`，macOS arm64 / Node24.19.0 / pnpm10.30.3，**17PASS/0RED/0BLOCKED**。根测试6582PASS/394SKIP，E2E236PASS/10SKIP且无重试；31个替代覆盖owner通过，原16个性能入口全部通过。Source quote lag p99为4.360575ms（上限30ms），cascade p95为634.069666ms（上限1300ms）。原722项变异为719KILLED/3COVERAGE_REJECTED，406个基线组全部通过，目标全部恢复，门禁进程组已回收。73个原性能源码及辅助文件hash不变；此结果只取本轮第五次完整入口，不拼接第四轮16PASS或B962结果。

四项受控依赖修复已通过独立补丁落回主工作树，采用后tree与受测tree完全相同；入口14项已有改动在采用前逐一核对未变，实际Git索引、HEAD及main引用保持。此前外部库消费者和性能证据对应的锁图、补丁和安装owner与最终候选逐字节一致，绑定证据为本批`final-dependency-artifact-binding.json`。本批独立补丁反向检查通过，未实际回退。随后仅追加本执行记录，文档检查另留回执；完整门受测snapshot保持不变。

DEP-03/06/07/08的本地修复与受控安装采用已完成，不再沿用“仅实验未采用”的旧状态。DEP-03保留5.0.0版本的受控回移，版本扫描告警并未凭空消失；官方Cline内嵌编译体仍未修改、未由外部库测试代签。Windows x64原8cells及物理实机、OpenClaw新版本原生history/lifecycle等证据仍待精确授权和环境。DEP-01/02/04的既有官方兼容父链限制未由本批四项修复解除，DEP-05原外部Forge修复继续保留。SE-01/IL-02仍按指令暂缓。全量本地PASS不等于这些独立边界已通过；真实profile/reset、Keychain、launchd、远程CI、生产签名和发布均未执行，未新建提交、未推送。完整明细见本批`REPORT.md`、`verification-register.json`与`full17-r5/result.json`；此前全部失败和平台跳过记录保留。


### B965：隔离候选两轮本机验收

保留 B964 已采用工作树 `3cdd7767589c2efd17a663bccfc4162b75fc391e`，继续暂缓 SE-01/IL-02。只使用本轮创建的隔离目录、合成内容和 profile；未授权真实 profile/reset、Keychain、launchd、远程 CI、物理 Windows、生产签名和发布，未提交或推送。

- DEP-04：原 Core 2.6.1 入站路径没有出站已有的 8192/180/4096 边界，基线 11 项中 5 FAIL。向原 CJS/ESM/esnext owner 回移官方 2.8.0 的解析逻辑、声明及 source map；候选 11/11 PASS，三种产物各 1000 合法差分及边界 PASS，实际六条父链及 trace/log/metric 回环导出 9 PASS。保留原版本及父链；这是受控库修复，不是官方父包升级或内嵌 CLI 修复。
- DEP-01：原 argv-parser 1.1.1 漏掉 VISUAL、include/trailer 配置和 Git 接受的传输命令缩写。原 17 项中 8 FAIL，危险输入由测试在 spawn 边界拦截，没有执行载荷。原解析 owner 增补检查并保持 simple-git 3.36.0 API/依赖；候选扩展 29 PASS，真实无害编辑器优先级/交互式 rebase 7 PASS，6505 合法输入的 CJS/ESM 差分保持一致。
- 两个库补丁沿用现役 pnpm patch、完整原包/后像和 inventory owner；精确冻结的全新安装及六个补丁包完整后像 PASS，关联安装合同 68 PASS。没有强制跨 major 覆盖或第二安全 wrapper。
- 原生配额：Chromium GetBucketSpaceRemaining 将 0 当作无限空间，先前的零配额测试且复用了已有空间预约，所以没有触发真实失败。先在原测试 setup 前限制初始预约，再将配额降到正数 1 byte；原约 2 MiB 合成写入、原 records/latest 完整回滚及终态断言不变。原 17 项全部 PASS，实际 QuotaExceededError/onabort 已执行；覆盖率 owner 新增该原测试为必需执行证据。
- DEP-02：真实 Dify 的 JSON/SSE/附件上传/取消/错误/重定向路径使用 Node 原生 fetch，外部 Undici/busboy 加载为零；独立公开下载入口的正向对照能触发外部 Undici。真实消费者 10 PASS 仅限定此调用面，未删除受影响实例或将原 15 条公告改为 PASS。最新兼容父链仍声明 Undici 5；不直接跨 major 替换或删除 SSRF/DNS 检查。
- OpenClaw 2026.11.8 在隔离 profile 上通过真实 CLI 插件安装、重复修复和卸载无残留。Cline 官方内嵌程序通过本地生成插件安装与卸载，保留合成无关文件。这些是独立 CLI 生命周期证据，不代替 Core Keychain、完整会话/history/Context 或内嵌依赖修复。

B965 的两轮原完整本机门各为 16 PASS / 1 RED。首轮失败为 Source 级联确认尾延迟，次轮失败为 Hive 等待 Workshop 就绪时的 checkpoint 恢复错误。两个原候选回执保留，B966 重新验收。证据：`/Users/zhuwei/Documents/Codex/sapilume-optimization-repair-2026-10-26/evidence/batch-965-local-closeout.8m4skxh6`。


## B966 Dify 传输依赖与本机验收

Cline 外部 npm 冻结锁图将 provider-utils 3.0.37 的单条 Undici 边绑定到官方 6.28.1，并移除旧 5.29.0 和其独立 Busboy 2.1.1。双端 HTTP 和 HTTPS 各 10 项通过，实际下载器的 DNS 保护、普通 Agent、Cookie、multipart、重试与 WebSocket 检查通过。原 15 项版本条件全部在实际离线安装图核验，官方内嵌编译体和原生 Windows 是单独资格。

受测 tree `5a4f85a9860b63214206fb77ebf058e093c750ad` 的原 17 阶段本机门全部通过。E2E 237 PASS / 9 SKIP，Chromium 原生配额真实中止并回滚，原性能 16 项和 31 个覆盖 owner 均通过，原 722 项变异及 406 个基线组保留证据。全部原性能阈值及 73 个相关输入保持绑定。

真实 macOS checkpoint 对照表明，较早读取快照会造成两次 PASSIVE 部分发布并进入恢复保护，释放后恢复通过。B965 次轮原始 checkpoint 子错误未捕获，当前 Hive 通过用于验收 B966，B965 的错误根因仍待确认。SE-01、IL-02 暂缓。

## 2026-11-27 Windows 启动脚本校验的合成夹具复核

产品基线 `8c2b5051bf3f93cb06b1df05ce858fc7fc36e605`，在当前未提交工作树用 darwin-arm64 / Node 24.19.0 复核 Windows Agent 安装清单、安装器与全局静态门的三个 Node 测试文件。首轮 92 PASS / 1 FAIL。Windows shim 用例直接传入 macOS 临时目录别名，未遵循生产调用已解析的包根，导致 exact direct-file 检查先于模板字节断言失败。

改用实际规范路径作为合成包根。修后测试文件 SHA-256 `562d13d83e920c5b3bebde8d87fa7f7ff1b33e5b24cb4c20b79a9978eb7f33af`。原三文件复验 93 PASS / 0 FAIL。POSIX、CMD、PowerShell 的精确模板和修改后拒绝的断言保留，生产校验代码无变动。构建输入与生产行为无变更的这次夹具修正不代签本机完整门或 Windows 实机。既有隔离候选仍保留受测快照。

## 2026-11-28 SE-01、IL-02 与 Cline 官方编译体复核

基线 `c4ee7bf7ad1e37944d9aaed2c4a6936ca42fa001`，受测代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。macOS 15.7.4 arm64、Node 24.19.0、pnpm 10.30.3。原始证据见外部施工目录 `evidence/se-il-cline-20261128.W8kl7HAi/REPORT.md`。本记录在验证后追加。

**SE-01 开放。** 在 APFS 上禁用有效变化计数并固定粗粒度时间，复现 B949/B950 的两条历史反例。跨目录移动使同一 inode 漏过两轮枚举，导致错误墓碑或清除仍对应存活硬链接的回执并报告扫描完成。真实 APFS 计数对照保留原 Source，稳定复扫识别移动，真正 unlink 后仍完成自动清理。维持全支持面的清理合同需要原生快照或覆盖所有外部写入的变更日志。真实无计数卷和网络卷待验证。

**IL-02 在本地文件解绑路径修复，整项仍开放。** 同步 unlink 返回 EIO 时，通用异步结算器会清除已落盘的原文件身份，重试实测误删同名同字节的替代 inode。同步路径现由原 reset owner 直接执行，删除结算器的 `NATIVE_UNLINK` 模式。错误保留原记录，重试可清理原对象并拒删替代文件。八类生产文件 owner 共 88 个隔离场景通过，其中 16 个为新增错误返回回归。外部 CLI 在结果持久化前中断，以及 Keychain 原实例绑定，仍缺原生证明。

**Cline 官方内嵌依赖待验收。** 3.0.61 与 3.0.76 的 macOS arm64、Windows x64 四个 npm 平台包通过归档完整性、registry 签名和来源核验。两版 macOS 可执行体通过离线版本及 Sapilume 插件安装、卸载，未运行 Windows 可执行体。3.0.76 两个官方平台包的构建通知仍列出 `node-forge@1.4.0`、`follow-redirects@1.16.0` 等本地锁图已处理的依赖，当前 pin 未变。[官方清单生成逻辑](https://github.com/cline/cline/blob/cli-v3.0.76/apps/cli/script/third-party-notices.ts)

锁定构建、类型、源码质量、现役静态架构检查通过。目录扫描和 reset 关联 16 文件共 356 PASS / 1 SKIP。P2 生命周期观察的 1,000 次 CAS 和稳定启动读取 p95 分别为 1.055 ms 和 0.135 ms，原门限为 25 ms 和 5 ms。完整 17 阶段门、真实数据 reset、当前用户 profile、Keychain、launchd 和远程 CI 未执行。

## 2026-11-28 私有快照与原生操作恢复实测

沿用代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`，实验在产品仓外。原始回执见外部施工目录 `evidence/native-proof-se-il-cline-20261128.L4IGoyFA/REPORT.md`。

**SE-01 私有快照通过，整项开放。** 自建 APFS 与日志式 HFS+ 镜像经内核冻结、克隆和回放，只读视图接入现役 SourceEvidence 隔离夹具。停用原目录变化见证，每目录单次枚举。两个卷分别通过并发移动保留 Source、修订和硬链接回执，真正缺失仍自动清理，续扫识别移动，根换入产生缺口并在下一轮挂起绑定。宽目录原 2,048 子目录、32 文件的只读视图准备加扫描中位数为 APFS 1.077 s、HFS+ 1.136 s。APFS 宽目录在 256 硬描述符限制下也通过。普通用户的 `fs_snapshot_create` 在自建镜像上返回 `EPERM`。私有冻结需要挂载及 backing image 的所有权，尚无适用于现行普通目录授权的生产实现。

**IL-02 外部 CLI 恢复仍开放。** Codex CLI 0.147.0 的标准和实验协议均只有按名称移除，没有原注册实例条件和旧操作结果查询。实际 app-server 完成配置写入后，在调用方消费响应前终止进程，重连只能读取当前登记。SQLite 合成原型让原实例条件、实际变更与可重查结果同事务提交，五组强杀、同名替代和并发检查通过。该原型需要外部注册 owner 提供对应操作，实际 CLI 与 Keychain 尚未满足。

**Cline 官方编译体独立验证。** 已校验 SHA-256 的 3.0.61 和 3.0.76 官方 macOS arm64 文件均通过隔离 Hub 启动、状态确认、停止和重启。官方内嵌依赖仍待整改验收，Windows x64 原生未执行。全部试验挂载和进程已回收。

## 2026-11-28 普通目录日志与原生注册接口核验

仍绑定代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。本轮原始证据在外部施工目录 `evidence/native-contracts-se-il-cline-20261128.pi3iE6vo/REPORT.md`。

**SE-01 开放。** 系统 APFS 普通目录的 host、per-device FSEvents 各 160 次外部文件操作在立即 FlushSync 后均未送达，后写标记及历史重开观察到了这些样本。私有 HFS+ 的 host 实时流有记录，但回放和同卷重新挂载后均出现 `HistoryDone` 且无丢失标志，旧删除和标记仍缺席。普通用户访问 `/dev/fsevents` 得 `EPERM`，可读目录内创建标记可以被权限拒绝。未授予 FSEvents 完整缺失证明资格，现行自动清理保留。来源关联 21 项通过，含真删除与无 Source 回执清理。

**IL-02 开放。** Codex 0.146.0、0.147.0、0.172.0 的标准与实验 schema 均缺注册实例条件和旧操作结果查询。0.146.0 与 0.172.0 隔离进程对照均在删除已写入而调用方尚未消费响应时终止，随后只能查询当前登记。OpenClaw 2026.9.9、2026.11.8、2026.11.11 的 Gateway 卸载只收插件 ID 和可选的保留文件选项，运行时 `operationId` 随响应返回，公开方法没有该卸载结果查询。Hermes 0.22.0 发布源码的 disable 按名称入口和内部选择版本也缺调用方的冻结实例及可重查的结果。现役 reset 未接入新路径。

**Cline 官方内嵌依赖仍待验收。** 独立核对两版四个官方归档的已签名摘要。固定版 3.0.61 的两个平台包都无依赖通知，3.0.76 的两个平台通知仍列出四个本地整改涉及的旧依赖。上游 provider-utils 5.0.58 的源码响应限额已核实，内嵌对应和消费者仍待验证。Windows x64 原生执行未运行。产品代码沿用上轮，真实安装与系统服务未操作。

## 2026-11-28 普通权限快照候选与 Cline 签名复核

沿用代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。隔离证据见外部施工目录 `evidence/native-snapshot-issues-20261128.7LCdCKup/REPORT.md`。

**SE-01 开放。** 系统 APFS 的普通目录上，Foundation 归档和递归 `copyfile` 均实测成功返回却漏掉始终在绑定树内移动的文件。目录 `clonefile` 的 36 次并发样本未漏掉移动文件，但稳定夹具中的原 inode 未保留，两条原硬链接被拆成两个独立 inode。三条路径均未取得完整切点与原对象身份资格。已有服务端只读快照是可审查的下一候选，macOS 的原生 SMB 客户端可枚举并以独立只读 session 挂载服务端快照。实际共享缺环境，未接入。现役自动清理保留。

**IL-02 上游草稿已准备。** Codex、OpenClaw 与 Hermes 三份本地英文议题各含复现、受检版本和接受条件。已实测的 Codex 路径与另外两家的发布接口发现及拟议回归分列，均未发布。

**Cline 官方字节重新核验。** 全新提取的 macOS arm64 3.0.61 与 3.0.76 均与已验来源的二进制 SHA-256 一致，并能在禁网夹具显示版本。3.0.61 的默认和严格 `codesign` 验证均失败，CodeDirectory 的最后一个代码页摘要不匹配。3.0.76 两种校验通过，全部代码页摘要匹配。两个官方 Windows x64 文件均解析出 Authenticode 证书表，Windows 信任链和原生运行未执行。3.0.76 的内嵌依赖验收仍开放，现役 pin 未改变。

## 2026-11-28 SE-01 真实 SMB 快照和 Cline 签名根因

沿用代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。原始回执见外部施工目录 `evidence/smb-real-cline-signature-20261128.JJe38yY7/REPORT.md`。

**SE-01 SMB 候选拒绝接入。** 临时 Linux 来宾的 Samba 4.23.8 发布两个真实 Btrfs 只读快照，macOS 普通用户通过 SMB 3.1.1 枚举及挂载。通过现役 SourceEvidence 隔离夹具，单独的真 unlink 自动清理通过。跨快照改名被视作新建加删除，原 Source 被误写墓碑。另一用例中，权限隐藏与真删除都在挂载层返回 `ENOENT`，夹具误删了权限隐藏的 Source。直接 SMB2 协议查询证实服务端快照间的文件 ID 也变化，并分别返回 `STATUS_ACCESS_DENIED` 与 `STATUS_OBJECT_NAME_NOT_FOUND`。实验接线留在仓外，测试来宾和挂载已回收。

**SE-01 普通本地目录单独开放。** 普通目录权限下仍缺合格的原生快照或覆盖外部写入的完整日志。现行自动清理保留，独立运行 cleanup、generation、gap 三个 suite，24/24 通过。

**IL-02 草稿留存。** Codex、OpenClaw、Hermes 三份草稿未发送。

**Cline 官方编译体。** 3.0.61 的 macOS 签名失败归因于构建所用的 Bun 1.3.13 将最后 2,384 字节补零至 4,096 字节再计算摘要，官方包内的最后一个摘要槽与该错误计算一致。最小构建用同版 Bun 复现，1.4.2 对照通过。新提取的 3.0.76 官方 macOS arm64 原始字节通过严格签名校验和禁网插件装卸。Windows x64 两版官方 PE 的 Authenticode 镜像摘要和离线验证均通过，Windows 原生仍未执行。3.0.76 的内嵌依赖整改仍未验收，现役 pin 继续使用 3.0.61。[Bun 上游修复](https://github.com/oven-sh/bun/pull/39837)

## 2026-11-28 原生能力闭合复核

沿用代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。原始回执见外部施工目录 `evidence/closure-native-provider-20261128.xCyrKzJs/REPORT.md`。

**SE-01 普通本地目录仍开放。** 普通权限下，两组 APFS 原生硬链接实验交换被删除和改名保留的链接，两个旧链接 ID 在两组都不可再定位，幸存名称的链接 ID 折叠为文件 ID。HFS+ 对照可区分幸存链接。公开 XNU 还可能把并发移动导致的路径反查重试耗尽投影为 `ENOENT`。按 ID 反查不能提供当前完整缺失合同，现行真删除自动清理保留。[XNU 源码](https://github.com/apple-oss-distributions/xnu/blob/xnu-11417.140.69/bsd/vfs/vfs_syscalls.c)

**SE-01 SMB 仍开放。** 用真实 Samba/Btrfs 验证标准 `QFid`，同一文件跨快照的 DiskFileId 与 VolumeId 都会改变。已收到服务端 `STATUS_PENDING` 的两次递归 `CHANGE_NOTIFY` 只返回后写的根目录标记，均漏掉先发生的外部深层改名。重连也没有重放断线间隙的 unlink。隔离 Samba 实例及 HFS+ 挂载已回收。

**IL-02 仍开放。** 官方 OpenClaw 2026.11.11 Gateway 实际拒绝原实例条件和调用方操作键，普通卸载已提交且调用方未读取输出，重启后没有可用的原结果查询。官方 Hermes v0.23.5 实测在选择写入后、工具集写入前终止，原生重试退出 0 并报告已经禁用，旧工具集记录仍在。两份草稿补充原生证据，连同 Codex 草稿均未发送。

**Cline 官方编译体部分验证。** 两种 3.0.76 官方平台包的 Bun 模块中均确认有 provider-utils 响应限额逻辑，覆盖 CLI 与内嵌插件运行时。其余内嵌整改和 Windows 原生运行未验收。3.0.61 签名根因已确认，现役 pin 未更改。

## 2026-11-28 原生禁用事务修复和 Cline 消费者验证

沿用代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。回执见外部施工目录 `evidence/native-owner-implementation-20261128.83t4SofO/REPORT.md`。

**IL-02 Hermes 子切点有实装修复候选，整项仍开放。** 在 Hermes v0.23.5 的原 PM 配置发布中，一次写入禁用选择和已保存工具集，移除 CLI/Dashboard 禁用后的第二次写入。两入口的修前相同强杀用例各一项失败，修后四个前后切点全通过。两个 Hermes 上游关联 suite 91 通过、1 Windows 专属跳过。候选留在本地，三个草稿未发送。实例条件和跨重启的原操作结果查询仍待原生注册方提供。

**SE-01 服务端快照差量已验证，整项仍开放。** Btrfs 卷 owner 的原生差量覆盖外部改名、真删除和权限变化，普通 UID 无生成权限。未经授权的目录名称会出现在卷 owner 的差量。两种相反的硬链接删除历史给出相同的命名变化，不能证明原链接身份。该服务端能力未接入，普通本地目录另有缺口，现役自动清理保留。

**Cline 官方 3.0.76 消费者局部通过。** macOS arm64 原始编译体经合成回环 API 完成流式响应，正常 400 路径传播 API 错误，但官方 Hub 拒绝失败 Hook。发布源码按 #12857 做同一回归，原版 9 PASS / 2 FAIL，修后 11/11。官方包未重建或替换，现役 pin 不变。[上游 Hook 修复](https://github.com/cline/cline/pull/12857)

## 2026-11-28 Hermes 原实例禁用与跨进程结果

沿用代码 tree `6b1b3409edeea7d7067fbccda521be2a5dc1c750`。回执见外部施工目录 `evidence/hermes-native-disable-implementation-20261128.fIfCIHWN/REPORT.md`。

**IL-02 Hermes 原生实现候选已验证。** 在 Hermes v0.23.5 的原生安装和 PM 发布中绑定实例 UUID 和目录身份。条件禁用与操作结果共用原事务。六个真实回归覆盖同名同提交重装、同字节目录替换、提交后丢回包、重放、提交前回滚和提交后日志未移除。提交前强杀后，现有 CLI 启动恢复逐字节还原配置，同键重试成功。提交后，新进程查询返回原 `APPLIED`。同候选的原 CLI/Dashboard 提交前后四个切点全部通过。原生 8 个相关 suite 108 通过、1 Windows 专属跳过。候选是针对官方源码的一份完整差异，适用于候选 PM 发布的顶层托管实例。官方发行和 Sapilume 接线仍开放，三个草稿均未发送。

**SE-01 仍开放。** 普通 macOS 用户在可写目录中调用 EndpointSecurity 返回 `ERR_NOT_PRIVILEGED`，打开 auditpipe 返回 `EACCES`。真实 Linux ext4 来宾的特权 fanotify 能区分外部改名、权限变更和真 unlink，但普通目录读取权无法注册卷级监听，特权流会公开无权遍历名称，关闭重开会漏掉间隙中的删除。当前未接入这条共享端路径。清理、扫描代次及缺口回归 24/24，现役真删除继续自动清理。

**Cline 官方 3.0.76 macOS arm64 部分通过。** 官方原始字节完成 SDK 插件安装、流式成功和 HTTP 400 两条实际路径，插件分别收到 `afterRun completed` 和 `afterRun failed`。后一条的独立 Hub `session.hook` 仍拒绝负载。官方包整体验收仍开放，Windows 原生未运行，现役 3.0.61 pin 未更改。

## 2026-11-28 Sapilume 接入 Hermes 原生条件重置

代码 tree `b2cc2500cf01495c51b24fa0702c569b1b65c025`。原始日志、Sapilume 差异和 Hermes 对发布源码的单一差异见外部施工目录 `evidence/sapilume-hermes-native-reset-20261128.nfDZ5iZR/REPORT.md`。

**IL-02 Hermes 隔离全流程已通过。** Sapilume 现役安装器直接发布的本地插件由 Hermes CLI 提供实例身份。重置计划冻结原实例，执行先保存操作键，重启后按该键重查。回执 `APPLIED` 后，现有本地文件 owner 仅在原目录身份下清理精确内容。实测完整 17 项分母，同名替换分别在授权后、CLI 提交前和提交后被保留。提交后丢回包时，新的 Sapilume 进程查回原结果，未重发禁用，重置到达 `READY_FOR_FRESH_INSTALL`。提交前强杀则先查原键，再以同一实例和操作键执行一次。六个隔离场景通过。Sapilume 关联 232 项通过、41 跳过，Hermes 关联 108 项通过、1 Windows 专属跳过。同片将生命周期 effect 上限与权威注册表对齐，使用归档内的原 Codex 模板继续观察。真实 launchd 与 Keychain 未操作，当前发行版 Hermes 仍需提供这一 CLI 合同，三个草稿未发送。

**SE-01 普通权限仍开放。** macOS APFS 普通目录的 `EVFILT_FS` 未观测到外部跨目录改名和真 unlink，vnode 对照有通知。Linux ext4 普通 UID 使用单队列标记多个目录，已标记目录可观测准确改名和真删除，新增未标记子树内的变更缺失。无合格路径接入，现役真删除自动清理保留。

**Cline 官方 3.0.76 macOS arm64 部分通过。** 官方编译体的 `--json` 成功和 HTTP 400 路径分别产出 9 和 4 个可解析事件，失败事件保留合成上游错误。独立 Hub 的失败 Hook 仍返回 `invalid_hook_payload`。Windows 原生未运行，现役 3.0.61 pin 保持。

## 2026-11-28 Hermes 未提交日志的只读计划和重启恢复

代码 tree `69664072588f49323e8afe7b39cab01bd39b3f73`。修前与修后实测见外部施工目录 `evidence/sapilume-hermes-readonly-pm-20261128.tj92HqiD/REPORT.md`。

**IL-02 Hermes 的计划和恢复边界已实测。** 修前重置计划触发了 Hermes 启动回滚，配置被换回且 PM 日志被删除。修后原生实例和结果查询只观察。真实配置写后提交前强杀，Sapilume 获得与干净状态一致的计划，配置和日志的哈希、inode、mtime、ctime 保持。真实同名目录换入后提交前强杀，计划拒绝采用暂存实例，也保持配置、元数据和日志。完整重置在提交前切点重启时先查原键，再以原身份和同键执行一次。提交后、日志清理前重启时查回原 `APPLIED`，无第二次 native disable，完整重置可结束且已提交日志仍在。正式 Hermes 发行待采用本地合同，三个草稿未发送。

**SE-01 普通目录仍开放。** 真实 Linux 上的普通 UID 可创建自有 Btrfs 专用只读快照，能确认原 inode 的移动存活和独立文件真 unlink，未经授权的目录保持隐藏。普通目录调用同一 ioctl 得 `EINVAL`，父快照不复制嵌套子卷内容。现役真删除自动清理仍运行，候选未接入产品。

**Cline 官方 3.0.76 Hub 失败已抓包。** 同一官方签名二进制作为 CLI 和 Hub。HTTP 400 后 capability 报文的 `snapshot.lastError` 保留错误文本，`result.error` 为 `{}`。CLI 发送的 `agent_error.error` 仍为空对象，Hub 以同一请求 ID 返回 `invalid_hook_payload`。同包成功对照的开始和结束 hook 均被接受。现役 3.0.61 pin 保持，Windows 原生待验。

## 2026-11-28 外部注册回执与 APFS 目录表续查

受测代码 tree `248c7302c65c351422e305458e7b7de4475d6603`。原始证据及可回退代码差异见外部施工目录 `evidence/il-02-se-01-native-20261128.0QIsj9wL/REPORT.md`。

**IL-02 已修复 Sapilume 在回包不明时误删替换注册的路径，整项开放。** 修前复现原对象移除后命令抛错，执行器放弃持久意图。以原计划重试时删除了同定义替换对象。现保留未获回执的意图。Codex 插件、Codex Marketplace 和 OpenClaw 注册的已确认回执用既有进度记录恢复。跨进程通过已确认后完成和已确认后同名替换对照。macOS 官方 Codex 0.147.0 与产品固定的 npm 官方 OpenClaw 2026.11.8 实测正常回执链路。OpenClaw 2026.11.11 独立探针复现插件 hook 配置字段变更，现役 pin 不变。两个原生 Hermes 候选的提交前后切点重跑，均按原操作键返回原结果并完成整套 17 项隔离重置。Codex 和 OpenClaw 的官方原实例条件与旧结果查询、文件型 Keychain 跨进程身份及结果、Hermes 正式发行采用仍待补齐。三份草稿保留在本地。

**SE-01 普通目录开放。** 普通 UID 在真实的隔离 APFS 卷上调用 `searchfs`。原游标暂停后分别发生外部跨目录改名、真 unlink、权限隐藏和删除一条硬链接，四次续查均返回成功且吸收变化，未报告原目录表变化。精确父目录 ID 请求返回其他父目录记录。该接口未接入。现役真删除自动清理保留，SourceEvidence 关联 24/24。

锁定 Core 构建、测试类型、改动文件格式与源码质量通过。13 文件共 402 项通过、129 项条件跳过。standing 49 通过、1 Windows 条件跳过。真实系统服务、真实凭据、远程 CI 和 Windows 原生未执行。

## 2026-11-28 OpenClaw 固定版注册和 APFS 文件 ID 验证

受测代码 tree `4a7e1a33bd2a10fc37b05eadf30e718944ad2284`。证据和本轮代码差异见外部施工目录 `evidence/il-02-openclaw-se-01-volfs-20261128.ORaBpQmK/REPORT.md`。

**IL-02 固定版 OpenClaw 安装与已确认回执的恢复已实测，整项开放。** 官方 2026.11.8 的全新 profile 会在初始化时建立 schema 36 的状态库，Sapilume 的注册观察器原来只认识 schema 1，安装在写入注册前失败。原观察器现能在已知 schema 36 中验证缺失的索引记录，仍拒绝存在但不可读的索引及未知 schema。真实固定版从全新 profile 经现役接线完成登记和 17 项隔离重置。同一候选另起已加载实际连接器的 OpenClaw，原生卸载成功回执落盘后强杀 Core，重启按原计划完成全部 17 项。重新登记同 ID 的已加载插件后，重试原计划拒绝，替换的原生记录保持。回包前的原实例条件和原生结果查询仍缺，文件型 Keychain 及 Hermes 正式发行边界保持开放。三个草稿均留在本地。

**SE-01 普通目录仍开放。** 普通 UID 在真实隔离 APFS 卷上使用 `/.vol`，外部持续改名时 30,000 次按 ID 查询仍返回原 inode。单链接权限隐藏和真删除也可区分。硬链接对照在原对象留在绑定范围和移出绑定范围两种历史下，返回相同的范围外别名、inode 与链接数，缺失不能由此认定。普通 UID 调用 `openbyid_np` 被拒绝。候选未接入，现役真删除自动清理保留，相关回归 24/24。

锁定 Core 构建、测试类型、格式和源码质量通过。7 个关联文件 250 通过、1 条件跳过。未执行真实 Keychain、launchd、Windows 原生或远程 CI。

## 2026-11-28 HFS+ 目录表验证与 Codex 原生配置发布

受测代码 tree `a9ae0e77c4eb56c1fb45054fcba3c9b2d9cd22c1`。证据与产品、上游候选差异见外部施工目录 `evidence/se-01-hfs-il-02-codex-20261128.ddzsVW21/REPORT.md`。

**SE-01 本地 HFS+ 已接入原生目录表失效见证，整项开放。** 普通 UID 外部深层改名在修前的根 watcher 未被观测，修后命中本地 HFS+ 目录表变化。另修复恢复访问权限后仍误把无 Source 的旧目录缺口回执当成缺失文件的应用层错误。真实日志式和非日志式 HFS+ 均通过外部双移位不误删、稳定续扫保留原 Source 与修订、权限隐藏保留、访问恢复后清除旧缺口，以及真删后一次自动清理。其它无有效见证的普通目录继续开放。

**IL-02 Codex 原生配置发布子切点有本地修复候选，整项开放。** 官方 Codex 0.172.0 的 Marketplace add/remove 已实测会在旧配置文件对象上原地写入。隔离发布源码的原 owner 改用 Codex 自有原子写入，add/remove 的 rename 前后四个强杀切点均保留完整配置。Codex 配置库 433/433。独立原生候选未替换产品官方 CLI。原注册对象条件、回包丢失后的原结果查询、配置以外的原生副作用和其它既有外部边界仍待闭合。三个草稿留在本地。

锁定 Core 与原生构建、类型、格式和源码质量通过，关联 195 项通过。两个 HFS+ 格各 2 个真实 Core 场景通过。真实系统服务、真实凭据、远程 CI 和 Windows 原生未运行。

## 2026-11-28 原生重置条件执行与 HFS+ 缺失见证恢复

受测 Sapilume 代码 tree `561052737e1dad4d758143876027fe66ff36327d`。证据见外部施工目录 `evidence/il-02-native-condition-se-01-hfs-20261128.qz93LFPd/REPORT.md`。

**IL-02 整项开放。** Sapilume 通过本地 Hermes v0.23.5 原生实现实测两种同名替换。禁用前的换入被拒绝，提交后的换入仍保持启用。提交前强杀后，重启按原键安全重试并完成 17 项。提交后丢回包，重启查回原 `APPLIED` 并完成 17 项，未重复禁用。Codex 0.172.0 本地原生构建复现了并发写入下已删除 Marketplace 复活。采用共用配置事务后，对链接本地 Marketplace 以相同名称和来源重新登记，旧键仍能查回原结果，重试不会改动新实例。Codex 配置回归 433/433。上述 Codex 本地实现未替换产品交付版，Git 快照和插件卸载仍未具备同等合同。Hermes 正式发行与 OpenClaw 原生合同仍开放。三个草稿均留在本地。

**SE-01 整项开放。** 修复无有效目录代次时 HFS+ 目录表启动失败却继续结算缺失的生产逻辑。真实日志式、非日志式 HFS+ 故障注入后保留 Source，见证恢复后由正常扫描自动清理且只写一次墓碑。两个卷的默认原生代次均可观测外部移动和 unlink，各通过深层交错移动和权限隐藏恢复后真删。真实 FAT32 目录无可用代次的测试中，交错深层移动保留了原 Source 和修订，稳定扫描完成移动，真删自动清理。FAT32 样本及其它弱见证路径尚不构成完整外部变更证明。

相关 Sapilume 回归 493 通过、124 条件跳过。standing 49 通过、1 条件跳过，原生构建、格式和源码质量通过。真实系统服务、真实凭据、Windows x64 原生及远程 CI 未运行。

## 2026-11-28 Codex 原生重置接线、OpenClaw 重启恢复与 ext4 清理

受测代码 tree `28701b4a0d2afba48f1fac59b9c6a378ca06e47e`。本轮回执见 `evidence/il-02-native-reset-se-01-ext4-20261128.UV5uYRan/REPORT.md`。

**IL-02 原生实测覆盖继续扩大，发布边界开放。** 固定 OpenClaw 2026.11.8 本地构建修复卸载入口字段错误及强杀后阻塞重注册的租约。真实 CLI 在卸载配置提交且未回包时强杀，重启按原键查回 `APPLIED`，同名同路径重装保持独立实例。Codex 0.172.0 本地构建的插件卸载和 Git 快照回收均通过原实例条件、隔离后的继续执行以及最终结果发布后强杀重查。Sapilume 生产重置接入原实例和持久操作键，插件场景重启完成 17 项，同名替换场景原件结果可查且 Core 拒绝新实例。Git 隔离授权项经过同一 Core 重置流程查回原键且完成快照回收。生产本地 Marketplace 的授权范围保留。三个草稿均未发送。

**SE-01 ext4 子项通过，文件系统总范围开放。** 原生扫描用 ext4 的 inode 监听覆盖已枚举且描述符已关闭的目录。实际普通 UID 运行 SourceEvidence 全链路，外部移动、权限隐藏均保留原 Source，稳定扫描确认真正 unlink 后自动清理且只记一条墓碑。真实 Linux 关联合计 18 通过、8 条件跳过。没有完整变更见证的其它目录和 SMB 仍开放。

macOS 关联 202 通过、93 条件跳过，原生构建、Core 类型、格式和源码质量通过。Codex 配置 433/433，OpenClaw 关联 35/35。

## 2026-11-28 运行中 OpenClaw Gateway 重置与普通目录真删除

受测 Sapilume 代码 tree `b68affd128e953d8d9d8c5b8f942606667769862`。本轮实测见外部施工目录 `evidence/il-02-gateway-se-01-filesystems-20261128.1Vq3WfQE/REPORT.md`。

**IL-02 OpenClaw 运行中 Gateway 子项本地通过。** 同版本原生构建支持注册实例条件、提交前续跑和提交后按原键重查。固定版本捕获隔离的原生绑定路径和条件卸载的停用登记残留已修复。真实 Gateway 原生矩阵共 9 项。Sapilume 生产重置入口在提交前强杀及回包丢失两个场景中分别重启并完成 17 项。原操作待提交和已提交时分别进行同名换入，两个场景均保留仍活跃的新实例，按原键分别查得 `INSTANCE_MISMATCH` 和 `APPLIED`。正式发行包采用原生合同及其它既有外部范围仍开放。三个草稿留在本地。

**SE-01 ext4、XFS、Btrfs 普通目录通过，SMB 开放。** Linux UID 501 在三个真实文件系统均通过外部移位和权限隐藏保留原 Source、稳定扫描在实际 unlink 后自动清理并只记一条墓碑。真实 SMB 叶目录监听观察到了服务器端更改。实际 Samba 共享能把仍存在的服务端屏蔽文件和真删除文件都返回为 `STATUS_OBJECT_NAME_NOT_FOUND`。在权限隐藏与真删除混合的真实共享试验中，Core 保留了两个 Source 并记录缺口。此观测不足以同时完成 SMB 真删除自动清理和隐藏保护。

OpenClaw 关联 148 项通过，Sapilume macOS Core 回归 340 项通过。Linux 关联 18 项通过、8 项平台条件跳过。

## 2026-11-28 OpenClaw 固定包交付与 SMB 服务端证据

受测 Sapilume 代码 tree `17d660d8d19ffe86003bb00fc09bd1cda474491e`。原始回执见外部施工目录 `evidence/il-02-openclaw-package-se-01-server-20261128.n510FnDP/REPORT.md`。

**IL-02 OpenClaw 固定包已通过本地验收。** 同版本原生修复纳入官方 OpenClaw 2026.11.8 npm 底包的现有锁定补丁。macOS arm64 按锁抓取后离线安装，完整包校验和 47 项交付相关回归通过。实际安装产物的 Gateway 9/9，Sapilume 生产重置入口 4/4。提交前中断和丢回包后均按原操作键重启并完成 17 项。同名替换均保留新实例，仍能查回原实例结果。旧官方包登记没有实例标识，重置计划安全拒绝。实测在原路径通过当前原生 CLI 重新登记后，只读计划可绑定新标识，运行中 Gateway 的重置完成 17 项。Windows x64 原生、发布和其它 Agent 的外部交付边界仍开放。三个草稿留在本地。

**SE-01 SMB 仍开放。** 隔离 Samba 4.23.8/Btrfs 真共享中，Linux Audit 和 Btrfs 原生快照差量区分了服务端权限隐藏、真删除与改名。Samba VFS 审计记录了 SMB unlink，但漏掉服务器本地写入。普通账号不能读取内核审计或 Btrfs 差量。普通 SMB 成功枚举并读取前后快照。后快照把隐藏与真删除都返回为对象不存在，跨代文件 ID 也不稳定。此共享不支持读取 USN。生产 SMB 继续保留缺口中的 Source，普通 Linux 本地 ext4、XFS、Btrfs 的现有自动清理继续生效。

## 2026-11-28 SMB 共享 ACL 与 OpenClaw macOS 交付复验

受测代码 tree `57317295cfd574a34d6755e128f18553a1da21fd`。原始回执见外部施工目录 `evidence/se-01-smb-share-acl-il-02-macos-20261128.iI8qkVwz/REPORT.md`。

**SE-01 SMB 仍开放。** Samba/Btrfs 在线持有原句柄时，真删除将原 inode 的链接数降为 0，隐藏与改名保留原身份。短时断线后，变化过的对象均无法用 durable open 重新定位。服务端 Btrfs 原句柄在重挂同一卷后仍能区分隐藏、改名、幸存硬链接、真删除和同名换入。隔离证据共享按独立 ACL 限定读取，macOS 客户端在 smbd 重启后仍能读到两段记录，系统挂载也能读取最新一段。撤销后需要关闭已失权的 TreeConnect，实测 Samba 的 close-denied-share 生效。生产共享仍缺在原数据授权范围内绑定已观测对象身份并提供连续证据的原生入口。产品未接入试验报告，混合场景的真删除自动清理仍待验收。

**IL-02 OpenClaw macOS 固定包复验通过。** 原生注册与操作恢复的源码路径覆盖 OpenClaw 支持的 Windows 宿主。按同一 2026.11.8 交付包在 macOS arm64 重跑 4/4，回包丢失和提交前强杀均完成 17 项，两个同名替换场景均保留新实例。Core 构建、类型与关联 227 项通过，Windows x64 实跑暂停。三个草稿留在本地。


## 2026-11-28 受管 Samba/Btrfs 的 macOS 自动清理

**SE-01 的受管 Samba/Btrfs macOS 路径通过。** 服务端证据绑定原 SMB 账号及共享、Btrfs 子卷和原对象句柄。Core 在现有目录授权与扫描代次下验签，持久化原共享和相应对象的证据。真删除沿现有 Source 删除 owner 提交。权限隐藏仍形成缺口。改名和仍有硬链接的原件保持原 Source。

原生 macOS arm64 验收实际切断 SMB TCP 会话，由服务端普通写入者在离线期间隐藏目录、删除文件、删除原硬链接名称并替换同名文件。重连并重新打开 Core 的隔离数据库后，错误公钥产生零墓碑。正确配置下，一次扫描保留隐藏文件、幸存硬链接和同名替换，只清理真删除的原 Source 并生成一条墓碑。重复扫描零新增墓碑。其他 SMB 账号不可读取该共享，授权读取账号无权更改数据文件或证据回复。Core 关联 368 通过、2 条件跳过，原生目录扫描 6 通过、1 条件跳过，schema 0075 分类校验通过。其它 SMB 服务端和 Windows 本轮未验收，三个草稿留在本地。回执见外部施工目录 `evidence/se-01-samba-macos-cleanup-20261128.9GBragKG/REPORT.md`。


## 2026-11-28 Samba/Btrfs 变更合入本地主线及 OpenClaw 测试拆分

受测候选 `7b1407d1` 已快进合入本地 `main`。原工作树中独立的开发指南改动按原字节保留。将 OpenClaw 的公开配置观察与路径选择测试移入已有观察测试文件，保留原断言和 macOS OpenClaw 单元的测试分母。安装器测试文件为 1178 行，低于 1300 行上限。只调整 SMB C++ 文件的格式，未改变其运行逻辑。

macOS 实际 SMB TCP 断线及重挂复验通过，只清理真删除的原 Source 并写入一条墓碑。错误公钥、权限隐藏、同名替换和幸存硬链接均通过对照。全仓源码质量、类型、恢复 schema 分类、macOS 验收计划和 P2 lifecycle 门通过。Windows 未运行，三个草稿保留在本地。回执见外部施工目录 `evidence/se-01-main-openclaw-gates-20261128.CtxOSoTg/REPORT.md`。

## 2026-11-28 macOS 门禁修复与 APFS 原生递归代次

根单测和平台检查发现的迁移断言改从现役运行时迁移清单取当前版本。重置计划与 owner 类型搬到共用合同，解除重置编排和 native action 的类型导入回环。OpenClaw 生命周期 owner 共用一次原生平台判断，P1 与 P2 检查追踪现役条件卸载、文件拆分及退役族的精确清理边界。合成 HTTP 夹具走真实回环连接并保留 canonical Host。浏览器仍使用原生 URL。原时限和性能阈值保持。

SourceEvidence 在已开启目录统计的本地 APFS 上绑定原根句柄的 64 位递归代次，同卷子树无需逐路径变化计数或保留每目录 vnode 句柄。普通 UID 501 在真实 APFS 镜像下使用 256 个描述符限制扫描 2048 个并列子目录。外部跨目录改名、权限隐藏、真实 unlink 及重复扫描的 Source、修订和墓碑对照通过。关闭递归代次的对照让同一存活 inode 两次越过已扫描路径，产生错误缺失。生产扫描读取现有能力，目录统计的启用只发生在隔离测试目录。缺少可靠变化见证的普通 APFS 与无证据提供者的 SMB 仍缺完整切点。Linux 平台回调交还原生 addon，去掉了阻止现有 inotify 见证执行的 macOS-only 选择。

首次关联 Core 测试 278 通过、17 条件跳过，源码质量、workspace 类型、P1 静态与自测及 P2 平台静态检查通过。复验按候选精确绑定。证据目录 `evidence/macos-gate-apfs-20261128.yoTtz6tk`。

## 2026-11-29 原生重置计划与普通 APFS 对照

macOS 全局安装的重置在只读规划时要求为现存 Codex 插件、Codex Marketplace 和 OpenClaw 登记绑定原实例。旧计划未绑定实例而重启后出现登记时，执行器保留该登记。三个回归分别覆盖规划时无可用原生接口，以及旧操作进程中断后同名换入。原生实例和结果查询的既有路径继续使用原操作键。

普通 APFS 逐目录代次与已开启目录统计的递归代次共用同一个原生验收入口。在 UID 501、256 个描述符限制和 2048 个并列目录分母下，两种模式均验证外部移位和权限隐藏保留原件、真删除自动清理一次。目录同步不写 APFS 目录统计设置。

## 固定版本的 macOS 原生交付

macOS ARM64 的原生验收计划使用 Codex 0.172.0 和 Hermes 0.23.5 的 Sapilume 本地交付包。`pnpm delivery:macos-native-agent` 校验官方源码和单份原生差异，分别调用 Codex 的 npm 平台包构建器与 Hermes 的独立 PM 载荷构建器。安装入口按摘要验包，在隔离目录安装并验证原实例参数和原操作键查询命令。macOS ARM64 平台计划将两个安装包的摘要纳入同一执行计划。交付包的构建与安装命令见[macOS 原生 Agent 交付](macos-native-agent-delivery.md)。

IL-02 使用实际安装的优化版 Codex npm 包验证插件卸载和 Git Marketplace 快照回收。原生强杀、生产 Core 的完整重置、同名替换及 Git 回收四组通过。Hermes 安装包含六组重置和四组 PM 日志场景，均通过。同名替换保留新实例，丢回包后新进程按原键返回 `APPLIED`。PM 未提交和已提交的日志均可只读查询，规划保留配置和日志原字节及元数据。测试使用隔离凭据，文件型 Keychain 的原实例结算仍待验收。

SE-01 在真实 Linux tmpfs 上扩大同一个原生扫描见证。普通 UID 实测外部改名会使切点失效，权限隐藏保留原来源，真正 unlink 自动清理一次。macOS 在普通 UID 501 下复验 APFS 逐目录与递归代次，均保留权限隐藏并自动清理真删除。实测 ExFAT 逐目录计数缺失，递归计数未反映变更。ExFAT 和未提供权威删除证据的 SMB 仍开放。

Cline 3.0.76 官方编译体独立通过严格签名校验。HTTP 400 与 422 均使原生 CLI 发出 `agent_error.error={}`，官方 Hub 返回 `invalid_hook_payload`，同包成功请求的 hook 通过。官方编译体失败项保留。锁定构建、110 项构建契约和 124 项 Core 关联回归通过。原 17/17 归属上一个提交。精确候选与安装包摘要见外部施工目录 `evidence/native-retirement-delivery.iQP7kFBG/REPORT.md`。

## 本机 Core 运行排障

现役 macOS 安装保持 schema 31 / Connector V14。管理界面与 Core HTTP 探针均返回 200。现役 Codex 探针按可执行代际目录验证插件，实际 MCP 指向 `control/agent-assets` 下的稳定桥接。两个桥接文件的字节一致，路径比较拒绝已注册插件。用真实 Codex 0.172.0 安装包在隔离目录复验，加载 V17 Core 的默认受管校验后通过插件定义校验，下一步状态为 `CODEX_HOOK_TRUST_REQUIRED`。

修复两处影响运行与恢复的入口。Core 仅导入 SQLite 诊断的 wire 合同，独立子进程保持原入口，避免打包后的 Core 在普通命令启动时读取诊断子进程的 stdin 并污染退出码。原生 `repair` 在停止服务前检查现有操作及调用入口的刷新条件，接管后继续按同一合同重验。初次刷新和中断续跑均覆盖外部调用被拒后 Core 保持运行、安装状态保持原样。

本轮通过真实打包 Core 的 `doctor` 与迁移预览，合成 schema 31 数据经实际 44 条迁移到 75，并通过完整性与幂等复验。隔离快环通过 Workshop 真实 Context worker 与受控传输，以及 Codex 的 stdio MCP；隔离慢环通过反馈、候选、评价、启用和重启后的新任务复用。现役安装仍缺生产升级包信任与启动器转换，模型配置和数据用途授权均为零。现役安装、Codex profile 和凭据未改动。验收见 `evidence/live-core-runtime.mS8Yr1XE/REPORT.md`。

## V14 到 V17 的签名包迁移与回滚演练

真实签名包演练发现，隔离的候选进程原先直接执行迁移 SQL，跳过了运行时账本、外键策略与数据转换。候选进程现从已验签的清单核对同一套发行迁移，再调用现役 SQLite migration owner。使用受限的 Node SQLite 连接，不增加候选 native addon 权限。写入阶段验证外键模式与持久化设置，独立只读验收核对完整账本和目标数据绑定。

macOS ARM64 实际隔离安装包通过签名检查，合成安装从 31 执行 44 条迁移到 75。独立恢复同次升级生成的加密 SAPBK02 后仍为 31，用户记录与原绑定保留。模拟候选在启动意图后中断，原安装对恢复为 ACTIVE，应用闸门重开。按本机已安装启动器的原始字节在独立目录验证读取、原位替换及精确回退。现役启动器和当前产物仅接受已定义的 `DEVELOPMENT_LOCAL` 与 `TEST_SIGNED_ISOLATED`，正式来源转换仍需绑定正式信任合同。指定官方仓库的发布列表为空，且未启用不可变发布。正式切换和现役快慢环未执行。验收见 `evidence/macos-v14-v17-upgrade.B0qS8ZGU/REPORT.md`。

## 2026-11-29 本机 Core 的连接器唤醒

现役安装的启动间隔留下三条 `CORE_UNREACHABLE` 和两条 `CORE_LAUNCH_AGENT_START_FAILED`。在隔离环境分别复现三项失败。桥接唤醒调用会强制停止运行中的 Core，已发布描述符的同一进程就绪后仍不能完成等待，已经发送的业务请求丢回包后会再次触发唤醒。

macOS `activateExisting` 改用普通 `kickstart`，强制 `kickstart -k` 留在显式生命周期重启入口。连接器只根据业务请求前的发现失败触发一次唤醒，并在限时内核对 Core 健康响应与描述符身份。删除了必须等待下一运行时身份的条件和按业务错误码触发唤醒的分支。回归验证同一运行时就绪后可继续，业务 POST 丢回包时只收到一次请求且唤醒调用为零。

macOS ARM64 的七个连接器与共享桥接 582 项通过、44 项条件跳过。打包启动冒烟、22 项隔离浏览器终验、类型检查及 Core 平台归属检查通过。浏览器验收使用合成模型与隔离凭据。现役 schema 31 / Connector V14 的 Core 进程和安装状态摘要一致，健康、管理界面和静态资源返回 200。SQLite 快速检查和外键检查通过。验收见 `evidence/local-runtime-wake.XIl3YoCo/REPORT.md`。

## 2026-11-30 V14 启动器交接与包拒绝路径

现役 V14 启动器的原始字节在隔离安装写入目标启动意图后拒绝 V17 的 macOS `core/database-checkpoint` 执行模式。重启仍在加载目标前拒绝同一清单，无法开始回滚。

macOS 升级在原 `PACKAGE_UPGRADE` 隔离期内保存旧启动器字节和目标签名摘要，使用既有原位替换入口发布新启动器，并在同一生命周期提交中记录摘要及 `PREPARED`。回滚启动由新启动器接回原安装对，旧字节和摘要在清理候选与重新开放前恢复。复验覆盖发布新字节后丢失生命周期提交以及恢复旧字节后中断。升级协调器先认证包，再迁移 v2 状态或续接待处理操作。异常包验证要求原安装文件和已有待处理操作保持逐字一致。

使用当前 macOS ARM64 构建的隔离签名 SAPKG01 经 44 条迁移到 schema 75。同次 SAPBK02 独立恢复到 31，保留原安装绑定和合成 Codex 绑定。实际旧启动器、当前打包 Core 和新启动器经过受控目标数据库打开失败及原安装对恢复流程。旧 Core 入口使用隔离回执夹具。正式信任根、发布签名和现役切换仍待验收。证据见 `evidence/formal-upgrade.pLop4LPs/REPORT.md`。

## 2026-11-30 macOS 正式包升级预检

现有 `upgrade --plan --package FILE` 入口从固定的 macOS 系统路径读取外部信任策略。逐级固定目录描述符并校验所有权和访问控制，拒绝符号链接与用户可写路径。包签名、版本回退保护与安装兼容性复用原有校验，迁移信息取自签名清单。预检保持只读，正式包和隔离包分别校验信任模式。

本机缺少 Developer ID 分发签名身份、正式信任根及签名包。指定仓库无 Release、构建产物及签名工作流。正式包备份恢复、回滚、切换和现役快慢环仍待验收。记录见 `evidence/production-trust.xmSdFJGD/REPORT.md`。

## 2026-11-30 本机全新安装 V17

本机使用本地构建全新安装 V17，采用新安装身份和空数据库。原 V14 已停止并走完原生卸载，旧数据库未进入新安装。初次实测发现 macOS 启动器向 Core 传递空的受管安装布局，导致 Codex 探针使用可执行代际中的路径，拒绝原生 CLI 正常安装的稳定桥接。macOS 和 Windows 的稳定启动入口统一传递同一安装布局。回归覆盖 macOS 实际启动入口传入稳定控制目录和 Codex profile。用户模型与真实内容授权按新安装处理。
