/** Inspect the installed app's outbound request. Keep credentials out of test artifacts. */
export function hasSignedWritePair(headers: Headers): boolean {
  const token = headers.get('X-CSRF-Token')
  if (!token || !/^[a-f0-9]{32,128}$/i.test(token) || !/^Bearer \S+$/i.test(headers.get('Authorization') ?? ''))
    return false
  const cookies = (headers.get('Cookie') ?? '').split(';').map(value => value.trim())
    .filter(value => value.startsWith('X-CSRF-Token='))
  return cookies.length === 1 && cookies[0] === 'X-CSRF-Token=' + token
}
