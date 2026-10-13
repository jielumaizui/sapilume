# Sapilume 文档盘点与修复记录（2026-10-13）

## 第一轮：入口整理的结论与范围

本轮按“确认文档基线 → 盘点现状 → 确定新增/修改 → 修复 → 验证”的顺序整理产品仓库文档。问题是入口职责混杂、历史与当前规则混写、缺少可发现的操作/协作指南，不是文档总数不足。

输入产品 HEAD：`02b3174b8b7e9e22a4a78466562606b2ed853433`；蓝图 HEAD：`dbefda77c05b7c9f19796a078b6a2536dddb64c9`，初始两工作树均干净。产品最初有 14 个 Git 跟踪的 Markdown 文件：README、AGENTS 和 12 个执行/验收/专题记录；另有机器可读回执。通过 `git ls-files '*.md'` 盘点，不把依赖或临时文件算入项目文档。

GitHub 只读核对：仓库私有，Issues 开启，Discussions 关闭，licenseInfo 为空，没有 Release；private-vulnerability-reporting API 返回 404，能力状态不能确认。没有更改远端设置。

## 成熟项目的文档基线

不存在 GitHub 强制要求每个项目备齐的固定文档套装。按读者任务选择，并明确每份文档的维护者和真值位置：

| 文档能力 | 何时需要 | Sapilume 原状 | 本轮处理 |
| --- | --- | --- | --- |
| README：用途、上手、限制、导航 | 所有可维护项目 | 有，混合长篇历史与命令 | 重写，保留 standing 投影 |
| AGENTS：AI 工作规则 | 使用编码 Agent 时 | 有，混合阶段计划与历史授权 | 重写为稳定约束和按任务阅读入口 |
| 开发与贡献指南 | 有协作者或复杂构建时 | 命令散落在入口，无贡献指南 | 新增 CONTRIBUTING、development |
| 使用与排障指南 | 有用户可操作的产品时 | 普通使用部分实际先讲 E2E | 新增 usage、SUPPORT |
| 文档索引 | 存在多类设计与历史材料时 | 无统一索引 | 新增 docs/README，覆盖现有记录 |
| 架构、领域、路线图、决策 | 系统复杂或跨人维护时 | 独立蓝图已存在 | 新增架构导航，不复制设计/另建 ADR |
| 安全报告说明 | 涉及用户数据、凭据或远程调用时 | 有依赖整改报告，无报告渠道说明 | 新增 SECURITY，明确渠道局限 |
| Issue / PR 模板 | 已使用 GitHub 协作时 | 只有 workflow | 新增故障/建议与 PR 模板 |
| LICENSE | 需要声明分发/复用许可时 | 无 | 不代选开源协议；README 明确未声明，所有者决定 |
| CHANGELOG / Release notes | 已有对外版本交付时 | 无正式 Release | 暂不新建；首次发布时以实际版本维护 |
| CODE_OF_CONDUCT / GOVERNANCE | 有社区参与与执行机制时 | 无 | 不虚构举报人或治理机制；当前协作流程放 CONTRIBUTING |
| 独立 API 文档 | 有稳定对外 API 消费者时 | typed contracts/route 源码存在 | 提供代码导航，不凭空承诺公共 SDK/API |
| 独立路线图、FAQ、部署运行手册 | 需求足够独立且实际存在时 | 路线图在蓝图；本机产品 | 路线图保留原 owner，FAQ/操作并入 usage |

