# Optimal Lynx 路线图（#372）现状核实

核实日期 2026-12-20。对象是集成分支 `integration/optimal-lynx-candidate`（PR #413）的 head
`4e67fa04a`，以及它和当前 `new-lynx`（`c2889216`，已含 #418）合并后的树。本文所有 `file:line`
都指 `4e67fa04a` 上的行号。

只核实仓库内能核实的东西：源码、编译产物、测试、构建选择结果、机制计数。设备上的数字不在范围内，
涉及设备的结论只转述仓库里已有的报告，并标明「仅报告」。issue 的 OPEN/CLOSED 没有当作证据。

复现方法和原始数据在 [`r5-probe.md`](./r5-probe.md) 和文末「复现」一节。

## 1. 结论

### 1.1 和 issue 里的说法不一样的地方

1. **「普通应用」的范围比 issue 里写的窄得多。** 专用路径（Block core + `compiled-program`）只在
   同时满足三个条件时才被默认构建选中：one-shot production 构建；整个 entry 的每个模块都通过
   eligibility 证明；模板里没有 `main-thread:*` 属性和 portal。其中 eligibility 不接受
   **跨模块 import 的组件**：把行组件挪到另一个 `.tsrx` 文件，production 默认构建就整体回到
   Universal core + `general` application。这一条我用真实 Rspeedy 构建验证过（§2.2）。
2. **默认的 dev / watch / HMR 构建走 Universal。** 里程碑 1 和 R4 的验收写的是「正常开发与生产
   构建均能执行」，现在默认只有 production 做到。dev 下显式写 `core: 'block'` 会得到 Block core 和
   带 `compiler-program-ir` 的 background renderer（`plugin.js:189-190`，`program-coverage.js:1486`
   的显式分支不看 production），再加 `hmr: false` 才会编出 dirty replay
   （`compile-universal.js:4029-4037` 只在 hmr / profile 时拒绝）；application 仍是 `general`。
   所以默认配置下，#397、#398、#404 这一类「replay 漏了重算」的 bug 在开发时碰不到。
3. **回退是静默的。** 自动选择落到 Universal 时不打印任何东西，原因只写在 main-thread asset 的
   `info` 里。#372 要求的「诊断 + 整 root 的显式兼容选择」只对 `experimentalElementTemplate`
   做了（#405）。
4. **R5 的印象需要修正：重跑的是 root 组件的函数体，不是整个应用。** 对 benchmark 形状的 App，
   每次 `setState` 都重跑一次 `App` 函数体；但行不重跑（select 只重跑 2 行，update10th 只重跑
   100 行）。反过来，issue 没提到的两类写法代价大得多：inline host 行、以及行 prop 里有一次调用或
   成员读取时，任何一次无关的标量更新都会对全部 N 行重新求值（§4）。
5. **「最终 BTS 图没有 Universal」在模块级不成立；去掉多少代码没测，也没有测试守着。** production
   Block 构建的 chunk 里仍然有 `core/transport.ts`、`core/delta-shadow.ts`、`core/protocol.ts`、
   `core/run-program.ts` 这几个模块（经 `root.ts` 的死分支可达），以及 `octane/src/universal-core.ts`
   （后者按 R2 的设计必然在：`block-component.ts` 从它取 `createUniversalHookScope`）。这是模块
   identifier 列表，不是 tree-shaking / DCE 之后剩下的代码；剩下多少我没测，也没有断言
   （§3 R10）。`host-driver.ts`、`main-renderer.ts`、`client-driver.ts` 确实不在。
6. **仓库里的 R11 报告已经过时。** `docs/reports/lynx-issue383-final-qualification/README.md`
   还写着「candidate creation is materially slower and becomes DNF at 10k」，而 #372/#383 评论里
   2026-09-30 的设备数据是 create 0.58–0.85× ReactLynx。两者都还是 NO-GO，但依据不同，报告没有回填。

### 1.2 R1–R11 一览

「已落地」指机制在 `4e67fa04a` 上存在并有测试；不代表 issue 的验收全部满足。

| 项 | 结论 | 一句话 | 主要缺口 |
| --- | --- | --- | --- |
| R1 #373 | 部分 | 双侧独立发码、ABI 校验都有；但 IR 是从 Universal plan 派生的，不是 sibling lowering | IR 里没有依赖/纯度信息；BTS 仍带运行时 Universal plan lowering 作为 fallback |
| R2 #374 | 已落地 | page / keyed row / hole 里的子组件各有独立 hook scope，attempt/commit/abort 分离 | scope 实现仍在 `universal-core.ts` 里，不是抽出的 kernel |
| R3 #375 | 已落地（限 compiled-program） | slot 更新是 `[instance, slot, value]` 三元 SET 帧直达生成的 setter | Block + `general` 组合仍走完整 props `update` → `delta-shadow` 反推 |
| R4 #376 | 部分 | production + 单模块 eligible 应用全链路走专用路径，有编译产物驱动的端到端测试 | dev 构建不走；多模块应用不走；没有测试执行过插件产出的 bundle |
| R5 #377 | 部分 | 行级已经稀疏；组件级 replay 是 all-or-nothing 的窄证明 | 见 §4 |
| R6 #378 | 部分 | Block 上结构/context/Suspense/Activity/transition 都有实现 | 跨模块组件、fragment、renderable hole、`lazy` 不 eligible；双 backend 语义矩阵只覆盖 3 个 fixture |
| R7 #379 | 部分 | compact store 的 native list、background ref、thread function 都有 | `main-thread:*` 被选择器挡在 compiled-program 之外；native list 让整个 root 的 IFR 延后；回收 cell 上的命令式写入不重置 |
| R8 #380 | 部分 | 提交仍严格串行（in-flight 窗口 = 1），但等 ACK 时会预计算标量 dirty draft | 没有 >1 的窗口；Block root 没有 stale/重复/乱序 ACK 的测试 |
| R9 #381 | 部分 | run 只保留 resident 节点；list/ET 有 recycle pool | 每实例 record 仍 eager 创建；clear 是逐实例循环 |
| R10 #382 | 部分 | packed consumer 的 dev/prod 构建在 CI 里；显式 core 选择有 | 专用化全部限 one-shot production；无 Universal 可达性断言；回退无诊断 |
| R11 #383 | 没做 | 默认没切，旧路径没退；报告结论 NO-GO（仅报告） | iOS、内存/GC、低端机、bytecode、peer 对比 |
| #416 | 没做 | 只有提案 | 见 §4.4，建议并入 R5 的一个更一般的 PR |
| #291 / #58 | — | 历史验收和旧路线，#372 已声明由 R11 / 本路线承接 | 不单独核实 |

