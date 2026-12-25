// Runs in every Node.js process and worker of the app, before the app's own code.
// It must never break the app: whatever fails here only means that nothing is watched.
{
  /**
   * Package managers make calls of their own, which are not the ones of the app. What they start is.
   */
  const isPackageManager = (script = '') =>
    /[\\/](npm|npx|pnpm|pnpx|yarn|corepack)(-cli)?(\.[cm]?js)?$/.test(script) ||
    /[\\/]node_modules[\\/](npm|corepack)[\\/]/.test(script)

  const LOADED = Symbol.for('onhold')
  if (process.env.ONHOLD_DIR && !(LOADED in globalThis)) {
    Object.defineProperty(globalThis, LOADED, { value: true })
    try {
      // When Node.js runs the TypeScript files directly, this is one of them too.
      const extension = __filename.endsWith('.cts') ? 'ts' : 'js'
      /* eslint-disable @typescript-eslint/no-require-imports -- it has to be done now */
      if (!isPackageManager(process.argv[1])) {
        const { watch } = require(`./watch.${extension}`) as typeof import('./watch.ts')
        watch()
      }
      const { watchEscapes } = require(`./escapes.${extension}`) as typeof import('./escapes.ts')
      watchEscapes(process.env.ONHOLD_DIR, 'ONHOLD_DIR')
      /* eslint-enable @typescript-eslint/no-require-imports */
    } catch (error) {
      try {
        // The command line tells the person, after the app has ended.
        const { writeFileSync } = process.getBuiltinModule('node:fs')
        writeFileSync(`${process.env.ONHOLD_DIR}/failed.txt`, String(error))
      } catch {
        // The app can't write there, as with the permissions of Node.js.
      }
    }
  }
}
