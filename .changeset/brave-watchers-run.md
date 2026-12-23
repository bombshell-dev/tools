---
"@bomb.sh/tools": patch
---

Fixes `bsh dev` failing to start on Node 26. Like Node itself, it no longer runs TypeScript syntax that needs transforming, such as `enum` and `namespace`, which the shared `tsconfig.json` already disallows.