### 1.3 我不放心的地方

- **默认的 dev 和 prod 跑的是两套 core、两套更新发现。** 这是目前最大的工程风险，比任何单项性能缺口都大。
- **replay 这类优化的正确性靠人工审出来。** 这批 fix PR 里有三个（#397、#398、#404）是同一类
  stale capture。继续放宽 replay 证明之前，应该先有「replay ≡ 完整重跑」的机械对拍（§4.4 的 PR 1）。
- **Block 路径的端到端测试没有用产品的模块集合。** `compiled-program-product-application.test.ts`
  mock 了 `application-selection`，直接调 `compile()`，BTS 用的是 general 的 `client-driver.ts`。
  从插件构建出的 bundle 没有被任何测试执行过。
- **我没有核实的**：设备数据；被 tree-shake 后实际留在 bundle 里的 Universal 代码量；Block +
  `general` 下 native list 的端到端覆盖；Block core 的 HMR 运行时行为。

## 2. 里程碑 1：默认构建走哪条路径

### 2.1 选择逻辑

- 选择发生在 Rspack `finishMake`，由 `LynxProgramCoveragePlugin` 做
  （`packages/rspeedy-plugin-octane/src/program-coverage.js:1855`）。
- `oneShotProduction`（`:117-121`）= `mode === 'production'` 且不是 watch。它是全部六个专用化决定的
  前置条件（`:1449`、`:1496`、`:1588`、`:1674`、`:1726`、`:1781`）。
- background core：`decideBackgroundCore`（`:1476-1508`）。显式 `core` 直接采用且 `reasons: []`；
  自动模式要求 one-shot production + 每个 entry eligible，否则 `'universal'`。
- application：`decideApplication`（`:1439-1474`）。要求 one-shot production + core 是 block +
  每个 entry 通过 `evaluateLynxCompiledProgramEligibility`（`:1350-1403`），后者拒绝任何
  `main-thread:*` 属性和 portal。显式 `core: 'block'` 不能绕过这一条。
- 选中后通过 `NormalModuleReplacementPlugin` 换掉六个 seam 模块
  （`application-selection.js:23-48`、`background-core.js:5-18`），并把 background 模块用
  `lynxBlockRspeedyBackgroundRenderers` 重编（`program-coverage.js:2030-2045`）。
- 初始和回退状态都是 `'universal'` / `'general'`（`:1881`、`:1903-1915`）。

### 2.2 实测：四种组合的选择结果

真实 `rspeedy.build()`，`pluginOctane()` 不带 `core`，复用 `build.test.ts` 的
`collectCoreSelections`。两个 fixture 只差一点：行组件 `SplitRow` 和 `App` 在同一个文件，还是在
另一个 `.tsrx` 里被 import。

| 应用 | 构建 | core | application | reasons |
| --- | --- | --- | --- | --- |
| 行组件同文件 | production | `block` | `compiled-program` | — |
| 行组件同文件 | development | `universal` | `general` | `automatic-selection-requires-one-shot-production` |
| 行组件在另一文件 | production | `universal` | `general` | `entry-ineligible` |
| 行组件在另一文件 | development | `universal` | `general` | 上面两条都有 |

原因在编译器的 requirement collector：非本模块的组件元素记为 `kind: 'component'`
（`packages/octane/src/compiler/compile-universal.js:2635-2644`），keyed row 记为
`'external-component'`（`:2490`），两者都不在 `LYNX_BLOCK_SUPPORT_MATRIX`
（`program-coverage.js:44-99`，`templateFeatures` 只有 `local-component`，`rowKinds` 只有
`inline-host` 和 `local-component`）。已有单元测试钉住这个行为
（`packages/rspeedy-plugin-octane/tests/program-coverage.test.ts:1240-1252`）。

### 2.3 eligible 的 production 应用：全链路

| 阶段 | 入口 | 是否经过 Universal host-plan |
| --- | --- | --- |
| IFR | `first-screen.compiled-program.ts:27-36` → `core/compiled-program-first-screen.ts:81` | 否。遇到 described host node 直接拒绝（`:75-79`） |
| adoption | 首个 RUN 帧对照 painted proof：`compiled-program-first-screen.ts:244-300`、`compiled-program-product-receiver.ts:541-608`、`compiled-program-store.ts:2155-2159` | 否。MTS 侧完成，没有 BTS presence/manifest 握手 |
| 早到的 tap | `native-event-receiver.ts:161-192`；`compiled-program-block-transport.ts:485-500` 在 `commitPending` 时排队，ACK 后 flush | 否 |
| slot 更新 | `block-core.ts:991-1001` → `block-delta-producer.ts:263-277` → `delta-protocol.ts:293-298` → `compiled-program-frame.ts:206-213` → `compiled-program-store.ts:1359-1369` → 生成的 `set` | 否 |
| keyed insert/move/remove | 同一 producer 的 run/move/remove 帧 | 否 |
| 卸载 | `root.ts:474-494` → `block-background.ts:513` → `compiled-program-product-receiver.ts:466-491` | 否 |

证据：

- 编译产物驱动的端到端测试：
  `packages/lynx/tests/compiled-program-product-application.test.ts:268`
  「runs IFR, adoption, an early tap, keyed updates, and unmount from one authored component」。
  它从 authored `.tsrx` 编两侧产物，断言 adoption 是 `['run','run']`、tap 被 hold、随后
  `set/remove/run/move`、最后卸载（`:352-399`）。
- 真实 production 构建的选择和模块集合：`packages/rspeedy-plugin-octane/tests/build.test.ts:604`。
  断言 `core.selected: 'block'`、`application.selected: 'compiled-program'`（`:828-836`），
  BTS 源码含 `lynxProgram as`、不含 `universalPlan as`（`:958-961`），bundle 里没有 general 通道名
  （`:945-948`），`client-driver.ts`、`main-renderer.ts`、`main-worklets.ts` 不在 chunk 里
  （`:903-917`）。
