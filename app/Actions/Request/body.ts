import type { RequestInstance } from '@stacksjs/types'

/** A JSON or form body as a plain record, whichever way the request carries it. */
export async function readJsonBody(request: any): Promise<Record<string, any>> {
  if (typeof request?.all === 'function')
    return (await request.all()) ?? {}
  if (typeof request?.json === 'function')
    return (await request.json().catch(() => ({}))) ?? {}
  return request?.body ?? {}
}

/** The bytes of an uploaded photo or file, with the multipart fields beside it, or a raw body. */
export async function readUploadBytes(request: RequestInstance): Promise<{ bytes: Uint8Array, fields: Record<string, string> } | null> {
  const contentType = request.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('multipart/form-data')) {
    const file = request.file('photo') ?? request.file('file')
    if (!file)
      return null
    const fields: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(request.formBody ?? {})) {
      const field = Array.isArray(value) ? value.at(-1) : value
      if (typeof field === 'string')
        fields[key] = field
    }
    return { bytes: new Uint8Array(await file.arrayBuffer()), fields }
  }
  if (typeof request?.arrayBuffer === 'function') {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.length > 0)
      return { bytes: buf, fields: {} }
  }
  return null
}

/**
 * The one file a photo upload carries, as bytes, with the `kind` beside it.
 *
 * Stacks parses the multipart body before routing. The photo's bytes determine
 * its format in photos.ts.
 */
export async function uploadedPhoto(request: RequestInstance): Promise<{ bytes: Uint8Array | null, kind: string }> {
  const file = request.file('photo')
  const field = request.formBody?.kind
  const kind = String(Array.isArray(field) ? field[0] ?? '' : field ?? '')
  return { bytes: file ? new Uint8Array(await file.arrayBuffer()) : null, kind }
}
