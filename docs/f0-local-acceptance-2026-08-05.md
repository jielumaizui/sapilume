# Sapilume P1-F0 本机验收基线（2026-08-05）

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。

本文记录 F0-12 在当前用户真实环境的历史验收与修复后复验结果。普通记录，不是认证材料。

> 证据状态（2026-08-06）：当前用户 Codex profile、`com.sapilume.core` LaunchAgent、Keychain、旧数据库与桌面 Control Center 已按现代码重新验收。2026-08-05 的性能数字继续作为历史基线；修复后完成性以本节新增的 2026-08-06 证据为准。

## F0 Web A+ 与会话生命周期最终复验（2026-08-06）

### Web 总控实现与连片深审

1. **A+ 完整实现**：Control Center 已改为正式 `/`、`/agents`、`/data-privacy`、`/settings`、`/system` 五路由；页面、feature、统一 design token/primitive、单一 `ControlCenterSession` owner、中央 typed client 和统一 Inspector 形成明确依赖方向。旧 feature API、旧 session API、单体页面 owner 和重复系统状态实现已删除，没有保留兼容双轨。
2. **真实且可维护**：Garden 只展示 F0 真实状态；没有假 Cognition、假数量、假 Job 或不可用模型设置。命令失败不乐观改状态，dismiss/restore 重新读取 Core 权威 snapshot；偏好只保存 `themePreference`、`reduceMotion`、`textScale`，损坏记录整体恢复默认。
3. **多切片串联**：27 项 Playwright E2E 覆盖正式深链/刷新/历史、跨页 Project/Agent 状态与 Core 重启、真实 GapMarker→Needs Attention→dismiss→refresh→Activity→Inspector、备份恢复、多标签 session、双语/主题/动效、axe、1024—1920 布局和真实 Chrome 150% 浏览器缩放。五个 route 各自只有一个当前主导航；未靠固定 sleep、业务 localStorage 注入或隐藏错误换绿。

### `codex exec` 生命周期根因与实现

1. **废弃错误路径**：早期修订曾在识别为 exec 的第一个 Stop 后合成 SessionEnd。官方 Codex 0.146 源码证明 Stop Hook 可以返回 continuation 并再次采样/再次 Stop，因此第一 Stop 不是终止事实。该实现与 transcript 首行 surface classifier 已整体删除；codec 不读取 `transcript_path`。
2. **唯一终止事实**：connector contract 升至 v8。每个非结束 Hook 只注册内容为空的 Codex 宿主 `PID + canonical lstart`；Core 在内存中有界保存 watch，并用一次批量 `ps` 读取所有 PID。真实 SessionEnd 先关闭 native session 并撤销 watch；上游缺少 SessionEnd 时，只有同一 PID 的 start marker 消失才关闭。
3. **进程拓扑根因**：Codex 以 `SHELL -lc` 启动 Hook，但 shell 可 `exec` 最后一个 Node 命令。bridge 因而可能以 Codex 为直接父进程，也可能以 shell 为父、Codex 为祖父。实现对两种拓扑都要求 `comm` 正向识别 Codex，只读取 `pid/ppid/lstart/comm`，不读取可能含用户 prompt 的 argv。
4. **竞态、容量与故障可见性**：Core 只为当前权威状态中仍活跃的 native session 接受 watch，并在异步进程探测前后各验证一次；若 SessionEnd 落在探测中间，刚加入的 watch 会撤销。重复 observation 幂等合并，不活跃/禁用/冲突会话不占容量；restore、宿主退出、错误投影和恢复投影共用 request quiescence gate。故障码只在一次连续故障期内去重，持久投影未成功不会进入去重；完整健康轮次或真实 SessionEnd 移除最后一个相关 watch 会 resolve，之后同类故障再次发生仍会重新记录并进入 Needs Attention。

### 当前真实环境正向证据

