# 导出退役与 Agent 认知交付链路维护审查

2026-10-15。基于兼容性维护后的产品 `80bc9146b241f51991c0c675b99a226e3388a6cc`、蓝图 `11a131bda1ad456f3cfea9c2a804397c42c4e284`；输入见 [baseline.json](baseline.json)。工作分支 `codex/export-agent-chain`。原主 checkout 的暂停修改保留，当前工作在隔离 checkout 续接。用户授权本地修复、测试和提交；Windows 原生暂缓，不 push，不接入真实 profile。

## 问题、根因与修复

| 编号 | 可复现问题和根因 | 现役 owner 的修复 | 回归依据 |
| --- | --- | --- | --- |
| L1 | macOS/baseline lifecycle 收到 humanReadableExport 却未调用 stop；数据库先关闭，导出后续分页报 connection not open | CoreStack lifecycle 纳入导出停止，并先排空全部写任务再关闭子资源 | [导出 RED](export-baseline-red.log.gz)：真实导出的关闭、在线恢复暂停、直接退役三路径；不是数据库损坏证据 |
| L2 | Promise.all 的 fail-fast 与直接执行数组元素会提前返回，某个 stop 同步抛错甚至阻止其他 stop 启动 | 同一 lifecycle 用 allSettled 收集所有 stop/close 的同步与异步失败；失败不越过阶段 | 同步/异步失败、导出未结束、后续显式重试回归 |
| L3 | 正常关闭和启动失败即使数据库/入口还活着也释放实例锁，启动失败无条件允许清理凭据 | 运行时仅在入口与全部数据库退役后释放锁；凭据清理结论来自实际关闭状态 | [关联 RED](lifecycle-associated-red.log.gz)、[启动 RED](retirement-associated-red.log.gz)；失败后显式重试、入口关闭失败 |
| L4 | 在线恢复的 writer pause 位于 catch 外；子资源退役失败仍按“未退役”处理，重启部分关闭的旧栈 | 未开始子资源退役时恢复原栈；恢复自身失败保留两个错误；开始退役后失败关闭 admission，交由现有运行时退出 | 真实 HTTP restore 的 Context close 故障与 pause/resume 双故障 |
| L5 | 恢复构建抛 CoreStackStartupFailure 时丢失携带的栈；候选仍活着也继续回滚文件并构建 fallback | 保留失败候选的数据库/子资源到运行时；文件 owner 依据候选关闭状态决定是否允许回滚；未清理完保留两代文件，退出后沿用现役 interrupted-switch recovery | [候选 RED](candidate-retirement-red.log.gz)；真实恢复构建/退役故障、两代文件保留与现役恢复回归 |
| A1 | OpenCode 延迟 transform、Cline/OpenClaw 重复 provider 回调直接注入缓存正文；广义 preflight 不验证该 exposure 的删除/撤权代际 | 删除三处 pending/tracked 对象的正文；每次注入调用现有 exact replay，Core 核验 binding/session/Run/exposure/权限/删除和当前可读性；拒绝或不可用时不注入、不报交付 | [真实 Core 撤权/删除 RED](agent-pending-context-red.log.gz)、[重复回调 RED](agent-cached-context-red.log.gz)；不重复采集用户消息 |
| V1 | 原 Mac native handoff 用例在交付后即终止进程，不能证明 provider 收到文本或用户终端出现输出 | OpenCode 原生用例增加本地合成 provider，分别验证授权与撤权后的 provider 请求和 CLI 输出；浏览器桥接认知测试补实际 Hive 可见性 | 新验证仍是合成机制证据；不会升级成真实模型收益或用户已读证据 |

## 链路审查范围

