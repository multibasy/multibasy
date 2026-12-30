# Tasks: the master database on Supabase (release 0.2.0)

In order. Nothing runs on the live server before T009 passed and the owner said yes.

- [ ] T000 Try Studio against a database with only `meta`: record what the Auth, Storage and API pages
      show; decide which to hide.
- [ ] T001 Compose: `db` on `supabase/postgres` with a new volume, panel role and schema, a
      healthcheck that logs in as the panel.
- [ ] T002 `install.sh`: the same for a new installation; secrets generated once, mode 600.
- [ ] T003 Prisma on the `multibasy` schema; `prisma db push` in the entrypoint checked on it.
- [ ] T004 Vault: dump the new database and roles; restore tested.
- [ ] T005 `system-meta` and `system-studio`; open and idle stop; owner-only gateway route; audit.
- [ ] T006 System view entry; tests that no route can delete, pause, rename or idle it.
- [ ] T007 Point-in-time recovery for the master database.
- [ ] T008 `scripts/restore-master-db.sh`, tested with the panel broken.
- [ ] T009 Migration script and rehearsal in the VM: copy, compare, switch, way back.
- [ ] T010 Measure memory and disk on a clean install; update README and SELF-HOSTING.
- [ ] T011 Move the live installation, with the owner's yes for the window.