1. **失败证据未丢弃**：第一次普通 `codex exec` 暴露 bridge 把 shell 层级固定为祖父的错误假设，三个非结束 Hook 均记录 `CODEX_HOST_PROCESS_IDENTITY_UNAVAILABLE`。该次最终 `0` 未计入成功。修复真实 `exec` 拓扑后，原始 marker 由 Core 正常投影为 Needs Attention，随后通过受保护 Control Center dismiss 命令确认，Activity Log 保留记录；未直接删文件或改库。
2. **repair 激活根因**：第一次真实 repair 因 plist/路径未漂移而保留旧 PID 38427，实际仍运行旧内存代码。installer 已改为：若本次未重装 LaunchAgent，则先确认健康 Core 确属该 LaunchAgent，再 kickstart 一次；本次已重装则不重复。真实 repair 随后使 runs 3→4、PID 38427→65520；connector 修订后运行于 PID 66815；产品提交 `1c92b2a` 完成并重新 build 后的最终 repair 再使 runs 5→6、PID 66815→82104，证明最后两项 watcher/进程识别修复也已进入真实运行进程。
3. **生命周期纵向证据**：普通、持久信任、无 bypass 的 `codex exec --ephemeral --sandbox read-only` 执行期间，数据库 active native ref 从 0 明确变为 1；exec 输出 SessionStart、UserPromptSubmit、Stop 后进程退出，条件轮询恢复为 0。doctor 无新增 GapMarker，`SESSION_END_WATCH_FAILED` 为 0。
4. **安全与数据不变量**：最终 repair 后 Codex CLI 0.146.0、插件 0.1.0、MCP configured，LaunchAgent PID 82104 / port 23117 / last exit 0，doctor 无 connector gap。active native ref 为 0，无 open Needs Attention；两项 DataUsePermission 均为 `revoked / generation 1`，Project、Source、SourceRevision、ConnectorInbox、DeletionTombstone 均为 0。
5. **最终门禁**：strict `pnpm typecheck`、递归 build、Core 470 + Connector 63 + Control Center 38（共 571）项单元/集成测试全部通过；Playwright 27/27 通过。`git diff --check`、旧 transcript/synthetic SessionEnd owner、raw fetch、反向依赖、skip/only 与旧 API 扫描通过；三项 macOS 专用 `skipIf`（真实 Keychain、connector 进程记录、Core 进程 start marker）在本参考机均实际执行，并非跳过。

## 修复后现代码复验（2026-08-06）

### 环境与安全边界

- macOS 15.7.4（24G517），当前用户 `zhuwei`，Node.js 26.5.0，codex-cli 0.146.0，Sapilume 插件 0.1.0。
- 动作前已报告精确对象：`~/.codex` 中的 `sapilume-local` marketplace/Plugin、`~/Library/LaunchAgents/com.sapilume.core.plist` 与 label、Sapilume runtime/inventory、确定性 bootstrap/binding Keychain account。`~/Library/Application Support/Sapilume` 的数据库与日志必须保留；真实 capture/context 权限不开放。
- 初始 installation id 为 `6cc9a34d-22ba-4336-860e-f71af29ba5eb`，端口 23117。复验前后 installation id、端口、数据库与权限状态均未漂移。

### 真实环境暴露的根因与修复

1. **已应用 migration 被事后改写，后继迁移假定了不存在的列**：真实 v15 数据库执行现代码 `repair` 时以 `no such column: turn_id` 失败；新建测试库会从被改写后的 0012 重放，因此此前全绿没有覆盖已落盘 predecessor。修复为恢复 0012 的已部署历史形状，让 0016 显式拥有 `identity_scope`、turn 字段与 terminal failure 的升级；旧 pending deletion 保持 `LEGACY_UNSCOPED`，通过既有 legacy owner 续跑，不丢弃、不伪造 ConnectorTurn。新增独立于当前 migration 文件的真实 v15 schema 回归及非空 pending operation 升级测试。
2. **凭据命名已迁移，卸载所有权验证仍停留在旧命名**：第一次真实卸载已正确撤销插件、LaunchAgent 与 runtime，却因 identity registry 中三条确定性 account 被旧 validator 判为外部对象而返回 incomplete。没有靠重试利用“对象已删”绕过；新增红测后，让卸载器从 data-dir 与受支持 Agent catalog 推导精确 account，并继续兼容本安装已登记的历史 account。真实卸载随后一次通过，重装也恢复相同确定性所有权。

