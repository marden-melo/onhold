import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { code, execute, onhold } from './helpers.ts'

/** Runs the same code with and without onhold, and expects the same. */
async function assertSame(program: string, node: string[] = []) {
  const args = [...node, ...code(program)]
  const [alone, watched] = await Promise.all([execute(args), onhold(['--max', '60m'], args)])
  assert.ok(alone.stdout, alone.stderr)
  assert.equal(watched.stdout, alone.stdout, watched.stderr)
  // When all went well, the exit code tells what onhold found.
  if (alone.code) assert.equal(watched.code, alone.code, watched.stderr)
}

describe('the app does not notice', { concurrency: 3 }, () => {
  it('in the functions it uses', () =>
    assertSame(`
      import timers from 'node:timers'
      import promises, { setTimeout as sleep } from 'node:timers/promises'
      import { promisify } from 'node:util'
      const show = (f) => [f.name, f.length, typeof f, String(f).length > 0]
      console.log(show(fetch), show(setTimeout), show(AbortSignal.timeout), show(AbortSignal.any))
      console.log(timers.setTimeout === setTimeout, promises.setTimeout === sleep)
      console.log(promisify(setTimeout) === sleep, await promisify(setTimeout)(5, 'value'))
      console.log(Object.keys(globalThis).join(), Object.getOwnPropertyNames(AbortSignal).join())
      console.log('prepareStackTrace' in Error, Error.stackTraceLimit, process.execArgv)
      console.log(process.eventNames().filter((name) => name !== 'exit').join())
    `))

  it('in timers and signals', () =>
    assertSame(`
      const order = []
      const late = []
      const timer = setTimeout((...args) => late.push(args), 15, 'a', 'b')
      console.log(timer.constructor.name, timer.hasRef(), timer.unref().hasRef(), timer.ref().hasRef())
      setImmediate(() => order.push('immediate'))
      process.nextTick(() => order.push('tick'))
      queueMicrotask(() => order.push('microtask'))
      const signal = AbortSignal.any([AbortSignal.timeout(30)])
      const listener = { handleEvent(event) { late.push(event.type, this === listener) } }
      signal.addEventListener('abort', listener)
      signal.addEventListener('abort', () => late.push(signal.reason.name), { once: true })
      try { setTimeout('text') } catch (error) { console.log(error.code) }
      try { AbortSignal.timeout(-1) } catch (error) { console.log(error.code) }
      setTimeout(() => console.log(order, late), 80)
    `))

  it('in calls that work and calls that fail', () =>
    assertSame(`
      import http from 'node:http'
      const url = 'http://service.test:' + process.env.PORT
      const response = await fetch(url + '/redirect', { method: 'POST', body: 'x' })
      console.log(response.status, response.redirected, await response.text())
      for (const [input, init] of [['not a url'], ['http://closed.test:1'], [url, { signal: AbortSignal.abort() }]]) {
        await fetch(input, init).catch((error) => console.log(error.name, error.message, error.cause?.code))
      }
      await new Promise((resolve) => {
        const request = http.get(url, (response) => {
          console.log(response.statusCode, response.eventNames().length > 0)
          response.on('data', (data) => console.log(String(data))).on('end', resolve)
        })
        console.log(request.listenerCount('error'), request.listenerCount('timeout'))
      })
      http.get('http://nowhere.test:9').on('error', (error) => console.log(error.code))
    `))

  it('when nobody handles the error of a call', () =>
    assertSame(`
      import http from 'node:http'
      process.on('uncaughtException', (error) => { console.log(error.code); process.exitCode = 7 })
      http.get('http://nowhere.test:9')
    `))

  it('when it has its own way of preparing a stack', () =>
    assertSame(`
      Error.prepareStackTrace = (error, sites) => 'mine ' + sites.length
      Error.stackTraceLimit = 3
      await (await fetch('http://service.test:' + process.env.PORT)).text()
      console.log(new Error().stack, Error.stackTraceLimit, Error.prepareStackTrace.length)
    `))

  it('when the globals are frozen', () =>
    assertSame(
      `
        const response = await fetch('http://service.test:' + process.env.PORT)
        console.log(await response.text())
      `,
      ['--frozen-intrinsics', '--no-warnings'],
    ))

  it('when it ends by itself or with process.exit', async () => {
    await assertSame(`console.log('end'); process.exitCode = 3`)
    await assertSame(
      `fetch('http://service.test:' + process.env.PORT); console.log('end'); process.exit(4)`,
    )
  })
})
