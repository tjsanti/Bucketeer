# Unreadable data opens Recovery, never an exit or a fresh start

If the live database is damaged, unreadable or missing at startup, the server still starts and answers everything (the UI, `/api` and `/health`) with **Recovery**: the backup list with preview and Restore, and Start empty behind a typed confirmation. The damaged files are copied aside as they are, as the pre-restore backup, and never deleted. A missing database while backups exist counts as Recovery too, not a first run, because that is almost always a lost volume, and silently starting a fresh empty budget would hide it.

Settings and Recovery show these raw copies under **Preserved files** with their paths. They are kept indefinitely for manual recovery, outside normal retention. Only checked database backups can be restored in the app. When the old database is missing or damaged, Recovery cannot offer the same undo guarantee as an ordinary restore.

The same reasoning as ADR-0012 applies: an exited server can't show a non-technical owner the one thing they need, which is Restore.

## Considered options

- **Exit with a log message** (today's behaviour): rejected. The owner can't reach Restore at the moment they need it most.
- **Restore the newest backup automatically:** rejected. Restoring is always the owner's choice (ADR-0010), and the newest backup may hold the same damage.
