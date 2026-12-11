const coverPhoto = 'img.cover-photo'
const coverFrame = '.cover'
const decoderPath = '/js/splathash.js'
const photoSources = new WeakMap<HTMLImageElement, string>()
let decoder: Promise<{
  splatHashFromBase64: (hash: string) => Uint8Array
  splatHashToDataURL: (hash: Uint8Array) => string
}> | undefined

function sourceOf(photo: HTMLImageElement): string {
  return JSON.stringify([photo.getAttribute('src'), photo.getAttribute('srcset'), photo.getAttribute('sizes')])
}

export function observeStorefrontCovers(): () => void {
  const root = globalThis.document?.documentElement
  if (!root)
    return () => {}

  const frameHashes = new WeakMap<HTMLElement, string>()
  const observed = new Set<HTMLElement>()
  const changed = new Set<Element>()
  let animation = 0
  let active = true

  function showPhoto(photo: HTMLImageElement, loaded: boolean) {
    photoSources.set(photo, sourceOf(photo))
    photo.toggleAttribute('data-loaded', loaded)
    photo.toggleAttribute('data-failed', !loaded)
  }

  function syncPhoto(photo: HTMLImageElement) {
    const source = sourceOf(photo)
    const previous = photoSources.get(photo)
    photoSources.set(photo, source)
    if (previous !== undefined && previous !== source) {
      photo.removeAttribute('data-loaded')
      photo.removeAttribute('data-failed')
    }
    // A cached photo can finish before it joins this page's observers.
    // A complete lazy image with no dimensions has not necessarily failed.
    if (photo.complete && photo.naturalWidth > 0)
      showPhoto(photo, true)
  }

  function captureImageState(event: Event) {
    const photo = event.target
    if (!(photo instanceof HTMLImageElement) || !photo.matches(coverPhoto))
      return
    if (event.type === 'load' && photo.naturalWidth > 0)
      showPhoto(photo, true)
    else if (event.type === 'error' && (photo.getAttribute('src') || photo.getAttribute('srcset')))
      showPhoto(photo, false)
  }

  async function paintPlaceholder(frame: HTMLElement, hash: string) {
    try {
      decoder ??= import(decoderPath)
      const { splatHashFromBase64, splatHashToDataURL } = await decoder
      if (!active || !frame.isConnected || frame.dataset.blur !== hash)
        return
      frame.style.backgroundImage = `url("${splatHashToDataURL(splatHashFromBase64(hash))}")`
      frame.dataset.blurred = hash
    }
    catch {
      // The cover's colour and mark already provide a fallback.
    }
  }

  const nearby = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting || !(entry.target instanceof HTMLElement))
        continue
      const frame = entry.target
      nearby?.unobserve(frame)
      observed.delete(frame)
      const hash = frame.dataset.blur
      if (hash)
        void paintPlaceholder(frame, hash)
    }
  }, { rootMargin: '400px' }) : undefined

  function syncFrame(frame: HTMLElement) {
    const hash = frame.dataset.blur ?? ''
    if (frameHashes.get(frame) === hash)
      return
    frameHashes.set(frame, hash)
    if (hash && frame.dataset.blurred === hash)
      return
    if (frame.hasAttribute('data-blurred')) {
      frame.removeAttribute('data-blurred')
      frame.style.removeProperty('background-image')
    }
    nearby?.unobserve(frame)
    if (nearby && hash) {
      observed.add(frame)
      nearby.observe(frame)
    }
    else {
      observed.delete(frame)
    }
  }

  function scan(node: Element) {
    if (node instanceof HTMLImageElement && node.matches(coverPhoto))
      syncPhoto(node)
    if (node instanceof HTMLElement && node.matches(coverFrame))
      syncFrame(node)
    node.querySelectorAll<HTMLImageElement>(coverPhoto).forEach(syncPhoto)
    node.querySelectorAll<HTMLElement>('.cover[data-blur]').forEach(syncFrame)
  }

  function flush() {
    animation = 0
    for (const frame of observed) {
      if (!frame.isConnected) {
        nearby?.unobserve(frame)
        observed.delete(frame)
        frameHashes.delete(frame)
      }
    }
    for (const node of changed) {
      if (node.isConnected)
        scan(node)
    }
    changed.clear()
  }

  const changes = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof Element) {
        changed.add(record.target)
      }
      else {
        for (const node of record.addedNodes) {
          if (node instanceof Element)
            changed.add(node)
        }
      }
    }
    if (!animation)
      animation = requestAnimationFrame(flush)
  })
  changes.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'sizes', 'data-blur'] })
  root.addEventListener('load', captureImageState, true)
  root.addEventListener('error', captureImageState, true)
  scan(root)

  return () => {
    active = false
    cancelAnimationFrame(animation)
    changes.disconnect()
    nearby?.disconnect()
    root.removeEventListener('load', captureImageState, true)
    root.removeEventListener('error', captureImageState, true)
  }
}
