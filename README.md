# Sapilume 代码仓库

> 当前状态：P1_F0_REVIEW_REMEDIATED / F0_WEB_A_PLUS_COMPLETE / F0_12_REVALIDATED / F1_00_VERIFIED / F1_01_VERIFIED / F1_02_VERIFIED / F1_03_VERIFIED / F1_04_IN_PROGRESS
> 产品阶段：F0-01—F0-12 与 F0 Web A+ 已实现并完成连片根因深审。P1-F1 核心认知闭环已获用户当前任务明确执行授权，按 F1-00—F1-11 串行推进；执行记录见 `docs/f1-execution-record.md`。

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
- `apps/control-center`：React + Vite 的 F0 Web A+ 总控；正式五路由、单一 Session snapshot owner、统一 typed client、晨光/月光与 Reduce Motion、诚实 Garden、Project/Agents/Data & Privacy/Settings/System、统一 Inspector、双语与可访问性均由可维护的 page/feature/design-system 边界承载；
- `db/migrations`：forward-only raw SQL migration；损坏的旧 UserControl 关联或完成态会整笔拒绝，不生成默认状态；F0-02 迁移建立 `uc_projects`、`uc_users.default_project_id` 与默认拒绝的 `dl_data_use_permissions`；F0-03 迁移建立 `uc_agent_registrations` 与 `uc_agent_connection_preferences`（同事务创建，缺半 fail-closed）；
- `tests/e2e`：Playwright 通过彼此独立的 Core、launcher 与 credential broker 进程，沿 CLI 的真实命令处理路径覆盖首次建议语言落库、重跑、稳定地址、Core 重启、Project 与 Agents 关键路径；浏览器只消费 Fake OS Adapter 发出的打开动作，不读取私有 credential。

F0-01 的长期 bootstrap credential 只由 Platform Adapter 的 `SecureCredentialStore` 持有；浏览器通过一次性 open ticket 换取显式 Web session Header，凭据保存在包含端口的同源 `localStorage`，可供稳定书签和同源多标签页使用，但不会像 Cookie 一样被浏览器自动发送到同主机的其他端口。产品路径不创建或读取旧 `control-center.bootstrap`。Core 在成功取得安全凭据后只精确 unlink 该旧目录项，异常文件类型 fail-closed。自动测试使用临时 data-dir 与内存 SecureCredentialStore，不触碰当前用户默认 Sapilume data-dir 或真实 Keychain。

F0-02 边界：UserControl 只写 `uc_*`，DataLifecycle 只写 `dl_*`；`UserControlAccessPort` 与 `DataEligibilityPort` 已建立，撤权以 generation 前瞻生效；尚无 consumer 的 RunStop、Deletion、LifecycleParticipant 与数据用途授权开关未创建（真实授权随 F1 consumer 开放）。

F0-03 边界：Catalog 只列 Codex；Registration（UserControl 持久身份）、Preference（用户期望）与 ObservedState（gateway 内存观测，不落库）三者分离；首次部署已检测且兼容才默认 ENABLED，之后任何同步/重启都不自动打开；IDE-only 报 INCOMPATIBLE 不伪报支持；probe 按 surface 隔离失败并按 best-surface 仲裁。读取 `~/.codex` 配置的 Plugin/Hook 探测归属 F0-04；Binding、AgentSession、`lag_*` 表、bridge 与 NeedsAttention 均不在本切片。

F0-04 边界：`packages/contracts` 只承载跨进程 wire 合同（当前 connector contract v8、runtime descriptor schema v2 与 Keychain service/account 命名）；`apps/codex-connector` 是两个无状态 bridge（`sapilume-codex --hook|--mcp`），不打开 SQLite、不持久化、stdout 只有 Hook 响应、永远 fail-open；插件安装/修复/卸载只走 `codex plugin marketplace add/remove` 与 `codex plugin add/remove` 官方命令，渲染绝对路径进 Sapilume 自有 marketplace 目录，不直接改 Codex 配置；插件探测纯文件只读（config.toml + cache），生产路径不 spawn codex；MCP 只暴露 content-free 的 `connector_status`，不是采集旁路。Hook codec 不读取或解析 transcript。非结束 Hook 只向 Core 注册经过正向验证的 Codex 宿主 PID + canonical start marker；bridge 同时接受 shell 保留和 shell `exec` 后 Codex 成为直接父进程两种真实拓扑，且只读 `pid/ppid/lstart/comm`，不读可能含 prompt 的 argv。Stop 永远只是 observation，不能由 `stop_hook_active`、quiet period 或 synthetic SessionEnd 猜结束。

