# Plan: Claude cloud skills (hosted-safe) and full account (byob)

Spec: `docs/superpowers/specs/2026-12-09-claude-skills-full-account-design.md`. Mocks n/a: no UI.
Execution: inline by the main agent in a worktree of `cli-bridge` (`main`), checks per task: `pnpm exec vitest run <test files>` + `pnpm exec tsc --noEmit`.

| # | Task | Paths / symbols | Starts with failing test | Done when |
|---|---|---|---|---|
| 1 | Flags in config | `src/config.ts` (`Config.claudeHostedSkills`, `claudeFullAccount`, strict bool parser), `src/backends/local.ts`, `ClaudeBackendOptions` | `tests/claude-account-access.test.ts`: defaults false, `1`/`true` on, junk throws with name (AC4) | green |
| 2 | Hosted skills argv + temp cwd | `ClaudeBackend.buildArgs` ambient branch, `chat()` cwd + cleanup | same file: argv table (AC1, AC2), fresh dir removed after turn via stub spawner (AC5) | green, `tests/hosted-safe-config.test.ts`, `tests/claude-connector-stdin.test.ts`, `tests/smoke.test.ts` green |
| 3 | Full account byob | `buildArgs` byob branch, `keepConnectorStdinOpen` | same file: byob argv with/without profile, hosted-safe untouched (AC1, AC3) | green, `tests/claude-profile-isolation.test.ts` green |
| 4 | Docs | `README.md` (Claude section), `.env.example`, `deploy/README.md` gotcha | — | flags, risks and operator duty documented |
| 5 | s5 rollout | Phase `cli-bridge` Development `/`: both flags `config`; `proxmox/scripts/phase_sync`; Coolify s5 runtime-only; deploy s5 | live probe AC6, AC7 on s5 | evidence recorded |
| 6 | s6 rollout (**separate approval**) | Phase `cli-bridge` Production `/`, phase_sync, deploy s6 | live probe AC6 + HubSpot throw-away workflow AC8 | evidence recorded |
| 7 | CompLeadly docs | `compleadly-hubspot/AGENTS.md` (claude-prompt line), wiki page of the HubSpot "Claude-Prompt" action, `compleadly-project/DECISIONS.md` entry | — | updated in the same task |

Owner: main agent for all tasks (small, tightly coupled code in one file). Risk-based extra check: real-CLI run of the hosted skills argv locally before task 5 (Read denial outside skills dir and outside cwd, Bash absent).

Rollout prerequisites: push of `cli-bridge` `main` (Coolify builds from it) needs the owner's go; s6 deploy needs a separate go.
