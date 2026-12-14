# Restore is instant, chosen in the app, and undone by a pre-restore backup

The owner restores by choosing a backup in the app. After a read-only preview and a confirmation, the backup replaces every budget at once, with no downtime and no command line. There is no authentication (anyone who can reach the server could already delete everything), so the safeguard is making the restore reversible: every restore first takes a pre-restore backup of the current state. A backup that fails its integrity check, or comes from a newer Bucketeer, is refused. One from an older Bucketeer is migrated after it is restored.

## Considered options

- **Restore by hand from a runbook** (stop the container, copy a file, start it): rejected. Too slow and error-prone for the moment you need it most.
- **Restoring one budget or one transaction:** rejected. Undo and editing cover small mistakes, and a backup is for disasters.
- **Automatic restore** (say, after a failed upgrade): rejected. Replacing everyone's data is always the owner's decision.
