# F1-11 本地验收记录（历史阻塞与最终闭环）

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。

**日期**：2026-08-08
**产品基线**：`c9ba8a75aa33`（F1-11 的最终工作树随后形成独立本地提交）
**当前结论**：`F1_11_VERIFIED / P1_F1_IMPLEMENTED / P1_MVP_COMPLETE / CUTOVER_NOT_STARTED`。下方的“未完成/阻塞”内容是授权前的时间戳历史记录；用户随后授权前向 migration、四条断连 synthetic fixture 与隔离同账号 Codex 登录，最终实现与验收见文末 addendum 及 [f1-execution-record.md](f1-execution-record.md)。

除“2026-08-08 最终闭环 addendum”外，以下带有旧计数、旧 schema 或“blocked”字样的段落均保留为授权前的可追溯记录，不代表当前 standing。

## 隔离、范围与安全边界

- 所有本轮数据、浏览器 profile、`CODEX_HOME`、XDG 目录与模型凭据均为新建的隔离临时对象；语料为固定 synthetic marker，没有读取、复制、写入或删除当前用户内容、`CODEX_HOME`、Keychain、LaunchAgent 或真实 Sapilume data dir。
- 用户授权的临时 OpenAI-compatible profile 只接收合成 marker。凭据未写入仓库、日志、测试快照或本记录。
- Chromium 性能检查使用临时 Core、临时 credential broker 和 `SAPILUME_E2E_NO_CODEX_PROBE=1`；它证明真实 HTTP/Fastify/SQLite/Canvas2D/IndexedDB 页面路径，不证明真实 Codex。
- 真正的 Codex/Plugin/Hook/MCP 检查也只使用隔离 profile；没有登录、复制或探测当前用户 Codex profile。

## 固定语料与机器

| 项目 | 值 |
|---|---|
| OS / 硬件 | macOS 15.7.4；arm64 Mac16,8；24 GiB RAM |
| Node / pnpm / SQLite / Playwright | v26.5.0 / 10.30.3 / 3.53.2 / 1.62.1 |
| 本机 Codex CLI | 0.146.0（隔离 profile） |
| fixed corpus seed | `sapilume-f1-v1` |
| canonical 规模 | 300,000 Source、500,000 EvidenceSpan、250,000 CognitionOperation、200,000 active CognitiveRevision、20 Project、4 条 disconnected fixture Codex registration（不构成真实 Agent） |
| 覆盖变化 | 4 个 cognition type；1,000 withdrawn/deleted revision；一个 1,000 节点 NARROWS component（999 relation rows） |
| temporal state | `0034` 支持 `STANDING`、`EFFECTIVE_FROM`、`EXPIRES_AT`、半开 `EFFECTIVE_DURING`；历史记录在该 migration 前仅有 `STANDING` |

## 最终门禁

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | PASS（含 strict test/performance/E2E 配置） |
| `pnpm test` | PASS：Core 819、Connector 71、Control Center 53，共 **943** |
| `pnpm test:e2e` | PASS：**40/40**，隔离 Chromium 与隔离 `CODEX_HOME` |
| `pnpm test:performance` | PASS：Core fixed-scale **11** 项 + Chromium Control Center **1** 项 |
| `git diff --check` | PASS |
| 跳过/假绿静态扫描 | PASS：未发现 `.only`、`.skip`、`TODO`、`FIXME`、`@ts-ignore`、`as any` 或 `eslint-disable` |

最后一次固定规模测量（固定 seed/count，机器指标只作证据而非跨机器阈值）：

| 项目 | 实测 | 验收/说明 |
|---|---:|---|
| Context 1,000 samples（5 warmups）p50 / p95 / p99 / max | 24.23 / 25.40 / 36.16 / 44.26 ms | p95 ≤350 ms；p99 ≤1,000 ms |
| Context 最大 items / rendered chars | 20 / 1,370 | ≤20 / ≤2,200 |
| Context RSS；CPU user/system | 312,819,712 bytes；28,532 / 7,401 ms | 记录值 |
| Context DB pages × page size；FTS rows | 161,378 × 4,096 bytes；200,000 | 记录值；无 Model/lexical backlog |
| 200k Hive 初次物化；语料 seed | 305 ms；10,578 ms | 记录值 |
| Hive RSS；CPU user/system | 370,524,160 bytes；10,149 / 1,201 ms | 记录值 |
| Hive DB pages × page size；relation rows | 152,150 × 4,096 bytes；999 | 记录值 |
| Control Center cold Sources / Workshop / Hive | 4,247.31 / 2,854.81 / 2,943.51 ms | 真实浏览器路径 |
| Hive pan / IndexedDB reload | 1,013.94 / 3,168.32 ms | 真实浏览器路径 |
| Sources / Workshop rows；Hive cells / accessibility cells | 80 / 80；57 / 100 | bounded；≤1,200 / ≤100 |
| reload 的 Hive tile / version 请求 | 0 / 1 | version 为实时权威 cache eligibility check |

