# Node、依赖与原生 Agent 兼容性审查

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

## 验证记录

验证在 macOS ARM64 的隔离工作树与测试 profile 中进行；运行中没有读取真实 profile、安装服务、调用付费模型或执行 push。候选与最终命令结果在完成后填写。运行日志暂存 `/tmp/sapilume-compat-*`。

实施期间完成（最终候选会重新验证）：Node 26 构建、类型检查主体、44 项构建契约、28 项不变量契约、平台静态检查、303 个静态 mutation 与 3 个行为 mutation、前端 102 文件 / 634 测试、稳定 runtime 构建与迁移测试、错误 release/checksum 拒绝测试。全包与最终工具链矩阵尚在运行，此段不作为最终通过声明。

修复过程中保留的失败包括：新 Node 类型约束、旧 pnpm 调用假设、前端包体超标、异步 workspace 测试未等待动态导入、静态检查旧字段，TypeScript import type/import-equals 遗漏、旧 Node/ICU 版本测试、新 pnpm 的 node-gyp 缺失与 build allowlist 变化、mutation 目录不能用 node_modules 根符号链接，以及不带 npm_execpath 直接调用 mutation 子入口。每项按根因修复或使用正确入口后复测，不将这些历史失败改写为 PASS。

## 删除与证据边界

已删除的现役路径：24.x-only 安装/launcher 校验、24.19.0 固定安装目录、Cline/OpenClaw 精确版本准入、Codex 精确版本 union 与错误 sessionId 等式、TypeScript 旧 parser/transpile API、将 native pnpm 交给 Node 执行的调用假设。原有 archive attestation、artifact identity、权限/删除、Windows Job Object、历史 fidelity 检查继续保留。

正式 Mac 9/9、Windows x64 shared preflight + 七 suite（8 cells）及 x64 实机、最新版六 Agent 原生联通、真实用户试用均未由本轮普通关联测试代签。macOS x64 也没有本机原生结果。当前兼容性修改不解除暂停中的导出生命周期问题，不构成接入主环境或发布裁决。

Node 运行范围根据当前依赖 engine 交集选择：24.15+（24.x）或 26+。pnpm 12.13.0 的 frozen install 曾因两个包发布不足 24 小时而被默认 minimumReleaseAge 拒绝；仅此次隔离安装以命令行 `--config.minimumReleaseAge=0` 验证最新样本，不写入仓库策略。正式 install 的完整性校验保持开启。