F0-05 边界：`uc_local_agent_bindings` 只存 binding 元数据与 secret 的 SHA-256 指纹，secret 只存 Keychain、不进 URL/命令行/日志；`lag_agent_sessions` 存 generation 与 native session last-seen；bootstrap（InstallationBootstrapCredential）与 exchange（Binding token）分路，无全局 principal 总闸门；generation 只在 core 重启或 rebind 时递增，resume/compact/并发会话不递增；binding 建立经 per-agent 串行段防止并发首握分裂 Keychain 与 DB 指纹；secret 丢失或指纹失配自动修复，installation 冲突必须用户在 Control Center 确认 rebind；关闭开关只终止 session 与新交换，不发 RunStop、不删历史，重开免重绑；bridge 的 core kickstart 只有一次有界尝试。

F0-06 边界：exchange 边界是无正文的 preflight（bridge 在提取/规范化/哈希/持久化任何正文前先问资格），拒绝不留 turn identity/正文/digest/可逆摘要；内容事件缺 native turn id 直接 CODEX_NATIVE_TURN_ID_MISSING；ProjectResolution 只认显式 native-session/cwd 映射与 registration 默认项目，冲突即 AMBIGUOUS、无映射无默认即 UNBOUND，悬挂默认 fail-closed 不 fallback；PROJECT_AMBIGUOUS/PROJECT_UNBOUND 由 core 注册表提供双语文案并经 Hook systemMessage 告知用户；目录映射经全守卫浏览器路由与 Agents 行管理（native_session 映射的 UI 归属后续切片）；GapMarker 有界轮转且无正文，`sapilume doctor` 离线可读。

F0-07 边界：`ConnectorTurn` 是 installation/native session/native turn/Project/permission/deletion/Stop 序号的唯一 owner；`se_*`（Source/SourceRevision/ContentObject）归 SourceEvidence，`lag_connector_inbox` 本身就是短期耐久 acceptance 与重试 owner，`dl_deletion_*`/`dl_lifecycle_*` 归 DataLifecycle。不存在复制 Inbox 状态的 `app_durable_jobs` 第二状态机。acceptance 与 turn/Stop 序号在一个事务内冻结，drain 在同事务内复查 deletion barrier；撤权前瞻（撤权前已接受可排空、之后拒绝）；tombstone 阻止迟到正文复活；SourceEvidence 在短期 Inbox receipt 清理后继续拥有长期幂等；Stop identity 绑定 bridge request，`stop_cycle` 由 ConnectorTurn 单调分配；payload 在 commit/discard/终态即清，Inbox 不成第二正文库。

F0-08 边界：`ar_*` 归 AgentRuntime；RunCoordinationRecord 只在 CONTEXT_DELIVERY 获准时创建，capture-only 或双关闭的 turn 不留持久元数据；Context seam 使用判别联合和跨字段 schema 约束 content/identity/outcome（F0 为空，F1 接 Context owner 不改 Hook）；构建先完成、run+receipt 单事务落库、并发输家读冻结结果；撤权后重放返回冻结结果（前瞻不追溯）；RunStop 返回 UNSUPPORTED_BY_CONNECTOR 真实能力限制并落记录；删除 source 经 LifecycleParticipant 传播到 ar_*。

F0-09 边界：`app_activity_log`/`app_needs_attention` 是支持层（最小摘要、无正文无秘密、保留上限 1000）；GapMarker 启动时投影为 Needs Attention（逐行容错、rename-aside 原子化、成功握手后自动 resolve）；`sapilume doctor` 离线报告进程/端口/插件/GapMarker 且不开 SQLite；`sapilume open` 失败时输出完整 doctor 报告；Diagnostics/Needs Attention 区收口、Agents 区提供重新检测与目录映射；插件 repair 编排只经隔离 CODEX_HOME 测试，真实 profile 安装动作留 F0-12；所有 reason/issue code 有双语文本、影响与首选动作。

