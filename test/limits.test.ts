import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { calls } from './app.mjs'
import { app, code, folder, nameOf, reportOf, writeFile } from './helpers.ts'

const DEFAULT_OF_FETCH = 300_000

describe('says how long each call can wait', { concurrency: 3 }, () => {
  for (const client of ['fetch', 'undici', 'http', 'axios', 'got']) {
    it(client, async () => {
      const names = Object.keys(calls).filter((name) => name.startsWith(`${client}-`))
      const { report, stderr } = await reportOf([app, ...names])
      const found = Object.fromEntries(
        report.findings.map((finding) => [nameOf(finding), [finding.status, finding.limit]]),
      )
      const expected = names.map((name) => {
        const status = /[a-z]+$/.exec(name)![0]
        const { limit } = report.findings.find((finding) => nameOf(finding) === name) ?? {}
        const time = { ok: 5000, long: DEFAULT_OF_FETCH, forever: null, unknown: limit }[status]
        return [name, [status, time]]
      })
      assert.deepEqual(found, Object.fromEntries(expected), stderr)
    })
  }

  it('tells the wait for the answer from the wait for the rest of it', async () => {
    const { report } = await reportOf([app, 'fetch-half-long', 'fetch-long', 'got-half-forever'])
    const phases = report.findings.map((finding) => [nameOf(finding), finding.phase])
    assert.deepEqual(Object.fromEntries(phases), {
      'fetch-half-long': 'body',
      'fetch-long': 'answer',
      'got-half-forever': 'body',
    })
  })
})

it('does not take the timers of other libraries for a limit', async () => {
  const place = join(folder, 'node_modules', 'some-runner')
  mkdirSync(place, { recursive: true })
  writeFileSync(join(place, 'package.json'), '{"exports": "./index.mjs"}')
  writeFileSync(
    join(place, 'index.mjs'),
    `const tests = []
    export const test = (run) => tests.push(run)
    // As the pool of a database does with a connection that nobody uses.
    setTimeout(() => destroyIdle(), 6000)
    setTimeout(async () => {
      for (const run of tests) {
        let timer
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('late')), 5000)
        })
        await Promise.race([run(), late]).finally(() => clearTimeout(timer))
      }
      // Leaves no time for more, as a test runner does.
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 150)
    }, 20)`,
  )
  const file = writeFile(
    'some.test.mjs',
    `import { test } from 'some-runner'
    test(async () => (await fetch('http://service.test:' + process.env.PORT)).text())`,
  )
  const { report } = await reportOf([file])
  assert.equal(report.findings[0]!.status, 'long')
})

it('does not take the time limit of node:test for a limit', async () => {
  const file = writeFile(
    'limited.mjs',
    `import http from 'node:http'
    import { test } from 'node:test'
    test('a call', { timeout: 5000 }, () => new Promise((resolve) => {
      http.get('http://service.test:' + process.env.PORT, (answer) => answer.resume().on('end', resolve))
    }))`,
  )
  const { report } = await reportOf(['--test', file])
  assert.equal(report.findings[0]!.status, 'forever')
})

describe('does not mix calls that start in the same instant', { concurrency: 3 }, () => {
  const together = async (...names: string[]) => {
    const { report } = await reportOf([app, names.join('+')])
    const found = report.findings.map((finding) => [nameOf(finding), finding.status])
    return Object.fromEntries(found) as Record<string, string>
  }

  it('never lends the timer of a call to another one', async () => {
    const found = await together('fetch-controller-ok', 'http-forever')
    assert.notEqual(found['http-forever'], 'ok')
    const others = await together('axios-ok', 'http-forever')
    assert.notEqual(others['http-forever'], 'ok')
    assert.equal(others['axios-ok'], 'ok')
  })

  it('never lends the signal of a call to another one', async () => {
    const found = await together('fetch-signal-ok', 'axios-forever')
    assert.deepEqual(found, { 'fetch-signal-ok': 'ok', 'axios-forever': 'forever' })
    assert.notEqual((await together('axios-signal-ok', 'http-forever'))['http-forever'], 'ok')
  })

  it('accepts calls that have a limit each', async () => {
    const pairs = [
      ['axios-signal-ok', 'http-signal-ok'],
      ['fetch-controller-ok', 'got-ok'],
    ]
    for (const pair of pairs) {
      assert.deepEqual(Object.values(await together(...pair)), ['ok', 'ok'], String(pair))
    }
  })
})

