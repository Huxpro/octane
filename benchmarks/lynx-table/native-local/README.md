# native-local: the table on one local simulator

Drives the same `main.lynx.bundle` of every framework inside the stock Lynx
Explorer on a local Android emulator or iOS simulator, with real OS touches, and
times each operation from **the engine's own log lines**. No framework receipt,
DevTool session or bundle patch is involved, so upstream Octane (which emits no
receipt) is measured with exactly the same ruler as everyone else.

|                                              | start                                   | end                                     |
| -------------------------------------------- | --------------------------------------- | --------------------------------------- |
| every op except `select`                     | `SendPageEvent TouchEvent: tap`         | last `[Layout] layout finish`           |
| `select` (changes a class, causes no layout) | same                                    | last `OnPatchFinishForFiber WithPatch!` |
| startup (rows painted at mount)              | `start TemplateAssembler::LoadTemplate` | last `layout finish`                    |

`analyze.mjs --boundary touch` moves the start to the raw touch, which is what
#383's September matrix used; on iOS that includes the finger-down time.
`--boundary first` ends at the _first_ patch (Vapor flushes twice for one
select), and `--boundary ack` reads the frameworks' own commit receipts.

## Rerun the whole campaign with one command

> **`campaign.mjs` has never been run end to end.** It encodes exactly the
> builds, peers and round counts of `results/2026-12-20`, which were produced by
> calling `run.mjs` and `memory.mjs` plan by plan, but the wrapper itself is
> untested: run `--quick` first and expect to fix paths. Before the first run,
> iOS also needs the simulator touch helper built (Owl external memory
> `ios-sim-touch-driver`); Explorer and the peer bundles are downloaded and
> digest-checked by the script.

```bash
# on a leased device (Owl: inside `owl device run --`)
node campaign.mjs --platform android --out results/<date>-android [--upstream <octanejs/octane checkout>]
node campaign.mjs --platform ios --helper <touch-helper> --out results/<date>-ios [--upstream …]
# compare with the committed baseline
node analyze.mjs results/<date>-android/android-ops.ndjson \
  --baseline results/2026-12-20/android-ops.summary.json
```

`campaign.mjs` installs Lynx Explorer 4.1.0 (pinned by sha256), checks out the
peer bundles at Huxpro/lynx-js-framework-benchmark `00d27aa` (PR #73), builds our
`ord`, `et` and `rc` bundles from this checkout, writes `manifest.json` (commits,
dirty flag, every bundle digest) and runs the baseline's plans and round counts.
`--quick` is a two-round `ops` smoke check, `--plans ops,startup` a subset.

Two runs never pair session by session, so `--baseline` compares **ours/peer**
between runs: the peer bundles are byte-identical, so they absorb device and host
drift. A cell has moved only when the two ratio CIs do not overlap; the peer ms
column shows whether the host itself got slower.

## Run a single plan

```bash
# bundles: ours from scripts/build-app.mjs, peers from
# Huxpro/lynx-js-framework-benchmark entries/<id>/dist/rows-<n>/main.lynx.bundle
adb install -r LynxExplorer-noasan-release.apk   # lynx-family/lynx release 4.1.0
node run.mjs --platform android --plan ops --rounds 15 --out ops.ndjson \
  --cell ord=…/main.lynx.bundle --cell aa=…/main.lynx.bundle --cell vapor=…
node analyze.mjs ops.ndjson --json ops.json
node memory.mjs --platform ios --mode large --helper <touch-helper> --out mem.ndjson --cell …
node --test lib.test.mjs
```

iOS needs `OWL_IOS_UDID` and a JSON-RPC touch helper (`attach`, `tap`,
`screenshot`), because `simctl` cannot tap. `--jsc-jit 0` requests JavaScriptCore's
JIT off (the engine mode a shipping iPhone app gets) via
`SIMCTL_CHILD_JSC_useJIT=0`; whether JSC honours it is unverified.

Results and what is valid in them: [`results/2026-12-20`](results/2026-12-20/README.md).

## Reading the numbers

- A **session** is one cold process. Its value for a cell is the median of the
  taps inside it; the confidence interval resamples rounds, never taps.
- Always include the `aa` arm: our own bundle under a second label. Its interval
  is the noise floor, and a ratio that does not clear it says nothing.
- A session whose tap count, end markers or process did not survive is written
  with `ok: false` and listed by `analyze.mjs`; it is never dropped silently.
- These are simulator numbers on a desktop CPU. They rank frameworks on one
  machine; they are not phone milliseconds, not a low-end device, and (with the
  JIT on) not an iPhone's JavaScript engine.
- Vapor flushes one `select` as two patches (one per changed row) and its
  receipt fires after the first, so `--boundary ack` and `first` credit Vapor
  with half the work; the default boundary waits for the last patch.
- At 10,000 rows Android Explorer aborts with `global reference table overflow
(max=51200)` for every framework that creates a native view per element; only
  the element-template arm survives. Those sessions are recorded as failures.
