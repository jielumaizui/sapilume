# 实际运行链路与跨 Agent 信息传递审核

日期：2026-10-15—16（America/Los_Angeles）。基线产品 `b450e4e433b67293c7edfb351629bf404de51e91`，蓝图 `e98e4236be804e871f5ad1e1d964ee9bbb63eece`。分支 `codex/runtime-chain-audit`。本次是有界维护审核；不新增功能、协议、数据库 schema、调度 owner 或通用验证平台。上一轮代码 `aab4aa97` 的完整本地 / Mac PASS 是历史基线，不代签本次修复。

## 结论与边界

“文件进入测试”“分支覆盖”“完整跨系统链路已验证”是三个不同事实。本轮核对入口、状态 owner、信息载荷、消费者及测试断言；不能据此声称所有运行组合均无缺陷。已确认的三个缺陷及两个测试缺口如下，先保存失败，再修改生产代码。当前修复和验收状态见文末。

跨 Agent 的实际拓扑是 **Agent A 原生事件 → Core SourceEvidence → Cognition → receiving Agent B 的授权与 Context → B 原生输入**，不是 Agent 间直接消息总线，不默认转发 A 的原始聊天，也不是外部 Agent 记忆全量同步。首版仅同机；跨设备不属于漏测的现役能力。

## 运行链路与覆盖差距

| 链路 | 当前 owner / 代表性测试 | 已覆盖的层次 | 本轮审核结论及缺口 |
| --- | --- | --- | --- |
| 启动、绑定、会话、重连 | `composition/root.ts`、`agent-connector-binding.ts`；`agent-connector-binding.integration.test.ts` | 身份、credential 故障、generation、重启、并发 session | 真实 profile 和长期运行仍是外部证据；普通测试不访问它们 |
| 六 Agent 采集 → durable inbox → Source/Evidence | `agent-connector-ingress.ts`、`source-connector-capture.ts`、`connector-inbox-drainer.ts` | preflight、角色、幂等、backpressure、删除屏障；六插件各自集成 | 旧双 provider 测试只证明隔离；新增同 session/turn/request 字符串的六 producer 内容来源检查 |
| 文件/目录/历史 → Source → 认知触发 | `source-ingestion.ts`、`source-directory-sync.ts`、history owner；`f2-directory-sync.spec.ts`、`f2-conversation-history.spec.ts` | 文件更新、导入、原文保真与范围、排队 | 本轮无生产修改；大量真实异构文件/第三方历史格式演进不能由合成样例证明 |
| 模型配置 → smoke → 激活 → exact remote grant | `model-profiles.ts`、`remote-model-adapter-factories.ts`；`f1-model-profile.spec.ts`、`cognition-command-lifecycle.test.ts` | 三协议、权限、发送前复核、失败状态 | 本轮只用注入的合成 transport，无真实模型费用或语义收益证据 |
| 显式命令 → 命令回执 / 形成认知 | `Cognition.submit`、`application-command-router.ts`；`f1-cognition-loop.spec.ts` | 同请求重放、原文引用、模型、Hive | **R3**：相同幂等键改变正文/目标/调用者时未完整核验，误回旧结果 |
| 自动采集窗口 → episode → interpretation/consolidation | Cognition automatic/consolidation owner；`global-cognition-episode-owner.test.ts` | 窗口、顺序、revision、重试和权限 | 现有测试覆盖 owner；真实使用中的长期价值和自动形成质量不由门禁确认 |
| A 的认知 → B 的 Context | Context worker、eligibility SQL、packager、frozen pack | 单 owner 权限/时效/final recheck；旧 root 双 provider preflight | **V1**：缺六来源到六接收端的同一次正向内容/身份矩阵。本轮补 36 个组合（30 个跨 Agent + 6 个同 Agent） |
| Context → 原生模型输入 → 用户看见 | 各 plugin/hook；`plugin-core.integration.test.ts`、`f1-cognition-loop.spec.ts` | handoff 与 render 分层；OpenCode 原生合成 provider 输入/CLI 输出 | **V2**：其余五 Agent 没有等价的完整原生可见输出对照；本轮不以 Core 矩阵代签，也不扩为六套原生试验 |
| 原生完成/失败 → Run/Source result | 各 native plugin、AgentRuntime、Run Inspector | 成功终态、撤权/删除、结果角色 | **R1/R2**：OpenClaw 错会话结束抢占、失败停止观察丢失 |
| 反馈/判断支持 → 受控呈现 → 复盘 | `agent-run-feedback.ts`、P5 delivery/render owners；P5 E2E | exact USER、HANDOFF/RENDER 区分、反例与预算 | 非用户已读/同意/真实采纳证据；本轮不改变 P5 合同 |
| Problem → Action → capability → 学习/自主运行 | P6 composition、Action/Evolution；P6 E2E / adverse gates | 执行边界、受控输入输出、independent holdout、预算 | 真实任务长期学习能力、14 日/100 个合资格任务仍未完成；非本轮新增能力 |
| 撤权/禁用/停止/删除 → 新行为与在途排空 | DataLifecycle/UserControl/AgentRuntime 独立 owner；binding/删除/Context 测试 | generation/tombstone、冻结包拒绝、按合同排空 | 本轮补 receiving Agent 与其他 Agent 的拒绝/继续对照；不把关闭接入误作删除 |
| UI projection/cache → DOM → 用户操作 | read models、domain commands、DisplayCache；browser E2E | 分页、缓存失效、操作回执、DOM、a11y | DOM 可见不等于真实用户读到；不修改 UI 或增加同步路径 |
| 导出/备份/在线恢复/关闭/重启 | core-stack lifecycle、DataLifecycle；上一轮关联与 native gates | drain、原子替换、失败清理、恢复、完整性 | 本轮复核接线，不改 lifecycle；旧 Mac 证据仍绑定旧代码候选 |
| 跨平台与部署 | shared bridge、platform adapters、native gates | Mac ARM64 历史实测；Windows 普通分支/部分 mock | Windows x64 原生按用户要求暂缓；macOS x64、本次新 SHA 的原生验证未运行；不伪报通过 |

