import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { slug } from './android-checkout'
import { packageName, startAndroidDevice } from './android-device'
import { guestTotal, prepareGroupOrderFixture } from './group-order-fixture'

const [apk, , artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
const origin = Bun.env.APP_URL ?? 'http://localhost:47227'
const fixture = await prepareGroupOrderFixture(origin)
const device = await startAndroidDevice(sdk, artifacts)

const relay = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request, server) {
    const { pathname, search } = new URL(request.url)
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    server.timeout(request, 21)
    const response = await fetch(new URL(pathname + search, origin), {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    await fixture.observe(pathname, request.method, response, () => server.timeout(request, 90))
    return response
  },
})

// UI Automator supplies XML attributes and can escape punctuation in labels.
const incoming = (host: string) => new RegExp(`${host}.* group order\\.$`)

async function openInvitation({ link, host }: typeof fixture.first) {
  await device.open(link)
  await device.visible('Join the group order')
  await device.visible(incoming(host))
}

async function join(guest: string) {
  await device.enterText('native-group-name', guest)
  await device.press('native-group-submit')
  await device.visible(`Adding as ${guest}`, 'down', false, undefined, undefined, 'native-place-scroll')
}

try {
  await device.adb('reverse', 'tcp:47227', `tcp:${relay.port}`)
  await device.adb('install', apk)
  await openInvitation(fixture.first)
  await join(fixture.first.guest)
  await fixture.holdFirstRefresh()
  await openInvitation(fixture.second)
  await fixture.releaseFirstRefresh()
  await join(fixture.second.guest)
  await device.visible(incoming(fixture.second.host))
  await device.press(fixture.menuAction, 'down', 'native-place-scroll')
  await device.press('native-dish-add-cta')
  await device.screenshot('second-group-order')
  await fixture.splitBill()
  await device.visible(guestTotal, 'up', false, undefined, undefined, 'native-place-scroll')
  await device.visible('Pay my share', 'down', false, undefined, undefined, 'native-place-scroll')
  await device.adb('shell', 'am', 'force-stop', packageName)
  await device.open('places/' + slug)
  await device.visible(guestTotal, 'down', false, undefined, undefined, 'native-place-scroll')
  await device.visible('Pay my share', 'down', true, undefined, undefined, 'native-place-scroll')
  const evidence = await fixture.verify()
  await device.screenshot('private-guest-bill')
  await Bun.write(resolve(artifacts, 'group-order.json'), JSON.stringify(evidence, null, 2))
  console.log('Android joined a second group during an earlier refresh and added one dish to the second group only.')
}
catch (error) {
  await device.screenshot('failed-group-order').catch(() => {})
  await Bun.write(resolve(artifacts, 'failed-group-order-ui.json'), JSON.stringify(await device.uiNodes(), null, 2))
  throw error
}
finally {
  fixture.close()
  relay.stop(true)
  await device.dispose()
}
