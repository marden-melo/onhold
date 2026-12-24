import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Finding, Report } from '../src/report.ts'

export const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
export const app = fileURLToPath(new URL('app.mjs', import.meta.url))
const dns = fileURLToPath(new URL('dns.cjs', import.meta.url))

export const folder = mkdtempSync(join(tmpdir(), 'onhold-test-'))
after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 3 }))

export function writeFile(name: string, content: string): string {
  const file = join(folder, name)
  writeFileSync(file, content)
  return file
}

/** A service that answers. The real one, to which nothing should come when it is silenced. */
export const requests: string[] = []
const server = createServer((request, response) => {
  requests.push(`${request.headers.host} ${request.url}`)
  request.resume()
  if (request.url!.includes('redirect')) {
    response.writeHead(302, { location: '/' }).end()
  } else if (request.url!.includes('slow-body')) {
    response.write('hel')
    setTimeout(() => response.end('lo'), 300)
  } else if (request.url!.includes('events')) {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: 1\n\n')
    setTimeout(() => response.end(), 300)
  } else if (!request.url!.includes('never')) setTimeout(() => response.end('hello'), 30)
})
server.on('upgrade', (_, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n')
  setTimeout(() => socket.end(), 300)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
server.unref()
after(() => server.closeAllConnections())
export const port = String((server.address() as AddressInfo).port)

export interface Options {
  env?: NodeJS.ProcessEnv
  cwd?: string
}

export function start(args: string[], { env, cwd }: Options = {}): ChildProcess {
  return spawn(process.execPath, args, {
    cwd,
    env: {
      ...process.env,
      NODE_OPTIONS: `--require ${JSON.stringify(dns).replaceAll('\\\\', '\\\\')}`,
      NODE_TEST_CONTEXT: undefined,
      NO_COLOR: '1',
      FORCE_COLOR: undefined,
      PORT: port,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export async function finish(child: ChildProcess) {
  const [stdout, stderr] = await Promise.all([
    text(child.stdout!),
    text(child.stderr!),
    child.exitCode === null && child.signalCode === null && once(child, 'exit'),
  ])
  return { stdout, stderr, code: child.exitCode, signal: child.signalCode }
}

export const execute = (args: string[], options?: Options) => finish(start(args, options))

/** Runs onhold with the options and the arguments of Node.js. */
export const onhold = (options: string[], node: string[], more?: Options) =>
  execute([cli, ...options, '--', process.execPath, ...node], more)

export async function reportOf(node: string[], options: string[] = [], more?: Options) {
  const result = await onhold(['--json', ...options], node, more)
  assert.match(result.stdout, /^\{/, result.stderr)
  return { ...result, report: JSON.parse(result.stdout) as Report }
}

export const nameOf = ({ host }: Finding) => host.replace(/\.test(:\d+)?$/, '')

/** Runs code written as text. */
export const code = (text: string) => ['--input-type=module', '--eval', text]