57 个 1280×720 viewport 可见 Hive cell 满足上界，但低于计划中约 400—1,200 的经验性密度下沿。本轮没有通过扩大 cell、缩小布局或伪造节点凑数；该体验指标需由蓝图对目标 viewport/布局参数作决定。

## 已修复的原路径根因

| 问题点 | 影响 | 根因与修复 | 验证与验收标准 |
|---|---|---|---|
| 页面把 `WEB_SESSION_INVALID` 一律说成“Core 未启动” | 健康 Core 的过期/直达浏览器会话被误导为服务故障 | Control Center client 丢弃 Core error code；现在保留严格错误 envelope，并把缺失/无效 session 分为“从 Sapilume 重新打开”，仅网络 `TypeError` 才显示 Core 不可达 | client 18 tests + 浏览器直达地址用例；旧错误文案与 Retry 均不可见 |
| restore 合并时手动文件 import grant 的 FK 提前校验 | 备份后删除的 import 在恢复回放前可能使 restore 失败 | 外层恢复原子事务使用 `defer_foreign_keys`，但保留 FK；owner 删除回放后才在 commit 校验最终图 | restore 回归、`PRAGMA foreign_key_check = []`，删除 source/import 不复活 |
| 在线 restore 后部分 HTTP owner 仍持有关闭的旧 DB | 已恢复的 Core 在认知读取等端点抛出 `database connection is not open` | composition root 只 rebinding 一部分 server options；现一次性 rewire 所有 stateful HTTP owner/read model/command owner | running Core restore 后 `/api/v1/cognitions` 返回 200，root restore 回归通过 |
| stop/restore 等待不完整，队列回调可能在关闭后再获准 | SQLite 关闭后仍可能写 owner receipt/support projection | runner 现在 abort 并等待已获准 tick；每个 timer 回调携带当前 controller，已排队的旧 callback 在 stop/restart 后不能创建新 tick | runner 13 tests、root lifecycle/restore 38 targeted tests；Core 关闭前 runner 完全排空 |
| 固定性能语料没有覆盖类型、删除状态和可复现实例标识 | 规模绿可能遗漏 schema trigger、FTS/Hive 删除屏障与类型过滤 | corpus 固定 seed，新增四种真实 type、1,000 withdrawn/deleted revision、Source/Evidence role 合法混合；FTS 只由 canonical active head 重建 | 11 项 fixed-scale 通过，FK check 空、deleted cognition 不进 FTS/Hive、Context/Hive 均走 owner 路径 |

## 授权前末轮双轴复审（历史）

- **Standards（通过，可执行范围）**：没有增加第二状态机、shadow truth、权限/deletion fallback 或 schema 绕过；restore 与 shutdown 均由原 owner 的事务/runner 关闭；Context、Hive、FTS 和 DisplayCache 仍是可重建投影，不能成为授权或删除真值。
- **Goals（通过，可执行范围）**：直达过期会话不再误报 Core 离线；恢复后认知路由可用；固定 corpus 实际约束类型、删除、关系、CPU/DB/FTS backlog；浏览器仍覆盖无障碍、会话、恢复、DataUse、模型卡和 F1 三空间。
- **限制**：本轮是实现完成后的两轮 checklist 复审，不是第二名 reviewer 的签字；且下列 Codex/蓝图阻塞使 F1-11 不能按计划收口为 VERIFIED。

## 隔离真实链路证据

