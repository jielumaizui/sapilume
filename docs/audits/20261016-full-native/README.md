# d597fa90 完整本地门与 Mac 原生验证

当前结论：修复候选 **bb85b2cf / 蓝图 bc0eea1** 已在同一次完整执行中通过 **17/17 本地门禁**，0 RED / 0 BLOCKED；性能 16/16、覆盖率和全部全局/P6/平台检查通过。受测 SHA/tree 在全程保持不变且两仓干净，未复用其他候选分项。F4 仅修复两处已审核测试摘要登记，0 生产代码改动。完整分母与原始回执见文末。

前轮结论：修复后精确候选 **90c0b474 / 蓝图 eadd4c1** 的完整受影响全局门、平台可靠性、standing 及 **Mac ARM64 原生九格 9/9 全部通过**。六个 Agent 均实际验证了精确 Context 输入、对应用户可见输出，以及撤权后新会话不再携带 Context。三项根因均在测试/门禁配置内修复，生产代码未改。原始失败保持原候选，未合并为新的 17/17 全量聚合。

## 范围与候选

用户要求基于 `d597fa9032c11799e9ad55e04f4bdd1ae0a9cc1f` 执行完整本地门、Mac 原生九格，重点检查六 Agent 的真实模型输入、用户可见输出、撤权后新会话；发现根因后修复、复审、关联测试及受影响门禁、本地提交。Windows x64 原生继续暂缓，不 push。

原受测产品 tree `3627ed8aa975d15eeb86cd2e57ca3ca2e2f023c1`，蓝图输入 `9aca5f15c9f5742b165895f74ebf9c37033e7cab`；macOS 15.7.4 / ARM64，正式参考 Node 24.19.0 / pnpm 10.30.3，验证 archive 与 headers 均经既有 runner 校验。使用隔离资料、官方原生客户端和 loopback 合成模型，无真实 profile 或付费模型调用。

## 原始结果：保持 RED

- [完整本地结果](local-r1-result.json)：17 项中 16 PASS / 1 RED / 0 BLOCKED；普通 workspace 测试 4504 PASS / 432 条件 SKIP；普通浏览器 129 PASS / 9 Windows 条件 SKIP；性能 [16/16 PASS](local-r1-performance-receipt.json)。覆盖率及关键 30 owner 达标。
- 全局变异：328 正常基线通过；579 项变异中 575 KILLED / 3 COVERAGE_REJECTED / 1 INCONCLUSIVE。后接的七个 P6 子门及末尾静态检查因 `&&` 未执行；独立的平台可靠性第 16 阶段通过。不能将本轮完整门记作 PASS。
- [Mac R1](macos-r1-result.json)：5 PASS / 1 RED / 3 NOT_RUN。共享前检、Core、安全与界面、Claude Code、Codex 通过；OpenClaw 失败后停止。界面为 129 PASS / 9 Windows 条件 SKIP。
- 原批准计划内的 Hermes、OpenCode、Cline 命令另做[诊断子集](macos-d597-remaining-result.json)，3/3 PASS。三个单项不与 R1 合成九格 PASS。子集复用官方 runner 的仓库/授权/原生安装校验和隔离环境，仅在临时诊断脚本选择这三条已批准命令，未修改仓库 runner。
- 两次 Keychain/launchd 测试后，批准的临时根、Keychain、plist 均不存在，launchctl print 返回 113。

六个样本是 Claude Code 2.1.299、Codex 0.162.1、OpenClaw 2026.10.3、Hermes 0.22.0、OpenCode 1.19.0、Cline 3.0.71；不把固定验证样本描述为未来版本上限。

## F1：模型身份变异漏登记同一约束的新断言

位置：`scripts/check-p2-adverse-mutations.mjs` 的 `model response identity`；关联 `apps/core/src/adapters/remote-model/llm-json-client.test.ts` 的空元数据身份回归。

d597 增加了 `{model:"wrong-model"}` 的空 fingerprint 回归，但原清单只登记三个协议的旧身份断言。正常完整文件 31 例通过；移除模型身份校验后，四个相关断言都正确失败。严格分类器把新增的第四个断言视作未登记的无关失败，判为 INCONCLUSIVE。

影响是门禁登记不完整，没有证据表明正常产品允许模型身份漂移。[原始基线与变异](model-identity-mutation-original.json) 和[同一分类器的回放](model-identity-classification-replay.json) 保留。回放只补精确名称即 KILLED，另加真正无关失败仍 INCONCLUSIVE，排除了参数身份或正常基线异常。

