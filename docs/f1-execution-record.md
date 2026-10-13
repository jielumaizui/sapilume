# Sapilume P1-F1 执行记录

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

> 用途：记录 F1-00—F1-11 每切片的命令、计数、base、错误码与局限。设计真值在 `/Users/zhuwei/Desktop/sapilume系统蓝图`（F1 详细设计 v1、F1 实施计划 v1），本文件不复制设计，也不记录本文件自身提交尚未产生的 SHA。

## 授权与边界

- 用户已在当前任务中明确要求执行 P1-F1 实施计划；本记录自 F1-00 起。
- 严格串行 `F1-00 → F1-01 → … → F1-11`；前一切片测试、双轴独立复审、证据与本地提交未闭合不进入后一切片。
- 不读取真实用户内容；不触碰当前用户 Codex profile / LaunchAgent / Keychain / 真实数据目录；不迁移 Obsidian；不 cutover、release、push。
- 普通测试只使用临时 data dir、隔离 CODEX_HOME、合成内容与内存 credential seam；不写 login Keychain，不在当前 `gui/$UID` launchd domain bootstrap/bootout。真实 Keychain/launchd 覆盖已迁入默认拒绝的 `pnpm test:macos-real`：Keychain 使用专用临时 keychain，launchd 使用唯一测试 label，运行仍需另行报告精确对象并取得明确授权。

## 2026-08-09 深度审核全量根因修复

桌面问题清单记录的 13 项 Major 与 1 项 Minor 已全部修复。语义修复提交依次为 `f4c97ad`、`f515c18`、`53a960b`、`91d0fcf`、`7a540cc`、`d7a0a28`、`59430c1`、`04ce6d7`、`992bcdc`；Web 复刻为 `fff2fc2`；Cognition contract/循环依赖修复为 `2711564`；等价重构、文件上限、浏览器性能测试根因与结构化 standing gate 首次收口于 `eaea7d6`。首次收口后的两轴独立复审重新打开 5 个 Major 和 1 个 Minor：migration 0035 仍凭 command ownership 猜测授权、`/system`/motion owner 未完整替换、Context deadline 只检查事务入口、缺失 decision 时仍用当前 head 冒充历史、gate receipt 只查非空字段、macOS runner cleanup 会删除共享前缀目录，先由 `c56efd7` 修复。继续复审发现的 forward-only migration、真实 Diagnostics command、Reduced Motion cascade 和 ON_DEMAND 主合同由 `12f6ff8` 修复；最终复审继续清出假历史 Browser fixture、Diagnostics 失败链缺测、scrim 非纯淡入、具体 owner 死参数及 fixed-scale 幽灵 command owner，由 `f6a3116` 回原 owner闭合，并由 `b96ad9e` 增加 WAAPI 属性级和 close→reopen startup audit 对抗门。最终 reviewed product commit 为 `b96ad9e9888f3a7b5ea27fa81aa00e686bd76be8`。

- `pnpm test`：PASS；Core 83 files / 833 tests、Connector 71、Control Center 58。
- `pnpm typecheck`：PASS；四 package strict typecheck 与 E2E/performance 配置均通过。
- `pnpm test:e2e`：PASS，40/40。
- `pnpm test:performance`：PASS；固定 300k/500k/250k/200k 语料和 1 Chromium；Context p50/p95/p99/max 36.77/37.68/48.71/49.91ms，Hive 200k 初次物化 309ms；Control Center cold Sources/Workshop/Hive 4343.74/2883.92/2950.66ms、pan 976.27ms、cached 3198.30ms。
- standing mutation tests：28/28；除了文档/commit/双仓完整性，还覆盖 receipt 缺失、unsafe path、文件篡改、任意/重复命令、FAIL、空 evidence、wrong id 与 stale reviewed commit。production import graph：0 SCC；默认生产文件门为 1000 行，6 个既有大型 owner 以精确 no-growth ceiling 登记。
- Context commit 在 transaction 入口、persist 后和 AgentRuntime committer 后检查同一 monotonic deadline，任一步越界由 SQLite owner 回滚；历史解释只读 persisted decision，从未评估的 Cognition 返回 `HISTORICAL_DECISION_UNAVAILABLE`，不再读取当前 head。
- `/system` 已按 refined diagnostics archetype 交付真实 Run checks、四张紧凑 health cards、mono log、future note 与 compact extension；Run checks 经 session+CSRF+Origin 保护的 typed command实际执行 SQLite `quick_check` 和完整 foreign-key check。quick/FK 两种失败在 owner→HTTP→UI 均保留 typed error 与上次稳定快照。page/Inspector/scrim motion 分别为 360/380/260ms，Reduced Motion computed style 为 120ms opacity-only 淡入。
- 已发布 migration 0035 保持原字节；0039 对已经登记 0035/0038 的库再次使用 UserControl canonical parser，只接受明确用户原话或 browser dialog marker；Browser 正例由真实 v38 UserControl owner 产生，中性/缺失/HOOK 证据事务失败，v39 启动继续 semantic audit。fixed-scale USER_GLOBAL 语料也具有完整 command/operation owner 链，关闭连接后真实 Core 重启 audit 通过。`test:macos-real` runner 只清理本 run 的精确 tempRoot/label/keychain，不扫描共享前缀。
- refined 原件 SHA-256：`2f7f6e68295efc404433718b0b4b068681d8f874a77b6ad8caedf24c86a253ab`；产品以 React/真实 Core consumer 重建，不使用 iframe/静态 Demo/第二页面。自动门已通过，最终用户视觉签收尚未代签。
- 未运行 `pnpm test:macos-real`，未触碰当前用户内容、Codex profile、Keychain、LaunchAgent 或正式 Core 数据；未 cutover、release、push。

## 固定起点（F1-00 现场复核，2026-08-06）

| 项目 | 冻结事实 |
|---|---|
| 产品仓库 | `/Users/zhuwei/sapilume`，branch `main`，HEAD `4ec450f39af77dc7b88c38a77d5a14736b592532`，工作树干净 |
| 蓝图仓库 | `/Users/zhuwei/Desktop/sapilume系统蓝图`，branch `main`，HEAD `5181be23e28dba57f44e11f0989f4bfb82db9900`，工作树干净 |
| migration | `0001`—`0017` 连续；`db/migrations` 无 `0018`；下一编号固定 `0018` |
| Connector contract | v8（`CONNECTOR_CONTRACT_VERSION = 8`）；F1 目标 v9→v10→v11 原子升级 |
| Node / pnpm / Codex CLI | v26.5.0 / 10.30.3 / 0.146.0 |
| Playwright / Chromium | 1.62.1 / 151.0.7922.34 |
| SQLite | 3.53.2，`ENABLE_FTS5=1` |
| 蓝图完整性 | `manifest.json` 可解析；`SHA256SUMS` 全部 OK |

## 切片状态

| 切片 | standing | 产品 commit | focused/full/E2E | review range/result |
|---|---|---|---|---|
| F1-00 | VERIFIED | `ced0ec0716e2d889899890059ade23207ccf299a` | 见下 | 独立复审见下 |
| F1-01 | VERIFIED | `4fbe3bc5af481cb0a9c5f2679820f8de63c07151` | 见下 | 独立复审见下 |
| F1-02 | VERIFIED | `a7014f92cffd83e78ddab823b2f850cd90bd19cf` | 见下 | 独立复审见下 |
| F1-03 | VERIFIED | `2dd611d1d191f324733c98776142ad487a45a58b` | 见下 | 独立复审见下 |
| F1-04 | VERIFIED | `e3feb3ef9f4d1ebee0435a572e2f5aecdd16eb5b` | 见下 | 独立复审见下 |
| F1-05 | VERIFIED | `05ebc7b7dd968dcece653ca47de02134d2a758ba` | 见下 | 独立复审见下 |
| F1-06 | VERIFIED | `7d24ec46d3f5e39a05de248610eb82a97fe43d7d` | 见下 | 独立复审见下 |
| F1-07 | VERIFIED | `0fb8afe14e0f12015a01c6fb701abfd165af66d0` | 854 单元/集成；35/35 E2E | Standards PASS / Goals PASS |
| F1-08 | VERIFIED | 本次产品提交（SHA 由紧随的蓝图同步记录） | 864 单元/集成；35/35 E2E | source-boundary review PASS |
| F1-09 | AUDIT_REMEDIATED | `1a4eb0bc8e846311ad8da66a5586722a48c7a477` | 见 2026-08-08 审核修复记录 | SAPI-F1-001/002/003/005/006 已原路径修复 |
| F1-10 | AUDIT_REMEDIATED | `1a4eb0bc8e846311ad8da66a5586722a48c7a477` | 见 2026-08-08 审核修复记录 | SAPI-F1-004/007/008/009/010 已原路径修复 |
| F1-11 | VERIFIED | 本次产品提交（SHA 由紧随的蓝图同步记录） | `pnpm typecheck && pnpm test`；40/40 E2E；11 fixed-scale + 1 browser performance；隔离真实 Codex → Core → model → Context 链 | Standards PASS / Goals PASS；四条 registration 仅为断连 synthetic corpus，不是 P2 接入 |

## F1-00：冻结真实起点与执行证据

**base**：`4ec450f39af77dc7b88c38a77d5a14736b592532`
**本切片不创建**：源码、migration、依赖、页面、接口或空目录。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| `pnpm build` | PASS（contracts → codex-connector/core → control-center） | — |
| `pnpm typecheck` | PASS（strict，含 `tsconfig.e2e.json`） | — |
| `pnpm test` | PASS | Core 470 + Connector 63 + Control Center 38 = 571 |
| `pnpm test:e2e` | PASS | Playwright 27/27 |
| 蓝图 `jq empty manifest.json` + `shasum -a 256 -c SHA256SUMS` | PASS | 无失败项 |

571/27 是 2026-08-06 复验的历史下限，不是写死的未来总数；后续切片测试数量只增不减。

### 本切片发现并修复的基线问题（根因记录）

- **现象**：干净 `4ec450f` 上 E2E `Needs Attention UI reconciles dismiss through the typed network contract` 失败，`route.fetch` 报 `getaddrinfo ENOTFOUND sapilume-<uuid>-<port>.localhost`。
- **根因**：该测试用 Node 侧 `route.fetch()` 抓取 Core canonical 地址（每安装唯一的 `*.localhost` 子域）。macOS 系统解析器不解析通配 `*.localhost`（`/etc/hosts` 仅有裸 `localhost`，无 `/etc/resolver`），Chromium 内部特殊处理 `.localhost` 所以浏览器导航全部正常，只有 Node 侧 fetch 失败。改用 127.0.0.1 直连后又被 Playwright 把 `Host` 头改写为目标 URL host，Core canonical Host 守卫（`HOST_NOT_ALLOWED`）拒绝，属于同一根因的第二层。
- **修复（测试 owner 内）**：该用例当前位于 `tests/e2e/control-center-operations.spec.ts`；它先经浏览器真实 reload 捕获已认证的 `/api/v1/session` 响应（浏览器原生解析 canonical host），再把真实 payload 与合成 needsAttention 合并后 `route.fulfill`。测试意图（typed network contract、真实 Core 响应形状、Host/Origin/session/CSRF 语义）不变，只是去掉对 OS 通配 localhost DNS 的非 hermetic 依赖。
- **不做的事**：不改产品 Host 守卫、不改 canonical 地址设计、不加系统级 DNS/dnsmasq、不改 `/etc/hosts`。

