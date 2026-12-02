import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useState } from 'react'
import type { GrokControlMcpStatus } from '@shared/ipc'
import { Check, Copy, Loader2, Power, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { StatusBadge } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'

function claudeCodeConfig(url: string, token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        'botark-grok': {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` }
        }
      }
    },
    null,
    2
  )
}

export function GrokMcpSettingsPanel() {
  useDesktopLocale()
  const [status, setStatus] = useState<GrokControlMcpStatus | null>(null)
  const [info, setInfo] = useState<{ url: string; token: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)

  const loadStatus = useCallback(async () => {
    const grok = getBridge()?.grok
    if (!grok?.mcpStatus) return
    try {
      setStatus(await grok.mcpStatus())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  const handleToggle = async () => {
    const grok = getBridge()?.grok
    if (!grok?.mcpStart || !grok?.mcpStop) return
    setBusy(true)
    setError(undefined)
    try {
      if (status?.running) {
        setInfo(null)
        setStatus(await grok.mcpStop())
      } else {
        const started = await grok.mcpStart()
        setInfo(started)
        setStatus({ running: true, url: started.url })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // Prefer the just-started info; fall back to the persisted token from status
  // so the config block is visible right after an app restart.
  const config = status?.running && (info ?? (status.url && status.token ? { url: status.url, token: status.token } : undefined))
    ? claudeCodeConfig((info ?? { url: status.url!, token: status.token! }).url, (info ?? { url: status.url!, token: status.token! }).token)
    : ''

  const handleCopy = async () => {
    if (!config) return
    try {
      await navigator.clipboard.writeText(config)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError(desktopCopy('Không copy được vào clipboard', 'Could not copy to clipboard'))
    }
  }

  const handleRotate = async () => {
    const grok = getBridge()?.grok
    if (!grok?.mcpRotate) return
    setBusy(true)
    setError(undefined)
    try {
      const rotated = await grok.mcpRotate()
      setInfo(rotated)
      setStatus(rotated.url ? { running: true, url: rotated.url } : { running: false })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleAutoStart = async (enabled: boolean) => {
    const grok = getBridge()?.grok
    if (!grok?.mcpSetAutoStart) return
    setError(undefined)
    try {
      const { autoStart } = await grok.mcpSetAutoStart(enabled)
      setStatus((prev) => ({ ...(prev ?? { running: false }), autoStart }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex flex-col gap-4 animate-veil-in">
      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold text-ink">
              {desktopCopy('Grok Bot — điều khiển qua MCP', 'Grok Bot — MCP control')}
            </h3>
            <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">
              {desktopCopy(
                'Cho phép Claude Code (hoặc bất kỳ MCP client nào) điều khiển các Grok Bot đã đăng nhập trong BotArk: gửi tin, chờ trả lời, đọc lịch sử, duyệt phê duyệt, dừng bot. Chỉ lắng nghe trên máy cục bộ (127.0.0.1), bảo vệ bằng token.',
                'Let Claude Code (or any MCP client) drive the Grok Bot accounts signed in inside BotArk: send messages, wait for replies, read history, decide approvals, stop bots. Loopback only (127.0.0.1), secured by a bearer token.'
              )}
            </p>
          </div>
          <StatusBadge
            status={status?.running ? 'online' : 'offline'}
            label={status?.running
              ? desktopCopy('Đang chạy', 'Running')
              : desktopCopy('Tắt', 'Off')}
          />
        </div>

        <div className="mt-3.5 flex items-center gap-2.5">
          <Button size="sm" variant={status?.running ? 'secondary' : 'primary'} disabled={busy} onClick={() => void handleToggle()}>
            {busy
              ? <Loader2 className="size-3.5 animate-spin" />
              : <Power className="size-3.5" aria-hidden />}
            {status?.running
              ? desktopCopy('Dừng endpoint', 'Stop endpoint')
              : desktopCopy('Bật endpoint', 'Start endpoint')}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleRotate()}>
            <RefreshCw className="size-3.5" aria-hidden />
            {desktopCopy('Đổi token', 'Rotate token')}
          </Button>
          {status?.running && status.url && (
            <code className="truncate rounded-lg bg-hover px-2 py-1 text-[11.5px] text-ink-secondary">{status.url}</code>
          )}
        </div>
        <label className="mt-3 flex w-fit cursor-pointer items-center gap-2.5">
          <SwitchPill
            checked={status?.autoStart === true}
            onCheckedChange={(checked) => void handleAutoStart(checked)}
            aria-label={desktopCopy('Tự khởi động endpoint khi mở BotArk', 'Start the endpoint when BotArk launches')}
          />
          <span className="text-[12.5px] text-ink-secondary">
            {desktopCopy('Tự bật khi mở BotArk', 'Start automatically when BotArk launches')}
          </span>
        </label>
        {error && (
          <div role="alert" className="mt-3 rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[12.5px] text-status-error">
            {error}
          </div>
        )}
      </div>

      {config && (
        <div className="rounded-2xl border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[13px] font-semibold text-ink">
              {desktopCopy('Cấu hình MCP client', 'MCP client configuration')}
            </h4>
            <Button size="sm" variant="secondary" onClick={() => void handleCopy()}>
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" aria-hidden />}
              {copied ? desktopCopy('Đã copy', 'Copied') : desktopCopy('Copy', 'Copy')}
            </Button>
          </div>
          <p className="mt-1.5 text-[12px] text-ink-secondary">
            {desktopCopy(
              'Token cố định giữa các lần khởi động lại BotArk — cấu hình chỉ cần dán một lần. Nút "Đổi token" tạo token mới (cập nhật lại config client).',
              'The token persists across BotArk restarts — paste the config once. "Rotate token" generates a new one (update the client config after).'
            )}
          </p>
          <pre className={cn(
            'mt-2.5 max-h-56 overflow-auto rounded-xl bg-hover px-3 py-2.5',
            'font-mono text-[11.5px] leading-relaxed text-ink'
          )}>{config}</pre>
        </div>
      )}
    </div>
  )
}
