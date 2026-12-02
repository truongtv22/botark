/**
 * Grok Bot control surface over MCP (Streamable HTTP).
 *
 * Lets external MCP clients (Claude Code, Codex, …) drive the Grok Bot
 * accounts already signed in inside BotArk — same capabilities the BotArk UI
 * has: list bots, send a message and wait for the reply, read history,
 * search transcripts, decide approvals, interrupt a running turn.
 *
 * Security model mirrors the Hermes workspace endpoint in `hub.ts`:
 * - binds 127.0.0.1 only, random port
 * - single random bearer token, required on every request
 * - `Origin` header rejected (blocks browser-based DNS-rebinding)
 * - POST /mcp only, body capped at 2 MiB
 */
import { createServer, type Server as HttpServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import { runGrokRpc, broadcastGrokEvent } from '../grok/grokRpc'
import { getGrokAccountWatch } from '../grok/grokWatchManager'
import { loadGrokCredential } from '../grok/grokSandAuth'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { createId } from '@shared/id'
import type { GrokRpcRequest } from '@shared/ipc'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_WATCH_TIMEOUT_MS = 600_000

interface GrokControlEndpoint {
  server: HttpServer
  token: string
  url: string
}

let endpoint: GrokControlEndpoint | undefined

type Decision = 'allow_once' | 'allow_always' | 'deny' | 'deny_always'

/** Proto enum values from `src/adapters/grokbot/types.ts`. */
const APPROVAL_RESOLUTION: Record<Decision, { autoReview: number; localTool: number; connectorGrant: number; virtualCard: number }> = {
  allow_once: { autoReview: 1, localTool: 1, connectorGrant: 1, virtualCard: 1 },
  allow_always: { autoReview: 3, localTool: 3, connectorGrant: 3, virtualCard: 1 },
  deny: { autoReview: 2, localTool: 2, connectorGrant: 2, virtualCard: 2 },
  deny_always: { autoReview: 2, localTool: 4, connectorGrant: 2, virtualCard: 2 }
}

const string = { type: 'string' as const }
const number = { type: 'number' as const }

function tool(
  name: string,
  description: string,
  properties: Record<string, { type: 'string' | 'number'; description?: string }>,
  required: string[]
): Tool {
  return {
    name,
    description,
    inputSchema: { type: 'object' as const, properties, required, additionalProperties: false }
  }
}

export const grokControlTools: Tool[] = [
  tool(
    'grok_accounts',
    'List Grok Bot accounts signed in inside BotArk, with sign-in state.',
    {},
    []
  ),
  tool(
    'grok_bots',
    'List the bots (agents) on a Grok Bot account.',
    { accountId: { ...string, description: 'Account id from grok_accounts.' } },
    ['accountId']
  ),
  tool(
    'grok_ask',
    'Send a message to a bot and wait for its final reply. The bot runs on its xAI cloud computer; the reply arrives when the bot finishes working (can take minutes for long tasks).',
    {
      accountId: { ...string, description: 'Account id from grok_accounts.' },
      botId: { ...string, description: 'Bot (agent) id from grok_bots.' },
      text: { ...string, description: 'Message text to send.' },
      timeoutSeconds: { ...number, description: 'Max seconds to wait for the final reply (default 600, cap 1800).' }
    },
    ['accountId', 'botId', 'text']
  ),
  tool(
    'grok_history',
    'Read recent transcript entries with a bot (both sides), as returned by the server.',
    {
      accountId: { ...string, description: 'Account id from grok_accounts.' },
      botId: { ...string, description: 'Bot (agent) id.' },
      limit: { ...number, description: 'How many entries to fetch (default 30, cap 100).' }
    },
    ['accountId', 'botId']
  ),
  tool(
    'grok_search',
    'Search across transcript messages (or files) of a Grok Bot account.',
    {
      accountId: { ...string, description: 'Account id from grok_accounts.' },
      query: { ...string, description: 'Search text.' },
      botId: { ...string, description: 'Optional: restrict to one bot.' },
      target: { ...string, description: 'Optional: "MESSAGES" (default) or "FILES".' }
    },
    ['accountId', 'query']
  ),
  tool(
    'grok_approvals',
    'List pending approvals (commands, tool use, connector grants, virtual cards) waiting for a decision. Populated while BotArk is watching the account (it watches after any UI or MCP send).',
    {
      accountId: { ...string, description: 'Account id from grok_accounts.' },
      botId: { ...string, description: 'Optional: restrict to one bot.' }
    },
    ['accountId']
  ),
  tool(
    'grok_approve',
    'Decide a pending approval. Take kind / requestId / entryId / cardVersion from grok_approvals.',
    {
      accountId: { ...string, description: 'Account id.' },
      kind: { ...string, description: 'One of: auto-review, local-tool, connector-grant, virtual-card, messaging-card.' },
      botId: { ...string, description: 'Bot (agent) id.' },
      requestId: { ...string, description: 'Approval requestId.' },
      entryId: { ...string, description: 'Approval entryId (optional for messaging-card).' },
      cardVersion: { ...number, description: 'Card version for messaging-card (default 1).' },
      decision: { ...string, description: 'One of: allow_once, allow_always, deny, deny_always.' }
    },
    ['accountId', 'kind', 'botId', 'requestId', 'decision']
  ),
  tool(
    'grok_stop',
    'Interrupt what a bot is currently doing (like the Stop button in BotArk).',
    {
      accountId: { ...string, description: 'Account id.' },
      botId: { ...string, description: 'Bot (agent) id.' },
      sessionId: { ...string, description: 'Optional session id of the running turn.' }
    },
    ['accountId', 'botId']
  )
]

function jsonError(message: string): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

/** Minimal agent mapper for the main process (renderer adapter uses `window`). */
function extractAgentSummaries(payload: unknown): Array<{ id: string; name: string; description?: string; visibility?: string; harness?: string }> {
  if (!payload || typeof payload !== 'object') return []
  const root = payload as Record<string, unknown>
  const list =
    (Array.isArray(root['agents']) && root['agents']) ||
    (Array.isArray(root['rows']) && root['rows']) ||
    (Array.isArray(root['agent']) && root['agent']) ||
    []
  return (list as Record<string, unknown>[])
    .map((raw) => ({
      id: String(raw['agentId'] ?? raw['agent_id'] ?? raw['legacyAgentId'] ?? raw['id'] ?? ''),
      name: String(raw['name'] ?? raw['title'] ?? 'Grok Bot'),
      description: typeof raw['description'] === 'string' ? raw['description'] : undefined,
      visibility: typeof raw['visibility'] === 'string' ? raw['visibility'] : undefined,
      harness: typeof raw['harness'] === 'string' ? raw['harness'] : undefined
    }))
    .filter((a) => a.id)
}

function jsonOk(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

interface SandTokenStoreFile {
  [accountId: string]: unknown
}

/**
 * Enumerate signed-in accounts from the credential store file.
 * The store only maps ids → safeStorage blobs; ids alone are enough to probe
 * with `loadGrokCredential` (which decrypts + validates).
 */
function grokStoreAccountIds(): string[] {
  const path = join(app.getPath('userData'), 'grok-sand-tokens.json')
  const store = readJsonFile<SandTokenStoreFile>(path, {}, (raw) => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw))
  return Object.keys(store)
}

async function callGrok(request: GrokRpcRequest): Promise<unknown> {
  const res = await runGrokRpc(request)
  if (!res.ok) {
    throw new Error(`grok rpc ${request.op} failed (status ${res.status}): ${res.message}`)
  }
  return res.data
}

async function requireAccountId(accountId: unknown): Promise<string> {
  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw new Error('accountId is required — call grok_accounts first')
  }
  const auth = await loadGrokCredential(accountId)
  if (!auth) throw new Error(`Account "${accountId}" is not signed in`)
  return accountId
}