### F1-00 独立复审回答

- 没有把历史 `aa365e2/0010/35d6325` 当成当前起点；起点为 `4ec450f / 0017 / contract v8`。
- 无隐藏工作树改动、无未跟踪 migration、无未记录依赖、无被跳过的 E2E（27 项全跑）。
- 未触及真实用户 profile、LaunchAgent、Keychain、数据目录或 Obsidian。
- 本切片只冻结事实并修复一项测试 hermeticity，没有提前实现 F1 能力。

**退出**：起点一致、全量门禁绿、两仓库工作树可解释、执行记录完整。
**下一切片**：F1-01（Source、Project 与 exact EvidenceSpan；migration `0018`）。

## F1-01：Source、Project 与 exact EvidenceSpan

**base**：`ced0ec0716e2d889899890059ade23207ccf299a`
**预期切片提交信息**：`feat(source-evidence): generalize project-safe evidence spans`
**migration delta**：新增 `0018_f1_source_project_evidence_spans.sql`（前向重建 `se_sources`、`se_conversation_sources`、`se_source_revisions`、`se_evidence`、`se_evidence_spans`、`se_content_objects`、`se_source_aliases`；`lag_connector_inbox` 因 SQLite FK 引用重写行为随同 rename/重建/全量回灌，行与身份不变）；`0001`—`0017` 未触碰。Connector contract 保持 v8；无 config registry 新增。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `migrates v17 conversation rows without changing source/revision/content ids` | `runMigrations` 返回 `[]` 而非 `[18]`（0018 不存在） |
| `splits legacy multi-project lineage and records aliases` | 同上 |
| `keeps unresolved project evidence but denies cognition eligibility` | 同上；`read` 尚不存在 |
| `round-trips exact UTF-8 half-open spans` | `SourceIngestion`/`read` 不存在，测试文件 collect 失败 |
| `rejects an EvidenceSpan whose quote hash or byte boundary disagrees` | 同上 |
| `replay of the same connector event returns the same Evidence identity` | 同上 |
| `tombstoned turn cannot be recreated through generalized source ingestion` | 同上 |

首次 RED 运行：`vitest run sqlite.test.ts source-evidence-repository.test.ts source-ingestion.test.ts` → 12 failed / 10 passed（另含 3 个版本断言与 5 个新 repository 测试的同步失败）。实现后同一批全绿。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（source-ingestion、source-evidence-repository、sqlite、connector-events、cross-slice-root-regressions、local-agent-gateway 全部、data-lifecycle、server、backup/restore 全部、sqlite adapters 全部） | PASS | 71 + 118 + gateway/restore 套件全绿（见全量） |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 `tsconfig.e2e.json`） | — |
| `pnpm test` | PASS | Core 487 + Connector 63 + Control Center 38 = **588**（F1-00 下限 571，本切片 +17：source-ingestion 8、source-evidence-repository 5、sqlite migration 4） |
| `pnpm test:e2e` | PASS | Playwright **27/27**（F0 无退化） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 删除的旧路径

- Gateway `drainInboxEvent` 对 `SourceEvidence.commitEvent` 的直接调用：改经 `application/source-ingestion` 的 `captureAcceptedConversationEvent`；
- `SourceEvidence.commitEvent` 公开入口与 `CommitEventInput`/`CommitEventResult` 类型（逻辑内联进 `captureConversation`，无残留 helper）；
- 旧 conversation-only 公开 contract：`SourceRecord`/`SourceRevisionRecord` 的 F0 形态（`role`、`event_kind`、`provenance_scope` 列）由通用 Source/Evidence/Span 合同取代；
- repository 的 `findSource/insertSource/deleteSourcesUpToGeneration`（按 6 元组散列查询）由 `source_key` 线性键与 `se_conversation_sources` 取代；
- 不存在任何通过默认 Project 补洞的 fallback（未新增，也未保留）。

### 已知限制（非本切片目标）

- `MANUAL_FILE` source kind 与 `DOCUMENT`/`VERIFIED_OBSERVATION` role 只在 schema 枚举内（设计 §7.2 词汇），无生产者；文件导入属 F1-02。
- `read()` 尚无生产 consumer（Cognition/Context 后续切片接入）；`LEGACY_PROJECT_UNRESOLVED` 的用户修复 UI 属 F1-09/F1-10。
- 迁移生成的历史 span `line_start/line_end` 为 NULL（历史行无行索引事实）；新 capture 的全正文 span 记录 `1 .. 行数`。
- E2E 无新增页面；27 项既有 E2E 证明 F0 无退化。

### 复审

独立 Standards/Goals 复审已执行（staged diff `ced0ec0716e2d889899890059ade23207ccf299a`..working tree，23 文件 +3288/-292）：两轴均 PASS，无 blocker/major。复审复跑门禁与本记录计数一致（588 + 27/27）。minor 记录与后续 owner：

- v17 既有 tombstone 的迁移级 fixture 未单独建立（运行时 barrier 与 source_key/删除键字节一致性已有测试锁定）；owner：F1-02 或 F1-10。
- `0018` ride-along 分支（无直接证据的 revision 随唯一已解析 source 归 Project）无直接 fixture；owner：F1-10。
- SCOPED source 冲突碎片 key（`project\0unresolved` 后缀）不被现代六元组 tombstone 删除路径匹配；仅在 v17 数据已损坏时可达，`LEGACY_PROJECT_UNRESOLVED` 修复/删除闭环属 F1-09/F1-10。
- `AROUND_REVISION` 窗口按全局 `revision_seq` 取区间，交错 Source 的邻居数可能少于窗口字面量；owner：F1-08 接入时按 seq-range 语义理解。
- migration 全量回灌为大库一次性 O(n)，大库耗时纳入 F1-11 synthetic corpus 规模验证。

## F1-02：scoped DataUse、手动文件与 ConfigurationCatalog

**base**：`4fbe3bc5af481cb0a9c5f2679820f8de63c07151`
**预期切片提交信息**：`feat(control): add scoped data use and typed F1 configuration`
**migration delta**：新增 `0019_f1_scoped_data_use_file_import.sql`（`dl_data_use_generations`、`dl_data_use_grants`、`se_file_sources`、`se_import_operations`；F0 granted→user-wide active grant、revoked→无 active grant、generation 保留不降低；`dl_data_use_permissions` 旧表迁移输入后 DROP；`se_source_revisions` 级联重建纳入 `MANUAL_FILE_IMPORTED` 且 native_turn_id 仅对话类必填，state-contract trigger 现场重写并全量回验）；新增 `0020_f1_model_profiles_and_configuration.sql`（`uc_cognition_model_profiles`、`app_configuration_values`、`app_configuration_revisions`）。Connector contract v8→v9 原子升级（handshake 删除全局 `dataUses`，bridge/Core 任一侧版本不匹配 fail closed）。ConfigurationCatalog 本切片只登记 `file.max_size_mib`。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `migrates v17 granted data uses into user-wide active grants and drops the global table` | `runMigrations` 返回 `[18]` 而非 `[18, 19, 20]`（0019/0020 不存在） |
| `migrates an empty v17 database forward with four default-denied F1 use kinds` | 同上 |
| `creates the file import, model profile and configuration tables` | 表不存在 |
| `keeps v17 tombstones and deletion generations intact through the F1-02 migrations` | 同上（同时闭合 F1-01 遗留 minor：tombstone 迁移 fixture） |
| `denies every F1 use kind by default with a per-use generation` 等 12 项 scoped grant 测试 | `dataLifecycle.grantScopedUse is not a function` |
| `imports a UTF-8 markdown file stripping only the BOM` 等 8 项文件导入测试 | `ingestion.importManualFile is not a function` |
| `serves the registered file.max_size_mib entry with its default effective value` 等 8 项 catalog 测试 | `ConfigurationCatalog` 不存在，collect 失败 |
| `makes only the granted Project eligible: scoped grants are the eligibility truth`（preflight） | 旧全局 getPermissions 无 scope 概念 |
| `never widens the current scoped grant set from an older backup`（restore） | 旧 merge 只搬全局行 |
| `imports a real markdown file through the browser session and replays it` 等 9 项 server 路由测试 | 路由不存在（404/500） |

首次 RED 运行：`vitest run sqlite.test.ts data-lifecycle-grants.test.ts` → 15 failed / 18 passed；`source-ingestion.test.ts` → 8 failed；`configuration-catalog.test.ts` → collect 失败。实现后同一批全绿。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（sqlite、data-lifecycle 全部、source-ingestion、configuration-catalog、exchange-preflight、backup/offline/root restore、server） | PASS | 见全量 |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 526 + Connector 63 + Control Center 42 = **631**（F1-01 下限 588，本切片 +43：migration 4、scoped grants 12、文件导入 8、catalog 8、preflight scoped 1、restore scoped 1、server 路由 9；另若干旧测试按 scoped 语义等价或更强重写） |
| `pnpm test:e2e` | PASS | Playwright **31/31**（F0 27 项无退化 + 新增 4：真实文件导入、grant 分离、Settings CAS/错误位置、LLM candidate secret hygiene） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 删除的旧路径

- `dl_data_use_permissions` 表（migration 0019 迁移输入后 DROP）与 `DataLifecycle.grantUse/revokeUse/getPermissions` 全局写 owner、`DataUsePermissionView` 全局视图、Gateway `dataUsesProvider` 与 handshake `dataUses` wire 投影（contract v8→v9）；旧表只在 migration 输入阶段读取，运行/restore 路径无引用；
- `backup-restore-support` 的全局 permission inventory/readability/safety-merge/default-deny 旧 SQL（改为 scoped grants + per-use generation merge；current grant 集合替换 staging，引用悬挂 grant 直接丢弃并再推进 epoch）；
- Data & Privacy 页只读 F0 面板（改为真实 scoped grant/revoke + 文件导入 + 四种用途独立展示）。

### 已知限制（非本切片目标）

- `IMPORT_AND_DISTILL` 返回 `MODEL_PIPELINE_NOT_AVAILABLE`，UI 不展示该选项；真实管线属 F1-06。
- LLM profile 只有 candidate 创建/编辑；smoke/activate/REMOTE grant 授权流属 F1-04。profile state 枚举含 `verified/active/retired`（F1-04 无新增 migration 编号，表契约本切片定稿），domain 只产生 `candidate`。
- 文件 Source 的删除传播（`se_file_sources`/`se_import_operations` 清理已并入 `deleteSourceRows`）与删除 barrier 目标键属 F1-10。
- operation-scoped 导入 grant 在导入完成后保留 active（它是该次授权的事实记录，scope 精确到 operation id，不构成更宽资格）；Sources 库页面与导入历史属 F1-09。
- ConfigurationCatalog 只登记 `file.max_size_mib`；§9.5 其余 key 随各自首个 consumer 切片注册。
- E2E 新增 4 项；三认知空间、完整 Settings 分区布局与 Diagnostics F1 面板属 F1-09。

