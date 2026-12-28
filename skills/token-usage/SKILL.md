---
name: token-usage
description: Inspect local and multi-device synced Antigravity token usage, cache hit rate, model/device breakdown, daily trends, and context peaks (>150k/300k). Use when the user asks how many tokens they used, wants to merge Mac and Windows usage via a sync folder, or opens the token dashboard.
---

# Token Usage

Use the `token-usage` MCP server (`token-usage_token_usage`) to inspect token consumption across this device and any other devices (macOS / Windows / Linux) sharing a cloud sync folder.

## Tool Selection

- **Open interactive dashboard**: Call `open_token_dashboard` to view/open the visual dashboard (sidebar, side pane, or inline). All arguments are optional (`range`, `device`, `model`, `workspace`, `includeSubagents`, `includeCheckpoints`, `search`, `sortBy`, `timeZone`).
- **Quick numeric summary**: Call `get_token_usage` for concise markdown/JSON metrics without opening the UI pane. Pass `device` to scope to one machine, or `forceSync: true` to force re-exporting the local snapshot.
- **Single-conversation drill-down**: Call `get_conversation_tokens` with `conversationId` (or `"latest"`), and optional `deviceId` to open a remote device's conversation.
- **Configure multi-device sync**: Call `configure_token_sync` with `syncDir`, `deviceName`, `redactTitles`, `autoSync`, `sshHost`, `syncNow`. Each device writes its own conflict-free `device-<deviceId>.json` snapshot containing only numeric per-turn tuples and safe metadata (never prompt bodies, thinking text, or tool payloads). When `sshHost` is set, the Mac plugin automatically runs `--export-only` on the remote host, pushes the local snapshot, and pulls the remote snapshot.

## Metric Definitions

- `input_tokens`: **Uncached / new input tokens** sent on a turn.
- `cache_read_tokens`: **Prompt cache read tokens** reused from cache.
- `output_tokens`: **Output tokens** (includes thinking and tool call payloads).
- `prompt_tokens` = `input_tokens + cache_read_tokens` (effective context window size).
- `total_tokens` = `input_tokens + cache_read_tokens + output_tokens`.
- `cache_hit_rate` = `cache_read_tokens / (input_tokens + cache_read_tokens)`.
- `CHECKPOINT` entries without a `model` field map to `checkpoint-summary` (`Checkpoint Compaction`).

## Guardrails

- Strictly **read-only** against local Antigravity logs and SQLite DB (gracefully degrades if `node:sqlite` is unavailable on older Node versions).
- Report metrics directly from tool outputs; do not estimate dollar costs unless the user provides pricing.
