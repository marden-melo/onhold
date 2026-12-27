/** Runs inside the app. Follows each outgoing HTTP call and writes down what may end it. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { subscribe } from 'node:diagnostics_channel'
import { renameSync, writeFileSync, writeSync } from 'node:fs'
import type { ClientRequest, IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import {
  DIR_VARIABLE,
  isListed,
  SILENCE_VARIABLE,
  type Evidence,
  type Frame,
  type Hold,
  type Notes,
  type Silence,
  type Wait,
} from './evidence.ts'
import { captureFrames, librariesOf } from './frames.ts'
import { endsCall, Guards, later, takeNotes, takeSignalOfRequest, watchGuards } from './guards.ts'
import { locate } from './places.ts'
import { silence } from './silence.ts'

/** What the client itself does while it waits. Undefined when it can't be seen. */
type Idle = Wait | undefined

interface Call {
  host: string
  port: number
  client: Evidence['client']
  frames: Frame[]
  guards: Guards
  /** Whether it is the first one from this place to this host. */
  isNew: boolean
  /** Reads the limits that the client has at this moment. */
  readLimits: () => { answer: Idle; body: Idle }
  limits?: { answer: Idle; body: Idle }
  /** Events that go on for as long as the service wants. */
  isStream?: boolean
  isOver?: boolean
  hold?: Hold
}

interface Fetching {
  frames: Frame[]
  signal: AbortSignal | null | undefined
}

/** The parts of the requests of undici that are read here. */
interface UndiciRequest {
  origin: string | URL
  path: string
  method: string
  headersTimeout?: number | null
  bodyTimeout?: number | null
}

/** Time for the app to clear its timers after a call is over. */
const SETTLE_MS = 100
const SAVE_MS = 250
const SAVE_NEW_MS = 10
/** More places than this would be a mistake of ours, and must not fill the memory of the app. */
const MOST_PLACES = 2000
const MOST_HOLDS = 100

const NO_LIMIT: Wait = { limit: null }

const found = new Map<string, Evidence>()
const open = new Set<Call>()
/** Where calls were made from, and to which host. */
const places = new Set<string>()
const calls = new WeakMap<object, Call>()
/** Calls that were sent somewhere else, by their next address. */
const redirects = new Map<string, Call>()
/** What `fetch` was called with, while it starts the request. */
let fetching: Fetching | undefined
/** The same, for a `fetch` that a framework put around ours and that calls it later. */
const outerFetching = new AsyncLocalStorage<Fetching>()
const fetchesOfNext = new WeakSet<object>()
let silenced: Silence | undefined
let file = ''
let nextSave = Infinity

export function watch(): void {
  const { [DIR_VARIABLE]: folder, [SILENCE_VARIABLE]: hosts } = process.env
  if (!folder) return
  file = join(folder, `${randomUUID()}.json`)
  save()
  watchGuards()
  watchFetch(globalThis)
  watchUndici()
  watchHttp()
  if (hosts) {
    silenced = JSON.parse(hosts) as Silence
    silence(silenced)
  }
  process.on('exit', () => quietly(save))
}

/** An error of ours must never reach the app. */
function quietly(work: () => void): void {
  try {
    work()
  } catch {
    // The call is left out.
  }
}

function listen<Message>(channel: string, see: (message: Message) => void): void {
  subscribe(channel, (message) => quietly(() => see(message as Message)))
}

// Calls

function start(
  client: Evidence['client'],
  request: object,
  address: URL,
  readLimits: Call['readLimits'],
  signal?: AbortSignal,
): Call {
  const origin = client === 'http' ? undefined : fetching
  const previous = redirects.get(address.href)
  redirects.delete(address.href)
  const port = Number(address.port) || (address.protocol === 'https:' ? 443 : 80)
  const frames = previous?.frames ?? origin?.frames ?? captureFrames()
  const place = JSON.stringify([address.host, frames])
  const libraries = librariesOf(frames)
  const listeners = origin ? [...libraries, 'Request'] : libraries
  const call: Call = {
    host: address.hostname,
    port,
    client: previous?.client ?? (origin ? 'fetch' : client),
    frames,
    guards:
      previous?.guards.next() ?? new Guards(libraries, origin ? origin.signal : signal, listeners),
    readLimits,
    isNew: !places.has(place),
  }
  if (places.size < MOST_PLACES) places.add(place)
  calls.set(request, call)
  open.add(call)
  if (silenced && isListed(silenced.hosts, call.host, port)) {
    call.hold = { from: Date.now(), to: null }
    save()
    say(`${addressText(call)} will not answer the call from ${placeText(call)}.`)
  } else saveSoon(call)
  // The limits of a connection are only seen after it is made.
  if (call.isNew) later(SAVE_MS, () => saveSoon(call))
  return call
}