修复只在原清单追加锚定的 wrong-model 参数用例名称，不纳入其他答案验证参数，不改生产校验、分类器、断言或分母。验收：完整文件 31 例通过；实际身份变异由四个目标断言杀死；非目标失败仍拒绝；完整受影响全局门通过。

## F2：OpenClaw 原生夹具的合成模型窗口不足

位置：`apps/core/src/platform/macos-native-openclaw.integration.test.ts` 和对应 `windows-native-openclaw.integration.test.ts` 的 `sapilume_local/synthetic` 模型定义。

Mac R1 原生 OpenClaw 报 `estimated input 16344 ... 8192-token context`，在发模型请求前返回 context_overflow。原生系统/工具提示已超过测试声明的 8K 窗口；这不是 Sapilume 的 Context 预算或产品模型配置。

[受控对照](openclaw-window-comparison.json) 用同一官方 gateway/agent 入口、同样原生默认提示、全新隔离 profile、不安装 Sapilume 插件：8192 窗口退出 1、0 模型请求、无可见响应；只改窗口为 32768 后退出 0、发送 53271 字节合成请求、可见新响应。输出上限两边均为 1024。对照排除了 Sapilume 重复注入和模型响应协议为该失败原因。

修复两平台原生夹具的合成模型声明为 32768，保留完整原生提示、1024 输出上限、现有超时、1MiB/32 请求 fixture 上限、完整 Context 输入/对应新回复/撤权断言。没有缩短提示、替代原生入口、修改产品窗口或放宽性能阈值。验收：类型及相关 fixture 检查通过；修复候选的实际 OpenClaw 输入/可见输出/撤权通过；同一修复候选完整 Mac 九格通过。Windows 修改只做代码与类型检查，原生验证仍暂缓。

## 修改与删除边界

只有一条现役变异描述及两份原生测试配置变化。原错误登记和两个 8192 声明原位替换，无新生产 owner、wrapper、fallback、协议、schema、循环或废弃生产路径。生产文件、用户功能、性能门槛和远程费用行为未改。

## 修复验证状态

根因及三文件差异复审通过；构建、全部类型、源码质量、分类器 11 项、模型客户端与 fixture 42 项通过。现役实际身份变异完整文件正常基线 31 项通过，四个精确目标断言杀死变异，原文件恢复；[关联验证与日志摘要](focused-verification.json) 保留。

首次独立分类器命令遗漏 `npm_execpath`，子门在测试前正确拒绝；补既有已验证 pnpm 入口后 11/11 通过。临时定向 selector 曾引用旧 TypeScript 文件布局，在执行变异前失败；改为读取现役唯一描述后实际变异通过。两次调用错误均保留，未为此修改仓库代码或放宽 checker。

完整受影响全局门与修复候选 Mac 九格仍待执行。原始 RED 回执不可修改，不把不同候选或诊断子集拼成全量 PASS。后续结果追加于此。

14 日/100 合资格任务、真实模型收益、长期使用、Windows、macOS x64、cutover/release 不由这些隔离测试证明。主 checkout 的原暂停差异保持原 hash；没有 push 或合并 main。

## 修复候选 0833685d：完整受影响门通过，Mac 第二格 RED

产品 `0833685da7acac4aeadec6748b277624f19638e3` / tree `0dbe10fc6673755782e0249b58ca0208d2cea51e`、蓝图 `fcb67447f94cf66c84c1e767dba6219110bf9435` 的[受影响门结果](repair-gates-result.json)和[分母摘要](repair-gates-summary.json)为 PASS：构建、stable runtime、149 个 adverse behavior 文件、328 正常基线及 579 变异（576 KILLED / 3 COVERAGE_REJECTED）、七个 P6 子门（14 基线 / 17 变异）、最终静态检查、平台可靠性、standing 全部通过。所有变异目标恢复。这个结果不是新一轮 17 阶段全量聚合，不与父候选拼成 17/17。

同一产品/蓝图的[已授权 Mac 计划](macos-repair-plan.json)完整执行遇到新失败，[结果保持 RED](macos-repair-result.json)：共享前检通过；Core 格 123 PASS / 1 FAIL / 7 条件 SKIP；后续七格未运行。失败为以下 F3，未到达 OpenClaw 修复验收。专用临时根、Keychain、plist 均不存在，launchctl print 返回 113。

