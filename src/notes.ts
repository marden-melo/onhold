import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { readEscapes, type Escape } from './escapes.ts'
import type { Notes } from './evidence.ts'

/** A command such as `npm run dev` can end a little before the app that it started. */
const LAST_WORDS_MS = 2000

/** The temporary folder where the processes of the app write what they see. */
export class Notebook {
  readonly folder = mkdtempSync(join(tmpdir(), 'onhold-'))

  read(): Notes[] {
    return readdirSync(this.folder)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(this.folder, name), 'utf8')) as Notes)
  }

  /** The processes and threads that started without the preload. */
  escapes(): Escape[] {
    return readEscapes(this.folder)
  }

  /** Why a process could not be watched, if that happened. */
  failure(): string | undefined {
    try {
      return readFileSync(join(this.folder, 'failed.txt'), 'utf8')
    } catch {
      return undefined
    }
  }

  /** Waits for the processes of the app to end, unless one of them stays, as a daemon does. */
  async readLast(): Promise<Notes[]> {
    const until = Date.now() + LAST_WORDS_MS
    while (Date.now() < until && this.read().some(({ pid }) => isRunning(pid))) await sleep(20)
    return this.read()
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true, maxRetries: 3 })
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