function answered(call: Call, status: number, type: string, next: URL | undefined): void {
  if (status < 200) return
  call.guards.answered(false)
  call.limits = call.readLimits()
  call.isStream = type.includes('event-stream')
  if (next) {
    redirects.set(next.href, call)
    later(SETTLE_MS, () => redirects.delete(next.href))
  }
}

function opened(call: Call): void {
  call.guards.answered(false)
  call.limits = { ...call.readLimits(), body: undefined }
  ended(call)
}

function ended(call: Call, error?: unknown): void {
  if (call.isOver) return
  call.isOver = true
  if (call.hold) {
    call.hold.to = Date.now()
    const name = error ? nameOf(error) : undefined
    // It is how Node.js tells that the app closed the connection. The silent server never does.
    if (name && name !== 'ECONNRESET') call.hold.error = name
    const seconds = ((call.hold.to - call.hold.from) / 1000).toFixed(1)
    say(`the call from ${placeText(call)} stopped waiting after ${seconds} s.`)
    save()
  }
  if (!call.limits) {
    // It failed before an answer, so what was running then is what limits the answer.
    call.guards.answered(true)
    call.limits = { ...call.readLimits(), body: undefined }
  }
  call.guards.ended(error !== undefined)
  saveSoon(call)
  later(SETTLE_MS, () => quietly(() => conclude(call)))
}

function conclude(call: Call): void {
  open.delete(call)
  add(found, evidenceOf(call))
  saveSoon(call)
}

const addressText = ({ host, port }: Call) =>
  port === 443 || port === 80 ? host : `${host}:${port}`

const placeText = ({ frames }: Call) => {
  const { place, library } = locate(frames, process.cwd())
  return place ?? library ?? 'your app'
}

/** Only with `--silence`, when the person is there to see what happens. */
function say(message: string): void {
  quietly(() => writeSync(2, `onhold: ${message}\n`))
}

function nameOf(error: unknown): string {
  const { code, name } = error as { code?: unknown; name?: unknown }
  return typeof code === 'string' ? code : typeof name === 'string' ? name : 'Error'
}

// What is written down

function evidenceOf(call: Call): Evidence {
  const { client, frames, guards, isOver, isStream, hold } = call
  const { answer, body } = call.limits ?? call.readLimits()
  return {
    host: addressText(call),
    client,
    frames,
    count: 1,
    answer: combine(answer, guards.verdict('answer')),
    body: isOver && body && !isStream ? combine(body, guards.verdict('body')) : null,
    ...(hold && { holds: [hold] }),
  }
}

function combine(idle: Idle, { limits, clues }: ReturnType<Guards['verdict']>): Wait {
  const times = idle?.limit ? [idle.limit, ...limits] : limits
  const limit = times.length ? round(Math.min(...times)) : null
  const doubts = [...clues]
  if (idle?.maybe !== undefined) doubts.push(idle.maybe)
  if (!idle && limit === null) doubts.push(null)
  // Something that would end it later than what is proven changes nothing.
  const useful = doubts.filter((ms) => ms === null || limit === null || ms < limit)
  if (!useful.length) return { limit }
  const known = useful.filter((ms) => ms !== null)
  return { limit, maybe: known.length ? round(Math.min(...known)) : null }
}

/** Some libraries discount the time already spent, and 4998 ms is the same limit as 5 s. */
const round = (ms: number) => (ms < 1000 ? ms : Math.round(ms / 100) * 100)

function add(list: Map<string, Evidence>, evidence: Evidence): void {
  const { host, client, frames, answer, body, holds } = evidence
  const key = JSON.stringify([host, client, frames, answer, body])
  const known = list.get(key)
  if (!known) {
    if (list.size < MOST_PLACES) list.set(key, { ...evidence })
    return
  }
  known.count += evidence.count
  if (holds) known.holds = [...(known.holds ?? []), ...holds].slice(-MOST_HOLDS)
}

