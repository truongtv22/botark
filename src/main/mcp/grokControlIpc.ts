/**
 * IPC surface for the Grok control MCP endpoint (`grokControl.ts`).
 * Renderer (Settings) can start / stop the loopback server and read status;
 * the bearer token is returned only once, at start, for copy-paste into an
 * external MCP client config.
 */
import { ipcMain } from 'electron'
import { GROK_CHANNELS } from '@shared/ipc'
import {
  getGrokControlAutoStart,
  grokControlMcpStatus,
  rotateGrokControlToken,
  setGrokControlAutoStart,
  startGrokControlMcp,
  stopGrokControlMcp
} from './grokControl'

export { startGrokControlMcp, stopGrokControlMcp, grokControlMcpStatus } from './grokControl'

let registered = false

export function registerGrokControlIpc(): void {
  if (registered) return
  registered = true

  ipcMain.handle(GROK_CHANNELS.mcpStart, async () => startGrokControlMcp())

  ipcMain.handle(GROK_CHANNELS.mcpStop, () => {
    stopGrokControlMcp()
    return { running: false }
  })

  ipcMain.handle(GROK_CHANNELS.mcpStatus, () => ({
    ...grokControlMcpStatus(),
    autoStart: getGrokControlAutoStart()
  }))

  ipcMain.handle(GROK_CHANNELS.mcpRotate, async () => rotateGrokControlToken())

  ipcMain.handle(GROK_CHANNELS.mcpSetAutoStart, (_event, enabled: unknown) => ({
    autoStart: setGrokControlAutoStart(enabled === true)
  }))
}
