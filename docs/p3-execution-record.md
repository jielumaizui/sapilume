# Sapilume P3 执行记录

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。
> 部分历史产品/蓝图 Git 对象在当前两个本地仓库不可用，具体身份及核验局限见[全仓文档审计](documentation-audit-20261013.md#历史-git-引用的可核验边界)；不据此替换原 SHA 或改写结果。

> 本文件只记录产品仓当前可复核事实、切片状态与验收证据。P3 的设计真值仍位于桌面蓝图仓；本文件不复制设计，不以计划项、文件存在或历史绿色替代当前实现与测试。
>
> 当前产品 standing：`P3_LOCAL_IMPLEMENTED / P3_07_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v6","currentSlice":"P3_LOCAL_IMPLEMENTED","nextSlice":"P3_07_NOT_STARTED","migrationRange":"0001-0036","connectorContract":"CONNECTOR_V15","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

## 1. 冻结基线（P3-00）

记录时间：2026-09-14。

| 对象 | 冻结事实 |
| --- | --- |
| 产品仓 | `/Users/zhuwei/sapilume`，`main`，`394ed279c192ae8a5e4381f2bf7069db30f60ca9`，工作树在 P3 开始前为 clean |
| 蓝图仓 | `/Users/zhuwei/Desktop/sapilume系统蓝图`，`main`，`9275d841be273b6ad396af5eb158b23b0f1c5977`；开始时已有用户未提交修改，P3 实施只读消费并保留这些字节 |
| P3 详细设计 | `02-P3详细设计/2026-08-30-Sapilume-P3任务认知闭环与真实Action准入详细设计-v1.md`，SHA-256 `ab0cd5b5a1bb742df200dab70ccded77706d864c309a248b6c95025630c38a67` |
| P3 实施计划 | `03-P3实施计划/2026-09-14-Sapilume-P3任务认知闭环与真实Action准入实施计划-v1.md`，SHA-256 `4f3b7c15c995bd3d500f1f58642d9b0d65a6a4baac9d875bd30e32d2620753de` |
| 活动 schema | `SAPILUME_GLOBAL_V1_0001_TO_0033` |
| Agent connector wire | `CONNECTOR_V14` |
| 锁定工具链 | Node.js `24.19.0` / pnpm `10.30.3` |
| P2 边界 | `P2_06I_WINDOWS_VALIDATION_IN_PROGRESS`；P3 不把本地实现误写为 P2 Windows x64、物理机、cutover 或 release 已闭合 |
| 启动只读门 | `pnpm check:p2-standing --blueprint-root /Users/zhuwei/Desktop/sapilume系统蓝图`：33 pass / 1 Windows-only skip，exit 0 |

蓝图仓开始时的用户工作树包含：P3 详细设计、`90-来源与完整性/SHA256SUMS`、来源清单、`AGENTS.md`、`CONTEXT.md`、`README.md`、`manifest.json` 的修改，以及未跟踪的 `03-P3实施计划/`。在产品切片闭合前不修改、不提交该仓。

## 2. 授权与硬停止

本轮已授权：产品源码与测试、必要的锁定依赖安装、隔离临时数据、普通本地测试、事实记录同步、完整切片的本地 Git 提交。

本轮未授权：读取或修改当前用户任何 Agent profile/hook/plugin/MCP，真实用户/远程内容，actual reset，Keychain/launchd real tests，Windows 物理机，push，当前用户环境 cutover，production signing 与 release。命中这些对象前必须报告精确对象并取得单独明确授权。

## 3. 切片状态

| 顺序 | 切片 | 状态 | 当前说明 |
| --- | --- | --- | --- |
| 1 | P3-00 冻结基线与执行账本 | IMPLEMENTED | 基线、授权、change ledger 与实际证据均在本记录；与 P3-01 同一完整本地提交收口 |
| 2 | P3-01 Run-first 认知闭环 | IMPLEMENTED | schema 0034、Connector v15、Run/Exposure 双事务、history/delete/restore 与最小真实 UI 已接入 production composition |
| 3 | P3-02 Codex MCP 显式刷新 | IMPLEMENTED | 仅 Codex 的既有 MCP server 暴露显式工具；同一 Run 最多两次 refresh，失败计数且不自动注入 |
| 4 | P3-03 用户反馈与便携保存 | IMPLEMENTED | exact grant、Source 正文、精确 Run link 在一个事务完成；portable/SAPBK02 语义已验证 |
| 5 | P3-04 协调控制与确定性建议 | IMPLEMENTED | AR 持久 end command/dismissal；纯规则只显示当前最高优先级建议；stop 保持独立真实结果 |
| 6 | P3-05 任务阅读体验与缓存 | IMPLEMENTED | 既有 archive/Inspector/transport/cache 完成有界阅读、精确历史依据、诚实状态、交互保持和真实浏览器可访问性 |
| 7 | P3-06 完整本地验收与交付 | IMPLEMENTED | 独立 Run 性能叶与 C01—C10 完整分母共同闭合；P3-07 仍是独立平台验证 |

## 4. P3-01 初始 change ledger

### 4.1 完整分母

- 需求：A01、A02、A03、A04、A05、A09、A10、A11、A15、A16、A19、A20。
- Canonical owner：Agent Runtime（Run、Exposure、history、fact link）、Context（Pack 与内容）、Data Lifecycle（delete/restore tombstone 与 participant）、User Control（最小 runs 页面）、Security（权限/删除代际最终复核）。
- 真实 producer：Claude Code、Codex、OpenClaw、Hermes、OpenCode、Cline 六个公开 native adapter；共享 wire 同提交原子升级至 Connector v15。
- 真实 consumer：Context exchange、Agent Runtime history、Data Lifecycle open-run/delete/restore、`/agents?tab=runs`。
- 核心验收：四种权限组合、相同原生 turn 幂等、不同 turn 不覆盖、Transaction A/B、build 超时/失败可见且无 Pack、最终复核拒绝、grant snapshot 不漂移、history 分页、单 Run 删除、restore 后旧事件不复活、portable backup 不携带运行历史、六 Agent v15 producer 一致。

### 4.2 必须删除的旧路径

| ID | 旧路径 | 归零要求 |
| --- | --- | --- |
| D01 | `purgeAllCoordination` | 从 gateway、adapter、AR owner 与测试中删除 |
| D02 | `deleteAllRuns` | 不再以会话/adapter 生命周期清空历史 |
| D03 | session retirement 删除 Run | 改为保留历史；不能把 session 切换当数据删除 |
| D04 | `findLatestOpenRunForSession` | 删除 session-only latest-run 绑定 |
| D05 | session-only replay | wire、bridge、Core route、producer 一并归零 |
| D06 | build-first `beginTurnAndDeliverContext` | 替换为 Run-first Transaction A → build → Transaction B |
| D07 | Connector v14 活动路径 | shared contract、bridge、Core 与六 producer 同提交归零 |
| D08 | Data Lifecycle 的 registration list/stop 路由 | 从数据生命周期 API 移除，回到各自 owner |
| D14 | Context Pack/Run 的旧一对一假设与 session-only lookup | schema、repository、测试中归零 |

### 4.3 预期产品改动面

- `db/global-migrations/0034_p3_run_context_history.sql` 及 migration/upgrade 测试。
- `apps/core/src/modules/agent-runtime/**`：Run/Exposure 聚合、稳定 run key、Transaction A/B、history、删除/恢复语义。
- `apps/core/src/modules/context/**`：只保留 Pack/内容 owner，并提供由 AR Transaction B 调用的窄提交边界。
- `apps/core/src/modules/data-lifecycle/**` 与 loopback route：Run delete participant、restore epoch/tombstone、移除越权 registration list/stop。
- `packages/contracts/**`、`packages/agent-connector-bridge/**`、Core connector routes、六个 native producer：Connector v15 原子迁移。
- `apps/control-center/**`：最小 `/agents?tab=runs` history/detail/delete 真实页面。
- standing/checker 与执行记录：只在事实成立后同步，不提前标绿。

### 4.4 验证与回退

- 每个 tracer bullet 先由 public interface/integration test 证明 RED，再实现到 GREEN。
- 快速门：目标 Vitest、migration upgrade、typecheck；切片完成门：build、全量 test、P2 standing、P3 专项门与 adverse denominator。
- schema 0034 为 forward-only；临时测试数据库可整体回退到 P3-01 前产品提交，不伪造 down migration。产品代码只在完整 P3-01 纵切闭合后形成可回退本地提交。

## 5. P3-01 实现事实

- 当前产品状态：`P3_01_IMPLEMENTED / P3_02_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0034 / CONNECTOR_V15`。本记录随其所在本地产品提交绑定实际代码，不以工作树之前的 SHA 代签。
- AR 是 Run、Exposure 与 RunFactLink 的唯一 owner；CT 仍独占 Pack/正文/检索结果；DL 仍独占 tombstone、deletion generation 与删除 operation；只有 Core 打开 SQLite。
- `restoreEpoch + registration + installation + native session + native turn` 组成稳定 runKey；首次资格在 AR 短事务内读取并固定。Transaction A 先保存 PREPARING，事务外调用 CT，Transaction B 复核权限/删除/session/deadline 后原子结算 Pack、Exposure 与精确 cognition revision refs。
- 六个独立 producer 与 shared bridge/Core route 已一次切换到 Connector v15；Context 与 capture 失败互不吞并。Claude Code Stop 只有在完成 preflight 并拿到精确 native identity 后才进入 observation，不从 hook 名称猜终态。
- Run 列表、详情、事实分页、stop unsupported 和 Run 删除均由独立 AR route/client 消费；UI 使用真实 HTTP、稳定 cursor 和过期请求丢弃，不含反馈、建议、费用或 Action 占位能力。
- SAPBK02 restore 将旧 OPEN Run 收口为 ENDED/RESTORE、遗留 PREPARING 结算失败并阻止旧 epoch 复活；portable archive writer 输出 v15，reader 仅为历史输入接受 v14/v15，且两者都不携带 device-local Run/Exposure/Pack。

## 6. 已执行验证

全部正式命令均由仓内锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 启动，使用隔离临时目录与合成数据。

| 组 | 实际结果 |
| --- | --- |
| C01 | `build`、`typecheck`、`check:source-quality` 全部 exit 0 |
| C02 | AR/CT/wire 五个精确文件，45/45 通过 |
| C03 | 六 connector + bridge：226 通过、50 平台/条件跳过；各包实际被选中，无空匹配 |
| C04 | Control Center 67 files、429/429；AR route 4/4 |
| C06 | restore schema 8/8（139 objects、154 indexes/triggers）；portable 8 个 mutation 全杀；restore 13 个 mutation 全杀；lifecycle 138 通过、5 条件跳过 |
| C07 | `check:p1-global-invariants` 最终整门：静态 28/28、Core 993 通过/299 条件跳过、Control Center 91/91、六 connector 全部通过；adverse behavior 覆盖 141 个可执行测试文件，519 个 mutation 全部被杀 |
| C08 | AR route 4/4；stable runtime build 通过；P3 Playwright 1/1 经 production Core/SQLite/HTTP/Web 和真实 native Codex Run 通过 |
| 复核 | 最终 API/合同点检 7 files、87 通过、4 平台跳过；`git diff --check` 通过 |

### 6.1 P3-02 change ledger 与实现事实

- 完整分母：A05、A06、A07、A08、A15、A17。唯一新入口是 Codex MCP `request_run_context`；其他五个 Agent descriptor 保持 `NONE`，Core 不按 Agent type 分支。
- 工具只接受调用方明确提供的 `runId`、最新 settled `baseExposureId`、UUID `requestId` 与 1—4000 Unicode scalar 的 `queryText`；不查 latest Run/Pack，不持久化 query 正文，不从 Hook、profile 或其他 Agent 推断身份。
- INITIAL Hook 在已创建 Run/Exposure 后返回不超过 256 字符的独立 control metadata；只有 PREPARED 才附加 frozen Context 正文。无 grant 时不创建 Run，也不伪造身份或成功。
- AgentRuntime Transaction A 原子检查 OPEN/OBSERVABLE、当前 binding/session/grant、最新 base、单 in-flight、精确 request fingerprint 与冻结 refresh limit；已接受的 TIMEOUT/EMPTY/REJECTED/UNAVAILABLE 均消耗预算，幂等 replay 不重复计数。
- 每个 Exposure 冻结自己的 permission/deletion/session generation；普通 replay 与同 requestId 的幂等 refresh replay 都再次比对该冻结授权。撤权、重授权、删除、restore epoch 或 session 漂移后不返回旧正文。
- `agentRuntime.contextRefreshLimit` 是 0—2 的 `NEXT_RUN` 配置，默认 2；Run 创建时连同 Context timeout/items/chars 一次冻结。Run Inspector 直接显示 INITIAL 加最多两次 EXPLICIT_REFRESH，不新增第二历史 owner。
- actual stdio 集成由真实 MCP client 启动编译后的 Codex MCP child，经正式 bridge HTTP、production Core、AgentRuntime 与 Context owner 结算；隔离空语料下诚实返回 `UNAVAILABLE`，没有测试专用成功 handler。PREPARED/EMPTY 正文成功路径由同一 production AgentRuntime/Context 组合测试覆盖。
- 必须归零：latest Pack/Run helper、turn refresh dedupe、队列、预算退款/自动重试、自动 Hook refresh、其他 Agent fallback、fake/template success、Connector v14 兼容生产路径、P3-03+ 占位实现。活动源码搜索与专项门未发现这些路径。

### 6.2 P3-02 当前验证

全部命令仍由锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 启动，使用隔离临时目录与合成数据。

| 组 | 实际结果 |
| --- | --- |
| 静态与构建 | 根 `pnpm test`（含 build、build contract、development executable 与全 workspace tests）、`typecheck`、`check:source-quality`、`git diff --check` 全部 exit 0；Control Center bundle budget 7/7 |
| Core 全量 | 315 files 通过、16 明确平台/条件跳过；2062 tests 通过、509 跳过 |
| P3-02 专项 | AR/CT/binding/MCP/route/composition 目标分母通过；actual stdio MCP 1/1；P3 专项 mutation 11/11 全杀 |
| shared contract / UI | contracts 8/8；Control Center 67 files、430/430；设置与 Run Inspector 消费真实 catalog/history 投影 |
| connector/bridge | Codex 66 通过/3 跳过；bridge 79/43；Claude Code 24；OpenClaw 12；Hermes 9；OpenCode 20/4；Cline 20 |
| 全局不变量 | 静态 28/28；Core adverse 993 通过/299 跳过；Control Center 92/92；141 个 adverse behavior 文件通过；526 个活动 mutation 全部被杀，最终整门退出码 0 |

全量 Core 曾真实暴露五个仍按 0033 构造的 migration/package fixture；修复的是这些权威 fixture 与 parent identity，没有绕开 0034。迁移回归随后又暴露 legacy INITIAL 的 request ID 与 v15 确定性 ID 不同；repository 改为按 Run 的唯一 INITIAL attempt 定位，没有恢复 latest Exposure。专项 mutation 曾让“同 requestId 改 query”的断言被 base mismatch 提前遮蔽；测试改为同 base 只改 query 后，精确 fingerprint mutation 被真实杀死。最终审查发现幂等 refresh replay 未比较 Exposure 冻结 grant generation，补齐 owner 校验与撤权后重授权反例，未增加 wrapper 或替代路径。

跳过项仅为既有显式平台/条件分支，没有使用 `--passWithNoTests`、弱化断言、重试洗绿或测试专用生产 fallback。

## 7. P3-03 change ledger、实现与验证

### 7.1 完整分母与 owner

- 需求：A13、A14、A15、A16、A17、A20、A21。唯一输入是用户在 Run Inspector 明确选择整个 Run 或一个 Exposure 后提交的 1—4000 Unicode scalar 反馈；唯一用途是 `USER_COMMAND_CAPTURE`。
- Data Lifecycle 独占 exact source + operation grant/generation；SourceEvidence 独占 `USER_COMMAND` Source、`USER_COMMAND_RECORDED` revision、USER evidence、完整 UTF-8 span 与正文；AgentRuntime 独占 `USER_FEEDBACK` Run fact link。application command 只协调既有 owner，并由 Core 的单一 SQLite transaction 包住 DL → SE → AR。
- `0035_p3_run_feedback.sql` 只加入首个 consumer 必需的用途 CHECK/generation、USER_FEEDBACK link 分支、command id 与查询索引；没有预建 P3-04 的 end/suggestion 字段、第二存储或通用工作流。
- 必须归零：generic `grantUse(USER_COMMAND_CAPTURE)`、模型/CG 写入、自动摘要、draft 持久化、Run 删除级联 Source、Source 删除级联 Run、portable 中携带 Run/link/grant、测试专用成功路径。活动实现和门禁均未保留这些路径。

### 7.2 实现事实

- `commandId` 同时固定 exact grant operation、Source stable origin 与 fact link；同参数重试读回同一结果，任一目标或正文变化返回冲突。未知 Run、已删除 Run、外属 Exposure、无效长度均在写入前拒绝。
- grant、Source/revision/evidence/span、Run link 任一 checkpoint 故障均回滚整个事务。成功只保存本地 Source，不调用任何模型，不写 Cognition；UI 重试保留同一 command id，用户改目标或正文后才生成新 command id，关闭 Inspector 不持久化草稿。
- portable archive 导出/恢复反馈 Source 与正文，但排除 device-local Run/link 和 grant；SAPBK02 保留 Source 及其 Run link。删除 Source 后 quote owner 拒绝正文读取且 Run 历史仍在；删除 Run 后 Source 仍可在 Sources 中读取。
- P3 Playwright 走编译后的 production Core/SQLite/HTTP/Web 与真实 native Codex turn：打开真实 Run、保存反馈、确认本地 Source，再删除 Run 并从 Sources 读回同一反馈正文。

### 7.3 当前验证

全部命令由锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 启动，使用隔离临时目录与合成数据。

| 组 | 实际结果 |
| --- | --- |
| 静态与构建 | `build`、`typecheck`、`check:source-quality`、`git diff --check` 全部 exit 0；AR repository、AgentRuntime 与 SourceEvidence 均低于活动源码文件上限 |
| P3-03 专项 | migration、exact grant、DL→SE→AR fault rollback、幂等/冲突、删除隔离、portable/SAPBK02、route/UI 共 9 个 Core 文件 43 通过/4 平台跳过；Control Center 67 files、432/432 |
| 真实链路 | P3 Playwright 1/1 通过；compiled production Core 的反馈 Source 随后进入真实 Context evidence/Pack/Exposure 链，未使用测试替身正文 |
| restore/portable/lifecycle | restore schema 139 objects、155 indexes/triggers；portable 8 mutation、restore 13 mutation 全杀；lifecycle 138 通过/5 条件跳过 |
| 全局不变量 | 静态 28/28；Core adverse 994 通过/299 条件跳过；Control Center 93/93；526 个活动 mutation 全部被杀；最终整门退出码 0 |

## 8. P3-04 change ledger、实现与验证

### 8.1 完整分母与 owner

- 需求：A05、A10、A12、A17、A18；旧 revision、同命令重放、跨 Run command 冲突、native terminal 竞态、Context prepare/end 竞态、删除优先、重复关闭和多 reason 优先级均进入实际测试。
- Canonical owner：AgentRuntime 保存 end command、close reason、revision 与 dismissed reasons；Context 只读取 exact current Pack 依据；UserControl、DataLifecycle、Agent gateway 分别提供当前连接、grant 与真实 refresh surface，不复制状态。
- 必须删除/禁止：不存在“关闭协调即停止 Agent”、dismiss 转反馈、shown ledger、建议队列、自动授权、自动 refresh/注入、LLM 建议器、规则 DSL 或 P3-05/06 空骨架。

### 8.2 实现事实

- `end-coordination` 使用当前 WebSession/CSRF、UUID commandId 和 expectedRevision。首次合法写入 `ENDED/USER_END_COORDINATION`；同目标成功命令即使 revision 过期也原结果重放，跨 Run 命令冲突拒绝，已经由 native terminal 结束的新命令返回 `ALREADY_ENDED` 且不覆盖原因。
- 结束后 AgentRuntime 拒绝新的 Context commit，同时保留 Source、反馈和允许的迟到 terminal 事实；删除/tombstone 仍优先。外部 `/stop` 继续调用真实 connector stop owner 并返回 `UNSUPPORTED_BY_CONNECTOR`，不会借 end-coordination 伪装成功。
- 建议是三个固定 reason 的纯映射，只对 OPEN 且 `initialContextEligible=true` 的所选 Run，从当前 exact delivery grant、连接/可观察性、最新已结算 Exposure 和其 exact current Pack 依据推导；EMPTY 单独不触发。优先级固定为 delivery access、Context failure、evidence gap/conflict。
- AR 只保存 canonical、至多三项 `dismissed_reasons`；bodyless PUT 集合式幂等，重复关闭不增 revision。详情 GET 在一个 SQLite 读事务内组装 Run/Exposure/facts/建议，不写 shown 状态。证据类建议返回 CT owner 的 authoritative `packId`，独立 `RunSuggestionSection` 按该 Pack 读取冻结 identity、evaluated time、全部纳入/排除决定、适用范围、reason code 与精确 Source evidence；数据隐私和诊断分别使用 `/data-privacy`、`/system`。仅 Codex descriptor 为 `EXPLICIT_MCP_TOOL` 且仍有预算时说明可显式补充，不创建自动按钮。
- Web 命令响应与后续权威刷新按 Run identity 和 revision floor 合并：end 成功后的 native terminal、删除预览 revision conflict、同 Run 旧刷新、跨 Run 的 end/stop/dismiss/依据响应均不能覆盖新状态；冲突只重新读取 canonical owner，不自动重试原命令。
- migration `0036_p3_run_user_controls.sql` 增加 `end_command_id` 与 `dismissed_reasons`，重建 Run 表时保留全部五个已有索引及外键子记录；schema、portable/restore 合同、classification 和 standing 同步提升到 36。

### 8.3 当前验证

全部命令由锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 启动，使用隔离临时目录与合成数据；最终数字以本切片提交前最后一次门禁为准。

| 组 | 实际结果 |
| --- | --- |
| 静态与构建 | `build`、`typecheck`、`check:source-quality`、`git diff --check` exit 0 |
| AR/Context/wire | C02 5 files、50/50；end/dismiss route + SQLite owner 2 files、21/21；跨 Run command 冲突、关闭后 dismiss、GET AR 零写均有负向断言 |
| Core 全量 | 320 files 通过、16 个既有明确平台/条件文件跳过；2085 tests 通过、509 条件跳过；包含真实 Codex stdio MCP 集成 |
| Control Center | C04 68 files、441/441；end 重试保持原 command/revision，stop 与 end 分开，suggestion dismiss、authoritative Pack 依据、同 Run revision race 与跨 Run 旧响应均由真实 typed client/组件测试覆盖 |
| schema/portable/restore/lifecycle | classification 139 objects、155 indexes/triggers；portable Core 269 通过/40 条件跳过、UI 20/20、Chromium 5/5、8 mutations 全杀；正式 `test:p2-restore` 使用已校验 Node 24.19.0 runtime/headers：schema 8/8、139 objects、155 indexes/triggers，Core 144 通过/8 条件跳过、UI 23/23、Chromium 1/1、13/13 restore mutations 全杀；lifecycle 138 通过/5 条件跳过 |
| 全局不变量 | C07 静态合同 28/28；P2 adverse behavior 覆盖 141 个可执行测试文件；526/526 活动 mutation 全部被杀；整门 exit 0 |
| 真实用户链路 | C08 P3 Playwright 1/1：compiled production Core/SQLite/HTTP/Web 与真实 Codex Hook 串联 Context、建议、bodyless dismissal、独立 stop、用户 end、feedback 和 Run 删除，8.4s 通过 |

## 9. P3-05 change ledger、实现与验证

### 9.1 完整分母与 owner

- 需求：A17、A20，并补 A02、A09、A11、A13、A15、A18。列表默认 50/最大 100，稳定 keyset；详情最多三次 Exposure、首屏最多 50 refs，事实独立分页；五档宽度、真实 Chrome 150% 缩放、双语/双主题、Reduce Motion、键盘、Back 与焦点恢复进入实际浏览器分母。
- Canonical owner 不变：AgentRuntime 提供 Run/Exposure/fact snapshot 与反馈聚合，Context 提供 exact Pack explanation，Source/Cognition 仍各自提供正文；Web 只保存当前页面的有界筛选、选中项、反馈草稿和请求代次。
- 必须删除/禁止：静态假任务、假费用/成功、占位能力、第二 API client、无界预取、持久反馈草稿、推送/轮询服务、失效响应覆盖新选择，以及用 current head 冒充过期历史 revision。

### 9.2 实现事实

- archive 复用现有 keyset route，加入 Agent/state 筛选、反馈数量和诚实 Context 状态；权限/删除 revision 进入读取身份，进入页、筛选、窗口 focus、命令成功和手动刷新触发权威读取。Abort、请求代次和 session/run identity 三层检查阻止旧响应或旧窗口会话写回新状态，离开页面即取消。
- Inspector 在同一详情 snapshot 中读取 Run、最多三次 Exposure 与首屏 refs；用户可键盘选择旧 Exposure，事实另行分页。复用 `RunContextExplanation` 按 exact `contextPackId` 懒读冻结 Pack、纳入/排除决定和 Source refs；Pack 清理后只显示 EXPIRED 与既有历史 revision refs，不回退到当前 Cognition head。
- 未采集、未授权、TIMEOUT、UNAVAILABLE、UNOBSERVABLE、ENDED、DELETED、EXPIRED 均有独立中英文语义；terminal 不显示成功，未提供费用时不显示 0。主题、语言和新记录刷新不清除所选 Exposure、反馈目标或草稿；Back/关闭恢复 archive 焦点和滚动锚点。
- feedback count 由 AgentRuntime repository 对当前最多 100 个 Run 做一次有界聚合，不增加 schema、缓存或第二 owner。内部 Context summary 的 `packId` 只供 Web 精确历史读取；Connector v15 映射继续只暴露既有四个 summary 字段，未升级协议或泄漏内部字段。
- UI 使用既有 Lumen Garden token/Inspector/typed client；四个纯展示区原样移入相邻的 `RunInspectorSections.tsx`，controller 从 775 行降至 497 行，状态、请求与 mutation owner 仍集中在一个组件，没有新增抽象层或孤岛状态。

### 9.3 当前验证

全部命令由锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 启动，使用隔离临时目录、临时 Core 和合成内容；没有读取当前用户 Agent profile、真实内容或 Keychain/launchd。

| 组 | 实际结果 |
| --- | --- |
| C01 | `build`、`typecheck`、`check:source-quality` exit 0；877 个文件 lint 与 9 个源码质量 meta test 通过，无超限函数/文件 |
| C04 | AR route 9/9；Control Center 68 files、449/449；旧 Exposure、草稿/目标保持、筛选/分页失败归属、authority/session race、删除聚焦和 exact Pack EXPIRED 均有语义断言 |
| C07 | `check:p2-standing --blueprint-root /Users/zhuwei/Desktop/sapilume系统蓝图`：34 pass / 1 Windows-only skip，产品、蓝图、manifest 与 migration/Connector 投影一致 |
| C08 | stable runtime build 通过；P3 Playwright 2/2 经 compiled production Core/SQLite/HTTP/Web 和真实隔离 Codex Hook 通过，覆盖五档宽度、四种语言/主题组合、Reduce Motion、键盘、Back、Axe 与真实 Chrome 150% 缩放 |
| 受影响性能 | `test:performance:p1-global:context` 1000 corpus、3 warmup/30 samples 通过；p95 20.760ms、max 23.846ms，TIMEOUT 1506.791ms；两次 timeout 只持久 AR failure metadata，Pack 与 fact refs 不增长 |
| 普通整门与全局链路 | 根 `pnpm test`：Core 320 files / 2086 tests、Control Center 68 files / 449 tests 及六 connector/bridge 全部通过；`check:p1-global-invariants` 28/28 静态合同、141 个 adverse behavior 文件、526/526 mutation 通过；既有 Agent 接入、DataUse 与 Cognition E2E 关键路径通过 |

真实 E2E 首轮依次暴露并根修三个问题：内部 `packId` 泄漏到 Connector v15 strict response；语言 active 状态在 hover 时降为 1.19:1 对比度；旧 Cognition E2E 用瞬时消息数量和单 Run 假设制造竞态。修复分别落在 wire 映射、原主题 token 状态和按精确 stopped Run identity 的强语义断言；未加 fallback、retry、等待洗绿或弱化断言。侧向复核又发现 facts 分页失败误用删除错误状态；现已分离 error owner、在 Facts 区显示并加入 reject 负向断言。性能门也纠正了旧 P1 oracle：设计要求 TIMEOUT 保存 AR failure metadata，而 Context Pack/内容/refs 为零提交，测试现在同时断言两侧真实边界。

最终跨仓检查首次运行暴露 standing canonical owner 的 `p3Summary()` 只枚举到 P3-04，因而把合法 P3-05 matrix 回落投影为旧 P2-06I。修复直接扩展唯一顺序状态机的 P3-05 `IN_PROGRESS/IMPLEMENTED` 分支，并加入两态负向保护；migration、restore schema 与 Connector 继续精确绑定 36/36/v15，未通过回退文档、放宽检查或预写 P3-06 绕过。

## 10. P3-06 完整本地验收与交付

### 10.1 完整分母与实现事实

- P3-06 不增加产品能力 owner、schema、route 或 UI 状态。唯一新 production gate 是 `apps/core/performance/p3-agent-runs.test.ts`，并由根 `test:performance:p3-run` 独立执行、由根 `test:performance` 聚合；现有锁定工具链 command plan 同步纳入该叶，未借用 P1 局部性能结果代签。
- 性能语料通过 production composition 建立 1000 个 Run、3000 个 Exposure、60000 条 Context cognition revision refs 与 5000 条 Source/feedback refs；Context refs 指向真实 Cognition revision，feedback refs 由 AgentRuntime 的真实反馈事务创建。列表与详情走 loopback HTTP/WebSession，START/END 元数据走 AgentRuntime canonical owner；不是直接 seed 最终投影或 mock 成功。
- 语料预热 3 次、采样 30 次；列表 50 条与详情响应均小于 128 KiB，p95 分别为 7.025ms 与 15.301ms，低于 200ms；START/END p95 分别为 0.629ms 与 0.131ms，低于 50ms。Context deadline adverse path 在 1500ms 上限内触发，并精确断言零 Pack、零 Context refs，只保留可读的 AR failure metadata。
- P1 global Context 不变量的 timeout oracle 由 schema owner 决定：P3 migration 下要求两次 timeout 只增加两个 Run/Exposure failure metadata，不能沿用 P1 的零 AR 行假设；read-model 性能链同时显式要求新的 P3 Run leaf。两处均加入 checker 自测，未放宽阈值或绕过失败。
- critical coverage 复核发现 Hermes 入口文件只有摘要证据而没有真实进程级执行。新增编译后 `dist/main.js` 的合法 content-free gap、畸形 JSON 与超限 stdin 三条 subprocess 测试，并更新对应 owner digest；没有把重新计算 digest 当作覆盖率证明。

### 10.2 C01—C10 当前验证

全部正式命令由仓内锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 启动，使用隔离临时目录、临时 Core 和合成内容；未读取当前用户 Agent profile、真实内容或 Keychain/launchd。

| 组 | 实际结果 |
| --- | --- |
| C01 | `build`、`typecheck`、`check:source-quality`、`git diff --check` exit 0 |
| C02 | AR/CT/wire 五个精确文件，50/50 通过 |
| C03 | 六 connector 与 shared bridge 全量通过；Codex actual stdio MCP 1/1 经编译后的真实 child/bridge/Core 路径通过 |
| C04—C05 | Control Center 68 files、449/449；AR route 9/9；两组反馈文件 8/8 |
| C06 | restore schema 8/8（139 objects、155 indexes/triggers）；portable Chromium 5/5、Core 144 通过/8 条件跳过、UI 23/23、fresh-install 1/1；portable 8 个 mutation 与 restore 13 个 mutation 全杀；lifecycle 138 通过/5 条件跳过 |
| C07 | `check:p1-global-invariants`：静态合同 28/28、141 个 adverse behavior 文件、526/526 mutation 与最终 analyzer 全部通过；standing 顺序状态机覆盖 P3-06 `IN_PROGRESS/IMPLEMENTED` 两态 |
| C08 | stable runtime inventory digest `e422445861b67c36998ed59a4c68e3a4726b8a8121e99dfe41f051c931015bca`；P3 Playwright 2/2 |
| C09 | 新 P3 Run 性能叶 1/1；P1 Context 1000 corpus 与 P1 Source 完整性能门通过 |
| C10 | 根 `test`、全 workspace coverage 与完整 `test:e2e` 通过；coverage critical alternate owners 31 个均有可执行证据；Chromium E2E 91 通过、9 条 Windows-only 跳过 |

性能测试首轮真实暴露两个测试 owner 问题：Context request identity 与 frozen evaluated time 不一致，使 20 条预期 revision refs 只创建了部分 refs；P1 timeout 不变量仍按旧 schema 假设零 AR metadata。修复分别落在精确 fixture 与 canonical invariant owner，并用 RED→GREEN 自测固定。完整 coverage 随后暴露 contracts/Claude transcript 分支缺口、AR route timing fixture 漂移及 Hermes entrypoint 假覆盖；均补齐真实分支/进程断言或修正权威 fixture，没有新增 production fallback、retry、wrapper、弱断言或孤岛代码。

## 11. 旧路径归零

对活动 production 源码的精确搜索确认 D01—D08、D14 已归零：不存在 `purgeAllCoordination`、`deleteAllRuns`、`findLatestOpenRunForSession`、`beginTurnAndDeliverContext`、session-only replay 或活动 Connector v14 consumer/producer。历史 migration 0014 的 `migration.version === 14` 后处理与历史文档不属于 Connector 回退路径，予以保留。

## 12. 独立未验证边界

以下均为 `NOT_RUN`/未授权，不能由上述本地结果代签：

- P2/P3 Windows x64 remote 8 cells 与至少一台物理 x64 实机；Windows ARM64 不在支持分母。
- macOS-real Keychain/launchd、当前用户任一 Agent profile/hook/plugin/MCP、真实用户或真实远程内容。
- actual reset、当前用户环境 cutover、production signing、release 与用户视觉签收。
- P3-07 独立平台验证、Action、Evolution 和完整 V1。

## 13. 2026-09-15 P3 全链路审核整改

### 13.1 冻结分母与处置

本轮以桌面审核报告 `Sapilume-P3全链路审核报告-2026-09-15.md` 的二次复核结论为固定分母：001—005 为整改项，007—009 为工程债观察；006 明确保留为误报撤回，010 并入 005 的文档勘误。整改不扩大 P3 standing，也不代签 P3-07、P2-06I、真实平台、真实内容、cutover 或 release。

| 项 | 处置 | 代码/证据事实 |
| --- | --- | --- |
| 001 | `FIXED` | Context 事务内 Exposure CAS 失败抛出窄类型 loser；事务回滚 Pack/items/refs，AgentRuntime 只读取并返回 authoritative settlement，不返回迟到正文或做补偿删除。repository 与 runtime 两层竞态反例均通过。 |
| 002 | `FIXED` | `DELETE_AGENT_RUN` 复用唯一 DataLifecycle operation/participant/claim/lease/recovery runner；Context 每 quantum 最多 3 Pack，AgentRuntime 每 quantum 最多 500 fact links，清零后才删 Exposure/Run。499/500/501/10k/100k/500k 正式性能反例证明剩余判断使用索引 `LIMIT 1`，500k 档单 quantum 最大 7.988ms；202 期间 start、feedback、end、stop、dismiss、handoff、boundary 与 source-fact link 均被 tombstone 拒绝。未新增表、job owner、cursor、fallback 或 hard cap。 |
| 003 | `FIXED` | Inspector 的 detail refresh 同步 abort facts 请求并推进 facts generation；旧 page 的成功、失败与 finally 都必须匹配 generation、Run 与 interaction identity。deferred 同 Run 竞态不再把旧页接到新首屏。 |
| 004 | `FIXED` | archive 查询 identity 变化时在发出 RESET 前同步清空当前 cursor、newer history 与 newer 状态；pending RESET 期间的 focus 只能再次请求首屏。 |
| 005 | `FIXED` | manifest 派生的 `sapilume.current-standing.v6` 块成为 current docs 的机器可判定投影；standing 对每份 current doc 要求恰好一块且逐字段精确相等，并把整体架构基线加入 P3 分母。manifest `next_step` 与 P3-00—P3-06 matrix 可相互推导。 |
| 006 | `WITHDRAWN_FALSE_POSITIVE` | 不扩充 C07 runner，不把 C02/C04/C05/C08/C10 重复塞入 adverse behavior 分母。 |
| 007 | `FIXED` | 删除 `findRunForTurn`、`findRunByTurnId`、`latestDeliveryResult` 三段旧 production read chain；仍有价值的测试迁到 `listRuns`、`inspectRun` 与 exact Exposure 路径，活动搜索归零。 |
| 008 | `FIXED` | 完整 E2E 在执行 specs 前真实启动并关闭 Playwright `chrome` channel；缺失系统 Google Chrome 时以 `SYSTEM_GOOGLE_CHROME_REQUIRED` fail fast。无自动安装、skip 或 bundled Chromium fallback。 |
| 009 | `DEFERRED_EVIDENCE_BLOCKED` | Apple TN3137 推荐 `SecItem`，但同时明确 file-based keychain 正走向废弃；路径级 trusted-application ACL 仍只由已废弃的 `SecAccess`/`SecTrustedApplication` 表达。当前 SDK 的 18 条 warning 与此一致，尚无证据证明非废弃 API 能等价保持“专用 keychain 文件 + 精确可执行路径 ACL + 非交互访问”。因此不做降级迁移、不保留双轨；真实 macOS 安全等价验证继续独立。 |
| 010 | `MERGED_INTO_005` | P3-05 计划措辞改为“扩展并完成”既有 E2E 文件，不再声称新增该文件。 |

### 13.2 根因修复与旧路径归零

- 001 修的是 settlement CAS 的唯一事务 owner；没有事后删 Pack、第二结算表或 catch-all 冲突吞并。
- 002 把原来“创建即 COMPLETED + 同事务无界级联”替换为真实 `WAITING/PARTIAL/FAILED/COMPLETED` 状态。批量映射独立为 66 行的 SQLite adapter helper，唯一通用仓储保持 774 行；Core 组合在创建 AgentRuntime 时一次绑定两个 participant，未形成第二 runner。
- 删除围栏由 AgentRuntime 的统一事务入口覆盖所有 Run 写路径，不在多个 HTTP route 复制判断；迟到写与 participant 进度测试均读取 canonical owner。
- 003/004 只扩展已有 AbortController、request generation 与 cursor refs；没有服务端 snapshot token、timer、retry 或第二请求框架。
- 005 只解析显式结构化块，不解析任意自然语言，也没有继续堆旧字符串 deny-list。
- 007 被替代的方法、接口和孤岛测试支撑同批删除；活动源码不存在 deprecated stub、wrapper、双读或双写。

009 的官方调查入口为 Apple [TN3137: On Mac keychains](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains)、[Access Control Lists](https://developer.apple.com/documentation/security/access-control-lists) 与 [`kSecAttrAccess`](https://developer.apple.com/documentation/security/ksecattraccess)。只有找到等价或更强的单一路径并获得独立真实 macOS 授权与证据，才允许原子替换并同批删除旧实现。

### 13.3 整改链路复核与附带根修

- 第三次上下文压缩后的权威文档复读发现：架构基线的 standing begin marker 前残留 `+`、更新时间仍为 2026-08-17，`CONTEXT.md` 仍称 P3 未实现，蓝图 README 的当前下一步仍指向旧 migration 0033/Connector v14。上述当前真值已统一修正；standing parser 同时改为只接受完整行的精确 begin/end marker，并加入前导字符反例，避免格式损坏被子串匹配假绿。
- 删除 route 初版在 `PENDING` 时提前记录 `AGENT_RUN_DELETED`。活动语义已收回到真实 `COMPLETED` 转移，首次完成只记一次、已完成 replay 不重复、`PENDING` 不记录；terminal `FAILED` 返回已完成的 HTTP 200 状态而非继续伪装为 202 进行中。
- 完整 E2E 首轮暴露 Playwright 会把 config 参数传给 global setup，旧注入式函数因此把 config 误当 browser launcher。唯一入口现为零参数 production setup，测试注入保留在独立 `requireSystemChrome()`；真实 `test:e2e` 已证明系统 Chrome preflight 后 91 passed / 9 Windows-only skipped。
- 完整性能门暴露 P2 package 性能 fixture 把 manifest/migration plan 固定在 schema 33，却装入由当前 36 个 migration 生成的 production candidate projection。测试 fixture 现从唯一 migration registry 读取最高版本；生产候选校验保持严格不变。精确 package 2/2 与完整 platform-reliability 性能子树均重新通过。

### 13.4 本轮验证

所有正式命令均由锁定 Node.js `24.19.0` / pnpm `10.30.3` runner 执行；使用隔离临时目录与合成内容。完整根门数字以本节最终候选结果为准。

| 门 | 结果 |
| --- | --- |
| 源码质量与类型 | `check:source-quality` 检查 1444 个格式文件、880 个 lint 文件与 9 个源码质量 meta test；`typecheck`、`git diff --check` 全部 exit 0 |
| 001/002 Core 精确链 | 26/26；Exposure loser 的事务回滚/authoritative winner 与 Run 删除的 WAITING/PARTIAL/recovery/tombstone adverse paths 全部通过 |
| 003/004 Control Center 精确链 | 29/29；同 Run facts 旧页竞态、筛选 identity RESET/focus 竞态均通过 |
| 删除 HTTP 与 Activity | 10/10；1201 refs 首次 202、过期 claim 恢复、同 operation 完成、活动一次性与迟到写 410 均通过 |
| standing | 34 passed / 1 Windows-only skipped；current docs 块数量、精确字段、精确 marker 与 manifest 双向推导通过 |
| 根全量测试 | Core 320 files / 2089 passed / 509 条件跳过；Control Center 68 files / 451 passed；contracts、shared bridge 与六 connector 全部通过，整门 exit 0 |
| 全 workspace coverage | 根 `test:coverage` exit 0；Core 2089 passed / 509 条件跳过、Control Center 451 passed，关键 0% production 文件由 31 个可执行 alternate owner 精确绑定 |
| 全局不变量 | 静态合同 28/28；142 个 adverse behavior 可执行测试文件；526/526 活动 mutation 全杀；最终 analyzer PASS |
| P3 性能 | 499/500/501/10k/100k/500k 删除量子最大 7.988ms；1000 Run / 3000 Exposure / 60k Context refs / 5k Source-feedback refs 下列表 p95 7.995ms、详情 p95 10.821ms、START p95 0.563ms、END p95 0.140ms |
| 完整性能 | P1 global、P2 consolidation/hybrid/quality/evidence/agents、P3 Run 与 P2 platform-reliability 全部通过；首轮 package fixture RED 已根修后由精确 2/2 和完整平台性能子树复验 |
| 完整 E2E | 系统 Google Chrome 预检后 91 passed / 9 Windows-only skipped，0 failed；包含两条 P3 production Core/SQLite/HTTP/Web/Codex 与 150% zoom 链 |

`macOS-real`、Windows x64 remote/物理机、当前用户 Agent profile、真实内容、actual reset、cutover、production signing、release 与 P3-07 仍遵守第 12 节独立边界，未由本轮本地门代签。

## 14. 2026-09-15 P3-07 Windows x64 独立平台验证

### 14.1 R1 冻结身份、分母与完整结果

P3-07-R1 在任何验证命令之前固定产品 `f5ad7d77f9502fe3a6fd3f448f59b995d1ae6b1b` / tree `90dfa677ca63db524e5920379397e24b0623132b`、蓝图 `79f2e9f51dc6f704bad5242f2d5068d74f8e80a3` / tree `68107100f1d970ec98cb4d279dcd9897cefae3c3`、Windows `10.0.19045` OS/process x64、PowerShell `7.6.5`、Node.js `24.19.0` / pnpm `10.30.3`，以及 `SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15`。冻结分母仅包含六 adapter 生产合同/fixture、Codex 真实 MCP stdio、当前 Windows x64 可用的隔离 native host、Windows x64 native/integration 与跨仓 standing/identity；P2 `1+7`、物理机收尾、ARM64、当前用户 profile/内容、actual reset、视觉签收、signing、cutover、push、release、Action 与 Evolution 均排除。

R1 出现首个 RED 后没有编辑、重试或放宽阈值，而是继续完成全部可执行分母；整体保持 `RED`：

| Cell | R1 结果 |
| --- | --- |
| standing / identity | 34 passed / 1 failed；测试 fixture 未构造当前 P3 manifest 投影 |
| build | 10 个 workspace package、Windows x64 native addon、Control Center bundle 7/7，PASS |
| 六 connector | Codex 65/65（4 条件跳过）、Claude Code 24/24、OpenClaw 17/17、Hermes 12/12、OpenCode 24 passed / 1 failed、Cline 23/23 |
| shared bridge | 108 passed / 14 条件跳过 |
| Codex 真实 MCP stdio | 编译后 child → bridge/HTTP → production Core/SQLite/Context → tool result，1/1 |
| 隔离 native host | Claude Code `2.1.231` 1/1；Codex `0.146.0` 10/10；Hermes 当前 pin 1/1；OpenCode `1.18.18` 1/1；Cline `3.0.61` 1/1；OpenClaw `2026.9.4` 0/2 |
| Codex real app-server | 0/1；正常退出后的 PID cleanup 被错误提升为失败 |

### 14.2 R1 问题账本与 canonical-owner 修复

完整 RED 集合归为五项，修复只落在原 owner 与对应真实调用/测试：

| ID | 根因与修复 |
| --- | --- |
| R1-001 | standing Windows fixture 仍是旧最小 manifest。测试 fixture 改为从当前产品投影、migration classification 与 P3 local-slice matrix 构造有效 manifest；不改 production checker 或 standing。 |
| R1-002 | OpenCode 在 Run 已进入后续生命周期后才断言 Exposure replay，Context 已按设计不可再读。把 replay 与 revoke 反例移回 OPEN/OBSERVABLE 时点；不改生产行为。 |
| R1-003 | OpenClaw `--version` 的当前官方输出含 commit suffix。唯一版本 parser 只接受完整的 `OpenClaw <semver>`、可选数字 prerelease 与可选十六进制 commit suffix；任意后缀仍 fail closed。 |
| R1-004 | OpenClaw `2026.9.4` 的真实 CLI 使用 typed JSON 表达 unset/unknown path，安装要求显式 capability consent，卸载留下精确 disabled entry。CLI/observation/installer owner 现在只接受 exact path 的 typed absence、精确空 capability surface 与精确 owned residue；使用官方 `--accept-capabilities --force --link`，只清除确认属于 Sapilume 的 disabled entry。 |
| R1-005 | Codex app-server cleanup 在 tree owner 接管前先关闭 stdin，制造正常退出与 `taskkill` 的竞态。Windows lifecycle 现在先等待 process-tree owner；只有 tree takeover 不可用或失败时才关闭 stdin 并直接 kill，原 descendant fail-closed 行为保留。 |

没有新增 adapter、wrapper、fallback、retry owner、第二状态 owner、schema、route 或用户数据处理范围。OpenClaw native 90 秒用例上限只调整为 150 秒以容纳当前官方 CLI 的固定安装/卸载序列；每条命令仍保持 30 秒 timeout，所有功能、残留与 fail-closed 断言不变。

### 14.3 working-tree 聚焦验证与额外回归事实

所有命令均通过仓内 locked runner 使用 Node.js `24.19.0` / pnpm `10.30.3`、隔离临时目录、隔离 native profile 与合成内容执行；没有读取或修改当前用户 Agent profile、真实内容或凭据。

| 验证 | working-tree 结果 |
| --- | --- |
| standing owner | `node --test scripts/p2-standing-blueprint-root.test.mjs`：5/5 |
| OpenCode production-Core fixture | `vitest run apps/opencode-connector/src/plugin-core.integration.test.ts`：2/2 |
| Codex lifecycle owner | production/test family：147/147；real isolated app-server：1/1 |
| OpenClaw owner | final unit family 144/144；actual Windows x64 OpenClaw `2026.9.4` isolated native install/repair/uninstall：2/2，162.10 秒 |
| Core 类型 | `tsc --noEmit` 分别覆盖 `tsconfig.json`、`tsconfig.test.json`、`tsconfig.performance.json`、`tsconfig.stable-launcher.json`，全部 PASS |

额外执行的完整 Core `vitest run` 已完成而不是在首个失败处停止：325 files passed / 3 failed / 9 skipped，2609 tests passed / 6 failed / 55 skipped，459.83 秒。三组失败在未改文件上独立复现：`global-schema-conversation-order-migration.test.ts` 仍期望只执行 migration 33、实际当前 registry 为 33—36（4 failed / 2 passed）；`run-feedback.integration.test.ts` 为既有 5000ms timeout（1 failed / 5 passed）；`global-context.test.ts` 仍期望 revision 2、当前实际为 3（1 failed / 15 passed）。它们属于 P3-00—P3-06/migration 的既有广域基线，不在本轮冻结的 P3-07 平台分母和改动 owner 内；为防止目标漂移，本轮如实保留为额外广域回归 RED，不在 P3-07 内修复，也不会用聚焦绿色冒充完整 Core 根门绿色。

上述是未提交 working-tree 候选证据，不是新固定 SHA 的完整 P3-07 轮次。形成产品提交并由蓝图绑定后，必须以同一新产品/蓝图 SHA 重新执行完整冻结分母；只有该轮全部 PASS，才可追加 Windows x64 的 P3-07 平台证据。即使 Windows x64 通过，macOS 与其他独立条件未执行时也不得宣称全局 `P3_PLATFORM_VERIFIED`。

### 14.4 R2 完整轮与轮后纠正

R2 固定产品 `97930b2b0dec1896b819aac5784182a73d60de79` / tree `84eccee0c712a950c82c6bc24d01c19a52a1258f` 与蓝图 `b40908e0882b73b7dc00b4589a1568101e682ce1` / tree `3a031009148579017fe3e986f8b239ea263be39c`，完成全部 17 个 cell。六 connector、shared bridge、Codex 真实 MCP stdio、六 native host 与 Codex real app-server 共 15 个行为 cell PASS；standing/identity 与 build 为 RED，整轮保持 `RED`。

- standing 的 35 个 checker test 全部通过，但实际跨仓检查发现蓝图 README 把“当前 standing”后的 canonical 全角冒号改成了“保持”一词，使 current projection 无法被 owner 识别。只恢复已有 label 并重算 checksum，没有改 checker 或 standing。
- build 传入内容 digest 正确、basename 为 `node.lib` 的 import library，locked runner 在 pnpm 派发前按合同 fail closed。后继轮改用已存在、相同 2,988,248 bytes / SHA-256 `63ec831bbf164d1b23197d6fac1944dfb146534e332889ca0755d250e8dedff9`、basename 为 `node-v24.19.0-win-x64-node.lib` 的 approved artifact；没有改产品或工具链合同。

R2 没有重试失败项或拼接局部绿色。上述两项纠正形成蓝图提交 `72ce073202b901dd96bdac0a13c804bb173200d4`；产品业务字节和 product commit 不变。

### 14.5 R3 Windows x64 完整平台验证

R3 固定产品 `97930b2b0dec1896b819aac5784182a73d60de79` / tree `84eccee0c712a950c82c6bc24d01c19a52a1258f`、蓝图 `72ce073202b901dd96bdac0a13c804bb173200d4` / tree `a73eb8633f399cbcaa2014c30bc9fb0e5771602a`、Windows `10.0.19045.0` OS/process x64、PowerShell `7.6.5`、Node.js `24.19.0` / pnpm `10.30.3` 与 published toolchain inventory `19c7a765ad6c783b2360558dfd50598dee7b1f03629a405c31d551a59acd569a`。完整分母从零执行，不继承 R2 的 PASS：

| Cell | R3 结果 |
| --- | --- |
| standing / identity | 35/35 checker tests；actual cross-repository status PASS |
| build | 10 个 workspace package；Windows x64 native addon；Control Center bundle 7/7；development executable 118 files |
| 六 connector | Codex 65 passed / 4 条件跳过；Claude Code 24/24；OpenClaw 17/17；Hermes 12/12；OpenCode 25/25；Cline 23/23 |
| shared bridge | 108 passed / 14 条件跳过 |
| Codex 真实 MCP stdio | 编译后 child → bridge/HTTP → production Core/SQLite/Context → tool result，1/1 |
| 六个隔离 native host | Claude Code `2.1.231` 1/1；Codex `0.146.0` 10/10；Hermes `0.20.2` 1/1；OpenCode `1.18.18` 1/1；Cline `3.0.61` 1/1；OpenClaw `2026.9.4` 2/2（164.76 秒） |
| Codex real isolated app-server | 1/1 |

R3 结果为 `PASS`：17/17 cell PASS，0 RED，0 BLOCKED。六个 native cell 使用 V3 marker 锁定的 executable/inventory、隔离 profile、合成内容与测试授权；没有读取或修改当前用户 Agent profile、真实内容或凭据。因此可以记录“P3-07 Windows x64 platform evidence PASS”，但该证据只覆盖上述精确平台与版本，不改变公共 `P3_LOCAL_IMPLEMENTED / P3_07_NOT_STARTED` 投影，也不代签 macOS、当前用户真实内容/视觉签收、P2 `1+7`/物理机、actual reset、signing、cutover、release、Action、Evolution、全局 `P3_PLATFORM_VERIFIED` 或 `FULL_V1_COMPLETE`。

## 15. 2026-09-16 P3-07 macOS ARM64 独立平台验证

### 15.1 候选身份、分母与首轮 RED

本轮固定产品 `371607ba8b96e1dda5b739b29af4ca61218502ca` / tree `e3f34e5272c24a22c7bad7ca8b19127e8114637a`、蓝图 `ec274b865a110d34e40955a065909ec8f5f21d3d` / tree `9346c88911d72ffc9a1609e0be71c32f00f2a84d`、macOS `15.7.4` build `24G517` / Darwin `24.6.0` process ARM64、Node.js `24.19.0` / pnpm `10.30.3`，以及 `SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15`。冻结分母为 standing、build、六 connector、shared bridge、Codex 真实 MCP stdio、六个隔离 native host、Codex real app-server 与 macOS Keychain/launchd，共 18 cells；macOS x64、P2 `1+7`、物理 Windows、当前用户 profile/内容、真实远程内容、视觉签收、signing、cutover、push 与 release 均不在本轮。

正式候选形成前，OpenClaw `2026.9.4` 在真实 macOS ARM64 隔离 profile 暴露 `existing registration points to another plugin root`：生产组合仍把 Darwin 路由到已被当前 public config surface 替代的旧 registration owner。修复只在平台 composition 与 lifecycle native-prestate owner 内完成：Darwin/Windows 共用一个 public-config lifecycle/probe，POSIX 路径保持大小写语义，不支持的平台 fail closed；旧 registration lifecycle 与 file-only probe 同批删除。回归测试先证明 Darwin 路由与 Linux fail-closed 均为 RED，再在候选提交 `371607b` 变绿；没有 wrapper、fallback、双轨、重试或放宽断言。

### 15.2 18-cell 完整结果

所有 cell 均从固定候选重新执行，使用锁定工具链、隔离临时目录与合成内容；不继承旧 SHA 绿色。

| Cell | macOS ARM64 结果 |
| --- | --- |
| standing / identity | 34 passed / 1 Windows-only skip；actual cross-repository status PASS，蓝图根精确为 `ec274b8` |
| build | 10 个 workspace package；macOS ARM64 native addon；Control Center bundle 7/7；development executable 114 files |
| Claude Code connector | 24/24 |
| Codex connector | 66 passed / 3 条件跳过 |
| OpenClaw connector | 12/12 |
| Hermes connector | 12/12 |
| OpenCode connector | 20 passed / 4 条件跳过 |
| Cline connector | 20/20 |
| shared bridge | 79 passed / 43 平台条件跳过 |
| Codex 真实 MCP stdio | 编译后 child → bridge/HTTP → production Core/SQLite/Context → tool result，1/1 |
| Claude Code native host | 官方 `2.1.231` darwin-arm64 binary，294,720,528 bytes，SHA-256 `ba790279cab6ef77b713864d4bf5f764fcea87d3a3eb7591a41f741e45212b5c`；隔离 Hook install/repair/probe/uninstall PASS |
| Codex native host | 官方 CLI `0.147.0`；隔离 CODEX_HOME 的 marketplace/plugin lifecycle、真实 Hook 与 trust bypass 边界 28 passed / 87 条件跳过 |
| OpenClaw native host | 提交内冻结 inventory `6bcc7d04f043fe4db378f82a05ab7c514ec6fa94e6bc0da8cc622e0b48f0b9de`，官方 `2026.9.4`；production composition install/repair/probe/uninstall PASS |
| Hermes native host | 官方 Git tag `v2026.8.3`，commit `3c27eb6234bf91b8ceee9e9071591b31e9b148cb` / tree `b217767ccb994605dad522e693fa1b4cdbc2f352`，`uv.lock` SHA-256 `aab3c83f71b683507a590b6315b23bdc0abd6b63b76b2349eae15bf00dfbaf2b`；CLI `0.20.0`，native plugin enable/list/repair/disable/uninstall PASS |
| OpenCode native host | 提交内冻结 inventory `0f8b4e08c87aa5e1b94a445902fb8158d67051bc83ba66d753bfc4f34145e850`，官方 `1.18.18`；install/repair/probe/uninstall PASS |
| Cline native host | 提交内冻结 inventory `774d45df6d059cbc28da5876de4dd51392dc902d8d7b5553a565d7ccd0b19d75`，官方 `3.0.61`；install/repair/probe/uninstall PASS |
| Codex real isolated app-server | 官方 CLI `0.147.0`，空隔离 state DB 的 active/archived thread listing 1/1 |
| macOS Keychain / launchd | exact plan `sha256:6810a5f32a8513bbfa514a687a4c623c70933c12fa15d1f2747f983f94c284d5`，4/4；真实临时 Keychain credential、唯一 LaunchAgent load/respawn/uninstall 均通过 |

macOS-real 退出后精确核验临时 root、`gui/501/com.sapilume.core.test.371607b-arm64-r1`、Keychain 搜索列表与相关进程，四类残留均为 `ABSENT`。Claude manifest 精确绑定 release commit `bbff368ec698dbfacfcc9caae5eca91c30f299c3`；Hermes 只从上述 tag archive 构造隔离 venv，没有读取其工作树未跟踪内容。其余三项 npm native host 均先在线填充提交内完整 lock inventory，再离线安装；所有 native profile 与下载/安装 staging 在取证后删除。

### 15.3 回归与当前结论

同一产品候选的根 `pnpm test` 完整通过：Core 324 files passed / 16 条件文件跳过、2186 tests passed / 423 条件跳过；Control Center 68 files / 451 tests；contracts、shared bridge 与六 connector 全部通过。`typecheck`、`check:source-quality`（1447 个格式文件、23 个 native 文件、879 个 lint 文件、9/9 meta tests）与 `git diff --check` 均通过。构建继续产生当前 SDK 的 18 条 Security.framework deprecation warning；它是既有独立工程债，不是本轮失败，也未用双轨或降级 API 掩盖。

本轮结果为 `PASS`：18/18 cell PASS，0 RED，0 BLOCKED，可记录“P3-07 macOS ARM64 platform evidence PASS”。该结果只覆盖上述精确 ARM64 平台、原生版本、隔离 profile、合成内容与测试授权；它不代签 macOS x64，也不能继承 Windows 旧 SHA 的平台证据到当前 `371607b`。因此公共 standing 仍保持 `P3_LOCAL_IMPLEMENTED / P3_07_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15`；全局 P3 闭合仍至少需要当前候选的 Windows x64 复验与 macOS x64 独立验证，且不包含 P2 `1+7`/物理机、真实内容、视觉签收、signing、cutover 或 release。
