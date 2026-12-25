# Changelog

## Unreleased

- A listener or a timer that only writes to the log no longer counts as something that ends the call, even if its message has words such as "cancel" or "abort".
- The timer of other work that the app does at the same time as a call no longer counts as the limit of that call. It has to be cleared at the moment when the call is over. If not, the line says `Unknown`.
- When a process could not be watched, the exit code is 2 instead of 0.
- Say which processes and worker threads started without onhold, because the app gave them an `env` of its own or a script replaced `NODE_OPTIONS`. Their calls are not in the report, so the exit code is 2. `--save` and `--baseline` accept them. The JSON report lists them in `unwatched`.

## 0.1.0

First version.

- Run any Node.js command and see which outgoing HTTP calls can wait for too long: `onhold -- npm run dev`.
- Make a host accept requests and never answer: `--silence api.example.com`.
- Fail only for new problems: `--save` and `--baseline`.
