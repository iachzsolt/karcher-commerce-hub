/*
 * E2.4 S3: READ-ONLY Allegro adapters for publication command recovery.
 *
 * Exactly two GET requests exist here:
 *   GET {apiUrl}/sale/offer-publication-commands/{commandId}/tasks
 *   GET {apiUrl}/sale/product-offers/{offerId}
 * The HTTP client is injected (allegro-auth.ts passes its allegroFetch) and is only
 * ever called with method GET. Every response is mapped to the S1 observation types
 * with the exact HTTP status; anything ambiguous is reported as such (never as a
 * definite answer) and the pure decision function fails closed.
 * Transport failures (timeout, network) are thrown and mapped by the orchestrator.
 */
import { parseTaskListBody, type OfferObservation, type TaskObservation } from './publication-command-recovery.js'

export type RecoveryHttpClient = (url: string, init: { method: 'GET'; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>

export const RECOVERY_READ_TIMEOUT_MS = 10_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function boundedRetryAfter(response: Response): string | null {
  const value = response.headers.get('retry-after')?.trim()
  return value && /^[0-9A-Za-z ,:+-]{1,64}$/.test(value) ? value : null
}

export function createRecoveryReadAdapters(options: {
  apiUrl: string
  accessToken: string
  http: RecoveryHttpClient
  timeoutMs?: number
}): {
  fetchTasks: (commandId: string) => Promise<TaskObservation['result']>
  fetchOffer: (offerId: string) => Promise<Omit<OfferObservation, 'at'>>
} {
  const headers = { Authorization: `Bearer ${options.accessToken}`, Accept: 'application/vnd.allegro.public.v1+json' }
  const get = (url: string) => options.http(url, { method: 'GET', signal: AbortSignal.timeout(options.timeoutMs ?? RECOVERY_READ_TIMEOUT_MS), headers })
  return {
    async fetchTasks(commandId) {
      if (!UUID.test(commandId)) throw new Error('INVALID_COMMAND_ID')
      const response = await get(`${options.apiUrl}/sale/offer-publication-commands/${encodeURIComponent(commandId)}/tasks`)
      const retryAfter = response.status === 429 ? boundedRetryAfter(response) : null
      if (response.status !== 200) return { kind: 'HTTP', httpStatus: response.status, ...(retryAfter ? { retryAfter } : {}) }
      let body: unknown
      try { body = await response.json() } catch { return { kind: 'HTTP', httpStatus: 200, tasks: null } }
      return { kind: 'HTTP', httpStatus: 200, tasks: parseTaskListBody(body) }
    },
    async fetchOffer(offerId) {
      if (!/^\d+$/.test(offerId)) throw new Error('INVALID_OFFER_ID')
      const response = await get(`${options.apiUrl}/sale/product-offers/${encodeURIComponent(offerId)}`)
      const retryAfter = response.status === 429 ? boundedRetryAfter(response) : null
      if (response.status !== 200) return { httpStatus: response.status, id: null, status: null, complete: false, ...(retryAfter ? { retryAfter } : {}) }
      let body: unknown
      try { body = await response.json() } catch { return { httpStatus: 200, id: null, status: null, complete: false } }
      const offer = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as { id?: unknown; publication?: unknown } : null
      const publication = offer && typeof offer.publication === 'object' && offer.publication !== null ? offer.publication as { status?: unknown } : null
      const id = typeof offer?.id === 'string' ? offer.id : null
      const status = typeof publication?.status === 'string' ? publication.status : null
      return { httpStatus: 200, id, status, complete: id !== null && status !== null }
    },
  }
}
