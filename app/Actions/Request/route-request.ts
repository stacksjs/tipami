import type { RequestFor } from '@stacksjs/bun-router/runtime'
import type { Request as StacksRequest } from '@stacksjs/router'

/**
 * The request a route handler receives for `TPath`, with `params` narrowed to
 * the placeholders the path declares.
 *
 * The same type an inline arrow gets from `route.get(path, request => ...)`,
 * named so a handler written as a function in app/Actions keeps it.
 */
export type RouteRequest<TPath extends string> = Omit<StacksRequest, 'params' | 'getParam' | 'getParamAsInt'>
  & Pick<RequestFor<TPath>, 'params' | 'getParam'>
  & {
    getParamAsInt: (key: keyof RequestFor<TPath>['params'] & string) => number | null
  }
