# 运行链路续审与验证补齐

基线产品 f1ad30cdee9b9ee8b28270ddb9b2fcd272f60069，蓝图 5b49d1a357f623c00cdf7a1ee99060567743dd47。承接[上一轮审计](../20261015-runtime-chain/README.md)。用户授权必要操作及本地提交；完整根门、Mac/Windows 平台执行暂缓，不 push。

## 问题、影响与处理方案

| 编号 | 根因与代码位置 | 影响及证据 | 修复与验证标准 |
| --- | --- | --- | --- |
| V2 | `apps/core/src/platform/{macos,windows}-native-*.integration.test.ts` 多数测试模型地址为 localhost:9，并在 handoff 后杀掉客户端 | 只能证明 Core 接收 handoff，无法发现原生客户端没有把 Context 送给模型、没有显示回复的错误；Windows OpenCode 也须检查同类缺口 | 在现役测试中接本地合成 provider，捕获真实模型请求；校验完整 decision block，响应使用每请求唯一标记，校验原生可见输出。撤权后新会话不得收到 block，输出须为基线。保留原生安装、会话与平台入口；不使用新生产 wrapper。测试服务器三协议和断言的负例在普通关联测试运行；平台用例执行按用户要求暂缓。 |
| B1 | Playwright 1248 缓存缺失，旧下载 Google storage TLS 失败 | 上一轮只能运行系统 Chrome。2026-10-16 同官方 URL 经既有代理 HEAD 200，官方安装已成功 | 使用原默认 Chromium 跑关联浏览器用例，不改 channel、断言、阈值或重试；保存版本和回执 |
| E1 | 只有合成 transport，没有实际远程模型行为对照 | 不能从 handoff 推断真实模型采用认知 | 用环境中已配置 SiliconFlow 目的地及对应凭证，隔离合成资料，通过真实 Core 形成认知并跨 Agent 获取 Context。固定同模型，比较无 Context、有 Context、撤权后三组；上限 10 次请求、每次输出最多 2048 token，不重试已发送未知请求。仅记录合成输入输出/usage，不记录密钥。不据小样本宣称普遍收益。 |
| E2 | 真实使用验收需要至少 14 自然日、100 独立任务，已学能力在 5 新任务跨 3 日复用 | 当前会话无法产生经过的自然时间或替用户反馈 | 核对已有记录与采集入口，列明资格、失败/排除、人工介入及时间分母。既不改时钟也不创建伪任务；记录真实缺口，不把统计设计当完成证明 |

先完成以上范围内代码、复审和关联验证，再做可回退本地提交。生产行为仅在获得准确复现时修复；不扩大到新的能力领域或改写历史平台结果。

## R4 — 成功模型响应被空 fingerprint 元数据误拒绝

- **位置**：`apps/core/src/adapters/remote-model/llm-json-client.ts` 的 `ChatEnvelopeSchema.system_fingerprint` 与同一 owner 的 fingerprint 提取。
- **证据**：真实 SiliconFlow `Qwen/Qwen3-30B-A3B-Instruct-2507` 响应 HTTP 200，`finish_reason=stop`，content 为合法 JSON，`system_fingerprint=""`；当前 parser 的 `.min(1)` 拒绝整条 envelope。Core 的真实 smoke 报 `MODEL_OUTPUT_INVALID`。原响应为纯合成 JSON，归档后保留。
- **影响**：所有经过统一 Chat client 的 Cognition、Context EvidenceAnswer、Evolution LLM consumer 均可能受到影响；profile smoke 已能阻止错误激活，但用户无法使用该成功返回内容的服务。
- **根因**：把可选 provider 元数据的非空约束当成有效回答的必要条件。必需的模型身份在独立 `model` 字段校验，fingerprint 不应承担第二身份校验。
- **方案**：只在该 owner 接受空 fingerprint 并映射为 null；非空保留原值。保留 512 字符上限/字段类型、必需 model、业务 JSON schema、拒绝/截断/工具输出检查及实际 usage 结算。无 provider 特判、fallback 或 wrapper。
- **验证标准**：空/缺失/null fingerprint 成功，非空原样；超长/错误类型失败；空 fingerprint 不得让错误 model、refusal、length 或 tool call 通过。先保留旧代码 RED，再做适配器/HTTP完整调用/跨 Agent 和实际远程对照。

