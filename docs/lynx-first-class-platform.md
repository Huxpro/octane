# Lynx 作为一等平台：去掉对 universal-core 的依赖

状态：**方案；§8 的决定按 manager（S50594）定的工作假设执行，Huxpro 可以推翻**（2026-12-20）。
还没有开始实现，也没有对外发东西。

目标（Huxpro，2026-12-20）：new-lynx 路线完全不依赖 `universal-core`，Lynx 平台和
DOM 平台一样是一等公民。

本文回答「从现在的代码怎么走到这个目标」，切成一串能单独 review、合进去就能跑能测的
PR。所有 `file:line` 都指 `new-lynx` 的 `c2889216`（含 #418，不含 #413 那一批候选 PR）。
候选分支上的行号见 #421；两边数字不一样的地方（例如 matrix 的 runtime name，这里 18 个，
候选上 26 个）以本文为 `new-lynx` 的事实。

相关：#372（路线图）、#373 R1、#374 R2、#382 R10、#421（现状核实）、#419
（`docs/lynx-upstream-alignment.md`，已定方案 A）、上游
[octanejs/octane#1055](https://github.com/octanejs/octane/issues/1055) 和它的
`docs/lynx-compiler-backend-plan.md`（下文简称「上游 plan」）。

## 0. 结论

1. **「不依赖 universal-core」在今天差得最远的不是 runtime，是 compiler。** Lynx 的
   background 层编译时用的 target 是 `'universal'`（`packages/lynx/src/config.runtime.js:226`），
   只有 main-thread 层是 `'lynx'`（`:253`）；`'lynx'` 在 compiler 里只是
   `compileUniversal` 的一个 flag（`compile-universal.js:7032`）。Lynx IR 是在编译期把
   Universal plan 跑一遍运行时 lowering 得到的（`derive-program.ts:305`）。
2. **runtime 这边，MTS 已经干净，BTS 只差一层。** MTS 没有任何 octane 的 value import，
   有测试钉着（`packages/lynx/tests/runtime-compatibility.test.ts:175`）。BTS 的 Block core
   从 universal-core 拿的东西很少，但最关键的一样拿错了地方：**用户组件里的每个 hook
   都是 universal-core 的实现**（`renderer.ts:7` 的 `export *`，加上
   `block-component.ts:1077` 的 `createUniversalHookScope`）。
3. **DOM 是一等平台，靠的是三件事，不是代码共享。** DOM 的 `runtime.ts` 和
   `universal-core.ts` 互不 import，hook、scheduler、Suspense、LIS 各写了一份；它们只共享
   `has-own`、`profiling`、`shared-value-helpers`、`renderer-bridge` 四个小模块。DOM 之所以
   是一等平台：compiler 有自己的 lowering；`octane` 解析到它自己的 runtime；runtime 拥有全部
   语义。Lynx 要对齐的是这个形状（§2）。
4. **推荐的目标形状（§3，S1）：** Block core + compiled-program 成为 Lynx 唯一的 core，
   dev 和 prod 同一套；新的 sibling lowering `compile-lynx.js` 直接从 authored AST 出 Lynx
   IR；hook / owner / transition / scheduler 抽到 `packages/octane/src/owner-kernel/`，由
   Lynx 和 universal-core 共同 bind（这是上游 plan 的 seam，**不是** universal-core）。
   把握：S1 65% / S2（按上游 plan 另起 `compiled/` runtime）20% / S3（Lynx 私有一份 hook
   kernel）15%。
5. **没有回退可用之后，现在会回退的写法分三类（§4）：** 大部分要支持（跨模块组件、
   编译期能分类的 renderable hole、fragment、spread、`lazy`、portal、`main-thread:*`、显式 root……）；少数
   改成编译期报错（`useInsertionEffect`、`useFormStatus` / `requestFormReset`、真正 opaque
   的 runtime 访问）；有一类已经是编译期报错、不变（`ViewTransition`、`Suspense` /
   `ErrorBoundary` 组件、`createElement`、`Children`）。**改成报错的那几项是用户可观察的
   行为变化**，manager 已按工作假设定了，Huxpro 可以推翻（§8）。
6. **迁移（§5）：** 6 条线、约 30 个 PR。「能和上游 catch-up 并行」严格定义为**只碰 fork
   独有的文件**（`block-*`、`compiled-program-*`、`program-coverage.js`、新文件）。第一批：P0.2、
   P0.3、K1a（Block 侧的类型词汇）、P0.1 的 corpus 和 harness、R-a / R-b 的 runtime 部分。
   碰上游也有的文件的（C 线、K2、K1b、R-e、X 线）排在 catch-up merge 之后。
7. **#372 的 R1–R11（§6）：** R1、R2、R4、R10、R11 被改写；R6、R7 从「可选覆盖」变成
   「必须覆盖，否则编译报错」；R3、R5、R8、R9 内容不变。

## 1. 现在到底依赖了什么

按 compile time / BTS runtime / MTS runtime / dev 工具链分。每一项标出它属于哪种依赖：

- **plan**：依赖 Universal plan（`universalPlan` / `UniversalHostPlan` / template program）这个表示；
- **core**：依赖 `universal-core.ts` 的运行时代码；
- **type**：只是类型或常量借用，搬走即可；
- **route**：选择 / 回退逻辑，让整个 entry 走 Universal。

### 1.1 Compile time

| # | 位置 | 依赖 | 类 |
| --- | --- | --- | --- |
| C-1 | `packages/lynx/src/config.runtime.js:224-238`，`config.ts:226-240` | background renderer 是 `target: 'universal'`，module 是 `@octanejs/lynx/renderer`；Block 版只多一个 `compiler-program-ir` capability（`config.runtime.js:241-244`） | route |
| C-2 | `packages/octane/src/compiler/universal-runtime.js:8-10` | `isUniversalFamilyTarget('lynx') === true`，注释写着 lynx 是「universal front-end plus create-function template emission」 | route |
| C-3 | `compile.js:8336-8396` | `lynx` 和 `universal` 走同一个分支进 `compileUniversal`，带 `__universal`、`UNIVERSAL_*_RUNTIME_IMPORTS` 的 import route | route |
| C-4 | `compile.js:8508`，`:8521` | `__universal` 关掉 strong memo 和 inline hook memo，Lynx 因此也拿不到 | plan |
| C-5 | `compile.js:8719`、`:14217`（`transformUniversalParallelUse`），`:1044`、`:1051`（`_universalRuntimeUnit`） | parallel `use()` 和 hook helper alias 按 universal metadata 工作 | plan |
| C-6 | `compile-universal.js:6988-7179`（`compileUniversal`），`:7000`、`:7032` | 按 target 分叉：`:7032` 的 `lynxTemplates: renderer.target === 'lynx'`（只对 main-thread 层打开，因为 background 层是 `'universal'`）；另有按 `universalRuntime.runtime === 'lynx'` 分叉的 `:2453`、`:2695`、`:6032` | plan |
| C-7 | `compile-universal.js:3682-5325` | `allocPlan` 和所有 `compile*Ast`：authored JSX → Universal plan 节点 | plan |
| C-8 | `compile-universal.js:5593-6381` | `lynxTemplateEligible`、slot kinds、range 顺序、digest、`lynxMainThreadProgramObjectAst`、`lynxProgram(...)` 发码，全部以 Universal plan 节点为输入 | plan |
| C-9 | `compile-universal.js:5990-6024` → `packages/lynx/src/compiler/derive-program.ts:301-351` | `deriveLynxProgramIR(plan)` 在编译期 value import `compileUniversalHostProgram` 等四个函数（`derive-program.ts:81-87`），还造了一个 build-time 的 `createLynxClientDriver`（`:113-139`） | plan |
| C-10 | `packages/lynx/src/compiler/ir.ts:14-19` | `LynxProgramIR` 的字段类型就是 Universal 类型：`wire: UniversalHostTemplateProgram`、`Prepared…Value` 等 | type |
| C-11 | `emit-main-thread-program.ts:93-96` | main-thread 发码器吃 Universal wire | type |
| C-12 | `compile-universal.js:5473-5540`、`:6383-6423`、`:5378-5386`、`:4179-4202` | 发出的代码 import `defineUniversalComponent`、`universalValue`、`universalFor/If/Switch/Try/Children/Context/Activity`；不 eligible 的模板发 `universalPlan(...)`（`:5494-5498`，`:6414`） | plan |
| C-13 | `compile-universal.js:2452-2818`（`lynxBlockSemanticRequirements`、`lynxBlockFeatureRequirements`） | Lynx 的 requirement collector 住在 universal 后端里 | route |
| C-14 | `compile-universal.js:3898-4065`（`dirtyPureExpression`、`dirtyComponentCandidate`） | replay 证明住在 universal 后端里；`:3971-3979` 在 hmr / profile 时直接放弃 | plan |
| C-15 | `slot-hooks.js:21`、`:1057-1061`、`:1113-1130` | plain `.ts` / `.js` 的 main-thread pruning 从 `compile-universal.js` import | type |
| C-16 | `bundler.js:24`、`:1139-1149` | plain helper 的 renderer 校验从 `compile-universal.js` import | type |
| C-17 | `compile-renderer-boundaries.js:814-850` | 跨 renderer 区域只处理 `childRenderer.target === 'universal'` | route |
| C-18 | `compile-universal.js:239-268`（`UNIVERSAL_RUNTIME_IMPORTS`），`:679-703` | Lynx 允许 import 的 `octane` 名字就是 Universal 的白名单 | type |
| C-19 | `packages/lynx/src/compiler/derive-program.ts:90` | 编译期 value import `createLynxClientDriver`（runtime 的 `core/client-driver.ts`），用来给 prop 和事件分类；`compiler/index.ts` 开头的注释说这是防止编译期和运行时分类漂移的唯一机制。X2 删 `client-driver.ts` 之前，分类要先抽成 data-only 模块（C0a / C0b） | core（编译期） |
| C-20 | `compile-universal.js:6089-6147`、`:6094`（`deriveLynxElementTemplateProgram`） | 实验性 Element Template 也从 universal 后端接进来，吃的是同一份派生 IR | plan |
| C-21 | `compile.js:8230`、`:8411`、`:9795`，`bundler.js:1139`，`universal-runtime.js:45`，`compile-universal.js:7000` | 用 `isUniversalFamilyTarget` 或 `target !== 'universal' && target !== 'lynx'` 判断「是不是 DOM / 是不是 universal 家族」。`lynx` 移出 family 后，`dom: !isUniversalFamilyTarget(...)` 会把 Lynx 当成 DOM，必须改成 `target === 'dom'` | route |

小结：compile time 的依赖是**结构性**的。没有一条 Lynx 专用的 lowering，所有 Lynx 事实都是
从 Universal plan 反推出来的。

### 1.2 BTS runtime

三种配置（`root.ts:288-371`）：

| 配置 | 什么时候 | BTS core | 留下的 universal 代码 |
| --- | --- | --- | --- |
| General | dev / watch，或 production 不 eligible | `createUniversalRoot`（`root.ts:361`）+ `client-driver.ts` + `transport.ts` | 全部：universal-core 的 root、reconciler、scheduler |
| Block，无 compiled-program | production eligible 但有 portal、显式 root；或显式 `core: 'block'` | Block core + `transport.ts`（`delta-shadow`、`run-program`） | 下表 + transport / run-program 的 helper |
| Block + compiled-program | production eligible 的「普通应用」 | Block core + `compiled-program-block-transport.ts` | 下表 |

Block core（第三行，也是目标形状的起点）从 universal 拿的 value：

| # | 用的地方 | 符号 | 定义在 | 类 |
| --- | --- | --- | --- | --- |
| B-1 | `renderer.ts:7` | `export * from 'octane/universal/native'`：用户代码里 `import { useState } from 'octane'` 被 compiler 改写到这里，所以 **每个用户 hook 都是 `universal-core.ts` 的实现**（`useState` `:6789`、`useEffect` `:7194`、`useContext` `:7650`、`use` `:7909`……），Universal 和 Block 两种 core 下都一样 | `universal-native.ts:9` | core |
| B-2 | `block-component.ts:1077`（page scope）、`:1535`（keyed row scope） | `createUniversalHookScope`：一个 stand-in root（`universal-core.ts:6407-6436`）包着 universal-core 的 owner record、claims、transition controller、`scheduleOwner`，靠模块全局 `CURRENT_ATTEMPT` / `CURRENT_OWNER`（`:1791`，设置在 `:6489`）把 B-1 的 hook 接到 Block 的组件上 | `universal-core.ts:6388` | core |
| B-3 | `block-component.ts:825`、`:828` | `useEffect` / `useLayoutEffect`（Block 自己的 renderContext 也走它们） | `:7194` / `:7186` | core |
| B-4 | `block-component.ts:198`、`:2862`、`:3219` | `defineUniversalComponent`、`universalComponent`、`universalSuspensionThenable` | `:2577`、`:2371`、`:1945` | core（纯值构造） |
| B-5 | `block-component.ts:1644`、`:3952` | 对 `universalPlan` 描述符的**运行时 lowering**（`compileUniversalHostProgram` 等，见 C-12 的 fallback） | `universal-template-program.ts:579` | plan |
| B-6 | `block-component.ts:1296`、`:1415`、`:1470`、`:1687`、`:3723` | encoder 和 `*FromWire`，在 compiled-program 的热路径上（`valuesFor`、`applyDirtyOutputs`） | `universal-template-program.ts:245`、`:870`、`:836` | plan（但这个文件只有 type import universal-core，`:40`） |
| B-7 | `block-core.ts:722`、`:724`、`:1196`；`run-program.ts:21` | `recordUniversalProgramCommand` 等四个：两张模块级 WeakMap 侧表 | `universal-core.ts:2149-2185` | core（value import；逻辑很小，但和 General 路径共用，X2 之前搬不走） |
| B-8 | `block-root.ts:349`、`:490`、`:493`、`:583`；`transport.ts:466` | `UNIVERSAL_TRANSPORT_PROTOCOL_VERSION`（字面量 `1`）；Lynx 已经有 `LYNX_TRANSPORT_PROTOCOL_VERSION`（`transport-identity.ts:6`） | `universal-core.ts:74` | type |
| B-9 | `platform.ts:1` | `useLayoutEffect`、`useSyncExternalStore`、`withSlot`（`useInitData`、`useGlobalProps` 等平台 hook） | universal-core | core |
| B-10 | `renderer-thread-function-feature.ts:1` | `useId`、`useLayoutEffect`、`useMemo`（`useMainThreadRef`） | universal-core | core |
| B-11 | `block-background.ts:60`，`block-component.ts:113`、`:270` | 通过 `client-driver.ts` 把 `run-program.ts`（B-7）留在 compiled-program 的图里 | — | core（传递） |
| B-12 | `universal-native.ts:38` | 用户拿到的 `createContext` 是 universal-native 的，经 `renderer-bridge` | — | core |

type-only 的依赖（`block-background.ts:50`、`block-component.ts:58` 的 21 个 plan / driver 类型、
`block-delta-producer.ts:3`、`block-program.ts:5`、`compiled-program-transport.ts:3`、
`compiler-program.ts:10`/`:14` 等）不进 bundle，但它们说明 Block core 的接口是用 Universal
的词汇写的：`UniversalHostBatch`、`UniversalAsyncCommitTransport`、`UniversalTransaction`。
`compiled-program-block-transport.ts:3` 写成 `import { type … }` 而不是 `import type`，在
verbatim module syntax 下会留一个空的 side-effect import。

**#421 的补充**：production compiled-program bundle 的 chunk 里仍然有 `core/transport.ts`、
`delta-shadow.ts`、`protocol.ts`、`run-program.ts`（经 `root.ts` 的死分支），以及
`universal-core.ts`、`universal-kernel.ts`、`universal-template-program.ts`、`universal-native.ts`。
用了 thread function 的应用，MTS 会经 `main-worklets.ts:14` 带进 2,902 行的 general
`main-renderer.ts`。

### 1.3 MTS runtime

- **没有 value 依赖。** `runtime-compatibility.test.ts:175-219` 钉住 `src/main-thread.ts` 的
  package 图是 `[]`。所有 MTS 文件对 `octane/universal/native` 都是 `import type`。
- **但有表示依赖（plan）。** 两条 MTS 路径：
  - General：`main-thread-implementation.ts`（4,044 行）+ `host-driver.ts`（11,196 行）+
    `main-renderer.ts`（2,894 行）。它们**重新实现**了 Universal 的 plan 解释器
    （`main-renderer.ts:570` 的 `universalPlan`、`:595` 的 `universalValue`、`:796` 的
    `defineUniversalComponent`、`:2627-2882` 的 render-once hook）和 Universal 的 host command
    词汇（`mount-template-range`、`destroy-run`……，定义在 `universal-core.ts:937-1060`）。
  - compiled-program：`main-renderer.compiled-program.ts` + `compiled-program-*.ts`。只吃
    `UniversalProgramPlan` / `UniversalProgramCreate` 这几个类型（`compiled-program-store.ts:3`、
    `-first-screen.ts:3`、`-frame.ts:3`、`-worklets.ts:3`）。
- 所以 MTS 的工作是「删 General 路径 + 把类型换成 Lynx 自己的」，没有要拆的 runtime 耦合。

### 1.4 Dev 工具链

| # | 位置 | 行为 | 类 |
| --- | --- | --- | --- |
| D-1 | `packages/rspeedy-plugin-octane/src/program-coverage.js:109-113`、`:1474`、`:1427` | 自动选择要求 one-shot production；dev / watch / HMR 一律 Universal core + `general` | route |
| D-2 | `program-coverage.js:1905-2057` | 两遍编译：第一遍全部按 Universal 编，收集 requirement，再把 background 用 Block renderer 重编 | route |
| D-3 | `program-coverage.js:1238-1341`、`:44-91`（`LYNX_BLOCK_SUPPORT_MATRIX`，18 个 runtime name） | 一个 entry 不 eligible，整个构建回 Universal（`:1478-1479`） | route |
| D-4 | `program-coverage.js:1870-1903` | 回退的原因只写进 main-thread asset 的 `info`，`src/` 里没有任何 warning / logger 输出 | route |
| D-5 | `program-coverage.js:450-502` | `import { createLynxRoot } from '@octanejs/lynx'`、namespace / re-export 让 application 回 `general` | route |
| D-6 | `plugin.js:114`、`:184`、`:189` | `core: 'universal' | 'block'`；isolated `thread:` 构建固定 `'universal'` | route |
| D-7 | `compile-universal.js:6679-6696`、`:5395-5397`、`:6447-6620`；`universal-core.ts:2717-2777` | Fast Refresh 只有 Universal core 实现（`hmrUniversalComponent` + `activateLazyLeafOwner`）；Block core 没有 HMR owner tracking，`packages/lynx/src/core` 里没有 `UNIVERSAL_HMR` | core |
| D-8 | `compile-universal.js:3971-3979`、`:5008`、`:5104` | HMR / profile 下关掉 replay、owner-free host、template program | plan |
| D-9 | `block-component.ts:314-320`，`:235` | Block core 的 `refuse()` 文案让用户「build with core: "universal"」 | route |

### 1.5 测试和 benchmark

不在产品图里，但 X2 删 Universal 路径时会一起断，要列进 D / X 线：

- `packages/lynx/tests` 的 78 个测试文件里有 52 个 import `octane/universal*`，约 10 个直接起
  universal root。
- 双 backend 对拍目前只有 `block-component.test.ts:2108` 一个测试；`block-component.test.ts:128-132`
  用的是手写的 `CARD_PLAN`，不是编译出来的 fixture。`tests/_fixtures` 下有 10 个 `.lynx.tsrx`，
  仓库里没有 `*.block.lynx.tsrx`。
- `benchmarks/lynx-table`、`lynx-render`、`lynx-bundle-size`、`lynx-touch-frame`、`lynx-list`
  依赖 universal 路径；`benchmarks/lynx-table/mts-block/derive.mjs` 直接调派生 IR。
- `packages/octane/tests/lynx-block-template-lowering.test.ts` 测 `universal-template-program.ts`。

## 2. DOM 是怎么做一等公民的

### 2.1 形状

| 层 | DOM | Universal | 共享 |
| --- | --- | --- | --- |
| compiler | `compile.js` 自己的 DOM lowering（`compileInternal` 从 `:8406` 起） | `compile-universal.js`，从 `compile.js:8336` 分出去，lower 成无 JSX 的 AST 后递归回 `compileInternal` 用同一个 finisher | 前端（`compileAuthored`：strong mode `:8119`、text inference `:8121`、CSS module）和 finisher（hook deps `:8464`、slots、TS erasure、一次 print） |
| `octane` 解析到 | `index.ts` 静态 re-export `runtime.js` | compiler 把 `'octane'` 改写到 `renderer.module`（`compile.js:8357-8371`） | — |
| runtime | `runtime.ts`：hook（`useState` `:6711`……）、scheduler（`:3458`、`:4180`）、Suspense（`:24252`）、LIS（`:28311`）、Activity、portal、root 全部自己有 | `universal-core.ts`：同样一套，各写一份 | `has-own`、`profiling`、`shared-value-helpers`、`renderer-bridge`（60 行，只有 context provider adapter 和 host flusher） |

两条关键事实：

- **DOM 不和 Universal 共享任何语义实现。** fork 的 `universal-kernel.ts`（549 行）只被
  universal-core import；上游的 `owner-kernel/hooks.ts`（190 行）也只被上游 universal-core
  import，上游 DOM `runtime/` 的 33 个模块里没有一个用它。
- **Valdi 是 sibling backend 的样板。** `compile-valdi.js:1-8` 写明它「owns only template
  lowering … never enters the DOM planner or constructs a universal renderer tree」：一个
  `compileInternal` 分支（`compile.js:8166`），自己的 ABI 常量（`compile-valdi.js:20`）和
  import 白名单（`:34`），发出的模块先 `assertValdiCompilerAbi(1)`（`:1131-1134`），复用
  `createLexicalAnalysis` / `validateRendererAst`（`:12`）和 boundary 分析（`:14-17`），然后交给
  client finisher。它的产物运行时只依赖 `renderer.module`。

### 2.2 Lynx 要对齐什么

「和 DOM 一样」翻译成三条可以检查的条件：

1. **lowering 属于 Lynx。** 有一个 `target: 'lynx'` 的 sibling backend，两侧（background 和
   main-thread）都用它；不经过 Universal plan。检查：编译 Lynx 的 `.tsrx` 时
   `compile-universal.js` 的 plan lowering（C-7）不被调用。
2. **`octane` 解析到 Lynx 自己的 runtime。** compiler 把 `'octane'` 改写到
   `@octanejs/lynx/renderer`，而这个模块导出的是 Lynx 自己的实现。检查：Lynx 两侧的 production
   和 dev bundle 的模块图里没有 `universal-core.ts`、`universal-native.ts`、
   `universal-template-program.ts`。
3. **runtime 拥有全部语义，dev 和 prod 同一套。** 没有第二个 core 可以选，也没有静默回退。

和 DOM 不一样、但我建议**有意**不一样的一点：hook / owner / scheduler 不再写第三份，而是
抽成 `owner-kernel`，Lynx 和 universal-core 都 bind 它（DOM 维持现状）。理由：

- Octane 的 hook 语义（slot-keyed、三元 `useState`、推断 deps、`null` deps、transition lane）
  在 `docs/differences-from-react.md` 里有大量 React 之外的约定，第三份实现会漂移；
- Block core 今天已经在用 universal-core 的这份实现（B-1、B-2），而且有 1,239 个测试守着，
  抽出来是 behavior-neutral 的搬家，重写一份是重新验证；
- 这正是上游 plan 的决定 3（`octane/internal/owner-kernel`，「A private copy in
  `@octanejs/lynx` … would let semantics drift」被否了）。

**owner-kernel 不是 universal-core。** 它是从 universal-core 里搬出来的、和 host 无关的那一层，
不含 plan、record、reconciler、host command、transport。Lynx 依赖它满足 Huxpro 的目标的字面和
意图；但如果 Huxpro 的意思是「Lynx 连 universal-core 的后代都不碰，像 DOM 那样自己一份」，那是
S3，见 §3.4 和 §8 的第 1 条。

### 2.3 平台无关 vs Lynx 自己拥有

| 语义 | 归属 | 理由 |
| --- | --- | --- |
| hook cell、update queue、`depsEqual`、effect create / cleanup 顺序 | owner-kernel | fork `universal-kernel.ts` 已经抽出；上游 `owner-kernel/hooks.ts` 是同一件事 |
| hook 的实现（`useState` … `useOptimistic`、`use`、`useSyncExternalStore`、`useId`）和当前 attempt / owner 的 dispatcher（`CURRENT_ATTEMPT`） | owner-kernel | §3.5：hook 段不碰 host record，但和 attempt、root services 耦合，要按 slice 切 |
| owner 身份和 claim、`scheduleOwner`、transition batch 和 lane | owner-kernel | fork kernel 已有 controller（`universal-kernel.ts:161`、`:399`、`:459`） |
| attempt draft / abandon / commit 的 phase 顺序（prepare → ACK → publish → layout / ref → passive） | owner-kernel（只定顺序和 hook 的发布） | 上游 plan §3.2；Block 的 `afterCommit` / `afterAbort` 已经是这个形状 |
| Suspense / error / Activity 的**状态机**（哪个 owner 接住、retry、visibility 三态） | owner-kernel | 和 host 无关；Block（`renderTryRange` `block-component.ts:3145`）和 universal（`routeUniversalOwnerSuspense` `:8155`）各有一份，先不合并，见 §5 K 线 |
| context 值的传播 | Lynx（Block 的 `readSemanticContext` `block-component.ts:403`） | 传播路径跟着 host 结构和 range 走；kernel 只提供 `readContext` 这个 service（`createUniversalHookScope` 已经这样做） |
| keyed reconcile（LIS） | Lynx | DOM 和 Universal 各一份，Block 的 range 有 compiler 证明的 fast path（#421 §4.2），不值得为共享而抽象 |
| 模板、range、slot、地址、wire、ACK、first screen、adoption、native list、worklet | Lynx | 平台专属 |
| `createContext` / `memo` / `createPortal` / `Activity` 这些值构造 | Lynx（brand 由 kernel 定义） | `renderer-bridge` 的 context brand 留着，跨 renderer 时有用 |

## 3. 目标形状

### 3.1 编译

```text
.tsrx / .tsx (两个 Rspeedy layer)
  → compileAuthored：共享前端，不变
  → compileInternal：target 'lynx' → compileLynx(ast, renderer, thread)        ← 新
       共享分析（从 compile-universal.js 抽出，§5 C2）
       → LynxModuleIR（每个模块一份；纯函数：source + config）
       → thread 'background'：组件 + 模板描述符 + dirty computation，运行在 Lynx core 上
       → thread 'main-thread'：resident create / run / set + first-screen 专用组件
  → 共享 finisher：hook deps / slots、import routing、一次 print + source map
```

要点：

- 两个 layer 都是 `target: 'lynx'`，用 thread selector 区分（把现在的 `universalRuntime`
  泛化，上游 plan §7 Phase 3 同一件事）。`isUniversalFamilyTarget` 不再包含 `lynx`。
- IR 的事实来源是 authored AST，不是 Universal plan。现有 `LynxProgramIR`
  （`ir.ts:38-53`）的**内容**基本可以留下（wire、values、events、ranges、refs、addressable），
  但类型改成 Lynx 自己的，并补上 #373 / #377 要的依赖和纯度信息（现在挂在旁边的
  `lynxProgramValue(program, values, computations)` 上）。
- 发码器留在 `packages/lynx/src/compiler/`，继续通过现在的 backend 注入点
  （`mainThreadProgramBackend`、`program-backends.js`）接进 compiler。IR 类型和 ABI 常量放
  data-only 的 `octane/internal/lynx-abi`，让 compiler 不用加载 Lynx runtime。
- 不支持的写法是**编译期诊断**（带源位置），不发 `universalPlan`。
- requirement collector（C-13）不再是「选 core」的输入，而是 `compileLynx` 自己的诊断。
  `program-coverage.js` 的两遍编译和 matrix 删掉。

### 3.2 BTS runtime

- **Block core 是唯一的 core。** `block-root.ts` / `block-background.ts` / `block-core.ts` /
  `block-component.ts` 留下，文件可以改名，内容是演进不是重写。
- **hook 来自 owner-kernel。** `@octanejs/lynx/renderer` 不再 `export *` universal-native，
  而是导出 owner-kernel 的 hook 和 Lynx 的值构造。`createUniversalHookScope` 搬进 owner-kernel
  （名字改成上游的词汇），Block 的 page / row scope 继续用它。
- **只有一种 application。** compiled-program 的 compact wire 是唯一的 BTS → MTS 协议。
  今天需要 `general` application 的东西（portal、`main-thread:*`、显式 root）都进 compact wire。
  `client-driver.ts`、`transport.ts`、`delta-shadow.ts`、`run-program.ts`、`protocol.ts` 删除。
- **接口用 Lynx 的词汇。** `UniversalHostBatch`、`UniversalAsyncCommitTransport`、
  `UniversalTransaction` 这些 type 换成 Lynx 自己的定义。

### 3.3 MTS runtime

- compiled-program receiver（`main-renderer.compiled-program.ts` + `compiled-program-*`）是唯一的
  MTS。`main-thread-implementation.ts`、`host-driver.ts`、`main-renderer.ts` 删除（合计约
  18,000 行）。
- thread function 不再经 `main-worklets.ts:14` 带进 general `main-renderer.ts`。
- Element Template 仍是 explicit 的实验 backend，但它今天从 `compile-universal.js:6094` 接进来、
  吃的是派生 IR（C-20），所以 C5 要把它一起迁到 `compileLynx` 出的 IR 上。它的 MTS runtime
  （`element-template-*`）不受影响。

### 3.4 三种可行的目标形状

| | S1：演进 Block core，kernel 共享（推荐） | S2：按上游 plan 另起 `packages/lynx/src/compiled/` | S3：Lynx 私有一份 hook kernel |
| --- | --- | --- | --- |
| BTS core | Block core 演进 | 新写一个 compiled root，从 Block 按 slice 移植 | Block core 演进 |
| hook / owner | `owner-kernel/`，Lynx 和 universal-core 共同 bind | 同 S1 | 从 universal-core 复制进 `packages/lynx`，之后各自维护 |
| 和上游 plan | 路径、命名、ABI 落在它的 seam 上；runtime 目录不同 | 完全一致 | kernel 的决定相反 |
| 成本 | 中。最大的一块是 K2b（attempt + owner 进 kernel，碰 15k 行的 universal-core，3–5 个 PR） | 高。Block core 4,168 + 1,633 + 634 + 487 行和 1,239 个测试要重走一遍 | 低。不用碰 universal-core |
| 风险 | K2 必须在上游 catch-up 之后做（上游 universal-core 改了 64 个 commit） | 时间；两套 Lynx runtime 并存期更长 | Octane 第三份 hook 语义；上游 merge 时 Lynx 拿不到 hook 的修复 |
| 把握 | **65%** | 20% | 15% |

为什么是这个数：S1 复用的是已经在 production 选择器后面跑的代码，改的是它的依赖方向，不是
它的行为；而且它和上游 plan 只在「runtime 放哪个目录」上不同。S2 只在「打算把 Lynx backend
整体提回上游」时更好，#419 §6 里这件事还没定（Huxpro 还没说 fork 长期回不回上游）；如果定了
回上游，S2 上升到 40% 左右。S3 的唯一优势是快，如果 K2 在 catch-up 之后实测超过 2 周，S3 可以
作为过渡（先复制、后收敛），但不该是终点。

### 3.5 Spike：owner-kernel 抽取是否可行

在 `c2889216` 上做的只读检查（没有改代码）。第一版的结论偏乐观，S50613 的 review 纠正了，下面是
修正后的版本：

- **不碰 host record。** `universal-core.ts:5800-8010`（scheduler 的 owner 部分、
  `createUniversalHookScope`、全部 hook 实现）里没有 `LogicalRecord`、`DraftRecord`、
  `BlueprintNode`、`UniversalHostBatch`、`executeOwner` 的引用。
- **但和 attempt、root services 耦合，不止两处。** 对 root 的引用有 `:5855`、`:5870`、
  `:5944-5951`（transition services）、`:5975`（`scheduleOwned`）、`:6419` / `:6711` / `:6750` /
  `:6783`（`finishUniversalTransitionRoot`）、`:7538`，以及两处 `root.__scheduleMicrotask`。
  `RenderAttempt`（`:1681-1705`）带着 `root`、`treeFeatures`、`retainEligible`、
  `replayEntries`、`dirtyEpoch`；`CURRENT_ATTEMPT` / `currentAttempt()` 出现 68 次。`use` /
  `useBatch` 走 `trackUniversalThenable`；warm cache 是按 root token 的 WeakMap（`:7660`）；
  `readOwnerContext`（`:3208`）有 hook-scope 分支和 bridge context。
- **owner record 的形状也耦合。** `UniversalOwnerRecord`（`:1641-1674`）带着
  `range: LogicalRecord | null` 和 `componentList`，`DraftOwner`（`:1716-1758`）带着
  `componentList`、`retainedChildren`、`childOwnerBuckets`，这些是 Universal reconciler 的字段。
  `createUniversalHookScope` 今天也构造完整的 `UniversalOwnerRecord`（`createOwnerRecord`
  `:2851`），只是 Block 不用那些字段。

所以 K2b 要切的是 **attempt 加 owner**，不只是 owner。两种切法：

- **按上游 slice 2–7 拆**（owner 抽象 → scheduling callback → transition batch → root services →
  claims → transaction phase），3–5 个 PR，每片 behavior-neutral。
- **先整体搬、后瘦身**：attempt 和 owner 整体搬进 owner-kernel，host 专属字段做成泛型参数，
  universal-core 用自己的类型实例化；先拿到 K3 要的模块图（Lynx 图里没有 universal-core），
  再一片片把 host 字段挪回 universal-core。

推荐第二种（60% / 40%）：它更快到达 K3 这个可检查的目标，而且每次搬完都能立刻用 P0.2 的
棘轮验证；第一种和上游的 slice 对得更齐，如果 K2 打算提回上游就换成第一种。两种都要在
catch-up merge 之后做（上游的 universal-core 和 owner-kernel 都动过）。

## 4. 不 eligible 的写法怎么办

现在会让 entry 回 Universal（或让 application 回 `general`）的每一类写法。「现在」一列是
`new-lynx` 上的行为。

| 写法 | 例子 | 现在 | 目标 | 实现在哪条线 |
| --- | --- | --- | --- | --- |
| 跨模块组件 | `<Row />`，`Row` 来自另一个 `.tsrx` | collector 记 `component` / keyed row 记 `external-component`（`compile-universal.js:2614-2623`、`:2481-2496`），整个 entry 回 Universal | **支持**。ES import binding 本身不可重新赋值，compiler 只需要知道它是组件；运行时检查 Lynx 组件的 brand，不是 Lynx 编译出来的组件给明确的错误 | R-a |
| 动态组件 | `<props.C />`、重新赋值的组件变量 | `component` / `dynamic-component`，回 Universal | **支持**，作为动态组件区域：identity 变了就 remount | R-a |
| fragment | `<>…</>` | `fragment`（`:2594-2596`），回 Universal | **支持**。静态位置的 fragment 在编译期展平；作为值出现时归入 renderable hole | R-b |
| renderable hole | `{items}`、`{cond && <A/>}`、数组、primitive 和元素之间切换 | `renderable-hole`（`:2714-2733`），回 Universal | **支持**编译期能分类的形状：`text-or-range`、`element-or-empty`、keyed element 数组（§5.2 R-b）。unkeyed 数组和混合形状**暂按支持设计**，是否改成编译期报错等 #427 的数据（§8 ⑤） | R-b |
| 组件根 host 上的事件 | `return <view bindtap={f}>…</view>` | `program-root-event`（`:2658-2685`），回 Universal | **支持**：根自己的事件 site 和 parent 插入点分开编址 | R-d |
| 未知名字的 spread | `<view {...p} />` | 模板拒绝（`lynxTemplateEligible` `:5608`）→ `partial-program-coverage`，回 Universal | **支持**，compact wire 加 `SPREAD` op（上游 plan §4.3） | R-c |
| 宿主元素上的 `key` | `<view key={k}>` | 模板拒绝（`:5614`） | 静态 `key` 编译期去掉；动态 `key` 编译成单子区域，变了就 remount | R-b |
| 静态字符串事件 | `bindtap="onTap"` | 模板拒绝（`:5615`） | **编译期报错**（Octane 的事件必须是函数；Universal 下它也不会工作，只是不报错） | C4 |
| 静态非空 `ref` | `ref="x"` | 模板拒绝（`:5611`） | **编译期报错**（Octane 没有 string ref） | C4 |
| `lazy` | `const P = lazy(() => import('./P'))` | `unsupported-runtime-use`，回 Universal | **支持**：lazy chunk 在求值时注册自己的模板，上游 plan §4.2 的 `DEFINE` | R-g |
| matrix 外、kernel 已实现的 hook | `useId`、`useOptimistic`、`useActionState`、`useImperativeHandle`、`useEffectEvent`、`useLinkedState`、`useDebugValue` | `unsupported-runtime-use`，回 Universal | **支持**：K2 之后 hook 本来就是 kernel 的那份，逐个补 Block 上的可观察测试再放行 | R-f |
| `useInsertionEffect` | CSS-in-JS 库 | Universal 能跑；Block 运行时 `refuse()`（`block-component.ts:822`、`:1115`） | **编译期报错**（§8 ④） | C4 |
| `useFormStatus`、`requestFormReset` | 表单 action | Universal 能 import（Lynx 没有 `<form>`，语义上是空转） | **编译期报错**（§8 ④） | C4 |
| namespace import | `import * as O from 'octane'; O.useState()` | `opaque-runtime-access`，回 Universal | **支持**静态成员访问（编译期解析成具名 import） | R-h |
| 真正 opaque 的 runtime 访问 | `export * from 'octane'`、`import('octane')`、把 namespace 当值传走 | `opaque-runtime-access`，回 Universal | **编译期报错**（§8 ④） | C4 |
| portal | `{createPortal(<view/>, t)}` | Block core，但 application 回 `general`（`program-coverage.js:1360-1371`） | **支持**，compact wire 能编址 renderer-owned parent | R-e |
| `main-thread:*` 属性 | `main-thread:bindtap={fn}` | Block core，application 回 `general`（#399） | **支持**，compact wire 加 `WORKLET` lane；compact runtime 里已有代码（`compiled-program-worklets.ts:21-33`），只是选择器到不了 | R-e |
| 显式 root | `import { createLynxRoot } from '@octanejs/lynx'` | application 回 `general`（`program-coverage.js:492-497`） | **支持**：compiled-program application 提供显式 root API | R-e |
| 跨 renderer 区域 | Lynx 组件里嵌 Three 之类 | Block `refuse()`（`block-component.ts:954`、`:973`） | **编译期报错**（上游 plan §9 也不做） | C4 |
| 已经是编译期报错的 | `ViewTransition`、`Suspense` / `ErrorBoundary` 组件、`createElement`、`Children` | 不在 `UNIVERSAL_RUNTIME_IMPORTS`（`compile-universal.js:239-268`），已经报错（`:681-696`） | **不变** | — |
| 不是写法、是构建条件的 | dev / watch / HMR；`programAddressing: false`；多 entry 中有一个不 eligible；isolated `thread:` 构建；版本 skew | 回 Universal | dev 走同一套 core（D 线）；`programAddressing` 选项删除；isolated `thread:` 构建改用 Block，或者整体删除（要先查谁在用） | D、X |

不在这张表里的：`@try` / Suspense、Activity、context、`@if` / `@switch` / `@for … @empty`、
nested range、native list、host ref、transition、`memo`、`useSyncExternalStore`、thread
function，这些 Block 已经支持（`docs/lynx-block-semantics.md` 的 matrix）。

## 5. 迁移路径

### 5.1 原则

- **每一片合进去都能跑、能测。** 回退在 X1 之前一直存在，作为过渡期的安全网；每一片 R 线
  做完，就从回退的原因里删掉一类。X1 才删回退本身。
- **双 backend 对拍贯穿全程。** Universal 退场之前，它是 Block 最好的 oracle（P0.1）。
- **可达性是棘轮。** P0.2 先把现状写成「已知违规」清单，之后每个 PR 只能删条目不能加。
- **「能和 catch-up 并行」= 只碰 fork 独有的文件。** fork 独有：`packages/lynx/src/core/block-*`、
  `compiled-program-*`、`program-coverage.js`、新建的文件。上游也有、所以要排在 catch-up merge
  （#419 方案 A，由另一个会话做）之后的：`compile.js`、`compile-universal.js`、`bundler.js`、
  `universal-core.ts`、`universal-template-program.ts`（上游没有这个文件，#419 变体 C 的 825 个
  error 集中在它和 `packages/lynx`）、`packages/lynx/src/root.ts`、`index.ts`、`core/transport.ts`、
  `core/protocol.ts`、`main-thread.ts`、`packages/octane/package.json`。
- **base。** 第一批落在「#413 那一批合进之后」的 `new-lynx` 上：#413 改了 `compile-universal.js`
  和 `block-component.ts` 的大片代码，matrix 也从 18 个 runtime name 变成 26 个。只有 P0.2、
  P0.3 和 #413 不重叠，可以先落在现在的 `new-lynx` 上。§4 的表和本节的「现在」以 `c2889216`
  为准，#413 合进来之后 R-f 的清单会变短。
- **和 #419 的分工。** #419 §5.1 3.iii 已经写了 catch-up 时把 fork 的 kernel slice 搬进
  `owner-kernel/`、把 Lynx 专用的 capability 挪出 core。本文**不重复**这件事：catch-up 交付的
  `owner-kernel/` 布局是 K2b 的前提（原来的 K2a 并进 catch-up）。

### 5.2 PR 列表

**P0：护栏（不改行为）**

| PR | 内容 | 依赖 | 并行 |
| --- | --- | --- | --- |
| P0.1a `test(lynx)` | 先建 corpus 和 harness：今天的双 backend 对拍只有 `block-component.test.ts:2108` 一个测试，`:128-132` 是手写的 `CARD_PLAN`，仓库里没有 `*.block.lynx.tsrx`。从 `tests/_fixtures` 的 10 个 `.lynx.tsrx` 和 #421 §4.1 的 10 个应用起步，建一个「同一 authored fixture、同一串操作，在 Universal 和 Block 上各跑一遍，比 painted tree、handle journal、event journal」的 harness | — | 是 |
| P0.1b `test(lynx)` | 在 harness 上加 #421 §4.4 PR 1 的「replay ≡ 完整重跑」对拍 | P0.1a | 是 |
| P0.2 `test(rspeedy)` | 可达性棘轮：对 production compiled-program 构建断言 chunk 里的模块集合，现有的 `universal-core.ts`、`universal-native.ts`、`universal-template-program.ts`、`universal-kernel.ts`、`core/transport.ts`、`delta-shadow.ts`、`protocol.ts`、`run-program.ts`、`main-renderer.ts`（thread function 时）写成已知违规清单；把 `runtime-compatibility.test.ts:173` 的 BTS package 列表也当成棘轮 | — | 是 |
| P0.3 `feat(rspeedy)` | 自动选择回退时打印 warning，列出 `program-coverage.js` 已经算好的 reason（D-4） | — | 是 |

**K：kernel 和类型**

| PR | 内容 | 依赖 | 并行 |
| --- | --- | --- | --- |
| K1a `refactor(lynx)` | 只改 `packages/lynx` 的 Block 侧：`block-*` / `compiled-program-*` 接口里的 `UniversalHostBatch` / `UniversalAsyncCommitTransport` / `UniversalTransaction` 等换成 Lynx 自己的类型；修 `compiled-program-block-transport.ts:3` 的 `import { type … }`；`block-root.ts` 改用 `LYNX_TRANSPORT_PROTOCOL_VERSION`。**不碰** `transport.ts`、`universal-core.ts` | — | 是 |
| K1b `refactor(lynx)` | 把 `universal-template-program.ts` 搬进 `packages/lynx`。`universal-core.ts:23-42` value import 了它（General 的 template-program mount 在 `:5084`、`:8373`、`:8794` 用），而 `octane` 不能依赖 `@octanejs/lynx`，所以只能在 X2 删掉 General 之后搬，或者在 catch-up 里按 #419 的方式处理。会动 `packages/octane/package.json:55`、`:161`、verify-dist、check-package-packs、`packages/octane/tests/lynx-block-template-lowering.test.ts`、`benchmarks/lynx-table/mts-block/derive.mjs`；`transport.ts:466` 的常量也在这里改 | X2，或并进 catch-up | 否 |
| K2b `refactor(octane)` | attempt + owner 进 owner-kernel，按 §3.5 的两种切法之一，3–5 个 PR。oracle：universal、Three、opentui、ink 的套件和 `root-transactions` benchmark 不变 | catch-up（提供 `owner-kernel/` 布局） | 否 |
| K3 `refactor(lynx)` | `@octanejs/lynx/renderer` 不再 `export *` universal-native，改为导出 kernel hook + Lynx 值构造（`createContext`、`memo`、`createPortal`、`Activity`、`lazy`）；`platform.ts`、`renderer-thread-function-feature.ts`、`block-component.ts` 改 import kernel；exports 和 compiler 的 Lynx 白名单由一个测试绑定（relaex 的做法，§7.1）。P0.2 的清单里删掉 `universal-core.ts`、`universal-native.ts` | K1a、K2b | 否 |

**C：compiler**

| PR | 内容 | 依赖 | 并行 |
| --- | --- | --- | --- |
| C0a `refactor(lynx)` | 新建 data-only 的 prop / 事件分类模块（内容取自 `client-driver.ts` 现在的分类），只让 `compiler/derive-program.ts:90` 改 import 它，不再在编译期 import `createLynxClientDriver`（C-19）。C0a 到 C0b 之间编译期和运行时各有一份分类，所以同时加一个对拍测试：同一组 prop 名和事件名，新模块和 `createLynxClientDriver` 的分类结果相等（测试文件只在 fork 有，不影响并行；C0b 之后这个测试可以删）。`packages/lynx/src/compiler/` 上游没有 | — | 是 |
| C0b `refactor(lynx)` | runtime 侧 `core/client-driver.ts` 改 import C0a 的模块，让编译期和运行时用同一份分类。`client-driver.ts` 上游也有，所以排在 catch-up 之后；如果 X2 先到，直接随 `client-driver.ts` 删掉，不用单独做 | C0a、catch-up | 否 |
| C1 `refactor(compiler)` | 接缝：background renderer 也改成 `target: 'lynx'`，加 thread selector；`isUniversalFamilyTarget` 去掉 `lynx`；`compileInternal` 加 `compileLynx` 分支，**先原样委托**给 `compileUniversal`。同时把 C-21 的几处（`compile.js:8230`、`:8411`、`:9795` 的 `dom: !isUniversalFamilyTarget(...)`，`bundler.js:1139`，`universal-runtime.js:45`，`compile-universal.js:7000`）改成显式的 `=== 'dom'` / `=== 'lynx'`。注意：background 换成 `'lynx'` 后 `:7032` 的 `lynxTemplates` 会对 background 打开、产物会变，所以委托时要按 thread 传 `lynxTemplates`，保证 Lynx 两侧产物逐字节不变；DOM / Universal / Valdi 产物不变 | catch-up | 否 |
| C2 `refactor(compiler)` | 从 `compile-universal.js` 抽共享分析：lexical analysis（`:845-1158`）、thread function（`:1159-1312`、`:1492-1886`）、main-thread pruning（`:344-538`、`:1318-1484`）、first-screen events、组件发现（`:2856-2989`、`:3693-3865`）、text inference（`:2014-2071`、`:3178-3251`）、dirty purity（`:3898-4065`）、requirement collector（`:2257-2818`）。Universal 产物逐字节不变 | C1 | 否 |
| C3 `refactor(lynx)` | `octane/internal/lynx-abi`：data-only 的 ABI 常量（对齐上游 `LYNX_COMPILER_ABI` / `LYNX_COMPILED_WIRE`）、site kind；`LynxProgramIR` 改成 Lynx 自己的类型，带依赖和纯度信息 | K1a | 部分（新增 `octane/internal/lynx-abi` 要动 `packages/octane/package.json`，排在 catch-up 后） |
| C4 `feat(compiler)` | `compileLynx` 直接从 authored AST 建 IR，覆盖 Block 已支持的全部写法；**IR 对拍**：在每个 derive 路径成功的 fixture 上，新 IR 和 `deriveLynxProgramIR` 的结果结构相等，相等之后切过去。§4 里标「编译期报错」的写法在这里加诊断 | C0a、C2、C3 | 否 |
| C5 `feat(compiler)` | background 发码从 `compileLynx` 出（不再发 `defineUniversalComponent` / `universalValue` / `universalPlan`）；Element Template 的接入（`compile-universal.js:6089-6147`）一起迁到新 IR；删 `derive-program.ts`、`derive-main-thread-program.ts`、`compile-universal.js` 里的 `lynx*` 分支；删 `block-component.ts:1644`、`:3952` 的运行时 lowering（B-5）。strong memo / inline hook memo 对 Lynx 打开与否单独评估 | C4、K3 | 否 |

**R：runtime 覆盖（每一片删掉 §4 的一类回退；runtime 部分先用手写 IR 测，compiler 部分落在 C4 之后的 `compileLynx` 上）**

| PR | 内容 | 依赖 | 并行 |
| --- | --- | --- | --- |
| R-a | 跨模块组件、动态组件 | runtime：—；compiler：C4 | runtime 部分是 |
| R-b | 动态区域，**收窄成编译期分类的 site kind**（见下） | 同上 | runtime 部分是 |
| R-c | `SPREAD` op | 同上 | runtime 部分是 |
| R-d | 组件根 host 上的事件 | 同上 | runtime 部分是 |
| R-e | portal、`main-thread:*`（`WORKLET` lane）、显式 root 进 compact wire：删掉 `general` application。会碰 `root.ts`、`index.ts`、`transport.ts`、`protocol.ts` | catch-up | 否 |
| R-f | 其余 hook 放行（逐个加可观察测试）；#413 合进来后清单会变短 | K2b | 否 |
| R-g | `lazy`：lazy chunk 的模板注册 | runtime：—；compiler：C4 | runtime 部分是 |
| R-h | namespace import 的静态解析 | C2 | 否 |

R-b 的收窄（S50613 的建议，采纳）：不做「运行时对任意 `OctaneNode` reconcile」，而是编译期把每个
hole 分类成有限的几种 site kind：

- `text-or-range`：primitive 写文本，否则是结构 range（上游 plan §4.6）；
- `element-or-empty`：`{cond && <A/>}`、三元里一边是空；
- keyed element 数组：`{items.map(x => <Row key={x.id} />)}`，复用 keyed range 和 LIS。

JSX 当值用的时候，每个字面量编译成一个匿名的 template-component；运行时只接受带 Lynx brand 的值，
不解释 plan。first screen 和 adoption 写进 R-b 的验收。

unkeyed 数组和混合形状（§8 ⑤，未定）：在 #427 的回退 warning 有数据之前，R-b **按支持设计**，
不先做成报错。做法是再加两个 site kind，仍然在编译期分类、运行时只认带 brand 的值：

- unkeyed element 数组：按 index 对齐（React 对无 key 数组的语义），长度变化走尾部 RUN / REMOVE，
  不跑 LIS；
- 混合形状：一个多态 region，值的种类（text / element / 数组 / 空）变了就整体 remount 这个
  region，种类不变时落回上面对应的 site kind。

如果数据显示这两类很少，Huxpro / manager 可以决定改成编译期报错，删掉这两个 site kind 即可，
不影响其余三种。这样 R-b 不会把 Universal 的通用 reconciler 搬回 Lynx。

**D：dev 和 prod 同一套 core**

| PR | 内容 | 依赖 | 并行 |
| --- | --- | --- | --- |
| D1 `feat(lynx)` | Block core 的 Fast Refresh：owner tracking、组件 revision；模板 digest 变了就是重建型编辑，重建 root | 可以先在现有 owner 上做，K2b 后迁 | 是 |
| D2 `feat(rspeedy)` | dev / watch 也选 Block + compiled-program；dev 下 replay 打开（今天 `compile-universal.js:3971-3979` 在 hmr 下关掉），profile 模式同样 | D1，R 线大部分 | 否 |
| D3 `test` | 测试和 benchmark 迁到 Block 路径：`packages/lynx/tests` 里 import `octane/universal*` 的 52 个文件、直接起 universal root 的约 10 个；`benchmarks/lynx-table`、`lynx-render`、`lynx-bundle-size`、`lynx-touch-frame`、`lynx-list`（§1.5）。P0.1 的对拍结果在这里固化成快照或语义断言，X2 之后不再需要 Universal 当 oracle | P0.1，R 线 | 部分 |

**X：退场**

| PR | 内容 | 依赖 |
| --- | --- | --- |
| X1 `feat(rspeedy)!` | 删自动选择和两遍编译（`program-coverage.js` 的 matrix 和 decide*）、`core` 选项（改成和上游一致的 `backend`，见 §8 第 2 条）、`programAddressing` 选项；Lynx 构建只有一种结果；§4 的「编译期报错」项生效 | 全部 R、D2、C5 |
| X2 `refactor(lynx)` | 删 General 路径：`root.ts` 的 `createUniversalRoot` 分支、`client-driver.ts`、`transport.ts`、`delta-shadow.ts`、`run-program.ts`、`protocol.ts`、`host-driver.ts`、`main-renderer.ts`、`main-thread-implementation.ts`、选择 seam；B-7 的命令侧表随之只剩 Lynx 自己用。P0.2 的清单清零 | X1、D3 |
| X3 `refactor(octane)` | 从 universal-core 删 Lynx 专用的部分：program plan 类型（`:182-435`）、Lynx 的 host capability（`:643-687`）、template capability（`:1228-1259`）、`mount-template*` / `mount-program-run` / `destroy-run` 命令、command 侧表、async commit transport 的 Lynx 部分；K1b 若还没做，在这里做。先确认 Three / opentui / ink 不用 | X2 |

### 5.3 顺序和并行

```mermaid
flowchart TD
  P01a[P0.1a corpus + harness] --> P01b[P0.1b replay 对拍]
  P01a --> D3
  P02[P0.2 可达性棘轮] --> K3
  P03[P0.3 回退 warning]
  K1a --> C3
  K1a --> K3
  C0a[C0a] --> C4
  CU --> C0b[C0b]
  CU[上游 catch-up merge<br/>含 owner-kernel 布局] --> K2b --> K3
  CU --> C1 --> C2 --> C4
  CU --> Re[R-e]
  C3 --> C4 --> C5
  K3 --> C5
  subgraph R[R-a / R-b / R-c / R-d / R-g]
  end
  C4 --> R
  K2b --> Rf[R-f]
  D1 --> D2
  R --> D2
  R --> D3
  C5 --> X1
  R --> X1
  Re --> X1
  Rf --> X1
  D2 --> X1
  X1 --> X2
  D3 --> X2
  X2 --> X3
  X2 --> K1b
```

- **第一批，只碰 fork 独有的文件：** P0.1a、P0.2、P0.3、K1a、C0a、D1，以及 R-a / R-b / R-c / R-d /
  R-g 的 runtime 部分（`block-*`、`compiled-program-*`）。R-b 最长，越早开始越好。
- **catch-up 之后：** K2b（关键路径上最难 review 的一段）、C1 → C2、R-e。
- **可以并行的：** K 线和 C 线在 C5 之前互不依赖；R 线内部互不依赖；D1 和 C 线并行。
- **粗估：** 约 30 个 PR。最难的是 K2b、C4、R-b；X2 是删代码，量大但机械。

## 6. 和 #372（R1–R11）的关系

| 项 | 变化 | 说明 |
| --- | --- | --- |
| R1 #373 | **改写** | 「独立 lowering」从「部分」变成硬要求，由 C1–C5 交付；验收加一条：Lynx 两侧 bundle 的模块图里没有 universal-core（P0.2 清零） |
| R2 #374 | **改写** | 「抽出 host-independent 的 owner / attempt / scheduler / commit services」= K2；scope 的家是 `owner-kernel/`，不是 `universal-core.ts` |
| R3 #375 | 不变 | compiled-program 路径已落地；「Block + general 走 delta-shadow」那条路不再优化，由 R-e / X2 删掉 |
| R4 #376 | **改写** | 「普通应用」= 所有应用，dev 和 prod；验收移到 X1。#421 指出的「没有测试执行插件构建的 bundle」变成 X1 的验收项 |
| R5 #377 | 内容不变 | #421 §4.4 的切分照用；P0.1 的对拍是它的前置；D2 之后 dev 也有 replay，R5 的 bug 在开发时就能碰到 |
| R6 #378 | **扩大** | 「补齐覆盖」从可选变成「要么支持、要么编译期报错」；§4 的表就是它的清单（R-a、R-b、R-d、R-g、R-h、R-f） |
| R7 #379 | **扩大** | `main-thread:*` 进 compact wire（R-e）变成必须，因为没有 general MTS 了 |
| R8 #380 | 不变 | |
| R9 #381 | 不变 | |
| R10 #382 | **简化** | 没有自动选择、没有兼容 opt-out；可达性证明由 P0.2 / X2 给出；HMR 是 D1 |
| R11 #383 | **改写** | 不再有「默认切换」：只有一个 backend。剩下的是这个 backend 的原生验收，以及 X2 / X3 的退场。见 §8 第 3 条 |

## 7. 和上游的关系

落在上游 plan seam 上的：

- `compile-lynx.js` 作为 `packages/octane/src/compiler/` 下的 sibling backend，`target: 'lynx'`，
  thread selector，按 Valdi 的方式接进 `compileInternal`（上游 plan §3、§7 Phase 3）。
- `owner-kernel/`，对外 `octane/internal/owner-kernel`，由 universal-core 和 Lynx 共同 bind
  （决定 3）。catch-up 时先对齐上游已有的 `hooks.ts`（#419 §5.1），K2b 在这个布局上继续。
- ABI：两个整数放 data-only 的 `octane/internal/lynx-abi`（决定 6）。
- 不支持的写法是编译期诊断，没有自动回退（决定 7）。
- wire 的词汇：上游 plan 本来就是从 fork 的 delta protocol v3 来的；`SPREAD`、`WORKLET`、
  `DEFINE` 这几个 op 按上游 plan §4.3 的命名加。

冲突或不同的：

| 点 | 上游 plan | 本方案 | 怎么收 |
| --- | --- | --- | --- |
| Lynx runtime 的位置 | 新写 `packages/lynx/src/compiled/` | Block core 原地演进 | 文件可以在 X2 之后改名进 `compiled/`，不影响接口 |
| 发码器的位置 | 全在 `compile-lynx.js` | IR 在 `compile-lynx.js`，发码器留在 `packages/lynx/src/compiler/`，经 backend 注入 | 上游如果要求 compiler 自包含，再把发码器搬进 compiler；ABI 是 data-only 的，搬家不改接口 |
| Universal opt-out | 默认切换后留一个 minor release 的 `backend: 'universal'` | X1 之后没有 opt-out | 工作假设：不留（§8 ②），Huxpro 可以推翻 |
| signals 和 Strong | Phase 5 的必需项 | 不在本目标里 | K2b 时在 kernel 留 read-collection 的口子（上游 plan §5.1），不实现 |
| 表示的选择（A / B / C） | Phase 2 实测决定 | 已经是 C（resident compact program） | 不重新选；上游如果实测出不同结论，按 R9 的成本工作再看 |
| template id | `moduleKey:index` + shape digest | 现在是 program address（`rspack-plugin-octane/src/program-addresses.js`） | C3 时对齐上游的形状 |
| owner-kernel 的范围 | slice 1–7（hook → owner → scheduling → transition → root services → claims → transaction） | K2b 做到 attempt + owner + hook 实现和 dispatcher | 推荐「先整体搬、后瘦身」；若 K2 要提回上游，改按上游 slice 拆（§3.5） |

### 7.1 参考：relaex 的单线程 Lynx 后端

relaex（Huxpro/relaex#623、#625，ADR `docs/decisions/0177-octane-direct-backend.md`，
`packages/octane-lynx-mt`，`main` `fce22ff4`）为「全在主线程」的模式重写过一条 Lynx 路径。
S50590 的说明，和对本方案的影响：

| relaex 怎么做 | 后来发现的问题 | 对本方案 |
| --- | --- | --- |
| lowering 切在 octane 的 universal 编译**输出之后**：`rsbuild/lower.mjs` 用 acorn 解析生成的 JS，把 `universalPlan('lynx', …)` 换成 create / update 程序（`lower.mjs:55`、`:175`）。octane 前端的 pass（TSRX、slot-hooks、hook deps、text 推断、row-memo 纯度证明）全部原样复用 | 读的是生成物不是稳定接口，升级 octane 要靠 differential test（`test/backends.test.mjs`）兜底 | 支持 C4 的切法：从共享分析出 IR，而不是解析生成物（解析生成物在本仓库也违反 `core-engineering.md` 的「不 reparse generated output」）。新旧两条路径跑同一串操作再比较，就是 C4 的 IR 对拍和 P0.1 |
| import 白名单（`lower.mjs:20`）必须和 `src/renderer.ts` 的 exports 一致，有测试守着 | — | C3 / K3 照做：`@octanejs/lynx/renderer` 的 exports 和 compiler 的 Lynx 白名单由一个测试绑定 |
| runtime 自己写（`src/runtime.ts` 约 900 行，`src/hooks.ts` 约 220 行），不用 universal-core 也不用 kernel；keyed list 是 prefix / suffix + LIS | Suspense 没有，`use(promise)` 运行时抛错（`hooks.ts:204`） | 说明 S3（私有 kernel）在功能集小的时候是便宜的；本方案要的 surface（transition、Suspense、Activity、render-phase update）大得多，仍推荐 S1 |
| 动态区域全支持：跨模块组件、hole 里的任意 renderable（文本、数组、keyed 值、条件分支）、多根 fragment；fragment 用 `s` / `r` 两张 sibling 表，不用 anchor 节点 | — | R-a / R-b 的可行性证据；fragment 的 sibling 表可以借鉴，避免 anchor 节点的 PAPI 成本 |
| 不支持的写法编译期报错（`lower.mjs:35` 的 `unsupported()`），信息里写怎么改用整个 app 的 `backend: 'universal'` | — | 和 §4 的做法一致；工作假设是不留 opt-out（§8 ②） |
| render 直接写 host、不能中途放弃 | 抛错留下写了一半的树：context 变化时 layout effect 读到旧内容；mount 途中抛错后那个位置一直坏着。补了 drain-before-effects、`tear()` / `discard()`、按树的顺序排 effect 才对齐 | Block 的 attempt / ACK / commit 分离本来就避开了这个问题；R-b 的动态区域必须保持「先收集再提交」，不能为了省事在 render 里直接发帧 |
| class fields 在 es2019 下编成 `Object.defineProperty`，mount 慢了近一倍，改成对象字面量才解决 | — | R 线新加的 per-instance 记录用对象字面量，不用 class fields；值得在 P0.2 旁边加一个 lint 或 review 检查 |
| 更新发现仍是重跑整个组件、逐 slot 比较；1,000 行表选中一行约 11.7 M 条指令（`bench/results/2026-12-20-octane-direct/select-by-rows/`） | — | 和 #421 §4 的 R5 结论一致，R5 的工作不因本方案改变 |

## 8. 决定（manager 的工作假设）

Huxpro 要求少找他汇报、由 manager 安排。下面是 **manager（S50594）2026-12-20 按 Huxpro 的目标定的
工作假设**，各条线照此执行；**Huxpro 可以推翻任何一条**，推翻时按括号里的「另一个选择」改。

1. **可以依赖共享的 `owner-kernel`，按 S1 做。**「不依赖 universal-core」读作：Lynx 的 bundle 和
   编译路径里没有 `universal-core` / Universal plan；从 universal-core 抽出来、和上游共用的平台
   无关 kernel 不算。（另一个选择：S3，K2b 换成「复制进 `packages/lynx`」，上游 merge 时 hook
   修复要手工搬。）
2. **过渡期不留 Universal opt-out。** X1 只在 R 线全部合完之后合。选项名现在就对齐上游的
   `backend`（`'compiled' | 'universal'`），替换 fork 的 `core: 'block' | 'universal'`；X1 之后只剩
   `'compiled'`。（另一个选择：照上游留一个 minor 的 `backend: 'universal'`。）
3. **删 Universal 路径（X2 / X3）的门槛：** 正确性（双 backend 对拍全绿、P0.2 清零）+ 在 Block
   今天就 eligible 的应用上不比现在慢。R11 和 ReactLynx 比的 NO-GO **不挡**退场，那仍是 R11 的
   目标。（另一个选择：退场也要求 R11 GO。）
4. **改成编译期报错，每一类报错都带迁移提示，并进 changeset**（C4 加诊断，X1 生效）：
   - `useInsertionEffect`：今天 Universal 能跑，Block 运行时拒绝。迁移提示：改用
     `useLayoutEffect`。
   - `useFormStatus`、`requestFormReset`：Lynx 没有 `<form>`。迁移提示：用自己的 pending state。
   - `bindtap="字符串"`、`ref="字符串"`：今天在 Universal 下静默无效。迁移提示：传函数 / ref 对象。
   - `export * from 'octane'`、`import('octane')`、把 namespace 当值传走（静态的 `O.useState()`
     支持，R-h）。迁移提示：改成具名 import。
   - 跨 renderer 区域：今天 Block 运行时拒绝、Universal 能跑。迁移提示：把另一个 renderer 放进
     独立的 root。
5. **hole 里的 unkeyed 数组和混合形状：未定。** 等 S50615 的回退 warning（#427）有真实数据再定。
   在那之前 R-b 按「支持」设计（§5.2 R-b 的两个附加 site kind），不先做成报错。

## 9. 我不放心的

- **K2b 的量。** 修正后的 spike（§3.5）说明它要切 attempt + owner，`CURRENT_ATTEMPT` 出现 68
  次，量没有测。如果 catch-up 之后实测超过 2 周，考虑 S3 作为过渡。
- **R-b 收窄之后仍然是新东西。** 编译期分类的 site kind 避免了通用 reconciler。unkeyed 数组和
  混合形状暂按支持设计（§8 ⑤），多态 region 的 remount 语义和 first screen / adoption 要一起验；
  这两类在真实代码里有多少，要看 #427 的数据。
- **IR 对拍（C4）只能覆盖 derive 路径今天成功的写法。** 新支持的写法（R 线）没有旧 IR 可以对，
  只能靠 P0.1 的双 backend 对拍，而它的 corpus 今天还不存在（§1.5）。X2 之前由 D3 把对拍结果
  固化成快照或语义断言。
- **上游 catch-up 的时间。** C 线和 K2 都排在它后面；#419 估计 1–2 周，没有实测。
- **relaex 的经验（§7.1）没有改变 C4 的切法，反而支持它**；但 R-b 的工作量我是参照 relaex
  的 runtime 估的，那是单线程、render 直接写 host 的模型，搬到双线程 + ACK 上不是等价的。

## 附录：核实方法

- 依赖清单：对 `packages/lynx/src`、`packages/rspeedy-plugin-octane/src`、
  `packages/rspack-plugin-octane/src` 搜 `octane/universal*` 的 import，按 value / type 分开，
  再按选择 seam（`background-core-selection*`、`application-selection*`、
  `main-renderer-selection*`、`main-thread-application-selection*`）和 `root.ts:288-371` 分线程
  和路径。
- 回退原因：`program-coverage.js` 的 `evaluateLynxBlockEligibility`（`:1238`）、
  `evaluateLynxCompiledProgramEligibility`（`:1341`）、`collectExplicitRootReasons`（`:450`），
  加上 `compile-universal.js` 的 collector 和 `lynxTemplateEligible`（`:5604-5621`）、
  `derive-program.ts:301-351` 的 null 分支。
- DOM 形状：`runtime.ts` 和 `universal-core.ts` 的 import 列表；上游用
  `git show upstream/main:<path>`（upstream rewrite 过 history，只取了 `main` 的 shallow 一层）。
- 三个只读的 subagent 分别通读了 compile time、runtime、工具链和 DOM / 上游的源码；本文引用的
  关键行号（C-1、C-2、C-3、B-2、B-5、D-1 等）我对着 `c2889216` 重新看过。
