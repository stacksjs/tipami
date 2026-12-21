import type { LibraryConfig } from '@stacksjs/types'

/**
 * **Library Configuration**
 *
 * Tipami is a private application, not a library: nothing under `resources/`
 * is published to npm. `releaseable: false` keeps `buddy release` from
 * generating library entry points or planning package publications, so an
 * app release only bumps, tags and creates the GitHub release.
 *
 * To ship part of `resources/` as a package later, add an entry to `packages`
 * (see `buddy libs`) and turn `releaseable` back on.
 */
export default {
  name: 'tipami',
  owner: '@stacksjs',
  repository: 'stacksjs/tipami',
  license: 'MIT',
  author: 'Chris Breuer',
  contributors: ['Chris Breuer <chris@stacksjs.com>'],
  defaultLanguage: 'en',
  releaseable: false,
  packages: [],
} satisfies LibraryConfig