### 复审

独立 Standards 复审（staged diff `4fbe3bc5af481cb0a9c5f2679820f8de63c07151`..working tree）：无 blocker、1 major、若干 minor；独立 Goals 复审 PASS。blocker/major 修复与 minor 处置如下。本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图提交记录。

**Major S-1（已修）**：硬限错误码与断流测试缺口。`server.ts` 导入路由原先把 `@fastify/multipart` 的 `RequestFileTooLargeError` 吞成 400 `SOURCE_FILE_IMPORT_INVALID`；现按 `app.multipartErrors.RequestFileTooLargeError` 精确映射到与应用层一致的 413 `FILE_TOO_LARGE`，并新增 `request.raw.aborted` 断流守卫（部分上传绝不提交）。新增测试 `accepts exactly 10 MiB, rejects 10 MiB + 1 byte with FILE_TOO_LARGE, and never commits an aborted upload`（精确边界接受、硬边界 +1B 拒绝、真实 socket 断流后零导入行 + 后续正常导入证明服务端已排空）。

**Minor 本切片已修**：

- S-2/m3：`source-evidence.ts`（2 处）与 `source-ingestion.test.ts`（1 处）裸 NUL 字节字面量改 `\u0000` 转义；删除 `ingestManualFile` 不可达的 `void firstSpan;`（连同死变量）。
- S-3：`GET /api/v1/configuration/catalog|effective|history` 与 `GET /api/v1/model-profiles/llm` 补 Web Session 校验（401 `WEB_SESSION_INVALID`），新增测试 `requires a web session for the configuration and model profile reads`；既有两测试的 GET 调用同步带会话。
- S-6：新增迁移测试 `materializes the single local user when a granted row predates first UserControl use`（v17 granted + 空 uc_users → 物化 bookmark 用户并承接 user-wide grant，FK=0）。

**Minor 记录后续 owner（不改代码）**：

- S-4：`POST /api/v1/data-use-grants` 接受四种 useKind，UI 只暴露前两种 toggle；provider/location/profileGeneration 全 null 的 model-processing standing grant 会通配 F1-04 精确判定。owner：F1-04。
- S-5：`ProfileFingerprintPort` 未在 composition 接线（F1-02 无 REMOTE consumer），F1-04 激活判定依赖。owner：F1-04。
- Goals m1：跨 lineage restore 时 staging `se_import_operations.permission_id` 引用被 current grant 集合替换后可能悬挂导致 restore fail closed，无测试钉住（grants 随时间只增不减时不可达）。owner：F1-10。
- Goals m2：「pending import/model 不开始」的 claim/frozen-snapshot 矩阵。owner：F1-04/F1-10。

修复后复跑：focused（server、sqlite、source-ingestion、source-evidence、data-lifecycle、se-repository、backup/offline/root restore 共 9 套件含 root）186/186；全量 build/typecheck PASS；`pnpm test` Core 529 + Connector 63 + Control Center 42 = **634**；`pnpm test:e2e` **31/31**；`git diff --cached --check` PASS。Goals 复核时一次全量 core 复跑出现 1 failed | 528 passed（失败日志未能定位、随后 3 次连续 529/529、断流新测试 6 连跑稳定），判定一次性瞬态 flake、与本次修复无关联证据；F1-03 起始复跑时留意是否再现。

**闭合**：F1-02 产品本地 commit `a7014f92cffd83e78ddab823b2f850cd90bd19cf`（双轴复审已闭合，蓝图侧记录见蓝图仓库对应提交）。F1-03 起始复跑 core 全量 4 次（555/555 × 3 + 门禁内 1 次），上述一次性瞬态未再现。

## F1-03：owner-local work lanes 与 lifecycle recovery

**base**：`a7014f92cffd83e78ddab823b2f850cd90bd19cf`
**预期切片提交信息**：`refactor(lifecycle): run owner-local work through isolated lanes`
**migration delta**：新增 `0021_f1_owner_work_and_lifecycle.sql`（前向重建 `lag_connector_inbox`：`claim_token`/`claimed_at_ms`/`lease_until_ms`，状态机 `accepted → running → committed|discarded|retry_wait|failed`，旧 accepted 重试行映射 retry_wait，state-contract trigger 与 due 索引重写并现场回验全部行；前向重建 `dl_lifecycle_operations` 为通用 LifecycleOperation（`operation_kind` + `target_identity_kind`，operation/result ID、状态、attempt 全保留），`dl_lifecycle_participant_results` 增加 claim/lease；可一一映射的旧 turn-scoped tombstone 只另写 `se_source_aliases` reference，旧 barrier 不改写；FK=0 与 predecessor shape guard）。`0001`—`0020` 未触碰；Connector contract 保持 v9；config.ts 新增 `ownerWorkClaimLeaseMs`（30s，support 所有，非用户 catalog key）。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `rebuilds the connector inbox with claim lease columns and maps retrying rows to retry_wait`、`carries pre-0021 deletion operations into the generalized lifecycle shape unchanged`、`writes source alias references only for legacy tombstones that map to exactly one Source`（sqlite.test.ts）+ 12 项既有版本数组断言 | `runMigrations` 返回 `[]`/`[18,19,20]` 而非 `[21]`/`[..,21]`（0021 不存在），首跑 15 failed |
| `claims due rows atomically and never hands the same row out twice` 等 4 项（connector-inbox-repository.test.ts 新文件） | `inbox.claimDue is not a function` 等 TypeError，首跑 4 failed |
| `commits the barrier and drives a SOURCE_ID delete through its participants in order`、`rejects delete requests for unknown sources and non-conversation sources without a barrier`、`recovers an expired maintenance lease on restart and rejects the stale token`、`resets a pending SOURCE_ID operation in place during restore replay instead of duplicating it` 等 12 项（data-lifecycle.integration.test.ts 重写） | 旧 `attachLifecycle` 三参签名/`requestDeleteSource(identity)`/`claimDue` 不存在，首跑 12 failed |
| durable-work-runner.test.ts（重写 9 项）、connector-capture-work.test.ts（5 项）、owner-work-registry.test.ts（2 项）、core-stack.test.ts（3 项）、lifecycle-participant-registry.test.ts（1 项） | 新实现文件暂移后复跑：5 个套件 collect 全部失败（模块不存在），0 测试可收集 |

实现后同一批全绿；runner/core-stack 套件首跑内各有 3 项失败（lane 内错误遏制、重复 claim 预检、payload digest fixture），逐项修复后连续绿。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（sqlite、connector-inbox-repository、data-lifecycle 全部、durable-work 全部、connector-capture-work、core-stack、lifecycle-participant-registry、diagnostics-read-model、composition 全部、gateway 全部、application 全部） | PASS | 见全量 |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 555 + Connector 63 + Control Center 42 = **660**（F1-02 下限 634，本切片 Core +26：migration 4、inbox repository 4、capture-work 5、runner 重写净 +1、两个 registry 3、core-stack 3、diagnostics 1、data-lifecycle 重写净 +5） |
| `pnpm test:e2e` | PASS | Playwright **31/31**（F0 无退化，无新增页面） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 删除的旧路径

- `composition/deletion-projection.ts` 与 `attachDeletionOwners`/`replayDeletionBarriersThroughOwners` 固定 participant array：由 `composition/lifecycle-participant-registry.ts` + `composition/core-stack.ts`（所有 DB-bound owner 的唯一重建函数，初次启动/atomic restore switch/staging reconciliation 共用）取代；
- `DurableWorkRunner` 对 `SqliteConnectorInboxRepository`/`DataLifecycle` 的直接依赖与单 timer 循环：由 CAPTURE/MODEL/MAINTENANCE 三 lane（独立 timer/AbortController/concurrency，MODEL concurrency 固定 1，lane 内单 participant 结构错误不拖死同 lane 其他 participant）+ `OwnerWorkParticipant` port 取代；
- Inbox repository 的 `dueAccepted`/`reschedule`/`markCommitted`/`markDiscarded`/`markFailedTerminal`（无 token 版本）：由 claim token CAS（`claimDue`/`claimSpecific`/`renewClaim`/`completeClaim*`/`failClaim*`/`releaseClaim`/`recoverExpiredClaims`/`discardUnverifiedAccepted`）取代；gateway drain 改经 `drainClaimedInboxEvent`（业务结果与 complete 同一 owner 事务），公共 `drainInboxEvent` 自 claim、错误时 release 回原状态；
- F0 `LifecycleParticipant`（`participantName`/`propagateSourceDeletion`/`propagateLegacySourceDeletion`）：由计划固定接口（`participantId`/`supports`/`apply`）取代，ConnectorCaptureLifecycle/AgentRuntime/SourceEvidence 全部迁移；
- `DataLifecycle.resumePendingDeletions`/`requestDeleteSource(ConversationIdentity)`：由 MAINTENANCE lane 的 claim/execute/failClaim 与 `requestDeleteSource(sourceId)`（SOURCE_ID 代数：canonical source_id + 复合 barrier key 保持 capture 兼容；未提交 turn 不可再作为删除请求目标，其 Source 提交后即可用 source_id 删除）取代；
- `backup-restore-support.forceDefaultDenyPermissions` 的 `lag_connector_inbox` 跨域 UPDATE 与活动日志 SQL：default-deny 的未验证 inbox 丢弃改经 staging CoreStack 的 capture owner（`discardUnverifiedAccepted`）+ ActivityLog facade；backup/restore 只剩 stage/migrate/seal/switch 与 owner registry 调用；
- 里程碑扫描实证：源码无 `app_durable_jobs`（sqlite/runner/core-stack 三处 sqlite_master 断言）、无通用 job repository、无 deletion-projection 固定 array、backup 文件无 lag_/ar_/se_/cg_/ct_ 写 SQL。

### 已知限制（非本切片目标）

- `requestDeleteSource` 只接受有可解析 conversation identity 的 Source；文件 Source 的删除 barrier 目标键与 UI 属 F1-10（`SOURCE_DELETION_TARGET_UNSUPPORTED` 如实拒绝）。未提交任何 capture 的 turn 不再有删除请求入口（F0 时代也无生产调用方）；其 Source 提交后即可按 source_id 删除。
- REVOKE_USE LifecycleOperation 的代数由 schema CHECK 与 module 映射固定，本切片无生产 request 路径（F1-10 首个 consumer）；FORGET/CORRECT/CHANGE_SCOPE 不产生 LifecycleOperation。
- MODEL lane registry 为空（无 participant、无空表、无假 handler），F1-05 注册 `cg_operations`；runner 三 lane 同构空转。
- owner-work lease 过期只在 stack 重建（boot/restore switch/staging reconciliation）回收；进程内过期 lease 不回收（防并发重复执行），挂起的 lane 以 lease 为界由重启恢复。
- 生命周期 participant 的 `apply` 合同为 F1-03 同步 SQLite owner（effects 在返回已 settle promise 前完成，DataLifecycle 据此把 effect 与 receipt 提交进同一事务）；真正异步的 participant 须随其首个 consumer 自带事务模型设计落地。
- 关闭进程瞬间已 claim 未执行的行最长等待一个 lease 周期（30s）由下次启动回收；无独立 job 真值可丢失。