function requireBotId(botId: unknown): string {
  if (typeof botId !== 'string' || !botId.trim()) throw new Error('botId is required')
  return botId
}

/** Max `updatedSeq` across a transcript page — the watermark used before sending. */
function maxUpdatedSeqOf(entries: unknown): string {
  if (!entries || typeof entries !== 'object') return '0'
  const root = entries as Record<string, unknown>
  const list = (Array.isArray(root['entries']) ? root['entries'] : []) as Record<string, unknown>[]
  let max = 0n
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    for (const key of ['updatedSeq', 'updated_seq', 'seq', 'currentUpdatedSeq'] as const) {
      const v = raw[key]
      if (v == null) continue
      try {
        const n = BigInt(String(v))
        if (n > max) max = n
      } catch { /* ignore non-numeric */ }
    }
  }
  const top = root['currentUpdatedSeq'] ?? root['current_updated_seq'] ?? root['updatedSeq'] ?? root['updated_seq']
  if (top != null) {
    try {
      const n = BigInt(String(top))
      if (n > max) max = n
    } catch { /* ignore non-numeric */ }
  }
  return max.toString()
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    switch (name) {
      case 'grok_accounts': {
        const accounts = []
        for (const accountId of grokStoreAccountIds()) {
          const auth = await loadGrokCredential(accountId)
          accounts.push({ accountId, signedIn: Boolean(auth), machineId: auth?.machineId })
        }
        return jsonOk({ accounts })
      }
      case 'grok_bots': {
        const accountId = await requireAccountId(args.accountId)
        const data = (await callGrok({ accountId, op: 'listAgents' })) as Record<string, unknown> | null
        const bots = extractAgentSummaries(data).map((a) => ({
          botId: a.id,
          name: a.name,
          description: a.description,
          visibility: a.visibility,
          harness: a.harness
        }))
        return jsonOk({ bots })
      }
      case 'grok_ask': {
        const accountId = await requireAccountId(args.accountId)
        const botId = requireBotId(args.botId)
        const text = typeof args.text === 'string' ? args.text : ''
        if (!text.trim()) throw new Error('text is required')
        const timeoutMs = Math.min(
          Number(args.timeoutSeconds) > 0 ? Number(args.timeoutSeconds) * 1000 : DEFAULT_WATCH_TIMEOUT_MS,
          1_800_000
        )
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
        const messageId = createId('tNu')

        // Reuse the conversation+session the BotArk UI has bound to this agent,
        // so the turn lands in the open chat and streams there in real time.
        // Fall back to the default ('') session when the UI has no binding.
        const handle = getGrokAccountWatch(accountId)
        const bound = handle?.findBoundConversation(botId)
        const sessionId = bound?.sessionId ?? ''
        const uiConversationId = bound?.conversationId

        // Watermark before send so watchUntilReply only sees the new turn.
        let afterSeq = '0'
        try {
          afterSeq = maxUpdatedSeqOf(await callGrok({
            accountId, timeZone, op: 'listTranscriptEntries', agentId: botId, sessionId, limit: 5
          }))
        } catch { /* first turn — watermark 0 is fine */ }

        await callGrok({
          accountId, timeZone, op: 'sendUserMessage', agentId: botId, messageId, text,
          sessionId, sentAtMs: Date.now()
        })

        // Show the incoming user bubble immediately in the open UI chat (the
        // transcript watch only publishes assistant entries).
        if (uiConversationId) {
          broadcastGrokEvent({
            type: 'stream',
            accountId,
            conversationId: uiConversationId,
            agentId: botId,
            sessionId: sessionId || undefined,
            messageId: `mcp_${messageId}`,
            text,
            done: true,
            user: true
          })
        }

        const watched = (await callGrok({
          accountId, timeZone, op: 'watchUntilReply', agentId: botId, sessionId,
          conversationId: uiConversationId ?? `mcp-${messageId}`,
          afterUpdatedSeq: afterSeq, afterMessageId: messageId, timeoutMs
        })) as {
          text?: string
          messages?: Array<{ text?: string }>
          echoEntryId?: string
          turnFailed?: { code: string; summary?: string }
        } | null

        if (watched?.turnFailed) {
          throw new Error(`Turn failed (${watched.turnFailed.code}): ${watched.turnFailed.summary ?? 'unknown'}`)
        }
        const replies = Array.isArray(watched?.messages) && watched.messages.length
          ? watched.messages.map((b) => b.text ?? '')
          : watched?.text
            ? [watched.text]
            : []
        return jsonOk({
          botId,
          messageId,
          echoEntryId: watched?.echoEntryId,
          noReply: replies.length === 0,
          replies
        })
      }
      case 'grok_history': {
        const accountId = await requireAccountId(args.accountId)
        const botId = requireBotId(args.botId)
        const limit = Math.min(Math.max(Number(args.limit) > 0 ? Number(args.limit) : 30, 1), 100)
        const data = await callGrok({
          accountId, op: 'listTranscriptEntries', agentId: botId, sessionId: '', limit
        })
        return jsonOk(data)
      }
      case 'grok_search': {
        const accountId = await requireAccountId(args.accountId)
        const query = typeof args.query === 'string' ? args.query : ''
        if (!query.trim()) throw new Error('query is required')
        const data = await callGrok({
          accountId, op: 'searchTranscripts', query,
          target: args.target === 'FILES' ? 'FILES' : 'MESSAGES',
          ...(typeof args.botId === 'string' && args.botId ? { agentId: args.botId } : {})
        })
        return jsonOk(data)
      }
      case 'grok_approvals': {
        const accountId = await requireAccountId(args.accountId)
        const handle = getGrokAccountWatch(accountId)
        const pending = handle
          ? handle.listApprovals(typeof args.botId === 'string' && args.botId ? args.botId : undefined)
          : []
        return jsonOk({
          pending: pending.map((p) => ({
            approvalId: p.id,
            kind: p.kind,
            botId: p.agentId,
            requestId: p.requestId,
            entryId: p.entryId,
            cardVersion: p.cardVersion,
            title: p.title,
            detail: p.detail,
            reason: p.reason,
            host: p.host,
            decisionOptions: p.decisionOptions
          }))
        })
      }
      case 'grok_approve': {
        const accountId = await requireAccountId(args.accountId)
        const kind = typeof args.kind === 'string' ? args.kind : ''
        const botId = requireBotId(args.botId)
        const requestId = typeof args.requestId === 'string' ? args.requestId : ''
        const decision = (typeof args.decision === 'string' ? args.decision : '') as Decision
        if (!requestId) throw new Error('requestId is required')
        const resolutions = APPROVAL_RESOLUTION[decision]
        if (!resolutions) throw new Error('decision must be one of: allow_once, allow_always, deny, deny_always')
        const entryId = typeof args.entryId === 'string' ? args.entryId : undefined
        const cardVersion = Number(args.cardVersion) > 0 ? Number(args.cardVersion) : 1
        switch (kind) {
          case 'auto-review':
            await callGrok({
              accountId, op: 'resolveAutoReview', agentId: botId, requestId,
              resolution: resolutions.autoReview, sessionId: '', approvalPlatform: 'desktop'
            })
            break
          case 'local-tool':
            await callGrok({
              accountId, op: 'resolveLocalTool', agentId: botId,
              entryId: entryId ?? requestId, requestId,
              resolution: resolutions.localTool, sessionId: ''
            })
            break
          case 'connector-grant':
            await callGrok({
              accountId, op: 'resolveConnectorGrant', agentId: botId,
              entryId: entryId ?? requestId, requestId,
              resolution: resolutions.connectorGrant, sessionId: ''
            })
            break
          case 'virtual-card':
            await callGrok({
              accountId, op: 'resolveVirtualCard', agentId: botId,
              entryId: entryId ?? requestId, requestId,
              resolution: resolutions.virtualCard
            })
            break
          case 'messaging-card':
            await callGrok({
              accountId, op: 'answerMessagingCard', cardId: requestId,
              version: cardVersion,
              answer: decision === 'deny' || decision === 'deny_always' ? 'DENY' : 'APPROVE'
            })
            break
          default:
            throw new Error('kind must be one of: auto-review, local-tool, connector-grant, virtual-card, messaging-card')
        }
        getGrokAccountWatch(accountId)?.removeApproval(`${kind}:${botId}:${requestId}`)
        return jsonOk({ decided: true, kind, requestId, decision })
      }
      case 'grok_stop': {
        const accountId = await requireAccountId(args.accountId)
        const botId = requireBotId(args.botId)
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
        const data = await callGrok({
          accountId, op: 'call', method: 'InterruptGrokBotAgentRun',
          params: { agent_id: botId, reason: 'user_interrupt', ...(sessionId ? { session_id: sessionId } : {}) }
        })
        return jsonOk({ stopped: true, botId, data })
      }
      default:
        return jsonError(`Unknown tool: ${name}`)
    }
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Stable bearer token + endpoint settings, persisted in userData (mode 0600)
 * across app restarts so the MCP client config in ~/.claude.json stays valid.
 * `rotateGrokControlToken` regenerates the token on demand (Settings) — the
 * old token stops working immediately.
 */
