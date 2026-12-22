---
'@octanejs/lynx': patch
---

The Lynx Block core can reconcile compiler-kinded dynamic regions — renderable
holes whose kind the compiler fixes per site as `element` (empty or one
element), `text` (text, one element, or empty, via a runtime-owned resident
raw-text program), or `keyed` (an array of keyed elements reconciled as a keyed
range). Values outside a site's kind refuse before anything is written. The
capability (`LYNX_BLOCK_DYNAMIC_REGIONS`) ships off in every build, including
the source-safe default, until the compiler lowers regions; a kinded range
that reaches the runtime meanwhile refuses.

Behavior change for every Block graph: a departing semantic scope is now
released in a dedicated phase before any other accepted-commit work, instead of
after the scopes that replaced it had already published. When a component,
branch member, or keyed row is replaced, its insertion, layout, and passive
cleanups now run before its successor's effects — the order the Universal core
and React use. The previous order was a Block bug.