以上是实际产品运行链路的分组分母，覆盖差距不等于每组都存在产品 bug。本轮不把未证实的外部环境风险扩成整改项。

## 覆盖缺口的处理建议与标准

- **V1（本轮已补）**：原 `root-agent-adapter-composition.test.ts` 只有双 provider 接入/权限隔离，没有六来源经过认知形成进入六接收端的正向内容断言，可能漏掉身份串线或只传空包。新增 [`runtime-cross-agent.integration.test.ts`](../../../apps/core/src/composition/runtime-cross-agent.integration.test.ts)，复用已有生产 owner；标准是六份原文身份正确、六个认知独立、36 对最终内容符合预期、无原文标记、跨身份 replay 拒绝、B 撤权不影响 C，全部已通过。
- **V2（证据缺口，未确认产品缺陷）**：`apps/core/src/platform/macos-native-{claude-code,codex,openclaw,hermes,cline}.integration.test.ts` 及各 connector 已有原生 surface/采集/Context/权限测试，但尚无与 OpenCode 等价的完整“模型实际收到 Context → 用户可见输出”双向对照。根因是测试终点不同，不能把 Core handoff 推断为 Agent 实际使用。建议下一轮在各现役原生测试内增补本地合成 provider 输入与该 Agent 原生可见输出的授权/撤权对照，保留 exact session/turn；无需新 wrapper 或业务状态。标准是主请求确含获准的认知、输出含预期合成结果，撤权后新行为不含私有认知；各平台/客户端独立计数。涉及原生平台授权，且本轮没有该段失效的复现，不扩大为六套原生施工。
- **真实收益/用户观察/长期自动运行/异构资料/Windows 原生**：表中逐项保留未验证边界。这些需要对应真实使用或平台证据，不通过增加 mock、修改阈值或复制其他平台 PASS 来消除。本轮没有将其误列为已确认 bug，也没有针对假设修改生产路径。

## 确认问题、根因与修复方案

### R1 — OpenClaw 错会话结束事件提前删除正确轮次（P2）

