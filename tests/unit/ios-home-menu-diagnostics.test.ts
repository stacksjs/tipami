import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import {
  instrumentHomeMenuDiagnostics,
  parseHomeMenuAccessibility,
  parseHomeMenuRuntimeDiagnostic,
} from '../acceptance/ios-home-menu-diagnostics'
import { openIosDestination } from '../acceptance/ios-navigation'

test('Home cold launch deduplicates initial appear reload and avoids redundant tabAccessory updates (#285)', async () => {
  const compiled = await compileNativeBundle({
    screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
    initialScreen: 'Home',
    root: process.cwd(),
  })

  const firstCatalog = Promise.withResolvers<object>()
  let catalogRequests = 0
  let chromeWrites = 0

  const screen = mountNativeScreen(compiled.code, 'Home', {
    appURL: 'https://tipami.org',
    apiBase: 'https://tipami.org',
    platform: 'ios',
    native(module, method) {
      if (module === 'Navigation' && method === 'setChrome')
        chromeWrites++
    },
    api(path) {
      if (path.startsWith('/api/businesses?')) {
        catalogRequests++
        if (catalogRequests === 1)
          return firstCatalog.promise
        return { data: [] }
      }
      return { data: [] }
    },
  })

  try {
    await screen.waitFor(
      () => catalogRequests === 1 && screen.bars.some(options => options.tabAccessory?.path === '/carts'),
      'Home starts one initial catalog load and sets the floating search bar dock',
    )

    const accessoryWritesAfterMount = screen.bars.filter(options => 'tabAccessory' in options).length
    const chromeWritesAfterMount = chromeWrites

    // Initial viewDidAppear fires while the cold-launch load is still in flight.
    // It must neither duplicate the catalog request nor rebuild the open Home menu chrome.
    screen.appear()
    await screen.settle()
    expect(catalogRequests).toBe(1)
    expect(screen.bars.filter(options => 'tabAccessory' in options).length).toBe(accessoryWritesAfterMount)
    expect(chromeWrites).toBe(chromeWritesAfterMount)

    const dock = screen.bars.find(options => 'tabAccessory' in options)?.tabAccessory
    expect(dock?.leading?.menu?.map((item: { path: string, title: string }) => [item.path, item.title])).toContainEqual(['/orders', 'Orders'])
    expect(dock?.leading?.menu?.map((item: { path: string, title: string }) => [item.path, item.title])).toContainEqual(['/discover?region=los-angeles', 'Discover'])

    // Once the initial load settles, returning to Home still refreshes normally.
    firstCatalog.resolve({ data: [] })
    await screen.waitFor(() => screen.byTestID('native-home-scroll') !== undefined, 'Home settles after catalog response')
    await screen.settle()
    screen.appear()
    await screen.waitFor(() => catalogRequests === 2, 'subsequent appearance refreshes Home')
  }
  finally {
    screen.unmount()
  }
}, 45_000)

test('openIosDestination waits for the Home menu target before tapping it (#285)', () => {
  expect(openIosDestination('Orders', true)).toEqual([
    { command: 'tapid', text: 'craft-search-dock-leading' },
    { command: 'expectexact', text: 'Orders', seconds: 15 },
    { command: 'tapexact', text: 'Orders' },
  ])
  expect(openIosDestination('Orders', false)).toEqual([
    { command: 'tab', text: 'Orders' },
  ])
})

