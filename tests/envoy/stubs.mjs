// Stands in for every project service (answers with what reached it) and for a token issuer.
import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'

for (const port of [9999, 3000, 5000, 4000, 9000, 8080]) {
  http.createServer((req, res) => res.end(JSON.stringify({ authorization: req.headers.authorization ?? null }))).listen(port)
}
https
  .createServer({ cert: readFileSync('/w/leaf.pem'), key: readFileSync('/w/leaf.key') }, (req, res) => res.end(readFileSync('/w/jwks.json')))
  .listen(8443)
