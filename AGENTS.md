# Sapilume 仓库工作指引

本文件约束 AI 在产品仓库中的工作。使用、安装和开发命令分别见 [README](README.md)、[使用指南](docs/usage.md)和[开发指南](docs/development.md)；不要在这里累积施工流水账。

## 开始工作

1. 确认本轮任务、授权范围、Git HEAD、工作树改动及相关子目录指引；保留用户和其他任务的修改。
2. 读取 [CONTRIBUTING.md](CONTRIBUTING.md) 与[架构导航](docs/architecture.md)。按改动范围读取蓝图当前架构、领域语言、对应阶段设计/计划和执行记录；纯文档或局部修复不要求通读所有历史阶段。
3. 跨阶段设计或新切片施工遵循蓝图对应计划的阅读顺序、依赖和完整验收分母，不把局部指南当作豁免。
4. 一个名词一个定义，一个权威状态一个 owner。新增前搜索当前代码和蓝图 `CONTEXT.md`；先找全相关问题并归因，再按共同根因修复。

设计真值是独立蓝图仓库，产品代码真值是本仓库；不得跨仓复制完整设计或源码。蓝图位置、缺失时的处理与按任务阅读表见[架构导航](docs/architecture.md)。

## 架构约束

- 保持八个领域 Module、一个有状态 Core、一个 SQLite、Hook/MCP 两个无业务状态 bridge 角色及 Lumen Garden。只有 Core 拥有数据库；受控 Context worker 只读，bridge 不打开 SQLite。
- 跨模块使用窄 port，不复制 Source/Cognition/permission/delete owner。Agent-specific adapter 不成为新领域模块或业务状态来源。
- 每片只建设首个真实 consumer 所需能力，不创建未来空 package、表、页面、sealed enum 或模型接口。
- 被替代的生产路径、第二 owner、兼容分支、临时 wrapper 必须在所属切片同一提交删除；change ledger 列出删除路径、实际消费者和归零证据。不保留双读、双写或 fallback。
- 不恢复已退役的 Project 运行时、default/global/nullable Project、legacy importer、Connector v12/v13 兼容分支、旧 GCS 0040—0045 迁移或 trust/self-verifier。这里的旧迁移指退役 schema，不是当前 `db/global-migrations` 的同号文件。
- Connector 合同切换时全部现役 producer/consumer 原子升级，删除旧 wire；不把历史版本当当前实现。
- 不恢复 F0 已删除的 `app_durable_jobs` 通用 job 第二状态机；CAPTURE/MODEL/MAINTENANCE 只是 owner-local work 调度 lane。
- bootstrap/status/rebind 与 event/Context exchange 分路，不恢复全局 `principal_required` 总闸门。

## 数据与 Agent 边界

- Agent 接入开关、DataUsePermission、RunStop、Delete 是四种动作。撤权阻止后续新行为，已接受在途事件可按合同排空；DeleteGeneration/Tombstone 阻止旧内容复活。
- SupportedAgentCatalog 通过开放 text `AgentTypeId` 和 build-time adapter registry 扩展，不加固定 Agent switch。新增 Agent 必须独立验证 native surface、history fidelity、platform 与 repair。
- 不以 managed/headless/ACP、其他产品、万能 wrapper、私有聊天 DB、猜日志、UI automation、skill 或其他 Agent fallback 代替原生适配。
- 历史内容按 Agent、native session、exact range 查原文；只有确实找不到时才提出压缩候选，并先说明具体范围与保真度、取得用户确认。
- LLM/Embedding/Reranker 只走用户分别配置的远程服务，合成 smoke 后激活；真实内容要求 exact remote DataUse grant。不引入 Transformers.js、本地模型/cache/runtime；officeParser 与 sqlite-vec 是本地非模型组件。
- P5 判断标准、反馈、复盘和外部证据修改前读取对应设计。保留 exact USER 来源、Workshop-only proposal、render 与 handoff 区分、同 Run 的 episode 边界、逐条公开查询确认与 P6 预授权公开证据入口、SE 发送与 CG 独立 gap 结算，以及用户包络、独立留出和干预预算。便携导入仍只形成 proposal。
- Mnemos 只作限次参考，不修改 `/Users/zhuwei/mnemos` 或读取其真实生产数据。

## 授权与证据

- 本轮用户指令决定执行范围。历史计划中的“本轮已授权”不自动授予新任务权限；已明确授权的同一范围也不重复询问。
- 当前用户 profile/真实内容、真实 Tavily 或模型费用、Keychain/launchd 实测、remote CI/物理 Windows、实际 reset、production signing、push、cutover、release 各自要求精确对象授权。
- 实际 test-data reset 前先报告 realpath、文件/字节/hash、恢复副本和 plan digest，再取得单独批准。
- 不创建或下载本地 Windows VM；Windows x64 是唯一正式支持的 Windows 目标，ARM64 不进入工具链、workflow、receipt 或发布阻断分母。包签名测试只用 test keys，不生成 production 私钥。
- 本地门、真实平台、远程模型、真实用户、cutover、release 分别报告。回执绑定候选 SHA/tree、平台和分母，不拼接不同候选为 PASS，不改写历史失败或 P4-09 的历史入口裁决。
- P2-06I 的独立分母仍是 same-commit x64 shared preflight + 六 Agent/Core lifecycle 七个 suite，共 8 cells，并另需至少一个 x64 实机证据；不能用本地门、workflow 存在或 mock 代签。

## 验证与完成

- 命令和环境见[开发指南](docs/development.md)。测试先构建；contracts 的 `dist` 是运行时解析目标，不绕过真实构建 owner。
- 普通测试使用临时数据目录和隔离 profile；Core Agent probe 使用显式 absent test owner，不回落开发者 profile；普通门不写 login Keychain 或当前 launchd domain。
- 修改期间跑关联检查；问题修复且候选稳定后按任务完整分母验收。P6 原施工按 00→01→02A→02B→03→04→05→06→07，完整根门禁在 07；维护任务按实际影响选择验证。
- 缺少工具链或平台前提记 BLOCKED；失败、跳过、未运行分别记录，不缩小分母或放宽阈值制造绿色。
- 完成切片须有验证、旧路径归零证据和可回退的本地提交（在有效提交授权内）；未通过测试的骨架不能标完成。不建设 G1.5、独立 verifier、证明账本或认证系统。
- 文档修改检查链接、命令与实际入口、状态投影；历史回执保持原候选。每四次上下文整理及出现范围漂移时重读相关治理文档。

## 当前状态入口

[P6 执行记录](docs/p6-execution-record.md)记录当前阶段施工事实，[文档导航](docs/README.md)索引历史阶段。跨仓状态以蓝图 `manifest.json` 为准；以下为现役 standing 门要求的受检投影，维护时与 README 同步。

> 当前执行投影：`P6_LOCAL_IMPLEMENTED / P6_EXTERNAL_EVIDENCE_IN_PROGRESS / SAPILUME_GLOBAL_V1_0001_TO_0075 / CONNECTOR_V17`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v9","currentSlice":"P6_LOCAL_IMPLEMENTED","nextSlice":"P6_EXTERNAL_EVIDENCE_IN_PROGRESS","migrationRange":"0001-0075","connectorContract":"CONNECTOR_V17","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02A":"IMPLEMENTED","02B":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED","07":"IMPLEMENTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->
