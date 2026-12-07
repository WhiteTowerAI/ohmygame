# Security Policy

## Supported versions

OhMyGame is in beta. Security fixes go into the latest release only.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report it privately through
[GitHub security advisories](https://github.com/WhiteTowerAI/ohmygame/security/advisories/new).
<!-- TODO(contact): add a security email as a second channel -->

Include what you found, how to reproduce it, and what an attacker could do
with it. We aim to acknowledge reports within 3 business days and will keep
you updated until it is fixed.

## Scope

In scope:

- The engine, the `omg` CLI, the web UI, the desktop shell, and the MCP
  server in this repository, and the install scripts
- How provider keys, sign-in tokens, and project files are handled
- What sharing uploads, and what plugins can reach (their keys, hosts, and
  the programs they start)
- Pairing a phone on the local network
- The hosted Publish and Community services. Their code is not public yet,
  so report issues with them through the same advisory link above.

The engine is designed for a single trusted user on their own machine. It
listens on 127.0.0.1 with a bearer token readable only by that user, and on
the local network only while a device is paired; see
[the protocol](docs/engine.md#the-protocol).
