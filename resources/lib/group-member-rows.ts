import type { GroupMemberView, GroupView } from '../../app/Actions/Order/group'

export type GroupMemberRow = GroupMemberView & { rowKey: number }
export type GroupWithRows = Omit<GroupView, 'members'> & { members: GroupMemberRow[] }

/**
 * Diners can share or change a name. A surviving dish keeps their row stable
 * when the first dish is removed, without sharing account IDs in invitations.
 */
export function withMemberKeys(group: GroupView, previous: GroupWithRows | null): GroupWithRows {
  const keys = new Map<number, number>()
  if (previous?.code === group.code) {
    for (const member of previous.members) {
      for (const line of member.lines)
        keys.set(line.id, member.rowKey)
    }
  }

  const members = group.members.filter(member => member.lines.length > 0).map((member) => {
    const retained = member.lines.find(line => keys.has(line.id))
    return { ...member, rowKey: retained ? keys.get(retained.id)! : member.lines[0]!.id }
  })
  return { ...group, members }
}
