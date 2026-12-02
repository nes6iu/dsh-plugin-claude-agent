# DSH Claude Agent (`dsh-plugin-claude-agent`)

[English](./README.md) | 简体中文

GitHub: <https://github.com/nes6iu/dsh-plugin-claude-agent>

> **声明**：本项目是面向 DeepSeek Harness（DSH）的**非官方社区开源插件**，与 DeepSeek 或 Anthropic 无任何隶属关系。

---

## 项目初衷

本来只是想在远程 VPS 上运行一个完整的 Agent，通过 Web 随时随地访问和使用。

手机上通过 SSH 操作 CLI 不太方便，与其自己开发一套 Web 前端，不如直接使用 DSH 作为前端，接入 Claude Agent SDK。

实际体验下来，我个人觉得 **Claude Code + DeepSeek** 比原生 DSH + DeepSeek 更好用，所以就做了这个插件。

---

## 安装方式

本仓库只保留纯净 TypeScript 源码，不提交编译产物。Release 中的 `.tgz` 安装包由 GitHub Actions 从公开源码自动构建并附带 `SHA256SUMS.txt` 校验。

### 方式一：通过 GitHub Release 链接安装（推荐）

无需在宿主机安装构建依赖，也无需处理 pnpm 构建审批提示：

1. 打开本仓库的 [Releases](https://github.com/nes6iu/dsh-plugin-claude-agent/releases) 页面，复制最新 `dsh-plugin-claude-agent-*.tgz` 的下载链接；
2. 在 DSH 界面进入 **插件 → 添加插件**，直接粘贴该 `.tgz` 链接安装并重启生效。

### 方式二：直接填入 GitHub 仓库地址安装

在 DSH 界面进入 **插件 → 添加插件**，填入仓库地址：

```text
https://github.com/nes6iu/dsh-plugin-claude-agent
```

> 说明：从 Git 源码直接安装时，pnpm 默认会拦截依赖构建脚本；在 DSH 弹出构建权限确认时批准构建，插件会自动执行 `prepare` 完成编译。

### 方式三：本地从源码手动打包

要求 Node.js `>= 24.22.3` 与 pnpm `>= 11`：

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm pack
```

生成 `dsh-plugin-claude-agent-*.tgz` 后，可在 DSH 中安装该本地包。

---

## 技术实现

项目使用 **Claude Agent SDK** 作为 Agent 执行核心，由 DSH 提供 Web 前端、会话交互、工具审批与设置面板。

- **SDK 版本**：`@anthropic-ai/claude-agent-sdk@0.3.332`
- **支持平台**：Linux AMD64 / ARM64（glibc & musl）
- **路由模式**：全局 Claude 模式（`routingMode: claude-only`）
- **Runtime**：自动检测当前运行平台，按官方清单（`manifest.json`）校验文件大小与 SHA-256，并将指定版本的 Claude Runtime 持久化安装到数据目录
- **持久化目录**：默认 `$DSH_HOME/relay-claude-data`（若未设置 `DSH_HOME`，则位于 DSH 工作目录下的 `.relay-claude-data`，例如 `~/.relay-claude-data`；也可通过环境变量 `RELAY_CLAUDE_DATA_DIR` 自定义）

插件会直接接管 DSH 原生会话，统一使用 Claude Agent SDK 运行，不支持在 DSH 原生 Agent 和 Claude Agent 之间切换。

---

## 运行环境要求

普通权限模式下启动不受影响。

如果需要使用**完全访问权限模式**（`bypassPermissions`），Claude CLI 会检测运行环境。当 DSH 以 `root` 用户运行时，如果没有设置 `IS_SANDBOX=1`，Claude CLI 会拒绝启动。

因此，如果以 `root` 运行 DSH 且需要完全访问权限模式，需要在启动 DSH 时额外设置环境变量：

```bash
IS_SANDBOX=1
```

DSH 是父进程，Claude Agent SDK 启动的 Claude Runtime 是子进程，会自动继承 DSH 的环境变量。因此只需要在 DSH 启动环境中设置，不需要单独给 Claude CLI 设置。

如果 DSH 使用普通 Linux 用户运行，则不需要额外设置该变量。

---

## 模型与 Provider 支持

项目主要是为了运行 DeepSeek，因此没有内置 Claude 官方订阅配置入口。

目前内置支持：

- **DeepSeek 官方 API**（`https://api.deepseek.com/anthropic`）
- **OpenCode Go**（`https://opencode.ai/inference/go/anthropic`）
- **自定义第三方 Provider**（支持添加多个独立的 Anthropic Messages 兼容端点）

如果需要使用 Claude 官方 API 或其他兼容 Anthropic Messages 协议的服务，也可以通过自定义 Provider 接入，不局限于内置配置。

---

## 模型映射与缓存优化

由于 Claude Code 对第三方模型的兼容支持存在一些限制，因此项目做了模型 ID 映射：

- 传递给 Claude Agent SDK 的是合规的 Claude 模型身份，实际请求发往的仍然是用户配置的 DeepSeek 或其他第三方模型，不影响实际模型选择；
- 同时针对第三方 API 做了 Prompt Cache 前缀缓存优化（例如默认注入 `CLAUDE_CODE_ATTRIBUTION_HEADER=0`，避免动态归属头破坏前缀缓存）；
- 早期针对 Claude Code 的动态 CCH 标识做过额外处理，随着官方 SDK 更新相关机制已经被移除，目前插件仍保留其他缓存优化。

---

## 部署建议与限制

建议准备一个**全新的、独立的 DSH 环境**专门运行本插件。

- 插件安装后会通过 `cordis.patch.yml` 接管 DSH 原生会话，统一使用 Claude Agent SDK 运行；
- 原有 DSH 历史会话无法继续通过原来的方式管理，也不支持导入或迁移到 Claude Agent；
- 如果不在意原有历史会话，直接在现有 DSH 环境中安装使用也没有问题；如果还需要保留和管理原有会话，建议单独部署一个 DSH 环境。

---

## 版本说明

当前基于 **DSH `0.2.3-alpha.3`** 开发与验证（`engines.dsh: ">=0.2.3-alpha.3 <0.3.0"`，Node.js `^24.22.3 || >=26.13.1`）。

由于项目主要是自用，没有继续维护旧版本兼容：

- 基于 DSH `0.2.3-alpha.3`（React 19.3）
- **不兼容 DSH `0.2.2`**（含 `0.2.2-rc.5` / React 18）

---

## 关于后续维护

本项目只计划开源这一次。

后续我会根据自己的实际需求继续调整，不承诺持续发布更新。

如果你有不同的需求，可以直接基于这个版本（MIT 协议）Fork，或者让 AI 帮你修改和扩展，不需要等待我更新。

开源的目的也是提供一个可用的起点，希望能帮到有相同需求的人。

欢迎试用，也欢迎自行二次开发。

## License

[MIT](./LICENSE) © 2026 nes6iu
