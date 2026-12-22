# Backups and restore

What is copied, where the copies are, and how to put one back.

## What is backed up

| Copy | When | Where | Kept |
| --- | --- | --- | --- |
| Before a release | Before each release migrates the database. A failed copy stops the release. | `/var/lib/smakelo/backups/releases` | 7 |
| Nightly, on the server | 03:30 UTC (`MaintainSqliteDatabase`) | `/var/lib/smakelo/backups` | 7 |
| Nightly, off the server | Straight after the local copy | `<DB_BACKUP_DESTINATION>/nightly` for the database, `/uploads` for photographs | 7 each |

The copies on the server help with a bad migration. They are on the same disk as the database, so they do not help if the server is lost. Only the offsite copy does, and it is made only when `DB_BACKUP_DESTINATION` is set.

Each step is tried three times. When the last try fails, everyone with the `admin` role gets an email.

The offsite uploads archive leaves out the map tile cache, which is downloaded again on demand.

## Set up the offsite copy

1. Create a private bucket with a different provider or in a different location from the server. Any S3-compatible service works.
2. Make a key:

   ```bash
   ./buddy db:backup-key
   ```

3. Store the key somewhere other than the server, such as a password manager. Without it the offsite copies cannot be opened.
4. Set these on the GitHub `production` environment and deploy. The deploy refuses a destination without its key and credentials:

   | Name | Value |
   | --- | --- |
   | `DB_BACKUP_DESTINATION` (variable) | `s3://bucket/tipami` |
   | `DB_BACKUP_KEY` (secret) | The key from step 2 |
   | `BACKUP_AWS_ACCESS_KEY_ID`, `BACKUP_AWS_SECRET_ACCESS_KEY` (secrets), `BACKUP_AWS_REGION` (variable) | Credentials that can read, write, list and delete in the bucket |
   | `BACKUP_AWS_ENDPOINT` (variable) | Only for a provider other than AWS |

Nothing leaves the server unencrypted. With a destination and no key, the offsite step fails and the release stops.

## Restore the database

Restoring replaces the live database. The file it replaces is kept beside it.

1. Stop the app, API, scheduler and queue services on the server.
2. From the release directory, with the production environment loaded, restore one of these:

   ```bash
   # The newest copy made before a release
   ./buddy db:restore --out /var/lib/smakelo/backups/releases
   ```

   ```bash
   # The newest offsite copy
   ./buddy db:restore --from s3://bucket/tipami/nightly/latest
   ```

   A nightly copy on the server is a plain SQLite file. Move the live database and its `-wal` and `-shm` files aside, then copy the backup to `/var/lib/smakelo/smakelo.sqlite`.
3. Start the services again and check `https://tipami.org/health`.

## Restore the uploads

Download the newest `uploads-*.tar.gz.enc` from the bucket, then, with `DB_BACKUP_KEY` set:

```bash
bun -e "const b = await import('@stacksjs/buddy/backup-encryption'); await b.decryptFile('uploads.tar.gz.enc', 'uploads.tar.gz', b.resolveBackupKey({}))"
```

```bash
tar -xzf uploads.tar.gz -C /var/lib/smakelo/uploads
```

## Check that a copy restores

This restores the newest offsite copy into a scratch database and compares its row counts. It does not touch the live one:

```bash
./buddy db:restore-test --from s3://bucket/tipami/nightly/latest
```