| 链路 | 结果与证据 |
|---|---|
| Source → real model → Cognition → scoped Context → correction → withdraw | PASS；真实模型 `REMEMBER`、`CORRECT`、`FORGET` 分别返回 `SAVED`，scope revision 可见，withdraw 后 retrieval 隐藏 |
| revoke race | PASS；已 claim 的工作按 frozen permission 保存，等待中的工作终态为 `MODEL_PERMISSION_REQUIRED`，regrant 后可重试 |
| delete/tombstone race | PASS；in-flight 最终 `REFUSED / DISCARDED_DELETED_GENERATION`，可见 cognition 数为 0 |
| encrypted restore | PASS；恢复 200、receipt 已发，2 个 deleted file source 未复活，`foreign_key_check` 为空 |
| online restore rewire | PASS；restore 后 cognitions HTTP read 200、返回 1 行，无 error code |
| actual Plugin/Hook/MCP | PASS（隔离 profile）；Plugin 已安装，MCP 三个 command surface 可列出并成功调用；synthetic prompt 实际触发 `SessionStart` 和 `UserPromptSubmit` Hook |
| 模型运行元数据 | 只读 metadata：9 次 `SUCCEEDED`（平均约 23.2 s、最大约 29.4 s）、2 次 transient failure、12 次 aborted；隐私合同不存正文、token/cost，未声称 cost 结论 |

恢复旧备份后，备份里的 CWD→Project mapping 与当前保留的 scoped DataUse 不一致时，Hook 正确失败为 `DATA_USE_DENIED`；未绕过授权。通过隔离 Control Center 的正式 mapping 命令重新对齐后，真实 Hook 依次给出 `ELIGIBLE`、`DELIVERED`、`ACCEPTED`，并在 Core metadata 中留下 committed source 与 Context pack 记录。

## 授权前未完成项与精确阻塞（历史）

| 未完成项 | 不是代码可绕过的问题 | 需要的下一步 |
|---|---|---|
| 真实 Codex prompt → Stop → EvidenceSpan → model → 下一 turn Context 全链 | 当前隔离 Codex CLI 使用 Responses API；用户提供的临时 profile 支持本轮实际使用的 chat-completions 路径，但 `/v1/responses` 返回 404。直接 `codex exec` 因无可用 Responses 认证失败，watcher 正确没有伪造 Stop | 在**隔离 `CODEX_HOME`** 登录，或提供真实 Responses-compatible 的隔离认证/profile；不得复制当前用户凭据 |
| 4 个 fixture Agent identity | `0005_agent_registrations.sql` 规定 `agent_type` 唯一且只允许 `codex`；现有 schema 只能有一个真实 registration | 蓝图须明确目标模型并单独授权 forward migration/owner 变化；不能靠复制/伪造 registration 满足计数 |
| temporal validity 混合 fixture | `0022_f1_explicit_cognition.sql` 的 `temporal_validity` 仅允许 `STANDING` | 蓝图须确认该要求是否调整，或单独授权前向 schema 与 consumer 设计；不能写入违反约束的测试数据 |

因此：本轮代码、可执行的验收缺口和真实模型链已修复/验证；F1-11 的**完整 Codex 闭环与 fixture 规格对齐仍 blocked**。本文件不以任一合成、mock、contract server 或失败后 Stop 事件替代它们。

## 补充：已授权正式 Core 重启与历史 v17 schema 修复（历史）

用户随后明确授权重启正在运行的正式 Core。重启前只读取了服务进程、迁移版本和 SQLite schema 元数据；没有读取任何 Source、Evidence、Cognition 或 Codex 内容，也没有读取/复制 Codex profile、Keychain 或其他用户凭据。

| 问题点 | 影响 | 根因与修复 | 验证与验收标准 |
|---|---|---|---|
| 正式 Core 重启后连续退出，日志为 `no such column: source.turn_id` | 23117 不监听，Control Center 无法连接 | 正式库已标记 v17，但早期桌面构建的 `se_sources` 把 canonical turn 只存于 `se_source_revisions`；`0018` 假定了另一种同版本 source-level turn 形状。运行 owner 先在同一事务中为早期 shape 补齐可空列；`0018` 再从 revision 的 canonical ConnectorTurn 取得 turn/native-turn，并按 turn 与 Project 前向拆分旧 session Source。无 revision 的早期 Source 只在共同字段唯一匹配一个 ConnectorTurn 时带入 ref，否则保留为无 turn；当前 v17 的原始 canonical turn 永远保留。 | 新 RED 回归 `migrates the historical v17 source shape by taking each canonical turn from its revisions` 在旧实现稳定报同一错误；修复后验证跨 turn 分裂、旧 Source id/alias、FK。`does not invent a no-revision historical Source turn when common facts are ambiguous` 与 `preserves a current v17 Source turn without revisions even when its common facts are ambiguous` 分别钉住不猜测与不丢失。 |

