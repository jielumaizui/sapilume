# macOS ARM64 原生 Agent 交付

Codex 0.172.0 和 Hermes 0.23.5 的本地交付使用固定的官方源码归档和原生差异。交付产物含各自上游构建器生成的 Codex npm 平台包和 Hermes 可移动 PM 载荷。下载地址、精确文件名及摘要见[版本锁](../scripts/macos-retirement-locks/agents.mjs)。

准备锁定的 Node 工具链、Codex 所需的 Rust 1.99.1 和 macOS 命令行构建工具。Python 需能运行两家上游的构建器。使用已有父目录中的新输出路径和独立 Agent 安装根。以下路径需替换为本机实际的绝对路径。

```sh
pnpm delivery:macos-native-agent build codex "$OUTPUT/codex" \
  "$ARCHIVES/codex-rust-v0.172.0.tar.gz" "$ARCHIVES/codex-0.172.0-darwin-arm64.tgz"
pnpm delivery:macos-native-agent build hermes "$OUTPUT/hermes" \
  "$ARCHIVES/hermes-v0.23.5.tar.gz"
pnpm delivery:macos-native-agent install codex "$OUTPUT/codex" "$NATIVE_AGENT_ROOT"
pnpm delivery:macos-native-agent install hermes "$OUTPUT/hermes" "$NATIVE_AGENT_ROOT"
```

安装生成 `codex/bin/codex` 和 `hermes/bin/hermes`，并在各自的目录保存 `sapilume-native-delivery.json`。macOS ARM64 平台验收使用这个安装根的包摘要和实际运行文件。验收的独立 Keychain 与 launchd 范围仍由平台计划确认。

## 用当前官方稳定版做原生验收

`test:macos-real` 从 `SAPILUME_MACOS_REAL_AGENT_VERSIONS` 读取本轮使用的正式版。该变量是按 Agent ID 给出版本的 JSON 对象，包含 `claude-code`、`codex`、`openclaw`、`hermes`、`opencode` 和 `cline`。安装对应架构的官方产物到本轮独立 Agent 根目录，再使用现有 `plan` 和 `execute --plan-digest` 入口。OpenCode 的本地插件依赖也使用同次选定的版本。

计划绑定每个可执行文件的 SHA-256 和实测版本，执行前复核。使用前节的本地交付包时，同时校验其交付回执。产品接入沿用原生接口和插件能力检查。WorkBuddy 桌面版按自己的原生矩阵独立验证。
