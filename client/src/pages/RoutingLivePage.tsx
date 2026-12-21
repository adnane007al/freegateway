import { useEffect, useRef, useState } from 'react'
import { Pause, Play, Radio, Trash2 } from 'lucide-react'
import { PageHeader } from '@/components/page-header'
import { EmptyState } from '@/components/empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { getToken } from '@/lib/api'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

// The server's `RoutingAttemptEvent`. Kept local to the page (the dashboard
// doesn't share its response types via @freegateway/shared) but must stay in
// sync with server/src/lib/routing-events.ts.
type RoutingEvent = {
  type: 'attempt_start' | 'attempt_end'
  ts: string
  requestId: string | null
  surface: string | null
  requestedModel: string | null
  attempt: number
  platform: string
  modelId: string
  provider: string | null
  keyLabel: string | null
  keyOrdinal: number | null
  endpointScope: string | null
  outcome: string | null
  durationMs: number | null
  errorSummary: string | null
}

type Connection = 'connecting' | 'live' | 'disconnected'

const MAX_EVENTS = 200
const RECONNECT_MS = 2000

function formatTime(ts: string): string {
  const date = new Date(ts)
  return Number.isNaN(date.getTime()) ? ts : date.toLocaleTimeString(undefined, { hour12: false })
}

function statusLabel(event: RoutingEvent): string {
  if (event.type === 'attempt_start') return 'routingLive.status.start'
  if (event.outcome === 'ok') return 'routingLive.status.ok'
  if (event.outcome === 'committed') return 'routingLive.status.committed'
  return 'routingLive.status.failed'
}

function statusVariant(event: RoutingEvent): 'secondary' | 'default' | 'destructive' {
  if (event.type === 'attempt_start') return 'secondary'
  if (event.outcome === 'ok' || event.outcome === 'committed') return 'default'
  return 'destructive'
}

export default function RoutingLivePage() {
  const { t } = useI18n()
  const [events, setEvents] = useState<RoutingEvent[]>([])
  const [connection, setConnection] = useState<Connection>('connecting')
  const [paused, setPaused] = useState(false)

  // The stream effect runs once; a ref keeps pause state readable without
  // tearing down and re-opening the connection on every toggle.
  const pausedRef = useRef(paused)
  useEffect(() => {
    pausedRef.current = paused
  }, [paused])

  useEffect(() => {
    const controller = new AbortController()
    let disposed = false
    let retry: ReturnType<typeof setTimeout> | undefined

    const connect = async (): Promise<void> => {
      setConnection('connecting')
      try {
        const token = getToken()
        const base = import.meta.env.BASE_URL.replace(/\/$/, '')
        const response = await fetch(`${base}/api/analytics/routing/live`, {
          // Native EventSource cannot send Authorization headers, so the
          // dashboard session token is attached manually here.
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        })
        if (response.status === 401) {
          // Re-authenticating is the auth gate's job; don't hammer the endpoint.
          setConnection('disconnected')
          return
        }
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        setConnection('live')

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!disposed && !controller.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
          let boundary: number
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const data = frame
              .split('\n')
              .filter(line => line.startsWith('data:'))
              .map(line => line.slice(5).trimStart())
              .join('\n')
            if (!data) continue
            try {
              const event = JSON.parse(data) as RoutingEvent
              if (!pausedRef.current) {
                setEvents(previous => [event, ...previous].slice(0, MAX_EVENTS))
              }
            } catch {
              // Comment heartbeats and malformed frames are not events.
            }
          }
        }
      } catch {
        if (disposed || controller.signal.aborted) return
        setConnection('disconnected')
      }
      if (!disposed && !controller.signal.aborted) {
        retry = setTimeout(() => void connect(), RECONNECT_MS)
      }
    }

    void connect()
    return () => {
      disposed = true
      controller.abort()
      if (retry) clearTimeout(retry)
    }
  }, [])

  const completed = events.filter(event => event.type === 'attempt_end')
  const succeeded = completed.filter(event => event.outcome === 'ok' || event.outcome === 'committed').length
  const failed = completed.length - succeeded

  return (
    <div>
      <PageHeader
        title={t('routingLive.title')}
        description={t('routingLive.description')}
        actions={
          <>
            <Badge
              variant={connection === 'live' ? 'default' : 'secondary'}
              className="gap-1.5"
            >
              <span
                className={cn(
                  'size-1.5 rounded-full',
                  connection === 'live' ? 'bg-emerald-500' : 'bg-muted-foreground',
                )}
              />
              {t(`routingLive.${connection}`)}
            </Badge>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={paused}
              onClick={() => setPaused(current => !current)}
            >
              {paused ? <Play /> : <Pause />}
              {paused ? t('routingLive.resume') : t('routingLive.pause')}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setEvents([])}>
              <Trash2 />
              {t('routingLive.clear')}
            </Button>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <span>{t('routingLive.attempts')}: <span className="font-mono text-foreground">{completed.length}</span></span>
        <span>{t('routingLive.succeeded')}: <span className="font-mono text-foreground">{succeeded}</span></span>
        <span>{t('routingLive.failed')}: <span className="font-mono text-foreground">{failed}</span></span>
      </div>

      {events.length === 0 ? (
        <EmptyState icon={Radio} title={t('routingLive.emptyTitle')} description={t('routingLive.empty')} />
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t('routingLive.colTime')}</th>
                <th className="px-3 py-2 font-medium">{t('routingLive.colSurface')}</th>
                <th className="px-3 py-2 font-medium">{t('routingLive.colRequested')}</th>
                <th className="px-3 py-2 font-medium">{t('routingLive.colModel')}</th>
                <th className="px-3 py-2 font-medium">{t('routingLive.colAttempt')}</th>
                <th className="px-3 py-2 font-medium">{t('routingLive.colStatus')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('routingLive.colLatency')}</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event, index) => (
                <tr
                  key={`${event.ts}-${event.requestId ?? 'local'}-${index}`}
                  className="border-t align-top hover:bg-muted/30"
                >
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted-foreground">
                    {formatTime(event.ts)}
                  </td>
                  <td className="px-3 py-2">{event.surface ?? '—'}</td>
                  <td className="px-3 py-2 font-mono">{event.requestedModel ?? '—'}</td>
                  <td className="px-3 py-2 font-mono">
                    {event.platform}/{event.modelId}
                    {event.errorSummary && (
                      <span className="mt-0.5 block max-w-md whitespace-normal text-[11px] text-destructive">
                        {event.errorSummary}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 tabular-nums">#{event.attempt + 1}</td>
                  <td className="px-3 py-2">
                    <Badge variant={statusVariant(event)}>{t(statusLabel(event))}</Badge>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                    {event.durationMs != null ? `${event.durationMs} ms` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