Qwen3.8 的另一条失败独立保存：完整 smoke 的 json_schema/json_object 都在 60 秒预算超时。流式诊断约 8.4 秒首字节，60 秒时只有 reasoning（874 tokens，provider usage），无最终 JSON；不是网络连通失败，不据此修改协议或提高产品超时上限。后续非推理模型实验为显式独立配置，不是生产 fallback。

## 自进化链路续审

用户随后将自进化加入同一范围。按 P6 设计 §§5–9、15、19 审核现役 Evolution/Action/Source/UC 的连接；不新增学习领域、第二调度器、评估器或证据系统。R4 是本轮唯一确认的新增生产缺陷，也影响自进化的统一远程模型入口；以下环节目前未确认新的生产 bug，仍须以关联测试结果为准。

| 链路与权威位置（均相对产品根） | 审核重点、证据与验证标准 |
| --- | --- |
| `modules/evolution/capability-gap-discovery.ts`、`adapters/sqlite/evolution-repository-capability-work.ts`（下同为 `apps/core/src/`） | CG/Action durable revision 驱动扫描；同问题、Source/native session 重叠折叠为独立组。至少三组、两次同类明确不足才构建。GENERAL 不混入 CHANGE_EXPLANATION 分母，缺观察/权限/现有方法适用先分别处理。每页游标最多 25 条，事务失败不得吃掉游标。对应 `capability-gap-discovery.test.ts`。 |
| `modules/evolution/evolution-discovery.ts:scanFeedback`、`evolution-comparison.ts:prepareScan`、`adapters/sqlite/evolution-repository.ts:resetScanForGrant` | 已排除“授权变化而事实游标不变，诊断永远不刷新”的疑点：原有 grant digest 变化会重置 SE/CG/Action 游标。新增关联回归验证精确单 Source 授权→完整授权→撤回完整授权→全部撤回；不得制造新任务、新模型调用或增加独立 episode，重复扫描无写入。无需增加第二 invalidation 路径。 |
| `modules/evolution/capability-learning.ts`、`capability-candidate-producer.ts`、`composition/capability-build-model-resolver.ts` | USER goal、exact Source refs、模型快照、用途、来源权限、输入 cut 在接受时冻结；异步读凭证后与真实 beforeSend 再检查。生成内容只有训练输入，不能访问留出答案；远程发送由原物理 attempt owner 预留和结算。对应 learning/lifecycle、source-scope、模型 route 测试。 |
| `modules/evolution/capability-evaluation.ts`、`capability-evaluation-work.ts`、`capability-trial-execution.ts` | 生成前冻结 A/B/C/ABLATION、预算、重复数、确认集；同一 Action executor 执行。确定性与模型副作用使用原固定重复策略；未知 usage/不可用 trial 保留分母并收敛为 INCONCLUSIVE，不能当成功。构建最多三个候选，纯计算最多一次重试，已发送未知请求不重发。对应 protocol/work/lifecycle/gap-learning 测试。 |
| `modules/evolution/learning-method-evaluation.ts`、`learning-method-execution.ts`、`evolution-learning-method.ts` | 学习方法固定六个训练 leaf、六个独立新缺口×两臂×两次=24 比较；外层等待时释放 lane，子任务不能扩大预算；候选不读取前次实验资产。窗口或预算不足明确 EVIDENCE_UNAVAILABLE。对应 `learning-method-comparison.test.ts`、generation/protocol/work；完整比较的 mock scorer 只证明工程编排，不证明 L3 收益。 |
| `modules/evolution/evolution-capability.ts`、`evolution-learning-method.ts`、`adapters/sqlite/evolution-repository-policy-state.ts` | qualification、依赖、exact permission、UC 选择与 EV slot CAS 一起事务提交；并发激活只有一个成功。学习暂停保留已验证使用。过期、模型/schema/runtime/Source 变化使资格失效；回退仅允许仍合格 previous，否则原基线。对应 activation、Action TASK、learning method 比较/回退测试。 |
| `modules/action/action-task-methods.ts`、`modules/source-evidence/source-capability-output.ts`、`modules/context/worker/context-capability-eligibility.ts` | 新任务使用确切 active revision；生成结果只在 Source 保存正文并带 lineage，输出成功不等于用户满意。Context 撤回/删除祖先后不再提供结果。真实重启不重复已提交步骤，撤权与删除/恢复分别处理。对应 Action task/invoke/lifecycle/portable 和 engineering-chain 测试。 |
| `tests/e2e/p6-capability-learning.spec.ts` | 浏览器从 Workshop 学习→预览及证据→Improvements 资格与激活→新任务使用→用户可见结果；刷新不得重发。结果视图只渲染受控字段。真实 QuickJS/HTTP/SQLite + 合成模型和明确标注的 qualification fixture，不伪称真实能力收益。 |

