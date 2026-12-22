# Native table, 2026-12-20 (local simulators)

System under test: `integration/optimal-lynx-candidate` head `4e67fa04a` (PR #413),
`ord` = ordinary automatic build, `et` = explicit Element Template build, `rc` =
`ord` plus page config `disableQuickTracingGC: true`. Peers are the frozen bundles
of Huxpro/lynx-js-framework-benchmark `00d27aa` (PR #73): `react` ReactLynx 0.126
default, `vapor` VueLynx Vapor default, `vaporifr`, `upstream` octanejs/octane
676a4ee (0.7.1). `upnew` is octanejs/octane main 85f6f9b8 (0.42.0) built with that
repo's `scripts/build-octane-upstream.mjs`.

Devices: Owl Android emulator (Android 17 / API 37, arm64, 4 cores, user build,
PrimJS without JIT) and Owl iOS simulator (iPhone, JSC). Lynx Explorer 4.1.0 on
both. **Simulator numbers on a shared desktop host: they rank frameworks on one
machine, they are not phone milliseconds.** Host load average was 26–91.

Every `*.md` here is `analyze.mjs` output over the `*.ndjson` next to it; the
`*.summary.json` files are the `--baseline` inputs for a rerun. Ratios are
ours/peer, geometric mean of per-round pairs, 95% bootstrap CI over rounds;
`within noise` means the ratio is inside the widest A/A deviation. The raw
per-session logs (`*.raw/*.log.gz`, 1.1 MB packed) are not committed: they are in
Owl external memory `lynx-native-local-2026-12-20-raw-logs`. The `raw` field of every
record names its file.

## What is valid

| file | rounds | status |
|---|---|---|
| android-ops | 15 × 7 arms | valid, 0 failed sessions |
| android-startup (rows 0, 1000) | 12 | valid |
| android-scale3k / 5k | 8 / 6 | valid |
| android-scale10k | 4 | only `et` survives; every other arm aborts (below) |
| android-mem-cycles | 3 | valid (PSS only) |
| android-mem-large | 2 | valid **except `rc`**: its page never loaded (flat 63 MB, 18 Views). Cause not investigated; do not read it |
| ios-ops (JIT on) | 12 | valid; 7 sessions (upstream 3, upnew 4) lost a tap (recreate took longer than the 1.5 s settle) and are excluded, which favours upstream |
| ios-ops-nojit | 8 | **unverified**: launched with `SIMCTL_CHILD_JSC_useJIT=0`, but nothing checked that JSC honoured it, and the numbers barely differ from JIT on |
| ios-startup (rows 0, 1000) | 8 | valid |
| ios-mem-large | 2 | valid (M7 below) |

Discarded and smoke runs are not included.

## M7: CoreAnimation regions retained after clear (iOS)

Repro: `node memory.mjs --platform ios --mode large --helper <touch-helper> --cell ord=… --cell rc=… --cell react=…`
(cold launch → `footprint` baseline → create 5k → wait 20 s → clear → sample at +5/30/60 s → 10 × (create 1k, clear) → settle 8 s).
See `memory.md` for every point.

| arm | after 5k | clear +5 s | clear +60 s | settled |
|---|---|---|---|---|
| ord | 1,294–1,303 MB, CA 15,019 regions | 449–458 MB, **CA 86 MB / 15,019** | 448–477 MB, CA 15,019 | 124–147 MB |
| rc | 1,276–1,278 MB | **177–179 MB, CA 19** | 162–197 MB | 91–106 MB |
| react | 1,361 MB | 181 MB, CA 19 | 189 MB | 190 MB |
| et / vapor / upnew | 1,315–1,392 MB | 472–542 MB, CA 15,019 | same | 133–481 MB |

This reproduces the September root cause (#383: 15,014 regions / 86 MB, RC mode
190–211 MB): the LepusNG main thread's tracing GC defers releasing the removed
elements, so their layers stay until a later allocating frame. New here: Vapor and
latest upstream retain the same 15,019 regions; only ReactLynx and `rc` release
them. `et` never drops (its pool). The Android counterpart is in
`android-mem-large` (ord native heap stays at 254 MB 60 s after clear).

## Android 10,000 rows

`ord`, `react`, `vapor` and `upnew` abort in every round with `JNI ERROR (app
bug): global reference table overflow (max=51200)` during create 10k; Android 17
has the same cap as earlier releases. Only `et` completes (create 10.6 s).
