# 文档导航

## 按目的查找

| 目的 | 文档 |
| --- | --- |
| 了解项目、开始使用 | [根 README](../README.md) |
| 安装、配置、日常操作、排障 | [使用指南](usage.md) |
| 准备环境、构建、测试、平台验证 | [开发指南](development.md) |
| 参与开发、提交与 PR | [贡献指南](../CONTRIBUTING.md) |
| AI 编码规则、授权边界 | [AGENTS.md](../AGENTS.md) |
| 模块位置、现行功能的代码入口、设计与计划 | [架构与设计导航](architecture.md) · [v2.2 设计基线图](assets/sapilume-architecture-v2.2.svg) |
| 一般帮助 / 安全报告 | [SUPPORT.md](../SUPPORT.md) / [SECURITY.md](../SECURITY.md) |
| 蓝图与真实代码对齐问题、修复及验证 | [2026-10-13 设计/代码审查](audits/20261013-design-code/README.md) |
| 2026-10-13 文档盘点与修改依据 | [当日文档审计](documentation-audit-20261013.md) |

测试局部说明：[HTTPS 测试证书](../apps/core/test-fixtures/loopback-https/README.txt)，由相邻夹具维护，不作为生产证书配置指南。

## 执行与验收记录

以下记录属于各自时点与候选；旧合同、旧状态和旧授权不能自动用于当前任务。当前跨仓状态由独立蓝图 `manifest.json` 保存；当前 P6 施工事实查 P6 记录，具体依赖候选另查对应专题记录。

| 记录 | 内容与定位 |
| --- | --- |
| [P6](p6-execution-record.md) | 持续能力学习、自适应与自主运行的施工与验证 |
| [WorkBuddy 原生适配器](workbuddy-macos-adapter.md) | macOS 与 Windows x64 的代码入口、原文保真和各平台的独立验收范围 |
| [P6 依赖与安装维护](p6-execution-record.md#b964-四项依赖修复与锁定安装采用) | B964 起的依赖采用、锁定安装与实际消费者证据 |
| [依赖安全整改](dependency-security-remediation-20261013.md) / [结构化证据](dependency-security-remediation-20261013-evidence.json) | 2026-10-13 依赖整改、上游阻塞及精确候选 Mac 验证 |
| [P5](p5-execution-record.md) | 判断标准、主动复盘、外部证据与 P5-09 各独立验证轨 |
| [P4](p4-execution-record.md) | Evolution 与产品成熟度历史事实 |
| [P3](p3-execution-record.md) | Run、Context 与 Action 准入历史事实 |
| [P2](p2-execution-record.md) | 可信认知、本地可靠性、Agent 与平台历史事实 |
| [P1 全局重构](p1-global-refactor-execution-record.md) | 现役全局空间重构的历史实施记录 |
| [GCS 历史](global-cognition-space-execution-record.md) | 已被后续重构取代的历史过程，不作施工入口 |
| [F1 执行](f1-execution-record.md) | 初期认知闭环施工历史 |
| [F1 本地验收](f1-local-acceptance-2026-08-08.md) | 当时的本地验收范围 |
| [F1 审计整改](f1-audit-remediation-2026-08-08.md) | 当时审计问题和修复 |
| [F0 本地验收](f0-local-acceptance-2026-08-05.md) | 初期安装与连接器验收历史 |
| [F1 gate receipt](f1-gate-receipt.json) / [F1 standing receipt](f1-standing-receipt.json) | 历史机器可读回执，不是当前状态 |

## 文档维护规则

- README 保留产品简介、最短入口和文档导航；AGENTS 保留可执行工程约束。构建命令只在开发指南详细维护，用户操作只在使用指南详细维护。
- 设计、领域定义、路线图和架构裁决继续归蓝图；产品仓只提供索引和代码地图，不另建重复规范。
- 阶段记录追加事实，保留失败、旧候选、环境和授权范围；不批量改写历史记录中的过时事实。
- README / AGENTS 的 standing 文本与 JSON 是现役脚本要求的受检投影，随蓝图当前状态同步；不能删除标记或另行填写状态。修改后运行开发指南中的 standing 检查。
- 文档内使用仓库相对链接；本机蓝图路径只在架构导航解释。对外平台状态或候选结论必须链接实际记录，避免入口堆积测试数字和 SHA。
- 当前无正式 Release，暂不维护伪造版本历史；发布时再增加面向使用者的变更日志。许可证和社区治理需项目所有者明确决定，不能按模板自动承诺。
