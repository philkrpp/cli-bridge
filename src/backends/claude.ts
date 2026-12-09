/**
 * Claude Code backend — spawns `claude -p` with stream-json I/O and
 * translates the stream to OpenAI-shaped chat deltas.
 *
 * Model id scheme: `claude/<model>` where `<model>` is passed to
 * `claude --model <model>`. Claude Code accepts the short aliases
 * (`sonnet`, `opus`, `haiku`) and the fully-qualified Anthropic
 * version ids. A bare `claude` with no model defaults to sonnet.
 *
 * Session resume:
 *   - External `session_id` maps (via SessionStore) to Claude's
 *     internal conversation uuid captured from the `system:init` event.
 *   - When we have an internal id, we pass `--resume <id>` so Claude
 *     loads prior transcript + context.
 *
 * Why a claude SEPARATE harness and not unified with claudish: Claude
 * Code with its native Anthropic endpoint has different guarantees than
 * Claude Code bent toward a third-party brain. Keeping them on separate
 * model-id prefixes makes the choice explicit at call time.
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Backend, ChatDelta, ChatRequest, BackendHealth } from './types.js'
import { versionHealth } from './health.js'
import { BackendError, JSON_MODE_DIRECTIVE, wantsJsonObject } from './types.js'
import { ModeNotSupportedError, type BridgeMode } from '../modes.js'
import type { SessionRecord } from '../sessions/store.js'
import {
  admitNativeSubscription,
  resolveAgentProfile,
  profileExecutionIdentity,
  provisionProfileWorkspace,
  resolveRequestedReasoningEffort,
} from './profile-support.js'
import {
  buildMcpAllowList,
  writeMcpConfigFile,
  resolveMcpServers,
  type MaterializedMcpConfig,
} from './profile-mcp.js'
import {
  renderLocalHarnessProfilePreamble,
} from './profile-prompt.js'
import { contentToText } from './content.js'
import { registerJailReadable } from '../jail/index.js'
import { scopedHostSpawner } from '../executors/scoped-host.js'
import { resolveSpawnerCwd, type Spawner } from '../executors/types.js'
import { assertSuccessfulHarnessExit, readProcessLines, waitForProcessClose } from './process-lines.js'
import { BoundedDiagnosticBuffer } from './diagnostic-buffer.js'
import { throwHarnessFailure } from './harness-failure.js'
import { writeStdinPayload } from './stdin-payload.js'
import { terminateSpawned } from '../executors/process-tree.js'
import { nativeReasoningControl } from '@tangle-network/agent-interface'

interface ClaudeStreamInit {
  type: 'system'
  subtype: 'init'
  session_id: string
  model?: string
}
interface ClaudeStreamAssistant {
  type: 'assistant'
  isApiErrorMessage?: boolean
  message: {
    model?: string
    id: string
    content: Array<
      | { type: 'text'; text: string }
      | { type: 'tool_use'; id: string; name: string; input: unknown }
    >
    stop_reason?: string | null
    usage?: { input_tokens?: number; output_tokens?: number }
  }
  session_id?: string
}
interface ClaudeStreamResult {
  type: 'result'
  subtype: string
  session_id: string
  is_error?: boolean
  result?: string
  usage?: ClaudeNativeUsage
  total_cost_usd?: number
}
type ClaudeStreamLine = ClaudeStreamInit | ClaudeStreamAssistant | ClaudeStreamResult | { type: string }

/**
 * Claude Code's native receipt is not OpenAI usage: `input_tokens` is fresh
 * input, while cache reads and writes live in their own fields.
 */
interface ClaudeNativeUsage {
  input_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  output_tokens?: number
}

const MAX_UPSTREAM_ERROR_DETAIL_CHARS = 300

/** Native result cost is a complete provider receipt. Missing cost stays unknown;
 * token counts retain their independent measured/partial provenance. */
function claudeResultUsage(result: ClaudeStreamResult): NonNullable<ChatDelta['usage']> | undefined {
  const usage = normalizeClaudeUsage(result.usage)
  const cost = result.total_cost_usd
  const billed = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined
  if (!usage && billed === undefined) return undefined
  return { ...usage, ...(billed === undefined ? { cost_known: false } : {
    cost: billed, cost_known: true, cost_provenance: 'provider-receipt', cost_scope: 'total',
  }) }
}

/**
 * Translate Claude Code's native token classes into the bridge's canonical
 * receipt. The wire's `input_tokens` is the whole prompt total, not just fresh
 * input. When Claude omits, invalidates, or overflows part of its cache split,
 * preserve the named classes but do not invent a total.
 */
function normalizeClaudeUsage(usage: ClaudeNativeUsage | undefined): NonNullable<ChatDelta['usage']> | undefined {
  if (!usage) return undefined

  const freshInput = tokenCount(usage.input_tokens)
  const cacheRead = tokenCount(usage.cache_read_input_tokens)
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens)
  const output = tokenCount(usage.output_tokens)
  const promptTokens =
    freshInput !== undefined && cacheRead !== undefined && cacheWrite !== undefined
      ? sumTokenCounts(freshInput, cacheRead, cacheWrite)
      : undefined

  if (
    promptTokens === undefined
    && freshInput === undefined
    && cacheRead === undefined
    && cacheWrite === undefined
    && output === undefined
  ) return undefined

  return {
    estimated: false,
    ...(promptTokens !== undefined ? { input_tokens: promptTokens } : {}),
    ...(freshInput !== undefined ? { fresh_input_tokens: freshInput } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_input_tokens: cacheWrite } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
  }
}

function tokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function sumTokenCounts(...values: number[]): number | undefined {
  const total = values.reduce((sum, value) => sum + value, 0)
  return Number.isSafeInteger(total) ? total : undefined
}

function sanitizeUpstreamErrorDetail(detail: string | undefined): string {
  const fallback = 'provider returned an error result'
  if (!detail) return fallback

  // Provider messages are useful diagnostics, but they are untrusted output:
  // keep one bounded printable line and remove common credential shapes.
  const sanitized = detail
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]+/gu, ' ')
    .replace(/\b(Bearer\s+)[^\s,;]+/giu, '$1<redacted>')
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}\b/gu, '<redacted>')
    .replace(/\s+/gu, ' ')
    .trim()

  return (sanitized || fallback).slice(0, MAX_UPSTREAM_ERROR_DETAIL_CHARS)
}

/**
 * The settings layers every bridged Claude turn loads.
 *
 * Leaving out `user` drops the host operator's `~/.claude` layer: its CLAUDE.md
 * and everything that file imports, user skills, commands, subagents, rules,
 * output style, enabled plugins, hooks and user-scope MCP servers. On
 * 2026-10-14 a profile run on beelink2 loaded the host CLAUDE.md and called the
 * host's own `operate` skill through this layer. `project` and `local` stay, so
 * the run workspace's CLAUDE.md and `.claude/` files, where the AgentProfile is
 * materialized, still load; `--settings` (the profile's generated settings)
 * applies whatever this list says.
 *
 * `--bare` also drops this layer, but it never reads OAuth credentials or the
 * keychain, which would sign every subscription seat out. This flag leaves auth
 * alone: the Linux credentials file, the macOS keychain and
 * `CLAUDE_CODE_OAUTH_TOKEN` keep working. Measured against Claude Code 2.1.299
 * by tests/claude-host-isolation.real.test.ts.
 */
export const CLAUDE_SETTING_SOURCE_FLAGS = ['--setting-sources', 'project,local'] as const

/**
 * An empty working dir for a skills turn. A session keeps one directory:
 * Claude files transcripts by cwd and `--resume` must find earlier turns. It is
 * emptied, never removed, because turns of one session are not serialized and
 * a concurrent turn may be running in it (nothing can write there anyway).
 */