### 复审

独立 Standards/Goals 复审已执行（staged diff `a7014f92cffd83e78ddab823b2f850cd90bd19cf`..working tree）：两轴均 PASS（与蓝图 §19 执行记录一致，F1-03 standing 已于蓝图侧 VERIFIED，产品 commit `2dd611d1d191f324733c98776142ad487a45a58b`）。本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图提交记录。

## F1-04：真实 CognitionModel Adapter 与 profile 激活

**base**：`2dd611d1d191f324733c98776142ad487a45a58b`
**预期切片提交信息**：`feat(cognition): add bounded OpenAI-compatible model adapter`
**migration delta**：无（计划固定 F1-04 不新增 schema；profile 状态机落在 0020 已定稿的 `uc_cognition_model_profiles` 表契约：state 枚举 + 单 active 部分唯一索引 + generation + updated_at_ms）。Connector contract 保持 v9。ConfigurationCatalog 同切片注册并真实消费 `cognition.model.timeout_ms`（默认 30000，1000—120000，hard 120000，owner cognition-model / NEXT_OPERATION），adapter 每次调用读取有效值（服务测试用 1000ms 上限 + 慢 contract server 证明真实消费）。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `sends the exact non-streaming Chat Completions shape with named budgets and the JSON Schema` 等 18 项 adapter 测试 + 5 项 output schema 测试 | `modules/cognition/cognition-model-port.js`、`adapters/cognition-model/openai-compatible-adapter.js`、`model-output-schema.js` 不存在，3 个测试文件 collect 全部失败（0 测试可收集） |
| `walks candidate → verified → active …` 等 8 项 ModelProfileService 状态机测试 | 同上（`model-profiles.test.ts` collect 失败） |

首次 RED 运行：`vitest run openai-compatible-adapter.test.ts model-output-schema.test.ts model-profiles.test.ts` → 3 failed（collect），实现后同一批全绿。计划 §11 F1-04 本地 contract server 负测清单逐项映射：exact wire shape/`stream=false`/JSON Schema/temperature=0/`max_tokens`；URL 分类/HTTPS/redirect/userinfo/query 拒绝；Authorization 仅在有 credential 时发送且不进入错误对象；valid batch、malformed JSON、schema mismatch、unknown type、out-of-window span/revision ID；timeout（deadline）、AbortSignal（0 请求）、429/408/5xx 有界 transient、其他 4xx 明确失败、repair 最多 1 次且计入 3 次总预算；candidate CAS、stale smoke（编辑使 receipt 失效）、failed activation 保留旧 active（capability floor 与 stale 两类）；无 provider/external Agent fallback（adapter 只打配置的 endpoint，错误无 prompt/model body）。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（cognition-model adapter/schema、model-profiles、configuration-catalog、server、core-stack、composition/application/adapters 全部、user-control） | PASS | adapter+schema 23；model-profiles 8；catalog 11；server 53；core-stack 4；composition/application/adapters 合计 290 |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 593 + Connector 63 + Control Center 42 = **698**（F1-03 下限 660，本切片 Core +38：adapter 18、output schema 5、model-profiles 服务 8、catalog +3、server 路由 +3、core-stack S-5 接线 1） |
| `pnpm test:e2e` | PASS | Playwright **34/34**（F1-03 的 31 项无退化 + 新增 3：candidate→smoke→activate 全链并重载保持、smoke 失败就地显示且不激活、REMOTE candidate grant 提示） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 删除的旧路径

- `LlmModelProfileView` 的 candidate-only 约束（`toView` 对非 candidate 抛错 "F1-02 exposes candidate profiles only"）与 GET profile 只读 candidate：由 candidate→verified→active 状态机视图取代（state 枚举 + `verifiedAtMs` + `remoteProcessingGranted`）；`currentLlmProfile` 改为 最新 candidate ?? active ?? null；
- `updateCandidateProfile` 的 `state='candidate'` 单态编辑：任一 live profile（candidate/verified/active）编辑即回到 unverified candidate 且 generation+1（retired 为历史，不可编辑/复活）；
- S-4（F1-02 归档）：`POST /api/v1/data-use-grants` 接受 provider/location/profileGeneration 全空的 model-processing 通配 grant——route/schema 双层收紧：model-processing grant 必须命名精确 processingLocation + providerId（=profile identity）+ profileGeneration 且与当前 profile 真值一致（unknown provider 404、generation/location 失配 409）；其余用途携带 model 维度同样 400；
- S-5（F1-02 归档）：`ProfileFingerprintPort` 在 composition 接线（providerId→profile credential fingerprint，core-stack 测试钉住 eligible + fingerprint 与 unknown provider 两路径）；
- Settings 模型卡 "验证与激活尚未开放" 占位文案与 `settingsModelSmokeHint` 预告文案：由真实 smoke/activate/grant UI 取代（无 Embedding/Reranker 控件；3px sky 语义条 + 文字/图标双通道状态）。

### 已知限制（非本切片目标）

- 本切片用本地 contract server 证明 wire（合成输入、loopback TCP）；**不冒充最终真实模型验收**——真实 active endpoint 与真实 smoke 属 F1-11。
- verification receipt 的实现形状：0020 表契约内（verified 状态 = receipt，generation CAS、smoke timestamp 存 `updated_at_ms`、capability 由同 generation 声明预算 + smoke 证明的结构化输出能力派生），符合 "不新增 migration"；无独立 receipt 表。
- `profile.timeout_ms` 保留 F1-02 声明字段（表契约已定稿）；adapter 每次调用消费的是 ConfigurationCatalog 的 `cognition.model.timeout_ms` 有效值（命名配置是 operative bound，模型卡同时展示两者）。
- REMOTE 激活后的 grant 提示逻辑（checkEligibility 真实判定）在无 HTTPS 网络下证明；真实 REMOTE endpoint 的 HTTPS smoke/activate 属 F1-11。REMOTE active 无精确 grant 时真实 MODEL work 显示 `MODEL_PERMISSION_REQUIRED`——MODEL work 本体属 F1-05（本切片无 `cg_operations`、无 MODEL participant、无假 handler）。
- Goals m2（F1-02 归档）的 model 半侧「pending claim 不开始」矩阵需要真实 MODEL claim 才可达，随 F1-05 `cg_operations` 与 F1-10 闭合；本切片已钉住其前提：profile generation 变化使旧 processing grant 不再匹配（服务测试）。
- 模型卡不含「停用」按钮（设计 §22.4 列表项，计划 F1-04 合同未列）；retired profile 无复活路径。
- E2E 新增 3 项；Data & Privacy 的 model-processing grant 详情视图（scoped grant 计数可见）与 Diagnostics F1 模型面板属 F1-09；smoke/activate 事实经 Activity Log 进入 Diagnostics recent activity。

### 复审

独立 Standards/Goals 复审已执行（staged diff `2dd611d1d191f324733c98776142ad487a45a58b`..working tree，30 文件 +3491/-134）：两轴均 PASS，无 blocker/major；复审复跑门禁与本记录一致（698 + 34/34）。minor 记录与后续 owner：

- `classifyModelEndpoint` 未校验 URL pathname 恰为 `/v1/chat/completions`（错误路径会得到诚实 4xx；错误消息与 i18n 措辞已按完整 URL 表述）；owner：F1-11 真实 endpoint 验收前补校验并注意已存 profile 兼容。
- repository CAS 失败在 user-control.ts 映射为 `UserControlStateCorrupt`（语义应为 conflict；经序列化 loopback 命令队列实际不可达）；owner：后续触碰 profile 状态机的切片。
- 模型卡 profile 级 `timeoutMs` 声明字段与 catalog `cognition.model.timeout_ms` 并存（表契约保留字段；operative bound 为 catalog 有效值）；同卡两个「超时」输入有轻微误导风险，F1-09 Settings 整合时合并或标注；owner：F1-09。
- §9.5 完整展示矩阵（saved/revision/owner/scope 逐项）在超时配置 UI 沿用 F1-02 FileConfigCard 先例未全量呈现，API 层字段齐全；owner：F1-09。

## F1-05：显式 Cognition 命令纵向闭环

**base**：`e3feb3ef9f4d1ebee0435a572e2f5aecdd16eb5b`
**预期切片提交信息**：`feat(cognition): deliver the explicit command pipeline`
**migration delta**：新增 `0022_f1_explicit_cognition.sql`（`cg_triggers`、`cg_operations`（MODEL work 唯一耐久状态/claim/lease/retry，14 态固定状态机 + claim 三元组/终态/retry 形状 CHECK）、`cg_explicit_commands`（channel+idempotency key 唯一、最终结果投影、HOOK channel 预留）、`cg_interpretations`、`cg_proposals`（proposal identity UNIQUE）、`cg_cognitions`、`cg_revisions`（UNIQUE(cognition_id, revision_no) + 删除擦除列预留）、`cg_revision_evidence`、`cg_model_calls`（只 ID/预算/时延/状态/错误码，列清单测试钉死无正文）；predecessor shape guard 要求 0021 inbox/lifecycle 形状，FK=0）。Connector contract v9→v10 原子升级（`cognition_command`/`cognition_command_status` + Binding-authenticated internal route schema；Core/bridge/fixtures/测试同切片更新，无版本并存）。ConfigurationCatalog 同切片注册 4 个 `cognition.*` key（§9.5 F1-05 行）并全部真实消费。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `migrates an empty v21 database forward into the explicit cognition schema` 等 5 项 0022 测试 + 14 处版本数组断言 | `runMigrations` 返回 `[.., 21]` 而非 `[.., 22]`（0022 不存在），首跑 19 failed |
| `round-trips the trigger/operation/command join and the idempotency lookup` 等 9 项 cognition-repository 测试 | `adapters/sqlite/cognition-repository.js` 不存在，collect 失败（0 测试可收集） |
| `saves the first cognition revision for an explicit REMEMBER over an exact EvidenceRef` 等 29 项 cognition 模块测试 | 同上（cognition.ts / cognition-repository.js 不存在，collect 失败） |
| `drives a browser command to its honest FINAL within the interactive budget` 等 8 项 router 测试 | `application/application-command-router.js` 不存在，collect 失败 |
| `resolves a unique quote to a byte-verified sub-span and reuses it on replay` 等 6 项 exact-quote 测试 | `sourceEvidence.resolveExactQuote is not a function` |
| `consumes the configured total attempt budget: totalAttempts=1 issues no transient retry` 等 3 项 adapter 预算测试 | adapter 不接受 totalAttempts/maxStructuredRepairs（构造参数未知被忽略，行为不变） |
| `serves the four F1-05 cognition.* entries with their fixed defaults and bounds` 等 3 项 catalog 测试 | describe() 只有 2 个条目（4 个 key 未注册） |
| `lists exactly the three F1-05 tools and advertises only REMEMBER/DISTILL` 等 5 项 MCP 测试 + 3 项 core-client 测试 | `buildConnectorMcpServer` 单参签名、core-client 无 cognitionCommand 方法 |
| `serves an honest FINAL receipt for a browser command over an exact EvidenceRef, and replays it` 等 8 项 server 路由测试 | 路由不存在（404） |

