# An upgrade never leaves the app unreachable

A new version takes a pre-upgrade backup before it migrates, and it does not migrate without one. But it never refuses to start, because the owner may not be able to read a log or fix a Docker mount, and an exited server can't tell them anything. If the backup folder is unusable, the pre-upgrade backup goes beside the database instead, which must be writable for the app to run at all. If that fails too (usually a full disk), the server starts without migrating and answers everything, the UI, `/api` and `/health`, with an **Upgrade waiting** state: the backup couldn't be taken, with Retry and Upgrade without a backup. The second needs a typed confirmation, because it is the only way to migrate without a backup.

An updater inside the app, if one is added, takes the pre-upgrade backup while the old version is still running, so a failure just cancels the update.

## Considered options

- **Exit when the pre-upgrade backup fails:** rejected. Safe for the data, but a non-technical owner is left with a dead app and no way to see why.
- **Migrate anyway and warn:** rejected. A failed migration is exactly what the pre-upgrade backup is for.
- **Serve the old data read-only until the backup works:** rejected. The new code doesn't understand the old schema.