- 静态 import 图：`host-driver.ts` 只被 `main-thread-implementation.ts:35` import；
  `delta-shadow.ts` 只被 `core/transport.ts:29` import。compiled-program 的 MTS 图里两者都不可达。

保留意见：

- BTS 图里 `transport.ts` 等四个模块通过 `root.ts` 可达，只在
  `LYNX_COMPILED_PROGRAM_APPLICATION ? … : …` 的 false 分支被用到（`root.ts:303-304`、`:319-333`）。
  我把 `build.test.ts:604` 那次构建的 retained module 列表导了出来：这四个模块和
  `universal-core.ts`、`universal-kernel.ts`、`universal-template-program.ts`、
  `universal-native.ts` 都在 chunk 里。
- 用了 thread function 的 compiled-program 应用，MTS 会经 `main-worklets.ts:14` 把 2,902 行的
  general `main-renderer.ts` 带进来。

### 2.4 其余组合实际跑的是什么

| 情况 | BTS | MTS | 更新怎么传 |
| --- | --- | --- | --- |
| production，eligible，无 `main-thread:*` / portal | Block core + compiler program | compact receiver + resident program | SET/RUN/MOVE 帧 |
| production，eligible，有 `main-thread:*` 或 portal | Block core | `general`：`main-thread-implementation.ts` + `host-driver.ts` | 完整 props 的 `update` command（`block-core.ts:1002-1013`），经 `transport.ts` 的 `delta-shadow` 反推成 SET |
| production，不 eligible（多模块、`lazy`、fragment、renderable hole…） | Universal core | `general` | Universal host-plan |
| 任何 dev / watch | Universal core（显式 `core: 'block'` 时是 Block core） | `general` | 同上两行 |

第二行是 R3 明确要移出热路径的「host-command → delta-shadow 反向恢复」，它没有被删，只是不在第一行
的路径上。条件是 transport 是否带 `blockDeltaProducer`（`block-background.ts:167-174`）。

## 3. 逐项核实

### R1（#373）共享 IR 与双侧 backend：部分

- IR 定义：`packages/lynx/src/compiler/ir.ts:38-53`，字段是
  `version, wire, resident, values, events, ranges, refs, addressable`。
- **派生方式**：`deriveLynxProgramIR(plan: UniversalHostPlan)`
  （`packages/lynx/src/compiler/derive-program.ts:301-311`）在编译期直接调运行时的
  `compileUniversalHostProgram` → `universalTemplateProgramWithoutRanges` →
  `prepareUniversalTemplateProgram`。文件头自己写着「this cannot drift from the runtime lowering,
  because it _is_ the runtime lowering」（`:33-34`）。所以 #373 说的「不把类型信息先擦成通用洞再
  运行时恢复」「独立 lowering」没有做：两侧发码独立，但共同的事实来源是 Universal plan。
- BTS 发码：有 `compiler-program-ir` capability 且 plan eligible 时发
  `lynxProgram('lynx', {version, address, wire, values, events, ranges, refs?})`
  （`compile-universal.js:6487-6537`），否则同一模块内退回 `universalPlan(...)`
  （`:6539-6556`）。fallback plan 在运行时由 Block core 调 `compileUniversalHostProgram` lowering
  （`block-component.ts:1754`、`:4134`）。
- ABI：常量 `packages/lynx/src/core/program-abi.ts:2`；BTS 校验
  `core/compiler-program.ts:138`；MTS compact 校验 `main-renderer.compiled-program.ts:223`
  （#403 加的）；MTS general `main-renderer.ts:349`。
- 不 addressable 的形状：`lynxTemplateEligible`（`compile-universal.js:5742-5759`）拒绝 spread、
  静态非空 `ref`、`key`/`children` prop、静态事件 prop；`deriveLynxProgramIR` 在 ref reduction
  失败、range 没有 host parent、root 是带 range 的 `list-item`、emitter 拒绝时返回 null。
- R5 需要的依赖/纯度信息**不在 IR 里**，挂在旁边的
  `lynxProgramValue(program, values, computations)` 上
  （`core/compiler-program.ts:50-90`，`purity: 'pure' | 'descriptor-pure' | 'unknown'`）。
- 测试：`packages/octane/tests/compiler/lynx-main-thread-program.test.ts`、
  `packages/lynx/tests/main-thread-emit.test.ts`、`main-thread-derive.test.ts`。

还差：IR 层的依赖信息（R5 的 PR 2 需要）；一份 source → 两侧 code 的具体示例（`docs/lynx-program-ir.md`
里是示意，不是实际输出）；「编译顺序 / worker / cache 不导致错配」我没找到专门的测试，只有两层
address 的 cross-check（`rspack-plugin-octane/src/program-addresses.js`）。

### R2（#374）最小组件 scope：已落地

- page scope：`block-component.ts:1181`；keyed row scope：`:1639`，由
  `LYNX_BLOCK_SCOPED_ROWS` 和 `componentMayNeedHookScope`（`:241-246`）控制，hook-free 组件不建
  scope（`:1174-1180`）。
- draft / commit / abort：`context.afterCommit(() => cells.commit(...))`（`:928-939`）、
  `context.afterAbort(...)`（`:1682-1686`）；host 侧 `block-core.ts:1249`、`:1260`、`:1275`。
- 行 scope 的销毁：`disposeDepartedRowScopes`（`:2043-2063`）。
- 实测（§4.1 的 D、E）：行内 `setState` 只重跑那一行，hole 里的子组件 `setState` 只重跑子组件，
  root 都不重跑。
- Block 路径从 `octane/universal/native` 取的值 import 只有 hook scope 和三个 effect hook
  （`block-component.ts:88-98`），没有 `createUniversalRoot`、host records。但
  `createUniversalHookScope` 定义在 15k 行的 `universal-core.ts:6441`，不在
  `universal-kernel.ts`。

还差：#374 要的「抽出 host-independent 的 owner/attempt/scheduler/commit services」没有做成独立
模块；「无状态模板不付 scope 成本」有机制但没有计数断言。

### R3（#375）slot / range delta：已落地，限 compiled-program

