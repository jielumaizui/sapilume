# Sapilume 代码仓库

> 当前状态：P1_F0_COMPLETE / F0_12_DONE
> 产品阶段：P1-F0 计划已经用户确认；F0-01（双语 Control Center 底座）、F0-02（Project 与默认拒绝数据用途）、F0-03（SupportedAgentCatalog 与 Codex 探测）、F0-04（Codex Plugin 与无状态 bridges）、F0-05（Binding、AgentSession 与自动重连）、F0-06（默认拒绝 Hook 边界与 ProjectResolution）、F0-07（授权事件从 Inbox 到 SourceEvidence）、F0-08（AgentRuntime 空 Context seam 与 RunStop 边界）、F0-09（可离线运行的诊断与修复）、F0-10（加密的同机备份与原子恢复）、F0-11（安装器与可恢复卸载，仅隔离环境）与 F0-12（当前用户环境验收）已完成；F0 退出条件全部满足，可进入 P1-F1

## 普通使用说明

- 安装：`node apps/core/dist/main.js install`（注册 Codex 插件、加载 LaunchAgent、首次自动打开一次 Control Center；Hook 信任在 Codex 官方交互中完成一次）。
- 打开：`node apps/core/dist/main.js open`（浏览器打开稳定本机地址，可收藏）。
- 诊断：`node apps/core/dist/main.js doctor`（离线可读）。
- 备份/恢复：Control Center「数据与隐私 → 备份与恢复」区；core 无法启动时用 `node apps/core/dist/main.js restore --backup FILE [--confirm-reintroduce-old-data]`。
- 修复：`node apps/core/dist/main.js repair`；卸载：`node apps/core/dist/main.js uninstall`（保留用户数据目录）。
- 本机验收基线与 F1 输入见 `docs/f0-local-acceptance-2026-08-05.md`。

本目录是 Sapilume 产品代码的独立本地 Git 仓库。架构、完整系统设计、路线图、P1-F0 Connector 详细设计和实施计划不复制到这里，其权威版本位于：

`/Users/zhuwei/Desktop/sapilume系统蓝图`

当前仓库内容：

- `apps/core`：唯一常驻有状态进程（Fastify loopback、SQLite 私有 Adapter、UserControl 模块与 DataLifecycle 模块、LocalAgentGateway 应用网关、浏览器 session/CSRF/Host-Origin、持久端口、SecureCredentialStore/macOS Keychain 与公共 launcher composition）；
- `apps/control-center`：React + Vite 静态双语界面（收藏建议首屏、服务端权威可续接引导、语言切换与动态文档语言、Project 创建/重命名/选择、只读的默认拒绝数据用途展示、Agents 接入开关与观测状态/reason-action 展示）；
- `db/migrations`：forward-only raw SQL migration；损坏的旧 UserControl 关联或完成态会整笔拒绝，不生成默认状态；F0-02 迁移建立 `uc_projects`、`uc_users.default_project_id` 与默认拒绝的 `dl_data_use_permissions`；F0-03 迁移建立 `uc_agent_registrations` 与 `uc_agent_connection_preferences`（同事务创建，缺半 fail-closed）；
- `tests/e2e`：Playwright 通过彼此独立的 Core、launcher 与 credential broker 进程，沿 CLI 的真实命令处理路径覆盖首次建议语言落库、重跑、稳定地址、Core 重启、Project 与 Agents 关键路径；浏览器只消费 Fake OS Adapter 发出的打开动作，不读取私有 credential。

F0-01 的长期 bootstrap credential 只由 Platform Adapter 的 `SecureCredentialStore` 持有；产品路径不创建或读取旧 `control-center.bootstrap`。Core 在成功取得安全凭据后只精确 unlink 该旧目录项，异常文件类型 fail-closed。自动测试使用临时 data-dir 与内存 SecureCredentialStore，不触碰当前用户默认 Sapilume data-dir 或真实 Keychain。

F0-02 边界：UserControl 只写 `uc_*`，DataLifecycle 只写 `dl_*`；`UserControlAccessPort` 与 `DataEligibilityPort` 已建立，撤权以 generation 前瞻生效；尚无 consumer 的 RunStop、Deletion、LifecycleParticipant 与数据用途授权开关未创建（真实授权随 F1 consumer 开放）。

