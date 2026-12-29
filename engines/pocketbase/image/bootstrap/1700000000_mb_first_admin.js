// Creates the first superusers from JSON on stdin, so no password is ever in argv or env.
// Run once on a new volume: pocketbase migrate up --migrationsDir=/pb/bootstrap
migrate((app) => {
  const input = JSON.parse(toString($os.readFile("/dev/stdin")))
  const superusers = app.findCollectionByNameOrId("_superusers")
  for (const account of input.accounts) {
    const record = new Record(superusers)
    record.set("email", account.email)
    record.set("password", account.password)
    app.save(record)
  }
  const settings = app.settings()
  if (input.appName) settings.meta.appName = input.appName
  if (input.appURL) settings.meta.appURL = input.appURL
  // The proxy sets this header to the visitor's address and replaces whatever a visitor sent.
  settings.trustedProxy.headers = ["X-Real-IP"]
  app.save(settings)
})
