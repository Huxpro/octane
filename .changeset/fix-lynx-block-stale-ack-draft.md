---
'@octanejs/lynx': patch
---

Fix a stale prepared draft in Lynx Block applications. When a second state update
arrived while a dirty-replayed frame still awaited its ACK, the draft prepared for
it read the state from before the first update. Computations reading both states
then painted old values: an `@if` branch switched back, a derived text went stale,
or a keyed-range rotation was lost. On commit, the draft could also republish the
first update's state cell as it was before that update. The draft now re-projects
the in-flight frame's cells from their queued updates, and it is discarded if that
frame is rejected.
