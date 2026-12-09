import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ClaudeBackend } from '../src/backends/claude.js'
import { createLocalBackend } from '../src/backends/local.js'
import type { ChatRequest } from '../src/backends/types.js'
import { loadConfig } from '../src/config.js'
import type { Spawner } from '../src/executors/types.js'

const req: ChatRequest = { model: 'claude/sonnet', messages: [{ role: 'user', content: 'test' }] }
const profileReq: ChatRequest = { ...req, agent_profile: { name: 'p', tools: { Read: true } } }
const connectors = ['mcp__claude_ai_Slack__*']
const skillsRead = `Read(/${join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills')}/**)`

function backend(opts: { tools?: string[]; skills?: boolean; full?: boolean } = {}): ClaudeBackend {
  return new ClaudeBackend({ bin: 'claude', timeoutMs: 1000, hostedSafeConnectorTools: opts.tools ?? [],
    hostedSkills: opts.skills ?? false, fullAccount: opts.full ?? false })
}
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}

describe('Claude account access flags', () => {
  it('defaults both flags off and parses on/off values', () => {
    expect(loadConfig({})).toMatchObject({ claudeHostedSkills: false, claudeFullAccount: false })
    expect(loadConfig({ BRIDGE_CLAUDE_HOSTED_SKILLS: '1', BRIDGE_CLAUDE_FULL_ACCOUNT: 'true' }))
      .toMatchObject({ claudeHostedSkills: true, claudeFullAccount: true })
  })
  it.each(['BRIDGE_CLAUDE_HOSTED_SKILLS', 'BRIDGE_CLAUDE_FULL_ACCOUNT'])('rejects junk in %s', (name) => {
    expect(() => loadConfig({ [name]: 'maybe' })).toThrow(name)
  })
  it('wires the flags into the native Claude backend', () => {
    const config = loadConfig({ BRIDGE_CLAUDE_HOSTED_SKILLS: 'on' })
    const args = (createLocalBackend(config, 'claude') as ClaudeBackend).buildArgs(req, null, 'hosted-safe')
    expect(flag(args, '--tools')).toBe('Skill,Read')
  })
})

describe('Claude account access argv', () => {
  it('leaves argv unchanged with both flags off', () => {
    expect(backend({ tools: connectors }).buildArgs(req, null, 'hosted-safe'))
      .toEqual(backend({ tools: connectors, full: true }).buildArgs(req, null, 'hosted-safe'))
    const byob = backend().buildArgs(req, null, 'byob')
    expect(byob).toContain('--strict-mcp-config')
    expect(flag(byob, '--setting-sources')).toBe('project,local')
    const safe = backend({ tools: connectors }).buildArgs(req, null, 'hosted-safe')
    expect(flag(safe, '--tools')).toBe('')
    expect(flag(safe, '--setting-sources')).toBe('')
    expect(flag(safe, '--allowedTools')).toBe(connectors.join(','))
  })

  it('adds skills to hosted-safe turns without widening shell, write or web', () => {
    const args = backend({ tools: connectors, skills: true }).buildArgs(req, null, 'hosted-safe')
    expect(flag(args, '--tools')).toBe('Skill,Read')
    expect(flag(args, '--setting-sources')).toBe('user')
    expect(flag(args, '--allowedTools')).toBe([...connectors, 'Skill', skillsRead].join(','))
    expect(flag(args, '--permission-mode')).toBe('dontAsk')
    expect(flag(args, '--disallowed-tools')).toBe('Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch')
    expect(args).not.toContain('--strict-mcp-config')
  })

  it('enables hosted skills even without a connector allowlist', () => {
    const args = backend({ skills: true }).buildArgs(req, null, 'hosted-safe')
    expect(flag(args, '--allowedTools')).toBe(['Skill', skillsRead].join(','))
  })

  it('keeps hosted-safe profile turns isolated with skills on', () => {
    const args = backend({ tools: connectors, skills: true }).buildArgs(profileReq, null, 'hosted-safe')
    expect(args).toContain('--strict-mcp-config')
    expect(flag(args, '--setting-sources')).toBe('project,local')
  })

  it('opens byob turns to the full account', () => {
    const args = backend({ full: true }).buildArgs(req, null, 'byob')
    expect(args).not.toContain('--strict-mcp-config')
    expect(flag(args, '--setting-sources')).toBe('user,project,local')
    expect(args).toContain('--dangerously-skip-permissions')
  })

  it('keeps byob profile turns isolated with full account on', () => {
    const args = backend({ full: true }).buildArgs(profileReq, null, 'byob')
    expect(args).toContain('--strict-mcp-config')
    expect(flag(args, '--setting-sources')).toBe('project,local')
  })

  it('does not change hosted-safe turns with full account on', () => {
    expect(backend({ tools: connectors, full: true }).buildArgs(req, null, 'hosted-safe'))
      .toEqual(backend({ tools: connectors }).buildArgs(req, null, 'hosted-safe'))
  })
})

describe('Claude hosted skills working directory', () => {
  it('runs in a fresh empty directory that is removed after the turn', async () => {
    const seen: { cwd?: string; entries?: string[]; stdin?: unknown } = {}
    const spawner: Spawner = async (_bin, _args, options) => {
      seen.cwd = String(options.cwd)
      seen.entries = readdirSync(seen.cwd)
      seen.stdin = Array.isArray(options.stdio) ? options.stdio[0] : options.stdio
      const script = `console.log(JSON.stringify({type:'result',subtype:'success',session_id:'s',is_error:false,result:'ok'}))`
      return { child: spawn(process.execPath, ['-e', script], { cwd: options.cwd, stdio: options.stdio }), release() {}, spawnError: () => null }
    }
    const b = new ClaudeBackend({ bin: 'claude', timeoutMs: 5000, spawner, hostedSkills: true })
    for await (const _ of b.chat({ ...req, mode: 'hosted-safe' }, null, new AbortController().signal)) { /* drain */ }
    expect(seen.cwd).not.toBe(process.cwd())
    expect(seen.entries).toEqual([])
    expect(seen.stdin).toBe('pipe')
    expect(existsSync(seen.cwd!)).toBe(false)
  })
})
