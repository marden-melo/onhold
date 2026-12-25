#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { parseArgs } from 'node:util'
import type { Escape } from './escapes.ts'
import { DIR_VARIABLE, SILENCE_VARIABLE } from './evidence.ts'
import {
  formatHolds,
  formatNew,
  formatReport,
  formatUnwatched,
  parseTime,
  waited,
  worstHost,
} from './format.ts'
import { findScriptThatReplacesOptions, withPreload } from './node-options.ts'
import { Notebook } from './notes.ts'
import {
  createReport,
  isLocal,
  isProblem,
  newProblems,
  newUnwatched,
  parseReport,
  type Report,
} from './report.ts'
import { CommandNotFound, run, type Ending } from './run.ts'
import { startSilence } from './silent-server.ts'
import { sourceReader } from './source-maps.ts'
import { version } from './version.ts'

const DEFAULT_MAX = '60s'

const HELP = `
  Runs a Node.js app and shows which outside service could freeze it by not answering.

  Usage
    onhold [options] -- <command>

  Options
    --silence <host>    make this host accept each request and never answer, to see what the
                        app does. Can be repeated
    --max <time>        the longest acceptable wait, such as 10s or 2m. The default is ${DEFAULT_MAX}
    --save <file>       save the report, to use it as the accepted one
    --baseline <file>   fail only for problems that are not in this report
    --json              print the report as JSON. What the command prints goes to stderr
    -h, --help
    -v, --version

  Exit code: the one of your command. If it is 0, then 1 when a call can wait for too long
  and 2 when onhold could not do what you asked or could not watch a process.
`

const OPTIONS = {
  silence: { type: 'string', multiple: true },
  max: { type: 'string' },
  save: { type: 'string' },
  baseline: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const

class UsageError extends Error {}

const say = (message: string) => process.stderr.write(`onhold: ${message}\n`)

async function main(args: string[]): Promise<number> {
  const [own, [program, ...rest]] = split(args)
  const options = readOptions(own)
  if (options.help) return (console.log(HELP), 0)
  if (options.version) return (console.log(version), 0)
  if (!program) throw new UsageError('Say what to run, as in: onhold -- npm run dev')

  const max = parseTime(options.max ?? DEFAULT_MAX)
  if (!max) throw new UsageError(`"${options.max}" is not a time. Write it as 10s or 2m.`)
  const hosts = (options.silence ?? []).map(readHost)
  if (hosts.length && (options.save !== undefined || options.baseline !== undefined)) {
    throw new UsageError('--silence shows what happens now. It does not go with a saved report.')
  }
  // Read before running, so that a wrong path does not waste a run.
  const accepted = options.baseline === undefined ? undefined : readReport(options.baseline)

  const command: [string, ...string[]] = [program, ...rest]
  const script = findScriptThatReplacesOptions(command, process.cwd())
  if (script !== undefined) {
    say(
      `the "${script}" script in package.json replaces NODE_OPTIONS, so what it runs is not ` +
        'watched. Start the value with $NODE_OPTIONS to fix it.',
    )
  }

  const { ending, report, called, endedAt, failure, unwatched } = await watch(
    command,
    hosts,
    max,
    options.json ?? false,
  )
  const code = codeOf(ending)
  if (failure) say(`a process of the app could not be watched: ${failure}`)
  if (!report) {
    say('the command did not start any Node.js process that could be watched.')
    if (unwatched.length) console.error(`\n${formatUnwatched(unwatched)}`)
    return code || 2
  }

  // To save the report is to accept what is in it.
  const others = newUnwatched(options.save === undefined ? accepted : report, report)
  /** What is missing in the report can't pass for a good result. */
  const incomplete = failure || others.length ? 2 : 0

  const color = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR
  if (options.json) console.log(JSON.stringify(report, null, 2))

  if (hosts.length) {
    if (!report.findings.length) {
      const hint = called.length ? ` It called ${called.join(', ')}.` : ''
      say(`the app did not call ${hosts.join(' or ')}, so nothing was put on hold.${hint}`)
      if (unwatched.length) console.error(`\n${formatUnwatched(unwatched, { color })}`)
      return code || 2
    }
    if (!options.json) {
      console.error(`\n${formatHolds(report, { color, endedAt })}`)
      if (unwatched.length) console.error(`\n${formatUnwatched(unwatched, { color })}`)
    }
    const isSlow = report.findings.some(({ status, holds = [] }) =>
      holds.some(
        (hold) =>
          waited(hold, endedAt) > max ||
          (hold.to === null && (status === 'forever' || status === 'long')),
      ),
    )
    return code || (isSlow ? 1 : incomplete)
  }

  if (!options.json) {
    console.error(`\n${formatReport(report, { color })}`)
    const host = worstHost(report)
    if (host) {
      console.error(`\nTo see what the app does when a service stops answering:`)
      console.error(`  npx onhold-cli --silence ${host} -- ${repeatable(command)}`)
    }
  }
  if (options.save !== undefined) save(options.save, report)
  if (!accepted) {
    const isBad = options.save === undefined && report.findings.some(isProblem)
    return code || (isBad ? 1 : incomplete)
  }
  const problems = newProblems(accepted, report)
  if (problems.length || !others.length) console.error(`\n${formatNew(problems)}`)
  if (others.length) {
    console.error(`\nNot in the accepted report: ${others.map(({ name }) => name).join(', ')}`)
  }
  return code || (problems.length ? 1 : incomplete)
}

interface Watched {
  ending: Ending
  endedAt: number
  /** Undefined when no process could be watched. */
  report: Report | undefined
  /** Every host that the app called. */
  called: string[]
  failure: string | undefined
  unwatched: Escape[]
}

async function watch(
  command: readonly [string, ...string[]],
  hosts: string[],
  max: number,
  quietStdout: boolean,
): Promise<Watched> {
  const notebook = new Notebook()
  const silent = hosts.length ? await startSilence(hosts) : undefined
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: withPreload(process.env.NODE_OPTIONS),
    [DIR_VARIABLE]: notebook.folder,
    [SILENCE_VARIABLE]: silent && JSON.stringify(silent.silence),
  }
  try {
    const ending = await run(command, env, { quietStdout })
    const endedAt = Date.now()
    const notes = await notebook.readLast()
    const folder = process.cwd()
    const unwatched = notebook.escapes()
    const options = { max, folder, silenced: hosts, unwatched, inSource: sourceReader() }
    const report = notes.length ? createReport(notes, options) : undefined
    const called = [...new Set(notes.flatMap(({ evidence }) => evidence.map(({ host }) => host)))]
    return { ending, endedAt, report, called, failure: notebook.failure(), unwatched }
  } finally {
    silent?.stop()
    notebook.remove()
  }
}