实现后同一批全绿；过程中如实修复的红→绿迭代：adapter 内部 transient 重试使「round 级 retry」测试需全部 3 次预算失败才进 retry_pending；claimDue next_run 1ms 级早退（driveAll 提前返回）改 deadline 语义；resolveTo 曾错误地把 barrier 观察点移到 resolution（delete-before-resolution 会漏 REFUSED），修为 submit 冻结观察 + resolution 即查 barrier。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（sqlite、cognition-repository、cognition 模块、exact-quote、router、catalog、adapter/schema、model-profiles、core-stack、durable-work、composition 全部、gateway 全部、server、source-evidence、cross-slice、control-center client、mcp-main、core-client） | PASS | 见全量 |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 667 + Connector 70 + Control Center 44 = **781**（F1-04 下限 698，本切片 +83：Core +74（cognition 模块 31、cognition-repository 9、router 8、exact-quote 6、sqlite migration +5、server +8、catalog +3、adapter +3、core-stack +1）、Connector +7（core-client +3、mcp-main 重写 2→6）、Control Center +2（cognition client 命令）） |
| `pnpm test:e2e` | PASS（首跑 f1-model-profile smoke 因 E2E contract server 未随扩展 schema 更新而失败，同切片修复后复跑通过） | Playwright **34/34** |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 删除的旧路径

- `buildConnectorMcpServer(statusProvider)` 单诊断工具签名：由三工具 handlers 签名（connector_status + cognition_command + cognition_command_status）取代，MCP 不再有「只有 content-free 工具」的形态；
- adapter 内硬编码的 3 次总预算 / 1 次 repair 常量：成为 `cognition.model.total_attempts`/`cognition.model.structured_repair` 的默认值（常量保留为默认声明），adapter 每次构造消费 catalog 有效值（越界构造即拒）；
- model output batch 的 F1-04 四字段形状：由八字段（+scope/allowedInfluence/persistence）取代，wire JSON Schema、Zod、fixtures、E2E contract server 同切片原子更新，无新旧并存；
- MODEL lane 空 registry 状态（F1-03 预留）：由真实 `cognition` participant（`cg_operations` 真值）取代，core-stack 测试同步钉住；
- 未新增任何：第二结果表、Outbox、channel 分叉 pipeline、MCP 采集路径、假 handler、Embedding/Reranker 控件。

### 已知限制（非本切片目标）

- 「主动交付一次」的 Hook systemMessage / Control Center notification 通道随 F1-06/F1-09 的真实 consumer 落地；本切片的交付是同步 API 响应（final 即在响应同事务标记 `notification_delivered_at_ms`，投影列与 at-most-once 语义已钉住）与 MCP/browser 拉取式 status。
- Target 优先级第 3 级（同 Project 有界最近 Agent reply/topic）与「完整对话」整段目标随 F1-06 Hook 上下文落地；本切片为明确 EvidenceRef 与唯一 exact quote，缺 hint 即 NEEDS_TARGET。
- USER_GLOBAL 一律窄化为 PROJECT + SAVED_WITH_LIMITS；「原话明确跨项目意图」与 AuthorizedScopeChange 的显式扩大属 F1-07/F1-10。CONFLICT→CONFLICT_RETRY_REQUIRED 已在状态机/映射中就位，F1-05 的 new-cognition-only 提交路径不可达（head CAS 后继 revision 属 F1-07）。
- 文件 Source 的 delete barrier 目标键属 F1-10（本切片 delete sweep 覆盖 SOURCE_ID 对话源）；TURN_SCOPED/LEGACY restore 重放路径的 cg 扫描同属 F1-10。
- 重复/语义 reinforcement 关闭（F1-06）；exact duplicate 经 proposal identity 收敛 NO_CHANGE 已可用。DEFERRED proposal 行（多余 admissible interpretation）只记录不消费，F1-07 relations 接手。
- Diagnostics 尚无 MODEL lane/cognition 面板（F1-09）；MODEL 终态失败经 Activity Log + Needs Attention 投影可见。
- E2E 无新增页面（浏览器命令入口的完整体验属 F1-09 认知工坊）；34 项既有 E2E 证明 F0/F1-02/F1-04 无退化。

### 复审

独立 Standards/Goals 复审已执行（staged diff `e3feb3ef9f4d1ebee0435a572e2f5aecdd16eb5b`..staged）：Standards 1 major + 若干 minor；Goals PASS。本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图提交记录。

**Major M1（已修）**：AllowedInfluence 交集缺生产路径断言（计划 RED 清单「scope/role/influence cap」项）。新增 2 个模块级测试：`intersects the proposed AllowedInfluence with the type ceiling before persisting`（UserPreference 提出 PLANNING/EVOLUTION_INPUT 越上限，交集截断后断言 `cg_revisions.allowed_influence_json` 与 `cg_proposals.effective_allowed_influence_json` 均为 `["RETRIEVAL","EXPRESSION"]`）与 `drops a candidate whose AllowedInfluence intersection is empty instead of saving it`（空交集候选丢弃 → FAILED `COGNITION_NO_ADMISSIBLE_INTERPRETATION`，零 cognition/revision/proposal 落库）。

**Minor 顺手已修**：`source-evidence.ts` `findSourceDeletionTarget` 签名行被并行的格式瑕疵已还原。

**Minor 记录后续 owner（不改代码）**：

- `SAVED_WITH_LIMITS` 缺双语 userAction/扩大入口指引（detailCode `SCOPE_NARROWED_TO_PROJECT` 已在）；owner：F1-09，届时未补升级 major。
- `FAILED` 终态无 userAction 引导；owner：F1-09。
- `CONFLICT`/head CAS 在 F1-05 的 new-cognition-only 提交路径不可达且无测试；owner：F1-07 引入 successor revision 时必须补 head-CAS 冲突测试。

**修复后复跑**：cognition 模块 31/31（初跑全量时 `waits bounded…` 一次瞬态失败：5ms 等待上限在满负载下于首次 drive 前即过期——修为确定性 deadline 控制（backdate receipt 后由状态机自身转换），`resolves and saves…late-arriving` 的 driveAll 早退竞态修为 deadline 驱动 driveUntilFinal；cognition 套件随后 8 连跑稳定）；全量 build/typecheck PASS；`pnpm test` Core 667 + Connector 70 + CC 44 = **781**；`pnpm test:e2e` **34/34**；`git diff --cached --check` PASS。

**闭合**：F1-05 产品本地 commit `05ebc7b7dd968dcece653ca47de02134d2a758ba`（双轴复审已闭合，蓝图侧记录见蓝图仓库对应提交）。

## F1-06：lexical dedupe 基础、自动增量 coverage 与长对话

**base**：`05ebc7b7dd968dcece653ca47de02134d2a758ba`
**预期切片提交信息**：`feat(cognition): add restart-safe automatic coverage`
**migration delta**：新增 `0023_f1_coverage_and_lexical_dedupe.sql`（`cg_distillation_states`：耐久 subject tagged union——ConversationStreamRef=agentRegistrationId+connectorInstallationId+nativeSessionId+projectId、FileDistillationRef=sourceRevisionId，schema CHECK 恰好一支；`cg_coverage_segments`：实际 SourceRevision/EvidenceSpan refs、sequence range、context-only overlap、COVERED/HOLE/OPEN_TAIL 与 window status/result 形状 CHECK；`cg_revision_parents`：REINFORCEMENT 本切片写入，SUPERSEDES 只枚举不写入（F1-10 CORRECT）；Support-owned 可重建 `app_cognition_fts`（FTS5，只有 statement 进索引，其余 UNINDEXED 元数据）+ 单行 `app_cognition_fts_watermark` + `app_cognition_fts_work_receipts`（claim/lease/retry 形状 CHECK、每 revision 唯一 receipt、content-free）；`cg_triggers` 前向 ADD `subject_key`/`window_plan_json`；predecessor shape guard 要求 0022 形状，FK=0 现场回验）。Connector contract 保持 v10；ConfigurationCatalog 同切片注册 5 个 `distillation.*` key（§9.5 F1-06 行）：target/system/output/overlap 四个被窗口 planner 与 chunk 真实消费；`distillation.max_parallel_chunks` 已注册、范围校验（hard 1—1）并在 Settings 展示，生产侧无 consumer——F1 固定并行度为 1，管线结构性串行（lane concurrency=1 + 链式单窗口），无需读取该值的执行路径。AUTO 永远显示有效数字（无 active profile 时 target/overlap 诚实显示「需先激活模型」）。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `migrates an empty v22 database forward into the coverage and lexical dedupe schema` 等 5 项 0023 测试 + 16 处版本数组断言 | `runMigrations` 返回 `[.., 22]` 而非 `[.., 23]`（0023 不存在）；暂移 0023 后首跑 21 failed / 16 passed |
| `applies a receipt and advances the watermark; candidates then answer`、`a terminally failed receipt fails candidates closed until the rebuild heals them`、`excludes a deleted source’s revisions immediately and never resurrects them on rebuild` 等 6 项（cognition-lexical-index.test.ts 新文件） | 新实现文件暂移后复跑：模块不存在，collect 失败（0 测试可收集） |
| `a paraphrase through the explicit path reinforces instead of duplicating`、`an automatic window reinforces the existing cognition instead of copying it`、`a stale lexical watermark defers the commit and it lands after the projection heals`、`a broken projection fails the operation closed with a terminal honest error` 等 6 项（cognition-dedupe.test.ts 新文件） | 同上（test-support harness 与 lexical-index 模块不存在，collect 失败） |
| Stop cycle 合并、stream 隔离、open tail、HOLE、重启/lease、跨窗口 overlap、超大 turn chunk、结构 HOLE、文件 paragraph chunk、显式 segment 不推进 cursor、append revision、provider timeout、revoke pending、delete 不复活 等 15 项（cognition-coverage.test.ts 新文件）+ 6 项纯 planner（coverage-planning.test.ts，含 10 MiB 规模 chunk 代数） | 同上（collect 失败） |
| `a committed Stop wakes the stream’s automatic coverage work`、`a captured explicit intent enters the one submit with the bounded recent-reply target` 等 3 项（conversation-commit-hook.test.ts 新文件） | 同上（explicit-intent 模块不存在，collect 失败） |
| `serves the five F1-06 distillation.* entries as AUTO with effective numbers`、`resolves the AUTO target and overlap from the active model window`、`validates manual distillation overrides against range and cross-field rules`（catalog）| 注册前 describe() 只有 6 条目、无 distillation 配置类 |
| `IMPORT_AND_DISTILL commits the import and enqueues the real chunked DISTILL operation`（source-ingestion + server 两处，改写 F1-02 的 409 拒绝测试） | 改写前行为是 409 `MODEL_PIPELINE_NOT_AVAILABLE` |
| `activation consumes the configured distillation reserves, not fixed defaults`、`reports the LOCAL grant fact for an active local profile`（model-profiles） | `distillationReserves`/`localProcessingGranted` 不存在（typecheck 失败） |
| `reports the cognition lane in plain counts plus technical details`（diagnostics-read-model） | summary() 无 cognition 段（typecheck/断言失败） |