## F3：guest 内存测试同时触发两层独立保护

位置：`apps/core/src/adapters/capability-runtime/quickjs-runtime.test.ts:94` 的函数内与顶层大数组分配；关联生产 owner 是 `quickjs-guest.ts` 的 64 MiB 堆限制、`quickjs-runtime.ts` 的 256 MiB RSS 观测及 `bounded-child-process.ts` 的越线终止。

原输入 `new Array(20000000).fill("x")` 期待唯一结果 OUT_OF_MEMORY；本轮正式 Mac 第二格的顶层用例却返回 RESOURCE_LIMIT。影响是原生门偶发误报；代码与设计要求父侧 RSS 超限正常终止并报告 RESOURCE_LIMIT，不能为了测试把它改写成 guest OOM。

[对照证据](quickjs-memory-evidence.json)：保持生产限额和 100ms 采样的原输入在隔离复查中共 140 次均返回 OOM，说明不能用一次绿色重跑否定原失败。只将临时诊断观测频率改为 5ms，第一例便捕获 270123008 字节 RSS（超过 268435456 阈值），父侧 3.124ms 内确认终止并返回 RESOURCE_LIMIT；所有 child 已清理。由此确认原输入会短暂跨越两个限制，具体首先报告哪一层受采样时序影响。5ms 仅存在于 `/tmp` 诊断，不进入产品。

修复在同一现役测试表内把两处输入改成一次申请固定 64 MiB 的 ArrayBuffer。guest 已有堆占用使该申请直接触发其 64 MiB 限制，无需先累积接近 RSS 上限的大数组；输出仍严格要求 OUT_OF_MEMORY。40 次隔离对照均得到该错误。没有接受两个错误码、增加重试、改资源上限/采样频率/超时，未改变任何生产代码，两个旧大数组路径归零。

复审检查两处输入与顶层/函数内消费者均覆盖，独立 RSS 超限/500ms 终止测试保留。构建、类型、源码质量及[原失败格全部关联用例](quickjs-fix-results.json)通过：124 PASS / 7 条件 SKIP；实际删除 guest 堆限制的临时变异被两条新输入断言杀死并恢复目标；现役 P6 runtime 三项变异均通过。后继精确候选的受影响完整门及 Mac 九格仍待执行，Windows 原生仍暂缓。

## 90c0b474 精确候选验证与结论

产品 `90c0b47475ac7b93fea95b2408475371e15c94fb` / tree `352e07bca6aed6ba70a6d23881b5c0157d6d8a42`，蓝图输入 `eadd4c113cf189a5454f749e104eb7c6ef100254`，macOS 15.7.4 (24G517) ARM64，Node 24.19.0 / pnpm 10.30.3。以下两组均在这对干净精确提交上连续完成；后续提交只归档本节和原始证据，不声称在归档提交上重跑。

- [完整受影响门](memory-repair-gates-result.json)与[分母/日志摘要](memory-repair-gates-summary.json)：构建、stable runtime、完整全局、平台可靠性、standing 全部 PASS。全局包含 149 个 adverse behavior 文件、328 正常基线、579 变异（576 KILLED / 3 COVERAGE_REJECTED / 0 INCONCLUSIVE / 0 SURVIVED）、全部七个 P6 子门（再含 14 基线 / 17 KILLED）和最终静态检查。全部变异目标恢复，standing 49 PASS / 1 Windows 条件 SKIP。
- [Mac 九格结果](macos-memory-result.json)与[精确执行计划](macos-memory-plan.json)：9 PASS / 0 FAIL / 0 NOT_RUN。共享前检、Core 生命周期/安全、界面及六 Agent 均通过。界面 129 PASS / 9 Windows 条件 SKIP / 0 FAIL，包含 30000 / 300000 条分页；[浏览器原始回执](macos-memory-browser-results.json.gz)确认候选不变、无未处理错误。Core 格 124 PASS / 7 平台条件 SKIP。

| 官方原生样本 | 实际主模型输入含精确 Context | 对应该请求的新回复在客户端可见 | 撤权后新会话请求无 Context 且显示新基线回复 |
| --- | --- | --- | --- |
| Claude Code 2.1.299 | PASS | PASS | PASS |
| Codex 0.162.1 | PASS | PASS | PASS |
| OpenClaw 2026.10.3 | PASS | PASS | PASS |
| Hermes 0.22.0 | PASS | PASS | PASS |
| OpenCode 1.19.0 | PASS | PASS | PASS |
| Cline 3.0.71 | PASS | PASS | PASS |

