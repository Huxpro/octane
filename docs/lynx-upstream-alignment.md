# new-lynx 与 upstream 对齐方案

状态：**已定方案 A**（2026-12-20，Huxpro 选定；catch-up 由另一个会话执行）。
同时定的方向：new-lynx 路线完全不依赖 `universal-core`，Lynx 和 DOM 一样是一等平
台（§5.2）。本文只做分析和试合并，没有往 upstream 发任何东西，也没有合并任何 PR。

- fork：`Huxpro/octane`，`new-lynx` = `c2889216f`（2026-09-30），候选
  `integration/optimal-lynx-candidate` = `4e67fa04a`（PR #413 的 head）。
- upstream：`octanejs/octane`，`main` = `85f6f9b82`（2026-12-20，`octane@0.42.0`）。
- 相关：路线图 #372、R1 #373、upstream issue
  [octanejs/octane#1055](https://github.com/octanejs/octane/issues/1055)。

## 1. 结论

1. **upstream rewrite 过 history。** `git merge-base` 给出的是 6 月的
   `5e7a82b49`，不能用。真正的同步点是 v0.1.47：upstream `2cb7ee288` 和 fork
   `d5175ca89` 的 tree 完全相同（`8dd18396a5`）。直接 `git merge upstream/main`
   会把整个仓库当成 add/add；先用一个 `-s ours` 的 bridge merge 接上 history，
   之后才是正常的三方合并（§3.1）。
2. **实际距离**：从同步点算，upstream 多 2,343 个 commit（约 16,000 个文件，口径见 §2.1），候选
   多 695 个非 merge commit（1,288 个文件）。两边都改过的文件只有 **191 个**。
3. **试合并**：138 个文件冲突。其中约 95 个是机械的（80 个
   `audit/react-parity.json` 的 lockfile hash、lockfile、生成文件、CI）。剩下
   约 45 个是语义冲突，集中在 `universal-core.ts`（58 个 hunk）、
   `compile-universal.js`（14 个）、compiler 的 5 个 glue 文件、
   `packages/lynx` 的 transport 和 main-thread。
4. **没有合通。** 两种 naive 的 hunk-level 解法（全取 ours、全取 theirs）都让
   compiler 无法加载，Vitest 起不来，所以「测试挂多少」目前的答案是：机械解法下
   一个测试都跑不了。把 `universal-core.ts` 整个换成 upstream 版本后，
   `packages/lynx` 有 825 个 type error（§3.3）。这是手工合并的工作量下限。
5. **#1055 的状态**：open，没有 comment，没有 assignee。upstream 在 2026-10-04
   合了一份 997 行的 plan（`docs/lynx-compiler-backend-plan.md`），**明确把
   `new-lynx` 列为 prior art**，并决定「在 `main` 上独立实现，把 fork 的代码按
   reviewed slice 移植过去」。之后只落了 Phase 1 的 benchmark 和 Phase 2 的第一
   个 kernel slice（`owner-kernel/hooks.ts`），10 月 4 日以后实现上没有新进展：没有
   `target: 'lynx'`，没有 `compile-lynx.js`。
6. **推荐**：在 R1 动 compiler 之前先做一次 catch-up merge，之后按固定节奏
   merge，同时让 R1/R2 的新接口直接落在 upstream plan 定的 seam 上。把握见 §5。

## 2. 实际差多远

### 2.1 History

| 事实 | 值 |
| --- | --- |
| `git merge-base new-lynx upstream/main` | `5e7a82b49`（2026-06-24，rewrite 前的最后一个公共 commit） |
| fork `main` 领先这个点 | 957 个 commit，patch-id 和 upstream 对不上（SHA 全变了），但 849 个 subject 全部能在 upstream 找到 |
| fork `main`（`6079a6804`）对应的 upstream commit | `8337240a58`（#723），tree 相同 |
| `new-lynx` 最后一次同步 upstream | `5f770ce95d`「merge upstream octane v0.1.47 (d5175ca8)」，PR #229，2026-08-28 |
| 逻辑同步点 | fork `d5175ca89` ≡ upstream `2cb7ee288`（2026-08-26），tree 都是 `8dd18396a5` |
| upstream 从同步点到现在 | 2,343 个 commit；改动的文件数随 rename detection 口径不同：完整 rename detection（`diff.renameLimit=30000`）16,057，git 默认设置 16,351，不做 rename detection（`--no-renames`）16,980；+2.68M / −254k 行；`octane` 0.1.47 → 0.42.0 |
| `new-lynx` 从同步点到现在 | 630 个非 merge commit，1,217 个文件 |
| 候选从同步点到现在 | 695 个非 merge commit，1,288 个文件（比 `new-lynx` 多 86 个 commit） |
| upstream 的速度 | 12 月前 20 天 446 个 commit |

### 2.2 按区域

从逻辑同步点算。「文件」是改动的文件数。

| 区域 | upstream | 候选 | 说明 |
| --- | --- | --- | --- |
| `packages/octane/src/compiler/` | 108 个文件，+74,312 / −7,235，573 个 commit | 9 个文件，+3,073 / −231 | upstream 加了 Strong 系列、signals、native read、TypeScript 输出、Valdi writer；`compile.js` 一个文件 +20,799 / −4,405 |
| client runtime | `runtime.ts` 从 32,167 行拆到 545 行，新目录 `runtime/` 36 个文件 +67,145（#2103「next runtime redesign」） | 没动 | 不冲突，但所有依赖 runtime 内部结构的代码要重新核对 |
| `runtime.server.ts` | +7,355 / −1,669 | 没动 | 不冲突 |
| universal renderer（`universal*.ts`） | 7 个文件，+6,426 / −1,534；`universal-core.ts` 64 个 commit | 3 个文件，+4,892 / −1,204（含新文件 `universal-kernel.ts`、`universal-template-program.ts`） | **冲突最重的地方**，见 §3.2 |
| `owner-kernel/` | 新增 `hooks.ts`（190 行，#1714） | 无 | 和 fork 的 `universal-kernel.ts` 第一个 slice 是同一件事 |
| `signals/`、`data/` | 新增 80 个文件，+28k | 无 | 不冲突 |
| `packages/lynx/` | 35 个文件，+2,871 / −358，24 个 commit | 207 个文件，+82,843 / −5,123 | upstream 的改动小，但有 2 个是 fork 自己提上去的（#885、#909），形状和 fork 内的版本不同 |
| `packages/rspeedy-plugin-octane/` | 11 个文件，+34 / −23（52 个 commit 里 40 个是 version bump） | 51 个文件，+8,368 / −257 | 基本只有 fork 在改 |
| `packages/rspack-plugin-octane/` | 37 个文件，+6,983 / −193 | 16 个文件，+2,051 / −10 | 6 个文件冲突 |
| `benchmarks/lynx*` | 36 个文件，+2,623 / −381 | 551 个文件，+540k | 10 个文件冲突 |
| `.github/` | 35 个文件，+2,737 / −412，88 个 commit | 8 个文件，+54 / −35 | `ci.yml` 22 个 hunk；upstream 删了 `draft-agent-prs.yml` |
| `scripts/` | 316 个文件，+33,610 / −6,067 | 3 个文件 | 1 个文件冲突 |
| 其它 binding | `base-ui`、`floating-ui` 等大量新增和重写 | 每个包只改了 `audit/react-parity.json` 的 lockfile hash | 80 个机械冲突 |

## 3. 试合并

### 3.1 做法

```bash
git remote add upstream https://github.com/octanejs/octane.git
git fetch --unshallow origin && git fetch upstream main
git switch -c trial origin/integration/optimal-lynx-candidate

# bridge：两边 tree 相同，所以 -s ours 是语义正确的 no-op，只是把 upstream 的
# rewritten history 记成祖先，让后面的 merge 用 2cb7ee288 当 merge-base。
git merge -s ours 2cb7ee288 -m "chore: bridge rewritten upstream history at v0.1.47"
git merge-base HEAD upstream/main   # → 2cb7ee288

git -c merge.renameLimit=30000 merge --no-commit --no-ff upstream/main
```

没有 bridge 的话，merge-base 是 `5e7a82b49`，26,000 多个文件两边都算「新增」。

试合并的分支没有 push：这台机器只能推本 PR 的分支，而且合并结果起不来，当
draft PR 没有 CI 证据价值。上面的命令可以完整复现。

### 3.2 冲突

138 个文件：128 个 content，4 个 add/add，6 个 modify/delete。

**机械的（约 95 个文件）**

| 文件 | 数量 | 怎么解 |
| --- | ---: | --- |
| `packages/*/audit/react-parity.json` | 80（其中 5 个 upstream 已删） | 两边都只改了 `lockfileSha256`；取 upstream，重新生成 |
| `pnpm-lock.yaml` | 1（36 个 hunk） | 取 upstream，`pnpm install` 重新生成 |
| `docs/packages.md`、`octane-evals/.../manifest.jsonl` | 2 | 生成文件，重新生成 |
| `package.json`、`.prettierignore`、各 README | 6 | 两边并集 |
| `.github/workflows/ci.yml`、`draft-agent-prs.yml`、`scripts/ci-workflow.test.mjs` | 3 | fork 只是让 CI 在 `new-lynx` 上跑；在 upstream 版本上重新加这几行 |

**语义的（约 45 个文件）**

| 文件 | hunk | 冲突行 | 性质 |
| --- | ---: | ---: | --- |
| `packages/octane/src/universal-core.ts` | 58 | 3,110 | 两边做了同一个重构的不同版本。fork 把 hook cell、transition controller、owner claim、scheduler、root services 抽到 `universal-kernel.ts`，并加了 746 行 Lynx 专用的 program / template capability。upstream 把 hook cell 抽到 `owner-kernel/hooks.ts`，同时做了 runtime redesign、signal 绑定、layout phases、cache、async-transport root 的 time-slicing |
| `packages/octane/src/compiler/compile-universal.js` | 14 | 540 | fork 的 `lynxTemplates`、main-thread pruning、dirty-component 候选；upstream 的 scoped CSS、`Children`、Strong 初值、signal host binding |
| `compile.js`、`bundler.js`、`slot-hooks.js`、`index.d.ts`、`vite.d.ts` | 10 | 约 260 | 多数是 import 和 `'lynx'` target plumbing 的并集；`slot-hooks.js` 里 fork 的 main-thread source pruning 要重新接到 upstream 改过的 edit pipeline 上；`vite.d.ts` 的 renderer 类型 upstream 搬到了 `renderers.d.ts` |
| `packages/lynx/src/main-thread.ts` | 2 | 2,749 | fork 把这个文件拆成了多个模块（−2,771 行）；upstream 在原文件上改了 70 行（#1700、#885）。要把这 70 行移植到 fork 拆出来的模块里 |
| `packages/lynx/src/core/transport-codec.ts` 及 3 个测试 | add/add | 约 550 | #885 在两边是不同的实现；fork 多了 frame state（`createLynxTransportFrameState` 等） |
| `packages/lynx/src/core/transport.ts`、`main-renderer.ts`、`background-lifecycle.ts`、`profiling.ts` | 13 | 234 | 同上，transport 和 readiness（#909） |
| `packages/lynx/tests/*` | 9 个文件 | 约 600 | 跟着源码走 |
| `packages/rspack-plugin-octane/src/*`、rspeedy 的 `toolchain-lanes.js`、`package.json` 及测试 | 10 个文件 | 约 220 | loader 选项和 toolchain lane（upstream pin 了 webpack 5.112.0） |
| `benchmarks/lynx-table`、`lynx-render`、`lynx-bundle-size` | 10 个文件 | 约 600 | upstream 给 lynx-render 加了 first screen / adoption / wire bytes 的测量（#1707），和 fork 的 stage 仪表重叠 |
| `packages/transition-group`、`three`、`octane/tests` | 8 个文件 | 约 200 | 小 |

### 3.3 能不能跑

环境：Node 22.23.5，pnpm 12.9.1，`pnpm install --no-frozen-lockfile` 成功。
typecheck 是 `octane-tsc --noEmit`，覆盖 `packages/octane`、`packages/lynx`
（含 testing）、rspeedy 和 rspack plugin 的 tsconfig。

| 变体 | typecheck | Vitest |
| --- | --- | --- |
| A：冲突 hunk 全取候选（ours） | 790 个 error，753 个在 `universal-core.ts`（upstream 无冲突的改动引用了被 ours 丢掉的定义） | 起不来：`bundler.js` 导出未定义的 `reexportedContract`，`compile-universal.js` 语法错 |
| B：冲突 hunk 全取 upstream（theirs） | `universal-core.ts` 语法错，后面的 semantic error 被挡住 | `--project lynx --project rspeedy-plugin`：96 个文件里 91 个失败（core 加载不了）；`--project octane`：起不来，`bundler.js` 引用了被 theirs 丢掉的 `isUniversalFamilyTarget` |
| C：B 的基础上 `universal-core.ts` 整个换成 upstream 版本 | **825 个 error，全部在 `packages/lynx` 和 `universal-template-program.ts`** | 没跑（compiler 同 B） |

变体 C 的 825 个 error 里，332 个是 `main-thread.ts` 取了 upstream 整个文件造成
的假象。其余约 490 个是真的：fork 的 Lynx 代码依赖 fork 在 core 里加的东西，
upstream 的 core 没有。缺的 export 主要是：

- `octane/universal/native`：`UniversalProgramPlan`、`UniversalProgramAddress`、
  `UniversalProgramCreate`、`UniversalHostProgramManifest`、
  `UniversalHostProgramAddress`、`UniversalHostTemplateCapability`、
  `UniversalTemplateHostPlacement`、`UniversalTemplateEnv`、
  `recordUniversalProgramCommand`、`recordUniversalProgramRangeCommand`、
  `universalProgramRangeCommandSlot`、`universalProgramCommandWire`、
  `createUniversalHookScope`、`UniversalHookScope`、`runUniversalEventScope`、
  `universalSuspensionThenable`。
- host command 的 union（`mount-template-range`、`destroy-run` 等）在 upstream
  的 core 里不存在或形状不同。

**这次没做的**：没有手工解那 45 个语义冲突，所以没有「合通后的测试数」。原因
是 `universal-core.ts` 的 58 个 hunk 要逐个决定 kernel 边界落在哪边，这是真正
的落地工作，草率解出来的测试数字没有参考价值。估计工作量见 §5。

## 4. upstream #1055 和 R1（#373）

### 4.1 #1055 现在的状态

- Issue：`domgan-oai` 2026-09-11 开，标题「Add a dedicated Lynx compiler backend
  and remove universal-renderer dependency」，open，无 comment、无 assignee、
  无关联 PR。
- 2026-10-04 `trueadm` 合了 5 个引用它的 commit：
  - #1699 `docs/lynx-compiler-backend-plan.md`（合入时 997 行，之后 #1707 和
    #2103（10-17）又改过，现在 1,025 行；状态「approved」，§10
    的 9 个决定全部按推荐通过）；
  - #1714 `owner-kernel/hooks.ts`（Phase 2 的 slice 1：hook cell 和 update
    queue）；
  - #1707、#1710 lynx-render 的 first screen / adoption / wire bytes 测量
    （Phase 1）；
  - #1700 dense first mount 的修复。
- 10 月 4 日之后（实现上）：`owner-kernel/` 只被 #2238、#3237 顺带改过；没有
  `compile-lynx.js`，没有 `octane/internal/lynx-abi`，没有
  `packages/lynx/src/compiled/`，compiler 的 target 还是 `dom | universal |
  valdi`。Phase 2 的剩余 6 个 slice 和 Phase 3–8 都没开始。
- upstream 这段时间对 universal 的投入在别处：scoped CSS（#2215）、`Children`
  （#2207）、signal host binding（#3178）、layout phases（#3237）、
  async-transport root 的 time-slicing（#3477）、cache（#3702）。Valdi writer
  很活跃（12 月有 8 个 PR）。

upstream plan 对 fork 的判断（§2.4、§10 决定 1）：

- 采用 fork 的 L0 测量结果、delta protocol v3 的词汇（`RUN`、`SET`、
  `SET-RUN`、`REMOVE`、`CLEAR`、`MOVE`、`VIS`）和 publication 规则；
- 「port its code by reviewed slices with attribution」；
- 不把 fork 当主载体，理由是两条：它从 universal plan **派生** program
  （`derive-program.ts`），而且落后 `main` 太多。

### 4.2 和 R1 一致的地方

| 接口 | upstream plan | R1（#373）/ #372 |
| --- | --- | --- |
| 独立 lowering | `target: 'lynx'` + sibling `compile-lynx.js` | 「Lynx sibling lowering」，「独立 backend 的目标是移除运行时重建表示」 |
| 一个 IR，两侧输出 | `LynxTemplateIR` → main 的 `create_T` + site table，background 的 component + descriptor | 「共同 IR、独立双侧发码」 |
| 共享前端 | 共享 analysis、hook transform、thread / worklet pass、一次 print、COW AST | 相同 |
| ABI | 两个整数 + pair digest，注册前拒绝错配，cache key 含 target / thread / ABI | 「校验 paired bundle 的版本 / 布局，注册或执行前拒绝不匹配；缓存含 target、thread、compiler / ABI、配置」 |
| 最小 owner 语义 | owner kernel：hook、scheduler、attempt、commit phase | R2（#374）「最小组件 scope 与 render-attempt / commit 语义」 |
| wire | `(instance, site)` 地址 + 标量 + 结构 opcode，直接采用 fork 的 v3 | fork 已有 |
| fallback | 没有静默的 universal fallback | 「禁止以 Universal runtime fallback 伪装覆盖」 |
| 第一个里程碑 | stateful keyed row：first screen → adoption → tap → update → teardown | #372 里程碑 1，几乎逐字相同 |

### 4.3 冲突的地方

| 点 | upstream | fork 现状 | 怎么收 |
| --- | --- | --- | --- |
| kernel 的位置 | `packages/octane/src/owner-kernel/`，对外是 `octane/internal/owner-kernel` | `universal-kernel.ts`（549 行，已经抽了 hook cell、transition、claim、scheduler、root services） | fork 走得更远，但名字和路径用 upstream 的。slice 1 两边的 export 名字基本相同，直接换；后面的 slice 搬到 `owner-kernel/` 下 |
| compiler 入口 | `compile-lynx.js` 在 `packages/octane/src/compiler/`，不经过 `compileUniversal` | `target: 'lynx'` 已被接受，但走 `isUniversalFamilyTarget` → `compile-universal.js` 的 `lynxTemplates` 分支，再由 `packages/lynx/src/compiler/derive-*.ts` 派生 | R1 本来就要替换派生。新 lowering 放 upstream 定的位置 |
| Lynx 专用的东西放在 core 里 | #1652 把 template program 收到 `universalHostTemplates` opt-in 后面，目标是 Lynx 不再依赖 universal 的 export | `UniversalProgramPlan` 等十几个 Lynx 专用类型和函数加在 `universal-core.ts` / `octane/universal/native` | 这是合并时最痛的一块（§3.3）。R1 之后这些应该搬进 Lynx 自己的 runtime |
| backend 选择 | 显式的 whole-app `backend: 'compiled'`，不支持的构造编译失败 | 两遍选择，whole-entry universal fallback；`core: 'block'` 仍可能带 universal plan descriptor | 采用 upstream 的显式选择 |
| signals 和 Strong | 是 target 的一部分（Phase 5），gate 里有 signal / Strong 的正确性要求 | 路线图里没有；R5 的「受影响计算」是基于 hook 的 | merge 之后 core 里有 signals 和 Strong，但 Lynx 侧的接入是新工作，要加进路线图 |
| ABI 的形状 | `LYNX_COMPILER_ABI`、`LYNX_COMPILED_WIRE` 两个整数，放 data-only 的 `octane/internal/lynx-abi`；template id 是 `moduleKey:index` | R1 写的是 build / module / template / site / slot / generation 的职责，没定常量和模块 | 用 upstream 的命名和模块位置 |
| Element Template | 不在范围内（「the fork's experiment stays a separate capability study」） | 有实验性的 ET backend（#383） | 不冲突，留在 fork |

## 5. 方案

| 方案 | 内容 | 成本 | 风险 |
| --- | --- | --- | --- |
| **A. catch-up merge + 定期 merge，R1/R2 落在 upstream 的 seam 上** | 先合 #413 那一组 PR；做 bridge + 一次 catch-up merge；之后每 1–2 周 merge 一次；R1 的 `compile-lynx.js`、`owner-kernel/`、ABI 常量按 upstream plan 的位置和命名来 | 第一次：估计 1–2 周的 agent 工作（`universal-core.ts` 58 个 hunk、约 490 个真 type error、transport 的两个版本合一、CI 重新接）。之后每次 merge 的成本取决于还有多少 fork 代码留在 `universal-core.ts` 和 `compile-universal.js` 里 | catch-up 期间 R1–R4 停一下；旧的 universal-derived Lynx 路径也要移植到新 core，虽然路线图打算退役它；upstream 的 runtime redesign 可能带来不冲突但行为变了的地方，要靠 lynx 的 1,239 个测试兜 |
| **B. 把 Lynx backend 整理成一组向 upstream 提的 PR** | 按 upstream plan 的 phase 顺序：kernel slice 2–7 → 手写 spike → `compile-lynx.js` → …，fork 只做暂存 | 每个 slice 要过 upstream 的 gate（universal / Three / conformance 套件、lynx-render AB/BA 九次采样）；节奏由 upstream review 决定 | 对外动作，要 Huxpro 决定；upstream 要求 signals + Strong 才算可用，范围比 #372 大；upstream 这条线的实现已经停了两个半月，review 带宽未知 |
| **C. 暂不对齐，做到里程碑 1（R1–R4）再说** | 维持现状 | 现在是零 | 距离按每天约 20 个 commit 增长；R1 要改的 `compile.js` / `compile-universal.js` 正是 upstream 改得最多的地方（573 个 commit），R1 做完再合等于重做一遍 plumbing；拿不到 signals、Strong、runtime redesign |
| **D. 一次性 rebase** | 把 695 个 commit rebase 到 upstream | 和 A 的冲突一样多，但要按 commit 重复解 | history 被改写，40 多个 open PR 全部失效；相对 A 没有任何好处 |

**推荐 A，并把 B 作为 A 之后的方向留着。** 把握：

- A 55% / B 22% / C 20% / D 3%。

为什么是这个数：

- A 最高，因为 R1 还没开始动 compiler，现在是 catch-up 最便宜的时刻，而且
  upstream 的 plan 和 R1 在接口上几乎一致，按它的 seam 来写没有额外设计成本，
  还让以后的 merge 越来越便宜、B 随时可以启动。
- A 没有更高，因为我没有把试合并做通：第一次 catch-up 的 1–2 周是从冲突规模
  估的，不是实测。如果 `universal-core.ts` 合完后 lynx 套件大面积挂，成本会
  翻倍。
- B 排第二：upstream 的 plan 明说了要按 slice 移植 fork 的代码，而且自己停在
  Phase 2 slice 1，fork 是现成的实现来源。但它是对外动作，而且 #372 写了「不把
  upstream 合并作为前置条件」。B 也需要先做 A 的 catch-up 才能提得上去。
- C 的 20% 对应这种情况：如果 fork 的目标是独立的产品线、不打算回 upstream，
  而且里程碑 1 有硬的时间要求，那先冲 R1–R4 是合理的。

什么会改变这个判断：

- Huxpro 明确 fork 长期独立 → C 上升，A 的「按 upstream seam 写」那一半失去
  意义。
- upstream 重新开始做 #1055（出现 `compile-lynx.js` 或 kernel slice 2）→ B 上
  升，A 的 catch-up 更急，因为两边会在同一批文件上各写一遍。
- catch-up merge 实际做下来超过 3 周 → 重新考虑只 cherry-pick upstream 的
  compiler 前端（Strong、signals）而不合 core。

### 5.1 如果选 A，顺序

1. 把 #413 里的 PR 按它列的顺序合进 `new-lynx`（这一步和对齐无关，本来就要
   做），让合并的 base 固定下来。
2. 单独一个 PR：bridge merge（`-s ours 2cb7ee288`）。它不改 tree，CI 应该全
   绿，可以先合。
3. catch-up merge 的 PR，按这个顺序解：
   1. 机械的 95 个文件；
   2. compiler glue 5 个文件，让 compiler 能加载，此时 DOM 的测试应该恢复；
   3. `universal-core.ts`：以 upstream 的版本为底，hook cell 用 upstream 的
      `owner-kernel/hooks.ts`，fork 的其它 kernel slice 搬到 `owner-kernel/`
      下。fork 加在 `universal-core.ts` 里的 Lynx 专用 program / template
      capability 不再加回 core：按 §5.2 的方向，catch-up 时把它们挪进
      `packages/lynx`（或 `owner-kernel/` 里真正 host-neutral 的部分）。如果
      为了让现有 Lynx 路径先跑通而临时加回，要在 PR 里列清单，并明确由 R1/R2
      移出；
   4. `compile-universal.js`；
   5. `packages/lynx` 的 transport 和 main-thread；
   6. rspack / rspeedy plugin、benchmarks、CI。
4. 验收：`pnpm typecheck`、`--project octane`、`--project lynx`（合并前
   1,239 个测试）、`--project rspeedy-plugin`（147 个）、
   `benchmarks/lynx-table/stages/*.test.mjs`，再加一次 lynx-render 的前后对
   比。
5. 之后每 1–2 周 merge 一次 upstream，R1/R2 的新代码按 §4.3 的「怎么收」落位。

### 5.2 已定的方向：Lynx 不依赖 `universal-core`

Huxpro 定的方向是 new-lynx 路线完全不依赖 `universal-core`，Lynx 和 DOM 一样是
一等平台。它和 upstream plan（§3.2–§3.4、§6）一致：upstream 也要让 Lynx 的
compiled 产物图里没有 universal 的执行路径，只共享 owner kernel。对本方案的影
响：

- §3.3 的 825 个 type error 里，真正的那约 490 个来自 fork 在 core 里加的
  Lynx 专用 export（`UniversalProgramPlan` 等）。这些按方向应搬出 core，而不是
  在每次 merge 时重新合进 `universal-core.ts`。搬得越早，定期 merge 越便宜。
- 共享的只有 host-neutral 的 owner kernel（hook、scheduler、attempt、commit
  phase），放 `packages/octane/src/owner-kernel/`，和 upstream 同名同位置。
- R1（#373）、R2（#374）验收时加一条：Lynx 两侧产物的 import 图不经过
  `universal-core` / `octane/universal/native`（upstream plan §6 的
  bundle-reachability 检查可以直接用）。
- 现有从 universal plan 派生的 Lynx 路径（`derive-program.ts`、whole-entry
  fallback）在 R1–R4 跑通前还要能用，所以 catch-up 期间可能仍要依赖 core；这
  是过渡状态，要有清单和退出的 owner。

## 6. 要人定的

- ~~@Huxpro：选 A / B / C 里的哪个。~~ 已定 A（2026-12-20）。
- @Huxpro：fork 长期是要回 upstream 还是独立。选了 A 之后，R1 的新接口默认按
  upstream 的命名和位置来（§4.3）；如果长期独立，这条可以放松。
- @Huxpro：要不要和 upstream 就 #1055 通个气（评论、issue 或 PR 都是对外动
  作，本文没有做）。upstream 的 plan 已经公开引用了 fork 的 #372。
