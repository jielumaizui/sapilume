# Sapilume P2 执行记录

> 本文件是 P2 产品侧执行事实的唯一记录：每个切片的分母、裁决、证据、门禁数字与 standing。设计真值在蓝图仓 `/Users/zhuwei/Desktop/sapilume系统蓝图`（02-P2详细设计 v3 / 03-P2实施计划 v3 / 完整执行交接 v1），不在此复制。P1 事实见 `docs/p1-global-refactor-execution-record.md`。
> 起点：行为基线 `865eaf9df6009296386b8b96d4d4b5f8a30b0325`，文档基线 `921794a9ad6861f9a5874685bbdc5dfcf8d82fa8`，活动 schema `sapilume-global-v1` `0001`—`0007`，Connector v13。P2 产品实施已由用户在 2026-08-13 会话中明确恢复（"接力 sapilume p2，全部做完"）；真实用户内容、当前 Agent profile、真实远程内容、macOS/Windows-real、actual reset、cutover、release、push 仍为逐项独立授权边界。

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
