# Changelog

## Unreleased

- A call without a limit is no longer said to end in time because something else in the app had a signal with a time at the same moment, such as an event, another call or a database. When it can't be seen whose signal it is, the call goes under `Unknown`.
- A process that loads a file of the app called `preload.cjs`, and not the one of onhold, is no longer taken for one that is watched.

## 0.1.0

First version.

- Run any Node.js command and see which outgoing HTTP calls can wait for too long: `onhold -- npm run dev`.
- Make a host accept requests and never answer: `--silence api.example.com`.
- Fail only for new problems: `--save` and `--baseline`.
- See which processes and worker threads could not be watched. The exit code is then 2, unless they are in the accepted report.
