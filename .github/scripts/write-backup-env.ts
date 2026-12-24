import { appendFileSync } from 'node:fs'
import process from 'node:process'

/**
 * Where backups go when they leave the server, and how long finished personal
 * details are kept, for the production `.env`. Both are off until configured.
 *
 * A destination without its key or credentials stops here, before anything is
 * built: on the server it would stop the release halfway instead.
 */
export function backupEnv(env: Record<string, string | undefined>): string {
  const values: Record<string, string | undefined> = { TIPAMI_PERSONAL_DATA_RETENTION_DAYS: env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS }
  if (env.DB_BACKUP_DESTINATION) {
    if (!/^s3:\/\/[a-z0-9][a-z0-9.-]+(?:\/\S*)?$/.test(env.DB_BACKUP_DESTINATION))
      throw new Error('DB_BACKUP_DESTINATION must look like s3://bucket/prefix.')
    const missing = ['DB_BACKUP_KEY', 'BACKUP_AWS_ACCESS_KEY_ID', 'BACKUP_AWS_SECRET_ACCESS_KEY'].filter(name => !env[name])
    if (missing.length > 0)
      throw new Error(`DB_BACKUP_DESTINATION is set without ${missing.join(', ')}.`)
    Object.assign(values, {
      DB_BACKUP_DESTINATION: env.DB_BACKUP_DESTINATION,
      DB_BACKUP_KEY: env.DB_BACKUP_KEY,
      AWS_ACCESS_KEY_ID: env.BACKUP_AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.BACKUP_AWS_SECRET_ACCESS_KEY,
      AWS_REGION: env.BACKUP_AWS_REGION || 'us-east-1',
      AWS_ENDPOINT: env.BACKUP_AWS_ENDPOINT,
    })
  }
  const lines = Object.entries(values).filter(([, value]) => value)
  for (const [name, value] of lines) {
    if (/[\r\n]/.test(value!))
      throw new Error(`${name} must be a single line.`)
  }
  return lines.map(([name, value]) => `${name}=${value}\n`).join('')
}

if (import.meta.main) {
  try {
    appendFileSync('.env', backupEnv(process.env))
    if (!process.env.DB_BACKUP_DESTINATION)
      console.warn('::warning title=No backup leaves the server::Set DB_BACKUP_DESTINATION and its key and credentials (docs/reference/backups.md).')
  }
  catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'The backup settings are not valid.'}`)
    process.exit(1)
  }
}
