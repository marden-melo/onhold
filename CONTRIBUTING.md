# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Portuguese.

- Did onhold accuse a call that has a limit? Open an issue with the smallest call that shows it. That is the most useful report for this project.
- For a small fix, open the pull request directly. For a new option or a change in behavior, open an issue first.

## Set up

You need Node.js 22.18 or newer and [pnpm](https://pnpm.io/installation).

```sh
git clone https://github.com/YOUR-NAME/onhold
cd onhold
pnpm install
pnpm run check
```

`pnpm run check` runs the types, the lint and the tests, the same as CI. Node.js runs the TypeScript files directly, so there is nothing to build while you work:

```sh
node src/cli.ts -- node examples/server.js
```

## Where things are

| File                   | What it does                                                     |
| ---------------------- | ---------------------------------------------------------------- |
| `src/preload.cts`      | What `NODE_OPTIONS` loads in each process. Starts the watching   |
| `src/watch.ts`         | Follows each call and writes down what may end it                |
| `src/guards.ts`        | Finds the timers and the abort signals that belong to a call     |
| `src/frames.ts`        | Finds where in the code the call was made                        |
| `src/places.ts`        | Turns a stack into a line of the app, with `source-maps.ts`      |
| `src/silence.ts`       | Sends the silenced hosts to the silent server                    |
| `src/evidence.ts`      | What the app writes and the command line reads                   |
| `src/cli.ts`           | The command line                                                 |
| `src/run.ts`           | Runs your command and passes signals and the exit code along     |
| `src/escapes.ts`       | Finds the processes that start without the preload               |
| `src/node-options.ts`  | Adds the preload to `NODE_OPTIONS`                               |
| `src/notes.ts`         | The temporary folder with what each process wrote                |
| `src/silent-server.ts` | The servers that never answer, with the help of `certificate.ts` |
| `src/report.ts`        | Judges each call and compares reports                            |
| `src/format.ts`        | The text it prints                                               |

The first seven run or are read inside someone else's app. The others run in the process of onhold.

## Rules that keep it trustworthy

- **The app must not notice.** The tests in `test/transparency.test.ts` run the same code with and without onhold. An error of ours never reaches the app.
- **No accusation without proof.** If something may end the call and it can't be shown, the answer is "unknown".
- **Measure.** What a client does comes from a server that stays silent, and not from its documentation. To add a case, put it in `test/app.mjs` with a name that ends in what onhold has to say.
- **No secrets.** Only hosts, places in the code and times are written.
- onhold has no runtime dependencies and should stay that way.

## Pull requests

- One change per pull request.
- Fixing a bug? Add a test that fails without your fix.
