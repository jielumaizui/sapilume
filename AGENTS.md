# Sapilume 代码仓库工作指引

> 当前执行投影：`P6_LOCAL_IMPLEMENTED / P6_EXTERNAL_EVIDENCE_IN_PROGRESS / SAPILUME_GLOBAL_V1_0001_TO_0059 / CONNECTOR_V16`
> 历史P5-09平台轨状态：`IN_PROGRESS`。当前产品行为候选以蓝图`manifest.json`的`current_product_head`为准；P5-01—08已在现役owner内完成本地实现与全分母验收。历史C9产品`2b0ba3ff2264758d7c49151a4b011797d67c3e36`在冻结蓝图输入`e36c892caf20ef72856b756b99abd937fe69ad14`上的Windows 10 x64本机九项R2为9/9 PASS；C8 Mac与模型回执各自绑定历史候选。本次审计整改改变行为树后，新候选的平台九项须独立重验；P5-09整体仍为IN_PROGRESS，真实Tavily/用户内容、push、cutover和release仍是独立边界。精确事实见蓝图manifest、C9回执及`docs/p5-execution-record.md`。P4-09的`SUPERSEDED_BY_USER`入口裁决与历史Windows x64 0/4 billing-blocked回执保持原样。

> P3历史状态：P3-00—P3-06 已完成本地实现和完整验收。P3历史 standing：`P3_LOCAL_IMPLEMENTED / P3_07_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0036 / CONNECTOR_V15`；P3-07 Windows x64 独立平台验证在产品 `97930b2b0dec1896b819aac5784182a73d60de79` 与蓝图 `72ce073202b901dd96bdac0a13c804bb173200d4` 的完整 R3 中 17/17 cell PASS。该状态只覆盖记录的 Windows 10.0.19045 x64、原生版本、隔离 profile、合成内容与测试授权，不能代签 macOS、当前用户真实 profile/内容或全局 `P3_PLATFORM_VERIFIED`。P2-06I Windows validation 保持独立未闭合：Windows x64 是唯一正式支持目标，唯一 `p2-windows-validation` orchestrator 的分母仍为 1 个 x64 shared preflight + 六个 Agent 与 Core lifecycle 的 7 个 x64 suite，共 8 cells；至少一个 x64 物理机仍保持独立授权硬停止。蓝图 manifest 是跨仓状态 owner，P3 事实由 `docs/p3-execution-record.md` 保存；production trust/signing、actual reset、真实远程内容/真实用户内容 Agent effect、用户视觉签收、当前用户环境 cutover 与 release 仍是独立边界。

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v9","currentSlice":"P6_LOCAL_IMPLEMENTED","nextSlice":"P6_EXTERNAL_EVIDENCE_IN_PROGRESS","migrationRange":"0001-0059","connectorContract":"CONNECTOR_V16","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02A":"IMPLEMENTED","02B":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED","07":"IMPLEMENTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

## 当前 P6 实施入口

- 用户本轮已授权 P6-00 至 P6-07 的必要施工与本机闭合验证；按顺序连续完成，不逐片请求确认。本机无法执行的 Windows 验证可以省略并记录。
- P6 设计真值：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P6详细设计/2026-09-26-Sapilume-P6持续能力学习自适应与自主运行详细设计-v1.md`。
- P6 唯一实施顺序：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P6实施计划/2026-09-26-Sapilume-P6持续能力学习自适应与自主运行实施计划-v1.md`；事实 owner：`docs/p6-execution-record.md`。
- 每片审核和测试关联分母；P6-07 才跑完整根门禁。每四次上下文整理重读相关治理文档。替换的旧路径同片删除；六 Agent 历史须确认 native session、exact range 与实际原文位置。
- 下方 P5 施工与授权条款保存历史边界；本轮 P6 用户指令优先。P5 回执只证明各自候选，不代签 P6。

## 权威输入

