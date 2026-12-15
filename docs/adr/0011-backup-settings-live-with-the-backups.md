# Backup settings live with the backups and are set in the app or CLI

The backup interval (or off) and retention are changed on the Settings page or with `bucketeer backup settings`, with built-in defaults: every 24 hours, keeping 7 daily and 8 weekly backups. They are saved in a small file in the backup folder, not in the database, so restoring an old backup never brings back old backup settings, and the settings survive `docker compose down --volumes` along with the backups. The backup folder itself is the one thing set by environment variable (`BUCKETEER_BACKUP_DIR`), since in Docker it is a mount the app can't move.

## Considered options

- **Settings in the database:** rejected. A restore would silently change the schedule back to whatever it was when that backup was taken.
- **Environment variables, alone or as startup defaults the UI can change:** rejected. After a change in the UI, the next restart either puts the variable's value back, quietly undoing it, or ignores it, so the variable means nothing after the first start.

## Consequences

- Turning backups off stops only scheduled backups. Pre-upgrade and pre-restore backups are always taken, and manual backups stay available.
- Lowering retention deletes nothing at once: the extra backups are pruned after the next successful backup of any kind, and the page says so.
