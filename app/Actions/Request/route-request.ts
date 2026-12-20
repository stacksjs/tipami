import type { RequestFor } from '@stacksjs/bun-router/runtime'

/**
 * The request a route handler receives for `TPath`, with `params` narrowed to
 * the placeholders the path declares.
 *
 * The same type an inline arrow gets from `route.get(path, request => ...)`,
 * named so a handler written as a function in app/Actions keeps it.
 */
export type RouteRequest<TPath extends string> = Omit<RequestFor<TPath>, 'getParamAsInt'> & {
  getParamAsInt: (key: keyof RequestFor<TPath>['params'] & string) => number | null
}
