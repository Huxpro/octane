# Universal modules in production Lynx bundles (2026-12-20)

This is the snapshot for P0.2 of `docs/lynx-first-class-platform.md`. The goal
is a Lynx path that does not depend on the Universal renderer.

- The ratchet that enforces it is
  `packages/rspeedy-plugin-octane/tests/universal-reachability.test.ts`.
- What still ships is listed in
  `packages/rspeedy-plugin-octane/tests/universal-reachability.known-violations.json`.
  That list can only shrink.

## Method

- **Build:** each scenario is a real production `rspeedy.build()` with
  `pluginOctane({ dev: false, hmr: false })` and no explicit `core`.
- **Selection check:** each scenario asserts that it selected the Block core,
  the `compiled-program` application, and the expected thread-function feature.
  A fixture that falls back to the Universal core therefore cannot pass
  silently.
- **Membership:** every module in each thread's chunks, read from the Rspack
  chunk graph after tree-shaking. Concatenated modules are included, and all
  chunks of a thread are merged.
- **Classification is exhaustive.** Every repository module in a bundle must
  fall into exactly one of these classes, or the suite fails:
  - Universal under `packages/octane/src/`: everything there except the four
    platform-neutral leaves that DOM also shares (`has-own`, `profiling`,
    `renderer-bridge`, `shared-value-helpers`).
  - Universal in `@octanejs/lynx`: an explicit General-path set (`core/client-driver`,
    `core/transport`, `core/delta-shadow`, `core/protocol`, `core/run-program`,
    `core/first-screen`, `core/host-driver`, `main-renderer`,
    `main-thread-implementation`).
  - Lynx-owned: an explicit allowlist covering every other Lynx and plugin
    runtime module.
  - Fixture application code.
- **Why exhaustive:** suppose someone moves Universal code into a new file
  under `packages/lynx/src`. That file is unclassified and fails the suite, so
  the move cannot make the ratchet pass silently.
- **Bytes:** bytes of the minified per-thread JavaScript
  (`.rspeedy/main/{background,main-thread}.js`, before the native bundle
  encodes it), attributed to each original source through the source map.
  - The attribution was cross-checked against `@jridgewell/trace-mapping` and
    matched exactly.
  - Program totals exclude the `//# sourceMappingURL` trailer.
  - The test records bytes but does not assert them. Source maps are turned on
    only when a report is requested. To regenerate:
    `OCTANE_LYNX_REACHABILITY_REPORT=/path/report.json ./node_modules/.bin/vitest run packages/rspeedy-plugin-octane/tests/universal-reachability.test.ts --project rspeedy-plugin`.

Measured on `new-lynx` at `14b5cba0`, after #433 added Block dynamic regions.
The same Universal modules remain. `universal-core.ts` shrank by 10 to 34 B per
scenario, and the whole programs grew by about 1.1 KB on BTS and 19 B on MTS.

## Retained bytes

| Module | compiled-program | thread-functions | host-refs | native-list |
| --- | ---: | ---: | ---: | ---: |
| BTS `octane/src/universal-core.ts` | 32,901 | 21,809 | 19,168 | 21,125 |
| BTS `octane/src/universal-template-program.ts` | 8,813 | 8,813 | 8,813 | 8,813 |
| BTS `octane/src/universal-kernel.ts` | 3,426 | 3,426 | 3,393 | 3,426 |
| BTS `lynx/src/core/protocol.ts` | 1,489 | 1,489 | 1,489 | 1,489 |
| BTS `octane/src/universal-native.ts` | 268 | — | — | — |
| BTS `lynx/src/core/delta-shadow.ts` | 16 | 16 | 16 | 16 |
| BTS `lynx/src/core/run-program.ts` | 0 | 0 | 0 | 0 |
| BTS `lynx/src/core/transport.ts` | 0 | 0 | 0 | 0 |
| **BTS Universal / program** | **46,913 / 173,503** | **35,553 / 167,301** | **32,879 / 160,136** | **34,869 / 146,744** |
| MTS `lynx/src/main-renderer.ts` | — | 16,156 | — | — |
| MTS `lynx/src/core/first-screen.ts` | — | 245 | — | — |
| **MTS Universal / program** | **0 / 78,397** | **16,401 / 104,538** | **0 / 53,272** | **0 / 71,450** |

The scenarios, all in `packages/rspeedy-plugin-octane/tests/_fixtures/application/src/`:

- `compiled-program`: `block-eligible.ts`, which uses most hooks.
- `compiled-program-thread-functions`: `thread-function-eligible.ts`, with
  `runOnMainThread` and `useMainThreadRef` and no `main-thread:*` attribute.
  The resulting feature selection is `full`.
- `compiled-program-host-refs`: `block-ref.ts`. It brings in
  `compiled-program-host-ref-feature.ts`.
- `compiled-program-native-list`: `native-list.ts`. It brings in
  `compiled-program-native-list-feature.ts`.

## Reading the numbers

- **Nominal entries.** `core/transport.ts` and `core/run-program.ts` are chunk
  members with **0 retained bytes**. They are reachable only through the dead
  `LYNX_COMPILED_PROGRAM_APPLICATION` branch in `root.ts`, and minification
  removes them completely; `delta-shadow.ts` leaves 16 bytes. The ratchet still
  lists them because chunk membership is the stable signal. The byte column
  shows which entries are only nominal.
- **Where the real cost is.** Three modules carry it:
  - `universal-core.ts`: hooks, the owner record, and the
    `createUniversalHookScope` stand-in root.
  - `universal-template-program.ts`: the encoder and `*FromWire` on the
    compiled-program hot path, plus the `universalPlan` runtime lowering
    fallback. It is 8,813 B in every scenario.
  - `universal-kernel.ts`.

  These go away with K1, K2b and K3 in the plan.
- **Why `universal-core.ts` varies.** Its retained size runs from 19.2 KB to
  32.9 KB across fixtures, probably following how many hooks the fixture uses.
  I did not break this down further.
- **Thread functions on the main thread.** The thread-function MTS carries
  16 KB of the General `main-renderer.ts`, plus its `core/first-screen.ts`,
  through `main-worklets.ts`.
- **`universal-native.ts`.** It appears only in the first fixture. User hooks
  come from universal-core in every fixture, so I guess that whether this
  module stays depends on what the `export *` facade leaves after
  concatenation. I did not verify this.

## Not covered yet

- **Export granularity.** The ratchet works at file level, so a listed file
  that grows is not caught. A used-exports ratchet for the listed modules,
  `universal-core.ts` first, is a follow-up.
- **The source-graph package list.** P0.2 also names the BTS package list in
  `packages/lynx/tests/runtime-compatibility.test.ts` as a ratchet. That list is
  already an exact `toEqual`, so additions and removals both fail it today. Its
  entries are not tied to this known-violations list; tying them together is a
  follow-up.
