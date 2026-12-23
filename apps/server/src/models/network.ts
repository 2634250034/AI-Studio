import { lookup } from 'node:dns'
import type { LookupFunction } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent } from 'undici'

export function publicAddress(address: string) {
  const ip = ipaddr.parse(address)
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || (ip.toByteArray()[0] & 0xe0) === 0x20)
}

// Filter the actual connection lookup, including retries, rather than resolving twice.
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, family: options.family }, (error, records) => {
    if (error || !records.length || records.some(record => !publicAddress(record.address))) {
      return callback(new Error('MODEL_ADDRESS_BLOCKED'), '', 0)
    }
    if (options.all) callback(null, records)
    else callback(null, records[0].address, records[0].family)
  })
}

export function modelNetwork() {
  const dispatcher = new Agent({ connect: { lookup: publicLookup, timeout: 10_000 } })
  const send: typeof fetch = (input, init) => {
    const options = { ...init, dispatcher, redirect: 'error' as const }
    return fetch(input, options)
  }
  return { send, close: () => dispatcher.destroy() }
}
