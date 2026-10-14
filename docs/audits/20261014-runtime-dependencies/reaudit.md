# 兼容性第二轮根因审查与验证

输入产品 `506708e1e2416487d436886380491a481175f0a7`，蓝图 `ccce2af91973060f0d4c88429f2238cfa53e812a`；2026-10-14。范围：当前正式依赖与六 Agent 的版本准入、实际接口、macOS 与 Windows x64 代码及完整本地门禁。原主 checkout 的导出生命周期修改仍暂停。

## 问题与修复方案

| ID | 确认根因 | 修复方案 / 回归 |
| --- | --- | --- |
| R01 | Cline native runtime 的合成 user 消息含 `metadata.userRunSpan:0`；实时插件与历史读取把它误作人类输入 | 在原生消息识别 owner 排除合成输入，同步实时/历史消费者；用官方 runtime 实际输出回归，保留无 metadata 的真实用户 |
| R02 | Cline `afterModel.finishReason=stop` 只表示一次模型调用，运行可能继续或通过终结工具完成 | 直接替换为公开 `afterRun`；使用公开 done 投影的最终 outputText，按 status 处理结束与缺口，删除旧模型终结路径；回归中间 stop、工具终结、失败和重复通知 |
| R03 | Hermes 用 FIFO 配对 pre/final；失败或空回复跳过 final 后，下一轮回复会绑定旧 turn | 按官方 exact turn_id 消费有界 pending，未知/重复/缺失 ID 不猜测；最低能力版本设为 0.21.4（首次提供 final turn_id），现役平台夹具同步当前 0.22.0；回归乱序、失败续轮、容量和多 session |
| R04 | Claude/Codex/Cline/Hermes/OpenCode 的版本探测从任意文本截取 x.y.z，抹掉预发布语义；根测试 Codex 预检同类问题 | 按各 CLI 完整输出解析并保留正式版本判定；回归最新/后续正式版、预发布、超长数字和无关输出，不把放宽版本检查当兼容 |
| R05 | OpenClaw 使用官方日历版本数字修订 -N，上一轮通用 stable comparator 将其全部拒绝 | OpenClaw 自有版本 owner 按官方稳定数字修订比较，继续拒绝 beta/rc；官方 v2026.7.1-2 标为非 prerelease，未来样本仅作构造回归 |
| R06 | Windows npm 同时生成 extensionless/.cmd/.ps1；OpenClaw SDK resolver 先选无扩展文件后拒绝，和真实命令解析不一致 | 使用同一 Windows 命令解析机制选实际入口，再核验其所属 SDK；保留身份不符即拒绝，不盲目搜索其他包；覆盖多 shim、路径空格和错误先占入口 |
| R07 | OpenCode 生成插件只绑定 identity，没有绑定 Core dataDir；自定义安装从普通 shell 启动会找默认 Core | 生成入口显式绑定实际 dataDir，安装/探测/生命周期消费者原子更新；测试生成入口的真实工厂参数及不同安装身份 |
| R08 | Claude/Codex 以 JSON 字符串转义拼 shell 命令，合法 $ 等路径会展开；Claude 默认 Windows PowerShell 也不接受旧调用形状 | Claude 使用官方 command+args 无 shell 调用（现最低版本已支持）；Codex 按 POSIX/PowerShell 各自字面参数引用；更新生成、ownership、修复、digest 与实际路径执行回归 |
| R09 | Hermes 0.22 的 uv runtime 要求 Python 3.14+，旧 Windows 安装夹具冻结 0.20/Python 3.11.9；单看 pyproject 下限会误判 | 冻结官方 0.22 commit/tree/lock 和经 hash 校验的 Python 3.14.8 Windows x64 包；同步 Mac 样本，catalog 标为待验证，不继承旧版原生 PASS |
| R10 | 已安装 Core 的 REPAIR 只接受当前模板摘要；蓝图实施计划 §5.3 明确规定 D/F pair swap 保持外部定义与资产不变，缺口是受回执保护的原生定义维护能力 | 普通包升级继续遵守冻结合同；在显式 REPAIR 内维护同一 active pair 的认证原生定义/资产，复用 store/artifact、旧 receipt 验证和恢复；须同步设计增补，不以 header 认领或保留旧生成器绕过 |

