import { apiGet, discard, upload } from '../functions/session'

/**
 * Photographs on an order, from the browser's side.
 *
 * Two things a plain `<input type="file">` and a plain `<img>` do not do here.
 *
 * Sending: a phone camera writes four megabytes for a picture that will be
 * shown four hundred pixels wide. It is scaled down on the phone first, so a
 * courier on a kerb with one bar of signal can still send it. The server
 * decodes and re-encodes whatever arrives regardless (photos.ts), so this is a
 * courtesy to the connection and not the thing that keeps a photograph clean.
 *
 * Showing: most of these photographs are private, and what proves who is
 * asking travels in headers this app sets (`session.ts`), which an `<img>`
 * never sends. So a private photograph is fetched the way the rest of the API
 * is and shown from memory.
 */

export interface PhotoRef {
  id: string
  url: string
  kind: 'dropoff' | 'instruction' | 'dish'
}

/** The longest edge sent. The server keeps 1600; sending more is only slower. */
const SEND_MAX_EDGE = 1600

/** Scale a picture down before sending it. Anything that cannot be drawn is sent as it is, for the server to judge. */
export async function shrinkPhoto(file: Blob): Promise<Blob> {
  let bitmap: ImageBitmap | undefined
  try {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined')
      return file

    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = Math.min(1, SEND_MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    // Already small and already a JPEG: drawing it again would only soften it.
    if (scale === 1 && file.type === 'image/jpeg')
      return file

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context)
      return file
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)

    const drawn = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    return drawn ?? file
  }
  catch {
    return file
  }
  finally {
    bitmap?.close()
  }
}

export type UploadAnswer = { ok: true, photo: PhotoRef } | { ok: false, message: string }

/** Send one photograph. `kind` is left out for a courier's proof, where the address already says what it is. */
export async function uploadPhoto(url: string, file: Blob, kind?: 'instruction' | 'dish'): Promise<UploadAnswer> {
  try {
    const form = new FormData()
    form.append('photo', await shrinkPhoto(file), 'photo.jpg')
    if (kind)
      form.append('kind', kind)
    const response = await upload(url, form, AbortSignal.timeout(20_000))
    const body = await response.json().catch(() => ({}))
    return response.ok && body.data ? { ok: true, photo: body.data } : { ok: false, message: String(body.message ?? '') }
  }
  catch {
    return { ok: false, message: '' }
  }
}

export async function removePhoto(url: string): Promise<boolean> {
  try {
    return (await discard(url)).ok
  }
  catch {
    return false
  }
}

/**
 * Private URLs belong to one mounted view, so another view cannot invalidate
 * a picture that is still displayed. Release stale fetches even if they finish
 * after the owner unmounts.
 */
export function createPhotoSources() {
  const shown = new Map<string, Promise<string>>()

  function release(url: string): void {
    const source = shown.get(url)
    shown.delete(url)
    void source?.then((src) => {
      if (src)
        URL.revokeObjectURL(src)
    })
  }

  function retain(urls: Set<string>): void {
    for (const url of shown.keys()) {
      if (!urls.has(url))
        release(url)
    }
  }

  function source(url: string): Promise<string> {
    const previous = shown.get(url)
    if (previous)
      return previous
    const next = apiGet(url, 'no-store', AbortSignal.timeout(20_000))
      .then(async response => response.ok ? URL.createObjectURL(await response.blob()) : '')
      .catch(() => '')
    shown.set(url, next)
    void next.then((value) => {
      if (!value && shown.get(url) === next)
        shown.delete(url)
    })
    return next
  }

  function photoSource(url: string): Promise<string> {
    retain(new Set([url]))
    return url ? source(url) : Promise.resolve('')
  }

  async function photoSources<T extends PhotoRef>(photos: T[]): Promise<Array<T & { src: string }>> {
    retain(new Set(photos.map(photo => photo.url)))
    return (await Promise.all(photos.map(async photo => ({ ...photo, src: await source(photo.url) })))).filter(photo => photo.src)
  }

  return { photoSource, photoSources, release, dispose: () => retain(new Set()) }
}
