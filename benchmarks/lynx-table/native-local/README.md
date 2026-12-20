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

## Run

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
`screenshot`), because `simctl` cannot tap. `--jsc-jit 0` turns JavaScriptCore's
JIT off in the simulator, which is the engine mode a shipping iPhone app gets.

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
