---
'@octanejs/lynx': patch
---

The Lynx Block core can reconcile compiler-kinded dynamic regions — renderable
holes whose kind the compiler fixes per site as `element` (empty or one
element), `text` (text, one element, or empty, via a runtime-owned resident
raw-text program), or `keyed` (an array of keyed elements reconciled as a keyed
range). Values outside a site's kind refuse before anything is written. Block
also now releases a replaced component's scope before its successor commits, so
the departing member's layout and passive cleanups run before the new member's
effects, matching the Universal core.