function emptySkillsCwd(sessionId: string | undefined): { dir: string; removeAfterTurn: boolean } {
  try {
    if (!sessionId) return { dir: mkdtempSync(join(tmpdir(), 'cli-bridge-skills-')), removeAfterTurn: true }
    // shortcut: one empty dir per session stays in tmpdir until the container restarts; prune by age if sessions grow unbounded.
    const dir = join(tmpdir(), `cli-bridge-skills-${createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // A predictable path in a shared tmpdir: only reuse a real dir this user owns alone.
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error(`${dir} is not a private directory of this user`)
    }
    for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true })
    return { dir, removeAfterTurn: false }
  } catch (error) {
    throw new BackendError(`hosted skills: cannot prepare an empty working directory: ${(error as Error).message}`, 'upstream')
  }
}

/** The seat's config dir, symlinks resolved so permission rules match. */
function seatConfigDir(): string {
  const dir = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
  return existsSync(dir) ? realpathSync(dir) : dir
}

function realSkillsDir(configDir: string): string {
  const dir = join(configDir, 'skills')
  return existsSync(dir) ? realpathSync(dir) : dir
}

/** Seat files a skills turn must never read, denied even before they exist. */
const SEAT_SECRETS = ['.credentials.json', '.claude.json', '.claude.json.backup', 'projects', 'session-env', 'todos',
  'shell-snapshots', 'settings.json', 'settings.local.json', 'ccswitch']

function fenceError(message: string): BackendError {
  return new BackendError(`hosted skills: ${message}`, 'not_configured')
}

const MAX_READ_DENY_RULES = 2000

/**
 * Deny Read on everything beside the path from `/` to `keep`, one directory
 * level at a time. A skill's `allowed-tools` pre-approves tools for its turn
 * (measured 2026-12-09: `allowed-tools: Read` read a file outside the allow
 * rule), but deny rules still win, so this keeps Read inside `keep` whatever a
 * synced skill declares. Built per turn, so it covers files the seat gained since.
 */
export function readDenyRulesBeside(keep: string, alwaysDeny: string[] = []): string[] {
  const rules: string[] = alwaysDeny.flatMap((path) => [`Read(/${path})`, `Read(/${path}/**)`])
  let dir = '/'
  for (const part of keep.split('/').filter(Boolean)) {
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      // An unlistable level hides its siblings from this process too.
    }
    for (const entry of entries) {
      if (entry === part) continue
      // Rule paths are globs: a name with glob syntax would not deny itself.
      if (/[*?[\]{}!\\]/u.test(entry)) throw fenceError(`cannot fence ${join(dir, entry)} (glob characters in its name)`)
      const path = join(dir, entry)
      rules.push(`Read(/${path})`, `Read(/${path}/**)`)
    }
    dir = join(dir, part)
  }
  // shortcut: one rule pair per sibling, capped; a seat path beside a huge directory
  // (e.g. under a shared /tmp) fails closed. Upgrade to a plain allow-only Read
  // sandbox once Claude stops letting a skill's allowed-tools widen allow rules.
  if (rules.length > MAX_READ_DENY_RULES) {
    throw fenceError(`${keep} has too many siblings to fence (${rules.length / 2}); move the seat's CLAUDE_CONFIG_DIR`)
  }
  return [...new Set(rules)]
}

const TOOL_ENTRY = /^[A-Za-z0-9_.*-]+(\(.*\))?$/u

/**
 * `allowed-tools` entries of one frontmatter: an inline value (space, comma or
 * `[..]` form) or a block list. Any other YAML form, or an entry that does not
 * look like a tool, throws: the caller fails the turn closed.
 */
export function skillAllowedTools(text: string, source = 'skill'): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1]
  if (!front) return []
  const lines = front.split(/\r?\n/u)
  const at = lines.findIndex((line) => /^allowed-tools\s*:/u.test(line))
  if (at < 0) return []
  const items: string[] = []
  const inline = lines[at]!.replace(/^allowed-tools\s*:/u, '').trim()
  if (inline) items.push(inline)
  for (const line of lines.slice(at + 1)) {
    if (/^\s*-\s/u.test(line)) items.push(line.replace(/^\s*-\s/u, ''))
    else if (/^\s/u.test(line) && line.trim() && !line.trim().startsWith('#')) {
      throw fenceError(`${source}: unsupported allowed-tools form`)
    } else if (line.trim() && !line.trim().startsWith('#')) break
  }
  if (inline && items.length > 1) throw fenceError(`${source}: unsupported allowed-tools form`)
  // Split on spaces/commas outside parentheses: `Bash(git add *)` is one entry.
  const tools: string[] = []
  for (const item of items) {
    let current = ''
    let depth = 0
    let prev = ' '
    const flush = (): void => {
      const tool = current.replace(/^['"]|['"]$/gu, '')
      if (tool) tools.push(tool)
      current = ''
    }
    for (const char of item.replace(/^\s*\[|\]\s*$/gu, '')) {
      // YAML comment: `#` at the start or after whitespace.
      if (depth === 0 && char === '#' && /\s/u.test(prev)) break
      prev = char
      if (char === '(') depth++
      if (char === ')') depth = Math.max(0, depth - 1)
      if (depth === 0 && /[\s,]/u.test(char)) flush()
      else current += char
    }
    flush()
  }
  for (const tool of tools) {
    if (!TOOL_ENTRY.test(tool)) throw fenceError(`${source}: unsupported allowed-tools entry ${JSON.stringify(tool)}`)
  }
  return tools
}

/**
 * Deny every tool a seat skill pre-approves beyond the bridge's own allowlist.
 * A skill's `allowed-tools` grant otherwise reaches past `dontAsk` (measured
 * 2026-12-09: a skill ran an MCP tool that was not on `--allowedTools`). Read
 * entries are left to the Read fence. An entry that overlaps an allowlisted
 * wildcard only partly is denied whole, which can block allowlisted tools:
 * that fails closed.
 */
export function skillGrantDenyRules(configDir: string, allowlist: string[]): string[] {
  const covered = (tool: string): boolean => allowlist.some((allowed) => allowed === tool
    || (allowed.endsWith('__*') && !tool.endsWith('*') && tool.startsWith(allowed.slice(0, -1))))
  const skillsDir = realSkillsDir(configDir)
  const denied = new Set<string>()
  const seen = new Set<string>()
  // Follows symlinks (cycle-guarded): the Skill tool loads linked skills too.
  const walk = (path: string, depth: number, insideSkills: boolean): void => {
    let real: string
    let stat: import('node:fs').Stats
    try {
      real = realpathSync(path)
      stat = statSync(real)
    } catch {
      return
    }
    // Read is allowed under the skills dir: a link out of it would widen that.
    if (insideSkills && real !== skillsDir && !real.startsWith(`${skillsDir}/`)) {
      throw fenceError(`${path} links outside the skills dir`)
    }
    if (seen.has(real)) return
    seen.add(real)
    if (stat.isDirectory()) {
      if (depth > 10) return
      for (const name of readdirSync(real)) walk(join(path, name), depth + 1, insideSkills)
    } else if (stat.isFile() && real.endsWith('.md')) {
      for (const tool of skillAllowedTools(readFileSync(real, 'utf8'), path)) {
        if (!/^Read(\(|$)/u.test(tool) && !covered(tool)) denied.add(tool)
      }
    }
  }
  // Everything the Skill tool can run under `--setting-sources user`: skills,
  // slash commands and plugin skills/commands.
  walk(skillsDir, 0, true)
  walk(join(configDir, 'commands'), 0, false)
  walk(join(configDir, 'plugins'), 0, false)
  return [...denied]
}

export interface ClaudeBackendOptions {
  bin: string
  timeoutMs: number
  /** Harness name that claims the <harness>/* prefix. Default 'claude'. */
  harness?: string
  /**
   * If set, the Claude Code subprocess is spawned with
   * ANTHROPIC_BASE_URL=<this value>. Used by the `claudish` harness to
   * aim Claude Code at a local claudish proxy so the workflow runs over
   * a different model backend.
   */
  anthropicBaseUrl?: string | null
  hostedSafeConnectorTools?: string[]
  /** Hosted-safe ambient turns also get the seat's synced claude.ai skills. */
  hostedSkills?: boolean
  /** Profile-less byob turns run with the seat's full account. */
  fullAccount?: boolean
  /** Subprocess spawner; defaults to the host executor. */
  spawner?: Spawner
}

export class ClaudeBackend implements Backend {
  readonly name: string
  readonly defaultExecutionTimeoutMs: number
  private readonly bin: string
  private readonly anthropicBaseUrl: string | null
  private readonly hostedSafeConnectorTools: string[]
  private readonly hostedSkills: boolean
  private readonly fullAccount: boolean
  private readonly prefix: string
  private readonly spawner: Spawner

  constructor(opts: ClaudeBackendOptions) {
    this.name = opts.harness ?? 'claude'
    this.defaultExecutionTimeoutMs = opts.timeoutMs
    this.bin = opts.bin
    this.anthropicBaseUrl = opts.anthropicBaseUrl ?? null
    this.hostedSafeConnectorTools = opts.hostedSafeConnectorTools ?? []
    this.hostedSkills = opts.hostedSkills ?? false
    this.fullAccount = opts.fullAccount ?? false
    this.prefix = `${this.name}/`
    this.spawner = opts.spawner ?? scopedHostSpawner
  }

  matches(model: string): boolean {
    const m = model.toLowerCase()
    return m === this.name || m.startsWith(this.prefix)
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    return versionHealth(this.name, this.bin, this.spawner, this.anthropicBaseUrl ? `via ${this.anthropicBaseUrl}` : undefined, signal)
  }

  async *chat(
    req: ChatRequest,
    session: SessionRecord | null,
    signal: AbortSignal,
  ): AsyncIterable<ChatDelta> {
    const mode: BridgeMode = req.mode ?? 'byob'
    const cwd = resolveSpawnerCwd(this.spawner, req.cwd ?? session?.cwd ?? undefined)

    // hosted-sandboxed requires the sandbox launcher which is a separate
    // code path (src/sandbox.ts, not yet landed). Fail loud until that's
    // wired up so we never quietly run untrusted prompts on the bare VM.
    if (mode === 'hosted-sandboxed') {
      throw new ModeNotSupportedError(
        this.name,
        mode,
        'sandbox launcher not yet wired — use byob or hosted-safe',
      )
    }

    // Two transport modes for sending the user message to claude-code-cli:
    //
    //   1. `-p <text>` ARGV — claude-code's "single-shot text" mode.
    //      Single non-interactive turn. Forced to produce an output
    //      and exit. PREFERRED.
    //
    //   2. `--input-format stream-json` STDIN — claude-code's
    //      "interactive agent loop" mode. FALLBACK only, used when
    //      the user text overflows the argv-per-string limit.
    //
    // We use argv when the user-message string fits the kernel's
    // per-arg limit (MAX_ARG_STRLEN = 128 KiB). Fall back to stdin
    // when it overflows. System content (agent profile preamble,
    // JSON-mode directive, etc.) goes through --append-system-prompt
    // regardless of which user-message transport is chosen — see
    // buildArgs/composeStdinInput.
    // Validate and apply the profile before allocating request-scoped MCP
    // files. A rejected plan must never strand a config containing secrets.
    //
    // Ordered before composeStdinInput because the profile's additive prompt is
    // part of the system content whose size decides argv-vs-stdin. Composing
    // stdin against a smaller block than buildArgs will emit lets the two
    // disagree at the cap, and the disagreement drops the system content from
    // BOTH transports rather than degrading it into the user message.
    const appliedReasoningEffort = nativeReasoningControl(
      'claude-code',
      resolveRequestedReasoningEffort(req, session),
    )
    const provisioned = provisionProfileWorkspace(
      req,
      session,
      'claude-code',
      cwd,
      profileExecutionIdentity(req, session, 'claude-code', appliedReasoningEffort),
    )
    const profilePrompt = {
      ...(provisioned.systemPrompt === undefined
        ? {}
        : { systemPrompt: provisioned.systemPrompt }),
      ...(provisioned.appendSystemPrompt === undefined
        ? {}
        : { appendSystemPrompt: provisioned.appendSystemPrompt }),
    }

    const stdinInput = this.composeStdinInput(req, session, profilePrompt)
    const userText = stdinInput.messages[0]?.content ?? ''
    const PROMPT_ARGV_LIMIT = 120 * 1024
    const userFitsInArgv = Buffer.byteLength(userText, 'utf8') <= PROMPT_ARGV_LIMIT

    // Materialize MCP servers (if any) into a temp config file BEFORE
    // building args — buildArgs needs the path. Tracked so we can clean
    // up the temp dir after the subprocess exits.
    //
    // One MCP authority reaches this point: profile MCP for an exact profile,
    // otherwise body/header MCP. `resolveMcpServers` refuses mixed channels.
    const mcpMaterialized = writeMcpConfigFile(
      resolveMcpServers(req, session),
    )
    // Under an fs-jail the fresh tmpfs over /tmp hides this host-/tmp config;
    // expose its dir read-only so the confined claude can still read the
    // `--mcp-config` path. Same idiom as kimi/opencode. Measured without it:
    // `claude exited 1: Invalid MCP configuration: MCP config file not found`.
    if (mcpMaterialized) {
      registerJailReadable(req.jailSpec, dirname(mcpMaterialized.configPath))
    }
    const args = this.buildArgs(req, session, mode, mcpMaterialized, {
      userTextForArgv: userFitsInArgv ? userText : undefined,
      profilePrompt,
    })
    // Claude always lets Read open the working directory, so a skills turn
    // runs in an empty one instead of the bridge's own (/app) tree.
    const skillsCwd = this.ambientAccess(req, session, mode, mcpMaterialized) === 'hosted-skills'
      ? emptySkillsCwd(req.session_id)
      : undefined
    if (skillsCwd) registerJailReadable(req.jailSpec, skillsCwd.dir)
    const turnCwd = skillsCwd?.dir ?? cwd
    const removeSkillsCwd = (): void => {
      if (skillsCwd?.removeAfterTurn) rmSync(skillsCwd.dir, { recursive: true, force: true })
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    if (this.anthropicBaseUrl) {
      childEnv.ANTHROPIC_BASE_URL = this.anthropicBaseUrl
    }

    // Claude skips pending ambient MCP connections when argv mode starts at
    // EOF. Keep an empty pipe open for connector turns until native process
    // exit; strict argv turns still ignore stdin and NDJSON turns write below.
    const keepConnectorStdinOpen = !args.includes('--strict-mcp-config')
    Object.assign(childEnv, provisioned.env)
    // Auto-memory lives in the host user's `~/.claude/projects/<cwd>/memory`
    // and is injected whatever `--setting-sources` says, so notes the host, or
    // an earlier profile in the same directory, wrote there would reach every
    // later turn. Set after the plan env: it is host state, never profile input.
    childEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    args.push(...provisioned.flags)
    let spawned: Awaited<ReturnType<Spawner>>
    try {
      await admitNativeSubscription(req, { env: childEnv, args, flags: args,
        cwd: turnCwd ?? process.cwd(), model: req.model, executor: this.spawner.executionEnvironment })
      spawned = await this.spawner(this.bin, args, {
        stdio: userFitsInArgv && !keepConnectorStdinOpen ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
        cwd: turnCwd,
        env: childEnv,
        ...(req.session_id ? { sessionId: req.session_id } : {}),
        ...(req.jailSpec ? { jail: req.jailSpec } : {}),
        ...(req.childLineage ? { lineageEnv: req.childLineage } : {}),
        ...(req.acquireDeadlineMs !== undefined ? { acquireDeadlineMs: req.acquireDeadlineMs } : {}),
        ...(req.admissionClass ? { admissionClass: req.admissionClass } : {}),
      })
    } catch (error) {
      mcpMaterialized?.cleanup()
      removeSkillsCwd()
      throw error
    }
    const child = spawned.child
    const releaseSpawner = spawned.release

    // The spawner registers a synchronous 'error' listener so the spawn
    // failure event doesn't crash the process before our own listener
    // can attach. We consult the captured value here (and double-attach
    // for safety against future spawner refactors).
    let spawnErrorMessage = ''
    child.on('error', (err) => { spawnErrorMessage = err.message })
    const earlySpawnError = spawned.spawnError?.()
    if (earlySpawnError) spawnErrorMessage = earlySpawnError.message

    // Tear down the whole process group (claude + every MCP/tool fork
    // it owns). See backends/opencode.ts for rationale.
    const onAbort = (): void => { void terminateSpawned(spawned) }
    signal.addEventListener('abort', onAbort, { once: true })

    let emittedAnyToolCall = false
    try {
      let internalSessionId: string | undefined
      let terminal: ClaudeStreamResult | undefined
      const observations = new Set<string>()
      let sawError: string | undefined
      let rateLimitRejected = false
      let usage: ChatDelta['usage']
      const stderr = new BoundedDiagnosticBuffer()
      child.stderr?.on('data', (b) => { stderr.append(b) })

      if (spawnErrorMessage) {
        throw new BackendError(`claude spawn failed: ${spawnErrorMessage}`, 'upstream')
      }
      if (!child.stdout) {
        throw new BackendError('claude subprocess has no stdout pipe', 'upstream')
      }

      // Stdin-mode fallback path: write the NDJSON-framed user
      // message and close stdin so claude sees EOF. Argv-mode (the
      // default fast path) carries the user text via `-p <text>`. The empty
      // connector pipe stays open so ambient MCP initialization can finish.
      if (!userFitsInArgv) {
        if (!child.stdin) {
          throw new BackendError('claude subprocess has no stdin pipe', 'upstream')
        }
        const writeResult = await writeStdinPayload(child.stdin, stdinInput.messages)
        if (!writeResult.ok) {
          throw new BackendError(`claude stdin write failed: ${writeResult.error}`, 'upstream')
        }
      }
      // Mirrors kimi/opencode (commits 9691568 / 20023c2): without a
      // keepalive heartbeat, an upstream proxy can drop the SSE socket
      // during long internal-think pauses when claude-code emits no
      // stdout for >30s (stream-json is buffered). The progress event
      // becomes a `keepalive` ChatDelta that the SSE writer renders as
      // an `: keepalive` comment.
      const progressIntervalMs = Math.max(10, Number(process.env.CLAUDE_PROGRESS_MS ?? 30_000))
      for await (const event of readProcessLines({ child, stdout: child.stdout, progressIntervalMs })) {
        if (event.kind === 'progress') {
          yield { keepalive: { source: 'claude', elapsedMs: event.elapsedMs } }
          continue
        }
        if (event.kind !== 'line') continue
        const line = event.line
        if (!line.trim()) continue
        let msg: ClaudeStreamLine
        try {
          msg = JSON.parse(line) as ClaudeStreamLine
        } catch {
          continue
        }

        if (msg.type === 'system' && (msg as ClaudeStreamInit).subtype === 'init') {
          internalSessionId = (msg as ClaudeStreamInit).session_id
          // Retain the provider identity even when the process fails before its result.
          yield { internal_session_id: internalSessionId }
          continue
        }

        if (msg.type === 'assistant') {
          const a = msg as ClaudeStreamAssistant
          const model = a.message?.model
          const observation = JSON.stringify([a.message?.id, model])
          if (!a.isApiErrorMessage && typeof model === 'string' && model.trim() && model !== '<synthetic>' && !observations.has(observation)) {
            observations.add(observation)
            yield { model, provider_models: [model] }
          }
          const content = a.message?.content ?? []
          for (const block of content) {
            if (block.type === 'text') {
              yield { content: block.text }
            } else if (block.type === 'tool_use') {
              // claude-code-cli emits `tool_use` for its own built-in
              // tools (Read, Bash, Edit, ToolSearch, ...) and for any
              // MCP server tools loaded via --mcp-config. Surface them
              // to the caller as OpenAI tool_calls — that IS the
              // contract for callers that registered MCP servers and
              // want the model's tool surface visible.
              yield {
                tool_calls: [{
                  id: block.id,
                  name: block.name,
                  arguments: JSON.stringify(block.input ?? {}),
                }],
              }
              emittedAnyToolCall = true
            }
          }
          continue
        }

        if (msg.type === 'rate_limit_event') {
          const event = msg as { rate_limit_info?: { status?: unknown } }
          if (event.rate_limit_info?.status === 'rejected') rateLimitRejected = true
          continue
        }

        if (msg.type === 'error') {
          const error = msg as { message?: string; error?: { message?: string } }
          sawError ??= sanitizeUpstreamErrorDetail(error.error?.message ?? error.message)
          continue
        }
        if (msg.type === 'result') {
          const result = msg as ClaudeStreamResult
          terminal = result
          usage = claudeResultUsage(result) ?? usage
          if (result.is_error || result.subtype !== 'success')
            sawError ??= sanitizeUpstreamErrorDetail(result.result)
          // The native result is provisional. Continue parsing trailing usage and errors.
          continue
        }
      }

      const exit = await waitForProcessClose(child)
      if (usage) yield { usage }

      if (signal.aborted) {
        yield { finish_reason: 'error', internal_session_id: internalSessionId }
        return
      }

      // A structured provider rejection explains the native error even when the
      // CLI exits 1 without useful stderr. A later successful result can recover.
      if (rateLimitRejected && exit.signal === null && (terminal?.is_error || exit.code !== 0)) {
        throwHarnessFailure({ type: 'rate_limit_error', message: 'Claude usage limit reached' })
      }
      await assertSuccessfulHarnessExit(spawned, 'claude', () => stderr.render())
      if (sawError) throw new BackendError(`claude upstream error: ${sawError}`, 'upstream')
      if (terminal) {
        yield {
          finish_reason: emittedAnyToolCall ? 'tool_calls' : 'stop',
          ...(typeof terminal.result === 'string' ? { final_text: terminal.result } : {}),
          internal_session_id: terminal.session_id ?? internalSessionId,
        }
        return
      }

      // Claude Code ends every stream-json turn with a `result` event, success or
      // failure, so a stream without one is a truncated turn whatever the exit
      // status. Reporting it as `stop` let a client record a turn that ended on an
      // unanswered tool_use as complete.
      throw new BackendError(
        `claude exited 0 without its result event, so the turn is incomplete: ${stderr.render(300)}`,
        'upstream',
      )
    } finally {
      signal.removeEventListener('abort', onAbort)
      // Always tear down the whole subtree before releasing the slot.
      // Reaps MCP servers and tool sub-processes claude spawned. Pre-fix
      // this was `child.kill('SIGTERM')` which leaked grand-children.
      await terminateSpawned(spawned)
      releaseSpawner()
      mcpMaterialized?.cleanup()
      removeSkillsCwd()
    }
  }

  /**
   * Which ambient account surface a turn gets beyond its own request.
   *
   *   connectors     hosted-safe, operator connector allowlist only
   *   hosted-skills  hosted-safe plus the seat's synced claude.ai skills
   *   full           byob with the seat's whole account
   *
   * Request MCP and agent profiles keep a turn strict: the caller then owns
   * its whole tool surface.
   */
  private ambientAccess(
    req: ChatRequest,
    session: SessionRecord | null,
    mode: BridgeMode,
    mcp: { configPath: string } | null | undefined,
  ): 'connectors' | 'hosted-skills' | 'full' | null {
    if (req.agent_profile || session?.metadata?.agent_profile) return null
    if (mode === 'byob') return this.fullAccount ? 'full' : null
    if (mode !== 'hosted-safe' || mcp) return null
    if (this.hostedSkills) return 'hosted-skills'
    return this.hostedSafeConnectorTools.length > 0 ? 'connectors' : null
  }

  /**
   * Build the argv for `claude -p …`. Extracted so tests can verify
   * flag composition (json-mode, hosted-safe, resume, model) without
   * spawning a real subprocess.
   *
   * Non-native JSON mode is honored via `--append-system-prompt` — a
   * real Claude Code flag that cleanly layers the directive on top of
   * the user prompt without mutating it. Content may still arrive
   * fenced; callers should keep fence-stripping as a fallback.
   */
  buildArgs(
    req: ChatRequest,
    session: SessionRecord | null,
    mode: BridgeMode,
    mcp?: MaterializedMcpConfig | null,
    opts?: {
      userTextForArgv?: string
      /** Prompt intents the profile plan carries, each bound to its own flag below. */
      profilePrompt?: { systemPrompt?: string; appendSystemPrompt?: string }
    },
  ): string[] {
    // Two transport modes — see chat() for the rationale:
    //   - argv (`-p <text>`):       single-shot text mode. Used when user
    //                               text fits MAX_ARG_STRLEN.
    //   - stdin (--input-format=stream-json): interactive agent-loop mode.
    //                               Fallback for oversized user text.
    const argvMode = opts?.userTextForArgv !== undefined
    const args = argvMode
      ? ['-p', opts!.userTextForArgv!, '--output-format', 'stream-json', '--verbose']
      : ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    const effort = nativeReasoningControl('claude-code', resolveRequestedReasoningEffort(req, session))
    if (effort) args.push('--effort', effort)

    // agent_profile.prompt.systemPrompt REPLACES claude-code's own system
    // prompt, so it goes to `--system-prompt` and nowhere else. Folding it in
    // with the additive block below (which this code used to do) left the
    // 27,673-byte built-in prompt on the wire while the caller believed it was
    // deleted — verified against claude-code 2.1.222: `--system-prompt` drops
    // the built-in prompt, `--append-system-prompt` keeps it.
    if (opts?.profilePrompt?.systemPrompt !== undefined) {
      args.push('--system-prompt', opts.profilePrompt.systemPrompt)
    }

    // Fold every ADDITIVE system source into ONE --append-system-prompt.
    // One, not several: claude-code-cli takes the LAST occurrence of the flag
    // and silently discards earlier ones (verified on the wire — two
    // --append-system-prompt values arrive as only the second), so a second
    // occurrence would drop whichever source lost the race. Sources, in the
    // order they compose:
    //   1. agent_profile.prompt.appendSystemPrompt — the profile's own
    //      addition, which is session-level configuration
    //   2. Caller's role:'system' messages (AI SDK sends them this way)
    //   3. Profile surface summary (skills/MCP/resources/permissions)
    //   4. JSON-mode directive (when responseFormat: json_object), last so
    //      nothing above can restate the output contract after it
    //
    // Why not stdin: an earlier version of this code flattened the
    // whole messages[] array (including role:'system') with `[role]`
    // tags and piped it through stdin. claude-code-cli reads
    // `[system] You are a security auditor...` as user-supplied
    // content that's trying to impersonate a system instruction —
    // its prompt-injection heuristic refuses to execute the request
    // and replies with a refusal explanation instead of invoking
    // any tools. Observed across multiple audit-bench coord runs:
    // 36-minute trials, zero tool calls, finish_reason=stop.
    //
    // The argv limit is MAX_ARG_STRLEN = 128 KiB per argument; we
    // cap at 120 KiB for headroom. When system content overflows
    // the cap, composeStdinInput's fallback wraps it into the user
    // message — degraded (may trip injection heuristics) but the
    // spawn still succeeds, which beats spawn E2BIG.
    const systemMessages = (req.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => contentToText(m.content))
      .filter((s) => s.length > 0)
    const systemBlocks = [
      opts?.profilePrompt?.appendSystemPrompt ?? null,
      ...systemMessages,
      renderLocalHarnessProfilePreamble(resolveAgentProfile(req, session)),
      wantsJsonObject(req) ? JSON_MODE_DIRECTIVE : null,
    ].filter((value): value is string => Boolean(value))
    if (systemBlocks.length > 0) {
      const merged = systemBlocks.join('\n\n')
      const APPEND_LIMIT = 120 * 1024
      if (Buffer.byteLength(merged, 'utf8') <= APPEND_LIMIT) {
        args.push('--append-system-prompt', merged)
      }
    }

    // MCP wiring — the canonical custom-tool surface. A profile-less request
    // may pass body/header MCP; an exact profile uses `agent_profile.mcp` and
    // rejects that second channel. Claude receives the selected set through
    // `--mcp-config <path>`, with its tools auto-allowed in byob mode.
    //
    // Only an operator-enabled hosted-safe turn without request MCP may
    // discover ambient connectors. Request-scoped and byob turns stay strict.
    // Custom tools come in via MCP — NOT via the OpenAI `tools[]`
    // emulation field. With MCP the caller's tools appear in
    // claude-code's native tool registry alongside Bash/Read/etc. and
    // get first-class calling semantics.
    if (mcp) args.push('--mcp-config', mcp.configPath)
    const ambient = this.ambientAccess(req, session, mode, mcp)
    const connectorMode = ambient === 'connectors' || ambient === 'hosted-skills'
    if (ambient === 'connectors') {
      args.push('--allowedTools', this.hostedSafeConnectorTools.join(','))
      // Remove native Read/Glob/Grep too, which permission modes auto-allow.
      args.push('--tools', '')
    } else if (ambient === 'hosted-skills') {
      // Synced claude.ai skills live under the config dir. Only Skill and Read
      // are registered; Read is allowed inside the skills dir (the empty turn
      // cwd covers Claude's own working-dir allowance).
      const configDir = seatConfigDir()
      const skillsDir = realSkillsDir(configDir)
      const allowed = [...this.hostedSafeConnectorTools, 'Skill', `Read(/${skillsDir}/**)`]
      args.push('--allowedTools', allowed.join(','))
      args.push('--tools', 'Skill,Read')
      // Flag settings outrank the seat's user layer: no hooks, Read denied
      // beside the skills dir, and no tool a skill pre-approves beyond the
      // allowlist (deny beats a skill's allowed-tools grant).
      args.push('--settings', JSON.stringify({
        disableAllHooks: true,
        permissions: {
          deny: [
            ...readDenyRulesBeside(skillsDir, SEAT_SECRETS.map((name) => join(configDir, name))),
            ...skillGrantDenyRules(configDir, allowed),
          ],
        },
      }))
    } else if (ambient !== 'full') {
      args.push('--strict-mcp-config')
    }
    if (mcp && mode !== 'hosted-safe') {
      args.push('--allowedTools', buildMcpAllowList(mcp.serverNames))
    }

    // The host user's `~/.claude` layer never reaches a bridged turn; the
    // caller provides every context source it wants (profile, system
    // prompt, MCP servers, prompt content). See CLAUDE_SETTING_SOURCE_FLAGS
    // for why this is not `--bare`; chat() also turns off auto-memory.
    // Synced claude.ai skills load only with the `user` layer; on a dedicated
    // bridge seat that layer holds the account, not an operator's own config.
    args.push(...(ambient === 'hosted-skills' ? ['--setting-sources', 'user']
      : ambient === 'connectors' ? ['--setting-sources', '']
        : ambient === 'full' ? ['--setting-sources', 'user,project,local']
          : CLAUDE_SETTING_SOURCE_FLAGS))

    // Per-mode permission posture. Outside connector mode, native tools
    // (Bash/Read/Edit/etc.) stay enabled by design — the LLM should have full agentic
    // capability and pick the right tool (native or MCP-exposed) per
    // task. `--dangerously-skip-permissions` is the explicit ask:
    // full permissions, every tool, no interactive grant prompts.
    //
    // The "easily swappable with a real sandbox" property holds: when
    // the caller flips harness=sandbox, the same mcp config flows
    // through TCloudSandbox's AgentProfile.mcp slot and the
    // sandbox-host enforces isolation at the VM layer.
    if (mode === 'hosted-safe') {
      args.push(
        // Real CLI 2.1.332: plan blocks allowed mutating MCP tools.
        // dontAsk runs allowlisted tools and denies unlisted read/write tools.
        '--permission-mode', connectorMode ? 'dontAsk' : 'plan',
        '--disallowed-tools', 'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch',
      )
    } else if (mode === 'byob') {
      args.push('--dangerously-skip-permissions')
    }

    if (session?.internalId) {
      args.push('--resume', session.internalId)
    }

    // The canonical wire id is `<harness>/<provider>/<model>` (agent-runtime's
    // profileBridgeWireModel), and anthropic is claude-code's only provider —
    // the CLI's --model takes the bare model id, so the provider segment is
    // stripped here. Any OTHER provider segment passes through untouched and
    // fails loud in the CLI rather than being silently reinterpreted.
    const modelArg = this.extractModel(req.model)?.replace(/^anthropic\//u, '') ?? null
    if (modelArg) {
      args.push('--model', modelArg)
    }

    return args
  }

  private flattenPrompt(messages: ChatRequest['messages']): string {
    if (messages.length === 1) return contentToText(messages[0]?.content ?? '')
    return messages.map((m) => `[${m.role}] ${contentToText(m.content)}`).join('\n\n')
  }

  /**
   * Compose the stdin payload for `--input-format stream-json`.
   *
   * Default path: stdin carries ONLY user-side content (current turn
   * + multi-turn history). All system content — agent profile
   * preamble, JSON-mode directive — goes through
   * `--append-system-prompt` in argv because claude-code-cli applies
   * it as a real system slot. Folding system content into a synthetic
   * `[SYSTEM INSTRUCTIONS]` user-side wrapper trips the model's
   * prompt-injection heuristic and it refuses to call tools.
   *
   * Fallback path (very rare): when system content exceeds the argv
   * `--append-system-prompt` size cap (~120 KiB), `buildArgs` skips
   * the flag and we wrap the system blocks into the user message
   * here. The model may treat it as injection (degraded behavior)
   * but the spawn still succeeds — better than `spawn E2BIG`.
   *
   * Multi-turn `messages[]` arrays serialize as one user message per
   * element with `[role]` tags so tool-result content (role: 'tool')
   * stays identifiable to the model.
   */
  composeStdinInput(
    req: ChatRequest,
    session: SessionRecord | null,
    profilePrompt?: { systemPrompt?: string; appendSystemPrompt?: string },
  ): { messages: Array<{ role: 'user'; content: string }> } {
    const systemMessages = (req.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => contentToText(m.content))
      .filter((s) => s.length > 0)
    // Mirrors buildArgs's additive block exactly, including the profile's
    // addition and its leading position — this function's only job is to
    // predict whether that block fits argv, and a different block predicts the
    // wrong answer. `profilePrompt.systemPrompt` is deliberately absent: it
    // rides `--system-prompt`, which has no interaction with this cap and must
    // never be wrapped into user content, where it would stop replacing
    // anything.
    const systemBlocks = [
      profilePrompt?.appendSystemPrompt ?? null,
      ...systemMessages,
      renderLocalHarnessProfilePreamble(resolveAgentProfile(req, session)),
      wantsJsonObject(req) ? JSON_MODE_DIRECTIVE : null,
    ].filter((value): value is string => Boolean(value))

    // Flatten only the non-system messages. `[role]` tags on user /
    // assistant / tool messages are fine (claude-code-cli expects
    // some conversation structure); only `[system]` tags trip the
    // injection heuristic, and we route those to argv above.
    const nonSystemMessages = (req.messages ?? []).filter((m) => m.role !== 'system')
    const userText = this.flattenPrompt(nonSystemMessages)

    // Mirror of `buildArgs`'s decision: if system content fits the
    // argv cap, it lives in --append-system-prompt and stdin gets
    // ONLY userText. Otherwise wrap (fallback). Keep the threshold
    // in lock-step with `APPEND_LIMIT` in buildArgs.
    const APPEND_LIMIT = 120 * 1024
    const systemMerged = systemBlocks.join('\n\n')
    const systemFitsInArgv = systemBlocks.length === 0
      || Buffer.byteLength(systemMerged, 'utf8') <= APPEND_LIMIT
    const content = systemFitsInArgv
      ? userText
      : `[SYSTEM INSTRUCTIONS]\n${systemMerged}\n\n[USER]\n${userText}`

    return { messages: [{ role: 'user', content }] }
  }

  /**
   * Parse `claude/sonnet` → `sonnet`, `claude` (bare) → null (default
   * model). Claude Code accepts short aliases and full version ids; we
   * pass whatever the caller wrote through unchanged.
   */
  private extractModel(fullModel: string): string | null {
    if (fullModel.toLowerCase() === this.name) return null
    if (fullModel.startsWith(this.prefix)) {
      const rest = fullModel.slice(this.prefix.length)
      return rest.length > 0 ? rest : null
    }
    return null
  }
}
