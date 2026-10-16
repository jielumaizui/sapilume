# d597fa90 完整本地门与 Mac 原生验证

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