describe('does not lend the timer of other work to a call', { concurrency: 3 }, () => {
  // The answer takes 30 ms, and the other work goes on after that.
  const program = (call: string, ms: number) => `
    import http from 'node:http'
    const url = 'http://service.test:' + process.env.PORT
    let answered
    const over = new Promise((resolve) => (answered = resolve))
    const work = over.then(() => new Promise((resolve) => setTimeout(resolve, ${ms})))
    async function limited(promise, ms) {
      let timer
      const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('late')), ms)))
      try { return await Promise.race([promise, late]) } finally { clearTimeout(timer) }
    }
    const call = ${call}
    await Promise.all([call.then(answered), limited(work, 3000)])
    await new Promise((resolve) => setTimeout(resolve, 300))`
  const get = `new Promise((resolve) => http.get(url, (answer) => answer.resume().on('end', resolve)))`
  const calls = { http: get, fetch: 'fetch(url).then((answer) => answer.text())' }

  for (const [name, call] of Object.entries(calls)) {
    it(name, async () => {
      for (const ms of [12, 50]) {
        const { report } = await reportOf(code(program(call, ms)))
        assert.notEqual(report.findings[0]!.status, 'ok', `${ms} ms`)
      }
      const own = `limited(${call}, 4000)`
      const { report } = await reportOf(
        code(program(own, 20).replace('limited(work, 3000)', 'work')),
      )
      assert.deepEqual([report.findings[0]!.status, report.findings[0]!.limit], ['ok', 4000])
    })
  }
})

describe('does not take words for a limit', { concurrency: 3 }, () => {
  const url = `'http://service.test:' + process.env.PORT`
  const statusOf = async (program: string) => {
    const { report, stderr } = await reportOf(code(`import http from 'node:http'\n${program}`))
    assert.equal(report.findings.length, 1, stderr)
    return report.findings[0]!.status
  }
  const get = (listener: string) =>
    statusOf(`http.get(${url}, { timeout: 5000 }, (answer) => answer.resume())
      .on('timeout', ${listener})`)

  it('in a listener that only writes to the log', async () => {
    assert.equal(await get(`() => console.warn('slow, the user may cancel')`), 'unknown')
    assert.equal(await get('() => console.warn(`${1} to abort`) /* destroy it? */'), 'unknown')
    assert.equal(await get(`function () { console.warn("it's late"); this.destroy() }`), 'ok')
    assert.equal(await get('function () { console.warn(`${this.destroy()}`) }'), 'ok')
  })

  it('in a timer that only writes to the log', async () => {
    const program = (action: string) => `
      const timer = setTimeout(() => ${action}, 5000)
      const answer = await fetch(${url})
      await answer.text()
      clearTimeout(timer)`
    assert.equal(await statusOf(program(`console.warn('will cancel')`)), 'long')
  })
})

describe('does not accuse without proof', { concurrency: 3 }, () => {
  it('says nothing about the rest of a stream of events', async () => {
    const { report } = await reportOf(
      code(`await (await fetch('http://events.test:' + process.env.PORT + '/events')).text()`),
      ['--max', '10m'],
    )
    assert.deepEqual(
      report.findings.map(({ status, phase }) => [status, phase]),
      [['ok', 'answer']],
    )
  })

  it('says unknown when the service could not be reached', async () => {
    const server = createServer().listen(0)
    await once(server, 'listening')
    const { port: closed } = server.address() as AddressInfo
    server.close()
    const { report } = await reportOf(
      code(`await fetch('http://closed.test:${closed}/').catch(() => {})`),
    )
    assert.deepEqual(
      report.findings.map(({ status }) => status),
      ['unknown'],
    )
  })

  it('leaves out the calls to this computer', async () => {
    const { report, code: exit } = await reportOf(
      code(`await (await fetch('http://127.0.0.1:' + process.env.PORT)).text()`),
    )
    assert.deepEqual(report.findings, [])
    assert.equal(report.local[0]!.calls, 1)
    assert.equal(exit, 0)
  })
})
