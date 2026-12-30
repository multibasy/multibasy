# Contributing

Small, focused changes with a test are welcome.

1. Open an issue first for anything large.
2. Set up a panel with [local development](docs/local-development.md).
3. Before a pull request run `npm run lint`, `npx tsc --noEmit`, `npm test` and `node --test 'engines/pocketbase/test/*.test.mjs'`.
4. Say in the pull request what you ran and what you did not.

Some internal names still carry the project's earlier name, such as container and database names. Running installations depend on them, so do not rename them in passing.

Contributions are under the [MIT licence](LICENSE).
