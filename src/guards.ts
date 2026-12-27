/**
 * Finds what may end a call from outside of it: abort signals and timers. Nothing in Node.js
 * says which timer belongs to which call, so it is learned from what the app does with them.
 */
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { findListener, librariesAlone } from './frames.ts'

// The app may replace these later, for example with fake timers.
const { setTimeout: realSetTimeout, setImmediate: realSetImmediate } = globalThis

interface Timer {
  /** Undefined for `node:timers/promises`, which gives a promise and not the timer. */
  handle: Handle | undefined
  ms: number
  listener: unknown
  args: unknown[]
  /** The packages that started it, when the app had no part in it. */
  libraries: string[]
  /** Whether it ends something. Reading the text of a function takes time, so it is done once. */
  ends?: Ends
}

type Ends = 'yes' | 'maybe' | 'no'

/** The parts of a Node.js timer that tell what became of it. */
interface Handle {
  _destroyed?: boolean
  /** Node.js removes it when the timer is cleared, and leaves it when it fires. */
  _onTimeout?: unknown
}

/** What is known about an abort signal. */
interface SignalFacts {
  /** The time given to `AbortSignal.timeout`. */
  ms?: number
  /** The signals given to `AbortSignal.any`. */
  sources?: AbortSignal[]
}

/** What happened in one iteration of the event loop. */
interface Turn {
  /** Without the ones that were given a signal with a known time. */
  calls: number
  /** The packages that made the calls. */
  libraries: string[]
  /** Who may listen to the signals of these calls, once for each call. */
  listeners: string[]
  timers: Timer[]
  signals: Listened[]
}

/** A signal that something started to listen to. */
interface Listened {
  signal: AbortSignal
  libraries: string[]
  /** Who listens. Null when it is not something that makes calls. */
  listener: string | null
}

/** Timers shorter than this are not there to limit a call. */
const SHORTEST_MS = 10
const REMEMBERED_TIMERS = 200

const signals = new WeakMap<AbortSignal, SignalFacts>()
let turn: Turn | undefined
/** Timers of the turns before this one that may still be running. */
let earlier: Timer[] = []
let ignoring = 0

function currentTurn(): Turn {
  if (!turn) {
    turn = { calls: 0, libraries: [], listeners: [], timers: [], signals: [] }
    realSetImmediate(() => {
      earlier = [...earlier, ...turn!.timers].filter(isRunning).slice(-REMEMBERED_TIMERS)
      turn = undefined
    })
  }
  return turn
}

const isRunning = ({ handle }: Timer) => handle?._destroyed === false
const hasFired = ({ handle }: Timer) =>
  handle?._destroyed === true && typeof handle._onTimeout === 'function'

/** Words in a function that show that it ends something. */
const ENDS = /abort|destroy|reject|cancel|throw/i
const MAY_END = /resolve|time(d|r)?[ _-]?out|callback|\bcb\b|done|error|fail|finish|next/i

const ONLY_TELLS = /\b(console|log(ger)?|warn|info|debug)\b/i

/** The timers that undici has for its connections. Its limits are read in another way. */
const OF_UNDICI = /^on(Tick|ParserTimeout|NoStreamsTimeout|Http2.*Timeout)$/

const TEXT_OR_COMMENT =
  /\/\/[^\n]*|\/\*[^]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g

/**
 * What a function does, without what it only says, as in `console.warn('the user may cancel')`.
 * The code inside a template stays.
 */
const codeOf = (listener: unknown) =>
  String(listener).replace(TEXT_OR_COMMENT, (text) =>
    text.startsWith('`') ? `(${(text.match(/\$\{[^}]*\}/g) ?? []).join()})` : ' ',
  )

/** Whether a function ends a call, as far as its text tells. */
export function endsCall(listener: unknown): Ends {
  const text = codeOf(listener)
  // The name tells what a bound function is, as in `controller.abort.bind(controller)`.
  const name = typeof listener === 'function' ? listener.name : ''
  if (ENDS.test(text) || ENDS.test(name)) return 'yes'
  // Other bound and native functions, such as the `resolve` of a promise, show nothing.
  return MAY_END.test(text) || text.includes('[native code]') ? 'maybe' : 'no'
}

