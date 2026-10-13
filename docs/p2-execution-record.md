# Sapilume P2 执行记录

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。
> 部分历史产品/蓝图 Git 对象在当前两个本地仓库不可用，具体身份及核验局限见[全仓文档审计](documentation-audit-20261013.md#历史-git-引用的可核验边界)；不据此替换原 SHA 或改写结果。

> 本文件是 P2 产品侧执行事实的唯一记录：每个切片的分母、裁决、证据、门禁数字与 standing。设计真值在蓝图仓 `/Users/zhuwei/Desktop/sapilume系统蓝图`（当前 P2 详细设计、实施计划与完整执行交接），不在此复制。P1 事实见 `docs/p1-global-refactor-execution-record.md`。
> 起点：行为基线 `865eaf9df6009296386b8b96d4d4b5f8a30b0325`，文档基线 `921794a9ad6861f9a5874685bbdc5dfcf8d82fa8`，活动 schema `sapilume-global-v1` `0001`—`0007`，Connector v13。P2 产品实施已由用户在 2026-08-13 会话中明确恢复（"接力 sapilume p2，全部做完"）；真实用户内容、当前 Agent profile、真实远程内容、macOS/Windows-real、actual reset、cutover、release、push 仍为逐项独立授权边界。
> 当前 standing：`P2_06I_WINDOWS_VALIDATION_IN_PROGRESS / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0033 / CONNECTOR_V14`。该摘要只能由蓝图 manifest 的 `status.p2_06_reliability` 推导，`pnpm check:p2-standing --blueprint-root <absolute-path>` 先记录显式蓝图根 identity receipt，再反向校验摘要、实际产品 HEAD、migration 文件和 Connector 常量。

## 2026-09-13：Dependabot 根修、候选分支收敛与本地门禁同构候选

本轮按用户裁决以远端为真值：删除未完成且未过门禁的本机 `codex/windows-x64-clean-candidate`，同步 `origin/main` 到 `8ba29a9aa4f3d14aa394bad20189af8d0bbba2ee`，并在远端候选 `codex/p2i-office-profile-release-wait-20260912` 的 `f08e0ed00427cdaec9b58919336702b1bfc8dbc5` 上继续。该候选相对 `main` 的既有两个提交只修复最终性能 leaf blocker 传播并记录 focused evidence；本轮没有恢复被删除的本机 Windows 实现，也不以 Mac 代码覆盖远端 Windows 修复。

Dependabot 分母按主 workspace 与四个 Agent 冻结锁分别使用官方 npm registry 复核。主 workspace 从 17 条 advisory（8 High / 9 Moderate）降到仅 2 条开发态 Moderate，生产范围从 15 条（8 High / 7 Moderate）降到 0；正常依赖解析得到 `fast-uri 3.1.6 / 4.1.3`、`hono 4.13.5`、`qs 6.16.0`、`fastify 5.12.4`，没有加入 root override。Core Fastify loopback、Codex MCP stdio 与共享 bridge 的真实责任路径均由聚焦集成测试覆盖；MCP transport 只新增 test-owned 注入 seam，生产默认仍是官方 `StdioServerTransport`。

Vitest 3.2.7 与 `@vitest/mocker` 3.2.7 的两个 Moderate 只进入开发/测试图，生产审计为 0。曾在不放宽阈值的独立验证中升级到修复版 4.1.11：测试行为通过，但 Core V8 coverage 口径变为 statements 75.49%、branches 67.28%、functions 84.38%、lines 79.98%，真实低于既有 70% branch 门。该试验已完全回退；不以降低门槛、补无意义测试或留半升级状态换取告警数字。当前风险接受只覆盖不对外暴露 Vitest/Vite mock dev server 的本地测试环境，后续须以保持现有 coverage 语义的独立迁移关闭。

OpenClaw 冻结发行物从 `2026.7.1-2` 升到 npm 当前 `2026.9.4`，独立审计从 8 条降到 0；Cline 从 `3.0.55` 升到 npm 当前 `3.0.61`，其 qs 告警被消除，剩余 14 条为 3 High / 8 Moderate / 3 Low。Cline 剩余 12 条 undici advisory 全部经 `cline -> @cline/llms 0.0.82 -> dify-ai-provider 1.1.1 -> @ai-sdk/provider-utils 3.0.37 -> undici 5.29.0`，另有 `@cline/core 0.0.82 -> @opentelemetry/exporter-logs-otlp-http 0.214.0 -> @opentelemetry/core 2.6.1` 和一条 `@ai-sdk/provider-utils 5.0.0`；3.0.61 已是核验时 Cline 最新发行版。冻结 cell 必须验证真实上游发行物，故不以 transitive override 或 wrapper 伪造绿色；这些告警独立记录并等待 Cline 上游升级。Codex、OpenCode 独立锁继续为 0，未做无关升级。

OpenClaw 升级复核还发现会影响生产历史导入的版本漂移：2026.9.4 新建 public session JSONL 的 header 已从 v3 升到 v4，而原候选只改 reader 标签、仍只接受 v3。canonical history reader 现同时接受 2026.9.4 的 v4 与升级前保留的 v3 历史，拒绝 v2/v5、错误 session identity、重复/畸形 graph，并把 reader revision 前移到 `2026090401`；没有读取真实用户 OpenClaw profile 或内容。

本机与 GitHub 门禁形状的差异也在 owner 内收敛：正式性能总门在所有平台统一走与远端相同的 12-leaf serial DAG；Core 普通与 coverage worker 上限统一为 2；Windows path/SQLite backup/node:http/MCP/Office/portable 生命周期以显式 platform 或 dependency seam 在 Mac 执行跨平台 contract，真正依赖 Win32/MSVC 的 native 测试仍只在 Windows 跑。filesystem target discipline 在全部平台记录 descriptor identity，resume 时已为 EXACT 的 external effect 不再重复应用。fixture realpath、Darwin 长路径上限和 mutation selection 均按真实平台语义修复，没有 retry、阈值放宽、分母缩小、生产 fallback 或第二 owner。

本节所在提交只建立新的可验证候选，不预写完整本地或远端 PASS。提交前已完成 offline frozen install、OpenClaw v3/v4 reader 聚焦测试、主 workspace/四锁独立审计、coverage、portable、lifecycle、restore、package、diagnostics、standing、P1 global adverse 与 platform reliability 聚焦验证；最终仍须在 clean exact SHA 与绑定蓝图上完整运行 `check:p2-06-local`，通过后才可 push 并触发同一 SHA 的 GitHub Windows `1 x64 shared preflight + 7 x64 suites`。至少一台 x64 物理 Windows、production signing/trust、actual reset、真实用户内容/profile、cutover 与 release 均未在本轮执行，standing 继续为 `P2_06I_WINDOWS_VALIDATION_IN_PROGRESS`。

产品 `4ed0d979ec13c6fb19aed3f55d52e26f8f430808` / tree `cef6983f03ff56e029ffba76adc35a1c46c9653a` 与蓝图 `c404e113b7da128e1d1678b79fddee9d2f5ac836` 绑定后的首次完整本地门执行完全部 17 个 stage，终态为 `14 PASS / 3 RED / 0 BLOCKED`。RED 分别为普通 test、coverage 与 `check:p1-global-invariants`：普通 test 的 13 项 Office worker 失败来自非 Windows pool 没有向 child 传递 locator byte cap 与 PDF.js inline worker 模式、fixture 误把 Vitest fork worker 当成 Office child，以及 POSIX hardlink alias 被错误断言为路径级拒绝；coverage 还暴露 Codex MCP production integration 没有覆盖 optional/default wire fields，branch 为 `73.65% < 75%`；全局静态门仍要求非 Windows pool 使用旧的先全量 `readFile` 再检查长度，与新安全读取 owner 冲突。其余 install、source-quality、build、typecheck、E2E、12-leaf performance、portable、lifecycle、restore、package、diagnostics、standing 与 platform reliability 均 PASS；该结果保留为正式 RED，不由后续 focused 结果覆盖。

`faaa4fc` 在各自 canonical owner 内完成上述修复：非 Windows Office child 获得既有 byte/PDF.js env，Core 对 output/locator 改为 capped no-follow regular-file read，staged digest/size 损坏会退役 faulted child；fixture 只在 Office staging env 存在时进入 child 模式，POSIX/Windows hardlink 断言按真实 inode/AppContainer 语义分开；Codex MCP production integration 覆盖 CORRECT/DISTILL 的显式与默认字段；P1 static owner 改为断言新安全契约，并把 output cap、locator cap、corruption retirement 三项加入 adverse mutation 分母。修后 Office 定向集 `22 pass / 25 Windows-only skip`，Codex connector coverage `61 pass / 3 skip` 且 package branch 精确 `75%`，完整 Core test `2045 pass / 509 skip`，static rule `28/28`，新增 mutation `3/3 killed`；未降低 coverage、改 timeout/retry/skip、恢复旧读取或新增第二 owner。加入本记录后的最终产品 SHA 仍须重新绑定蓝图并从 Stage 1 完整运行 17 项门，PASS 前不 push。

产品 `4e771a59b42c99a664767969065b0ddec41a2126` / tree `808365ee34903594f56b07306997a885b5b8dfe8` 与蓝图 `e496a743f4b97d45a4965fa5417d2379a6b79812` / tree `e796c91ab1cfc359c2cac4c9af8d0e8e471114ce` 绑定后的正式本地门于 2026-09-13 23:13:08 +08:00 启动，完整计划 receipt 为 `13 PASS / 3 RED / 1 BLOCKED`，整体永久记录为 RED。Stage 2 source-quality 因 `scripts/p1-global-source-context-invariant-cases.mjs` 的新增反例未按 Biome canonical formatting 退出 1；Stage 8 的 12-leaf performance 完成 `11 PASS / 1 RED / 0 BLOCKED`，唯一 RED 为 Hive incremental RSS `539000832 > 536870912` bytes，超出 `2129920` bytes（约 2.03 MiB / 0.40%），其 p95/p99/max、event-loop lag、200k cold、100k star 与 tile 全部通过原预算；Stage 15 在 Mac 上错误使用默认 15 分钟 command deadline，`check:p1-global-invariants` 被 `ETIMEDOUT` 判红并使 Stage 16 platform reliability 正确记为 BLOCKED。外层退出后被直接父超时遗留的 mutation child 最终输出 `515/515 killed`，但该追加输出不改写 Stage 15，也不能代签 Stage 16。完整日志 `588927` bytes、SHA-256 `74d00c9e7b232911dcbca56defa5f623b65b4d5455710a7e27af1b66b56d3475`；命令终态时间为 2026-09-14 00:21:17 +08:00。

三项根因均在原 owner 内收敛。格式红灯直接规范化该反例文件；Hive 测试原先在读取 incremental RSS 前复制完整 200k 数据库、对独立 reference 执行 30 组写入并遍历 canonical owner 做 oracle digest，已释放的测试辅助分配仍被进程 RSS 计入被测增量路径。修复只把同一 reference oracle 移到 RSS 取样之后，仍保持 200k/100k corpus、30 个 incremental samples、生产数据库、canonical digest 等值证明与 `512 MiB` 绝对上限不变，并新增静态反例禁止 oracle 再污染取样。总门的 P1 global invariant 串行分母已经有验证过的 90 分钟上限，但条件误限于 Windows；修复将同一上限用于全部支持的本地平台，并新增 platform mutation 禁止恢复 Windows-only 条件。没有修改业务 production、性能阈值、corpus、sample、retry、skip 或 fallback。修复后的新 exact SHA 仍须重新绑定蓝图并从 Stage 0 完整运行 17 项门。

聚焦验证中，oracle 尚未执行时的首个取样已得到 incremental RSS `513359872` bytes 并通过原上限，直接确认测试辅助工作是额外 RSS 的来源；该轮随后也暴露“连 reference 快照创建一起延后”会从已写入增量的数据库重复插入同一 ID，故没有记为 PASS。最终边界固定为“增量前创建 pristine 快照、RSS 取样后才打开并执行 reference oracle”，同一完整 Hive 叶随后一次通过：200k cold p95 `4905.294167 ms`、peak RSS `386875392` bytes，incremental p95 `16.055458 ms`、RSS `501481472` bytes，100k star 与两类 tile 同样通过原阈值。source-quality、28/28 invariant 单测与 platform 静态合同也已通过；这些仍是 focused evidence，不代签新 SHA 的完整总门。

## 2026-09-12：Windows Office profile 释放同步单一 owner 根修候选

GitHub `P2 Windows validation` run `34617949473` 精确绑定产品 `bdd0115fa9f0d375f0ec2a534a8e1587ae5eb64d`、分支 `main`，于 2026-09-11 15:44:49Z 启动并以 failure 结束。唯一执行的 `shared-preflight / windows / verified-windows-cell` 为 73 tests 中 72 pass / 1 fail；七个后续 suite 均由 orchestrator 按合同 skip，因此整个 run 计为一次正式 RED，而不是八次。失败用例 `kills an unresponsive worker job when its Core-side parent dies` 已证明父进程退出、launcher 结束、worker PID 消失且 Job cleanup `activeProcessCount=0`，随后 fixture 立即调用 `DeleteAppContainerProfile` 才收到 HRESULT / Windows error 5 `ACCESS_DENIED`；这不是进程泄漏、Job cleanup 或 timeout 失败。Dependabot 的 `undici`、`tar`、`qs` 告警与该 RED 独立，不纳入本根修。

以本轮起点 `53426e018f4d915788080826a4f478f574617377` 为界的 Office/shared-preflight 家族审计冻结为一个问题 `WIN-P2-06I-001`。`e0cd4a01d904eb6c84c7a46c9b0dc70b59d73d31` 为删除 integration fixture 的第二 retry owner，移除了原 40×25ms 本地等待；但生产 Core 的 `WindowsOfficeArtifactOwner` 仍私有拥有 200×25ms typed cleanup release window，native integration 无法复用，因而在 exact process graph 已 settle 后直接撞上 Windows profile 的异步释放窗口。native C++ 的 exact profile/workspace 删除、missing-path 幂等、holder adverse 行为、launcher/Job handle 与 process settlement 均保持正确，没有第二个产品根因。

唯一 canonical 修复把既有 200×25ms、只接受 `WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED` 的有界策略移到已有 native adapter 边界 `packages/agent-connector-bridge/src/secure-native-files.ts`，导出 `deleteWindowsOfficeSandboxProfileWithReleaseWait`；Core artifact owner 与 native integration teardown 共同消费该函数。Core 私有常量、classifier 与方法已删除，integration 不新增本地循环；同步更新 direct unit、platform static、static mutation 与 adverse behavior mutation。holder 用例和 missing-parent 用例仍直接调用 native delete，防止 helper 掩盖真实持有句柄或已经不存在路径的语义。没有修改 native C++、重试预算、timeout、assertion、skip、workflow、schema、Mac/POSIX 分支或业务内容，也没有新增 wrapper、fallback、兼容路径或第二 owner。

修复后的有效本机证据全部由已发布 Node `24.19.0` / pnpm `10.30.3` 与显式 verified runtime archive、headers archive、Windows `node.lib` 生成。bridge `secure-native-files` 为 23/23，Core Office owner 两文件为 48/48，platform reliability static PASS；定向 static mutation 证明 integration 绕过共享 owner 会被 checker 杀死，1/1 killed；两项定向 adverse mutation 分别证明 untyped failure 不得重试、200 次调度预算不得缩短，2/2 killed。原失败用例单次通过后，预先固定的 10-cycle diagnostic stress 为 10/10；fake-timer 在第 42 次才成功，覆盖约 1.025s 的释放抖动且仍小于既有 5s 上界。Office native integration 整文件 8/8。

随后同一修复树上的本机 `check:p2-windows-shared-preflight` 原分母一次退出 0：build、typecheck、source-quality、stable runtime 与 development executable 全部 PASS；bridge 7 files / 73 tests、Core smoke 44 files / 376 pass / 2 既有 skip、Core serial 1 file / 3 tests、platform CLI 71/71，最终结果为 `P2_WINDOWS_SHARED_PREFLIGHT_RESULT_V1` x64 PASS。各 command 的 Windows Job Object receipt 均为 `timedOut=false`、`activeAfterCleanup=0`、cleanup PASS；最后核查 Office temp directory 0、launcher process 0、Sapilume Office AppContainer profile 0。一次更早的准备性手工 build 暴露子进程使用系统 Node `24.14.0`，以及一次把错误 basename 的 `node.lib` 交给 locked wrapper 后在 pnpm 派发前 fail closed；二者均未计入有效证据，后续 accepted build 明确打印 `node@24.19.0`。

产品 `7c913dccd6bbdfbbf72f2fc4c8c3d3dd1dcfe7df` / 蓝图 `f42084848d5be7a85324b48878462669eeac876b` 绑定后的首次正式本地总门在任何 16 段产品 command 前 fail closed：runtime self-check 报 `published pnpm inventory does not match the approved bounded file set`，Job receipt 为 direct exit 1、`timedOut=false`、`activeAfterCleanup=0`、cleanup PASS。日志 `work/p2-formal-local-7c913dc-20260912.log` 为 692 bytes，SHA-256 `170A5B1154F365A14589643B4DBCC535C0AEB2382CFA0B3A0D03CE5217AEE070`；该 SHA 的正式结果保持 RED，Stage 1—16 全部未执行。

工具链有界审计确认 expected pnpm regular files 1087、actual 1108，唯一增量是 21 个 `node-gyp/gyp` Python `__pycache__/*.pyc`；1087 个受清单约束文件 missing 0、bytes/hash drift 0。全部 `.pyc` 创建时间为 01:39:52，与上文未通过 locked runner 的准备性手工 build 精确对齐；仓内 `run-locked-pnpm` 已设置 `PYTHONDONTWRITEBYTECODE=1` 并有 executable contract，故这是执行者绕过 owner 造成的本地环境污染，不是产品或门禁缺陷。没有删除 21 个散文件：完整污染工具链被移动到 `work/quarantine/node-v24.19.0-pnpm-10.30.3-win32-x64-pyc-20260912-0152` 可恢复保存，再由官方 Node archive 与 `pnpm-10.30.3.tgz`（4,491,640 bytes，SHA-256 `ff0a72140f6a6d66c0b284f6c9560aff605518e28c29aeac25fb262b74331588`）通过 canonical bootstrap owner 整树重建。重建后 self-check 为 Node 24.19.0 / pnpm 10.30.3、published `.pyc` 0、runtime inventory `014bff41175d7d66005c783b7093aa5b7b58c5c28997be46b692d1d2e4f909be`、pnpm inventory `320a27f2cd74513a39a01190c2ff53cce5646904b7f2de2eee2b383e7fb3cbb0`、toolchain inventory `19c7a765ad6c783b2360558dfd50598dee7b1f03629a405c31d551a59acd569a`。

本节后续 docs-only 提交只记录该正式 RED 与环境恢复，不改变 Office 产品实现。run `34617949473` 仍单独计为 GitHub remote RED #1；本机 formal Stage 0 RED 不改写 remote 计数，也不允许在 `7c913dc` 上重跑洗绿。下一步必须把包含本记录的新产品 exact SHA 重新绑定进系统蓝图、更新完整性摘要并提交蓝图，在双仓 clean 的新候选上恰好开始一次完整 `check:p2-06-local --blueprint-root <absolute-path>`，然后只推送候选分支并触发/观察同一 SHA 的 GitHub Windows 1+7。独立物理 Windows、Mac 真值复核、production signing、actual reset、cutover 与 release 仍未授权或未完成，当前继续保持 `P2_I_NOT_CLOSED`。

产品 `e092b3c7323c429982719cc6145b4757bd66f4ba` / 蓝图 `109b74d3446572bfad5cc3e2ff8f555754057dec` 上的唯一一次正式本地总门随后使用已发布 Node `24.19.0` / pnpm `10.30.3`、显式 runtime/headers/`node.lib`、`CI=true` 与隔离 C 盘 TEMP/TMP 启动。工具链 self-check PASS；Stage 1 offline frozen install、Stage 2 source quality、Stage 3 build、Stage 4 typecheck、Stage 5 test、Stage 6 coverage、Stage 7 E2E 均 PASS。全量 test 的 Core 为 319 files / 2555 passed（9 files / 55 tests 为既有 skip），Control Center 65 files / 417 tests；coverage critical alternate owners 为 31，新增 `secure-native-files.ts` statement/branch/function/line 为 100%；E2E 为 98/98、13.8 分钟。所有已完成 stage 的 Windows Job Object receipt 均 cleanup PASS、`activeAfterCleanup=0`。

Stage 8 的第一个固定叶子 `test:performance:p1-global:backup-large` 在约 685.9 秒后，以 `BACKUP_RESOURCE_LIMIT_EXCEEDED: filesystem needs 18208161038 free bytes` 在 8 GiB max-only cap smoke 的 restore free-space preflight fail closed。该叶子 direct exit 1、`timedOut=false`、Job cleanup PASS、`activeAfterCleanup=0`；`P2_WINDOWS_PERFORMANCE_PLAN_RECEIPT` 为 status FAIL、elapsed `689021 ms`、completed `[]`，其余 11 个性能叶子与 Stage 9—16 全部 `notExecuted`。正式日志 `work/p2-formal-local-e092b3c-20260912.log` 为 219320 bytes，SHA-256 `23717D3187D5C1C28B7B6886B4708C6AEEB9CCDCD5D8802C012363C75FF7E594`。该 RED 不是 Office 产品回归，也不允许在 `e092b3c` 上重跑；候选未 push、GitHub 1+7 未触发，remote RED 计数仍为 1。

用户随后明确允许使用 D 盘。只读容量检查确认 D: 为健康 NTFS，执行前可用 `71341731840` bytes，覆盖上述缺口。下一 docs-only 提交仅保存 `e092b3c` 的正式 RED，不改 Office 生产实现；它必须作为新 exact SHA 重新绑定蓝图，然后在 D 盘 task-specific TEMP/TMP 上只运行一次正式总门。不得改备份性能 corpus、2/8 GiB样本、阈值、free-space 生产预检、断言或 timeout 来规避容量合同；新的正式运行若 RED，仍按首次红灯立即停止并保留证据。

## 2026-09-12：GATE-082 Windows Source 动态性能根因复核候选

产品 `a646fb87865726ec0111cf3f33f8f40547054e96` / tree `49c2e259fb90753f7576db67bbab83d86b2bbdc8` 与蓝图 `767d5898f8e9bb2cbda4844079d6eea19b9af142` 的 D 盘唯一正式总门完成工具链自检、Stage 1—7和 Stage 8 `backup-large` 后，在 `test:performance:p1-global:source` 的 300k Source exact quote 32 并发 HTTP 请求上明确 RED：p50 `273.7286 ms`、p95 `394.0876 ms`、p99 `415.2419 ms`、max `426.4236 ms`、RSS `68411392` bytes、隔离 Core event-loop lag p99 `38.431103 ms`、response `372` bytes。测试文件为 1 failed /1 skipped；后续 10 个性能叶和 Stage 9—16 未执行。正式日志 `work/p2-formal-local-a646fb8-d-20260912.log` 为 232592 bytes，SHA-256 `DA1C757F715C540305D7C3BDD27CA6B57F8B320A2CE0344B2196F6D0B33536FC`。该 SHA 的正式 RED 原样保留，不由后续 focused 结果覆盖。

首个 case RED 后出现的第二个 `RUN` 不是 runner 重试：canonical `scripts/run-p1-global-source-performance.mjs` 固定依次运行 `source` 与独立 `cascade` case，并保留任一 case 的非零聚合状态。外层 executor 当时按正式红灯纪律在 `cascade` 开始后中断，最终退出 1；这不构成第二次正式运行、复测或通过证据。中断后相关活动进程为 0，D 盘 task-specific 根仅为失败取证保留。

GATE-082 的有界审计没有发现 Source 产品路径或测量 owner 回归。C: 与 D: 是同一块健康 `WD_BLACK SN770 500GB` NVMe 上的 NTFS 分区，不存在“换到慢盘”的解释；exact quote SQL、`SourceEvidence.resolveExactQuote` 主逻辑、并发 `3 warmup groups + 30 sample groups × 32` 分母、预算与 runner 在既有 GATE-080 低负载通过基线之后没有语义变化。其间差异只涉及 Windows cleanup/error ownership，以及与 R-057 永久 acceptance order 有关且不进入当前 FILE Source exact-quote corpus 的代码。正式 RED 的 p50—p99 整体上移、服务器 lag 同步变高，而语义、SQL plan、RSS与 response 均正确，形态与 GATE-080 的 Windows 主机调度污染一致。

随后只运行一次完整 canonical `test:performance:p1-global:source` focused 诊断：锁定 Node `24.19.0` / pnpm `10.30.3`、三份显式 artifact、`CI=true`、通用 `SAPILUME*` 清空、全新 `D:\\sapilume-p2i-source-diag-a646fb8-20260912` TEMP/TMP，stdout 直接写日志并同步采集 5 秒主机遥测。source case 1/1 PASS：cold/hot import、20轮 exact-index、20轮 Sources projection与joint均通过；关键960样本 quote 为 p50 `98.6657 ms`、p95 `115.3967 ms`、p99 `136.3279 ms`、max `137.9613 ms`、RSS `73117696` bytes、服务器 lag `21.244287 ms`、response `372`。独立 cascade case 1/1 PASS：preview p95 `428.8680 ms`、safety candidate/receipt `432.9890/377.9768 ms`、confirm p95 `1375.9516 ms`。日志 29573 bytes、SHA-256 `7C8900E19B98D9A4BB3286CC244540081F9D9E708A7C2BC842A92E36C8EEA433`；父命令 exit 0，相关活动进程 0。

同一次 focused 运行还提供了正向抖动证据：Sources projection 前11轮稳定在约 `23.4—26.6 s`，第12轮单点跃升到 `45.4169 s` / lag `35.580287 ms`，随后第13—20轮自行恢复到约 `25.3—28.1 s`；异常隔离 Node 在该窗口仅取得约22秒 CPU 时间，连续采样为单核 `40—60%`，相邻正常进程为 `80—100%`。同期全机 CPU仅 `4—12%`、processor queue `0`、disk queue `0`、内存充足；整段320个样本的 CPU p50/p95/max为 `12/22/58%`、disk p50/p95/max为 `1/14/47%`，活动电源方案为 Windows“平衡”（交流最低处理器状态5%），ChatGPT前台进程持续占用约0.2—0.4核。System 与 Defender Operational 在异常时间窗没有存储/电源/扫描事件，SSD健康；因此不能把尖峰归给持续CPU、磁盘或内存容量不足，也不能从现有证据指认某一个外部进程，能闭合到的根因层级是 Windows 平衡电源/线程与同步I/O调度形成的瞬态 host stall，而不是可复现的 Source production、SQL、fixture、runner或预算缺陷。遥测为119593 bytes、SHA-256 `6DDF65EA12805D7AE8577498AF2FA1D1ADCDADAAB693DE191A756D62DC8B8E6F`。

Windows 性能门的数字预算是当前校准下触发调查的 guardrail，不是脱离运行上下文的永久平台常数；Windows 接受判断必须动态结合同一次运行的分位数形态、服务器 event-loop lag、CPU/磁盘队列、内存、语义/plan/resource边界和受控 focused 对照来判根因。动态解释不等于自动抬高阈值、删除断言或把 focused PASS 拼装成正式 PASS：本轮不改 product、test、runner、corpus、sample、并发、预算、timeout或断言，GATE-082 以“host jitter、零代码处置”收敛；`a646fb8` 的正式 RED继续有效。加入本记录后的 docs-only 新 SHA 必须重新绑定蓝图并保持双仓 clean，才可开始一次新的完整16段正式门；remote Windows 1+7、物理 Windows x64、Mac真值、signing/trust、actual reset、cutover与release仍未完成，`P2_I_NOT_CLOSED`。

产品 `35e85cec46bcce7495e03a1e969b659517a0e961` / tree `f07a8a53d19da32a0ace4c7e0f48da90186cdfe8` 与蓝图 `aaef663da4ad28807636d0dd6189358857e286dc` 绑定后的 D 盘正式总门，使用锁定 Node `24.19.0` / pnpm `10.30.3`、三份显式 artifact、`CI=true`、清空通用 `SAPILUME*` 与隔离 `D:\sapilume-p2i-formal-35e85ce-aaef663-20260912` TEMP/TMP 启动。工具链自检和 Stage 1—7 全部 PASS；Stage 8 的 12 个性能叶全部一次完成，`P2_WINDOWS_PERFORMANCE_PLAN_RECEIPT` 为 `status=PASS`、elapsed `3220794 ms`、completed 12/12、`notExecuted=[]`、`failure=null`。其中 Source exact quote 的 960 样本恢复为 p50/p95/p99/max `99.2834/117.6284/127.6431/130.0085 ms`、lag `20.801919 ms`，独立 cascade 也 PASS；这与前述 focused 证据共同支持 host jitter 诊断，但不改写 `a646fb8` 的历史 RED，也没有改预算或产品实现。

Stage 9 `test:p2-portable` 已完成 bridge 20 pass /3既有skip、Core 307 pass /1既有skip、Control Center 20/20、Chromium 5/5，并在 adverse mutation 临时 checkout `s2m-b616m4` 中完成 bridge 与 Core 重建；随后 Codex 执行宿主关闭 stdout/exec 通道，正式父进程同时消失。日志最后写入时间为 2026-09-12 06:13:33，末尾仍是 Core build PASS receipt；没有 assertion、FAIL、`ELIFECYCLE`、timeout、非零 Job receipt、Stage 9最终结果或总门完成收据。核查相关 Node/PowerShell 活动进程为0、产品与蓝图双仓clean。故该运行裁决为“执行宿主中断、无效未完成”，不是性能 RED，也不是任何 Stage PASS；Stage 9 未完成、Stage 10—16未执行，不能和后续运行拼装。日志 `work/p2-formal-local-35e85ce-aaef663-d-20260912.log` 为306441 bytes、SHA-256 `EFD901065440F643EA1D5FA266C0C3853ED35A4955FECA37411C147570BF1845`。下一步仅允许把此中断记录纳入新的 docs-only 产品 SHA、重新绑定蓝图后，从 Stage 1 开始一次新的完整正式总门；remote RED计数仍为1，候选仍未push。

产品 `ba796513d93b1c09f94e98d5d4cd1b521d7c9a45` / tree `5ffb43b6c47a2fbb377602d8fff4145cff533925` 与蓝图 `2fad93384ec2f9dad1a73094801922a320b3cd5c` 绑定后，由独立隐藏 PowerShell owner 在 2026-09-12 10:27:03 启动新的 D 盘正式总门。工具链自检与 Stage 1—5 全部 PASS；root test 的 Core 为 319 files /2555 pass /55既有skip，Control Center为65 /417。Stage 6 coverage 的 packages、connectors均通过，Core最终为318 files passed /9既有skip、2554 tests passed /55既有skip；唯一失败是 `installation-lifecycle-coordinator.test.ts` 的 `deletes only the digest-authorized retained data generation and can reinstall fresh` 达到默认5000ms test timeout。coverage Job direct exit 1、`timedOut=false`、`activeAfterCleanup=0`、cleanup PASS；Stage 7—16未执行。正式日志为90285 bytes、SHA-256 `7DD2C03C5C5EE814E1D07EFA551C12BB6166FB20C3E9C77DABE16368845BA45F`；独立完成收据为exit 1、SHA-256 `6ADB09DA558FCEBE9FB19D9C065B5653A09CF4F890DC448CB775047E1314011E`。

该非零结果受执行者自身监控污染，不能归因于产品：为确认日志静默期间的子进程状态，Codex在10:39:08启动了只读PowerShell进程树遍历；该临时脚本的descendant循环缺少PID去重，PID `23656` 未随工具调用返回而退出并持续占满约一个逻辑核。10:40失败形成后复核时，它已累计约91.2秒CPU且命令行精确等于该监控脚本；确认owner后已单独强制终止，未触及正式Job。污染窗口与唯一5秒timeout精确重叠。本候选相对前一正式输入只改执行记录文档；同一产品代码、相同Core coverage 4-worker命令在 `35e85ce` 运行中为319/319 files、2555/2555 tests PASS，完整Core coverage duration为230.25秒，本次为230.34秒且tests累计时间反而由734.59秒降至728.46秒，不支持可复现产品退化。Windows 12 logical processors、平衡电源及Vitest/coverage并发使局部deadline仍可能受单核忙循环和调度抖动影响，但现有证据不支持改production、test、worker、timeout、retry、分母或断言。

因此本次裁决为“执行者监控污染、无效未完成”：原exit 1与失败证据原样保存，不记PASS，也不增加产品/remote RED计数；这不是用重跑覆盖红灯，而是排除已精确指认的非被测负载。下一步只允许先把本事实纳入新的docs-only产品SHA、重新绑定蓝图，并在双仓clean与无分析负载条件下从Stage 1启动一次新的完整16段正式门；监控只能读取日志、父PID和独立退出收据，不得再枚举进程树、采集昂贵遥测或与被测命令争用。候选仍未push，GitHub remote RED仍只有run `34617949473`，总体继续 `P2_I_NOT_CLOSED`。

## 2026-09-12：GATE-083 Windows BASIS 边界测试看门狗根修候选

产品 `ce4cd6a00edc4c3e8eda63ed485e5a6dd260ae24` / tree `ca9d09255860992f6eeb58ebbe80c011f1f5f172` 与蓝图 `fa6154cd8ecaaa7bda39c17eb7ce6c6d7efe9835` 绑定后的 D 盘唯一正式总门，于 2026-09-12 10:52:25 +08:00 启动并于 12:36:55 完成、exit 1。工具链自检与 Stage 1—14 全部 PASS；Stage 8 的 12 个性能叶也全部 PASS，Source 300k exact-quote p50/p95/p99/max 为 `90.4146/108.1595/113.7491/116.5876 ms`、RSS `73248768` bytes、event-loop lag `18.295167 ms`，从正式分母再次确认 GATE-082 的既有 Windows host-jitter 判定，没有性能预算或产品代码变更。Stage 15 `check:p1-global-invariants` 的静态 28/28 PASS，随后 adverse behavior 的 Core 组只有 `global-cognition-owner.test.ts` 中“99、100、101 个唯一 BASIS refs 经真实 owner 可读、可强化、可打包”达到 Vitest 通用 `5000 ms` timeout；其余 98 个文件通过、8 个既有 skip，1251 tests通过、51个既有skip。该 Job direct exit 1、`timedOut=false`、cleanup PASS、`activeAfterCleanup=0`，Stage 16 未执行。

该 RED 不是性能门 RED，也不是 Cognition 产品路径退化。相同产品 SHA 在本次正式运行较早的 Stage 5 完整 Core 测试中为 319 files /2555 tests PASS；失败用例以 file-backed SQLite、WAL 与 `synchronous=FULL` 在一个测试内逐条执行 101 次真实 owner 写入并在 99/100/101 边界读取和打包，却没有拥有自己的 hang watchdog，只继承与工作量、平台无关的 Vitest 5 秒默认值。锁定 Node、单 worker 的 6 个定向样本全部 PASS且稳定为 `2335/2338/2343/2347/2353/2370 ms`；与正式日志同样出现 session-end watcher 提示、双 worker 配对的 exact file 也为 25/25 PASS，目标用例约 `2355 ms`。因此现有证据排除了稳定的产品慢化，并把可闭合根因定位为：Windows 主机线程/存储调度使本次 wall time 瞬时放大超过 2.1 倍，撞上了不属于该 101 次同步 I/O 分母的通用 5 秒防挂死值。外部调度来源不能由现有证据唯一指认，但 owner 缺失是确定且可修的测试缺陷。

最小修复只在 `apps/core/src/adapters/sqlite/global-cognition-owner.test.ts` 建立冻结的 `BASIS_REFERENCE_BOUNDARY=101`，并让 Windows hang watchdog 按该真实 I/O 分母计算为 `101 × 150 ms = 15150 ms`；非 Windows 继续使用 Vitest 默认值。该数字不是性能预算，不参与产品接受判断；101 次 owner 操作、99/100/101 断言点、file-backed WAL/FULL SQLite、worker、retry、skip 与断言均未减少，production、SQL、runner、性能 corpus 和平台预算均未修改。边界常量同时替代同一用例内的硬编码 100/101，避免工作量与看门狗再次漂移，没有新增 wrapper、fallback、第二 owner 或 POSIX 行为。

修复后目标整文件以单 worker 为 14/14 PASS，边界用例约 `2330 ms`；Core 四份 typecheck 配置全部 PASS。完整 `check:p1-global-invariants` 原命令随后一次 exit 0：静态 28/28、adverse behavior 139 个可执行测试文件、Core 1252 pass /51既有skip、adverse mutations `717/717` killed，最终 migration/dependency/owner checker PASS且清理 active 0。提交前 `check:source-quality` 也 PASS：format 1403 files、native format 23 files、lint 854 files、source-quality tests 9/9。一次更早的 source-quality 调用因 PowerShell `New-Item -LiteralPath` 参数错误导致 TEMP 根未创建，runner 在 pnpm 派发前以 `ENOENT` 拒绝；它不是质量门结果，后续有效运行只修正目录创建参数。

正式日志 `work/p2-formal-local-ce4cd6a-fa6154c-d-20260912.log` 为 376179 bytes、SHA-256 `77330F30F038145EAD2104A2F324E2BAAAC300B8D2969D66ED998C1D8F8FDE67`；独立退出收据记录 PID `16352`、同一产品/蓝图、D 盘 TEMP 与 exit 1。该正式 RED 保持有效，不能被 focused PASS 覆盖，也不得在 `ce4cd6a` 上重跑。下一步只允许提交本次 test-owner 根修与记录、把新产品 exact SHA 同步绑定蓝图并保持双仓 clean，再从 Stage 1 开始恰好一次新的完整 16 段正式门；只有完整本地 PASS 后才允许 push 和触发同一 SHA 的 remote 1+7。既有 GitHub run `34617949473` 仍是唯一 remote RED，当前没有 remote RED #2；物理 Windows、Mac 当前候选真值与其他独立闭合证据仍 pending，`P2_I_NOT_CLOSED`。

## 2026-09-12：GATE-084 Windows 安装生命周期四阶段看门狗根修候选

产品 `24e154414073ed18cc6e07fb4640d4db8c15f71b` / tree `894a82c1747438099e4f272d6ce8c361ab1fa5d0` 与蓝图 `0c726665f832812b5516bb0077aa7a4ce0233326` 绑定后的 D 盘唯一正式总门，于 2026-09-12 14:19:19 +08:00 启动并于 14:31:56 完成、exit 1。工具链自检与 Stage 1—5 全部 PASS；Stage 6 coverage 的 packages 与 connectors 通过，Core 唯一失败为 `installation-lifecycle-coordinator.test.ts` 的 `deletes only the digest-authorized retained data generation and can reinstall fresh` 达到 Vitest 通用 `5000 ms` timeout。Core coverage 为 318 files passed /9 个既有 skip、2554 tests passed /55 个既有 skip、1 failed，duration `227.04 s`、tests累计 `725.41 s`，命令保持正式 `--maxWorkers=4`。Stage 7—16 未执行；正式日志 `work/p2-formal-local-24e1544-0c72666-d-20260912.log` 为 157492 bytes、SHA-256 `B412BF534DFD39531832CB9CA60FE09CD18EBA4CBB92549416A98F8F943E2A9F`，原 SHA 保持正式 RED且不得重跑。

同一用例曾在 `ba79651` 的 Stage 6 coverage 中以相同 5 秒 timeout 失败；该次运行确有执行者忙循环与失败窗口重叠，因而整场保持“监控污染、无效未完成”，但 `24e1544` 在不枚举进程树、无同类监控负载的新独立正式运行中再次命中完全相同的用例与 watchdog。由此，早先只以监控污染解释该用例并不足够；污染可以放大 Windows 调度长尾，却不是测试 owner 缺失的充分解释。本次 RED 是有效的新本地正式失败，不增加 GitHub remote RED 计数。

该用例不是单一快速断言，而是在同一测试内顺序完成四个冻结阶段：首次安装、保留数据卸载、基于计划 digest 的 stale 拒绝与授权删除、全新重装。两个安装阶段都会物化并封存 Windows stable launcher/runtime/executable/data generation，遍历并哈希 artifact，执行 migration `0001`—`0033`、native owner-only DACL 操作与 file-backed SQLite 持久化。它此前没有按这些阶段拥有 hang watchdog，只继承与平台和工作量无关的 Vitest 通用 5 秒值；Core coverage 又由 package script 显式使用四 worker，覆盖全量 328 文件时会叠加 Windows scheduler/GC/native filesystem/DACL/SQLite 的瞬时长尾。

有界诊断排除了稳定产品或 coverage instrumentation 回归：相同 `24e1544` 的精确用例在非 coverage /4-worker 下 PASS约 `1514 ms`，在 coverage /4-worker 下 PASS约 `1652 ms`；包含该文件和三个重型 Windows lifecycle 文件的四文件 coverage 仍为 249/249 PASS，目标约 `1542 ms`、总 duration `34.26 s`，日志 SHA-256 `2585DE28EFA77708470D6FBF85D207173F04F25F0BFA1B41896B8E407F104CE5`。coverage 本身只给精确用例带来约 9% 开销，没有稳定逼近 5 秒。结合两次完整 coverage 的同点 RED，能闭合到的确定根因是测试 owner 未给四个真实 lifecycle 阶段归属防挂死边界；Windows 调度抖动是触发长尾的动态宿主条件，而不是应当固化成产品性能常数或自动抬高性能门。

最小修复只修改 `apps/core/src/composition/installation-lifecycle-coordinator.test.ts`：冻结 `DELETE_DATA_REINSTALL_LIFECYCLE_PHASES=4`，Windows hang watchdog 按四个完整阶段各保留一个 Vitest 默认 5 秒 fence，得到 `4 × 5000 ms = 20000 ms`；非 Windows 继续使用 Vitest 默认值。该值不是性能预算，不参与产品时延接受判断；四阶段工作量、migration、file-backed SQLite、DACL、hash、worker、coverage、retry、skip、断言与生产代码均未修改，也没有新增 global `testTimeout`、wrapper、fallback、兼容路径或第二 owner。

修复后在锁定 Node `24.19.0` / pnpm `10.30.3`、三份显式 verified artifact、`CI=true`、清空通用 `SAPILUME*` 与独立 D 盘 TEMP/TMP 下，精确 Biome format 与 `git diff --check` PASS；目标完整文件的 coverage /4-worker 为 29/29 PASS，目标用例约 `1509 ms`、总 duration `34.24 s`；Core 四份 typecheck 配置全部 PASS；完整 `test:p2-lifecycle` 为 10 files /143 tests PASS，三个 Windows Job receipt 均 `directExitCode=0`、`timedOut=false`、cleanup PASS、`activeAfterCleanup=0`；完整 `check:source-quality` 为 format 1403 files、native format 23 files、lint 854 files、source-quality tests 9/9 与 custom analyzer PASS。这些是修复与同族证据，不覆盖 `24e1544` 的正式 RED，也不代签新 SHA 的完整 16 段总门。

下一步只允许提交本次 test-owner 修复与记录、把新产品 exact SHA 同步到蓝图 canonical candidate 与 283 项完整性摘要，并在双仓 clean 后从 Stage 1 开始恰好一次新的完整正式门。只有完整本地 PASS 后才允许 push 候选和触发同一 SHA remote 1+7。GitHub run `34617949473` 仍是唯一 remote RED，没有 remote RED #2；物理 Windows、Mac 当前候选真值及其他独立闭合证据仍 pending，总体继续 `P2_I_NOT_CLOSED`。

## 2026-09-12：Windows P2 统一修复收敛、主分支与当前证据身份

产品 `main` 在本次文档同步前为 `bdd0115fa9f0d375f0ec2a534a8e1587ae5eb64d` / tree `2cf5865af168f747bbe958850a4e253c1eb71df1`，并与 `origin/main` 精确一致、工作树 clean。自 `08fc511acde1b3cbf90a8d57e25aa4f81df51615` 起的当前实现链是线性的：`e0cd4a01d904eb6c84c7a46c9b0dc70b59d73d31`（Windows P2 冻结范围统一修复收敛）、`db52efc27054413345099c4232d1c0abe7e7ff70`（MOC 分页 fixture 事务边界）、`37ab16301e2ce9cb565b29b89401f952adda61e5`（Stage 15 聚合预算首版）、`8784c3eb1f201e3c35be898e9b13020a8f6c7751`（Stage 15 最终 90 分钟 Windows 外层预算与 Windows 2/POSIX 4 adverse workers）及 `bdd0115fa9f0d375f0ec2a534a8e1587ae5eb64d`（Stage 16 mutation manifest 局部序号 208/209）。后四个提交没有建立第二实现 owner；它们分别修正测试数据构造或原门禁 owner，且没有缩减断言、样本、mutation 分母或 Mac/POSIX 行为。

`e0cd4a0` 固定了本轮必要产品实现。R-055 在既有 Windows package/lifecycle owner 内把回滚事实升级为 `PACKAGE_UPGRADE_FACTS_V4`，同时保存 previous/target executable inventory、`migrationSourceArtifact`、有界 V3→V4 resume/migration 与原 artifact 清理顺序；不扫描残余目录重建授权，也不改变 Mac 路径。R-057 由 forward-only migration `0033` 把持久 `acceptance_seq` 移到 `se_connector_turns`，inbox 只保留投递状态；遗留顺序无法恢复时写 `acceptance_order_known=0` 并 fail closed，不从时间戳、UUID 或 source-local revision 猜序号。二者均复用原 canonical owner，没有新增模块、队列、wrapper 或第二状态机。

当前本地验证证据必须按提交分开读取。产品 `db52efc` / 蓝图 `919db73789f47c190a84593f328a9ead7d46d8ad` 的正式 `check:p2-06-local` 完成 Stage 1—14；Stage 15 在 adverse mutation baseline preflight 期间被 900000 ms 外层时限终止，收据为 exit 124、`timedOut=true`、cleanup PASS、`activeAfterCleanup=0`，Stage 16 未执行。产品 `8784c3e` 随后在锁定 Node `24.19.0` / pnpm `10.30.3` 下把完整 Stage 15 原命令运行一次至 exit 0：global invariant 28/28、139 个 adverse test files、`717/717` mutations killed、最终 invariant 复检及清理均 PASS。产品 `bdd0115` 再把完整 Stage 16 原命令运行一次至 exit 0：平台合同 83/83、static PASS、platform mutations `295/295`、跨平台 executable adverse mutations 3/3、Windows-only 7/7 全部 killed，清理 PASS 且 `activeAfterCleanup=0`。

蓝图 `5c855031cb98e2ec0aa1a0ab3f70627b2d35c395` 曾精确绑定产品 `bdd0115`；其 283/283 活动文件摘要匹配，standing 原命令 34/34 PASS，root receipt 绑定 39378-byte manifest、SHA-256 `9f675eebc82862ed67d7bc3f760d805d98284d62dbf4dc7d8f0993ed86aee845`。这些事实构成较早 SHA 的 Stage 1—14 前缀、Stage 15 后缀、Stage 16 后缀与 standing，不构成一次同一最终 SHA、未中断的完整 16 段 PASS。本次记录提交是 `bdd0115` 的文档-only 后继；它不改变产品代码、schema、workflow 或门禁 owner，也不会把旧提交证据自动转移到新 HEAD。

分支审计同样保持事实边界：当前本地活动分支只有 `main`；远端另有两个 Dependabot 分支，与 Windows P2 文档同步无关。`archive/windows-owner-only-handle-rights-33e65f1` 是保留的历史归档 tag，其四个独有提交既不是当前 `main` 的祖先，也未与当前 `main` patch-equivalent，不能记为“已经合并”；当前 Windows P2 候选与后续合并输入只以 `main` 为准，归档 tag 不参与门禁或闭合证据。

GitHub 产品 `main` 已推送到 `bdd0115`，但本次文档提交尚未推送；当前 SHA 的 remote Windows 一个 x64 shared preflight 加七个 x64 suites、至少一台独立物理 Windows x64、Mac 真值复核、全部 closure groups、production signing/trust、actual reset、当前用户 cutover 与 release 仍未完成或保持独立授权。Windows 局部验证状态与整体 P2 证据状态不得合并表述，当前继续保持 `P2_I_NOT_CLOSED`。

## 2026-09-08：restore schema owned-object 分母同步根修候选

产品`0fa131bdd65c7bc787bcfcdc7fb4c9ae6ac6e23f` / tree `0f5b4e28a0efa45d6200648550166e44518fbf35`与蓝图`e724a119fa5c552dae9efc360cecdb5b4073d8b9` / tree `4063b8ac972b81fe2b590e4c465a127c5aa672ae`绑定后的唯一完整16段`check:p2-06-local`中，stage 1 frozen offline install、2 source-quality、3 build、4 typecheck、5 root test、6 coverage/critical analyzer、7 Chromium E2E、8完整12叶Windows performance plan、9 portable及10 lifecycle全部PASS；performance receipt为12 /12 completed、notExecuted空、failure null，portable覆盖bridge 18 pass /3 skip、Core 283 pass /1 skip、Control Center 11 /11、Chromium 5 /5与11 /11 mutations，lifecycle为10 files /133 tests。

stage 11 `test:p2-restore`的runtime/build准备PASS，但schema classification 8项为7 pass /1 fail：`scripts/check-p2-restore-schema-classification.test.mjs:35`实际`{objectCount:138, ownedSchemaObjectCount:145}`、期望`{objectCount:138, ownedSchemaObjectCount:144}`。内外Job均direct exit1、`timedOut:false`、`activeAfterCleanup:0`、cleanup PASS；stage 11余下standalone/Core/Control Center/Chromium/13 mutations及stage 12—16未执行。正式日志`work/p2-formal-gate-0fa131b-20260908.log`为310831 bytes、SHA-256 `89C77A834822152CF5E08EB811EDAB07BF056B5C3C50837A75B24382DE997C60`；失败TEMP保留1462 files /247 dirs /28993698 bytes供本轮最终证据核验，该候选保持正式RED。

RED后重新完成1602 /1602 Windows P2全分母审计：tracked1602、missing0、untracked0、13786779 bytes，按`UTF-8(path)+NUL+raw bytes+NUL+lowercase file SHA-256 hex+LF`逐路径汇总的摘要为`5663E798E1503F06D5DBC8F4CEC5B427C68680EE62E48499DA37235D976697A3`，未审0、证据不足0。Windows production/native/shared、32个SQLite migration及索引/事务/恢复、并发/Job/DACL/Credential/Office、六Agent、lifecycle/portable/restore/package/diagnostics、全部caller/test/fixture/static/mutation/performance/workflow/receipt/standing与正式未执行owner均逐项复核；live `.only`与TODO/FIXME为0，三个`.skip`命中只在mutation反例字符串中，没有无界等待、泄漏、第二owner、wrapper、兼容分支、废弃路径或独立问题。

classification checker从32个连续migration构建真实schema并先验证138个table/view与registry一一相等，再枚举全部非autoindex的index/trigger并要求其父表已分类。31→32 migration的唯一owned增量是`0032_model_profile_and_diagnostics_contract.sql`新增partial covering index `cg_operations_diagnostics_summary`，因此计数从144变为145；该索引由diagnostics read model唯一消费，行为、architecture、million-row performance和mutation oracle共同钉定。根因提交`7c4c8df34f086fe781559dc9330f70d226096c25`已同步schemaVersion、registry与这些oracle，却遗漏分类测试的唯一144 literal；production/schema/index均正确，完整问题账本唯一GATE-081是陈旧test denominator。

canonical根修只把`scripts/check-p2-restore-schema-classification.test.mjs:35`的`ownedSchemaObjectCount:144`改为`145`，保留真实枚举、138项registry与全部父表绑定；不改production、migration、registry、index、static/mutation/performance、阈值、timeout、retry、skip、corpus或Mac/POSIX。修后1602 /1602残留复审仍为一个modified、1601个HEAD blob不变，inventory `E62BE99589F3F1F214F898B43745A2554455385F2C868669EC6566E205726B05`，live 144为0、145为1，`git diff --check`通过。Kimi Code`0.39.1`在只读会话`session_46173059-36bf-4d43-accf-f46fc20ca403`独立定位同一第145项、索引oracle、引入提交与唯一literal，并在正式stage归属经本地日志纠正后确认结论不变；Kimi没有编辑、运行验证/门禁或访问远端。

全部受影响及正式未执行focused分母在锁定Node`24.19.0` /pnpm`10.30.3`、三份显式artifact、`CI=true`、清空通用`SAPILUME*`与独立`D:` TEMP中一次有效通过：完整restore为classification 8 /8、standalone `138 objects, 145 indexes/triggers`、Core 17 files /143 pass /1既有skip、Control Center 2 /14、Chromium 1 /1、13 /13 mutations，日志30920 bytes /SHA-256 `56914F04E245D78BFE3B3C8FEDE24A131C099292DB9333176EE87774F66ECC29`；package为Core 18 /74与18 /18 mutations，日志28517 bytes /`554846C5358AA3FFEB2C59D115E4D5F602A8645410374EE279A782B1CD5AEC69`；diagnostics为Core 9 /41、Control Center 2 /12与42 /42 mutations，日志30123 bytes /`33B2F5E74615E27AAE06C5461089EAE2A8279FBE10BACA1047B42497207590AA`。

首次准备global invariants时，执行者把TEMP/TMP指向尚未预建的隔离根，锁定wrapper在pnpm派发前的`mkdtempSync`以ENOENT退出；139-byte日志SHA-256为`7F73814C7DFF6F10D0B0B6DF56668E655AC20061EACE21404D0606E23AD4072A`，测试分母一项未开始。按非零即停止纪律重新完成1602 /1602审计；Kimi与本地均确认自定义TEMP由调用者预建，CI canonical caller也明确先创建，仓内缺陷与独立问题为0。只预建精确空TEMP后，global invariants首次有效运行PASS：self-tests 28 /28、adverse behavior 137 executable files、564 /564 mutations及最终全部global contract，日志71864 bytes /`E97758F2923EF7185252E1A124949F577A0B6910D32231807D7CA36CBC34B361`。platform reliability随后为15 files /74 tests、static PASS、282 /282 mutations，日志39625 bytes /`C7D5F5273D3D2BC174854BD19E14FF2677535EF038CFF62C8E3F3E560A1729A1`。所有有效focused Job均`timedOut:false`、`activeAfterCleanup:0`、cleanup PASS，专用TEMP、s2m、Office与相关进程均已归零。

本节只建立新的本地候选输入，不预写standing或下一次正式总门PASS。必须在本记录加入后重新完成1602 /1602提交前复审和完整source-quality、本地提交产品、把蓝图canonical candidate与283项完整性摘要绑定到新产品exact SHA并提交蓝图，再在双仓clean的新SHA上运行standing focused与恰好一次完整16段正式门。remote Windows 1+7、至少一台独立物理Windows x64、Mac真值复核、全部closure groups、production signing/trust、actual reset、当前用户cutover、release与push仍未执行或未在本轮授权；当前继续保持`P2_I_NOT_CLOSED`。

## 2026-09-08：Windows Source quote 主机调度污染复核候选

产品`1d3ab1907a72faa54c604e1f57f053b2a8deab69` / tree `0fc15bfc824568fc10af16ee83eeec2052491bc9`与蓝图`2add78f89951a1e3f606b674b32ee8b5aa4a421d` / tree `e6fd17849a15036bc9fa602a9a7d05ba99ca7977`绑定后的唯一完整16段`check:p2-06-local`于2026-09-08 12:16:33启动。stage 1 offline frozen install、2 source-quality、3 build、4 typecheck、5 root test、6 coverage/critical analyzer、7 Chromium E2E均PASS；Core root/coverage为1951 passed /57既有platform/real skip，Control Center为293 /293，E2E为89 /89。stage 8的backup-large完整PASS，随后Source的10MiB cold/hot import、20轮300k exact-index、20轮300k Sources projection及joint linkage均PASS。

Source在`300k Source exact quote (32 concurrent HTTP requests)`明确RED：p50 186.6437ms、p95 255.5753ms >220ms、p99 323.5308ms >250ms、max 331.8238ms <350ms、RSS delta 73211904 <83886080、隔离Core服务器event-loop lag p99 52.783487ms >35ms、response 372 <16384。executor按首个正式RED停止，在canonical runner启动第二个cascade case后、其采样开始前终止父会话；因此Source Job receipt及`FORMAL_END`/`FORMAL_EXIT`未形成。Context及stage 8其余叶、stage 9—16均未执行。正式日志为223851 bytes、SHA-256 `75300E4611B8F48DD5CD26DE6DA27852D570701E7997BD79D7AF57BB5E97FD6D`；相关进程与Office顶层目录归零，该候选保持正式RED。

RED后重新完成1602 /1602 Windows P2全分母审计：tracked1602、missing0、untracked0、实际磁盘13781491 bytes；按`UTF-8(path)+NUL+raw bytes+NUL+lowercase file SHA-256 hex+LF`逐路径汇总的显式算法摘要为`3DC626F33E68D8E40B116474D406F2F5F59B276660F2E178B76ABB3124691E90`，未审0、证据不足0。Windows production/native/shared/SQLite/并发/Job/DACL/Credential/Office、六Agent、Core lifecycle、caller/test/fixture/static/mutation/workflow/receipt/standing及全部正式未执行owner均逐项复核；只有3个mutation反例fixture含skip，`.only`、TODO、FIXME为0。没有无界循环、泄漏、第二owner、wrapper、兼容分支、废弃代码或独立问题。

Source production、test、runner、预算与runtime在`3c43c68..1d3ab19`间逐字diff为0；产品差异只含已验证的Evidence Answer fixture及本记录。相同Source字节四次历史quote p95为109.7306、113.4229、115.7672、114.0415ms，lag为18.672、20.097、18.672、22.047ms；只有本轮p50—p99整体约2—2.7倍平移且隔离Core服务器lag同步升至52.783487ms。该测量保持3组warmup、30组sample、32并发共960样本，业务语义、SQL plan、mutation往返、max、RSS和response均正确，而重型exact-index/Sources/joint只慢约2—5%。完整问题账本唯一GATE-080据此归因为Windows主机CPU/系统调度争用，不是production、test fixture、测量owner或预算缺陷；具体外部负载身份无法从仓内证据指认。

canonical处置为结束分析负载、确认低负载，并把昂贵命令输出直接写入日志，避免UI实时复制大量stdout参与调度；这不改变被测进程、命令、corpus、warmup、样本、并发、预算、timeout或断言。Source runner的source/cascade聚合与非零状态保留由static/mutation显式钉定，没有把失败计绿，因此不改runner。Kimi Code`0.39.1`在只读会话`session_46173059-36bf-4d43-accf-f46fc20ca403`独立核对Source diff、历史分布、960样本、服务器侧lag、语义/plan/RSS/response、runner契约与未执行分母，同样结论为系统调度污染、无代码或测试owner缺陷、无第二问题；Kimi没有编辑、运行验证/门禁或访问远端。

在低负载、全新`D:` TEMP、锁定Node`24.19.0` /pnpm`10.30.3`、三份显式artifact、`CI=true`且通用`SAPILUME*`清空环境中，完整canonical `test:performance:p1-global:source`原样运行一次并退出0。source case的cold/hot import、20轮exact-index、20轮Sources projection与joint均PASS；关键960样本quote恢复为p50 93.0396、p95 110.9124、p99 130.6184、max 133.0516ms、RSS 73273344、服务器lag 22.931839ms、response 372，与历史分布一致。cascade case也完整PASS：preview p95 422.4337 /p99-max 442.3778ms，safety candidate 442.2831ms /receipt 414.1555ms，confirm p95 1396.3277 /p99-max 1399.2699ms。日志为29390 bytes、SHA-256 `2AC7DAF4287E99A076DAD85D25A66B404944FEC69DBADD6570C1AC14481F9DB0`；父命令exit0、相关外部进程0、Office顶层目录0，专用TEMP 79 files /4 dirs /3560716 bytes已按精确native realpath删除。该聚焦PASS验证环境归因，但不改写此前正式RED，也不代签16段总门。

本节只记录GATE-080的正式RED、全量审计、零代码处置与聚焦证据，不预写下一次正式总门PASS。必须在记录加入后重新完成1602 /1602复审与完整source-quality、本地提交产品、把蓝图canonical candidate与283项完整性摘要绑定新产品exact SHA、确认双仓clean，再在新SHA上运行一次完整16段正式门。remote Windows 1+7、至少一台独立物理Windows x64、Mac真值复核、standing closure groups、production signing/trust、actual reset、当前用户cutover、release与push仍未执行或未在本轮授权；当前继续保持`P2_I_NOT_CLOSED`。

## 2026-09-08：Evidence Answer strict wire性能夹具同步根修候选

产品`3c43c68699c9890d5e25a5c90f071e6ac9b9e6be` / tree `61fac8c9a6a46df0ac0a01149a07112992e27038`与蓝图`357172fbbe0d4b877e13694244e01766532db10f` / tree `1df2342fff9715532b589ac66069306646e3691e`绑定后的唯一完整16段`check:p2-06-local`从2026-09-08 10:14:37持续至11:29:41。stage 1 offline frozen install、2 source-quality、3 build、4 typecheck、5 root test、6 coverage/critical analyzer、7 Chromium E2E均PASS；Core root/coverage为1951 passed /57既有platform/real skip，Control Center为293 /293，E2E为89 /89。stage 8中backup-large、Source、Context、Projection、Hive、Web、Consolidation、Hybrid与Quality均PASS，随后`performance/p2-evidence-answer.test.ts`在12ms内以`CognitionModelPermanentFailure: invalid evidence answer output`失败。Job direct exit1、timedOut false、activeAfterCleanup0、cleanup PASS；agents/platform performance及stage 9—16未执行。正式日志为251550 bytes、SHA-256 `7F7ABF00AE337FF63E74A6D00EA46CA5B74679B37A4DDFDFDD82F7F157402AE2`，该候选保持正式RED。

RED后重新完成1602 /1602 Windows P2全分母审计：tracked1602、missing0、untracked0，实际磁盘13776435 bytes，路径/字节/file-SHA-256 inventory摘要为`9BF8A11B4B46F874F08F2FB8CB8692047B37623177926752365C3A8A85A36893`，未审0、证据不足0。Evidence Answer直接家族68路径、全部adapter constructor/response fixture、schema/stage/caller/SQLite/HTTP/UI/static/mutation/performance及未执行stage owner逐项复核。`7c4c8df34f086fe781559dc9330f70d226096c25`已把OpenAI Structured Outputs provider边界改为唯一严格`{ result: EvidenceAnswerModelOutput }`wire根，并正确同步adapter单测与HTTP fixture，却遗漏独立performance literal；该fixture仍返回裸`{ kind, claims }`。因此safeParse同时发现必需`result`缺失与wire根`kind/claims`为unrecognized keys。内层100 spans、1 claim、16个唯一citation及claim text均合法；production adapter/schema正确，同根位置只有这一处，独立问题0。pnpm随后显示的`Command "vitest" not found`只是子命令非零后的次生信息，不是依赖根因。

GATE-079唯一根修只修改`apps/core/performance/p2-evidence-answer.test.ts`一个既有响应literal：把原`kind/claims`对象原样移入一个`result`属性。没有修改production、schema、caller、package/performance计划、100-span/16-citation corpus、3 warmups/30 samples、25/50ms local、50ms event-loop、64MiB RSS、256KiB request、16KiB response预算、timeout、retry、skip、prewarm或Mac/POSIX；没有新增共享helper、static字符串代签、wrapper、compatibility路径或第二wire owner。修后仍为1602 tracked、1 modified +1601同HEAD blob，inventory摘要`BA975F8D4FDF7663F6E9914D0829178C8687900B25669B3B20E6194367DCB4BF`，变化文件最长130字符，`git diff --check`通过。

Kimi Code `0.39.1`在只读会话`session_46173059-36bf-4d43-accf-f46fc20ca403`独立核对正式日志、历史、strict wire/domain schema、三个真实响应构造器、68路径家族、mutation与未执行performance owner；它确认production正确、精确safeParse问题、唯一陈旧fixture和单文件修复。修后又复核完整diff、唯一schema owner、常量及固定69字符alias下1427-byte响应体，结论聚焦验证前无阻塞。Kimi没有编辑、运行测试/构建/格式化/门禁或访问远端；其可选static字符串钉建议没有采用，因为性能叶本身是fixture的可执行owner，重复wire文本会成为脆弱的第二owner。

聚焦验证在锁定Node `24.19.0` /pnpm `10.30.3`、三份显式artifact、`CI=true`、清空通用`SAPILUME*`与独立`D:` TEMP中完成：精确Biome 1 file PASS；完整adapter与architecture为2 /2 files、10 /10 tests；canonical性能叶完成全workspace/native build，工具在yield处没有保留父会话末尾receipt，Vitest cache记录该唯一文件`failed:false`、28.2407ms。没有用cache代签退出码，而是在不重复build的情况下仅补齐同一完整Vitest文件的process receipt：1 /1 file、1 /1 test、28ms、exit0。随后完整root source-quality一次退出0：format1378、native22、lint852、checker9 /9与custom analyzer全部PASS。专用TEMP为79 files /3 dirs /3560684 bytes、Office owned目录0、排除查询自身后相关外部进程0，并已按精确路径删除。

本节只建立下一本地候选输入，不预写下一次正式总门PASS。必须在记录加入后重新完成1602 /1602复审与提交前完整source-quality、提交产品、把蓝图canonical candidate与283项完整性摘要绑定新产品exact SHA、确认双仓clean，再运行恰好一次完整16段正式门。remote Windows 1+7、至少一台独立物理Windows x64、Mac真值复核、standing closure groups、production signing/trust、actual reset、当前用户cutover、release与push仍未执行或未在本轮授权；当前继续保持`P2_I_NOT_CLOSED`。

## 2026-09-08：Windows Office workspace 幂等清理根修候选

产品 `94202239a04ad8aec6323a0d5175cdbb99960998` / tree `22a13e19d4c3531ad565866446e808d119f3f7e3` 与蓝图 `d9a8feaab7f7fb26ae07326ddfa9fc99edc84b2f` / tree `5b0eddf7efd6ed96c73ea8511d59b2629f5281ae` 绑定后的完整 16 段 `check:p2-06-local` 中，stage 1 offline frozen install、2 source-quality、3 build、4 typecheck、5 root test均PASS；stage 6 Core coverage唯一失败为`office-worker-pool.test.ts > retires a child whose staged outputs fail digest verification`，结果为1 failed /1949 passed /57既有skip。失败发生在pool close的profile cleanup：workspace已由并发清理移除，native把删除目标已不存在映射为裸`ENOENT`，上层汇总为`OfficeWorkerRetirementFailure`。Core coverage Job direct exit1、`timedOut=false`、`activeAfterCleanup=0`、cleanup PASS；其余coverage/critical analyzer及stage 7—16未执行。正式日志SHA-256为`571A638A27D9A859CB0F4222A8D9E9ABFABC0BA3F8891A96338BB292CA34193E`，该候选保持正式RED。

RED后重新完成1602 /1602 Windows P2全分母审计，未审0、证据不足0。GATE-071确认canonical native Office delete owner没有把parent已缺失、两次观察间workspace消失、枚举后child消失、relative/root删除已完成统一为幂等成功；修复只在删除路径消费精确`ENOENT`，存在路径仍执行handle-relative、reparse-free、exact protected DACL与Low-IL验证，其他错误继续fail closed。GATE-072把Office pool测试teardown收敛为`Promise.allSettled`后无条件删除全部owned目录，再按0/1/多错误原样或聚合抛出。GATE-073让native integration cleanup只重试既有typed cleanup failure；新增真实missing-parent profile测试，并以同名profile可重建证明exact profile已删除。

GATE-074为上述完整行为补齐唯一上下文static与16个mutation反例，消除可由宽泛needle代签的假绿。GATE-075只采用Biome给出的integration数组排版。完整复审又预判原生sandbox会以846个含末尾空段物理段越过production 800行边界；GATE-076没有改阈值或压缩逻辑，而是把cleanup常量、missing classifier与relative/root/tree helper原样迁入同一binding中既有`secure_files_windows_office_support.cc`，internal header只增加四个跨TU声明。迁后sandbox/support按工具口径为682/305行（不计末尾空段），最长均不超过120字符，保持一个cleanup owner且不新增build source。

跨TU迁移后的完整join复审发现GATE-077：classifier定义的static needle会被header声明代签；checker改为带定义花括号的唯一needle，对应mutation实际杀死。首次格式聚焦又由clang-format 19.1.5一次性报告GATE-078：leaf `nt_open`调用需在`&workspace`前换行，单return classifier需收为一行；只采用这两个canonical输出并同步leaf/current-mutant与classifier mutation精确字符串。每次RED均立即停止、重新审完1602分母、形成问题账本并完成修后残留复审，没有原样重跑、自动write、阈值/timeout/retry放宽、skip、预热、Mac/POSIX变化、wrapper或第二owner。

Kimi Code `0.39.1` 在只读会话 `session_46173059-36bf-4d43-accf-f46fc20ca403`独立核对正式栈、native/TS owner、missing-parent fixture、static/mutation精确性、support TU迁移、四个直读invariant、声明代签与formatter字节同步；它撤回了早期对fixture的空验证误判，并确认最终GATE-071—078方案没有同族遗漏。Kimi未编辑文件、运行测试/构建/格式化/门禁或访问远端，本地源码与实际验证仍是最终裁决依据。

聚焦证据均在锁定Node `24.19.0` /pnpm `10.30.3`、三份显式artifact与独立`D:` TEMP中一次通过：精确Biome 1 file及native formatter 22 files日志SHA-256 `F6DD25031CAF73AA37C77A7DCD61A576407637EB92394D40E2278F260A1F2E26`；完整platform reliability为74 /74 tests、282 /282 static mutations、3 /3跨平台与5 /5 Windows行为mutations，最终Job `timedOut=false`、`activeAfterCleanup=0`，日志SHA-256 `64BB246F4FCC285EFEB3F42AB3B3E35B9EC8F337205B425030A0E92CD30CB7B2`；bridge native/launcher/TS build与真实Windows integration 8 /8，日志SHA-256 `840CAC04E060CCFBD5676B711FC32667904473DB0997C57572DAB835FF8F04CE`；完整Core Office文件42 /42，日志SHA-256 `92A1831B9B461DAE66CC95358438EEB29EC519A7CC9C944FF120C40473E9B613`。完整root source-quality随后一次退出0：format 1378、native 22、lint 852、checker 9 /9与custom analyzer全部PASS，日志SHA-256 `BBBD3C49F1CE2538122E5AE57C1ABB5E9C74C82D004C781F42554F8352A8F02E`。所有已完成验证的TEMP、Office owned目录、mutation scratch与相关进程均归零，`git diff --check`通过。

本节只建立新的本地候选输入，不预写下一次正式总门PASS。必须在记录加入后完成最终1602 /1602复审与提交前source-quality、提交产品、把蓝图canonical candidate与283项完整性摘要绑定新产品exact SHA、确认双仓clean，再只运行一次参数中没有多余独立`--`的完整正式16段总门。remote Windows 1+7、至少一台独立物理Windows x64、Mac真值复核、standing closure groups、production signing/trust、actual reset、当前用户cutover、release与push仍未执行或未在本轮授权；当前继续保持`P2_I_NOT_CLOSED`。

## 2026-09-08：Windows Projection lag 测量分母根修候选

产品 `1c0bbb68a59ae17b7483bdbc9a9668121bd5c174` / tree `2a96f3e38109767c8fdb76668b005ba05519b6c0` 与蓝图 `5f7b43d5ac96806ff98e25ce0fce21064f44c64b` / tree `ca1fac0e744b6c4a6676870c57ad7f219b8691f5` 绑定后的完整 16 段 `check:p2-06-local` 中，stage 1 offline frozen install、2 source-quality、3 build、4 typecheck、5 root test、6 coverage/critical coverage、7 Chromium E2E 均实际通过；E2E 为 89 / 89。stage 8 的 backup-large、Source 与 Context 也完整通过，Projection 唯一失败为 event-loop `lagP99Ms=36.208639 > 35`。同一用例的 claim p95 `0.9175 ms`、p99 `0.9782 ms`、max `3.8168 ms`、throughput `119375.62/s` 与 RSS delta `4673536` 均以大幅余量通过原预算，Job `timedOut=false`、`activeAfterCleanup=0`、cleanup PASS。Hive、Web及其后六个 performance leaf与stage 9—16未执行。正式日志为227771 bytes，SHA-256 `E741C0E3484CAE2545C2932A132CE13A6DFF176BF2FA98B29997EAC6CB21467A`，该候选保持正式RED。

RED 后重新完成1602 /1602 Windows P2全分母审计；tracked 1602、missing 0、untracked 0，路径/字节/SHA-256 inventory digest为`1CCA31515BD84BECED33C015E7A9A85AFE97066977CE50344308B29220609175`，未审0、证据不足0。Projection生产claim SQL、Windows SQLite/checkpoint owner、四space batch、250k corpus、bounded plan与DROP INDEX mutation、400×64串行样本、throughput/RSS/lag计时边界及清理均逐项复核。原并发段仅4×2500=10000 receipts；按实测吞吐反算约83.77 ms，加20 ms探针等待，1 ms resolution的P99只有约84—104个样本，一个36 ms Windows scheduler/GC/安全扫描抢占即可占到约1%并支配P99。旧候选同一test/production字节在相近业务指标下曾以`18.677759 ms`通过；本次没有生产退化、锁竞争、错误批处理或资源泄漏。完整问题账本仅新增GATE-068，没有第二独立问题。

GATE-068根修不改production或阈值：现有Projection测试以`CONCURRENT_CLAIM_LOOP_COUNT=4`、`CONCURRENT_CLAIM_TARGET_PER_LOOP=25000`及其乘积`CONCURRENT_CLAIM_TOTAL=100000`作为单一事实链，并发循环、逐loop精确count、数据库processing总量与throughput分子全部消费该链。250k corpus、400×64串行样本、25k串行下限、p95/p99/max/throughput/RSS/lag预算、2分钟timeout、plan/index mutation与cleanup不动；100000并发+25600串行仍只消费125600 receipts。read-model invariant analyzer与fixture同步固定常量链，并新增缩并发target、processing失配、throughput失配及删除精确count proof四个反例。较长窗口让一次孤立stall低于样本的1%，而持续超过1%的event-loop starvation仍会触发原35 ms P99上限。

Kimi Code `0.39.1` 同一只读会话 `session_46173059-36bf-4d43-accf-f46fc20ca403`读取正式日志、旧日志、Projection测试、production claim SQL/batch owner、static/mutation owner与修后完整diff；它独立确认不是production回归、短窗口不足、无第二问题，并逐条确认修后常量链、冻结面、analyzer对真实测试/fixture的匹配和四个adverse case。Kimi没有编辑、运行测试/构建/格式化/门禁、执行git mutation或访问远端；本地源码与验证证据仍是最终裁决依据。

GATE-068最小验证在独立TEMP一次通过：read-model invariant 3 /3、direct analyzer PASS；Projection 1 /1，实际p95 `0.8834 ms`、p99 `1.0131 ms`、max `3.7775 ms`、throughput `131806.21/s`、RSS delta `7372800`、lag P99 `15.966207 ms`。两份日志SHA-256分别为`40B2E4E9D8570B10904DB9C08BD798FA6BE0C64D90431184F4F7BBBFC6F987E3`与`7C8E11D734B351B7934360E11E21F4D59B20BEEE21875CED6BDA2E4DBD7A71BF`。

首次完整source-quality在format阶段一次性列出两处本轮排版差异；按停止规则完成1602 /1602全审后，GATE-069只采用Biome的三处确定性换行。下一次source-quality通过format 1378、native 22、lint 852与checker 9 /9，最后custom analyzer唯一发现static regex物理行194字符超过160；再次全审后，GATE-070在同一函数以三个`String.raw`片段和`\s*`组成更精确的count proof，删除允许任意160字符的旧形态。最终完整source-quality一次退出0：format 1378、native 22、lint 852、checker 9 /9及custom analyzer全部PASS，日志SHA-256 `FAEB7F686315A7523A7ABCFB14277604A6C1EBE759C9543A07B844E7A0615E4E`。每轮RED均未直接修补或原样重跑；每次都先重开1602分母、冻结问题账本并完成修后残留复审。所有已完成验证的专用TEMP与相关进程归零，`git diff --check`通过。

本节只建立下一本地候选输入，不预写正式总门PASS。必须在本记录加入后完成最终1602 /1602审查与提交前source-quality、提交产品、把蓝图canonical candidate及283项完整性摘要绑定到新产品exact SHA、确认双仓clean，然后只在新SHA运行一次完整正式16段总门。remote Windows 1+7、至少一台物理Windows x64、Mac真值复核、standing closure groups、production signing/trust、actual reset、当前用户cutover、release与push均未执行或未在本轮授权；当前继续保持`P2_I_NOT_CLOSED`。

## 2026-09-08：Windows critical-coverage owner 同步根修候选

产品 `069b1f88dd1089e527b6add1817ef638460d6e8c` / tree `c84170f2cb77d20c233e82e7b8ab25b57e22639c` 与蓝图 `795febf8054e450a26aa88b406a6322d73b590ea` / tree `f20b9a498875fd93ed36297a21ca4426238da792` 绑定后，以锁定 Node `24.19.0` / pnpm `10.30.3`、三份显式 artifact、`CI=true`、清空通用 `SAPILUME*` 与独立 `D:` 临时根运行一次有效的完整 16 段 `check:p2-06-local`。stage 1 offline frozen install、stage 2 source-quality、stage 3 build、stage 4 typecheck 与 stage 5 root test 全部 PASS；stage 6 的十个 workspace coverage 也全部执行并通过阈值，Core 为 311 / 321 files、1950 / 2007 tests，Control Center 为 59 / 59 files、293 / 293 tests，其余均为既有显式 platform skip。最后 critical-coverage analyzer 报 Cognition Inspector 一条 source digest drift 与两个 Source Inspector stale alternate owner，stage 6 Job direct exit 1、timedOut false、activeAfterCleanup 0、cleanup PASS；stage 7—16 未执行。正式日志为 167004 bytes，SHA-256 `3F3D6D59F5A41DAED13850D270E0DA803645765476F52024D75F6833BA02A0E4`，该 SHA 保持正式 RED。

RED 后重新完成 1602 / 1602 全分母审计；当前 tree 为 1602 tracked、missing 0、untracked 0、全部 100644，按路径/字节/SHA-256 汇总的 inventory digest 为 `12B7EB831178F2D16EC41DE7B96B373DF6961A0D551CE5A296AE7654554034F0`。十个正式 coverage summary 与完整 registry 独立复算为 uncovered 41、owners 43、unowned 0、stale 2、hash drift 1、marker missing 0，没有第 4 项。完整问题账本只新增 GATE-067：本批修改三个 production 文件并让两个 Source 文件取得真实非零覆盖时，`critical-coverage-owners.v1.json` 没有原子维护；这是 validation owner drift，不是 production、test、coverage threshold 或系统抖动问题。

统一修复只修改该 registry：把仍为 0% line coverage 的 `CognitionInspectorContent.tsx` source digest 更新为当前字节摘要 `62ac602b311e9a3d328cc2ac72a5bb32951b64372e4ce920d59a250e957fbcc3`，保留原 E2E evidence/marker；完整删除 line coverage 已为 55.55% 与 52.51% 的 `SourceInspectorContent.tsx`、`SourceInspectorView.tsx` 两个 stale alternate-owner entry。修后复算为 uncovered 41 / owners 41 / unowned 0 / stale 0 / hash drift 0 / marker missing 0；1601 个 HEAD blob 不变，未发现旧 owner、duplicate、wrapper、compatibility path或第二 owner。

Kimi Code `0.39.1` 同一只读会话 `session_46173059-36bf-4d43-accf-f46fc20ca403`完整读取正式日志尾部、checker、自测、484 行 registry、相关 coverage/marker，并在修后读取当前 registry 与完整 diff；它独立确认三项穷举结果、Cognition 只需更新 digest、两个 Source owner应删除、无第 4 项，修后 diff严格为一行替换与两个 entry删除。Kimi 未编辑文件、未运行测试/构建/门禁/git mutation或访问远端，本地源码与验证证据仍是最终裁决依据。

最小验证在全新隔离 TEMP 一次通过：critical-coverage checker 5 / 5 self-tests，direct analyzer输出 `41 executable alternate owners`；日志 SHA-256 `0A28DB0A08885919ECEFE5CBC9CDF09F3D2A1669049FC2F4C8589E1CC44E9FB2`。完整 root `check:source-quality`随后一次退出 0：format 1378、native 22、lint 852、checker 9 / 9 与 custom analyzer全部 PASS，日志 SHA-256 `F929E95EF1512460133BA84FA67CCB309AB6ABB870407DD2C4F6E40EB13DAAB2`。所有专用 TEMP、scratch与相关进程清理归零，`git diff --check`通过。

本节只建立新的本地候选输入，不预写下一次正式总门 PASS。必须在本记录加入后再次完成提交前 source-quality、提交产品、把蓝图 canonical candidate 与 283 项完整性摘要绑定到新产品 exact SHA、确认双仓 clean，然后只在新 SHA 运行一次完整正式 16 段总门。remote Windows 1+7、至少一台物理 Windows x64、Mac 真值复核、standing closure groups、production signing/trust、actual reset、当前用户 cutover、release 与 push仍未执行或未在本轮授权；当前继续保持 `P2_I_NOT_CLOSED`。

## 2026-09-08：Windows 正式 E2E RED 后的异步 owner 根修候选

产品 `2196717d5077b96c1d820a552b9739c22985ec7e` / tree `9481511d868f5f3fa1ada869dc1d492cb988d1c5` 与蓝图 `7c29e05d4edd3d9ee152cc5ee2906bffd97eb63f` / tree `3cdd1e17d6671024ed99fa7b7a40cea687b91551` 绑定后，以锁定 Node `24.19.0` / pnpm `10.30.3`、三份显式 verified artifact、`CI=true`、清空通用 `SAPILUME*` 与独立 `D:` 临时根运行一次完整 16 段 `check:p2-06-local`。offline frozen install、source-quality、build、typecheck、root test 与 coverage 均实际通过；stage 7 Playwright E2E 完整执行 89 项后为 88 passed / 1 failed，失败是 Source 删除 preview 仍 busy 时可见且 enabled 的 dialog close 被 owner 静默拒绝。stage 8—16 未执行；旧正式日志 `work/p2-formal-gate-2196717-2026-09-07.log` 为 205629 bytes，SHA-256 `40CF0CCB3FD084C12FDD842FE8094D1EC9522E64246F9C92D6C822047D47027B`，该候选保持正式 RED。

RED 后重新完成 1598 / 1598 Windows P2 全分母审计，再将新增测试与 mutation 纳入 1602 / 1602 分母；未审 0、证据不足 0。完整问题账本冻结为 GATE-048—066：统一收敛 Dialog close 可用性、Source 删除 preview、Directory preview/list/entries 与 Configuration catalog/history 的可替换请求 owner；浏览器取消沿唯一 client→HTTP requestSignal→application→module→filesystem 路径传播；success/error/finally 只允许当前 controller/epoch 写状态；Retire 409 迟到结果不能在取消后重开；Conversation 与 Backup 删除无依据的 close guard，Cognition 与已提交 Source 删除通过同一个 `closeDisabled` 契约保持真实不可关闭语义。后续聚焦 RED 又补齐测试 signal identity、typed optional 参数、spy writable promise、失败/成功/迟到覆盖、Backup 真打开状态与 busy Cancel、client forwarding oracle，以及 missing/empty root 对 canonicalize 前和 enumeration 后取消检查的独立杀伤证据；最后 GATE-066 只把 5 个本轮文件恢复为 canonical Biome 排版。没有新增 retry、skip、prewarm、阈值/timeout 放宽、wrapper、compatibility path、第二 owner或 Mac/POSIX 分支。

修后工作树在更新本记录前为 22 modified + 4 new，共 26 个变化路径、1602 个实体文件；其余 1576 个原 HEAD blob不变。全部变化路径与继承分母完成残留复审，旧 busy close guard、无 signal client签名、无 identity fence 写入、Retire 迟到重开、Directory Core 无 signal 路径与废弃 owner 均归零。变化 mutation 为 modal 14 + replaceable request 37，共 51 项，target search 全部精确唯一且 suite/pattern存在；修前后 payload SHA-256 均为 `C2265353C7372E9DB87F16FFACA1A0BFD3855C833B09B99AC9B7E757D20E1463`。修后 1602 文件路径/字节/SHA-256 清单摘要为 `09F0DF45BF14BA5B3044BF3279523E1E2A751EDE10DC1451F1596CF56D2C9A47`。

聚焦证据全部在锁定运行时与隔离临时根中通过：Control Center 38 / 38、Core 78 / 78、完整 root typecheck；Control Center coverage 59 / 59 files 且 11 个 per-file threshold 全部满足，statements/lines `8843/14180 = 62.36%`、functions `454/624 = 72.75%`、branches `1996/2474 = 80.67%`。canonical adverse mutation 最终一次为 `564 / 564` killed、survivor 0、unexecuted 0，日志 SHA-256 `61E77299FF01213DDA285F535D54D07EC313959E3AAEE5BBA9E996803227128B`。GATE-066 五文件 Biome 聚焦检查通过；完整 root `check:source-quality` 随后一次退出 0：format 1378、native 22、lint 852、checker 9 / 9 与 custom analyzer 全部 PASS，日志 SHA-256 `199D035948CBDB418DCF8F240BF6D75AA29911E3699EC92C2BBD29F403DAC165`。每次验证后的专用 TEMP、mutation scratch与相关 Node/pnpm/Vitest/Biome 进程均为 0，`git diff --check`通过。

Kimi Code `0.39.1` 只读会话 `session_46173059-36bf-4d43-accf-f46fc20ca403`参与正式失败、完整 owner 家族、测试假绿、mutation survivor 与 GATE-066 format 的第二意见。其建议中的宽泛 client-forwarding正则经本地内存推演证明会跨方法误匹配，最终采用精确 `toContain`；Kimi 随后确认当前取消链、修后 formatter hunk与 37 个 replaceable mutation字面量一致。Kimi 未编辑文件、未运行测试/构建/门禁或访问远端，本地源码、静态、mutation与行为证据仍是唯一裁决依据。

本节只建立新的本地候选输入，不预写正式总门 PASS。必须在本记录加入后再通过最终 diff/source-quality 复核、本地提交产品、把蓝图 canonical candidate 与 283 项完整性摘要绑定到新产品 exact SHA、确认双仓 clean，然后只运行一次参数中无多余独立 `--` 的完整正式 16 段总门。remote Windows 1+7、至少一台物理 Windows x64、Mac 真值复核、standing closure groups、production signing/trust、actual reset、当前用户 cutover、release 与 push均未执行或未在本轮授权；当前继续保持 `P2_I_NOT_CLOSED`。

## 2026-09-07：Windows P1R-08 样本分母与 DisplayCache CAS 根修候选

产品 `0ceacea169905662557275d9778fc59e6312052b` / tree `6002f74890742b711c6b22bb0cad986e5217706f` 与蓝图 `6d2b9769cae5980fc057ecf686c1fd811b19650a` / tree `9ec92bc7825ff197a77a824852b3f8934ca1ca26` 绑定后，在专用 `D:` 临时根、锁定 Node `24.19.0` / pnpm `10.30.3`、三份显式 runtime artifacts、`CI=true` 与通用 `SAPILUME*` 清空环境中运行一次完整 `check:p2-06-local`。stage 1—7 全部实际通过；stage 8 的 backup、Source、Context、Projection 与 Hive 也实际通过，证明 GATE-039 的容量环境修复有效。Web 首项随后在 `fresh-process script duration p95` 报 `103.058 ms > 100 ms`；按停止规则中断，Web 后三项、其余六个 performance leaf 与 stage 9—16 均未执行。旧日志 SHA-256 为 `F54708F9A3AD36D20946170584F285690ABB3F028A9A6CE6A052B58C0B6F2832`，该候选保持正式 RED。

RED 后重新完成同一 1597 / 1597 Windows P2 分母审计，冻结 GATE-040—043：四个 Windows 性能 owner 都用 5 个样本计算 nearest-rank p95，实际退化为 max；Web 又在断言后才输出聚合值，失败时没有原始样本。根修只把 backup、Source、Hive、Web 的 Windows 样本数改为 20，POSIX/Mac 仍为 5，并让 Web 在首个断言前输出同一 report 的全部原始样本；corpus、warmup、percentile、p95/p99/max、RSS/lag、timeout 与每样本生产生命周期均不变。P1/platform static 与 mutation 同步固定分母；新增 platform mutation 的全局顺序从错误的重复 197 修为唯一 199；Hive 期望数组采用 canonical Biome 形态。完整 platform reliability 266 / 266 mutations、source-quality、backup、Source 与 Hive 聚焦叶均实际通过。

第一次修后 Web 完整叶保留了 20 组 cold 原始样本并证明 script p95/max `79.145/83.525 ms`，但 Workshop 在 5 秒内持续观测 IndexedDB records 为 0。重新完成 1597 / 1597 全审后冻结 GATE-044：`readCachedResponse` 已把 session condition 协调到 Wn，随后返回的 CURRENT Wn+1 响应在 cache write CAS 中被较新的 condition 拒绝，而调用方丢弃 boolean 结果；Session 的 15 秒自愈周期晚于 5 秒产品性能观察窗口。canonical 修复让唯一 `IndexedDisplayCache.write` 返回真实 stored boolean；首次写失败时，`cacheResponse` 只做一次 server session 重读、既有 reconciliation、installation/user 与五项 descriptor 确认，仍为同一响应才再写一次，第二次失败安全结束。没有循环、fallback key、后台 repair、等待放宽或第二 cache owner。

新增及既有 cache unit、P1 static fixture 和 source mutation 的首轮最小验证又诚实暴露 GATE-045—047：positive fixture 缺 boolean write 合同；installation/user 两个边界缺独立 unit/static/mutation 反例；三处函数签名偏离 Biome 单行格式。每次 RED 后都重新完成 1598 / 1598 审计再统一修复。Kimi Code `0.39.1` 的只读会话 `session_11cea8a9-f136-4c52-bf63-733be9077de0` 独立确认 boolean fixture 根因和两个 identity guard 的证据空洞；它没有编辑文件、运行测试、门禁或 mutating git，本地全审仍承担裁决责任。

最终聚焦证据全部绑定当前 1598-entry 工作分母：cache unit 18 / 18、P1 invariant unit 28 / 28、真实 analyzer PASS、display-cache source mutations 9 / 9、platform mutations 266 / 266、完整 source-quality PASS；backup 20 样本日志 SHA-256 `32BF357F71E453FA0407990E091233FE6C5994FCFC1C05833BD452529EFC7945`，Source 为 `AC3E156BAD82A5624805795428D0CB7280488292D92E5AFE248D6ACEE9D6BFF0`，Hive 为 `418F73378A6DC156959CAA579BAA395555C9699C63C7B71C67C2675CD109A186`。最终 Web 完整叶 4 / 4 PASS：cold p95/max `499.6191/507.8048 ms`，parse `12.919/13.409 ms`，compile `30.244/31.531 ms`，evaluate `41.486/41.979 ms`，script `75.542/75.794 ms`；Garden/Sources/Workshop/Hive cold p95 `483.824/476.736/475.626/1013.752 ms`，Hive pan p95 `194.762 ms`，虚拟列表通过。Web 日志 SHA-256 为 `82965E000602A1CCD093B45494FD70D4C2F27F9FC1C5E4290602835F9334ED8C`。

1598 / 1598 最终代码复审为未审 0、证据不足 0、未完成问题 0；没有新增 skip/filter/retry/prewarm、阈值/timeout 放宽、无界循环、wrapper、compatibility path、废弃 owner 或 Mac/POSIX 行为变化。本节只形成新的本地候选输入，不预写正式验收结论。必须在本记录加入后重新通过 source-quality、本地提交产品、把蓝图 canonical candidate 与 283 项摘要绑定到新产品 exact SHA、确认双仓 clean，再从 frozen install 启动一次完整正式总门。remote Windows 1+7、至少一台物理 Windows x64、Mac 真值复核、standing closure groups、production signing/trust、actual reset、当前用户 cutover、release 与 push均未执行；当前继续保持 `P2_I_NOT_CLOSED`。

## 2026-09-07：Windows 正式总门 stage 6 coverage owner 根修候选

产品 `7a8ac08efb4ae04b0e98074111684e3ee6bdfa6b` / tree `a435d3b7d2829b4c12ccd2720ccb2b42a252ffef` 与蓝图 `756322f135e30b9bad44cb7e327c396ca8cc6bf3` / tree `c73c4d7c4f8d3b154c5351acfa263dd4c39e4620` 绑定后的完整 `check:p2-06-local` 中，offline frozen install、source-quality、build、typecheck与root test均实际通过；stage 6全部workspace coverage也通过，随后 canonical critical-coverage analyzer因20条owner drift退出1。诊断精确分为11个仍为0%的source digest漂移、2个assertion marker漂移（其中candidate同时计入hash）和7个已被真实coverage覆盖却仍残留的alternate owner。stage 6 Job direct exit 1、`timedOut=false`、activeAfterCleanup 0；stage 7至16全部未执行。旧正式结果继续保持RED，不由本节的新工作树覆盖。

失败后按同一1597-entry产品tree重新完成Windows production/native/shared/SQLite/concurrency/Job/DACL/Credential/Office/六Agent/lifecycle、全部caller/test/fixture/static/mutation/workflow/receipt/standing、等待/重试/清理与死路径的1597 / 1597审计；未审0、证据不足0。完整问题账本新增三项：GATE-036为`critical-coverage-owners.v1.json`在7c4c8df与471f6ea变化后未原子维护；GATE-037为两个exported analyzer在`process.argv[1]`缺失时调用`pathToFileURL(undefined)`；GATE-038为critical-coverage unit每次泄漏四个系统Temp fixture。Kimi Code只读会话`session_11cea8a9-f136-4c52-bf63-733be9077de0`独立复算相同20条、复现两个import guard缺陷并协助核对历史；它未编辑文件、未运行测试/门禁或mutating git，本地完整审计仍承担裁决责任。

统一根修只修改五个canonical验证文件：更新11个当前逐字节source SHA-256与2个当前更强marker，删除7个stale owner；两个direct-run guard改为仓库既有的undefined防护；两个原unit owner新增真实无argv动态import回归，并由每个TestContext清理自己的fixture root。没有修改生产行为、coverage corpus/threshold、timeout、worker、retry、skip或Mac/POSIX路径，也没有新增registry、wrapper、fallback或第二owner。修后独立复算为uncovered 43、owners 43、unowned 0、stale 0、hash/evidence/marker失败0；1597 / 1597残留复审完成。

聚焦与完整验证均在锁定Node 24.19.0下通过：两个analyzer unit共14 / 14、两个无argv import probe、现有summary上的canonical analyzer`43 executable alternate owners`；完整`check:source-quality`通过format 1373、native 22、lint 852、unit 9 / 9与custom analyzer。完整`test:coverage`退出0：Core 321 files / 2003 tests中311 files passed / 10 skipped、1946 tests passed / 57 skipped，statements/lines 87.2%；Control Center 55 / 55 files、258 / 258 tests，statements/lines 56.53%；critical unit 5 / 5。coverage中的两条session-end watcher error reporting文本是既有故障注入用例主动抛出的受断言输出，不是测试失败。28个历史critical-coverage scratch与24个历史locked-node-gyp scratch已经在精确父目录/前缀/对象类型复验后清理；聚焦、source-quality与coverage结束后两类Temp、`s2m-*`及相关Node进程均为0。

本节只建立新的本地候选输入，不预写最终正式门PASS。必须在本记录加入后完成最终diff/source-quality复核、本地提交产品、把蓝图canonical candidate与283项完整性摘要同步到新产品exact SHA、确认双仓clean，再运行一次参数中无错误独立`--`的完整正式总门。remote Windows 1+7、至少一台物理Windows x64、Mac真值复核、standing closure groups、production signing/trust、actual reset、当前用户cutover、release与push均未执行或未在本轮授权；当前继续保持`P2_I_NOT_CLOSED`。

## 2026-09-07：Windows 正式总门 root-test 调度根修候选

产品 `59e009627d9d409162e7bd6a1ebadea6a6ba0b01` / tree `7a68ebb9fbb57eb17ee12e5f0da2f3384221cb77` 与蓝图 `0a5a69960312442c5ffcdbaeae9f6c3cdc793087` / tree `a1ca170ebd55f259a0372c19240f21982e21788e` 绑定后，首次使用正确参数的完整 `check:p2-06-local` 有效开始。锁定 Node `24.19.0` / pnpm `10.30.3`、三份 verified runtime/header/import-library artifacts 与 `CI=true` 下，offline frozen install、source-quality、build、typecheck 及各自 Windows Job cleanup 通过；root `test` 随后在 Core 得到 1 failed / 310 passed / 10 skipped files、2 failed / 1944 passed / 57 skipped tests。唯一失败文件 `installation-lifecycle-coordinator.test.ts` 的 fresh reinstall credential-0/1 两个参数实例达到默认 5000ms test timeout。root test Job direct exit 1、timedOut false、owned processes 1360、activeAfterCleanup 0、cleanup PASS；总门退出 1，后续 `test:coverage` 至 `check:p2-platform-reliability` 共 11 段均未执行。旧结果保持正式 RED，不被聚焦绿灯或后续新 SHA 覆盖。

失败后按同一精确 1597-entry tree 重新完成 Windows production/native/shared/SQLite/concurrency/Job/DACL/Credential/Office/六 Agent/lifecycle、全部 caller/test/fixture/static/mutation/workflow/receipt/standing、等待/重试/清理与死路径的 1597 / 1597 审计；未审 0、证据不足 0。六个 reinstall prefix 参数来自同一 owner-faithful全链：fresh 实例均执行 install → retained uninstall → authorized delete → reinstall crash at QUARANTINE_READY → resume；effect/credential 三个 fresh 主路径同构，credential store 只是同步内存 Map。production activation wait、process lock arbitration与 stop poll均有界，Job 清理归零；固定成本来自每实例 DACL seal、文件/目录 fsync、SQLite data generation 及 migration 0001–0032。12 logical processors 的 Windows 全 321-file Core 在 regular `maxWorkers: 4` 下仍会让矩阵尾部越过默认 deadline；远端 Windows Core 的既有 canonical worker owner已经是 2。把目标文件移出 root 再由后段 lifecycle gate执行会改变 stage 分母并新增路由 owner，故未采用。

GATE-034 的修复只把 `apps/core/vitest.config.ts` 的 conditional Windows regular worker上限从 4 改为 2，并原子同步 build-script contract、platform denominator与 mutation 196 exact target；POSIX/Mac 仍省略该属性，coverage/adverse 仍为 4、performance 为 1、remote Windows 为 2。全部 321 files / 2003 tests、默认 timeout、assertion、reporter与 corpus不变，没有 retry、skip、prewarm、exclude或串行 wrapper。完整 root `test` 在修后工作树退出 0：Core 311 passed / 10 skipped files、1946 passed / 57 skipped tests，duration 353.96s；先前两个 timeout均实际执行并通过。

同一次全分母审计还独立确认 GATE-035：commit `efd64c2435a344f9e65f319714e07331eb8ac1ed` 将 process directory lock 从 owner-file publication gap改为完整候选目录 fsync后原子 rename，旧 `publicationGraceMs` 消费逻辑已删除，但 config entry、shared policy property及三个 typed caller透传仍留在当前 tree。修复一次删除五处旧 owner与三个随之无用的 config imports；当前 atomic publication/arbitration/token/process-identity/DACL/durability行为不变，全仓旧符号为 0。Kimi Code 只读第二意见会话 `session_b0a4039a-d6e3-46a2-95ed-a1c1e0bc711f` 独立排除 credential/production hang并指出该死配置；它未编辑文件、未运行测试/门禁或 mutating git，本地源码/history/static/行为审计仍独立承担最终判断。

修后证据：`check:source-quality` 完整退出 0（Biome format 1373、native format 22、Biome lint 852、unit 8 / 8、custom analyzer PASS）；build-script contract 3 / 3；相关五个 Core整文件 46 / 46；root typecheck 全部 workspace与 root E2E tsconfig通过；root `test` 完整通过。`check:p2-platform-reliability` 完整退出 0：74 / 74 contracts、static PASS、265 / 265 platform mutations（含更新后的 mutation 196）、嵌套 adverse 3 / 3 与 5 / 5；最终 Job receipt direct exit 0、timedOut false、activeAfterCleanup 0、cleanup PASS。修复工作树在更新本记录前为 9 files、4 insertions / 18 deletions，1597 / 1597 修后复审完成，无旧 owner、wrapper、compatibility、fallback、第二 owner或无用 import残留。

本节只形成新的本地候选输入，不预写正式验收结论。必须在本记录加入后完成最终 diff/source-quality 复核、本地提交产品、把蓝图 candidate与 283 项完整性摘要同步到新产品 exact SHA、确认双仓 clean，再运行一次无独立 `--` 的完整正式总门。remote Windows 1+7、至少一台物理 Windows x64、Mac 真值复核、standing closure groups、production signing/trust、actual reset、当前用户 cutover、release与 push均未执行或未在本轮授权；当前继续保持 `P2_I_NOT_CLOSED`。

## 2026-09-07：Windows P2 全分母审计、统一根修与最终本地候选

本批次从产品 `57fc17764899ba5fc544e549c13dd3a47a8c4c55` / tree `2fcc0f8610aab87905a227b6333851690909ca0e` 接续。更早一次所谓正式总门没有有效开始：传给 pnpm 的参数中多出一个独立 `--`，standing gate 在解析 `--blueprint-root` 时退出 1，依赖准备、source-quality 与其后 14 段全部未执行；该命令没有被记为产品红灯或 PASS，也没有改参数后当场重跑。纠正调用后，锁定 Node `24.19.0` / pnpm `10.30.3` 与三份 verified Node runtime/header/import-library artifacts 的正式门实际开始，离线依赖、source-quality、build 与 typecheck 通过，随后根 `test` 在 321 个 Core 文件中得到 8 failed / 303 passed / 10 skipped、2003 tests 中 8 failed / 1938 passed / 57 skipped并退出 1。Windows Job Object receipt 为 direct exit 1、timedOut false、累计归属 1364 个进程、activeAfterCleanup 0、cleanup PASS；后续 11 段全部未执行。原失败日志 SHA-256 为 `99a75f3be4ef8229ba9f3d5d8f6d294511edcc9b4bfc655990a1cd8d32095128`，旧失败保持失败。

失败后以当前 1597-entry 产品 tree 为不可缩分母，合并已有 1511-entry 独立审计与基线后全部变化，逐项复核 Windows production/native/shared paths、六 Agent、Core/Control Center、SQLite、并发/进程/清理、Office、workflow、static/mutation、fixtures、E2E/performance 与文档；最终为 1597 / 1597 已审、未审 0、证据不足 0。每次聚焦验证再暴露问题时都立即停止，重新完成同一 1597 / 1597 覆盖、增量问题账本、统一修复和修后残留复审后才继续；没有使用“门禁发现一个修一个”的循环。

完整问题账本冻结为 GATE-001—033，按 canonical owner 合并如下：

- GATE-001/006 修正 performance plan 迁移后的 architecture/P1 invariant 与 fixture 漂移；GATE-002/007 修正 Control Center command oracle 拆分后的 architecture 与 adverse mutation suite pin；没有复制旧字面量或测试。
- GATE-003 删除 artifact materializer 的第二个 Windows host selector，由认证后的 `modeClass` 单独拥有 executable 分类；GATE-004 只在 Windows Core regular Vitest 设置 `maxWorkers: 4`，POSIX/Mac 保持属性缺席，三个原 timeout、corpus、deadline、I/O/DACL 与断言均未修改；GATE-005 只把 SAPKG01 独立固定向量更新到 schema 32 的可复现 digest。
- GATE-008/009 为 Windows reusable workflow 增加可覆盖全部 stage/toolchain/finalization 的 120 分钟 job envelope、四个下载的 30 秒连接/300 秒操作上限，并补齐 orchestrator 实际消费的 `integrations/**`、`tests/**` 与根格式/TypeScript/Playwright/Vitest 配置触发分母；未扩大权限、matrix 或行为阈值。
- GATE-010—017 一次修正 P1 source/read-model oracle 对拆分 i18n、exact grant、portable provenance、Hive 路由、command error、Garden method、download deadline mutation 与 job envelope 的旧 pin；GATE-018/019 删除 Reranker 与 taskkill adverse fixtures 对已删除参数的依赖。
- GATE-020—022 让隔离 mutation scratch 动态链接每个实际 workspace `node_modules`，同步 Office testNamePattern并补齐 `readdirSync` import；没有 package-specific allowlist 或缺模块假绿。
- GATE-023/024 修正 Codex TOML 与三个 plugin-definition cap+1 fixtures，使输入先保持合法语法再只越过 byte cap；GATE-025 只恢复 canonical formatter layout；GATE-026 用真实 settlement promise 取代单 microtask 假判定；GATE-027 的 OpenClaw near-limit fixture 改为 39,991 records / 90 markers / 180 turns、90 个 distinct start 共享 39,810 深 parent tail，覆盖真实 memoized lineage 汇合而不缩分母。
- GATE-029 把 workflow mutation order 34/35 的两个超 160 字符 exact search 改为 byte-identical 多行字符串拼接；运行时仍分别是 206/211 bytes、在 target 精确命中一次。GATE-032 把 Core worker bound 从显式 `undefined` 改为 conditional spread，并原子同步 build contract、platform denominator 与 mutation order 196，既满足 `exactOptionalPropertyTypes` 又不改变 POSIX 调度。
- GATE-028/030/031/033 均为执行或证据保留问题：无效 Biome `--check`、direct Node 重复 `node` token、长运行会话未保留 session/exit，以及上下文压缩丢失一次 build-contract TAP/exit。四项均明确记为未知/无效、不算 PASS，不修改源码；完成全分母回退审计后只对同一完整目标允许一次可留证的正确重跑。

Kimi Code 只作为只读第二意见参与，未修改文件、未运行测试或门禁：初次全审会话 `session_93576e7d-98a9-4874-8303-fbd6db06240a` 指出 workflow/P1/mutation 潜伏问题；OpenClaw lineage、source-quality 长行、Vitest exact-optional 与最终 evidence-retention 会话分别为 `session_18841a01-8b50-497d-b578-a61705618fe8`、`session_f7244e2e-1fc8-4ca2-b3c7-3f4ac2856aa8`、`session_437d6432-f757-4eac-8470-53ccc73941bb`、`session_8e521d76-d3cd-4ed1-8f06-e09e9f3fe03b`。所有结论均由本地源码、类型、static、mutation 与行为证据独立复核，Kimi 不代替产品判断或审计责任。

固定最终候选前的完整聚焦证据如下：

- `check:source-quality`：Biome format 1373 files、native format 22 files、Biome lint 852 files、unit 8 / 8、custom analyzer `SAPILUME_SOURCE_QUALITY_V1 passed`；`git diff --check` 通过。
- root typecheck 完整退出 0：contracts、bridge、六 connector、Core 的 production/stable-launcher/test/performance、Control Center 与 root E2E tsconfig 全部执行；GATE-032 的 TS2769 归零。build-script contract 为 3 / 3 actual pass、0 skipped。
- Core 原八失败/同 owner focused group为 9 files、105 pass / 1 既有显式 skip；Control Center command API 为 3 files / 41 tests；OpenClaw reader整文件 5 / 5。真实 P1 analyzer输出 PASS，adverse behavior 为 137 executable files；完整 adverse mutation为 514 / 514 killed。
- 完整 `check:p2-platform-reliability`：74 / 74 contracts、static PASS、265 / 265 platform mutations、嵌套 adverse 3 / 3 与 5 / 5；order 196 与相邻 34/35/195/197/198 均实际 killed。全部 Job receipts direct exit 0、timedOut false、activeAfterCleanup 0、cleanup PASS；最终 aggregate累计归属 721 个进程。
- root build 完整退出 0：10 个 workspace、native `secure_files.node`、canonical Office worker、`windows_office_sandbox_launcher.exe`、stable launcher与 Control Center production bundle均生成；bundle budget 7 / 7。最终 `SAPILUME_DEVELOPMENT_EXECUTABLE_BUILD_RECEIPT_V1` 为 108 files，inventory digest `2bcd3c49217603222108a78640dc0c72f6572201b0f9e97bf67817071574dd32`。

本节只建立最终本地双仓候选的产品事实。必须先提交产品、把蓝图 manifest/产品 tree/完整性摘要同步到该 exact SHA、确认双仓 clean，再以没有独立 `--` 的唯一入口运行一次完整 `check:p2-06-local --blueprint-root <absolute-path>`。即使该本地总门通过，remote Windows 1+7、至少一台物理 Windows x64、Mac 真值复核、standing/closure groups、production signing/trust、actual reset、当前用户 cutover、release 与 push仍未由本节执行或授权；因此当前只能保持 `P2_I_NOT_CLOSED`。

## 2026-08-26：Windows x64 第一阶段缺陷回收、Mac 反向审查与第二阶段候选

物理 Windows 10 x64 证据目录 `sapilume-p2i-windows-final-743829e-20260826-001721` 绑定产品 baseline `743829eb49580d2a9a31358ecf14b816866b7bb9` 与 Windows 候选 `12d39c46adcabc93dbd1086549f97f80cf9af044`。目录列入 `SHA256SUMS` 的 `69/69` 个文件均按原始字节复验通过；累计 patch `22-CUMULATIVE.patch` 的 SHA-256 为 `0d760227a8ff10b7c6260ceec726640aa1d4befb06ce2bfaa1a0e87729dcf387`，在 baseline 上通过 `git apply --check --whitespace=error-all`，并与候选 tree 一致。证据文档 `21-CHANGED-FILES.md` 误写为 `+160/-14`，真实 patch 与 `01-FINAL-REPORT.md` 均为 `7` 文件、`+200/-48`；该文档不一致不改变补丁字节，但不能宣称证据包完全自洽。

第一阶段确认并在既有 owner 上修复五个 Windows-only 根因：隔离 global prefix 未进入 pnpm child `PATH`；pnpm 10 的 build-script approval 未与钉死包名绑定；显式 connector `homeDir` 被 ambient `LOCALAPPDATA` 覆盖；Hermes checkout 继承宿主 `core.autocrlf=true`；OpenClaw version check 使用 ambient Node。对应实现把精确 `--allow-build=<pinned name>` 纳入 locked-pnpm 合同，只给 installer child 注入隔离 `PATH` 与 `core.autocrlf=false`，并让 version check 优先使用 published Node；没有修改宿主 Git 配置、依赖 pin、workflow、timeout、测试断言、当前用户 profile 或启动项。

Mac 反向审查发现 Windows 报告遗漏了正式 source-quality 红灯：新增静态断言把 `scripts/check-p2-platform-reliability.mjs` 从 `799` 行推到 `813` 行，超过既有 `800` 行上限。修复没有提高阈值或压缩断言，而是把 Windows Agent install 静态合同拆到独立 `check-p2-windows-agent-install-contract.mjs`，主 owner 回到 `788` 行；所有原断言与六个新增反例继续生效。旧 repository-local pnpm toolchain 另有 `18` 个既有 Python `.pyc` 污染，已整体移到 `/private/tmp` 可恢复备份，并从钉死 Node `24.19.0` / pnpm `10.30.3` 归档重建；没有把污染目录冒充绿色工具链。

锁定工具链复验通过：platform CLI `34/34`、bridge Windows credential `3/3`、platform static PASS、platform mutations `111/111` 与 adverse mutations `3/3` killed；build、strict typecheck、source quality、`git diff --check` 通过。完整 `pnpm test` 退出 `0`：Core `1303 passed / 23 platform/real-gated skipped`、Control Center `166/166`，其余 workspace packages 全绿。macOS native build 仍有 `18` 个既有 deprecated Security.framework warnings，不属于本批次回归。

首个 Mac 整合提交 `03c4f125276e7cb81da2ed7ddf39c8cced452603` 推送后触发 exact-SHA GitHub run `32934315741`。checkout、锁定工具链、frozen install、Windows native build、workspace build/typecheck、stable runtime、bridge、Core shared 子集、package launcher swap `5/5` 与 Windows process identity `9/9` 均通过；shared preflight 只在 `install-p2-windows-agent.test.mjs` 的静态源码断言失败，因此七个正式 suite 按 orchestrator 合同全部未展开。根因是断言把 `pin.integrity` 与 `pin.name` 之间的源码换行写死为 `LF`，而 GitHub Windows checkout 使用 `CRLF`；生产 installer 合同没有失败。测试 owner 改为精确接受 `LF`/`CRLF` 两种文本换行，不改生产逻辑、workflow、分母、timeout、skip 或 retry；旧 run 保持失败并由后续新 SHA 从头验证。

后续提交 `698e02674ef1e42bfc5c30d52da6cb63a95f4dc4` 的 GitHub run `32935163504` 首次让 shared preflight 在 `5m27s` 完整通过并展开七个正式 cells，但也证明物理机报告所称的“同 workflow 命令”没有覆盖远端真实调度语义。Claude Code、Codex、Cline、OpenClaw、OpenCode 与 Core lifecycle 六个 cell 均收到 `node scripts/p2-windows-ci-suite.mjs "--" "<suite>"`，在任何 suite test 前以 `unknown or missing suite` 失败；canonical workflow 已移除 pnpm 传入脚本的多余 option delimiter，并由静态/反例门锁定 exact suite argument。Hermes 则更早在安装阶段失败：GitHub `pwsh` 的 ambient `PSModulePath` 被 Windows PowerShell 5.1 子进程继承，上游 uv installer 因无法装载系统 `Microsoft.PowerShell.Security` 而未产出 `uv.exe`。Windows PowerShell child environment 现在只绑定 `%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\Modules` 的内置 module owner；物理机证据曾从当前用户 `C:\\Users\\41480\\.local\\bin\\uv.exe` salvage 既有 uv，因此不能代签 cold isolated install。两项根修不修改上游 pin、测试分母、timeout、retry、skip 或当前用户环境；本机新增行为合同 `2/2`，platform CLI 增至 `36/36`，static PASS、platform mutations `113/113` 与 adverse mutations `3/3` killed，source quality 与 `git diff --check` 通过。旧 run 的七个失败继续保留，仍须由后续 exact SHA 从 shared preflight 起重跑。

本批次不是 P2-06I 闭合。旧 exact SHA `743829e` 的 GitHub run `32869433390` 只有 shared preflight 通过，七个正式 suite 全部失败；物理机候选的七个同构 suite 也全部为非零，且 workflow 明确把 Cline/Hermes/OpenClaw/OpenCode 的 Core full coverage 放在正式分母内。因此约 `100` 个 Core Windows 失败、Core lifecycle `24` 个失败、Claude/Codex 各 `2` 个失败及 Cline/OpenClaw `5000 ms` 超时不能以“基线相同”剔除。当前提交只形成下一次 exact-SHA 第二阶段候选；必须先由 GitHub 同一 run 重跑 `1 + 7` 个 x64 cells，再在物理 Windows 对同一 SHA 继续根修并终验。`main` 合入、closure manifest、release 与 cutover 均保持 pending。

## 2026-08-25：exact-SHA shared preflight 的 owner-only HANDLE 权限根修

产品 `f179eecd464bc3c24a6c9b0ecd667135a8105c1b` 的 GitHub orchestrator run `32864243820` 在唯一 x64 shared preflight 阶段失败，因此七个后续 x64 suite 没有展开。失败不是 launcher bytes、package store 或测试超时：`replaceOwnerOnlyFile` 创建 same-parent temporary file 时只申请写入、属性、同步与删除权限，随后同一 canonical owner 却要在该 HANDLE 上读取 owner/DACL 并调用 `SetSecurityInfo` 密封 protected owner-only DACL；HANDLE 缺少 `READ_CONTROL | WRITE_DAC`，Windows 返回 access denied。TypeScript public wrapper 又把 native `(Windows error 5)` 丢弃，只留下泛化的 `WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE: <path>`，使远端日志隐藏了决定性 OS 原因。

根修保持一个 publication owner：只有 `owner_only` replacement 的 temporary HANDLE 额外申请 `READ_CONTROL | WRITE_DAC`，普通 `replaceFile` 的访问合同不变；DACL 仍在原子 publication 之前由既有 `seal_windows_owner_only_dacl` 密封并复验，没有 path-based ACL、fallback、retry、timeout 或第二置换路径。connector error boundary 同时保留 native error message，使下一次真实 Windows 失败能在 GitHub 日志中直接暴露 Win32 error。静态门锁定 HANDLE 权限，行为门锁定 error detail，shared preflight 明确纳入新 wrapper 测试；对应两个 mutation 均被杀死。

本机 TDD 先得到静态门“未申请 DACL control rights”和 public wrapper 丢失 `Windows error 5` 的两个红灯，再完成绿色。锁定 Node `24.19.0` 下 platform static 通过、static mutations `106/106` 与跨平台 adverse mutations `3/3` killed，platform CLI `17/17`；bridge 全套为 `48 passed / 3 Windows-only skipped`。普通全仓 `pnpm test` 从 build-contract 和 development executable 起完整退出 `0`，Core `1303 passed / 23 platform/real-gated skipped`、Control Center `166/166`，其余 workspace package 全部通过；strict typecheck、source quality、普通 build 与 `git diff --check` 也通过。macOS build 仍有 18 个既有 deprecated Security.framework warnings；本机缺少 formal stable-runtime gate 要求的已验证 Node runtime archive 与 headers archive，因此没有把已安装 runtime 冒充该 archive-bound gate 的通过证据。

该本机结果不能编译或执行 `_WIN32` translation unit，也不能代签 MSVC、Win32 HANDLE access mask、DACL 或真实 launcher activation。standing 继续是 `P2_06I_WINDOWS_VALIDATION_IN_PROGRESS`；本批次先形成本地提交，不 push、不触发 GitHub、不触碰物理 Windows、当前用户 Windows 环境、release 或 cutover。下一步须经用户确认后推送同一 exact SHA，先重跑 x64 shared preflight，再由机器依赖决定是否展开其余七个 x64 suite。

## 2026-08-25：Windows 回收补丁进入唯一产品源码仓后的反向根修

用户明确裁决 Sapilume 产品源码的唯一 owner 是 `/Users/zhuwei/sapilume`；Windows checkout 与桌面目录 `sapilume-p2i-windows-final-6cf0069-20260825-221807` 只提供 evidence/patch input，不是源码真值。桌面累计 patch 从产品 baseline `5173b1f5e787d29c6b8e4e083b169e72e0dc2a19` 应用为本机未提交 diff 后接受重新审查，没有复制 Windows 工作树、没有把桌面目录加入 runtime/build owner，也没有 push、remote CI、物理 Windows、当前用户环境、cutover 或 release。

回收补丁确认并修复了 Windows lock identity、stable launcher upgrade 置换、nested materializer 与 backup/snapshot DACL 缺口，但反向审查又复现四个未闭合问题。第一，launcher 的 `remove exact → create` 在两次 syscall 之间崩溃会留下 `file=missing/store=old`，resume 首次读取即 `ENOENT`；新 owner 以 same-parent temporary + flush + native atomic publish 替换 exact old bytes，并能从既有 missing 崩溃状态幂等发布 pinned target。Windows 仅 `replaceOwnerOnlyFile` 在 publication 前密封 explicit protected DACL，通用 `replaceFile` 合同不变，避免修改 Agent profile 等非 installation consumer。第二，SAPBK02 write/restore 在 DACL seal 失败时会泄漏已打开 FileHandle；两条路径现在共享 open→immediate seal owner，任一 seal error 先 close，source 在 destination open/seal 失败时也关闭。第三，stable launcher 曾在 POSIX 无条件要求 Windows-only process identity export，使现有 macOS generation 报 `STABLE_LAUNCHER_NATIVE_DURABILITY_INVALID`；现在只在 win32 要求该 export，macOS 继续只消费 sync owner。第四，Windows native identity 返回 null 后仍落到 `process.kill(pid,0)` 第二活性 owner；现在 Windows stale-lock arbitration 只消费 waitable handle，进程不存在/已退出为 null，OpenProcess/wait/GetProcessTimes 其他失败直接 fail closed，`process.kill` 只保留 POSIX。

TDD 证据先分别得到 launcher missing resume 的 `ENOENT` 红灯与 DACL seal failure 的 `closed=false` 红灯，再得到聚焦绿色。锁定 Node `24.19.0` 下 bridge safe-files 为 `11 passed / 1 platform-gated skipped`；Core launcher atomic/missing、backup handle 与 macOS stable-launcher 为 `11 passed / 3 Windows-only skipped`，其中 stable-launcher 从修复前 `1 passed / 2 failed` 回到 `3/3`。相关 package/materializer/backup 分母为 `41 passed / 12 platform-gated skipped`；development executable smoke 通过。strict typecheck、source quality、platform static 与 `git diff --check` 通过；static mutations `105/105`、跨平台行为 mutations `2/2` killed。macOS native translation units用本机 Node 26 headers diagnostic build成功但有18个既有 deprecated Security.framework warnings，该 diagnostic build不是 locked native formal gate，不能代签 Windows MSVC build。

未闭合边界保持明确：Windows-only identity `9` tests、launcher success/rollback/foreign `3` tests与4个Windows行为mutation在Mac均明确skip；必须由本提交 exact SHA 在真实Windows x64用已验证Node `24.19.0` runtime/headers/pnpm `10.30.3`重建并先跑shared preflight，再展开其余7 cells。GitHub exact-SHA 8 cells、至少一台x64物理机、远程约20秒原故障、production signing/trust、physical acceptance、release/cutover均未执行；P2-06I、Windows formal support与release继续未闭合。蓝图中“D/F不得替换stable launcher bytes”的旧合同与实机事实冲突，必须在设计仓同提交链做amendment，但不在蓝图复制源码。

## 2026-08-25：Windows x64 实机证据回收与 shared-preflight 根修

用户从 Windows x64 实机回收的只读证据目录 `sapilume-p2i-evidence-p2i-09b5516-20260825-045021` 绑定产品 `09b551686d25d1dbc97ce8cb76b7ef04a1875b73`、蓝图 `a97a72842b72a3db70338e551950fe1b2638154a`、Windows 10 Pro x64 build `19045.6466`、Node `24.19.0` x64 与 pnpm `10.30.3`。manifest SHA-256 为 `2afc57a817deab3623f5a09ea0d7f5b7243975545c4f4b8cd755fba36269bd14`，其 18 个列名文件全部通过原始字节 SHA-256 复验；产品与蓝图 checkout 都为 clean，native addon 已在该机真实编译。该目录保持原字节只读，没有被产品修复过程改写。

物理机 shared preflight 中 bridge `32/32` 通过，Core 为 `71 passed / 3 failed`；三个确定性失败都来自 lifecycle operation artifact fixture 用 `mkdir/chmod` 伪造 owner-only 目录，而 Windows `chmod` 不能产生 production owner 所要求的 protected DACL。同一旧产品 SHA 的远端 run `32772402309` 还冻结了一个同大小 overwrite identity race 和两个 stable-launcher `5000 ms` timeout：实机反证证明 Windows 上 `dev/ino/size/mtimeNs` 可在同大小替换后完全不变；stable launcher 在物理机独立运行 `3/3`、约 3 秒通过，远端失败只在它与其余 Core smoke 并行争用时出现。证据还显示 Windows runner 的 `TMP/TEMP` 逃出隔离 root 并留下临时残留。原失败、远端失败和实机通过分别保留，不用 rerun 相互覆盖。

根修只修改四个 canonical owner 边界。第一，DACL adverse fixture 改由 production `publishLifecycleOperationArtifact` 建立，不再用 POSIX mode 冒充 Windows ACL。第二，transient regular-file identity 在 POSIX 绑定 descriptor `ctime`、Windows 绑定 handle-bound `FILE_BASIC_INFO.ChangeTime`；所有 open/read/remove/publish consumer 同步校验。hard-link publication 合法推进 change time，因此三个真实 publication consumer 改用 publish 返回的 post-link identity 删除旧 sibling name；portable durable receipt 仍保持原跨平台字段，没有把瞬时 change time 写成持久真值。第三，stable-launcher 保留原 `5000 ms` 单测预算与完整断言，只从并行 Core smoke 移到同一 shared preflight 的串行命令。第四，reusable workflow 在 checkout 前把 `TMP/TEMP` 都固定到 `$RUNNER_TEMP/sapilume-temp`。没有增加 timeout、retry、skip、fallback、wrapper、兼容分支或第二 identity/cleanup owner。

本地验证在锁定 Node `24.19.0` / pnpm `10.30.3` 下完成：相关 filesystem/lifecycle/stable-launcher 聚焦分母先后 `28/28` 与 publication consumer `40/40` 通过；全仓 build、strict typecheck、source quality、普通测试全部通过，Core `1300 passed / 11 platform-gated skipped`、Control Center `166/166`；platform static 通过、platform mutations `96/96`、锁定工具链 global adverse aggregate 与 mutations `237/237` 通过，`git diff --check` 为零。Mnemos pre-commit guard 没有触发风险。macOS 只能编译 POSIX translation unit，Windows `ChangeTime`、DACL fixture、临时 root 与 preflight 调度仍必须由新产品 exact SHA 在真实 x64 上重新证明。

产品根修提交 `31b801a137710211d0d50b5e795baa9167a98f8e` 推送后触发 exact-SHA orchestrator run `32820707791` / shared job `97717973118`。exact checkout、锁定工具链、frozen install、Windows native build、workspace build/typecheck、stable runtime 与 bridge `32/32` 全部通过；Core shared 子集为 `70 passed / 1 failed`，七个 suite 被 shared machine dependency 正确跳过。唯一失败仍是 `fs-target-discipline` 的同长度原位覆写反例：真实 Windows 可在极短窗口内保持同一 file ID、size、mtime 与 `FILE_BASIC_INFO.ChangeTime`，证明 transient metadata identity 只能识别对象替换，不能独立识别同一对象的内容改写。失败 artifact `p2-shared-preflight-X64-31b801a137710211d0d50b5e795baa9167a98f8e` 的 GitHub 上传 SHA-256 为 `80f211f3413174394e413b5c9ca9ad489283f13dc80a27417b8032805f42718b`；旧失败保持失败，不以重跑覆盖。

后续根修仍在单一 regular-file owner 内完成：staging writer 在写入时增量计算 exact content SHA-256，并只把它附着在 process-local transient identity；publication、独立读取与 cleanup 在 identity-pinned descriptor 上复算摘要，摘要或前后 metadata 任一漂移即 fail closed。Windows verification descriptor 不共享写权限，使摘要校验与 native remove 之间不能插入并发 writer；删除在 held descriptor 下发起，descriptor 关闭后再 flush parent，以兼容 delete-pending 语义。跨平台 durable receipt、发现 identity 与业务状态均未新增摘要字段，没有第二 identity owner、fallback、retry、timeout、skip 或兼容分支。静态门新增 staging digest、同 identity rewrite rejection 与 Windows no-write-share 三项真实 consumer 断言，platform mutation 分母增至 `99/99`。

该修复的本地验证已通过 build、strict typecheck、source quality、普通全仓测试（Core `1300 passed / 11 platform-gated skipped`、Control Center `166/166`）、platform static、platform mutations `99/99`，以及锁定 Node `24.19.0` / pnpm `10.30.3` 的 global adverse aggregate 与 mutations `237/237`；`git diff --check` 为零。macOS 侧不能代签 Windows share mode、delete-pending 与 MSVC/runtime 行为，新提交仍须取得真实 x64 exact-SHA shared preflight 和随后七个 suite。

因此 standing 继续是 `P2_06I_WINDOWS_VALIDATION_IN_PROGRESS`，不宣称 P2-I 或 Windows 版已经通过。下一步是提交并推送上述修复，先取得同一新 commit 的 x64 shared preflight，再由机器依赖展开六个 Agent 与 Core lifecycle，共 `8` 个 remote cells；随后仍须在至少一台 x64 物理机重跑同一 shared preflight/验收并提交新 manifest。当前没有 release、cutover，也没有修改 Windows 当前用户 credential/profile/startup。

## 2026-08-25：重启后 APFS root identity、durable repair resume 与当前用户 retained-data 重装闭环

重启后的只读预检确认产品从 clean `5235e103e3c157fdf9eec722d09dc3ff01157b4d` 开始，蓝图已绑定该提交；Core 保持停用。同一路径、inode 与 inventory 在重启后只有 APFS root 的 `st_dev` 从 `16777232` 变为 `16777229`，既有 `ROOT_IDENTITY_V1` 却把 Darwin device number 当成跨重启稳定身份，导致 stable launcher/repair 错误拒绝合法安装。根修提交 `59dd624b37f39aca1de5c871cf7889b5ae1ca9e9` 保持单一 identity owner：Darwin 持久比较只绑定 canonical path hash 与 inode，Windows 仍绑定 device 与 inode；repair 的 begin CAS 同时原子刷新 executable、data 与 external-assets 三个当前 device observation。没有 fallback、第二 identity、兼容 wrapper 或手工改 store。聚焦 `35/35`、strict typecheck、source quality、platform static、platform mutations `85/85`、全仓普通测试和 global adverse `132` / mutations `236/236` 全部通过；全仓日志 `/private/tmp/sapilume-root-identity-pnpm-test-20260825-r2.log` SHA-256 为 `9c5cc6addc71425640abe62cf91860bc147b90157bf6f4e161586012be0ba1c4`，global invariant 日志 SHA-256 为 `ea4ed5716efdb8f23539bbc0b45a807568327dea98964dd2f3e9e7e0ee200522`。

第一次当前用户非 TTY repair 正确拒绝 Homebrew Node caller 且没有进入 SecurityAgent，但在将 durable `REPAIR` 写为 `APPLYING` 后暴露 production facade 仍调用 `install`，后者拒绝接管已有 repair operation；该 store-owned operation 不能由重跑或手工清理伪闭合。提交 `c6bbaa9ba09034c55c4dde429d192202a97a5f4a` 只修复既有 `ProductionInstallationLifecycle.repair` owner：发现当前 operation kind 为 `REPAIR` 时恢复 coordinator repair 并在返回前断言 installed。TDD 先逐字复现 takeover 拒绝，再覆盖 effect/service crash 后从 production surface 恢复；typecheck、source quality、platform static、platform mutations `86/86` 与完整普通测试通过。完整日志 `/private/tmp/sapilume-repair-resume-pnpm-test-20260825-r2.log` SHA-256 为 `cd8fe87e169fd4ae027b77e987028a50aef666eb0107cec0d76e86e1aa1e6fec`。绑定该 exact SHA 和计划 `sha256:6b0bfef23b63a3f01373bf925bbef8babb2df2f145eb94d3ce6978ac3a3278b8` 的最终 `macOS-real` 通过 `4/4`，专用 Keychain、唯一 test launchd label/process/plist 与临时 root 全部清零；计划/执行日志 SHA-256 分别为 `7faba8d0f81b97fe46e89110c342571bdf7b1100f087781fd248a50e9de3be2b` / `ec3209c06f8a2968ac3f18a243f334463b88f3fac47990ebda6552cab6cbe03b`。

随后当前用户 durable repair 在受信任的 repo-published Node 下完成：lifecycle store revision `19`、barrier `OPEN / REPAIR_COMPLETED`、operation/control 均为 `null`、operational health 为 `HEALTHY`，三个 root identity 的当前 device observation 均为 `16777229`；三个 credential ref 的 ACL executable metadata 也都与稳定安装 Node `/Users/zhuwei/Library/Application Support/Sapilume/control/runtime/node-24.19.0-darwin-arm64/bin/node` 相等。repair 日志 `/private/tmp/sapilume-current-user-repair-c6bbaa9-20260825-r2.log` SHA-256 为 `d2970c2d9ff32aa626afc5932450b21c108e653474b4ac6770b0c7b6d3fdbd94`。但该命令同时报告 `DIAGNOSTIC_SQLITE_CHILD_FAILED` 并退出 `1`，恢复的 Core 没有监听 `23117`，且出现 `SecurityAgent`，因此不能把 store repair completion 冒充纵向验收通过。

现场冻结证明活动 executable generation 仍是此前当前用户纵向验收安装的 `9e4a7fd1531548099d7667a77402e9351c40819a` / `DEVELOPMENT_LOCAL`，活动 entrypoint digest 为 `e1ecc51050c3c5874d3df3ffc93efe881e5a1c8e3a73f15b22baea1393eb72cd`；其 native addon SHA-256 为 `8864dbf6fe254dc9da9ee6adc837b8c363a16fbabc7012e09259007f77fec094`，不包含 `5235e103` 引入的 `MACOS_KEYCHAIN_INTERACTION_POLICY_FAILED` 非交互策略。当前构建的 entrypoint/addon digest 分别为 `eb17a62c288d843ea86d057339de9ce5e340411cd41f96973432c65726203623` / `f2461e9ada16e3419cb2b2634518e9307ae9dd555e78445f628fe0979f1f3545`；ordinary repair 按设计只修复 service/effects/credential ACL，不替换 executable generation。为阻止旧代码继续弹授权窗，已精确 disable + bootout `gui/501/com.sapilume.core` 并结束对应 SecurityAgent；最终 Core 为 disabled/unregistered，SecurityAgent 不存在，14 项 native effects、三个 credential refs、活动 data generation 与 lifecycle store 均保留。没有原位篡改安装代、repo serve fallback、store 手改、push、cutover 或 release。下一步必须在单一 installation owner 下经另行授权的 retained-data uninstall → current development install，或走尚未授权的 formal package upgrade/trust 路径；在 current code 真实启动、HTTP/UI/重启与无密码窗闭合前，GitHub push 继续暂停。

用户在重启清除卡死的 `securityd` 授权会话后明确批准继续当前用户 retained-data uninstall → current development install。首个 install 预检在任何持久 mutation 前正确拒绝仓库缺失的 stable-runtime artifact；补齐锁定 Node `24.19.0` runtime/headers 后，canonical lifecycle owner 完成 retained uninstall，store 到达 `UNINSTALLED_DATA_RETAINED`，原 data generation 保留，effects 与 credential refs 归零，service 不存在。随后 install 暴露旧 stable launcher 已由同一 installation owner 发布、但 reinstall 把它一律当 foreign drift 的根因。提交 `06adbd61a5c82f878a7a7a4aadaef575f327bf94` 只允许在旧 lifecycle inventory digest 精确匹配时原位替换 owned launcher；foreign drift 仍 fail closed。聚焦 lifecycle `21/21`、strict typecheck、source quality、platform static、platform mutations `89/89`、全仓普通测试与 global adverse `132` / mutations `236/236` 全部通过，没有新增 owner、wrapper、兼容分支或 fallback。

恢复同一 durable install operation 时，定义文件已精确发布但 native service registration 因先前 disabled/bootout 而不存在；旧 resume 路径仅执行 `kickstart`，因此不能恢复缺失注册。提交 `77d9857bdff0b9865c443d05474f85de09d8bbdd` 在唯一 coordinator 中先查询 registration：已加载才 kickstart，未加载则由既有 install owner 重新 bootstrap；新增红灯 fixture 与 adverse mutation 都锁定“definition present / registration absent”状态。聚焦 coordinator `18/18`、strict typecheck、source quality、platform static、platform mutations `89/89`、完整普通测试（Core `1300 passed / 11 platform-gated skipped`、Control Center `166/166`）及 global adverse `132` / mutations `237/237` 全部通过。全仓与 global invariant 日志 SHA-256 分别为 `3929d6c409e57f8da7e6ed7c5c3dec5321c315e9fbbfc22a236911b510562317` / `8e2fc90887b9e95d940ac9918ebd3ffd49a013b97ed9594bcb118142c2fa441a`。

绑定 `77d9857` 与计划 `sha256:421e8eefc29b09cc6de6eb744be76d712645e9b4aba01026d00acdeb26b590c6` 的 exact-SHA `macOS-real` 通过 `4/4`；执行日志 `/private/tmp/sapilume-macos-real-77d9857-20260825.log` SHA-256 为 `3476cee94f195197e775d64961b8511b03ff758fae504247cfcf85df908bf74b`，专用 Keychain、唯一 test launchd label/process/plist 与临时 root 全部清零，且没有 SecurityAgent。为保证最终安装代实际来自该修复代码而非先前被冻结的 target，随后又由同一 canonical owner 执行一次标准 retained uninstall/reinstall；uninstall 与最终 install 日志 SHA-256 分别为 `babfee1ffaa3e6c82826920c539252ab5c58074b46d66fe6e4e2011e71cbbae7` / `7c5d800e799a1664fce78042f92d3a0aea650c0a591699272f263b06cd885667`。

最终 install terminal receipt 的 revision 为 `49`；Codex binding 恢复后 lifecycle store projection 为 `50`，mode/barrier/health 为 `ACTIVE / OPEN / HEALTHY`，operation 为 `null`。原 data generation `9e93d3c3-a1e7-431f-be10-f531de80ad53` 未变，新 executable generation 为 `ec63b385-d5c7-47a9-9909-47488056812a`，build identity 为 `Fyb0GgJzQw1pL6zUX-ktXfZQ56CTFkotGNCMl7gS5G8`，inventory digest 为 `a9bda0bbcc09ea6fd6c366be27930a281b561a658b348f594b313b6388a7baf2`，14 项 native effects 全部恢复。Codex 通过官方 `SessionStart` synthetic probe 重新建立 active binding；metadata-only native inspection 证明 connector、Control Center 与 Codex binding 三个 credential item 均为 `PRESENT / CURRENT`，ACL executable 都精确绑定 `/Users/zhuwei/Library/Application Support/Sapilume/control/runtime/node-24.19.0-darwin-arm64/bin/node`。真实 `launchctl` SIGTERM 重启后 PID 从 `41393` 变为 `42891`，health 返回 `status=ok`，installation-scoped canonical UI URL 返回 HTTP `200`。全程没有读取真实用户内容或 Keychain secret bytes，没有手改 store、repo serve、fallback、cutover 或 release；最终检查没有 SecurityAgent，也没有密码授权窗。

## 2026-08-24：生产安装完全重置与 macOS 当前用户验收准备

当前用户旧安装已被精确识别为 retired Project family，而不是可由 ordinary lifecycle adoption 原位升级的 global-v1 安装；继续给 adoption 叠加历史 schema 分支会把旧 runtime 变成永久第二 owner。用户因此批准一个独立、两阶段、digest-bound 的生产安装重置动作。它只接受 macOS 当前用户默认安装根，`reset --plan` 不接受 `--data-dir` 且全程只读，`reset --execute` 只接受计划返回的 canonical `sha256:` digest；Windows x64 与 ARM64 都没有空 adapter 或兼容实现。

唯一 `installation-reset` owner 同时支持 retired Project family 与当前 global-v1 的完整安装归档替换，但不会迁移旧业务数据，也不会预建 UI、第二状态机或新 lifecycle 数据。计划绑定安装根 dev/inode、逐文件 bytes/mode/SHA-256、source family、installation identity、原生 Core service definition、canonical Agent effect denominator 与 credential refs；凭据计划只从 identity/SQLite 或 lifecycle store 推导引用，不读取 Keychain secret。执行先卸载精确 service、持有旧 Core lock、保存 `0600` canonical plan、清除 exact native effects/service，再把旧安装根原子移入 digest-derived sibling recovery，并发布一个空的 `0700` 根交还既有 `install` owner。它不在顶层创建无人消费的 `sapilume.db`，也不自动安装或 cutover。

第一个 credential delete 调用是不可逆边界。边界前任一 service/effect/filesystem 失败都会恢复旧根、重新应用已部分移除的 effect 并重装原 service；边界后失败保留恢复目录和空新根，同一 digest 从 recovery 内不可变计划复验 archived root identity/inventory 后幂等续删。macOS native Keychain delete 同时在唯一 Security.framework owner 内改为只取得 item reference、不 materialize secret bytes，删除后再次查询并只接受 `errSecItemNotFound`。旧 `test-data-reset` 源码、测试、CLI 路径和可靠性门引用在同一切片删除；external-effect context 中从未被生产 owner 消费的 `pair` 字段也随所有 caller 一次性移除，没有 wrapper、fallback、兼容分支、废弃注释或孤岛 import。

提交前验证已通过原生 addon build、strict typecheck、source quality、platform static gate、reset/rollback/retry/global-family/credential-reference focused tests及完整 `pnpm test`。后者的静默原始日志为 `/private/tmp/sapilume-installation-reset-pnpm-test.log`，SHA-256 `43664cb6c2327dbb9d5b9946cfeda0b9bfb2b694042d4a4776d0cbdbacb50657`；Core `1291 passed / 11 platform-gated skipped`，Control Center `166/166`，其余八个 workspace 全部通过。第一次完整测试暴露 repair 校验误把 repair subset 当作 registry 完整分母，已恢复为 store 的完整 effect denominator 并在同一全量测试中闭合，未缩分母、加 retry/skip 或放宽断言。

产品 `6fe8454522037416e5ce96a7fc983f51c34d7c30` 与蓝图 manifest 精确同步后，从 frozen install 起执行的首个完整 `check:p2-06-local` 通过 source/build/typecheck、普通测试、coverage、Chromium E2E `68/68`、全部 P1/P2 performance、portable/lifecycle/restore/package/diagnostics 与 `132` 个 adverse test files，最后在 global mutation target preflight 正确判红。原始日志 `/private/tmp/sapilume-p2-06-local-6fe8454-20260824.log` 的 SHA-256 为 `6122898e3b260926a1ea619bde084b59eab1980860325cf89ed99360a6ee766c`。失败根因不是产品运行行为：新增公开 `reset` 后，“禁止旧 unmanaged serve 复活”的 mutant 仍逐字绑定旧六命令数组，导致 mutation owner 的 denominator 漂移。根修只把该 mutant 的 search/replacement 同步为包含 `reset` 的七命令数组，仍插入 `serve` 并由同一个 architecture suite 杀死；没有删除 mutant、缩分母、加 skip/retry 或把失败重跑记绿。该修复会形成新的产品 SHA，蓝图、完整本地门和 macOS-real 均须重新绑定。

绑定修复候选 `e583743fb7212135f97e27d6baff0586e9376643` 的第二个完整门再次通过 frozen install、普通测试/coverage、Chromium E2E `68/68`、完整 performance、portable/lifecycle/restore/package/diagnostics、`132` 个 adverse files 与 global mutations `236/236`；更新后的 unmanaged-serve mutant 已在完整分母中被真实杀死。命令最后只在 P1 global invariant 判红，原始日志 `/private/tmp/sapilume-p2-06-local-e583743-20260824.log` SHA-256 为 `6912e50d45056ed22bae2fdad6fa71f5cfe7d969c78cab808b7d11bc4ed83bc2`。根因是旧 invariant 把生产源码中的任意 Project token 和 legacy/Project 邻接都当作恢复 runtime compatibility，无法表达 reset 只读识别 retired family 后永久归档并发布空根的合法 destructive classifier。根修没有拆词、改名或把生产路径列入宽泛 ignore：global 分析单独投影唯一 `installation-reset.ts` classifier，要求精确 4 个 `retired-project-family` 引用、唯一 `uc_projects` marker、global family 排他检查、`READY_FOR_FRESH_INSTALL` 结果以及 service/effect 的 exact destructive dispatch；只有完整合同成立才从 Project runtime/legacy denominator 中分离。复制到第二文件、增加第五个 Project authority 或改成非 fresh state 的普通 invariant tests 都必须失败。当前 live invariant 显式报告 classifier `valid=true`、Project authority `0`、live legacy `0`；新修复仍须形成 SHA、同步蓝图并从头取得完整门。

最终候选 `80d097a3f4e4dd25a7e2d73e3f00ff245db9366d` 的完整 `check:p2-06-local` 从 frozen install 起 exit `0`；日志 `/private/tmp/sapilume-p2-06-local-80d097a-20260824.log` SHA-256 为 `e8e00441b26f8e95500613bff328d7ed6058cc38f9eb58c84b7b5d2b2f23014b`，Chromium E2E `68/68`、adverse behavior `132` 个可执行文件、global mutations `236/236`、platform mutations `83/83` 与最终 global invariant 全部通过。用户随后单独确认 plan digest `sha256:90f5b7321d981b3de7599d2aa583da6f3507b407fb88a5f061e8528918589fb5`，同 SHA 的 `macOS-real` `2/2` 通过；日志 SHA-256 为 `c05460bc432cc6ff60c33f1d7af0bdd91eab2384f8e0a34d28296de65f730f91`，专用 Keychain、唯一 launchd label/process/plist 和临时 root 全部清零。

随后第一次当前用户只读 `reset --plan` 在任何 service/effect/Keychain/filesystem mutation 前以 `no such table: uc_credential_cleanup_operations` 判红。当前用户 retired Project DB 合法早于该 cleanup owner，但 `legacy-credential-census` 直接查询了只在后续 schema 中存在的表。根修仍留在唯一 census owner：先从 `sqlite_schema` 精确判断该对象；不存在时表示该历史代际没有 pending cleanup owner，存在时必须仍是唯一 table 并执行原严格查询，identity registry 的全量引用闭合继续拒绝任何未解释 credential ref。retired reset fixture 删除了虚构的 cleanup table，TDD 先复现 `4` 个路径失败，再与 census 组合形成 `11/11` 绿色；没有 catch-and-ignore、临时表、schema 伪造、第二 census 或手工 plan。该修复必须形成新 SHA并重新取得完整本地门与 exact-SHA `macOS-real`，之后才可重新生成当前用户只读 plan。

修复提交 `bebfd0e7e66decc0ebd7964214823194b6f249b1` 的完整 `check:p2-06-local` 从 frozen install 起 exit `0`；日志 `/private/tmp/sapilume-p2-06-local-bebfd0e-20260824.log` SHA-256 为 `5131df76b8a63872b61f988c107f174d86e2f56c09f8c26f639f1e86bb00f3f0`，Chromium E2E `68/68`、adverse behavior `132` 个可执行文件、global mutations `236/236`、platform mutations `83/83` 与最终 global invariant 全部通过。用户随后确认计划摘要 `sha256:750fbd022d4676df820a07c6d03f74a8562d6504a16bebc778ddfa6d97b8bd51`；同 SHA 的 `macOS-real` `2/2` 通过，日志 SHA-256 为 `fbc256829b218d22553ed7f01b76b8393661093e230eb95ef9f0479a144e3687`，专用 Keychain、唯一测试 launchd label/process/plist 与临时 root 全部清零。

第二次当前用户只读 `reset --plan` 又在任何 mutation 前以 `installed native service definition is foreign or changed` 判红。metadata-only 诊断冻结的实际 plist 是 `0600` direct regular file，SHA-256 `9f104caa07fa4e4e378d99152764246a64c43838c7e029ff9c0b22ccb61733d4`；它与 retired service canonical definition 只有第一项 ProgramArgument 不同：安装时记录 `/opt/homebrew/Cellar/node/26.5.0/bin/node`，而验收使用锁定 Node `24.19.0`。根修仍位于唯一 `installation-reset` owner：用 native renderer 的单一 marker 精确隔离安装时 executable，只接受有界、canonical absolute 且 basename 为 `node` 的路径，并重新 render 后要求除该槽位外完整 definition 逐字相同；plan 同时绑定该 executable 与实际 definition digest，execute 必须重构并复验 digest 后才能调用既有 native uninstall owner。Core path、其余参数、环境、日志、label 或任一其他字节漂移继续 fail closed。retired fixture 改用不同的安装时 Node 后先复现 `4` 个失败，修复后与 census 组合 `13/13` 通过，并新增 foreign Core path 与 non-Node executable 两个拒绝反例；未提交候选的当前用户只读诊断已能生成完整计划，但该 digest 不代签后续 exact SHA。没有宽泛 ignore、plist fallback、第二 service owner、兼容 wrapper 或实际用户环境 mutation。

预提交聚合检查的 `132` 个 adverse behavior files 与 `236/236` global mutations 全部通过，最后只有 global invariant 因仍逐字绑定旧 service-dispatch 代码形态而判红。该 gate 没有加入 ignore：唯一 destructive classifier 投影改为要求 `retired-project-family` 仍只有 `4` 个引用、service dispatch 明确区分 retired/current，且 retired descriptor 必须消费 plan 中绑定的 `programExecutable`；删除该消费的新反例必须失败。更新后的 invariant tests `24/24` 与 live analysis 均通过，Project authority `0`、live legacy `0`、classifier `valid=true`。

产品 `287597c9b36d437b47fbb791f6fb2da7ec910e85` 随后取得 exact-SHA 完整 `check:p2-06-local` exit `0` 与独立 `macOS-real` `2/2`；本地门日志 SHA-256 为 `cfe552a19b04a24f5ea02e304ffde25cf1fdb865237cfb711789850e785467cd`，macOS-real 计划/执行日志 SHA-256 分别为 `0ba83bb016b3b0d5e732dce8d4f90c62f2f473c1fc4c5ce2fd2a0d3ccf73177c` / `84b25a605117fbb545477fb7ee52927eb11e0e4c932b19588e426224885297b2`。测试临时 Keychain、launchd target/process 与 root 均清零。当前用户旧 service 因保留在标准 LaunchAgents 目录而在单独 `bootout` 后自动重载；用户授权的 `launchctl disable gui/501/com.sapilume.core` 加 `bootout` 最终形成稳定冻结，plist 原字节 SHA-256 `9f104caa07fa4e4e378d99152764246a64c43838c7e029ff9c0b22ccb61733d4` 保持不变。

两个等待用户确认的 reset plan 均因当前 Codex 会话继续经旧 plugin 写入 diagnostics 而在 execute 前被逐字 preflight 拒绝，没有进入产品 mutation。用户随后明确授权剩余当前用户纵向验收不再逐次停顿；同一 shell 内生成并立即交给 canonical owner 的计划 `sha256:570bae3d082aae17da5fa0b0287a5b8d2a9ff9c8f382b3ee2d06aa0cde6e891e` 仍由 execute 自己重建复验，但在 native effect cleanup 后返回 `INSTALLATION_RESET_EXECUTION_FAILED`。现场证明旧 root dev/inode、DB、identity、inventory 与 plist 均回到原路径，recovery/staging 不存在、三个 credential refs 未删、service 保持 disabled/unregistered；没有读取真实业务行或 Keychain secret bytes。

该失败暴露三个同一因果链根因。retired plan 为允许合法历史版本而显式跳过 current-definition 校验，execute 却复用 strict current `remove`；旧 marketplace 的 journal/object root 合法但模板字节早于当前 renderer，因此 strict query 在已成功移除 plugin 后拒绝 marketplace。rollback 随后无条件重放完整 effect set，把并未成功移除的 marketplace 用当前模板重写；四个生成文件的失败前 bytes/mode/SHA 已由授权 plan 保留，但 hooks 无受控逐字副本，不能把当前 recovery 冒充失败前 exact copy。最后，临时 launchd disable 使 rollback 的 service `install` 无法 bootstrap，旧 generic `AggregateError` 又丢失首因与子错误文本。业务 DB 与 secret 未发生该漂移；rollback 后 native query 证明 Codex plugin/marketplace 已处于当前 canonical definition。

根修仍只位于既有 native owner 与唯一 `installation-reset` owner：Codex owner 新增 journaled retired cleanup，只允许同一 plugin ID 与逐字相同的 registered marketplace source，允许历史 render bytes 并继续拒绝 foreign root；reset 在 effect mutation 前先把 exact old root O(1) rename 到 digest recovery、发布空根，rollback 在空根重建 native registration 后删除临时根并把 archived root 原 inode rename 回来，因此当前模板不能覆盖旧归档；错误同时保留 first failure 与每个 rollback failure。retired 能力只为当前真实 Codex 两项 effect 装配，其他十二个 owner 没有空实现、fallback 或兼容分支。秒级红灯先稳定复现首因丢失、disabled service rollback 与 marketplace 字节漂移，再转为 reset `8/8`、registry/legacy snapshot 组合 `12/12`、真实隔离 Codex CLI 组合 `26/26` 和全仓 strict typecheck 通过。新提交仍须从头取得 exact-SHA 完整 local 与 `macOS-real`；当前用户 reset、fresh install 与纵向验收尚未闭合，launchd disable override 在安全停止态保留，cutover、release、push 与 Windows-real 未执行。

## 2026-08-24：macOS 当前用户历史基线采用根修

提交前对当前用户旧安装的 metadata-only 预检冻结了一个产品真实生成、但旧分类器无法采用的精确历史形态：installation root、`logs` 与 `codex-marketplace` 为 `0755`，`sapilume.db` 为 `0644`；`control/runtime/platform-diagnostics.jsonl` 已由旧运行时创建，目录为 `0700`、文件为 `0600`。旧 owner 只接受全体 `0700/0600` 且拒绝任何 `control`，因此在不读取真实会话/history 内容的前提下仍会于 external effect mutation 前拒绝合法旧安装。当前用户原安装和旧 service 已逐字恢复，完整预采用副本保存在 `~/Library/Application Support/Sapilume-acceptance-backups/5b28ea7f-pre-adoption`；该副本不导出或读取 Keychain secret。

根修仍落在唯一 `legacy-installation-snapshot` / lifecycle baseline owner。它只把 identity-pinned 的精确历史 `0755` directory 与 `0644` database 冻结为收窄到 `0700/0600` 的 repair plan；权限变更通过 no-follow file descriptor 复验 device/inode/type/mode、`fchmod`、`fsync` 和 post-attestation。唯一允许的 lifecycle precursor 是 `control/runtime` 与可选的精确 `platform-diagnostics.jsonl`；`0775`、`0664`、foreign `control` entry、foreign runtime entry、symlink、identity/mode drift 继续 fail closed。repair 部分失败只逆序回退本次已改对象；在 external effect mutation 前的后续失败同时恢复历史权限与逐字相同的旧 service。没有 fallback、兼容分类器、第二 permission owner 或跳过旧对象的旁路。

聚焦回归覆盖精确历史形态、较宽权限拒绝、foreign precursor 拒绝、部分 repair 回滚、完整 adoption 后 `0700/0600` 与 diagnostics 保留，以及 pre-switch 失败恢复 `0755/0644` 和旧 service；组合分母 `28/28`、lifecycle `41/41` 通过。随后在锁定 Node `24.19.0` / pnpm `10.30.3` 和已验证 runtime/headers archives 下，从 frozen install 起运行唯一完整 `check:p2-06-local` 并退出 `0`：普通测试/coverage、Chromium E2E `68/68`、完整 performance、portable/lifecycle/restore/package/diagnostics、standing 与 global invariants 全部通过；global adverse mutations `236/236`、platform mutations `83/83` 全杀死，48 个 critical owner 通过。六条 Security.framework 旧 SecKeychain API 的 macOS 26 SDK deprecated warning 保留为明确维护债务，不写成“完美运行”。

首个提交候选 `70d9e6970a2c9334f45aa203f0c100669391e14f` 随后绑定计划 `sha256:6e3334c47237edf47451a87cf97137cb2f08e6e43f87a00fb4872cdb23c33adc` 真实通过 `macOS-real` `2/2`；专用 Keychain、test launchd label 与 temp root 全部清零，生产 identity/inventory/SQLite/plist 哈希不变。当前用户 adoption 紧接着在任何 Agent effect mutation 前暴露两个追加根因并停止：合法旧 DB 尚无 migration `0029` 的 `dl_portable_archive_operations`/pins 两表，handoff owner 却直接查询并报 `no such table`；pre-switch recovery 又对已 bootout 的旧 service 仅调用 `kickstart`，无法重新 bootstrap。生产 DB/identity/inventory/plist 与历史 `0755/0644` 权限均恢复，14 项 native effects、lifecycle store 与代际均未创建；旧 plist 已按原字节重新 bootstrap。根修让 handoff 显式区分“两表都不存在”的 pre-portable 安全状态、单表存在的 schema corruption 与双表存在时原有的 live operation/pin 阻断，并用 exact old descriptor 的 service `install` 恢复注销后的原注册状态；没有 catch-and-ignore、迁移伪造或 service fallback。新提交必须重新取得完整本地门与 exact-SHA `macOS-real` 后才能再次执行当前用户 adoption。

追加根修后的完整门没有把失败重跑写成修复。首次从头运行在 Source 10 MiB hot-import event-loop lag p99 以 `76.048767 ms > 75 ms` 判红；只读检查随后证明旧 plist 的 KeepAlive 仍在每约 10 秒启动已经不支持 `serve` 的仓库入口，累计 `runs=105`、`last exit=1`。仅 bootout 不足以阻止 launchd 从标准目录重新装载：第二次完整门的 E2E `68/68` 已通过，但 SAPBK02 首个 2 GiB backup 的加密阶段 RSS delta 为 `275,513,344 > 268,435,456` bytes；失败后旧 job 又已自动恢复运行。旧 plist 因此在逐字 SHA-256 `9f104caa07fa4e4e378d99152764246a64c43838c7e029ff9c0b22ccb61733d4` 复核后被 bootout，并暂存到同一预采用备份目录的 `.full-gate-hold`，标准路径和 launchd target 都不存在。完整 5×2 GiB + 1×8 GiB focused 诊断随后在原 corpus/阈值下通过，首轮 RSS delta `263,421,952` bytes；它只证明未复现稳定 codec 回归，不代签完整门。第三次完整门又在普通 Core 并发阶段由系统 load average `12.07` 触发既有 `root-backup-restore` 5 秒用例和 10 秒 cleanup 超时，其余 Core `1280` tests 通过；没有扩大 timeout、降低 worker 分母、跳过测试或修改无关 owner。候选仍须在外部负载回落、旧 job 保持隔离时取得一次从 frozen install 起的完整门退出 `0`。

外部负载回落后的第四次从头完整门通过普通测试、48 个 critical owner 与 Chromium E2E `68/68`，随后 SAPBK02 首个 2 GiB backup 再次以 `275,185,664 > 268,435,456` bytes 判红；这证明先前 focused green 不能闭合边界型原生内存问题。根因位于唯一 SAPBK02 archive owner：每个 1 MiB record 的 AES-GCM 加密持续创建 1 MiB ciphertext，恢复又同时创建 1 MiB ciphertext 与 plaintext；大量原生 Buffer 分配在 allocator 中保留页面，使 RSS 与实际 live external bytes 脱钩并偶发越线。根修保持 SAPBK02 header、1 MiB record、nonce、AAD、tag、manifest 和 wire bytes 不变：加密以 16 KiB 片段写入未发布的 `0600` 临时文件并在 record 完成后回填认证头；解密以 16 KiB 片段进入一个可复用的 1 MiB record buffer，完整 tag 验证通过后才交给 staging writer。没有 child-process 隐藏 RSS、显式 GC、阈值变化、corpus 缩减或格式分叉。

五个新进程的 2 GiB archive-owner 诊断峰值稳定在约 `62`—`75 MiB`；原始 5×2 GiB + 1×8 GiB 门随后两次通过。第五次从 frozen install 起的完整运行中，普通测试与 coverage、48 个 critical owner、Chromium E2E `68/68`、全部 P1/P2 performance、portable/lifecycle/restore/package/diagnostics 以及所有 adverse mutations 均通过；SAPBK02 五个 2 GiB 样本峰值依次为 `156,794,880`、`97,419,264`、`59,097,088`、`38,912,000`、`35,717,120` bytes，backup/restore p95 为 `6378.093/3938.165 ms`，8 GiB 为 `24896.515/16604.739 ms`。该运行最后只在跨仓 standing 以蓝图 manifest 仍绑定预提交产品 `5b28ea7`、而仓库 HEAD 已为 `70d9e69` 判红；因此整条命令仍按 exit `1` 记录，不能称为完整绿色。新产品候选提交后必须先把蓝图唯一 manifest 更新到该 exact SHA，再从头取得一次 `check:p2-06-local` exit `0`，之后才能执行 exact-SHA `macOS-real` 与当前用户 adoption。

产品候选 `ed07beeede10b76a4c3ea771203482b637b7ab92` 形成并同步蓝图 manifest 后，第一次完整门又在 10k cascade confirm p95 `1328.470 ms > 1300 ms` 判红；同时 lag p99 `685.730 ms`，且桌面实时渲染巨量 stdout 时 WindowServer、Codex renderer/GPU 持续占用超过一个 CPU 核。候选与父提交间没有 Source cascade owner 改动，旧 Sapilume service 已隔离，失败后也无 Vitest/Chromium 残留。第二次仍从 frozen install 起运行完整原分母，但把原始 stdout 留存在 `/private/tmp/sapilume-p2-06-local-ed07bee-20260824.log`、只向桌面输出阶段摘要；整条命令最终 exit `0`，日志 SHA-256 `df8dfa84f1c3621550f0ead282e1b4d19ec187431e07563c6460219c1566684e`。10k confirm 恢复为 p95/p99 `981.217/985.520 ms`，SAPBK02 2 GiB backup/restore p95 `7374.656/4322.051 ms`、8 GiB `27954.022/15396.406 ms`，300k exact-index/Sources CURRENT/联合链 p95 `6653.212/20238.949/26878.907 ms`，32 并发 quote p95 `39.934 ms`，200k Hive cold p95 `4503.919 ms`；Chromium E2E `68/68`、global mutations `236/236`、platform mutations `83/83` 与最终 standing/invariants 全部通过。该对照把首次红灯记录为桌面日志渲染污染测量，而不是用重跑掩盖产品回归。

同一 exact SHA 随后以计划 `sha256:e19f7375e8b27a8541443b3d201096e11903941c255ce4d70d6f1a00ebd2b9bd` 真实通过 `macOS-real` `2/2`；专用临时 Keychain、test launchd target、temp root 均清零，user Keychain search list 仍只有 login Keychain，生产 identity/inventory/SQLite/plist 四个 hash 不变。当前用户 adoption 又在任何 14 项 native effect mutation 前被 credential census 拒绝。metadata-only 诊断证明 active Codex binding account 与 identity registry 都是 canonical；DB 保存的 `sha256:` 前缀 71-byte fingerprint 与 login Keychain 中 43-byte secret 的实际 SHA-256 完全匹配。唯一错误是 census 新增时假定 binding owner 使用 64 位裸 hex，而真正 `AgentConnectorBinding` 从创建、修复到认证始终使用 `sha256:` + 64 hex。根修只让 census 接受并按该 canonical prefixed fingerprint 验证，补 active binding + native-secret closure 回归；不改用户 DB、不伪造 migration、不弱化 Keychain 一致性。失败恢复后四个生产 hash 不变、lifecycle store/generations 未创建，旧 service 已按原 definition 恢复；新候选仍须重新取得完整本地门与 exact-SHA `macOS-real` 后才能再次 adoption。

产品候选 `fda72ea05ddd7827874dce3891983883259d85cf` 的受控完整门从 frozen install 起 exit `0`，原始日志 `/private/tmp/sapilume-p2-06-local-fda72ea-20260824.log` 的 SHA-256 为 `6653444a128f678d32b85346659f0b2c929c9faa11073caf6cc9257da2916904`；Chromium E2E `68/68`、global mutations `236/236`、platform mutations `83/83` 全通过。随后绑定计划 `sha256:0629f28f7b5b495909afd03f197c1e1f491a0de09e3c3ea284e78e04e9e2184c` 的 `macOS-real` 再次通过 `2/2`，临时对象清零且四个生产 hash 不变。当前用户 adoption 在旧 service 已卸载、无进程持有 DB、WAL 为 `0` bytes 的前提下仍因 `sapilume.db-shm` 存在而在 external effect mutation 前停止；旧 launchd owner 的失败恢复重新加载了原 service。根因是合法 SQLite WAL close 可以留下空 WAL 与 32 KiB SHM，而 snapshot owner 只会拒绝存在性，没有卸载后的 canonical settlement。根修只在旧 service PID 归零并持有 legacy Core/installer locks 后，冻结 direct regular、single-link、owner-write、identity-pinned 且有界的 WAL/SHM；再由唯一 SQLite adapter 执行 `wal_checkpoint(TRUNCATE)` 与 `journal_mode=DELETE`，重验 DB inode、要求 sidecar 全部由 SQLite 清除，随后从头重分类完整 denominator。`db-journal`、foreign entry、symlink/hardlink、wider mode、oversize 与 identity drift 继续 fail closed；没有手工 unlink、catch-and-ignore 或另建 transient owner。新提交仍须重新取得完整门、exact-SHA `macOS-real` 和当前用户 adoption。

上述 sidecar 修复经 source-quality 下沉后形成产品 `5b3eaefc407473fd460cafc73c0b3adc6f172541`。其唯一完整门 exit `0`，日志 `/private/tmp/sapilume-p2-06-local-5b3eaef-20260824.log` SHA-256 为 `eb0d1c1e342443c3fcc260b1c38e9802f270d4576a50b814bad8d48341e0ef62`；E2E `68/68`、global mutations `236/236`、platform mutations `83/83` 全通过。绑定 plan `sha256:03ac5b7355c9ae0c82baac8f76d630e7cf1956ae043cd00d326812940aabdc65` 的 `macOS-real` `2/2` 也通过并清零临时对象。当前用户 adoption 随后真实通过 sidecar identity/checkpoint/DELETE settlement，却在 credential census 读取 `uc_cognition_model_profiles.model_role` 时因历史 DB 仍是 migration 0014 前的 LLM-only schema 而停止；六 Agent 的 14 项 effect、lifecycle store 与 generations 仍未创建。identity/inventory/plist hash 不变；DB 仅因 canonical journal-mode settlement 从原 WAL header 改为 DELETE header，`quick_check` 与内容 owner 未报错，完整原始 DB/WAL/SHM 仍在预采用备份中。

追加根修仍位于 census 与 baseline pre-switch owner。census 先读 schema metadata：只接受包含 `model_role` 且不含 `processing_location` 的 role-aware contract，或包含 `processing_location` 且不含 `model_role` 的 migration-0014 前 single-role contract；后者显式映射为唯一 `LLM` credential service。两列同时存在、同时缺失或 credential 列缺失都 fail closed。SQLite settlement 同时返回一次性 WAL-mode recovery；任何 native effect 前失败先由同一 SQLite adapter 恢复 WAL journal contract，再恢复权限与旧 service。聚焦回归覆盖 pre-0014 profile + native secret closure、unknown schema 拒绝、sidecar identity drift、DELETE 后 WAL recovery 与 pre-switch service recovery；没有 `SELECT` catch fallback、迁移伪造、手工 sidecar 删除或第二 credential owner。新提交必须再次从头取得完整门、exact-SHA `macOS-real`，并从备份恢复逐字原始 DB/WAL/SHM 后执行当前用户 adoption。

以上只形成新提交的本地候选资格。本节不能代签绑定新产品 exact SHA 的完整 `macOS-real`，也不能代签当前用户 adoption、六个 Agent 的 14 项 native effects、managed service、真实 UI 纵向验收；这些对象只在新提交形成后按用户本轮独立授权执行。Windows x64 remote/physical、真实 session/history 内容、真实远程内容、actual reset、production trust/signing、release 与 push 均未因本根修改变。

## 2026-08-23：`e559a95` Windows x64 实机诊断有界根修

输入为桌面 `sapilume-e559a95-windows-x64-diagnosis-20260823(1).md` 及其 33 个 evidence 文件；从 evidence 根执行 `99-sha256-manifest.txt` 后全部 SHA-256 校验通过。报告绑定产品基线 `e559a9549c8fa5956edc6daadf085887680abdb5`，并在 Windows 10 x64 实机证明既有 `uv_open_osfhandle` descriptor owner 与 directory flush 行为矩阵 `28/28` 正确；shared preflight 仍被 owner-only directory publish、Windows executable mode 重建、create-collision errno 与 platform CLI helper 四类共同缺口阻断，不能把 native build 或 descriptor 探针通过冒充完整 preflight 通过。

根修保持原 owner。`windows_publish_owner_only_directory` 的 held destination-parent handle 同时请求后续 DACL 复验所需的 `READ_CONTROL` 与最终 flush 所需的 `FILE_WRITE_DATA`，没有向中间祖先扩散写权限或放宽 DACL。Windows `ERROR_ALREADY_EXISTS/ERROR_FILE_EXISTS` 在唯一 native error owner 规范化为 `EEXIST`。development executable 与 stable runtime 的显式 executable path 由各自 contract 模块集中声明，development install、stable launcher、package upgrade、package activation、installed attestation、retained uninstall 与 lifecycle cleanup 的每个 inventory reconstruction consumer 都调用同一声明，不再从 Windows 无意义的 POSIX mode bit 推断。foreign Node test helper 在 Win32 使用 `node.exe`；没有恢复 `_open_osfhandle`、第二 close owner、fallback、retry 或 skip。

Windows 测试形态同步按真实平台参数化：artifact walk 显式声明 executable，owner-only publish fixture 使用 native DACL owner，umask 与 mode 断言在 Win32 改验对应 no-op/DACL 合同，路径断言使用平台 path owner，lifecycle operation/root identity 不再硬编码 Darwin。shared preflight 新增 artifact materializer、filesystem discipline、installed attestation、lifecycle artifact 与 package activation 五个 owner-focused 文件；platform static gate锁定全部生产 consumer，mutation 分母由当前 `70/70` 扩为 `81/81`。

本地锁定 Node `24.19.0` / pnpm `10.30.3` 下：全仓 build、strict typecheck、development executable `1/1`、Core Windows-owner focused `36/36`、bridge focused `29 passed / 1 Windows-only skipped`、platform CLI `17/17`、build contract `7/7`、source quality、standing `16/16`、platform static 与 `81/81` mutations 均通过；全局 adverse behavior `132` 个可执行测试文件、global mutations `236/236` 与最终 P1 global invariants 也通过。正式 `check:p2-platform-reliability` 聚合入口因当前调用没有显式 verified Node runtime/headers archives 而按合同拒绝，不能由上述分项结果代签。普通全仓测试两次都没有本批次 owner 失败，但均未取得完整绿灯：既有 `portable-restore-empty-target` 在文件并发下超过固定 5 秒预算，第二轮另有 Codex fixture `afterEach` 超过 10 秒；前者单文件 `6/6` 通过。没有用重跑、扩大 timeout、收缩 worker、跳过用例或修改无关 owner 伪造闭合。

本批次仅形成未提交工作树修复和本地证据；没有 push、remote CI、物理 Windows 动作、当前用户 profile/Task Scheduler/Credential Manager、release 或 cutover。桌面报告的 Windows x64 实机证据仍只绑定原始 `e559a95`，新工作树必须形成 exact commit 后重新通过同一 x64 shared preflight，才可展开七个 x64 suites；至少一个 x64 物理机验收仍保持独立授权断点。

## 2026-08-23：macOS-real 与当前用户纵向验收前置根修

在产品 `e559a9549c8fa5956edc6daadf085887680abdb5`、蓝图 `c2526466b761e283b1c1f35250728c9b77533f10` 的双仓 clean 基线上，当前用户只读预检确认旧安装仍由 `~/Library/LaunchAgents/com.sapilume.core.plist` 启动系统 Node `26.5.0` 和仓库 `apps/core/dist/main.js serve`；P2 lifecycle store 与 stable runtime descriptor 尚不存在。旧 `external-change-inventory.json` 只登记 Codex marketplace/plugin 与 Core service，而当前 production lifecycle registry 的目标分母是六个 Agent 的 14 项 native effects。原 baseline snapshot 错误地要求旧登记集合与目标 registry 等长同构，并且该拒绝发生在旧 service unload 后；原 `test:macos-real` runner 又在 opt-in 后随机生成临时 root/keychain/launchd label，无法在执行前报告并绑定精确对象。两者共同使真实验收不具备安全执行条件。

根修保持原 owner：`LifecycleExternalEffectRegistry` 新增严格 subset plan/query/apply seam，只允许旧 inventory 实际登记且仍由 canonical native owner 支持的 kind；baseline artifact 继续分别冻结 old subset 与完整 new set，切换按 old remove → new full apply，硬崩 rollback 按 new full remove → old subset apply。baseline 在任何 external effect mutation 前失败时，只在已安装 definition 仍逐字等于旧 definition 的条件下恢复旧 service；一旦外部 mutation 已开始则保持 fail-closed，不猜测恢复。回归覆盖旧 1 项 → 目标 2 项的扩展、硬崩精确回退和 pre-switch 拒绝后旧 service 恢复；真实当前六 Agent 分母仍由 production 14-owner registry 与后续当前用户验收证明。

macOS-real runner 不再拥有随机对象。唯一 `SAPILUME_MACOS_REAL_PLAN_V1` 由调用方预声明的 dedicated temp leaf 与 test-only launchd label确定，冻结 40 位产品 Git SHA、Node/pnpm child executable、keychain、plist、logs、launchd target并生成 SHA-256 plan digest；`execute` 必须同时取得显式 opt-in与逐字匹配的 reviewed digest，并重新证明仓库 HEAD 等于计划 SHA 且 checkout clean，临时 root 使用 exclusive create，cleanup 前重验 root dev/ino，child 只执行 plan 内锁定的 Node/pnpm。普通 build-contract test、platform static gate 与五个新 mutation 分别锁定 exact SHA、digest authorization、exclusive root、exact child 和测试分母。

精确 SHA `1930ea691b08c7d1d5ecb9f4ac6305721163fbd8` 的首次授权执行真实进入 macOS 分母：launchd test label 的 install、kill 后 respawn、uninstall 与残留清理通过；专用临时 Keychain 在 credential create 处以 `security` exit `1` 失败，因此当前用户 adoption 未开始。最小红环 `macOS SecureCredentialStore` 在约 48 ms 稳定复现。`security add-generic-password -h` 显示 prompt-only `-w` 的位置合同，首次修复将专用 keychain path 移到最终 `-w` 前；普通单测和 platform mutation 随之通过，但这只证明了模拟 runner 的参数形态，不能代签真实 CLI 语义。

第二次授权绑定产品 `e4dc0023dd6cbed13af947139da9004526244704`、蓝图 `2ed889f547b64370829d93303a165e46dca88f77` 与 plan digest `sha256:13a37c9221c685380df78aefd96558d2151597d953cdcbc240719bfa9b17ecf0`。launchd 分母再次完整通过；专用临时 Keychain 的 credential create 仍在约 30 ms 以 `SecurityCommandFailed(1)` 失败，当前用户 adoption 再次没有开始。真实 PTY instrumentation 证明这是不可由另一种参数排序修好的 CLI 合同冲突：keychain path 位于 `-w` 前时，`security` 在 positional keychain 后停止解析并打印 usage，原 prompt regex 又把 usage 中的 `password data` 误计为 prompt；path 位于 `-w` 后时则被当作 password value，并把 synthetic credential 写入默认 login Keychain。两次真实执行泄漏的仅有 `com.sapilume.test.45417` 与 `com.sapilume.test.46741` 两个 synthetic acceptance item；清理只按这两个精确 service/account 删除，随后 metadata-only prefix 扫描证明 `com.sapilume.test.*` 为零。专用临时/debug Keychain、test launchd label 与 temp root 均已删除；生产 identity、inventory、SQLite 与 LaunchAgent plist 的 SHA-256 与执行前逐字一致，adoption backup 从未创建。

根修删除 Core 与 Connector 的 `/usr/bin/security`/Expect credential owner，把 read/create/delete 收敛到既有 `agent-connector-bridge` native addon 的唯一 Security.framework owner。Core 的 `MacosSecureCredentialStore` 与 Connector bootstrap reader 都只委托 `MacosKeychain`；显式测试 keychain 由 `SecKeychainOpen` 绑定且不加入 search list，create 后在 native owner 内 round-trip 比对，失败即删除未验证 item，secret buffer 在 native scope 退出时归零。架构门和静态门同时拒绝 CLI/Expect 回归，mutation 分母以移除 native owner 的真实 mutant 锁定，不保留 fallback 或第二 owner。

本候选在锁定 Node `24.19.0` / pnpm `10.30.3` 下已取得：native rebuild PASS、build-contract `7/7`、全仓 build、strict typecheck、bridge 全量 `46 passed / 3 skipped`、Core/bridge credential 聚焦 `9/9`、architecture owner boundary `7/7`、`test:p2-lifecycle` `8 files / 41 tests`、platform static 与 `83/83` mutations 全部 PASS。全仓普通测试完整退出 `0`：Core `1274 passed / 11 skipped`、Control Center `166/166`，其余 connector workspace 全部通过。全局 adverse behavior `132` 个可执行测试文件与 `236/236` mutations 通过；末尾 invariant 首轮发现新 package export 漏入 source-alias registry 后已修复，并在临时移走 bridge `dist` 的反证下取得 focused `11/11` 与 `focusedRuntimeDependencies: []`。新的 native owner 又在真实 dedicated temporary Keychain 上完成 create/read/duplicate/delete `1/1`，测试 root 清理后 login Keychain 的 `com.sapilume.test.*` prefix 仍为零。这是修复候选的局部真实证据，不是新 exact SHA 的完整 `macOS-real` 或当前用户纵向验收；必须先提交形成新的产品 exact SHA、同步蓝图并生成新 digest，再取得逐字授权后从头执行，当前用户 adoption 继续硬停止。

## 2026-08-23：Windows 支持收敛为 x64-only 与 remote 第七轮根因

用户明确裁决 Windows ARM64 从未是预期支持目标，不得因极小用户面继续阻断 Sapilume 发布链路。当前支持合同因此收敛为 Windows x64 唯一 `FORMAL_SUPPORT` 目标、Windows ARM64 `NOT_SUPPORTED`；未来 remote 分母从 2 个 shared preflight + 7 个 x64 suites 的 9 cells 改为 1 个 x64 shared preflight + 7 个 x64 suites 的 8 cells。产品删除 active workflow 的 `windows-11-arm` 矩阵、Windows ARM64 Node runtime/`node.lib` 下载合同、runner architecture 映射与 receipt 接受路径；stable runtime 和 development executable 也在进入不受支持依赖前显式拒绝 win32-arm64。历史 ARM64 run、日志、receipt 与 artifact 继续作为当时失败事实保留，不改写、不删除，也不再进入候选绿色分母。

已推送候选 `fbe4ae2554216594019f06f15d249050824398d3` 触发 orchestrator run `32622682890`。x64 job `97153177174` 已真实通过 exact toolchain 下载、frozen install、native compile/link、workspace build、typecheck 与 stable runtime build，随后只在 `pnpm test:development-executable` 失败：测试总耗时 `25,213 ms`，其同步 child 被固定 `25_000 ms` 预算强制终止，结果为 `SIGTERM`。旧烟测只回传安全警告，没有 import/start/health/UI/close 阶段证据，故不能把一次 rerun或盲目放宽预算伪记为修复。ARM64 job `97153177274` 则在 `pnpm build` 由 `sqlite-vec@0.1.9` 明确拒绝 `win32-arm64`，与新的不支持裁决一致，不再进入当前修复分母。七个 x64 suites 均被 shared preflight 的机器依赖正确阻止，没有被伪记为执行过。

x64 根修保持同一真实 smoke：child 的 HOME/USERPROFILE、APPDATA、LOCALAPPDATA 与六个 Agent profile 全部指向临时隔离 root，避免回落读取 runner profile；stderr 增加 core import、start、health、UI 与 close 的阶段标记，timeout 报告同时绑定 spawn error、signal、status、stdout 与 stderr。Windows hosted runner 的冷启动预算设为有界 `60_000 ms`，POSIX 保持 `25_000 ms`，外层 node:test 只比 child 多 `10_000 ms` 清理余量；没有 skip、retry、fallback、缩 HTTP 断言或绕过可执行包。platform static/mutation owner 同步拒绝丢失 Windows 预算、阶段诊断、profile 隔离或恢复 ARM64 preflight。

候选 `24ab4c5f5db9e80024dc769f9cf9d9c6cef13808` 在同一锁定工具链下完整 `check:p2-06-local` 退出 `0`：Core 普通测试 `1272 passed / 11 skipped`、48 个 alternate owner、Chromium `68/68`、完整 performance、global mutations `236/236` 与 platform mutations `55/55` 全部通过。随后产品已推送，orchestrator run `32629230299` 只创建一个 x64 shared preflight job `97169293955`；不存在 ARM64 job，七个 x64 suites 均由 shared 机器依赖正确拦截。该 x64 job 真实通过 exact toolchain、frozen install、native compile/link、workspace build/typecheck、stable runtime；修复后的 development executable smoke 在 `35,156.9042 ms` 完成 health/UI 全路径，证明原 `25_000 ms` 假失败已经闭合。

同一 shared job 随后在完整五文件 Windows platform preflight 暴露两个新的共同 owner 缺口，故 run 保持失败且未展开 suite。第一，Task Scheduler `IRunningTask::EnginePID` 返回任务引擎/动作进程 PID，Windows service 却与 runtime 的 `parentPid` 比较，真实任务因此被误判为非本任务；修复改为绑定 runtime 自身 `pid`。第二，提升权限的 Windows runner 新建对象时 owner 可以是当前访问令牌的 `TokenOwner`，旧 DACL owner 只接受 `TokenUser`，因而拒绝当前安全上下文创建的 scratch 路径；修复精确读取同一 process token 的 `TokenUser` 与 `TokenOwner`，只接受对象 owner 与二者之一相等，DACL 仍严格限定 current user/SYSTEM/Administrators 三个显式 allow ACE，不接受任意外部 SID、不走 path-based ACL、skip、retry 或放宽验证。platform mutation 分母新增“丢失 token default owner”与“退回 parent PID”两个反例。

首次候选总门在源码质量阶段拒绝 `secure_files_windows_security.cc` 的 `828 > 800` 物理行数；未压缩代码或提高边界，而是把 current process token 的 `TokenUser`/`TokenOwner` 读取拆到单一职责 `secure_files_windows_token.cc`，DACL 语义和调用链不变。拆分后 security owner 为 762 行、token owner 为 53 行，source-quality、聚焦 owner tests 与 57/57 platform mutations 重新通过；该首次总门不记绿。

拆分提交 `4f6bbb902a4cf467a01357dfed6f439492cfa82b` 的第二次完整总门从头通过 frozen native rebuild、source quality、build/typecheck、development executable、普通测试、coverage、Chromium `68/68` 与完整 performance；随后在 portable 的工具链 adverse 批次出现一次无 stdout/stderr 的 `spawnSync` 未启动结果，故总门仍退出 `1`，不能把聚焦重跑 `8/8` 通过冒充修复。根因为 Node 默认按测试文件并发运行这组会再次派生 Node/tar 的资源敏感 CLI 测试；长门后一次子进程未实际启动，却被旧断言的 `status !== 0` 误当成被测脚本正常拒绝。portable、platform reliability 与远程 Windows x64 shared preflight 现在统一以 `--test-concurrency=1` 执行该 CLI adverse 分母；没有重试、skip、放宽脚本拒绝合同或减少测试文件。静态 owner 与三个 mutation 反例锁定串行合同，聚焦工具链 `20/20`、platform CLI `30/30`、platform static 及 `60/60` mutations 通过；新候选仍须重新取得一次完整本地总门退出 `0` 后才能推送。

串行候选 `33c0809fcf25af3e7e1eaa8ba4ef36e48d170572` 的下一次总门通过 source/build/typecheck、development executable 与普通测试（Core `1272/1272`、Control Center `166/166`），但在 Core coverage 的默认文件并发下由 12 逻辑核执行机产生 load average `15.47`，七个既有 lifecycle/portable/Codex cleanup 用例统一触发 5 秒或 10 秒超时，故仍退出 `1`。这不是把重跑当修复：Core coverage owner 保留全部 `257` 文件和 `1283` tests、既有 timeout 与 coverage thresholds，只把 instrumentation run 的 worker 上限固定为 `4`；普通并发语义仍由原测试覆盖，performance 仍由独立完整门执行。build-script contract 直接锁定该命令，聚焦 coverage 与新的完整总门仍是推送前置条件。

候选 `d3fdefa04eec06bf6323177202d35a203200dca7` 随后取得一次从 frozen install/native rebuild 开始的完整 `check:p2-06-local` 退出 `0`：source quality、build/typecheck、development executable、普通测试、coverage 原阈值、Chromium `68/68`、完整 performance、global mutations `236/236`、platform mutations `60/60` 与 standing `16/16` 均通过。产品推送后触发 x64-only orchestrator run `32635414167`，shared job `97184288264` 再次真实通过 exact toolchain、frozen install、Windows native compile/link、全仓 build/typecheck、stable runtime、development executable `33,650.858 ms` health/UI smoke；Task Scheduler `EnginePID` 回归 `10/10` 和真实 Windows desktop/task/credential integration `2/2` 均通过，证明该 owner 已闭合。唯一红灯仍是 `safe-files` 的普通 owner-only DACL seal 后复验；七个 x64 suites 继续被 shared dependency 正确拦截。

该次远端证据证明上一修复只把 `TokenOwner` 接入 scratch directory/file 的 security-context helper，普通 owner-only `seal_windows_owner_only_dacl` 与 `verify_windows_owner_only_dacl` 仍各自硬编码 `TokenUser`，实际 consumer 没有消费已修 helper。根修删除这两条重复 owner 判定，让普通 owner-only 与 scratch DACL 共用 `current_security_context_owns_windows_path`：对象 owner 仍只能逐字匹配同一 process token 的 `TokenUser` 或 `TokenOwner`，DACL 仍只能包含 current user/SYSTEM/Administrators 三个 exact allow ACE、protected 状态、对象类型对应 inheritance flags 与 `FILE_ALL_ACCESS`。platform static gate 新增 verifier/sealer 两个真实 consumer 断言，mutation 分母增为 `62/62`；没有允许任意 Administrators-owned 外部对象、放宽 DACL、path-based ACL、skip、retry 或测试例外。新候选发布后仍必须先让同一 x64 shared preflight 绿色，再展开并通过七个 x64 suites。

候选 `5e9efc94d7b987076454a9cc58d567629a4ebe44` 推送后触发 x64-only run `32636204161` / shared job `97186243775`。该 job 再次通过 exact toolchain、frozen install、Windows native compile/link、workspace build/typecheck、stable runtime 与 development executable；修复后的 `safe-files` 已为 `11/11`，真实 Windows desktop/task/credential integration 为 `2/2`，证明普通 DACL consumer 根修已命中。随后 Core shared 子集首次进入更深分母并统一暴露两个 native owner 缺口：addon 创建的 CRT descriptor 由 Node `closeSync` 关闭时在 Windows 报 `EBADF`，泄漏句柄继而使临时目录清理报 `EPERM`；portable scratch directory 创建后的 parent flush 则因 parent handle 未请求 `FILE_WRITE_DATA` 报 Windows error `5`。七个 x64 suites 仍被 shared dependency 正确拦截。

候选 `a5281e0453874a67acfab33cdb610cbcd67860a9` 曾尝试让创建 descriptor 的 native addon 同时成为 close owner，并保留 Windows directory traversal 只给最终 mutation parent 增加 `FILE_WRITE_DATA` 的 flush 修复。推送后 run `32637346786` / shared job `97188985619` 在第一个 `fstat` 就报 `EBADF`，早于 close；这证明问题不是单个 close consumer，而是 addon 通过 `_open_osfhandle` 创建的数字 descriptor 属于 addon 私有静态 CRT 表，不能交给使用另一份 CRT/libuv owner 的 Node `fs` 做 stat/read/write/fsync/close。泄漏的原生 HANDLE 继续使临时目录清理报 `EPERM`，七个 x64 suites 仍未展开；该失败候选和结论保留，不伪记为已修复。

新的根修删除临时 `closeDescriptor` API 与全部第二 close owner，让 Windows addon 把 root-relative/no-follow 打开的原生 HANDLE 通过 Node 自身的 `uv_open_osfhandle` 转换；此后 descriptor 从创建、stat/read/write/fsync 到 close 都属于同一个 Node/libuv owner，静态门同时拒绝恢复 `_open_osfhandle`。最终 mutation parent 的 `FILE_WRITE_DATA` 修复继续保留且不扩散到中间祖先。锁定 Node `24.19.0` + node-gyp `11.5.0` native rebuild、source quality、全仓 strict typecheck、bridge shared 子集 `29 passed / 3 Windows-only skipped`、远端同分母 Core shared 子集 `41/41`、改动相关 Core 子集 `30/30`、platform static 与 `65/65` mutations 均通过；macOS 不能编译 `_WIN32` 分支，故 libuv 转换与 directory flush 仍必须由下一精确 SHA 的 x64 shared preflight 证明。

候选 `3bb99f92274423631b7ce07dcbdc5a7916156c62` 推送后触发 run `32638416390` / shared job `97191551269`。exact checkout 与 toolchain bootstrap 通过，frozen install 在 Windows native compile 停止：security translation unit 已先经 Windows internal header 引入旧 `winsock.h`，随后再包含 `uv.h` 的 `winsock2.h`，产生 `sockaddr`/`fd_set` 等重复定义；因此尚未进入 libuv symbol link 或 runtime descriptor 验证。根修让该唯一 consumer 在 Windows 上先包含 `uv.h`、再包含 Windows internal header，并用第 66 个 platform mutation 锁定顺序；没有隐藏 compiler error、手写 libuv 声明、移除 Windows 安全头或绕过 native build。七个 x64 suites 继续被 shared dependency 正确阻止。

## 2026-08-23：`9d3bbea` Windows x64 实机审计回退根修候选

输入为桌面 `sapilume-windows-audit-9d3bbea-20260823.md`（SHA-256 `ebef447c7ab95135d34ed401b27ae36fa9c4f50e448512131bba6dd8f2916bdc`）及其 50 份 evidence；`23-sha256-manifest.txt` 自身 SHA-256 为 `500b5fdd2d47c407432bcbcbbdaa75755aa661f369df7e343ecae33da184513a`，从 evidence 根执行清单校验后全部通过。审计绑定产品/远端同一基线 `9d3bbead08a9a144329520e88cedcd24ebd3e63e`，分母固定为 F-001—F-010；其中 F-010 继续展开为 bridge runtime 的 7 个失败，不把 diagnostic-only patch、一次重跑或后续层未执行伪记为修复。

本批次在原 owner 内形成五组有界根修。Windows native 的 rename 与 hard-link 不再引用 Windows SDK 不存在的 `FILE_LINK_INFO/FileLinkInfo`，统一由动态解析的 `NtSetInformationFile` 和 64-bit ABI/offset static assertions 执行 root-relative `FileRenameInformation=10`、`FileLinkInformation=11`；NT volume root 固定为 `\??\C:\`，缺失 leaf/path 统一保留 `ENOENT`。跨 translation unit 的 nonce、Credential Manager `wincred.h` 与唯一 mutex owner、`SECURITY_WIN32` + `security.h`、TaskDefinition metadata 及 COM collection 的 `long` index 均归位，Task Scheduler 所有权从易漂移的显示文本比较改为 SID 比较，credential typed code 同时进入错误消息。

Windows native build 工具链新增架构绑定的官方 `node.lib` artifact：x64 bytes `2988248` / SHA-256 `63ec831bbf164d1b23197d6fac1944dfb146534e332889ca0755d250e8dedff9`，ARM64 bytes `2987900` / SHA-256 `88dea6ff6656445ee22ed8843816d8d90d707c3d05228bd0a3ad56ea30e8a395`；workflow 下载后仍须由 artifact owner 验名、字节与 digest，随后只发布到本轮私有 headers root 的 `Release/node.lib`。download contract 升至 V3，Windows cell receipt 升至 content-free V3 并绑定该 digest；install、shared preflight、Agent install、suite 与 receipt 五个 consumer 都必须显式传递同一 artifact。锁定 pnpm runner 同时发布 exact pnpm 子脚本入口，root `typecheck` 的 descendant `pnpm -r` 不再回落 PATH。

跨平台脚本不再用 `${repositoryRoot}/` 判断 containment，而用 `path.relative` 的 root-aware 边界；开发可执行包接受 pnpm store hard-link source，但在 copy 前后绑定 dev/ino/size/mtime/content SHA-256 并复核 destination bytes。Windows 无法 round-trip POSIX mode bits，因此 inventory 由唯一显式 entrypoint set 声明 `candidate/main.mjs` 与 `core/main.mjs`，POSIX 仍反向核验真实 `0700/0600`。Darwin 默认 connector path 固定使用 `path.posix`，不再随 Windows host grammar 漂移。

F-010 的三条 replace 失败由上述 NT rename owner 收口；credential message、Task Scheduler current-user 判定、Darwin path 分别在其 canonical owner 修复。DACL 失败的共享根因为 owner-only 目录先换成非继承 ACE 后会撤去既有子文件的继承访问，而后续 no-follow 打开仍需 attributes/synchronize；目录现继承相同的 current user/SYSTEM/Administrators owner-only ACE，文件仍以非继承 protected DACL 单独封印，验证按真实 object kind 检查 flags。没有改成 path-based ACL、宽权限、skip 或测试例外。

本地证据只证明候选的 macOS 侧和静态/突变闭合：锁定 Node `24.19.0` / pnpm `10.30.3` 下 `build`、`typecheck`、`test:development-executable`、bridge 聚焦测试与 platform static 通过，platform mutations 为 `53/53`。一次全量普通测试在 `1271/1272` Core 分母处只暴露旧架构测试仍要求 credential mutex 重复出现在 `.cc` 聚合；断言改为检查唯一 shared header owner 并明确拒绝 `.cc` 重定义，聚焦 `6/6` 通过。最终全量普通测试退出 `0`：Core `1272 passed / 11 skipped`，Control Center `166 passed`；本地 standing、格式和差异门也在提交前复核。Windows MSVC、x64/ARM64 shared preflight、7 个 x64 suites 与物理 Windows 都仍未由本地结果代签。本批次没有 push、remote rerun、实机动作、release、cutover 或当前用户环境变更。

## 2026-08-22：Windows 静态审计 26 项一次性根修

输入报告为桌面 `sapilume-windows-audit-08f811a0-20260822-2039(1).md`，源码身份绑定远端红灯基线 `08f811a0c7f4a62dc175bee377b4b97ae461da54`。先冻结报告的 26 项分母，再以当前九格裁决复核：`WIN-AUDIT-015` 所针对的旧七 caller `push.paths` 拓扑已经由产品 `d314ee8b340929428eeda2631905f0d083393ee0` 的唯一 orchestrator、2 个 shared preflight 与 7 个 x64 suites 机器依赖整体取代，不能把旧 14-cell 分母恢复为修复；其余 25 项均进入同一有界根修批次，没有用跳过测试、放宽断言、retry 或 fallback 消除红灯。

代码收敛为七组 canonical owner：Windows native 公共头/include 顺序与重复符号归零；stable launcher 的文件和目录 durability 统一由已持有的 native `ProcessDirectoryLock` owner 执行，Windows regular/directory handle 使用可写 access、共享删除并对 flush 失败 fail closed；migration 输入先正规化换行并由 `.gitattributes` 固定 SQL LF；`.cmd`/`.ps1` Agent shim 与门禁 pnpm 启动均走显式平台调用合同；测试 probe、host fixture、LaunchAgent 守卫、junction、Windows RSS、Cline/OpenClaw Windows integration 与 E2E 清理补齐；锁 owner 绑定 PID 创建身份，COM 查询失败保持失败；所有需要 no-follow 的 Core 文件读取改走 native root-anchored handle owner，OpenClaw realpath 比较和便携扩展名使用 Windows 等价语义。

CI 信任链删除下载后直接执行的 PowerShell owner。五个 npm Agent CLI 固定到 exact URL、字节数与 SHA-512 integrity，Hermes 固定 commit、脚本字节数与 SHA-256；下载在接收过程中以预钉字节数为硬上界并在执行前验完整 digest，安装和 native rebuild 只使用已发布校验的 Node/pnpm/headers owner。Windows 临时目录清理采用有界重试且失败保留精确路径和错误，不再吞掉孤儿 staging。

聚焦反证已经覆盖 native 静态合同、migration CRLF、CLI shim、下载上界/摘要、PID reuse、stable launcher、native no-follow、Source hardlink 分类、Windows RSS、六 Agent/bridge 相关单元与 integration；platform mutation 分母同步扩展。上述都是本地代码证据，不能代替真实 Windows 编译、9 个 remote cells 或 x64 物理机验收；本批次未 push、未执行 Windows-real、未建 tag/release、未触碰真实用户环境。

2026-08-23 本地收口保持原测试分母。首次锁定 `check:p2-06-local` 已通过 source/format、build/typecheck、普通测试与 coverage，随后只因本批次改动的 3 个关键 owner SHA-256 alternate evidence 尚未同步而停止；同步摘要后，48 个关键 owner focused gate 全部通过。为避免再次重复约 8.2 分钟 Chromium E2E 与约 24 分钟完整 performance，后续在同一工作树、同一 Node `24.19.0` / pnpm `10.30.3` 工具链按总门原顺序续跑分项：Chromium E2E `68/68`；完整 performance 含 SAPBK02 2 GiB/8 GiB、300k Sources、32 并发 quote、10k cascade、Context、250k owner work、200k Hive、正式 Web 四页与 P2 各子域全部通过；portable、lifecycle、restore、package、diagnostics 均退出 `0`，各自 adverse mutation 为 `6/6`、lifecycle owner tests `39/39`、`11/11`、`18/18`、`27/27`；platform contract `28/28`、platform mutations `41/41`；global adverse behavior `132` 个可执行文件与 global mutations `236/236` 全部通过。`format:check`、`git diff --check` 同样通过。

上述证据是同一代码工作树的完整分项闭合，但没有伪记为一次新的 `check:p2-06-local` 单进程退出 `0`：摘要同步后的总入口没有从头重跑。后续应在不缩分母的前提下让总门以源码/工具链/产物 digest 绑定可复用 build 与子门 receipt；修复循环只跑受影响 focused gate，发布候选只在 digest 未漂移时聚合既有分项 receipt。真实 Windows 仍必须由新九格 remote 拓扑先跑 2 个 shared x64/ARM64 preflight，通过后才展开 7 个 x64 suite。

## 2026-08-22：P2-06I 首次发布前置验证回退 H 根修

用户明确授权配置私有 GitHub 产品仓、推送产品代码并执行 remote Windows CI；蓝图、release/package、production key、当前用户数据与环境均不在本次发布范围。首次发布把产品提交 `fad01579df50bbd44578d9c92b72fc4f20ea2b50` 推送到 `jielumaizui/sapilume` 的 `main`，仓库保持 private、无 license，Actions 采用只读 token、完整 SHA action pin、1 天日志/产物保留。GitHub Free 的 private repository 对 ruleset 与传统 branch protection 均返回升级要求，因此没有把不可用保护伪记为已配置。

首次 push 触发的 run `32517816502`（`https://github.com/jielumaizui/sapilume/actions/runs/32517816502`）在创建任何 job 前被 workflow parser 拒绝，七个 caller 的手动 dispatch 也返回同一完整分母：reusable workflow 的 12 个 job-level environment expression 使用了尚未存在的 `runner.temp` context。因为没有 job、Windows runner 或 cell artifact，这不是可被 `WINDOWS_REMOTE_CELL_RECEIPT_V1` 表达的 Windows cell finding，不能伪造 job/runner receipt 填入 I evidence。

共同根因只在唯一 `.github/workflows/p2-windows-reusable.yml` 修复：job environment 仅保留常量 opt-in；首个 PowerShell step 从真实 `$env:RUNNER_TEMP` 构造 12 个隔离 root/value，在同一进程创建目录并写入 `$GITHUB_ENV` 供后续 steps 使用。没有 PATH/profile fallback、第二 workflow owner、兼容 wrapper 或 retry。静态 owner 同步拒绝 runner 启动前的 context、任一 root escape 与缺失 environment publication；mutation denominator 从 16 增至 19，`19/19` 全杀死。官方 `actionlint` 对 reusable workflow 与七个 callers 全部通过。随后重新运行同一锁定 Node `24.19.0` / pnpm `10.30.3` 的唯一 `check:p2-06-local`，不缩 corpus、不跳过 Windows-only 明示边界、不复用失败 run 冒充重测。

本节是发布前置失败的不可改写事实；修复提交和下一次 remote 结果在同提交完成后继续绑定。P2-06I 的 14 个 Windows cells 在取得新 run/job/artifact receipts 前仍全部 `PENDING`，物理 Windows 仍需第二次独立授权，不由 GitHub CI 代签。

提交 `7e8142fdd176d41b9c4db3dbde29dc876101e047` 的第二次 publication 真实创建七个 push runs：Claude Code `32524116458`、Cline `32524116367`、Codex `32524116468`、Core lifecycle `32524116311`、Hermes `32524116386`、OpenClaw `32524116374`、OpenCode `32524116286`。14/14 jobs 都取得真实 `windows-2022` 或 `windows-11-arm` runner、精确 checkout 同一 commit，随后全部在 `Bootstrap exact published Node and pnpm artifacts` 失败；Agent install/suite 均未开始。完整 14-cell 分母的错误逐字一致为 `fail is not a function`，没有选择一格先修或用 rerun 覆盖原始失败。

共同根因审核一次确认三处同 owner 缺口：Windows `tar.exe` 的 CRLF listings 未在 archive parser 正规化；`validatePnpmArchive` 调用 `tarEntries` 时漏传 typed `fail` owner，因而把真实 archive mismatch 掩成 TypeError；workflow 的 pass-only receipt/upload 会在任一前序失败时一起 skip，使 failed cell 没有 content-free artifact。根修在 `node-toolchain-archive.mjs` 统一解析 LF/CRLF，bootstrap 直接传入唯一 failure owner；workflow 为 initialize→checkout→toolchain→install→agent→suite→receipt 每步固定 id，使用两个 `always()` terminal steps生成 content-free `P2_WINDOWS_CELL_OUTCOME_V1`并上传同一短期 evidence directory，原失败仍保持 job failure，不设 `continue-on-error`、retry、fallback 或第二 receipt owner。

新增真实 CRLF listing parser回归；static owner同时要求 CRLF 双列表、typed failure、完整 failed-stage outcome与 failure artifact。platform mutations 从 19 增至 24，新增“失败 outcome 删除、initialize outcome删除、失败 artifact skip、failure owner丢失、CRLF正规化丢失”五个反例并全部杀死；官方 `actionlint` 对八个 workflow 文件通过。原 14 个失败 jobs 因旧 workflow 没有 artifact，不能伪造为 strict `WINDOWS_REMOTE_CELL_RECEIPT_V1` finding refs；其 run/job/runner/阶段事实保留在本记录和蓝图 in-progress evidence，新 workflow 保证下一轮任何失败都有真实 artifact供 findings index消费。

修复工作树的首次锁定 `check:p2-06-local` 没有被记为绿色：在正式性能链运行期间，04:57 起一个仓库外 `/Users/zhuwei/Projects/memos-wiki-pkm` pytest 长时间占用约 100% CPU，系统 load average 约 7—8；与其重叠的 300k Source joint convergence 在 60 秒截止时未完成，随后 200k Hive cold p95 `5037.557 ms` 超过 `5000 ms`。未改阈值、样本、corpus、调度代码或断言。为冻结剩余分母，Source cascade、Context、250k projection、正式 Chromium 4/4，以及 P2 consolidation/hybrid/quality/evidence-answer/agents/platform-reliability 全部从中断点后逐项执行并通过；候选仍保持未验证，等待仓库外负载自然结束后以同一代码运行一次未中断完整门。

第二次完整门仍未被记为绿色：同一仓库外证据生成任务持续占用资源时，Codex plugin 集成测试的临时目录清理在 `afterEach` 的既有 5 秒预算内超时，结果为 `1264/1265`。清理 owner 复核确认资源释放有界且没有遗留目录；因此没有扩大 timeout、增加 retry、跳过用例或修改测试/生产代码来掩盖环境竞争。

随后同一工作树、同一锁定 Node `24.19.0` / pnpm `10.30.3` 从头运行唯一完整 `check:p2-06-local` 并退出 `0`。仓库外 Mnemos 证据生成器在性能阶段再次启动 pytest，因此本轮不伪称“全程无外部负载”；实际结果是在该负载存在时仍通过原始 corpus、样本和阈值：Chromium E2E `68/68`；SAPBK02 2 GiB backup/restore p95 `4967.344/3224.049 ms`，8 GiB `22904.247/11863.844 ms`；300k exact-index p95 `7318.369 ms`、Sources CURRENT p95 `21634.351 ms`、联合链 `28224.404 ms`、32 并发 quote p95 `42.371 ms`；200k Hive cold p95 `4772.829 ms`；10k cascade confirm p99 `1059.236 ms`；Context p95 `18.596 ms`；正式 Web 四路 cold p95 `858.588`—`861.940 ms`、hot p95 `826.628`—`832.028 ms`、long task `0`。portable/lifecycle/restore/package/diagnostics 与全部 standing/invariant/static gates 同轮通过，global mutations `236/236`、platform mutations `24/24` 全杀死。该完整通过只恢复本地发布候选资格，不代替下一次 14-cell remote Windows 或物理 Windows 证据。

提交 `78aab120c5bc8ac4b7fc68ff705525272a1ee280` 的第三次 publication 创建七个 runs：Core lifecycle `32540768891`、Codex `32540768740`、OpenCode `32540768884`、Claude Code `32540768779`、OpenClaw `32540768670`、Cline `32540768584`、Hermes `32540768677`。先冻结全部终态再检查日志：14/14 cells 的 initialize 与 exact checkout 成功，toolchain step 失败，install/Agent/suite/remote receipt 均未开始；14/14 content-free cell-outcome artifacts 均已下载到蓝图并保持原字节。日志还证明 bootstrap 已成功生成 Node `24.19.0` / pnpm `10.30.3`，随后 exact runtime check 逐格以 `.node-version is not the exact approved runtime version` 拒绝。

共同根因不是版本 parser 过严，而是仓库没有声明该精确字节合同的 checkout owner：Windows checkout 把 `.node-version` 的 canonical LF 改成 CRLF。修复保留 `.node-version` 必须逐字等于 `24.19.0\n` 的既有合同，只新增仓库级 `.gitattributes` 的 `.node-version text eol=lf`；platform static gate 直接校验该 owner，mutation denominator 新增“删除 exact Node version checkout owner”反例并杀死。没有放宽 parser、trim、fallback、retry、第二版本文件或 Windows 专用 wrapper。

同一完整发布分母还冻结了 GitHub 报告的全部依赖告警：仅 `nanoid 3.3.17`（`GHSA-2v37-7h3g-55p8`）和 `glob 10.4.5`（`GHSA-5j98-mcp5-4vw2`）两项 High，均来自 development-only 间接链。直接 parent 的当前兼容版本不能自行选中修复版，因此唯一 workspace dependency owner 以有界 override 固定到 `nanoid 3.3.18` 与 `glob 10.5.0`，lockfile 只更新这两个解析；没有引入第二 lock、宽 `>=` 漂移或无关 major upgrade。官方 npm registry 的完整 `pnpm audit` 结果为零 known vulnerabilities，本地依赖图只剩上述修复版本。

修复工作树在官方 archive SHA-256 `3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94`、锁定 Node `24.19.0` / pnpm `10.30.3` 下从 frozen install 起完整运行唯一 `check:p2-06-local` 并退出 `0`：普通测试与覆盖率全 workspace 通过，Chromium E2E `68/68`；SAPBK02 2 GiB backup/restore p95 `4514.397/3931.553 ms`、8 GiB `21284.958/13202.702 ms`；300k exact-index p95 `6676.569 ms`、Sources CURRENT p95 `20174.631 ms`、联合链 `27455.481 ms`、32 并发 quote p95 `41.153 ms`；200k Hive cold p95 `4522.570 ms`；10k cascade confirm p99 `1002.417 ms`；Context p95 `18.466 ms`；正式 Web cold startup p95 `904.135 ms`、四路 cold p95 `843.828`—`862.164 ms`、hot p95 `835.237`—`837.298 ms`、long task `0`。portable/lifecycle/restore/package/diagnostics、standing、invariants 与 static gates 同轮通过，global mutations `236/236`、platform mutations `25/25` 全杀死。该结果只证明新的 remote 候选具备本地发布资格；14 个新 commit remote receipts 仍须在 push 后重新取得，物理 Windows 仍保持独立授权硬停止。

提交 `c71adb8516d983a9a89472e46666b8bf5d49ca77` 的第四次 publication 创建 Claude Code `32544470548`、Cline `32544470547`、Codex `32544470572`、Core lifecycle `32544470578`、Hermes `32544470532`、OpenClaw `32544470574`、OpenCode `32544470573` 七个 runs。先等待 14/14 cells 全部终态并下载 14 个原始 content-free artifacts，再统一审计日志：全部 initialize/checkout 成功；13 格 toolchain 成功后在 frozen install 以 `NODE_BUILD_HEADERS_FAILED: Node archive has no headers` 失败；Core lifecycle ARM64 独立在 toolchain atomic rename 以 Windows `EPERM` 失败。13 个成功 toolchain receipts 与 14 个 outcome receipts 均保存在蓝图 `c71adb85-remote-failures/`；这些仍是失败阶段 source evidence，不伪造成 pass-only `WINDOWS_REMOTE_CELL_RECEIPT_V1`。

完整分母归为两个共同 owner 根因。其一，Windows 官方 binary ZIP 本来不含 native build headers，旧 runner 错把 platform runtime distribution 同时当作 build-header owner；根修新增一个独立、官方、versioned headers artifact `node-v24.19.0-headers.tar.gz`，exact bytes `9967494`、SHA-256 `54f14a297d47ea0794fe272363703d9dc419c96ac68f20d890f98b63754a3e4c`，与 matching runtime archive 必须成对显式传入，独立验名/bytes/hash并只提取 regular `include/node/**` 到本轮私有临时目录。其二，bootstrap 在 atomic rename 前执行 staging 内 `node.exe`，Windows 会暂时锁住已执行文件并使 rename 返回 `EPERM`；根修改为先原子发布、再从 target 做首次版本检查，失败删除该 target。没有 retry、fallback、platform runtime headers 兼容分支、第二 resolver 或临时 wrapper；CI receipt 升级为 content-free V2 并绑定 verified headers SHA-256。

修复工作树以三个 exact artifacts 和锁定 Node `24.19.0` / pnpm `10.30.3` 先完成真实 offline frozen install，再从头运行唯一 `check:p2-06-local` 并退出 `0`。普通测试/覆盖率全部通过，Chromium E2E `68/68`；SAPBK02 2 GiB backup/restore p95 `4480.327/2905.403 ms`，8 GiB `19950.783/13057.484 ms`；300k exact-index p95 `6712.883 ms`、Sources CURRENT p95 `20040.545 ms`、联合链 `27392.381 ms`、32 并发 quote p95 `40.303 ms`；10k cascade confirm p99 `995.281 ms`；Context p95 `17.896 ms`；200k Hive cold p95 `4545.084 ms`；正式 Web cold startup p95 `896.801 ms`，四路 cold p95 `851.111`—`859.919 ms`、hot p95 `834.147`—`838.030 ms`、long task `0`。portable/lifecycle/restore/package/diagnostics、standing、invariants 与 static gates 同轮通过，global mutations `236/236`、platform mutations `28/28` 全杀死。该结果只授权下一次 same-commit remote publication；物理 Windows 仍保持独立授权硬停止。

提交 `00f498c41ef1efda6c8505ccfbf9c1302c813f65` 的第五次 publication 创建 Claude Code `32548353633`、Cline `32548353641`、Codex `32548353646`、Core lifecycle `32548353656`、Hermes `32548353712`、OpenClaw `32548353657`、OpenCode `32548353707` 七个 runs。14/14 cells 全部取得 exact Windows runner、通过 toolchain 与独立 headers 校验，然后一致在 frozen install 的 native addon rebuild 失败；14 个 toolchain receipts 与 14 个 content-free outcome receipts 均以原始下载字节保存在蓝图 `00f498c4-remote-failures/`。Agent install/suite 与 pass-only remote receipt 均未开始，这些失败 artifact 不冒充 `WINDOWS_REMOTE_CELL_RECEIPT_V2`。

完整日志的共同根因是 Windows 下 pnpm/npm 把 `npm_config_node_gyp` 作为 JavaScript 入口传给 `node`，而旧合同给的是 `.cmd` shim，最终逐格执行为 `node ...\\node-gyp.cmd rebuild` 并触发 `SyntaxError: Invalid or unexpected token`。根修没有增加 retry、fallback 或第二 node-gyp owner：`process-platform-contract.mjs` 仍是唯一平台启动形式 owner；Windows 返回 pnpm 内已验证的 `node-gyp.js` 入口，POSIX 返回可执行 shell shim，因为 POSIX pnpm 直接执行该变量。`run-locked-pnpm.mjs` 只消费这一决定；static gate 与第 29 个 platform mutant 拒绝绕过 owner，单测同时固定 Windows/达尔文行为及空路径拒绝。

发现阶段曾有两项未记绿结果。第一次候选错误地把 JavaScript 入口用于所有平台，focused/platform 门虽过但 portable mutation 的真实 POSIX isolated build 以 `Permission denied` 反证该设计；随即停止并在原 owner 重构，没有叠补丁。平台化后的一次总门在全 workspace 并发普通测试出现 Core `2/1274` 失败，失败输出被宿主截断；同一未修改工作树的 Core 全分母 `1265/1265` 与 exact `pnpm -r test` 并发拓扑随后均通过，因此没有在证据不足时改测试、放宽 timeout 或声称已定位。它仍不作为验收绿。

最终同一未修改工作树只执行一次留存完整日志的 `check:p2-06-local` 并退出 `0`：frozen install/native rebuild、普通测试、覆盖率、Chromium E2E `68/68`、完整 P1/P2 performance、portable/lifecycle/restore/package/diagnostics、standing、global invariants/static gates全部通过；global mutations `236/236`、platform mutations `29/29` 全杀死。关键正式性能包括 SAPBK02 2 GiB backup/restore p95 `4481.820/3651.151 ms`、8 GiB `20689.601/12101.752 ms`；300k exact-index p95 `6719.896 ms`、Sources CURRENT p95 `20194.591 ms`、联合链 `27032.482 ms`；10k cascade confirm p99 `986.699 ms`；Context p95 `17.622 ms`；200k Hive cold p95 `4542.571 ms`；正式 Web cold startup p95 `895.073 ms`、四路 cold p95 `851.483`—`860.713 ms`、hot p95 `834.285`—`837.420 ms`、long task `0`。该结果只恢复下一次 same-commit remote publication 资格；14 个新 commit receipts 与物理 Windows 均仍 pending。

提交 `08f811a0c7f4a62dc175bee377b4b97ae461da54` 的第六次 publication 创建 Core lifecycle `32553332178`、OpenCode `32553332177`、Hermes `32553332181`、Cline `32553332201`、OpenClaw `32553332133`、Codex `32553332166`、Claude Code `32553332182` 七个 runs。等待全部终态后，14/14 cells 的 initialize、checkout、toolchain 均成功；`better-sqlite3` 已在 locked Node `24.19.0` 与 verified headers 下真实编译成功，随后 Sapilume `agent-connector-bridge` 在 frozen install 一致失败。x64 与 ARM64 的完整错误集合相同：Windows SDK `secext.h` 对 `SEC_ENTRY`/`TranslateNameA/W` 报 `C2146`、`C4430`、`C2086`；Agent 与 suite 均未开始。14 份 toolchain receipts 和 14 份 content-free outcome receipts 保存在蓝图 `08f811a0-remote-failures/`，不伪造成 pass receipt。

全仓搜索确认没有生产或测试代码使用 `secext.h` 的任何 API；唯一直接 include 位于 native bridge 公共头。Microsoft 的正式 API 合同要求 `secext.h` 通过 `Security.h` 引入，因此这不是需要补宏的能力缺口，而是一个无 consumer 的错误实现依赖。根修只删除该 direct include，不增加宏、wrapper、兼容分支或第二 native build path；其余系统头顺序继续由唯一 native formatter 管理。platform static gate 固定“不得恢复 unused implementation header”，第 30 个 mutant 会恢复错误 include 并被杀死。

2026-08-22 用户将后续 Windows 支持范围裁决为 x64 `FORMAL_SUPPORT`、ARM64 `COMPATIBILITY_PREVIEW`，并把 remote 绿色分母改为同一 `p2-windows-validation` run/commit 内的 2 个 shared preflight cells（x64/ARM64）先通过，再展开 7 个 x64 suites（六个 Agent + Core lifecycle），共 9 cells。产品同步批次新增唯一 orchestrator 与 shared preflight，把七个 suite 改为仅 `workflow_call`，并从 suite owner 删除重复 typecheck 与 bounded preflight 测试；每个隔离 job 仍保留自身测试所需的 build 物化，因为前一 runner 的 dist/native 产物不会跨 job 存在。shared preflight 覆盖 exact toolchain/headers、frozen install/native build、workspace build/typecheck、stable runtime、development executable/migration 与 portable/lifecycle/upgrade/diagnostics bounded smoke。`needs: shared-preflight` 是七个 x64 suite 的机器依赖，不依靠人工观察红灯后叫停。历史六轮、35 runs/70 failed cells 与其中 14-cell 原始 artifact 继续保留为失败事实，但不冒充未来 9-cell 通过证据。

本地聚焦门只验证这次 CI owner 与 standing schema，不重跑昂贵的普通全量、E2E 或 performance：workflow YAML 语法通过；platform static baseline 通过；36/36 topology/toolchain/native adverse mutants 全杀死；standing 正反测试与 live cross-repo projection 通过。该结果只证明产品 CI 同步具备 publication 候选资格；9 个 remote cells 与 x64 物理机仍全部 pending，本批次没有 push、Windows-real、tag、release 或 cutover。

## P2-06H：Local full audit and closure

standing：`LOCAL_VERIFIED`。完整本地分母先冻结为稳定 finding ledger，再按共同根因批量修复；第二轮逆向审核与唯一总门已完成。H 不把 remote/physical Windows pending、macOS-real 或 release 边界伪装成本地闭合证据，下一切片为 I Windows validation。

### 审计起点与不可漂移分母

- 产品：`54dae55e48c9cdb5e07e33cb10d52d1494ab1a17`，branch `main`，clean；蓝图：`ea0ed073a2603dbd31b05bba00a65ecff4bbe0f9`，branch `main`，clean。
- 正式工具链 receipt：Node `24.19.0` / pnpm `10.30.3`，darwin/arm64；Node artifact `node-v24.19.0-darwin-arm64.tar.xz`，SHA-256 `3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94`；toolchain inventory digest `98654a43efcb4189499a68738202487ead0837f7e3ec99d24e6e49fb88398fb7`。
- schema/connector：`sapilume-global-v1` migrations `0001`—`0032`，Connector v14。format owners：SAPPA01 v1、SAPKG01 v1、SAPBK02、InstallationLifecycleStore v3、stable launcher projection/build receipt v1、diagnostic SQLite request/response v1、support bundle v1。
- slice matrix：A=`CLOSED`；B=`LOCAL_VERIFIED`且 Windows remote/real pending；C/E/D/F/G/H=`LOCAL_VERIFIED`；I=`NOT_STARTED`。production trust/signing、真实内容/Agent effect、真实远程模型内容、macOS/Windows-real、视觉签收、actual reset、当前用户环境、cutover、release与push均不在H执行范围。
- 7个现有Windows workflows：Claude Code、Cline、Codex、Core lifecycle、Hermes、OpenClaw、OpenCode；每个当前矩阵为`windows-2022`与`windows-11-arm`、`fail-fast:false`、workflow-level `contents: read`。H必须审计完整SHA pin、正式锁定toolchain bootstrap、临时roots、same-commit、path denominator、artifact retention与无真实profile/secret。
- 当前root gates：build、typecheck、test、coverage、E2E、完整performance、`test:p2-portable`、`test:p2-lifecycle`、`test:p2-restore`、`test:p2-package`、`test:p2-diagnostics`、standing、global invariants/adverse mutations。H计划要求的`test:performance:p2-platform-reliability`、`check:p2-platform-reliability`与唯一`check:p2-06-local`也进入发现分母，不能靠手工命令替代。
- C—G deletion denominator：portable placeholder/live merge/第二operation owner；legacy installer/service/runtime discovery/credential fallback；temporary restore swap/dual-read；package self-trust/downloader/第二package state；doctor默认Agent profile/双diagnostics route/schema/任意SQL/path/auto-fix/upload/第二supervisor。所有现有、新增field/status/receipt/sidecar/wrapper/compat/subtree必须逐项绑定首个真实consumer与不可合并的crash/security边界，否则删除。

### Findings 与共同根修复

完整审计冻结为以下 14 项。每项都已修到 canonical owner，并由正常、adverse、mutation 或正式性能门反证；没有通过删测试、缩分母、放宽阈值或增加兼容旁路换绿。

- `P2-06H-001` / high / toolchain owner：Windows 正式链混入 POSIX PATH、shell shim、tar-only headers 与 mode 假设。根修为跨平台 path/shim/archive owner；x64/ARM64 继续消费同一 Node/pnpm receipt，无 PATH/cache/network fallback。状态：`VERIFIED_FIXED`。
- `P2-06H-002` / high / workflow supply chain：7 个 workflow 使用 mutable actions 与 major-only Node。根修为 SHA-pinned checkout/upload、仓库内 exact artifact contract 与唯一 reusable workflow；setup-node/pnpm action 归零。状态：`VERIFIED_FIXED`。
- `P2-06H-003` / high / workflow denominator：workflow/test command 引用了 E 已删除的 installer、service 与 per-Agent lifecycle 路径。触发器和 suite 已收敛到当前 owner，静态门会拒绝任一 deleted path 复活。状态：`VERIFIED_FIXED`。
- `P2-06H-004` / high / workflow isolation/evidence：global prefix、profile root 与 remote receipt 规则分散。所有 data/profile/install/service root 统一位于 `runner.temp`，无 secret/ambient token；14 个 cell 已配置为各自产出 same-commit content-free typed receipt，artifact retention 1 天，实际远端 receipts 仍明确 pending I。状态：`VERIFIED_FIXED`。
- `P2-06H-005` / high / gate owner：H aggregate 与唯一总门缺失。新增一个 C–G 性能聚合 owner、一个 H static/mutation owner 和固定顺序 `check:p2-06-local`；root performance 不再重复直连五个 child。状态：`VERIFIED_FIXED`。
- `P2-06H-006` / medium / diagnostics UI/adverse owner：System 页面在失败 refresh 后丢失最后确认 receipt，旧 mutation 又指向已删除 Session owner。状态保留在真实页面 consumer，mutation 精确反证过期/失败响应不能覆盖最后确认值。状态：`VERIFIED_FIXED`。
- `P2-06H-007` / high / restore lifecycle：portable restore activation 会把 v3 lifecycle payload 降回 v2，破坏 F package truth。修复在 activation/store owner，保持 v3 package transition，并增加 executable adverse 覆盖。状态：`VERIFIED_FIXED`。
- `P2-06H-008` / high / Cognition interaction：direct action 后 UI reload 与重复 terminal read 会让前台路径被后台维护饥饿。`Cognition.driveInteractive` 直接返回 terminal view，router 消费该值，不再追加第二读。状态：`VERIFIED_FIXED`。
- `P2-06H-009` / high / exact quote 与性能证据：SourceEvidence 在每次 quote 候选上重复全读，性能 runner 的 event-loop delay/alias/aggregate owner 又会漏计或重复。ordered tail read 与 8 ms bounded turn 收敛在 SourceEvidence；测量按 Node `monitorEventLoopDelay` 的真实纳秒 histogram 基线统一，正式 source alias 与 aggregate 恢复。状态：`VERIFIED_FIXED`。
- `P2-06H-010` / high / scheduling：首轮 500k 维护 backlog 会在 live surface 前同步启动，并与 browser/connector 前台命令争用唯一 writer。`DurableWorkRunner` 新增无第二状态的 foreground holder 与 `initialPass` admission；CAPTURE 仍立即，MODEL/MAINTENANCE 在 live 后启动，新 MAINTENANCE claim 在有界前台段期间暂停，已承认 claim 正常完成。状态：`VERIFIED_FIXED`。
- `P2-06H-011` / high / SQLite native memory：repository 重复 prepare 同一 SQL，500,001 Cognition 重放时 native statement wrapper 累积到 GB 级并拖慢启动。唯一 SQLite adapter 持有 512-entry LRU prepared-statement cache；`exec`/`close` 清空，iterator 保持 caller-local。状态：`VERIFIED_FIXED`。
- `P2-06H-012` / medium / performance fixture：Context 正式 fixture 仍按 0030 列集合写 0031 schema，导致性能门在产品行为通过后假失败。fixture 改为 0031 explicit columns，不修改 schema 或生产容错。状态：`VERIFIED_FIXED`。
- `P2-06H-013` / high / browser convergence：live surface 提前后，四个真实读面可能停留在第一次 `UPDATING` 快照。一个仅在 canonical readiness=`UPDATING` 时工作的 250 ms convergence hook 被 Sources/Workshop/Hive/Garden 共用；CURRENT/DEGRADED/FAILED 停止，刷新保留最后快照且不做 GET repair。状态：`VERIFIED_FIXED`。
- `P2-06H-014` / medium / lifecycle mutation denominator：stale-CAS mutant 仍匹配旧签名，无法命中当前 generic CAS owner。mutation target 更新到当前 owner 并被真实 store test 杀死，没有删除 mutant 或弱化断言。状态：`VERIFIED_FIXED`。

第二轮反向审核确认：C–H 活动 import graph 无 orphan runtime dependency；生产文件未突破 ratchet；被替代的 workflow 片段、旧 diagnostics owner、重复 read、旧 fixture 与失效 mutation target 均归零。legacy adopter 只由 E 的一次性 baseline/recovery crash boundary 持有，不是第二运行时 owner。

### 复杂度 ledger

- 512-entry statement LRU 的首个真实 consumer 是单 writer 下重复 repository SQL；它属于唯一 SQLite adapter，迭代器不共享，schema batch/close 明确失效，不能下沉成每 repository 的多份 cache。
- foreground holder 与 `initialPass` 的首个真实 consumer 是 browser/connector 对 500k MAINTENANCE backlog 的前台可用性；它只控制 admission，不持久化、不创建第二 job/lane/state owner。
- read-model convergence hook 的首个真实 consumer 是 live 后异步收敛的四个读面；它只消费 readiness 投影，不拥有 revision/cursor，也不产生 repair write。
- reusable Windows workflow 的首个真实 consumer 是 7 suite × 2 architecture；suite caller 只传稳定 ID，不复制 toolchain/profile/receipt truth。
- cross-platform process/toolchain contracts 的首个真实 consumer 是同一 published Node/pnpm 在 darwin 与 Windows x64/ARM64 的正式门；不支持的平台直接拒绝，没有 generic fallback。

### 最终门禁（同一产品工作树）

- 唯一总门：锁定 Node `24.19.0` / pnpm `10.30.3`，官方 archive SHA-256 `3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94`；`check:p2-06-local` 从 offline frozen install 到 H platform mutations 完整退出 `0`。
- build/typecheck/root test/coverage 全部 workspace 通过，六个 connectors/bridge 全绿；real app-server 与 Windows-only skips 保持显式且不计入本地闭包。Chromium E2E `68/68`，bundle entry raw `459,205`、gzip `142,920` bytes；48 个关键 0% 文件的精确 SHA-256 alternate evidence 全部通过漂移反例。
- 正式 Web：cold startup p95 `909.115 ms`；Garden/Sources/Workshop/Hive cold p95 分别 `844.505/857.768/860.277/865.459 ms`，hot p95 `825.062/830.177/828.631/828.736 ms`；Hive pan p95 `136.340 ms`，1000-item keyboard/axe/accessible DOM gate 通过，四页最大 long task 均为 `0`。
- scale：SAPBK02 2 GiB backup/restore p95 `4635.570/3042.588 ms`，8 GiB backup/restore `20490.808/12081.279 ms`；300k exact-index p95 `15153.410 ms`、Sources CURRENT p95 `34614.942 ms`、联合 linkage `50266.475 ms`、32 并发 exact quote p95 `40.834 ms`；200k Hive cold p95 `4768.954 ms`；10k cascade preview/confirm p99 `269.510/1001.673 ms`。所有 corpus、样本数与阈值保持原值。
- slice gates：portable 31 files/172 Core tests + 10 CC + 5 E2E、lifecycle 8 files/39、restore 17 files/89 + 13 CC + 1 E2E、package 18 files/68、diagnostics 9 files/30 + 5 CC；portable/restore/package/diagnostics mutations 分别 `6/6`、`11/11`、`18/18`、`27/27` 全杀死，lifecycle 的当前 store/CAS adverse path 由 39 项 slice tests 与 global mutations 共同反证。
- 全局/H 反证：23 static invariants、130 executable adverse files、236/236 global mutations、20/20 platform contract tests、16/16 platform mutations 全过；最终结果 Project/SCC/GET repair/live legacy/large-file/focused-dist denominator 全为零。
- 500,001 Cognition 根因复现：seed `57.23 s`、峰值/结束 RSS 约 `278 MiB`；修复后隔离 child Core ready `382.9 ms`（显式 GC 后 `399.3 ms`），未通过缩 corpus 或跳过维护取得。

全部 H 验证使用合成内容、隔离临时 data/profile/service/credential roots 与 test trust policy。未读取真实用户内容，未触碰当前 Agent profile/hook/plugin/MCP、LaunchAgent、Keychain 或 Windows startup；未运行 actual reset、macOS-real、Windows remote/physical、production trust/signing、cutover、release 或 push。

### 2026-08-21 P0/P1/P2 全局深度审计根因清理

本轮以桌面审计报告 `Sapilume-P0-P1-P2全局深度审计报告-2026-08-21.md` 的 14 项 finding 作为不可缩分母，先完成代码、脚本、测试、文档、manifest、原生源码和生成物全量发现，再按共同 owner 分三批修复；没有发现一项改一项，也没有用 retry、skip、阈值放宽、缩 corpus、final projection seed 或旧产物换绿。

- AUD-001—003：生成目录发布改为锁内原子 publication/cleanup，并以跨进程竞争反例证明；standing 解析所有 current projection 而非首个命中；蓝图 manifest、活动入口、计划/设计投影统一回到同一 H/I standing owner。
- AUD-004—005、012：统一 source-quality policy 同时覆盖 TS/JS 与 C/C++ 的物理 bytes/lines/line length；生产 800 行、validation 1300 行边界由同一 owner 提供。`secure_files.cc` 按 POSIX/Windows、security/desktop/credential/task/owner entry 责任拆为独立 translation units，活动 native 最大文件 785 行；Biome 与 clang-format 成为正式 format/lint 门，超长单行、超大函数、浮空 promise、native 逃逸均有失败反例。
- AUD-006—007：root test/coverage 显式要求全部 workspace，contracts 与 bridge 拥有真实 Vitest/coverage owner；48 个关键 UI/entry/route 文件逐一绑定可执行 coverage owner 或 SHA-256 锁定的 alternate evidence，文件内容或 evidence 漂移即失败，不能再以全局平均覆盖率掩盖 0%。
- AUD-008—009：P2 Hybrid 不再直写 FTS/手工标 CURRENT，而是从 Cognition owner truth 生成 receipt 并经唯一 lexical owner drain；生产入口 reachability 纳入 invariant，`cwd-identity` 已进入真实 composition consumer，self-test-only 孤岛归零。
- AUD-010—011、013：Core test support 全部迁入 `src/test-support` 并从 dist/coverage 排除，旧 adapter/sqlite/read-model helper 路径同批删除；活动 scripts 中 1,573 行历史 verifier 集群删除，历史文档引用只保留为时点证据；六 Agent 共用 CLI version、native history integration 与 plugin lifecycle mechanism，Agent-specific native surface、schema、identity、history fidelity 和 permission/delete truth 仍由各 adapter 独立拥有，没有 universal adapter 或第二业务 owner。
- AUD-014：root build receipt 绑定完整输入与输出 inventory；重复 child build 统一消费 receipt。逆向门进一步发现 portable/restore 的 core-only build 会删除 root receipt 所需 development executable，已改回 receipt-aware root build；正式 platform aggregate 只首次构建，lifecycle/restore/package/diagnostics 后续均输出 `SAPILUME_BUILD_RECEIPT_REUSED`。

加固后的真实门继续暴露原报告未能观察到的产品与验证问题；每次都先冻结同 owner 的完整分母，再根修并从头重跑总门：

- 1000 项虚拟列表在 `End` 触发滚动后，focus effect 没有等待目标进入当前 window，焦点会留在第 0 项。修复位于唯一 `VirtualWindow` owner，effect 显式要求目标位于当前 window；真实 DOM 回归和 Chromium accessible-DOM/axe 门共同证明 Sources 与 Workshop 第 999 项可达，未加 retry。
- lexical rebuild 在 `UNINDEXED revision_id` 上逐条删除，并为 100k receipt 逐条 claim/complete transaction，形成 O(n²) 和事务放大，Hybrid 门真实阻塞 657 秒。FTS 现在复用 receipt 的单调 `owner_watermark` 作为 rowid，rebuild receipts 与 apply/watermark 在 owner 内有界批处理；live maintenance 仍保持单 claim/yield 的前台体验边界，portable restore、P1 Context 与 P2 Hybrid 三个离线 consumer 删除手写 drain 循环并统一调用 owner。相同 100k/30 秒分母未放宽，最终 Hybrid 两项共 4.54 秒，其中 100k lexical 3.77 秒。
- Source exact-index 的大批 receipt 会压住 event loop；唯一 worker 的工作量子从 128 收敛到 64、receipt bytes 从 192 KiB 收敛到 96 KiB。Sources read-model 的 canonical claim 从 192 收敛到 128；其余 projection 未随意改动。正式 300k exact-index、Sources、联合 linkage 与 32 并发 quote 均通过原预算。
- SQLite 默认 auto-checkpoint 与启动遗留 WAL 债务叠加，使 10 MiB import 或后续 Sources 批次承担一次不可预测 checkpoint。没有提高 checkpoint 阈值：保留 `3072` pages，新增唯一 `SqliteDatabase.checkpointWriteAheadLog()` owner，删除旧 `checkpointTruncate` helper，并在 migrations/recovery/CAPTURE/catalog 完成、admission 打开前显式清偿启动 WAL；backup/restore/performance 全部消费同一 owner，单测证明 WAL 从非零归零且 FULL/3072 配置不漂移。
- Hive cold 五样本暴露 read-model receipt claim `960` 与 canonical `HIVE_WRITE_BATCH_SIZE=1000` 不一致，每 200k corpus 多出 9 次 claim/apply/FULL transaction。修复仅把 Hive claim 对齐唯一 1000 owner，未删除 250 ms 首轮延迟、未改样本或 5 秒阈值；总门 cold p95 `4768.954 ms`、lag p99 `26.110 ms`。
- Context/Office worker pool 的退休 child 会占住逻辑容量且无法及时补位；两个 pool 统一改为以 active slot 为容量、退出后立即补充，删除竞态补丁。Source HTTP 路径的 ActivityLog 原先在 canonical commit 后再开第二个 SQLite transaction，现由 `recordActivityAfterCommit` 明确承接 post-commit side effect，support projection 统一使用 `transaction`，没有双 owner。
- 开发可执行体搬移 smoke 的 Node `fetch` 会对 `*.localhost` 走平台 DNS，现由 loopback transport 连接本机并显式保留 Host identity；两项真实 filesystem lifecycle repair 测试获得 15 秒 integration deadline，普通单测仍用默认 5 秒。statement-cache 测试原先把 1000 次写各自 autocommit/fsync 造成自造超时，现由 caller transaction 覆盖完整 1000 + `runMany` 分母，生产 statement owner 未被掩盖。
- platform mutation runner 的 target 曾依赖 formatter 前空白，导致语义正确但格式后漂移；所有 target 改为语义/格式稳定并在执行前完整 preflight。静态 invariant 的 Source quote batch 预算同步到 canonical owner；最终 236/236 global 与 16/16 platform mutations 全杀，没有字符串脆弱假绿。

逆向清理结果：9 个被替代文件删除；旧 verifier 活动命令、旧 test-support import、direct final projection seed、FTS `revision_id` 删除扫描、离线手写 lexical drain、core-only platform performance build、`checkpointTruncate` 第二 checkpoint owner、临时性能 instrumentation、第二 owner/compat/wrapper/orphan production import 均为零。native 最大文件 785 行，`git diff --check` 与 source-quality 通过；历史文档中的旧文件名只作为明确历史事实或 mutation 输入保留，不是活动路径。

本轮仍只形成 H 的本地工程闭合证据。P2-06I 的 14 个 Windows remote matrix cells、物理 Windows，macOS-real、production trust/signing、真实远程内容、当前用户 Agent effect、视觉签收、actual reset、cutover、release 与 push均未执行，不能由本轮本地 green 代签。

## P2-06G：Diagnostics and redacted support bundle

standing：`LOCAL_VERIFIED`。本切片把 offline doctor、online summary/full recheck 与用户显式 redacted support JSON 收敛到单一 build-time `DiagnosticCheck` registry；全部路径只读、无自动修复和上传，下一切片为 H local full audit and closure。

### 唯一 owner、隐私与进程隔离

- offline doctor 只读取 lifecycle store、active pair、runtime/service 与 content-free gap/build facts；默认不打开 SQLite、不读取任何 Agent profile、不启动 Agent CLI、不调用模型、不 mutation。`doctor --deep` 仍只读。
- online full run 冻结 lifecycle store revision、active-pair revision/binding 和 DB watermark。SQLite quick/FK/owner checks 只走 fixed enum 的只读 SCJ1 child；child 不接受 SQL text、任意 path/table/root，pre/post cut 漂移返回稳定 stale finding。
- G 直接消费 F 的唯一 `BoundedChildProcessSupervisor`，没有复制 deadline、kill、stream cap、PID reaper 或 IPC owner。真实 native SQLite hang 在三个固定窗口均取得同 PID termination confirmation，Core timer 与后续 checks 继续运行。
- support preview 只组装一次 full-run snapshot；create 必须消费同一 previewId 与 exact bytes，使用 nofollow/atomic publish、独立 reopen、4 MiB redaction scan。输出只有 allowlisted typed facts、path category token 与 per-bundle random aliases；没有正文、文件名、URL query、环境变量、credential、stable ID/hash、数据库或日志，用户自行选择绝对目标路径且产品不上传。
- System & Diagnostics 页面显示每项 status/reason/recovery，并显式执行 full recheck、preview 和 create。session bootstrap 只消费廉价持久 summary；旧 system diagnostics schemas/routes/imports 已删除，没有转发 route 或第二 contract owner。

### 审核根因与同切片删除

- G 的 installed lifecycle E2E 暴露 F 后 `InstallationLifecycleStore.read()` 仍停留在 v2，而当前 active store 已是 v3。修复落在 store canonical owner：current read/CAS 统一严格解析 v2/v3并保持版本及 v3 package transition；一次性 F reader 被删除，v1/v2 迁移 reader只保留 D 的真实历史边界。Core start、doctor、repair/uninstall/restore/upgrade 与 credential CAS 统一消费 current owner，不设 fallback。
- 部署 child 首次真实运行暴露 macOS `/var` 与 `/private/var` 的 canonical permission root差异。修复落在 lifecycle composition root：active executable、data root与固定 child entry在 capability冻结前统一 realpath，read model对每次 temp root同样 canonicalize；没有放宽 permission或追加旁路 child。
- `.js` child 在 Node 26 exploration 下会把 typeless-module warning写入严格 stderr。发布 inventory改为明确 `.mjs` entry，保持“stderr非空即失败”；临时 debug seam随根因确认删除。
- doctor默认 Codex probe、system route/schema双定义、full session隐式触发、任意 SQL/path、auto-fix/upload、derived user-content fingerprint、第二 standing/verifier、production test hang/debug seam和过时 lifecycle reader均由 source/import/route/mutation tests证明归零。

### 最终门禁（同一工作树）

- 官方 `node-v24.19.0-darwin-arm64.tar.xz`：`27,162,556` bytes，SHA-256 `3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94`；正式 receipt为 Node `24.19.0` / pnpm `10.30.3`。锁定环境 `pnpm test:p2-diagnostics`：Core 9 files / 30 tests、Control Center 2 files / 5 tests、28/28 diagnostics mutations killed，PASS。
- 锁定环境 `pnpm test:performance:p2-diagnostics`：1000 corpus，summary p95 `0.432458 ms`、real full `195.8915 ms`、bundle `2,390` bytes、RSS delta `3,784,704` bytes，全部低于冻结阈值。
- 锁定环境根 `pnpm test`：development executable 1/1；Core 248 files / 1256 passed（9 个明确 real/Windows skips）；Control Center 40 files / 162 passed；六个 connector与bridge全绿。production bundle entry raw `459,019` bytes、gzip `142,709` bytes，低于既有 ratchet；development executable inventory 104 files。
- Chromium `tests/e2e/p2-diagnostics.spec.ts`：1/1 PASS，真实 installed lifecycle 下五项 full checks、preview/create与独立 reopen/redaction均通过。`git diff --check` PASS。

全部验证只使用合成内容、隔离临时 installation/data/profile/service/credential roots、test trust policy和临时 support目标。未读取真实用户内容，未触碰当前 Agent profile/hook/plugin/MCP、LaunchAgent、Keychain 或 Windows startup；未执行 actual reset、macOS-real、Windows-real/remote、production trust/signing、当前环境 cutover、release 或 push。

## P2-06F：Trusted package upgrade and rollback

standing：`LOCAL_VERIFIED`。本切片完成 SAPKG01 test-signed package 的外部 trust policy 验证、候选 generation materialize、独立迁移与只读 attestation、stable launcher 激活、故障回滚和 anti-downgrade。F 只消费 E lifecycle owner、D/C 已验证的 active data 与共享 SAPBK02，不建立下载器、更新调度器、第二 package operation owner 或 per-build service definition；下一切片为 G diagnostics and redacted support bundle。

### 冻结分母与唯一 owner

- SAPKG01 reader 在执行任何 package byte 前完成 canonical manifest、ordered inventory、platform/arch、签名、policy epoch、build sequence 和 package digest 验证；package 内不携带 trust key。测试 trust key 只存在于 test support，production executable inventory 与 import boundary 会拒绝其泄漏。
- `InstallationLifecycleStore` v3 是 upgrade phase、package identity、policy/build highwater、候选 receipts、active pair 和 terminal result 的唯一 durable owner。store 的 full CAS 拒绝 identity/receipt 改写、phase 跳跃/回退、premature active package 与无 matching receipt 的 terminal removal；v2 operation 会 byte-for-byte 阻断 v3 migration。
- coordinator 只通过共享 `createAuthenticatedRollbackBackup` 生成 SAPBK02，operation-derived proposed pair/generation identity 只由 lifecycle operation 持有。candidate migration 的结果不确定时删除该候选并从已验证 backup 重建，绝不通过读 schema 猜完成或重跑非幂等 migration。
- F 新增唯一 `BoundedChildProcessSupervisor`，统一拥有 deadline、stdout/stderr cap、一次 forceful termination、matching PID exit/close confirmation 与 typed termination result；G 必须复用该 owner。候选进程使用锁定 Node 24.19.0、空白 allowlist env、exact stdio、受限文件系统/child/worker/addon/WASI capability，不继承 secret/profile/service/credential surface。
- candidate `MIGRATE` 后先持久化 exact receipt 再推进 phase；`ATTEST` 使用 `file:` SQLite URL 的 `immutable=1`、`readOnly:true` 与 `query_only` 重开候选 DB，重新验证 root identity、完整 executable inventory、migration plan、Core/attestation entrypoint 和已签名真实 UI bootstrap bytes。
- 激活严格走 stable launcher `PREPARED → ACTIVATING → RESTART_VERIFYING`，new coordinator 在 `FINALIZING` 写 exact activation receipt 与 highwater，删除 operation artifact 并证明 absent 后才 terminal CAS/open barrier。错误 previous pair、伪造 service definition receipt 或旧 binary 打开新 DB 均 fail closed；真实 E build 可从 v3 store 回滚启动且保持未知 coordinator bytes 不变。

### 完整审核、共同根因与测试修正

先冻结 package format/trust、store v2→v3、materialize、candidate process、permission/env/FD、migration crash windows、attestation、stable activation/rollback、anti-downgrade、resource budgets、性能和 mutation 全分母，再按共同根因批量修复。主要根因包括：artifact path grammar 分散、backup writer 重复、phase receipt 与 phase advance 缺少 store 级顺序约束、MIGRATE 不确定结果可能被重跑、target/rollback finalization 缺少 manifest-last cleanup、旧 E build 无法识别 v3 rollback、候选 SQLite 只声明 read-only 未使用 immutable URI、UI smoke 只核 inventory、测试 setup 复制以及 package length 转为 JavaScript number 前缺少 u64 上界。

根修均落在 canonical owner：artifact path 收敛为单一语法；SAPBK02 复用共享 writer；lifecycle store 新增 immutable fields、合法 transition 与 nested byte budgets；recovery 只消费 durable receipts；stable bootstrap 在完整 v3 parse 前识别 rollback；candidate 真实 reopen signed UI bytes；u64、1 MiB manifest、4 GiB sparse package 在 allocation/materialize 前拒绝。测试 fixture 统一为一个 scenario owner，没有 retry、skip、阈值放宽或弱断言。

### 同切片删除与归零

- package self-trust、production private/test key、自动 network/download/update scheduler、direct backup writer、第二 package state、per-build service definition、ACTIVE 后直接 downgrade、F/G duplicate timeout/kill/stream owner：生产 source/import/inventory 与 mutation gate 归零。
- 旧 artifact grammar re-export 为同一实现，不存在双实现；被候选 bootstrap 和 store transition owner 取代的局部判断、重复 setup 与失效测试随同删除，没有兼容分支、临时 wrapper、废弃注释或 orphan test-support 进入 development executable。
- Node 24.19.0 不提供 network/FFI permission scope；因此没有把不存在的 deny 写成假安全证明。network/listener/remote-model/FFI/signal 由 trusted-publisher source/import boundary、空 secret/proxy env 与运行 sentinel 约束；恶意 signer/key compromise 仍属 production trust/release 边界。

### 最终门禁（同一工作树）

- 锁定 Node `24.19.0` / pnpm `10.30.3` 的 `pnpm test:p2-package`：Core 18 files / 68 tests，package mutations 19/19 killed，全部 PASS；官方 Node archive SHA-256 `3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94` 与仓库 toolchain contract 精确一致。
- resource/adverse 分母覆盖 malformed/order/duplicate/path escape、wrong key/epoch/build downgrade、package identity/receipt rewrite、phase regression、child hang/output/termination、default profile/secret env/root escape/spawn/worker/addon、sparse >4 GiB、manifest >1 MiB、u64 > `Number.MAX_SAFE_INTEGER`、伪造 activation、错误 rollback pair、旧 artifact 与 real E-build rollback。
- 1000-entry / `15,902,369` byte package 性能门：verify `33.838 ms`、materialize `5667.849 ms`、candidate migration `195.823 ms`、immutable attestation `178.584 ms`、candidate preparation `6042.256 ms`、RSS delta `90,554,368` bytes；完整 CLOSED-barrier 至 terminal OPEN `6046.434 ms`。全部低于冻结的 1/8/5/5/10/15 秒与 256 MiB 阈值。
- `pnpm test` 全量回归：Core 241 files / 1236 passed（9 个显式 real/Windows skips），Control Center 39 files / 162 passed；六个 connector、bridge、development executable relocation 与完整 build 全绿。`pnpm check:p1-global-invariants`：静态 23/23、adverse behavior 130 executable files、212/212 mutations killed；migration `0001`—`0031` 连续，595 files / 2670 edges / 271 workspace edges，`sccs=[]`、`largeFiles=[]`、`focusedRuntimeDependencies=[]`。锁定 stable runtime build 与 executable inventory boundary PASS；development executable inventory 为 103 files，未包含 test seed、harness 或 test-support。`git diff --check` PASS；双仓 standing 在本切片提交/manifest 绑定后执行。

全部验证只使用 test-signed 合成 package、隔离临时 installation/data/profile/service/credential roots 和仓库内发布工具链。未读取真实用户内容，未触碰当前 Agent profile/hook/plugin/MCP、LaunchAgent、Keychain 或 Windows startup；未执行 production signing/trust、download、actual reset、macOS-real、Windows-real、remote Windows、当前环境 upgrade/cutover、release 或 push。

## P2-06D：Empty-install portable restore

standing：`LOCAL_VERIFIED`。本切片完成 SAPPA01 empty-install restore、全量认证、schema 分类、模块 owner 回放、派生索引重建、lifecycle active-pair CAS 与重启激活，并新增 migration `0031`。restore 只接受 E lifecycle owner 确认的空目标，不建立临时 data-generation swap owner；下一切片为 F trusted package upgrade。

### 冻结分母与唯一 owner

- restore preview 必须先完成整个 archive 的 header/frame/terminal 认证与语义验证，再返回 bounded manifest；confirm 重新绑定 archive 文件 identity 与 digest，不能复用 preview 的弱路径。source archive、staging 与 active data generation 均由 no-follow identity/attestation owner 约束。
- `InstallationLifecycleStore` 继续独占 active executable/data pair、application barrier 与 operation truth。restore 在 lifecycle baton 内校验 empty target，写入 staging generation，完成完整 owner replay、派生重建与 reopen proof 后才做一次 active-pair CAS；旧 active pair 不被覆盖，也不存在目录交换或第二 generation owner。
- migration `0031_portable_restore.sql` 只新增 restore operation projection。固定 schema classification 将 138 个对象逐项归为 current-build seed、ephemeral bootstrap replacement、restore、nonempty blocker、rebuild 或 device-local discard；registry digest 由 standing gate 精确绑定，未分类或漂移对象直接失败。
- 四个领域 owner 各自消费 portable records：SourceEvidence、Cognition、UserControl 与 DataLifecycle 不跨模块任意写表。lexical/FTS/read models/display cache 只从 canonical owners 重建，不能成为权限、删除、scope、revision 或 restore truth。
- activation 使用 lifecycle terminal receipt 与稳定 launcher 重启同一 active pair；启动后的 bootstrap 重新验证 installation/data-generation binding。浏览器路径覆盖 preview、confirm、进度、终态与重启后可见数据。

### 完整审核、共同根因与测试修正

先冻结 archive authentication、empty-target admission、schema classification、四模块 replay、派生重建、staging durability、active-pair CAS、activation、UI/E2E、性能、工具链与 mutation 全分母，再统一修复共同根因。审核发现并收敛的主要问题为：普通 E2E native probe 会回落开发者 profile；onboarding rerun 未使用 persisted registration owner；bridge lifecycle runtime 可回落真实 LaunchAgents；layout matrix 被单测试超时压缩；conversation seed 早于 canonical catalog sync；性能/restore gate 可脱离锁定 runtime；测试 fixture 用非生产数据库布局与错误 record ordinal，无法证明真实 restore。

根修落在 canonical owner：普通测试只从单一显式 absent probe owner 取值，唯一 Codex 探测用隔离 override；onboarding 完成刷新整个 persisted session；bridge 只用 lifecycle `runtimeRoot`；layout matrix 按配置分片但保留全部组合，未提高超时、retry 或 skip；conversation seed 移到 canonical onboarding sync 后。restore fixture 改为生产 `prepareDataGenerationRoot`/数据库路径与生命周期 baton，1000-source record ordinal 按流式 owner 顺序生成，没有保留旁路 fixture。

### 同切片删除与归零

- 没有 restore placeholder、directory swap、dual-read、compat reader、PATH Node fallback、开发者 profile fallback、真实 LaunchAgents fallback、临时 wrapper 或第二 operation/generation owner。
- 旧测试假设随 canonical onboarding、probe、runtime-root 与 fixture owner 一起删除；四个 layout shard 取代单个超时用例，保留完全相同的尺寸/缩放分母。文件行数 ratchet 暴露测试重复 setup 后，通过合并同责任初始化保持原上限，没有抬高 ratchet。
- D gate 新增 12 个 restore mutations，其中性能 gate 的 PATH/direct Vitest 与 aggregate omission 都必须被杀死；E aggregate mutation 同步改为当前唯一脚本结构，没有靠旧字符串假绿。

### 最终门禁（同一工作树）

- 锁定 Node `24.19.0` / pnpm `10.30.3` 的 `pnpm test:p2-restore`：schema classification 138 objects / 144 indexes-triggers；Core 17 files / 86 tests；Control Center 2 files / 13 tests；真实 restore Chromium 1/1；D mutations 12/12，全部 PASS。
- 同一锁定 runtime 的 restore 性能门使用 1000 canonical Sources、每项 64 KiB 内容与派生索引，3 次 warmup + 5 次测量：preview authentication p95 `595.181 ms`、confirm/validate/restore/rebuild/handoff p95 `1563.586 ms`、activation p95 `26.340 ms`、total p95 `2162.824 ms`、peak RSS `610041856` bytes，低于冻结预算。
- `pnpm test`：Core 228 files / 1186 passed（9 个显式 real/Windows skips）、Control Center 39 files / 162 passed，bridge 与六个 connector 全绿；`pnpm typecheck` PASS。
- `pnpm test:e2e`：67/67 PASS，8.5 分钟，单 worker；无 retry、skip、超时放宽或分母收缩。
- `pnpm check:p1-global-invariants`：静态 23/23、P2 adverse behavior 130 executable files、193/193 mutations killed；migration `0001`—`0031` 连续，585 files / 2611 edges / 267 workspace edges，`sccs=[]`、`largeFiles=[]`、`focusedRuntimeDependencies=[]`。
- `git diff --check`：PASS。双仓 standing 门在产品提交与蓝图 manifest 精确绑定后执行。

全部验证只使用合成 archive/content、隔离临时 data generation、profile/service fixture、本地 Chromium与仓库内发布工具链。未读取真实用户内容，未触碰当前 Agent profile/hook/plugin/MCP、LaunchAgent、Keychain 或 Windows startup；未执行 actual reset、macOS-real、Windows-real、remote Windows、当前环境 restore/cutover、release 或 push。

## P2-06E：Installation lifecycle owner

standing：`LOCAL_VERIFIED`。本切片在 D/F 前建立跨平台安装生命周期唯一真值，完成 baseline adoption、fresh/retained/deleted reinstall、repair、保留数据卸载、digest-bound 删除数据和 migration `0030`。没有执行当前用户安装、修复、卸载或删除；P2-06B 的 remote/real Windows evidence 仍由 I 汇总，下一切片为 D portable restore。

### 交付与 owner 收敛

- `InstallationLifecycleStore` 是 installation identity、active executable/data pair、application barrier、operation 与 stable-launcher view 的唯一 durable owner；带 HMAC 的完整 payload、单调 revision 和 create/CAS 由同一 native no-follow store 实现。状态只有 transient `LIFECYCLE_PREPARING`、`ACTIVE`、`UNINSTALLED_DATA_RETAINED` 和 terminal `UNINSTALLED_DATA_DELETED`。
- stable launcher 只读取小型 lifecycle projection，并在 Core 全生命周期持有同一 lock baton；Core 只从 `control/runtime` 发布 bridge runtime。migration `0030_installation_lifecycle_binding.sql` 将 SQLite 安装投影绑定到 lifecycle installation/data generation，启动方向始终是 store → DB，不让数据库、service 或目录成为第二 active-pair owner。
- baseline adoption 使用九个可恢复 phase；materializer 内部 staging 不建立第二状态机。INSTALL facts 只保存发现事实，before/after source state 与 planned identities 由 durable action plan 单一持有。重装明确区分 `FRESH`、`RETAINED_REINSTALL` 与删除后的 `FRESH_REINSTALL`。
- repair 只接受 `SERVICE`、`EXTERNAL_EFFECTS`、`CREDENTIAL_REFS` 三个真实 scope；六个 Agent adapter 的 14 类外部 effect 从各自 native owner 物化和核验。credential account V2 绑定稳定 installationId，legacy account 只由显式 adoption/census helper 读取，不存在生产自动回落。
- 保留数据卸载先撤销 service、credential 和全部 active Agent binding/effect，再进入 retained terminal；delete-data 必须先生成精确对象、字节、hash 与 plan digest，execute 只接受同 digest。删除后重装生成全新 installation/data generation，不复活旧身份。
- 离线 restore、backup replacement、portable operation 与 HTTP admission 都消费同一 lifecycle/application barrier。公开 CLI 不再接受裸 `serve`；前台 Core 仅保留显式 `dev serve`，普通 `open/install/repair/uninstall/restore/doctor` 走 lifecycle owner。

### 完整审核、根因批修与测试诚实性

审核先冻结 lifecycle store/lock、baseline/recovery、artifact、credential、service、Agent effects、uninstall/delete/reinstall、bridge/runtime、offline restore、HTTP admission、CLI、性能和门禁完整分母，再按共同根因批量收敛。最终发现并修复的跨分母根因包括：旧 installer/service/credential helper 仍各持局部 lifecycle truth；facts 与 action plan 重复持有 source state；bridge 与 restore 仍能绕过 control root；公开 `serve` 可恢复 unmanaged runtime；request admission 在响应发送前过早释放，且完整请求体后的客户端断开未取消 live remote call；formal E gate 可漂移到 PATH Node；总性能 runner 可漏掉 E。

HTTP 根修落在唯一 `ApplicationAdmissionGate` transport：request `aborted` 处理未完成请求体，response `close` 处理请求体完成后的断开，正常 `onResponse/onError` 先释放 listener；同一 AbortSignal 原样贯穿全部既有 consumer。真实 socket 测试分别证明正常 non-keepalive 请求不被误取消、完成请求体后断开会终止 live Evidence Answer。曾出现的 `writableFinished` 条件分支没有可执行责任，被 mutation 证明确属死复杂度后删除，没有保留掩盖分支或假绿断言。

### 同切片删除与归零

- 删除旧 `installer`、Core service uninstall/supervision、per-Agent lifecycle wrapper、uninstall credential cleanup、external change inventory 及其旧测试；新 lifecycle owner 接管后不存在转发 wrapper、双读/双写或兼容状态机。
- Codex marketplace 由旧嵌套插件副本收敛为单一生成输入；旧 production runtime/data-dir discovery、Core 旧锁 owner、公开裸 `serve`、legacy credential account 自动读取和重复 facts state 全部退出活动路径。
- baseline/materializer/repair 的测试跟随 canonical owner；过时 wrapper 测试随旧 owner 删除。mutation 分母新增 15 项 E 反证，aggregate performance gate 直接包含 lifecycle child，不以手工旁路代替。

### 最终门禁（同一工作树）

- 锁定 Node `24.19.0` / pnpm `10.30.3` 的 `pnpm test:p2-lifecycle`：8 files / 35 tests，PASS；gate 从发布 receipt 取得 Node 与同一 toolchain `pnpm.cjs`，无 PATH fallback。
- `pnpm test` 与 `pnpm typecheck`：全部 workspace build/test 与 strict 类型门 PASS；未用 focused suite 代替全量结论。
- `pnpm check:p1-global-invariants`：静态 22/22、P2 adverse behavior 130 executable files、180/180 mutations killed；migration `0001`—`0030` 连续，`sccs=[]`、`largeFiles=[]`、`focusedRuntimeDependencies=[]`。
- 锁定 lifecycle 性能门（1000 corpus）：store CAS p95 `1.472584 ms`、max `5.163334 ms`；stable-launch read p95 `0.153917 ms`、max `0.889417 ms`，全部低于冻结阈值。`pnpm test:performance` 的 aggregate inclusion 另有可杀 mutation。
- `git diff --check`：PASS。双仓 standing 门在产品提交与蓝图 manifest 精确绑定后执行。

所有验证只使用合成内容、隔离临时目录/credential/service fixture 和仓库内发布工具链。未读取真实用户内容，未触碰当前 Agent profile/hook/plugin/MCP、LaunchAgent、Keychain 或 Windows startup；未执行 actual reset、macOS-real、Windows-real、remote Windows、当前环境 cutover、release 或 push。

## P2-06C：Portable archive export

standing：`LOCAL_VERIFIED`。用户于 2026-08-18 明确授权按 C → E → D → F → G → H → I 实施；本切片完成 portable archive export、独立 reopen verification、取消/过期/崩溃恢复、publish-intent/cleanup、Control Center 和 migration `0029`。只实现 C 的 export consumer，没有 restore 生产入口或占位路径。P2-06B 的 Windows remote/real evidence 仍独立 pending，统一由 I 汇总。

### 交付与 owner 收敛

- `DataLifecycle` 是 durable portable operation、cut、pin、expiry 与 cleanup 的唯一业务 owner；四个 Module 只通过各自 export port 提供 owner facts/records，build-time registry 不持状态、不跨 Module 任意查表。
- `ApplicationAdmissionGate` 是 listener 开放后 READ/MUTATION 与 transient mutation-exclusive 的唯一 admission owner。HTTP mutation、CAPTURE/MODEL/MAINTENANCE claim 和 SessionEnd observation 都进入同一 denominator；cut 只在七类既有 writer 排空后提交 O(1) identity/digest/count CAS，snapshot 与 O(n) pin 不占停写窗口。
- SAPPA01 v1 使用 SCJ1、逐帧 AEAD、冻结 scrypt/HKDF 合同、≤1 MiB frame 与独立 reader；原始 installation/registration/native session/path/stable origin 只在内存 alias 阶段出现，归档、日志和 receipt 均不保存这些身份。writer/reader 每帧显式让出 application event loop，使真实 HTTP cancel 可达且不引入队列或第二调度 owner。
- scratch leaf 与外部目标 leaf 均在首次写入前由 native no-follow owner 持久绑定；发布使用共享 `publishRegularFileNoFollow`，不存在目录型 export publisher、覆盖分支或路径猜测。startup recovery、maintenance expiry、`CLEANUP_PENDING` 和 SAPBK02 replacement 都只消费同一 durable operation/scratch truth。
- UI 展示完整 preview facts、进度、取消、终态与无障碍状态；真实浏览器用例分别证明成功路径和 ENCRYPTING 中即时取消后零 publication。

### 完整发现批次与共同根因修复

审核先冻结全部语义、安全、性能、UI、测试与工具链分母，再按共同根因一次修复：writer admission 过晚、scratch/target durable bind 过晚、detached export 未纳入 shutdown drain、maintenance 未执行 expiry、SAPBK02 replacement 未结算外部 portable resource、operation 时间可能回退、reader recovery 的外部 scratch 不可恢复、格式循环阻塞事件循环、pin/recovery 查询计划退化、public UI terminal/reconciliation 事实不完整、mutation 指向非 canonical owner、source alias 缺项、性能 runner 漏注入 clock、测试所谓 cancel 实际等待成功，以及 POSIX process fixture 在完整 mutation 负载下的测试预算过窄。修复均落在 canonical owner 或诚实测试本身；没有降低断言、扩大产品超时/性能阈值、增加 fallback/wrapper/allowlist。

### 同切片删除与归零

- async codec handoff/queue、restore throw/no-op placeholder、portable process-local truth、第二 publisher、兼容读写、跨 Module 任意 SQL：生产搜索与结构门归零。
- 被替代的 READ-only quiescence 语义已原位收敛为 application admission；旧名只保留文件路径以避免无价值移动，不存在第二实现或转发 wrapper。
- 旧 Node/native prebuild 回落与漂移 PATH runtime 被删除；正式 C gate 只接受发布的 Node 24.19.0 / pnpm 10.30.3 receipt 和显式校验过的 Node archive headers。
- `.github/workflows` 在 C 中零改动；Windows x64/ARM64 remote 与真实 Windows 证据留给 I，不以本地测试冒充。

### 最终门禁（同一工作树）

- `pnpm test:p2-portable`（锁定 runtime）：Core 31 files / 152 tests、Control Center targeted 9 tests、Chromium 5/5、portable mutations 6/6、toolchain inverse 16/16，PASS。
- `pnpm test`：Core 197 files / 1086 tests（9 个显式 real/Windows skip），Control Center 38 files / 158 tests，六个 connector 与 bridge 全绿。
- `pnpm check:p1-global-invariants`：静态 22/22、P2 adverse behavior 129 executable files、165/165 mutations killed；`sccs=[]`、`largeFiles=[]`、`focusedRuntimeDependencies=[]`。
- `pnpm typecheck`、`pnpm check:p2-standing`、`git diff --check`：PASS。
- 第二次锁定性能复跑：scrypt p95 `183.132333 ms`、peak RSS `187269120` bytes；1 GiB/8 GiB stream peak RSS `54312960`/`61292544` bytes；1000 canonical items cut p95/p99 `63.645125`/`64.988667 ms`，accepted-write drain p95/p99 `0.003542`/`0.013375 ms`，完整 writer→独立 reader round-trip `1174.466791 ms`，peak RSS `482803712` bytes（阈值 `536870912`），全部 PASS。阈值未调整。

未读取真实用户内容，未触碰当前 Agent profile/hook/plugin/MCP、LaunchAgent/Keychain/Windows startup，未执行 actual reset、macOS-real、Windows-real、cutover、release 或 push。

原生addon构建暴露的根因已在canonical toolchain contract原位修复：绝不发布headers；只接受显式、按同一artifact合同验证的Node runtime archive，安全抽取私有的build-only `include/node/**`并把它传给锁定node-gyp；缺archive或任何cache/联网回落均fail closed。这些临时headers和archive不进入runtime root、receipt或inventory。

## P2-06B：Windows Core lifecycle

standing：`IMPLEMENTED_LOCAL_GATES_PASSED / WINDOWS_X64_ARM64_REMOTE_CI_PENDING / NOT_CLOSED`。当前 committed standing 保持 P2-06A，直到两套真实 Windows runner 都通过并形成对应提交；未执行 push、当前用户 Windows、Credential Manager、Task Scheduler 或 Agent profile 操作。

### 分母与交付

- `WindowsPlatformAdapter` 接管 Windows layout、Credential Manager label、浏览器打开与 Core service composition；Windows 不再回退为 unsupported host。
- `windows-desktop` 是唯一 Node-API Windows boundary：Generic Credential 的 deterministic target、同一 Sapilume 进程族互斥下的 create-only/read/delete 与写后回读，以及 Task Scheduler COM 的 query/create/CAS-replace/run/stop/exact remove；bridge 的 PowerShell `CredRead` 和 Windows availability no-op 同切片删除。Windows `CredWriteW` 本身是 overwrite API，因此不把这里的应用级互斥冒充为对任意外部进程的 OS 级 compare-and-swap。
- `WindowsCoreService` 只管理 `\Sapilume.Core` 的 current-user、interactive-token、LUA task：action、arguments、working directory、metadata fingerprint、principal、task settings 与唯一 logon trigger 都须精确相符。task 与 trigger 的 `ExecutionTimeLimit` 均固定 `PT0S`，并显式固定 battery、idle、network、wake、hidden、hard-terminate、start-when-available、demand-start 与 `TASK_INSTANCES_IGNORE_NEW`；同名外来 task fail-closed，owned drift 只经旧 descriptor 对比后的 CAS replace 修复。
- Core runtime descriptor 新增可选 `parentPid`。Windows 以 Node Core 的 parent PID 对齐 Task Scheduler engine PID；installer 只等待已归属 Core PID，绝不把 engine PID 当成 Core PID。`unload(descriptor)` 同步收紧 macOS/Windows，缺少 exact definition 时零 native mutation。
- `kickstart`/repair 的激活语义是 stop → 等待旧 task engine 退出 → run，避免 `TASK_INSTANCES_IGNORE_NEW` 把 Run 静默忽略。uninstall 使用 live runtime（包含 live-but-unhealthy）做归属与退出屏障；只要存在未归属或 definition 不精确的 live Core 就 fail-closed，不以“不健康”掩盖仍存活的进程。
- Windows recovery 只报告 Task Scheduler 的 Last Run Result / History；当前 task 没有 stdout/stderr 重定向，因此删除了不存在的 Windows Core 日志路径声明。完整诊断留给独立后续切片。

### 本地门禁（最终工作树）

- `pnpm build`、`pnpm typecheck`：PASS；`pnpm test`：1299 passed / 12 skipped（Windows-only native integration 按 host 跳过，Core 1003/9、bridge 31/2，其余 workspace 全绿）。
- `pnpm check:p1-global-invariants`：PASS（静态 22/22、P2 adverse behavior 129 executable files、159/159 mutations killed、最终 `largeFiles: []`）。
- Windows composition/ownership、credential/task contract、installer runtime attribution、live-unhealthy uninstall、macOS exact-unload 与 file-size ratchet 的聚焦回归：70/70 PASS；门禁 worker 上限修复的 POSIX probe 回归 15/15 PASS；`git diff --check`：PASS。

### 未闭合证据

`.github/workflows/p2-core-lifecycle-windows.yml` 已准备 x64 `windows-2022` 与 ARM64 `windows-11-arm` 两个隔离 runner。该 workflow 必须实际编译 Windows Node-API 分支，并对 runner-temporary credential/task 做创建、foreign/adverse、runtime attribution、exact uninstall/residue 验证；在获得单独 push 授权并取得两个成功 run 前，本切片不得标记 closed，也不得修改 P2 standing 或 manifest。

## P2-01A：DataUseScopeV2 + SourceRepresentation/parser registry + text/Markdown

standing：`DESIGN_BOUNDARY_CONFIRMED / PRODUCT_CODE_COMPLETE / ISOLATED_AUTOMATION_VERIFIED`（切片审核见下；P2-01 里程碑审核属 P2-01F）

### 分母（开工前冻结）

- requirements：DataUsePermission scope 显式判别联合化（ANY 具名，不由 null 推断）；SourceEvidence 建 SourceRepresentation owner 与 parser registry；text/Markdown 首个真实 consumer 完整走通 import→representation→span→exact quote→distill→Web；删除/撤权/迟到结果屏障不回退。
- owners：DataLifecycle（`dl_*`）+ SourceEvidence（`se_*`）；Web 只作 typed consumer。
- consumers：file import、capture/context checkEligibility（connector-ingress、cognition-explicit-coordinator、model-profiles、context-repository/context-worker-selection 的 owner 直查复核、garden-summary、backup-restore-support）、exact quote、IMPORT_AND_DISTILL、删除级联、备份恢复、Sources Web。
- schema：append-only `0008`（dl_data_use_grants 重建）与 `0009`（se_source_representations）；`0001`—`0007` 逐字未动。

### 裁决

- DataUseScopeV2 = 按合同重写：scope 六维度（agent/source/operation/processingLocation/provider/profileGeneration）各为 `{ANY}|{EXACT,value}` tagged 值；`dataUseGrantCovers` 逐维等价于旧 null-wildcard；CONTEXT_DELIVERY 两侧必须 exact agent；MODEL_PROCESSING 三元组全 EXACT（HTTP/路由层校验语义不变）；`scope_json` canonical JSON 落库，`findIdenticalGrantedGrant` 按 canonical 字符串比对。
- SourceRepresentation = 新增 owner 事实：`se_source_representations`（parser id/version、input/output byte length+hash、warnings、output content object 引用）；存量 FILE revision 回填 `text@1`（receipt 1:1 join，缺 receipt 即 NOT NULL 回滚，无 fallback）。
- parser registry = 等价重构：`source-import-formats.ts` 为格式真值唯一来源（浏览器可打包纯数据），`source-parsers.ts` 接管 UTF-8 校验/BOM 剥离/扩展名↔MIME 配对；ingestion 瘦身为 大小上限→registry resolve→owner prepare/commit→distill enqueue。
- preview-snippet-as-exact：盘点确认当前生产代码不存在该分支；作为防回归项由测试与 invariant 固化。

### 同切片删除（rg 归零）

- `EXTENSION_MIME_WHITELIST`（.txt/.md 专属 switch）；source-ingestion 内联 `isUtf8`/`UTF8_BOM`；`grantCovers` null-wildcard 与 "intentionally unrestricted and persist as null" 注释；`dl_data_use_grants` 七个 nullable 维度列；前端两处硬编码 accept（FileImportPanel、SourceInspectorView）；`SourceParserRegistry.parsers` 孤岛 export（审核 minor-1）。

### 审核发现与修复（一次找全、成批修复）

- minor-1 孤岛 export `parsers`：已删除。
- minor-2 校验顺序漂移（格式 vs 超大错误优先级）：已恢复"格式配对先于大小"（registry resolve 为纯元数据前置，prepare 内 parse 仍为唯一字节级校验点）。
- minor-3 garden-summary `DELIVERY_GRANT_EXISTS` 与 `dataUseGrantCovers` 双实现漂移风险：新增参数化等价测试（7 种 scope 形状 × SQL 谓词 vs owner 规则同真值），钉死 scope_json 形状。
- 审核确认等价：V2 覆盖真值表全组合、context recheck（含 worker 内同款）、backup-restore 悬空过滤、0009 回填 +3 规则与 CHECK 一致性。

### E2E/性能环境根因修复（非产品回归）

本机 macOS 系统解析器当前无法解析随机 `*.localhost` 子域（`/etc/hosts` 无通配、上游 DNS 不应答；Chromium 内置规则可解析），导致 3 个 E2E 与性能门的 Node 侧 fetch 失败。修复全部走"不改断言、只换传输"的仓内既有模式：

- `tests/e2e/browser-fetch.ts` 新增 `routeFetchViaPage`（页面内同源回放拦截请求）；当前 `control-center-onboarding.spec.ts` 的跨端口探针改用攻击源页面真实导航+同源 fetch（断言强度不降）；`f1-cognition-loop.spec.ts` 同步。
- `apps/core/performance/loopback-localhost-lookup.ts` 新增并经 `vitest.performance.config.ts` setupFiles 注册：测试进程内把 `*.localhost` 解析 shim 到 127.0.0.1（Host/Origin 头逐字节不变，对齐 harness 已有的 loopback 连接先例）。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包 + e2e/performance tsconfig）。
- `pnpm test`：Connector 73/73、Core 523/523、Control Center 83/83（合计 679/679）。
- `pnpm check:p1-global-invariants`：19/19 PASS（门同步演进：V2 exactGrantRecheck 锁定、禁 null-wildcard 回归；新文件在规模预算内）。
- `pnpm test:e2e`：Chromium 43/43（4.0m，无 retry/skip）。
- `pnpm test:performance:p1-global`：PASS（聚合六子套件 backup-large/source/context/projection/hive/web 全部通过，固定 corpus 与冻结预算未动；300k source corpus 与 2/8GiB 备份用例本轮实测）。DNS shim 使 source 用例的 Node 侧 HTTP 恢复可运行。

### 审核修复（独立审核 1 major + 5 minor，成批同根因修复）

- Major-1 真实 worker typed 失败路径：office-file-import.test.ts 新增真实 dist worker 用例（无文本层 PDF→SourceFileImportUnsupported/SOURCE_FILE_NO_TEXT_LAYER、非法 zip→SourceFileImportInvalid，零写断言）。
- Minor-1 中央目录信任：openOoxmlZip 的 readEntryText 增加 per-entry 声明尺寸 vs 实际解压比对与累计实际解压预算；伪造声明尺寸对抗 zip 测试（typed INVALID）。
- Minor-2 readBack JSON.parse 包错为 SourceFileParserUnavailable；fixture 新增 bad-locators 模式（非法 JSONL+诚实 hash）。
- Minor-3 主进程崩溃遗留清扫：首次 start 同步清扫 tempDir 的 in-/out-/loc- 前缀孤儿文件；测试预置孤儿验证清扫且不动无关文件。
- Minor-4 owner 层补齐 nested-archive/ratio-bomb 零写断言，标题与断言一一对应。
- Minor-5 canonical 组装提取为协议模块共享纯函数 assembleOfficeCanonical，worker entry 与 InProcessOfficeParsePort 共用单点。
- nit：池 maxSize 上限字面量 2 改用 OFFICE_WORKER_POOL_MAX_SIZE。

### 明确未做（留后续切片）

ModelRole/profile/remote destination 与 LOCAL 删除（P2-02A）；officeParser 全格式与受限 worker（P2-01B）；directory binding（P2-01C）；history contract（P2-01D）；export（P2-01E）；开放 AgentType/catalog（P2-05A）。

## P2-01B：受限 officeParser worker（PDF/DOCX/XLSX/PPTX/HTML 文件导入）

standing：`PRODUCT_CODE_COMPLETE / ISOLATED_AUTOMATION_VERIFIED`（切片审核与提交由主 agent 执行）

### 分母与裁决

- 冻结决策 1—10 全部落地：锁定纯 JS 依赖（pdfjs-dist 6.2.108 / jszip 3.10.1 / fast-xml-parser 5.10.1 / linkedom 0.18.13，运行时依赖，pnpm-workspace.yaml 的 onlyBuiltDependencies 未变，无构建脚本触发）；受限 worker（fork + 最小 env + `--max-old-space-size=512` + zod strict 协议 + 30s deadline→SIGTERM→100ms→SIGKILL + 连续意外退出熔断 100ms）；字节不走 IPC（data-dir 下 `office-parse-staging/` 有界暂存，IPC 只传 path/hash/warnings/counts/typed outcome，主侧按上限读回并校验 sha256，所有结局含异常路径都清理暂存）；解析库只被 `worker/office-worker-parsers.ts` import（invariant 门静态钉死）；migration `0010_native_locator_contract.sql`（`se_span_native_locators`，evidence_span_id PK FK→se_evidence_spans，行存在即 locator 存在，schema_version 9→10）；`FILE_MAX_SIZE_MIB_MAX` 10→64（contract 常量单点，catalog hardMaximum 与 server.ts multipart fileSize 引用同一常量，默认仍 10）；parser 安全常量编译期固定（zip entry ≤10_000、总比 ≤100:1、总解压 ≤256MiB、嵌套归档拒绝、输出 canonical ≤64MiB）；宏格式 .docm/.xlsm/.pptm 不进 registry 自然拒绝；OOXML 外部关系不抓取、计 `EXTERNAL_REFERENCE_SKIPPED`；HTML 只提取本地文本、非 UTF-8 字节拒绝、外来 charset 声明计 `HTML_FOREIGN_CHARSET_IGNORED` 且不影响解码；无文本层 PDF → typed `UNSUPPORTED`（`SOURCE_FILE_NO_TEXT_LAYER`，HTTP 422）；worker 无网络 import（门静态钉死）；`FileImportTransformCodeSchema` 增 `'PARSED'`（UI 同步）；office canonical 用空行分段 → 每逻辑块一个 paragraph span，locator 与 span 按索引对齐、commit 同事务写入；commit 仍在 owner 事务内做 deletion/permission 复核；parse 在 commit 前，worker 超时/崩溃只拒绝 prepare，业务写入为 0。
- canonical 规范化：DOCX 每非空 `w:p` 一行（locator 为真实段落序号，含空段落计数）；XLSX 每非空 cell 一行（locator sheet 名 + cell 引用，sharedStrings/inlineStr/数值直取）；PPTX 每非空 `p:sp` shape 文本块一行（locator 按 presentation 顺序的 slide 序号 + cNvPr name）；HTML 每块级叶子元素/块内联文本段一行（locator 为 `html/body/...` 元素路径，script/style/head 排除）；PDF 按文本行（y 坐标突变或 hasEOL 分行，locator 为 1-based page）。块文本一律 `\s+→` 单空格折叠、孤代理项替换 U+FFFD；locator 信息绝不混入 canonical。
- 实现细化（与冻结文字的一处偏差）：locator 不经 IPC 数组传输，而是写入第三个暂存 sidecar 文件（JSONL），IPC 传 locatorSha256/locatorCount——span 数无上限，64KiB IPC 上限下数组传输不可行；性质（字节不走 IPC、主侧校验读回）不变。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包 + e2e/performance tsconfig）。
- Core vitest：561/561（81→84 文件；新增 office-worker-pool 11、office-worker-parsers 15、office-file-import 13，含 SIGSTOP→SIGKILL 升级、崩溃熔断恢复、摘要篡改/非法 JSONL 退役、陈旧暂存清扫、超时零写、嵌套归档/超 entry/超比/声明尺寸造假/外部关系/无文本层/charset 欺骗对抗用例、replay 幂等、删除后 payload 清理、1MiB docx <5s 有界断言、真实 worker dist 入口冒烟与 typed 失败映射）。
- Control Center vitest：83/83。
- `pnpm check:p1-global-invariants`：19/19 PASS + 新增 officeWorker 段 8 项全 true（解析库只在 worker、worker 禁网络、有界暂存、deadline/熔断/内存、安全预算、诚实拒绝、locator 同事务、fault proof）。
- E2E：f1-data-use 新增真实浏览器 docx 导入用例（spec 内手写 stored-zip 生成最小 docx）；既有 5 处文件选择器标签随真值表派生更新。E2E/性能聚合由主 agent 统一跑。

### 审核修复（独立审核 1 major + 5 minor，成批同根因修复）

- Major-1 真实 worker typed 失败路径：office-file-import.test.ts 新增真实 dist worker 用例（无文本层 PDF→SourceFileImportUnsupported/SOURCE_FILE_NO_TEXT_LAYER、非法 zip→SourceFileImportInvalid，零写断言）。
- Minor-1 中央目录信任：openOoxmlZip 的 readEntryText 增加 per-entry 声明尺寸 vs 实际解压比对与累计实际解压预算；伪造声明尺寸对抗 zip 测试（typed INVALID）。
- Minor-2 readBack JSON.parse 包错为 SourceFileParserUnavailable；fixture 新增 bad-locators 模式（非法 JSONL+诚实 hash）。
- Minor-3 主进程崩溃遗留清扫：首次 start 同步清扫 tempDir 的 in-/out-/loc- 前缀孤儿文件；测试预置孤儿验证清扫且不动无关文件。
- Minor-4 owner 层补齐 nested-archive/ratio-bomb 零写断言，标题与断言一一对应。
- Minor-5 canonical 组装提取为协议模块共享纯函数 assembleOfficeCanonical，worker entry 与 InProcessOfficeParsePort 共用单点。
- nit：池 maxSize 上限字面量 2 改用 OFFICE_WORKER_POOL_MAX_SIZE。

### 明确未做（留后续切片）

directory binding（P2-01C）；history contract（P2-01D）；export（P2-01E）；locator 的 Inspector 逐 span 展示（当前展示 representation 级解析事实：格式/parser 版本/warnings）。

## P2-01C：directory binding / scan / reconcile（目录同步）

standing：`PRODUCT_CODE_COMPLETE / ISOLATED_AUTOMATION_VERIFIED`（切片审核与提交由主 agent 执行）

### 分母与裁决

- migration `0011_directory_binding_contract.sql`（schema 10→11）：重建 `dl_data_use_generations`（CHECK 增 `'DIRECTORY_SYNC'` 并 seed generation 0）；**与冻结前提的一处偏差**：因 SQLite ALTER RENAME 会把子表 FK 引用改写传播，0011 按 0008 风格同时重建 `dl_data_use_grants`，七维 backfill（`json_set(scope_json,'$.binding',{"mode":"ANY"})`）在重建拷贝内完成、与 canonical 七维 JSON 字节一致。新表 `se_directory_bindings`（canonical realpath root、dev/ino TEXT、ACTIVE/SUSPENDED/RETIRED、scan_generation 单调、root 部分唯一索引 `WHERE state IN ('ACTIVE','SUSPENDED')`——RETIRED 不占位）、`se_directory_entries`（联合 PK(binding_id,relative_path)，行即逐条 receipt）、`se_directory_scan_operations`（PENDING/RUNNING/COMPLETED/COMPLETED_WITH_GAPS/REVOKED/FAILED + claim/lease + ScanCut 冻结列 + 六计数 + content-free last_error_code）。
- DataUseScopeV2 第七维 `binding`（contract/schema/covers/canonicalJson/routes/garden-summary SQL 断言/global-read-models 等价测试同步）；迁移等价证据：既有 v7→latest 等价测试扩展到 0011，断言 backfill 字节一致 + 覆盖语义不变 + DIRECTORY_SYNC seed。
- owner：`SourceDirectorySync`（facade 窄委托属性）+ `source-directory-scan-fs.ts`（raw/NFC 双路径枚举、ino 去重、目录 swap 栅栏、deadline）+ `source-directory-scan-reconcile.ts`（七值分类执行体）。reconcile 复用 SourceFileCommitService prepare/commit 与既有 DELETE_SOURCE_KEEP_COGNITION 删除链；participant 注册 MAINTENANCE lane；撤权前瞻：每条 entry commit（NEW/CHANGED/MOVED/MISSING 删除）前 recheck 冻结 authorization_generation，失败整操作 REVOKED；任何 BLOCKING_GAP 抑制完成 cursor 与全部 MISSING 删除；UNCHANGED 零写（hash 边界=元数据一致）。
- Part 2 HTTP：`POST /directory-bindings/preview`（只读有界统计 ≤50_000 entry）、`POST /directory-bindings`（grant+binding+首扫跨 owner 事务）、`GET /directory-bindings`（含 latestScan/grantPermissionId/activeSourceCount）、`GET /directory-bindings/:id`（条目 cursor 分页 ≤200）、`POST /:id/scans`（幂等）、`POST /:id/retire`（confirm=false 返回将排水 Source 数，true 执行）；撤权复用既有 revoke 路由。Web：Sources 页 DirectorySyncPanel（preview→确认授权流、立即扫描+durable observation、retire 两段确认、条目 VirtualWindow 分页、七值 outcome 双语）；DataUsePanel DIRECTORY_SYNC 卡 hint 完整化；i18n 拆出 `i18n/directory-sync.ts`（messages.ts 超 800 行预算，778/61 拆分；本切片新增 52 个双语键=49 目录键+3 个 DataUsePanel 键）。

### 审核修复（独立审核 6 major + 7 minor，成批同根因修复）

- M1：moves/missing 循环逐条 recheck 冻结 generation（与 creations 对齐），中途撤权 REVOKED + 后续零写测试×2。
- M2：①每条删除前 re-lstat root 比对冻结 dev/ino（实现为逐条，强于裁决的块前一次，因块前无可注入测试点）；②每条 readFile 前 re-lstat 比对枚举 identity（ENTRY_CHANGED_MID_SCAN）；③枚举对子目录 readdir 后 re-lstat 防 symlink 越界。
- M3：枚举按 dev:ino 去重（同 ino 第二路径 TERMINAL_UNSUPPORTED）；origin 撞已删 Source 时识别后以 `revived ${scanGeneration}` origin 建成新 Source（删除不回滚）。
- M4：裁决(a) `retireDirectoryBinding`（ACTIVE Source 经删除链排水→RETIRED 释放 root 占位），0011 直接改部分唯一索引。
- M5：ObservedFile 同时携带 rawSegments（一切 fs 调用）与 NFC receipt 键；fold 撞名只计数不产重复行。
- M6：SourceFileParseTimeout/SourceFileImportDeleted 收敛为 per-entry BLOCKING_GAP。
- m7 已 settled MISSING 不重写不计数；m8 parser_fingerprint 执行期 fence（漂移整扫 gap）；m9 unsupported receipt 零写条件修正；m10 moves/missing/枚举 deadline；m11 renew 写真实 updated_at_ms；m12 movedFrom+CHANGED 裸 ino 防线注释；m13 测试矩阵补齐。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包 + e2e/performance tsconfig）。
- Core vitest：587/587（85 文件；global-source-directory 25 含全部审核修复回归，directory-bindings-routes 1 条 preview→bind→list→detail→scan→retire 全链 HTTP 断言，含 retire 后 owner 直读 CONTENT_REMOVED 与投影最终一致）。
- Control Center vitest：83/83。
- `pnpm check:p1-global-invariants`：19/19 PASS（directory 门演进：Part 1 引擎/合同/测试证明 + Part 2 HTTP 面含 GET 零写结构检查（所有 mutating 调用必在 POST handler 内）/Web 面/e2e 证明；行数预算内；SCC 通过 fingerprint 单点上移 source-import-formats.ts 消除）。
- E2E：`tests/e2e/f2-directory-sync.spec.ts` 全流程通过（真实浏览器：preview→授权绑定→首扫 new 2/unsupported 1→Sources 可见→改文件 changed 1→删文件 deleted 1+CONTENT_REMOVED→条目 outcome 双语→retire 两段确认→投影 CONTENT_REMOVED）。
- 切片最终全量门禁（修复五用途分母后同一工作树实测）：Core 589/589、Control Center 87/87、Connector 73/73；invariant 19/19；`pnpm test:e2e` Chromium **45/45**（`f1-data-use` 与 `control-center` 两个 spec 的 Off 计数断言随第五用途 DIRECTORY_SYNC 卡片由 4 更新为 5，分母真实增长而非放宽）；`pnpm test:performance:p1-global` 聚合 **PASS**（六子套件全过）。聚合运行曾两次在 250k projection claim 预算（5ms）边缘失败（5.19/5.34ms），隔离复跑 p95=3.60ms 证明系全链路热机噪声而非 01C 回归，最终全链 PASS 未动预算。

### 明确未做（留后续切片）

fs.watch 自动扫描；撤绑即删 binding 行（当前 RETIRED 保留 receipt）；history/export（P2-01D/E）；目录条目的 Inspector 深度联动（当前面板内展示）。

### Part 2 审核修复（独立审核 1 major + 10 minor，成批同根因修复）

- Major-1 activeSourceCount N+1：`SourceDirectoryRepository` 增 `countDirectoryActiveSources`（entries⋈sources 单条 JOIN COUNT）与 `countDirectoryEntries`（detail `totalEntries` 同源）；owner `directoryActiveSourceCount` 与 retire 分母改用聚合 SQL；测试含 Proxy spy 断言 list/detail/count 读取零 `listDirectoryEntries` 行扫、sourceId=null/非 ACTIVE/跨绑定隔离正确。
- Minor-1 retire 漂移：命令加 `expectedDrainSourceCount`，不符即 409 `DIRECTORY_RETIRE_DRIFT`（details 带现值）；Panel 发送期望值、409 后自动重取 preview 保持对话框、confirm 响应校验 `executed===true`；routes test 有漂移用例。
- Minor-2 GET 零写门禁加强：invariant mutating token 清单扩到 activityLog.record/grantUse/revokeGrant/bindDirectory/entry 写等；routes test 增行为级断言（连续 GET 前后 binding 视图逐字节相等）。
- Minor-3 uc_users 单例创建：invariant 注释+本记录显式豁免，不改代码。
- Minor-4 `listDirectoryBindings` SQL `LIMIT 500` 与合同 max(500) 对齐；501 行 seed 测试。
- Minor-5/6/8/9：Panel observeScan 轮询 `{limit:1}`；expandedId 改 ref 读最新值；VirtualWindow totalCount 用真实 `totalEntries`；retire 对话框抽为 `RetireConfirmDialog`（aria-labelledby+Escape+自动聚焦）。新纯函数叶 `directory-sync-model.ts`（scanReceiptIsTerminal/shouldReloadEntries/shouldCloseRetireDialog/formatScopeBinding/bindingRootPathById）+ 组件渲染测试。
- Minor-7：DataUsePanel 拉 bindings 映射，DIRECTORY_SYNC grant 的 binding 维展示 rootPath 而非 UUID（未知 id 防御性回落原值）。
- Minor-10：f2 e2e 的 waitForTimeout 改 expect.poll 重导航轮询；i18n 键数更正为 52（49+3）。

## P2-01D Part 1：per-Agent conversation history 通用合同（session/range/fidelity/cursor/gap + COMPRESSED 闸门）

### 分母与裁决

- migration `0012_conversation_history_contract.sql`（schema 11→12，forward-only）：`se_connector_turns`/`se_source_revisions` 各增 `origin TEXT NOT NULL DEFAULT 'LIVE' CHECK (origin IN ('LIVE','HISTORY_BACKFILL'))`（ALTER ADD COLUMN，既有行 LIVE）。新表 `se_conversation_history_streams`（四元身份 UNIQUE(registration,installation,surface,native_session)，surface_id 自由文本非 catalog 引用，reader_id/reader_version，cursor_json 不透明 native cursor，ACTIVE/PAUSED/COMPLETED）、`se_conversation_history_ranges`（UNIQUE(stream,native_range_key)+UNIQUE(stream,range_seq)，fidelity 四值 ORIGINAL_COMPLETE/ORIGINAL_PARTIAL/COMPRESSED/UNAVAILABLE，missing_reason/compression_source/estimated_loss_note，planned/imported_event_count，import_state 四值 PENDING/AWAITING_CONFIRMATION/IMPORTED/SKIPPED_UNAVAILABLE，import_operation_id 单次绑定）、`se_history_import_operations`（OwnerWorkParticipant claim/lease + InputCut 冻结列：authorization_generation/range_set_digest/reader/deadline，终态 COMPLETED/REVOKED/FAILED，content-free last_error_code）、`se_history_import_previews`（UNIQUE(user_id,request_id) 幂等，长度前缀编码 sha256 range_set_digest，display_json 只含元数据零正文，ACTIVE/CONFIRMED/EXPIRED+TTL+confirm 绑 import_operation_id，确认走状态 CAS）。
- origin 穿线：`SourceConnectorAcceptanceInput.origin` 必填（live 路径 `connector-ingress` 显式 'LIVE'）→ `se_connector_turns.origin` → capture 提交时 revision.origin=turn.origin；FILE 导入固定 'LIVE'。`ConnectorInboxDrainer` 对 HISTORY_BACKFILL 行跳过 conversationCommitHook（历史 prompt 不重放 intent 检测/自动覆盖唤醒）。
- owner 引擎 `SourceConversationHistory`（`source-evidence` 新 leaf，facade 窄委托属性 `conversationHistory`，MAINTENANCE lane）：stream 注册幂等+reader 身份漂移拒绝；`syncHistoryRanges` 每次调用恰好持久化一个已验证 page（cursor 同事务落库，重启续传；跨页重复 native_range_key typed fail，不覆盖已接受事实）；ORIGINAL_* range 经 `requestHistoryImport` 直接授权导入；完整 event report 先有界分页校验，再经同一 ConnectorTurn identity + 同一 inbox accept/claim/drain（origin=HISTORY_BACKFILL，deletionGenerationObserved=0——任何 tombstone 都在 drain 时如实 discard），幂等/replay/顺序闸门/deletion barrier 全复用；COMPRESSED range 只经 CONFIRMED preview 释放（确认前正文读取与 import 均为 0），导入后 fidelity 如实保持 COMPRESSED；UNAVAILABLE 落 SKIPPED_UNAVAILABLE 零读取；reader 报告的 compaction marker 只降级其覆盖的 range。撤权：导入操作确认/请求时创建 operation+agent 双 EXACT 的 NEW_CONVERSATION_CAPTURE grant，分页与逐事件都只 recheck 该 operation 自身授权，撤权即 REVOKED 并释放未导入 range（COMPRESSED 回 AWAITING_CONFIRMATION 闸门后）。
- reader port（`source-conversation-history-contract.ts` 的 `ConversationHistoryReader`）定义在 SourceEvidence 合同层：describeRanges/readRangeEvents 都是显式异步 page，并携带 AbortSignal/deadline/items/bytes budget；唯一 `source-conversation-history-reader.ts` 边界执行 wall-clock 与页 schema 校验。生产 reader 为零（core-stack `readerFor: () => null`，首个真实 reader 随 P2-05A adapter 进场），port 的 consumer 是 preview/import 流程本身；测试用合成 transcript fixture 驱动全链。
- 清理：空目录 `modules/connector-turn/` 删除；invariant 债单两条指向不存在文件的 legacy 条目（`adapters/sqlite/connector-inbox-repository.ts`、`gateway/local-agent-gateway/connector-capture-lifecycle.ts`）从 `BASELINE_LIVE_LEGACY_PATHS` 移除（global 零容忍语义不变，门未放宽）。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包 + e2e/performance tsconfig）。
- Core vitest：600/600（87 文件；这是 P2-01D 原提交时的历史快照。其“重复页 upsert”语义已由 SYSTEM_AUDIT ISSUE-006 修复取代：当前跨页重复 typed fail，cursor 续传不变；当前门禁见本记录末尾 ISSUE-006 回执）。migration 分母测试（global-schema/global-data-lifecycle）ledger 与 schema_version 断言随 0012 真实增长到 12。
- `pnpm check:p1-global-invariants`：PASS（含新增源码行数预算：引擎/合同/SQLite leaf 均 <800 行）。

### 明确未做（留 Part 2 及后续切片）

HTTP/Web/e2e 面（Part 2）；生产 ConversationHistoryReader（Codex thread/read + rollout fallback 属 P2-05A）；history import 失败的 NeedsAttention 投影；PAUSED 状态的 HTTP 触发入口。

## P2-01D Part 2：conversation history HTTP/Web/e2e 面

### 分母与裁决

- HTTP（`conversation-history-routes.ts` + `contracts/conversation-history.ts`，Session Header+CSRF+typed zod，GET 零写）：`GET /conversation-history/streams`（列表，无 stream 即正常空态）、`GET .../streams/:streamId`（stream+ranges 按 range_seq cursor 分页，fidelity/import 状态/计数/missing_reason 全量）、`POST .../streams/:streamId/import-previews`（COMPRESSED 集建 preview，返回全部展示字段+rangeSetDigest）、`POST .../import-previews/:requestId/confirm`（确认绑 operation；DRIFTED→409、EXPIRED→410、CONSUMED→409、未知→404）、`POST .../streams/:streamId/imports`（ORIGINAL_* 导入命令，已 settled 409）、`GET .../import-operations/:operationId`（状态/计数 receipt）。发现/同步不经 HTTP；wire contract 经 `@sapilume/core/control-center/conversation-history-contract` 导出并登记 vitest source alias。source detail 响应增 `conversation`（AGENT_CONVERSATION 的 agent/installation/nativeSession 身份，其余 kind 为 null）。
- owner 补差：`historyRangesPage`/`countHistoryRanges`（真 SQL 分页）、`failedHistoryImportOperations` + ports `onTerminalFailure`；core-stack 失败投影（BACKGROUND_WORK_FAILED/source-conversation-history，boot/rebind synchronize 归零）。
- 组合注入缝：`StartCoreOptions.conversationHistoryReaders`/`CoreStackDeps` 同名单（默认零 reader，readerFor 按 readerId@version 解析）；`RunningCore.stack` 暴露组合自身 owner 图供在进程内 harness（routes 测试、e2e worker）调 owner API——非第二 owner 路径。
- Web（Sources 页 SourceInspector）：`ConversationHistorySection`（conversation Source detail 内）：stream 列表（surface/session/发现状态）、逐 range fidelity 双语四值（原始完整/原始部分/压缩/不可用）、import 状态与 imported/planned 计数、gap（missing_reason）与预计损失；PENDING ORIGINAL 范围「导入该范围」按钮；COMPRESSED AWAITING 范围「查看压缩导入」→ Dialog 展示 Agent/session/range/缺失原因/压缩来源/预计损失/拟导入数量 + 「确认前 Core 不读取不展示正文、导入后如实标记压缩」诚实文案 → 确认后 observeDurableOperation 轮询 operation 至终态并重读 range 真相；DRIFTED/EXPIRED 关框重读。i18n 拆 `i18n/conversation-history.ts`（messages.ts 行数预算），parity 由既有 STRINGS 单测覆盖；纯函数叶 `conversation-history-model.ts` + 4 条组件模型测试；键盘/屏幕阅读器沿用 Dialog 焦点循环与 role=status/alert；范围列表首屏 100+cursor 分页（Load more）。
- e2e（`tests/e2e/f2-conversation-history.spec.ts`，真实 Chromium）：command-worker 新增 `seed-history` IPC——合成 reader 经 `SAPILUME_E2E_HISTORY_FIXTURE` fixture JSON 注入组合，种子经 `core.stack` 调 owner API（registerAgent/registerHistoryStream/syncHistoryRanges + live turn 走同一 accept/drain 捕获路径）；浏览器全链：Sources 行 → Inspector fidelity 区块三范围四状态 →「Import this range」完成 2/2 →「Review compressed import」Dialog 展示字段与诚实文案 →「Confirm compressed import」→ Imported 且 fidelity 如实 COMPRESSED 1/1 → UNAVAILABLE 范围零按钮。
- invariant 门演进（不放宽）：v12 块（migration/origin 穿线/reader port/owner 引擎/测试证明/Part 2 HTTP 面含新路由 GET 零写结构检查/route proof/Web 面/e2e proof）。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包 + e2e/performance tsconfig）。
- Core vitest：604/604（88 文件；新增 `conversation-history-routes.test.ts` 4 条真 HTTP：401/404/分页 cursor/byte-identical GET 重读、ORIGINAL 导入+receipt+409 重复、preview→confirm 全链+CONSUMED、DRIFTED 409/EXPIRED 410）。
- Control Center vitest：91/91（新增 conversation-history-model 4 条）。
- `pnpm check:p1-global-invariants`：PASS（含 v12 门块）。
- e2e 单跑：`f2-conversation-history.spec.ts` 1/1 通过（3.0s）。全量 e2e 与性能聚合由主 agent 统一跑。

### 明确未做（留后续切片）

生产 ConversationHistoryReader（P2-05A）；多 surface 同 session 的 Inspector 分面展示策略（当前同 identity 全部列出）；范围列表 VirtualWindow 化（当前 100/页+Load more，范围量小）。

### 审核修复（独立审核 agent-20：2 major + 6 minor，成批同根因修复）

- Major-1（误撤权）：InputCut 由 useKind 级全局 generation 改为 operation 自身 EXACT grant 身份——`se_history_import_operations.authorization_generation` 列改为 `authorization_permission_id`（0012 未提交直接改）；`grantHistoryImportUse` 返回 `{permissionId, generation}`；`ConversationHistoryEligibilityPort.check` 改为按 `{userId, permissionId}` 回答 `{granted, generation}`（DataLifecycle 新增窄读 `dataUseGrant`）；逐事件 recheck 只看该 operation 自己的 grant 是否仍 granted，不再与全局 generation 比较；turn 的 permission_generation_observed 取 recheck 返回的 grant generation。测试：两个 import op 交错（第一个未终态时建第二个，use-kind generation 已移动）均 COMPLETED；真实 revoke 在途 grant 仍 REVOKED（既有测试保留）。
- Major-2（replay 短路绕过冲突校验）：`importEvent` 对任何已存在 turn 先比对 `payloadSha256` 与事件 digest，不一致抛 `SourceEvidenceEventConflict`（content-free code，经 failClaim 终态 FAILED）。测试：同 identity 异 payload → 恰好 3 次执行（readCalls=3）后 FAILED、attemptCount=3、revision 零新增、turn 绑定不变、不计 imported。
- Minor-1（attempt off-by-one）：`beginHistoryImportExecution` 删去 +1，`failHistoryImportClaim` SQL 内 `attempt_count = attempt_count + 1`（对齐 directory scan）；attempt_count=3 断言并入 Major-2 测试。
- Minor-2（终态多语句未包事务）：`finishOperation`（REVOKED 释放 ranges + 终态写）与 `failClaim`（fail 写 + 终态释放）均包 `repository.transact`；FAILED 后 range 已释放并可重新请求的断言并入 Major-2 测试。
- Minor-3（PAUSED 死状态）：0012 CHECK、合同类型、wire schema、model label、i18n 键全部删除 PAUSED；`ConversationHistoryStreamNotActive` 死分支与错误类一并移除。
- Minor-4（孤岛/死字符串）：删 `findHistoryRange`（零调用）、`maintainHistoryImportPreviews`（测试改走 participant 真实维护路径 `claimDue` 的过期清扫）、`shouldCloseHistoryPreviewDialog`（原生 dialog 已覆盖 Escape）；删 i18n 死键 historyNone/historyReload；`historyPreviewExpired`/`historyPreviewDrifted` 接线 `commandErrorText`（HISTORY_IMPORT_PREVIEW_INVALID + details.reason EXPIRED/DRIFTED 映射双语专用文案）。
- Minor-5（RunningCore.stack stale）：改为 getter 实时返回 `live.stack`（restore 换栈后不 stale）。
- Minor-6：range 列表 `data-testid` 改 `history-range-${nativeRangeKey}` 唯一化（e2e 同步）；`watchOperation` 的 AbortController 登记 ref、组件卸载 abort（新 watch 先 abort 旧）；reader 虚报 plannedEventCount 与实际导入不一致时 receipt 记 content-free `HISTORY_IMPORT_COUNT_DRIFT`（选更轻的 operation receipt 注明而非 NeedsAttention）；>4KB cursor 在 `syncHistoryRanges` 写前预检抛 `ConversationHistoryReaderReportInvalid` 领域错误（零写入），不再是 SQLite CHECK 异常。
- invariant 门演进：v12 块钉入新语义（authorization_permission_id、`operation.authorizationPermissionId` recheck、payload 冲突比较、fail SQL attempt +1、COUNT_DRIFT、cursor 领域错误、交错/冲突/漂移/预检测试证明）。

### 门禁（修复后实测）

- `pnpm build` / `pnpm typecheck`：PASS。Core vitest：608/608（新增 4 条审核修复回归：交错双 op、payload 冲突终态、计数漂移 receipt、cursor 预检）。Control Center vitest：91/91。`pnpm check:p1-global-invariants`：PASS。e2e `f2-conversation-history` 单跑 1/1。

### 性能门测量方法学修复（P1R-07 projection claim 用例）

证据链（调查阶段实测，照抄）：该用例在含完整 0012 的工作树持续超预算（p95 5.19/5.34/6.81/6.17–6.30/7.46–7.78 > 预算 5ms），但 P1 基线 865eaf9 同机实测 3.59/3.71ms；逐语句探针（串行 claimDue p50 0.09ms、晚期 CTE 0.17ms、prepare 0.064ms）两种 schema 完全一致；逐 migration 对照：无 0012 → 3.76/4.16，完整 0012 → 7.46/7.78，仅两个 ALTER → 5.94，仅四张表 → 6.01，空 0012（只剩 schema_version UPDATE）→ 6.29/6.03——目录里多一个文件即触发，与内容无关。根因：旧形态 p95 采样分母仅 ~30 个 claim（4 路 setImmediate 并发），尾部由 GC/事件循环调度主导，对进程堆布局极敏感。

修复形态（分母与正确性断言不动：250k corpus、[2500×4] 并发计数、processing=10_000、plan 有界 + DROP INDEX savepoint、throughput/RSS/lag 预算全保留）：并发正确性段之后新增串行采样段——固定 64 receipts/space/claim 的有界批次、单循环逐 claim 计时、400 样本（SERIAL_CLAIM_SAMPLE_TARGET=400），p95/p99/max 预算数字不变（5/10/25ms）。事件循环 lag 探针收敛到并发段（同步串行循环会饿死探针）。诚实记录：调查中发现全量生产批次（960 行 hive/garden claim）串行 p50 3.38/p95 8.66ms——旧 5ms 预算对全量批次从未真实成立（30 样本抽签躲尾），生产全批路径的回归保护继续由 plan 有界断言 + DROP INDEX mutation 承担，不在此处放宽预算去追它。新形态实测（修复后 5 连跑）：p95 0.67/0.72/0.73/0.74/0.68ms、p99 4.52/4.62/4.38/4.44/4.09、max 4.89/5.00/5.30/5.03/4.73，p95 跨 run 方差 ±0.08ms；另有干净复跑 5 连（mutation 实验后）p95 0.66–0.74。mutation 复核：DROP INDEX 持久化（去 savepoint 回滚）→ 用例红（no such index）；删并发计数断言 → 门红（P1R-07 runner denominator changed）。门同步锁定：SERIAL_CLAIM_SAMPLE_TARGET=400、SERIAL_CLAIM_BATCH_PER_SPACE=64、serialSamples 长度断言、serialClaimedReceipts 下限（25_000）、并发计数断言原文；门测试新增两个 mutation（样本分母缩水、删并发计数断言均转红）。

## P2-01E Part 1：human-readable export 的 schema/owner/组装发布引擎

### 分母与裁决

- migration `0013_human_readable_export_contract.sql`（schema 12→13，forward-only）：`dl_export_previews`（preview_id PK、UNIQUE(user_id,request_id) 幂等、include_evidence 0/1、cut_digest 64-hex——长度前缀 sha256，事实=Source owner watermark（`app_projection_watermarks.latest_written_owner_watermark@SOURCES`，与 owner 写同事务单调）+ Cognition watermark/headDigest/headCount + 全局 deletion generation + include_evidence、cognition_count/evidence_span_count/estimated_bytes、ACTIVE/CONFIRMED/EXPIRED+TTL、CONFIRMED⇔(confirmed_at_ms,export_operation_id) 双 CHECK、maintenance 索引）。export operation 进程内运行（单飞+tracker+AbortSignal cancel），不建持久 operation 表；ActivityLog 记 EXPORT_CREATED/EXPORT_FAILED/EXPORT_CANCELLED（content-free）。
- owner 归属：`dl_export_previews` 的创建/确认/过期归 DataLifecycle（`createExportPreview` 幂等回放、`confirmExportPreview` 状态 CAS 绑 operationId、`maintainExportPreviews` 挂 `claimDue`）；SQLite 叶拆 `data-lifecycle-export-repository.ts`（800 行预算）。preview 创建在一个事务内有界枚举冻结 cut（50k cognition 安全帽 `ExportPreviewTooLarge`）。
- 窄读 port：Cognition `enumerateExportableRevisions`（current head+双 ACTIVE，keyset 分页 ≤500/页，revision 全字段+provenance refs；SQL 叶 `cognition-export-repository.ts`）；SourceEvidence `exportEvidenceSpans`（按 (span,revision) 精确 ref ≤200/批，view() 现切+hash 复核+native locator，屏障/不可读省略并计数）、`measureExportEvidenceSpans`（preview 期免 payload 计数/字节下限）、`sourceMutationWatermark`。删除语义：preview 前已完成的删除=稳态省略（导出照常、evidence 不进导出）；preview 后的删除由 cut digest 在 confirm（DRIFTED）与发布前（STALE）两道栅栏检测。
- 组装/发布引擎（composition：`export-composer.ts`+`export-render.ts`+`export-contract.ts`，均 <800 行）：staging（dataDir 下 `.sapilume-export-<uuid>/`）写 `cognitions/<cognitionId>.md`（frontmatter 式字段区全 JSON 编码防注入+statement 正文）+可选 `evidence/<sourceId>.md`（span 标注+自适应长度 fence 防 ``` 闭合）+`manifest.json`（canonical JCS：product/format version、installationId、cutDigest、计数、逐文件 sha256/bytes）→ independent reopen（manifest canonical 比对、事实对账、磁盘文件集全量递归对账、逐文件 hash、禁字段扫描 PEM/AKIA/sk-/xox 形态）→ 发布前 cut 复核 → 原子发布（目标必须不存在；renameSync；目录 dev+ino 身份复检；双 fsync）→ 清 staging。typed 失败代：ExportCancelled/ExportDiskSpaceInsufficient（statfs 双预检）/ExportDestinationInvalid（存在即拒）/ExportIntegrityViolation（篡改/禁形态）/ExportCutStale（漂移）/ExportPreviewInvalid(NOT_FOUND/EXPIRED/CONSUMED/DRIFTED/REQUEST_CONFLICT)/ExportOperationInProgress，全部目标零变化。启动 sweep 接 root.ts 既有钩子（`sweepExportStagingDirectories`）。
- 测试（`export-composer.test.ts` 16 条，真 SQLite+真临时目录+真实 cognition/source fixture）：preview 幂等/REQUEST_CONFLICT、DRIFTED/EXPIRED/CONSUMED、cognition-only 逐文件 hash+manifest 逐字段+canonical 字节等值、include_evidence 含 quote+locator+自适应 fence、禁字段拒发布、reopen 篡改拒绝（vi.mock node:fs 故障注入）、中途 cancel（staging 清理+目标零变化）、路径碰撞、磁盘预检、单飞、稳态/进行中删除两态、运行中计数漂移 STALE、启动 sweep 选择性清扫。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS。Core vitest：624/624（89 文件；较 P2-01D 净增 16）。`pnpm check:p1-global-invariants`：PASS（global 零容忍：无 >800 行新文件、无 SCC、无 Project 记号）。

### 明确未做（留 Part 2）

HTTP/Web/e2e 面。

## P2-01E Part 2：human-readable export HTTP/Web/e2e 面

### 分母与裁决

- 协调器补差（HTTP 化前提）：`start()`（confirm CAS 与目标/磁盘预检同步完成——typed 预览/碰撞/磁盘错误同步返回，随后台执行；completion 自带 swallow 副本，fire-and-forget 的拒绝永不击落 Core）、`cancel()`（AbortController）、`status()` 进程内 tracker 保持终态（COMPLETED 含 path/计数/字节、FAILED 含 typed code、CANCELLED）直到下一次运行；`run()` 语义不变（=start+await）。组装/校验循环按页/批 `scheduler.wait(0)` 有界让出，250ms 轮询与 cancel 路由在大导出期间保持可响应。HTTP 面修复的真实缺陷：此前 start 的 completion 无人 await 时 unhandledRejection 可崩溃进程（e2e cancel 用例暴露）。
- HTTP（`export-routes.ts`+`contracts/exports.ts`，Session Header+CSRF+typed zod，GET 零写）：`POST /api/v1/exports/preview`（requestId+includeEvidence，幂等回放，返回 previewId/计数/估计字节/cutDigest/TTL）、`POST /api/v1/exports`（previewRequestId+可选 destinationPath；同步 confirm+启动；NOT_FOUND 404/DRIFTED 409/EXPIRED 410/CONSUMED 409/REQUEST_CONFLICT 409/IN_PROGRESS 409/DESTINATION_INVALID 400/TOO_LARGE 413/DISK_SPACE 413）、`GET /api/v1/exports/current`（tracker 状态/进度/结果，零写）、`POST /api/v1/exports/current/cancel`（无在途 409 EXPORT_NOT_RUNNING）。wire contract 经 `@sapilume/core/control-center/exports-contract` 导出并登记 vitest source alias；stack-binding/server 接线随 restore 换栈重绑。
- Web（Data & Privacy 页 `ExportPanel`，`features/human-export/`）：内容选择 radio（仅认知 / 认知+证据正文，含敏感正文双语提示）→ 目标路径输入（留空=数据目录 exports/）→ 预览（认知/证据分母+估计字节）→ 确认导出（role=status 进度+250ms 轮询+取消按钮）→ 结果（publishedPath+计数清单）/取消/失败三终态展示，typed 错误码双语文案（`i18n/exports.ts`，messages.ts 行数预算内登记 spread），fieldset/legend+label 关联+role=alert/status 键盘与屏幕阅读器可达。
- e2e（`tests/e2e/f2-exports.spec.ts`，真实 Chromium）：command-worker 新增 `seed-export` IPC（经 `core.stack` owner 缝：FILE 两阶段导入 + Cognition 仓库 canonical commit，非直写业务 SQL 内容）；三条：preview→confirm→导出完成→publishedPath 可见+harness 侧断言 manifest/cognition/evidence 文件真实存在且证据正文落盘（目标在 e2e 数据目录外）；已有目标路径报「never overwrite」且原内容不动；3000 条认知的在途导出取消→「nothing was published」+目标不存在。
- invariant 门演进（不放宽）：v13 块（migration/owner 引擎含 composer 与启动 sweep 接线/owner 级测试证明/Part 2 HTTP 面含新路由 GET 零写结构检查/route proof/Web 面/e2e proof），`analyzeRepository` 实测全 true。

### 门禁（本轮实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包）。
- Core vitest：628/628（新增 `export-routes.test.ts` 4 条真 HTTP：401/CSRF 403/preview 幂等/start→COMPLETED+落盘逐文件断言/CONSUMED、includeEvidence 落盘、DRIFTED 409/EXPIRED 410/未知 404/碰撞 400/空 cancel 409、3000 条在途 cancel→CANCELLED 零发布）。
- Control Center vitest：91/91（i18n parity 单测覆盖新键）。
- `pnpm check:p1-global-invariants`：PASS（含 v13 门块；新包导出登记 source alias）。
- e2e 单跑：`f2-exports.spec.ts` 3/3 通过（约 11s）。全量 e2e 与性能聚合由主 agent 统一跑。

### 明确未做（留后续切片）

导出内容的 Installer/更新通道集成（导出目录不参与备份/恢复对账）；evidence 文件按 source 分文件的 Inspector 跳转链接（当前纯文本路径展示）。

### 审核修复（独立审核 agent-23：4 major + 9 minor + 布局回归，成批修复）

- Major-1（预检烧 preview）：`start()` 把目标纪律与 statfs 双预检移到 confirm CAS 之前；预检失败 preview 保持 ACTIVE（路由/单元测试断言）。
- Major-2（失败无恢复路径）：ExportPanel 命令失败分支加「Export again」重置入口（轮换 requestId 回到待预览态）。
- Major-3（cancel 语义）：VERIFY 循环逐文件与发布前栅栏加 isAborted 检查；cancel() 在 PUBLISH 阶段返回 false（合同注释声明：ENUMERATE/WRITE/VERIFY 与发布前可中断，进入 PUBLISH 即提交并如实报 COMPLETED，返回值永远为真值语义）。测试：cancel 落在 reopen 中段 → CANCELLED + 目标零变化。
- Major-4（跨卷 EXDEV）：`createExportDestination` 比较目标父目录与 dataDir 的 st.dev，跨卷即 typed `ExportDestinationInvalid`（i18n 文案沿用 DESTINATION_INVALID 键）。
- Minor-5（rename 后复检失败留矛盾目录）：publish 的 rename 后检查失败时回滚 rename 回 staging（由运行清理移除），回滚失败抛 AggregateError 明示；测试：publish fsync 故障注入 → FAILED + 目标不存在 + staging 清空。
- Minor-6（CONFIRMED 行不清理）：`maintainExportPreviews` 过期删除扩到 CONFIRMED（confirmed_at_ms 过 retention 即删，与既有 preview retention 同机制）；测试：CONFIRMED 行老化后经 claimDue 删除。
- Minor-7（禁字段扫描定位）：export-contract 注释声明其为 best-effort backstop 而非机密边界；export-render 新增 sanitizeText（C0 除 \t\n\r、DEL、C1 含 ESC → U+FFFD），statement/quote 渲染前清洗；测试：ESC/BEL 不进入发布文件。
- Minor-8（中段 ENOSPC）：`writeStagingBytes` 把写中 ENOSPC 映射为 typed `ExportDiskSpaceInsufficient`；测试：staging 写故障注入 → typed + staging 清理。
- Minor-9（reopen 漏空目录）：reopen 对账增加目录集精确比对（恰为 cognitions/ + 有证据文件时的 evidence/，多余或缺失即拒）；测试：staging 混入空目录 → EXPORT_INTEGRITY_VIOLATION。
- Minor-10（重启后永久轮询）：Panel 轮询中后端回 IDLE（Core 重启遗忘在途导出）即视为中断终态，报 EXPORT_INTERRUPTED 双语文案并给重试入口。
- Minor-11（preview refs 无界）：合同注释声明 50k cognition 帽对 refs 数组的联界。
- Minor-12（measure/export 资格判定耦合）：`measureExportEvidenceSpans` 注释声明与 `exportEvidenceSpans` 资格判定必须同构的耦合点。
- Minor-13（existsSync→renameSync TOCTOU）：publish 注释记录——间隙中创建的目标使 renameSync 自身失败，同属 typed 碰撞拒绝。
- 布局回归（参考门禁三用例 undersized-control）：ExportPanel 内容选择 radio 的包裹 label 按 FileImportPanel 约定补 `min-height: 42px` + 18px radio（export.module.css），未动 layout-audit 阈值。
- 结构：composer 拆出 `export-target.ts`（目标/staging 文件系统纪律），composer 698 行，预算内。

### 门禁（修复后实测）

- `pnpm build` / `pnpm typecheck`：PASS。
- Core vitest：634/634（90 文件；新增 6 条审核回归：ENOSPC typed、空目录 reopen 拒、VERIFY 中段 cancel、publish 回滚、控制字符清洗、CONFIRMED retention；另两条预检测试加 preview 未烧断言）。Codex Connector vitest：73/73。Control Center vitest：91/91。
- `pnpm check:p1-global-invariants`：PASS（v13 门块维持全 true）。
- e2e 单跑：`f2-exports.spec.ts` 3/3（约 11s）；布局三用例（当前 `control-center-operations.spec.ts` 的 desktop layout matrix / 125% text+150% viewport reload / Chrome real 150% zoom）3/3（约 40s）。

## P2-01F 里程碑审核修复批次（agent-24 整洁度盘点：1 major + 8 minor + 1 info）

- 1（fs 纪律重复）：沉淀 `composition/fs-target-discipline.ts`（DirectoryIdentity/directoryIdentity/sameDirectory/inside/fsyncDirectory/ensureFreeSpace/createManagedDestination，typed 错误经注入工厂映射）与 `composition/canonical-json.ts`（JCS canonicalJson 单一来源）；`backup-restore.ts`/`backup-archive.ts` 删除本地重复实现改薄壳引用，`export-target.ts` 只留 export 专有面（fsyncFile/writeStagingBytes ENOSPC 映射/staging sweep/同卷目的地薄壳），`process-directory-lock.ts` 的第三个 sameDirectory 收敛（Stats 与 DirectoryIdentity 按 {dev,ino} 结构兼容）。行为不变，由既有备份/导出/锁测试全绿证明。
- 2（上限常量双胞胎）：`EXPORT_ENUMERATION_MAX_PAGE` 归 cognition-persistence-contract（owner 定义，sqlite 叶引用）；`EXPORT_EVIDENCE_BATCH`=`EXPORT_SPAN_READ_MAX_REFS`、`EXPORT_ENUMERATION_PAGE`=`EXPORT_ENUMERATION_MAX_PAGE` 在 export-contract 以别名+联界注释单一来源。
- 3（measure/export 资格分叉真 bug）：SourceEvidence 抽 `exportSpanEligible` 共享谓词（ACTIVE lifecycle + content 存在 + 无删除屏障），measure 与 export 两读同判；回归测试：content 缺失 span 两读一致排除且 preview 不再误报 STALE。
- 4（死方法）：删 composer `preview(previewId)`。5（死字段）：totalFiles 从 export-contract 类型/wire schema/composer 赋值全链删除（directory vertical 的同名业务字段不受影响）。
- 6（死 fallback+悬空注释）：CoreStackDeps.installationId 收紧为 string（唯一调用点恒传字符串），删 `?? 'staging-reconciliation'` 与 `?? objectKey`；三处"staging reconciliation 建栈"悬空注释改为事实陈述。7（JSDoc 粘连）随 finding 3 重写修复。
- 8（0008/0009 门块缺失）：invariant 阶梯补 scopeV2Contract（0008 tagged scope_json 重建/null-wildcard 回填/七维 tagged 合同/覆盖语义测试证明）与 representationContract（0009 表/parser registry/同事务 representation 写/回填与拒收测试证明）两块，analyzeRepository 实测全 true，只演进不放宽。
- 9（cognition 种子四份复制）：沉淀 `test-support/cognition-fixture.ts`（canonical commit seam），export-composer.test 与 export-routes.test 三处复制全部收敛；e2e command-worker 因 test-support 被 tsconfig 排除在 dist 之外而保留 mjs 自有副本，注释指向共享来源并要求同步。
- 10（文档行数漂移）：record 中 composer 行数改为实测值。

### 门禁（修复后实测）

- `pnpm build` / `pnpm typecheck`：PASS。
- Core vitest：635/635（90 文件；新增 finding-3 回归 1 条，路由/备份/锁既有测试全绿证明行为不变）。Codex Connector：73/73。Control Center：91/91。
- `pnpm check:p1-global-invariants`：PASS（新增 0008/0009 门块实测全 true）。
- e2e 单跑：`f2-exports.spec.ts` 3/3（fixture 收敛后复验）。

## P2-02A：role-aware remote model profile 原位迁移

### 分母与裁决

- migration `0014_role_aware_model_profile_contract.sql`（schema 13→14，forward-only，0001—0013 逐字不动）：`uc_cognition_model_profiles` 原位重建——新增 `model_role`（LLM/EMBEDDING/RERANKER CHECK）、`destination_json`（冻结 destination policy：scheme/host/port/basePath/TLS/proxy/redirect/transport）、LLM 首个真实 consumer 实际使用的非空 `timeout_ms` 与 `capability_fingerprint`；旧全局 `cognition.model.timeout_ms` 的有效值迁入每个可迁移 LLM profile 后删除活动配置值，历史 revision 仍可审计。没有可执行语义的 batch/rate/cost 不进入活动 schema；随各自首个 consumer 的 usage/pricing receipt 合同另行原位增加。删除 `processing_location` 列；REMOTE 既有行以 SQL 字符串解析原位迁移为 LLM+destination，LOCAL 行删除（LOCAL 语义归零）；单 active 唯一索引改 per-role。LOCAL-scoped grant 行删除。`cg_operations` 的终态 LOCAL permission snapshot 原文保留；非终态 LOCAL operation/command 原子终态化为 `MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION`，不把旧授权事实改写为 REMOTE。`cg_model_calls.model_role` 保持 'INTERPRETATION'——该列是 Cognition 管线调用用途轴（非 SapilumeModelRole，profile 关联走 model_profile_fingerprint）；重建会把 cg_interpretations/cg_proposals FK 链拖进多表重写且零行为收益，裁决记录在此。
- 合同（user-control-contract.ts）：`ModelRoleSchema` 三 role 类型代数；`ModelDestinationPolicySchema`（https/required/none/deny/https-fetch/1 全 literal）；`freezeModelDestination`（HTTPS-only、无 query/fragment/userinfo，loopback http 一律 null，无 LOCAL 分类）；`modelDestinationMatches` 发送前漂移检查；`canonicalModelDestinationJson` 固定键序。DataLifecycle `ProcessingLocationSchema` 收敛为 REMOTE-only。
- owner：UserControl `saveCognitionModelProfileCandidate` 收 role、保存时冻结 destination、编辑任意 live profile 回 candidate+bump generation（同前）；`markCognitionModelProfileVerified` 写 capability fingerprint（destination+model+budgets 的 sha256，generation CAS 不变）；activate 保持 per-role 恰好一个 active。SQLite 叶 destination_json/role codec、per-role retire。
- adapter（openai-compatible-adapter.ts）：构造与每次发送前双重 `modelDestinationMatches` 校验，漂移即 typed `MODEL_DESTINATION_DRIFT`（发送正文前拒绝）；redirect 仍 manual 拒绝；新增 `ModelTransport` 注入缝（生产默认 global fetch；测试注入）。新 operation 的 `CognitionPermissionSnapshot` 为 REMOTE，并冻结 exact profile generation、destination fingerprint 与 capability fingerprint；旧 LOCAL snapshot 只作为不可续跑的历史事实读取。
- 服务（model-profiles.ts）：LlmModelProfileView 删除，`ModelProfileView`（role/destination/capabilityFingerprint/per-role 字段）替代；方法 role 化（currentModelProfile/saveModelProfile/smokeModelProfile/activateModelProfile）；EMBEDDING/RERANKER 无 consumer 无 adapter——save/smoke/activate 抛 typed `MODEL_ROLE_UNSUPPORTED`，卡片真实未配置；localProcessingGranted 删除，remoteProcessingGranted 仅 active 可查；grant scope 不加 role/destination 维度（留 02B）。
- 测试缝（裁决 1）：adapter/服务单测与集成走 transport 注入；共享 `test-support/loopback-https.ts`（node:https 真 TLS + 透明解压 + 流式 body + abort 毁 socket）+ check-in 十年期测试专用自签证书 fixture（test-fixtures/loopback-https，README 声明测试专用）；e2e 经组合根 `StartCoreOptions.modelTransport` 注入（command-worker 自带 mjs 副本并注释互指）。生产路径零 http 口子。

### Part 2（HTTP/Web/e2e 同切片）

- HTTP：`GET /api/v1/model-profiles`（三 role 总览，未配置如实 null，GET 零写）+ LLM 既有 PUT/smoke/activate 路由接 role 化服务；wire contract 重命名 ModelProfileView*（含 destination/role/capabilityFingerprint），删 localProcessingGranted/processingLocation。
- Web：Settings 三 ModelRole 卡共享 surface——LLM 完整工作（facts 行显示冻结 destination host:port、grant 引导 REMOTE-only），EMBEDDING/RERANKER 渲染真实未配置卡（ModelRoleUnavailableCard）；删 settingsModelLocal* i18n 键，新增 settingsModelRoleUnavailable；endpoint 占位改 https 示例。
- e2e：f1-model-profile 合同服务器改 loopback HTTPS（E2E_TLS_IDENTITY），新增"非 HTTPS 端点在任何线路调用前拒绝"（MODEL_PROFILE_ENDPOINT_INVALID 可见 + 服务器零请求）；f1-data-use 的 LOCAL 断言改 Destination 断言；f1-cognition-loop 的 local grant testid 改 remote。

### 门禁（本切片实测）

- `pnpm build` / `pnpm typecheck`：PASS（四包 + e2e/performance tsconfig）。
- Core vitest：637/637（90 文件，零 unhandled error；新增 model-profiles role-gate、adapter destination-drift/loopback-http fail-closed、global-schema 0014 REMOTE 迁移/LOCAL 归零证据）。Codex Connector：73/73。Control Center：91/91（vertical-clients profile fixture 改 role-aware）。
- `pnpm check:p1-global-invariants`：PASS（新增 0014 `modelRoleContract` 门块：migration/合同/owner 引擎/测试证明/Part 2 HTTP 面含 GET 零写/Web 面/e2e 证明，analyzeRepository 实测全 true）。
- e2e 单跑：f1-model-profile / f1-data-use / f1-cognition-loop 三 spec 14/14（含新增 destination 拒绝链路用例，合同服务器全程 loopback HTTPS）。

### 明确未做（留后续切片）

EMBEDDING/RERANKER 的保存/合成 smoke/激活（随首个真实 consumer，02B/02C/04B）；grant scope 的 role/destination 维度（02B）；真实内容 egress 的 real-data gate（02B，真实远程内容仍独立授权）。已知边界（i3）：pre-0014 备份还原到的库若含 LOCAL/不可迁移 profile 行，还原不重新跑 0014 的分类语义（迁移只在 migration 边界执行一次）——还原面走 reconcile 的 candidate 降级与 credential 清理，不重建 destination 解析。

### 审核修复（独立审核 agent-26：2 major + 5 minor + 3 info，成批修复）

- M1（迁移解析不等价）：0014 当时先把普通 ASCII 域名与 bracketed IPv6 分支补齐，并删除 IDN/unicode、空/非数字端口、空 host 与畸形 authority；新表 destination_json 加兜底 CHECK。该字符串 parser 的剩余等价性问题随后由 SYSTEM_AUDIT ISSUE-010 的 runtime differential 裁决推翻并进一步收紧，当前事实见下方 ISSUE-010 回执，不能再以本段作为当前 IPv6 migration 能力声明。
- M2（删除行孤儿 secret）：0014 为所有被删行（LOCAL + 不可迁移）的非 NULL credential_ref enqueue `uc_credential_cleanup_operations`（cleanup_id `migration-0014:<profile_id>`，PENDING，立即可 claim），测试逐行断言队列内容。
- m1：core-stack modelResolver 与 distillation activeModelBudgets 的 active 查找都钉 `role === 'LLM'`。
- m2：编辑回置 `capability_fingerprint = NULL`（updateCandidateProfile），还原 default-deny 降级同步清指纹（backup-restore-support）；回归断言：编辑后 fingerprint 为 null（model-profiles.test.ts）、archive active profile 还原后为无凭据 candidate 且指纹清零（backup-restore.test.ts default-deny 用例）。
- m3（孤岛接线）：Settings 三 role 卡改由 `GET /api/v1/model-profiles` 真实 overview 驱动——新 `ModelRolesPanel` 一次读取，`ModelProfileCard` 收 initialProfile，`ModelRoleUnavailableCard` 渲染真实存储状态（本 build 恒未配置），GET 零写不变。
- m5：command-worker 的 e2eModelTransport 补 content-encoding 透明解压与 cancel 后 closed guard，与 test-support/loopback-https.ts 对齐（注释互指）。
- i1 原裁决（用 `json_replace` 把 LOCAL snapshot 改写为 REMOTE）已由 SYSTEM_AUDIT ISSUE-001 推翻并删除；历史事实不能靠换标签迁移。i2 不动。i3：见上"已知边界"。
- 副产物：test transport 的 cancel 后 close 竞态（"Controller is already closed" unhandled error）在共享 shim 与 e2e 副本同步修复。

### 门禁（修复后实测）

- `pnpm build` / `pnpm typecheck`：PASS。Core vitest：637/637（90 文件，零 unhandled error；新增 0014 对抗样本与 m2 两条回归断言）。Codex Connector：73/73。Control Center：91/91。`pnpm check:p1-global-invariants`：PASS（0014 门块随 m3 接线同步演进，实测全 true）。e2e 单跑：f1-model-profile / f1-data-use / f1-cognition-loop 三 spec 14/14（约 1.7m）。

### SYSTEM_AUDIT 2026-08-14 修复进度

#### ISSUE-001（P0）：exact model snapshot owner

- 裁决：对 Cognition model resolver 做有界重构，不给 migration 标签补丁续命。唯一生产 resolver 现在接收 `permissionSnapshot | null`：仅新 operation 可选当前 active LLM；已有 snapshot 只能解析同一 `profileId + generation + destination fingerprint + capability fingerprint` 且仍 active 的 profile，绝不回退到后来激活的 profile。
- egress/commit：新 operation 在 eligibility 后冻结 exact snapshot，并在正文发送前再次 exact resolve；模型返回后、写入 model-call receipt/Cognition 前再次 exact resolve。任何 profile retire、generation、destination、capability 或 credential 漂移均以 `MODEL_PROFILE_SNAPSHOT_STALE` 终态失败，stale 结果不进入 Cognition。
- migration：删除 LOCAL→REMOTE snapshot 改写。终态 LOCAL operation 保持原 `permission_snapshot_json`；非终态 LOCAL operation 与对应 command 原子终态化，明确记录 `MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION`，不继承旧 grant，不重新出站。
- 反证：resolver A→B 切换测试在解析旧 A snapshot 后断言 B adapter 实例化次数仍为 0；generation/destination/capability/credential/LOCAL 任一漂移均拒绝。migration 测试逐字断言终态 LOCAL JSON 不变，并断言非终态 LOCAL 的 operation/claim/command 全部终态化。
- 本问题门禁：`pnpm build` PASS；`pnpm typecheck` PASS；聚焦 3 文件 19/19 PASS；Core 全量曾 639/639 PASS。随后一次误触发的全量复验为 638/639，唯一失败是已在本次总分母中的 ISSUE-009 `codex-plugin-installer` 临时目录清理竞态，与 ISSUE-001 路径无关且没有被隐藏。`check:p1-global-invariants` 的 19 条自测 PASS，但工作树总门仍因 ISSUE-012 的 >800 行分母为红。
- standing：ISSUE-001 产品修复已闭合；P2-02A 和 SYSTEM_AUDIT 总体仍保持未闭合，直到其余问题与全量门归零。

#### ISSUE-003（P1）：model profile CAS 与 credential reservation

- 裁决：generation 必须从浏览器观察值贯穿 HTTP command、application service、UserControl 到 SQLite CAS；删除 UserControl “现场重读最新 generation 再自我 CAS”这一失效路径。创建命令不带 profile/generation，编辑命令必须同时带两者，wire schema 对缺一项 fail closed。
- credential owner：`set` 仍以唯一 version account 先行 reservation；若跨异步边界后 CAS 失败，只删除本请求未成为 current ref 的新 secret。旧 credential cleanup 仅由成功的 profile CAS 事务入队，并且 UI/HTTP 收到 typed `MODEL_PROFILE_GENERATION_CONFLICT`，不恢复旧 ref。
- 反证：deterministic barrier 覆盖 set/set、set/keep、keep/set、clear/set；逐 profile 断言 generation/current ref/secret 一致且无多余 secret、无 pending cleanup 错删。另跑 64 路同 generation `set` 压力：恰好 1 成功、63 typed conflict、credential store 最终仅 1 个 current secret。
- 本问题门禁：`pnpm typecheck` PASS；Core 聚焦 3 文件 17/17 PASS；Control Center 全量 91/91 PASS。全仓既知 ISSUE-009/012 红项仍保持在总分母中。
- standing：ISSUE-003 产品修复已闭合；P2-02A 与 SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-005（P1）：consumer-led model constraints

- 裁决：不为满足字段清单实现没有单位、窗口、usage/price receipt 或真实 runner 行为的 batch/rate/cost 假控制。活动 LLM 已有真实 consumer，因此只保留并打通其能诚实执行的 input/output budget 与 per-profile timeout；Embedding/Reranker 的 batch、provider rate/cost 在各自首个 consumer 定义完整语义时加入，当前不存在可写空状态或永远 NULL 列。
- 唯一 owner：`timeoutMs` 现在是非空 profile 字段，范围 1000—120000；贯穿 migration→domain→PUT/wire→service→UserControl/SQLite CAS→Settings→smoke deadline→Cognition resolution/deadline，并进入 capability fingerprint。改变 timeout 会 bump generation、清 smoke receipt、要求重新 smoke/activate/grant。
- 旧 owner 退出：`cognition.model.timeout_ms` 从 ConfigurationCatalog、Settings presentation、typed configuration class 与生产 composition 删除；0014 把旧有效值复制入可迁移 profile 后删除活动 configuration value，避免全局/profile 双 owner。历史 revision 保留为历史事实。
- 反证：migration 以旧全局 45000 断言两个 profile 均迁为 45000 且旧活动 key 消失；slow TLS contract server 证明 smoke 使用 profile timeout；编辑 timeout 后 generation=2/capability 清空，重新 smoke 的 fingerprint 与旧 fingerprint 不同；resolver 向真实 Cognition owner返回 frozen timeout。
- 本问题门禁：`pnpm build` PASS；`pnpm typecheck` PASS；Core 聚焦 7 文件 54/54 PASS；Control Center 91/91 PASS；Playwright `f1-model-profile` 4/4 PASS。
- standing：ISSUE-005 产品修复已闭合；rate/cost/batch 不是已实现能力，也不再是 schema island；P2-02A 与 SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-007（P1）：model profile editor 原子 hydration 与真实 reload 证明

- 根因修复：删除 profile 状态对象与五个独立表单 state 的双 owner，建立单一 `ModelProfileEditor`，由同一个 server profile 原子生成全部可读非 secret 字段。secret 始终从空值开始且只写；保存、smoke、activate、grant 返回的新 profile 都通过同一 initializer 接管。
- dirty policy：clean editor 收到 prop refresh 时整体验证并 hydrate；dirty editor 保留草稿及其原始 profile generation，后续保存继续走该 generation 的 CAS。这样不会静默覆盖用户编辑，也不会把新 server generation 偷换进旧草稿造成 stale overwrite。
- 反证：editor 单测覆盖 null/candidate/verified/active、clean refresh 与 dirty conflict；组件 SSR 测试逐项证明 persisted endpoint/model/input/output/timeout 进入首屏且 secret 不回显；Playwright 用 8192/1536/45000 非默认值完成 candidate→smoke→activate，reload 后逐字段断言，再只改 timeout 并证明其余字段未被默认值覆盖。
- 本问题门禁：Control Center 98/98 PASS；workspace `pnpm typecheck` PASS；重建生产浏览器产物后 Playwright `f1-model-profile` 4/4 PASS。覆盖率实测 `ModelProfileCard` statements 66.15%、editor 100%；全局 functions 54.45% 仍低于既有 58% 门并保持红色，归已冻结的 ISSUE-009/012，未通过降阈值或排除本组件掩盖。
- standing：ISSUE-007 产品修复已闭合；P2-02A 与 SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-010（P2）：migration destination 的 runtime differential

- 裁决：migration SQL 必须保持不可变、可复现，不能通过调用当前版本应用代码把 migration 语义变成随 build 漂移的第二 owner；同时也不能在 SQL 内继续近似 WHATWG。0014 因而只迁移可以由纯字符串规则直接证明 canonical 的窄语法：小写 `https://`、含字母的 ASCII DNS-like host、可选十进制端口，以及无需 escape、query/fragment、backslash 或 dot-segment normalization 的 path。
- 诚实删除：userinfo/password、query、fragment、空格、percent escape、dot segment、backslash、IDN/unicode、IPv6、数字 IP/WHATWG number 变体、空/非法 port 与 malformed host 均不再猜测；未迁入 row 继续由同一 cleanup owner 为非空 credential ref 写 `uc_credential_cleanup_operations`。
- 反证：v13 corpus 同时放入有效 default/explicit port、uppercase host 以及上述全部 adverse 类。迁移完成后枚举每一条 retained profile，调用唯一 runtime `freezeModelDestination(endpoint_url)`，要求非 null 且 `canonicalModelDestinationJson` 与持久化 `destination_json` 逐字相同；userinfo credential 的 cleanup receipt 另有精确断言。
- 本问题门禁：Core 全量 91 files、639/639 PASS；workspace `pnpm typecheck` PASS；invariant 自测 19/19 PASS。工作树 invariant 总门仍只因已冻结 ISSUE-012 的生产文件 >800 行为红，未放宽 size gate。
- standing：ISSUE-010 产品修复已闭合；migration 后不存在 runtime 永久 drift 的保留 profile。P2-02A 与 SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-014（P2）：ConversationHistory stream state 代数归一

- 根因修复：`source-history-repository` 删除不可达的 `PAUSED` codec 分支与掩盖不一致的类型强转；单一 `streamStateFromRow` exhaustive switch 只返回 domain/schema 同时拥有的 `ACTIVE | COMPLETED`，其他值稳定抛 `SourceEvidenceStateCorrupt`。
- 反证：测试临时关闭 SQLite CHECK 后直接注入 `PAUSED` 损坏 row，再走真实 repository read，必须得到 domain corruption error；若未来有人把 `PAUSED` 偷加回 codec，该测试会立即变绿失败语义反转而被捕获。Control Center durable-operation observation 自己的 `PAUSED` 是页面轮询状态，属于另一套可达代数，不受影响。
- 本问题门禁：ConversationHistory 聚焦 16/16 PASS；Core strict typecheck PASS。
- standing：ISSUE-014 产品修复已闭合；history stream 不再含预留状态或 cast 掩盖。SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-006（P1）：ConversationHistoryReader 有界异步协议

- 根因修复：`ConversationHistoryReader` 的两个调用统一改成显式异步 page；每次调用都携带 `AbortSignal`、绝对 deadline、item 上限与 byte 上限。`source-conversation-history-reader.ts` 是唯一调用/页校验边界，负责 wall-clock 中止、schema、UTF-8 bytes、cursor progress 与页内重复检查；owner 只负责编排跨页/跨 range 不变量。
- 报告纪律：range key/detail/fidelity 组合/planned count、event identity/event algebra/payload、cursor 和完整 page 都在持久化前验证，错误稳定归一为 `ConversationHistoryReaderReportInvalid`。跨页重复 range 不再走旧 `refreshHistoryRangeReport` 更新分支；该 repository 路径与 contract 同切片删除。重启只从同事务持久化的 opaque cursor 继续，不靠重复页覆盖既有事实。
- 资源与写入边界：单次 reader wall-clock 5 秒，range page ≤500/1 MiB，event page ≤100/1 MiB；一次 operation 计划事件总量 ≤50,000、缓冲报告 ≤64 MiB。事件报告先全部分页校验，再进入唯一 ConnectorTurn/SourceEvidence 写路径；无限或后页损坏不会留下半段 SourceEvidence。撤权在分页与逐事件阶段都按 operation 自身 EXACT grant 重检。
- 反证：覆盖 hung-before-first-page、operation deadline、infinite stream、range/event 超数、超长 key/detail/payload、超大 page、页内/跨页重复、fidelity/event 组合错误、cursor 不前进及 50,001 admission；invalid 首报告保持 range/cursor/Source revision 零写。真实 HTTP 聚焦 4/4 与 Chromium conversation-history 1/1 通过。
- 本问题门禁：`pnpm build`、`pnpm typecheck` PASS；ConversationHistory/HTTP 聚焦 38/38 PASS。Core 全量 90/91 文件、661/662 测试通过，唯一失败为已冻结 ISSUE-009 的 `codex-plugin-installer.test.ts` scratch 删除竞态；invariant 自测 19/19 PASS，聚合门仍只因 ISSUE-012 的 >800 行分母为红；Control Center build 仍如实报告 ISSUE-013 的 510.58 kB 主 bundle warning。
- standing：ISSUE-006 产品修复已闭合；生产 Agent reader 仍随各 P2-05 adapter 纵切实现，本项没有读取真实用户历史，也不代签完整 Agent adapter conformance、Windows-real、cutover、release 或 push。SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-008（P1）：P2 invariant 静态结构与可执行行为证明分离

- 根因修复：`p1-global-invariants-lib.mjs` 的 P2 scope/representation/office/directory/history/export/model blocks 不再读取测试标题、错误码或 e2e 文案，也不再输出 `testProof`/`routeProof`/`e2eProof`。静态层只报告 migration/schema、禁用路径、contract、owner/facade/transport、GET 零写结构与 Web composition；字段改名为 `ownerWiring`、`originWiring`、`workerCapabilityStructure`，避免把 token presence 表述成行为闭合。
- 可执行层：`check-p2-adverse-behavior.mjs` 用 Vitest 文件路径、无 title filter 执行 13 个 Core + 3 个 Control Center 文件；当前实测 Core 202/202、Control Center 9/9。`check:p1-global-invariants` 的固定命令先跑静态门自测，再跑真实 adverse 与 mutation，最后才汇总静态工作树；任一动态测试失败会直接退出。
- mutation 层：`check-p2-adverse-mutations.mjs` 只在临时 Sapilume 副本运行，每个 case 先要求同一测试 baseline 通过，再单点破坏目录 post-read fd identity、Office capability launcher、history page validator consumer、model send-time destination binding；只接受 Vitest 的实际 failed-tests summary，环境/加载错误不能计为 killed，最后清理临时副本。
- 真实缺口：首跑前三个 mutation 被杀死，但 model send-time fence 突变存活，证明旧 adapter tests 只覆盖构造期 mismatch。新增回归在构造后漂移 config endpoint，断言 `MODEL_DESTINATION_DRIFT`、transport=0、contract server=0；随后相同 mutation 被杀死。没有用更强字符串 regex 掩盖这个缺口。
- 本问题门禁：`pnpm typecheck` PASS；静态门自测 19/19 PASS；P2 adverse 211/211 PASS；4/4 mutation killed。正式 `pnpm check:p1-global-invariants` 完整执行上述动态门后，最终仍只因 ISSUE-012 的生产文件 >800 行分母退出 1；本项没有降低 size gate 或把已知红项改名隐藏。
- standing：ISSUE-008 产品修复已闭合；静态结构结果不再代签行为，浏览器 e2e、performance、全量测试仍是各自独立门。SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-004（P1）：Directory ScanCut fd-bound observation

- 根因修复：目录 reconcile 不再用 path `lstat` 后直接 `readFile`。新的 `DirectoryFileReadPort` 由生产 composition 唯一接线到 `readDirectoryFileAtCut`：`open(O_RDONLY|O_NOFOLLOW)` 固定 fd，读取前后 `fstat` 都必须与 enumeration 的 dev/ino/size/mtimeNs 逐项相同，并且只从该 fd 读取冻结 byteLength；任一替换、同 inode overwrite/truncate/append、短读或 metadata drift 都返回 `ENTRY_DRIFT`，不会暴露 bytes 给 FILE prepare/commit。
- 生命周期：读取循环逐 chunk 检查 AbortSignal 与 ScanCut deadline；deadline 走既有 `DIRECTORY_SCAN_DEADLINE`，open/read/stat failure 走 blocking enumeration gap。fd 在所有成功、失败、取消路径 finally close；receipt 只有 `STABLE` 结果才以同一 enumeration metadata + bytes digest 写 `NEW_COMMITTED/CHANGED_COMMITTED`。
- 反证：既有换 inode、symlink、hardlink、root retarget/permission tests 保留；新增 deterministic chunk fault injection 在首个 64KiB fd read 后分别同 inode overwrite、truncate、append，逐项断言 inode 未换、operation `COMPLETED_WITH_GAPS`、`DIRECTORY_ENTRY_CHANGED_MID_SCAN`、gap=1、原 Source revision 仍为 1。
- 本问题门禁：global-source-directory 聚焦 30/30 PASS；Core strict typecheck PASS。
- standing：ISSUE-004 产品修复已闭合；ScanCut 的 identity、metadata、digest 与提交 bytes 现在来自同一个 fd observation。SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-002（P1）：Office parser 能力级 sandbox

- 根因修复：资源限制与能力限制拆开。`office-worker-sandbox.ts` 成为不可信 Office parser 的唯一生产 launcher；Node permission deny-by-default 只放行不可变运行时代码与每个 worker 的私有 staging 根，不授予 network、child process、worker、addon、FFI 或 WASI。macOS 生产组合再套一层 deny-default Seatbelt profile，只允许真实 Node/其递归动态库、运行时代码与该 staging 根，明确 `deny network*`；Homebrew 动态库 allowlist 从当前 Node 的 Mach-O 依赖图解析并缓存，不放开用户目录。
- staging/codec：每个 child 拥有 0700 `slot-<generation>`；IPC entry 同时校验 input/output/locator 都是该 slot 下对应前缀的绝对直接子项。正常、typed reject、timeout、crash、恶意 IPC 与主进程遗留都会删除 staged 文件；child 退出同时删除整个 slot。PDF 文本提取关闭系统字体和 native canvas addon 路径，只提供 text-only DOMMatrix 探针，真实带文本 PDF 与无 text layer PDF 分别保持成功/typed unsupported。
- 动态反证：恶意 child 在真实组合中实际尝试 loopback TCP、UDP、DNS、读取 slot 外 secret、写 slot 外路径、以及读取 slot 内指向外部 secret 的 symlink，六项均由能力系统拒绝且监听端零连接。临时把唯一 launcher 改回普通 Node child 后，同一测试观测六项全部 `allowed` 并按预期变红；恢复 launcher 后重新通过，证明不是源码 token gate。
- 功能/生命周期证明：真实 sandbox child 连续解析 DOCX、XLSX、PPTX、PDF、HTML，native locator 与业务写入保持正确；pool 的 timeout、SIGSTOP→SIGKILL、crash breaker、malformed/oversize IPC、digest mismatch 与 staging sweep 全部通过。资源门仍由 512 MiB heap、30 秒 request deadline、有限 pool/IPC/输出预算负责，不再冒充能力门。
- 本问题门禁：`pnpm build` PASS；`pnpm typecheck` PASS；Core 91 文件 644/644 PASS；invariant 自测 19/19 PASS。工作树 invariant 总门只保留已冻结 ISSUE-012 的 >800 行红项；Control Center 生产 build 的 510.58 kB warning 仍归 ISSUE-013，均未被本问题掩盖。
- 平台边界：本次实测与 OS 能力证明是当前 macOS 产品组合；非 macOS 仍有 Node permission 层，Windows restricted-token/AppContainer 与 Windows-real 验收继续是既有独立平台切片，本文不把未执行的平台实测写成已完成。
- standing：ISSUE-002 的当前 macOS 生产路径已闭合；普通 fork、注释约束和 `workerNeverNetworks` 字符串门均已退出。SYSTEM_AUDIT 总体仍未闭合。

#### ISSUE-009（P1）：real Codex CLI 测试资源生命周期与关键 UI 覆盖门

- 根因修复：删除 Hook 测试里“给直接 child 发信号后立刻删 scratch”和“给 descriptor PID 发 SIGTERM 但不等待”的两套局部 cleanup。统一 `TestProcessResourceOwner` 现在拥有每个 real Codex CLI 的独立 POSIX process group，以及 bridge 可能启动的隔离 Core runtime；`afterEach` 只有在 owner 完成关闭后才递归清理 scratch。
- 关闭语义：Codex group 先收 SIGTERM，并同时等待直接 child `close/error` 与整个 process group 消失；2 秒后仍未释放才发 SIGKILL并再次等待。隔离 Core 只接受严格 schema 的真实 runtime descriptor；发第一个信号前必须同时通过 exact `/health/live` runtimeId、descriptor 全身份与 `/bin/ps` process-start identity，SIGTERM 超时后也必须确认同一 OS 启动身份才能 SIGKILL。stale/reused PID、runtime replacement 或端口复用只会使测试显式失败并保留现场，不能向未证明属于本测试的进程发信号。最终 quiescence 同时要求 PID 不存在、descriptor 消失、精确 loopback port 返回 `ECONNREFUSED`；只有全身份仍与初始 descriptor 相同才删除 stale descriptor。
- 真实反证：第一轮 Hook 50/50 虽然用例全绿，但 scratch 数量从 61 增到 67；六个新目录都只有 Hook 后代进程迟写的 bounded diagnostics。该结果没有被接受。Codex child 改为独立 process-group owner 后第二轮 50/50 为 61→61，证明修复的是仍存活的后代 writer，而不是给 `rmSync` 加 retry。提交前逆向审查又发现 stale descriptor PID 误杀、Windows 负 PGID 与 cleanup rejection 丢失三个缺口；前两者以上述身份校验和显式 macOS test owner 收口，后者把异步 `stopChild` 错误直接接回外层 Promise reject，不再伪装成 90 秒 timeout。
- 覆盖率闭合：`ModelProfileCard` 改用 happy-dom 驱动真实输入、保存、synthetic smoke、activate、exact REMOTE grant、失败提示与 credential clear；`ModelRolesPanel` 覆盖 loading、三 role hydration 与失败提示。全局阈值没有降低；新增 native per-owner 门：Card statements/branches/functions/lines = 95/90/95/95，Panel = 100/100/100/100。临时把 Panel statements 提到 101 时 coverage 按该文件退出 1，恢复 100 后通过，证明 glob 实际命中而非空门。
- 本问题门禁：身份/错误传播审查修复后的 Hook 聚焦 50/50，精确 scratch 计数 0→0；最终 workspace `pnpm test` 连续 5/5 通过；最终 `pnpm test:coverage` exit 0（Connector 73/73、Core 663/663、Control Center 103/103）。Control Center 总 functions 为 60.61%；Card 为 99.62/93.75/100/99.62，Panel 四项均 100；Core/Control Center strict typecheck 与 `git diff --check` 均通过。两组 real Codex CLI 用例明确命名并限定为 macOS，非 macOS 显式 skip；这不代签仍独立 pending 的 Windows-real Agent 验收。
- 临时证据清理：只对重新核验的精确 `sapilume-installer-*`/`sapilume-trust-*` 名单执行可恢复移动；61 个历史目录共 49,022,416 bytes，名单 SHA-256 为 `efecdf3b197d9d1b8a0f40a336872062b97243be47a6bf3552858539c0a12088`，无 runtime descriptor、SQLite、instance lock、打开句柄或关联进程，已移入 `/Users/zhuwei/.Trash/sapilume-issue009-historical-scratch-20260815-0144`。第一轮压力暴露的六个本次目录另存于 `/Users/zhuwei/.Trash/sapilume-issue009-20260815`；临时根目录最终为 0，复跑聚焦测试后仍为 0。
- 边界：清理对象只来自隔离 `HOME`/`CODEX_HOME`/`SAPILUME_DATA_DIR` 的真实 CLI 测试，没有读取或修改真实 `~/.codex`、用户内容、Keychain、LaunchAgent、cutover、release 或 push。ISSUE-009 产品修复与本记录同一提交；SYSTEM_AUDIT 只剩 ISSUE-011/012/013 未闭合。

#### ISSUE-012（P2）：验证 owner 按职责拆分与精确 size ratchet

- 裁决：采用有界重构，不把大文件机械搬行。`p1-global-invariants-lib.mjs` 只保留结构聚合与统一失败代数，Source、Context、ReadModel 分别进入独立分析模块；20 条 invariant 自测按结构、Source/Context、ReadModel、final composition 分文件，fixture 仍只有一个 owner。Control Center E2E 按 onboarding/reading/operations 拆分并共享一个自动 fixture；global schema 按 current/upgrade/adverse migration family 拆分；global Cognition 按 owner/relations/organization 拆分。被替代的三个旧测试文件同切片删除，没有 barrel、compat import 或空 wrapper。
- 生产职责：`cognition-explicit-coordinator` 把 model-call receipt 的规范字段与 profile fingerprint 构造抽为纯 `cognition-model-call-record.ts`，coordinator 保留 operation/claim/transaction owner，行数 799；新 helper 不持久化、不选 profile、不建立第二 receipt owner。
- size owner：`production-file-size.test.ts` 现在扫描 `apps/packages/scripts/tests` 的 `.ts/.tsx/.mjs`。生产文件硬上限 800；validation 默认同为 800。仍大于 800 的十个单一验证矩阵使用等于当前实际行数的精确 ratchet 和可审核理由，增长、缩小、文件消失都会红；旧 1009—1378 历史 ceiling 与 tests/scripts 排除路径已删除。
- 等价与反证：旧/新测试清单为 Control Center 31→31、schema 14→14、Cognition 16→16，名称无缺失；单点破坏 Source batched span wiring 时，只有 `sourceContract.byteOwner` 改为 false，Context/ReadModel 域不变，同时聚合门返回精确失败。size 门分别证明 production 801、validation 增长、validation 缩小、stale ratchet 全红；正式 import graph 为 320 文件/1261 edges/0 SCC。
- 门禁：`pnpm build`、`pnpm typecheck` PASS；`pnpm test` 为 Connector 73/73、Core 664/664、Control Center 103/103；`pnpm check:p1-global-invariants` 为自测 20/20、P2 adverse Core 202/202 + Web 12/12、mutation 4/4 killed、最终工作树 PASS；`pnpm test:e2e` 50/50（4.6m）。build 仍如实报告 510.58 kB/156.30 kB gzip 主 bundle warning，归 ISSUE-013，未调大阈值或隐藏。
- standing：ISSUE-012 产品修复已闭合；SYSTEM_AUDIT 仍只剩 ISSUE-013，P2-02A 总体在最终集成复验与双仓文档提交前保持未闭合。

#### ISSUE-013（P2）：Control Center 首屏产物与冷启动预算

- 根因修复：bundle analyzer 证明路由本身已经 lazy，真正把 Source/Workshop/Hive client、schema 与详情 UI 拉进主入口的是全局静态挂载的 `InspectorPanel`。应用组合改为 descriptor 出现后才加载 `InspectorOutlet → InspectorPanel`；三类领域 Inspector content 再各自按 kind 加载。旧静态 import 同切片删除，没有用 `manualChunks` 把同一批首屏字节换文件名，也没有提高 Vite warning limit。
- 产物 owner：Control Center build 现在生成 manifest 后运行 `control-center-bundle-budget.mjs`。门从唯一 entry 递归统计全部静态 imports，并把 HTML `modulepreload` 一并纳入 initial graph；entry 与完整 initial graph 同时锁定 raw 450 KiB、gzip 140 KiB。七条自测证明超 raw、超 gzip、静态 vendor 搬家、dynamic entry 静态化和 modulepreload 偷预取都会转红；生产阈值由精确 ratchet 测试锁定。
- 浏览器 owner：正式 P1 Web 门新增五次“每个样本独立 Chromium 进程”的冷缓存 trace，直接汇总 `V8.ParseProgram`、`V8.CompileCode`、`v8.evaluateModule`，并保留 CDP `ScriptDuration`、navigation→meaningful 与 long-task 观察。曾尝试在同一浏览器预热后读取 `V8CompileDuration`，正式样本被 code cache 变成 0；该假绿方案已删除，没有进入最终证据。
- 结果：main/完整 initial graph 从 510.62 kB raw、156.34 kB gzip 降到 432.67 kB raw、135.78 kB gzip，Vite >500 kB warning 消失，HTML modulepreload 为 0。冷进程 Garden p95：meaningful 862.97 ms、V8 parse 6.77 ms、compile 15.11 ms、module evaluate 19.62 ms、总 script 42.30 ms，long task 0。
- 回归与反证：Chromium 明确证明 Garden/Agents 在未打开 Inspector 前不请求 Panel；打开 Agent Inspector 只加载 Panel，不顺带加载 Source/Workshop/Hive content。正式四路 30 样本 cold p95 为 Garden 855.05、Sources 857.82、Workshop 851.62、Hive 857.44 ms；script p95 38.93—43.01 ms，long task 全 0；Hive pan p95 136.15 ms；1000 项键盘、axe 与有界 DOM 通过。`pnpm test:e2e` 51/51 保留 display-cache adverse、无数据预取、a11y、Inspector URL/历史/焦点与全部真实业务路径。
- 总门：`pnpm build`、`pnpm typecheck` PASS；bundle checker 7/7；workspace unit 为 Connector 73/73、Core 664/664、Control Center 103/103；正式 invariant 为自测 20/20、P2 adverse 214/214、4/4 mutation killed、最终工作树 PASS；Chromium E2E 51/51；P1 Web performance 4/4。ISSUE-009 临时根复核为 0，没有新的 installer/trust scratch 可删除。
- 状态 owner：最终跨仓复核发现 ISSUE011 的 canonical standing 常量仍固定在 remediation in progress；已直接更新该 owner 为 `P2_02A_AUDIT_REMEDIATION_COMPLETE`，并把 `NEXT_SLICE_NOT_STARTED` 作为 manifest 独立字段纳入反向测试，防止用一个拼接字符串掩盖下一切片状态。
- standing：SYSTEM_AUDIT 的 14 个问题已全部在本地产品实现与验证层闭合；P2-02A 审核修复分母闭合。真实用户内容/Agent profile、Windows-real、当前用户 cutover、release 与 push 仍是未执行的独立授权边界，不因本次绿门改变。

## P2-02B：synthetic smoke + exact remote DataUse gate

standing：`P2_02B_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0015 / CONNECTOR_V13`

### 分母与根因裁决

- requirement：保存 profile 只形成 candidate；synthetic smoke 不含用户内容，验证成功后由用户 CAS 激活；真实正文发送前必须同时满足 active verified profile 与 exact role/purpose/profile-generation/destination remote grant，任一门缺失正文 egress 为 0；redirect/proxy/TLS/route、timeout/cancel/malformed/dimension/model drift 不得降级或换 provider。
- owner/consumer：UserControl 继续唯一拥有 model profile、generation、credential ref、destination/capability；DataLifecycle 继续唯一拥有 grant/generation；Cognition operation 冻结唯一 grant identity 与 exact profile InputCut；OpenAI-compatible adapter 是唯一 remote transport；Control Center 只提交 typed command。没有新模型 owner、授权 owner、第二 snapshot 或 provider fallback。
- 根因：旧 DataUseScope 只有 provider/profile-generation/processing-location，不能表达 role、purpose 与 destination；旧 Cognition snapshot 只保存 permission id 列表而非单一 grant identity/完整 scope；旧 active grant 无法证明用户曾授权新增事实；remote response 未校验模型 identity。裁决为原位扩展 canonical DataLifecycle scope 与 Cognition snapshot，并用 forward-only migration fail closed；不以 HTTP wrapper、UI 条件或额外 verifier 绕开 owner。

### 实现与迁移

- migration `0015_remote_model_data_use_contract.sql`（schema 14→15，`0001`—`0014` 逐字不动）给所有 grant scope 补 `modelRole/modelPurpose/destinationFingerprint` 显式 ANY；旧 active MODEL_PROCESSING grant 无法安全扩权，统一撤销并推进 permission generation；终态 Cognition 历史原文保留，非终态 legacy permission snapshot 原子终态化为 `MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION`，必须由新命令重新取得 exact grant。
- `DataUseScope` 从七维原位扩为十维，MODEL_PROCESSING domain command 强制 REMOTE/provider/profile-generation/model-role/model-purpose/destination 全 EXACT；非模型用途禁止携带 exact model facts。HTTP 路由同时校验 profile 存在、active+verified、generation、role、固定首个 purpose 与 destination fingerprint 后才写 grant。
- Cognition 首个真实 purpose 固定为 `COGNITION_INTERPRETATION`；`cognition-model-permission.ts` 只负责纯 scope 编码与冻结一个无歧义 matching grant，coordinator 仍拥有 operation/claim/transaction。V2 snapshot 持久保存 permissionId、permissionGeneration、完整 permissionScope、role/purpose/profile generation/destination/capability；恢复、发送前与提交前继续只解析同一 exact profile。多个 matching grant 也 fail closed，不任意挑选。
- adapter 对成功响应强制校验 response `model` 与配置 modelId 逐字相等，漂移终态为 `MODEL_IDENTITY_DRIFT`。既有 destination policy 继续默认拒绝 redirect、proxy 与 route drift，并由 02A 的 timeout/cancel/TLS/malformed/dimension adverse matrix 回归。
- Model Settings grant action 与 Data & Privacy scope 展示贯穿新三维；UI 不能构造缺字段的 MODEL_PROCESSING command。Garden delivery SQL 同步十维 ANY 谓词并保留与 owner coverage 的等价测试。

### 同切片删除与整洁度

- 删除 `DataEligibility.matchedPermissionIds` 与未被真实 consumer 使用的 `profileFingerprint/ProfileFingerprintPort` 第二事实；删除 core-stack 的 credential-fingerprint eligibility callback。legacy `matchedPermissionIds` 仅留在不可变历史 union、migration fixture 与历史解码器，不进入新 operation。
- coordinator 新增事实未继续内联堆叠；在生产 800 行硬门前抽出 43 行纯 helper，coordinator 保持 791 行且仍是唯一编排 owner。无 compatibility adapter、fallback、临时 wrapper、TODO/FIXME/HACK、废弃注释或孤岛 export。
- 三个既有大验证矩阵的精确行数 ratchet 随新增证明同步；迁移 adverse 期望同步到 0015。没有调高 production 800 行门、bundle 450 KiB raw/140 KiB gzip 门或任何行为/性能阈值。

### 验证（2026-08-15 本地隔离环境）

- `pnpm typecheck`、`pnpm build`、`git diff --check`：PASS；Control Center initial graph 434,146 bytes raw / 136,033 bytes gzip，bundle checker 7/7。
- `pnpm test`：Connector 73/73、Core 667/667、Control Center 103/103，共 843/843。
- `pnpm check:p1-global-invariants`：自测 20/20；P2 adverse Core 205 + Web 12；六个语义 mutation 全部 killed（directory post-read identity、office launcher、history page consumer、model send-time destination、model purpose matching、response model identity）；最终 322 files / 1273 imports / 0 SCC，migration 0001—0015 连续，modelDataUseContract 五项全 true。
- `pnpm test:e2e`：Chromium 52/52（4.8m，单 worker，无 retry/skip）。新增真实链证明 active verified model 缺 exact grant 时 contract server 只收到一次两-span synthetic smoke，导入的真实正文请求为 0；完整 exact grant 后既有 import→distill→Workshop 成功链继续通过。model card candidate→smoke→activate→grant、失败 smoke、HTTPS 拒绝、撤回/删除/history/directory/export 回归均通过。
- P1 固定性能全门按计划归 P2-02D；本切片未更改性能 corpus、预算或 final projection seed。构建产物仍低于冻结首屏阈值，remote egress 由 contract server 计数而非 mock-only 断言。

### 未改变的外部边界

- 未读取真实用户内容，未修改当前用户 Agent profile/hook/plugin/MCP、Keychain、LaunchAgent 或 Windows startup；未调用真实远程服务处理用户内容，未执行 actual reset、macOS-real、Windows-real、视觉签收、cutover、release 或 push。
- synthetic smoke 与临时 SQLite/credential broker/loopback contract server 只证明本地产品代码组合；不将其表述为真实内容授权、生产可用性或 release readiness。下一依赖切片为 P2-02C，但在本记录点尚未开始。

## P2-02C：Embedding → local sqlite-vec generation

standing：`P2_02C_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0016 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：Embedding 与 LLM 各自拥有 role-specific limits、synthetic smoke 与 active profile；真实 Cognition statement 只在 exact `EMBEDDING_INDEX` remote grant 下逐条发送。向量只作 Context 的可重建本地派生代际，必须冻结 profile/capability/destination/grant/deletion/Cognition head，完整验证后原子切 active；旧 active 在崩溃或失败时继续可用。查询必须只在调用方给出的 exact eligible revision cut 内执行，不得建立 Query grant、未来 selector 或另一个 permission owner。
- owner/consumer：UserControl 继续唯一拥有 profile/generation/credential；DataLifecycle 继续唯一拥有 remote grant；Cognition 继续唯一拥有 statement/head/deletion facts；Context 的 `CognitionVectorGeneration` 是向量代际与 eligibility recheck owner；`SqliteCognitionVectorStore` 只负责 SQLite 事务/claim/`vec_distance_cosine` mechanics；共享 OpenAI-compatible transport 继续唯一拥有 destination、deadline、redirect 与 response byte policy。没有把 grant、delete、profile 或 Cognition head 复制到 adapter/store/UI。
- 裁决：在既有 owner 上做有界重构。LLM adapter 的 transport/security mechanics 抽成共享窄 transport，Embedding adapter 只保留一文档请求、模型/维度/有限非零向量校验和 L2 normalization；没有复制第二套 HTTP 安全代码。当前 consumer 一次只处理一个 statement，因此删除预建的 32-item batch/result wrapper 与 Query purpose 常量，不为 P2-02D 预建端口。

### 实现与迁移

- migration `0016_embedding_vector_generation.sql` forward-only append：把 role-aware profile 的 `limits_json` 精确升级为 LLM/Embedding 判别联合，迁移既有历史 LLM credential cleanup service，并建立 Context-owned generation/item 两表、单 BUILDING/ACTIVE partial indexes、claim/terminal/check constraints 与级联清理。`sqlite-vec@0.1.9` 在数据库打开时由唯一 Core connection 装载并通过 `vec_version()` 验证；向量保存在普通 BLOB，距离由 sqlite-vec SQL 计算，不建立第二数据库或本地模型 runtime。
- Embedding profile 使用 `{kind:'EMBEDDING', dimension, timeoutMs}`；synthetic smoke 要求 response model、单 item/index、exact dimension、finite nonzero 全匹配。真实 rebuild 先冻结 exact active profile、capability/destination、permission id/generation、deletion generation、Cognition watermark/head digest/item count，再为每个当前 revision 建 durable MODEL-lane claim；发送前与写回前均重验同一 owner cut。
- generation 只有完整 item count 验证通过才在一个事务内从 BUILDING 切 ACTIVE；同事务删除 RETIRED/FAILED 派生代际。失败时保留旧 ACTIVE，只保留最近一个 FAILED 诊断代际，避免每次 rebuild 永久累积向量 BLOB；Control Center 在 BUILDING 时轮询并显示 terminal error code，不把失败伪装成一直构建或空索引。
- query 强制 exact watermark/head/deletion generation、dimension、有限非零 query vector、唯一 revision ids、100k id/16 MiB JSON/limit 1000 硬界，并在 SQL 中先与 `json_each` eligible set 等值连接再计算 cosine。备份/恢复明确丢弃向量 generation 并由用户显式重建；卸载清理同时读取当前 profile 和 canonical `uc_credential_cleanup_operations`，因此已被新 credential 替换的旧 secret 也不会成为孤岛。
- Settings 提供独立 Embedding candidate→synthetic smoke→activate→exact grant→explicit rebuild 路径与双语状态；Reranker 仍保持 unavailable，直到 P2-04B 的首个真实 consumer。没有自动真实内容 egress、provider fallback、Transformers.js、本地模型/cache/runtime、Query selector 或未来 Agent adapter。

### 审核发现与同根批次修复

- 完整代码审核先冻结四个同根问题再批量修复：终态向量代际无界泄漏且失败 UI 不可见；Embedding port 预建未来 batch/query 能力；卸载只看当前 profile、漏掉 superseded credential owner；E2E 标题把零内容组合证据误写成完整非空生成证据。四项均修 canonical owner，没有加清理 wrapper、影子状态或放宽测试。
- 成功激活、重复失败、失败后成功三条状态机测试证明终态代际有界；非空生成测试把真实 `OpenAiCompatibleEmbeddingAdapter`、注入 transport、owner claim、SQLite BLOB 与 cosine query 串成一条责任链。浏览器零内容用例只声明它证明 UI/composition/无正文 egress，不再冒充真实 statement generation。
- 删除未消费的 batch/result/query 常量，复用共享 transport；无 compatibility adapter、双写/双读、fallback、TODO/FIXME/HACK、废弃注释或孤岛 export。production/validation 800 行硬门、bundle 450 KiB raw/140 KiB gzip 门和全部性能阈值均未提高。

### 验证（2026-08-15，本地隔离环境）

- `pnpm typecheck`、`pnpm build`、`git diff --check`：PASS；Control Center initial graph 436,904 bytes raw / 136,680 bytes gzip，bundle checker 7/7。
- `pnpm test`：Connector 73/73、Core 686/686、Control Center 105/105，共 864/864。
- `pnpm check:p1-global-invariants`：自测 20/20；P2 adverse Core 228 + Web 14；15/15 semantic mutation killed，其中新增 Embedding identity/role/credential/purpose、vector watermark/exact eligible/restore discard/terminal cleanup 与 superseded credential uninstall；最终 327 files / 1300 imports / 0 SCC，migration `0001`—`0016` 连续，embeddingVectorContract 六项全 true。
- `pnpm test:e2e`：Chromium 53/53（4.9m，单 worker，无 retry/skip）。Embedding card 通过真实 TLS contract server完成 candidate→synthetic smoke→activate→exact grant→零内容原子 generation 并跨 reload 保持；LLM/权限/撤回/删除/history/directory/export/布局/缩放/a11y 全分母回归通过。
- 固定性能全门逐项通过：8 GiB backup、300k Source/exact quote/32 concurrent samples、50k cascade、readonly Context、250k projection、200k Hive 与 Chromium 4/4。聚合首轮在 8 GiB 磁盘工作后出现一次 Source cold lag 78.38 ms（门为 75 ms）；未调阈值，隔离非 TTY 重跑同一完整 Source 分母为 cold 61.18 ms、hot 69.86 ms，cascade preview p99 约 292 ms、10k confirm p99 约 1.014 s，其余正式门均通过。该瞬时环境噪声不被改写成首轮全绿，也不构成代码绕过。

### 未改变的外部边界

- 全部验证只使用临时 data-dir、SQLite、内存/隔离 credential store、synthetic input 与 test TLS server；未读取真实用户内容，未修改当前用户 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片为 P2-02D，在本记录点尚未开始。

## P2-02D：lexical + vector 首个真实 consumer 与审核

standing：`P2_02D_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0017 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：Context 与 global Search 必须共用一个 filter-first selector 与 content-free trace；lexical/vector 只能在同一 exact eligible relation 内评分。`EMBEDDING_QUERY` 与 `EMBEDDING_INDEX` 分开授权；没有 Query grant、profile/index/grant drift 或远程失败时只关闭 vector child stage，合法 lexical 继续且 UI 解释真实降级。Context commit 与 Search display 前均做 owner final recheck。
- owner/consumer：Context 继续唯一拥有 eligibility、selector、trace 与 ContextPack；DataLifecycle 继续唯一拥有 exact grant；UserControl 继续唯一拥有 active profile；Cognition/SourceEvidence 继续拥有 current head、influence、temporal 与删除事实；sqlite-vec 只对 Context 给出的 exact revision relation score。global Search 只是同一 selector 的 consumer，不再直接读取 Cognition FTS 绕过资格。
- 裁决：在现有 Context child 上做有界重构，而不是叠第二 worker 或同步 fallback。抽出共享 retrieval predicate、Query stage、retrieval composition 与窄 Search port；P2-04 的 relation expansion、Reranker、EvidenceSpan packaging/Evidence QA 均未提前实现。

### 实现与迁移

- `0017_hybrid_retrieval_trace.sql` append 一对一 `ct_context_retrieval_traces`；新 pack 在同一 Context transaction 写一条 trace，旧 pack 只回填 `UNAVAILABLE_HISTORICAL`，不从当前配置伪造历史 lane。trace 只含 evaluated-at、owner watermarks、eligible/lexical/vector counts 与 vector state，不保存 query 或正文。
- `EmbeddingQueryStage` 冻结 active Embedding profile、destination/capability、active vector generation 与独立 exact Query grant；credential read、正文 egress 前与 remote result 返回后均重验同一 identity。无 grant 为零 egress；撤权/profile/vector drift 丢弃结果并只降级 vector；无 provider fallback。
- `HybridRetrievalSelector` 让 Context/global Search 共用一个 readonly child protocol。child 先建立 exact eligible SQL relation，再在同一集合内跑 lexical 与 sqlite-vec，最后有界 RRF/既有 Context tie-break；Context 额外执行 receiving-Agent grant/DENY，Search 不虚构 delivery grant。旧 global Search direct Cognition FTS 生产路径已删除。
- Context repository 复用同一 retrieval predicate 做原子 final recheck并冻结 trace；global Search 在 child 后按同一 evaluated-at、owner watermark、current head、RETRIEVAL influence 与 temporal truth 再读，漂移则只隐藏 Cognition 组并显示 `INDEX_STALE`，Sources/Workshop 本地结果继续可用。
- Settings 对 Embedding 分别提供 index/query grant；全 grant 后才显示完整 remote processing，vector rebuild 与 query readiness 分别可见。Search 显示 lexical-only、index stale 与 selector unavailable，不把降级伪装成空结果。

### 审核发现与同根批次修复

- 完整审核先冻结七项再批修：vector exact-set SQL 的 `json_each` 驱动计划形成近似 N×N 扫描；Search 缺 final eligibility recheck；静态门仍匹配旧 helper/旧低效 JOIN 且无 0017 contract；Search test 用 nominal cast fake 却声称三条真实路径；Query identity 依赖 JSON 字段顺序；E2E 仍点击已删除的通用 grant；mutation scratch 未先 build child，可能把缺失 `dist` 当产品失败。
- 性能根因直接修 `SqliteCognitionVectorStore.query`：用 generation/status 主索引先收窄 item，再以 `revision_id IN (json_each exact set)` 评分，未提高 1.5s 门或降低 4× oversample。10k hybrid 从约 3.5s 降到正式 335ms；100k lexical 1140ms。
- Search final recheck、显式 `sameVectorAdmission`、窄 selector port、准确测试标题/双 grant E2E 与 scratch build owner 均在原 owner 修复；无兼容 wrapper、第二 selector、direct FTS fallback、TODO/FIXME/HACK、废弃注释或孤岛 export。
- 静态门新增 0017 migration、exact Query pre/post fence、Context/Search 共用 filter-first selector、final owner recheck、trace/degradation 与 10k/100k/memory/event-loop/IPC denominator；21 条自测覆盖删 eligibility、恢复 direct bypass、删 post-egress fence、删 trace 和缩小 corpus。

### 验证（2026-08-15，本地隔离环境）

- `pnpm typecheck`、`pnpm build`、`git diff --check`：PASS；Control Center initial graph 438,853 bytes raw / 137,314 bytes gzip，bundle checker 7/7，仍低于 450 KiB raw / 140 KiB gzip 冻结门。
- `pnpm test`：Connector 73/73、Core 694/694、Control Center 106/106，共 873/873。
- `pnpm check:p1-global-invariants`：静态自测 21/21，P2 adverse behavior 25 个 executable files，19/19 semantic mutation killed；新增 mutation 覆盖 retrieval influence、exact vector relation、Query post-egress revoke、Search final recheck 与 historical trace。
- `pnpm test:performance:p2-hybrid`：真实 compiled readonly child + canonical tables/sqlite-vec；10k hybrid 335ms、100k lexical 1140ms，child RSS ≤256 MiB、main event-loop lag <100ms、request ≤128 KiB、response <64 KiB，DENY 的最高向量候选未进入结果。
- `pnpm test:performance:p1-global`：8 GiB backup 22.71s/restore 13.10s；300k exact-index p95 6.11s、Sources p95 22.48s、联合链 28.75s、32 concurrent exact quote p95 77.8ms；cascade preview p99 291.5ms、10k confirm p99 1.024s；Context p99 18.2ms；250k projection p99 4.49ms；200k Hive cold p95 4.36s；Chromium performance 4/4。全部使用原阈值。
- `pnpm test:e2e`：Chromium 53/53（4.8m，单 worker，无 retry/skip）。首轮 52/53 诚实暴露旧通用 grant 测试，修成 index/query 两个真实动作后失败用例单跑通过，完整矩阵从头重跑 53/53。

### 未改变的外部边界

- 全部验证只使用临时 data-dir、SQLite、隔离 credential broker、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前用户 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片为 P2-03A，在本记录点尚未开始。

## P2-03A：ConversationEpisode 与长对话 coverage owner

standing：`P2_03A_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0018 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：在既有 Cognition coverage owner 内完成长对话 episode、budget window、overlap、open tail、hole、乱序/gap、restart/replay 与 content-free outcome；Workshop 只能读取 canonical episode/window facts。完整审核先冻结九类根因：旧 F1 migration 形状和多段游标、超长 native turn 分块边界、结构 hole 范围、模型失败范围与续跑、原因码/未决引用泄露和上限、显式回执失真、Workshop 新时间线的本地化与 DOM 证据。
- 裁决：对现有 coverage owner 做有界重构。`cg_distillation_states` 继续是唯一 durable contiguous cursor；immutable segment 推导 scan frontier，`cg_conversation_episodes` 只分组窗口，不建立第二 cursor。模型内容结果与 conversation boundary review 分开；文件窗口没有 episode/boundary，partial native turn 不能关闭 episode。

### 实现、迁移与清理

- `0018_conversation_episode_contract.sql` 新增 episode，并把 permissive F1 coverage table 原位替换为严格 contract/status/result/boundary/gap/scan facts；旧 status/result exact bytes 只入命名 historical 列。旧在途 WindowPlan 原子退回唯一 planning owner 重规划；终态历史计划只补只读 fail-close 形状，不建立 compatibility consumer。
- SourceEvidence 以 64-revision page + one lookahead 形成 `COMPLETE / OPEN_TAIL / INVALID_ORDER` native-turn projection。超长 revision 只沿现有 paragraph span 分块；最后 paragraph 与 Stop 跨窗口时保留 `(scan seq, partial ordinal)`，unsplittable hole 和 terminal model failure 都消费完整 native unit，后续已存在范围继续调度。
- automatic window 可返回零 interpretation；严格记录 `PROPOSED / EVIDENCE_ONLY / NO_DURABLE_VALUE / DEFERRED / COVERED_NO_CANDIDATE`。reason code 只允许 content-free uppercase identifier，open claim ID 唯一且 ≤16；prompt-only open tail 只持有 canonical full-body span。显式路径改记实际 `EXPLICIT_HANDLED` cognition/review counts，不再伪造一个 proposal。
- Workshop store/HTTP/Web 只读 episode/window facts；新增中英文时间线行，不依赖 Inspector context。旧 E2E 合成模型 server 同步为 P2 output contract；生产 schema 未放宽。无第二 owner、兼容分支、fallback、临时 wrapper、TODO/FIXME/HACK、废弃注释或孤岛 export。

### 验证（2026-08-15，本地隔离环境）

- `pnpm test`：Connector 73/73、Core 709/709、Control Center 108/108，共 890/890；`pnpm typecheck` 与四 package build PASS；Control Center initial graph 438,853 bytes raw / 137,314 bytes gzip，bundle 7/7。
- `pnpm check:p1-global-invariants`：静态自测 21/21；P2 adverse Core 229 + Web 15；19/19 semantic mutation killed；335 production files / 1346 imports / 0 SCC / 0 Project / 0 live legacy / 0 >800-line production file。
- migration/owner adverse 覆盖 exact F1 WindowPlan、多个旧 COVERED segment、在途 replan、精确预算 32-paragraph+Stop、restart、prompt-only tail、open claim replay、permanent model failure hole + later range continuation、explicit outcome 与 Workshop stable pagination。
- `pnpm test:e2e`：首次全门 50/53，三个失败都定位到合成 ModelContractServer 仍返回旧 F1 batch；修复测试 owner 后 focused 3/3，再从头完整重跑 Chromium 53/53（4.8m，单 worker，无 retry/skip）。
- `pnpm test:performance` 全门 PASS：2 GiB backup p95 4.41s/restore p95 2.78s，8 GiB 21.88s/11.96s；300k exact-index p95 6.075s、Sources p95 22.46s、联合链 28.69s、32 concurrent quote p95 75.7ms；10k cascade confirm p95 1.007s；Context p95 18.1ms；250k work p95 0.83ms；200k Hive cold p95 4.374s；Workshop Chromium cold/hot p95 856.8/831.6ms、DOM 186、long task 0；P2 10k vector 与 100k lexical PASS。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片为 P2-03B，在本记录点尚未开始。

## P2-03B：Consolidation cut 与严格 judgment owner

standing：`P2_03B_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0019 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：在既有 Cognition owner 内以固定 2—8 个 current heads 形成 immutable consolidation cut，经 `COGNITION_CONSOLIDATION` exact remote DataUse、active LLM profile 与全部 drift fence 后，只产出严格 `NO_CHANGE` 或 `PROPOSE` judgment；后者仍进入既有 interpretation/proposal/admission/current-head 责任链，不能直接写 head、合并或建立第二状态机。
- 完整审核先冻结十二类根因：cut/head/evidence/delete/grant/profile identity、DENY 动静态并集与硬上限、allowed influence 交集、pre/post-egress 与 commit-time drift、SourceRevision/CognitionRevision 类型边界、终态原因可见性、Workshop operation/cut/judgment 投影、restore reconciliation、性能分母和旧单 purpose 静态门。
- 裁决：对现有 Cognition operation 与 automatic worker 做有界重构。consolidation 复用 `cg_operations`、owner-local work lane、唯一 `cg_distillation_states` cursor、existing proposal/admission/head owner；只新增 immutable cut fact，不新增 cursor、job、coverage、merge 或 read/write owner。

### 实现、迁移与清理

- `0019_cognition_consolidation_operation.sql` 把 `cg_operations` 明确为 `INTERPRETATION / CONSOLIDATION` 两类 operation，保留命名 historical model role，并新增 immutable `cg_consolidation_cuts`；heads 2—8、evidence spans 1—16、allowed influences 1—5、DENY revisions ≤64 均由 schema 与应用层双重约束，cut 禁止 UPDATE。
- episode close 在现有原子 transaction 中调度 consolidation；request 冻结 head/evidence/delete generation、profile、grant、destination/capability/credential、allowed influence 与 DENY union。egress 前、response 后、apply 前分别重验；任一 head/evidence/delete/profile/grant drift 使整 cut terminal stale，零 interpretation/proposal/head 业务写入。DENY 超界不截断、不调用模型。
- production OpenAI-compatible adapter 使用冻结 revision ids 与严格 judgment schema；`NO_CHANGE` 必须零 interpretation，`PROPOSE` 必须至少一个。返回内容只有通过 post-response fence 后才能进入 persistence；retry 在 grant 改变后不会产生第二次 egress。
- Workshop 只读 operation kind、immutable cut counts/ids、strict judgment 与 content-free failure code，并纳入 FTS；不展示 evidence body。backup/restore 丢弃 in-flight operation 但保留 immutable cut。旧 `model_role` 活动语义、单-purpose 静态门、第二 distillation-state repository 实现与失真测试 fixture 均在原 owner 清理或抽取，没有 compatibility wrapper、fallback、TODO/FIXME/HACK、废弃注释或孤岛 export。

### 验证（2026-08-15，本地隔离环境）

- `pnpm test`：Connector 73/73、Core 727/727、Control Center 109/109，共 909/909；四 package build、strict typecheck 与 bundle 7/7 PASS。
- `pnpm check:p1-global-invariants`：静态自测 21/21；P2 adverse 30 个 executable files，Core 259 + Web 18；29/29 semantic mutation killed；active migration `0001`—`0019` 连续，production file size ratchet PASS。
- owner/adverse 覆盖 pre-model head drift 零 egress、post-response head/evidence/grant/profile/delete drift 零业务写入、late DENY growth 整 cut stale、64 hard bound、allowed-influence intersection、restart/retry、严格 judgment、SourceRevision exact boundary、restore discard/retain 与 Workshop stable projection。
- `pnpm test:e2e`：Chromium 53/53（4.9m，单 worker，无 retry/skip）。`pnpm test:performance:p2-consolidation` 在 4096 heads / 512 immutable cuts 下 381ms；P2 hybrid 10k/100k、2/8 GiB backup、300k Source、Context、250k projection、200k Hive 与 Chromium 4/4 全门通过，阈值未提高。完整性能聚合首轮仅 Sources event-loop p99 在高系统负载下 52.658ms 超过 50ms；未放宽门，隔离重跑完整 Source 分母 p99 45.646ms，联合链 48.529ms，通过原门。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片为 P2-03C，在本记录点尚未开始。

## P2-03C：bounded semantic relations 与原子多头合并

standing：`P2_03C_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0020 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：模型在同一 bounded candidate window 内可返回多个语义关系；单个 `SAME` 继续强化现有 head，两个及以上 `SAME` 只能在 `CONSOLIDATION` operation 中把 2—8 个 current heads 原子合为一个 successor。所有 parent/head/evidence/delete/grant/profile fence 必须只验证一次并在一个 transaction 提交；不得循环调用单头路径、建立第二 merge 状态或第二 Cognition store。
- 完整审核先冻结十一类根因：关系输出 cardinality/identity/kind/schema、SAME 与非 SAME 混合、consolidation-only、merge group 重叠、parent/current/readability/temporal/grant/delete/profile fence、每 parent lineage、主次 head 收敛、多个 relation candidate/admitted relation 写入、旧单关系字段的历史退役、transaction rollback、Workshop/Hive consumer 与 4096-head 性能分母。
- 裁决：重构 canonical Cognition admission/repository 边界，而不是给单头 commit 套循环。既有 proposal/admission/head/lineage/relation/operation/cursor owner 不变；只抽出无状态 commit contract 与 SQLite-local atomic semantic merge store，避免 admission/repository 继续膨胀或复制业务状态。

### 实现、迁移与清理

- `0020_semantic_relation_multi_head_merge.sql` 把活动 interpretation judgment 原位升级为最多 8 个、revision identity 唯一的 `relation_judgments_json`；旧单关系值只在命名 `historical_relation_*` 列保存且新 INSERT/UPDATE 均拒绝。relation candidate 唯一性改为 `(interpretation_id, to_revision_id, relation_type)`，允许一个 interpretation 提交多个合法候选，没有 compatibility reader 或双写。
- model schema/adapter 强制每个 relation 含 exact revision id、七种 relation kind、有限 confidence 与有界 explanation；candidate window 为空时关系数组必须为空。mixed SAME/non-SAME、consolidation 外多 SAME、重复 identity 与重叠 merge group 在任何 interpretation/lineage 写入前拒绝。
- 单 SAME 仍走 reinforcement；多个非 SAME 由同一 admission transaction 写入多个 candidate/relation；多 SAME 复用现有 proposal/admission，给每个 parent 写 `MERGES` lineage、仅 primary head 切 successor、secondary heads 同事务 withdraw，并重新生成既有 relation/read-model facts。任一 secondary 已 stale 时所有 lineage/admission/head/relation 写入一起回滚。
- `cognition-admission-commit.ts`、`cognition-revision-commit-contract.ts` 与 SQLite-local merge store 是职责抽取，不持久化第二状态、不选 owner；admission/repository/explicit/persistence 均保持 800 行硬门内。旧活动 singular relation path、循环单头 workaround、重复 merge state、死 `MERGED` 输出分支均归零；无 fallback、wrapper、TODO/FIXME/HACK、废弃注释或孤岛 export。

### 验证（2026-08-15，本地隔离环境）

- `pnpm typecheck`、四 package build、`git diff --check` 与 bundle checker 7/7 PASS；Control Center initial graph 438,879 bytes raw / 137,318 bytes gzip。
- `pnpm test`：Connector 73/73、Core 736/736、Control Center 109/109，共 918/918。migration/owner adverse 证明合法旧 judgment 保真、非法历史只留 inert history、历史列不可新增/改写、多个候选/关系、every-parent `MERGES`、一个 surviving primary、secondary withdraw、active head count 收敛、Workshop admission 与 Hive successor，以及 stale secondary 全事务零写入。
- `pnpm check:p1-global-invariants`：静态自测 21/21；P2 adverse 33 个 executable files，Core 280 + Web 18；40/40 semantic mutations killed。最终 343 production files / 1393 imports / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line production file；active migration `0001`—`0020` 连续。
- `pnpm test:e2e`：Chromium 53/53（4.9m，单 worker，无 retry/skip）。`pnpm test:performance` 全门 PASS：2 GiB backup p95 4.417s/restore p95 2.892s，8 GiB 22.687s/12.559s；300k exact-index p95 6.129s、Sources p95 22.663s、联合链 28.904s、32 concurrent quote p95 79.7ms；10k cascade confirm p95 1.040s；Context p95 17.7ms；250k work p95 0.984ms；200k Hive cold p95 4.392s；四路 Chromium cold p95 839.7—860.9ms、hot p95 833.4—836.7ms、long task 0；P2 4096 heads → 512 个八头原子 merge 共 4096 parent lineage 在 3.03s 内完成，10k vector 与 100k lexical 继续通过。全部阈值保持原值。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片为 P2-03D，在本记录点尚未开始。

## P2-03D：typed quality finding 与 MOC

standing：`P2_03D_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0021 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：Cognition 以 immutable version + current head 表达 coverage gap、evidence drift、unresolved conflict、temporal review 与 consolidation failure；NeedsAttention 只做可操作入口，Workshop 保存版本时间线，Hive 投影 freshness/数量，MOC 提供 Topic/Collection 组织视图。dismiss 不得冒充修复，任何 projection、cursor 或 UI cache 都不成为认知真值。
- 审核在修改前冻结 owner→consumer→restore→HTTP/Web→性能→mutation 全分母。确认需要整体重构而非局部补丁：质量 finding receipt 必须携 exact version；Workshop/NeedsAttention 必须在同一个 maintenance transaction 消费；MOC receipt 必须由 SQLite mutation adapter 原子生成；restore 必须重建 owner work、未来 freshness boundary 与全部派生投影；三个分页族都必须绑定服务端 snapshot/filter/generation。
- 被替代的 `AttentionSink`、organization 手工 projection 双写、gateway 内 NeedsAttention 合同、mutable Workshop current-head 行、相关兼容分支与重复测试 helper 已随切片删除，没有第二 owner、临时 wrapper、旧生产路径或孤岛注释残留。

### 实现、性能与体验

- migration `0021_cognition_quality_moc.sql` 新增 immutable quality versions/memberships、current heads/summary、唯一 evaluation state/seen、stage-specific partial indexes、immutable Workshop version timeline、exact-version NeedsAttention projection、MOC node/edge/membership 与 materialized direct count；schema trigger 约束 current membership 必须属于同一 immutable finding。
- quality owner 使用 bounded staged keyset sweep 与 owner watermark drift restart。consolidation failure 只在同一 subject 出现后继 successful cut 时 resolve；无关 success 不误解。future finding 生成 scheduled Hive receipt，跨生效点后 freshness 与 NeedsAttention 由同一 durable chain 推进。
- Workshop、NeedsAttention、Hive、MOC 均只读 canonical facts。quality receipt 重放不倒退，NeedsAttention 精确 join 已投影 version；游标拒绝未来观察值、未来 high sequence、filter/view/node 交叉复用和 generation 漂移。幂等 issue 同步不写库、不使合法分页游标失效。
- Web 新增有界虚拟化 MOC/quality/NeedsAttention 视图、typed target 与中英文本地化；中央 Session owner 在 visible/focus 下每 15 秒重验，hidden tab 停止轮询，恢复后追平 scheduled freshness；load-more 去重并丢弃 stale response，没有组件各自 timer。

### 根因审核与验证（2026-08-15，本地隔离环境）

- 全轴审核一次冻结并根修：quality crash consistency、immutable timeline、exact-version tear、restore omission、forged cursor、MOC 双写/race/high-fanout、sparse scan/index mismatch、consolidation never-resolved、浏览器跨 freshness boundary 不更新、测试 mutation 假绿与性能 harness owner backlog 混测。修复均落在原 owner 或统一 composition boundary，没有读取时过滤、异常吞掉或阈值放宽。
- `pnpm typecheck`、四 package build、`git diff --check` 与 bundle 7/7 PASS；Control Center initial graph 440,595 bytes raw / 137,585 bytes gzip。`pnpm test` 串行复验：Connector 73/73、Core 757/757、Control Center 117/117，共 947/947。一次与完整 mutation 门并发的 Connector 文件轮转测试触发原 5 秒超时；不改阈值，独立原测试 575ms 通过，随后完整聚合原阈值通过。
- `pnpm check:p1-global-invariants`：静态自测 21/21；P2 adverse 41 个 executable files，Core 322 + Web 19；61/61 mutations killed。最终 358 production files / 1487 imports / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line production file；active migration `0001`—`0021` 连续。
- Chromium 53/53（单 worker，无 retry/skip）。P2 quality：10k MOC projection 89.78ms、page p99 0.0846ms、event-loop lag 0.9257ms。200k Hive 完整重跑：cold p95 4.651s，pan p99 24.12ms，remote tile p99 20.27ms，100k star p99 26.61ms，incremental p95 14.73ms；正式 browser 4/4、4096→512 consolidation 3.086s、10k vector/100k lexical、backup/Source/Context/projection 均通过原预算。
- 性能 aggregate 首轮 Context worker-recovery 出现一次 `UNAVAILABLE`，未改代码/门限后按同一完整 Context 文件隔离重跑通过（normal p99 17.708ms、recovery 1503ms、RSS 79MB）。Hive 的两次 remote tile p99 约 33ms 根因是测试在 Workshop 仍消费 200k quality receipts 时提前测 hot tile；测试改为通过真实 Workshop GET readiness 等待同一 owner chain 收敛，没有删 receipt、直 seed 投影、缩 corpus 或提高 30ms 门，随后完整 200k 分母通过。因此本切片记录为“所有正式性能组件在根修 harness 隔离后通过”，不冒充一次未中断的 aggregate PASS。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。P2-03E 尚未开始，本轮到此停止。

## P2-03E：Cognition 里程碑审核与批量根修

standing：`P2_03E_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0022 / CONNECTOR_V13`

### 冻结分母与归属裁决

- 本切片先冻结 P2-03A—03D 的 owner→consumer→schema/restore→HTTP/Web→crash/restart/lease/retry→乱序/重放/foreign ID→撤权/删除/head drift→equivalence/performance/mutation 全分母，再统一修复；未按“发现一个修一个”推进。
- 三项点名缺陷均是 **P2-03D-origin、P2-03E-delivered**：P2-03D quality store 复制了仓内 canonical JSON 算法，形成第二 owner；ReadModel maintenance 只核对 workId、未在 participant 本层核对 ownerId；中央 session refresh 的旧响应可覆盖命令后的新快照。P2-03D 的历史提交不改写，修复、回归证据与 milestone closure 归 P2-03E。
- 同批深挖另确认一个共同 model-receipt 根因：interpretation consumer 只按 round 取值而未绑定 exact successful modelCallId；apply 已持久成功输出后若崩溃并进入 retry，旧路径会再次远程 egress。两者作为同一个“成功模型回执不是唯一可恢复事实”根因一起修复。

### 根修与删除账

- canonical JSON 算法迁至唯一 `support/canonical-json.ts` owner；quality、backup、export 只调用该 owner 并保留各自 typed error mapping。P2-03D 重复实现及旧 composition 文件在同一切片删除，无兼容分支、转发文件或废弃注释。
- migration `0022_cognition_model_receipt_binding.sql` 在升级前拒绝既有 operation/round replay、call-kind 错绑和 foreign/non-success interpretation；新 schema 以 unique index 与 immutable binding trigger 强制一 round 一 receipt、interpretation 精确绑定同一 successful call。三个 Cognition consumer 统一读取 exact successful output；apply crash/restart 复用该成功回执进入 applying，不再次调用远程模型。
- ReadModel maintenance 在自身 `validateIdentity` 同时验证 ownerId 与 workId；中央 durable runner 保留对全部 participant claim 形状的调度边界校验，但不替代 owner-local 合同。
- Control Center 单一 Session owner 用单调 epoch 裁决 refresh、cache reconciliation、命令回执和 load-more；命令后的新状态不会再被旧 refresh 成功或失败覆盖。直接写 session 的 diagnostics 也纳入同一合同，没有组件级 timer、第二 session owner 或临时 wrapper。
- exact model output 查询下沉到 SQLite `(operationId, modelCallId)`，不加载整个 operation 的历史 interpretations 再后置过滤。被替代的 round-only consumer、重复 canonical owner 与旧文件均已归零。

### 反向证据与正式门

- 红灯证据先于根修：foreign-owner runner claim 曾进入 execute；ReadModel foreign owner 本层未拒绝；非 ASCII canonical key 使用 locale 排序；同一 operation/round 可插入第二 receipt；foreign operation/round interpretation 可落库；apply crash/retry 产生第二次远程请求；真实 DOM 时序中旧 refresh 把命令后的 `zh` 覆盖回 `en`。修复后均由行为测试和 mutation 反向证明。
- `pnpm test`：Connector 73/73、Core 763/763、Control Center 119/119，共 955/955；四 package build、strict typecheck、bundle budget 7/7 与 production file-size ratchet 通过，initial graph 440,778 bytes raw / 137,606 bytes gzip。
- P2 adverse 行为门：44 个 executable files，Core 339 + Web 24；70/70 mutations 从隔离副本逐项被真实测试杀死。global invariants 自测 21/21；最终静态树为 358 production files / 1489 imports / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line production file，active migration `0001`—`0022` 连续。最终 Chromium 53/53，单 worker、无 retry/skip。
- 正式 `pnpm test:performance` 一次完整通过：2/8 GiB backup、10 MiB/300k Source 与 50k cascade、Context deadline/recovery、250k projection、200k Hive、Chromium cold/hot/字节/DOM/长任务/1000 项键盘与 axe，以及 P2 consolidation/hybrid/quality 全部保持原 corpus 与原阈值。10k MOC projection 76.44ms、page p99 0.0863ms、event-loop lag p99 2.67ms；没有缩 corpus 或抬阈值。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片 P2-04A 在本记录点尚未开始。

## P2-04A：RetrievalEligibilitySnapshot 与统一 selector

standing：`P2_04A_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0023 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：Context 必须先从 UserControl、DataLifecycle、SourceEvidence 与 Cognition current truth 在同一 evaluated-at 冻结 exact eligible relation；lexical、vector 与 accepted-relation expansion 只能消费这一个集合。trace 必须解释 eligibility 拒绝、每条 lane 的使用/降级原因；Context commit 与 global Search display 前都从 canonical owners final recheck。
- owner/consumer：Context 继续唯一拥有 eligibility snapshot、selector、trace 与 ContextPack；DataLifecycle、UserControl、SourceEvidence、Cognition 继续拥有 grant/delete/readability/current-head/time/influence/delivery-exception 真值；sqlite-vec、FTS、relation projection 和 Search 都只是同一 selector 的受界 consumer。P2-04B Reranker、P2-04C EvidenceSpan packaging 与 P2-04D Evidence Answer 均未提前实现。
- 裁决：对 P2-02D selector 做有界原位重构，不建立第二 selector、post-filter、请求级权限缓存或兼容 wrapper。一个 readonly SQLite transaction 形成 snapshot 和三条 lane；所有候选、watermark、digest 与 rejection count 来自同一 eligibility SQL owner。

### 实现、migration 与删除账

- migration `0023_retrieval_eligibility_snapshot.sql` forward-only append：原位重建历史 retrieval trace，保留旧 content-free facts，并加入 snapshot digest、global deletion watermark、四类 rejection count、lexical/relation lane facts和 vector `DISABLED_CAPACITY`。历史行诚实标 unavailable；trigger 禁止 live row 缺 snapshot facts或伪装 historical。
- canonical eligibility decision 只保留一份，稳定优先级为 `DELIVERY_DENIED → INFLUENCE_NOT_RETRIEVAL → NOT_YET_EFFECTIVE → TEMPORALLY_EXPIRED → ELIGIBLE`。worker 在一个 readonly transaction 中形成 exact member relation、owner/context/global-deletion watermarks 与 SHA-256 digest；lexical、vector 和一跳 active accepted-relation expansion 全部从同一 relation 读取，关系扩展要求 seed/target 均 eligible、状态 ACTIVE、结果 deterministic 且受界。
- Context final commit 同事务重验 global deletion、当前 receiving-Agent exact grant、owner/context watermark 与全部 selected current eligible heads；global Search 同时重验 owner/context/global-deletion watermark 和结果 refs。exact Agent grant 不再被错误要求“创建于当前全局 permission generation”；无关 grant-set 变化不会撤销仍有效的 exact grant，global generation fence 仍单独生效。
- vector store 的既有 16 MiB eligible-set byte cap 继续是唯一容量 owner；新增 typed `CognitionVectorQueryCapacityExceeded`，selector 只把该类型降为 `DISABLED_CAPACITY`，其他错误不吞掉、不误报 stale。wire 使用单一 retrieval-trace schema；live Search 必须携 live snapshot，历史 Context 才允许 historical trace。UI 精确显示 vector 容量降级且说明 lexical+relation 仍可用。
- 同切片删除：旧重复 eligibility query skeleton、live Search 的 historical/null trace 兼容面、vector count 第二上限与泛异常吞并、exact grant generation 错误耦合、重复 wire trace schema均已归零。没有 direct Cognition FTS bypass、post-filter ANN、第二 selector、fallback、临时 wrapper、TODO/FIXME/HACK、废弃注释或孤岛测试。

### 完整审核与批量根修

- 先冻结全部 findings 后一次处理：eligibility SQL skeleton 重复；Search 缺 context watermark fence；live Search wire 可携 null/historical trace；vector capacity 被误标 stale 且存在第二 count bound；Context final recheck 混淆全局 generation 与 exact grant 自身 generation；Search deletion drift 与四类 rejection count 的行为证据缺口。
- 另删除两条调查中发现但未进入最终实现的错误路线：把 100k eligible set 跨 IPC 完整 JSON roundtrip 会突破 5 秒且复制无必要数据，改为 owner 内 exact relation；把 source-specific deletion generation 与 snapshot global deletion watermark直接比较语义错误，改为各自 owner 的独立 fence。没有延长 timeout、放宽预算或增加补丁层。
- invariant 静态 parser 曾把 exact grant query 与全局 generation check 的语句顺序偶然绑定；已改为分别验证两项真实合同，没有为了门禁重排生产代码。

### 验证（2026-08-16，本地隔离环境）

- `pnpm typecheck`、四 package build、`git diff --check` 与 bundle checker 7/7 PASS；initial graph 442,864 bytes raw / 138,155 bytes gzip，仍低于 450 KiB raw / 140 KiB gzip 冻结门。
- `pnpm test`：Connector 73/73、Core 770/770、Control Center 119/119，共 962/962。
- `pnpm check:p1-global-invariants`：静态自测 21/21；P2 adverse 44 个 executable files，Core 340 + Web 24；80/80 semantic mutations 在隔离 baseline 先绿后逐项被真实测试杀死。最终静态树 359 production files / 1491 imports / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line file。mutation 覆盖 grant-generation 语义、Search context/deletion fences、capacity typed classification 与 live Search historical spoof。
- `pnpm test:e2e`：Chromium 53/53（约 4.9m，单 worker，无 retry/skip）。真实 DOM、权限/删除/Session、三阅读面、设置、a11y、布局与缩放分母全部保持。
- `pnpm test:performance:p2-hybrid` 最终代码两次实测均通过：10k vector + 320 relation fanout 451/476ms，100k lexical 1165/1261ms。正式完整 aggregate 从头运行时先通过 2/8 GiB backup（2 GiB backup p95 5.63s、restore p95 3.48s；8 GiB 22.56s/12.93s），随后 Source cold event-loop p99 一次为 80.81ms，超过原 75ms 门并使 aggregate 诚实退出；未改代码、corpus、阈值或断言，隔离重跑同一完整 Source 文件为 cold/hot p99 55.05/51.41ms，并完成 300k exact-index p95 5.94s、Sources projection p95 23.04s、联合链 29.99s、32 并发 quote p95 81.66ms、cascade preview p95 281.52ms/confirm p95 1.027s。中断点之后的 Context、250k projection、200k Hive、Chromium 4/4、P2 consolidation/hybrid/quality 全部通过原 corpus/阈值；没有标题过滤、final projection seed、缩 corpus 或提高阈值。本记录因此不冒充一次未中断 aggregate PASS，同时确认所有正式组件在原门下闭合。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片 P2-04B 在本记录点尚未开始。

## P2-04B：remote Reranker

standing：`P2_04B_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0024 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：Context 的既有 eligible/pre-rerank order 是唯一输入；remote Reranker 只能在独立 active RERANKER profile 与 exact RERANK grant 下重排受界前缀，不能扩大集合、改变 eligibility、建立 provider fallback 或第二 ranking owner。query/text 是唯一可出域内容，所有真实 identity、grant、watermark、deletion 与 provenance 只留本地。
- owner/consumer：Context 继续唯一拥有 selector、deadline、final recheck、InputCut digest 与 trace；Reranker adapter 只校验一个 OpenAI-compatible wire 并返回 request-local alias order。Context 与 global Search 共用同一 selector；Settings 是 profile/smoke/activate/grant consumer，Search UI 是降级解释 consumer。
- 裁决：原位扩展 P2-04A selector，并把旧 LLM/Embedding 成对 HTTP/client/card 分支重构为一个 role descriptor/typed client/card。删除 `ModelRoleUnsupported`、`ModelRoleUnavailableCard` 与旧 role-specific client 方法，不保留 wrapper、兼容路由、双读或双写。

### 实现、migration 与删除账

- migration `0024_remote_reranker.sql` 开放 `{kind:'RERANKER', candidateLimit:1..100, timeoutMs:1000..120000}`，修复仍 granted 且可重建 vector generation 的 exact grant generation，revoked generation 保持 stale；同表重建把 rerank count/state/canonical receipt 并入 immutable retrieval trace，旧 trace 只标 `UNAVAILABLE_HISTORICAL`。
- synthetic smoke、真实 rerank 与 grant hint 共用一个 role→purpose owner；exact grant 必须唯一匹配 profile/generation/role/purpose/destination，歧义、撤权、credential/profile/capability 漂移均 fail closed。共享 HTTPS transport 继续唯一拥有 destination equality、redirect deny、deadline/abort、2 MiB response 与错误分类。
- 每次请求生成 256-bit namespace + 128-bit item entropy 的 opaque aliases；adapter 要求模型 identity、严格 envelope、完整且无重复的 exact alias set，并以 relevance score 为唯一 remote order。RerankerStage 在发送前后回到 readonly worker 重验 exact refs/owner/context/deletion/grant truth，任何 stale/deadline/typed failure 都丢弃远程结果并保持原本地顺序。
- UI 以 exhaustive state→message owner 显示 vector/Reranker 可选阶段降级；真实 DOM 时序证明 stale remote response 不覆盖新状态。旧 unavailable card、第二 candidate max、第二 alias regex、`selectedAtMs` 全量重扫、误导性的 fallback 命名与未穷尽 UI state map 均已删除。

### 完整审核、假绿根修与验证（2026-08-16，本地隔离环境）

- 全量审核先冻结后统一根修：vector grant generation 误用 use-wide generation、exact grant 歧义、pre/post recheck deadline、重复 max/alias/purpose owner、Search 降级不可见、canonical model/plugin identity 缺行为证据。canonical identity mutation 原先只读源码字符串，其中 plugin 破坏可假绿；已改为 profile exact canonical bytes 与 plugin JSON 键序不变性的真实输出测试，静态测试只保留第二 owner/旧路径归零。
- 96 条 mutation case 使单脚本达到 847 行时，没有登记豁免或抬 800 行门；按职责拆为 735 行 case 清单与 129 行隔离 materialize/build/run/restore engine，并用完整 mutation 门证明执行语义未变。
- `pnpm test`：Connector 73/73、Core 796/796、Control Center 125/125，共 994/994；strict typecheck、四 package build、bundle checker 7/7、production/validation 800 行硬门与 `git diff --check` 均通过。initial graph 445,460 bytes raw / 138,888 bytes gzip，原 450 KiB/140 KiB 门未提高。
- `pnpm check:p1-global-invariants`：静态自测 22/22；P2 adverse 44 个 executable files，Core 340 + Web 25；96/96 mutations 在隔离 baseline 后逐项被真实测试杀死。最终静态树 364 files / 1519 dependency edges / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line file；active migration `0001`—`0024` 连续。
- `pnpm test:e2e`：Chromium 55/55（5.1m，单 worker，无 retry/skip）。`pnpm test:performance` 一次未中断完整通过：2/8 GiB backup、10 MiB/300k Source、10k cascade、Context deadline/recovery、250k projection、200k Hive、Chromium 4/4、P2 consolidation/hybrid/quality 均保持原 corpus 与阈值；P2 hybrid 为 10k vector 477ms、100k lexical 1289ms。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片 P2-04C 在本记录点尚未开始。

## P2-04C：Cognition → exact EvidenceSpan packaging

standing：`P2_04C_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0025 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：Reranker 后的每个 Cognition candidate 必须回到实际 SourceRevision/EvidenceSpan；snippet、statement 截断和 DisplayCache 都不能充当 evidence。delete、current-head、source-revision 或可读性 drift 使整个 child stage stale；ContextPack commit 与 Search result 必须在同一 owner snapshot 内完成最终复核。
- owner/consumer：Cognition 继续唯一拥有 current head 与 immutable evidence links；SourceEvidence 继续唯一拥有 exact span、quote、坐标、hash、Source lifecycle 与 content readability；Context 只拥有无正文的冻结收据与组合时序。Context 与 global Search 共用一个 stateless `ContextEvidencePackager`，UI 通过既有 Source Inspector 打开精确 span。
- 裁决：删除 Context 的 `inspectContextCandidate` 单条补读与 Search 的 `substr(revision.statement...)` 第二 materialization；不在 Context、Search、wire、UI 或 SQLite 复制 quote，不建立第二 evidence owner、兼容读或临时 wrapper。SourceEvidence 的 bounded exact-read helper 是唯一批量 transport owner。

### 实现、migration 与同切片清理

- `0025_context_exact_evidence_packaging.sql` 为 item 增 `PACKAGED | UNAVAILABLE_HISTORICAL`，旧 pack 默认诚实不可用；normalized receipt 冻结 span/source-revision/source identity、revision/fragment、link/evidence role、byte/line coordinates 与 quote hash，不保存 quote。新 live item 必须显式 PACKAGED，insert trigger 对照 Cognition link 与 SourceEvidence canonical facts，收据与 availability state 均不可变。
- packager 批量读取 Cognition current heads/links，再以每批最多 100 个 span 调用 SourceEvidence；重复 candidate/link、缺失/额外/重复返回、source-revision mismatch、不可读 span、空证据或单 candidate 超 100 均 fail closed。Context prepare 使用收据，commit 在事务内重新打包并逐字段比较后再做 eligibility final recheck；Search 在同一 readonly transaction 内复核 owner/context/deletion watermark、canonical eligibility count 与 exact packaging。
- frozen explanation 与 Search wire 共用一个 exact-span schema；live item 必须 1—100 个收据，历史 item 必须 0 个。Context Inspector 的真实 DOM 点击把 `sourceId + evidenceSpanId` 交给既有 Source Inspector，后者由 Source owner 精确读取与聚焦；Search 只显示 exact span 数，不把列表摘要伪装正文。
- 同切片删除：旧 Cognition inspection port/implementation、Context 的 inspection fallback、Search 的 statement SQL materialization、prepared pack 的手写 sourceIds、重复 wire max 与硬编码 UI 文案均已归零。i18n 与 P2-04C mutation cases 按既有主题清单拆分，使主文件分别回落至 796/737 行；没有废弃注释、孤岛、compatibility 分支、fallback、wrapper 或新 SCC。

### 完整审核、假绿根修与验证（2026-08-16，本地隔离环境）

- 全量审核先冻结后统一根修：两阶段 exact read 的 owner 边界、receipt 完整性/历史诚实性、commit/Search 原子性、quote 泄露、wire 第二上限、UI exact navigation、文件封顶债务与真实 consumer 证据。Search 原测试用手写 packager 桩，绕过 packaging 的 mutation 仍可假绿；已改为真实 SQLite Cognition + SourceEvidence + packager 组合，并新增选择后 content removal → `INDEX_STALE`，未改 mutation 判定或加例外。
- `pnpm test`：Connector 73/73、Core 809/809、Control Center 127/127，共 1009/1009；strict typecheck、四 package build、bundle checker 7/7、Control Center exact-links 文件 100% coverage、800 行硬门与 `git diff --check` 通过。initial graph 447,991 bytes raw / 139,702 bytes gzip，原预算未提高。
- `pnpm check:p1-global-invariants`：静态自测 22/22；P2 adverse 44 个 executable files，Core 340 + Web 25；104/104 mutations 在隔离 baseline 后逐项被真实测试杀死。最终静态树 368 files / 1537 dependency edges / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line file；active migration `0001`—`0025` 连续。
- `pnpm test:e2e`：Chromium 55/55（5.1m，单 worker，无 retry/skip）。`pnpm test:performance` 一次未中断完整通过原 corpus/阈值：2/8 GiB backup、10 MiB/300k Source、10k cascade、exact Context、250k projection、200k Hive、Chromium 4/4、P2 consolidation/hybrid/quality。接入真实 SourceEvidence + packager 后 Context normal p50 19.22ms / p95 20.59ms，timeout replacement 1503ms；未缩 corpus、抬阈值或直 seed 最终投影。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片 P2-04D 在本记录点尚未开始。

## P2-04D：Evidence Answer qualification

standing：`P2_04D_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0026 / CONNECTOR_V13`

### 分母、owner 与重构裁决

- requirement：所有 Search/Context 先保留 evidence-list-only；只有当前 LLM profile、精确 `EVIDENCE_ANSWER` 远程 DataUse grant、当前执行 retrieval mode 与冻结 human-labeled benchmark qualification 同时有效时，才把已打包 exact span 的 opaque alias + quote 发给唯一 Evidence Answer adapter。每个 claim 必须引用本次返回的 exact span；证据不足只能结构化 abstain。
- owner/consumer：Context 的 `EvidenceAnswerStage` 是 answer/qualification/binding/currentness 唯一 owner；SourceEvidence 仍独占 quote 与 span 真值，Cognition 仍独占 current head/links，DataLifecycle/UserControl 分别独占授权与 profile。ContextPack、global Search、HTTP、Settings 与 UI 只消费同一 typed contract；canonical JSON 继续只由 `support/canonical-json.ts` 实现，不复制第二算法。
- 裁决：qualification 是 content-free、按 adapter/model/prompt/schema/packaging/serializer/validator/renderer/retrieval policy 与实际 vector/reranker binding 冻结的条件事实，不是授权、trust/verifier 或第二状态机。mutable alias 必须有 provider artifact fingerprint 且 24h 到期；immutable revision 不伪造过期时间。任何 profile/artifact/grant/evidence/retrieval drift 均在 outbound 前或最终提交前降级为明确 evidence list，不换 provider、不走兼容路径。

### 实现、migration 与同切片清理

- `0026_evidence_answer_qualification.sql` 为 live retrieval trace 增加 actual vector execution receipt，并把旧 live trigger 原位升级为唯一综合 trigger；新增 immutable、content-free qualification receipt 与 ContextPack 的 ANSWER/ABSTAIN/list-only receipt/claim/citation 结构。历史 pack 明确 `UNAVAILABLE_HISTORICAL`，qualification 最新项按单调 sequence 而非时间/UUID 选择，claim citation 必须属于同一已打包 pack。
- OpenAI-compatible adapter 只发送 opaque alias、question、exact quote 和 bounded retrieval mode；标准 provider envelope 的未消费 metadata 可存在，但被消费的 model/content/output/citation 仍严格校验。真实内容调用在凭证读取等异步边界后立即复核完整 executed binding、精确 grant 与 owner snapshot，返回后再次复核；credential 缺失/失败、预算、qualification、模型失败与 stale 各自保留精确降级原因。
- global Search 与 Context 共用 stage 和 exact packager；Search 在返回前重新读取/打包 owner snapshot，Context 在 commit transaction 内再次验证 qualification/grant 与 citations。UI 显示 answer/abstain/精确 list-only reason，citation 打开既有 Source Inspector；Settings 将 interpretation/consolidation/evidence-answer grants 分开，并将 qualification 与真实内容授权分开。
- 同切片删除/归零：重复 answer/status schema、第二 live trace trigger、旧通用 grant 文案、任何 persisted quote、手写 canonical JSON、旧 refresh 可回写路径和无效测试桩均不存在；中央 Search 与 profile qualification 两个异步读均以 AbortSignal + terminal guard 拒绝旧响应。bounded qualification matrix 为有限迭代，无递归、动态自调用、新 SCC、compatibility branch、临时 wrapper 或孤岛 owner。

### 完整审核、根因批修与验证（2026-08-16，本地隔离环境）

- 审核先冻结完整 owner→consumer→test 分母，再一次成批根修：Search wire 嵌套错误、历史 vector receipt 诚实性、同毫秒 qualification 排序、重复 schema owner、伪 late-result 测试、UI 隐藏降级原因、执行 mode/receipt 绑定、标点查询 500、标准 provider envelope 误拒绝、credential 异步边界撤权、credential failure 泄漏、status 组合不变量、双 live trigger、profile refresh 旧响应、死 i18n、qualification matrix 绑定漂移、answer egress 前 vector/reranker binding 漂移，以及 P1R-06 静态门把原子提交值硬编码为旧 `prepared`、无法识别同事务 stale-answer 降级值的假红。最后一项没有倒退生产代码迎合门：门改为验证同一 `current` 值依次贯穿 final recheck、persist 与 AgentRuntime committer，并新增 persist/committer 值错配及异步拆事务 mutation。每项均修在 canonical owner，没有用旁路或放宽断言掩盖。
- 双仓同步门随后暴露第 19 项治理根因：`p2-standing-consistency-lib.mjs` 把上一切片 `04C/0025/v13` 固化成 manifest 之外的第二状态 owner，导致 manifest 正确推进后仍假红。没有把常量叠补成 `04D/0026`；已删除全部 per-slice standing 常量，由 manifest 的 current slice/migration/Connector 派生唯一 canonical standing，再分别核对 manifest 内部投影、产品 HEAD、连续 migration、真实 Connector 常量和所有当前文档。测试增加未来 slice/migration/Connector 无需改 gate 的证明，以及 manifest phase/product_source/runtime contract drift 反例。
- `pnpm typecheck` 与四 package build PASS；`pnpm test`：Connector 73/73、Core 838/838、Control Center 134/134，共 1045/1045。真实测试覆盖 HTTP session/CSRF + qualification composition、DB trigger/读回 corruption、exact grant/revoke/profile/artifact/vector binding drift、late owner result、opaque citation、标准 provider envelope、Context commit/Search final recheck、Source Inspector navigation、中央 Search 与 profile refresh DOM 时序。
- `pnpm check:p1-global-invariants`：静态自测 22/22；P2 adverse 44 个 executable files，Core 340 + Web 27；104/104 mutations 在隔离 baseline 后逐项被真实测试杀死。最终静态树 376 production files / 1585 imports / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line file；`atomicOwner` 与其他 Context 合同项全部为真。全量套件内 `import-cycles`、production 800-line hard gate、Evidence Answer ownership boundary 与 `git diff --check` 亦通过；新生产文件最大 538 行。P2-04E 将在本切片已闭合的实现上继续执行 redirect/body replay、deadline/cancel/cost、unsupported claim/citation tamper/no-answer、a11y/performance 与 P1 全回归，不把这些里程碑门伪记为 04D 已完成证据。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、内存 credential broker、synthetic benchmark/input 与本地 mock transport；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，也未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片 P2-04E 在本记录点尚未开始。

## P2-04E：Evidence retrieval 里程碑审核与批量根修

standing：`P2_04E_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0026 / CONNECTOR_V13`

### 冻结分母与重构裁决

- 审核先冻结 P2-04A—04D 的 owner→consumer→真实责任链→adverse/mutation→DOM/a11y→performance→P1 回归完整分母。确认七类产品/验证问题：取消身份未贯穿 HTTP 到全部 remote child stage；`inputBudgetTokens` 未形成 outbound hard gate；adverse 与 mutation 分母停在旧切片；Evidence Answer UI 存在 wire schema 不可能触发的死分支且缺每 owner coverage；grant E2E 断言未证明命令后状态；缺真实 Evidence Answer DOM/a11y 与本地 100-span 性能 workload。
- 继续深挖后确认三个共同根因：请求取消没有单一 request identity；模型输入估算与远程序列化没有共同 owner；性能 aggregate 与 mutation runner 手工维护文件清单，形成验证分母第二 owner。裁决为原位重构这些 owner，不给各 stage 增加默认 signal、wrapper、fallback 或静态名单补丁。
- 成本门在当前蓝图和生产合同中没有 usage/pricing consumer，明确记为不适用；不为“看起来完整”建立空字段或第二计费状态。输入预算是 provider-independent 的本地近似硬门，不冒充 provider billing token 数。

### 根修、删除账与真实责任链

- HTTP 为每个请求建立唯一 AbortSignal，并只在客户端断开或响应异常关闭时取消；同一个 signal identity 原样贯穿 connector route、LocalAgentGateway、ContextExchangeCoordinator、AgentRuntime、Context selector、Hybrid、Embedding、Reranker、EvidenceAnswerStage 与 GlobalDiscovery。持久化 `PreparedContextPack` 不保存运行时 signal；没有 child controller、默认 signal 或兼容 overload。
- `support/model-token-estimate.ts` 成为唯一输入估算 owner；Cognition planning 与 remote transport 共用它。transport 先序列化一次，再对同一 UTF-8 body 执行预算硬门并发送该 body；LLM/Evidence Answer 传当前 profile budget，未定义该角色预算的 Embedding/Reranker 显式不适用。旧 Cognition 私有常量/算法已删除。
- 性能 aggregate 从 package scripts 自动派生全部 `test:performance:p2-*` child，并拒绝缺失、重复或未知 child；mutation runner 自动发现目录内每个 `.mjs` 并要求统一 `mutations` export。两处手工清单第二 owner 已删除，新增 P2 child 或 mutation 文件无需修改另一份总表。
- Evidence Answer UI 删除 wire schema 永远不可达的 invalid-citation 分支；每 owner coverage 为 100%。grant E2E 改为点击精确授权动作并证明该动作消失，未放宽 991 行 ratchet。新增真实 DOM Evidence Answer + axe 路径、100-span 本地 packaging/answer 性能，以及 route→gateway→coordinator→runtime→Context→remote stage→HTTP disconnect 的取消 identity 行为与 mutation 证据。

### 完整验证（2026-08-16，本地隔离环境）

- `pnpm typecheck`、四 package build 与 `git diff --check` 通过；`pnpm test` 为 Connector 73/73、Core 847/847、Control Center 134/134，共 1054/1054。initial graph 459,327 bytes raw / 142,704 bytes gzip，原 bundle 预算未提高。
- `pnpm check:p1-global-invariants`：静态自测 22/22；P2 adverse 63 个 executable files，Core 434 + Web 37；132/132 mutations 在隔离 baseline 后逐项被真实测试杀死。最终静态树 377 production files / 1587 dependency edges / 129 workspace edges / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line file；migration `0001`—`0026` 连续。
- `pnpm test:e2e`：Chromium 56/56（约 5.1m，单 worker，无 retry/skip），新增 Evidence Answer DOM/axe 与真实 grant 状态断言通过。`pnpm test:coverage` 通过，EvidenceAnswerResults 每 owner 100%。
- `pnpm test:performance` 一次未中断完整通过既有 2/8 GiB backup、10 MiB/300k Source、10k cascade、Context deadline/recovery、250k projection、200k Hive、Chromium 4/4、P2 consolidation/hybrid/quality 全分母；新增 100-span Evidence Answer 本地 workload 15ms。未缩 corpus、提高阈值或 seed 最终 projection。

### 未改变的外部边界

- 全部证据使用临时 data-dir/SQLite、隔离 credential broker/CODEX_HOME、synthetic input、test TLS server 与本地 Chromium；未读取真实用户内容，未修改当前 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，也未调用真实远程模型处理用户内容。
- actual reset、macOS-real、Windows-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍未执行并保持独立授权边界。下一依赖切片 P2-05A 在本记录点尚未开始。

## P2-05A：开放 Agent registry 与 Codex 完整纵切

standing：`P2_05A_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0027 / CONNECTOR_V13`

### 冻结分母、审核发现与重构裁决

- 开工前冻结 catalog/registry、surface capability evidence、native history discovery/read/import、DataUse、Control Center、POSIX/Windows、v13 保留边界、性能与 mutation 的完整 owner→consumer→adverse 分母。一次审核共确认十四类问题：shared UI 存在 Codex literal；adapter 自报能力可冒充 catalog evidence；Desktop-only 被混为 TUI；history InputCut 缺 content digest/bytes 与 exact grant generation；range discovery 为 O(n²)；app-server list 只读性与完整性不足；rollout 存 symlink/replace race；app-server process tree 清理不完整；snapshot cache 可达 512 MiB；UI 50×100 并发且无界；history permission summary 缺失；Windows 路径是假 marker 验证；`native-tui`/`tui` 命名漂移；Agent performance/mutation 分母缺失。
- 共同根因是 Agent 目录、能力证据、history owner 与平台生命周期仍被旧 Codex 专用 composition 分散持有。裁决为在 canonical UserControl catalog/registry、SourceEvidence history、Codex adapter/process 与 descriptor-driven UI 上做有界原位重构；不增加万能 adapter、compat wrapper、fallback、第二状态 owner 或九路 switch，也不提前切 vNext。
- 审核末轮又冻结 rollout inventory 目录身份，发现“readdir 后、逐项 pin 期间父目录可被替换”的同名文件竞态；已在 canonical reader 增最终父目录 identity check，并以确定性目录替换反例与 mutation 固化。没有用路径字符串复查或忽略错误掩盖根因。

### 交付、删除账与真实责任链

- UserControl 以开放 text `AgentTypeId`、build-time `SupportedAgentCatalog` 和 `AgentProviderRegistry` 分离产品证据与 adapter observation；registry 拒绝 catalog 未声明 surface、缺 capability evidence、重复 descriptor/evidence。共享 Core/UI 不含 Codex 行为分支。
- Codex 完整纵切使用 CLI/TUI 0.147.0 的正式 capability evidence；Desktop-only 明确 unsupported。原生 session 是 app-server `thread/list(useStateDbOnly:true)` 与官方 `sessions`/`archived_sessions` rollout 的去重并集，detail 优先官方 `thread/read`，只在该原始接口不可用时读取同一官方 rollout，不读取私有聊天数据库、不猜日志、不以另一个 Agent fallback。
- rollout 读取拒绝 symlink、非 regular file、目录/entry/file identity drift、重复 session identity、无界 entry/bytes、非法 UTF-8/JSON/schema；app-server 使用 POSIX process group 与 Windows process tree 关闭，64 MiB byte-bounded LRU 替代 512 MiB snapshot 上限。Windows x64/ARM64 workflow 安装真实打包 Sapilume plugin/hook 到隔离 profile 并执行真实 lifecycle，不再以 marker 文件伪造通过。
- `0027_conversation_history_discovery.sql` 为 history read 建独立 permission，stream/range 固化 reader/surface/version/capability、grant id/generation、content SHA-256/bytes、单调 observation generation 与查询索引。SourceEvidence 在任何写入前完成全操作 read、内容校验及授权 final recheck；同尺寸内容漂移、在途撤权或 generation 漂移均零部分写入。
- Control Center 的 Agent 目录、能力、授权和 history selector 全部由 descriptor 驱动；history permission 独立汇总，detail 只读取选中 session，range 以 5,000 项真实分母虚拟化。Agent inspector 与 discovery client 按需加载，startup graph 降到 448,503 bytes raw / 139,386 bytes gzip，未提高既有预算。
- 同切片删除旧 `connector-routes`、shared-Core Codex catalog/plugin/gateway/session watcher/probe/gap owner、旧 conversation history section、重复 session-end observation、过期 compatibility tests 与失真 Windows marker 路径；删除后没有 live second owner、compat/fallback/wrapper、废弃注释、TODO/FIXME/HACK 或孤岛 production import。Connector v13 producer/consumer 保持单轨，P2-05B 才允许原子切 vNext。

### 完整验证（2026-08-16，本地隔离环境）

- `pnpm test` 在最终代码树通过：Connector 73/73、Core 902/902、Control Center 148/148，共 1123/1123；四 package build、strict typecheck 与原 bundle 门同步通过。Core 中 6 个 skip 仅为 3 个平台限定文件：真实 app-server opt-in、Windows-only probe/process/lifecycle；没有业务 skip、retry 或弱化断言。
- `pnpm check:p1-global-invariants`：静态自测 22/22；P2 adverse 89 个 executable files；159/159 mutations 在隔离 baseline 后逐项被真实测试杀死。最终静态树 397 production files / 1676 dependency edges / 138 workspace edges / 0 SCC / 0 Project / 0 GET write / 0 live legacy / 0 cognition inheritance / 0 >800-line file；migration `0001`—`0027` 连续。
- `pnpm test:e2e`：Chromium 58/58，单 worker、无 retry/skip；Agent catalog、descriptor UI、授权、session/range、original import、5,000 range 虚拟窗口与现有产品串联通过。`pnpm test:coverage` 全量通过，Core 85.11% statements / 77.70% branches / 87.92% functions，Agent directory/inspector owner coverage hard gate 生效。
- `pnpm test:performance` 一次未中断完整通过既有全部 P1/P2 责任分母及新增 20,000 history / 500-page Agent workload；未缩 corpus、提高预算或 seed 最终 projection。隔离 `SAPILUME_ALLOW_CODEX_APP_SERVER_REAL=1` 的真实 Codex 0.147.0 app-server 读取 1/1 通过。

### 未改变的外部边界

- 全部产品验证使用临时 data-dir/SQLite、isolated CODEX_HOME/credential broker、synthetic history、local Chromium/test server；没有读取真实用户正文，没有修改当前用户 Agent profile/hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，也没有调用真实远程模型处理用户内容。
- Windows x64/ARM64 实现与 remote CI workflow 已写入并由静态、跨平台单测和 mutation 约束，但本地不是 Windows，workflow 本轮未在远端执行，因此 Windows-real 仍 pending。actual reset、macOS-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 同样未执行并保持独立授权边界。下一依赖切片 P2-05B 在本记录点尚未开始。

## P2-05B：Claude Code 完整纵切与 Connector v14 原子切换

standing：`P2_05B_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母、根因裁决与同切片删除

- 冻结 Claude Hook/transcript/history/Context、Codex 既有 v13 consumer、SourceEvidence continuity、诊断投影、payload budget、Control Center、macOS/Windows adapter 窄口、E2E、性能与 adverse/mutation 的 owner→consumer 分母。审核先找全后确认共同根因：v13 的 Codex 专有 bridge owner 无法承载第二真实 adapter，跨路径文件读写各自实现且存在 symlink/TOCTOU 边界，Context final commit 没有复核 grant generation，cursor/gap 只停在 transient envelope。
- 裁决为一次性提取无业务状态的 `agent-connector-bridge` 与 v14 common wire；Core 继续唯一持有 SQLite，UserControl/DataLifecycle/SourceEvidence/Context/AgentRuntime 继续各自持有真值。没有 universal adapter、九路 switch、双读/双写、降级协议、兼容 wrapper 或第二 diagnostics/history/continuity owner。
- 同提交删除 Codex v13 core-client/diagnostics、`codex-v13-*` binding/context/ingress/routes/status 路径、旧 contract，以及依赖 catalog 顺序或全页单一 Agent 文案的 E2E。运行时没有 `internal/v1`、v13 producer/consumer、legacy connector-contract import、fallback 或已替代注释。

### 完整实现与安全/连续性修复

- Claude Code adapter 以官方 Hook 与 projects transcript owner 实现稳定 installation identity、content-free preflight、live capture、history page/read、Context injection、exact grant/revoke/delete recheck、repair/uninstall/residue 和 descriptor-driven Agents UI；Codex 与 Claude 同时使用 v14 generic routes 与 shared core client。
- `0028_p2_connector_continuity.sql` 让 SourceEvidence 的 ConnectorTurn 接收 cursor 与 typed gap（code/after-cursor）作为 durable continuity facts，并把它们纳入 idempotence；NeedsAttention 只保留无内容的投影摘要，不再覆盖或代替 owner 事实。
- no-follow descriptor I/O 成为 bridge/config/transcript/history/runtime descriptor/diagnostics 的共同安全边界：拒绝 symlink root、非 regular file、替换及同名 drift；读通过同一 fd 的 fstat/read/fstat，诊断 append 不跟随目标。Claude repair/uninstall 只删除 Sapilume command，保留同一 matcher 内的用户 Hook。
- Content-free Claude preflight 采用有界 metadata parser，拒绝授权不会 materialize prompt；wire/body 预算集中为 8 MiB，Hook/Core/contract 同一上限并覆盖 max/max+1。Core 的整机 install/repair/uninstall 当前只属于 macOS LaunchAgent composition：Windows 在 layout/installer/Agent config 之前 fail-closed，Claude Windows Hook/filesystem 窄路径由 x64/ARM64 remote-CI workflow 验证；整体 Windows lifecycle 仍属于 P2-06，未伪称已完成。
- Context 交付的 final commit 和 frozen replay 都复核 exact Context grant generation；在途 revoke 只能得到 `REJECTED`，不能保存或重放 ContextPack。Claude status 将“Hook 已配置但缺 binding”明确映射为 rebind，而不诱导用户反复 repair Hook。

### 验证与未改变边界

- `pnpm build`、`pnpm typecheck`、`pnpm test` 通过；最终全量单测为 Core 153 files / 927 passed / 3 platform-gated skips，Control Center 37 files / 148 passed，未出现 unhandled rejection。`pnpm test:performance:p2-agents` 通过：20,000-range corpus 的单个 500-range discovery page 707ms，无缩小 corpus 或阈值放宽。
- Claude/Codex 受影响 E2E 34/34 通过：真实 Chromium 覆盖 v14 双 bridge → Core → SQLite → Context 跨重启、grant/revoke、history fidelity、gap、A11y、多语言、150% zoom 与 descriptor scoped Agent action；最终全量 `pnpm test:e2e` Chromium 58/58 通过（约 5.4 分钟，单 worker、无 retry/skip）。
- 全部验证使用临时 data-dir/SQLite、isolated profiles/credential broker、synthetic transcript/history 与本地 Chromium；未读真实用户内容、未修改当前用户 Claude/Codex profile、Hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，未执行 actual reset、macOS/Windows-real、cutover、release 或 push。下一依赖切片 P2-05C 尚未开始。

## P2-05C：OpenCode 公共插件完整纵切

standing：`P2_05C_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母、根因裁决与删除账

- 开工前冻结 OpenCode 公开 plugin callback、原生 session/export history、同轮 Context、install/repair/uninstall/residue、identity、共享 gap diagnostics、Core registry/descriptor、Windows x64/ARM64 remote-CI、撤权/DeleteGeneration、并发/容量、history duplicate/replay/gap 与 P1/P2 全量回归分母。没有读取私有聊天数据库、猜日志、UI automation、managed/headless/ACP 或其它 Agent fallback。
- 一次审查后按共同根因处理：Context pending state 原先只按 session string 保存，跨同 session 并发与未消费 Context 可错配到下一轮；installer 以注释/UUID 形状误判 owner 并在未安装时创建 profile；全局 session operation 在 admission 前无界；public export 可将两个 assistant branch 制造相同 native identity；诊断文件的目录锁、临时轮转、claim rename 与路径重开可绕过 no-follow 语义。
- OpenCode plugin 现在以一个 session turn state、串行 queue、epoch 与全局有界 admission 处理 public `chat.message`/`system.transform`；每个 frozen Context 只能注入本轮，撤权、删除或 stale 结果只记录 content-free gap。旧 pending string、无 turn identity 注入、`sessionOperations` 的无界先入路径和使其假绿的串行测试均已删除。
- installer/probe 仅接受完整生成的插件 source 与 data-dir scoped deterministic identity；repair/uninstall/residue 必须同时证明两者，foreign header、另一数据目录的有效 UUID、symlink/reparse entry、partial object 都 fail closed 且保留外部对象。只读检查与卸载在插件从未安装时不创建 OpenCode profile。
- OpenCode history 只通过公开 `opencode session list --format json` 与 `opencode export <id>` 读取；shared normalized reader 令 sibling assistant branch 获得稳定且不碰撞的 native turn identity。没有第二 history owner 或 private-store reader。
- `agent-connector-bridge` 成为唯一 descriptor-anchored file owner：POSIX 以 `openat`/`O_NOFOLLOW` 从根目录逐段持有真实 directory descriptor，Windows 以 root-relative `NtCreateFile` 和 reparse-point 拒绝实现同一合同。gap writer/projection/doctor 删除目录锁、临时文件、动态 claim 与动态目录枚举，改为锁定的有界主 stream、固定安全 spill slots 与 receipt 幂等；旧生产路径及其测试假设同切片删除。

### 验证（2026-08-17，本地隔离环境）

- `pnpm check:p1-global-invariants`（22/22）、`pnpm typecheck`、`pnpm test:coverage`、`git diff --check` 全部 PASS；coverage 运行包含 OpenCode plugin/Core integration、ownership、no-profile、session concurrency/capacity、history collision 与 descriptor-anchored no-follow 对抗路径。
- `pnpm test:e2e`：Chromium 58/58 PASS（5.6 分钟）；`pnpm test:performance` 完整 PASS，保留 2/8 GiB SAPBK02、300k Source、200k Hive、250k projection、Chromium、P2 consolidation/hybrid/quality/Evidence Answer/Agent history 全分母与原阈值。关键实测：300k exact-quote p95 6.24s、200k Hive cold p95 4.94s、20k/500-range Agent history 702ms。
- OpenCode plugin 14/14 targeted tests、shared bridge 9/9 tests、Core gap projection/doctor 14/14 tests以及所有受影响 package strict typecheck 均通过；没有降低 coverage threshold、缩 corpus、加 skip/retry 或修改预算。

### 未改变的外部边界

- 全部验证仅使用临时 data-dir/SQLite、isolated profile/credential broker、synthetic public session/export 与本地 Chromium；未读取真实用户内容，未修改当前用户 OpenCode/Claude/Codex profile、Hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，也未调用真实远程模型处理内容。
- Windows x64/ARM64 implementation 与 remote workflow 已随切片写入，但本地未执行远程 workflow，Windows-real 仍 pending。actual reset、macOS-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 仍是独立授权边界；当时下一依赖切片为 P2-05D（Hermes），其完成事实见后续 P2-05D receipt。

## 2026-08-17：P2 Connector 文件 owner 闭环更正

该更正完成时 standing 未变化：`P2_05C_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`；它不是 Hermes 的预实现，P2-05D 的完成事实见后续 receipt。

### 冻结分母、根因与修复

- 先冻结 Claude Hook 的 settings/installation identity、shared no-follow native boundary、POSIX/Windows 等价实现、install/repair/uninstall/residue、isolated mutation baseline 与既有全仓回归。审核发现当前未提交的 descriptor 写入方向正确，但原地 truncate 会在写入异常中留下半份配置，并会改写 POSIX hard-link 的另一目录项；隔离 mutation runner 又只复制 TypeScript 源码、未构建 native addon，导致 baseline 在模块加载阶段失败，不能被误记为已杀死变异。
- 共享 bridge 现在以一个明确的 `replaceUtf8RegularFileNoFollow` owner 完成配置替换：从真实父目录 descriptor 创建同目录 temporary regular file、写入并 fsync 后原子替换目标 entry；它拒绝 symlink/reparse root 或 leaf，hard-link 时只替换 profile entry 而不触碰其另一目录项。写入界限为 8 MiB，使有效的 4 MiB settings 在 JSON 格式化后的扩张仍可安全写回；旧的原地 `writeFile` 路径没有保留。
- Claude installer 因此不再有第二套文件写法：invalid installation identity 既不会覆盖也不会删除；无安装 profile 的 inspect/uninstall 不创建目录；未发现 owned hook/identity 时不重写 settings。`p2-adverse-mutation-runner` 在每个隔离 scratch 内先构建 shared native addon，再构建 Core，baseline 真正加载与生产相同的 descriptor owner。

### 验证与外部边界

- `pnpm build`、`pnpm typecheck`、`pnpm test` 与 `pnpm check:p1-global-invariants` 通过；全量单测为 bridge 12、Claude connector 19、Codex connector 64、OpenCode connector 14、Core 952、Control Center 148 passed（9 个既有平台限定 skips），后者保持完整 P2 adverse 分母并实际杀死 157/157 mutations。共享 bridge 的 symlink root/file、hard-link、4 MiB settings 写入与 Claude installer 的 foreign identity/absent-profile 路径均由隔离测试覆盖；没有缩分母、添加 skip/retry 或放宽断言。
- 验证只使用临时 scratch、临时 profile/data-dir 与 synthetic 资料；未读取真实用户内容，未修改当前用户 Agent profile、Hook/plugin/MCP、Keychain、LaunchAgent 或 Windows startup。Windows source 已与 POSIX 保持同一 descriptor/atomic-replace 合同，但本地不是 Windows，Windows-real 仍 pending；actual reset、cutover、release 与 push 同样未执行。

## P2-05D：Hermes 公开 native plugin 完整纵切

standing：`P2_05D_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母、根因裁决与删除账

- 开工前冻结 Hermes 公开 native plugin hook、`sessions export` 原始 history、同轮 Context、install/repair/uninstall/residue、identity、Core registry/descriptor、Windows x64/ARM64 remote-CI、撤权/DeleteGeneration、same-session 并发/容量、CLI schema 漂移与 P1/P2 全量回归分母。没有读取 private `state.db`、猜日志、UI automation、managed/headless/ACP 或其它 Agent fallback。
- 插件只注册公开 `on_session_start`/`on_session_end`、`pre_llm_call`、`transform_llm_output`：Core 仍是 DataUse、SourceEvidence、Context、删除与 durable state 的唯一 owner。每个 native session 仅有一个有界、无持久化的 turn pairing state；同 session 的 user/Core 请求串行，assistant 回调只能消费同一 turn。容量驱逐、bridge 失败及 session end 遗留 turn 都记录 content-free gap，未保留旧 queue、第二 owner 或静默丢失路径。
- history 只调用公开 `hermes sessions export - [--session-id ...]`，严格接受 public JSONL record 的 string session id、numeric message id 与 Unix-seconds timestamp，读取可见 `content`，忽略 `api_content` 与非 user/assistant role；没有 private database reader 或 second history owner。
- plugin 目录由 Hermes adapter 单独拥有，安装前逐文件验证完整 source、绝对 packaged bridge path、data-dir scoped installation identity 与 no-follow regular-file 条件；修复拒绝 foreign/partial/reparse 对象，卸载先官方 disable 后只删除三个 exact owned files 并检查 residue。probe 严格解析官方 `hermes plugins list --enabled --user --json` 的完整对象 schema，schema 漂移 fail closed，不以 name/id fallback 伪报启用。
- 审查发现并修复三项根因：首次安装错误地把尚未生成的 plugin entry 当成运行时必需文件；同 session 并发的普通 deque 可使较晚 assistant 与较早 turn 错配；新增 contract export 未进入 Vitest source alias，focused test 会读取 stale `dist`。现在 runtime verifier 检查 packaged bridge 而不是未生成 entry；plugin 改为 per-session lock/inflight state；Hermes connector 采用同一 source alias config，旧 dist 依赖不再存在。coverage 还暴露了 installation identity 的失败分支未被实际断言，已以 real isolated Core 补齐 invalid/non-regular identity 对抗路径而非调低阈值。

### 验证（2026-08-17，本地隔离环境）

- `pnpm build`、`pnpm typecheck`、`pnpm test`、`git diff --check` 全部 PASS；最终 workspace 单测为 bridge 12、Claude connector 19、Codex connector 64、Hermes connector 3、OpenCode connector 14、Core 973、Control Center 148 passed（9 个既有 platform-gated skips）。Hermes connector coverage 为 statement/line 85.71%、branch 76.78%、function 100%，高于既定 70/75/80/70 阈值。
- isolated Core integration 证明同一 public turn identity 的 lifecycle、capture、Context revoke 和 deletion barrier；生成 Python hook harness 实际验证同 session delayed Context 的串行配对及 end-with-pending gap。严格 public export、CLI schema 漂移、foreign/symlink/partial plugin、payload UTF-8 上限与 no-profile inspect/uninstall 均有对抗测试。
- `pnpm check:p1-global-invariants` 22/22、P2 adverse 83 executable files、P2 adverse mutation 157/157 killed；`pnpm test:performance:p2-agents` 保留 20,000 range / 500 range page 分母，实测 707 ms；`pnpm test:e2e` Chromium 58/58 PASS（5.8 分钟、单 worker、无 retry/skip）。

### 未改变的外部边界

- 验证只使用临时 data-dir/SQLite、isolated Hermes home/profile、in-memory credential broker、synthetic public export 与本地 Chromium；未读取真实用户内容，未修改当前用户 Hermes 或其它 Agent 的 profile、Hook/plugin/MCP、真实 Keychain/LaunchAgent/Windows startup，也未调用真实远程模型处理内容。

- Windows x64/ARM64 的 pinned official Hermes CLI remote-CI workflow 已写入但未执行；Windows-real 仍 pending。actual reset、macOS-real、真实远程内容/真实用户内容 Agent effect、用户视觉签收、cutover、release 与 push 继续是独立授权边界；下一依赖切片为 P2-05F（Cline）尚未开始。

## P2-05F（历史）：Cline darwin-arm64 runtime package 阻塞裁决

standing：`P2_05F_UPSTREAM_DARWIN_RUNTIME_UNAVAILABLE / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母、根因裁决与未实现路径

- 历史 P2-00 证据仍精确绑定 Cline CLI `3.0.54`：官方 `cline --tui` 的 native plugin `beforeModel` 已证明同轮 Context 到达 provider，合成原始 messages 保留 user/assistant 原文，用户提示只能如实标为 `MODEL_MEDIATED`。这不是当前 adapter 已实现的证据。
- 本轮先直接观察到此前本机 `cline --version` 为 `3.0.54`，随后全局 wrapper 与 npm/pnpm 登记均不再存在；不读取 `~/.cline` 的配置、会话、plugin、hook 或用户内容来寻找第二路径。
- 为排除 PATH 假象，仅在 `/tmp` 建立隔离 HOME、Cline config/data/hooks 与 npm cache，读取官方 registry 的 `cline@3.0.54` 版本及 integrity 后安装主包。wrapper 明确报告缺少 `@cline/cli-darwin-arm64`；registry 对该 exact `3.0.54` companion 返回 404。Windows x64/ARM64 与 Linux arm64 同版 companions 则仍可查询到，故 catalog 删除“Windows 上游不支持”的错误断言，保留真实 Windows 验收 pending。
- 不能用另一版本、手写 wrapper、历史 session/message、IDE extension、ACP 或 UI automation 代签该 exact darwin native TUI；因此不创建 Cline adapter、history reader、plugin installer、bridge、compat 分支或第二 identity owner。若官方重新提供 exact darwin-arm64 runtime package，须重新跑隔离 version-bound native evidence gate 后才可开工。

### 代码与验证

- `SupportedAgentCatalog` 将 Cline macOS ARM64 的当前运行时包缺口显式展示为 `NATIVE_RUNTIME_PACKAGE_UNAVAILABLE`，同时保留历史 surface evidence；Windows 改为 `UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED / WINDOWS_REAL_VALIDATION_PENDING`，不再宣称上游不支持。
- Core catalog 与 Control Center presentation 的针对性测试覆盖该状态和用户可见文案；没有放宽断言、增加 skip/retry 或缩小 adapter 完成分母。
- 所有下载仅在上述临时目录；该 434MB P2 测试目录已移入系统废纸篓。未读取/修改当前用户任何 Agent profile、credential、Keychain、LaunchAgent/Windows startup，未调用真实远程模型，未执行 actual reset、cutover、release 或 push。下一依赖切片为 P2-05G（OpenClaw）。

## P2-05F：Cline 3.0.55 公开原生插件纵切

standing：`P2_05F_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母与 owner

- 分母固定为 Cline CLI `3.0.55` 的公开 `AgentRuntime` plugin（`setup`、`beforeModel`、`afterModel`）、public SessionShutdown hook、public session manifest 与其精确 `messages_path`；不读取 Cline private SQLite、IDE extension、ACP、UI automation、另一 Agent 或压缩 history。
- Cline bridge 仅保存有界、进程内的当前 turn 协调；UserControl 仍拥有 catalog/registration/binding，AgentRuntime 拥有 session/run，DataLifecycle 拥有 grant/delete barrier，SourceEvidence 拥有 captured source/history，Core 是唯一 SQLite owner。没有第二 transcript、identity 或 permission owner。
- `beforeModel` 先 bootstrap/preflight，获准后才访问用户可见文本；每次 provider continuation 都重新询问 Context owner。`afterModel(stop)` 以 Cline 原生 user message ID 捕获 terminal assistant；SessionShutdown 只以 public root session ID 结束同一 Core-native session。Context 只进入 provider request，不写回 Cline canonical transcript；用户提示能力如实为 `MODEL_MEDIATED`。

### 实现、清理与验证

- 新增独立 `apps/cline-connector`、Core Cline adapter、公开 manifest/messages history reader、Cline plugin installer/probe/lifecycle 与完整 external-change inventory。安装/repair/uninstall 只处理同一个精确三对象集合：`sapilume.js`、`SessionShutdown.js`、installation identity；post-write proof 失败会回滚本次新写入的整个集合，partial/foreign set fail closed。
- SessionShutdown stdin 有 64 KiB 有界读取，超限不解析、不发送 Core 请求；history manifest/messages path 均 no-follow、session-root bound、字节/数量有界，private `sessions.db` 永不打开。
- `SupportedAgentCatalog` 精确 pin `3.0.55`，且所有 OS surface 诚实为 `IMPLEMENTED_VERIFICATION_PENDING`，Windows 附带 `WINDOWS_REAL_VALIDATION_PENDING`。新增 Windows x64/ARM64 remote-CI workflow；它尚未执行，不能代替真实 Windows 验收。
- `pnpm test` 已在完整九 workspace 通过（`1,251 passed / 10 skipped`）；Cline connector 覆盖门为 statements/lines `99.36%`、branches `78.00%`、functions `100%`，高于既有 `70/75/80/70` 阈值。完整 typecheck、build 与 P1 invariant 均已通过；standing gate 在蓝图 manifest 同步实际产品提交后运行。隔离的正常 `cline` 3.0.55 合成 provider 验证已确认 public native plugin 的同轮 provider Context 进入与 canonical user/assistant transcript 不被该 Context 污染；它不是用户当前 TUI 的视觉签收。

### 未执行边界

- 未读取或修改当前用户的 `~/.cline` profile/session/plugin/hook、Keychain、LaunchAgent/Windows startup 或真实内容；没有调用真实远程模型，也未做 actual reset、macOS/Windows-real、cutover、release 或 push。
- 历史 `3.0.54` runtime 阻塞保留为时点证据，不再是当前 standing；P2-05G OpenClaw 是下一依赖切片。

## P2-05G：OpenClaw 公开 IM/Gateway plugin 纵切

standing：`P2_05G_IMPLEMENTED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母、根因裁决与 owner

- 分母固定为 OpenClaw `2026.7.1-2` 的正常 IM/Gateway surface、公开 plugin hook（`agent_turn_prepare`、`agent_end`、`session_end`）、public `sessions.json`/JSONL、binding/registration、Context、capture、history、revoke/delete late-result、install/repair/uninstall/residue 与 Windows x64/ARM64 remote CI。没有把 TUI、managed/headless、另一 Agent、UI automation、私有 chat database 或时间/文本/hash 猜测加入路径。
- 隔离 Gateway 实证确认 public JSONL 的 `openclaw:bootstrap-context:full` marker 含 `runId`、`sessionId`，且 marker 的 `parentId → assistant → user` 链精确绑定同一个 native turn。Core 只接受这条 marker/parent lineage；marker、session、assistant 或 user 任一不精确时 history 为不可用，绝不以 transcript 顺序、相同正文或时间戳代签 identity。父链决定单 turn 内 user → assistant 的输出顺序；独立 turn 仅保留公开 JSONL 顺序，不声称存在未公开的跨 turn 排序 identity。
- OpenClaw public outbound message hook 不提供可与 native run 绑定的 identity，因此没有把它写成 capture 或 delivery receipt 的第二路径。用户仍在原生 IM/Gateway 获得 OpenClaw 的正常回复；Sapilume 的 Context/notice capability 如实标为 `USER_NOTICE_MODEL_MEDIATED`，不伪报 direct host notice 或确定性 external delivery receipt。
- 新增独立 `apps/openclaw-connector`，它只保留最多 128 个进程内 run coordination 项并串行 native hook；Core 仍是 UserControl、AgentRuntime、DataLifecycle、SourceEvidence、Context 与 SQLite 的唯一 owner。`agent_turn_prepare` 先对 exact `(sessionKey, runId)` preflight，获准后才读取 user-visible prompt；`agent_end` 只用 terminal public assistant message 并在 capture 前重检；`session_end` 只关闭同一 exact native session。权限撤销、删除或 native identity 冲突均不能让迟到 assistant/history 重建已删除内容。

### 实现、清理与验证

- OpenClaw adapter 以 build-time provider registry 装配，不新增 Core agent switch；catalog pin `2026.7.1-2` 的 `IM_GATEWAY` surface，macOS 标为 `IMPLEMENTED_VERIFICATION_PENDING`、Windows 标为 `UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED / WINDOWS_REAL_VALIDATION_PENDING`。测试环境默认注入 absent probes，避免测试读取开发者 OpenClaw profile；production 只在用户明确执行 install/repair/uninstall 时使用 layout 指定的 OpenClaw state/config。
- history 只读取 public sessions index 指向且位于同一 public sessions root 的 regular no-follow JSONL。相对路径先固定到该 root，escape、symlink、缺 marker、断 parent chain、超限或 opaque visible text 全部 fail closed；没有 second history source、private DB reader 或 compressed fallback。
- installer 只在 Sapilume data-dir 的一个 linked public package 内写 `index.js`、`package.json`、`openclaw.plugin.json` 与 installation identity，并只经 `openclaw plugins install --link`、`config set`、`plugins enable/uninstall` 管理公开注册。所有四个本地文件必须完整且 exact；foreign/partial group 拒绝覆盖。若崩溃已删完整本地组但公开注册仍精确指向该 root，uninstall 只经官方 CLI 清掉该 registration；未保留 copied bridge、direct profile JSON write、compat、dual-read、wrapper 或孤岛路径。
- `.github/workflows/p2-openclaw-windows.yml` 使用官方 pinned OpenClaw、隔离 state/config、Windows 2022 与 Windows 11 ARM matrix 跑 build/typecheck/Core 与 connector coverage；workflow 已写入但未在 remote CI 运行，Windows-real 不被本地 green 代签。
- 本地隔离验证：`pnpm build`、`pnpm typecheck`、`pnpm test`、Core `test:coverage`、OpenClaw connector `test:coverage`、`git diff --check` 均通过。全仓测试中 Core 为 `991 passed / 9 skipped`、Control Center 为 `149 passed`；OpenClaw connector 为 `8/8`，statement/line `95.18%`、branch `76.47%`、function `100%`，高于既定 `70/75/80/70` 门。P1 global invariant 已以原分母通过：静态 `22/22`、行为 `83` 个可执行测试文件、隔离 mutation `157/157`，最终 checker 为 `PASS`；不降低 coverage、缩小 corpus、添加 retry/skip 或修改预算。

### 未执行边界

- Gateway 验证只用精确临时 `HOME`、`OPENCLAW_STATE_DIR`、`OPENCLAW_CONFIG_PATH`、Sapilume data-dir、合成 local provider 和公开 JSONL；临时 public plugin 已由官方 CLI uninstall，临时目录已移入系统废纸篓。未读取或修改当前用户 OpenClaw 或其它 Agent 的 profile/session/plugin/hook/MCP、Keychain、LaunchAgent/Windows startup，也未处理真实用户内容或真实远程模型。
- actual reset、macOS-real、Windows-real、真实用户内容 Agent effect、用户视觉签收、当前用户环境 cutover、release 与 push 未执行，仍需精确对象和独立授权；下一依赖切片为 P2-06A，其余 platform consumer 的 port 收敛。

## P2-05：当前 Agent catalog 清理

standing：`P2_05_CURRENT_AGENT_CATALOG_CLEANUP_CLOSED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 范围、唯一 owner 与删除账

- 用户将三个当前无法接入的 Agent 从 Sapilume 的活动产品范围移除。`SupportedAgentCatalog`、`AgentProviderRegistry`、Control Center descriptor 目录与 composition 只保留六个已有真实 adapter；没有保留 blocked card、兼容分支、探测、history reader、installer、wrapper 或第二 owner。
- 这不是封闭 Agent 类型：`AgentTypeId` 仍是开放 text，registry 仍要求 adapter 的 surface 与 contractVersion 由 catalog 的版本/平台证据精确覆盖。未来新增 Agent 必须同一纵切新增真实 adapter、evidenced descriptor、platform matrix 与 contract tests，不能只加字符串或 UI 卡片。
- 同批删除旧 catalog descriptor、UI fixture、composition 分母、凭据清理 fixture、边界正则、三个专属 P2-05 回执、相关 P2-00 harness/evidence、旧设计/计划/standing 投影及其完整性清单条目；没有保留反例 ID 作为“防回归”测试数据。

### 验证与边界

- 测试先以六项当前目录的红灯证明旧 catalog 仍存在，随后由 catalog/registry future-provider contract、root composition、directory、credential ownership 与 boundary tests 共同复验；完整 build/typecheck/test、standing、invariant/adverse/mutation 与差异清单在本切片提交前重跑。
- 未读取真实用户内容或当前 Agent profile/hook/plugin/MCP，未触及 Keychain、LaunchAgent/Windows startup、actual reset、真实远程内容、macOS/Windows-real、cutover、release 或 push。下一依赖切片保持 P2-06A。

## P2-06A：平台 owner 收敛

standing：`P2_06A_PLATFORM_OWNER_CONVERGENCE_CLOSED / NEXT_SLICE_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0028 / CONNECTOR_V14`

### 冻结分母、根因与唯一 owner

- 分母固定为 Core CLI/root composition、install layout/installer、macOS platform、bridge Core wake-up、Codex/Claude Code/OpenCode 的 layout consumer 与所有公开 package export 的 focused-test source resolution。剩余范围也被显式枚举：Windows 整机 lifecycle、portable、upgrade、diagnostics、`InstallationLifecycleStore`、`PackageTrustPolicyV1` 与 `SecurityDescriptorPolicyV1` 均尚未实现，不能通过本次收敛代签。
- 共同根因是同一 macOS Core service 被三个层级分别定义：Core 直接构造 `MacosPlatformAdapter`/launcher，bridge 直接计算 LaunchAgents plist 并运行 `launchctl`，三类 connector 又向 bridge 注入同一个路径。这个结构使默认位置、启动语义和 no-follow 文件边界可能漂移，也让通用 Core port 错把 macOS 当合同。
- `packages/agent-connector-bridge/src/core-service.ts` 现在是唯一的通用 Core service contract；`macos-core-service.ts` 是唯一 macOS 原生 owner，负责 canonical location、root-anchored no-follow definition read/write/remove、exact-content delete 与 `launchctl` lifecycle。`MacosPlatformAdapter` 只在自己的 platform seam 中装配该 owner；`main.ts`/`root.ts` 只选择显式 platform capability，bridge 只请求已安装 service 的 wake-up，不能创建第二个 service。

### 删除账、行为与验证

- 同提交删除旧 `apps/core/src/platform/macos-launcher.ts`、Core 的直接 `MacosPlatformAdapter`/launcher/process-runner 构造、bridge 的默认 plist 路径/`launchctl` helper，以及 Codex/Claude Code/OpenCode 各自传递的 `launchAgentPlistPath`。没有保留双路径、fallback、wrapper 或旧 `CORE_LAUNCHER_LABEL` alias。
- 新增 owner/consumer 测试先验证 symlinked service definition 被拒绝、非精确内容不能删除、bridge 只能 kickstart 已存在 definition 且 fallback bootstrap 仍走同一 owner；architecture gate 断言默认 macOS service location 与 `launchctl` 生产调用各只存在一个位置，Core composition 不可再直连 macOS implementation。新 public subpath 同步登记到唯一 Vitest source-alias registry，focused tests 不依赖 `dist`。
- `pnpm build && pnpm test` 通过：Core `996 passed / 9 skipped`、Control Center `149 passed`；Control Center 启动 bundle `448,575` raw / `139,409` gzip bytes，仍通过预算门。严格 typecheck、P2-06A focused owner/consumer `58/58` 与静态 global invariant 已通过；完整 adverse/mutation 复跑见本切片最终门。

### 未执行边界与下一切片

- 没有读取或修改当前用户 Agent profile/hook/plugin/MCP、Keychain、LaunchAgent/Windows startup；没有运行 macOS-real、Windows-real、actual reset、真实远程内容、真实用户内容 Agent effect、portable restore、cutover、release 或 push。P2-06A 的合成文件路径全部为测试临时目录。
- 下一依赖切片为 P2-06B：Windows 整机 Core lifecycle。它必须用独立 Win10/11 × x64/ARM64 native owner、完整 credential/startup/file security 和 remote CI 交付；macOS service、PowerShell wrapper 或 fail-open fallback 都不能充当实现。portable、upgrade、diagnostics 及其 trust/lifecycle owner 保持后续独立切片。

## 2026-09-12 `acd2158` complete-denominator diagnosis and gate-owner repair

产品 `acd2158870ab8bbaf76f98389e5ba3d075035ae7` / 蓝图 `d118e95858e560c8d0e112db0b1ea7b47479cb89` 的正式运行在 Stage 1—6 PASS 后，被外层 Windows PowerShell 5.1 执行器中断：执行器把原生 stdout/stderr 合并到同一重定向，并在 `$ErrorActionPreference='Stop'` 下运行；Node 对同时存在的 `NO_COLOR` 与 `FORCE_COLOR` 输出 benign warning 后，PowerShell 将原生 stderr 提升为 `NativeCommandError` 并终止 owner。原日志 334026 bytes、SHA-256 `EF2639505A1C975C866042B6F7E911F0207043FEDD95B2F84C13180D04786045`；该运行整体保持 RED，不把后续补齐结果拼装为正式 PASS。

在同一产品 SHA、蓝图 SHA、D 盘隔离根、锁定工具链、参数与原始分母上，执行器只修正为分离 stdout/stderr、原生调用期间不让 PowerShell stderr error record 终止 owner，并完成所有尚未裁决项。最终 16/16 产品 stage PASS、Windows 性能叶 12/12 PASS、BLOCKED 0；E2E 98/98，Stage 15 用时约80分55秒且20,216个owned processes清理为0，source/cascade整体约24分52秒且934个owned processes清理为0。Source exact-index p95/p99/max约`13105.83/13305.51/13305.51 ms`，Sources projection约`23838.08/23950.85/23950.85 ms`，joint约`38028.64 ms`，32并发quote p95/p99/max约`108.42/113.10/115.69 ms`；没有性能RED，不修改任何性能预算、样本、并发或断言。

联合根因审计同时确认产品 `scripts/p2-06-local-gate.mjs` 使用 `Array.every` 在首个非零时短路，Windows `runSerialGatePlan` 也在首个性能叶失败时短路；这与“固定同一SHA/环境/参数，记录RED并继续所有仍可安全执行的分母，最后任一RED使整轮RED”的正式语义冲突。最小修复新增唯一纯 owner `scripts/p2-complete-gate-plan.mjs`：普通非零记录 `RED` 后继续，只有工具链前置失败、launcher/startup/cleanup不可信或聚合deadline耗尽时才将剩余项标为 `BLOCKED`；顶层16段与Windows性能叶输出逐项PASS/RED/BLOCKED receipt。对应单测进入shared-preflight与platform reliability静态分母。Office、业务production、POSIX默认、性能预算、workload、worker、retry、skip及断言均未改变。该修复形成新候选后必须重新绑定蓝图并从Stage 1执行一次新正式总门；旧 `acd2158` 整轮RED不重跑。总体仍为 `P2_I_NOT_CLOSED`。

小范围验证仅覆盖本次 owner 家族：语法检查、complete-plan/performance-plan 11/11行为测试、目标文件Biome、platform reliability静态契约均PASS；`check:p2-platform-reliability` PASS，其中CLI 89/89、静态mutation 296/296、通用adverse mutation 3/3、Windows adverse mutation 7/7，最终Job Object cleanup为0。首次focused组件调用因没有把已验证Node artifacts作为`run-locked-pnpm.mjs`显式参数传入，在测试主体前以缺少`headers-required-for-native-build`退出；修正调用参数后的上述PASS是focused evidence，不是正式总门PASS。

## 2026-09-12 `df98371` complete local gate RED root-cause disposition

产品 `df98371493bdd33dc89bc4594f82aa1d32a7e64e` / tree `c7aa745084ff98b760baa699907fd1c0b8cd1efd` 与蓝图 `45edaf82faaf55c8be195f161dbd36c67ec39a57` 的正式 D 盘总门于 2026-09-12 20:02:25 +08:00 启动、23:00:55 完成，外层执行器正常完成且 exit `1`。完整分母 receipt 为 `17/17` 已执行、`15 PASS / 2 RED / 0 BLOCKED`：Stage 8 `test:performance` RED，Stage 14 `check:p2-standing` RED，其余 Stage 0—7、9—13、15—16 全部 PASS。Windows performance V2 receipt 完成全部 12 个 leaf：`11 PASS / 1 RED / 0 BLOCKED / notExecuted=[]`，唯一 RED 为 `test:performance:p1-global:source`；所有后续可执行项均按 R-059 继续并完成，证明完整分母 owner 已按设计工作。本轮整体永久为 RED，不因下述归因、focused 检查或未来新 SHA 运行而改写。

正式 stdout `1217706` bytes / SHA-256 `53AF69585F6263DDC93064EC9422B6689A63A42DC5E1EE5AA76FD53D27B1504D`，stderr `50504` bytes / SHA-256 `7D9D31D6B9EED07591138E143C07EC8776B46E0FD32E633AD7EDA2EC7BC60CBC`，exit receipt SHA-256 `CF1A30AB871483BD57EA43295085574AE0DB6006BBC83A35112091A9AEB54DB2`。隔离根 `D:\sapilume-p2i-formal-df98371-45edaf8-20260912` 保留为取证/cache residue；Job owner 已证明活动进程清理为 0，该目录不是产品运行时泄漏，本次不做破坏性删除。

## GATE-085：Source projection 单点 pre-listener host stall，零产品/阈值修改

唯一断言是 20 次 `300k Source owner-receipt to Sources CURRENT` 样本中 Core HTTP bind max `9644.5628 ms > 2000 ms`。该 `bindMs` 的真实计时边界从 parent 调用 `spawn()` 前开始，到 child 首次 TCP connect 成功为止；它同时包含 Windows 新进程调度、Node/module load、文件读取与 listener 建立，不能解释为 kernel bind 或 Source projection SQL 本身。20 个 bind 样本 min/median/p95/max 约为 `859.031 / 876.569 / 1101.251 / 9644.563 ms`，只有第 13 个样本超过 2 秒；该样本总时长 `30965.718 ms`，扣除 bind 后约 `21321.155 ms`，在同组 after-bind 分布中并非最慢。业务输出、projection state、RSS、event-loop lag、response bytes 均正确；同轮 exact-index 20 次 bind max `1084.384 ms`，后续 Hive cold 20 次 bind max `1350.982 ms`，其余 11 个性能 leaf 全部 PASS，Source Job cleanup 也为 0。

源码/提交审计确认当前候选没有修改该性能测试、计时边界、Source production/SQL/corpus 或 runner；没有同步等待、重复启动、N+1、autocommit、锁竞争、错误批处理或资源泄漏证据。结合“单点 9.6 秒、其余 19 点约 0.86—1.10 秒、after-bind 工作正常、相邻独立 child 正常”的形态，根因闭合在 Windows 主机对新进程 pre-listener 阶段的瞬态调度/module/file-I/O stall，而不是可复现的 Sapilume Source 退化。Defender quick scan 与总门时间窗重叠，但现有日志没有该 child 的绝对启动时间，不能把具体外部进程或扫描唯一指认为因果源。

最小处置为零产品代码、零测试/runner/threshold/corpus/sample/concurrency/timeout/assertion 修改：2 秒继续作为动态根因调查 guardrail，正式 RED 原样保留。后续新 SHA 正式门仍按同一预算与完整分布裁决；不得预热、丢首样本、重试或自动放宽 Windows 阈值。

## GATE-086：Stage 14 蓝图路径由 Windows PowerShell 5.1 双重编码损坏

Stage 14 receipt 收到的路径是 `C:\Users\41480\Desktop\sapilume缁崵绮洪拑婵嗘禈`，因此 standing inspector 正确以 `P2_STANDING_BLUEPRINT_ROOT_INVALID / ENOENT` fail closed；产品 standing owner 与真实蓝图目录均无缺陷。外层 `.ps1` 是 UTF-8 without BOM，包含中文 literal `sapilume系统蓝图`。PowerShell 7.6.5 解析该 token 正确；Windows PowerShell 5.1 按当前 CP936 首先把它误读为 `sapilume绯荤粺钃濆浘`，其原生命令重定向再做一次文本编码转换后，日志与 receipt 精确得到 `sapilume缁崵绮洪拑婵嗘禈`。该双重变换与本次 RED 字节一致，根因位于外层正式执行器的 shell/encoding owner，不在产品或蓝图。

最小修复只作用于下一候选的仓外正式执行器：必须由 `pwsh 7.6.5 -NoProfile -File` 启动，脚本在任何路径使用前 fail closed 自检 `PSEdition=Core` 与 exact version，并在 V3 exit receipt 记录 shell edition/version；stdout/stderr继续分离并保留 PowerShell 7 的原生字节重定向。历史 V2 runner、两份日志与 receipt 不覆盖、不修改。不会为兼容 Windows PowerShell 5.1 增加第二路径、转码 wrapper、ASCII 镜像目录或产品 fallback。

本轮问题账本为 `2 total / 2 diagnosed / 1 executor repair / 0 product repair / 0 threshold change / 0 unresolved`。当前只允许提交本执行记录、同步蓝图候选绑定并对新执行器的 shell/path/receipt 合同和 standing 做小范围验证；不在该步骤启动完整总门、不 push、不触发 remote 1+7。Windows x64 物理机、当前候选 Mac 真值、production trust/signing、真实内容、视觉签收、actual reset、cutover 与 release 仍 pending，总体保持 `P2_I_NOT_CLOSED`。

## 2026-09-13 GATE-087：末尾 Windows 性能叶 blocker 传播修复

产品 `8ba29a9aa4f3d14aa394bad20189af8d0bbba2ee` / tree `f62f6c87d5d76d7e764f8a40d3f2d99423f7dd4b` 与蓝图 `f2067d979d144b3c05dc33d4857098f670ee2142` / tree `15aca70ee631714048a32e39b2fe0f3c00847fcb` 的新正式 D 盘总门已于 2026-09-13 00:01:52—03:00:04 +08:00 完成，V3 外层执行器 exit `0`。产品完整 plan 为 `17/17 PASS / 0 RED / 0 BLOCKED`；Windows performance V2 receipt 为 `12/12 PASS`、`notExecuted=[]`、`failures=[]`、`blocker=null`；Stage 14 standing 与 Stage 16 platform reliability 均 PASS。stdout `621699` bytes / SHA-256 `B518F17FC13FD0962F9BA21B77A30A1D9AE018F930D3C57A1A3FF4E0F11E8F85`，stderr `17244` bytes / SHA-256 `BF55A0B40059747790AFCCE446739B43FF1C4937DAC57F7438EFBF4F552C9D36`，exit receipt SHA-256 `CECC9FC9D8B81B3E7B3722631F7667CB0E4A37EE35659B543EB7FA39B60C0E15`。该 PASS 只绑定上述产品/蓝图 SHA。

正式轮完成后的代码—蓝图语义复核发现一个未在全绿路径触发的门禁 owner 边界。`runSerialGatePlan` 会在不可信执行器、startup/cleanup 失败或聚合 deadline 耗尽时持久返回 canonical `blocker`；但 `p2-06-local-gate.mjs` 原先用 `receipt.notExecuted.length === 0` 代替 blocker 判定外层是否可继续。若不可信失败恰好发生在最后一个 Windows performance leaf，已无后继性能叶可标为 `BLOCKED`，所以 `notExecuted=[]`，Stage 8 会错误地告诉完整计划仍可继续 Stage 9—16。整轮仍会 RED，但执行与证据分类违反“cleanup/launcher 不可信时后项 BLOCKED”的设计语义。

问题账本为 `1 total / 1 root cause / 1 implementation repair / 0 production-business changes / 0 threshold changes / 0 unresolved`。唯一根因位于 Stage 8 adapter 对 canonical performance receipt 的外层投影，不在 `runSerialGatePlan`、业务 production、测试 workload 或 Windows 性能预算。实现提交 `e4c3765ebfc9c35d5adfdd623c3f7a191a1171e5` / tree `02c601fd27e20f1fbeb698128de3b0383cc2931d` 将外层继续条件最小改为 `receipt.blocker === null`；新增末叶不可信失败反例，证明 `notExecuted=[]` 时 blocker 仍必须保留；静态 denominator contract 拒绝重新从 blocked descendants 推导安全性，对应第 297 个 platform mutation 反证旧表达式回归。没有新增 owner、wrapper、retry、skip 或 fallback，也没有修改 Office、POSIX 默认、性能 threshold/corpus/sample/concurrency/workload/timeout/assertion。

聚焦验证全部通过：complete/performance plan 行为测试 `12/12`；目标 4 文件 Biome PASS；`check:p2-platform-reliability` PASS，其中 CLI `90/90`、静态检查 PASS、platform mutation `297/297`、通用 adverse mutation `3/3`、Windows adverse mutation `7/7`，最终 Job receipt direct exit `0`、owned processes `807`、cleanup PASS、`activeAfterCleanup=0`。本次改动很小，按用户明确要求不重跑完整正式门；因此 `8ba29a9` / `f2067d9` 的 17/17 PASS 继续是有效历史 exact-SHA 证据，但不能代签本修复后产品 SHA。新候选当前只有 focused evidence；remote 1+7、至少一台独立物理 Windows x64、当前候选 Mac 真值及其他独立闭合证据仍未完成，总体保持 `P2_I_NOT_CLOSED`。
