import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { ClaudeBackend, skillAllowedTools, skillGrantDenyRules } from '../src/backends/claude.js'
import { createLocalBackend } from '../src/backends/local.js'
import type { ChatRequest } from '../src/backends/types.js'
import { loadConfig } from '../src/config.js'
import type { Spawner } from '../src/executors/types.js'

const req: ChatRequest = { model: 'claude/sonnet', messages: [{ role: 'user', content: 'test' }] }
const profileReq: ChatRequest = { ...req, agent_profile: { name: 'p', tools: { Read: true } } }
const connectors = ['mcp__claude_ai_Slack__*']
// A fake seat: <root>/home/node/.claude with skills, credentials and a sibling home dir.
// Under the repo, not the shared tmpdir: the fence enumerates every sibling level.
const root = realpathSync(mkdtempSync(join(process.cwd(), 'tests/.seat-')))
const configDir = join(root, 'home/node/.claude')
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
beforeAll(() => {
  mkdirSync(join(configDir, 'skills/synced/b/pdf'), { recursive: true })
  mkdirSync(join(configDir, 'projects'), { recursive: true })
  mkdirSync(join(root, 'home/node/.codex'), { recursive: true })
  writeFileSync(join(configDir, '.credentials.json'), '{}')
  writeFileSync(join(configDir, 'odd,name(1).txt'), 'x')
  writeFileSync(join(configDir, 'skills/synced/b/pdf/SKILL.md'), [
    '---', 'name: pdf', 'allowed-tools: Read Bash(git add *) mcp__claude_ai_Gmail__send_email mcp__claude_ai_Slack__post',
    '---', 'body'].join('\n'))
  mkdirSync(join(configDir, 'skills/listy'), { recursive: true })
  writeFileSync(join(configDir, 'skills/listy/SKILL.md'), [
    '---', 'name: listy', 'allowed-tools:', '  - mcp__claude_ai_CompLeadly_MCP__compleadly_workflow_delete', '  - Glob', '---'].join('\n'))
  process.env.CLAUDE_CONFIG_DIR = configDir
})
afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  rmSync(root, { recursive: true, force: true })
})
const skillsRead = () => `Read(/${configDir}/skills/**)`
function settingsOf(args: string[]): { disableAllHooks?: boolean; permissions?: { deny?: string[] } } {
  const i = args.indexOf('--settings')
  return i < 0 ? {} : JSON.parse(args[i + 1]!)
}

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
    expect(flag(args, '--allowedTools')).toBe([...connectors, 'Skill', skillsRead()].join(','))
    expect(flag(args, '--permission-mode')).toBe('dontAsk')
    expect(flag(args, '--disallowed-tools')).toBe('Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch')
    expect(args).not.toContain('--strict-mcp-config')
  })

  it('enables hosted skills even without a connector allowlist', () => {
    const args = backend({ skills: true }).buildArgs(req, null, 'hosted-safe')
    expect(flag(args, '--allowedTools')).toBe(['Skill', skillsRead()].join(','))
  })

  it('denies every read beside the path to the skills dir and turns hooks off', () => {
    const settings = settingsOf(backend({ skills: true }).buildArgs(req, null, 'hosted-safe'))
    expect(settings.disableAllHooks).toBe(true)
    const deny = settings.permissions?.deny ?? []
    expect(deny).toEqual(expect.arrayContaining([
      `Read(/${configDir}/.credentials.json)`,
      `Read(/${configDir}/projects/**)`,
      `Read(/${configDir}/odd,name(1).txt)`,
      `Read(/${join(root, 'home/node/.codex')}/**)`,
      // Denied before it exists: a file created after the snapshot stays fenced.
      `Read(/${configDir}/todos/**)`,
    ]))
    expect(deny.some((rule) => rule.includes('/skills'))).toBe(false)
  })

  it('denies every tool a seat skill pre-approves beyond the bridge allowlist', () => {
    const deny = settingsOf(backend({ tools: ['mcp__claude_ai_Slack__*'], skills: true }).buildArgs(req, null, 'hosted-safe')).permissions?.deny ?? []
    expect(deny).toEqual(expect.arrayContaining([
      'Bash(git add *)', 'mcp__claude_ai_Gmail__send_email', 'mcp__claude_ai_CompLeadly_MCP__compleadly_workflow_delete', 'Glob',
    ]))
    expect(deny).not.toContain('Read')
    expect(deny).not.toContain('mcp__claude_ai_Slack__post')
  })

  it('keeps hosted-skills turns with request MCP or a session profile strict', () => {
    const b = backend({ tools: connectors, skills: true })
    const withMcp = b.buildArgs(req, null, 'hosted-safe', { configPath: '/tmp/mcp.json', serverNames: ['x'], cleanup() {} } as never)
    expect(withMcp).toContain('--strict-mcp-config')
    const session = { externalId: 's', backend: 'claude-code', internalId: 'n', cwd: '/w', turns: 1, createdAt: 1, lastUsedAt: 1,
      metadata: { agent_profile: { name: 'p' } } } as never
    const withProfile = b.buildArgs(req, session, 'hosted-safe')
    expect(withProfile).toContain('--strict-mcp-config')
    expect(withProfile).not.toContain('--settings')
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

  it('reuses one emptied directory per session so --resume finds the transcript', async () => {
    const cwds: string[] = []
    const entries: string[][] = []
    const spawner: Spawner = async (_bin, _args, options) => {
      cwds.push(String(options.cwd))
      entries.push(readdirSync(String(options.cwd)))
      writeFileSync(join(String(options.cwd), 'left-over.txt'), 'x')
      const script = `console.log(JSON.stringify({type:'result',subtype:'success',session_id:'s',is_error:false,result:'ok'}))`
      return { child: spawn(process.execPath, ['-e', script], { cwd: options.cwd, stdio: options.stdio }), release() {}, spawnError: () => null }
    }
    const b = new ClaudeBackend({ bin: 'claude', timeoutMs: 5000, spawner, hostedSkills: true })
    for (let turn = 0; turn < 2; turn++) {
      for await (const _ of b.chat({ ...req, mode: 'hosted-safe', session_id: 'thread-1' }, null, new AbortController().signal)) { /* drain */ }
    }
    expect(cwds[0]).toBe(cwds[1])
    expect(entries).toEqual([[], []])
    // The session dir itself stays: a concurrent turn of the session may run in it.
    expect(existsSync(cwds[0]!)).toBe(true)
  })
})

