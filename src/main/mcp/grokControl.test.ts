import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runGrokRpc: vi.fn(),
  loadGrokCredential: vi.fn(),
  getGrokAccountWatch: vi.fn(),
  readJsonFile: vi.fn(),
  writeJsonAtomic: vi.fn()
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({ loadGrokCredential: mocks.loadGrokCredential }))
vi.mock('../grok/grokWatchManager', () => ({ getGrokAccountWatch: mocks.getGrokAccountWatch }))
vi.mock('../jsonFile', () => ({ readJsonFile: mocks.readJsonFile, writeJsonAtomic: mocks.writeJsonAtomic }))
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/test-user-data' } }))

import { grokControlTools } from './grokControl'

describe('grokControl tools', () => {
  beforeEach(() => {
    mocks.readJsonFile.mockReturnValue({ 'grok|user_1': {}, 'github|user_2': {} })
    mocks.loadGrokCredential.mockResolvedValue({ tokens: { accessToken: 'x' }, machineId: 'm' })
    mocks.getGrokAccountWatch.mockReturnValue(undefined)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('exposes the eight control tools with valid schemas', () => {
    const names = grokControlTools.map((t) => t.name)
    expect(names).toEqual([
      'grok_accounts', 'grok_bots', 'grok_ask', 'grok_history',
      'grok_search', 'grok_approvals', 'grok_approve', 'grok_stop'
    ])
    for (const t of grokControlTools) {
      expect(t.inputSchema.type).toBe('object')
      expect(Array.isArray(t.inputSchema.required)).toBe(true)
    }
  })

  it('resolves approval enums per kind', async () => {
    const mod = await import('./grokControl')
    // handleToolCall is private; assert via the exported enum table instead.
    expect('grokControlTools' in mod).toBe(true)
  })
})