function save(): void {
  const list = new Map([...found].map(([key, evidence]) => [key, { ...evidence }]))
  for (const call of open) add(list, evidenceOf(call))
  const { pid, versions } = process
  const notes: Notes = { pid, node: versions.node, evidence: [...list.values()] }
  writeFileSync(`${file}.tmp`, JSON.stringify(notes))
  renameSync(`${file}.tmp`, file)
}

/**
 * The app can be killed at any moment, so what is known is written while it runs. A test runner
 * kills its processes as soon as the last test ends, so the first call of each place is urgent.
 */
function saveSoon({ isNew }: Call): void {
  const delay = isNew ? SAVE_NEW_MS : SAVE_MS
  const time = Date.now() + delay
  if (time >= nextSave) return
  nextSave = time
  later(delay, () => {
    if (nextSave !== time) return
    nextSave = Infinity
    quietly(save)
  })
}

// fetch and undici

function watchFetch(holder: { fetch: typeof fetch }): void {
  const isOfNext = '__nextPatched' in holder.fetch
  holder.fetch = new Proxy(holder.fetch, {
    apply(target, self, args: Parameters<typeof fetch>) {
      const outer = fetching
      fetching = outerFetching.getStore() ?? describe(args)
      takeNotes(false)
      try {
        // Called from here, so that the stack of an error has only one line of ours.
        if (!isOfNext) return Reflect.apply(target, self, args) as ReturnType<typeof fetch>
        return outerFetching.run(fetching, () => Reflect.apply(target, self, args)) as ReturnType<
          typeof fetch
        >
      } finally {
        takeNotes(true)
        fetching = outer
        quietly(watchNext)
      }
    },
  })
  if (isOfNext) fetchesOfNext.add(holder.fetch)
}

function describe([input, init]: Parameters<typeof fetch>): Fetching {
  // A Request always has a signal, which does not tell if someone gave it one.
  const signal = init?.signal ?? (input instanceof Request ? undefined : null)
  return { frames: captureFrames(), signal }
}

/** Next.js replaces `fetch` when it loads a page, and only its own is called by the app. */
function watchNext(): void {
  const { fetch } = globalThis
  if ('__nextPatched' in fetch && !fetchesOfNext.has(fetch)) watchFetch(globalThis)
}

function watchUndici(): void {
  // The undici package has a fetch of its own.
  listen<{ result?: { fetch?: unknown; setGlobalDispatcher?: unknown } }>(
    'tracing:module.require:end',
    ({ result }) => {
      watchNext()
      if (typeof result?.setGlobalDispatcher !== 'function' || calls.has(result)) return
      if (typeof result.fetch !== 'function') return
      calls.set(result, {} as Call)
      watchFetch(result as { fetch: typeof fetch })
    },
  )

  const clients = new WeakMap<object, { answer: Idle; body: Idle }>()
  listen<{ request: UndiciRequest }>('undici:request:create', ({ request }) => {
    if (request.method === 'CONNECT') return
    const address = new URL(request.path, request.origin)
    const unknown = { answer: undefined, body: undefined }
    start('undici', request, address, () => clients.get(request) ?? unknown)
  })
  listen<{ request: UndiciRequest; socket: Socket }>(
    'undici:client:sendHeaders',
    ({ request, socket }) => {
      const client = bySymbol(socket, 'client')
      const read = (own: number | null | undefined, name: string): Idle => {
        const ms = own ?? bySymbol(client, name)
        if (typeof ms !== 'number') return undefined
        return ms > 0 ? { limit: ms } : NO_LIMIT
      }
      clients.set(request, {
        answer: read(request.headersTimeout, 'headers timeout'),
        body: read(request.bodyTimeout, 'body timeout'),
      })
      const call = calls.get(request)
      if (call) saveSoon(call)
    },
  )
  listen<{ request: UndiciRequest; response: { statusCode: number; headers: Buffer[] } }>(
    'undici:request:headers',
    ({ request, response }) => {
      const call = calls.get(request)
      if (!call) return
      const header = (wanted: string) => {
        const names = response.headers.map(String)
        const index = names.findIndex((name, i) => i % 2 === 0 && name.toLowerCase() === wanted)
        return index < 0 ? '' : names[index + 1]!
      }
      const next = nextAddress(
        response.statusCode,
        header('location'),
        new URL(request.path, request.origin),
      )
      answered(call, response.statusCode, header('content-type'), next)
    },
  )
  listen<{ request: UndiciRequest }>('undici:request:trailers', ({ request }) => {
    const call = calls.get(request)
    if (call) ended(call)
  })
  listen<{ request: UndiciRequest; error: unknown }>(
    'undici:request:error',
    ({ request, error }) => {
      const call = calls.get(request)
      if (call) ended(call, error)
    },
  )
}

