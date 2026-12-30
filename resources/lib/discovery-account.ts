import type { FollowedPlaceProof } from '../../app/Actions/Social/discovery'
import { apiGet, send } from '../functions/session'

type DiscoveryAccountView = {
  saved: (slugs: string[]) => void
  proof: (value: Record<string, FollowedPlaceProof>) => void
  taste: (cuisines: string[], dietaryTags: string[]) => void
  failed: (failed: boolean) => void
  changed: (saved: boolean) => void
}

/** A single account owns the personal badges and all optimistic heart writes. */
export function discoveryAccount(view: DiscoveryAccountView, read = apiGet, write = send) {
  let account = new AbortController()
  let saved = new Set<string>()
  let ready = Promise.resolve(false)
  const pending = new Set<string>()

  async function data(url: string, signal: AbortSignal) {
    try {
      const res = await read(url, 'no-store', signal)
      return res.ok ? (await res.json()).data : null
    }
    catch {
      return null
    }
  }

  async function loadSaved(signal: AbortSignal) {
    const items = await data('/api/saved', signal)
    if (signal.aborted || !Array.isArray(items))
      return false
    saved = new Set(items.map(item => item.slug))
    view.saved([...saved])
    return true
  }

  async function refresh(signedIn: boolean) {
    account.abort()
    account = new AbortController()
    const { signal } = account
    pending.clear()
    saved.clear()
    view.saved([])
    view.failed(false)
    view.proof({})
    view.taste([], [])
    ready = loadSaved(signal)
    if (!signedIn) {
      await ready
      return
    }
    await Promise.all([
      ready,
      data('/api/social/proof', signal).then((proof) => {
        if (!signal.aborted && proof && typeof proof === 'object')
          view.proof(proof)
      }),
      data('/api/profile', signal).then((profile) => {
        if (!signal.aborted && profile)
          view.taste(Array.isArray(profile.favoriteCuisines) ? profile.favoriteCuisines : [], Array.isArray(profile.dietaryTags) ? profile.dietaryTags : [])
      }),
    ])
  }

  function setSaved(slug: string, value: boolean) {
    if (value)
      saved.add(slug)
    else
      saved.delete(slug)
    view.saved([...saved])
  }

  async function toggle(slug: string) {
    if (pending.has(slug))
      return
    const { signal } = account
    pending.add(slug)
    if (!await ready) {
      if (signal.aborted)
        return
      pending.delete(slug)
      view.failed(true)
      ready = loadSaved(signal)
      return
    }
    if (signal.aborted)
      return

    view.failed(false)
    const before = saved.has(slug)
    setSaved(slug, !before)
    try {
      const res = await write(`/api/businesses/${encodeURIComponent(slug)}/save`, { saved: !before }, signal)
      const result = res.ok ? (await res.json()).data : null
      if (signal.aborted)
        return
      if (typeof result?.saved !== 'boolean')
        throw new Error('Save failed')
      setSaved(slug, result.saved)
      view.changed(result.saved)
    }
    catch {
      if (!signal.aborted) {
        setSaved(slug, before)
        view.failed(true)
      }
    }
    finally {
      if (!signal.aborted)
        pending.delete(slug)
    }
  }

  return { refresh, toggle, stop: () => account.abort() }
}