/** Long commands are not repeated, because they can carry code or a password. */
const repeatable = (command: string[]) =>
  command.length <= 6 && command.every((word) => /^[\w./:@-]+$/.test(word))
    ? command.join(' ')
    : '<your command>'

const codeOf = ({ code, signal }: Ending) => code ?? 128 + (signal ? constants.signals[signal] : 0)

/** Everything after `--`, or after the first word that is not an option, is the command. */
function split(args: string[]): [own: string[], command: string[]] {
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') return [args.slice(0, index), args.slice(index + 1)]
    if (!word.startsWith('-')) break
    const option = OPTIONS[word.slice(2) as keyof typeof OPTIONS]
    index += option?.type === 'string' ? 2 : 1
  }
  return [args.slice(0, index), args.slice(index)]
}

function readOptions(args: string[]) {
  try {
    return parseArgs({ args, options: OPTIONS }).values
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
}

/** Accepts a host, with or without a port, and also a whole address that was pasted. */
function readHost(text: string): string {
  const address = URL.parse(text.includes('://') ? text : `http://${text}`)
  if (!address?.hostname) throw new UsageError(`"${text}" is not a host, such as api.example.com`)
  const name = address.hostname.replace(/^\[|\]$/g, '')
  if (address.port) return `${name}:${address.port}`
  // Without it, the database of this computer would stop answering too.
  if (isLocal(address.hostname)) throw new UsageError(`Say which port, as in ${name}:4000.`)
  return name
}

function readReport(file: string): Report {
  try {
    return parseReport(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new UsageError(`Could not read the report ${file}: ${(error as Error).message}`)
  }
}

function save(file: string, report: Report): void {
  try {
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
  } catch (error) {
    throw new UsageError(`Could not save the report: ${(error as Error).message}`)
  }
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  // The system refused something, such as the temporary folder.
  const isOfSystem = error instanceof Error && 'syscall' in error
  if (!(error instanceof UsageError || error instanceof CommandNotFound || isOfSystem)) throw error
  say(error.message)
  if (error instanceof UsageError) console.error('See the options with: onhold --help')
  process.exitCode = error instanceof CommandNotFound ? 127 : 2
}
