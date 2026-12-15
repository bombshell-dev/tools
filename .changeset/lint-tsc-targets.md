---
'@bomb.sh/tools': patch
---

Fixes `bsh lint .` silently discarding every TypeScript error. Projects that lint with `.`, absolute, or `..` targets may see type errors that were previously hidden.
