# Codex on Windows asks for approvals although the bypass is on

**Symptom.** Reported on 2026-12-25. `~/.codex/config.toml` held `approval_policy = "never"` and `sandbox_mode = "danger-full-access"`, written by enigma, and the first Codex session still ran in the workspace sandbox and asked for approvals.

## Cause

On Windows, when a folder is trusted for the first time and `[windows] sandbox` is not set, Codex shows "Set up the Codex agent sandbox". The options are the admin sandbox, the non-admin sandbox, or quit. Accepting either sandbox applies Codex's `auto` preset to the live session (`on-request` + `workspace-write`) without looking at the configured policy.

In Codex 0.180.0 (`codex-rs/tui/src`): `lib.rs` sets the prompt flag after the trust decision, `app/platform_actions.rs` shows it when no sandbox is configured, `chatwidget/windows_sandbox_prompts.rs` picks the `auto` preset, and `app/event_dispatch.rs` (`EnableWindowsSandboxForAgentMode`) applies it.

## Measurements

| Check | Result |
| --- | --- |
| Turn context recorded by the affected session | `on-request`, `workspace-write` |
| `thread/start` through `codex app-server`, same config and folder | `never`, `dangerFullAccess` |
| `windowsSandbox/readiness`, isolated `CODEX_HOME`, bypass keys only | `notConfigured` |
| Same, with `[windows] sandbox = "unelevated"` | `ready`, and the thread still starts with `dangerFullAccess` |

## Ruled out

- **Deprecated keys.** Codex 0.180.0 still reads both, and no other config layer or managed requirement overrode them.
- **Folder trust.** Trusting a folder does not change the policy by itself; the prompt that follows does.

## Fix

Enabling the Codex bypass on Windows also writes `[windows] sandbox = "unelevated"` when no choice exists, so the prompt never opens (`packages/enigma-cli/src/permissions.ts`). `danger-full-access` does not use the sandbox, so the value restricts nothing. The line carries a comment that marks it as enigma's: turning the bypass off removes it, and a value the user chose is never touched. Managed accounts get the same treatment, and `enigma update` or a launch with auto-sync adds the line to an install whose bypass was already on.

The bypass also reads as on only when both keys are set. `approval_policy = "never"` alone used to count, although that session is still confined to the workspace.

## Not covered

- A session already open keeps the policy it started with: restart it, or pick Full Access in `/permissions`.
- A project's own `.codex/config.toml` ranks above the user config and can still set a stricter policy.
- The prompt itself was traced in the source and through the readiness state, not driven in the terminal UI.