test('Home menu accessibility diagnostic classifies an open menu with Focused Orders cell and Home retry (#285)', () => {
  const tree = `
    Window (Main), 0x1, {{0.0, 0.0}, {402.0, 874.0}}
      Button, 0x2, {{16.0, 178.3}, {370.0, 48.0}}, identifier: 'native-home-retry', label: 'Try again'
      ScrollView, 0x3, {{0.0, 242.3}, {402.0, 597.7}}, identifier: 'native-home-scroll'
      Button, 0x4, {{16.0, 788.0}, {48.0, 48.0}}, identifier: 'craft-search-dock-leading', label: 'Discover'
      CollectionView, 0x5, {{12.0, 438.3}, {250.0, 874.0}}
        Cell, 0x6, {{12.0, 438.3}, {250.0, 43.7}}
          Button, 0x7, {{12.0, 438.3}, {250.0, 43.7}}, label: 'Discover'
        Cell, 0x8, {{12.0, 702.3}, {250.0, 43.7}}, Focused
          Button, 0x9, {{12.0, 702.3}, {250.0, 43.7}}, label: 'Orders'
        Cell, 0xa, {{12.0, 746.3}, {250.0, 43.7}}
          Button, 0xb, {{12.0, 746.3}, {250.0, 43.7}}, label: 'Account'
  `
  const report = parseHomeMenuAccessibility(tree, 'Orders')
  expect(report).toEqual({
    stage: 'menu-open-target-focused',
    targetLabel: 'Orders',
    homeScrollPresent: true,
    ordersScrollPresent: false,
    discoverScrollPresent: false,
    homeRetryPresent: true,
    leadingDockFrame: { x: 16, y: 788, width: 48, height: 48 },
    menuCollectionPresent: true,
    menuItemCount: 3,
    targetMenuItem: {
      frame: { x: 12, y: 702.3, width: 250, height: 43.7 },
      cellFocused: true,
      enabled: true,
    },
  })

  expect(parseHomeMenuAccessibility(`
    ScrollView, 0x1, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'native-home-scroll'
  `, 'Orders').stage).toBe('menu-closed-still-home')

  expect(parseHomeMenuAccessibility(`
    ScrollView, 0x1, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'native-orders-scroll'
  `, 'Orders').stage).toBe('navigated-to-orders')

  expect(parseHomeMenuAccessibility(`
    ScrollView, 0x1, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'native-discover-scroll'
  `, 'Orders').stage).toBe('navigated-to-discover')
})

test('Home menu runtime diagnostic parser and DriverTests.swift instrumentation work cleanly (#285)', () => {
  const parsed = parseHomeMenuRuntimeDiagnostic(`home-menu-diag ${JSON.stringify({
    failedStep: 'expectid native-orders-scroll',
    homeScrollExists: true,
    ordersScrollExists: false,
    homeRetryExists: true,
    leadingDockExists: true,
    leadingDockHittable: false,
    leadingDockFrame: { x: 16, y: 788, width: 48, height: 48 },
    targetMenuButtonExists: true,
    targetMenuButtonHittable: true,
    targetMenuButtonFrame: { x: 12, y: 702.3, width: 250, height: 43.7 },
  })}`)
  expect(parsed).toEqual({
    failedStep: 'expectid native-orders-scroll',
    homeScrollExists: true,
    ordersScrollExists: false,
    homeRetryExists: true,
    leadingDockExists: true,
    leadingDockHittable: false,
    leadingDockFrame: { x: 16, y: 788, width: 48, height: 48 },
    targetMenuButtonExists: true,
    targetMenuButtonHittable: true,
    targetMenuButtonFrame: { x: 12, y: 702.3, width: 250, height: 43.7 },
  })

  const dir = mkdtempSync(join(tmpdir(), 'tipami-home-menu-diag-'))
  try {
    const templatePath = resolve(process.cwd(), 'node_modules/craft-native/dist/ios/templates/testing/DriverTests.swift.template')
    const driverPath = join(dir, 'DriverTests.swift')
    writeFileSync(driverPath, readFileSync(templatePath, 'utf8'))

    expect(instrumentHomeMenuDiagnostics(driverPath)).toBe(true)
    const instrumented = readFileSync(driverPath, 'utf8')
    expect(instrumented).toContain('note("home-menu-diag \\(json)")')
    expect(instrumented).toContain('check(idFound, "expectid \\(id)")')
    expect(instrumented).toContain('check(false, "tapexact \\(arg): element not found")')

    expect(instrumentHomeMenuDiagnostics(driverPath)).toBe(true)
    expect(readFileSync(driverPath, 'utf8')).toBe(instrumented)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