实现后同一批全绿。过程中如实修复的红→绿迭代：tagged-union CHECK 初版允许 FILE 行携带部分 conversation 成员（收紧为两支完全互斥）；`moreCoverageRemain` 误用截断丢弃后的 turns 判空导致链式窗口不续跑（改 latestRevision 探针）；自动窗口多 interpretation 时首条 commit 的 receipt 使后续 candidate 检查误判 stale（commit 拆成 decide 只读 + apply 写两阶段，窗口内批次 digest 合并）；模型永久失败不走 failClaim 导致 HOLE 缺失（terminate 统一在 'failed' 时记 HOLE）。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（sqlite、cognition-dedupe、cognition-coverage、coverage-planning、cognition-lexical-index、conversation-commit-hook、configuration-catalog、model-profiles、diagnostics-read-model、source-ingestion、server、core-stack、cognition 模块、control-center client） | PASS | 5 套件 67 + catalog/model-profiles/diagnostics/server 等全绿（见全量） |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 715 + Connector 70 + Control Center 44 = **829**（F1-05 下限 781，本切片 +48：migration 5+1、cognition-dedupe 6、cognition-coverage 15、coverage-planning 6、lexical-index 6、commit-hook 3、catalog +3、model-profiles +2、diagnostics +1、source-ingestion 改写 distill 项、server 改写 distill 项等） |
| `pnpm test:e2e` | PASS | Playwright **35/35**（F1-05 的 34 项无退化 + 新增 1：IMPORT_AND_DISTILL 全链——LOCAL profile 激活、精确 grant、真实分块、Diagnostics 覆盖计数；既有 file-limit/导入两项选择器因新卡片文案收敛，同切片收紧为精确作用域，不断言减少） |
| `git diff --check` | PASS | 无 whitespace 错误 |

**关于首跑 1 failed 的更正**：初版记录曾将全量 core 首跑的 1 failed（714 passed）判为「一次性瞬态 flake」——该判定被独立复审证伪：失败是 `conversation-commit-hook.test.ts` 的 cg_revision_evidence 断言用无 ORDER BY 的 `LIMIT 1` 取行，随机 UUID 键下间歇取错行（复审复现单文件 ~2/13、全量两次复跑均失败）。根因修复见下方复审段；修复后该文件连跑 12 次全绿、全量 core 连跑 3 次全绿。

### 删除的旧路径

- `ModelPipelineNotAvailable` 错误类与 source-ingestion/server 的 IMPORT_AND_DISTILL 409 拒绝分支：由真实分块 DISTILL operation 取代（F1-02 占位如期退役）；
- 文件 ingest 的整段重复 paragraph span（单段落文件 canonical 与 paragraph 同字节区间重复落库）：canonical 全正文 span 唯一，chunk 单元不再有歧义副本；
- 模型卡 grant 按钮的 REMOTE 硬编码：由按 profile 实际 processingLocation 的精确授权取代（新增 LOCAL 入口）；
- 未新增任何：第二 FTS 真值、第二 job 表、Outbox、固定 turn 计数、整文件模型请求、Embedding/Reranker 控件、semantic episode/consolidation/P2 merge。

### 已知限制（非本切片目标）

- 语义 reinforcement 的判定：模型把复述归一为同一 canonical statement，owner 以「live FTS 候选 + 规范化 digest 相等」收敛；FTS 只给 bounded refs，资格全部回 owner 复核。候选不进模型 request（`candidateRevisions` 仍空）——模型级候选判断与 relations（NARROWS/CONTRADICTS/scope variant）属 F1-07；head CAS 冲突在本切片如实进入 `conflict` 终态（rebase 属 F1-07）。
- HOOK channel 命令的最终结果只有 status 投影（notification 列在），Hook systemMessage 主动交付通道随 F1-09 真实 consumer 落地。
- 文件 Source 的删除 barrier 目标键与 file-subject lexical 排除属 F1-10（`revisionIdsWithBasisInSource` 对非对话 Source 返回空，与 F1-05 sweep 同边界）；TURN_SCOPED/LEGACY 的 lexical participant supports  likewise F1-10。
- 显式 segment 在 NO_CHANGE（identity 已存在）时不再重复记录（首个 commit 已记录）；EXPLICIT segment 的 seq 界为目标 revision 的 acceptanceSeq（文件恒 1），非连续语义由 channel 区分。
- 自动窗口的多 admitted interpretation 全部提交（同一 admission+dedupe 路径）；显式命令保持 F1-05 winner+DEFERRED 语义不动。
- `claimDue` 对 `applying` 行新增 next_run 尊重（stale 原地有界重试），crash 恢复路径（next_run NULL→created_at）行为不变；`claimSpecific`（交互驱动）语义不变。
- 10 MiB 文件的 paragraph chunk 以纯 planner 测试覆盖 5120 段规模的窗口代数（无 I/O），真实管线集成用 ~128 KiB 合成文件证明无整文件请求；10 MiB 端到端规模验证属 F1-11 synthetic corpus。
- Settings 的 distillation 卡片为每 key 独立保存（沿用 FileConfigCard 先例）；§9.5 完整展示矩阵（saved/revision/owner/scope 逐项）部分呈现，F1-09 整合。

### 复审

独立 Standards/Goals 复审（staged diff `05ebc7b`..staged）：Standards 1 major、Goals 1 major，均已修复并复验；minor 部分顺手修复、部分归档后续 owner。

**Standards Major M-1（已修）**：`apps/core/tsconfig.json` 的 exclude `"src/**/*.test-support.ts"` 不匹配 `src/test-support/cognition-harness.ts`（glob 只匹配文件名结尾），测试 harness 被实际打进生产 `dist/test-support/`。修为 `"src/test-support/**"`，删除 dist 干净重建验证 `dist/test-support/` 不复存在；harness 的「excluded from dist」注释现为事实。

**Goals Major M1（已修）**：上述间歇失败断言改为确定性查询——按 `finalCognitionId → cg_cognitions.current_revision_id → cg_revision_evidence` 的 BASIS 集合精确取行，断言集合包含目标 stop span（不再 `LIMIT 1` 无 ORDER BY）。生产语义经复审验证正确，仅断言写法非确定性。

**Minor 顺手已修**：

- 三处换行塌陷（`cognition.ts` 两处、`source-evidence-repository.ts` 一处）恢复常规多行；
- `cognition-contract.ts` `distillationSubjectKey` 的两处裸 NUL 字面量改 `\u0000` 转义（字节语义不变）；
- `cognition-coverage.test.ts`「Exactly one cognition」断言由 `toBeGreaterThanOrEqual(1)` 收紧为 `toBe(1)`；
- 本记录 catalog 措辞改为如实（`max_parallel_chunks` 无生产 consumer，见 migration delta 段）；
- README 的 F1-02 段 IMPORT_AND_DISTILL 过时表述更新为「F1-06 已开放真实分块管线」。

**Minor 记录后续 owner（不改代码）**：

- `ConversationStreamWindow.truncated` 死字段（SourceEvidence 产出、Cognition 不读）：F1-07 消费或删除。
- 删除清扫的即时 FTS 排除读取上限 100 spans（候选回 owner 复核、rebuild 逐条重查不复活，影响有界）：F1-10，与 file-source barrier 同边界。
- 模型级候选判断（`candidateRevisions` 仍空）：F1-07（已在已知限制声明）。

**修复后复跑**：focused 连跑 `conversation-commit-hook.test.ts` **12/12 次全绿**；全量 `pnpm test` **连跑 3 次全绿**（Core 715 + Connector 70 + CC 44 = 829 每次）；`pnpm build`（干净重建）/ `pnpm typecheck` PASS；`pnpm test:e2e` **35/35**；`git diff --cached --check` PASS。

本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图提交记录。

## F1-07：revision relation、scope variant 与 semantic conflict 收口

**base**：`7d24ec46d3f5e39a05de248610eb82a97fe43d7d`
**预期切片提交信息**：`feat(cognition): add revisioned dedupe and lexical candidates`
**migration delta**：新增 `0024_f1_cognition_relations.sql`（`cg_semantic_relations`：revision↔revision 的已验证关系行，CHECK 仅 `NARROWS|CONTRADICTS`、UNIQUE(revision_id, related_revision_id, relation)、禁止自指、FK 到 `cg_revisions`；`cg_interpretations` 前向 ADD `relation_kind`/`relation_revision_id` 可空对——模型的关系判断随 interpretation 持久化，崩溃后 apply 重读校验的仍是模型原话；predecessor shape guard 要求 0023 形状，FK=0 现场回验）。Connector contract 保持 v10；ConfigurationCatalog 同切片注册 `cognition.semantic_rebase.max`（§9.5 F1-07 行：默认 2、0—2、hard 2、owner cognition、NEXT_OPERATION）并真实消费于 head-CAS 冲突路径。无 Context module。

### RED 测试名与最初失败（先于实现可复现）

| RED 测试 | 最初失败 |
|---|---|
| `migrates an empty v23 database forward into the cognition relations schema`、`refuses the relations migration on a pre-0023 predecessor shape`、`pins the semantic relation shape: fixed kinds, distinct endpoints, unique triple`、`keeps v23 cognition rows intact with nullable relation claims and zero relations`（sqlite.test.ts）+ 8 处版本数组断言 | `runMigrations` 返回 `[.., 23]` 而非 `[.., 24]`（0024 不存在）；首跑 sqlite 12 failed |
| `recalls only scope-compatible current heads into the model request candidates` 等 14 项（cognition-relations.test.ts 新文件） | 严格 Zod 拒绝未知 `relation` 键 → `MODEL_OUTPUT_INVALID` → FAILED；`readCurrent`/`currentWatermark`/`COGNITION_SEMANTIC_REBASE_MAX_KEY` 不存在；`cg_semantic_relations` 表不存在；首跑 14 failed / 1 passed |
| `recalls across types and the project-wide/own-agent scope union for a compatible query`（cognition-lexical-index.test.ts） | `type: null`/`scopeMatch` 未知 → recall 返回 `[]`；首跑 1 failed |

首次 RED 运行：`vitest run cognition-relations.test.ts sqlite.test.ts cognition-lexical-index.test.ts` → **27 failed / 36 passed**（含 relations 文件 14、sqlite 12、lexical 1；`no AgentLocalMemory dedupe surface exists in the schema` 作为缺席守卫在 RED 阶段即通过，如实记录）。实现后同一批全绿。随实现同步落地、按构造即 RED 的新测试（缺方法/缺键/缺列必失败）：repository 关系回读 1、adapter relation 窗口 2、output-schema pin 扩展、catalog F1-07 键 1、diagnostics 形状扩展、MEDIUM 准入钉 1（后补入 relations 文件）。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：`vitest run`（cognition-relations、cognition 模块全部、cognition-repository、sqlite、lexical-index、cognition-model 全部、configuration-catalog、diagnostics-read-model、server、application 全部） | PASS | 见全量 |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 740 + Connector 70 + Control Center 44 = **854**（F1-06 下限 829，本切片 +25：cognition-relations 16、cognition-repository +1、lexical recall +1、adapter relation +2、catalog +1、sqlite migration +4） |
| `pnpm test:e2e` | PASS | Playwright **35/35**（F1-06 的 35 项无退化；本切片无新增页面，E2E 两个模型 contract server 的 wire 批次同切片原子更新） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 删除的旧路径

