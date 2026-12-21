import { EventEmitter } from 'node:events';

/**
 * Live routing activity feed.
 *
 * Every attempt dispatched by the shared fallback loop publishes one `start`
 * and one `end` event here. The dashboard's `/api/analytics/routing/live`
 * endpoint subscribes and streams them to the browser. Nothing is persisted:
 * durable history already lives in `requests` / `request_attempts`; this bus is
 * only the "what is happening right now" view, and it is deliberately
 * process-local (a single-node gateway is the supported self-hosted shape).
 *
 * SECURITY: only publish fields safe for the dashboard. Never include the
 * decrypted apiKey, proxyUrl, internal keyId, or raw provider errors — use
 * keyLabel/keyOrdinal and the already-redacted error summary instead.
 */
export type RoutingAttemptEvent = {
  type: 'attempt_start' | 'attempt_end';
  ts: string;
  requestId: string | null;
  surface: string | null;
  requestedModel: string | null;
  attempt: number;
  platform: string;
  modelId: string;
  provider: string | null;
  keyLabel: string | null;
  keyOrdinal: number | null;
  endpointScope: string | null;
  outcome: string | null;
  durationMs: number | null;
  errorSummary: string | null;
};

export type RoutingAttemptInput = Omit<
  RoutingAttemptEvent,
  'ts' | 'requestId' | 'surface' | 'requestedModel' | 'outcome' | 'durationMs' | 'errorSummary'
> & Partial<Pick<RoutingAttemptEvent, 'outcome' | 'durationMs' | 'errorSummary'>>;

const CHANNEL = 'routing_attempt';
const MAX_REPLAY = 200;

const emitter = new EventEmitter();
// A dashboard tab (or several) per request is normal; don't warn at the default
// 10-listener cap just because operators opened the live view in two windows.
emitter.setMaxListeners(0);

const recent: RoutingAttemptEvent[] = [];

export function publishRoutingEvent(event: RoutingAttemptEvent): void {
  recent.push(event);
  if (recent.length > MAX_REPLAY) recent.splice(0, recent.length - MAX_REPLAY);
  emitter.emit(CHANNEL, event);
}

export function subscribeRoutingEvents(listener: (event: RoutingAttemptEvent) => void): () => void {
  emitter.on(CHANNEL, listener);
  return () => { emitter.off(CHANNEL, listener); };
}

/** The tail of recent activity, replayed to a freshly opened dashboard stream. */
export function getRecentRoutingEvents(): RoutingAttemptEvent[] {
  return recent.slice();
}