上述输入从实际官方客户端发出的模型会话字段读取，排除工具说明/metadata；输出使用每次请求独立的新 marker 与客户端可见输出对应。撤权检查独立新会话和该次全部请求，防止旧会话缓存造成假阳性。模型为 loopback 合成 fixture，因此证明传输、渲染及权限链路，不证明真实模型推理收益。样本版本是验证记录，不是未来兼容上限。

最终复审确认：从 d597 到本次修复仅改一条变异描述、Mac/Windows 两份合成模型窗口、一个共享内存测试表，0 生产文件改动；没有 wrapper、fallback、重试、宽松错误集合、资源阈值变化或废弃生产路径。四份现役测试/门禁文件的旧错误输入原位删除。Windows 共享测试代码已构建/类型检查，原生仍按用户要求暂缓。

临时根、独立 Keychain、plist 全部不存在，launchctl print 返回 113；两仓测试时干净、同一候选，主 checkout 的暂停差异 hash 保持原值。没有 push、main 合并或切入真实 profile。原 d597 完整 17 阶段仍是 16 PASS / 1 RED；本次是问题修复后的完整受影响门及原生九格通过，不把各轮结果拼成一次全量 PASS。

工程证据支持进入受控的个人 Mac ARM64 真实试用：先少量可恢复资料，逐步开放自动学习和远程用途。14 个自然日/100 个合资格任务、真实模型收益、长期无人值守、Windows x64、macOS x64 与正式发布仍需各自证据。本轮未执行真实环境接入。


## F4：完整 17 阶段续跑发现的覆盖证据登记遗漏

**问题与影响。** 用户要求最终候选独立跑完整 17 阶段。产品 `f3917d85d11f5540a4e9b0f2e1d79a1534d1cc1d` / tree `2a5acbc10a07aa483d5890698b0d5052eeace396`、蓝图 `068ed60d4a933eed1c6097a145cf14fac0039595` 的普通测试4504 PASS/432条件SKIP、浏览器129 PASS/9 Windows条件SKIP均通过。覆盖率测试执行本身通过，但关键覆盖门报4项错误，不能把这次运行报成17/17。确认根因后以SIGINT结束剩余聚合；已核对11个所属进程均退出。[原始结果](full17-r1-result.json)保留7 PASS/1 RED/1 INTERRUPTED/8 NOT_RUN，完整原日志在[压缩归档](full17-r1.log.gz)，没有伪造聚合器最终回执。

**代码位置与根因。** `scripts/critical-coverage-owners.v1.json` 的 `quickjs-guest.ts` 和 `quickjs-child-entry.ts` 两个既有owner仍登记旧 `quickjs-runtime.test.ts` 摘要 `b0f3b763…`；90c0b474修改两处OOM输入后，实际摘要为 `0ab2ed54…`。`scripts/check-critical-coverage.mjs:157` 检查审核摘要、`:174` 检查对应执行模块，因此同一遗漏产生两个owner各两项报错。它正确拒绝陈旧证据，检查器没有缺陷；前轮将修复影响范围漏算了关键覆盖登记，不能归因网络或产品运行故障。

**证据与排除。** [冻结的精确执行证据](full17-coverage-root-cause.json)显示：两个生产source摘要均未变；测试模块摘要与当前文件相同；32项实际测试全部passed且无跳过；candidate为f3917d85且未变。直接运行原检查器可确定复现[相同4项错误](full17-coverage-repro-before.log.gz)。只在内存中替换这两处登记摘要、不写仓库文件，原检查器得到[30个替代owner通过、0失败](full17-coverage-diagnostic-in-memory.log.gz)。此诊断对照不是新的正式覆盖率结果。

**修复及复审。** 复审真实QuickJS调用、隔离/确定性/超时/取消断言及F3两处输入变化后，原位更新两个 `testSourceSha256` 字段；owner、生产摘要、必需测试名称、分母、覆盖阈值和检查逻辑全部不变。旧摘要在该清单归零，不新增自动重签、wrapper、fallback或第二owner。开发指南补充修改已登记测试时同步复审并纳入coverage的既有工作要求。