- 系统蓝图仓库：`/Users/zhuwei/Desktop/sapilume系统蓝图`
- 当前架构：`/Users/zhuwei/Desktop/sapilume系统蓝图/00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md`
- 当前领域语言：`/Users/zhuwei/Desktop/sapilume系统蓝图/CONTEXT.md`
- 当前 P5 详细设计：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P5详细设计/2026-09-19-Sapilume-P5判断标准主动复盘与外部证据闭环详细设计-v1.md`
- 当前 P5 实施计划：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P5实施计划/2026-09-20-Sapilume-P5判断标准主动复盘与外部证据闭环实施计划-v1.md`
- 当前 P4 详细设计：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P4详细设计/2026-09-16-Sapilume-P4受控Evolution与产品成熟度详细设计-v1.md`
- 当前 P4 实施计划：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P4实施计划/2026-09-16-Sapilume-P4受控Evolution与产品成熟度实施计划-v1.md`
- 当前 P3 实施计划：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P3实施计划/2026-09-14-Sapilume-P3任务认知闭环与真实Action准入实施计划-v1.md`
- 当前 P3 详细设计：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P3详细设计/2026-08-30-Sapilume-P3任务认知闭环与真实Action准入详细设计-v1.md`
- 当前 P2 实施计划：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P2实施计划/2026-08-17-Sapilume-P2可信认知与本地可靠性实施计划-v5.md`
- 当前 P2 详细设计：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P2详细设计/2026-08-17-Sapilume-P2可信认知与本地可靠性详细设计-v5.md`
- P1 已完成计划：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P1实施计划/2026-08-10-Sapilume-P1全局认知空间局部重构实施计划-v1.md`
- P1 已完成设计：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P1详细设计/2026-08-10-Sapilume-P1全局认知空间局部重构详细设计-v1.md`
- 当前产品执行记录：`docs/p5-execution-record.md`；P4、P3、P2 历史证据分别见 `docs/p4-execution-record.md`、`docs/p3-execution-record.md`、`docs/p2-execution-record.md`

必须先按根 README 的顺序完整阅读这些文件。桌面设计仓库是设计真值，本仓库是产品代码真值；不得在两个仓库复制同一份设计或源码。

## 当前实施边界

- P5按当前详细设计与实施计划从00到09顺序推进；P5-00只冻结非规范基线，P5-01—08已本地实现并验收，P5-09 Mac ARM64平台轨已开工，其他三轨仍未取得PASS。自动S3/S6/S9只保存本地gap/summary，用户针对exact checkpoint输入并确认公开query后才保存受保护Round1 plan；06B沿SourceEvidence现役owner发送有界search/fetch、保存合资格Web Source，并由Cognition独立结算gap。P5-01直接用户创建/纠正原子保存exact USER SourceEvidence、UserDecision revision及1:1 payload；P5-02只让合资格本地Source经现役模型用途形成Workshop-only结构化提案，基础EvidenceGap与成熟度沿原owner投影；P5-03以同一Context selector提供有界判断支持，handoff不冒充受控render；P5-04仅从exact USER span与唯一标准/受控展示归因canonical signal，同Run反馈不扩独立episode；P5-05由真实挑战、明确task outcome及标准有效期触发Cognition机会，在Workshop安全断点受控呈现，回答先存Source，再生成finding及必要gap；P5-07仅在USER包络、独立留出与现役干预预算内升级决策支持节奏/深度，撤权与伤害即时收紧。模型提案仍只在Workshop，便携导入也只能成为proposal；不得改写P4-09历史平台分母。
- P2 产品实施按固定 C → E → D → F → G → H → I 推进：C、E、D、F、G、H 已本地验证。I 的 remote 分母固定为 1 个 same-commit x64 shared preflight 先通过，再展开 7 个 x64 suites；完整 8 cells 与至少一个 x64 实机证据都不得由本地门、workflow 存在或 mock 代替。Windows ARM64 不受支持，不进入工具链、workflow、receipt、standing 或实机分母。普通 Core 测试的所有 Agent probe 只从单一显式 absent test owner 取得，不得回落读取开发者 profile。P2-05 native adapter 都保持单一路径。每个问题先冻结完整分母，再按共同根因修复；远程发布和实机动作必须在 I 的明确用户授权断点后执行。
- v2.2 的八 Module、一个有状态 Core、一个 SQLite、两个无业务状态 bridge 角色与 Lumen Garden 不变；Agent 差异由独立 adapter 实现，不复制 Source/Cognition/permission/delete owner。
- 不得恢复旧 0040—0045、Connector v12、legacy importer、运行时双轨、default/global/nullable Project 或 trust/self-verifier；Connector vNext 切换时 v13 producer/consumer 与首个新 adapter 同提交原子迁移并删除旧路径。
- 旧 P1-F0/F1 已完成记录只作能力与回归分母，见 `docs/f1-execution-record.md`；不是当前 schema 或治理入口。
- 永不恢复 F0 migration `0012` 已删除的 `app_durable_jobs` 通用 job 第二状态机；CAPTURE/MODEL/MAINTENANCE 只是 owner-local work 的调度 lane。
- 每个切片只实现第一个真实 consumer 所需能力；不先建七个空 package、空表、空页面、sealed enum 或未来模型接口。
- 被替代的生产路径、第二 owner、兼容分支和临时 wrapper 必须在所属切片同一提交内删除；任一残留都使该切片保持未完成，不得积压到 P2-06。
- 当前 SupportedAgentCatalog 包含 Claude Code、Codex、OpenClaw、Hermes、OpenCode、Cline。Core 使用开放 text `AgentTypeId` + build-time adapter registry，不写固定 Agent switch；未来 Agent 只在其真实 native surface、history fidelity、platform 与 repair 已独立验证后同一纵切加入。不能用 managed/headless/ACP、另一产品、万能 wrapper、私有聊天 DB、猜日志、UI automation、skill 或另一个 Agent fallback。
- 原始历史按 Agent、native session 和 range 分别解析并优先使用；只有确实找不到原始记录时才能提出压缩候选，必须先明确通知具体 Agent/范围和保真度并取得用户确认。
- LLM/Embedding/Reranker 只走用户分别配置的远程服务；合成 smoke 后激活，真实内容需 exact remote DataUse grant。删除 Transformers.js、本地模型/cache/runtime；officeParser 与 sqlite-vec 是本地非模型组件。
- 不下载或创建本地 Windows VM。Windows x64 为唯一正式支持的 Windows 平台，承担 shared preflight、六个 Agent、Core lifecycle 与至少一个真实 x64 整机验收；Windows ARM64 不受支持，也不得作为发布阻断条件。P2 只用 test keys 验证包签名协议，不生成 production 私钥。
- 授权边界：2026-09-20用户已授权按顺序进行P5普通本地产品实施、合成数据验证、事实文档同步与本地提交。当前用户profile/真实内容、真实Tavily或模型费用、Keychain/launchd实测、remote CI/物理Windows、实际reset、production signing、push、cutover或release仍各需精确对象授权；旧会话的push/CI授权不延续。
- 实际 test-data reset 也不在 G3 一般授权内：必须先报告精确 realpath、文件/字节/hash、恢复副本和 plan digest，再取得单独批准。