const DEFAULT_CONTROL_PORT = 51333

function tokenStorePath(): string {
  return join(app.getPath('userData'), 'grok-mcp-token.json')
}

interface TokenStoreFile {
  token?: string
  /** Fixed port for the loopback endpoint (0 = pick a random free port). */
  port?: number
  /** Start the endpoint automatically when BotArk launches. */
  autoStart?: boolean
}

function readControlStore(): TokenStoreFile {
  return readJsonFile<TokenStoreFile>(tokenStorePath(), {}, (raw) => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw))
}

function writeControlStore(patch: TokenStoreFile): void {
  writeJsonAtomic(tokenStorePath(), { ...readControlStore(), ...patch })
}

function readOrCreateToken(): string {
  const existing = readControlStore().token?.trim()
  if (existing) return existing
  const token = randomBytes(32).toString('base64url')
  writeControlStore({ token })
  return token
}

function rotateToken(): string {
  const token = randomBytes(32).toString('base64url')
  writeControlStore({ token })
  return token
}

/** Fixed listen port; falls back to an ephemeral port when it is taken. */
function configuredPort(): number {
  const port = Number(readControlStore().port)
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONTROL_PORT
}

export function getGrokControlAutoStart(): boolean {
  return readControlStore().autoStart === true
}

