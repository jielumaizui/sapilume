# Sapilume P1-F0 本机验收基线（2026-08-05）

本文记录 F0-12 在当前用户真实环境的验收结果。普通记录，不是认证材料。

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

## 已知限制（合法带入 F1）

- Hook 信任的持久化由 Codex 官方交互完成：用户在 Codex TUI 中对 Sapilume 插件 Hook 确认一次；普通重启不重问。验收会话使用一次性 bypass 证明协议链路。
- 桌面端与 CLI 共享同一插件面；桌面端 smoke 以一次真实桌面会话为残留用户动作（检测已证实）。
- CLI 探测候选列表覆盖参考机布局（homebrew / npm-global）；新布局出现时扩充列表。
- IDE extension 可检测但明确不支持（UNSUPPORTED_SURFACE），不报 CONNECTED。
- 插件 repair 编排只经 CLI 在用户 PATH 下执行；launchd core 不执行插件变更命令。
- doctor 与 UI 的插件状态只读注册事实（config.toml 与缓存），不逐一 existence-check 渲染进插件的绝对路径；桥路径漂移同时会破坏 core 主路径，此时 doctor 以 "core: not running" 呈现。修复动作是 `sapilume repair`。
- 数据目录被手动删除后重装会产生新的 installationId；此前遗留的 Keychain 引导凭据没有回收路径（无害孤儿项）。

## F1 输入

- Context seam：`EmptyContextPort` 位于 `apps/core/src/modules/agent-runtime/`，F1 接入真实 Context owner 不改 Hook。
- 采集管线：preflight → Inbox → Durable Job → SourceEvidence 已冻结；F1 consumer 从 SourceEvidence 读取。
- RunCoordinationRecord 仅在 CONTEXT_DELIVERY 获准时创建；F1 的 Context 构建复用该 seam。
- 配置默认值已在 `apps/core/src/config.ts` registry 冻结；性能数字见上表。

## §12.2 退出条件走查

全部满足；证据分布在各切片测试与本次真实验收：稳定地址双语首屏（F0-01/02 E2E + 真实首开）、检测默认 ENABLED 与期望/实际分离（真实观测）、未信任不报 CONNECTED 且不采集（真实观测 + 零落库）、CLI 真实连接（generation 1→2）、权限独立与未授权零保存（真实零落库）、身份稳定与 generation 语义（F0-05—07 测试 + 真实递增）、幂等/冲突/Stop cycle（F0-07）、Inbox 不成第二正文库（F0-07）、重启恢复与 Binding 修复（真实 kill -9 + F0-05）、删除/tombstone/备份不复活（F0-07/10）、关闭与撤权排空语义（F0-07）、失败全部安全可执行（各切片 + F0-10 备份失败族）、Hook 不阻塞（fail-open + 基线数字）、无空表空工具（ar_* seam 有真实行为与测试）。

禁区确认：无越权持久化、无错误 Project 写入、无删除后复活、无伪报连接、无已接受事件无提示丢失、无重复事件覆盖原内容。

F0 完成不代表：Cognition 已实现、自动蒸馏可用、用户文件已支持、多类型 Agent 已接入、Windows 可安装、发布认证完成。

## F0-01—F0-12 连片深审（2026-08-05，用户信任 Hook 后执行）

四路独立交叉审核（合同与代数不变量 / 生命周期级联与状态切换 / 安装与环境交叉 / UI 与注册表）针对"单切片正确、组合出错"的缝隙。发现并修复：

- **恢复复活已删内容（major）**：tombstone 合并只保住了屏障，未对 staging 重放物理删除；备份后删除的内容会随恢复回到库中。修复：merge 事务内按生产级联顺序（inbox → runtime → evidence）重放全部 tombstone 的删除效果，seal 前 VACUUM；committed inbox 行的 FK 顺序经变异验证与专项测试覆盖。
- **回滚后 UI 全线 500（major）**：恢复失败回退栈未执行 syncCatalog。修复：回滚路径受控同步 + BACKUP_RESTORE_FAILED 日志。
- **bridge kickstart 与 LaunchAgent 抢锁（major）**：core 不可达时 bridge 曾裸 spawn 无监管 core，与 launchd KeepAlive 竞争实例锁并使 repair/uninstall 报外部 core。修复：已安装时经 `launchctl kickstart -k`（未加载则 bootstrap），无 plist 才裸 spawn；plist 路径可注入，测试不触真实启动项。
- **AGENT_REPROBE_FAILED 无注册表条目且无消解路径（major）**：补齐双语条目、类型化 code 联合、reprobe/恢复/启动三处成功同步后自动消解、完整性单测。
- minor 批：备份/恢复进程内互斥（409）、preference 在 Keychain await 后重检（防幻影 generation）、日志轮转移到实例锁之后、healthyCorePid 校验 pid 存活、卸载清理本安装的 Keychain 引导凭据（备份密钥保留）、plist 延迟到进程停止后删除（杜绝卸载窗口的裸 spawn）、UI 恢复后刷新失败的提示不再自相矛盾、409 接缝测试、删除零调用的 F0-09 repair 死代码。

复核确认：全部修复经四路复核通过；最终门禁 build/typecheck/307 core + 36 connector + 7 UI 单测/12 E2E 全绿。
