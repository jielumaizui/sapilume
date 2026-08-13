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

### 明确未做（留后续切片）

ModelRole/profile/remote destination 与 LOCAL 删除（P2-02A）；officeParser 全格式与受限 worker（P2-01B）；directory binding（P2-01C）；history contract（P2-01D）；export（P2-01E）；开放 AgentType/catalog（P2-05A）。