F0-10 边界：备份为 AES-256-GCM 整体加密归档（密钥只在本机 Keychain 固定 account，Binding/Web secret 永不入归档）；快照经 VACUUM 物理清除已删正文；恢复先 staging 校验（格式/密钥/完整性/schema 版本）并把旧 schema 迁移到当前，再在同步临界区内合并当前安全状态（权限以当前库为准、删除屏障取 MAX、tombstone 并集、installation/settings/web session 以当前为准）；当前库不可读时必须显式确认 `RESTORE_MAY_REINTRODUCE_OLD_DATA` 且恢复为默认拒绝；文件切换经 adoptStagedDatabase 内聚回滚，启动时恢复崩溃窗口并清扫 scratch；托管备份轮转有界；CLI `restore` 覆盖 core 无法启动的离线路径。

F0-11 边界：macOS 参考安装布局全部绝对路径；LaunchAgent 只经 `launchctl bootstrap/bootout` 管理（plist 0700/0600），Plugin/Marketplace 只经官方 Codex CLI 注册与移除；external change inventory 逐项记录精确对象与恢复动作（中途崩溃经 probe 补记）；installer/repair/uninstall 编排均有对偶，卸载不删除用户数据目录；健康等待比对 launchd pid 与 runtime 描述符 pid，外部 core 占用时明确报错；`repair` 即使发现 plist/路径未漂移，也会在确认健康 Core 确属该 LaunchAgent 后 kickstart 一次，使可变 runtime 文件的修复真正进入运行进程；若本次已重装 LaunchAgent 则不重复重启。

F0-12 边界：当前用户真实 profile、`com.sapilume.core` LaunchAgent、确定性 Keychain account 与保留的数据目录已按授权完成复验。真实 `codex exec` 0.146.0 不发 SessionEnd，Core 因此拥有有界、内存态、批量 `ps` 的精确宿主退出观察；真实 SessionEnd 到达时撤销 watch，宿主退出只关闭仍活跃的对应 native session。watcher 故障只在连续故障期内去重，持久投影失败会重试，完整健康轮次或最后一个 watch 被真实 SessionEnd 撤销后结束故障期；后续同类故障会重新进入 Needs Attention。当前参考机已观察同一次普通受信任 ephemeral 执行的 active native ref `0 → 1 → 0`，doctor 无新增 GapMarker，watcher failure 为 0；数据用途保持 revoked generation 1，Project/Source/Revision/Inbox/Tombstone 均为 0。F0 Web 五路由、真实 Chrome 150% 缩放及跨页/重启串联 27/27 通过；最终单元/集成为 571/571。证据与历史性能基线见 `docs/f0-local-acceptance-2026-08-05.md`。

F1-01 边界：通用 Source（`source_kind` + 不透明 lineage key）与 ConnectorTurn 事实分离到 `se_conversation_sources`；每条已提交 revision 形成一个 Evidence（USER/AGENT_GENERATED，Stop 永不成为用户陈述）与覆盖完整正文的 canonical UTF-8 半开字节 span（quote SHA-256 读取时逐字节复核，UTF-16 offset 不能冒充）；Project 是采集时事实：旧行由现代引用共同校验、缺失侧经仍存 Inbox receipt 交叉证据回填，无法唯一回填即 `LEGACY_PROJECT_UNRESOLVED`（可读但 eligibleForCognition/Context=false），跨 Project lineage 拆分并以 `se_source_aliases` 保留旧身份，绝不猜默认 Project；SourceEvidence 公开入口为 `captureConversation` 与 `read(EXACT_SPANS|AROUND_REVISION|AFTER_COVERAGE)`，Gateway 经 `application/source-ingestion` 提交，旧 conversation-only 写入口已删除。文件导入、模型、Cognition 与 Context 尚不可用（后续切片）。

