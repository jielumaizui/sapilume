# Sapilume P2 执行记录

> 本文件是 P2 产品侧执行事实的唯一记录：每个切片的分母、裁决、证据、门禁数字与 standing。设计真值在蓝图仓 `/Users/zhuwei/Desktop/sapilume系统蓝图`（02-P2详细设计 v4 / 03-P2实施计划 v4 / 完整执行交接 v2），不在此复制。P1 事实见 `docs/p1-global-refactor-execution-record.md`。
> 起点：行为基线 `865eaf9df6009296386b8b96d4d4b5f8a30b0325`，文档基线 `921794a9ad6861f9a5874685bbdc5dfcf8d82fa8`，活动 schema `sapilume-global-v1` `0001`—`0007`，Connector v13。P2 产品实施已由用户在 2026-08-13 会话中明确恢复（"接力 sapilume p2，全部做完"）；真实用户内容、当前 Agent profile、真实远程内容、macOS/Windows-real、actual reset、cutover、release、push 仍为逐项独立授权边界。

## 2026-08-14：首轮 Agent 完成分母替换

standing：`NINE_AGENT_FIRST_ROUND_TARGET_CONFIRMED / QWEN_CODE_OFFICIAL_SURFACE_ELIGIBLE / THREE_NEW_AGENT_NATIVE_SURFACE_EVIDENCE_PENDING / PRODUCT_ADAPTERS_NOT_IMPLEMENTED / P2_01C_WORKTREE_PAUSED`

- 用户将首轮目标明确为 Claude Code、Codex、OpenClaw、Hermes、Kimi Code、OpenCode、Cline、Antigravity IDE、Qwen Code；Qwen Code 指阿里/QwenLM 官方产品。Gemini CLI 已由用户取消支持，Kiro 退出首轮，旧 P2-00B 证据只作历史。
- Qwen Code 官方 hooks/Dual Output/history 文档已证明其具备进入独立 adapter 纵切的公开 surface；本机未安装 `qwen`，常规 TUI Context/用户回执/RunStop 仍待 P2-00D 隔离实证，因此未标 `FULL_VERIFIED`。
- P2-01C 当前工作树含未提交 directory binding 实现，用户已暂停 Kimi 写入。本次只同步设计/执行分母，未修改、审核或接管 P2-01C 产品代码。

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

- `tests/e2e/browser-fetch.ts` 新增 `routeFetchViaPage`（页面内同源回放拦截请求）；`control-center.spec.ts` 跨端口探针改用攻击源页面真实导航+同源 fetch（断言强度不降）；`f1-cognition-loop.spec.ts` 同步。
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
