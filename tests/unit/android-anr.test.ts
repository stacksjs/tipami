import { expect, test } from 'bun:test'
import { collectAndroidAnr, readAndroidAnrEvents, readAndroidAnrStacks } from '../acceptance/android-anr'

test('captures the main and render stacks belonging to the reported Android ANR owner', () => {
  const events = readAndroidAnrEvents([
    '1796302800.120   587  3135 I am_anr  : [0,982,com.android.launcher3,0,Input dispatching timed out]',
    '         1796302802.410   587  3135 I am_anr  : [0,1244,com.google.android.permissioncontroller,0,Input dispatching timed out (GrantPermissionsActivity, no focused window)]',
  ].join('\n'))
  expect(events).toEqual([
    { timestamp: 1796302800.120, pid: 982, processName: 'com.android.launcher3', reason: 'Input dispatching timed out' },
    { timestamp: 1796302802.410, pid: 1244, processName: 'com.google.android.permissioncontroller', reason: 'Input dispatching timed out (GrantPermissionsActivity, no focused window)' },
  ])
  const traces = `----- pid 1244 at 2026-12-03 13:20:02 -----
Cmd line: com.google.android.permissioncontroller
"main" prio=5 tid=1 Blocked
  native: #00 pc 00124abc /apex/com.android.art/lib64/libart.so (Wait+8)
  native: #01 pc 004e15a8  /system/lib64/libhwui.so (android::uirenderer::RenderProxy::setStopped+32) (BuildId: ef1b07470a106b29f768d74baf71122d)
  at android.os.BinderProxy.transactNative(Native method)
  at com.android.permissioncontroller.GrantPermissionsActivity.onResume(GrantPermissionsActivity.java:88)
  - fixture data outside the call stack
"Binder:1244_1" prio=5 tid=2 Sleeping
  at android.os.Binder.blockUntilThreadAvailable(Native method)
"RenderThread" daemon prio=7 tid=15 Native
  native: #00 pc 000be988  /apex/com.android.runtime/lib64/bionic/libc.so (__epoll_pwait+8) (BuildId: 1b9fecf834d610f77e641f026ca7269b)
  native: #01 pc 004e15a8  /system/lib64/libhwui.so (android::uirenderer::renderthread::RenderThread::threadLoop+212) (BuildId: ef1b07470a106b29f768d74baf71122d)
  native: #02 not a valid stack frame
----- end 1244 -----
----- pid 982 at 2026-12-03 13:20:02 -----
Cmd line: com.android.launcher3
"main" prio=5 tid=1 Blocked
  at com.android.launcher3.Launcher.onResume(Launcher.java:180)
----- end 982 -----`
  expect(readAndroidAnrStacks(traces, events[1]!)).toEqual({
    mainStack: [
      'native: #00 pc 00124abc /apex/com.android.art/lib64/libart.so (Wait+8)',
      'native: #01 pc 004e15a8  /system/lib64/libhwui.so (android::uirenderer::RenderProxy::setStopped+32) (BuildId: ef1b07470a106b29f768d74baf71122d)',
      'at android.os.BinderProxy.transactNative(Native method)',
      'at com.android.permissioncontroller.GrantPermissionsActivity.onResume(GrantPermissionsActivity.java:88)',
    ],
    renderStack: [
      'native: #00 pc 000be988  /apex/com.android.runtime/lib64/bionic/libc.so (__epoll_pwait+8) (BuildId: 1b9fecf834d610f77e641f026ca7269b)',
      'native: #01 pc 004e15a8  /system/lib64/libhwui.so (android::uirenderer::renderthread::RenderThread::threadLoop+212) (BuildId: ef1b07470a106b29f768d74baf71122d)',
    ],
  })
  expect(readAndroidAnrStacks(traces, { ...events[1]!, processName: 'org.tipami.app' })).toEqual({ mainStack: [], renderStack: [] })
})

test('retains the Android ANR owner when logcat truncates the reason', () => {
  expect(readAndroidAnrEvents('1796302802.410  587  3135 I am_anr : [0,1244,com.google.android.permissioncontroller,0,Input dispatching'))
    .toEqual([{ timestamp: 1796302802.410, pid: 1244, processName: 'com.google.android.permissioncontroller', reason: null }])
})

test('collects Android freeze evidence even if the app cannot expose its UI', async () => {
  const evidence = await collectAndroidAnr(async command => command === 'logcat'
    ? '1796302802.410  587  3135 I am_anr : [0,1244,org.tipami.app,0,Input dispatching timed out]'
    : '----- pid 1244 at 2026-12-03 -----\nCmd line: org.tipami.app\n"main" prio=5\n  at org.tipami.Main.render(Main.kt:88)\n  private payload', [])
  expect(evidence?.mainStack).toEqual(['at org.tipami.Main.render(Main.kt:88)'])
  expect(evidence?.events[0]?.processName).toBe('org.tipami.app')
  expect(await collectAndroidAnr(async () => '', [])).toBeUndefined()
})
