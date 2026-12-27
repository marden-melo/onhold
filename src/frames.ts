import { findSourceMap } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { Frame } from './evidence.ts'
import { isLibrary, original, packageOf } from './places.ts'

/** Enough to cross the layers of a library and of the framework around the app. */
const DEPTH = 60
/** Bundled code only shows where a library ends after its source map is read. */
const EXTRA_FRAMES = 20

const own = new URL('.', import.meta.url)
const ownFiles = [own.href, fileURLToPath(own)]
const isOwn = (file: string) => ownFiles.some((folder) => file.startsWith(folder))

/** Reading a source map is slow, and the same places come again and again. */
const known = new Map<string, Frame>()

/**
 * The packages that are running now, when the app is not among what called them. It is so for
 * the timers of a test runner, and for what a library does later by itself.
 */
export function librariesAlone(): string[] {
  const files = captureSites()
    .map((site) => site.getFileName())
    .filter((file) => file && !file.startsWith('node:') && !isOwn(file)) as string[]
  if (!files.length) return ['node']
  return files.every(isLibrary) ? packagesOf(files) : []
}

/** Where Node.js keeps the requests of `node:http`. Newer versions, such as 26.15, use the second. */
const HTTP_CLIENT = new Set(['node:_http_client', 'node:internal/http/client'])

/**
 * Who has just started to listen to a signal: `http` for a request of Node.js, `Request` for the
 * object of that name, a package, or null for the app and for the rest of Node.js.
 */
export function findListener(): string | null {
  for (const site of captureSites()) {
    const file = site.getFileName() ?? site.getScriptNameOrSourceURL()
    if (!file || isOwn(file)) continue
    if (HTTP_CLIENT.has(file)) return 'http'
    if (file.startsWith('node:internal/deps/undici/')) return 'Request'
    if (file.startsWith('node:')) continue
    const line = site.getLineNumber() ?? 1
    return packageOf(inSource({ file, line, column: site.getColumnNumber() ?? 1 }).file)
  }
  return null
}

/** The packages between a call and the app. */
export function librariesOf(frames: readonly Frame[]): string[] {
  const index = frames.findIndex(({ file }) => !isLibrary(file))
  return packagesOf(frames.slice(0, index < 0 ? undefined : index).map(({ file }) => file))
}

const packagesOf = (files: string[]) => [
  ...new Set(files.map(packageOf).filter((name) => name !== null)),
]

/** Where the app is now, from the innermost call outwards. Never fails and changes nothing. */
export function captureFrames(): Frame[] {
  const frames: Frame[] = []
  let extra = -1
  for (const site of captureSites()) {
    const file = site.getFileName() ?? site.getScriptNameOrSourceURL()
    const line = site.getLineNumber()
    if (!file || !line || file.startsWith('node:')) continue
    if (isOwn(file)) continue
    const frame = inSource({ file, line, column: site.getColumnNumber() ?? 1 })
    frames.push(frame)
    if (extra >= 0 || !isLibrary(frame.file)) extra++
    if (extra >= EXTRA_FRAMES) break
  }
  return frames
}

/** Tools such as tsx compile in memory, and only this process knows their source maps. */
function inSource(frame: Frame): Frame {
  const key = `${frame.file}:${frame.line}:${frame.column}`
  const seen = known.get(key)
  if (seen) return seen
  const result = original(frame, findSourceMap(frame.file)) ?? frame
  known.set(key, result)
  return result
}

function captureSites(): NodeJS.CallSite[] {
  // The app, or a library that reads source maps, may have its own way of preparing a stack.
  const { stackTraceLimit } = Error
  const prepare = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  try {
    Error.stackTraceLimit = DEPTH
    Error.prepareStackTrace = (_, sites) => sites
    const { stack } = new Error() as { stack?: unknown }
    return Array.isArray(stack) ? (stack as NodeJS.CallSite[]) : []
  } catch {
    return []
  } finally {
    try {
      Error.stackTraceLimit = stackTraceLimit
      if (prepare) Object.defineProperty(Error, 'prepareStackTrace', prepare)
      else Reflect.deleteProperty(Error, 'prepareStackTrace')
    } catch {
      // Some apps freeze the globals, and then nothing was changed.
    }
  }
}
