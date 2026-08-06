# Sapilume P1-F1 执行记录

> 用途：记录 F1-00—F1-11 每切片的命令、计数、base、错误码与局限。设计真值在 `/Users/zhuwei/Desktop/sapilume系统蓝图`（F1 详细设计 v1、F1 实施计划 v1），本文件不复制设计，也不记录本文件自身提交尚未产生的 SHA。

## 授权与边界

- 用户已在当前任务中明确要求执行 P1-F1 实施计划；本记录自 F1-00 起。
- 严格串行 `F1-00 → F1-01 → … → F1-11`；前一切片测试、双轴独立复审、证据与本地提交未闭合不进入后一切片。
- 不读取真实用户内容；不触碰当前用户 Codex profile / LaunchAgent / Keychain / 真实数据目录；不迁移 Obsidian；不 cutover、release、push。
- 普通测试只使用临时 data dir、隔离 CODEX_HOME、合成内容与内存/测试 Keychain account（`com.sapilume.test.*`，`finally` 中删除）。

## 固定起点（F1-00 现场复核，2026-08-06）

| 项目 | 冻结事实 |
|---|---|
| 产品仓库 | `/Users/zhuwei/sapilume`，branch `main`，HEAD `4ec450f39af77dc7b88c38a77d5a14736b592532`，工作树干净 |
| 蓝图仓库 | `/Users/zhuwei/Desktop/sapilume系统蓝图`，branch `main`，HEAD `5181be23e28dba57f44e11f0989f4bfb82db9900`，工作树干净 |
| migration | `0001`—`0017` 连续；`db/migrations` 无 `0018`；下一编号固定 `0018` |
| Connector contract | v8（`CONNECTOR_CONTRACT_VERSION = 8`）；F1 目标 v9→v10→v11 原子升级 |
| Node / pnpm / Codex CLI | v26.5.0 / 10.30.3 / 0.146.0 |
| Playwright / Chromium | 1.62.1 / 151.0.7922.34 |
| SQLite | 3.53.2，`ENABLE_FTS5=1` |
| 蓝图完整性 | `manifest.json` 可解析；`SHA256SUMS` 全部 OK |

## 切片状态

| 切片 | standing | 产品 commit | focused/full/E2E | review range/result |
|---|---|---|---|---|
| F1-00 | VERIFIED_PENDING_COMMIT | — | 见下 | 独立复审见下 |
| F1-01 | NOT_STARTED | — | — | — |
| F1-02 | NOT_STARTED | — | — | — |
| F1-03 | NOT_STARTED | — | — | — |
| F1-04 | NOT_STARTED | — | — | — |
| F1-05 | NOT_STARTED | — | — | — |
| F1-06 | NOT_STARTED | — | — | — |
| F1-07 | NOT_STARTED | — | — | — |
| F1-08 | NOT_STARTED | — | — | — |
| F1-09 | NOT_STARTED | — | — | — |
| F1-10 | NOT_STARTED | — | — | — |
| F1-11 | NOT_STARTED | — | — | — |

## F1-00：冻结真实起点与执行证据

**base**：`4ec450f39af77dc7b88c38a77d5a14736b592532`
**本切片不创建**：源码、migration、依赖、页面、接口或空目录。

### 门禁命令与计数

| 命令 | 结果 | 计数 |
|---|---|---|
| `pnpm build` | PASS（contracts → codex-connector/core → control-center） | — |
| `pnpm typecheck` | PASS（strict，含 `tsconfig.e2e.json`） | — |
| `pnpm test` | PASS | Core 470 + Connector 63 + Control Center 38 = 571 |
| `pnpm test:e2e` | PASS | Playwright 27/27 |
| 蓝图 `jq empty manifest.json` + `shasum -a 256 -c SHA256SUMS` | PASS | 无失败项 |

571/27 是 2026-08-06 复验的历史下限，不是写死的未来总数；后续切片测试数量只增不减。

### 本切片发现并修复的基线问题（根因记录）

- **现象**：干净 `4ec450f` 上 E2E `Needs Attention UI reconciles dismiss through the typed network contract` 失败，`route.fetch` 报 `getaddrinfo ENOTFOUND sapilume-<uuid>-<port>.localhost`。
- **根因**：该测试用 Node 侧 `route.fetch()` 抓取 Core canonical 地址（每安装唯一的 `*.localhost` 子域）。macOS 系统解析器不解析通配 `*.localhost`（`/etc/hosts` 仅有裸 `localhost`，无 `/etc/resolver`），Chromium 内部特殊处理 `.localhost` 所以浏览器导航全部正常，只有 Node 侧 fetch 失败。改用 127.0.0.1 直连后又被 Playwright 把 `Host` 头改写为目标 URL host，Core canonical Host 守卫（`HOST_NOT_ALLOWED`）拒绝，属于同一根因的第二层。
- **修复（测试 owner 内）**：`tests/e2e/control-center.spec.ts` 该用例改为先经浏览器真实 reload 捕获已认证的 `/api/v1/session` 响应（浏览器原生解析 canonical host），再把真实 payload 与合成 needsAttention 合并后 `route.fulfill`。测试意图（typed network contract、真实 Core 响应形状、Host/Origin/session/CSRF 语义）不变，只是去掉对 OS 通配 localhost DNS 的非 hermetic 依赖。
- **不做的事**：不改产品 Host 守卫、不改 canonical 地址设计、不加系统级 DNS/dnsmasq、不改 `/etc/hosts`。

### F1-00 独立复审回答

- 没有把历史 `aa365e2/0010/35d6325` 当成当前起点；起点为 `4ec450f / 0017 / contract v8`。
- 无隐藏工作树改动、无未跟踪 migration、无未记录依赖、无被跳过的 E2E（27 项全跑）。
- 未触及真实用户 profile、LaunchAgent、Keychain、数据目录或 Obsidian。
- 本切片只冻结事实并修复一项测试 hermeticity，没有提前实现 F1 能力。

**退出**：起点一致、全量门禁绿、两仓库工作树可解释、执行记录完整。
**下一切片**：F1-01（Source、Project 与 exact EvidenceSpan；migration `0018`）。