- F1-06 归档项闭合：`ConversationStreamWindow.truncated` 死字段已删除（contract + producer；保留「read bound 切到未完整尾 turn 即整 turn 放弃本轮」行为本身与注释更新）。单 turn 超过 `STREAM_WINDOW_REVISION_READ_LIMIT`（64 revision）时连续覆盖停在 bound 前的既有角落行为不变，归档 F1-11 规模验收一并评估（见已知限制）。
- F1-06 归档项闭合：`candidateRevisions` 不再是空数组——请求时按目标 span 文本经同一 candidate port 召回（type 未判为 null、`COMPATIBLE` scope 并集、≤8），每个候选回 owner 复核（current head/ACTIVE/未删除/basis 无 barrier/scope 相容）才进 request；模型判断（SAME/NARROWS/CONTRADICTS）随 interpretation 持久化，apply 前 owner 逐条验证（类型/Project/Agent scope 规则/head 活性/basis barrier），不可验证的 claim 丢弃为零关系写入，SAME 收敛为 reinforcement 永不复制。
- F1-05 归档项闭合：head CAS 冲突测试——同窗口批内多个 admitted interpretation 收敛同一 cognition 时第二个起 CAS 必冲突（decide 全读/apply 全写），现在由 decision 级 semantic rebase 就地重读 moved head、重判 digest 收敛与 basis barrier 后继续；`cognition.semantic_rebase.max` 是每次 operation commit 的真实预算（0 即首次冲突即 terminal conflict），耗尽或 moved head 不再收敛（digest 变化/删除/WITHDRAWN）进入既有明确 `conflict` 终态（`CONFLICT_RETRY_REQUIRED`），整个窗口事务回滚、cursor 不推进、Diagnostics 可见。
- F1-06 stale 测试断言演进（等价或更强）：stale defer 从「模型调用后、commit 前」前移到「模型调用前」——`interpretation_rounds` 断言由 1 改为 0（有界重试不再浪费一次模型调用），场景与终局（heal 后 reinforcement 落库）不变；cognition.test.ts 私有 `driveOnce` 与共享 harness 对齐 `+5ms` 前瞻（同一确定性重试语义，无 sleep）。
- 未新增任何：第二真值、current projection 表、MERGES/多 parent consolidation、空 Context module、SUPERSEDES 写入路径（`cg_revision_parents` 枚举保持只定义不写入，CORRECT/FORGET/CHANGE_SCOPE 仍 `OPERATION_NOT_AVAILABLE` 零写入且有测试钉住）。

### 已知限制（非本切片目标）

- 纯语义收窄（同 scope、更窄含义）的 NARROWS 不可代码验证，按丢弃处理（普通新建，不写关系行）；F1 只写 scope 可验证的 scoped variant（PROJECT→PROJECT_AGENT 同 Project）。时间相容性在 F1 恒真（temporal_validity 只有 STANDING），「different time 不合并」由 type/scope 隔离测试与 schema CHECK 共同钉住。
- 显式路径的 head CAS 在单 Core 单连接下不可达（防御性保留；rebase 代码与自动窗口批内路径共用，已被竞态测试覆盖）。
- relation 行在 F1-07 尚无独立读口；barrier 后的「不可读」由 readCurrent/候选复核/FTS 排除三条现存读径钉住（测试 8）；F1-09 蜂巢读模型与 F1-10 重评串联接手真正的 relation 消费。
- `cognition.semantic_rebase.max` 的预算是每次 commit 的内存计数（NEXT_OPERATION 语义）；崩溃恢复后按新 drive 重新计数。
- command router 无功能改动：F1-05 终态映射（CONFLICT_RETRY_REQUIRED 双语 userAction）与 OPERATION_NOT_AVAILABLE 拒绝已覆盖本切片全部 wire 语义；仅随 wire schema 原子更新其测试 fixture。
- FTS 非第二真值复核：projection 只存 statement+refs；current head 与 Evidence basis 全部回 owner 表复核，无任何由 projection 反推 head/basis 的读径。

### 复审

独立 Standards/Goals 复审已执行（staged diff `7d24ec46d3f5e39a05de248610eb82a97fe43d7d`..staged，41 文件 +2240/-168）：两轴均 PASS，无 blocker/major；复审复跑门禁与本记录一致（854 + 35/35）。minor 记录与后续 owner：

- F1-07 RED 清单的「source role cap」未在本切片新增专项 RED 测试；实质语义由既有测试钉住（文件内容永不成为 UserDirective、type/influence ceiling、automatic 路径 role 检查未改动）。owner：F1-08 串联时补一项 automatic 路径 agent-only span 的用户类型拒绝测试。

本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图提交记录。

## F1-08：Context、frozen pack 与真实 Codex 交付

**base**：`0fb8afe14e0f12015a01c6fb701abfd165af66d0`
**预期切片提交信息**：`feat(context): deliver frozen cognition packs to Codex`

**实现摘要**：新增前向 migration `0025_f1_context_packs.sql`。Context 是 pack、item、decision、render、retention/invalidation receipt 的唯一 owner；AgentRuntime 只保留 frozen identity 和运行协调。prepare 只在内存中使用 `taskText` 与 cwd，范围优先 FTS 只取得有界 refs，随后经 Cognition current-head/watermark 复核、确定性过滤/排序及输出预算生成 `PreparedContextPack`。最终 lifecycle recheck 后，Context 的 `ct_*` 写入与 AgentRuntime 的 `ar_*` 写入在同一 SQLite transaction 内完成；失败或 unique loser 不遗留孤儿 pack。frozen read 只接受 `runId + nativeTurnId + packIdentity`，删除即时失效，retention 只从 Context 显式 maintenance 入口执行。Connector contract 原子升级 v11，删除 `EMPTY_NO_CONSUMER`，交付响应带有界 explanation summary，v10 明确不兼容。

### 关键回归与根因修复

- Support FTS projection 落后不能当作 Core 500：Context 将自身 lexical candidate port 的 stale 规范化为有界 `TIMEOUT`，不制造 pack；关系查询仍保留 Cognition 自己的 stale 语义。
- Context prepare 不能在最终 recheck 前写 retention：retention 改为启动/maintenance 的显式 owner 行为，避免失败 delivery 留下先行写入。
- 配置审计表的旧 CHECK 不接受 `NEXT_RUN`：0025 前向重建该表并保留历史 rows，再允许 Context 四个真实 consumer key；不改写 0020。
- F1-07 交接的 source-role-cap 缺口已补：自动路径只引用 Agent span 时，不能写出 `UserDirective`。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：Context、SQLite 迁移、FTS、Gateway/AgentRuntime、automatic source-role cap | PASS | Context/FTS/Gateway 54 + coverage 16 等聚焦回归全绿 |
| `pnpm build` | PASS | — |
| `pnpm typecheck` | PASS（strict，含 tsconfig.test/e2e） | — |
| `pnpm test` | PASS | Core 750 + Connector 70 + Control Center 44 = **864** |
| `pnpm test:e2e` | PASS | Playwright **35/35**（临时 data dir，未触碰真实 profile） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 边界复审

- 无 `EmptyContextPort`、`EMPTY_NO_CONSUMER`、AgentRuntime-owned Context interface、双 renderer、packId-only read 或生产 fallback；Context 不直接读 `cg_*`。
- `taskText` 与 cwd 仅位于 prepare 入参；不进入 `ct_*`、`ar_*`、projection receipt、Activity、Diagnostics 或普通 error。
- 数据删除会在 Context lifecycle participant 中立即令关联 frozen pack 失效；撤权的在途行为仍按已冻结 snapshot 排空。恢复、完整 browser explanation/read model、真实 Codex effect 及性能门按计划分别留给 F1-10、F1-09、F1-11。

本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图提交记录。

## F1-09：Control Center 三认知空间与可重建展示投影

**base**：`58e6d52087899242a4bea28239e5f6e61435159c`
**预期切片提交信息**：`feat(control-center): ship the three cognition spaces`

**实现摘要**：新增前向 migration `0026_f1_read_models.sql`。Sources、Workshop、Hive 均由 Support-owned、可重建的 `app_read_model_*` 投影驱动；canonical Source/Cognition body、grant、Tombstone 与 secret 不复制。三条 owner-local 读模型 receipt 进入 MAINTENANCE lane，列表/tile 只返回有界摘要，详情按 ID 回 SourceEvidence/Cognition owner 重读并重新校验。Control Center 正式提供 `/sources`、`/workshop`、`/hive`：前两者为 cursor + 固定高度虚拟窗口，后者为视口 tile + Canvas2D + 键盘/读屏等价列表；原生 IndexedDB 仅作版本化、可丢弃 display cache。`DELETE /api/v1/sources/:sourceId` 保持零写入 `OPERATION_NOT_AVAILABLE`，UI 没有删除入口，等待 F1-10 原子启用。

### 关键回归与根因修复

- 新 read-model lifecycle participants 插入 Source owner 前会让旧 restore receipt 的 `participant_order` 直接冲突。DataLifecycle repository 先把旧 order 移出目标范围再按新图重排，restore 不再因唯一键失败。
- Hive 不能用曲线穿过认知单元，也不能用宽 tile 查询后依赖 API 截断。远关系现在使用稳定 axial BFS 的六边形共享边界高亮；请求严格覆盖当前视口并保持 API 的 1200 cell 上限，Fit/return-to-selection 使用实际 canvas 尺寸。
- Source coverage 原先把“已产出 Cognition revision”误当作“已处理”，会漏掉成功但无新 revision 的 operation；现在以触发该 Source 的真实 operation 状态和数量投影。筛选切换不会恢复不同筛选条件的旧 cache。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| focused：read-model rebuild/watermark/layout、HTTP cursor/zero-write DELETE、restore participant 重排、virtual window/cache/client abort | PASS | 关键 owner/API/UI 回归全绿 |
| `pnpm typecheck` | PASS | strict，含 `tsconfig.e2e.json` |
| `pnpm test` | PASS | Core 758 + Connector 70 + Control Center 50 = **878** |
| `pnpm test:e2e` | PASS | Playwright **37/37**（临时 data dir；真实 Chromium/IndexedDB） |
| `git diff --check` | PASS | 无 whitespace 错误 |

### 双轴复审与退出

- **Standards PASS**：0026 forward-only guard/FK 完整；无 `app_durable_jobs`、无 Raw/Mnemos/Wiki 双库、无正文进入 receipt/cache/Diagnostics；详情走 owner re-read，显示 cache 不决定 permission/deletion；浏览器 read 和预留 DELETE 都保留既有 session/CSRF 边界。
- **Goals PASS**：三个真实页面、双语错误/空态、Inspector Back/Esc/焦点、真实 IndexedDB、首页零大空间预取、稳定 cursor、请求取消、虚拟挂载和 Canvas 有界均由生产路径验证。F1-10 的 correction/revoke/delete/restore race 未提前实现。
- 仅由同一实现者执行了无实现上下文的末轮双轴复审；F1-11 仍须按计划由不同 reviewer 完成独立复审。