### 复验动作与结果

1. **repair 与旧库升级**：修复后 `repair` 成功，数据库 migration 1—17 连续；旧库复制品也原位升级通过。最终真实库两项 DataUsePermission 均为 `revoked / generation 1`，Project、Source、SourceRevision、ContentObject、ConnectorInbox、ConnectorTurn 均为 0。
2. **普通受信任 Hook**：独立 Codex 会话明确清除父任务 thread 环境变量，且没有使用 `--dangerously-bypass-hook-trust`；SessionStart、UserPromptSubmit、Stop 均由已持久信任插件执行并正常返回。另以交互会话正常退出，数据库中的该 native session 随 SessionEnd 移除；第一次继承父 thread id 的混合证据被废弃，未计入结论。
3. **桌面 Control Center**：重装前后均由产品 `open` 命令打开同一稳定地址。重装后实读显示系统正常、Codex 0.146.0、插件 0.1.0、MCP 已配置、两个数据用途关闭；Core 重启后没有活动 Hook 时如实显示“已断开”，没有沿用旧连接造绿。
4. **launchd 重生**：先核对 PID 39975 的完整命令确为本仓库 Core，再执行强制终止；launchd 在 1.3 秒内以 PID 41143 拉起，端口 23117 与 canonical URL 不变，`doctor` 无 Connector gap。
5. **卸载/重装对偶**：卸载后 Plugin、marketplace、LaunchAgent/plist、runtime、inventory、uninstall marker 与本安装三类确定性凭据均不存在；数据库、日志、installation identity 与 revoked 权限保留。随后 `install` 通过官方 Codex CLI 与 launchctl 恢复外部对象，三类凭据均存在，官方 `codex plugin list` / `codex mcp list` 与 `doctor` 一致。没有声称删除或保留一个复验前未确认存在的 backup key。
6. **全量门禁**：`pnpm build`、strict `pnpm typecheck`、Core 456 + Connector 53 + Control Center 7（共 516）项单元/集成测试与 12 项 Playwright E2E 全部通过；真实 CLI 测试使用隔离 CODEX_HOME，真实 launchd 测试使用独立 label，未削减测试或功能。

本次临时旧库复制品已移动到废纸篓 `/Users/zhuwei/.Trash/sapilume-f0-12-migration-repro.HLXbtv-20260806`，可恢复；真实数据目录未删除。

## 2026-08-05 历史验收

## 环境

- macOS（当前用户 zhuwei 的参考机），Node.js 26.5.0，codex-cli 0.142.0（npm-global 安装），Codex 桌面端 26.727.51351
- Sapilume 产品提交：F0-10 `c18d7583ac3be347ebb3a40d86e84e1abac7ea00`、F0-11 `12f3ce85ea7f8e20e8239daf9c6800be3f58d42c`，验收中修复 `fc2e55b`、`5ec396d`、`cbaae5b`

## 验收动作与结果

