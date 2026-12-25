import type { Escape } from './escapes.ts'
import type { Hold } from './evidence.ts'
import { isProblem, type Finding, type Report, type Status } from './report.ts'

interface FormatOptions {
  color?: boolean
  /** When the command ended, for the calls that were still waiting. */
  endedAt?: number
}

/** Shown the way people say it: 800 ms, 80 s, 5 min. */
function formatTime(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = Math.round(ms / 100) / 10
  if (seconds < 120) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`
}

/** Reads what the person wrote, such as 30s, 500ms or 2m. */
export function parseTime(text: string): number | undefined {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)(ms|s|m|min)$/.exec(text) ?? []
  if (!amount) return undefined
  return Number(amount) * (unit === 'ms' ? 1 : unit === 's' ? 1000 : 60_000)
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

export function formatReport(report: Report, { color = false }: FormatOptions = {}): string {
  const paint = painter(color)
  const { node, max, findings, local } = report
  const hosts = new Set(findings.map(({ host }) => host)).size
  const calls = findings.reduce((sum, finding) => sum + finding.calls, 0)
  const lines = [
    `${paint.bold('onhold')}  Node.js ${node}, ${plural(calls, 'call')} to ${plural(hosts, 'service')}`,
  ]
  if (!calls) {
    lines.push('', 'onhold only sees the calls that happen, so use the app while it runs.')
  }
  const titles: Record<Status, string> = {
    forever: paint.red('Can wait forever'),
    long: paint.yellow(`Can wait longer than ${formatTime(max)}`),
    unknown: paint.yellow('Unknown'),
    ok: paint.green(`Ends within ${formatTime(max)}`),
  }
  for (const [status, title] of Object.entries(titles) as [Status, string][]) {
    const group = findings.filter((finding) => finding.status === status)
    if (!group.length) continue
    lines.push('', title, ...table(group.map((finding) => [...columns(finding), detail(finding)])))
  }
  if (local.length) {
    const list = local.map(({ host, calls }) => `${host} (${plural(calls, 'call')})`).join(', ')
    lines.push('', paint.dim(`Not checked, on this computer: ${list}`))
  }
  if (report.unwatched.length) lines.push('', formatUnwatched(report.unwatched, { color }))
  return lines.join('\n')
}

export const formatUnwatched = (unwatched: Escape[], { color = false }: FormatOptions = {}) =>
  [
    painter(color).yellow('Not watched, so their calls are not here'),
    ...table(unwatched.map(({ name, reason }) => [name, reason])),
  ].join('\n')

const columns = ({ host, place, library, client }: Finding) => [
  host,
  place ?? 'line not seen',
  library ?? client,
]

function detail({ status, phase, limit, maybe, client }: Finding): string {
  const time = limit === null ? '' : formatTime(limit)
  if (status === 'unknown') {
    const cause =
      maybe == null
        ? client === 'http' || limit !== null
          ? 'an abort signal may end it'
          : 'it ended before its limits could be seen'
        : `a limit of ${formatTime(maybe)} may end it`
    return limit === null ? cause : `${time}, but ${cause}`
  }
  if (limit === null && maybe) return `${formatTime(maybe)} or more`
  if (phase === 'answer') return time
  return limit === null ? 'if the answer stops halfway' : `${time} if the answer stops halfway`
}

export function formatHolds(report: Report, options: FormatOptions = {}): string {
  const { color = false, endedAt = Date.now() } = options
  const paint = painter(color)
  const lines = [`${paint.bold('onhold')}  Node.js ${report.node}`]
  for (const host of new Set(report.findings.map(({ host }) => host))) {
    const group = report.findings.filter((finding) => finding.host === host)
    lines.push('', `${paint.bold(host)} never answered`)
    lines.push(
      ...table(
        group.map((finding) => [
          ...columns(finding).slice(1),
          outcome(finding, finding.holds ?? [], endedAt),
        ]),
      ),
    )
  }
  return lines.join('\n')
}

/** How long a silenced call waited, in ms. */
export const waited = ({ from, to }: Hold, endedAt: number) => (to ?? endedAt) - from

function outcome({ status, limit }: Finding, holds: Hold[], endedAt: number): string {
  const longest = holds.reduce((a, b) => (waited(b, endedAt) > waited(a, endedAt) ? b : a))
  const time = formatTime(waited(longest, endedAt))
  const parts = [
    longest.to === null
      ? `still waiting after ${time}, when the app ended`
      : `stopped waiting after ${time}${longest.error ? ` (${longest.error})` : ''}`,
  ]
  if (longest.to === null) {
    if (status === 'forever') parts.push('nothing was found to end it')
    else if (limit !== null) parts.push(`its limit is ${formatTime(limit)}`)
  }
  if (holds.length > 1) parts.push(callsInAll(holds, endedAt))
  return parts.join('; ')
}

/** Libraries that try again multiply the time that the person waits. */
function callsInAll(holds: Hold[], endedAt: number): string {
  const first = Math.min(...holds.map(({ from }) => from))
  const last = Math.max(...holds.map(({ to }) => to ?? endedAt))
  return `${holds.length} calls, ${formatTime(last - first)} from the first to the last`
}

export function formatNew(problems: Finding[]): string {
  if (!problems.length) return 'Nothing new since the accepted report.'
  return [
    `${plural(problems.length, 'problem')} not in the accepted report:`,
    ...table(problems.map((finding) => [...columns(finding), detail(finding)])),
  ].join('\n')
}

/** The host to try first with `--silence`. */
export const worstHost = ({ findings }: Report) =>
  findings.find((finding) => isProblem(finding) || finding.status === 'unknown')?.host

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) =>
    `  ${row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ')}`.trimEnd(),
  )
}

function painter(color: boolean) {
  const paint = (code: number) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text)
  return { bold: paint(1), dim: paint(2), red: paint(31), green: paint(32), yellow: paint(33) }
}