F0-03 边界：Catalog 只列 Codex；Registration（UserControl 持久身份）、Preference（用户期望）与 ObservedState（gateway 内存观测，不落库）三者分离；首次部署已检测且兼容才默认 ENABLED，之后任何同步/重启都不自动打开；IDE-only 报 INCOMPATIBLE 不伪报支持；probe 按 surface 隔离失败并按 best-surface 仲裁。读取 `~/.codex` 配置的 Plugin/Hook 探测归属 F0-04；Binding、AgentSession、`lag_*` 表、bridge 与 NeedsAttention 均不在本切片。

F0-04 边界：`packages/contracts` 只承载跨进程 wire 合同（connector status、runtime descriptor、合同版本 v2 与 Keychain service 命名）；`apps/codex-connector` 是两个无状态 bridge（`sapilume-codex --hook|--mcp`），不打开 SQLite、不持久化、stdout 只有 Hook 响应、永远 fail-open；插件安装/修复/卸载只走 `codex plugin marketplace add/remove` 与 `codex plugin add/remove` 官方命令，渲染绝对路径进 Sapilume 自有 marketplace 目录，不直接改 Codex 配置；插件探测纯文件只读（config.toml + cache），生产路径不 spawn codex；MCP 只暴露 content-free 的 `connector_status`，不是采集旁路；安装/修复动作不进 UI，真实 profile 改动留 F0-12。已核实事实：Hook schema 无稳定 invocation/retry identity（同进程重试幂等、新 invocation 新 observation，codec 已固化）；CLI 内容事件带稳定 session_id/turn_id（真实 payload fixture）；未信任 Hook 被 Codex 跳过、一次性 bypass 可运行（行为测试实证）；`.mcp.json` 不展开环境变量；插件 hooks.json 不接受顶层 description。留 F0-12 验收：Stop/SessionEnd 真实 payload、桌面端 payload 核实、信任持久化（普通重启不重问、Hook 定义变化后重新信任）。

F0-05 边界：`uc_local_agent_bindings` 只存 binding 元数据与 secret 的 SHA-256 指纹，secret 只存 Keychain、不进 URL/命令行/日志；`lag_agent_sessions` 存 generation 与 native session last-seen；bootstrap（InstallationBootstrapCredential）与 exchange（Binding token）分路，无全局 principal 总闸门；generation 只在 core 重启或 rebind 时递增，resume/compact/并发会话不递增；binding 建立经 per-agent 串行段防止并发首握分裂 Keychain 与 DB 指纹；secret 丢失或指纹失配自动修复，installation 冲突必须用户在 Control Center 确认 rebind；关闭开关只终止 session 与新交换，不发 RunStop、不删历史，重开免重绑；bridge 的 core kickstart 只有一次有界尝试。

F0-06 边界：exchange 边界是无正文的 preflight（bridge 在提取/规范化/哈希/持久化任何正文前先问资格），拒绝不留 turn identity/正文/digest/可逆摘要；内容事件缺 native turn id 直接 CODEX_NATIVE_TURN_ID_MISSING；ProjectResolution 只认显式 native-session/cwd 映射与 registration 默认项目，冲突即 AMBIGUOUS、无映射无默认即 UNBOUND，悬挂默认 fail-closed 不 fallback；PROJECT_AMBIGUOUS/PROJECT_UNBOUND 由 core 注册表提供双语文案并经 Hook systemMessage 告知用户；目录映射经全守卫浏览器路由与 Agents 行管理（native_session 映射的 UI 归属后续切片）；GapMarker 有界轮转且无正文，`sapilume doctor` 离线可读；本切片无 Inbox/SourceEvidence 表（F0-07 接通），合同版本 v3。

F0-07 边界：`se_*`（Source/SourceRevision/ContentObject）归 SourceEvidence、`lag_connector_inbox` 归 gateway、`dl_deletion_*` 归 DataLifecycle、`app_durable_jobs` 归支持层，互不跨表写；acceptance 与 durable job 同事务，drain 在同事务内复查 deletion barrier；撤权前瞻（撤权前已接受可排空、之后拒绝）；tombstone 按 deletion generation 阻止迟到正文复活（含未 drain 与崩溃窗口），删除后真正的新事件进入新 source generation；digest 带 `sha256:` 版本前缀；stop_cycle 按全状态 MAX+1 分配；backpressure 按字节有界；payload 在 commit/discard/终态即清，Inbox 不成第二正文库；bridge 只在 preflight captureEligible 时发送正文，非接受写无正文 GapMarker；合同版本 v4。

