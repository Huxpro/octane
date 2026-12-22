---
'@octanejs/rspeedy-plugin': patch
---

Print a build warning when a one-shot production Lynx build automatically falls back from the dedicated path, instead of recording the reasons only in main-thread asset info. The warning names each ineligible entry and, per cause, the `module:line:column` site, the authoring pattern (cross-module or dynamic component, fragment, non-text `{expr}` hole, template-root event, `lazy`, unsupported runtime API, portal, `main-thread:*` attribute, explicit root), and the reason code. It covers both the Universal-core fallback and a Block-core build that keeps the general application. Development and watch builds and an explicit `core: 'universal'` print nothing. Path selection is unchanged.
