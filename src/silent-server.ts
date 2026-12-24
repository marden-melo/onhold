import { once } from 'node:events'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { createCertificate } from './certificate.ts'
import type { Silence } from './evidence.ts'

/** Starts the servers that take the place of the silenced hosts: they accept and never answer. */
export async function startSilence(
  hosts: string[],
): Promise<{ silence: Silence; stop: () => void }> {
  const { key, cert } = createCertificate()
  const plain = createServer(ignore)
  const secure = createTlsServer({ key, cert, ALPNProtocols: ['http/1.1', 'h2'] }, ignore)
  secure.on('tlsClientError', () => {})
  const servers = [plain, secure]
  const [httpPort, tlsPort] = await Promise.all(servers.map(listen))
  return {
    silence: { hosts, httpPort: httpPort!, tlsPort: tlsPort!, ca: cert },
    stop: () => servers.forEach((server) => server.close()),
  }
}

/** Reads what comes, so that a large upload is accepted too, and says nothing. */
function ignore(socket: Socket): void {
  socket.on('error', () => {})
  socket.resume().unref()
}

async function listen(server: Server): Promise<number> {
  await once(server.listen(0, '127.0.0.1'), 'listening')
  server.unref()
  return (server.address() as AddressInfo).port
}
