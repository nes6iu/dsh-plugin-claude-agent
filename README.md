# DSH Claude Agent (`dsh-plugin-claude-agent`)

English | [简体中文](./README.zh.md)

GitHub: <https://github.com/nes6iu/dsh-plugin-claude-agent>

> **Disclaimer**: This is an **unofficial community plugin** for DeepSeek Harness (DSH). It is not affiliated with or endorsed by DeepSeek or Anthropic.

---

## Motivation

The original goal was simple: run a full coding Agent on a remote VPS and access it anytime from any device via the Web.

Using a CLI over SSH on a phone is cumbersome. Instead of building a custom web UI from scratch, this plugin uses **DSH** as the web frontend and plugs **Claude Agent SDK** in as the execution core.

In everyday use, **Claude Code + DeepSeek** felt noticeably better to me than native DSH + DeepSeek — so this plugin was born.

---

## Installation

This repository contains pure TypeScript source code only (no prebuilt binaries committed to Git). Prebuilt `.tgz` packages are compiled transparently from source by GitHub Actions and published to Releases with `SHA256SUMS.txt`.

### Option 1: Install from GitHub Releases (Recommended)

No build tools or pnpm build-approval prompts required on the host:

1. Open the [Releases](https://github.com/nes6iu/dsh-plugin-claude-agent/releases) page and copy the download URL of the latest `dsh-plugin-claude-agent-*.tgz`.
2. In DSH, go to **Plugins → Add Plugin**, paste the `.tgz` URL, install, and restart DSH.

### Option 2: Install Directly via GitHub Repository URL

In DSH, go to **Plugins → Add Plugin** and paste:

```text
https://github.com/nes6iu/dsh-plugin-claude-agent
```

> Note: Installing directly from a Git URL requires approving pnpm build scripts when prompted by DSH so the `prepare` script can compile the plugin.

### Option 3: Build Locally from Source

Requires Node.js `>= 24.22.3` and pnpm `>= 11`:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm pack
```

Then install the generated `dsh-plugin-claude-agent-*.tgz` in DSH.

---

## Technical Overview

The plugin uses **Claude Agent SDK** as the Agent execution core, while DSH provides the Web UI, session lifecycle, tool approvals, and settings interface.

- **SDK Version**: `@anthropic-ai/claude-agent-sdk@0.3.332`
- **Supported Platforms**: Linux AMD64 / ARM64 (glibc & musl)
- **Routing Mode**: Global Claude mode (`routingMode: claude-only`)
- **Runtime**: Automatically detects the host platform, verifies the official SDK binary (file size + SHA-256 against `manifest.json`), and materializes the pinned Claude Runtime into the persistent data directory
- **Persistent Data Directory**: `$DSH_HOME/relay-claude-data` by default (or `.relay-claude-data` under DSH's working directory, e.g. `~/.relay-claude-data`, if `DSH_HOME` is unset; customizable via `RELAY_CLAUDE_DATA_DIR`)

Once installed, the plugin takes over DSH sessions globally and runs all sessions through Claude Agent SDK. Switching back and forth between the native DSH Agent and Claude Agent is not supported.

---

## Runtime Environment Requirements

Normal permission modes work out of the box.

If you want to use **Full Access (`bypassPermissions`)** mode, Claude CLI checks the runtime user. When DSH runs as `root` without `IS_SANDBOX=1`, Claude CLI refuses to start.

If you run DSH as `root` and need `bypassPermissions`, set the following environment variable when starting DSH:

```bash
IS_SANDBOX=1
```

DSH is the parent process and the Claude Runtime spawned by Claude Agent SDK inherits DSH's environment variables automatically, so you only need to set it on DSH itself.

If DSH runs under a regular non-root Linux user, `IS_SANDBOX=1` is not needed.

---

## Models & Providers

Because this project was built primarily for running DeepSeek, there is no built-in Claude official subscription login flow.

Built-in and supported providers:

- **DeepSeek Official API** (`https://api.deepseek.com/anthropic`)
- **OpenCode Go** (`https://opencode.ai/inference/go/anthropic`)
- **Custom Third-Party Providers** (unlimited independent Anthropic Messages-compatible endpoints)

If you want to use the official Anthropic Claude API or any other Anthropic Messages-compatible gateway, you can configure it as a Custom Provider.

---

## Model Mapping & Prompt Cache Optimization

Because Claude Code has compatibility constraints with third-party model identifiers, the plugin handles model ID mapping cleanly:

- Claude Agent SDK receives valid Claude model identities while actual upstream requests use your selected DeepSeek or third-party models;
- Includes Prompt Cache stability optimizations for third-party APIs (such as injecting `CLAUDE_CODE_ATTRIBUTION_HEADER=0` so dynamic attribution headers do not break cache prefixes);
- Earlier workarounds for dynamic CCH markers in Claude Code were removed as the upstream SDK evolved; the remaining cache optimizations are still active.

---

## Deployment Notes & Limitations

It is recommended to deploy this plugin in a **fresh, dedicated DSH instance**.

- Via `cordis.patch.yml`, the plugin takes over DSH native sessions globally and runs everything via Claude Agent SDK;
- Existing native DSH session history cannot be managed in the original way or migrated into Claude Agent;
- If you do not need to keep existing DSH sessions, installing into an existing DSH instance works fine; otherwise, run a separate DSH instance for this plugin.

---

## Compatibility

Built and verified against **DSH `0.2.3-alpha.3`** (`engines.dsh: ">=0.2.3-alpha.3 <0.3.0"`, Node.js `^24.22.3 || >=26.13.1`).

Because this was built primarily for personal use, older versions are not maintained:

- Targets **DSH `0.2.3-alpha.3`** (React 19.3)
- **Not compatible with DSH `0.2.2`** (including `0.2.2-rc.5` / React 18)

---

## Maintenance Policy

This is intended as a **one-time open-source release**.

I will continue customizing my own local copy for personal needs and do not promise ongoing updates or issue turnaround here.

If you want different features or fixes, feel free to fork this repository under the MIT License — or hand it to your favorite AI coding assistant to adapt it directly without waiting for upstream updates.

Hopefully this serves as a solid starting point for anyone with the same workflow.

## License

[MIT](./LICENSE) © 2026 nes6iu
