# 架构与设计导航

这是代码地图和阅读入口，不是系统蓝图的副本。产品代码在本仓库；设计、领域语言、实施计划和跨仓状态的权威版本在独立的 **Sapilume 系统蓝图仓库**。

[v2.2 设计基线图](assets/sapilume-architecture-v2.2.svg)展示八个模块和快慢环之间的关系。图保留设计时的术语。现行 Core 由各模块持有待推进的工作，共享调度器按采集、模型和维护三个通道推进。图中的「快速停止 Adapter」属于设计基线。当前界面可结束 Sapilume 协调，如需停止外部 Agent，请回到该 Agent 的界面。[调度接线](../apps/core/src/composition/core-stack-owner-work.ts) · [任务控制说明](usage.md#控制使用备份和导出)

## 获取蓝图

维护者本机默认路径为 `/Users/zhuwei/Desktop/sapilume系统蓝图`。其他协作者应向维护者获取该独立仓库/已批准版本，并用自己的绝对路径作为 `--blueprint-root`；不要把这个本机路径当作 GitHub 可访问链接，也不要虚构远端地址。

没有蓝图时仍可阅读产品源码和使用指南；涉及设计、领域边界或阶段施工的任务必须先取得对应输入。历史回执不是设计规范，旧聊天或旧 README 不能替代缺失的蓝图。

## 按任务读取

下列路径相对于蓝图根目录；读取时同时确认蓝图 Git HEAD 和有效修订。

| 任务 | 蓝图输入 |
| --- | --- |
| 架构与领域变更 | `00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md`、`00-入口与当前架构/2026-11-27-Sapilume-v2.2现行实现映射-v1.md`、`CONTEXT.md` |
| 当前状态与精确候选 | `manifest.json` 的 `status`，含 `status.current_product_head` 及对应阶段执行字段 |
| P6 学习、自适应、自主运行 | `02-P6详细设计/2026-09-26-Sapilume-P6持续能力学习自适应与自主运行详细设计-v1.md`、`03-P6实施计划/2026-09-26-Sapilume-P6持续能力学习自适应与自主运行实施计划-v1.md` |
| P5 判断标准、复盘、外部证据 | `02-P5详细设计/2026-09-19-Sapilume-P5判断标准主动复盘与外部证据闭环详细设计-v1.md`、`03-P5实施计划/2026-09-20-Sapilume-P5判断标准主动复盘与外部证据闭环实施计划-v1.md` |
| 模型协议 | `02-P5详细设计/2026-09-27-Sapilume-LLM接入协议增补-v1.md` |
| P4 Evolution | `02-P4详细设计/2026-09-16-Sapilume-P4受控Evolution与产品成熟度详细设计-v1.md`、`03-P4实施计划/2026-09-16-Sapilume-P4受控Evolution与产品成熟度实施计划-v1.md` |
| P3 Run / Action | `02-P3详细设计/2026-08-30-Sapilume-P3任务认知闭环与真实Action准入详细设计-v1.md`、`03-P3实施计划/2026-09-14-Sapilume-P3任务认知闭环与真实Action准入实施计划-v1.md` |
| P2 可信认知与本地可靠性 | `02-P2详细设计/2026-08-17-Sapilume-P2可信认知与本地可靠性详细设计-v5.md`、`03-P2实施计划/2026-08-17-Sapilume-P2可信认知与本地可靠性实施计划-v5.md` |
| P1 全局空间 | `02-P1详细设计/2026-08-10-Sapilume-P1全局认知空间局部重构详细设计-v1.md`、`03-P1实施计划/2026-08-10-Sapilume-P1全局认知空间局部重构实施计划-v1.md` |
| Web / Lumen Garden | `01-完整系统设计/2026-08-05-Sapilume-Web统一设计系统与三认知空间详细设计-v1.md`、`01-完整系统设计/2026-08-09-Sapilume-Web-Lumen-Garden一比一复刻修正设计-v1.md` |

新切片或跨阶段改动再按蓝图 README 与对应计划补齐依赖输入。纯说明文字修改不需通读整套历史设计。

## 代码地图

| 位置 | 职责 |
| --- | --- |
| [Core modules](../apps/core/src/modules) | UserControl、DataLifecycle、SourceEvidence、Cognition、Context、AgentRuntime、Action、Evolution 八个领域模块 |
| [Core composition](../apps/core/src/composition) | 组合、安装生命周期和跨模块接线 |
| [Core adapters](../apps/core/src/adapters) / [platform](../apps/core/src/platform) | HTTP、模型、各 Agent 及系统平台适配 |
| [contracts](../packages/contracts/src) | 跨进程版本化契约；当前版本由常量和 standing 校验 |
| [shared bridge](../packages/agent-connector-bridge) | 无业务状态的公共桥接机制；各 `apps/*-connector` 保留原生差异 |
| [Control Center](../apps/control-center/src) | 展示与交互，不拥有第二份领域真值 |
| [global migrations](../db/global-migrations) | 当前 forward-only schema；[legacy history](../db/legacy-project-history) 只作历史证据 |

一个有状态 Core 拥有 SQLite，受控 Context worker 只读；Hook/MCP bridge 不打开数据库。业务状态留在各模块 owner，跨模块通过窄 port 组合。完整规则见 [AGENTS.md](../AGENTS.md)，详细定义只维护在蓝图。

### 从现行功能追到代码

| 流程 | 实现入口 |
| --- | --- |
| 接入与导入对话 | [Agent 接线](../apps/core/src/composition/agent-adapter-stack.ts)注册七个原生适配器，[历史接线](../apps/core/src/composition/source-conversation-history-stack.ts)组装各自的发现和读取入口，保留原生会话、范围与保真度。 |
| 来源、认知与证据 | [来源库](../apps/control-center/src/pages/SourcesPage.tsx)展示 [SourceEvidence](../apps/core/src/modules/source-evidence)管理的原始内容、来源版本和可引用证据。[Cognition](../apps/core/src/modules/cognition)管理判断、修订、判断标准和复盘，由[认知工坊](../apps/control-center/src/pages/CognitionWorkshopPage.tsx)和[认知蜂巢](../apps/control-center/src/pages/CognitionHivePage.tsx)展示。 |
| 任务快环 | [AgentRuntime](../apps/core/src/modules/agent-runtime)维护任务、交付和结果。[Context](../apps/core/src/modules/context)挑选并交付当前任务需要的资料，记录实际交付内容。认知工坊及 Codex 的受控执行入口复用 [Action](../apps/core/src/modules/action)的分析路径。 |
| 进化慢环 | [Evolution](../apps/core/src/modules/evolution)管理候选学习、评估、采用和回退，[改进页面](../apps/control-center/src/pages/ImprovementsPage.tsx)展示过程和结果。复盘补充公开证据时，通过[公开查询策略](../apps/core/src/application/public-evidence-query-policy.ts)检查用户选中的授权、公开证据与当前范围。 |
| 控制与数据操作 | [UserControl](../apps/core/src/modules/user-control)管理用户设置、Agent 接入和自主运行选择。[DataLifecycle](../apps/core/src/modules/data-lifecycle)管理数据用途、备份恢复和删除等边界。用户操作入口见[使用指南](usage.md#控制使用备份和导出)。 |

## 状态、设计与证据的分工

- 蓝图 `manifest.json` 保存跨仓当前状态；README / AGENTS 的 JSON 是现有 standing 门校验的投影，不能各自裁决状态。
- 阶段执行记录保存原候选的实现、测试和剩余边界；[文档导航](README.md)给出对应 owner。
- API / wire 细节从实际 typed contract、HTTP route 和测试定位；不另行维护重复的手工 API 规格。
- 设计决策继续进入蓝图对应裁决/设计，不在产品仓另建重复 ADR 真值。