export function setGrokControlAutoStart(enabled: boolean): boolean {
  writeControlStore({ autoStart: enabled })
  return enabled
}

export function setGrokControlPort(port: number): number {
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
    throw new Error('Port must be 1024–65535 (or 0 for a random free port)')
  }
  writeControlStore({ port })
  return port
}

function createControlEndpoint(): GrokControlEndpoint {
  const token = readOrCreateToken()
  const http = createServer((req, res) => {
    if (
      req.url !== '/mcp' ||
      req.headers.authorization !== `Bearer ${token}` ||
      req.headers.origin
    ) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    let body = ''
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.destroy()
        return
      }
      body += chunk
    })
    req.on('end', () => {
      void (async () => {
        let payload: unknown
        try {
          payload = JSON.parse(body)
        } catch {
          res.writeHead(400).end('invalid JSON')
          return
        }
        const server = new Server(
          { name: 'botark-grok-control', version: '1' },
          { capabilities: { tools: {} } }
        )
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: grokControlTools }))
        server.setRequestHandler(CallToolRequestSchema, async (call) =>
          handleToolCall(call.params.name, (call.params.arguments ?? {}) as Record<string, unknown>)
        )
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        })
        res.on('close', () => {
          void server.close()
        })
        try {
          await server.connect(transport)
          await transport.handleRequest(req, res, payload)
        } catch {
          if (!res.headersSent) res.writeHead(500)
          res.end()
        }
      })()
    })
  })
  return { server: http, token, url: '' }
}