**验证与标准。** 构建、源码质量通过；[关联检查](full17-coverage-fix-focused.json)中原覆盖检查器回归12/12（含拒绝源码/断言变更、跳过、陈旧、错平台证据）和QuickJS32/32通过。已有回归准确拒绝本次错误，不再增加镜像测试。正式验收要求后继干净精确候选从阶段00至16一次执行，聚合17 PASS/0 RED/0 BLOCKED，覆盖门使用同候选真实E2E和coverage回执；不借用本轮或其他候选分项。Windows原生继续暂缓，不push。


## bb85b2cf：最终完整 17 阶段一次通过

产品 `bb85b2cfd34baed735fe0347eeb2c6583ce84053` / tree `6c1e5dd17b88d502de88ee3a7057aa85eff06e50`，蓝图输入 `bc0eea1bd407a08ca73c05793d39e01384fd3149` / tree `a1d4384550d1e92675486edbfb0e68880ec6bee8`。2026-10-16 17:04:14—19:52:13 UTC，在 macOS ARM64、Node 24.19.0 / pnpm 10.30.3 下通过既有 `run-locked-pnpm.mjs` 执行完整 `check:p2-06-local`；两仓在开始和结束均为同一干净候选。

[完整结果](full17-r2-result.json)、[聚合器原始回执](full17-r2-receipt.json)和[核对后的分母摘要](full17-r2-summary.json)：**17 PASS / 0 RED / 0 BLOCKED**，所有阶段退出 0、无阶段超时。阶段 00—16 包括工具链、离线冻结安装、源码质量、构建、类型、普通测试、浏览器、覆盖率、性能、便携导出、生命周期、恢复、包升级、诊断、standing、完整全局及平台可靠性。

- 普通测试：4504 PASS / 432 条件 SKIP / 0 FAIL。Core 3551 PASS / 381 条件 SKIP；跳过项保留，不计为执行通过。
- 浏览器：129 PASS / 9 Windows 条件 SKIP / 0 FAIL，包含 30000 / 300000 条分页；[精确执行回执](full17-r2-browser-results.json.gz)绑定当前受测候选，无未处理错误或 hook failure。
- 覆盖率：所有既有阈值通过，30 个执行型替代 owner 通过；两个 Windows 专用 SQLite owner 明确 NOT_APPLICABLE。[各 workspace 覆盖统计](full17-r2-coverage-totals.json)及 [QuickJS 32/32 实际执行](full17-r2-quickjs-execution.json)保留。Core 行 85.65%、语句 82.13%、函数 79.92%、分支 74.33%。正式检查直接读取本轮执行证据，未使用诊断覆盖或放宽规则，F4 已闭环。
- 性能：[16/16 完整叶门回执](full17-r2-performance-receipt.json)，无未执行项。该共享 runner 的 schema 名含 WINDOWS，但本次实际平台为 darwin ARM64，不能算作 Windows 原生证据。
- 完整全局：149 个 adverse behavior 文件、328 正常基线、579 变异（576 KILLED / 3 COVERAGE_REJECTED / 0 INCONCLUSIVE / 0 SURVIVED）；七个 P6 子门另含 14 正常基线 / 17 KILLED；最终静态检查通过。
- 平台可靠性：静态检查、311 项静态变异、3 项行为基线 / 3 KILLED 全通过。standing 为 49 PASS / 1 Windows 条件 SKIP。所有行为变异目标的原始/恢复摘要相等。

[完整原日志](full17-r2.log.gz)解压后 21194715 字节，SHA-256 `0e0955e1b13056661315f5ae0fc0d76921811d4bb7dcebe979d76d96ef9a37bb`。与 R1 及旧候选证据分别存档，未覆盖失败、拼接结果或修改分母。最终复审再次确认只更新原 owner 内两个已审核测试摘要；生产摘要、断言、阈值和检查器均未改变，无新增 wrapper、fallback、循环或废弃路径。主 checkout 暂停差异保持 7793 字节及 SHA-256 `f0835bbb26d3ff574a78471352df6d17294398c2ddb051b9c0563cd56e9e2a88`。

本次后续提交只归档这些证据和执行记录，不声称在归档提交上重新跑过全量。Mac 原生九格仍严格绑定此前 `90c0b474 / eadd4c1` 的 9/9；本轮两处覆盖登记变化未重跑原生九格，也不将旧 Mac 回执改签为 bb85b2cf。Windows 原生继续按用户要求暂缓，无 push、main 合并、真实 profile 接入或 release。


