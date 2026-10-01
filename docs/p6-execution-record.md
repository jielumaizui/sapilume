# P6 施工执行记录

> 当前执行投影：`P6_02A_IMPLEMENTED / P6_02B_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0054 / CONNECTOR_V15`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v9","currentSlice":"P6_02A_IMPLEMENTED","nextSlice":"P6_02B_NOT_STARTED","migrationRange":"0001-0054","connectorContract":"CONNECTOR_V15","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02A":"IMPLEMENTED","02B":"NOT_STARTED","03":"NOT_STARTED","04":"NOT_STARTED","05":"NOT_STARTED","06":"NOT_STARTED","07":"NOT_STARTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

状态：`P6_02A_IMPLEMENTED / P6_02B_NOT_STARTED`。本文件记录产品施工事实；跨仓当前状态以蓝图 `manifest.json` 为准。P5-09 的各证据轨保持原身份，本记录不继承其平台回执。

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
