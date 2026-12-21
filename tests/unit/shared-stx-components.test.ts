import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { processDirectives } from '@stacksjs/stx'
import { compileScreenSource } from '@stacksjs/stx/native'

const ROOT = process.cwd()
const COMPONENTS_DIR = join(ROOT, 'resources/components')

async function renderWebSnippet(snippet: string): Promise<string> {
  return processDirectives(
    snippet,
    { __stx_inject_css: false },
    join(ROOT, 'resources/views/_shared-test.stx'),
    {
      root: ROOT,
      componentsDir: COMPONENTS_DIR,
      partialsDir: join(ROOT, 'resources/partials'),
      layoutsDir: join(ROOT, 'resources/layouts'),
      buildMode: 'serve',
      cache: false,
    },
    new Set(),
  )
}

describe('shared web and native STX components', () => {
  test('renders web HTML and Craft native IR cleanly from the same STX components', async () => {
    const webHtml = await renderWebSnippet(`
      <LoadingScreen variant="cards" label="Loading kitchens" />
      <EmptyStateCard icon="i-hugeicons-favourite" symbol="heart" title="Nothing saved" actionLabel="Browse" actionHref="/discover" />
      <SocialAuthButton provider="apple" label="Continue with Apple" href="/auth/apple" configured="true" testID="web-apple-oauth" />
      <SocialAuthButton provider="google" label="Continue with Google" href="/auth/google" configured="true" testID="web-google-oauth" />
      <BuyerReferrals />
      <ActiveOrderBanner eyebrow="Nonna Pia" title="On the way" subtitle="10 min" ctaLabel="Track" href="/track?code=abc" />
      <SocialProofPill label="Loved by Maya" testID="web-social-proof" />
      <LocalsSealBadge label="Recommended by locals" testID="web-locals-seal" />
      <ReadAloudButton selector="main" locale="de" testID="web-read-aloud" />
    `)

    expect(webHtml).toContain('tipami-loading-shell')
    expect(webHtml).toContain('storefront-empty')
    expect(webHtml).toContain('social-auth-btn-apple')
    expect(webHtml).toContain('social-auth-btn-google')
    for (const provider of ['apple', 'google']) {
      const link = webHtml.match(new RegExp(`<a\\b[^>]*data-testid="web-${provider}-oauth"[^>]*>`))?.[0]
      expect(link).toContain('data-stx-no-router')
    }
    expect(webHtml).toContain('order-card home-order')
    expect(webHtml).toContain('id="referral-content"')
    expect(webHtml).toContain('social-proof-pill')
    expect(webHtml).toContain('Loved by Maya')
    expect(webHtml).toContain('locals-seal')
    expect(webHtml).toContain('Recommended by locals')
    expect(webHtml).toContain('read-aloud-btn')

    const nativeCompiled = await compileScreenSource(`
      <script client lang="ts">
      const onTap = () => {}
      </script>
      <View>
        <LoadingScreen variant="cards" testID="shared-loading" />
        <EmptyStateCard symbol="heart" title="Nothing saved" description="Save places to find them fast." actionLabel="Browse" testID="shared-empty" @action="onTap()" />
        <SocialAuthButton provider="apple" label="Continue with Apple" testID="shared-apple" @press="onTap()" />
        <SocialAuthButton provider="google" label="Continue with Google" testID="shared-google" @press="onTap()" />
        <BuyerReferrals />
        <ActiveOrderBanner eyebrow="Active order" title="Nonna Pia" subtitle="On the way" testID="shared-order" @open="onTap()" />
        <SocialProofPill label="Loved by Maya" testID="shared-proof" />
        <LocalsSealBadge label="Recommended by locals" testID="shared-locals" />
        <ReadAloudButton testID="shared-read-aloud" />
      </View>
    `, join(ROOT, 'resources/native/_SharedCheck.stx'), { root: ROOT, componentsDir: COMPONENTS_DIR })

    const unexpectedDiagnostics = nativeCompiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpectedDiagnostics).toEqual([])

    const serialized = JSON.stringify(nativeCompiled.document)
    expect(serialized).toContain('native-referrals-toggle')
    expect(serialized).toContain('shared-loading')
    expect(serialized).toContain('shared-empty')
    expect(serialized).toContain('shared-apple')
    expect(serialized).toContain('shared-google')
    expect(serialized).toContain('shared-order')
    expect(serialized).toContain('shared-proof')
    expect(serialized).toContain('shared-locals')
    expect(serialized).toContain('checkmark.seal.fill')
    expect(serialized).toContain('shared-read-aloud')
    expect(serialized).toContain('speaker.wave.2.fill')
    expect(serialized).toContain('apple.logo')
    expect(serialized).toContain('bicycle')
  }, 15_000)
})
