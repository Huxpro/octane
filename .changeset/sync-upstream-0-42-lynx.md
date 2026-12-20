---
'octane': patch
---

Merge upstream Octane 0.42 into the Lynx line. Universal template-program
support is opt-in through `universalHostTemplates`; `encodedUniversalHostTemplates`
is the same support with preparation routed through the root's host encoder,
which the Lynx drivers use. `useActionState` runs a queued dispatch with the
action accepted when it was dispatched, as React 19 does, and the Lynx
background transport repeats its readiness request until main answers.
