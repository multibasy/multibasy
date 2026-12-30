# Contributing

Small, focused changes with a test are welcome.

1. Open an issue first for anything large.
2. Set up a panel with [local development](docs/local-development.md).
3. Before a pull request run `npm run lint`, `npx tsc --noEmit`, `npm test` and `node --test 'engines/pocketbase/test/*.test.mjs'`.
4. Say in the pull request what you ran and what you did not.

Some internal names still carry the project's earlier name, such as container and database names. Running installations depend on them, so do not rename them in passing.

Contributions are under the [MIT licence](LICENSE).

## Running things next to a project's database

Never start a helper with `docker exec` in a database container unless it is sure to wait for every
child it starts. Postgres is process 1 there: an orphaned child that ends by a signal is taken for a
crashed backend, and the whole server restarts. To reach the database from outside, run a
short-lived container on its network (see `src/lib/readonly-sql.ts`).
