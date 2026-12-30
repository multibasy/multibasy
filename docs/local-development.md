# Local development

Run the panel on your own computer, with PocketBase projects that answer on `.localhost` addresses.

You need Docker, Node.js 22 and git. Run these from the repository folder.

```bash
docker run -d --name multibasy-dev-db -e POSTGRES_PASSWORD=dev -p 127.0.0.1:55432:5432 postgres:16-alpine

export DATABASE_URL=postgresql://postgres:dev@127.0.0.1:55432/postgres
export AUTH_URL=http://localhost:3000
export NEXTAUTH_SECRET=$(openssl rand -hex 32)
export AUTH_TRUST_HOST=true

npm ci
npx prisma generate
npx prisma db push
npm run dev
```

Open `http://localhost:3000` and register: the first account is the administrator.

## Sample data

1. Create an organization.
2. In it, create a project of the kind PocketBase. The first one takes longer, while its image is built.
3. Keep the admin address and password it shows, open the admin page and add a collection with a few records.

The project answers at `http://<name>.localhost:11150`, with its admin page at `/_/`.

## Settings for a second panel on one computer

Two panels on one Docker host must not share the PocketBase containers. Give the second one its own:

```bash
export POCKETBASE_PREFIX=my-pocketbase
export POCKETBASE_PROXY_BIND=127.0.0.1:11250
```

Supabase projects need the shared gateway and are best tried on a server installed with `install.sh`.

## Tests

```bash
npm test
node --test 'engines/pocketbase/test/*.test.mjs'
DATABASE_URL=<a throwaway database> POCKETBASE_INTEGRATION=1 npx vitest run tests/pocketbase-engine
```

Remove the database when you are done: `docker rm -f multibasy-dev-db`.
