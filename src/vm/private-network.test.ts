/**
 * The default fetch's private-network guard, both ways (0.14.4 security review L7: CGNAT, the
 * OCI and Alibaba metadata addresses, NAT64 and 6to4 forms of a private address, Teredo and the
 * bare `metadata` name all passed). It judges names and literal addresses only; a public name
 * that resolves privately is the host's to stop (an allowlist, or a resolving capability).
 */
import { describe, it, expect } from 'bun:test'
import { isBlockedUrl } from './runtime'

describe('isBlockedUrl', () => {
  for (const url of [
    'http://100.64.0.1/',
    'http://100.127.255.255/',
    'http://100.100.100.200/',
    'http://192.0.0.192/',
    'http://198.18.0.1/',
    'http://224.0.0.1/',
    'http://255.255.255.255/',
    'http://metadata/',
    'http://instance-data./',
    'http://[64:ff9b::7f00:1]/',
    'http://[64:ff9b::a00:1]/',
    'http://[64:ff9b:1::1]/',
    'http://[2002:7f00:1::]/',
    'http://[2002:a9fe:a9fe::]/',
    'http://[2001:0:4136::1]/',
    'http://[ff02::1]/',
  ])
    it(`blocks ${url}`, () => expect(isBlockedUrl(url)).toBe(true))

  for (const url of [
    'https://example.com/',
    'http://8.8.8.8/',
    'http://100.63.255.255/',
    'http://100.128.0.1/',
    'http://198.20.0.1/',
    'http://[2001:4860:4860::8888]/',
    'http://[64:ff9b::808:808]/', // NAT64 of a public address
    'http://[2002:808:808::]/', // 6to4 of a public address
  ])
    it(`allows ${url}`, () => expect(isBlockedUrl(url)).toBe(false))
})
