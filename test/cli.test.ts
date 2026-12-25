import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Report } from '../src/report.ts'
import {
  app,
  cli,
  code,
  execute,
  folder,
  nameOf,
  onhold,
  reportOf,
  start,
  writeFile,
} from './helpers.ts'

describe('the command line', { concurrency: 3 }, () => {
  it('shows where each call is and exits with 1 when one can wait for too long', async () => {
    const { stderr, code: exit } = await onhold(
      [],
      [app, 'http-forever', 'fetch-long', 'http-timeout-ok'],
    )
    assert.match(stderr, /3 calls to 3 services/)
    assert.match(stderr, /Can wait forever\n +http-forever\.test:\d+ +test\/app\.mjs:15 +http\n/)
    assert.match(
      stderr,
      /Can wait longer than 60 s\n +fetch-long\.test:\d+ +test\/app\.mjs:\d+ +fetch +5 min\n/,
    )
    assert.match(stderr, /Ends within 60 s\n +http-timeout-ok\.test/)
    assert.match(stderr, /npx onhold-cli --silence http-forever\.test:\d+ -- /)
    assert.equal(exit, 1)
  })

  it('accepts longer waits with --max', async () => {
    const { report, code: exit } = await reportOf([app, 'fetch-long'], ['--max', '6m'])
    assert.equal(report.findings[0]!.status, 'ok')
    assert.equal(exit, 0)
  })

  it('has no doubt when all that may end a call is too late', async () => {
    const args = [app, 'http-timeout-log-unknown']
    const { report, code: exit } = await reportOf(args, ['--max', '1s'])
    assert.equal(report.findings[0]!.status, 'long')
    assert.equal(exit, 1)
    assert.equal((await reportOf(args)).report.findings[0]!.status, 'unknown')
  })

  it('keeps the exit code of the command', async () => {
    assert.equal((await onhold([], ['-e', 'process.exit(5)'])).code, 5)
    const { stderr, code: exit } = await onhold([], ['-e', '0'])
    assert.match(stderr, /0 calls .*\n\nonhold only sees the calls that happen/)
    assert.equal(exit, 0)
  })

  it('fails only for what is new when there is a baseline', async () => {
    const file = join(folder, 'accepted.json')
    const saved = await onhold(['--save', file], [app, 'http-forever'])
    assert.equal(saved.code, 0, saved.stderr)
    const same = await onhold(['--baseline', file], [app, 'http-forever'])
    assert.match(same.stderr, /Nothing new/)
    assert.equal(same.code, 0)
    const more = await onhold(['--baseline', file], [app, 'http-forever', 'axios-forever'])
    assert.match(more.stderr, /1 problem not in the accepted report:\n +axios-forever/)
    assert.equal(more.code, 1)
  })

  it('writes no address, header or body anywhere', async () => {
    const program = `
      const headers = { authorization: 'Bearer SECRET-1' }
      const url = 'http://user:SECRET-2@service.test:' + process.env.PORT
      const http = await import('node:http')
      await new Promise((resolve) => http.request(url + '/SECRET-3?key=SECRET-4', { method: 'POST', headers }, (r) => r.resume().on('end', resolve)).end('SECRET-5'))
      const { ONHOLD_DIR } = process.env
      await new Promise((resolve) => setTimeout(resolve, 500))
      const { readdirSync, readFileSync } = await import('node:fs')
      console.log(readdirSync(ONHOLD_DIR).map((name) => readFileSync(ONHOLD_DIR + '/' + name, 'utf8')).join())
    `
    const { stdout, stderr } = await onhold([], code(program))
    assert.match(stdout, /service\.test/)
    assert.doesNotMatch(stdout + stderr, /SECRET/)
  })

  it('watches the processes and the workers that the app starts', async () => {
    const parent = writeFile(
      'parent.mjs',
      `import { spawn } from 'node:child_process'
      import { Worker } from 'node:worker_threads'
      const [, , app] = process.argv
      spawn(process.execPath, [app, 'http-forever'], { stdio: 'inherit' })
      new Worker(app, { argv: ['fetch-long'] })`,
    )
    const { report } = await reportOf([parent, app])
    assert.deepEqual(report.findings.map(nameOf), ['http-forever', 'fetch-long'])
  })

  it('says which processes and workers it did not watch', async () => {
    const parent = writeFile(
      'escapes.mjs',
      `import { spawn } from 'node:child_process'
      import { Worker } from 'node:worker_threads'
      const env = { PATH: process.env.PATH }
      spawn(process.execPath, ['./other.js'], { env }).on('error', () => {})
      new Worker('', { eval: true, env })
      new Worker('', { eval: true })`,
    )
    const first = await onhold([], [parent])
    assert.match(first.stderr, /Not watched, .*\n +\(child process other\.js\) +the app/)
    assert.match(first.stderr, /\n +\(a worker thread\) +the app started it with an env/)
    assert.equal(first.code, 2, first.stderr)

    const file = join(folder, 'unwatched.json')
    assert.equal((await onhold(['--save', file], [parent])).code, 0)
    const same = await onhold(['--baseline', file], [parent])
    assert.match(same.stderr, /Nothing new/)
    assert.equal(same.code, 0)
    const old = writeFile('old.json', '{"findings":[]}')
    const other = await onhold(['--baseline', old], [parent])
    assert.match(other.stderr, /Not in the accepted report: .*\(a worker thread\)/)
    assert.equal(other.code, 2)
  })

  it('leaves out what package managers do', async () => {
    const bin = join(folder, 'node_modules', 'npm', 'bin')
    mkdirSync(bin, { recursive: true })
    const script = join(bin, 'npm-cli.js')
    writeFileSync(
      script,
      `require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(app)}, 'fetch-long'])
      fetch('http://registry.test:' + process.env.PORT)`,
    )
    const { report } = await reportOf([script])
    assert.deepEqual(report.findings.map(nameOf), ['fetch-long'])
  })

  it(
    'reports after a signal, with the calls that were still open',
    { skip: process.platform === 'win32' },
    async () => {
      const program = `
      fetch('http://service.test:' + process.env.PORT + '/never')
      setTimeout(() => console.log('ready'), 700)
      setInterval(() => {}, 1000)
    `
      const child = start([cli, '--', process.execPath, ...code(program)])
      let output = ''
      child.stderr!.on('data', (data) => (output += data))
      await once(child.stdout!, 'data')
      child.kill('SIGINT')
      await once(child, 'close')
      assert.match(output, /Can wait longer than 60 s\n +service\.test:\d+ .* 5 min/)
      assert.equal(child.exitCode, 130)
    },
  )

  it('leaves nothing in the temporary folder', async () => {
    const temporary = join(folder, 'temporary')
    mkdirSync(temporary)
    const env = { TMPDIR: temporary, TEMP: temporary, TMP: temporary }
    await onhold([], [app, 'fetch-signal-ok'], { env })
    assert.deepEqual(readdirSync(temporary), [])
  })

  it('shows the lines of the source, and the library in between', async () => {
    const place = join(folder, 'node_modules', 'some-sdk')
    mkdirSync(place, { recursive: true })
    writeFileSync(join(place, 'package.json'), '{"exports": "./index.mjs"}')
    writeFileSync(join(place, 'index.mjs'), 'export const get = (url) => fetch(url)')
    // Line 1 of the compiled file comes from line 3 of the source.
    const map = { version: 3, sources: ['src/pay.ts'], names: [], mappings: 'AAEA' }
    const inline = Buffer.from(JSON.stringify(map)).toString('base64')
    const file = writeFile(
      'compiled.mjs',
      `import { get } from 'some-sdk'; await get('http://service.test:' + process.env.PORT)\n` +
        `//# sourceMappingURL=data:application/json;base64,${inline}\n`,
    )
    const { report } = await reportOf([file], [], { cwd: folder })
    const [finding] = report.findings
    assert.deepEqual([finding!.place, finding!.library], ['src/pay.ts:3', 'some-sdk'])
  })

  it('shows the line of the app when Next.js replaces fetch', async () => {
    const place = join(folder, 'node_modules', 'some-framework')
    mkdirSync(place, { recursive: true })
    writeFileSync(
      join(place, 'index.js'),
      `const original = globalThis.fetch
      const patched = (...args) => new Promise(setImmediate).then(() => original(...args))
      globalThis.fetch = Object.assign(patched, { __nextPatched: true })`,
    )
    const file = writeFile(
      'page.cjs',
      `require('some-framework')\n\nfetch('http://service.test:' + process.env.PORT)`,
    )
    const { report } = await reportOf([file], [], { cwd: folder })
    assert.deepEqual([report.findings[0]!.place, report.findings[0]!.library], ['page.cjs:3', null])
  })

  it('runs the scripts of package.json', async () => {
    // Its own folder, because the other tests write a package.json too.
    const cwd = join(folder, 'scripts')
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'package.json'), '{"scripts":{"hello":"node -p 6*7"}}')
    const command = [cli, '--', 'npm', 'run', '--silent', 'hello']
    const { stdout, stderr, code: exit } = await execute(command, { cwd })
    assert.equal(stdout.trim(), '42')
    assert.equal(exit, 0, stderr)
  })

  it('warns when a script replaces NODE_OPTIONS', async () => {
    writeFile('package.json', JSON.stringify({ scripts: { dev: 'NODE_OPTIONS=--inspect node x' } }))
    const { stderr } = await execute([cli, 'npm', 'help', 'dev'], { cwd: folder })
    assert.match(stderr, /the "dev" script in package\.json replaces NODE_OPTIONS/)
  })

  it('does not end well when a process could not be watched', async () => {
    const file = writeFile(
      'breaks.cjs',
      `if (process.env.BROKEN) {
        require('node:diagnostics_channel').subscribe = () => { throw new Error('not here') }
        require('node:module').syncBuiltinESMExports()
      }`,
    )
    const parent = writeFile(
      'two.cjs',
      `const env = { ...process.env, BROKEN: '1' }
      require('node:child_process').spawnSync(process.execPath, ['--eval', '0'], { env })
      process.exitCode = Number(process.env.EXIT)`,
    )
    for (const [EXIT, expected] of [
      ['0', 2],
      ['5', 5],
    ] as const) {
      const env = { NODE_OPTIONS: `--require ${JSON.stringify(file)}`, EXIT }
      const { stderr, code: exit } = await onhold([], [parent], { env })
      if (EXIT === '0') assert.match(stderr, /could not be watched: Error: not here/)
      assert.equal(exit, expected, stderr)
    }
  })

  it('explains what it can not do', async () => {
    const cases: [string[], RegExp, number][] = [
      [[], /Say what to run/, 2],
      [['--max', 'soon', 'node'], /"soon" is not a time/, 2],
      [['--silence', '//', 'node'], /is not a host/, 2],
      [['--silence', 'localhost', 'node'], /Say which port, as in localhost:4000/, 2],
      [['--baseline', writeFile('bad.json', '{"findings":[null]}'), 'node'], /is not a report/, 2],
      [['--wrong', 'node'], /--wrong/, 2],
      [['--baseline', join(folder, 'none.json'), 'node'], /Could not read the report/, 2],
      [['no-such-command-here'], /There is no command/, 127],
    ]
    await Promise.all(
      cases.map(async ([args, message, exit]) => {
        const result = await execute([cli, ...args])
        assert.match(result.stderr, message)
        assert.equal(result.code, exit, String(args))
      }),
    )
    const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
    assert.equal((await execute([cli, '--version'])).stdout, `${version}\n`)
    assert.match((await execute([cli, '--help'])).stdout, /Usage/)
  })

  it('writes a report that can be read again', async () => {
    const { stdout } = await onhold(['--json'], [app, 'fetch-signal-ok'])
    const { findings, max } = JSON.parse(stdout) as Report
    assert.equal(max, 60_000)
    assert.deepEqual(Object.keys(findings[0]!).sort(), [
      'calls',
      'client',
      'host',
      'library',
      'limit',
      'phase',
      'place',
      'status',
    ])
  })
})
