// @vitest-environment jsdom
//
// The live page consumes an authenticated fetch stream (EventSource cannot
// send the dashboard token). This test proves the frame parser turns a server
// event into a visible row and that the token is attached to the request.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import RoutingLivePage from './RoutingLivePage'

let root: Root
let container: HTMLDivElement

const event = {
  type: 'attempt_end',
  ts: '2026-12-20T12:00:00.000Z',
  requestId: 'req-1',
  surface: 'anthropic',
  requestedModel: 'auto',
  attempt: 0,
  platform: 'google',
  modelId: 'gemini-3-flash-preview',
  provider: 'Google',
  keyLabel: null,
  keyOrdinal: 0,
  endpointScope: null,
  outcome: 'ok',
  durationMs: 42,
  errorSummary: null,
}
const frame = `: connected\n\nevent: routing_attempt\ndata: ${JSON.stringify(event)}\n\n`

let fetchMock: ReturnType<typeof vi.fn>

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  localStorage.setItem('freegateway_dashboard_token', 'test-token')
  fetchMock = vi.fn(async () => new Response(frame, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

async function mountAndFlush(): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider initialLocale="en">
        <RoutingLivePage />
      </I18nProvider>,
    )
    // Let the stream effect open the fetch and the reader consume its frames.
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
  })
}

describe('RoutingLivePage', () => {
  it('sends the dashboard token on the stream request', async () => {
    await mountAndFlush()
    expect(fetchMock).toHaveBeenCalled()
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-token')
  })

  it('renders a streamed routing attempt', async () => {
    await mountAndFlush()
    const text = container.textContent ?? ''
    expect(text).toContain('Live routing')
    expect(text).toContain('google/gemini-3-flash-preview')
    expect(text).toContain('Served')
    expect(text).toContain('42 ms')
  })
})