复审另外核对了旧路径和性能：本轮无新增生产 owner、表、migration、网络请求或调度循环；R4 是原解析器常数时间的约束修正。原生可见输出服务器只用于测试，保留请求/字节上限，清理全部连接。P6 1000 问题/任务负载与浏览器视图性能沿用原阈值验收，不上调阈值。

同样审核了原有行为自适应链：`evolution-discovery.ts`/`evolution-work.ts` 由反馈事实冻结比较及 shadow；`evolution-route-lifecycle.ts` 对模型路由、认知依赖和资格复核后才激活；`evolution-decision-support.ts`/`evolution-policy-rollback.ts` 对有害反馈回退仍合格 previous 或基线。对应 composition 的 Context remote、model route remote、retry、guidance、nudge，以及 UC autonomy、HTTP routes、DL grant 共 11 文件 45 条测试全部通过。这里的 remote wire 测试使用本地隔离合成服务，实际付费模型实验单列。

## 实际结果与证据

详见 [机器可读结果和文件摘要](verification.json)。当前改动发生在 `codex/runtime-chain-audit` worktree，主 checkout 的暂停修改未改动。回执基于父提交及完整代码输入摘要绑定；最终产品提交由蓝图 manifest 的新 repair candidate 绑定。最后只有报告/日志/执行记录归档变化，不把旧候选原生 PASS 转给本轮。

