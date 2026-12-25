import type { AndroidNode } from './android-horizontal-scroll'
import { visibleBounds } from './android-horizontal-scroll'

/**
 * Turn off Android's animations, as its testing guidance asks of a test device.
 *
 * The emulator has no graphics chip, so animating the permission prompt can
 * keep it from answering for longer than the five seconds Android allows. Its
 * "isn't responding" dialog then covers the app. All three scales matter: the
 * prompt still froze with only the window and transition ones off.
 *
 * The animator scale also puts Tipami in reduced motion, so only a journey
 * that opens a permission prompt should call this.
 */
export async function turnOffAndroidAnimations(adb: (...args: string[]) => Promise<string>) {
  for (const scale of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'])
    await adb('shell', 'settings', 'put', 'global', scale, '0')
}

export async function locationPermissionButton(
  displays: string,
  readNodes: () => Promise<AndroidNode[]>,
  choice: 'deny' | 'allow_foreground_only',
) {
  // A resumed activity can still be waiting for its first window focus event.
  // Leave UI Automator detached until Android hands focus to the actual prompt.
  const owner = displays.match(/\bmCurrentFocus=Window\{[^\r\n}]*?\bu\d+ (com\.(?:google\.)?android\.permissioncontroller)\/[\w.]*\.GrantPermissionsActivity\}/)?.[1]
  if (!owner)
    return
  const nodes = await readNodes()
  return nodes.find(node => node.package === owner
    && node['resource-id']?.endsWith(`:id/permission_${choice}_button`)
    && node.enabled === 'true' && visibleBounds(node))
}
