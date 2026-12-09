# Claude turns: cloud skills (hosted-safe) and full account (byob)

Source: chat 2026-12-09 (no card). Decisions: `DECISIONS.md` 2026-12-09.

## Goal

The Claude backend can use the claude.ai account of the bridge seat:

1. hosted-safe connector turns (CompLeadly HubSpot action "Claude-Prompt") also get the claude.ai cloud skills, without gaining shell, write, web or general read access;
2. byob turns can run with the full account: all claude.ai connectors, cloud skills, all tools.

Both are operator opt-ins; with neither flag set the argv is byte-identical to today.

## Facts (measured 2026-12-09, Claude Code 2.1.332)

- Synced claude.ai skills live under `<CLAUDE_CONFIG_DIR>/skills/synced/<bucket>/` and appear (as `anthropic-skills:<name>`) only when `--setting-sources` contains `user`. `''` / `project,local` load 19 bundled skills only.
- `--tools ''` removes the `Skill` tool. `--tools Skill,Read` + `--allowedTools 'Skill,Read(<dir>/**)'` + `--permission-mode dontAsk`: Read inside `<dir>` succeeds, Read elsewhere is denied, **except the working directory**, which Claude always allows, and except what a skill's `allowed-tools` pre-approves (measured: Read outside and a non-allowlisted MCP tool both ran); deny rules beat that grant.
- Bridge turns without a request `cwd` run in `process.cwd()` = `/app` in the image (bridge source, no secrets). `~/.claude/.credentials.json` holds the seat's OAuth token.
- On s5/s6 `~/.claude` belongs to the bridge container only: no `CLAUDE.md`, no `settings.json`, no hooks.

## Design

### Config (`src/config.ts`)

- `claudeHostedSkills: boolean` from `BRIDGE_CLAUDE_HOSTED_SKILLS` (`1`/`true` → on; unset/`0`/`false` → off; anything else throws, like other flags).
- `claudeFullAccount: boolean` from `BRIDGE_CLAUDE_FULL_ACCOUNT`, same parsing.
- Passed to `ClaudeBackend` via `createLocalBackend` (same path as `hostedSafeConnectorTools`).

### hosted-safe (`ClaudeBackend.buildArgs`, `chat`)

Ambient mode = `mode === 'hosted-safe'` and no request MCP and no agent profile and (connector tools configured **or** `claudeHostedSkills`).

| | today (connector mode) | with `claudeHostedSkills` |
|---|---|---|
| `--setting-sources` | `''` | `user` |
| `--tools` | `''` | `Skill,Read` |
| `--allowedTools` | connector list | connector list + `Skill` + `Read(//<configDir>/skills/**)` |
| permission mode | `dontAsk` | `dontAsk` |
| disallowed | Bash, Edit, Write, MultiEdit, NotebookEdit, WebFetch, WebSearch | same |
| `--settings` | — | `disableAllHooks` + `permissions.deny`: Read on every entry beside the path `/`→skills dir, and the seat's credential/transcript files; env `CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG=1` so seat skills and commands cannot pre-approve tools |
| cwd | request/process cwd | empty dir: `mkdtemp` (removed after the turn) without session; one per session (emptied each turn, kept) with session |

`<configDir>` = `CLAUDE_CONFIG_DIR` of the child env, else `~/.claude`, resolved absolute.

### byob (`claudeFullAccount`)

For byob turns without an agent profile:

- no `--strict-mcp-config` (request MCP still passed via `--mcp-config`, ambient connectors load too);
- `--setting-sources user,project,local`;
- connector stdin is kept open as in hosted-safe connector mode (connectors otherwise skip pending connections);
- `--dangerously-skip-permissions` unchanged; auto-memory stays disabled.

Profile turns (exact or session profile) keep today's isolation (`project,local`, strict MCP) regardless of the flag.

## Non-goals

- No change to hosted-sandboxed, Codex or other backends, seat detection (`native-catalog.ts`) or request schema.
- No new request field or mode; no per-request override of either flag.
- No change to the CompLeadly backend call (it keeps `mode: "hosted-safe"`).

## Acceptance criteria

1. Flags unset: `buildArgs` output equals today's for hosted-safe (with and without connectors) and byob (unit test).
2. `claudeHostedSkills` on: hosted-safe argv as in the table; byob unaffected (unit test).
3. `claudeFullAccount` on: byob profile-less argv without strict MCP, with `user,project,local`; profile turn unchanged; hosted-safe unaffected (unit test).
4. Invalid flag values fail config load with the variable name (unit test).
5. Hosted skills turn runs in an empty dir: without session removed afterwards, with session the same dir each turn (unit test with a stub spawner).
9. A seat skill's `allowed-tools` (Read elsewhere, a non-allowlisted MCP tool) cannot widen a hosted skills turn (unit test + real-CLI probe).
6. Live s5: a hosted-safe turn reports the cloud skills, can read one skill file, is denied reading `~/.claude/.credentials.json`, `/app/package.json` and running Bash.
7. Live s5: a byob turn lists claude.ai connectors and cloud skills.
8. Live s6 after approval: same as 6; HubSpot action smoke (one throw-away run) still completes.

## Error cases

- Temp dir creation fails → turn fails with a backend error (no fallback to `/app`).
- Flag on but no synced skills → turn runs normally with zero cloud skills.
- Signed-out seat → unchanged (existing subscription-required error).
- Seat path with more than 1000 siblings along the way → turn fails with `not_configured` (fence cap).

## Constraints

- Operator responsibility (README): with either flag, the seat's `~/.claude` must not contain operator `CLAUDE.md`, hooks or permission rules that widen access; on shared operator machines leave both off.
- Coolify vars: both are `config`, runtime only, not build.