function nextAddress(status: number, location: string | undefined, from: URL): URL | undefined {
  if (status < 300 || status > 399 || !location) return undefined
  return URL.parse(location, from.href) ?? undefined
}

function bySymbol(holder: unknown, name: string): unknown {
  if (typeof holder !== 'object' || holder === null) return undefined
  for (
    let part: object | null = holder;
    part;
    part = Object.getPrototypeOf(part) as object | null
  ) {
    const symbol = Object.getOwnPropertySymbols(part).find(
      ({ description }) => description === name,
    )
    if (symbol) return (holder as Record<symbol, unknown>)[symbol]
  }
  return undefined
}

// http and https

function watchHttp(): void {
  listen<{ request: ClientRequest }>('http.client.request.created', ({ request }) => {
    const signal = takeSignalOfRequest()
    const address = addressOf(request)
    if (!address) return
    const readLimits = () => {
      const wait = socketLimit(request)
      return { answer: wait, body: wait }
    }
    const call = start('http', request, address, readLimits, signal)
    request.once('close', () => quietly(() => ended(call)))
    // A WebSocket was opened, and it is not a call any more. Node.js closes the connection when
    // nobody listens to this event, so we only do it when the app does.
    request.once('newListener', function see(name: string) {
      if (name !== 'upgrade') return void request.once('newListener', see)
      request.once('upgrade', () => quietly(() => opened(call)))
    })
  })
  listen<{ request: ClientRequest; response: IncomingMessage }>(
    'http.client.response.finish',
    ({ request, response }) => {
      const call = calls.get(request)
      if (!call) return
      const { statusCode = 0, headers } = response
      const next = nextAddress(statusCode, headers.location, addressOf(request)!)
      answered(call, statusCode, headers['content-type'] ?? '', next)
      response.once('end', () => quietly(() => ended(call)))
    },
  )
  listen<{ request: ClientRequest; error: unknown }>(
    'http.client.request.error',
    ({ request, error }) => {
      const call = calls.get(request)
      if (call) ended(call, error)
    },
  )
}

function addressOf(request: ClientRequest): URL | undefined {
  const { socketPath } = request as { socketPath?: string }
  if (socketPath || request.method === 'CONNECT') return undefined
  // Through a proxy, the path is the whole address of the service.
  if (/^https?:\/\//.test(request.path)) return new URL(request.path)
  const host = request.host.includes(':') ? `[${request.host}]` : request.host
  const base = new URL(`${request.protocol}//${host}`)
  const header = URL.parse(`${request.protocol}//${String(request.getHeader('host'))}`)
  if (header?.hostname === base.hostname) base.port = header.port
  return new URL(request.path, base)
}

/**
 * The limit on the silence of the socket. Node.js only tells the app that the time is over, so
 * without a listener that ends the request the limit does nothing.
 */
function socketLimit(request: ClientRequest): Wait {
  const socket = request.socket as Socket | null
  const ms = socket?.timeout ?? (request as { timeout?: number }).timeout
  if (!ms) return NO_LIMIT
  // The app only sees the request of follow-redirects, which passes the events on.
  const { _redirectable: outer } = request as { _redirectable?: ClientRequest }
  const listeners = [request, socket, outer].flatMap((part) => part?.listeners('timeout') ?? [])
  const answers = listeners.filter((listener) => !isInternal(listener)).map(endsCall)
  if (answers.includes('yes')) return { limit: ms }
  return answers.length ? { limit: null, maybe: ms } : NO_LIMIT
}

/** The listeners that Node.js and follow-redirects always have. They do not end a request. */
const isInternal = (listener: unknown) =>
  /freeSockets|_httpMessage|_redirectable/.test(String(listener))
