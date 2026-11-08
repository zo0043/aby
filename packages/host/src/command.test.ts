import { describe, expect, it } from 'vitest'
import { registerSandboxCommand } from './command.ts'

function commandHandler(panel: unknown): (input: { rawInput: string; signal: AbortSignal }) => Promise<{ kind: string; text: string }> {
  let handler: ((input: { rawInput: string; signal: AbortSignal }) => Promise<{ kind: string; text: string }>) | undefined
  const ctx = {
    commands: {
      register(definition: { handler: typeof handler }) {
        handler = definition.handler
        return () => undefined
      },
    },
  }
  registerSandboxCommand(ctx as never, panel as never)
  if (!handler) throw new Error('command handler not registered')
  return handler
}

describe('/sandbox command', () => {
  it('returns success usage for help', async () => {
    const result = await commandHandler({})({ rawInput: 'help', signal: new AbortController().signal })
    expect(result.kind).toBe('success')
    expect(result.text).toContain('/sandbox open')
  })

  it('returns an error for an unknown subcommand', async () => {
    const result = await commandHandler({})({ rawInput: 'nope', signal: new AbortController().signal })
    expect(result.kind).toBe('error')
    expect(result.text).toContain('未知子命令')
  })
})