F1-02 边界：DataUsePermission 从全局开关深化为 scoped grant（`dl_data_use_grants` + 每用途 generation epoch `dl_data_use_generations`），四种用途（对话采集/Context 提供/手动文件导入/认知模型处理）独立、默认拒绝；检查同时匹配 use kind/user/可选 Agent/Project/Source/operation/processing location/provider/profile generation，无匹配即拒，grant 集合变化递增该用途 epoch，DeletionGeneration 是独立计数器且删除 barrier 无条件优先；F0 granted 行迁为 user-wide active grant、revoked 行无 active grant，`dl_data_use_permissions` 旧表与旧写路径已删除。Connector contract 原子升级到 v9：handshake 不再复制全局 `dataUses`，preflight/exchange 每次由 Core 以完整 scope 判权，bridge 不缓存资格。手动文件导入经 `POST /api/v1/sources/files`（Session Header+CSRF+Project+importRequestId+mode+`@fastify/multipart` 有界流式），只收 UTF-8 `.txt`/`.md`、≤生效上限（默认 10 MiB），只去 BOM 其他字节不动，原始与 canonical digest/byte length/transform code 入 `se_file_sources`，路径不落库不写日志；点击导入即创建 operation-scoped grant，同一 importRequestId 重放返回同一 Source，同 bytes 不同请求共享 content object 但保留两个 Source；`IMPORT_AND_DISTILL` 返回 `MODEL_PIPELINE_NOT_AVAILABLE` 且不创建假 MODEL work。ConfigurationCatalog（typed composition facade，无万能 setter）本切片只登记 `file.max_size_mib`，响应含 saved/effective/default/unit/range/hard boundary/owner/apply mode/revision，expected revision + owner typed command 原子保存，失败保留旧 effective 并记录无正文 revision。LLM candidate profile 可创建/编辑但不能未 smoke 激活（F1-04），secret 只进 SecureCredentialStore，SQLite 只存 credential ref/fingerprint。backup/restore 同切片改为 scoped grants + per-use generation：current grant 集合替换 staging（引用悬挂的 grant 直接丢弃并再推进 epoch）、每 use kind 取更强 generation、revoked/无 active grant 不被旧 backup 扩大、current 不可读时 staging 每用途取高于 backup 最大值的新 generation 且 active grant 集合为空。Settings 与 Data & Privacy 只呈现真实可用的 grant/config/profile candidate，无 Embedding/Reranker 控件。模型处理、cognition、Context 与 IMPORT_AND_DISTILL 尚不可用（后续切片）。

F1-03 边界：owner-local durable work 收口为三条调度 lane——CAPTURE（`lag_connector_inbox` 自身是真值）、MODEL（`cg_operations`，本切片尚无 consumer，registry 为空且无空表假 handler）、MAINTENANCE（`dl_lifecycle_operations` 与各投影 owner receipt）；Support runner 只经 `OwnerWorkParticipant` port（claimDue/renew/execute/failClaim）推进 owner 状态，`OwnerWorkClaim` 只含 owner/opaque work ID/claim token/lease/deadline，不复制正文、业务状态、grant 副本或第二 receipt，不存在通用 job 表或第二状态机。ConnectorInbox 全部状态迁移改为 claim token 原子 CAS，业务结果与 complete/retry/terminal 由 owner 在同一事务提交，成功返回时仍为 running 属 invariant failure；重启只在 CoreStack 重建时回收过期 lease，错误/过期 token 不得续租、完成或失败其他 claim。三 lane 独立 timer/AbortController/concurrency（MODEL 固定 1），一个 lane 异常不停止另两个 lane。`LifecycleOperation` 前向演进为通用代数：`DELETE_SOURCE` 只接受 `SOURCE_ID` + canonical source_id 并拥有 DeletionGeneration/Tombstone，`REVOKE_USE` 只接受 `DATA_USE_SCOPE` 且只递增 permission generation 不创建 tombstone；`FORGET/CORRECT/CHANGE_SCOPE` 是 Cognition command（后续切片），绝不创建 LifecycleOperation；旧 `TURN_SCOPED/LEGACY_UNSCOPED` 复合 target key 原样保留并继续由 `sourceTargetKey` 解析，可一一映射的旧 tombstone 只另写 `se_source_aliases` reference，不猜 source_id。`composition/core-stack.ts` 是所有 DB-bound owner 的唯一重建函数，初次启动、atomic restore switch 后与 staging reconciliation 使用同一 `lifecycle-participant-registry`（connector-capture/agent-runtime/source-evidence/DataLifecycle 四真实 participant）；`composition/deletion-projection.ts` 固定 array 与 backup/restore 的跨域清理 SQL 已删除。文件 Source 删除、REVOKE_USE 生产路径与 Cognition command 尚不可用（后续切片）。