- 路径见 §2.3。producer 在 attempt 内按 instance/slot 合并写
  （`block-delta-producer.ts:263-277`），flush 出的 batch `commands: []`，真正的帧是
  `encodeLynxDeltaMessage`（`:312-327`）。
- 实测（§4.1）：标量更新的帧大小不随行数变化，10 行和 1000 行都是 94 字节；select 一次 98–147
  字节。
- 测试：`block-delta-producer.test.ts`、`compiled-program-block-transport.test.ts`、
  `compiled-program-frame.test.ts`、`delta-protocol.test.ts`。

还差：§2.4 第二行那条路径；#375 的「多 live runs/segments 的紧凑 ACK 表示」我没有单独核实。

### R4（#376）普通应用闭环：部分

已做到的见 §2.3。没做到的：

- dev 构建（验收第 1 条）。
- 多模块应用（§2.2）。
- 「同时报 first paint、background ready、adoption、first interaction 的观察边界」是设备项，
  issue 评论自己也说没做完。
- 没有测试执行插件构建出的 compiled-program bundle。
  `packages/rspeedy-plugin-octane/tests/browser/web-host.test.ts:206` 跑的是 general。

### R5（#377、#416）更新发现：部分

见 §4。

### R6（#378）结构、context、异步生命周期：部分

Block 上的实现（都在 `lynxBlockProgramForComponent`，`block-component.ts:839`）：

| 语义 | 位置 |
| --- | --- |
| nested range | `applyNestedRangeRender` `:1905` |
| `@if` / `@switch`、component hole | `renderBranchRange` `:2731` |
| context provider | `:1044-1048`，读 `readSemanticContext` `:403` |
| `@try` / Suspense | `renderTryRange` `:3145` |
| Activity | `:1038-1041`、`:2785` |
| portal | `renderPortalRange` `:2997` |
| memo | `keyedRowComponent` `:224`（#417） |

不 eligible、因此整个 entry 回 Universal 的写法（collector 在
`compile-universal.js:2715`）：

- 跨模块 / 动态 / 被重新赋值的组件元素：`component`（`:2640`）、`external-component` /
  `dynamic-component` 行（`:2482-2490`）。
- `fragment`（`:2615-2616`）、非文本的 `{expr}` 即 `renderable-hole`（`:2746-2750`）、Block program
  root host 上的事件 `program-root-event`（`:2701`）。
- matrix 的 26 个 runtime name 以外的任何 `octane` import（`program-coverage.js:1187-1192`）：
  `lazy`、`ViewTransition`、`Suspense` / `ErrorBoundary` 组件、`createElement`、`Children`、
  `useFormStatus` 等。
- 任何 opaque 的 runtime 访问（namespace export、`export *`、动态 `import('octane')`）。

语义矩阵：`docs/lynx-block-semantics.md` 和 `LYNX_BLOCK_SUPPORT_MATRIX` 一致，但「同一 fixture 过
两个 backend」只覆盖了一个 authored fixture 文件里的 3 个 fixture
（`block-component.test.ts:128-132`），加上 5 个手写的 parity 测试。portal、transition、`@empty`、
render prop、`useSyncExternalStore`、optimistic/action state、host ref 没有 Universal 对照列。

显式 `core: 'block'` 遇到不支持的写法不是构建错误，是运行时 `refuse()`
（`block-component.ts:341`）。

### R7（#379）native list、refs、worklets：部分

- native list 在 compact store 里：`compiled-program-store.ts:120`（`recyclePools`）、
  `materializeListItem` `:848`。没用到时整个 feature 模块被换成 `no-native-list` 变体
  （`program-coverage.js:1702-1755`）。
- **IFR 限制**：root 里只要有 native list，整个 root 的 first screen 都延后到第一个 compact 帧
  （`compiled-program-first-screen.ts:86-90`），不是只延后 list。
- background `ref={}`：`core/compact-host-refs.ts`，matrix 里是 `host-ref`。
- thread function（`runOnMainThread` / `runOnBackground`）在 compiled-program 上可用，只是让
  feature 模块保持 `full`（`program-coverage.js:1652`、`:1691`）。
- **`main-thread:*`**：collector 把所有 `main-thread:` 开头的属性记进 `mainThreadProps`
  （`compile-universal.js:2757-2758`），选择器全部拒绝（`program-coverage.js:1366-1378`，#399）。
  compact runtime 里其实有处理 `main-thread:` 事件和 `main-thread:ref` 的代码和测试
  （`core/compiled-program-worklets.ts:21-33`、
  `tests/_fixtures/compiled-program-worklet-product.lynx.tsrx`），但从 production 选择器到不了。
  `program-coverage.js:1346-1349` 的 docblock 还写着 compact product「owns worklet/ref state」，
  和紧接着的拒绝相矛盾。
- Element Template backend 构建期拒绝 refs、native list、`main-thread:*`
  （`packages/rspeedy-plugin-octane/src/application.js:149-152`）。
- 回收 cell 上的命令式写入（`setStyleProperty` / `setAttribute`）在 rebind 时不重置：
  `compiled-program-store.ts:948-961` 只重写声明的 slot、事件 token 和 `hidden`。#414 是文档，
  不在 #413 里。

### R8（#380）ACK 与提交边界：部分

- 仍然串行：`block-background.ts:385-394`，`renderQueue.then(async () => { …; work(); …; await
  commitAccepted(); })`，注释写着「one render at a time, one commit in flight at a time」。
- 但不是「只有正确性修复」：等 ACK 期间会预计算标量 dirty draft。
  `schedulePreparation`（`block-background.ts:356-365`）→ `scheduleDirtyPreparation`
  （`block-component.ts:1285-1305`）→ `prepareDirtyComputations`（`:3963-3976`）。draft 只有在
  generation 没变时才被采用（`:1338-1346`）。只覆盖标量 dirty computation，不提前发帧。
- 合并：`queueStateRender` 在 `renderQueued` 期间把写折进 `dirtySlots` 并计数
  （`:1308-1317`）。
- 测试：`block-component.test.ts:1284` 断言
  `{merges: 1, preparations: 2, preparationsWhileAck: 2, roundTrips: 2}`（`:1347-1359`）；
  `:1463`、`:1524` 覆盖 teardown 和 in-flight unmount；
  `compiled-program-block-transport.test.ts:906` 覆盖 reject + retry。

