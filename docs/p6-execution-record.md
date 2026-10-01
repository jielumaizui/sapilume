# P6 施工执行记录

状态：`P6_00_BASELINE_FROZEN / P6_01_NOT_STARTED`。本文件记录产品施工事实；跨仓当前状态以蓝图 `manifest.json` 为准。P5-09 的各证据轨保持原身份，本记录不继承其平台回执。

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