1. **真实安装**：`sapilume install` 通过官方命令注册 marketplace `sapilume-local` 与插件 `sapilume@sapilume-local`（未直接改任何 Codex 配置文件），写入并加载 `~/Library/LaunchAgents/com.sapilume.core.plist`，Keychain 新增两条 InstallationBootstrapCredential（control-center/connector）。external change inventory 记录全部三项外部对象及精确恢复动作。
2. **未信任默认拒绝**：首次 `codex exec`（未信任 Hook）后 core 观测为 `CONNECTING / CODEX_HOOK_TRUST_REQUIRED`，Binding 缺失；不采集、不交付、零落库（se_* 与 lag_connector_inbox 全 0）。
3. **合成 marker 连接**：`codex exec --dangerously-bypass-hook-trust` 合成会话 → SessionStart hook → bridge → bootstrap 握手 → Binding active、AgentSession generation 1、`CONNECTED`。真实用户数据权限全程保持关闭，合成 marker 未落库。
4. **断开/重连**：关闭接入开关 → session 关闭、观测 `CONNECTING`；重开开关后下一次握手自动建立 generation 2 并回到 `CONNECTED`（Binding 免重建）。
5. **重启恢复**：`kill -9` core 进程 → launchd 自动重启，稳定端口 23117 恢复服务，无 GapMarker。
6. **修复**：`sapilume repair` 幂等核对插件与 LaunchAgent。
7. **可恢复卸载**：验收过程中一次失败安装经 `sapilume uninstall` 完整回滚（LaunchAgent bootout + plist 移除 + 官方命令移除插件与 marketplace），数据目录保留，随后干净重装成功。

## 验收中发现并修复的真实缺陷（已提交并复核）

- **Keychain 空密码 blocker**（`fc2e55b` + `cbaae5b`）：`security add-generic-password -w` 的交互式两次输入在单行 stdin 下静默存入空密码（exit 0），导致 launchd core 崩溃循环。修复为两行 stdin + 创建后回读验证 + 失败自清。此前所有测试使用内存 fake，真实 CLI 行为首次被真实 Keychain 集成测试覆盖。
- **launchd PATH 下 CLI 探测失败**（`fc2e55b` + `5ec396d`）：launchd 最小 PATH 无 npm-global；npm 全局 codex 是指向 `.js` 的符号链接，`#!/usr/bin/env node` 在无用户 PATH 时不可解析。修复为绝对路径候选回退 + 经 `process.execPath` 运行 JS 候选；候选列表可注入，测试密闭。

## 性能基线（本机，n=30，预热后）

| 指标 | p50 | p95 | max |
|---|---|---|---|
| Hook 端到端（进程冷启动 + SessionStart 握手 + fail-open 返回） | 157ms | 161ms | 162ms |
| internal bootstrap status 读取 | 2ms | 3ms | 23ms |
| Control Center session payload 读取 | 2ms | 3ms | 3ms |

- core RSS：约 80 MB；新装数据目录约 836 KB。
- Hook 路径预算远低于 Codex 上游 10s deadline（约 60 倍余量），fail-open 保证 Codex 不被阻塞。
- Inbox drain 的授权路径数字来自隔离测试环境（真实机数据权限保持关闭，不产生授权流量）。

## 当前限制

- CLI 探测候选列表覆盖参考机布局（homebrew / npm-global）；新布局出现时扩充列表。错误或不可解析的 CLI/Plugin 定义现在会显式报错，不再伪装成“未安装”。
- IDE extension 可检测但明确不支持（UNSUPPORTED_SURFACE），不报 CONNECTED。
- F0 参考安装使用当前仓库的绝对 Node/core/bridge 路径；签名 runtime bundle、自动升级和面向其他用户的分发留到发布阶段。
- capture/context 仍按 F0 边界保持关闭；这不是连接失败，只有 F1 出现真实 consumer 后才开放相应用途授权。

## F1 输入

- Context seam：`EmptyContextPort` 位于 `apps/core/src/modules/agent-runtime/`，F1 接入真实 Context owner 不改 Hook。
- 采集管线：preflight → ConnectorTurn/ConnectorInbox → SourceEvidence 已冻结；Inbox 自身拥有短期耐久重试状态，SourceEvidence 拥有长期幂等，不存在复制状态的通用 Durable Job。
- RunCoordinationRecord 仅在 CONTEXT_DELIVERY 获准时创建；F1 的 Context 构建复用该 seam。
- 配置默认值已在 `apps/core/src/config.ts` registry 冻结；性能数字见上表。

## §12.2 退出条件走查（历史版本）

