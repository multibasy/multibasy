/**
 * The gateway's check of bearer tokens for a project that trusts an outside issuer.
 *
 * REST and Storage then hold that issuer's public keys, and neither checks who issued a token or for
 * whom (Firebase signs every project's tokens with the same keys). So this is the only place that
 * decides, and it is closed by default: a token is the project's own, or from a listed issuer for a
 * listed audience with the role `authenticated` or `anon`, or the request is refused.
 *
 * A project without a third party never passes through here, so its listener stays as it was.
 */
export interface GatewayIssuer {
  issuer: string
  /** Empty only where the issuer itself belongs to one application. */
  audiences: string[]
  jwksUri: string
}

export interface GatewayThirdParty {
  issuers: GatewayIssuer[]
  /** The project's own verification keys. */
  ownJwks: { keys: object[] }
  publishableKey?: string
  secretKey?: string
}

export const THIRD_PARTY_GUARD = 'third-party-token-guard'

export const issuerCluster = (slug: string, index: number) => `${slug}-issuer-${index}`

const JWT_AUTHN = "'@type': type.googleapis.com/envoy.extensions.filters.http.jwt_authn.v3.JwtAuthentication"
const LUA = "'@type': type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua"
const token = (value: string | undefined) => (value ?? '').replace(/[^A-Za-z0-9_-]/g, '')

function luaFilter(name: string, lines: string[]): string[] {
  return [`- name: ${name}`, '  typed_config:', `    ${LUA}`, '    inline_code: |', ...lines.map((line) => `      ${line}`)]
}

/**
 * Envoy, told that a token is optional, carries on past a bad one and judges only the last
 * (authenticator.cc, doneWithStatus). So before it looks, a request may hold one token at most in
 * each place it reads, in exactly the form it reads.
 */
function shapeLua(options: GatewayThirdParty): string[] {
  return [
    `-- ${THIRD_PARTY_GUARD}`,
    `local PUBLISHABLE = "${token(options.publishableKey)}"`,
    `local SECRET = "${token(options.secretKey)}"`,
    'local function refuse(handle)',
    '  handle:respond({ [":status"] = "401", ["content-type"] = "text/plain", ["access-control-allow-origin"] = "*" }, "Token refused")',
    'end',
    'function envoy_on_request(handle)',
    '  local headers = handle:headers()',
    '  local auth = headers:get("authorization")',
    '  if auth ~= nil and auth ~= "" then',
    '    local key = string.match(auth, "^Bearer (sb_[%w_%-]+)$")',
    '    if key ~= nil and (key == PUBLISHABLE or key == SECRET) then',
    // Functions get the opaque key itself as a bearer; it is set aside while tokens are checked.
    '      handle:streamInfo():dynamicMetadata():set("multibasy", "opaque", auth)',
    '      headers:remove("authorization")',
    '    elseif string.match(auth, "^Bearer [%w_%-]+%.[%w_%-]+%.[%w_%-]+$") == nil then',
    '      local other = string.match(auth, "^Basic [%w%+/=]+$") or string.match(auth, "^AWS4%-HMAC%-SHA256 ")',
    '      if other == nil or string.find(string.lower(auth), "bearer", 1, true) ~= nil then return refuse(handle) end',
    '    end',
    '  end',
    '  local path = headers:get(":path") or ""',
    '  if string.sub(path, 1, 12) ~= "/storage/v1/" then return end',
    // The fields of a browser-form upload are in the body, where no gateway filter reads them.
    '  local kind = string.lower(headers:get("content-type") or "")',
    '  if headers:get(":method") == "POST" and string.sub(path, 1, 15) == "/storage/v1/s3/" and string.find(kind, "multipart/form-data", 1, true) ~= nil then',
    '    return refuse(handle)',
    '  end',
    '  local tokens = 0',
    '  if headers:get("x-signature") ~= nil then tokens = tokens + 1 end',
    '  if headers:get("x-amz-security-token") ~= nil then tokens = tokens + 1 end',
    '  local query = string.match(path, "?(.*)$")',
    '  for part in string.gmatch(query or "", "[^&]+") do',
    '    local name = string.match(part, "^[^=]*")',
    '    if string.find(name, "%", 1, true) or string.find(name, "+", 1, true) then return refuse(handle) end',
    '    local lower = string.lower(name)',
    '    if lower == "token" or lower == "x-amz-security-token" then',
    '      if name ~= "token" and name ~= "X-Amz-Security-Token" then return refuse(handle) end',
    '      tokens = tokens + 1',
    '    end',
    '  end',
    '  if tokens > 1 then return refuse(handle) end',
    'end',
  ]
}