F1-04 边界：Cognition 在 `modules/cognition/cognition-model-port.ts` 定义 CognitionModelPort（不含厂商 SDK 类型），首个生产实现是 `adapters/cognition-model/openai-compatible-adapter.ts`：profile 保存完整 `/v1/chat/completions` URL（拒绝 query/fragment/userinfo），`localhost`/`127.0.0.1`/`::1` literal 为 LOCAL、其他一律 REMOTE 且只允许 HTTPS；非流式 POST（`model`/`messages`/`response_format.type=json_schema`/temperature=0/`max_tokens`=声明输出预算），只读 `choices[0].message.content`，先 JSON parse 再 Zod 校验 batch 并做引用窗口检查（模型只可引用请求列出的 span/revision ID）；只有 profile 引用 credential 时才发 `Authorization: Bearer`，secret 只在 SecureCredentialStore，错误对象不含 prompt/model body；`redirect: 'manual'` 不跟随 redirect，无 provider/external Agent fallback；一次逻辑调用共用 3 次 outbound 总预算、repair 最多 1 次并计入，429/408/5xx/网络中断/deadline 是有界 transient（operation owner 统一 retry），其他 4xx 与非法输出是明确失败。profile 状态机 `CANDIDATE_UNVERIFIED → VERIFIED → ACTIVE` 落在 0020 表契约（无新 migration）：smoke 只发内置合成 span/revision 文本，成功写 verification receipt（state=verified、generation CAS、smoke timestamp 存 `updated_at_ms`、capability 由同 generation 声明预算派生），不递增 generation；任一可编辑字段变化回到 unverified 且 generation+1；activation 只检查 generation/同 generation receipt/AUTO capability floor（`min(16384, context−1024−2048) ≥ 512`，否则 `MODEL_CONTEXT_CAPABILITY_INSUFFICIENT`），CAS 保证 exactly one active，失败保留旧 active，不创建 DataUse grant；REMOTE active 无精确 grant 时提示 `MODEL_PERMISSION_REQUIRED`。ConfigurationCatalog 同切片注册并真实消费 `cognition.model.timeout_ms`（1000—120000，hard 120000，NEXT_OPERATION），adapter 每次调用读有效值。S-4 闭合：model-processing grant 必须命名精确 processingLocation/providerId（=profile identity）/profileGeneration 且与当前 profile 真值一致，通配或失配在 route 层拒绝；S-5 闭合：ProfileFingerprintPort 已在 composition 接线。Settings 模型卡真实走通 candidate→smoke→activate（3px sky 语义条 + 文字/图标状态），错误就地显示，secret 不回显，REMOTE grant 可一键精确授予，无 Embedding/Reranker 控件。本切片以本地 contract server 证明 wire（合成输入）；真实 endpoint 验收、真实 MODEL work（`cg_operations`/MODEL participant）与 Cognition 真值属 F1-05/F1-11。

F0-01—F0-12 的现代码与当前参考机验收均已收口；F0 不代表 Cognition/自动蒸馏/用户文件/多类型 Agent/Windows 安装已实现。

开始任何实现前，完整阅读：

1. `/Users/zhuwei/Desktop/sapilume系统蓝图/README.md`
2. `/Users/zhuwei/Desktop/sapilume系统蓝图/AGENTS.md`
3. `/Users/zhuwei/Desktop/sapilume系统蓝图/00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md`
4. `/Users/zhuwei/Desktop/sapilume系统蓝图/CONTEXT.md`
5. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-04-Sapilume完整系统设计-v1.md`
6. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-04-Sapilume完整能力与阶段路线图-v1.md`
7. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-05-Sapilume-Web统一设计系统与三认知空间详细设计-v1.md`
8. `/Users/zhuwei/Desktop/sapilume系统蓝图/02-P1详细设计/2026-08-04-Sapilume-P1-F0-Codex-Connector详细设计-v1.md`
9. `/Users/zhuwei/Desktop/sapilume系统蓝图/02-P1详细设计/2026-08-05-Sapilume-P1-F1核心认知闭环详细设计-v1.md`
10. `/Users/zhuwei/Desktop/sapilume系统蓝图/03-P1实施计划/2026-08-06-Sapilume-P1-F1实施计划-v1.md`
11. 本仓库 `AGENTS.md`、`docs/f0-local-acceptance-2026-08-05.md`、`docs/f1-execution-record.md`、实际源码、migration 和测试。

每个切片完成后更新本文件的状态行与内容清单。