function readTimer({ handle, listener, args }: Timer): Ends {
  if (!handle) return 'maybe'
  // setTimeout(reject, 5000, new Error('too slow'))
  if (args.some((value) => value instanceof Error)) return 'yes'
  if (typeof listener === 'function' && OF_UNDICI.test(listener.name)) return 'no'
  const ends = endsCall(listener)
  // The text often hands the work over: () => fail(new Error('late')), or
  // () => this._timeoutError('Timeout of ', 5000)
  const text = codeOf(listener)
  return ends === 'maybe' && /timeout|new \w*Error/i.test(text) && !ONLY_TELLS.test(text)
    ? 'yes'
    : ends
}

/** What a test runner or the pool of a database does by itself says nothing about a call. */
const mayLimit = ({ libraries }: Timer | Listened, callers: string[]) =>
  !libraries.length || libraries.some((name) => callers.includes(name))

/** Whether it ends things through an abort signal. */
const aborts = ({ listener }: Timer) =>
  /abort/i.test(typeof listener === 'function' ? listener.name + codeOf(listener) : '')

const timerEnds = (timer: Timer): Ends => (timer.ends ??= readTimer(timer))

function limitOf(signal: AbortSignal): { ms: number | null; certain: boolean } {
  const facts = signals.get(signal)
  if (facts?.ms !== undefined) return { ms: facts.ms, certain: true }
  if (!facts?.sources) return { ms: null, certain: false }
  const known = facts.sources.map(limitOf)
  const times = known.map(({ ms }) => ms).filter((ms) => ms !== null)
  return {
    ms: times.length ? Math.min(...times) : null,
    certain: known.length > 0 && known.every(({ certain }) => certain),
  }
}

/**
 * The signal given to the request of `node:http` that was just created. Node.js listens to it while
 * it creates the request, so it has to be asked for each one, and it belongs to no other call.
 */
export function takeSignalOfRequest(): AbortSignal | undefined {
  const index = turn?.signals.findLastIndex(({ listener }) => listener === 'http') ?? -1
  return index < 0 ? undefined : turn!.signals.splice(index, 1)[0]!.signal
}

/** A timer, and whether its text says that it ends something. */
interface Running {
  timer: Timer
  ends: Ends
  sameTurn: boolean
}

interface Verdict {
  /** Times in ms that are proven to end the call. */
  limits: number[]
  /** Times that may end it. Null is something without a known time. */
  clues: (number | null)[]
}

/** Follows what may end one call, from its start to its end. */
export class Guards {
  readonly #libraries: string[]
  readonly #turn: Turn
  readonly #own: AbortSignal | null | undefined
  /** Who listens to the signal of this call, when the signal itself can't be seen. */
  readonly #listeners: string[]
  /** What was running when the answer came, or undefined if it did not come yet. */
  #running: Running[] | undefined
  /** The ones still running at the end of the answer, or undefined if it came all at once. */
  #atEnd: Set<Timer> | undefined
  #appHasSeenAnswer = false
  #isOver = false
  #hasFailed = false
  /** The timers that were cleared because the answer started or ended, and not at another time. */
  readonly #cleared = new Set<Timer>()
  /** Looks for more of them, while there is time. */
  #lookForCleared: (() => void) | undefined

  /**
   * `libraries` are the packages that made the call for the app. `signal` is the one given to
   * the call. Undefined means that it can't be seen from here, and then `Request` is among the
   * `listeners` if the call was made with one.
   */
  constructor(
    libraries: string[],
    signal?: AbortSignal | null,
    listeners: string[] = libraries,
    previous?: Guards,
  ) {
    this.#libraries = libraries
    this.#turn = previous ? previous.#turn : currentTurn()
    this.#own = signal
    this.#listeners = listeners
    this.#turn.libraries.push(...libraries)
    if (previous || (signal && limitOf(signal).certain)) return
    this.#turn.calls++
    if (signal === undefined) this.#turn.listeners.push(...listeners)
  }

