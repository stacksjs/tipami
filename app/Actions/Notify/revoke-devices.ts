import { db } from '@stacksjs/database/runtime'

/**
 * Stop every push to the phones an account is signed in on. A password is
 * often reset because a phone is gone, and its alerts carry the links to the
 * person's orders. A phone they still have signs up again once they sign in.
 */
export async function revokeDevicesOf(userId: number): Promise<void> {
  await db.unsafe(`UPDATE push_devices SET active = 0, token = 'revoked:' || uuid, updated_at = ? WHERE user_id = ? AND active = 1`,
    [new Date().toISOString(), userId]).execute()
}