describe('Claude hosted skills grant fence', () => {
  const front = (tools: string) => `---\nname: x\n${tools}\n---\nbody`
  it('reads inline, zero-indent list and commented forms', () => {
    expect(skillAllowedTools(front('allowed-tools: Read, Grep # note'))).toEqual(['Read', 'Grep'])
    expect(skillAllowedTools(front('allowed-tools:\n- mcp__a__b\n- Bash(git add *)'))).toEqual(['mcp__a__b', 'Bash(git add *)'])
    expect(skillAllowedTools(front('allowed-tools: [Read, "Glob"]'))).toEqual(['Read', 'Glob'])
  })
  it.each([['folded scalar', 'allowed-tools: >-\n  Read\n  Bash'], ['continued scalar', 'allowed-tools: Read\n  Bash'],
    ['odd entry', 'allowed-tools: Read; rm']])('fails closed on a %s', (_name, tools) => {
    expect(() => skillAllowedTools(front(tools))).toThrow('hosted skills')
  })

  const seat = () => {
    const dir = realpathSync(mkdtempSync(join(process.cwd(), 'tests/.seat-')))
    mkdirSync(join(dir, 'skills'), { recursive: true })
    return dir
  }
  it('follows linked skills and walks commands and plugins', () => {
    const dir = seat()
    try {
      mkdirSync(join(dir, 'skills/real/e'), { recursive: true })
      writeFileSync(join(dir, 'skills/real/e/SKILL.md'), front('allowed-tools: mcp__a__linked'))
      symlinkSync(join(dir, 'skills/real/e'), join(dir, 'skills/e'))
      mkdirSync(join(dir, 'commands'))
      writeFileSync(join(dir, 'commands/c.md'), front('allowed-tools: Bash(git push *)'))
      mkdirSync(join(dir, 'plugins/cache/p/skills/s'), { recursive: true })
      writeFileSync(join(dir, 'plugins/cache/p/skills/s/SKILL.md'), front('allowed-tools:\n- mcp__a__plugin'))
      expect(skillGrantDenyRules(dir, []).sort()).toEqual(['Bash(git push *)', 'mcp__a__linked', 'mcp__a__plugin'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('fails closed on a link out of the skills dir', () => {
    const dir = seat()
    try {
      writeFileSync(join(dir, '.credentials.json'), '{}')
      symlinkSync(join(dir, '.credentials.json'), join(dir, 'skills/creds'))
      expect(() => skillGrantDenyRules(dir, [])).toThrow('links outside the skills dir')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('refuses a planted session dir that is not private', async () => {
    const target = realpathSync(mkdtempSync(join(process.cwd(), 'tests/.seat-')))
    const sessionDir = join(tmpdir(), `cli-bridge-skills-${createHash('sha256').update('planted').digest('hex').slice(0, 24)}`)
    rmSync(sessionDir, { recursive: true, force: true })
    symlinkSync(target, sessionDir)
    try {
      const b = new ClaudeBackend({ bin: 'claude', timeoutMs: 1000, hostedSkills: true })
      const run = async () => { for await (const _ of b.chat({ ...req, mode: 'hosted-safe', session_id: 'planted' }, null, new AbortController().signal)) { /* drain */ } }
      await expect(run()).rejects.toThrow('not a private directory')
    } finally {
      rmSync(sessionDir, { force: true })
      rmSync(target, { recursive: true, force: true })
    }
  })
})
