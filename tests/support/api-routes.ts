import routes from '../../app/Routes'

/**
 * Registers every route file app/Routes.ts mounts under `/api`, in the order
 * it lists them, on the shared router.
 *
 * Without the `/api` prefix: the API process adds it when it mounts the files,
 * so a test requests `/orders/quote` where a client requests
 * `/api/orders/quote`. Read from the registry rather than listed here, so a
 * route file added there is under test the moment it exists.
 */
export async function loadApiRoutes(): Promise<void> {
  for (const [key, definition] of Object.entries(routes)) {
    const entry = typeof definition === 'string' ? { path: definition, prefix: undefined } : definition
    const prefix = entry.prefix ?? (key === 'web' ? '' : key)
    if (prefix.replace(/^\//, '') === 'api')
      await import(`../../routes/${entry.path}`)
  }
}
