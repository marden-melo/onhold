# Changelog

## 0.1.0

First version.

- Run any Node.js command and see which outgoing HTTP calls can wait for too long: `onhold -- npm run dev`.
- Make a host accept requests and never answer: `--silence api.example.com`.
- Fail only for new problems: `--save` and `--baseline`.
