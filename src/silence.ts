/** Runs inside the app when `--silence` is used. Sends some hosts to a server that never answers. */
import { syncBuiltinESMExports } from 'node:module'
import type { NetConnectOpts } from 'node:net'
import type { ConnectionOptions } from 'node:tls'
import { isListed, type Silence } from './evidence.ts'

type Connect = (...args: unknown[]) => unknown

export function silence({ hosts, httpPort, tlsPort, ca }: Silence): void {
  // Loaded only here, because they make the start of every process of the app slower.
  const net = process.getBuiltinModule('node:net')
  const tls = process.getBuiltinModule('node:tls')
  const http = process.getBuiltinModule('node:http')

  const elsewhere = (options: NetConnectOpts | ConnectionOptions, port: number) => ({
    ...options,
    host: '127.0.0.1',
    port,
    lookup: undefined,
    family: undefined,
    localAddress: undefined,
  })

  const wrap = (connect: Connect, change: (options: ConnectionOptions) => object): Connect =>
    new Proxy(connect, {
      apply(target, self, args: unknown[]) {
        const [options, ...rest] = readArguments(args)
        const isOurs =
          options.path == null &&
          !(options as ConnectionOptions).socket &&
          isListed(hosts, options.host ?? 'localhost', Number(options.port))
        return Reflect.apply(target, self, isOurs ? [change(options), ...rest] : args) as unknown
      },
    })

  const plain = wrap(net.connect as Connect, (options) => elsewhere(options, httpPort))
  const secure = wrap(tls.connect as Connect, (options) => ({
    ...elsewhere(options, tlsPort),
    // The handshake has to work as with the real service, whatever the app checks in it.
    ca,
    secureContext: undefined,
    session: undefined,
    servername: options.servername ?? (net.isIP(options.host ?? '') ? undefined : options.host),
    checkServerIdentity: () => undefined,
  }))
  net.connect = net.createConnection = plain as typeof net.connect
  tls.connect = secure as typeof tls.connect
  // The agent keeps the function that it had when Node.js started.
  http.Agent.prototype.createConnection = plain as typeof http.Agent.prototype.createConnection
  syncBuiltinESMExports()
}

/** `connect(options)`, `connect(port, host)` and `connect(port, options)`, with a listener or not. */
function readArguments(args: unknown[]): [ConnectionOptions & { path?: string }, ...unknown[]] {
  const [first, second, third] = args
  const listener = args.find((arg) => typeof arg === 'function')
  const objects = args.filter((arg) => typeof arg === 'object' && arg !== null)
  const options = Object.assign({}, ...objects) as ConnectionOptions & { path?: string }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    options.port = Number(first)
    if (typeof second === 'string') options.host = second
    if (typeof third === 'string') options.host = third
  } else if (typeof first === 'string') options.path = first
  return listener ? [options, listener] : [options]
}