F0-08 边界：`ar_*` 归 AgentRuntime；RunCoordinationRecord 只在 CONTEXT_DELIVERY 获准时创建，capture-only 或双关闭的 turn 不留持久元数据；Context seam 的 content 全链路接通（F0 恒 null，F1 接 Context owner 不改 Hook）；构建先完成、run+receipt 单事务落库、并发输家读冻结结果；撤权后重放返回冻结结果（前瞻不追溯）；RunStop 返回 UNSUPPORTED_BY_CONNECTOR 真实能力限制并落记录；删除 source 经 LifecycleParticipant 传播到 ar_*；合同版本 v5。

F0-09 边界：`app_activity_log`/`app_needs_attention` 是支持层（最小摘要、无正文无秘密、保留上限 1000）；GapMarker 启动时投影为 Needs Attention（逐行容错、rename-aside 原子化、成功握手后自动 resolve）；`sapilume doctor` 离线报告进程/端口/插件/GapMarker 且不开 SQLite；`sapilume open` 失败时输出完整 doctor 报告；Diagnostics/Needs Attention 区收口、Agents 区提供重新检测与目录映射；插件 repair 编排只经隔离 CODEX_HOME 测试，真实 profile 安装动作留 F0-12；所有 reason/issue code 有双语文本、影响与首选动作。

F0-10 边界：备份为 AES-256-GCM 整体加密归档（密钥只在本机 Keychain 固定 account，Binding/Web secret 永不入归档）；快照经 VACUUM 物理清除已删正文；恢复先 staging 校验（格式/密钥/完整性/schema 版本）并把旧 schema 迁移到当前，再在同步临界区内合并当前安全状态（权限以当前库为准、删除屏障取 MAX、tombstone 并集、installation/settings/web session 以当前为准）；当前库不可读时必须显式确认 `RESTORE_MAY_REINTRODUCE_OLD_DATA` 且恢复为默认拒绝；文件切换经 adoptStagedDatabase 内聚回滚，启动时恢复崩溃窗口并清扫 scratch；托管备份轮转有界；CLI `restore` 覆盖 core 无法启动的离线路径。

F0-11 边界：macOS 参考安装布局全部绝对路径；LaunchAgent 只经 `launchctl bootstrap/bootout` 管理（plist 0700/0600），Plugin/Marketplace 只经官方 Codex CLI 注册与移除；external change inventory 逐项记录精确对象与恢复动作（中途崩溃经 probe 补记）；installer/repair/uninstall 编排均有对偶，卸载不删除用户数据目录；健康等待比对 launchd pid 与 runtime 描述符 pid，外部 core 占用时明确报错；首次自动打开由 core 自身的设置标记唯一承载；真实 launchd 以唯一测试标签验证加载/杀后重生/卸载无残留，测试只用隔离 home 与 CODEX_HOME。

F0-12 边界：真实 profile 与启动项已按已批准计划注册；验收证据与性能基线见 `docs/f0-local-acceptance-2026-08-05.md`；真实用户数据权限全程保持关闭；验收修复了 Keychain 空密码（两行 stdin + 回读验证 + 失败自清）与 launchd PATH 下 CLI 探测（绝对候选 + 经当前 Node 运行符号链接 JS 入口，候选可注入）两个真实缺陷；Hook 信任持久化由用户在 Codex 官方交互完成（一次性 bypass 仅用于合成验收会话）。

F0-01—F0-12 已完成；F0 不代表 Cognition/自动蒸馏/用户文件/多类型 Agent/Windows 安装已实现。

开始任何实现前，完整阅读：

1. `/Users/zhuwei/Desktop/sapilume系统蓝图/README.md`
2. `/Users/zhuwei/Desktop/sapilume系统蓝图/AGENTS.md`
3. `/Users/zhuwei/Desktop/sapilume系统蓝图/00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md`
4. `/Users/zhuwei/Desktop/sapilume系统蓝图/CONTEXT.md`
5. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-04-Sapilume完整系统设计-v1.md`
6. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-04-Sapilume完整能力与阶段路线图-v1.md`
7. `/Users/zhuwei/Desktop/sapilume系统蓝图/02-P1详细设计/2026-08-04-Sapilume-P1-F0-Codex-Connector详细设计-v1.md`
8. `/Users/zhuwei/Desktop/sapilume系统蓝图/03-P1实施计划/2026-08-04-Sapilume-P1-F0实施计划-v1.md`
9. 用户交给执行 Agent 的桌面交接文档。

每个切片完成后更新本文件的状态行与内容清单。
