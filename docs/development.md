# 开发与验证

面向从源码构建和维护 Sapilume 的协作者。日常操作见[使用指南](usage.md)，工程与授权规则见 [AGENTS.md](../AGENTS.md)。以下命令均从产品仓库根目录执行。

## 环境准备

- 普通构建和运行接受正式 Node 24.15+（24.x）或 Node 26+。项目依赖以[锁文件](../pnpm-lock.yaml)为准，原生 Agent 的验收版本以对应平台的验证入口为准。[2026-10-14 兼容性审查](audits/20261014-runtime-dependencies/README.md)记录当时的候选和结果。
- 正式可复现门保留 Node 24.19.0、pnpm 10.30.3 基线；版本与归档身份由 [node-toolchain-contract.mjs](../scripts/node-toolchain-contract.mjs)、[.node-version](../.node-version)和 [package.json](../package.json)维护。
- 使用 Git 克隆后，准备本克隆自己的工具链和依赖；不要借用其他 checkout 的 `.sapilume-toolchains`。
- 原生依赖构建还需对应系统的 C/C++ 编译工具；Windows 构建环境见 [Windows shared preflight](../.github/workflows/p2-windows-shared-preflight.yml)。
- better-sqlite3 13.0.3 通过 [精确依赖补丁](../patches/better-sqlite3@13.0.3.patch)以 `SQLITE_DIRECT_OVERFLOW_READ=0` 编译，沿 SQLite 既有页缓存读取溢出页。安装必须执行该包的构建脚本；本机编译产物原子替换该包原 loader 使用的本平台 prebuild，开发 Core、只读 worker 和打包使用同一产物。不要使用 `--ignore-scripts` 或手动复制其他平台二进制；打包会检查实际 SQLite 编译选项。macOS 写入新 WAL 帧时，将相邻的非提交数据帧以最多 32 KiB 一次交给文件系统。SQLite 继续负责提交帧、同步和恢复。
- macOS checkpoint 子进程由 Core 构建链接上述安装产物 `build/Release/sqlite3.a`，核对实际 source ID 与全部编译选项后进入构建回执及可搬迁 generation。缺少静态库须重新执行正式依赖安装；不使用系统 SQLite 或 Node 备用入口。Windows 继续使用原 Node checkpoint 入口，两平台共用 Core 的 READY/START、超时、终止与 close 回收 owner。
- 同一依赖补丁将备份复制步骤放入原生异步工作队列，继续使用原 source/destination 连接与备份句柄；连接以 SQLite `FULLMUTEX` 打开，关闭等待正在执行的复制步骤退场。进度回调仍在调用线程、下一复制步骤之前执行；回调错误保留原异常及 SQLite 目标回滚语义。不能用重开源路径的独立连接代替已有读事务或活跃迭代器的快照。
- 正式根测试要求 PATH 中存在 Codex CLI ≥0.142.0。浏览器测试需要 Playwright Chromium 和系统 Google Chrome。
- 架构/行为修改还需访问独立蓝图，见[架构导航](architecture.md)。

先准备可运行这些 ESM 脚本的 Node；建议直接使用下述锁定版本。bootstrap 会在本克隆发布并校验独立工具链，后续构建由该工具链执行。获取归档元数据可执行：

```sh
node --input-type=module -e 'import { nodeArtifactFor, nodeImportLibraryArtifactFor, PNPM_ARTIFACT, NODE_HEADERS_ARTIFACT } from "./scripts/node-toolchain-contract.mjs"; console.log(JSON.stringify({node:nodeArtifactFor(process.platform,process.arch),pnpm:PNPM_ARTIFACT,headers:NODE_HEADERS_ARTIFACT,...(process.platform === "win32" ? {importLibrary:nodeImportLibraryArtifactFor(process.platform,process.arch)} : {})},null,2))'
```

按输出的官方 URL 下载对应归档并保存绝对路径；bootstrap/runner 会验证合同中的 SHA-256 等身份。不要使用未校验的镜像文件替代。

## 新版工具链兼容性验证