const ROLE_LUA = [
  'function envoy_on_request(handle)',
  '  local metadata = handle:streamInfo():dynamicMetadata()',
  '  local verified = metadata:get("envoy.filters.http.jwt_authn")',
  '  local outside = verified and verified["third_party"]',
  '  if outside then',
  '    local role = outside["role"]',
  '    if outside["exp"] == nil or (role ~= nil and role ~= "authenticated" and role ~= "anon") then',
  '      handle:respond({ [":status"] = "401", ["content-type"] = "text/plain", ["access-control-allow-origin"] = "*" }, "Token refused")',
  '      return',
  '    end',
  '  end',
  '  local set_aside = metadata:get("multibasy")',
  '  if set_aside and set_aside["opaque"] then handle:headers():add("authorization", set_aside["opaque"]) end',
  'end',
]

function jwtFilter(name: string, providers: Record<string, object>, prefix: string): string[] {
  const rules = [{ match: { prefix }, requires: { allow_missing: {} } }]
  // JSON is valid YAML, and quotes whatever an issuer's address holds.
  return [`- name: ${name}`, '  typed_config:', `    ${JWT_AUTHN}`, `    providers: ${JSON.stringify(providers)}`, `    rules: ${JSON.stringify(rules)}`]
}

/** Put the check into one project's listener, after its other filters and before the key rules. */
export function guardThirdPartyTokens(fragment: string, slug: string, options: GatewayThirdParty): string {
  const rbac = fragment.match(/^([ \t]*)- name: envoy\.filters\.http\.rbac[ \t]*$/m)
  if (!rbac || options.issuers.length === 0) throw new Error(`The gateway template of ${slug} has no place for the token check`)
  const own = { local_jwks: { inline_string: JSON.stringify(options.ownJwks) }, forward: true }
  const providers: Record<string, object> = {
    own: { ...own, from_headers: [{ name: 'authorization', value_prefix: 'Bearer ' }] },
  }
  options.issuers.forEach((issuer, index) => {
    providers[`issuer_${index}`] = {
      issuer: issuer.issuer,
      ...(issuer.audiences.length ? { audiences: issuer.audiences } : {}),
      remote_jwks: { http_uri: { uri: issuer.jwksUri, cluster: issuerCluster(slug, index), timeout: '5s' }, cache_duration: '300s' },
      from_headers: [{ name: 'authorization', value_prefix: 'Bearer ' }],
      payload_in_metadata: 'third_party',
      forward: true,
    }
  })
  // Storage also takes tokens outside Authorization (signed addresses, resumable uploads, S3
  // sessions). It signs those itself, so only the project's own keys may verify them.
  const side = {
    own: { ...own, from_headers: [{ name: 'x-signature' }, { name: 'x-amz-security-token' }], from_params: ['token', 'X-Amz-Security-Token'] },
  }
  const block = [
    ...luaFilter('envoy.filters.http.lua', shapeLua(options)),
    ...jwtFilter('envoy.filters.http.jwt_authn', providers, '/'),
    ...jwtFilter('multibasy.side_tokens', side, '/storage/v1/'),
    ...luaFilter('envoy.filters.http.lua', ROLE_LUA),
  ]
  const pad = rbac[1]
  return `${fragment.slice(0, rbac.index)}${block.map((line) => pad + line).join('\n')}\n${fragment.slice(rbac.index)}`
}

/** Where the gateway fetches one issuer's keys, checking its certificate. */
export function issuerClusterBlock(slug: string, index: number, jwksUri: string): string {
  const url = new URL(jwksUri)
  const name = issuerCluster(slug, index)
  const address = { socket_address: { address: url.hostname, port_value: Number(url.port || 443) } }
  const tls = {
    name: 'envoy.transport_sockets.tls',
    typed_config: {
      '@type': 'type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext',
      sni: url.hostname,
      common_tls_context: {
        validation_context: {
          trusted_ca: { filename: '/etc/ssl/certs/ca-certificates.crt' },
          match_typed_subject_alt_names: [{ san_type: 'DNS', matcher: { exact: url.hostname } }],
        },
      },
    },
  }
  return [
    "    - '@type': type.googleapis.com/envoy.config.cluster.v3.Cluster",
    `      name: ${name}`,
    '      connect_timeout: 5s',
    '      type: LOGICAL_DNS',
    '      dns_lookup_family: V4_PREFERRED',
    `      load_assignment: ${JSON.stringify({ cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address } }] }] })}`,
    `      transport_socket: ${JSON.stringify(tls)}`,
  ].join('\n')
}
