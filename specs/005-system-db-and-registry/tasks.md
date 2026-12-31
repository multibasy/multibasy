# Tasks: the master database, stage 1 (release 0.2.0)

In order. Nothing runs on the live server before T013 passed and the owner said yes.

- [x] T001 `system-init`: secrets and keys once, mode 600; test against the published example values.
- [x] T002 Compose: the full stack; the panel waits for `db` only; no public address.
- [x] T003 `install.sh`: the same for a new installation.
- [x] T004 Panel role and `multibasy` schema, rights revoked; Prisma and the entrypoint on it.
- [x] T005 The three-keys test (REST, GraphQL, Realtime) in CI.
- [x] T006 Studio for the platform owner only, through the panel; audit.
- [x] T007 System view entry and health; tests that no route can delete, pause, rename or idle it.
- [x] T008 Vault: database, roles, secrets and files; restore tested.
- [x] T009 Point-in-time recovery for the master database.
- [x] T010 `scripts/restore-master-db.sh`, tested with the panel broken.
- [x] T011 Upgrading the master stack's images, with a copy first and a way back.
- [x] T012 Measure memory and disk on a clean 4 GB machine; update README and SELF-HOSTING.
- [x] T013 Migration script and rehearsal in the VM: copy, compare, switch, way back.
- [x] T014 Move the live installation, with the owner's yes for the window.
  Live since 2026-12-30 23:23 UTC, 0.2.0: 17 tables copied and compared in 4 s, sign-in page out 17 s, acceptance passed.
- [ ] T015 Point-in-time log left by an earlier master cluster. After a rollback by hand, or after the master
  volumes are cleared, `/data/wal/multibasy-system` still holds the old cluster's segments. A new cluster
  starts again at segment 1, so the receiver would write into a folder with foreign segments of the same
  names, and a restore could not tell them apart. Fix: keep the cluster's system identifier
  (`pg_control_system()`) beside the log; where it differs, or is missing for a log that has segments, set the
  log aside under `/data/wal/_history` before the receiver starts, and begin a new era. Test: log of one
  cluster in place, start a new one, check that the old log is in history and a restore uses only the new one.
  Until then: move `/data/wal/multibasy-system` away by hand whenever the master volumes are cleared.
