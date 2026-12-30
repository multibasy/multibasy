# Supabase projects

A Supabase project is its own set of containers, with Postgres, sign-in, a data API and Studio.

## Create

In an organization choose New project, then Supabase, then a name. Leave the database password empty to have one generated. The project page shows progress while it starts. The first one downloads the container images and takes a few minutes.

## Use

The project page shows the API address and keys, and opens Studio. Studio is served on its own address and is closed to people who are not signed in.

The API, sign-in, storage and realtime are reached through one shared gateway. Realtime, storage and functions containers are added when a project needs them.

## Backup and restore

The Backups page takes a database copy, lists copies and restores one. Point-in-time recovery and the encrypted vault are described in [backups](backups.md).

## What differs from the hosted product

See the [parity list](parity-gap.md): every feature is marked as working, partly working, missing or not checked.
