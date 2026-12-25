import type { Escape } from './escapes.ts'
import type { Evidence, Frame, Hold, Notes, Wait } from './evidence.ts'
import { locate } from './places.ts'

/**
 * - `forever`: nothing was found that ends the call
 * - `long`: something ends it, later than the person accepts
 * - `unknown`: something may end it, and there is no proof
 * - `ok`: it ends in time
 */
export type Status = 'forever' | 'long' | 'unknown' | 'ok'

export interface Finding extends Wait {
  host: string
  /** The file and line of the app, or null when only a library was seen. */
  place: string | null
  /** The package that the app called, or null when it used Node.js directly. */
  library: string | null
  client: Evidence['client']
  status: Status
  /** Whether the time is for the answer to start, or for the rest of it to come. */
  phase: 'answer' | 'body'
  calls: number
  /** Only for the hosts of `--silence`. */
  holds?: Hold[]
}

export interface Report {
  node: string
  /** The longest acceptable wait, in ms. */
  max: number
  findings: Finding[]
  /** Hosts on this computer, which are not judged. */
  local: { host: string; calls: number }[]
  /** Processes and worker threads of the app whose calls are not here. */
  unwatched: Escape[]
}

/** From the worst to the best. */
const ORDER: readonly Status[] = ['forever', 'long', 'unknown', 'ok']

interface Options {
  max: number
  folder: string
  silenced: readonly string[]
  unwatched: Escape[]
  inSource: (frame: Frame) => Frame
}

export function createReport(notes: readonly Notes[], options: Options): Report {
  const { max, folder, silenced, unwatched, inSource } = options
  const findings = new Map<string, Finding>()
  const local = new Map<string, number>()
  for (const evidence of notes.flatMap(({ evidence }) => evidence)) {
    const { host, client, count, holds } = evidence
    if (isLocal(host) && !holds) {
      local.set(host, (local.get(host) ?? 0) + count)
      continue
    }
    const { place, library } = locate(evidence.frames.map(inSource), folder)
    const finding: Finding = {
      host,
      place,
      library,
      client,
      ...judge(evidence, max),
      calls: count,
      ...(holds && { holds }),
    }
    const key = JSON.stringify([host, place, library ?? client])
    const known = findings.get(key)
    findings.set(key, known ? join(known, finding) : finding)
  }
  return {
    node: notes[0]?.node ?? process.versions.node,
    max,
    findings: [...findings.values()]
      .filter(({ holds }) => !silenced.length || holds)
      .sort(
        (a, b) =>
          rank(a.status) - rank(b.status) ||
          a.host.localeCompare(b.host) ||
          (a.place ?? '').localeCompare(b.place ?? ''),
      ),
    local: [...local].map(([host, calls]) => ({ host, calls })),
    unwatched,
  }
}

export const isLocal = (host: string) =>
  /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])(:\d+)?$/i.test(host)

const rank = (status: Status) => ORDER.indexOf(status)

type Judged = Pick<Finding, 'status' | 'phase' | 'limit' | 'maybe'>

/** What the person should know about a call is the worst of its two phases. */
function judge({ answer, body }: Evidence, max: number): Judged {
  const first: Judged = { status: statusOf(answer, max), phase: 'answer', ...answer }
  if (!body) return first
  const second: Judged = { status: statusOf(body, max), phase: 'body', ...body }
  // A doubt about the rest of the answer is not worth a line of its own.
  if (second.status === 'unknown') return first
  return rank(second.status) < rank(first.status) ? second : first
}

function statusOf({ limit, maybe }: Wait, max: number): Status {
  if (limit !== null && limit <= max) return 'ok'
  if (maybe === undefined) return limit === null ? 'forever' : 'long'
  // If what may end it is too late as well, there is no doubt that the wait can be too long.
  return maybe !== null && maybe > max ? 'long' : 'unknown'
}

function join(a: Finding, b: Finding): Finding {
  const isWorse =
    rank(b.status) - rank(a.status) || (a.limit ?? Infinity) - (b.limit ?? Infinity) || 0
  const holds = [...(a.holds ?? []), ...(b.holds ?? [])]
  return {
    ...(isWorse < 0 ? b : a),
    calls: a.calls + b.calls,
    ...(holds.length && { holds }),
  }
}

/** Without the line, which changes with every edit of the file. */
function identity({ host, place, library, client }: Finding): string {
  return JSON.stringify([host, place?.replace(/:\d+$/, '') ?? null, library ?? client])
}

export const isProblem = ({ status }: Finding) => status === 'forever' || status === 'long'

/** The problems that are not in the accepted report, or that are worse than there. */
export function newProblems(accepted: Report, { findings }: Report): Finding[] {
  const known = new Map<string, number>()
  for (const finding of accepted.findings) {
    const key = identity(finding)
    known.set(key, Math.min(known.get(key) ?? Infinity, rank(finding.status)))
  }
  return findings.filter(
    (finding) =>
      isProblem(finding) && rank(finding.status) < (known.get(identity(finding)) ?? Infinity),
  )
}

/** What was not watched and is not in the accepted report. */
export function newUnwatched(accepted: Report | undefined, { unwatched }: Report): Escape[] {
  const known = new Set(accepted?.unwatched.map(({ name }) => name))
  return unwatched.filter(({ name }) => !known.has(name))
}

export function parseReport(text: string): Report {
  const report = JSON.parse(text) as Partial<Report> | null
  const isValid = (finding: Partial<Finding> | null) =>
    typeof finding?.host === 'string' && ORDER.includes(finding.status!)
  if (!Array.isArray(report?.findings) || !report.findings.every(isValid)) {
    throw new Error('it is not a report of onhold')
  }
  // The first version did not have it.
  return { ...(report as Report), unwatched: report.unwatched ?? [] }
}