31 个直接依赖的当前 registry latest 与上一轮 inventory 相同；Node Current 26.11.1 / LTS 24.21.0，pnpm 显式正式 12.13.0（latest tag 暂为 12.11.2）。依赖范围、跨平台可选二进制与 engine 交集沿用第一轮清单；Biome schema 同步现有 2.5.15；不将未发布未来主版本当作已验证。

## 六 Agent 当前准入与验证边界

| Agent | 当前正式发布样本 | 必要最低版本 | 本轮修复关注点 |
| --- | --- | --- | --- |
| Claude Code | 2.1.299 | 2.1.231 | command+args 原生 hook；完整版本解析 |
| Codex | 0.162.1 | 基础 0.142.0；thread history 为 Mac 0.147.0 / Windows 0.146.0 | 平台 shell 字面参数、SDK/观察版本判断与已安装 cache 维护 |
| OpenClaw | 2026.10.3 | 2026.9.9 | 稳定数字修订、Windows shim 与 SDK 一致解析 |
| Hermes | 0.22.0 | 0.21.4 | final exact turn_id、Python 3.14 Windows x64 工具链 |
| OpenCode | 1.19.0 | 1.18.18 | native plugin 对当前 Core dataDir 的绑定 |
| Cline | 3.0.71 | 3.0.61 | synthetic user 过滤、afterRun 公开最终输出 |

这些是必要版本门与公开接口核对，后续正式版本没有人为上限；仍须通过实际 plugin、binding、权限和 native surface 校验。当前发布样本不是锁死准入值，也不代表尚未运行的最新版六 Agent 双平台原生联通已经通过。

## 一手依据与原始复现

