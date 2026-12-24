/**
 * Scroll-triggered frosted navigation for the Rex-inspired home bento layout.
 *
 * At y = 0 on desktop, the home hero owns 100% of the first frame and the
 * storefront header retracts cleanly above the viewport. Once `.home-hero`
 * leaves the viewport (or whenever keyboard focus enters the header), the
 * frosted header glides into view. When JS is off, `data-home-nav` is never
 * set, so the header remains visible by default.
 */
export function observeHomeBentoNav(): () => void {
  const doc = globalThis.document
  const root = doc?.documentElement
  const body = doc?.body
  if (!doc || !root || !body)
    return () => {}

  body.setAttribute('data-home-bento', 'true')
  root.setAttribute('data-home-nav', 'ready')

  const hero = doc.querySelector<HTMLElement>('.home-hero')
  const setShown = (shown: boolean) => {
    if (shown)
      root.setAttribute('data-home-nav-shown', 'true')
    else
      root.removeAttribute('data-home-nav-shown')
  }

  if (!hero || typeof IntersectionObserver !== 'function') {
    setShown(true)
    return () => {
      body.removeAttribute('data-home-bento')
      root.removeAttribute('data-home-nav')
      root.removeAttribute('data-home-nav-shown')
    }
  }

  const updateFromRect = () => {
    const rect = hero.getBoundingClientRect()
    // Reveal once the bulk of the hero has scrolled past the top edge.
    setShown(rect.bottom <= 84)
  }

  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[0]
      if (!entry)
        return
      setShown(!entry.isIntersecting && entry.boundingClientRect.top < 0)
    },
    {
      threshold: 0.06,
      rootMargin: '-64px 0px 0px 0px',
    },
  )

  observer.observe(hero)
  updateFromRect()

  return () => {
    observer.disconnect()
    body.removeAttribute('data-home-bento')
    root.removeAttribute('data-home-nav')
    root.removeAttribute('data-home-nav-shown')
  }
}