## F0/F1 历史边界（已闭合，只作回归参照）

- P1-F0 计划已经用户确认；从 F0-01 开始，按依赖关系推进到 F0-12。
- 当前仓库初始化不等于业务实现已经开始。
- 接收 Agent 只有在用户把交接文档交给它并明确要求执行时，才可以创建应用源码、安装锁定依赖和执行普通测试。
- F0-01 只创建第一个真实 consumer 所需的 workspace、core、Control Center 和最小 UserControl；不得提前创建 Codex Connector、Cognition、Context、Action、Evolution 或其他空 package。
- F0-01—F0-10 使用临时数据目录与隔离 Codex profile；F0-11 只在隔离 home 验证安装、修复和卸载；F0-12 才触及当前用户 Codex profile 与启动项，并在动作前报告精确对象。

## 工程规则

- 一个名词一个定义，一个权威状态一个 owner；新增前搜索本仓库和设计仓库 `CONTEXT.md`。
- 每个 change ledger 必须列出“必须删除的旧路径”和归零证据；新 consumer 接管后立即删除旧生产路径，不保留双读、双写、fallback 或过渡 wrapper。
- 保持模块化单体：一个有状态 core、两个无业务状态 bridge 角色；只有 core 打开 SQLite。Agent-specific adapter 不成为新的领域 Module 或业务状态 owner。
- bootstrap/status/rebind 与 event/Context exchange 分路；不能恢复 Mnemos 的全局 `principal_required` 总闸门。
- Agent 接入开关、DataUsePermission、RunStop 和 Delete 是四个不同动作。
- 撤权只阻止撤权后的新行为；已接受的在途事件可以排空。DeleteGeneration/Tombstone 阻止旧内容迟到复活。
- 测试跟随每个纵向切片；不建设 G1.5、独立 verifier、证明账本或认证系统。
- Mnemos 只作限次参考；不得修改 `/Users/zhuwei/mnemos` 或读取其真实生产数据。
- 每个完成切片形成可回退的本地 Git 提交；不得把未通过测试的空骨架标记为完成。

## 构建与测试