- 位置：[`apps/openclaw-connector/src/plugin.ts:512`](../../../apps/openclaw-connector/src/plugin.ts#L512) 的 `agent_end` handler。
- 触发/影响：已登记 session A/run X，先收到 session B/run X 的结束回调，再收到 A 的真实结束。错误正文没有入库，但 A 的正确结果也永久丢失；后续认知/反馈缺失源事实。
- 根因：`turns.delete(nativeTurnId)` 先于 session identity 校验。Core 无法补回插件已经丢弃的关联。
- 证据：新增 `preserves the exact pending turn after a terminal callback from another session` 在未修改生产代码时失败：assistant events 期望 1，实际 0。日志 `openclaw-red.log`。
- 如何修复：先验证完整 session/run 归属，再消耗该轮次；无匹配事件只记现有 content-free gap，不删除其他轮次。保持原有容量限制与串行队列，不添加另一份状态。
- 如何验证/标准：错误回调不读取正文、不上报错误结果；随后正确回调恰好采集一次、身份与正文一致；重复终态不重复采集；其他 session 能继续运行。

### R2 — OpenClaw 不成功的原生结束没有传递停止观察（P2）

- 位置：[`apps/openclaw-connector/src/plugin.ts:336`](../../../apps/openclaw-connector/src/plugin.ts#L336) 的 `finishRun`，及同一 `agent_end` handler（原方法名 `captureAssistant` 已删除）。
- 触发/影响：`event.success !== true` 直接返回并丢弃本地轮次；Core 只记录 START，缺失已观察到的停止事实。不能把失败运行误记为成功 TERMINAL，也不应吞掉失败观察。
- 根因：终态观察与“允许采集成功 assistant 正文”混在同一个条件内。
- 证据：新增 `reports an unsuccessful native run as UNKNOWN without reading or capturing assistant content` 旧代码失败：最后边界是 START，期望 UNKNOWN。日志 `openclaw-red.log`。
- 如何修复：使用已有 `UNKNOWN` run boundary 表达无法确认成功终态；成功仍使用 TERMINAL。仅成功且通过采集 preflight 才读 assistant 正文。保持原有协议及 Core UNKNOWN 语义（停止观察不等于成功完成），不新造 FAILED 状态。
- 如何验证/标准：失败 payload getter 从未执行；无 assistant event；Core 记录同一身份的停止观察；成功、失败重复回调都保持有界且幂等。

### R3 — 认知命令幂等重放没有完整绑定原命令（P2）

- 位置：[`apps/core/src/modules/cognition/cognition.ts:272`](../../../apps/core/src/modules/cognition/cognition.ts#L272)；消费者为 `application-command-router.ts` 的 Browser/MCP 提交。
- 触发/影响：同 channel/key 再提交不同正文、操作、目标或调用者，返回旧 operationId 与结果，用户的新意图未执行却被误认为同一命令。跨调用者的内部入口可拿到他人的回执；当前原生显式 MCP consumer 是 Codex，不能夸大成六 Agent 都暴露独立 MCP 写入口。
- 根因：existing 分支只检查 useForEvolution/modelPurpose，没有使用现有 immutable operation inputDigest，也没有比较 caller Agent。问题发生在 Cognition canonical owner，不在 UI 或 connector。
- 证据：真实 Core 新增 `rejects changed command content and caller identity instead of acknowledging another command` 在旧代码失败，改变 commandText 没有抛错。`cross-agent-baseline-r2.log`；其中第二项为测试合成 transport 字段错误，不是产品网络失败。
- 如何修复：沿现有 channel/key 定义，重放前验证 Agent 身份及原始输入摘要；复用已有 inputDigest，不增加表/字段/第二 owner。不为调用者换 key 或 wrapper 绕过冲突。直接 CORRECT/FORGET 的 expected head 仍以首次 canonical snapshot 为准；重试不得重新绑定新 head。保留 correction 正文擦除后的可重试性。
- 如何验证/标准：原样重试返回原 operationId；改变正文/操作/目标/调用者稳定拒绝且无新副作用；已完成、重启、direct head 漂移和正文擦除后合法重试不回归；Browser/MCP 原有错误映射可见。

## 修复顺序与验证计划

1. 保存 RED 与测试夹具失败（分开解释），冻结以上 R1–R3/V1–V2；不边发现边改其他领域。
2. 文档落地后仅修改 OpenClaw 终态入口和 Cognition 命令重放 owner。补对应回归、真实 Core 跨 Agent 矩阵；不修改权限阈值、模型预算、Context 上限或质量门。
3. 复审信息身份、拒绝分支、幂等、旧路径删除、复杂度与跨平台 API。测试前构建；运行相关 connector/Core/命令/Context/Run/前端错误与呈现测试及构建/类型/源码质量。
4. 运行影响范围的性能测试，验证新增重放检查不引入模型调用或额外 IO；依旧走本地 hash 和一次已有 operation 读取。确认功能、体验、性能无已知回归后本地提交。
5. 本轮用户要求是关联链路验证，不扩大为全量完整门或需新精确授权的 Keychain/launchd 原生测试。Windows 原生仍暂缓，不 push，不触碰真实 profile。无法由本轮验证的 V2 和真实收益保留为证据缺口。

## 执行与复审记录

### 变更与复审

R1、R2、R3 已按方案实现，V1 已补回归；V2 保留为原生完整链路证据缺口。本轮只改 **2 个生产文件**，增加/扩展 **5 个测试文件**；没有模型、数据库、协议、前端产品代码、安装器或权限语义变更。

- 身份与内容复审：六个适配端刻意使用同一 installation/session/turn/request 字符串，仍形成六个独立 Source、Cognition、receiving Run；接收端只能重放自己的 exposure。最终 Context 含形成后的认知，不含测试原始聊天标记。接收端 B 的单项 DENY 和整个 Context grant 撤回不影响 C 的合法使用。
- 幂等复审：摘要算法与旧 operation 入库算法完全相同；同 channel/key 仅增加重放核验，没有修改 key 命名空间。合法重复/重启/直接命令 head 移动/更正正文擦除后保持原回执；不同正文、kind、target、caller 被拒绝。HTTP 三模型协议 × 两结构格式均验证冲突返回 400 / `COGNITION_COMMAND_INVALID`，不会启动第二次模型请求。
- 生命周期复审：成功结束仍记录 TERMINAL；失败只传 UNKNOWN，不读消息，不假报成功或 ENDED。对重复回调保持幂等；错误会话无法消耗正确轮次。更改不引入重试递归、新队列或第二 owner。
- 性能与平台复审：新校验复用原来已有的一次 operation 查询，仅增加有界输入 hash；没有新增模型/远程/文件 IO。OpenClaw 失败结束多一次必要的既有边界请求，未启用轮询。生产差异使用原有跨平台 JS/HTTP API，无 macOS 专属分支；这不是 Windows 原生证明。

### 旧路径删除清单

| 被替代路径 | 当前消费者 / 删除证据 |
| --- | --- |
| `captureAssistant` 中终态与正文采集耦合 | 唯一 handler 改用 `finishRun`；生产文件 `captureAssistant` 引用数 0 |
| 校验 session 之前删除 pending turn | 仅通过 exact session 校验后删除；错会话 RED→GREEN 回归锁定 |
| `event.success !== true` 吞掉原生停止观察 | 统一映射 TERMINAL/UNKNOWN；失败正文 getter 访问数 0 |
| 重放只比较 improvement choice / modelPurpose | 由已有 operation digest + caller 完整校验替代；重复散落的 digest 构造块删除 |
| 测试开发临时 transport/Context 诊断 | 新测试无临时日志/spy；使用编译后的 production Core 和真实 Context worker，未 stub Context 结果 |

### 验证结果

平台 macOS ARM64；锁定 Node 24.19.0 / pnpm 10.30.3。测试前 `build`，浏览器前 `build:stable-runtime`。均使用隔离临时资料、显式测试 Agent probes 和合成 transport，没有访问真实 profile 或远程模型。

最终命令、退出结果、代码文件 hash 与原始日志索引见 [verification.json](verification.json)，浏览器原始回执见 [browser-execution.json](browser-execution.json)；日志以 `.gz` 原样归档。下列是本次关联分母，不是完整根门或原生九格。

| 验证 | 结果 |
| --- | --- |
| 完整构建、稳定 runtime、类型检查 | PASS |
| 源码质量 / 格式 / lint | PASS；质量脚本 12 PASS / 1 既有条件 SKIP |
| 架构静态不变量（直接 checker） | PASS；未冒充完整 adverse 聚合门 |
| Core：采集/绑定/Context/认知/Run/HTTP/重启/生命周期 | 543 PASS / 20 既有平台 SKIP，64 文件 |
| 六 connector + shared bridge | 305 PASS / 51 既有条件 SKIP，37 文件 |
| Run 界面、认知操作/回执恢复/错误呈现 | 48 PASS，5 文件 |
| Context + Run 性能 | 8 PASS，2 文件；原样阈值 |
| 两条浏览器链路（系统 Chrome 155.0.8059.84） | 2 PASS；原始回执 candidateUnchanged=true、unhandledErrors=0 |

六到六矩阵在采集后使用现役 REMEMBER 领域命令触发形成，使用真实 Core/SQLite/Context worker 与合成模型；不代签自动形成的长期效果或六端原生 SDK。它是新 Core 集成用例的一部分，覆盖 **36 个来源/接收端组合（30 跨 Agent + 6 同 Agent）**；不把 36 当成额外 36 个 Vitest tests。性能分母保留 Context 5,000 认知、8 并发、3 次 warmup/30 samples，Run 1,000 条/3,000 exposures/60,000 revision refs 与删除量子规模；本次 Context P95=23.859ms，Run list/detail/start/end P95=1.394/0.848/0.272/0.089ms。验收上限保持 Context P95≤350ms、P99≤1000ms、max≤1500ms、event-loop lag P99≤30ms、超时处置≤1750ms；Run list/detail P95≤200ms、start/end≤50ms、响应≤128KiB、每删除量子≤20ms。未修改上限或超时，也不据单次测量宣称普遍性能提高。

### 原始失败与修正记录

- 产品 RED 保留：`openclaw-red.log` 同时复现 R1/R2；`cross-agent-baseline-r2.log` 第一项复现 R3。不将其改写为成功。
- 新测试夹具开发中的失败另列：probe 严格 DTO、合成 transport span 字段/允许认知类型、手动排空漏 lexical rebuild、源码 root 无法定位编译 worker。均通过遵守已有 schema、实际调度 owner 与生产编译入口修正，没有改生产规则让样例通过。两个测试类型错误由正确 branded AgentTypeId 和显式数组类型修正。相应开发日志原样保留，不算产品修复或网络故障。
- 最终 Core / connector / UI / 性能未失败；本次已有跳过全部保留，未缩分母、增加 retries 或放宽断言。
- 浏览器首轮在启动前缺少 Playwright 1248 缓存，原命令报 2 failed；归类为工具链前置 BLOCKED，不是产品断言 RED。上一轮 `/tmp` 缓存已不存在。官方安装命令直连 Google storage TLS 被重置；仅读取系统已配置的代理并为该下载子进程传入 `HTTPS_PROXY`，不修改系统代理或证书校验。该下载仍失败，curl 一次定向检查确认 CDN 重定向至 Google storage 后 TLS 重置，停止重复下载。改用项目已预检通过的系统 Chrome 155.0.8059.84 运行相同测试，临时配置只显式选择 channel 和隔离报告路径，不改产品源码、测试正文、断言、重试或超时；它不代签默认 Chromium 1248 门。
- 系统 Chrome 首轮的测试回执 reporter 提示构建输入已变化：原因是归档文档修改也进入仓库 build input digest。重新冻结工作树并经原 build/stable-runtime owner 构建后复验，不修改 checker 或手工写入 PASS。

### 尚不能据此确认的链路

1. 除 OpenCode 历史本地合成原生输入/可见输出用例外，其余五 Agent 的等价完整原生输出链路（V2）尚未补齐；本次六端 Core 矩阵只到 receiving adapter port。
2. 真实模型是否按认知改变行为、真实用户是否看到并采纳、自动学习长期收益，不能由 synthetic transport / handoff / DOM 可见断言证明。
3. 本次代码的 Mac 原生九格、完整 17-stage 根门及 Windows x64 原生未运行；Windows 继续用户暂缓。历史 `aab4aa97` 结果仅作基线，不拼接为当前 PASS。

最终关联测试 **906 PASS / 71 条件 SKIP / 0 产品断言 FAIL**（含性能与系统 Chrome 两项；质量脚本单列）。默认 Chromium 1248 路径仍属环境前置 BLOCKED，没有宣称该默认门 PASS。修复后复审没有发现本次范围内尚未解决的确定产品缺陷。

本地提交仅封存本次范围内修复与关联证据；无 push、main 合并、生产安装或 cutover。新产品提交身份由后续蓝图 manifest 候选记录绑定，原主 checkout 的暂停差异保留。