| 验证 | 本轮结果 | 证据与边界 |
| --- | --- | --- |
| 构建、稳定运行时、全 workspace 类型、格式/lint/source quality、静态架构 | PASS | `build-final`、`stable-runtime-final`、`typecheck-final`、`quality-final`、`static-final-r2` 日志；静态检查不是完整根门 |
| Core 模型适配器、命令生命周期、跨 Agent、原生 provider fixture、导出关闭/恢复 | 22 文件，265 PASS / 1 SKIP | `core-final.log.gz`；skip 为另行显式执行的付费实验。包含六来源×六接收端 36 组合、真实 Core/SQLite/Context child worker；不是六原生客户端执行 |
| 六 Connector + shared bridge | 305 PASS / 51 条件 SKIP | `connectors-final.log.gz`；条件平台/native 分母未代签 |
| 自进化/Action/运行环境/相关 SQLite、自主设置 | 55 文件，311 PASS / 1 SKIP | `self-evolution-related.log.gz`；唯一 skip 为 Windows working-set 测试。含本轮新增的授权变化扫描回归；完整 L3 编排带 mock scorer，不证明真实收益 |
| 自进化与权限/路由/反馈的跨模块边界 | 11 文件，45 PASS | `evolution-boundaries.log.gz` |
| 原两条 F1 关联浏览器链 | 默认 Chromium 2 PASS | `browser-parser-final.json` 与日志；原默认下载前置已解除，无 channel 替换 |
| 自进化浏览器链 | 默认 Chromium 3 PASS | `evolution-browser.json` 与日志；训练预览、激活后新任务、产品提案/实际验证引用 |
| P6 Core 负载 | 1 PASS | 1000 problems/episodes/TASK，3 warmup + 30 samples；create/accept/read/cancel p95=9.27/10.94/0.254/0.220 ms，原阈值=300/300/200/500 ms |
| P6 浏览器负载 | 1 PASS | 1000 条，列表/详情 p95=858.92/51.57 ms，最大响应 12288 bytes；布局、键盘、a11y、Chrome 200%/400% 缩放通过；原阈值未变 |
| 实际远程、合成内容跨 Agent 行为对照 | 1 PASS | DeepSeek-V3.2，5 个 HTTP 200，5123 已知 tokens；无 Context `UNKNOWN`→有 Context `BETA`→撤权 `UNKNOWN`。2 个普通用例因 `-t` 过滤未在该付费调用中重复运行，不是未验证普通用例 |
| 完整根门 / Mac 九格 / Windows 八格与实机 | NOT_RUN_USER_DEFERRED | 用户本轮明确允许暂缓；十二份原生用例已升级并通过类型检查，未宣称原生执行通过 |

上述数字按不同测试命令分别报告，存在交叉覆盖，不能相加冒充完整门禁分母。性能结果证明原负载阈值满足，不据单次测量推断相对历史的速度提升。