## F5：bb85 原生验收暴露的准备进程生命周期问题

**原候选结果。** 产品 `bb85b2cfd34baed735fe0347eeb2c6583ce84053` / 蓝图 `bc0eea1bd407a08ca73c05793d39e01384fd3149` 的[完整九格计划](macos-bb85-plan.json)于 2026-10-17 03:41:52—04:02:57 UTC 执行，[原始结果](macos-bb85-result.json)保持 RED：前六格（前检、Core、界面、Claude、Codex、OpenClaw）通过；Hermes 在准备阶段失败，未运行其原生 suite，OpenCode/Cline 未启动。旧 runner 没有输出准备失败的 cell 标记，因此机械摘要是 6 PASS / 0 FAIL / 3 NOT_RUN，不代表没有错误。Core 124 PASS / 7 条件 SKIP；界面 129 PASS / 9 Windows SKIP，[浏览器回执](macos-bb85-browser-results.json.gz)无未处理错误。完整[原日志](macos-bb85.log.gz)为 101387 字节，SHA-256 `70b63fa87655cb85e53def4e6982e32420838bfef96b5db11e0aaccc60f0fdc2`。

**根因、位置与影响。** `scripts/macos-real-scope.mjs` 原先用 30 秒等待 Hermes 全新 profile 的官方依赖准备；`scripts/run-macos-real-tests.mjs` 用同步子进程执行，只收回直接进程；其 finally 随即删除目录。后代还在写入时，删除报 ENOTEMPTY，覆盖了准备失败。影响是 Mac 验证提前终止、丢失原错误并残留隔离测试文件；不涉及 Sapilume SQLite、产品导出 owner 或真实 profile。没有证据支持把该错误归因于用户断网或关闭 Codex。

**证据。** [冻结的残留清单](macos-bb85-failure-residue.json)含 Hermes PM 依赖同步回执，最终报告 BrokenPipeError，与父进程超时关闭管道后仍在写入一致。[最小实进程复现](macos-probe-owner-repro.json)保留正式 30 秒参数，仅在诊断执行器用 600ms 触发同一超时路径：返回 ETIMEDOUT 后后代仍活着且发生迟到写入。两条[修复前回归](macos-process-regression-red.log.gz)分别证明后代未收回、清理错误覆盖原错误；临时构造 helper 的一次语法错误不作根因证据。官方原生冷准备第一次[对照成功](macos-hermes-preparation-before.json)耗时 21.5 秒；修复后使用新 profile 的[官方对照](macos-hermes-preparation-fixed.json)耗时 49.1 秒、版本查询 0.6 秒，说明一次快速绿色重跑不能否定原 30 秒预算问题。

**修复方案与实际修改。** 在同一 Mac runner 的准备/版本执行路径引入窄进程 owner `scripts/macos-real-process.mjs`：通过独立 POSIX 进程组执行；成功、失败、超时或中断后均收回所属后代，先 TERM、至多 2 秒后 KILL、再至多 2 秒确认退出，随后才返回并允许 profile 清理。输出上限仍为 1 MiB。准备使用独立 120 秒安装预算，版本查询仍为 15 秒；准备失败仍拒绝运行 Agent suite。异步 probe 的所有现役调用者原子更新；错误保留退出状态、错误码和限长 stderr，执行及清理双失败以 AggregateError 同时记录。runner 的信号处理等待执行收束，不再立刻删除目录；准备异常明确输出该格 FAIL。

**复审与删除边界。** 只变更 Mac 验证 runner、既有 scope 回归、两个静态门/变异消费者及指南。旧同步 native probe、30 秒冷安装预算、吞掉准备诊断和信号中立即删除目录的路径原位删除。无生产模块/Agent adapter/协议修改，无功能断言或性能阈值放宽，无重试、fallback、无限循环；进程等待有明确上界。六个 Agent 的主模型输入、对应新 marker 的用户可见输出以及撤权后新会话全部请求检查保持不变，见[断言复审](macos-six-agent-assertion-review.json)。

