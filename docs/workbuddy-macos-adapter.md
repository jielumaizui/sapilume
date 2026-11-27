# WorkBuddy 原生适配器实施边界

当前本地实现包含 macOS 和 Windows x64 的原生 Hook/MCP、Core provider、公开转录历史 reader，以及安装、修复和卸载。目录证据为 `IMPLEMENTED_VERIFICATION_PENDING`。默认关闭接入，启用后按用途授权。桌面和各平台的验收范围见文末记录。[Agent 目录](../apps/core/src/modules/user-control/agent-catalog.ts) · [WorkBuddy Core 适配](../apps/core/src/adapters/workbuddy) · [WorkBuddy 连接器](../apps/workbuddy-connector)

## 原文与落盘时序

`UserPromptSubmit` 在原生用户记录写入前执行。适配器先解析 session/generation 等路由字段，Context 预检通过后才解码任务文本并交付 INITIAL；不将 Hook 中可能丢失换行的 prompt 当作原文。输出成功后报告 handoff。输出中包含 Core 返回的 runId、baseExposureId，供同轮原生 MCP 刷新使用。

`Stop` 读取已发布的用户原文；`FinalStop` 读取同轮所有可用 assistant 原文。读取竞争只在这些发布后入口有界重试，每次后续读取前重新预检权限；不会在 Submit 等待尚未发布的记录。转换成字符串之前，原生文件 owner 拒绝损坏 UTF-8；同尺寸并发改写也不能当作稳定快照。保真起点是 WorkBuddy 已提交的公开原文。

`SubagentStart` 不读取尚未发布的文件。`SubagentStop` 按原生 agent_id 定位父会话下的公开子任务文件，从记录读取真实子 session/request 和 rootRequestId；文件名不是子 session ID。先接受已经发布的父 USER，再将委派输入与回复作为 AGENT_GENERATED 归入父 Run，保留各自原生身份。委派输入不能成为 USER 来源，子任务结束不关闭父 Run。

消息级身份由 Connector V17 的 nullable nativeEvent 表达；共享 schema 0072 在原有轮次维度上增加原生 session/turn/message 键。其他现役 producer 显式发送 null，旧 wire 不再接受。原文、身份、不可变 cut 与序列高水位在升级中保留；不拼接多条 assistant，也不覆盖先前消息。重复 Hook 与历史回填复用同一 SourceEvidence 去重 owner。

读取前及逐条发送前经过 Core 预检。已接受事件按现有合同排空；新轮次撤权后不能读取。删除屏障优先于重放资格。只有父 `FinalStop` 的 `completed` 可以声明完成；未知、失败或断连不推导成功。文件未稳定、身份/来源变化明确报告缺口。

历史 discovery 只枚举公开 projects 文件名，原文按 exact session/range 打开。reader 保留换行、缩进和 Unicode，以及子任务内部的原生先后顺序；排除系统模板、压缩摘要和推理。缺失、非文本、歧义包络、断裂父链或退役分支有明确 fidelity/原因，不用摘要替代。已经枚举到的子文件在读取前消失必须报错，不能将其当作没有子任务并报告 ORIGINAL_COMPLETE。历史授权、分页、快照、导入仍由 SourceEvidence 管理。

## MCP Context 与平台兼容

MCP 提供连接状态和 `request_run_context`。首次写入声明后，已打开的 WorkBuddy 需要在原生 MCP 管理器重新加载配置（或重启），并由用户信任该条目；声明文件存在不等于桌面已连接，安装代码不伪造原生信任。模型参数只能指定 Core 返回的 Run/Exposure、请求 UUID 和 query；原生 `_meta` 提供 session/request，Core 核验与目标 Run 的精确绑定后，继续执行权限、刷新预算、baseExposure、RunStop 与删除检查。不查“最近 Run”，不从模型参数接受原生身份。未配置可用 Context 服务时返回 UNAVAILABLE，不能作为非空 Context 成功证据。

子任务以自己的原生 session/request 和自己的 query 调用同一 MCP。Core 先核验父 Run、当前连接和 Context 权限，再由 WorkBuddy adapter 在父公开会话目录下有界校验委派记录的子 session、conversationRequestId 与 rootRequestId。只解析路由元数据，不解码正文、采集内容或另建 Run。缺失、未落盘、重复/歧义、压缩记录和身份不符都拒绝；请求指纹包含子调用者身份，父任务或其他子任务不能冒用同一请求 UUID 取得重放结果。