日常可直接用已安装的正式 Node 和 pnpm 执行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm typecheck`、`pnpm test`。`packageManager` 与 `.node-version` 记录可复现基线，不作为新版准入上限；pnpm 10 的 `.npmrc` 与新版 pnpm 的 `pmOnFail` 禁止自动降级掩盖实际运行版本。原生依赖必须在目标 Node/平台/架构重新安装或构建，构建回执也绑定这些身份。

为新版 Node 构建稳定 runtime 时，从 Node 官方对应 release 下载当前执行版本的目标归档及 `SHASUMS256.txt`。设置 `SAPILUME_VERIFIED_NODE_ARCHIVE` 和 `SAPILUME_NODE_RELEASE_SHASUMS` 为其绝对路径后执行 `pnpm build:stable-runtime`。Windows PowerShell 使用 `$env:名称 = '绝对路径'`，目标必须为 `win-x64.zip`；macOS 按目标架构选用 tar.xz。构建会校验归档名字、checksum、目录和 runtime 合同，已安装实例继续使用自身持久化的精确 runtime 身份。不要把新版兼容性运行记作下面的锁定工具链正式平台门。

## 从冷克隆构建

先按上面的官方 URL 下载归档，按元数据的 `name` 保存文件名，并保留绝对路径；bootstrap/runner 会验证 SHA-256 等身份。以下 macOS ARM64 示例先安装和构建，不要求先跑完整验收：

```sh
NODE_ARCHIVE=/absolute/path/to/node-v24.19.0-darwin-arm64.tar.xz
PNPM_ARCHIVE=/absolute/path/to/pnpm-10.30.3.tgz
HEADERS_ARCHIVE=/absolute/path/to/node-v24.19.0-headers.tar.gz
COLD_ROOT=/absolute/path/to/isolated-cold-run
mkdir -p "$COLD_ROOT/cache" "$COLD_ROOT/store"
XDG_CACHE_HOME="$COLD_ROOT/cache" node scripts/bootstrap-node-toolchain.mjs --archive "$NODE_ARCHIVE" --pnpm-archive "$PNPM_ARCHIVE"
LOCKED_NODE="$PWD/.sapilume-toolchains/node-v24.19.0-pnpm-10.30.3-darwin-arm64/runtime/bin/node"
XDG_CACHE_HOME="$COLD_ROOT/cache" "$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" --allow-frozen-lockfile-fetch -- install --frozen-lockfile --store-dir "$COLD_ROOT/store"
"$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- run build
```

macOS x64 的工具链选用元数据中对应架构的归档与目录；它的可构建性不代表已取得独立平台验收。上述缓存/存储目录只是开发工具隔离，不代表用户 profile、凭据或系统服务隔离。

### Windows x64（PowerShell）

准备同一版本的 Windows runtime、pnpm、headers 及 import library。**官方 library URL 以 `node.lib` 结尾，但本地必须保存为合同中的 `node-v24.19.0-win-x64-node.lib`**，runner 同时检查文件名和内容。C/C++ 工具与原生构建要求见上方 shared preflight。

```powershell
$NodeArchive = 'D:\artifacts\node-v24.19.0-win-x64.zip'
$PnpmArchive = 'D:\artifacts\pnpm-10.30.3.tgz'
$HeadersArchive = 'D:\artifacts\node-v24.19.0-headers.tar.gz'
$ImportLibrary = 'D:\artifacts\node-v24.19.0-win-x64-node.lib'
node scripts/bootstrap-node-toolchain.mjs --archive $NodeArchive --pnpm-archive $PnpmArchive
$LockedNode = Join-Path $PWD '.sapilume-toolchains/node-v24.19.0-pnpm-10.30.3-win32-x64/runtime/node.exe'
& $LockedNode scripts/run-locked-pnpm.mjs --node-archive $NodeArchive --node-headers-archive $HeadersArchive --node-import-library $ImportLibrary --allow-frozen-lockfile-fetch -- install --frozen-lockfile --store-dir 'D:\sapilume-store'
& $LockedNode scripts/run-locked-pnpm.mjs --node-archive $NodeArchive --node-headers-archive $HeadersArchive --node-import-library $ImportLibrary -- run build
```

示例路径需替换为本克隆实际路径。后续 Windows 命令继续保留三项 runtime/headers/library 参数，不直接照抄 POSIX 变量语法。

四个 npm Agent 的安装清单使用 `P2_WINDOWS_NPM_AGENT_INVENTORY_V2`。精确库补丁由各自 `package.json` 的 `pnpm.patchedDependencies` 绑定，锁文件由固定 pnpm 生成；审查记录绑定原官方包 SHA512、补丁原始字节、实际依赖链、入口与完整包后像。Cline 保留 Forge 补丁，另包含 Hono 路径优化、follow-redirects 有序原始请求头修复，以及在原 provider-utils 5.0.0 上回移官方 5.0.1 的响应体限制；回移不更改版本号或宣称官方父包已升级。另在原 OpenTelemetry Core 2.6.1 回移官方 2.8.0 的入站 baggage 限制，并在原 argv-parser 1.1.1 内补齐 VISUAL、Git include/trailer 配置及传输命令长选项缩写检查；保持原父依赖范围与包版本，版本扫描告警不因此消失。OpenClaw 以官方 2026.11.8 包为底包。同一份锁定补丁保留原 HTTP resource fetch 的跨源 POST 正文重放限制，并在其原生 CLI 和 Gateway 中加入注册实例条件及操作结果查询。安装校验覆盖运行字节、CLI 内嵌帮助与 OpenClaw 安装后内容清单。Codex、OpenCode 的补丁集合仍为空。

Dify 传输在 Cline 外部 npm 锁图内使用单条精确父依赖绑定。provider-utils 3.0.37 的下载器解析到 Undici 6.28.1，原 Undici 5.29.0 和其独立 Busboy 2.1.1 从该锁图移除。保留 Dify 的 provider API 版本和其余 Undici 实例。冻结锁图仍包含官方 Cline 平台包。

安装器在 fetch 前复制补丁，runner 在 fetch 和 offline install 前分别核验；Agent 安装禁用 pnpm side-effects cache，避免暖缓存漏掉随包发布的 node_modules 文件，仍复用经校验的下载缓存并执行既有 lifecycle；安装后沿实际父链验证每个已修补实例、peer snapshot 和真实入口，才继续 CLI 检查及 cell 写入。OpenClaw 的官方 postinstall 删除生命周期标记，pnpm 生成包内启动脚本；这两类变化另由精确审查记录验证。启动脚本必须匹配固定 pnpm 的完整模板、已声明的实际 binary owner 及目标字节，其他多余、缺失或修改文件仍拒绝。Cline 验证范围为外部库，不能据此声明其官方内嵌 Bun 编译体已加载补丁；macOS 的安装与消费者检查也不能代替 Windows x64 原生验收。

## 构建与日常检查

构建成功后可做类型检查，或进入[使用指南](usage.md)。macOS 使用同一 runner：

```sh
"$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- run typecheck
```

下表用 `pnpm` 简写；正式验收用上述 runner 将 `-- run build` 换成相应脚本，保留归档参数。

| 命令 | 用途与前提 |
| --- | --- |
| `pnpm build` | 通过现役构建 owner 构建各 workspace package；生成 contracts 等运行时 `dist` |
| `pnpm typecheck` | workspace strict 类型检查及 E2E 类型检查 |
| `pnpm check:source-quality` | 格式、lint 与源码质量检查；不要用整仓 format 修无关文件 |
| `pnpm test` | 根前置检查、构建、构建契约与各包测试；不等于全部浏览器/性能/平台门 |
| `pnpm test:e2e` | 构建应用与稳定 runtime 后跑浏览器关键路径 |
| `pnpm test:coverage` | 覆盖率检查；须先在同候选执行 `test:e2e`，过期或缺失浏览器结果会失败 |
| `pnpm test:performance` | 完整根性能门，包含 P2 lifecycle child；child 必须继承已验证 headers |
| `pnpm check:p1-global-invariants` | 活动源码/schema/import graph 不变量与对应 adverse/mutation 检查 |
| `pnpm check:p2-standing --blueprint-root /absolute/path/to/blueprint` | 明确指定蓝图 Git 根，校验候选绑定、入口状态、迁移和 Connector 合同 |
| `pnpm check:p2-06-local --blueprint-root /absolute/path/to/blueprint` | 本地聚合验收；参数、工具链前置与 stage 分母见 [runner](../scripts/p2-06-local-gate.mjs) |

完整脚本列表以 [package.json](../package.json) 为准。针对性修复先跑关联检查，候选稳定后再跑任务要求的完整分母；不要以一个子门代替聚合门。

修改已在 `scripts/critical-coverage-owners.v1.json` 登记的测试文件时，先复审它对对应生产 owner 的实际断言，再同步精确测试摘要，并把 `test:coverage` 纳入受影响验证。不得通过自动刷新摘要、删除 owner 或放宽断言绕过证据复审。

## 浏览器与专项测试

依赖安装完成后，首次运行浏览器门前通过同一 runner 执行：

```sh
"$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- exec playwright install chromium
```

另需安装系统 Google Chrome：两条真实缩放路径使用 `channel: 'chrome'`。共享 global setup 缺失时直接失败，不自动安装、跳过或回退。E2E 使用临时目录并自行设置 `SAPILUME_NO_AUTO_OPEN=1`；不要全局设置该变量运行根 `test`。Agents E2E 核验本机真实探测结果，也要求 Codex CLI。

`test:p2-lifecycle` / `test:performance:p2-lifecycle` 使用同一锁定工具链，覆盖 lifecycle owner/adverse 与 1000 corpus。`test:performance:p1-global:web` 使用真实 Chromium、1000 项 canonical corpus、3 次 warmup 和 30 次采样，包含可访问性、DOM、长任务与 HTTP 字节；不使用标题过滤或直接 seed 最终投影缩减分母。

## 冷克隆本地门禁

需要完整测试时，先完成上述构建及浏览器准备，并确认 PATH 中 `codex --version` 为 ≥0.142.0。macOS 示例：

```sh
"$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- run test
"$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- run test:performance
```

Windows 用上文 PowerShell 调用形式，保留 `--node-import-library`。根入口缺少工具链、headers 或所需 CLI 时会报 `ROOT_TEST_PREREQUISITE_BLOCKED`；应修复前置条件，不当作产品测试已执行或已通过。不要全局设置 `SAPILUME_NO_AUTO_OPEN=1` 运行根 `test`，E2E fixture 自行设置隔离值。两条命令仍不等于完整 `check:p2-06-local`、原生平台或远端验收。

测试夹具中的 HTTPS 证书与信任范围见 [loopback-https/README.txt](../apps/core/test-fixtures/loopback-https/README.txt)。这些证书不用于实际服务配置。

## 原生平台验证

普通测试采用隔离数据/profile，不等于真实平台验收。不要直接执行当前用户的安装、Keychain/launchd、远端 CI 或物理 Windows 操作；先遵循 [AGENTS.md](../AGENTS.md) 的精确对象授权。

macOS ARM64 的九单元原生验证使用 `test:macos-real`。产品和蓝图都须使用干净的检出，产品候选的 commit 和 tree 须在蓝图中登记。准备以下环境变量：

- `SAPILUME_MACOS_REAL_BLUEPRINT_ROOT`
- `SAPILUME_MACOS_REAL_PRODUCT_COMMIT`
- `SAPILUME_MACOS_REAL_TEMP_ROOT`
- `SAPILUME_MACOS_REAL_AGENT_ROOT`
- `SAPILUME_MACOS_REAL_AGENT_VERSIONS`（本轮六个 Agent 的上游稳定版 JSON 映射）
- `SAPILUME_MACOS_REAL_LAUNCHD_LABEL`
- `SAPILUME_MACOS_REAL_PLAYWRIGHT_BROWSERS_PATH`

在隔离的产品检出中沿用上文的锁定 Node、pnpm 和已校验的 runtime/headers 归档。锁定 runner 会传入 `SAPILUME_VERIFIED_NODE_ARCHIVE`，headers 归档路径需另外传给原生验证入口。

```sh
SAPILUME_VERIFIED_HEADERS_ARCHIVE="$HEADERS_ARCHIVE" \
  "$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- run test:macos-real plan
