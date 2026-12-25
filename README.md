# onhold

Run your Node.js app under onhold and see which outside service could freeze it by accepting a request and never answering.

[![CI](https://github.com/marden-melo/onhold/actions/workflows/ci.yml/badge.svg)](https://github.com/marden-melo/onhold/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/onhold-cli)](https://www.npmjs.com/package/onhold-cli)

[Português](https://github.com/marden-melo/onhold/blob/main/README.pt-BR.md)

```sh
npx onhold-cli -- npm run dev
```

Use the app as you normally do, then stop it with Ctrl+C. This is [a small server](https://github.com/marden-melo/onhold/blob/main/examples/server.js) after one visit to its page:

```
$ npx onhold-cli -- node examples/server.js
http://localhost:3000

onhold  Node.js 24.21.0, 4 calls to 4 services

Can wait forever
  brasilapi.com.br  examples/server.js:16  http
  viacep.com.br     examples/server.js:8   axios

Can wait longer than 60 s
  api.github.com  examples/server.js:23  fetch  5 min

Ends within 60 s
  api.frankfurter.dev  examples/server.js:29  fetch  5 s

To see what the app does when a service stops answering:
  npx onhold-cli --silence brasilapi.com.br -- node examples/server.js
```

The output is real, from December 23, 2026. The call to `brasilapi.com.br` even has `timeout: 5000`, but that option of Node.js only sends an event, and nobody listens to it.

## See it happen

`--silence` makes a host accept each request and never answer. Everything else works as usual, so you can open your app and look at what a person would see:

```
$ npx onhold-cli --silence viacep.com.br -- node examples/server.js
http://localhost:3000
onhold: viacep.com.br will not answer the call from examples/server.js:8.

onhold  Node.js 24.21.0

viacep.com.br never answered
  examples/server.js:8  axios  still waiting after 20.5 s, when the app ended; nothing was found to end it
```

The page was still loading when the visitor gave up, 20 seconds later. The requests go to a server on your computer, and the real service receives nothing. You can repeat the option for many hosts, and use it with a local service, as in `--silence localhost:4000`.

## How long each client waits

With the default options, against a server that accepts the connection and then goes silent:

| Client                                   | Before the answer | Halfway through it |
| ---------------------------------------- | ----------------: | -----------------: |
| `fetch`                                  |             5 min |              5 min |
| `undici.request` 8.14                    |             5 min |              5 min |
| `http.request`                           |       **forever** |        **forever** |
| `http.request` with only `timeout: 2000` |       **forever** |        **forever** |
| `axios` 1.23                             |       **forever** |        **forever** |
| `got` 16.3                               |       **forever** |        **forever** |
| `node-fetch` 3.3                         |       **forever** |        **forever** |
| `superagent` 10.4                        |       **forever** |        **forever** |
| `ky` 2.3                                 |              10 s |               10 s |
| `stripe` 23.4                            |              80 s |               80 s |
| `openai` 7.82, `@anthropic-ai/sdk` 1.25  |             5 min |              5 min |
| `@aws-sdk/client-s3` 3.1197              |       **forever** |        **forever** |

Measured on December 23, 2026, on macOS, with Node.js 22.23 and 24.21, one attempt each. Many of these libraries try again on their own, which multiplies the wait. "Forever" means that the call was still waiting when the test stopped it, after 11 minutes.

These times are for silence. A service that sends one byte now and then can hold most of these calls for much longer: in the same test, only the ones with a limit on the whole call ended.

## Fix it

Give each call a limit that fits what the person is waiting for:

```js
await fetch(url, { signal: AbortSignal.timeout(5000) })
await axios.get(url, { timeout: 5000 })
await got(url, { timeout: { request: 5000 } })
http.get(url, { signal: AbortSignal.timeout(5000) }, onResponse)
```

The SDKs of Stripe, OpenAI and Anthropic have a `timeout` option in the constructor.

## Keep it fixed

onhold exits with 1 when a call can wait for too long, so your tests can check it:

```sh
npx onhold-cli -- npm test
```

If there are calls that you accept for now, save the report, commit it, and fail only for what is new or worse:

```sh
npx onhold-cli --save onhold.json -- npm test
npx onhold-cli --baseline onhold.json -- npm test
```

A call is the same one while its host, file and library are the same. Its line can change.

| Option              |                                                                          |
| ------------------- | ------------------------------------------------------------------------ |
| `--silence <host>`  | Make this host accept each request and never answer                      |
| `--max <time>`      | The longest acceptable wait, such as `10s` or `2m`. The default is `60s` |
| `--save <file>`     | Save the report, to use it as the accepted one                           |
| `--baseline <file>` | Fail only for problems that are not in this report                       |
| `--json`            | Print the report as JSON. What your command prints then goes to stderr   |

The exit code of your command is kept. If it is 0, onhold exits with 1 when a call can wait for too long, and with 2 when it could not do what you asked or could not watch a process. `--save` and `--baseline` also accept the processes that are listed as not watched.

## How it knows

It does not trust the options, because an option can do nothing. For each call it reads the limit that is really set on the connection, and whether something listens to it. It also follows the timers and the abort signals that start with the call: one that was going to end it, and that your code cleared as soon as the call was over, was there to limit it.

When there is no proof, the line goes under `Unknown`, with the reason, and does not fail your build. `--silence` settles it.

It was tested against local servers with the clients of the table above, with apps made with Express 5.3, Fastify 5.12 and Next.js 16.5, and with tests run by Jest 30, Vitest 5, Mocha 12 and `node:test`.

## What it does to your app

Without `--silence`, no call is changed, delayed or blocked. onhold loads a small file in each Node.js process through `NODE_OPTIONS`. It uses the diagnostics channels of Node.js and wraps `fetch`, `setTimeout`, `AbortSignal.timeout`, `AbortSignal.any` and the `addEventListener` of abort signals, only to take notes. On the machine of the measurements above, each call took less than 0.1 ms longer and each process less than 20 ms longer to start.

It also looks at the processes and worker threads that your app starts, to tell you about the ones that it can't watch.

You may notice it in two places: `NODE_OPTIONS` has one more option, and the stack of an error that comes from `fetch` or from starting a process can have a line of onhold.

It makes no network calls of its own. The report has hosts, files, lines and times. It never has URL paths, query strings, headers or bodies.

## Limits

- **It only sees the calls that run.** A page that you did not open or a path without a test is not in the report.
- **Only HTTP, and only Node.js.** Databases, queues, `http2` used directly, gRPC, `curl` and the browser are not covered. Servers on your own computer are listed apart and not judged.
- **It looks at the call, not at what is around it.** If something around it gives up, such as the time limit of a framework or of a test, onhold may still say that the call can wait forever. That is true for the call, which stays open, but your app goes on. `--silence` shows it.
- Some libraries, such as `got` and `stripe`, send the request later, when Node.js no longer knows who asked. The report then shows the library and "line not seen".
- `--silence` acts on direct connections. Behind an HTTP proxy, the app connects to the proxy and not to the host.
- The time to connect is not in the report. With an address that never replies, `fetch` gave up after about 12 seconds and `http` after about 77, which is a limit of macOS.
- A process is not watched if a script replaces `NODE_OPTIONS` or if it starts with an environment without it, as some workers do. The report lists them under `Not watched`. It does not see the ones that are started by a program that is not Node.js.
- Apps that use the permission model of Node.js (`--permission`) do not start under onhold, unless they are allowed to read its files.

It needs Node.js 22.18 or newer and has no dependencies.

## Other tools

- [apiwatch](https://github.com/vishalsg42/apiwatch) and lint rules such as [`require-network-timeout`](https://www.npmjs.com/package/eslint-plugin-reliability) read your source instead of running it. They see code that never runs, and can't see what a library does inside.
- [fetch-blackbox](https://github.com/Anubhavguptabhaya/fetch-blackbox) is a library for tests that warns about `fetch` calls without a signal, repeated calls and more.
- [Toxiproxy](https://github.com/Shopify/toxiproxy) and [Dev Proxy](https://github.com/dotnet/dev-proxy) stand between your app and a service and simulate many kinds of failure, in any language.

## Contributing

[CONTRIBUTING.md](https://github.com/marden-melo/onhold/blob/main/CONTRIBUTING.md) shows where things are. If onhold accuses a call that has a limit, please open an issue: that is the bug that matters most here.

## Support

onhold is free and will stay free. If it helped you, you can [support it on GitHub Sponsors](https://github.com/sponsors/marden-melo), from any country, or [through Mercado Pago](https://link.mercadopago.com.br/hangup) if you are in Brazil.

## License

[MIT](https://github.com/marden-melo/onhold/blob/main/LICENSE)
