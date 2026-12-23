---
"@bomb.sh/tools": patch
---

Fixes `bsh build` still emitting source maps when `tsconfig.json` enables `declarationMap`, as the shared `@bomb.sh/tools/tsconfig.json` does