```

记录 plan 输出的产品和蓝图 SHA、隔离 Agent、临时 Keychain/launchd 对象及 plan digest。取得该范围的授权后，将原样摘要设为 `PLAN_DIGEST`，再执行：

```sh
SAPILUME_ALLOW_MACOS_REAL_TESTS=1 SAPILUME_VERIFIED_HEADERS_ARCHIVE="$HEADERS_ARCHIVE" \
  "$LOCKED_NODE" scripts/run-locked-pnpm.mjs --node-archive "$NODE_ARCHIVE" --node-headers-archive "$HEADERS_ARCHIVE" -- run test:macos-real execute --plan-digest "$PLAN_DIGEST"
```

正常退出、失败和 SIGINT/SIGTERM 均由 runner 清理专用对象。验收文档提交放在独立于受测检出的工作树。

### macOS 原生门禁依赖

`test:macos-real` 的 OpenCode 隔离安装还需在
`$SAPILUME_MACOS_REAL_AGENT_ROOT/opencode/native-plugin-dependencies` 准备真实的
与本轮 OpenCode CLI 同版本的 `@opencode-ai/plugin` npm 安装（`package.json`、`package-lock.json` 和完整 `node_modules`）。
使用隔离 npm 配置、官方 registry 和 `--ignore-scripts --no-audit --no-fund` 安装；保留锁文件，后续以 `npm ci` 重建。
计划摘要绑定该锁文件的 SHA-256，执行前检查版本和目录边界。测试只把这三个对象复制到新的隔离配置目录，
随后由原生 CLI 加载实际 Sapilume 插件并完成原有 60 秒交接断言。缺失前置依赖会失败，不在交接窗口内隐式下载安装；
不使用当前用户缓存或配置。原生安装准备不代表平台门通过。

需要 PM 与 source completion 的 Hermes 隔离安装先在同一隔离 profile 执行官方 `plugins list --enabled --user --json`，再核对本轮记录的版本。冷依赖准备最多 120 秒，版本查询为 15 秒。runner 等所属进程组退出后删除隔离 profile，原始错误和清理错误分别保留。后续仍须完成原生插件与 Context 交接测试。

Windows x64 的 remote orchestrator 是 [p2-windows-validation.yml](../.github/workflows/p2-windows-validation.yml)：同 commit 的一个 shared preflight 通过后展开六 Agent 与 Core lifecycle 七个 suite，共八 cells；至少一个 x64 实机证据另行结算。Windows ARM64 不受支持，不创建本地 Windows VM。

macOS 九单元和 Windows x64 八单元均覆盖 Codex、Claude Code、OpenClaw、Hermes、OpenCode、Cline。[macOS 计划](../scripts/macos-real-scope.mjs)按每轮选定的官方稳定版记录版本与可执行文件摘要。Windows x64 的正式证据绑定该轮工作流所用的锁定产物。Codex、OpenClaw、OpenCode、Cline 使用 [npm 安装清单](../scripts/p2-windows-agent-inventory.mjs)，Claude Code 和 Hermes 使用 [Windows 安装器](../scripts/install-p2-windows-agent.mjs#L47)。运行时按各 Agent 的原生能力适配。第七个原生接入 WorkBuddy 按自己的验收范围记录。[WorkBuddy 原生验证](workbuddy-macos-adapter.md#验证入口)

Core 调用 Agent CLI 时，macOS 直接传递 argv，并补齐 LaunchAgent 可用的 Agent 安装目录。Windows 直接调用已确定绝对路径的原生 `.exe`，PATH 中的命令和 `.cmd` / `.ps1` 入口由共用 PowerShell owner 查找和调用，stdout 按 UTF-8 读取。用同一个入口追踪命令、版本和实际运行文件。[进程命令实现](../apps/core/src/adapters/agent-connector/cli-process-invocation.ts)

## 本地手动运行

构建后，开发前台入口为：

```sh
"$LOCKED_NODE" apps/core/dist/main.js dev serve --data-dir /absolute/path/to/development-data --no-open
```

runner 仅为其子进程选择工具链，不修改当前 shell 的 PATH。手工运行使用上文 `LOCKED_NODE`（Windows 为 `& $LockedNode`）；使用指南的 `node` 简写表示已选择受支持的正式 Node；正式复现仍使用锁定工具链。Core workspace 不提供 pnpm `sapilume` bin，安装后的稳定入口由安装生命周期管理。

这个 CLI 使用真实平台适配器；`--data-dir` 只选择数据目录，**不代表隔离 Keychain 或 Agent profile**。AI 自动验证应使用已有隔离测试 fixtures；手动运行前明确所用环境和授权。安装后的稳定使用入口见[使用指南](usage.md)。

## 如何报告验证结果

记录命令、候选 SHA/tree、蓝图输入、平台、PASS/FAIL/SKIP/BLOCKED 及日志。缺少前置记 BLOCKED；保留失败根命令，之后分段通过不改写原结果。文档修改先检查链接、脚本存在性与 standing；不因文档通过而重签产品平台证据。

### macOS Core 分配策略

开发构建的 macOS executable generation 包含认证的 `core/allocation-policy.v1` 和 stable launcher。策略固定启用 `MallocSpaceEfficient=1` 与 `MallocNanoZone=1`。稳定入口在完整校验后、Core 启动意图前通过同 PID `execve` 应用策略；服务定义、argv 和生命周期状态合同保持不变。历史 generation 无策略文件时沿用原环境，重新选择历史 generation 时精确恢复原来的两个变量。瞬态交接标记在加载 Core 前移除。

升级仅由既有 FINALIZING owner 发布通过认证的新 launcher；已安装旧 launcher 启动的目标进程从下一次正常启动起应用该策略。直接调用 `startCore` 不经过稳定入口，不能当作策略已采用的证明。测试使用隔离 installation、合成数据与 absent Agent probes；Windows 不应用该策略。真实服务切换和整套性能验收另行验证。
