import process from 'node:process'
import { config } from '@stacksjs/config'
import { offsiteBackupDestination } from '../Backup/offsite'
import { androidAssetLinks } from '../Mobile/asset-links'
import { shareBillingConfigured } from '../Csa/billing'

/**
 * What this server cannot do because a setting is missing.
 *
 * Each of these is built and tested and, without its setting, does nothing
 * and fails nowhere: no mail leaves, no copy of the database exists outside
 * the server, a followed order stops updating on a locked phone. The operations
 * dashboard lists them so that somebody knows.
 */
export const serverSetupKeys = ['mail', 'offsite_backup', 'apple_push', 'android_push', 'android_links', 'subscriptions'] as const

export type ServerSetupKey = typeof serverSetupKeys[number]

function configured(read: () => unknown): boolean {
  try {
    return Boolean(read())
  }
  catch {
    // Set, but not usable: the same to anybody waiting for it.
    return false
  }
}

export function mailConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const mailer = env.MAIL_MAILER || (env.COMMSHQ_KEY && !env.STACKS_MAIL_API_KEY ? 'commshq' : 'stacks-mail')
  if (mailer === 'commshq')
    return Boolean(env.COMMSHQ_KEY)
  if (mailer === 'stacks-mail' && env.STACKS_MAIL_API_URL)
    return Boolean(env.STACKS_MAIL_API_KEY)
  return Boolean(env.MAIL_USERNAME && env.MAIL_PASSWORD)
}

export function missingServerSetup(): ServerSetupKey[] {
  const { apns, fcm } = config.services as unknown as {
    apns: { teamId: string, keyId: string, privateKey: string }
    fcm: { projectId: string, clientEmail: string, privateKey: string }
  }
  const ready: Record<ServerSetupKey, boolean> = {
    mail: mailConfigured(),
    offsite_backup: configured(() => offsiteBackupDestination() && process.env.DB_BACKUP_KEY),
    apple_push: Boolean(apns.teamId && apns.keyId && apns.privateKey),
    android_push: Boolean(fcm.projectId && fcm.clientEmail && fcm.privateKey),
    android_links: configured(() => androidAssetLinks()),
    subscriptions: configured(shareBillingConfigured),
  }
  return serverSetupKeys.filter(key => !ready[key])
}
