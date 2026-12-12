const dictionaries = new WeakMap<HTMLElement, { source: string, messages: Record<string, unknown> }>()

export function pageLocale(): string {
  return globalThis.document?.getElementById?.('tipami-i18n')?.dataset?.locale
    || globalThis.document?.documentElement?.lang || 'en'
}

// A navigation replaces the page holders, and a component can mount after
// the first lookup. Cache parsed data only for the lifetime of its holder.
function dictionary(holder: HTMLElement) {
  const source = holder.dataset.i18nStrings ?? ''
  const cached = dictionaries.get(holder)
  if (cached?.source === source)
    return cached.messages

  let messages: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(source)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      messages = parsed
  }
  catch {
    // A malformed component dictionary leaves the shared copy available.
  }
  dictionaries.set(holder, { source, messages })
  return messages
}

export function say(key: string, fallback = ''): string {
  const holders = globalThis.document?.querySelectorAll?.<HTMLElement>('[data-i18n-strings]')
  if (!holders)
    return fallback || key
  for (let index = holders.length - 1; index >= 0; index--) {
    const holder = holders[index]
    if (!holder)
      continue
    const message = dictionary(holder)[key]
    if (typeof message === 'string' && message)
      return message
  }
  return fallback || key
}
