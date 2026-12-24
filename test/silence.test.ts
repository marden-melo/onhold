import assert from 'node:assert/strict'
import { once } from 'node:events'
import { describe, it } from 'node:test'
import { app, cli, code, execute, onhold, port, reportOf, requests, start } from './helpers.ts'

const hold = (...names: string[]) => names.flatMap((name) => ['--silence', `${name}.test:${port}`])

describe('--silence', { concurrency: 3 }, () => {
  it('lets each client wait for as long as its limit', async () => {
    const program = `
      import axios from 'axios'
      import http from 'node:http'
      const url = 'http://held.test:' + process.env.PORT
      const wait = async (work) => { try { await work } catch (error) { console.log(error.name) } }
      await wait(fetch(url, { signal: AbortSignal.timeout(700) }))
      await wait(axios.get(url, { timeout: 700 }))
      await wait(new Promise((resolve, reject) => http
        .get(url, { timeout: 700 }, resolve)
        .on('error', reject)
        .on('timeout', function () { this.destroy(new RangeError()) })))
    `
    const {
      stdout,
      stderr,
      code: exit,
    } = await onhold(hold('held'), code(program), {
      cwd: process.cwd(),
    })
    assert.equal(stdout, 'TimeoutError\nAxiosError\nRangeError\n', stderr)
    assert.match(stderr, /held\.test:\d+ never answered/)
    assert.equal(stderr.match(/stopped waiting after \d/g)?.length, 6)
    assert.doesNotMatch(stderr, /still waiting/)
    assert.equal(exit, 0)
    assert.ok(!requests.some((request) => request.startsWith('held.')))
  })

  it('leaves the other hosts alone', async () => {
    const { report } = await reportOf(
      [app, 'http-timeout-ok', 'fetch-signal-ok'],
      hold('none', 'fetch-signal-ok'),
      {
        env: { NODE_NO_WARNINGS: '1' },
      },
    )
    assert.equal(report.findings.length, 1)
    assert.ok(requests.some((request) => request.startsWith('http-timeout-ok.')))
    assert.ok(!requests.some((request) => request.startsWith('fetch-signal-ok.')))
  })

  it(
    'says that a call was still waiting when the app ended',
    { skip: process.platform === 'win32' },
    async () => {
      const child = start([
        cli,
        ...hold('http-forever'),
        '--',
        process.execPath,
        app,
        'http-forever',
      ])
      let output = ''
      child.stderr!.on('data', (data) => (output += data))
      while (!output.includes('will not answer the call from')) await once(child.stderr!, 'data')
      child.kill('SIGTERM')
      await once(child, 'close')
      assert.match(output, /app\.mjs:\d+ +http +still waiting after .*nothing was found to end it/)
    },
  )

  it('works with TLS, for every client', async () => {
    const program = `
      import https from 'node:https'
      import undici from 'undici'
      const url = 'https://secure.test/'
      const signal = () => AbortSignal.timeout(1500)
      const results = await Promise.allSettled([
        fetch(url, { signal: signal() }),
        undici.request(url, { signal: signal() }),
        new Promise((resolve, reject) => {
          const request = https.get(url, { signal: signal() }, resolve).on('error', reject)
          request.on('socket', (socket) =>
            socket.on('secureConnect', () => console.log('authorized', socket.authorized)))
        }),
      ])
      console.log(results.map(({ reason }) => reason.name).join())
    `
    const { stdout, stderr } = await onhold(['--silence', 'secure.test'], code(program), {
      cwd: process.cwd(),
    })
    assert.equal(stdout, 'authorized true\nTimeoutError,TimeoutError,AbortError\n', stderr)
  })

  it('fails when a call waits for longer than the maximum', async () => {
    const program = `await fetch('http://slow.test', { signal: AbortSignal.timeout(900) }).catch(() => {})`
    const silent = ['--silence', 'slow.test']
    const { code: exit } = await onhold([...silent, '--max', '200ms'], code(program))
    assert.equal(exit, 1)
    assert.equal((await onhold(silent, code(program))).code, 0)
  })

  it('exits with 2 when the app never calls the host', async () => {
    const { stderr, code: exit } = await onhold(['--silence', 'api.test'], [app, 'fetch-long'])
    assert.match(stderr, /did not call api\.test, .* It called fetch-long\.test:\d+\.\n/)
    assert.equal(exit, 2)
  })

  it('can hold a service of this computer', async () => {
    const program = `
      const url = 'http://localhost:' + process.env.PORT
      await fetch(url, { signal: AbortSignal.timeout(300) }).catch((error) => console.log(error.name))
    `
    const { stdout } = await onhold(['--silence', `localhost:${port}`], code(program))
    assert.equal(stdout, 'TimeoutError\n')
  })

  it('does not go with a saved report', async () => {
    const { stderr, code: exit } = await execute([
      cli,
      '--silence',
      'a.test',
      '--save',
      'x',
      'node',
    ])
    assert.match(stderr, /does not go with a saved report/)
    assert.equal(exit, 2)
  })
})
