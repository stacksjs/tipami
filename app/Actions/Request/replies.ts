import { response } from '@stacksjs/router'
import type { Viewer } from '../Account/access'
import { t } from '../Locale/translate'

/** A request that needs someone signed in (401) or someone else (403). */
export function refuse(viewer: Viewer | null) {
  return viewer
    ? response.json({ message: 'That is not yours to do.' }, 403)
    : response.json({ message: 'Sign in first.' }, 401)
}

/**
 * The public demo operator reached for something that is not the demo's (see
 * Account/demo-scope.ts). Never cached: whether a request is refused depends on
 * who sent it.
 */
export function demoRefusal() {
  return Response.json({ message: t('demo_scope.refused'), code: 'demo_scope' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } })
}

/** Headers for a reply about one person or one order: never stored by a shared cache. */
export const privateNoStore = { 'Cache-Control': 'private, no-store' }