还差：>1 的 in-flight 窗口或明确的「不需要」的论证；显式的 sent version；Block root 的
stale / 重复 / 乱序 ACK 测试（guard 在 `block-root.ts:587-611`，但只找到 stale event 的测试
`block-root.test.ts:531`）。

### R9（#381）原生创建、存储、teardown：部分

- run 只保留 resident 节点：`compactResidentNodes`（`compiled-program-store.ts:402-416`），但数组
  仍按 `stride * count` 开。
- 每实例 record 在循环里 eager 创建（`:2017-2031`）。
- clear：`while (range.head !== null) removeInstance(...)`（`:2118-2124`），Element Template store
  同样（`element-template-program-store.ts:743-747`）。
- Element Template 的容量上限：`element-template-native-budget.ts:18-20`
  （pending 8,192 / resident instances 32,768 / resident native nodes 40,960，错误码 OL512），
  #408 之后只在 Android 上强制。
- #418（已在 `new-lynx`，不在 #413）压缩了稀疏 slot 的 set run。

### R10（#382）生产工具链：部分

- packed consumer 测试在 CI 的 `heavy_node_integration` 里跑
  （`.github/workflows/ci.yml:667-677`），构建 production auto、block-eligible、native-list、lazy、
  显式 universal、development + HMR、两种模式的 block
  （`packages/rspeedy-plugin-octane/tests/packed-consumer.test.ts:231-430`）。只构建和解码，
  不执行。
- `lazy` 不在 matrix 里；lazy 应用回 Universal，lazy chunk 在那条路径上照常产出
  （`build.test.ts:1949-1996`）。
- HMR：`dirtyComponentCandidate` 在 `state.hmr || state.profile` 时直接返回 null
  （`compile-universal.js:4029-4037`）。Block core 的 hot update 运行时行为没有测试。
- 可达性证明：`build.test.ts:180-202` 的 probe 是「模块是否在某个 chunk 里」，不是 export 级
  可达性。断言的缺席列表（`:903-917`）不含 `core/transport.ts`、`core/delta-shadow.ts`、
  `core/protocol.ts`、`core/run-program.ts`、`universal-core.ts`。
- 自动回退没有任何输出：`packages/rspeedy-plugin-octane/src/` 里没有
  `compilation.warnings` / logger / console 调用。

### R11（#383）原生验收与默认切换：没做

- `pluginOctane()` 不带参数时 `core` 是 `undefined`，即自动（`plugin.js:181-184`）；dev 一律
  Universal；`host-driver.ts` 仍是 general 路径的 MTS。
- 报告结论 NO-GO，gate 表在
  `docs/reports/lynx-issue383-final-qualification/README.md:293-309`。**仅报告**：evidence 目录下
  13 个文件全部是 `android-*`，最新 `recordedAt` 是 2026-09-25。iOS 标为 externally blocked。
- CI 里的「Smoke Lynx stage instruments」gate 是 `--max-unmatched-share 0.4`
  （`ci.yml:753-758`），#413 正文说它有 1–2 个点的余量，第一次跑挂过。

## 4. R5 专题：一次更新到底重跑多少

### 4.1 计数

方法：在 `*.block.lynx.tsrx` fixture 里写 10 个小应用，用 `vitest.config.js` 里和 production
background 层相同的编译配置（`compiler-program-ir`、无 HMR、无 profile）编译，挂到 Block core 上，
每次 tap 之后读四个计数。`app` / `row` / `child` 是组件函数体的执行次数；`@for body` 是
`list.render(item, index)` 的调用次数；`scan` / `full` 是 `renderRange` 里对齐扫描和保守循环的迭代
次数（后两类是我在临时 worktree 里给 `block-component.ts` 加的 6 行计数，patch 在附录）。

下表是 N = 1000 行的结果。N = 10 时各计数要么相同、要么按 N 等比例缩小。

| 应用形状 | 操作 | `app` | `row` | `@for body` | `scan` | `full` | 帧字节 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A：setup 只有 `useState` + 纯表达式 | 标量 | **0** | — | — | — | — | 94 |
| B：A 加一个 `useCallback` | 标量 | **1** | — | — | — | — | 94 |
| B2：A 加一次 `props.rows.length` | 标量 | **1** | — | — | — | — | 99 |
| C：benchmark 形状（`useCallback` handler + hook-free 行组件） | 无关标量 | 1 | 0 | 0 | 0 | 0 | 94 |
| | select（第 2 次） | 1 | 2 | 2 | 0 | 0 | 147 |
| | update10th | 1 | 100 | 100 | 1000 | 0 | 5,697 |
| | swap | 1 | 0 | 0 | 1002 | 0 | 138 |
| | remove 一行 | 1 | 0 | 0 | 999 | 0 | 162 |
| | append 一行 | 1 | 1 | 1 | 0 | 1000 | 390 |
| C2：C 的 setup 改成纯的 | 无关标量 / select | **0** | 0 / 2 | 0 / 2 | 0 | 0 | 94 / 145 |
| F：C，但行多一个 prop `label={fmt(row)}` | 无关标量 | 1 | 0 | **1000** | 0 | **1000** | 94 |
| | select | 1 | 2 | **1000** | 0 | **1000** | 145 |
| G：C，但行是 inline host | 无关标量 | 1 | — | **1000** | 0 | **1000** | 94 |
| | select | 1 | — | **1000** | 0 | **1000** | 145 |
| D：行有自己的 `useState` | 父级标量 | 1 | 0 | 0 | 0 | 0 | 94 |
| | 行内 tap | 0 | 1 | 0 | 0 | 0 | 95 |
| D3：D，但行多一个 prop `tag={props.tag}` | 父级标量 | 1 | **1000** | **1000** | 0 | **1000** | 94 |
| E：hole 里有状态的子组件 | 父级标量 | 1 | 子 0 | — | — | — | 94 |
| | 子组件 tap | 0 | 子 1 | — | — | — | 90 |

### 4.2 这些数字说明什么

