import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { createLocalBackend } from '../src/backends/local.js'
import { ClaudeBackend } from '../src/backends/claude.js'

describe('hosted-safe connector configuration', () => {
  it('defaults to no ambient connectors', () => {
    expect(loadConfig({}).hostedSafeConnectorTools).toEqual([])
  })
  it.each(['Bash', 'mcp__server__tool(*)', 'mcp__server__', 'mcp__server__tool,*'])('rejects invalid entries %s', (value) => {
    expect(() => loadConfig({ BRIDGE_HOSTED_SAFE_CONNECTOR_TOOLS: value })).toThrow('BRIDGE_HOSTED_SAFE_CONNECTOR_TOOLS')
  })
  it('passes the trimmed operator list to the native Claude backend', () => {
    const config = loadConfig({ BRIDGE_HOSTED_SAFE_CONNECTOR_TOOLS: ' mcp__claude_ai_Slack__* , mcp__claude_ai_CompLeadly_MCP__users_get ' })
    const backend = createLocalBackend(config, 'claude') as ClaudeBackend
    const args = backend.buildArgs({ model: 'claude/sonnet', messages: [{ role: 'user', content: 'test' }] }, null, 'hosted-safe')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(config.hostedSafeConnectorTools.join(','))
    expect(args).not.toContain('--strict-mcp-config')
  })
})