**验证标准与状态。** 实进程超时及主动中断必须在 profile 删除前确认 TERM-resistant 后代已退出；失败诊断与清理错误必须保留；精确版本、隔离环境、准备失败拒绝合同继续通过。随后执行构建、源码质量、完整 build-contract、受影响平台可靠性门及 standing；固定后继干净候选重新从第一格连续完成九格 9 PASS / 0 FAIL / 0 NOT_RUN，结束时临时目录/Keychain/plist/launchd 全部清理。此处记录候选提交前事实，后续正式结果追加，不与 bb85 的六格或旧 90c0 的九格拼接。Windows 继续暂缓；本轮不 push、不接入真实 profile。

候选提交前[复审](macos-process-fix-review.json)及[关联验证](macos-process-fix-focused.json)通过：构建、源码质量、build-contract 51/51；平台回归 80 PASS / 17 Windows 条件 SKIP，静态变异 311 KILLED，行为基线 3 PASS / 3 KILLED。所有临时变异恢复。此关联结果绑定修复工作树文件摘要，不冒充旧 HEAD 的干净提交结果；正式 Mac 九格另在新候选执行。


## 69810e06 / 81f7d22：新候选完整 Mac 九格通过

受测产品 `69810e06e3129c93a5f586e2367f34a459059440` / tree `c0ce9450af1bcc539b230467591d1483c1bb50a8`，蓝图 `81f7d22dc53b0aa6d51d7368351589d32a3dae17` / tree `91184a077097ce90171963206564138c1c2d889c`；macOS 15.7.4 (24G517) ARM64，Node 24.19.0 / pnpm 10.30.3。2026-10-17 04:16:09—04:38:31 UTC 按[精确计划](macos-process-fixed-plan.json)从第一格连续执行，**9 PASS / 0 FAIL / 0 NOT_RUN**，见[原始结果](macos-process-fixed-result.json)和[逐格及六 Agent 核对](macos-process-fixed-summary.json)。开始/结束两仓干净且候选未变，未借用旧候选的六格或九格。

共享前检 6/6；Core 124 PASS / 7 条件 SKIP；界面 129 PASS / 9 Windows 条件 SKIP，30000/300000 条分页分别 7.7/10.7 秒通过。[浏览器回执](macos-process-fixed-browser-results.json.gz)绑定相同候选、无未处理错误/钩子失败。Agent 格的条件 SKIP 保留，以下六个原生交接用例均实际执行通过：

| 官方原生样本 | 精确 Context 进入实际主模型请求 | 对应该请求的新回复在客户端可见 | 撤权后全部新会话请求无 Context、显示新基线回复 |
| --- | --- | --- | --- |
| Claude Code 2.1.299 | PASS | PASS | PASS |
| Codex 0.162.1 | PASS | PASS | PASS |
| OpenClaw 2026.10.3 | PASS | PASS | PASS |
| Hermes 0.22.0 | PASS | PASS | PASS |
| OpenCode 1.19.0 | PASS | PASS | PASS |
| Cline 3.0.71 | PASS | PASS | PASS |

Hermes 官方准备及后续原生插件运行均成功；F5 已由实进程回归、官方冷准备对照、完整平台门和新候选正式九格共同验证。模型仍为 loopback 合成 fixture；证据证明原生传输、可见渲染与撤权，不把合成回复当作真实推理收益，也不把样本版本作为未来兼容上限。

[最终复审](macos-process-fixed-final-review.json)确认本轮修复源文件摘要未变、0 生产文件变化、六原生功能断言未改、无新增发现；独立临时目录/Keychain/plist 均不存在、launchctl print 返回 113。旧失败目录及两次诊断 profile 也已清理；主 checkout 暂停差异仍为原 7793 字节/hash。完整[原日志](macos-process-fixed.log.gz)解压 114756 字节，SHA-256 `9fb3cec05a6ea489b98cc9db1936f590f40878f52d86665929613818fc1d132b`。

本轮代码修复已在 `69810e06` 本地提交；后续只归档上述结果和执行记录，不声称在归档提交重跑。完整 17 阶段 PASS 仍严格属于 `bb85b2cf / bc0eea1`；新候选通过的是本轮完整受影响检查与 Mac 九格，未重新运行完整 17 阶段，也未拼接成同候选全量结论。

**接入判断：可以使用本轮验证候选进入个人 Mac ARM64 受控真实试用。** 先少量可恢复资料、逐步开启自动学习和远程用途，继续积累真实任务反馈。Windows 原生按用户要求暂缓；真实模型收益、14 自然日/100 合资格任务、长期无人值守、macOS x64 和正式发布仍需独立证据。本轮未接入真实 profile、未合并主 checkout、未 push 或 release。