  /** For the call that follows a redirect, which has the limits of the first one. */
  next(): Guards {
    return new Guards(this.#libraries, this.#own, this.#listeners, this)
  }

  /** The service started to answer, or the call failed before that. */
  answered(hasFailed: boolean): void {
    this.#hasFailed = hasFailed
    this.#running = this.#lookAround(hasFailed)
    this.#seeWhatIsCleared(this.#running)
    soon(() => (this.#appHasSeenAnswer = true))
  }

  /** The answer is complete or was cut, and the app was not told yet. */
  ended(hasFailed: boolean): void {
    this.#isOver = true
    this.#hasFailed ||= hasFailed
    const running = this.#lookAround(hasFailed)
    this.#seeWhatIsCleared(running)
    if (this.#appHasSeenAnswer) this.#atEnd = new Set(running.map(({ timer }) => timer))
  }

  #seeWhatIsCleared(found: Running[]): void {
    this.#lookForCleared?.()
    const timers = found.map(({ timer }) => timer).filter(isRunning)
    const look = () => {
      for (const timer of timers) if (!isRunning(timer)) this.#cleared.add(timer)
    }
    this.#lookForCleared = look
    // Later in the event loop, it is more likely that something else has cleared them.
    soon(() => {
      if (this.#lookForCleared !== look) return
      look()
      this.#lookForCleared = undefined
    })
  }

  /**
   * Whether a timer has to do with this call, and not with something else that the app was doing at
   * the same time. With an abort signal, what the app does with the answer can take longer.
   */
  #isOfThisCall(timer: Timer): boolean {
    if (this.#cleared.has(timer)) return true
    if (hasFired(timer)) return this.#hasFailed
    return this.#signals().length > 0 && aborts(timer)
  }

  /**
   * What ends this phase of the call. A timer is there to limit the call if it started with it,
   * says that it ends something and was cleared as soon as the call was over.
   */
  verdict(phase: 'answer' | 'body'): Verdict {
    const limits: number[] = []
    const clues: (number | null)[] = []
    this.#lookForCleared?.()
    const running = this.#running ?? this.#lookAround(false)
    const isOver = phase === 'answer' ? this.#running !== undefined : this.#isOver
    const guards = running.filter(
      ({ timer, ends, sameTurn }) =>
        isOver &&
        ends === 'yes' &&
        sameTurn &&
        timer.handle &&
        !isRunning(timer) &&
        this.#isOfThisCall(timer),
    )
    const isOurs = this.#allHaveOne()
    for (const found of running) {
      const { timer } = found
      const isGuard = guards.includes(found)
      // It was cleared when the answer started, so it does not limit the rest.
      if (phase === 'body' && this.#atEnd && timer.handle && !this.#atEnd.has(timer)) continue
      const isProven = phase === 'answer' || this.#atEnd !== undefined
      if (isGuard && isOurs && isProven) limits.push(timer.ms)
      else clues.push(timer.ms)
    }
    // To run a timer is the usual reason to have a signal, so nothing else is expected from it.
    const hasTimer = guards.length > 0 && isOurs
    this.#addSignals(limits, clues, hasTimer)
    return { limits, clues }
  }

  /**
   * Whether there are timers and signals enough for each call that started in the same instant.
   * If not, one of the calls has no limit, and it may be this one.
   */
  #allHaveOne(): boolean {
    const { calls, libraries, listeners, timers, signals: seen } = this.#turn
    const enders = timers.filter(
      (timer) => mayLimit(timer, libraries) && timerEnds(timer) === 'yes',
    )
    const known = seen.filter(
      ({ listener, signal }) =>
        listener !== null && listeners.includes(listener) && limitOf(signal).ms !== null,
    )
    return enders.length + known.length >= calls
  }

  /** Timers that are running now. If the call failed, one that fired may be the reason. */
  #lookAround(hasFailed: boolean): Running[] {
    const found: Running[] = []
    const look = (timers: Timer[], sameTurn: boolean) => {
      for (const timer of timers) {
        if (timer.handle && !isRunning(timer) && !(hasFailed && hasFired(timer))) continue
        if (!mayLimit(timer, this.#libraries)) continue
        const ends = timerEnds(timer)
        // The timer of another turn is only worth a doubt when its text says that it ends something.
        if (ends === 'yes' || (ends === 'maybe' && sameTurn)) found.push({ timer, ends, sameTurn })
      }
    }
    look(this.#turn.timers, true)
    // Some libraries start the timer of the answer only after they have sent the request.
    const others = turn && turn !== this.#turn ? [...earlier, ...turn.timers] : earlier
    look(others, false)
    return found
  }

  /** The signal given to the call or, when that can't be seen, the ones that may be it. */
  #signals(): AbortSignal[] {
    if (this.#own !== undefined) return this.#own ? [this.#own] : []
    return this.#turn.signals
      .filter((found) => mayLimit(found, this.#libraries))
      .map(({ signal }) => signal)
  }

  /**
   * Whether this signal was given to the call. Many things listen to signals, so when it can't be
   * seen it has to be who made the call, with a signal for each of the calls that it made.
   */
  #isGiven(signal: AbortSignal): boolean {
    if (this.#own) return true
    const { listeners, signals: seen } = this.#turn
    return this.#listeners.some((name) => {
      const known = seen.filter(
        (found) => found.listener === name && limitOf(found.signal).ms !== null,
      )
      return (
        known.some((found) => found.signal === signal) &&
        known.length >= listeners.filter((listener) => listener === name).length
      )
    })
  }

  #addSignals(limits: number[], clues: (number | null)[], hasTimer: boolean): void {
    const candidates = this.#signals()
    if (!candidates.length) return
    const known = candidates.map(limitOf)
    const timesOf = (list: AbortSignal[]) =>
      list.map((signal) => limitOf(signal).ms).filter((ms) => ms !== null)
    const given = timesOf(candidates.filter((signal) => this.#isGiven(signal)))
    const others = timesOf(candidates.filter((signal) => !this.#isGiven(signal)))
    if (given.length) limits.push(Math.max(...given))
    if (others.length) clues.push(Math.max(...others))
    if (!hasTimer && known.some(({ certain }) => !certain)) clues.push(null)
  }
}

/** What `fetch` does inside with timers and signals says nothing. Calls can be nested. */
export function takeNotes(isOn: boolean): void {
  ignoring += isOn ? -1 : 1
}

/** Runs `work` later without keeping the app alive. */
export function later(ms: number, work: () => void): void {
  realSetTimeout(work, ms).unref()
}

export const soon = (work: () => void): void => void realSetImmediate(work)

/** Replaces a function by one that also lets us see its result. Name, length and text stay. */
function observe<Args extends unknown[], Result>(
  holder: object,
  name: string,
  see: (result: Result, args: Args) => void,
): void {
  const property = Object.getOwnPropertyDescriptor(holder, name)
  if (typeof property?.value !== 'function') return
  const value = new Proxy(property.value as (...args: Args) => Result, {
    apply(target, self, args) {
      // Node.js may use one of these functions to make another.
      takeNotes(false)
      let result: Result
      try {
        result = Reflect.apply(target, self, args) as Result
      } finally {
        takeNotes(true)
      }
      try {
        see(result, args as Args)
      } catch {
        // The app goes on as usual.
      }
      return result
    },
  })
  Object.defineProperty(holder, name, { ...property, value })
}

export function watchGuards(): void {
  const seeTimer = (handle: Handle, [listener, delay, ...args]: unknown[]) => {
    const ms = Number(delay)
    if (ignoring || !(ms >= SHORTEST_MS)) return
    currentTurn().timers.push({ handle, ms, listener, args, libraries: librariesAlone() })
  }
  observe(globalThis, 'setTimeout', seeTimer)
  const load = createRequire(import.meta.url)
  const timers = load('node:timers') as typeof globalThis
  if (timers.setTimeout === realSetTimeout) timers.setTimeout = globalThis.setTimeout
  observe(load('node:timers/promises') as object, 'setTimeout', (_, [delay]: unknown[]) => {
    const ms = Number(delay)
    if (ms < SHORTEST_MS) return
    currentTurn().timers.push({
      handle: undefined,
      ms,
      listener: undefined,
      args: [],
      libraries: [],
    })
  })
  syncBuiltinESMExports()

  observe(AbortSignal, 'timeout', (signal: AbortSignal, [ms]: unknown[]) => {
    signals.set(signal, { ms: Number(ms) })
  })
  observe(AbortSignal, 'any', (signal: AbortSignal, [sources]: unknown[]) => {
    signals.set(signal, { sources: [...(sources as Iterable<AbortSignal>)] })
  })
  // Libraries listen to the signal they were given when they start the call.
  const { addEventListener } = EventTarget.prototype
  Object.defineProperty(AbortSignal.prototype, 'addEventListener', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: new Proxy(addEventListener, {
      apply(target, self, args) {
        if (!ignoring && args[0] === 'abort' && self instanceof AbortSignal) {
          currentTurn().signals.push({
            signal: self,
            libraries: librariesAlone(),
            listener: findListener(),
          })
        }
        return Reflect.apply(target, self, args) as unknown
      },
    }),
  })
}
