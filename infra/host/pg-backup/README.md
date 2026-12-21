# pg-backup on the host

Deploy: copy `infra/pg-backup` to `/srv/pg-backup/build`, build it as
`codecast/pg-backup`, write `/srv/pg-backup/.env`, install the two units
into `/etc/systemd/system`, then `systemctl enable --now pg-backup.timer`.
`systemctl start pg-backup.service` takes a dump immediately;
`journalctl -u pg-backup` shows the run.

Each dump is a pg_dump directory (one zstd file per table) staged in
`/srv/pg-backup/stage`, then uploaded to R2 under `backups/pg-codecast-<date>/`.
A backup is complete only when its `COMPLETE` object exists. The script keeps
7 days. Restore with `aws s3 cp --recursive` into a directory, then
`pg_restore -j 16 --no-owner`.

The data volume also has daily EBS snapshots (DLM policy on the
`snapshot-policy=convex-prod-daily` tag, 04:00 UTC, keep 7).
