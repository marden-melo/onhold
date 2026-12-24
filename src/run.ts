import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { once } from 'node:events'

const windows = process.platform === 'win32'

/** Sent to every process of a terminal, so the command has already received them. */
const FROM_TERMINAL: readonly NodeJS.Signals[] = ['SIGINT', 'SIGQUIT']
const SIGNALS: readonly NodeJS.Signals[] = [...FROM_TERMINAL, 'SIGTERM', 'SIGHUP', 'SIGUSR2']

export class CommandNotFound extends Error {}

export interface Ending {
  code: number | null
  signal: NodeJS.Signals | null
}

/** Runs the command in place of this one: same terminal, signals and ending. */
export async function run(
  command: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
  { quietStdout = false } = {},
): Promise<Ending> {
  let child: ChildProcess | undefined
  const inTerminal = [process.stdin, process.stdout, process.stderr].some(({ isTTY }) => isTTY)
  const forward = (signal: NodeJS.Signals) => {
    if (inTerminal && FROM_TERMINAL.includes(signal)) return
    child?.kill(signal)
  }
  for (const signal of SIGNALS) process.on(signal, forward)
  try {
    child = await start(command, {
      env,
      stdio: ['inherit', quietStdout ? 2 : 'inherit', 'inherit'],
    })
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    return { code: child.exitCode, signal: child.signalCode }
  } finally {
    for (const signal of SIGNALS) process.off(signal, forward)
  }
}

async function start(
  [program, ...args]: readonly [string, ...string[]],
  options: SpawnOptions,
): Promise<ChildProcess> {
  try {
    return await spawned(spawn(program, args, options))
  } catch (error) {
    // On Windows, commands such as pnpm are scripts that only the shell can run.
    // They are not found, or are refused as invalid when written as pnpm.cmd.
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && !(windows && code === 'EINVAL')) throw error
    if (windows && (await onWindowsPath(program))) {
      // In quotes, npm.cmd would look for npm in the current folder instead of its own.
      const name = /^[\w.-]+$/.test(program) ? program : `"${program}"`
      const line = [name, ...args.map((arg) => `"${arg.replaceAll('"', '""')}"`)].join(' ')
      return spawned(spawn(line, { ...options, shell: true }))
    }
    throw new CommandNotFound(`There is no command "${program}".`, { cause: error })
  }
}

async function spawned(child: ChildProcess): Promise<ChildProcess> {
  await once(child, 'spawn')
  return child
}

async function onWindowsPath(program: string): Promise<boolean> {
  const [code] = (await once(spawn('where', ['/q', program]), 'exit')) as [number | null]
  return code === 0
}
