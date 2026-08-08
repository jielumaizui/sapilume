# Sapilume 代码仓库工作指引

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{
  "schemaVersion": "sapilume.f1-standing.v2",
  "manifestPath": "90-来源与完整性/f1-standing.json",
  "reviewedProductCommit": "b96ad9e9888f3a7b5ea27fa81aa00e686bd76be8",
  "standing": {
    "slice": "F1-11",
    "designStatus": "VERIFIED",
    "implementationStatus": "IMPLEMENTED",
    "reviewStatus": "REMEDIATED",
    "mvpStatus": "COMPLETE",
    "webParityStatus": "IMPLEMENTED_PENDING_USER_VISUAL_SIGNOFF",
    "cutoverStatus": "NOT_STARTED",
    "releaseStatus": "NOT_STARTED"
  }
}
<!-- SAPILUME_CURRENT_STANDING_END -->

## 权威输入

- 系统蓝图仓库：`/Users/zhuwei/Desktop/sapilume系统蓝图`
- 当前架构：`/Users/zhuwei/Desktop/sapilume系统蓝图/00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md`
- 当前领域语言：`/Users/zhuwei/Desktop/sapilume系统蓝图/CONTEXT.md`
- 当前实施计划：`/Users/zhuwei/Desktop/sapilume系统蓝图/03-P1实施计划/2026-08-06-Sapilume-P1-F1实施计划-v1.md`
- 当前详细设计：`/Users/zhuwei/Desktop/sapilume系统蓝图/02-P1详细设计/2026-08-05-Sapilume-P1-F1核心认知闭环详细设计-v1.md`

必须先按根 README 的顺序完整阅读这些文件。桌面设计仓库是设计真值，本仓库是产品代码真值；不得在两个仓库复制同一份设计或源码。

## 当前实施边界

- P1-F1 已完成并完成 2026-08-08/09 深度审核全量根因修复；已审核产品提交为 `b96ad9e9888f3a7b5ea27fa81aa00e686bd76be8`。Web 一比一复刻已实现并通过自动门，但必须等待用户最终视觉签收；这不启动 P2、cutover 或 release。接收 Agent 须先运行 `pnpm check:f1-standing` 并完整阅读 `docs/f1-execution-record.md`。
- 严格按 `F1-00 → F1-01 → … → F1-11` 串行；前一切片的测试、双轴独立复审、证据和本地提交未闭合，不进入后一切片。
- F1 migration 从 `0018` 开始，绝不改写 `0001`—`0017`；Connector contract 由 v8 原子升级至 v9/v10/v11，不并存双版本。
- 永不恢复 F0 migration `0012` 已删除的 `app_durable_jobs` 通用 job 第二状态机；CAPTURE/MODEL/MAINTENANCE 只是 owner-local work 的调度 lane。
- 每个切片只实现第一个真实 consumer 所需能力；不先建空 package、空表、空页面或未来模型接口。
- 授权边界：不读取真实用户内容，不触碰当前用户 Codex profile/LaunchAgent/Keychain，不迁移 Obsidian，不 cutover、release 或 push；触及上述对象前必须报告精确对象并取得单独明确授权。

## F0 历史边界（已闭合，保留作回归参照）

- P1-F0 计划已经用户确认；从 F0-01 开始，按依赖关系推进到 F0-12。
- 当前仓库初始化不等于业务实现已经开始。
- 接收 Agent 只有在用户把交接文档交给它并明确要求执行时，才可以创建应用源码、安装锁定依赖和执行普通测试。
- F0-01 只创建第一个真实 consumer 所需的 workspace、core、Control Center 和最小 UserControl；不得提前创建 Codex Connector、Cognition、Context、Action、Evolution 或其他空 package。
- F0-01—F0-10 使用临时数据目录与隔离 Codex profile；F0-11 只在隔离 home 验证安装、修复和卸载；F0-12 才触及当前用户 Codex profile 与启动项，并在动作前报告精确对象。

## 工程规则

- 一个名词一个定义，一个权威状态一个 owner；新增前搜索本仓库和设计仓库 `CONTEXT.md`。
- 保持模块化单体：一个有状态 core、两个无业务状态 Codex bridge；只有 core 打开 SQLite。
- bootstrap/status/rebind 与 event/Context exchange 分路；不能恢复 Mnemos 的全局 `principal_required` 总闸门。
- Agent 接入开关、DataUsePermission、RunStop 和 Delete 是四个不同动作。
- 撤权只阻止撤权后的新行为；已接受的在途事件可以排空。DeleteGeneration/Tombstone 阻止旧内容迟到复活。
- 测试跟随每个纵向切片；不建设 G1.5、独立 verifier、证明账本或认证系统。
- Mnemos 只作限次参考；不得修改 `/Users/zhuwei/mnemos` 或读取其真实生产数据。
- 每个完成切片形成可回退的本地 Git 提交；不得把未通过测试的空骨架标记为完成。

## 构建与测试

- `pnpm install`：安装锁定依赖；`better-sqlite3`/`esbuild` 的构建脚本经 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies` 批准。
- `pnpm build` / `pnpm typecheck`：递归构建四个 package（contracts → codex-connector/core → control-center）与 strict 类型检查。
- `pnpm test`：先 `pnpm -r build`（contracts 的 dist 是运行时解析目标），再跑各包 Vitest。core 的部分集成测试（codex-plugin-installer）会调用真实 Codex CLI，但全部使用隔离临时 CODEX_HOME；默认测试不写 login Keychain，也不调用当前 `gui/$UID` launchd domain 的 bootstrap/bootout。
- `pnpm test:macos-real`：真实 macOS Keychain/launchd 集成门，默认拒绝；仅在另行报告精确临时 keychain、launchd label/plist/process/domain 并取得明确授权后，以 `SAPILUME_ALLOW_MACOS_REAL_TESTS=1 pnpm test:macos-real` 运行。Keychain 使用不加入 search list 的专用临时 keychain；launchd 只用唯一测试 label；runner 在正常退出、失败、SIGINT/SIGTERM 时清理。
- `pnpm test:e2e`：Playwright 浏览器关键路径（首次引导双语收藏建议、语言切换持久化、重启后地址与语言保持、Project 关键路径、Agents 默认开启与开关持久化），使用临时数据目录与 `SAPILUME_NO_AUTO_OPEN=1`；首次运行前需执行一次 `pnpm exec playwright install chromium`。其中 Agents E2E 断言本机真实探测结果，要求执行机 PATH 上存在 ≥0.142.0 的 Codex CLI。
- 运行：`node apps/core/dist/main.js serve [--data-dir DIR] [--port N] [--no-open]`；`... open` 重新打开稳定地址。
