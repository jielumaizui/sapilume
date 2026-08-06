# Sapilume P1-F1 执行记录

> 用途：记录 F1-00—F1-11 每切片的命令、计数、base、错误码与局限。设计真值在 `/Users/zhuwei/Desktop/sapilume系统蓝图`（F1 详细设计 v1、F1 实施计划 v1），本文件不复制设计，也不记录本文件自身提交尚未产生的 SHA。

## 授权与边界

- 用户已在当前任务中明确要求执行 P1-F1 实施计划；本记录自 F1-00 起。
- 严格串行 `F1-00 → F1-01 → … → F1-11`；前一切片测试、双轴独立复审、证据与本地提交未闭合不进入后一切片。
- 不读取真实用户内容；不触碰当前用户 Codex profile / LaunchAgent / Keychain / 真实数据目录；不迁移 Obsidian；不 cutover、release、push。
- 普通测试只使用临时 data dir、隔离 CODEX_HOME、合成内容与内存/测试 Keychain account（`com.sapilume.test.*`，`finally` 中删除）。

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
| F1-02 | IMPLEMENTED_PENDING_REVIEW | — | 见下 | 待独立复审 |
| F1-03 | NOT_STARTED | — | — | — |
| F1-04 | NOT_STARTED | — | — | — |
| F1-05 | NOT_STARTED | — | — | — |
| F1-06 | NOT_STARTED | — | — | — |
| F1-07 | NOT_STARTED | — | — | — |
| F1-08 | NOT_STARTED | — | — | — |
| F1-09 | NOT_STARTED | — | — | — |
| F1-10 | NOT_STARTED | — | — | — |
| F1-11 | NOT_STARTED | — | — | — |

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
- **修复（测试 owner 内）**：`tests/e2e/control-center.spec.ts` 该用例改为先经浏览器真实 reload 捕获已认证的 `/api/v1/session` 响应（浏览器原生解析 canonical host），再把真实 payload 与合成 needsAttention 合并后 `route.fulfill`。测试意图（typed network contract、真实 Core 响应形状、Host/Origin/session/CSRF 语义）不变，只是去掉对 OS 通配 localhost DNS 的非 hermetic 依赖。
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
