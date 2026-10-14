# Node、依赖与原生 Agent 兼容性审查

第二轮根因复核、修复和新候选验收见[重新审查清单](reaudit.md)。以下第一轮结果保留原候选，Cline 终结事件等判断以第二轮纠正为准。

输入产品：`164d6594410187ab9551757a3340324a2d9023a3`；蓝图输入：`e732a8c21b041732e29b81ce7666087aafba4fb0`。日期：2026-10-14。工作分支：`codex/node-forward-compatibility`。上一轮导出生命周期修改留在主 checkout，本候选不包含该修改。

目标是正式版本范围兼容，并检查当前最新版；不能把最新版样本写成新的唯一准入版本，也不能承诺尚未发布的版本必然兼容。平台范围为 macOS ARM64/x64、Windows x64；Windows ARM64 不受支持。

## 问题、建议与已实施修改

| ID | 根因 / 建议 | 实施 |
| --- | --- | --- |
| N01 | 将复现工具链误作产品准入上限；分开二者 | 普通构建/测试接受正式 Node 24.15+（24.x）或 Node 26+；正式平台/性能门保留原精确工具链。packageManager 与 .node-version 是复现基线，禁止新版 pnpm 自动降级冒充兼容 |
| N02 | 安装 schema、launcher、materializer 限制 24.x，目录写死 24.19.0 | 使用统一 Node 最低版本策略；新安装依据生成 runtime 的版本，既有安装依据 lifecycle store 中的精确 runtime 身份，不能跟随 host Node 漂移 |
| N03 | build receipt 未绑定 Node/ABI/平台/架构 | 绑定完整执行环境；跨版本或跨平台拒绝复用原构建回执。新版稳定 runtime 要求对应官方归档和 release checksums，保留 archive/hash/路径校验 |
| D01 | 依赖范围排除当前正式版；升级可能破坏实际 API | 盘点原 30 个直接依赖及每个 consumer，补声明 node-gyp 后共 31 个；采用兼容范围、正常生成 lockfile。TypeScript 原生 API 迁移后最低支持 7.0.2，其他需要保留原主版本兼容面的依赖使用范围并集 |
| D02 | pnpm 调用假定 JavaScript CJS，12 已采用原生执行器 | 共用一个无 shell 的参数数组调用 owner，区分 JS 与 native 可执行文件；Windows 继续交给 Job Object 管理进程树，拒绝 .cmd/.bat/.ps1 入口；mutation checkout 使用真实 node_modules 目录，只链接依赖对象，隔离新版 pnpm task state 与缓存 |
| D03 | TypeScript 7 移除旧 createSourceFile / transpileModule API | 全部 AST consumer 使用同一个虚拟文件系统原生 parser；语法扫描使用新 API，转译 consumer 使用已有 esbuild。单 parser 进程复用，混合语言与反复编辑有回归 |
| D04 | 最新前端依赖使首包超过原预算 | 延迟加载已登录工作区，保持会话更换时的组件身份重置；未放宽预算。初始 JS 434,952 B / gzip 135,639 B，低于 450 / 140 KiB |
| D05 | 旧 pnpm 隐式提供 node-gyp，pnpm 12 缺失；旧 build allowlist 已退役 | bridge 显式声明 node-gyp ^13.1.0；使用两代 pnpm 都识别的 allowBuilds，同一份构建许可清单 |
| A01 | Cline/OpenClaw 准入与 Codex native history 拒绝高于旧样本的版本 | 改为各平台最低正式版本；仍检查安装身份、插件、原生 payload、exact thread/range 与权限，不把版本满足误报为已连接 |
| A02 | 新版 Codex Thread.sessionId 是会话树组，不能当作 Thread.id | 历史读取保留 exact thread.id 校验；允许同会话树中的不同 sessionId，仍拒绝异 thread、重复 turn 和不认识的内容格式 |
| V01 | 静态门与 mutation target 引用旧字段/API | 原子更新现役检查与反例 target；保留正式工具链、Windows 进程清理及全部原有阈值 |

