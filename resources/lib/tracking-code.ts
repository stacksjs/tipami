/** The tracking code in what somebody typed: the code on its own, or the whole link they copied. */
export function trackingCodeFrom(given: string): string {
  const text = given.trim()
  const inLink = text.match(/[?&]code=([^&#\s]+)/)?.[1]
  if (!inLink)
    return /[\s/]/.test(text) ? '' : text
  try {
    return decodeURIComponent(inLink)
  }
  catch {
    return inLink
  }
}
