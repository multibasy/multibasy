// A stand-in for Google and for the mail server, for test runs. No real keys, no real mail.
// Who signs in is chosen by ?who=<json> on the authorize request.
import http from 'node:http'
import net from 'node:net'
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto'

export function startStandIns({ port = 3112, mailPort = 3113, clientId = 'stand-in-client' } = {}) {
  const issuer = `http://127.0.0.1:${port}`
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const codes = new Map()
  const mails = []

  const jwt = (claims) => {
    const body = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`
  }

  const web = http.createServer((req, res) => {
    const url = new URL(req.url, issuer)
    const json = (value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      })
    }
    if (url.pathname === '/jwks') return json({ keys: [jwk] })
    if (url.pathname === '/authorize') {
      const code = randomUUID()
      codes.set(code, { who: JSON.parse(url.searchParams.get('who')), nonce: url.searchParams.get('nonce') })
      const back = new URL(url.searchParams.get('redirect_uri'))
      back.searchParams.set('code', code)
      if (url.searchParams.get('state')) back.searchParams.set('state', url.searchParams.get('state'))
      return res.writeHead(302, { location: back.href }).end()
    }
    if (url.pathname === '/token') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const granted = codes.get(new URLSearchParams(body).get('code'))
        if (!granted) return res.writeHead(400).end()
        const now = Math.floor(Date.now() / 1000)
        json({
          access_token: randomUUID(),
          token_type: 'bearer',
          expires_in: 300,
          id_token: jwt({ iss: issuer, aud: clientId, iat: now, exp: now + 300, ...(granted.nonce ? { nonce: granted.nonce } : {}), ...granted.who }),
        })
      })
      return
    }
    res.writeHead(404).end()
  })

  // Just enough SMTP for the panel to hand its mail over.
  const smtp = net.createServer((socket) => {
    let data = null
    let buffer = ''
    socket.write('220 stand-in\r\n')
    socket.on('data', (chunk) => {
      buffer += chunk
      for (let at; (at = buffer.indexOf('\r\n')) >= 0; ) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        if (data !== null) {
          if (line === '.') {
            mails.push(data)
            data = null
            socket.write('250 ok\r\n')
          } else data += `${line}\n`
        } else if (/^EHLO/i.test(line)) socket.write('250-stand-in\r\n250 AUTH PLAIN\r\n')
        else if (/^AUTH/i.test(line)) socket.write('235 ok\r\n')
        else if (/^DATA/i.test(line)) {
          data = ''
          socket.write('354 go\r\n')
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
    socket.on('error', () => {})
  })

  web.listen(port, '127.0.0.1')
  smtp.listen(mailPort, '127.0.0.1')
  return { issuer, clientId, mails, close: () => (web.close(), smtp.close()) }
}