- 受控目标仅为 `gui/501/com.sapilume.core`（23117）。修复后的 LaunchAgent 进程已重新监听；`/health/live` 返回 200 和新的 runtimeId。
- 正式数据库迁移记录已从 `1…17` 原子前进至 `1…32`，`PRAGMA foreign_key_check` 无行；现场 aggregate 显示 Source、revision、content、turn 与 inbox 均为 0，因此没有内容迁移或内容读取。
- 本次修复门禁：`pnpm typecheck` PASS；`pnpm test` PASS（Core 802 + Connector 71 + Control Center 53 = **926**）；`pnpm test:e2e` PASS（**40/40**）；`pnpm test:performance` PASS（11 fixed-scale + 1 Chromium）。本机本轮 fixed-scale Context 为 p95 26.92 ms / p99 38.31 ms，200k Hive 初次物化 300 ms。
- 用户澄清“4 个 Agent fixture”是 P2 接入范围，而不是要在 F1 接入四个真实 Agent；本次未复制 registration、未放宽 `0005` 约束、未建假 fixture。蓝图中的该 fixture 要求仍需在 P2 前正式同步，不能据此把 F1-11 标成 VERIFIED。真实 Codex Responses 链路和 temporal validity 规格冲突也仍按上文保留。

## 2026-08-08 最终闭环 addendum

用户随后明确授权本轮纳入窄范围实施：四条 Codex registration **仅**加入临时固定规模 corpus，且保持 disconnected；TemporalValidity 以 forward-only migration `0034` 落入 Cognition/Context 真值；隔离 `CODEX_HOME` 以同一账号完成 Responses 登录。P2 多 Agent 接入、正式 cutover/release 不因此启动。

| 项目 | 最终证据 |
|---|---|
| TemporalValidity | `0034` 为 interpretation/proposal/revision 三表完整 rebuild；Zod、Cognition owner、repository write seam 和 SQLite CHECK 均拒绝错误字段组合、fraction、NaN、越界 safe integer 与错误半开区间 |
| Evidence 时间边界 | SourceEvidence 的 occurred/captured/received 时间逐 span 传入 CognitionModelRequest；OpenAI-compatible payload 精确 wire test 与真实 isolate model path 均覆盖 |
| 四条 fixture | `0033` 以 `(agent_type, agent_instance_key)` 维持 primary identity；四条语料 registration 无 binding/session/credential/UI consumer，性能/迁移测试验证，不把它们注册为真实 Agent |
| 生命周期根因 | model call 先 CAS 延长 held claim 至配置 timeout；cwd 映射以 realpath canonical identity 对齐；Keychain secret 仅由 private pipe/PTY 传递 |
| 完整门禁 | `pnpm typecheck && pnpm test` PASS（Core 819 + Connector 71 + Control Center 53 = **943**）；`pnpm test:e2e` **40/40** PASS；`pnpm test:performance` **11 fixed-scale + 1 Chromium** PASS（Context p95 25.40 ms / p99 36.16 ms、200k Hive 305 ms）；`git diff --check` PASS |
| 双轴独立复审 | Standards PASS；Goals PASS，含 Evidence time wire、alternate model port validation、SQLite safe integer 与 non-adapter 越窗引用回归 |
| 真实隔离链 | same-account Codex Responses session → resumed synthetic turn → Source/Evidence → chat-completions model → Cognition → Context；最终构建后重启隔离 Core 并再次 resume，aggregate 为 8 conversation Source、16 EvidenceSpan、5 Cognition/Revision、8 ContextPack；该 session 有 3 个 active Pack、模型有 4 次 `SUCCEEDED`。只读取临时 DB aggregate metadata。 |

早期一次未设置 `SAPILUME_DATA_DIR` 的 Codex 命令可能在默认正式 data-dir 写入**无内容** GapMarker；未发送 prompt/model payload，未用于验收，且因无正式数据清理授权未读取/删除。它是独立的操作清理项，不是本轮的规避或验收依据。

**最终 standing**：`F1_11_VERIFIED / P1_F1_IMPLEMENTED / P1_MVP_COMPLETE / CUTOVER_NOT_STARTED`。