- `pnpm install`：安装锁定依赖；`better-sqlite3`/`esbuild` 的构建脚本经 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies` 批准。
- `pnpm build` / `pnpm typecheck`：递归构建当前 workspace 的十个 package（contracts、agent-connector-bridge、六个 connector、core、control-center）并执行 strict 类型检查。
- 根 `pnpm test` / `pnpm test:performance`：冷克隆先按 README「冷克隆本地门禁」下载并校验锁定 Node/pnpm/headers 归档，在本克隆发布工具链，再由 `run-locked-pnpm` 显式传入 Node 与 headers 归档。根入口在运行子门前检查工具链；performance 的 P2 child 必须继承验证过的 headers。根 `test` 还要求 PATH 上有 Codex CLI ≥0.142.0，且不得全局设置 `SAPILUME_NO_AUTO_OPEN=1`。测试先构建（contracts 的 dist 是运行时解析目标）再跑各包 Vitest；Core 的原生安装测试仅使用隔离 CODEX_HOME，默认不写 login Keychain，也不调用当前 `gui/$UID` launchd domain 的 bootstrap/bootout。
- `pnpm check:p2-standing --blueprint-root <absolute-path>`：先核验显式蓝图 Git 根并输出 root identity receipt，再直接比较产品 Git HEAD、活动 migration、Connector 常量与蓝图 manifest，并校验产品/蓝图当前入口投影及历史时点失效标记；`0011` 或 `P2_01C_WORKTREE_PAUSED` 回归必须失败。
- `pnpm check:p1-global-invariants`：活动 P1 小门；直接解析工作树代码/schema/import graph，不读取聊天、回执或信任账本。旧 Project runtime 时为 BASELINE 债务上限，global family 启用后自动切为零容忍。
- `pnpm test:macos-real`：macOS ARM64 九单元平台门，默认拒绝。先在精确候选的隔离 worktree 中用 `SAPILUME_MACOS_REAL_BLUEPRINT_ROOT`、`SAPILUME_MACOS_REAL_PRODUCT_COMMIT`、`SAPILUME_MACOS_REAL_TEMP_ROOT`、`SAPILUME_MACOS_REAL_AGENT_ROOT`、`SAPILUME_MACOS_REAL_LAUNCHD_LABEL` 运行 `pnpm test:macos-real plan`，报告候选/蓝图 SHA、隔离 Agent 安装、临时 keychain 与 launchd 对象及计划 digest；获得该对象范围授权后才以 `SAPILUME_ALLOW_MACOS_REAL_TESTS=1 pnpm test:macos-real execute --plan-digest <digest>` 执行。只接受干净候选、精确原生版本与隔离 profile；主仓 docs-only run/result 提交不混入受测 checkout。runner 在正常退出、失败、SIGINT/SIGTERM 时清理专用 Keychain/launchd/临时 root。
- `pnpm test:e2e`：Playwright 浏览器关键路径（首次引导、语言/地址/重启、Agents、global Sources/Workshop/Hive、文件组织/update/delete、Cognition/Context、备份、安全、a11y、layout/zoom），使用临时数据目录与 `SAPILUME_NO_AUTO_OPEN=1`；首次运行前需执行一次 `pnpm exec playwright install chromium`，并安装 system Google Chrome 供两条真实 zoom 路径使用。共享 Playwright global setup 会在任何 spec 前以 `channel: 'chrome'` 探测并明确失败，不回退、跳过或自动安装。其中 Agents E2E 断言本机真实探测结果，要求执行机 PATH 上存在 ≥0.142.0 的 Codex CLI。
- `pnpm test:p2-lifecycle` / `pnpm test:performance:p2-lifecycle`：只接受已发布并校验的 Node 24.19.0 / pnpm 10.30.3 工具链；分别验证 E 的完整 owner/adverse 分母与 1000 corpus 的 store CAS/stable-launch read。根 `pnpm test:performance` 必须包含 lifecycle child。
- `pnpm test:performance:p1-global:web`：P1R-08 正式 Chromium 门；使用1000条canonical owner corpus、3次warmup和30次采样验证Sources/Workshop/Hive cold/hot、Hive pan、1000项键盘/axe、有界DOM、长任务和真实HTTP字节，不允许标题过滤或直接seed最终投影。
- 运行：`node apps/core/dist/main.js open` 打开已安装 lifecycle 的稳定地址；仅开发环境可用 `node apps/core/dist/main.js dev serve [--data-dir DIR] [--port N] [--no-open]` 前台运行。
