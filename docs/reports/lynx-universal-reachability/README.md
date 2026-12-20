# Universal modules in production Lynx bundles (2026-12-20)

Snapshot for P0.2 of `docs/lynx-first-class-platform.md`. The goal is a Lynx
path that does not depend on the Universal renderer. The ratchet that enforces
it is `packages/rspeedy-plugin-octane/tests/universal-reachability.test.ts`,
and the list of what still ships is
`packages/rspeedy-plugin-octane/tests/universal-reachability.known-violations.json`.
That list can only shrink.

## Method

- Real `rspeedy.build()` in production mode with `pluginOctane({ dev: false, hmr: false })`
  and no explicit `core`. Each scenario asserts that it selected the Block core,
  the `compiled-program` application, and the expected thread-function feature,
  so a fixture that falls back to the Universal core cannot pass silently.
- **Membership:** every module in each thread's chunk (concatenated modules
  included), taken from the Rspack chunk graph after tree-shaking.
- **"Universal module":** anything under `packages/octane/src/` except the four
  platform-neutral leaves DOM also shares (`has-own`, `profiling`,
  `renderer-bridge`, `shared-value-helpers`), plus the General-path modules of
  `@octanejs/lynx`: `core/client-driver`, `core/transport`, `core/delta-shadow`,
  `core/protocol`, `core/run-program`, `core/host-driver`, `main-renderer`,
  `main-thread-implementation`.
- **Bytes:** bytes of the minified per-thread JavaScript
  (`.rspeedy/main/{background,main-thread}.js`, before the native bundle
  encodes it), attributed to each original source through the source map. They
  were cross-checked against `@jridgewell/trace-mapping` and matched exactly.
  The test records bytes but does not assert them. To regenerate:
  `OCTANE_LYNX_REACHABILITY_REPORT=/path/report.json ./node_modules/.bin/vitest run packages/rspeedy-plugin-octane/tests/universal-reachability.test.ts --project rspeedy-plugin`.

Measured on `integration/optimal-lynx-candidate` at `5d5694d0`.

## `compiled-program`: `src/block-eligible.ts`, no thread functions

| Thread | Module | Retained bytes |
| --- | --- | ---: |
| BTS | `octane/src/universal-core.ts` | 32,911 |
| BTS | `octane/src/universal-template-program.ts` | 8,813 |
| BTS | `octane/src/universal-kernel.ts` | 3,426 |
| BTS | `lynx/src/core/protocol.ts` | 1,489 |
| BTS | `octane/src/universal-native.ts` | 268 |
| BTS | `lynx/src/core/delta-shadow.ts` | 16 |
| BTS | `lynx/src/core/run-program.ts` | 0 |
| BTS | `lynx/src/core/transport.ts` | 0 |
| BTS | **total** | **46,923 of 172,456 (27.2%)** |
| MTS | none | 0 of 78,433 |

## `compiled-program-thread-functions`: `src/thread-function-eligible.ts`

This fixture uses `runOnMainThread` and `useMainThreadRef` and has no
`main-thread:*` attribute, so it stays on `compiled-program`.

| Thread | Module | Retained bytes |
| --- | --- | ---: |
| BTS | `octane/src/universal-core.ts` | 21,843 |
| BTS | `octane/src/universal-template-program.ts` | 8,813 |
| BTS | `octane/src/universal-kernel.ts` | 3,426 |
| BTS | `lynx/src/core/protocol.ts` | 1,489 |
| BTS | `lynx/src/core/delta-shadow.ts` | 16 |
| BTS | `lynx/src/core/run-program.ts` | 0 |
| BTS | `lynx/src/core/transport.ts` | 0 |
| BTS | **total** | **35,587 of 166,235 (21.4%)** |
| MTS | `lynx/src/main-renderer.ts` | 16,156 |
| MTS | **total** | **16,156 of 104,574 (15.4%)** |

## Reading the numbers

- `core/transport.ts` and `core/run-program.ts` are chunk members with **0
  retained bytes**. They are reachable only through the dead
  `LYNX_COMPILED_PROGRAM_APPLICATION` branch in `root.ts`, and minification
  removes them completely. `delta-shadow.ts` leaves 16 bytes. The ratchet still
  lists them because a module identifier in the chunk is the stable signal; the
  byte column tells you which entries are only nominal.
- The real cost is `universal-core.ts` (hooks, the owner record, and the
  `createUniversalHookScope` stand-in root), `universal-template-program.ts` (the
  encoder and `*FromWire` on the compiled-program hot path, plus the
  `universalPlan` runtime lowering fallback), and `universal-kernel.ts`. These go
  away with K1, K2b and K3 in the plan.
- `universal-core.ts` retains more in the first fixture (32.9 KB compared with
  21.8 KB) probably because that fixture uses more hooks. I did not break this down further.
- The thread-function MTS carries 16 KB of the General `main-renderer.ts`
  through `main-worklets.ts`. That is the `main-renderer.ts` entry in P0.2.
- `universal-native.ts` shows up only in the first fixture, at 268 bytes.
  User hooks come from universal-core in both fixtures. My guess is that
  whether the module stays depends on what the `export *` facade leaves after
  concatenation. I did not verify this.
