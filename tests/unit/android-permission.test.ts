import { expect, test } from 'bun:test'
import { locationPermissionButton, turnOffAndroidAnimations } from '../acceptance/android-permission'

const activity = 'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity'
const permission = 'com.google.android.permissioncontroller'
const focused = (owner: string) => `mCurrentFocus=Window{7e3790b u0 ${owner}/${activity}}`
const button = {
  'package': permission,
  'resource-id': 'com.android.permissioncontroller:id/permission_allow_foreground_only_button',
  'enabled': 'true',
  'bounds': '[133,1398][947,1545]',
}

test('the courier driver leaves accessibility alone until the permission window has focus', async () => {
  for (const window of [
    'mCurrentFocus=null',
    'mCurrentFocus=Window{ddd u0 org.tipami.app/.MainActivity}\nmFocusedApp=' + activity,
    focused('org.tipami.app'),
    'mCurrentFocus=Window{ddd u0 Application Not Responding: ' + permission + '}',
  ]) {
    let reads = 0
    expect(await locationPermissionButton(window, async () => {
      reads++
      return [button]
    }, 'allow_foreground_only')).toBeUndefined()
    expect(reads).toBe(0)
  }
})

test('only an enabled visible permission choice in the focused controller can be tapped', async () => {
  const nodes = async () => [
    { ...button, package: 'org.tipami.app' },
    { ...button, enabled: 'false' },
    { ...button, bounds: '[0,0][0,0]' },
    button,
  ]
  expect(await locationPermissionButton(focused(permission), nodes, 'allow_foreground_only')).toBe(button)
  expect(await locationPermissionButton(focused(permission), nodes, 'deny')).toBeUndefined()
  const android = 'com.android.permissioncontroller'
  const deny = { ...button, 'package': android, 'resource-id': android + ':id/permission_deny_button' }
  expect(await locationPermissionButton(focused(android), async () => [deny], 'deny')).toBe(deny)
})

test('the courier journey turns every Android animation off before it opens the app', async () => {
  const commands: string[] = []
  await turnOffAndroidAnimations(async (...args) => {
    commands.push(args.join(' '))
    return ''
  })
  expect(commands).toEqual([
    'shell settings put global window_animation_scale 0',
    'shell settings put global transition_animation_scale 0',
    'shell settings put global animator_duration_scale 0',
  ])

  const journey = await Bun.file(new URL('../acceptance/android-courier.ts', import.meta.url)).text()
  const turnedOff = journey.indexOf('await turnOffAndroidAnimations(adb)')
  expect(turnedOff).toBeGreaterThan(0)
  expect(turnedOff).toBeLessThan(journey.indexOf('await open('))
})
