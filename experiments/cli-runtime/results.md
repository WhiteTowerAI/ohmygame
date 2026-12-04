Runs per cell: 40 after 5 warmups. Times are p50 / p95 in ms, wall clock including process spawn.
Machine: Apple M4, darwin 24.6.0, node v24.14.1, bun 1.4.2.

| Variant | version | help (80 entries) | status (HTTP) | Size |
| --- | --- | --- | --- | --- |
| node + TS source (fetch) | 45.7 / 54.2 | 47.4 / 58.6 | 63.2 / 72.2 | needs Node |
| node + bundled JS (fetch) | 20.5 / 26.4 | 19.9 / 23.9 | 36.8 / 43.0 | needs Node |
| node + bundled JS (node:http) | 28.4 / 30.8 | 28.2 / 32.6 | 30.8 / 32.9 | needs Node |
| node + bundled + compile cache | 28.6 / 33.7 | 28.5 / 32.2 | 30.8 / 32.3 | needs Node |
| bun + TS source | 11.9 / 14.4 | 12.1 / 13.0 | 17.0 / 22.8 | needs Bun |
| bun --compile binary | 11.3 / 14.2 | 11.6 / 14.4 | 15.9 / 16.6 | 62.2 MB |
| Go binary | 2.6 / 4.6 | 2.9 / 4.5 | 3.1 / 4.1 | 5.7 MB |
| Rust binary | 1.6 / 2.6 | 1.4 / 1.5 | 1.6 / 1.8 | 0.8 MB |
