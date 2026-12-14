# Backups stay on the server, in their own folder

Bucketeer is for mostly offline, private use on one machine: an always-on home server or a laptop. It takes its own backups of the whole database and keeps them on that machine, in a plain folder outside the database's storage (a host folder bind-mounted into the container, not a Docker volume), so deleting the app's data (`docker compose down --volumes`) leaves the backups behind. Backups protect against deletion, a failed upgrade and damage noticed weeks later. Losing the machine is out of scope: copying the backup folder elsewhere (an external drive, a synced folder) is the owner's job, and the plain folder is what makes that easy.

One backup strategy runs everywhere. The server never tries to tell whether it runs on a server or a laptop. A scheduled backup is due once the interval has passed since the newest backup, so a laptop that slept through the night catches up when it wakes.

## Considered options

- **Shipping backups off the machine** (S3, B2, another host): rejected. It would need accounts, credentials and network access in an app meant to run privately and mostly offline.
- **Keeping backups in a Docker volume:** rejected. `down --volumes` deletes every named volume in the compose file, so the backups would go with the data.
- **Encrypting backups:** rejected. They sit on the same disk as the unencrypted live database, so a key would add something to lose and protect nothing more.
- **A fixed daily time** (such as 03:00): rejected. A sleeping laptop misses it.
