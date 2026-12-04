# Upgrade from 1.0.2 to the planned 1.1.0 release

These instructions are for the owner to run after the release is published and
accepted. They are not automatic deployment authorization. Verify local/staging
acceptance first, including a snapshot migrated from 1.0.2, normal MyCase
upload/download, and a PDF produced by the actual consuming backend.

The normal Docker volumes, client credentials, document IDs, API URLs, Nginx
hostname and custom admin path are retained. No new `.env` value is required.
Schema 2 is additive; legacy documents are not backfilled with receipts.

## Consistent backup and upgrade

Pause file-writing consumers/ingress for the maintenance window and keep them
paused until verification completes. Portal/Keycloak can remain running. The
updater does not itself provide a traffic-maintenance gate. Confirm installation
path, project identity, host port and the actual three volume names first:

```bash
cd /opt/baharsoft-fileserver
sudo docker compose --env-file .env -f compose.yaml ps
container_id="$(sudo docker compose --env-file .env -f compose.yaml ps -q fileserver)"
sudo docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name "->" .Destination}}{{end}}{{end}}'
sudo docker pull ghcr.io/arouzbehani/baharsoft-fileserver:1.1.0
```

The following example requires the three standard Compose volumes shown by that
inspection. If the names differ, replace them with the exact inspected values;
do not accidentally create new empty volumes. Run as one Bash block:

```bash
set -Eeuo pipefail
cd /opt/baharsoft-fileserver
backup_dir="/opt/baharsoft-fileserver/backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"
volumes=(baharsoft-fileserver_fileserver-data baharsoft-fileserver_fileserver-storage baharsoft-fileserver_fileserver-quarantine)
for volume in "${volumes[@]}"; do sudo docker volume inspect "$volume" >/dev/null; done
sudo cp -a .env compose.yaml update-fileserver.sh "$backup_dir/"
stopped=0
backup_complete=0
resume_on_backup_error() {
  if [[ "$stopped" == 1 && "$backup_complete" == 0 ]]; then
    sudo docker compose --env-file .env -f compose.yaml start fileserver
  fi
}
trap resume_on_backup_error EXIT
sudo docker compose --env-file .env -f compose.yaml stop fileserver
stopped=1
for volume in "${volumes[@]}"; do
  sudo docker run --rm --user 0 --entrypoint tar \
    --mount "type=volume,src=$volume,dst=/source,readonly" \
    --mount "type=bind,src=$backup_dir,dst=/backup" \
    ghcr.io/arouzbehani/baharsoft-fileserver:1.0.2 \
    -czf "/backup/$volume.tar.gz" -C /source .
done
sudo chmod 600 "$backup_dir"/*
(cd "$backup_dir" && sudo sha256sum ./*.tar.gz | sudo tee SHA256SUMS >/dev/null)
backup_complete=1
printf 'Consistent backup: %s\n' "$backup_dir"
# Service stays stopped until the updater starts the new container.
sudo ./update-fileserver.sh 1.1.0
```

If the updater fails after the backup, keep ingress paused, inspect its error
and container health/logs, and choose retry or the recovery procedure below. The
updater does not automatically roll back the image, configuration or database.
Keep a protected off-server copy of the backup.

## Verification before resuming writes

```bash
sudo docker compose --env-file .env -f compose.yaml ps
curl -fsS http://127.0.0.1:3100/health/ready
```

Use your configured host port if different from 3100. Confirm version 1.1.0,
administrator login at the existing custom path, and a private download of a
known pre-upgrade MyCase document through the portal backend. Run an ordinary
upload/download in an approved test tenant and the new same-key replay/receipt
checks there. Verify no renamed duplicate was created. Resume normal writes only
after accepting these results.

Database migration or storage recovery failure prevents a healthy startup or
returns safe unavailable receipts. Do not delete the database or receipt rows.

## Recovery and rollback

The 1.0.2 application rejects schema 2. Switching just the image tag back is
insufficient. Prefer a corrective forward release after new writes are accepted.
Restoring a pre-upgrade backup loses every write after that snapshot, including
receipt reservations/tombstones, and may reopen an immutable key. Do not restore
an old snapshot while consumers can retry newer operations.

Before accepting new writes, rollback can restore the matched snapshot of all
three volumes and its `.env`/`compose.yaml`. To keep post-upgrade data recoverable:

1. Pause all file access/writers and stop the file-server container.
2. Verify `SHA256SUMS` inside the chosen backup directory.
3. Create three **new, empty** Docker volumes with distinct recovery names.
4. Extract each matching archive into its corresponding new volume with a
   root-owned one-shot container. Do not overlay snapshots onto existing volumes.
5. Restore the backed-up configuration (including FILESERVER_VERSION=1.0.2) and
   add a Compose override pointing each logical volume to its new recovery name:

   ```yaml
   volumes:
     fileserver-data:
       external: true
       name: <new-recovery-data-volume>
     fileserver-storage:
       external: true
       name: <new-recovery-storage-volume>
     fileserver-quarantine:
       external: true
       name: <new-recovery-quarantine-volume>
   ```

6. Start with both Compose files and `--wait`. Verify the restored version and
   existing MyCase documents before reopening access. Preserve the original
   migrated volumes and backup for investigation/forward recovery.

The recovery override must remain in all subsequent Compose/updater commands;
the current updater accepts only `compose.yaml`. Before future updates, have
the owner consolidate the approved recovered volume mappings into the installation
configuration or restore the original mappings deliberately. Do not invoke the
updater blindly with a recovery override active. Never use `down -v` or delete
post-upgrade volumes as a shortcut.
