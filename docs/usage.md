# 使用 Sapilume

本指南描述当前源码入口；从源码首次使用前先完成[开发环境与构建](development.md)。当前无正式 Release，具体平台与候选验证范围见[文档导航](README.md)。

## 安装和打开

下列命令从已构建的产品仓库根目录执行，使用受支持的正式 Node（24.15+ 的 24 系列或 26+）；下面的 `node` 是已选择版本的简写。正式复现亦可使用开发指南的 `LOCKED_NODE` 路径。安装后的稳定 runtime 保持自身的精确身份，不跟随系统 Node 自动变化：

```sh
node apps/core/dist/main.js install
node apps/core/dist/main.js open
```

`install` 会建立本机安装生命周期、系统安全凭据和用户级服务：macOS 使用 LaunchAgent，Windows x64 使用 Credential Manager 与每用户 Task Scheduler。首次 Core start 会自动打开一次 Control Center；以后通过 `open` 打开稳定本机地址，也可以收藏该地址。Core workspace 不提供 pnpm `sapilume` bin，不使用未定义的 `pnpm start` 或全局安装命令。

安装前确认目标用户与数据目录。它会修改本机环境；仅从源码构建不会完成安装。

## 首次配置

1. 在设置中确认语言与外观，并查看系统状态。
2. 在 Agents 页面查看原生 Agent 的探测、兼容性与接入状态。各 Agent 独立配置；接入开关不等于授权读取或远程发送所有内容。
3. 在模型设置中分别配置需要的 LLM、Embedding、Reranker。合成 smoke 验证后才能激活；真实内容使用还需对应的数据用途授权。
4. 在数据与隐私中检查各用途、来源和远程处理范围，再开始导入或采集。远程处理可能产生提供商费用。

LLM 接入支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages；协议和 JSON Schema / JSON 输出模式需按提供商实际能力选择。填写完整请求地址，系统不自动改写地址或切换协议；Gemini 原生接口不在该实现范围。模型提案在 Workshop 审阅，不能把模型输出直接当成用户确认事实。

## 日常工作

- **Sources / 来源库**：查看和组织原始来源、文件及相关证据，更新或删除来源。
- **Workshop / 认知工坊**：处理提案、判断标准、问题分析和复盘；按实际页面提示进行能力学习与激活。
- **Hive / 认知蜂巢**：浏览关系并查看详情及证据来源。

Agent 接入、数据用途撤权、RunStop、删除是不同操作。关闭接入不会自动删除历史；撤权阻止后续新用途，已接受的在途行为按合同结算。需要删除时使用明确的删除入口。

## 诊断与恢复

| 目的 | 入口 |
| --- | --- |
| 打开已安装界面 | `node apps/core/dist/main.js open` |
| 离线诊断 | `node apps/core/dist/main.js doctor` |
| 修复安装 | `node apps/core/dist/main.js repair` |
| 只读升级预览 | `node apps/core/dist/main.js upgrade --plan` |
| 管理备份 | Control Center「数据与隐私 → 备份与恢复」 |
| Core 无法启动时恢复 | `node apps/core/dist/main.js restore --backup /absolute/path/to/backup` |
| 卸载安装，保留数据 | `node apps/core/dist/main.js uninstall` |

修复、恢复和卸载会改变本机安装或数据状态，不应作为自动排障的第一步。先读诊断结果、确认备份和目标范围；普通卸载保留用户数据。实际 reset / 删除数据另有计划与确认流程，不等同于卸载。

`upgrade --plan [--data-dir INSTALLATION_ROOT]` 通过现有安装生命周期 owner 读取安装元数据，并由迁移 owner 列出当前候选的连续迁移范围和账本校验摘要。它不打开数据库、不读凭据、不改配置或运行服务；安装元数据中的 schema 版本尚未核对真实数据库账本，SQL 文件列表也不代表数据相关迁移已经通过。输出中的 `previewDigest` 只标识该次预览，不是执行授权。当前正式签名来源、认证包和启动器来源标记升级尚未建立，输出保持 `BLOCKED`、退出码 2；`--execute` 和外部测试密钥覆盖参数均不可用。该入口不代替正式包升级执行器。

`reset --plan` 会列出精确目标、原服务状态、恢复目录及不可逆边界，`reset --execute --plan-digest` 只执行该计划。第一次实际移除 Agent 原生注册的意图持久保存后，失败只能沿原计划继续清理，不会重新安装旧注册；没有注册移除时，边界为首次删除凭据的意图。边界前保留精确回滚。已确认原生操作终结的失败可使用同一 digest 重试；若进程崩溃留下未确认的原生写入意图，当前实现保留恢复目录并拒绝自动续写，这类崩溃自动恢复尚未完成验收。已删除后重新出现的注册、目录身份变化或未确认的原生写入者都必须停止处理，不能当作重试成功。实际重置仍须单独确认精确计划。

已安装原生插件的定义或桥接资产需要升级时，`repair` 必须从当前已安装 active pair 的 Core 入口执行（`<executableRoot>/<entrypointRelative>`，由安装状态确定），不能用另一个 checkout 的模板覆盖。普通包升级仍保留外部资产；修复先核验旧回执，再更新为 active pair 内认证的版本。中断后用同一已安装入口重试，继续原操作；发现外来修改会停止并保留现场。

常见问题：

- 找不到 `apps/core/dist/main.js`：先按开发指南完成依赖安装与 `build`。
- Agent 不可用：核对原生安装、版本和探测结果，不通过其他 Agent 或私有数据库兜底。
- 模型未就绪或被拒绝：核对 profile 协议、smoke、激活状态和精确数据用途授权；不自动放宽权限。

仍有问题时按 [SUPPORT.md](../SUPPORT.md) 提交脱敏复现；漏洞和敏感信息按 [SECURITY.md](../SECURITY.md) 处理。