/**
 * Start (or restart) the loopback MCP endpoint for Grok control.
 * Returns the connection info to hand to the MCP client.
 */
export async function startGrokControlMcp(): Promise<{ url: string; token: string }> {
  stopGrokControlMcp()
  const ep = createControlEndpoint()
  endpoint = ep
  const preferredPort = configuredPort()
  await new Promise<void>((resolve, reject) => {
    ep.server.once('error', reject)
    ep.server.listen(preferredPort, '127.0.0.1', () => resolve())
  }).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error
    // Preferred port taken (another instance?) — fall back to a free port.
    await new Promise<void>((resolve, reject) => {
      ep.server.once('error', reject)
      ep.server.listen(0, '127.0.0.1', () => resolve())
    })
  })
  const address = ep.server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Grok control MCP listener unavailable')
  }
  ep.url = `http://127.0.0.1:${address.port}/mcp`
  return { url: ep.url, token: ep.token }
}

export function stopGrokControlMcp(): void {
  const ep = endpoint
  endpoint = undefined
  if (!ep) return
  ep.server.close()
  ep.server.closeAllConnections()
}

export function grokControlMcpStatus(): { running: boolean; url?: string; token?: string } {
  if (!endpoint) return { running: false, token: readOrCreateToken() }
  return { running: true, url: endpoint.url, token: endpoint.token }
}

/**
 * Regenerate the persisted bearer token. The running endpoint keeps the old
 * token until restarted, so callers should start/stop around this — the IPC
 * layer restarts automatically when running.
 */
export async function rotateGrokControlToken(): Promise<{ url: string; token: string }> {
  const wasRunning = endpoint !== undefined
  stopGrokControlMcp()
  rotateToken()
  if (wasRunning) return startGrokControlMcp()
  const token = readOrCreateToken()
  return { url: '', token }
}
