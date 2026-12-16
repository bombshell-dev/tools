---
'@bomb.sh/tools': patch
---

Fixes `bsh lint` skipping typechecking for projects listed in `tsconfig.json` `references`, and for TypeScript files without a `tsconfig.json`. Projects that passed before may start to fail.
