import { findSourceMap } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { Frame } from './evidence.ts'
import { isLibrary, original } from './places.ts'

/** Enough to cross the layers of a library and of the framework around the app. */
const DEPTH = 60
/** Enough to leave our own functions. */
const NEAR = 8
/** Bundled code only shows where a library ends after its source map is read. */
const EXTRA_FRAMES = 5

const own = new URL('.', import.meta.url)
const ownFiles = [own.href, fileURLToPath(own)]
const isOwn = (file: string) => ownFiles.some((folder) => file.startsWith(folder))

/** Reading a source map is slow, and the same places come again and again. */
const known = new Map<string, Frame>()

/** Whether the app itself is running now, and not a library. */
export function isInApp(): boolean {
  const [site] = captureSites(NEAR).filter((site) => {
    const file = site.getFileName()
    return file && !file.startsWith('node:') && !isOwn(file)
  })
  return site !== undefined && !isLibrary(site.getFileName()!)
}

/** Where the app is now, from the innermost call outwards. Never fails and changes nothing. */
export function captureFrames(): Frame[] {
  const frames: Frame[] = []
  let extra = -1
  for (const site of captureSites(DEPTH)) {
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

function captureSites(depth: number): NodeJS.CallSite[] {
  // The app, or a library that reads source maps, may have its own way of preparing a stack.
  const { stackTraceLimit } = Error
  const prepare = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  try {
    Error.stackTraceLimit = depth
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