修复前版本在当时的证据范围内全部满足；证据分布在各切片测试与本次真实验收：稳定地址双语首屏（F0-01/02 E2E + 真实首开）、检测默认 ENABLED 与期望/实际分离（真实观测）、未信任不报 CONNECTED 且不采集（真实观测 + 零落库）、CLI 真实连接（generation 1→2）、权限独立与未授权零保存（真实零落库）、身份稳定与 generation 语义（F0-05—07 测试 + 真实递增）、幂等/冲突/Stop cycle（F0-07）、Inbox 不成第二正文库（F0-07）、重启恢复与 Binding 修复（真实 kill -9 + F0-05）、删除/tombstone/备份不复活（F0-07/10）、关闭与撤权排空语义（F0-07）、失败全部安全可执行（各切片 + F0-10 备份失败族）、Hook 不阻塞（fail-open + 基线数字）、无空表空工具（ar_* seam 有真实行为与测试）。二次深审发现的跨切片缺口已按根因修复，并由 2026-08-06 现代码复验恢复“全部满足”结论。

禁区确认：无越权持久化、无错误 Project 写入、无删除后复活、无伪报连接、无已接受事件无提示丢失、无重复事件覆盖原内容。

F0 完成不代表：Cognition 已实现、自动蒸馏可用、用户文件已支持、多类型 Agent 已接入、Windows 可安装、发布认证完成。

## F0-01—F0-12 第一轮连片深审（2026-08-05，用户信任 Hook 后执行）

四路独立交叉审核（合同与代数不变量 / 生命周期级联与状态切换 / 安装与环境交叉 / UI 与注册表）针对"单切片正确、组合出错"的缝隙。发现并修复：

- **恢复复活已删内容（major）**：tombstone 合并只保住了屏障，未对 staging 重放物理删除；备份后删除的内容会随恢复回到库中。修复：merge 事务内按生产级联顺序（inbox → runtime → evidence）重放全部 tombstone 的删除效果，seal 前 VACUUM；committed inbox 行的 FK 顺序经变异验证与专项测试覆盖。
- **回滚后 UI 全线 500（major）**：恢复失败回退栈未执行 syncCatalog。修复：回滚路径受控同步 + BACKUP_RESTORE_FAILED 日志。
- **bridge kickstart 与 LaunchAgent 抢锁（major）**：core 不可达时 bridge 曾裸 spawn 无监管 core，与 launchd KeepAlive 竞争实例锁并使 repair/uninstall 报外部 core。修复：已安装时经 `launchctl kickstart -k`（未加载则 bootstrap），无 plist 才裸 spawn；plist 路径可注入，测试不触真实启动项。
- **AGENT_REPROBE_FAILED 无注册表条目且无消解路径（major）**：补齐双语条目、类型化 code 联合、reprobe/恢复/启动三处成功同步后自动消解、完整性单测。
- minor 批：备份/恢复进程内互斥（409）、preference 在 Keychain await 后重检（防幻影 generation）、日志轮转移到实例锁之后、healthyCorePid 校验 pid 存活、卸载清理本安装的 Keychain 引导凭据（备份密钥保留）、plist 延迟到进程停止后删除（杜绝卸载窗口的裸 spawn）、UI 恢复后刷新失败的提示不再自相矛盾、409 接缝测试、删除零调用的 F0-09 repair 死代码。

历史复核结果：当时门禁 build/typecheck/307 core + 36 connector + 7 UI 单测/12 E2E 全绿；该计数已被下面的二次深审结果取代。

## F0-00—F0-12 二次根因深审与修复（2026-08-05）

本轮按“单切片 + 多切片串联”复审 owner、状态转换、数据库约束、真实进程/浏览器边界和测试有效性。不是为了变绿而加 fallback；发现复杂局部边界错误时，直接重构 owner。主要根因与修复如下：