- **更新的传递和应用是稀疏的**（R3 的部分）：所有情况下帧大小只和变化量有关。
- **root 组件体**：只有 A / C2 那种 setup 才 replay。证明在 `dirtyComponentCandidate`
  （`compile-universal.js:4029-4150`），条件是 setup 的每条语句都是 `const`，且要么是
  `useState` / `useLinkedState` / `useReducer`，要么是 `dirtyPureExpression`（`:3965-4010`：
  字面量、标识符、模板串、一元/二元/条件、数组/对象字面量、函数表达式；**没有调用，没有成员
  读取**）。另外 `hooks.length !== sources.length` 就整体放弃（`:4122-4128`），所以组件里只要有
  一个 `useCallback` / `useRef` / `useMemo` / `useEffect` / `useContext`，**所有** state slot 都
  不 replay。这是 all-or-nothing，不是按 state 分的。
- **行**：稀疏性来自 `renderRange` 里一组按模式匹配的 fast path（`block-component.ts`）：
  - `componentRows` 身份元组相同 → 整个 range 跳过（`:2205-2222`）；
  - `keyedSelection` 只变了选中 key → 只重渲染前后两行（`:2246-2290`）；
  - 同 key 对齐的新数组 → 扫一遍 identity，只重渲染 identity 变了的行（`:2300-2395`）；
  - 两行对换、纯删除子序列（`:2396-2535`）。

  这些路径的共同前提是编译器给 `@for` 体发了 `componentRows` / `keyedSelection` 证明，且
  `!state.hasScopedRows && state.nested === null`。`@for` 体里出现一次调用、成员读取，或者行是
  inline host，证明就不发，落到保守路径：每次父组件重跑都对全部 N 行求值 `@for` 体、建一个 N 项的
  `Map`。保守路径上的 bailout 还要求 `prior.scope === null`（`:2634-2641`），所以 D3 里 1000 个
  有 hook 的行全部重跑。
- **append** 走保守循环（`full = 1000`），但只调 1 次 `@for` 体。这符合 #377「结构变化有明确
  发现成本」的说法，不算缺口。

对「我读 issue 的印象是整个 App 重跑」的回答：对 benchmark 那个 App，`App` 函数体每次都重跑
（#416 的描述是对的），行不重跑。但 benchmark 的行恰好是最有利的形状（hook-free 行组件、prop 全是
直接标识符）。换成 F / G / D3 这些同样常见的写法，一次无关的标量更新是 O(N)。

另外一个和框架无关的观察：benchmark 的 `App` 每次重跑都执行
`idsRef.current = rows.map((r) => r.id)`（`benchmarks/lynx-table/app/src/App.lynx.tsrx:335`），
select 一次就是一次 1000 元素的 `map`。#416 量到的 ≈0.4 ms App body 里有一部分是它。

### 4.3 缺口有多大

现在的结构是「一个组件级的窄证明 + 一组 range 级的模式匹配」，不是 #377 说的
「state/props → 计算 → binding/range 的调度」。数据结构其实已经是对的：编译器发的
computation 描述符带 `sources`（state getter）和 `slots`，运行时按 source 索引
（`block-component.ts:3791-3835`）。缺的是三件事，按收益排序：

1. **按 state 切 setup，而不是整组件 all-or-nothing。** 现在 B 和 A 的区别只是一个和 `count`
   无关的 `useCallback`，就让 `count` 的更新重跑整个组件。
2. **range 的证明覆盖 inline host 行，以及「行 prop 里有不依赖脏 state 的调用/成员读取」。**
3. **dev / HMR / profile 下完全没有 replay**，连同 Block core 本身（R10 的缺口，但 R5 的正确性
   风险主要来自这里）。

工作量的量级：编译器侧的证明和发码约 260 行（`:4029-4265`），运行时侧 select / apply / prepare
约 200 行（`:3791-3976`），`renderRange` 约 700 行。第 1 件主要是编译器；第 2 件要动
`renderRange`，那是最难 review 的一块。

### 4.4 建议的 PR 切分

每个 PR 都能单独 review 和回滚，顺序即依赖。

1. **`test(lynx)`: 更新发现的计数基线 + replay 对拍。** 不改行为。
   - 把 §4.1 的 fixture 和表作为测试落进 `packages/lynx/tests`，计数走已有的
     `__OCTANE_LYNX_PROFILE__` profile（`core/profiling.ts`），加三个计数：组件体执行、`@for` 体
     调用、range 迭代。#377 的验收「增加无关 rows/slots 后计数不随之增长」从此是机器检查的。
   - 给 Block core 加一个仅测试用的开关强制 `renderAgain`，对每个 `*.block.lynx.tsrx` fixture 的
     每一步比较「replay」和「完整重跑」的 painted tree、handle journal、event journal。
     #397 / #398 / #404 那类 bug 以后由它抓。
2. **`perf(compiler)`: 让与脏 state 无关的 hook 不再挡住 replay。** 证明：一条 setup 语句如果
   （传递地）不读 state `S`，并且是 `useCallback` / `useMemo` / `useRef` / 带显式或推断 deps 的
   effect，那么只有 `S` 变时跳过它和重跑它不可区分。依赖 `S` 的语句仍然必须是纯表达式。
   效果：B → `app = 0`；benchmark `App` 的 `count` 类更新 → 0。需要先核对
   `docs/differences-from-react.md` 里 deps 推断和 `null` deps（每次都跑）的语义，`null` deps 的
   effect 必须 decline。
3. **`perf(compiler)`: #416 作为第 2 步的特例落地。** 在第 2 步之后，#416 只剩两件事：
   render 阶段的 ref mirror 写（`r.current = S`）作为可 replay 的语句；`S` 的唯一结构性消费者是
   `keyedSelection`。C2 已经显示 selection 的 structural replay 在纯 setup 下是通的
   （`app = 0`、`row = 2`），所以不需要新的运行时路径。验收照 #416 的第 3 条做设备 A/B。
4. **`perf(lynx)`: inline host 行的 `componentRows` / `keyedSelection` 证明。** G → 无关标量
   `@for body = 0`，select = 2。只动编译器对 `@for` 体的证明和 `renderRange` 的入口条件，
   不加新的 fast path。
5. **`perf(lynx)`: `@for` 体里与脏 state 无关的调用 / 成员读取。** F / D3。两种做法：把这类表达式
   提到 range 的 deps 元组里按值比较；或者让保守路径对有 scope 的行也做 shallow-equal bailout。
   后一种改变「父重跑时有 hook 的子组件是否重跑」的可观察行为（每次都跑的 effect），需要
   @Huxpro 定语义，所以放最后。
