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
    // IPv4-translated, site-local, ISATAP and a host with no name
    'http://[::ffff:0:127.0.0.1]/',
    'http://[::ffff:0:a9fe:a9fe]/',
    'http://[fec0::1]/',
    'http://[feff::1]/',
    'http://[2001:db8::5efe:10.0.0.1]/',
    'http://[2001:db8:0:0:200:5efe:7f00:1]/',
    'http://./',
    'http://10.0.0.1./',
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
    'http://[::ffff:0:8.8.8.8]/', // translated form of a public address
    'http://[2001:db8::5efe:8.8.8.8]/', // ISATAP form of a public address
    // names that begin as a private address does
    'https://0.gravatar.com/',
    'https://10.example.com/',
    'https://127.foo.net/',
    'https://192.168.example.com/',
  ])
    it(`allows ${url}`, () => expect(isBlockedUrl(url)).toBe(false))
})

describe('an IPv4 address embedded in IPv6 is read however the address is written (0.14.5 pre-release review)', () => {
  // The prefix regexes read `2002:7f00::1` as carrying no IPv4: `::` had swallowed the zero
  // group. Every blocked range, at its first and last address, in every embedding, long and
  // compressed, and the URL parser's own serialisation of each.
  const blocked = [
    '127.0.0.0',
    '127.255.255.255',
    '10.0.0.0',
    '10.1.0.0',
    '192.168.0.0',
    '172.16.0.0',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.0',
    '100.100.100.200',
    '192.0.0.192',
  ]
  const hex = (v4: string) => {
    const b = v4.split('.').map(Number)
    return [(b[0] << 8) | b[1], (b[2] << 8) | b[3]].map((n) => n.toString(16))
  }
  const forms = (v4: string) => {
    const [hi, lo] = hex(v4)
    return [
      `2002:${hi}:${lo}::`,
      `2002:${hi}:${lo}::1`,
      `2002:${hi}:${lo}:0:0:0:0:1`,
      `64:ff9b::${hi}:${lo}`,
      `64:ff9b:0:0:0:0:${hi}:${lo}`,
      `64:ff9b::${v4}`,
      `::ffff:${hi}:${lo}`,
      `::ffff:${v4}`,
      `::${hi}:${lo}`,
    ]
  }
  for (const v4 of blocked)
    for (const f of forms(v4))
      it(`blocks [${f}]`, () => {
        expect(isBlockedUrl(`http://[${f}]/`)).toBe(true)
        // and the parser's own spelling of it
        expect(isBlockedUrl(new URL(`http://[${f}]/`).href)).toBe(true)
      })
  for (const url of [
    'http://[2002:808:808::1]/',
    'http://[64:ff9b::808:808]/',
    'http://[::ffff:808:808]/',
    'http://[2606:4700:4700::1111]/',
  ])
    it(`allows ${url}`, () => expect(isBlockedUrl(url)).toBe(false))
})
