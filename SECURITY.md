# Security

Please report vulnerabilities in private, through [Report a vulnerability](https://github.com/marden-melo/onhold/security/advisories/new), and not in a public issue.

Fixes go into the latest version.

onhold runs inside your app. It keeps the host of each outgoing call, the place in your code and the times, and never paths, query strings, headers or bodies. It sends nothing anywhere. While a command runs, its notes stay in a temporary folder that only your user can read and that is deleted at the end.

With `--silence`, it starts two servers that only this computer can reach, and tells your app to trust a certificate that was created for that run, only for the hosts that you silenced. What your app sends to those hosts is discarded.

A saved report has the names of the hosts that your app talks to. Think about that before you commit one to a public repository.