6. **（R10 归属）dev 模式下可选的 Block core + replay。** 至少让 CI 和开发者能在 dev 构建里跑到
   production 的更新路径。不属于 R5，但第 2–5 步每放宽一次证明，这一条的必要性就高一分。

第 1 步做完之前不建议做第 2 步。

## 5. #413 head 复跑

环境：Linux 容器，Node 22.23.5，pnpm 11.15.1，4 核。

### 5.1 `4e67fa04a` 本身

| 命令 | 结果 |
| --- | --- |
| `pnpm sync` | exit 0，`git status --short` 为空 |
| `pnpm vitest run --project lynx` | 81 files / **1,239 passed** |
| `pnpm vitest run --project rspeedy-plugin` | 12 files / 143 passed，**1 failed**（环境原因，见下） |
| `pnpm vitest run --project octane packages/octane/tests/compiler packages/octane/tests/universal` | 64 files / **1,912 passed**，1 skipped |
| `pnpm --filter @octanejs/lynx typecheck` | exit 0 |
| `node --test benchmarks/lynx-table/stages/*.test.mjs` | **269 / 269**（补齐 pinned commit 之后，见下） |

和 #413 正文的出入：

- rspeedy-plugin 这里是 144 个测试，正文写 147；compiler + universal 这里是 1,912，正文写
  1,496 + 830。同一个 head，差异来自收集方式，我没有追到原因。没有失败被掩盖。
- rspeedy-plugin 的 1 个失败是
  `native-demo.test.ts > escalates cleanup for a detached descendant after its leader exits`。
  测试和被测脚本相对 `new-lynx` 没有改动。原因是这个容器的 PID 1 回收孤儿进程要约 2 秒，被
  SIGKILL 的进程在这期间是 zombie，`process.kill(pid, 0)` 仍然成功，而测试只等 100 ms。我单独
  复现了：`+10ms/+100ms/+500ms` 都是 `stat=Z ppid=1`，`+2000ms` 才消失。和候选分支无关。
- stage 测试第一次是 265 pass / 1 fail / 3 skip：容器是 shallow clone，测试 `git show` 的三个
  pinned commit（`e82160fc`、`7378d004`、`8938c126`）不在本地。`git fetch --depth 1` 取回后
  269 / 269。

输出尾部：

```text
### lynx: pnpm vitest run --project lynx
 Test Files  81 passed (81)
      Tests  1239 passed (1239)
   Duration  25.09s (transform 16.87s, setup 0ms, import 41.33s, tests 20.82s, environment 5ms)

### rspeedy-plugin
 FAIL  |rspeedy-plugin| packages/rspeedy-plugin-octane/tests/native-demo.test.ts > macOS Lynx Explorer native demo > escalates cleanup for a detached descendant after its leader exits
AssertionError: expected false to be true // Object.is equality
 ❯ packages/rspeedy-plugin-octane/tests/native-demo.test.ts:566:65
 Test Files  1 failed | 11 passed (12)
      Tests  1 failed | 143 passed (144)

### octane compiler + universal
 Test Files  64 passed (64)
      Tests  1912 passed | 1 skipped (1913)

### stages (after fetching the pinned commits)
# tests 269
# suites 18
# pass 269
# fail 0
# skipped 0
```

### 5.2 `4e67fa04a` 合并当前 `new-lynx`（含 #418）

#413 的 head 不包含 #418（`perf(lynx): compact sparse slot set runs`，13 个文件 +379 / −18）。
合并没有文本冲突（`compiled-program-store.ts` 自动合并）。在合并后的树上重跑同一组命令：

| 命令 | 结果 |
| --- | --- |
| `pnpm sync` | exit 0，无生成改动 |
| lynx | 81 files / **1,246 passed** |
| rspeedy-plugin | 143 passed，同一个环境失败 |
| octane compiler + universal | 1,912 passed，1 skipped |
| lynx typecheck | exit 0 |
| stages | 269 / 269 |

所以候选本身是绿的，和 live base 合并后也是绿的；但 #413 上记录的那次 27 项 CI 是在旧 base 上跑的。

### 5.3 CI 里的 MTS profile gate 在 `new-lynx` 上也会挂

本报告的 PR（#421）只加了两个 Markdown 文件，base 是 `c2889216`。它的第一次 CI 在
「Smoke Lynx stage instruments」失败：

```text
[mts] octane-profile @1000: 14.8 ms named over 130 samples, + 0.0 ms adoption, first tree adopt after 0 ms
[mts] octane-profile @1000: 10.7 ms named over 114 samples, + 0.0 ms adoption, first tree adopt after 0 ms
[mts] octane-profile @1000: 11.3 ms named over 112 samples, + 0.0 ms adoption, first tree adopt after 0 ms
Error: main-thread profile left 40.2% unmatched, above the 40.0% ceiling.
```

`test (24)` 和 `CI provenance` 两个汇总 job 随之失败，其余 23 项通过。这和 #413 正文记的那次
（42.7%）是同一个 gate：`--max-unmatched-share 0.4`（`.github/workflows/ci.yml:758`），判定在
`benchmarks/lynx-table/stages/mts-profile-coverage.mjs:49-52`，每次只取 3 个 rep 的中位数。
它在不含候选任何改动的 `new-lynx` 上就会越线，所以落地这批 PR 时它挂了不能说明候选有 regression，
通过了也不能说明没有。建议在开始按 §6 落地之前先把这个 gate 的余量或 rep 数调掉，否则 18 个 PR
每个都要赌一次。

## 6. 落地顺序

### 6.1 现状

| PR | base | 状态 |
| --- | --- | --- |
| #403 #404 #405 #406 #410 #397 #399 #417 | `new-lynx` | 各自 CI 绿（#405、#406 有被取消的重复 run），GitHub 显示可合并 |
| #395 | `new-lynx` | 49 commits，107 文件，+12,005 / −622；CI 绿；**现在**显示可合并 |
| #398 #400 #401 #402 #407 #408 #409 #411 #412 | `feat/optimal-lynx-app-adoption` | 各 1 个 commit（#408 是 2 个）；**没有单独跑过完整 CI**（只有 label workflow），唯一的 CI 证据是 #413 的合并结果；#401 仍是 draft |
| #414 #415 | `new-lynx` | 纯文档，不在 #413 里 |