完整依赖 consumer、原范围、当前范围和官方最新样本见 [dependency-inventory.json](dependency-inventory.json)。锁文件固定本次可复现解析；范围描述允许选择的兼容版本，不能用简单 `*` 或移除校验代替兼容维护。

## 官方接口核对

| 对象 | 本轮最新正式样本 | 检查与边界 |
| --- | --- | --- |
| Node | Current 26.11.1；LTS 24.21.0 | [官方 release 索引](https://nodejs.org/dist/index.json)，对应归档 SHA-256；Windows node.lib 与 headers 身份也逐项核对 |
| pnpm | 12.13.0 | [官方博客](https://pnpm.io/blog)、显式 registry 版本；调查时 latest dist-tag 暂仍为 12.11.2，未用 tag 冲突掩盖版本差异。新配置为 pmOnFail，旧 pnpm 通过 .npmrc 禁止自动版本管理 |
| Claude Code | 2.1.299 | [官方 npm 包](https://www.npmjs.com/package/@anthropic-ai/claude-code)；现有最低版本策略可准入，回归实际 observation owner |
| Codex | 0.162.1 | [官方 release](https://github.com/openai/codex/releases/tag/rust-v0.162.1) 及 app-server Thread/Turn 定义；修正 sessionId 语义，按原平台最低版本准入 |
| OpenClaw | 2026.10.3 | [官方源码](https://github.com/openclaw/openclaw/releases/tag/v2026.10.3) 的公开 plugin facade、agent_turn_prepare / agent_end / session_end hooks |
| Hermes | 0.22.0 | [官方 release](https://github.com/NousResearch/hermes-agent/releases/tag/v0.22.0) 的 native plugin hooks；保留原生 pre/post model、session 生命周期面 |
| OpenCode | 1.19.0 | [官方 release](https://github.com/anomalyco/opencode/releases/tag/v1.19.0) 与完整性校验后的 @opencode-ai/plugin 声明；所用原生 chat/system transform 与 session 事件仍存在 |
| Cline | 3.0.71 | [官方 npm 包](https://www.npmjs.com/package/cline) 及其 @cline/core、sdk、agents、shared 0.0.93 官方归档；确认 setup.session、beforeModel / afterModel、manifest 与公开历史布局 |

六 Agent 的官方接口核对、准入和本地 adapter 回归，不等于最新版 native surface、真实模型交接或 Windows 原生 PASS。catalog 与正式平台安装夹具的旧版本是历史已验证样本，未改写为最新版验证证据。版本满足后仍要完成真实插件、身份、绑定和能力检查。

## 审核与验证结果

代码复核和范围内关联验证已完成。主修复提交为 `74f069f90ff6051bb0d1587240861f4144329296`（tree `4c0eb626f90569b35612d48a9ef3c91447ec728e`）；最终代码提交为 `6362820445bd531e1e420eb95e34d9ca237f9204`（tree `18b4132296ef21084061ec9152aacd463d740cac`）。后者仅修改两个 mutation 验证脚本和一个 launcher 集成测试：源码/重编译测试都使用当前运行环境、显式离线且禁止隐式安装；launcher 夹具复制当前 Node 并保持精确版本、hash 和平台校验。

所有运行均在 macOS ARM64 隔离工作树与测试 profile 中。31 个直接依赖、66 处 manifest 声明的实际解析结果均等于本轮官方最新样本；检查未发现未修复的本地关联失败。未读真实 profile、安装服务、调用付费模型或 push。

| 候选 | 环境 / 命令范围 | 实际结果 |
| --- | --- | --- |
| 74f069f9 | Node 26.11.1 / 原生 pnpm 12.13.0，`pnpm test` | 完整普通入口退出 0：各包 4,495 PASS / 432 SKIP / 0 FAIL，610 个文件 PASS / 29 SKIP；另含构建契约 45/45、开发产物 2/2 和整仓构建 |
| 74f069f9 | 不变量与 coverage inventory 契约 | 40/40；实时静态不变量 PASS；UI 首包保持原预算 |
| 63628204 | Node 26.11.1 / 原生 pnpm 12.13.0 | 重新构建、类型检查、源码质量 PASS；构建契约 45/45；16 个 Core 关联文件 155 PASS / 4 SKIP；稳定 runtime 生成及 relocation 1/1 |
| 63628204 | Node 24.21.0 / 原生 pnpm 12.13.0 | LTS 构建、类型检查；构建契约 45/45；相同 16 文件 155 PASS / 4 SKIP；稳定 runtime 生成及 relocation 1/1。冻结安装在其直接父提交完成，依赖清单/lockfile 未变 |
| 63628204 | 本克隆 bootstrap 的 Node 24.19.0 / pnpm 10.30.3，`run-locked-pnpm.mjs` | 带已验证 runtime 与 headers 的 frozen install、整仓构建、类型检查、构建契约 45/45 PASS |
| 63628204 | 平台静态/反例检查、实时不变量 | 303 个静态 mutation、3 个实际行为 mutation 均被拒绝；实时不变量 PASS。Windows 条件专属分支未在 Mac 冒充执行 |
| 主修复工作树 | 新 runtime 归档反例 | 缺少 checksums、错误 release、错误 archive hash 全部拒绝；实际发布目标未被替换 |
| 最终文档 | 本地链接与蓝图 standing / integrity | 109 个本地链接无缺失；standing 契约 49 PASS / 1 Windows-only SKIP；蓝图 449 项 SHA-256 校验，候选/parent/tree/执行记录摘要绑定 |

普通入口的 432 个跳过项沿用平台/原生测试条件：Core 381、公共 bridge 44、Codex 3、OpenCode 4；不能算作通过。关联 16 文件覆盖 Node 准入、既有安装身份、launcher 启动与回滚、runtime 合同、SQLite、QuickJS 子进程、真实 Office worker、Unicode query 和 Agent 准入/原生历史。原有 Core 499 文件分母与所有断言、超时、worker 数、预算保持不变。

完整普通测试绑定 74f069f9；63628204 只对其三处验证入口改动及关联范围复测，不另称该后继提交完成了一次完整根测试，更不称正式 17-stage、Mac 9/9 或 Windows 原生门通过。最终文档提交仅保存这些结果。日志保留在 `/tmp/sapilume-compat-*`。

实施中出现并保留的失败包括：新 Node 类型约束、TypeScript import type/import-equals 识别遗漏、旧 Node/ICU 精确测试、前端包体超标及动态加载测试、新 pnpm 的 node-gyp 缺失/build allowlist/task-state 目录要求、未声明的 esbuild consumer。均在实际 owner 修复，原阈值不变。LTS 初次 launcher 测试因旧工具链夹具缺失失败，随后改为执行当前 Node；变更后同范围通过。原基线安装初次因多余 registry CLI 参数和非交互目录确认被拒绝，改用 registry 环境设置与隔离 CI 安装后通过。历史失败不是新结果的 PASS。

## 删除与证据边界

已删除的现役路径：24.x-only 安装/launcher 校验、24.19.0 固定安装目录、Cline/OpenClaw 精确版本准入、Codex 精确版本 union 与错误 sessionId 等式、TypeScript 旧 parser/transpile API、将 native pnpm 交给 Node 执行的调用假设。原有 archive attestation、artifact identity、权限/删除、Windows Job Object、历史 fidelity 检查继续保留。

正式 Mac 9/9、Windows x64 shared preflight + 七 suite（8 cells）及 x64 实机、最新版六 Agent 原生联通、真实用户试用均未由本轮普通关联测试代签。macOS x64 也没有本机原生结果。当前兼容性修改不解除暂停中的导出生命周期问题，不构成接入主环境或发布裁决。

Node 运行范围根据当前依赖 engine 交集选择：24.15+（24.x）或 26+。pnpm 12.13.0 的 frozen install 曾因两个包发布不足 24 小时而被默认 minimumReleaseAge 拒绝；仅此次隔离安装以命令行 `--config.minimumReleaseAge=0` 验证最新样本，不写入仓库策略。正式 install 的完整性校验保持开启。