1. **接入**：六 Agent 使用各自原生 Hook/plugin/MCP，身份仍由当前 registry、binding 与 session generation 管理。没有新 Agent switch、其他 Agent fallback 或读取私有聊天数据库。
2. **采集**：原生 USER/terminal event 先预检再读正文，Core inbox 提交到 SourceEvidence。撤权阻止新接收；已接受事件按合同排空；DeleteGeneration/Tombstone 阻止删除后复活。关联测试覆盖三插件真实 Core 采集、撤权、删除及迟到 terminal。
3. **认知形成**：采集不是自动晋升为 Cognition。`f1-cognition-loop.spec.ts` 通过真实 Hook 子进程采集、MCP REMEMBER/exactQuote、Core 模型协议和本地 TLS 合成服务形成 Cognition，再从后续 Context 与实际 Hive 界面读取；没有将 seedCognitionFixture 当成形成证据。用于删除竞态的 seed fixture 仅服务该局部回归。
4. **信息交付**：Context 仍由 Core 的 AgentRuntime/Context owner 生成与授权。Claude Code/Codex 的 Hook 按次请求；Codex 的显式刷新/replay 走 Core。Hermes 按次调用桥接，不保留待重放的正文。此次修复三个长驻插件的延迟/重复注入路径，未创建新协议或权限 owner。
5. **用户可见**：Context pack、HANDOFF_REPORTED、受控 UI RENDER_CONFIRMED 是不同事实；原生插件的交付不自动升级为渲染确认。OpenCode toast 只说明本轮添加 Context，不证明用户已读全文。浏览器测试验证真实 DOM；CLI 合成输出验证终端通路。没有把其他五个 Agent 的 handoff 代签为完整可见输出。
6. **行为变化**：授权与撤权两次真实 OpenCode 调用由本地确定性 provider 返回不同标记，检验输入确实传到 provider、响应确实走回原生终端。它不测量模型自主采纳、判断质量或人类收益。真实模型、实际用户阅读/采纳、14 自然日/100 合资格任务仍需另行授权和试用积累。主动复盘依设计只在安全交互断点交付，不新增后台强推到任意 Agent UI。

## 删除与复杂度复审

- 删除 baseline lifecycle 不含导出的 stop 路径和 fail-fast 子资源关闭；实际消费者是 baseline platform policy、运行时关闭与在线恢复。
- 删除三个插件 pending/tracked Context 的 `text` 字段及使用；每次注入仅接受 Core replay 返回的正文，不保留失败时回退文本。
- 删除 Cline/OpenClaw 重复回调中不足以授权旧 exposure 的广义 preflight，替换为现役 exact replay；初始采集前 preflight 保留。
- 删除在线恢复两处重复且会遗失 startup stack 的候选关闭代码，统一到本组合内的候选退役函数。待清理资源仅由现有 runtime 持有，不增加 durable job、表、业务状态机或自动重试循环。
- 不更改 Windows retirement/WAL 协议；共享插件修复由普通测试覆盖，Windows 原生仍未运行。
- OpenCode toast watchdog 测试使用真实网络和真实 5 秒 watchdog；测试容器预算为 10 秒，产品 5 秒阈值未改。原 fake timer 会阻塞新增 replay 的网络调度，不能拿它作为产品故障或放宽产品阈值。

## 验证状态

本轮先保存基线失败，再修复、复审、运行关联验证。完整本地 17-stage 与 Mac 原生 9-cell 必须绑定后续同一干净代码候选；当前尚未执行完，不继承兼容性维护的 PASS。最终结果与完整失败历史将在验收后追加。


### 提交前复审与关联结果

- 生命周期/导出/恢复 7 文件：124 PASS / 8 平台条件 SKIP。
- 三个修改插件单元及真实 Core 集成：Cline 27、OpenClaw 14、OpenCode 24 PASS / 4 条件 SKIP。另三个桥接包的完整测试通过，详见原始日志。
- Core binding 与 durable-work 边界先通过；旧 Mac 排除导出的架构断言被拒绝并按 L1/L2 修正。复跑架构与判断/交付/Context 关联 53 PASS。
- 构建、稳定 runtime、全 workspace 类型检查、源码质量通过。7 项导出退役反例全部被杀死；未改产品超时、覆盖阈值或 Windows 分母。
- 浏览器关联 8/8 PASS：真实桥接采集→REMEMBER→Cognition→Context→Hive 可见、原文保留/删除、远程授权、恢复重启，以及实际 Run Inspector 渲染确认与 feedback。
- 浏览器 R1 因构建回执过期被拒绝并中止，R2 因重新构建后缺少 stable-runtime 被拒绝；按真实构建 owner 补齐产物后 R3 通过。定向 mutation R1 缺少 pnpm script 环境入口，记前置失败；传入精确已验证入口后 R2 通过。旧失败日志保留，未冒充产品缺陷或 PASS。

本地代码候选提交是正式 Mac 门“干净精确提交 + 蓝图候选绑定”的执行前提，不表示完整验收已通过。后续完整门与原生结果另行记录。

原始日志以 gzip 无损保存，字节摘要见 [logs.json](logs.json)；压缩仅避免终端日志空白影响 Git 文本检查，不改写任何失败输出。

## Mac 原生跟进：分页重跑与 OpenCode 多调用根因

候选 `d787d9ee` / 蓝图 `150fa0aa` 的完整本地门17/17、性能16/16通过；普通4473 PASS/431条件跳过，浏览器129 PASS/9 Windows条件跳过。回执见 [native-followup](native-followup/full-r1-plan-receipt.json)，完整原始日志保存在本轮工作证据目录。