#395 的 12k 行里，`packages/*/src` 只有约 +1,170 / −330；其余是 benchmark 脚本（+5,870）、R11
报告和 evidence（+2,040）、测试（+2,500）。也就是说专用路径的主体已经在 `new-lynx` 上，§2–§3 的
大部分结论对 `new-lynx` 同样成立；候选增加的是 hook 准入（matrix 版本 20 → 28）、replay 放宽、
Element Template 回收和这批修复。

### 6.2 本地模拟的结果

按 #413 列的顺序在本地逐个 `git merge --squash`：

1. 八个 base 是 `new-lynx` 的 PR 依次落地：全部干净。
2. 之后 #395：**5 个文件冲突**
   （`compile-universal.js`、`lynx-main-thread-program.test.ts`、`block-component.test.ts`、
   `compiled-program-renderer.test.ts`、`block-scoped-rows.block.lynx.tsrx`）。逐个对 #395 试合：
   #404 冲突 2 个文件，#410 冲突 2 个，#403 冲突 1 个（`compiled-program-renderer.test.ts`）；
   #405、#406、#397、#399、#417 不冲突。#413 的「Why」只提了 #404 和 #410。GitHub 现在显示 #395
   可合并，这三个里任何一个合并后就会变。
3. #395 被 squash 之后，九个 stacked PR 如果用「把 `new-lynx` merge 进来」的方式更新，**每一个都在
   同样的 5 个文件上冲突**（#412 是 9 个）：squash 之后 merge base 还是旧的 `new-lynx`。
4. 改成 `git rebase --onto new-lynx <旧的 #395 head>`（每个 stacked PR 只有 1–2 个自己的 commit）：
   七个干净，两个各有 1 处冲突：
   - #398：`compile-universal.js` 里 `setupBindings` 和 #404 的 `retainedRefs` 相邻，#413 正文
     记了怎么解；
   - #412：`docs/lynx-block-semantics.md` 和 #411 相邻，#413 正文也记了。
5. 模拟里跳过上面两个需要手解的 PR，落完的树和「`4e67fa04a` 合并 `new-lynx`」只差 14 个文件，
   全部是 #398 和 #412 自己改的文件。也就是说其余 16 个 PR 按这个办法落地，得到的就是 #413 验证过
   的内容。

### 6.3 结论和建议

- **没有哪个 PR 不该合。** 顺序本身没问题。
- **需要先改的**：
  1. #413 先把 `new-lynx` merge 进来重跑 CI（现在的绿是旧 base 上的）。
  2. #401 从 draft 改成 ready。
  3. base PR 落完后，#395 的分支要 merge 一次 `new-lynx` 并按 #413 的记录解 5 个文件。
  4. 上面的模拟按 squash 合并做；squash 之后 stacked PR 只能用 rebase `--onto` 改 base（#398、
     #412 各手解 1 处）。**已定的做法是 merge commit，不 squash**（已定，Huxpro）：#395 用
     merge commit 落地后，stacked PR 的历史里已经有 #395，直接把 base 改到 `new-lynx` 即可，不需要
     rebase 或 force-push，每个修复保留自己的 commit。改完 base 之后它们才第一次跑完整 CI，每个都
     等绿再合。
  5. 落地前先修 §5.3 的 MTS profile gate：加 rep 数，不放宽 0.4 的阈值（已定）。
- **两个不影响落地、但建议开 follow-up 的点**：
  - #399 让带 `main-thread:*` 的应用不进 compiled-program（正确性修复），compact runtime 里已有的
    worklet / `main-thread:ref` 代码因此从 production 选择器不可达，docblock 也没更新
    （§3 R7）。要么补上 wire 的 `main-thread:*` lane 把它放回来，要么删掉。
  - #410 把 `vitest.config.js` 的 sha256 写进了 `packages/formisch/audit/react-parity.json` 和
    `packages/octane-evals/.../manifest.jsonl`。以后任何改 `vitest.config.js` 的 PR 都要
    `pnpm sync` 重新生成，否则 CI 的 evidence 校验会挂。
- **另一种落法**（已不采用）：把九个 stacked PR 先合进 `feat/optimal-lynx-app-adoption`，#395
  整体 squash。只解一次冲突，但九个修复在 `new-lynx` 上没有各自的 commit。

## 7. 复现

```bash
git fetch origin integration/optimal-lynx-candidate new-lynx
git worktree add --detach /tmp/olc 4e67fa04a && cd /tmp/olc && pnpm install --frozen-lockfile

# §5
git fetch --depth 1 origin e82160fc0e663f52848e2181d83c6203d633bc86 \
  7378d00477a09ed33db28f5578e5c6b674b83f9e 8938c12608524d1a259b5e81f0903ffa5b5eb4d5
pnpm sync && git status --short
pnpm vitest run --project lynx
pnpm vitest run --project rspeedy-plugin
pnpm vitest run --project octane packages/octane/tests/compiler packages/octane/tests/universal
pnpm --filter @octanejs/lynx typecheck
node --test benchmarks/lynx-table/stages/*.test.mjs
```

- §4.1 的计数：见 [`r5-probe.md`](./r5-probe.md)（fixture、驱动代码、计数 patch、全部原始结果）。
- §2.2 的四次构建：在 `packages/rspeedy-plugin-octane/tests/_fixtures/application/src` 下放一个
  行组件同文件的 `.tsrx` 和一个行组件在另一文件的 `.tsrx`，各配一个
  `root.render(...)` 的 entry，用 `build.test.ts` 里的
  `collectCoreSelections(mode, { main: entry }, 'core' | 'application')` 取结果。
- §2.3 的 retained module 列表：在 `build.test.ts:604` 那个测试里把 `retained` 写到文件。
- §6.2 的模拟：对每个 PR head `git merge --squash`，或 `git cherry-pick <#395 head>..<PR head>`。

核实过程中三个只读的 subagent 分别通读了 R1–R4、R6–R7、R8–R11 相关的源码；它们给出的行号里，
本文引用的每一条我都对着 `4e67fa04a` 重新看过。
