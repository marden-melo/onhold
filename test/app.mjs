// Calls services in the ways an app does. Each case is named after what onhold has to say.
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

const names = process.argv.slice(2)
/** Loads only the clients that are used, because each run starts from zero. */
const load = async (name) => (names.some((list) => list.includes(name)) ? import(name) : {})
const [{ default: axios }, { default: got }, undici] = await Promise.all(
  ['axios', 'got', 'undici'].map(load),
)

const raw = (options, prepare = () => {}) => {
  return (url) =>
    new Promise((resolve, reject) => {
      const request = http.request(url, options, (response) => {
        response.resume()
        response.on('end', resolve)
      })
      request.on('error', reject)
      prepare(request)
      request.end()
    })
}

const text = async (response) => (await response).text()

async function withController(url, clearAtHeaders = false) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (clearAtHeaders) clearTimeout(timer)
    return await response.text()
  } finally {
    clearTimeout(timer)
  }
}

const late = () =>
  new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 5000).unref())

export const calls = {
  'fetch-long': (url) => text(fetch(url)),
  'fetch-post-long': (url) => text(fetch(url, { method: 'POST', body: 'hello' })),
  'fetch-request-long': (url) => text(fetch(new Request(url))),
  'fetch-redirect-long': (url) => text(fetch(`${url}redirect`)),
  'fetch-signal-ok': (url) => text(fetch(url, { signal: AbortSignal.timeout(5000) })),
  'fetch-request-signal-ok': (url) =>
    text(fetch(new Request(url, { signal: AbortSignal.timeout(5000) }))),
  'fetch-any-ok': (url) => {
    const signal = AbortSignal.any([AbortSignal.timeout(5000), new AbortController().signal])
    return text(fetch(url, { signal }))
  },
  'fetch-redirect-ok': (url) =>
    text(fetch(`${url}redirect`, { signal: AbortSignal.timeout(5000) })),
  'fetch-controller-ok': (url) => withController(url),
  'fetch-bound-ok': async (url) => {
    const controller = new AbortController()
    const timer = setTimeout(controller.abort.bind(controller), 5000)
    await text(fetch(url, { signal: controller.signal }))
    clearTimeout(timer)
  },
  'fetch-warning-unknown': async (url) => {
    const timer = setTimeout(() => console.warn(new Error('slow')), 5000)
    await text(fetch(url))
    clearTimeout(timer)
  },
  'fetch-controller-unread-ok': async (url) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    await fetch(url, { signal: controller.signal })
    clearTimeout(timer)
  },
  'fetch-half-long': (url) => withController(`${url}slow-body`, true),
  'fetch-controller-unknown': (url) => text(fetch(url, { signal: new AbortController().signal })),
  'fetch-race-unknown': (url) => Promise.race([text(fetch(url)), late()]),
  'fetch-race-sleep-unknown': (url) =>
    Promise.race([text(fetch(url)), sleep(5000, undefined, { ref: false })]),
  'fetch-later-race-unknown': (url) =>
    Promise.race([sleep(20).then(() => text(fetch(url))), late()]),

  'undici-request-long': async (url) => (await undici.request(url)).body.text(),
  'undici-request-signal-ok': async (url) =>
    (await undici.request(url, { signal: AbortSignal.timeout(5000) })).body.text(),
  'undici-agent-ok': async (url) => {
    const dispatcher = new undici.Agent({ headersTimeout: 5000, bodyTimeout: 5000 })
    return (await undici.request(url, { dispatcher })).body.text()
  },
  'undici-fetch-long': (url) => text(undici.fetch(url)),
  'undici-fetch-signal-ok': (url) => text(undici.fetch(url, { signal: AbortSignal.timeout(5000) })),

  'http-forever': raw({}),
  // Node.js only tells that the time is over. Without a listener, nothing ends.
  'http-timeout-alone-forever': raw({ timeout: 5000 }),
  'http-timeout-ok': raw({ timeout: 5000 }, (request) =>
    request.on('timeout', () => request.destroy()),
  ),
  'http-agent-ok': raw({ agent: new http.Agent({ timeout: 5000 }) }, (request) =>
    request.on('timeout', () => request.destroy()),
  ),
  'http-timeout-log-unknown': raw({ timeout: 5000 }, (request) =>
    request.on('timeout', () => console.log('slow')),
  ),
  // A WebSocket has a limit to open, and none after that.
  'http-upgrade-ok': (url) =>
    new Promise((resolve, reject) => {
      const headers = { connection: 'Upgrade', upgrade: 'echo' }
      const request = http.get(url, { headers, timeout: 5000 })
      const giveUp = () => request.destroy()
      request.on('timeout', giveUp).on('error', reject)
      request.on('upgrade', (_, socket) => {
        request.off('timeout', giveUp)
        socket.setTimeout(0).resume().on('close', resolve)
      })
    }),
  'http-signal-ok': raw({ signal: AbortSignal.timeout(5000) }),

  'axios-forever': (url) => axios.get(url),
  'axios-redirect-forever': (url) => axios.get(`${url}redirect`),
  'axios-ok': (url) => axios.get(url, { timeout: 5000 }),
  'axios-redirect-ok': (url) => axios.get(`${url}redirect`, { timeout: 5000 }),
  'axios-signal-ok': (url) => axios.get(url, { signal: AbortSignal.timeout(5000) }),
  'axios-fetch-long': (url) => axios.get(url, { adapter: 'fetch' }),

  'got-forever': (url) => got(url),
  'got-ok': (url) => got(url, { timeout: { request: 5000 } }),
  'got-connect-forever': (url) => got(url, { timeout: { connect: 5000 } }),
  'got-half-forever': (url) => got(`${url}slow-body`, { timeout: { response: 5000 } }),
}

const call = (name) => calls[name](`http://${name}.test:${process.env.PORT}/`)

// Names joined with + start in the same instant.
for (const list of names) await Promise.all(list.split('+').map(call))
