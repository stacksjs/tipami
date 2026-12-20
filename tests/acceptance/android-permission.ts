import type { AndroidNode } from './android-horizontal-scroll'
import { visibleBounds } from './android-horizontal-scroll'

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
