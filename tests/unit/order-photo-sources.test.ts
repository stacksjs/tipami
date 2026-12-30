import { afterEach, expect, spyOn, test } from 'bun:test'
import { createPhotoSources, shrinkPhoto } from '../../resources/lib/order-photos'

const originals = ['fetch', 'document', 'createImageBitmap'].map(name => ({ name, descriptor: Object.getOwnPropertyDescriptor(globalThis, name) }))

afterEach(() => {
  for (const { name, descriptor } of originals) {
    if (descriptor)
      Object.defineProperty(globalThis, name, descriptor)
    else
      Reflect.deleteProperty(globalThis, name)
  }
})

test('a failed draw closes the bitmap and keeps the original file', async () => {
  let closed = false
  Object.assign(globalThis, {
    createImageBitmap: async () => ({ width: 8, height: 8, close() { closed = true } }),
    document: { createElement: () => ({ getContext: () => ({ drawImage() { throw new Error('Canvas unavailable') } }) }) },
  })
  const original = new Blob(['photo'], { type: 'image/png' })
  expect(await shrinkPhoto(original)).toBe(original)
  expect(closed).toBe(true)
})

test('private photos are revoked when removed, when disposed mid-fetch and upon remount', async () => {
  const revoked = spyOn(URL, 'revokeObjectURL')
  try {
    Object.assign(globalThis, { fetch: async () => new Response('photo') })
    const album = createPhotoSources()
    const first = await album.photoSource('/api/photos/1')
    expect(first).toStartWith('blob:')
    expect(await album.photoSource('/api/photos/1')).toBe(first)
    const loading = album.photoSource('/api/photos/2')
    album.dispose()
    const second = await loading
    expect(revoked).toHaveBeenCalledWith(first)
    expect(revoked).toHaveBeenCalledWith(second)
    const remounted = createPhotoSources()
    const third = await remounted.photoSource('/api/photos/1')
    expect(third).toStartWith('blob:')
    expect(third).not.toBe(first)
    remounted.dispose()
    await Promise.resolve()
    expect(revoked).toHaveBeenCalledWith(third)
  }
  finally {
    revoked.mockRestore()
  }
})