实际远程成功实验使用通过真实 smoke 激活的隔离 profile，合成信息经 Agent A 的 Connector port 采集并形成 Cognition，Agent B 获取 Core Context 后交给同一模型作回答对照。最后三次回答由实验驱动器发送，**不是原生 Agent 自主调用或用户实际观看记录**。它补足一条真实模型采用/撤权的工程对照，不能证明普遍收益或正式 L1/L2/L3。服务配置遵循[官方 JSON Mode 说明](https://docs.siliconflow.cn/docs/userguide/guides/json-mode)，没有自动换模型或新增生产 fallback。

## 保留失败与复审

- R4 回归在旧实现得到 2 FAIL / 29 PASS（空字段和对应拒绝类型断言），修复后 31/31 PASS。真实 HTTP 200 合法 JSON 原响应保存于 `evidence/real-chat-envelope.json`；修复只移除 optional metadata 的非空要求，拒绝/工具调用/截断/模型漂移/schema 边界均继续通过负例验证。
- Qwen3.8 两种显式 structured-output 配置在 60 秒内没有最终 JSON；单独流式诊断已经联网且仅收到 reasoning，最终 usage 未知。Qwen3 Instruct 修复 envelope 后仍因 `relation-reference-out-of-window` 被业务校验拒绝；未扩大允许引用范围，也没有给这个模型配置记 PASS。所有失败实验和有限诊断留在 evidence；不把它们拼接成 DeepSeek 的成功结果。
- 首次浏览器启动缺少 `build:stable-runtime`（普通 build 会移除其产物），补跑原稳定运行时 owner 后原用例通过；保留首次失败，不增设 fallback。一次静态检查调用写错脚本名，没有运行检查；随后使用现役 `check-p1-global-invariants.mjs` 通过，两个日志均保留。
- 复审确认仅一份生产文件改变；其余是现役测试、共享测试 fixture 与证据。未修改 schema、权限、Agent 业务 adapter、用户界面、调度预算、原质量/性能阈值。未发现需要再增加生产分支的自进化根因。

## 删除与收敛清单

| 被替代路径 | 当前真实 consumer 与归零证据 |
| --- | --- |
| 原生模型目的地指向不可用 localhost:9、仅等 handoff 后结束 | 十二个现役平台文件均调用 `startNativeContextProvider` 和 `assertNativeContextOutput`。模型目的地改为 fixture URL；保留的 port 9 **仅是拒绝公网的代理**，本地 NO_PROXY 不变。每份均作授权/撤权两个新调用。单次等待上限未扩大；suite 总时限对应两个调用。 |
| Mac OpenCode 内嵌重复合成 provider | 删除旧实现，十二份文件使用同一 test-support owner；该 owner 11 条三协议/流式/非流式/负例测试通过。不存在两个可变模型响应状态来源。 |
| 空 fingerprint 的旧 `.min(1)` / `?? null` 分支 | 在原 `llm-json-client.ts` 修改并删除旧表达式，不加 provider 特判或第二 parser。 |
| 临时远程 worker 诊断测试 | `apps/core/src/test-support/remote-probe.test.ts` 已删除；诊断脚本仅在 `/tmp`，不进入产品。无迁移、双写、重试 wrapper 或新通用 work owner。 |

## 复跑方法与剩余真实证据

以下 `pnpm` 均指[开发指南](../../development.md)的 Node 24.19.0 / pnpm 10.30.3 锁定运行器转发；先 `build`，浏览器再 `build:stable-runtime`。对应完整参数还保存在 `verification.json`。

- Core：`pnpm --filter @sapilume/core exec vitest run src/adapters/remote-model src/adapters/cognition-model src/composition/evolution-model-route.integration.test.ts src/adapters/loopback-http/cognition-command-lifecycle.test.ts src/composition/runtime-cross-agent.integration.test.ts src/test-support/native-context-provider.test.ts src/composition/core-stack-lifecycle.test.ts src/composition/export-composer.test.ts src/adapters/sqlite/evolution-correction.integration.test.ts`。
- 自进化：`pnpm --filter @sapilume/core exec vitest run src/modules/evolution src/modules/action src/adapters/capability-runtime src/adapters/sqlite/capability src/adapters/sqlite/evolution src/application/autonomy-setup src/composition/p6`；后一个筛选仅匹配存在的文件，不表示有独立的 p6 composition 文件。
- 浏览器：`pnpm exec playwright test tests/e2e/p6-capability-learning.spec.ts`。
- 性能：`pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p6-capability.test.ts`，再 `pnpm exec playwright test --config playwright.performance.config.ts tests/performance/p6-capability.spec.ts`。
- 实际远程实验默认关闭，仅显式设置 `SAPILUME_REMOTE_CHAIN_TESTS=1`、`SAPILUME_REMOTE_CHAIN_ENDPOINT`、`SAPILUME_REMOTE_CHAIN_MODEL`、`SAPILUME_REMOTE_CHAIN_REPORT` 与既有对应凭证时运行 `runtime-cross-agent.integration.test.ts -t 'uses a real remote model'`。仅允许实验指定端点，每个实验最多 10 次请求/单次输出 2048 tokens；已发送未知费用不会自动重试。普通测试没有费用。

E2 本轮核对蓝图 `evidence_tracks.real_use` 与现役 P6 设计，未发现已归档的 14 自然日/100 合资格独立任务、5 新任务跨 3 日复用证明。Core 的 Problem episode、TASK、结果、明确 USER outcome、费用与版本引用是既有事实入口，不能另建一套可改写任务账本。正式统计应列任务身份/独立性、自然日、模型/方法版本、成功/失败/未知、排除原因及人工介入；同 Run 纠正、合成负载及 mock scorer 不充独立真实任务。

本轮未读取用户真实 profile/正文，不能据此断言用户实际没有历史任务。自然时间与用户反馈无法在单轮修复中补造：这是尚未取得的实证，不是通过放宽测试可以修好的代码问题。真实 L2/L3 收益同样没有被一次跨 Agent 合成政策对照取代。未 push、未合并主 checkout、未 cutover/release。
