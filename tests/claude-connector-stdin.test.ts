import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { ClaudeBackend } from '../src/backends/claude.js'
import type { ChatDelta } from '../src/backends/types.js'
import type { Spawner } from '../src/executors/types.js'

async function run(connectorMode: boolean): Promise<{ deltas: ChatDelta[]; stdinMode: unknown }> {
  // Claude skips pending ambient MCP connections when argv mode starts with EOF.
  const script = `
    let eof = false;
    process.stdin.resume();
    process.stdin.on('end', () => { eof = true; });
    setTimeout(() => {
      if (!eof) console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'read',name:'mcp__claude_ai_Trello__get_card',input:{}}]}}));
      console.log(JSON.stringify({type:'result',subtype:'success',session_id:'fixture',is_error:false,result:eof?'NO_TOOLS':'READ_OK'}));
      process.exit(0);
    }, 100);
  `
  let stdinMode: unknown
  const spawner: Spawner = async (_bin, _args, options) => {
    stdinMode = Array.isArray(options.stdio) ? options.stdio[0] : options.stdio
    return {
      child: spawn(process.execPath, ['-e', script], { cwd: options.cwd, stdio: options.stdio }),
      release() {}, spawnError: () => null,
    }
  }
  const backend = new ClaudeBackend({ bin: 'claude', timeoutMs: 5000, spawner,
    hostedSafeConnectorTools: connectorMode ? ['mcp__claude_ai_Trello__*'] : [] })
  const deltas: ChatDelta[] = []
  for await (const delta of backend.chat({ model: 'claude-code/sonnet', mode: 'hosted-safe',
    messages: [{ role: 'user', content: 'Read the test card' }] }, null, new AbortController().signal)) deltas.push(delta)
  return { deltas, stdinMode }
}

describe('Claude connector startup', () => {
  it('keeps argv-mode stdin open until ambient connectors finish connecting', async () => {
    const { deltas, stdinMode } = await run(true)
    expect(stdinMode).toBe('pipe')
    expect(deltas.some((delta) => delta.tool_calls?.[0]?.name === 'mcp__claude_ai_Trello__get_card')).toBe(true)
    expect(deltas.at(-1)).toMatchObject({ finish_reason: 'tool_calls', final_text: 'READ_OK' })
  })

  it('keeps strict argv-mode turns on the existing ignored stdin path', async () => {
    const { deltas, stdinMode } = await run(false)
    expect(stdinMode).toBe('ignore')
    expect(deltas.at(-1)).toMatchObject({ finish_reason: 'stop', final_text: 'NO_TOOLS' })
  })
})