“子任务独立 Context”是子任务实际发起自己的查询并得到新 pack/exposure；它仍归属父 USER 的 TURN_BOUNDED Run，沿用同一权限、最新 baseExposure、刷新预算、RunStop 与 Delete 规则。并行子任务不能各自分叉 exposure 链；后续调用须接续最近成功返回的 exposure，冲突必须显式处理。SubagentStart 返回的 additionalContext 在本轮观察版本未被原生 runtime 消费，不以该入口声称自动注入成功。

WorkBuddy 版本只作检测和证据元数据，没有精确版本白名单或版本上限。未知无关字段可通过；必需身份、来源或终态语义改变时明确失败。目录中的观察版本不保证任意未来版本。

Mac 使用 bundle identity 与 POSIX Hook；Windows 使用应用元数据探测、原生 PowerShell Hook（路径按字面量引用）和共享 stdio MCP/原文 codec。Windows x64 实机验证仍未运行，Mac 上的 Windows 分支单测不能代签。新 UTF-8 验证由两个原生平台复用。

## 安装、升级、修复和卸载

三个生命周期效果由现有生产 registry 管理：Hook、安装身份和 MCP 声明。重复安装幂等；缺失 Hook 事件、MCP 声明或身份可由原 owner 修复。部分 Hook 或声明丢失但原生信任仍在的 MCP，其修复前状态可持久化并精确回滚；回滚发现文件并发变化时拒绝覆盖。刷新已有定义或桥接资产走已安装 active pair 的 `repair` 入口，核对旧回执后使用该 active pair 的资产，中断后仍从同一入口接续。产品 `upgrade --plan` 只读预览。修复保持同名外来 MCP 和无法证明归属的配置。

卸载仅删除本适配器命令、身份和保留名称下的 MCP/信任项，保留其他 Hook、MCP 和未知设置。原生信任仍需 WorkBuddy 自己完成。适配器效果验收与整个 Sapilume 的签名安装包、launchd/Windows 服务、发布及实机平台验收分别结算。

## Owner 与旧路径清理

| Owner | 消费者与变化 |
| --- | --- |
| `apps/workbuddy-connector` | 无状态原生 Hook/MCP，直接调用共享 Core HTTP client |
| `packages/agent-connector-bridge/src/workbuddy-*` | Hook 与 history 共用 codec、exact public transcript 读取 |
| `packages/agent-connector-bridge/native` | Mac/Windows 原生稳定文件读取与严格 UTF-8 |
| `apps/core/src/adapters/workbuddy` | probe、provider、history、安装/修复/卸载 |
| Connector contracts / ingress / Context exchange | V17 消息身份，原生 session/request 绑定刷新 |
| SourceEvidence / SQLite 0072 | 消息去重、不可变原文、历史回填、同轮消息集合及精确引用 |
| Core composition / build generation | 两平台注册、历史路由、显式 absent 测试 probe 和生命周期效果 |

本片删除原先的“多 assistant 不支持”和“子任务不支持”路径，移除每轮最多两条事实的查询假设。P5 的“上一条回复”仍选同轮最后一条父 assistant，委派输入不能被提升为用户或父回复。未新增领域模块、数据库 owner、通用持久化 job、私有聊天 DB reader 或产品 wrapper/fallback。测试目录中的隐私 guard 仅限制正式验收访问合成会话，原生字节原样交给产品 bridge，不作为生产接入路径。

## 验证入口

按[开发指南](development.md)先构建，再验证全部 Connector、WorkBuddy Hook/MCP、Core WorkBuddy 联调、0072 升级/回滚/高水位、Source 历史与对话 cut、目录/安装生命周期，以及受影响共享契约。普通测试只用临时 profile、内存凭据和显式 absent probes。真实 Keychain、桌面和平台证据分别报告；与性能采样协调独占窗口。

WorkBuddy 源码已归并至本地 main。既有 macOS 九单元和 Windows x64 八单元验证入口覆盖先前六个 Agent，WorkBuddy 的原生验收单独结算。macOS 桌面、Context 和适配器生命周期的回执各自绑定原隔离候选，Windows x64 实机验证仍待完成。[macOS 施工记录](p6-execution-record.md#2026-11-13-workbuddy-mac-剩余验收施工) · [本地归并记录](p6-execution-record.md#2026-11-15-workbuddy-本地分支归并)
