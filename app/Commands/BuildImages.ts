import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { defineCommand, log } from '@stacksjs/cli'
import { generatePictureSet } from 'ts-images'
import { everyPhotoId, photoSourceUrl } from '../Actions/Business/imagery'

/**
 * Fetch every photograph the site uses and process it into files we serve.
 *
 * The site used to point `<img src>` straight at Unsplash's CDN: no build
 * step, resizing done by their query string, and a third party in the request
 * path of every card on every page. That is a dependency on somebody else's
 * uptime, terms and privacy behaviour for pictures that never change.
 *
 * So they are fetched once, here, and served from `public/`. `ts-images` does
 * the work: it resizes to the widths the layouts actually ask for, encodes
 * each width as AVIF and WebP and keeps whichever came out smaller, and
 * returns a SplatHash - a sixteen-byte summary of the picture that decodes
 * into a blurred data URL. That data URL is what fills the frame while the
 * real file arrives, so a card is never a blank rectangle and never jumps.
 *
 * The manifest is written next to the images and read by the views, so
 * nothing at request time has to know how any of this was produced.
 *
 * Idempotent and safe to re-run; it overwrites what it wrote last time.
 *
 *   buddy build:images
 *   buddy build:images --reencode   (re-encode from the files already here)
 */

/**
 * The widths the layouts ask for, and nothing else.
 *
 * The widest photograph on any page is the place cover, 550 CSS pixels on a
 * desktop and about 610 on a tablet; a card is under 400. At twice the pixel
 * density that is 1200 wide. A 1600 variant was only ever picked by a tablet
 * at 2x, for about a third more pixels than it could show.
 */
const WIDTHS = [
  { label: 'sm', width: 400 },
  { label: 'md', width: 800 },
  { label: 'lg', width: 1200 },
]

/**
 * How hard to compress.
 *
 * `quality` is the setting that decides fidelity. `minPsnr` is only a floor
 * that catches an encode gone wrong: when no modern format clears it,
 * ts-images falls back to a JPEG. These are photographs of grass, grain and
 * crumbs, which score a low PSNR in every codec, so the stricter default
 * floor (34) failed them all and shipped a 1600 px JPEG of 600 to 700 KB in
 * place of a WebP a third the size that looks the same. Measured on the
 * vineyard photograph at 1200 px: JPEG 630 KB, WebP at quality 60 218 KB.
 */
const ENCODING = {
  formats: ['avif', 'webp'] as Array<'avif' | 'webp'>,
  quality: 60,
  minPsnr: 25,
  fallbackQuality: 72,
}

export interface ImageEntry {
  /** Smallest variant, for `src`. */
  src: string
  /** Every variant, for `srcset`. */
  srcset: string
  width: number
  height: number
  /**
   * The SplatHash itself, base64, not the image it decodes to.
   *
   * Decoded it is a few kilobytes; a page of sixty cards cannot carry sixty of
   * those in its markup. Twenty-four characters can, and the browser decodes
   * them as the cards come into view.
   */
  blur: string
}

export default defineCommand((cli) => {
  cli
    .command('build:images', 'Fetch and process every photograph the site serves')
    .option('--force', 'Re-fetch and re-encode photographs already present in public/img/photos')
    .option('--reencode', 'Re-encode from the widest file already in public/img/photos, without fetching')
    .action(async (options: { force?: boolean, reencode?: boolean }) => {
      const ids = everyPhotoId()
      const outDir = join(process.cwd(), 'public/img/photos')
      const manifestPath = join(outDir, 'manifest.json')
      const previous: Record<string, ImageEntry> = existsSync(manifestPath)
        ? JSON.parse(readFileSync(manifestPath, 'utf8'))
        : {}
      const existing: Record<string, ImageEntry> = (options.force || options.reencode) ? {} : previous

      mkdirSync(outDir, { recursive: true })
      log.info(`Processing ${ids.length} photographs into public/img/photos`)

      const manifest: Record<string, ImageEntry> = {}
      let failed = 0

      for (const [index, id] of ids.entries()) {
        const cached = existing[id]
        if (cached && existsSync(join(process.cwd(), 'public', cached.src.replace(/^\//, '')))) {
          manifest[id] = cached
          continue
        }

        try {
          const set = await generatePictureSet({
            input: await sourceBytes(id, previous[id], Boolean(options.reencode)),
            outDir,
            name: id,
            widths: WIDTHS,
            ...ENCODING,
          })

          // Widest last: `srcset` is a set, but the ordering makes the emitted
          // attribute readable when someone looks at the HTML.
          const variants = [...set.variants].sort((a, b) => a.width - b.width)

          manifest[id] = {
            src: `/img/photos/${variants[0]!.path.split('/').pop()}`,
            srcset: variants.map(v => `/img/photos/${v.path.split('/').pop()} ${v.width}w`).join(', '),
            width: set.width,
            height: set.height,
            blur: set.splatHash,
          }

          log.info(`  ${index + 1}/${ids.length}  ${id}  ${variants.map(v => `${v.width}w ${v.format}`).join('  ')}`)
        }
        catch (error) {
          // One photograph that will not fetch is not a reason to abandon the
          // other seventy-six. What an earlier run made for it is kept if it
          // is still here; otherwise the manifest has no entry, and the views
          // fall back to the coloured ground they already draw underneath.
          failed++
          log.warn(`  ${id}: ${error instanceof Error ? error.message : String(error)}`)
          const earlier = previous[id]
          if (earlier && existsSync(join(process.cwd(), 'public', earlier.src.replace(/^\//, ''))))
            manifest[id] = earlier
        }
      }

      writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

      // A re-encode can change a variant's format (a JPEG becomes a WebP), so
      // the file it replaces has a different name. Anything the manifest no
      // longer names is a leftover, and only takes up room.
      const kept = new Set(Object.values(manifest).flatMap(entry => entry.srcset.split(', ').map(part => part.split(' ')[0]!.split('/').pop()!)))
      let removed = 0
      for (const file of readdirSync(outDir)) {
        if (file === 'manifest.json' || kept.has(file))
          continue
        rmSync(join(outDir, file))
        removed++
      }
      if (removed)
        log.info(`Removed ${removed} files no entry uses any more`)

      log.success(`Wrote ${Object.keys(manifest).length} entries${failed ? `, ${failed} failed` : ''}`)
    })
})

/**
 * The picture to encode: fetched at the widest width we emit, or with
 * `--reencode` the widest file a previous run left here, so a change to the
 * settings above can be applied without fetching anything.
 */
async function sourceBytes(id: string, previous: ImageEntry | undefined, reencode: boolean): Promise<Uint8Array> {
  if (reencode) {
    const widest = previous?.srcset.split(', ').at(-1)?.split(' ')[0]
    if (!widest)
      throw new Error('no earlier file to re-encode')
    return new Uint8Array(readFileSync(join(process.cwd(), 'public', widest.replace(/^\//, ''))))
  }

  const response = await fetch(photoSourceUrl(id, WIDTHS.at(-1)!.width))
  if (!response.ok)
    throw new Error(`HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}
