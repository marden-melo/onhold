import { readFileSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Frame } from './evidence.ts'
import { original } from './places.ts'

/** Reads the source maps of the files that a bundler wrote. Each file is read once. */
export function sourceReader(): (frame: Frame) => Frame {
  const maps = new Map<string, SourceMap | undefined>()
  return (frame) => {
    if (!maps.has(frame.file)) maps.set(frame.file, readMap(frame.file))
    return original(frame, maps.get(frame.file)) ?? frame
  }
}

function readMap(file: string): SourceMap | undefined {
  try {
    const path = file.startsWith('file:') ? fileURLToPath(file) : file
    const text = readFileSync(path, 'utf8')
    const start = text.lastIndexOf('//# sourceMappingURL=')
    if (start < 0) return undefined
    const [address = ''] = text.slice(start + '//# sourceMappingURL='.length).split(/\s/)
    const inline = /^data:application\/json[^,]*?(;base64)?,/.exec(address)
    const json = inline
      ? Buffer.from(
          decodeURIComponent(address.slice(inline[0].length)),
          inline[1] ? 'base64' : 'utf8',
        ).toString()
      : readFileSync(resolve(path, '..', decodeURIComponent(address)), 'utf8')
    return new SourceMap(JSON.parse(json) as ConstructorParameters<typeof SourceMap>[0])
  } catch {
    // The place in the compiled file is shown instead.
    return undefined
  }
}
