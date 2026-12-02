import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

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

import { startGrokControlMcp, stopGrokControlMcp } from './grokControl'

describe('grokControl MCP endpoint', () => {
  beforeEach(() => {
    mocks.readJsonFile.mockImplementation((_path: string, fallback: unknown) => fallback)
    mocks.writeJsonAtomic.mockClear()
    mocks.loadGrokCredential.mockResolvedValue({ tokens: { accessToken: 'x' }, machineId: 'm' })
    mocks.getGrokAccountWatch.mockReturnValue(undefined)
    mocks.runGrokRpc.mockResolvedValue({
      ok: true,
      data: { agents: [{ agentId: 'ag1', name: 'Chief', visibility: 'owner' }] }
    })
  })

  afterEach(() => {
    stopGrokControlMcp()
    vi.clearAllMocks()
  })

  async function connect(token?: string): Promise<Client> {
    const { url, token: goodToken } = await startGrokControlMcp()
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token ?? goodToken}` } }
      })
    )
    return client
  }

  it('serves listTools and a grok_bots call over real HTTP', async () => {
    const client = await connect()
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toContain('grok_ask')
    const res = await client.callTool({ name: 'grok_bots', arguments: { accountId: 'grok|user_1' } })
    const content = res.content as Array<{ type: string; text: string }>
    const text = content[0].type === 'text' ? content[0].text : ''
    expect(JSON.parse(text)).toEqual({
      bots: [{ botId: 'ag1', name: 'Chief', description: undefined, visibility: 'owner', harness: undefined }]
    })
    expect(mocks.runGrokRpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'listAgents' }))
  })

  it('rejects wrong bearer token', async () => {
    await expect(connect('wrong-token')).rejects.toThrow()
  })

  it('surfaces rpc failures as tool errors', async () => {
    mocks.runGrokRpc.mockResolvedValue({ ok: false, status: 401, message: 'Not signed in' })
    const client = await connect()
    const res = await client.callTool({ name: 'grok_bots', arguments: { accountId: 'grok|user_1' } })
    expect(res.isError).toBe(true)
  })
})
