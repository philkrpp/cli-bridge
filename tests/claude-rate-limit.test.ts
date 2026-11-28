import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { ClaudeBackend } from '../src/backends/claude.js'
import type { ChatDelta } from '../src/backends/types.js'
import type { Spawner } from '../src/executors/types.js'

async function run(status: string, isError: boolean, exitCode: number): Promise<ChatDelta[]> {
  const events = [
    { type: 'rate_limit_event', rate_limit_info: { status, rateLimitType: 'seven_day' } },
    { type: 'result', subtype: 'success', session_id: 'fixture', is_error: isError,
      result: isError ? 'Usage limit reached' : 'Answer' },
  ]
  const script = `for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event)); process.exitCode = ${exitCode}`
  const spawner: Spawner = async (_bin, _args, options) => ({
    child: spawn(process.execPath, ['-e', script], { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] }),
    release() {}, spawnError: () => null,
  })
  const backend = new ClaudeBackend({ bin: 'claude', harness: 'claude-code', timeoutMs: 5000, spawner })
  const deltas: ChatDelta[] = []
  for await (const delta of backend.chat({ model: 'claude-code/sonnet', mode: 'byob',
    messages: [{ role: 'user', content: 'Fixture' }] }, null, new AbortController().signal)) deltas.push(delta)
  return deltas
}

describe('Claude subscription rate limit', () => {
  it('preserves structured rejection instead of classifying exit 1 as NODE_DOWN', async () => {
    await expect(run('rejected', true, 1)).rejects.toMatchObject({
      code: 'rate_limit_error', message: 'Claude usage limit reached',
    })
  })

  it('does not fail a successful turn on a rate-limit warning', async () => {
    expect((await run('allowed_warning', false, 0)).at(-1)?.finish_reason).toBe('stop')
  })

  it('allows a successful native result after a recovered rejection', async () => {
    expect((await run('rejected', false, 0)).at(-1)?.finish_reason).toBe('stop')
  })

  it('keeps an unrelated process failure classified as NODE_DOWN', async () => {
    await expect(run('allowed_warning', true, 1)).rejects.toMatchObject({ code: 'NODE_DOWN' })
  })
})
