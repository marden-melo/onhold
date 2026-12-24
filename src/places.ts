import type { SourceMap } from 'node:module'
import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Frame } from './evidence.ts'

export const isLibrary = (file: string) => /[\\/]node_modules[\\/]/.test(file)

export interface Place {
  /** The file and line of the app, or null when only a library was seen. */
  place: string | null
  file: string | null
  /** The package that the app called, or null when it made the call itself. */
  library: string | null
}

/** Finds the first line of the app, and the library that it used. */
export function locate(frames: readonly Frame[], folder: string): Place {
  const index = frames.findIndex(({ file }) => !isLibrary(file))
  const outermost = frames.at(index < 0 ? -1 : index - 1)
  const library = index === 0 || !outermost ? null : packageOf(outermost.file)
  const own = frames[index]
  if (!own) return { place: null, file: null, library }
  const file = shorten(own.file, folder)
  return { place: `${file}:${own.line}`, file, library }
}

/** The name of the package that a file of `node_modules` belongs to. */
export function packageOf(file: string): string | null {
  const [, name] = /.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(file) ?? []
  return name?.replaceAll('\\', '/') ?? null
}

/** The path from the folder of the project, with `/` in every system. */
function shorten(file: string, folder: string): string {
  // Bundlers write names such as webpack-internal:///(rsc)/./app/page.tsx
  const clean = file.replace(/^[a-z-]+:\/\/(?!\/?[A-Z]:)[^/]*\/(\([^)]*\)\/)?(\.\/)?/, (start) =>
    start.startsWith('file:') ? start : '',
  )
  const path = toPath(clean)
  const fromHere = isAbsolute(path) ? relative(folder, path) : path
  const isOutside = fromHere.startsWith('..') || isAbsolute(fromHere)
  return (isOutside ? path : fromHere).replaceAll('\\', '/').replace(/\?.*$/, '')
}

function toPath(file: string): string {
  if (!file.startsWith('file:')) return file
  try {
    return fileURLToPath(file)
  } catch {
    return file
  }
}

/** The same place in the file that the person wrote, or undefined without a source map. */
export function original(frame: Frame, map: SourceMap | undefined): Frame | undefined {
  const entry = map?.findEntry(frame.line - 1, frame.column - 1)
  if (!entry || !('originalSource' in entry) || !entry.originalSource) return undefined
  const { originalSource, originalLine, originalColumn } = entry
  const isAddress = /^[a-z-]+:\/\//.test(originalSource) || isAbsolute(originalSource)
  const file = isAddress ? originalSource : resolve(toPath(frame.file), '..', originalSource)
  return { file, line: originalLine + 1, column: originalColumn + 1 }
}
