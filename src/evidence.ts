/** What was learned about how long one phase of a call can wait. */
export interface Wait {
  /** The longest wait in ms that was proven, or null when nothing was found to end it. */
  limit: number | null
  /**
   * Something else may end it sooner, and there is no proof: an abort signal or a timer. It is
   * the time of that timer in ms, or null when not even that is known.
   */
  maybe?: number | null
}

export interface Frame {
  file: string
  line: number
  column: number
}

/** A call that `--silence` left without an answer. Times are in ms since 1970. */
export interface Hold {
  from: number
  /** Null while it was still waiting. */
  to: number | null
  /** The code or the name of the error that ended it. */
  error?: string
}

/** Calls made from the same place to the same host with the same limits. */
export interface Evidence {
  /** With the port, unless it is the usual one. */
  host: string
  client: 'fetch' | 'undici' | 'http'
  /** From the call outwards, up to the code of the app. */
  frames: Frame[]
  count: number
  /** From the request until the service starts to answer. */
  answer: Wait
  /** Between one piece of the answer and the next. Null when it was not learned. */
  body: Wait | null
  holds?: Hold[]
}

/** What one process or worker thread writes. */
export interface Notes {
  pid: number
  node: string
  evidence: Evidence[]
}

/** The hosts to silence, and where the servers that never answer are. */
export interface Silence {
  hosts: string[]
  httpPort: number
  tlsPort: number
  /** The certificate of the TLS server. */
  ca: string
}

export const DIR_VARIABLE = 'ONHOLD_DIR'
export const SILENCE_VARIABLE = 'ONHOLD_SILENCE'

/** Whether `host` is one of the hosts written by the person, with or without a port. */
export function isListed(hosts: readonly string[], host: string, port: number): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '')
  return hosts.some((listed) => listed === name || listed === `${name}:${port}`)
}
