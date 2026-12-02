# Security Policy

## Scope

This project is an unofficial community plugin for DeepSeek Harness (DSH) and is provided as-is under the MIT License.

## Reporting a Vulnerability

If you discover a security vulnerability (for example, credential exposure, SSRF bypass, or unsafe child-process environment handling), please **do not** disclose live credentials or exploitable secrets in public issues.

Instead, open a private security advisory via GitHub Security Advisories on this repository, or fork and apply a fix directly for your own deployment.

## Security Notes for Operators

- Never commit `.credentials.yaml`, `.env`, or API keys to version control.
- Run DSH under a dedicated non-root Linux user whenever possible. If you must run DSH as `root` and use full-access (`bypassPermissions`) mode, set `IS_SANDBOX=1` explicitly and understand the associated blast radius.
- Provider API keys are stored through DSH's credential store and injected only into per-session Claude Runtime child processes; they are never returned to the browser UI.
