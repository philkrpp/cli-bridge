/**
 * MCP secret references resolved from the bridge's own environment.
 *
 * A caller names a credential with `{kind:'secret-ref', key}` instead of
 * sending it; the bridge resolves only keys the operator lists in
 * BRIDGE_MCP_SECRET_KEYS, only into MCP `env`/`headers`, never into argv.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { BackendRegistry } from '../src/backends/registry.js'
import { SessionStore } from '../src/sessions/store.js'
import { RunRegistry } from '../src/runs/registry.js'
import { mountChatCompletions } from '../src/routes/chat-completions.js'
import { resolveMcpServers } from '../src/backends/profile-mcp.js'
import type { Backend, ChatDelta, ChatRequest } from '../src/backends/types.js'
import type { SessionRecord } from '../src/sessions/store.js'

const KEY = 'TEST_MCP_AUTHORIZATION'
const VALUE = 'Bearer test-secret-value-0123456789abcdef'
const ref = (key = KEY) => ({ kind: 'secret-ref', key })

function request(server: Record<string, unknown>): ChatRequest {
  return {
    model: 'capture',
    messages: [{ role: 'user', content: 'hi' }],
    mcp: { mcpServers: { remote: server } },
  } as unknown as ChatRequest
}

const saved: Record<string, string | undefined> = {}
function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    delete saved[name]
  }
})

describe('resolveMcpServers — secret-ref from bridge env', () => {
  it('resolves an allowlisted header secret-ref to the bridge env value', () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', `OTHER, ${KEY}`)
    setEnv(KEY, VALUE)
    const specs = resolveMcpServers(request({
      type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: ref() },
    }), null)
    expect(specs?.remote?.headers).toEqual({ Authorization: VALUE })
  })

  it('resolves an allowlisted env secret-ref for a stdio server', () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', KEY)
    setEnv(KEY, VALUE)
    const specs = resolveMcpServers(request({
      type: 'stdio', command: 'node', env: { API_TOKEN: ref() },
    }), null)
    expect(specs?.remote?.env).toEqual({ API_TOKEN: VALUE })
  })

  it('refuses a key that is not allowlisted, naming the key and never a value', () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', 'SOMETHING_ELSE')
    setEnv(KEY, VALUE)
    const call = () => resolveMcpServers(request({
      type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: ref() },
    }), null)
    expect(call).toThrow(/BRIDGE_MCP_SECRET_KEYS/)
    expect(call).toThrow(new RegExp(KEY))
    try { call() } catch (error) { expect(String(error)).not.toContain(VALUE) }
  })

  it('refuses every secret-ref when no allowlist is configured', () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', undefined)
    setEnv(KEY, VALUE)
    expect(() => resolveMcpServers(request({
      type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: ref() },
    }), null)).toThrow(/secret-ref/)
  })

  it('refuses an allowlisted key whose bridge env value is unset', () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', KEY)
    setEnv(KEY, undefined)
    expect(() => resolveMcpServers(request({
      type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: ref() },
    }), null)).toThrow(/not set/)
  })

  it('never resolves a secret-ref into argv, even when allowlisted', () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', KEY)
    setEnv(KEY, VALUE)
    expect(() => resolveMcpServers(request({
      type: 'stdio', command: 'node', args: ['--token', ref()],
    }), null)).toThrow(/secret-ref/)
  })
})

class CapturingBackend implements Backend {
  readonly name = 'capture'
  public specs: ReturnType<typeof resolveMcpServers> = null
  public last: ChatRequest | null = null
  matches(model: string): boolean { return model === 'capture' }
  async health() { return { name: this.name, state: 'ready' as const } }
  async *chat(req: ChatRequest, session: SessionRecord | null): AsyncIterable<ChatDelta> {
    this.last = req
    this.specs = resolveMcpServers(req, session)
    yield { content: 'ok' }
    yield { finish_reason: 'stop' }
  }
}

describe('chat-completions route — header secret-ref', () => {
  let dir: string
  let sessions: SessionStore
  let app: Hono
  let backend: CapturingBackend

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-bridge-mcp-secret-'))
    sessions = new SessionStore(dir)
    backend = new CapturingBackend()
    app = new Hono()
    mountChatCompletions(app, { registry: new BackendRegistry().register(backend), sessions, runs: new RunRegistry() })
  })
  afterEach(() => {
    sessions.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('admits an Authorization secret-ref and resolves it only at materialization', async () => {
    setEnv('BRIDGE_MCP_SECRET_KEYS', KEY)
    setEnv(KEY, VALUE)
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'capture',
        messages: [{ role: 'user', content: 'hi' }],
        mcp: { mcpServers: { remote: { type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: ref() } } } },
      }),
    })
    expect(res.status).toBe(200)
    expect(JSON.stringify(backend.last?.mcp)).not.toContain(VALUE)
    expect(backend.specs?.remote?.headers).toEqual({ Authorization: VALUE })
    expect(JSON.stringify(await res.json())).not.toContain(VALUE)
  })
})