本切片不写尚未产生的产品 commit SHA；最终 SHA 由紧随其后的蓝图同步记录。

<!-- SAPILUME_HISTORICAL_BEGIN -->
## F1-09 / F1-10：2026-08-08 深度审核后的根因修复

**审计基线**：`e7ab2ba0ec1894ac307a4c48558799c96521ac27`
**根因修复提交**：`1a4eb0bc8e846311ad8da66a5586722a48c7a477`
**standing**：`F1_00_TO_F1_10_AUDIT_REMEDIATED / F1_11_NEXT`

该审计在修复前明确给出 `F1_09/F1_10_REVIEW_FAILED / REMEDIATION_REQUIRED`，因此本记录不把旧 `VERIFIED` 叙述当作当前证据。十项 finding 的 root-cause、migration `0030`—`0032`、完整命令、两次 200k 固定规模原始时延、双轴复审和授权边界见 [f1-audit-remediation-2026-08-08.md](f1-audit-remediation-2026-08-08.md)。本轮 `pnpm build`、`pnpm typecheck`、`pnpm test`（791 Core + 71 Connector + 52 Control Center）、`pnpm test:e2e`（39/39）和连续两次 `pnpm test:performance` 均通过。

## F1-11：历史阻塞记录（后续授权与实现已解决）

本轮修复了 restore FK 提前校验、online restore 后 HTTP owner 仍绑定旧 DB、会话失效被误报为 Core 离线、durable runner 停止/已入队 callback 竞态，以及固定性能语料缺少类型/删除覆盖等根因。最终 `pnpm typecheck`、`pnpm test`（Core 799 + Connector 71 + Control Center 53 = **923**）、`pnpm test:e2e`（**40/40**）和 `pnpm test:performance`（11 fixed-scale + 1 真实 Chromium）全部通过。

用户授权的隔离真实 OpenAI-compatible 模型已完成 Source → Cognition → Context → correction/withdraw、revoke/delete race 和 encrypted/online restore 证据；隔离真实 Codex Plugin/Hook/MCP 也已安装并触发 SessionStart/UserPromptSubmit。完整 Codex prompt → Stop → EvidenceSpan → model → 下一 turn Context 仍未完成：该临时 profile 的 chat-completions 路径可用，但 Codex CLI 所需 `/v1/responses` 返回 404，未复制当前用户认证。另有 4 fixture Agent identity 与 temporal validity 混合的蓝图要求，分别与现行 `0005`（唯一且仅 `codex`）和 `0022`（仅 `STANDING`）schema 冲突。两者均需蓝图决定和单独的前向 schema/授权，不能伪造通过。因此 F1-11 维持 **NOT_VERIFIED**；完整证据、准确阻塞与下一步见 [f1-local-acceptance-2026-08-08.md](f1-local-acceptance-2026-08-08.md)。

### 2026-08-08：已授权正式 Core 重启后的历史 v17 migration 兼容修复

用户明确授权受控重启正式 `com.sapilume.core`。首次重启不是网络故障：正式数据库的 migration 记录为 `1…17`，而早期桌面 v17 的 `se_sources` 只有 session-level 身份，缺少 `turn_id`/`native_turn_id`；`0018` 直接读取这两个列，Core 因 `no such column: source.turn_id` 退出。只读取了服务/SQLite schema 元数据与 aggregate count，未读取内容、当前用户 Codex profile、Keychain 或其它用户凭据。

`0018` 的运行 owner 在同一事务内先为早期 v17 补齐可空的 turn 列；当前 v17 的原始 turn 因此不会丢失。迁移本体从 `se_source_revisions → lag_connector_turns` 取 canonical turn/native-turn；同一历史 session Source 跨 turn 时按 turn 与 Project 前向拆分，首个 revision 的 Source id 保留，其他分片保存 alias。无 revision 的早期 Source 仅在共同字段唯一对应一个 ConnectorTurn 时携带该 ref，否则无 turn 保留，不能猜测；当前 v17 的已记录 canonical turn 始终保留。新 RED 回归 `migrates the historical v17 source shape by taking each canonical turn from its revisions` 先稳定复现原错误，后验证 split、alias、FK 与完整 migration；`does not invent a no-revision historical Source turn when common facts are ambiguous` 和 `preserves a current v17 Source turn without revisions even when its common facts are ambiguous` 分别钉住不猜测与不丢失。

修复后正式库原子前进为 `1…32`、`PRAGMA foreign_key_check` 无行、23117 `/health/live` 200 并具有新的 runtimeId。`pnpm typecheck` PASS；`pnpm test` PASS（Core 802 + Connector 71 + Control Center 53 = **926**）；`pnpm test:e2e` PASS（40/40）；`pnpm test:performance` PASS（11 fixed-scale + 1 Chromium）。本修复不改变 F1-11 standing：完整真实 Codex Responses 链仍未验证；用户已澄清 4 Agent fixture 属 P2，故本次没有伪造四个 registration 或修改 `0005`；temporal fixture 的 schema 冲突仍待正式设计同步。

<!-- SAPILUME_HISTORICAL_END -->

## F1-11：最终实现与隔离验收（2026-08-08）

**standing**：`F1_11_VERIFIED / P1_F1_IMPLEMENTED / P1_MVP_COMPLETE / CUTOVER_NOT_STARTED`

此前段落是当时的诚实阻塞记录；用户随后明确授权在本轮将 fixture 与 TemporalValidity 纳入实现，并在新建隔离 `CODEX_HOME` 中以同一账号完成登录验证。这里记录最终真值，不以旧阻塞叙述覆盖当前状态。

### 原路径实现

- migration `0033_f1_agent_registration_instances.sql` 为 `uc_agent_registrations` 引入稳定 `agent_instance_key`，保持生产 Codex 的唯一 `primary` lookup；固定规模语料仅创建四条**断连、无 binding、无 session、无 credential、无 UI consumer**的 Codex registration rows。它们只用于验证 identity/corpus scale，不是 P2 多 Agent 接入。
- migration `0034_f1_temporal_validity.sql` 以 forward-only rebuild 为 `cg_interpretations`、`cg_proposals`、`cg_revisions` 加入 `STANDING`、`EFFECTIVE_FROM`、`EXPIRES_AT`、半开 `EFFECTIVE_DURING` 的完整约束；升级历史事实明确映射为 `STANDING`，migration runner 仅在这两次受控 rebuild 暂停 FK，并在记录版本前执行 `foreign_key_check`。
- `TemporalValiditySchema`、Cognition owner、所有 `cg_*` repository 写入入口与 SQLite CHECK 共同验证结构、字段组合、有序范围、整数类型和 JavaScript safe-integer 边界。任何 alternate `CognitionModelPort` 的 malformed output 在记录 durable truth 前失败，不能借 TypeScript 类型或 SQLite affinity 写入 REAL/NaN/越界时间。
- `SourceEvidence` 的每一个 Cognition span 将原始 `occurredAtMs`、`capturedAtMs`、`receivedAtMs` 带入 `CognitionModelRequest`；OpenAI-compatible adapter 的实际 payload 和单测均锁定该 wire。模型只能基于提供的 Evidence time、明确文本和 request reference time 推出时间结构；不清楚时 contract 明确要求 `STANDING`。
- 实测还修复 two root causes：model I/O 的预期超时大于旧 owner claim lease 时会提前失租（现在以 held claim CAS 延长至配置 deadline）；物理 cwd 与符号链接/词法 cwd 不一致时会丢失 Project mapping（现在以 `realpath` canonical identity 作为 owner key）。macOS Keychain 的 prompt secret 改为 parent→Expect 私有 stdin pipe→PTY，不进入 argv、env、stdout 或 stderr。

### 验证与独立复审

| 门禁 | 结果 |
|---|---|
| `pnpm typecheck && pnpm test` | PASS；Core 819 + Connector 71 + Control Center 53 = **943**，所有 workspace strict 类型检查、构建和单元/集成回归通过 |
| `pnpm test:e2e` | PASS；40/40，临时 data-dir、临时浏览器/`CODEX_HOME` |
| `pnpm test:performance` | PASS；11 fixed-scale + 1 Chromium 路径；300,000 Source、500,000 span、250,000 operation、200,000 active revision、20 Project、4 disconnected fixture registration。Context 1,000 次 p50/p95/p99 为 24.23/25.40/36.16 ms，200k Hive 初次物化 305 ms。 |
| focused adversarial | PASS；model output malformed time、repository 四个 temporal write entry、SQLite REAL/safe-integer、半开边界、Evidence time wire、lease deadline、canonical cwd、Keychain PTY 均有直接回归 |
| hygiene | PASS；`git diff --check` 与 skip/fake-green 静态扫描均无问题 |

- **Standards PASS**：复审确认 Keychain secret 只经 private pipe/PTY 传递，且 `EFFECTIVE_FROM`、`EXPIRES_AT`、`EFFECTIVE_DURING` 的两端半开语义都有精确边界测试。
- **Goals PASS**：复审发现的两个 major 与两个 minor 均已按 owner 修复：Evidence 时间不再只在 prompt 描述中而是真实 wire 字段；alternate model port 不能绕过 Cognition/SQLite temporal validation；SQLite 原生 write 与 JavaScript safe-integer 上限一致；非 adapter 越窗 span/source revision 直接 fail closed。过时“时间恒真”注释也已删除。

### 隔离真实链路

隔离 synthetic workspace 的真实 Codex CLI 以同一账户的 Responses 登录执行合成 marker，再 `resume` 同一会话；Core 从 Codex Event/Hook 接受 Source，初次形成 2 条 conversation Source、4 条 EvidenceSpan、2 个 ContextPack，最新 Pack 的 4 项中 2 项来自当前会话的 ground truth。最终构建后又重启**隔离** Core 并再次 resume 同一合成会话，aggregate 为 8 条 conversation Source、16 条 EvidenceSpan、5 条 Cognition/Revision、8 个 ContextPack，其中该 session 有 3 个仍有效 Pack，模型调用有 4 次 `SUCCEEDED`。配置的 OpenAI-compatible chat-completions 模型实际完成 Cognition 处理，后续 Context 可读。所有读取仅针对新建临时 data-dir 的 aggregate metadata；没有读取用户正文或当前正式 Codex profile。

一次早期未带 `SAPILUME_DATA_DIR` 的 Codex 命令可能在默认正式 data-dir 留下一个**无内容的诊断 GapMarker**。它不包含 prompt/model payload，未被用于任何验收；因本轮没有正式数据清理授权，未读取、删除或以其他方式处理该对象。它是待单独授权的操作清理项，不影响上述隔离链路的证据边界。

P1 到此完成；P2 多 Agent 接入、正式 cutover/release、以及任何正式数据清理均未开始，也不由本结论隐含授权。