依据：[GitHub README 指南](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes)要求入口帮助读者理解项目、开始使用与获得帮助；[GitHub 社区健康文件说明](https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/creating-a-default-community-health-file)列出贡献、安全、支持和模板等可选能力；[AGENTS.md 格式说明](https://agents.md/)区分人类入口与 Agent 工作指引。上表的适用性和暂缓项是针对本项目的判断，不是 GitHub 强制规定。

## 已确认问题与修复

| 问题 | 原位置与影响 | 修复 |
| --- | --- | --- |
| DOC-01 入口被历史占据 | README 的 F0/F1 长段与逐条 migration，首次读者难找到使用步骤 | README 改为产品入口，历史由现有执行记录和 Git 原文追溯 |
| DOC-02 当前/历史混写 | README 当前目录介绍仍称 v15；P6 下方仍让读者以 P3 记录为当前 | 删除过时的当前断言，指向 P6/专题记录与蓝图状态 |
| DOC-03 历史授权被常驻化 | AGENTS “用户本轮已授权”、P5 固定日期授权与 F0 开工条款 | 改为本轮范围和精确对象规则；历史授权保留在原 Git 版本，不当常驻许可 |
| DOC-04 全量阅读过重 | 两入口要求所有任务通读多阶段设计 | 常规任务按范围读取；新切片/跨阶段仍执行对应计划的完整依赖 |
| DOC-05 命令重复且难找 | README“普通使用”先写 E2E；AGENTS 重复测试参数 | development 作为详细命令入口，usage 负责安装与用户操作 |
| DOC-06 缺协作与帮助入口 | 无 CONTRIBUTING/SUPPORT/SECURITY/模板 | 新增有实际用途的协作文件，不编造邮箱/SLA/报告功能 |
| DOC-07 设计路径不便跨机器使用 | 个人绝对路径反复出现，GitHub 读者不能据此取得文档 | 架构导航集中解释独立仓库、路径映射及获取方式 |
| DOC-08 清理可能误删机器约定 | standing 脚本读取 README/AGENTS 投影文本与 JSON | 两处保留原字节状态块，未改门禁或另造状态 owner |
| DOC-09 迁移编号语义含混 | “不得恢复旧 0040—0045”可能被误读为禁止当前同号迁移 | 指明是退役 GCS schema，当前 global migrations 不在禁用范围 |

补充：核对 CLI 发现 `dev serve --data-dir` 仍选真实平台适配器。开发指南明确数据目录与凭据/profile 隔离的区别；未执行真实安装或更改产品代码。

## 内容去向与旧路径归零

| 原内容 | 当前维护位置 / 历史追溯 |
| --- | --- |
| README/AGENTS 两份详细构建测试步骤 | [development](development.md)；入口仅链接与少量命令摘要 |
| README 安装/打开/诊断/恢复清单 | [usage](usage.md) |
| AGENTS 多阶段设计绝对路径清单 | [architecture](architecture.md)按任务索引 |
| README F0/F1 历史长段、迁移流水 | 现有 F0/F1/P1—P6 记录由[文档导航](README.md)索引；原 README 的完整逐字内容保留在输入提交 |
| AGENTS 阶段施工、历史授权与历史回执摘要 | 输入提交中的原 AGENTS；当前入口改为规则与阶段记录链接 |
| README 错置的“当前以 P3 为准”、v15 当前描述 | 从当前入口移除；当前版本只取受检投影及契约 |
| standing 文本及 JSON | 保留 README/AGENTS 原位置文件内的单一投影；蓝图仍是 owner |

原文可在本地用 `git show 02b3174b8b7e9e22a4a78466562606b2ed853433:README.md` 或同提交 `:AGENTS.md` 逐字追溯；未额外复制一套“旧指南”继续维护。所有既有 `docs/*execution-record*`、验收记录和机器回执保持字节不变。没有被替换的生产路径，本轮仅移除入口中的旧规范和重复长说明。

## 验证

修复前 standing 校验 PASS，作为基线。修复后：

- 13 个修改/新增文档与模板的 Markdown fence、87 个仓库内链接、引用脚本及蓝图路径检查通过。
- 两份入口的 structured standing 块与输入版本逐字一致；15 个既有 `docs` 文件（12 Markdown + 3 JSON）逐字未变，并全部进入导航。
- `node scripts/check-p2-standing-consistency.mjs --blueprint-root /Users/zhuwei/Desktop/sapilume系统蓝图 --run-tests`：49 PASS、1 原有平台 SKIP、0 FAIL，最终 standing PASS。日志为本机 `/tmp/sapilume-docs-standing-after.log`。
- `node scripts/check-p1-global-invariants.mjs`：静态不变量检查 `outcome: PASS`；未运行完整 adverse/mutation 聚合命令。
- `git diff --check` 通过；产品源码、测试、依赖、workflow 和蓝图均未修改。

本轮没有执行产品全量测试、原生平台测试、真实安装、push 或 release；上述结果仅验证文档及其现有消费者，不能重签产品候选验收。

## 仍需所有者决定或后续范围

- 许可证选型：本轮不授予或变更代码许可。
- 面向仓库外部报告者的私密漏洞渠道：尚无可确认的地址/功能，SECURITY 已明确限制；公开仓库前应落实。
- Release 变更日志与社区治理：在实际发布/开放社区时建立，不以空模板冒充已有流程。
- 蓝图本身的 README/AGENTS 也混有历史状态；另有顶层旧 `current_product_execution_record` 指向 P5，而 P6 嵌套执行字段指向 P6。本轮只整理产品仓库入口，使用 P6 现役 owner，不顺手改写另一仓库的历史、manifest 或完整性清单。


## 第二轮：全仓文档审查（先盘点、后修复）

用户要求扩大到所有文档后，先冻结第一轮完成时的工作树，再进行只读检查。输入 HEAD 仍为 `02b3174b8b7e9e22a4a78466562606b2ed853433`，包含第一轮未提交的文档修改。范围为 Git 跟踪及未忽略新增的项目文档：**29 个文件，25 Markdown、1 TXT、3 JSON，共 9,373 行、1,594,808 字节**；不包含依赖、生成产物、临时日志或独立蓝图仓库。上文“既有 docs 字节不变”仅描述第一轮结束时。

检查覆盖文档职责、入口与导航、当前/历史语义、命令与现役消费者、所有 Markdown 链接/fence/状态标记、JSON 解析及可用证据身份。历史记录按阶段、候选和后续结论交叉核对；没有重跑历史产品验收，也没有把每一条旧测量重新认证。蓝图仅作为设计与回执来源只读核验。

### 修复前冻结的问题清单

| 编号 | 位置、证据与影响 | 修复方式 |
| --- | --- | --- |
| FULL-01 | F0/F1/P1—P5 历史说明包含“当前状态”“下一步”“已授权”，直接打开时易当作现行指令；P6 正文还保留施工中的旧结论 | 为历史文档增加时点说明及返回入口；P6 增加近期结果导航，保留原始结果与状态块 |
| FULL-02 | P6 D 盘 R2 仍以“未开始 R3”结束，后文已引用 R3，但产品记录缺少最终结果；蓝图有完整 R3 报告 | 追加有来源、精确候选和边界的历史结果补录，不改写 R2 |
| FULL-03 | development 的冷克隆流程在首次 build 和浏览器准备前安排完整 test/performance；手工 CLI 的 node 可能不是 runner 的锁定版本 | 分开依赖安装/构建、浏览器准备及可选完整验证；说明进程环境与手工运行版本 |
| FULL-04 | Windows 开发说明只提 import library 参数，元数据命令却不输出该文件；官方 URL basename 与合同文件名不同 | 输出 Windows library 元数据，给出 PowerShell 构建路径及精确文件名 |
| FULL-05 | 根测试报错仍引导 README 的冷克隆门禁，第一轮删除了该章节入口 | 恢复 README 简短入口，链接唯一详细说明 |
| FULL-06 | usage 含根测试报错与 Agent 执行规则；SECURITY/SUPPORT 含 API/仓库盘点过程；architecture 含“本次”工作日志措辞 | 测试排障移入 development，用户指南保留操作影响，盘点事实留本报告，常驻指南改为稳定说明 |
| FULL-07 | docs 索引遗漏 test fixture README；贡献指南未直接连接模板 | 增补导航，不复制模板或夹具说明 |
| FULL-08 | HTTPS fixture 说明漏 SAN localhost.localdomain 和第二份 cloudflare-cert.pem | 对照证书及实际消费者，补齐证书用途、有效期与测试信任边界 |
| FULL-09 | P2 记录末尾三个追加章节使用一级标题，破坏单文档层级 | 调整为二级标题，文字与结果不变 |
| FULL-10 | 402 个唯一 40 位 Git 引用中，部分历史产品/蓝图对象在当前两个仓库均不可用；不能把第三方 SHA 混为缺失产品对象 | 分类记录五个待恢复的本地历史对象，保留原引用；不猜替换值或宣称核验通过 |

先完成上述清单，随后按文档职责、历史入口、证据补录与结构修复逐项处理。无产品源码替换，本次不存在需删除的生产路径。

### 逐文件覆盖与处置

| 文件 | 审查与处置 |
| --- | --- |
| [.github/ISSUE_TEMPLATE/bug_report.md](../.github/ISSUE_TEMPLATE/bug_report.md) | 模板字段、复现/验收与敏感信息边界检查；无须改动 |
| [.github/ISSUE_TEMPLATE/feature_request.md](../.github/ISSUE_TEMPLATE/feature_request.md) | 模板字段、复现/验收与敏感信息边界检查；无须改动 |
| [.github/pull_request_template.md](../.github/pull_request_template.md) | 模板字段、复现/验收与敏感信息边界检查；无须改动 |
| [AGENTS.md](../AGENTS.md) | 工程规则、授权及受检投影核对；第一轮重写保留 |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [README.md](../README.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [SECURITY.md](../SECURITY.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [SUPPORT.md](../SUPPORT.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [apps/core/test-fixtures/loopback-https/README.txt](../apps/core/test-fixtures/loopback-https/README.txt) | 补齐两份测试证书及全部 SAN；纳入索引 |
| [docs/README.md](README.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [docs/architecture.md](architecture.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [docs/dependency-security-remediation-20261013-evidence.json](dependency-security-remediation-20261013-evidence.json) | 解析与历史身份/可用证据校验；保持原字节 |
| [docs/dependency-security-remediation-20261013.md](dependency-security-remediation-20261013.md) | 45 项账目、23 修复/22 阻塞、候选及 11 项归档/锁文件/JSON 对象核对；保持原字节 |
| [docs/development.md](development.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |
| [docs/documentation-audit-20261013.md](documentation-audit-20261013.md) | 第一轮与全量审查分开记录；保存完整清单、局限与验证 |
| [docs/f0-local-acceptance-2026-08-05.md](f0-local-acceptance-2026-08-05.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/f1-audit-remediation-2026-08-08.md](f1-audit-remediation-2026-08-08.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/f1-execution-record.md](f1-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/f1-gate-receipt.json](f1-gate-receipt.json) | 解析与历史身份/可用证据校验；保持原字节 |
| [docs/f1-local-acceptance-2026-08-08.md](f1-local-acceptance-2026-08-08.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/f1-standing-receipt.json](f1-standing-receipt.json) | 解析与历史身份/可用证据校验；保持原字节 |
| [docs/global-cognition-space-execution-record.md](global-cognition-space-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/p1-global-refactor-execution-record.md](p1-global-refactor-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/p2-execution-record.md](p2-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/p3-execution-record.md](p3-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/p4-execution-record.md](p4-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/p5-execution-record.md](p5-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/p6-execution-record.md](p6-execution-record.md) | 历史时点、阶段/候选、后续结论、结构与引用核对；保留原始正文，追加阅读说明/必要补录 |
| [docs/usage.md](usage.md) | 职责、入口与内容一致性检查；按上述清单修订适用项 |

### 历史 Git 引用的可核验边界

对正文 402 个唯一的 40 位 Git 引用，在产品及 canonical 蓝图两个对象库逐项检查。393 个在至少一库存在；另外四个是第三方 Hermes/Claude 的 commit/tree/release 身份，本来不要求存放在这两个仓库，不判为产品文档错误，也未重新下载上游历史。

以下 **5 个历史产品/蓝图对象在这两个本地仓库均不可用**。这只说明本机不能完整复核该历史对象，不证明 SHA 错误，不撤销或升级旧回执：

| 原记录 | 对象 | 原用途 |
| --- | --- | --- |
| P2（Windows 候选） | `12d39c46adcabc93dbd1086549f97f80cf9af044` | 历史产品候选 |
| P3 Windows R2 | `b40908e0882b73b7dc00b4589a1568101e682ce1` | 蓝图提交 |
| P3 Windows R2 | `3a031009148579017fe3e986f8b239ea263be39c` | 蓝图 tree |
| P3 Windows R3 | `72ce073202b901dd96bdac0a13c804bb173200d4` | 蓝图提交 |
| P3 Windows R3 | `a73eb8633f399cbcaa2014c30bc9fb0e5771602a` | 蓝图 tree |

需要重建这些历史证据时，应从原受测 checkout/受控归档恢复对应 Git 对象后再核验；本轮不 fetch、重写历史或替换 SHA。早期临时目录和异机 D 盘原日志也不等于本机可访问的永久归档；本轮只校验实际可得的归档，补录 R3 的来源是蓝图已保存的报告，未宣称重新读取其全部 197 个原始证据文件。


### 第二轮修复结果与验证

FULL-01—09 已按表修复；FULL-10 完成引用分类和可核验边界标注，五个历史 Git 对象的恢复仍待原始归档，未伪造修复。其他文件维持其正确职责；没有因“文档齐全”而新增空的许可证、发布历史或重复设计规范。

- 29 个文件全量结构/链接检查通过：154 个仓库内链接（含新章节锚点）、Markdown fence、状态标记及 3 份 JSON。
- 11 份历史执行/验收说明的原始正文逐行顺序对照通过，仅 P2 的三条一级标题降为二级；新增的是阅读说明、导航与明确标注的 R3 补录。3 份 JSON 和依赖整改报告保持原字节。
- README、AGENTS、P6 的 3 个受检 standing 块与 HEAD 逐字一致。现役 standing 检查及其测试完成：49 PASS / 1 原有 Windows-only SKIP / 0 FAIL，命令退出 0；日志 `/tmp/sapilume-docs-full-standing.log`。
- 开发指南的 POSIX shell 示例通过语法检查，pnpm 脚本名与 package.json 一致；runtime 目录、headers/library 文件名、runner 参数顺序均对照现役源码。Windows PowerShell 示例只做源码/语法形式核对，未在 Windows 实机执行，也未声称重新完成冷克隆安装。
- 依赖证据的 11 项可用锁文件/归档/JSON 对象已核对，压缩日志的压缩与原文摘要一致；F1 固定蓝图 standing 文件摘要与历史回执一致。证书字段已用 openssl 对照。
- `git diff --check` 通过。产品源码、测试逻辑、依赖、workflow 和独立蓝图未变；未提交、push、真实安装或重跑产品全量验收。

本报告保存的是文档审查和修复结果，不证明所有历史异机日志如今仍可重放，也不改变任何产品候选或发布结论。