- [Cline 官方发布包](https://registry.npmjs.org/@cline/agents/0.0.93)及 shared/core 0.0.93：实际 AgentRuntime 产生 userRunSpan:0 提醒，中间模型 stop 后 status 仍 running，最终 afterRun 才完成。旧最低 Cline 3.0.61 的 agents/shared 0.0.82 同样具有 afterRun 合同。原始隔离复现 `/tmp/sapilume-audit-agent-a/repro-runtime.json`、`repro-plugin.json`；无网络模型、无真实 profile。
- Hermes [0.21.3 对应官方源码](https://github.com/NousResearch/hermes-agent/blob/v2026.9.14/agent/turn_finalizer.py)未传 final turn_id；[0.21.4 对应源码](https://github.com/NousResearch/hermes-agent/blob/v2026.9.21/agent/turn_finalizer.py)已传。生成 Python 入口复现 t1 无回复后 t2 回复实际错绑 t1。
- [OpenClaw 官方数字修订发布](https://api.github.com/repos/openclaw/openclaw/releases/tags/v2026.7.1-2)为 prerelease=false；[npm 官方 cmd-shim](https://github.com/npm/cmd-shim/blob/main/lib/index.js)同时生成三种 shim。
- Claude/Codex 旧生成命令在包含 $ 的隔离路径下实际执行失败，直接 Node argv 成功，原始证据 `/tmp/sapilume-audit-agent-a/repro-hook-path.json`。

## 验证状态

修复及新候选验收进行中。历史第一轮结果保持原 SHA；Windows 原生八格与 x64 实机、Mac 原生九格、真实模型/用户和发布证据不能由本地静态或普通测试代签。正式本地完整门分母为现役 check:p2-06-local 的 17 stages，不缩减断言、阈值或超时。

## 修复后复核与删除清单

- R01/R02：生产插件改用公开 afterRun，不再保留 afterModel 终结分支；实时与历史均消费同一无状态 synthetic-user 判定。native tool 的连字符格式与 Core 历史存储的下划线格式各自遵循真实来源。
- R03：删除 FIFO/deque turn 配对；唯一 pending map 有容量限制、exact turn_id 消费和 session 生命周期清理。0.21.4 是能力下限，0.22.0 是当前测试样本，不是准入上限。
- R04/R05：删除五处截取版本子串与重复宽松比较；完整 CLI 解析与观察准入共用正式版本判断。OpenClaw 的数字修订由自身版本 owner 处理。
- R06：删除 Windows SDK 的“先选 extensionless 后猜 shim”路径。相对命令使用与执行相同的 Get-Command，绝对路径使用 LiteralPath，均不运行被探测入口；UTF-8 输出避免非 ASCII 路径失真。
- R07/R08：OpenCode generated factory 显式绑定当前 dataDir；Claude 旧 shell hook 仅作为精确删除对象，不保留旧执行分支；Codex 模板与探测统一平台参数引用。
- R09：删除旧 Hermes/Python 冻结样本；原 Windows x64 分母保持不变，Mac catalog 不继承旧 0.20 的验证等级。
- R10：没有新增生命周期操作、数据库状态或第二 journal。使用现有 REPAIR action 的 before/after；旧定义必须与既有 receipt 相符，资产从认证 active executable 取得。同目录原子移位的每个中断点可恢复，外来文件拒绝，VERIFYING 提交新 receipt 后才重启服务并清理旧资产。Codex cache 保留注册与配置；原 native enablement 的修复语义不变。普通 D/F pair swap 合同保持不变。

复核覆盖实际 consumer、固定对象身份、预算、跨平台路径、持久化顺序和中断恢复。新增资产恢复/旧安装更新/外来文件/native 多文件/Codex cache 回归 14 PASS、1 Windows 条件 SKIP；Hermes native owner 与完整版本观察补充 24 PASS。Core 单包构建曾清掉完整安装产物，导致 2 个生命周期测试前置 ENOENT；恢复完整构建后通过，未放宽测试。源码质量、完整构建与类型检查通过；最终关联复跑和精确提交后完整门禁待结算。

### 候选冻结前关联结算

最终扩大关联入口覆盖六 Agent、common adapter、整个 composition 与 catalog：1,360 PASS / 249 条件 SKIP / 1 FAIL（181 文件分母）。唯一失败是 artifact security 消费者精确清单漏列新增 refresh owner；修复后 5 个关联文件 22 PASS / 1 Windows 条件 SKIP。平台静态检查发现 Codex shell 修复后两处旧文本锚点未同步，已更新到实际字面参数 owner，并同步对应反例；没有删除反例或降低拒绝断言。Cline/Hermes bridge 全量 38 PASS；安装/版本/原生计划脚本 21 PASS。构建、类型检查、源码质量、全局不变量通过。

原始隔离复现归档：[Cline native runtime](repro-cline-runtime.json)、[旧插件错误行为](repro-cline-old-plugin.json)、[Hook 路径](repro-hook-path.json)、[Windows Python 包校验](python-windows-artifact-verification.json)。它们证明原缺陷或下载身份，不是新实现的平台 PASS。正式完整门将在本地提交后的同一候选执行，不能将本节的分段结果拼成一次全量通过。

平台反例最终复跑：303 static mutations KILLED、3 behavior mutations KILLED，全部 baseline 通过，目标恢复，退出 0。第一次用 `pnpm exec node` 直接启动行为 runner 缺少 `npm_execpath` 而停止；改为显式传入本克隆已核验 pnpm 入口后通过，不增加 PATH fallback。源码质量与完整类型检查最终复跑通过。


## 完整 R2 结果与后续根因修复

完整 R2 在产品 `1b07f2f803a561d3f5960854a1b36a197417e386` / 蓝图 `ebba2eb008a61484c568a85ec03ce0e420ecd859` 执行：17 stages，14 PASS / 3 RED / 0 BLOCKED。[精确输入](full-r2-input.json)、[原始聚合回执](full-r2-receipt.json)保留失败；普通测试与全局不变量被同两项架构检查拒绝，coverage 被 contracts 新 helper 缺少本包覆盖拒绝。E2E 129 PASS / 9 Windows 条件 SKIP；性能 16/16 leaves PASS。R1 的工具链缓存残留预检失败保持历史记录，不计入 R2。

| 关联问题 | 根因与直接修复 |
| --- | --- |
| R06 平台 owner | Windows SDK 解析新增平台分支落在 history runner，违反既有唯一平台装配 owner。将平台选择收回现役 OpenClaw platform composition；runner 消费策略，保留真实命令解析与精确 SDK 身份校验 |
| R08 架构断言 | 架构测试仍要求已删除的 shell 拼接模板。更新为现役 argv、POSIX/PowerShell 字面引用检查；保留原边界约束 |
| R01 本包覆盖 | contracts 的 synthetic metadata helper 由外包测试执行，未进入 contracts 自身覆盖。补真实合成/人类/缺失/畸形输入测试，阈值不变 |
| 当前 UI 声明 | Codex 仍向 UI 发布 HISTORY_VERSION_PINNED，和范围准入冲突。生产者、合同枚举和翻译同片删除；历史已验证版本和 Windows 待验证限制保留 |
| R04 Hermes 原生输出 | 官方 0.22.0 返回带 upstream 后缀的首行及安装/Python/SDK 诊断多行，原全输出正则拒绝。直接修复 Hermes probe，只解析官方首行完整 release token，拒绝 rc、canary、git 和诊断行数字；LF/CRLF 回归覆盖 |
| R09 Hermes 安装身份 | 浅取 commit 缺少官方 release tag，原生 CLI 报 git.e06df9c 而不是 0.22.0。Windows 安装 owner 改为取官方 tag，校验 tag 对象与 peeled commit，再保留 HEAD/tree/文件哈希检查；检查原生版本，不能仅凭退出 0 通过。对应契约和四项反例同步 |
| UI 覆盖边界 | 全包 coverage 暴露 ModelProfileCard 既有状态读取与轮询错误分支未覆盖（91.24% < 91.3%）。补超时呈现、角色切换清错及取消轮询的交互测试；不改生产逻辑或阈值 |

六个 Mac 原生测试样本同步当前正式发布，属于验证输入，未改变产品准入下限或添加上限。Hermes 官方 tag `v0.22.0` 对象 `84094bd903791c35867605e28e25075baa293adc`，peeled commit `e06df9c2eae6901f4c88f464e0ae6e753c0428b8`；依据[官方 ref](https://api.github.com/repos/NousResearch/hermes-agent/git/ref/tags/v0.22.0)与[官方 tag object](https://api.github.com/repos/NousResearch/hermes-agent/git/tags/84094bd903791c35867605e28e25075baa293adc)。这是对象身份校验，不称为签名验证。

[Hermes 修复前实际探测](native-hermes-probe-before-fix.json)返回 unparseable；[相同官方安装修复后](native-hermes-probe-after-fix.json)识别 0.22.0。六个隔离官方 CLI 均实际输出预期版本；这只是准备证据，不是六 Agent 原生业务门通过。

复审后，[关联结算](followup-r2-validation-results.json)：完整构建通过，Core 7 文件 45 PASS，UI 全包 coverage 102 文件 637 PASS，构建契约 45 PASS，类型检查、源码质量通过；平台门 307 static mutations / 3 behavior mutations 全部 KILLED、baseline 通过。被替代平台分支和 HISTORY_VERSION_PINNED 已删除，没有新状态机、fallback、无限重试或降低门禁。完整新候选与 Mac 九格仍待执行，以上不得拼成新候选完整 PASS。

用户明确暂缓 Windows 原生验证，由用户另行安排：**NOT_RUN_USER_DEFERRED**。Windows x64 代码/契约修复与本机回归在本轮范围内；八格及独立实机证据保持未取得。当前真实 profile、付费模型、cutover 和发布未执行；主 checkout 的导出生命周期修复仍暂停。


## Mac R1：公共临时目录下的测试目标错误

候选 `5acd9f5b9a05c79b85f3c7a7e8e8dd06acfc9595` / 蓝图 `c9e2b62dad4a89657643ab28bed323db86612f55` 的已授权 Mac 九格：共享预检 PASS（5），Core lifecycle/search safety PASS（123 / 7 条件 SKIP），浏览器 RED（128 PASS / 1 FAIL / 9 Windows 条件 SKIP）；六 Agent 后续格未运行。[结果与清理](macos-r1-result.json)确认独立临时根、Keychain、plist 和 launchd 服务均已清理。失败不是原先暂停中的数据库退役/导出生命周期缺陷。

单个浏览器用例可重现相同 EXPORT_DESTINATION_INVALID；[最小原生路径探测](export-publication-parent-probe.json)证明根因：成功测试 mkdtemp 后删掉整目录，把发布父目录退回公共可写的 `/tmp`。`/private/tmp` 同样拒绝，排除仅符号链接拼写问题；私有父目录下的目标成功。既有 publicationDirectoryIdentity 要求父目录为当前用户持有且不可由其他用户写入，产品防护正确。

直接修复 f2-exports 夹具：保留 mkdtemp 私有父目录，成功目标为其不存在子目录；碰撞测试在同样安全父目录下预建目标，使其真正测试不覆盖。取消用例原本已用这一形状。没有修改生产导出/文件系统代码、阈值、超时或平台防护。复审旧夹具删除路径仅这两个用例，无新增包装层。

首次修复后用例行为 3 PASS，但执行记录器因未重建测试输入而拒绝整体结果，保留为 RED；随后完整构建、稳定运行时生成及相同 TMPDIR=/tmp 下[三用例正式复跑](export-parent-r2-results.json)均退出 0。关联文件目标/导出 Core 测试 47 PASS / 6 Windows 条件 SKIP，类型检查与源码质量通过。后继候选仍需重跑完整 Mac 九格及本地 17-stage；Windows 原生继续由用户暂缓。


## 最新六 Agent 原生复验发现与根因修复

`473fa2b` / 蓝图 `106bff0` 的 Mac R2 为 3 格 PASS、Claude 格 RED、余下 5 格未运行；浏览器已为 129 PASS / 9 Windows 条件 SKIP。随后独立检查余下五 Agent，Codex 0.162.1、OpenClaw 2026.10.3、OpenCode 1.19.0 通过，Hermes 0.22.0、Cline 3.0.71 失败。原始 [Mac R2](macos-r2-result.json) 和 [独立检查](native-discovery-results.json) 不改写为绿色，也不拼成同一候选九格。

| 问题 | 根因、修复与实际消费者 |
| --- | --- |
| Claude 新版交互输入未发送 | 旧 expect 夹具把 prompt 与 CR 粘贴输入，触发原生 invisible-character 确认；改为官方 interactive positional prompt，并以 `--` 结束 `--tools` 的可变参数。仍使用真实 UserPromptSubmit Hook，未换 headless 接口 |
| Cline 原生 Hook 无法读 connector Keychain | 实际宿主是 npm 包的 `bin/.cline` 编译二进制，原策略只补了 OpenCode。新增 Cline adapter 内的精确宿主解析，遵守官方 wrapper 的 override/cache/platform-package 顺序，并要求可执行 Mach-O；不把 Node wrapper 当宿主。唯一平台 credential owner 只对 bootstrap/binding 加入该宿主，model/search 仍 Core-only；现有 inspect/repairAccess 处理安装变化 |
| Hermes 启用首次超时 | 手工 venv + `--version` / 空插件列表不足以准备 0.22 的独立 PM。Python 栈定位到 PM 下载其官方锁定 uv/Python。隔离安装补齐官方 `pm install` 及 `source_completion.py`，使用官方生成的 launcher/真实 Git stamp，未修改上游源码、伪造版本或加大 Sapilume 超时 |
| Hermes 新增元数据导致错误拒绝 | 实际 `plugins list --json` 新增 `removed:null`，旧解析器要求字段集合完全相等。改为检查必需字段并容纳新增元数据，仍拒绝破损语义，明确撤下的插件不列为 enabled；同一解析 owner 被 probe/installer 消费，macOS 与 Windows 共用 |
| Hermes macOS 回滚残留且丢错误链 | 清理在第一项失败后停止，并把 AggregateError 变为 message。统一使用已有 runAllCleanups owner，逐项保留外来文件、清理本次创建且仍匹配的文件，保留原始与回滚错误；原 Windows adverse 用例扩为跨平台，不增加重试/日志/状态机 |
| Hermes 合成 provider 夹具过时 | 新版 `custom` 不再借用 OpenAI 环境变量，正确拒绝无配置 provider。夹具明确选择 `openai` 并保留 loopback base URL/合成 key；模型流量仍限制在本地 |

删除路径：Claude paste/重复 CR/固定等待；Hermes JSON exact-key equality；Mac 回滚 fail-fast 与错误字符串降级；Cline “只信任 Core/OpenCode” 的不完整 connector host 集合。没有保留旧执行分支、双写或替代原生 surface。架构扫描只识别 `bin/.cline` 这个编译缓存表达式；对 CLINE_HOME/profile 的第二 owner 禁令继续适用于其余所有源代码。

[凭据失败最小复现](cline-native-credential-probe.json)为 OSStatus -25293；[只加入实际宿主的复现](cline-native-credential-trusted-probe.json)成功。当前工作树的 Claude 53 PASS / 11 条件 SKIP、Cline 43 PASS 见[原生定向结果](native-fix-r2-results.json)；Hermes 29 PASS / 31 Windows 条件 SKIP 见[最终 Hermes 结果](native-fix-r5-results.json)。[关联检查](native-fix-r5-validation-results.json)：完整构建、Core 42 PASS / 31 条件 SKIP、类型和质量通过。早期回滚/扫描断言失败、187 字符行质量拒绝、Hermes 元数据拒绝和无 provider 配置失败均保留原日志；没有降低阈值。正式九格仍须在提交后的同一候选执行。

Hermes 安装证据见[完整隔离准备](hermes-complete-install-receipt.json)与[实际插件管理输出](hermes-installer-prepared-commands.json)。Windows 原生八格/实机由用户暂缓（NOT_RUN_USER_DEFERRED）：恢复验证前，其 Hermes 测试安装准备也须覆盖新版官方 PM、完整 launcher 与合成 profile 插件启用，不能把当前 Windows 夹具仅 venv/version/list 的成功视为已满足前提。本轮没有运行或声称修复验证了 Windows 原生安装流程。

当前源码另在 Node Current 26.11.1 与 LTS 24.21.0 / native pnpm 12.13.0 下分别完成完整 frozen/offline 安装、构建、关联 Core 42 PASS / 31 条件 SKIP、全 workspace 类型检查，见[当前 Node 关联结果](native-fix-node-matrix-r2-results.json)。首次省略安装、直接在 pnpm10 树调用 pnpm12 filtered exec，触发 pnpm12 自动仅重建三个项目，导致后续 UI 缺 React 的 typecheck RED；该验证前提错误原样保留，正确全 workspace 安装后闭合，未修改产品绕过。正式工具链在之后完整恢复，下一候选验收不混用 ABI 或包管理器的安装树。


## Mac R3：Hermes 全新 profile 的原生准备顺序

候选 `da71cd61ad7d9c805b27321b8e94e9bd6c7ca6c2` / 蓝图 `8dac49c62d65e540cb7ad8d243249d8a4f49db6b` 的 Mac R3：共享、Core、浏览器、Claude、Codex、OpenClaw 六格 PASS，Hermes 版本前检 RED，OpenCode/Cline 未运行。浏览器129 PASS/9 Windows条件SKIP。[原结果与系统对象清理](macos-r3-result.json)保持失败。

[最小复现](hermes-formal-version-failure.json)确认官方 launcher 在全新 HERMES_HOME 下拒绝 `--version`：尚未建立该 data root 的依赖环境。[同 profile 对比](hermes-fresh-profile-preparation-probe.json)中，官方 `plugins list --enabled --user --json` 在19.4秒内准备该环境，随后版本检查0.33秒返回0.22.0。官方源码 `hermes_cli/venv_sync.py` 明确跳过 metadata flags 的准备，但普通命令会准备 borrowed data root。此前 Hermes定向业务测试确实通过，不过其结果中的 versionExitCode=1 不能作为完整原生准备通过；此次明确纠正这一遗漏。

修复仅在现役 Mac plan 中登记 Hermes preparation argv，由同一版本前检 owner 先执行该命令再核验版本。准备使用既有 installer 的30秒预算，版本仍15秒；任一步失败停止，无重试、替代入口、版本放行或上游源码修改。原先直接版本调用被替换，计划摘要包含准备参数。回归覆盖新 profile 顺序、准备失败/超时停止和错误版本拒绝。

[关联验证](hermes-profile-gate-validation.json)：完整构建、源码质量通过；reference24.19.0、Current26.11.1、LTS24.21.0各9项脚本测试通过。[实际定向重验](native-profile-preparation-results.json)：Hermes29 PASS/31 Windows条件SKIP、OpenCode35 PASS、Cline43 PASS，三者准备与版本均退出0；临时Keychain/launchd/profile已清理。源码复审和diff检查通过；后继候选仍需完整Mac9与本地17-stage，Windows原生继续NOT_RUN_USER_DEFERRED。


## Mac R4 与完整 R3：检查清单的关联同步

同一候选 `66282ccdb8ff5ce6ca4fd7e3ab44e4ef7def0434` / 蓝图 `d31407b28e8c0164d8fdd14b76b363d98215f45a` 的 Mac R4 九格全部 PASS，六个 Agent 使用本轮最新正式样本；[原生结果与清理](macos-r4-result.json)确认临时根、独立 Keychain、plist 与 launchd 服务均已清理。完整 R3 为17项中15 PASS、2 RED、0 BLOCKED，见[精确输入](full-r3-input.json)与[聚合回执](full-r3-receipt.json)。普通测试4,451 PASS/431平台条件SKIP，浏览器129 PASS/9 Windows条件SKIP，[性能16/16](full-r3-performance-receipt.json)通过；全局行为/反例门通过。原失败不改写为PASS。

| 失败 | 根因与修复 |
| --- | --- |
| critical coverage | 四处证据摘要未随已审核的源码/测试更新：导出私有父目录夹具、launcher当前Node夹具（两个owner）及QuickJS可选disconnect调用。逐项确认真实调用与断言仍覆盖发布落盘、生命周期baton和子进程响应/取消/预算；已有精确候选执行回执通过。只更新四个摘要，不变更owner、测试名称、平台分母或阈值，详见[审查记录](critical-coverage-binding-review.json)。内存中对现有证据的审查通过不替代修改后完整门 |
| platform reliability | 静态检查仍要求runner内旧的内联verify调用，未跟随Hermes准备顺序提取到scope owner。检查沿实际runner→probe→verify调用链，保留实际原生可执行文件、隔离环境、预算及准备失败即停；补四项删除调用/继承开发者环境/跳过版本/忽略准备失败的反例。旧文本锚点删除，无产品执行分支改动 |

复审确认本次只改三个现役检查清单/反例文件，没有业务源码、降级fallback或重试。[关联构建与21项契约](binding-validation-results.json)通过；首次质量检查因一处引号格式拒绝，规范化后[质量与完整平台门](binding-r2-validation-results.json)通过：311个静态反例、3个实际行为反例全部被拒绝，目标恢复。下一候选仍需完整17-stage与Mac9同提交重验，不继承本节旧候选的原生PASS。Windows原生继续NOT_RUN_USER_DEFERRED，原暂停中的导出生命周期任务未动。


## 最终兼容性结算（2026-10-15）

精确代码候选 `4deaf0476dac561cdc912752ba1fe7b9dc461a0d` / tree `112b753dcc911cd95d5a398e9210aecc079105d1`，蓝图 `5edc4b92ec2273b90606130ad2f60178fb0df4a5`：完整本地门 **17/17 PASS**、性能 **16/16 PASS**、Mac原生 **9/9 PASS**。完整门一次连续执行退出0，未拼接旧候选结果。普通测试4,451 PASS/431平台条件SKIP/0 FAIL；浏览器129 PASS/9 Windows条件SKIP。关键覆盖证据与最终平台门通过，311个静态平台反例和3个行为反例全部被拒绝。详见[最终摘要](final-verification.json)、[完整门回执](full-r4-receipt.json)、[性能回执](full-r4-performance-receipt.json)、[Mac结果与清理](macos-r5-result.json)。

以下是本轮2026-10-14核验官方发布后固定的最新正式验证样本，不是产品唯一准入值或未来版本保证；生产仍按必要最低版本、原生surface及精确身份准入。

| Agent | 本轮官方样本 | 当前候选Mac原生 |
| --- | --- | --- |
| claude-code | 2.1.299 | PASS |
| codex | 0.162.1 | PASS |
| openclaw | 2026.10.3 | PASS |
| hermes | 0.22.0 | PASS |
| opencode | 1.19.0 | PASS |
| cline | 3.0.71 | PASS |

最终同一代码提交还在Node Current26.11.1与LTS24.21.0/native pnpm12.13.0分别通过完整frozen/offline安装、构建、全workspace类型检查、扩大Core关联链路、Cline/Hermes bridge、构建契约、关键覆盖契约、稳定runtime构建与relocation；每种环境9个步骤均退出0，Core分别729/168与729/168（通过/平台条件跳过）。[范围](final-r2-node-matrix-scope.json)及[结果](final-r2-node-matrix-results.json)绑定当前提交；这不是把正式17-stage改用新版工具链。随后[恢复参考工具链](final-reference-restore-validation-results.json)的安装、构建、稳定runtime与质量均通过，ABI/依赖树恢复到正式基线。

复审结论：范围内确认的问题已在原owner修复；四处证据摘要与旧静态锚点也已闭合，没有遗留替代执行路径、第二状态owner、阈值放宽或无限重试。验证记录后继仅修改文档，完整门/原生结果继续绑定上述代码提交。全轮失败与最终原始日志按原候选归档在蓝图 `04-P6执行证据/P6-07/runtime-compatibility-20261015`，压缩日志的原字节与压缩字节摘要均保留。

Windows x64代码与共享合同已审核和本机回归；原生八格及实机按用户决定 **NOT_RUN_USER_DEFERRED**，Hermes新版官方安装/profile准备需在该环境恢复验证时核对，不能用Mac证明Windows原生可用。macOS x64也未原生实测。独立Mac Keychain、launchd与临时资料已清理；没有读取真实profile、付费模型、push、合并main、cutover或发布。

从依赖及六Agent兼容性看，本候选已有进入个人Mac受控小规模试用的证据；**接入日常主环境前，仍须恢复并完成用户暂停的“人类可读导出与关闭/在线恢复”生命周期修复及验证**。本轮没有纳入或声称解决该问题，也不替代14个自然日/100个合资格真实任务的证据。
