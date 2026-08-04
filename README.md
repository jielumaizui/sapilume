# Sapilume 代码仓库

> 当前状态：P1_F0_IN_PROGRESS / F0_01_DONE
> 产品阶段：P1-F0 计划已经用户确认；F0-01（双语 Control Center 底座）已完成，下一切片为 F0-02

本目录是 Sapilume 产品代码的独立本地 Git 仓库。架构、完整系统设计、路线图、P1-F0 Connector 详细设计和实施计划不复制到这里，其权威版本位于：

`/Users/zhuwei/Desktop/sapilume系统蓝图`

当前仓库内容：

- `apps/core`：唯一常驻有状态进程（Fastify loopback、SQLite 私有 Adapter、UserControl 最小 locale/onboarding、浏览器 session/CSRF/Host-Origin、持久端口与首次自动打开一次）；
- `apps/control-center`：React + Vite 静态双语界面（收藏建议首屏、可续接引导、语言切换）；
- `db/migrations`：forward-only raw SQL migration；
- `tests/e2e`：Playwright 浏览器关键路径。

F0-01—F0-10 只使用临时数据目录与隔离 Codex profile；尚未创建 Codex Connector、Cognition、Context、Action、Evolution，不注册启动项，不触碰真实用户数据。

开始任何实现前，完整阅读：

1. `/Users/zhuwei/Desktop/sapilume系统蓝图/README.md`
2. `/Users/zhuwei/Desktop/sapilume系统蓝图/AGENTS.md`
3. `/Users/zhuwei/Desktop/sapilume系统蓝图/00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md`
4. `/Users/zhuwei/Desktop/sapilume系统蓝图/CONTEXT.md`
5. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-04-Sapilume完整系统设计-v1.md`
6. `/Users/zhuwei/Desktop/sapilume系统蓝图/01-完整系统设计/2026-08-04-Sapilume完整能力与阶段路线图-v1.md`
7. `/Users/zhuwei/Desktop/sapilume系统蓝图/02-P1详细设计/2026-08-04-Sapilume-P1-F0-Codex-Connector详细设计-v1.md`
8. `/Users/zhuwei/Desktop/sapilume系统蓝图/03-P1实施计划/2026-08-04-Sapilume-P1-F0实施计划-v1.md`
9. 用户交给执行 Agent 的桌面交接文档。

每个切片完成后更新本文件的状态行与内容清单。
