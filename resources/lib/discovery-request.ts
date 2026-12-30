import { apiGet } from '../functions/session'

type Status = { failed: (value: boolean) => void, busy?: (value: boolean) => void }

/** A list, next page or map only accepts results and errors for its current query. */
export function discoveryRequest<T extends { data: unknown[] }>(status: Status, read = apiGet) {
  let active: AbortController | undefined

  function reset() {
    active?.abort()
    active = undefined
    status.failed(false)
    status.busy?.(false)
  }

  async function load(params: string, current: () => boolean, apply: (page: T) => void) {
    if (!current())
      return
    active?.abort()
    const request = new AbortController()
    active = request
    status.busy?.(true)
    status.failed(false)
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12000)])
      const response = await read(`/api/businesses?${params}`, 'no-store', signal)
      const page = response.ok ? await response.json() as T : null
      if (!page || !Array.isArray(page.data))
        throw new Error('Places are unavailable')
      if (active === request && current())
        apply(page)
    }
    catch {
      if (active === request && current())
        status.failed(true)
    }
    finally {
      if (active === request) {
        active = undefined
        status.busy?.(false)
      }
    }
  }

  return { load, reset }
}
