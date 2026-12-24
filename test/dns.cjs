// Sends every name that ends in .test to this computer, as a service outside would be.
const dns = require('node:dns')
const { syncBuiltinESMExports } = require('node:module')

const { lookup } = dns
dns.lookup = (host, options, callback) => {
  if (typeof options === 'function') return dns.lookup(host, {}, options)
  if (!host.endsWith('.test')) return lookup(host, options, callback)
  const address = { address: '127.0.0.1', family: 4 }
  if (options.all) process.nextTick(callback, null, [address])
  else process.nextTick(callback, null, address.address, address.family)
}
syncBuiltinESMExports()