1. **Turn 与事件身份被多个切片各自重建**：新增唯一 `ConnectorTurn` owner，冻结 installation/native session/native turn/Project/session generation/permission generation/deletion generation；Stop 序号由该 owner 在 acceptance 事务中单调预留，Stop 长期身份改为 bridge request，不再从可清理的 Inbox 或 `MAX+1` 猜测。
2. **Inbox 与通用 DurableJobs 形成双状态机**：删除 `app_durable_jobs` 与重复 repository/service；ConnectorInbox 直接拥有 accepted/retry/terminal receipt，DataLifecycle 直接拥有删除 operation/participant receipt。重试有界，终态失败进入 Needs Attention，terminal receipt 有界保留，失败不再无限 pending。
3. **短期 receipt 被误当作长期幂等真值**：Inbox receipt 过期后由 SourceEvidence 继续核对 event identity、正文 digest、event kind、Stop hook 状态和 canonical content；精确重放返回原结果，冲突返回 `SOURCE_EVENT_CONFLICT`。
4. **Inbox、ConnectorTurn、SourceRevision 单表各自合法但串联可错**：migration 0017 和 restore 语义校验强制三者在身份、acceptance sequence、permission/deletion generation、时间、Stop 字段、source generation 与 content digest 上一致；旧 v16 Stop identity 有真实升级回归。测试夹具也改为走真实 acceptance→commit 链，而不是制造产品不可能出现的行。
5. **删除与恢复只保留屏障、未完整拥有传播终态**：删除 operation/participant 增加 pending/completed/failed 代数、失败次数与终态投影；同 target 历史有界压缩；删除按 turn→Inbox link→SourceEvidence 的外键顺序传播；备份恢复重放物理删除并校验 WAL/SHM、中断切换、目标文件竞态和 SourceEvidence digest，旧内容不能复活。
6. **Context seam 的跨字段合同可被假 fixture 绕过**：ContextBuildResult 改为判别联合，delivery outcome 与 pack identity/content 在 schema、adapter、SQLite trigger 三层一致；测试必须断言真实 content，不再只断言“有对象”。
7. **在线恢复、HTTP abort 与资源生命周期割裂**：请求 admission 与整个 response 生命周期分开计数，socket abort 不会提前释放 restore lease；listener、database、锁、timer、后台 runner 和失败启动路径统一按逆序清理，慢探测与启动 TDZ 有真实回归。
8. **安装、探测与凭据 owner 不精确**：runtime descriptor 增加 runtimeId 与确定性 data-dir scoped Keychain account；安装/修复/卸载在动作前打印精确对象，官方 Codex CLI 操作后重新探测实际 marketplace/plugin 状态；损坏 TOML/JSON、错误 source、残留 render tree、PID/runtime 不一致均显式失败；已登记凭据可精确回收。
9. **Cookie 修复造成新的多标签页缺陷**：Cookie 会自动跨同主机端口发送，已改为应用主动附加的 Web session Header；凭据的 owner 是包含端口的同源 `localStorage`，既不自动跨端口，又能支持稳定书签和多标签页。E2E 同时证明不同端口无 Cookie/Header 与两个标签页 CSRF 均有效。
10. **死代码与假绿**：删除重复 DurableJobs 模块及其旧测试，并用唯一 owner 的 8 个 DurableWork 测试替代；另移除无调用内部声明。未删除业务能力、未放宽断言、未加 `.only`/业务 `.skip`/类型忽略；唯一 `skipIf` 是非 macOS 跳过真实 Keychain 测试，本机 macOS 全量运行时实际执行。

最终代码门禁：root typecheck、递归 build、453 core + 53 connector + 7 Control Center 单元/集成测试（共 513）与 12 Playwright E2E 全部通过；包含隔离 CODEX_HOME 的真实 Codex CLI/Hook、测试 label 的真实 launchd、真实浏览器跨端口与多标签页路径。`git diff --check` 和跳过/忽略/TODO 扫描通过。

当前退出结论：代码、隔离验收与当前参考机 F0-12 复验均已收口；2026-08-06 真实环境再发现的 migration predecessor 与确定性凭据卸载所有权根因也已修复并纳入全量门禁。仓库状态可恢复为 `F0_12_REVALIDATED`；该结论仍不扩大为 F1 能力或发布认证。
