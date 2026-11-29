import { describe, expect, it } from 'vitest'
import { isPrivateAddress } from './storage-remote'

describe('isPrivateAddress', () => {
  it('accepts plain local network addresses', () => {
    for (const address of [
      'http://192.168.0.7:40651',
      'http://10.1.2.3',
      'http://172.16.0.1',
      'http://172.31.255.255',
      'http://127.0.0.1:8080',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
  })

  it('accepts the Tailscale and Headscale range', () => {
    for (const address of [
      'http://100.64.0.1:40651',
      'http://100.101.102.103:40651',
      'http://100.127.255.254',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
  })

  it('accepts local and overlay names', () => {
    for (const address of [
      'http://localhost:40651',
      'http://mediapi.local:40651',
      'http://phone.tailnet-abc.ts.net:40651',
      'http://vault.internal',
      'http://[::1]:40651',
      // A global IPv6 address is a direct route with no NAT in the way.
      'http://[2406:7400:63:acfa::1]:40651',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
  })

  it('rejects anything that could be the public internet', () => {
    for (const address of [
      'http://8.8.8.8',
      'https://example.com',
      'http://172.32.0.1',
      'http://100.128.0.1',
      'http://100.63.255.255',
      'http://192.169.0.1',
      'http://[ff02::1]:80',
      'not a url',
    ]) {
      expect(isPrivateAddress(address), address).toBe(false)
    }
  })
})
