---
'@bomb.sh/tools': patch
---

Fixes `bsh lint` hiding packages missing from `package.json` and imports that cannot be resolved. Both are now errors, so projects that passed before may start to fail.
