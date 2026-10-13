# F1-00—F1-10 深度审核修复记录（2026-08-08）

> 历史记录阅读说明（2026-10-13 补充）：下文的“当前”、施工顺序、授权和下一步均指各节记录时点及其精确候选，不是对新任务的指令或当前产品验收。旧 schema、合同、失败与回执按原样保留。现行入口见[根 README](../README.md)，阶段与证据位置见[文档导航](README.md)。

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

<!-- SAPILUME_HISTORICAL_BEGIN -->

**standing**：`F1_00_TO_F1_10_AUDIT_REMEDIATED / F1_11_NEXT`  
**审计基线**：`e7ab2ba0ec1894ac307a4c48558799c96521ac27`  
**根因修复提交**：`1a4eb0bc8e846311ad8da66a5586722a48c7a477`

本记录对应桌面审核报告 `Sapilume-F1-00至F1-10深度审核报告-2026-08-08.md`。审核开始时，报告的结论是 `F1_09/F1_10_REVIEW_FAILED / REMEDIATION_REQUIRED`；以下内容是修复后的可复跑证据，不倒写原先的错误 standing。

| finding | 根因修复与防回归证据 |
|---|---|
| SAPI-F1-001 | Hive 改为受影响 component 的增量物化；布局使用 O(1) spiral 与 index-based BFS，不再把大集合展开为 SQLite 参数或 `Math.max(...largeArray)`。`0030` 增加坐标索引；16,384 与 200k 回归均覆盖。 |
| SAPI-F1-002 | 增加独立 `test:performance`：真实 SQLite schema 的确定性 corpus 为 300k Sources、500k EvidenceSpans、250k Operations、200k active revisions、4 Projects、1 registration 和 1,000 个连通节点。连续两次运行的 seed/materialize 为 8452/2485 ms、8988/2507 ms。 |
| SAPI-F1-003 | Context 现在持久化每个 frozen decision 的 cognition identity；Cognition owner 提供 current/retracted/source-deleted 判定，浏览器 API 与 Inspector 展示完整 reason，不把 taskText 写入 SQLite。`0032` 仅扩展 Context owner 的决策事实。 |
| SAPI-F1-004 | `USER_GLOBAL` 只接受可核验的原话或 browser dialog authorization；`0031` 持久化该 provenance。Binding/MCP 身份不再被误当作用户跨 Project 授权。 |
| SAPI-F1-005 | Browser `PROCESSING` 带 operation id，按同 Project 的 GET status 有界轮询并在关闭时 abort；不重复提交。 |
| SAPI-F1-006 | Sources、Workshop、Hive 在 owner read 时重新检查 source tombstone、Cognition suspension 和 current revision；前序 participant 失败也不会泄露旧投影。 |
| SAPI-F1-007 | CoreStack production composition test 从真实 catalog/binding/grant 进入 Context→AgentRuntime→Gateway，验证 frozen `ct_`/`ar_` identity 且 task text 不落盘。 |
| SAPI-F1-008 | 本文件、产品 README/AGENTS、蓝图入口/计划/来源清单以同一 standing 和本次根因提交同步；`pnpm check:f1-standing` 只检查活动文档的 standing、审计基线提交与下一切片，不建立第二套认证状态。 |
| SAPI-F1-009 | Source DELETE 编排收敛到 application coordinator：权威 Lifecycle 成功后，即使 Activity/Needs Attention support 投影双失败，也返回同一 operation/generation 和 bounded warning，绝不把已提交删除伪报为 500。 |
| SAPI-F1-010 | 不新增第二 owner 或 wrapper 转发：Source delete、scope authorization、Context Cognition read、Gateway Context exchange 分别成为窄 coordinator/policy/facade/collaborator；Gateway 主文件由 1,914 降至 1,636 行，已移动行为仍由原 owner、事务和回归测试覆盖。 |

## 本轮门禁

| 命令 | 结果 |
|---|---|
| `pnpm build` | PASS |
| `pnpm typecheck` | PASS，含 core test/performance config 与 E2E config |
| `pnpm test` | PASS；Core 791 + Connector 71 + Control Center 52 = 914 |
| `pnpm test:e2e` | PASS；Playwright 39/39（临时 data-dir 和隔离测试路径） |
| `pnpm test:performance` | PASS；固定 corpus 连续两次，见上表原始时延 |
| `git diff --check` | PASS |

## 双轴复审

- **Standards PASS**：旧 migration `0001`—`0029` 未改写；`0030`—`0032` 是前向、owner-scoped migration；仍只有 Core 打开 SQLite，无通用 durable-job、无 Connector 双版本、无第二状态或读写旁路。
- **Goals PASS**：删除中间态 fail-closed、显式跨项目授权、Context 完整解释、浏览器异步终态、删除后成功反馈、真实 Core composition、固定规模 Hive 及可维护性边界均有生产路径测试；未删除功能或降低原有断言。

下一切片仍只有 F1-11。它负责真实 Codex/模型效应、恢复与 P1 退出门；不得以本轮通过来虚报尚未授权的真实用户数据、profile、LaunchAgent、Keychain、cutover、release 或 push。
<!-- SAPILUME_HISTORICAL_END -->

## 2026-08-09 F1-00—F1-11 深度审核全量闭环

桌面完整问题清单新增的 13 项 Major 与 1 项 Minor 均已按原 owner 修复：STD-01/03 `f515c18`；STD-02 `2711564`/`eaea7d6`；SPEC-01 `7a540cc`；SPEC-02 `d7a0a28`；SPEC-03 `992bcdc`；SPEC-04 `04ce6d7`；SPEC-05 `59430c1`；WEB-01 `fff2fc2`/`eaea7d6`；CHAIN-01 `53a960b`；CHAIN-02/03 `91d0fcf`；GATE-01 `eaea7d6`；TEST-01 `f4c97ad`。首次修复后的独立复审重新打开项先由 `c56efd7` 修复；forward-only migration、真 Diagnostics command、Reduced Motion cascade 和 ON_DEMAND 主合同由 `12f6ff8` 修复；最终复审又发现的迁移假历史 fixture、Diagnostics 失败链缺测、scrim 非纯淡入、具体 owner 死参数与 fixed-scale 幽灵 command owner，由 `f6a3116` 回原 owner 闭合，并由 `b96ad9e` 增加 WAAPI 属性级与 close→reopen startup audit 对抗门。

最终 reviewed product commit 为 `b96ad9e9888f3a7b5ea27fa81aa00e686bd76be8`。`pnpm test`（Core 833、Connector 71、Control Center 58）、`pnpm typecheck`、`pnpm test:e2e`（40/40）、fixed-scale + Chromium performance、0 import SCC、production file-size/no-growth gate 和 28 项 standing/receipt mutation tests 均通过。默认测试未运行真实 macOS 集成，Web 自动 parity 已通过但仍等待用户最终视觉签收；P2、cutover、release、push 未开始。