Mac R1为2格PASS、界面格FAIL、6格未运行，两个分页用例的Node侧route.fetch报ENOTFOUND。用户报告断网和关闭Codex；源码未变的关联重跑3/3通过，R2完整界面129/9通过。环境影响是合理解释，未证明唯一原因。R1失败保持原样。

Mac R2前6格通过，在Hermes新profile官方依赖准备超过30秒后停止。独立同命令计时23.9秒成功；不改正式预算，分段补跑Hermes29/31条件跳过、Cline43通过。OpenCode完整格34通过/1失败。未把这些结果标成九格全绿。专用系统对象均由执行器清理。

**A2：OpenCode把system transform误当作每轮单次调用。** 原生标题生成先消费Context引用，随后主回复拿不到Context；合成provider曾收到带Context请求，但用户终端输出无Context基线。最初SSE分隔符猜测经原始字节检查被否定，未改动夹具或弱化输出断言。新增重复调用单元回归在旧代码上稳定失败。

修复留在OpenCode插件：同一轮仅保存exact Core引用与已注入标记，每次transform都replay重验；首次成功才报handoff/通知；新用户轮次先移除旧引用，身份错误、拒绝、删除、失败及会话退役继续清理。删除“一次transform即永久消费引用”的路径，并合并原有两段相同的未消费处理。真实Core集成的旧“第二次为空”断言改为同轮精确重放，并验证撤权后第二次拒绝。无正文缓存、产品超时变更、新owner或重试循环。

修复后OpenCode全包28 PASS/4条件跳过、完整构建、类型检查通过；源码质量与最终原生/全量验收另行记录。旧候选通过不代签新候选。Windows原生继续暂缓，不push或切换真实主环境。

最终关联复跑28 PASS/4条件跳过；源码质量、类型检查和完整构建通过，diff检查与旧一次性路径复审完成。保留800行限制，未新增豁免。后续候选提交只为精确原生执行前提，完整验收尚待执行。

## 最终验收与试用判断

受测代码 `aab4aa97e88db46e981ad8c5561d096d8be21dd1` / tree `78f9992c9e19726f4223b3107b2d138186b79709`，蓝图输入 `2585356ecc96b2496b6c080eae241b6fe8bc1f04`；macOS 15.7.4 ARM64，参考 Node24.19.0/pnpm10.30.3。

- 完整本地门 **17/17 PASS，0 RED，0 BLOCKED**；性能 **16/16 PASS**。
- 普通测试 **4477 PASS / 431 条件 SKIP / 0 FAIL**；浏览器 **129 PASS / 9 Windows 条件 SKIP / 0 FAIL**；完整覆盖率及关键覆盖30个实际owner通过。
- 同一代码候选的完整 **Mac 9/9 PASS**，单次不中断运行；没有拼接旧候选或R1/R2格子。六原生Agent：Claude Code2.1.299、Codex0.162.1、OpenClaw2026.10.3、Hermes0.22.0、OpenCode1.19.0、Cline3.0.71。Hermes保留30秒准备预算；OpenCode保留授权/撤权两次实际CLI的provider输入与终端输出断言。
- 独立Keychain、launchd服务和临时根清理完成。原主checkout暂停差异sha256仍为 `f0835bbb26d3ff574a78471352df6d17294398c2ddb051b9c0563cd56e9e2a88`。

[机器汇总](final-verification.json)、[完整门](full-aab4-plan-receipt.json)、[性能](full-aab4-performance-receipt.json)、[Mac回执](macos-aab4-full-result.json)与[Mac原始日志](macos-aab4-full.log.gz)。完整日志、历次失败、浏览器与覆盖率回执归档在蓝图 `04-P6执行证据/P6-07/export-agent-chain-20261015`；压缩日志摘要指向原始字节，旧失败不改写。后继归档提交只修改文档，测试结果仍绑定上述代码SHA。

**判断：可以进入受控的个人Mac ARM64真实试用。** 先一个Agent、少量可恢复资料，逐项验证采集、检索、重启、撤权、删除、备份恢复，再扩大数据与自动学习用途。本轮没有执行安装切换或读取真实profile。Windows原生继续用户暂缓；macOS x64未实测。原生合成输出证明机制和可见通路，不证明真实模型采纳或用户收益；14自然日/100合资格任务仍需试用积累。尚不能据此宣称长期无人值守、全量资料托管或正式发布已具备完整证据。未合并main、push、cutover或release。
