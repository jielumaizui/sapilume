# Sapilume

Sapilume 是个人认知系统：在用户授权下，把对话和文件保存为可追溯的来源，形成可修订的认知，并为后续任务提供上下文与判断支持。

## 可以做什么

- **来源库 Sources**：组织、阅读和管理来源，追溯原文与证据。
- **认知工坊 Workshop**：审阅认知提案、维护判断标准、分析问题与复盘。
- **认知蜂巢 Hive**：浏览认知关系，并回到对应来源。
- **Agent 接入**：包含 Codex、Claude Code、OpenClaw、Hermes、OpenCode、Cline 的独立原生适配器；各 Agent 的能力和验证范围分别记录。
- **用户控制**：管理数据用途、远程模型配置、备份恢复，以及有界的能力学习与复用。

## 项目状态

目前处于开发与验证阶段。P6 本地实现已完成，外部模型收益、持续真实使用、平台与发布证据分别结算；不能把本地测试通过理解为已经正式发布。

核心链路优化已按固定三轮整体收益完成本地采用；候选、完整结果和保留限制见[性能优化收尾](docs/audits/20261026-core-chain-closeout/README.md)。

> 当前执行投影：`P6_LOCAL_IMPLEMENTED / P6_EXTERNAL_EVIDENCE_IN_PROGRESS / SAPILUME_GLOBAL_V1_0001_TO_0072 / CONNECTOR_V17`

<!-- SAPILUME_CURRENT_STANDING_BEGIN -->
{"schemaVersion":"sapilume.current-standing.v9","currentSlice":"P6_LOCAL_IMPLEMENTED","nextSlice":"P6_EXTERNAL_EVIDENCE_IN_PROGRESS","migrationRange":"0001-0072","connectorContract":"CONNECTOR_V17","localSliceStatus":{"00":"IMPLEMENTED","01":"IMPLEMENTED","02A":"IMPLEMENTED","02B":"IMPLEMENTED","03":"IMPLEMENTED","04":"IMPLEMENTED","05":"IMPLEMENTED","06":"IMPLEMENTED","07":"IMPLEMENTED"}}
<!-- SAPILUME_CURRENT_STANDING_END -->

此块是蓝图 `manifest.json` 的受检投影，不是第二状态来源。精确候选和验证边界见 [P6 执行记录](docs/p6-execution-record.md)与[依赖整改记录](docs/dependency-security-remediation-20261013.md)；历史阶段见[文档导航](docs/README.md)。

## 开始使用

已有本机安装时，从源码仓库打开 Control Center：

```sh
node apps/core/dist/main.js open
```

首次从源码使用，请先完成[开发环境准备](docs/development.md)，再按[使用指南](docs/usage.md)安装和配置。仓库没有发布版的一键安装承诺；安装会建立本机服务与安全凭据。

原生平台实现包括 macOS 与 Windows x64；具体系统、CPU、Agent 版本及候选验证范围以对应回执为准。Windows ARM64 不支持，Linux 没有可用的生产平台适配器。

## 开发与协作

普通运行接受正式 Node 24.15+（24.x）或 Node 26+；正式复现基线为 Node 24.19.0 / pnpm 10.30.3。最新版兼容性与平台验证边界见[审查记录](docs/audits/20261014-runtime-dependencies/README.md)。构建、测试和冷克隆步骤集中在[开发指南](docs/development.md)，修改及提交要求见 [CONTRIBUTING.md](CONTRIBUTING.md)。AI 编码助手先读 [AGENTS.md](AGENTS.md)。

| 目录 | 用途 |
| --- | --- |
| `apps/core` | 唯一有状态 Core、领域模块、平台适配器与本机 HTTP 服务 |
| `apps/control-center` | React / Vite 管理界面 |
| `apps/*-connector` | 七个 Agent 的独立原生连接器（WorkBuddy 平台验收仍待补齐） |
| `packages/contracts`、`packages/agent-connector-bridge` | 跨进程契约与共享无业务状态桥接 |
| `db/global-migrations` | 当前全局数据库的前向迁移 |
| `scripts`、`tests` | 构建、门禁、浏览器及平台验证 |
| `docs` | 使用与开发指南、文档导航、历史执行证据 |

## 冷克隆本地门禁

根测试提示前置条件缺失时，按[开发指南的冷克隆本地门禁](docs/development.md#冷克隆本地门禁)准备锁定工具链、headers、CLI 与浏览器。首次构建从该指南前面的环境准备开始。

## 文档与帮助

- [文档导航](docs/README.md)：设计真值、实施计划和验收记录的位置。
- [架构与代码导航](docs/architecture.md)：模块边界与蓝图阅读入口。
- [使用与故障诊断](docs/usage.md)、[问题反馈](SUPPORT.md)。
- [安全问题报告](SECURITY.md)。

## 许可

本仓库尚未声明项目许可证。`package.json` 的 `private: true` 用于防止意外发布 npm 包，不是许可证。许可证由项目所有者决定，本文不授予额外使用权限。
