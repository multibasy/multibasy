import { describe, expect, it } from 'vitest'

import { enableStorageSettings, hasStorageService, newS3Keys } from '@/lib/storage-s3'

const compose = `services:
  storage:
    environment:
      FILE_SIZE_LIMIT: 52428800
      S3_PROTOCOL_ACCESS_KEY_ID: \${S3_PROTOCOL_ACCESS_KEY_ID}
      S3_PROTOCOL_ACCESS_KEY_SECRET: \${S3_PROTOCOL_ACCESS_KEY_SECRET}
`

describe('S3 access to Storage', () => {
  it('makes a new key pair every time', () => {
    const a = newS3Keys()
    expect(a.S3_PROTOCOL_ACCESS_KEY_ID).toMatch(/^[0-9a-f]{32}$/)
    expect(a.S3_PROTOCOL_ACCESS_KEY_SECRET).toMatch(/^[0-9a-f]{64}$/)
    expect(newS3Keys().S3_PROTOCOL_ACCESS_KEY_SECRET).not.toBe(a.S3_PROTOCOL_ACCESS_KEY_SECRET)
  })

  it('lets the upload limit come from .env, once', () => {
    const changed = enableStorageSettings(compose)
    expect(changed).toContain('FILE_SIZE_LIMIT: ${FILE_SIZE_LIMIT:-52428800}')
    expect(enableStorageSettings(changed)).toBe(changed)
  })

  it('refuses a compose file that cannot take the keys', () => {
    expect(hasStorageService('services:\n  db:\n')).toBe(false)
    expect(() => enableStorageSettings('services:\n  db:\n')).toThrow('does not run Storage')
    expect(() => enableStorageSettings('services:\n  storage:\n')).toThrow('does not pass S3 keys')
  })
})
