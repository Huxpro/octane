# R5 probe：更新发现的计数

[现状核实报告](./README.md) §4.1 的数据来源。这些文件没有提交进测试目录：计数用的 6 行 patch 不该进
产品代码，报告 §4.4 的第 1 个 PR 建议把它们换成 `__OCTANE_LYNX_PROFILE__` 下的正式计数再落地。

## 怎么跑

在 `integration/optimal-lynx-candidate` 的 `4e67fa04a` 上：

1. 把下面的 fixture 存成 `packages/lynx/tests/_fixtures/r5-probe.block.lynx.tsrx`。后缀
   `.block.lynx.tsrx` 让 `vitest.config.js` 的 `octane:lynx-block-application-fixtures` 插件按
   production background 层的配置编译它（`compiler-program-ir`、`hmr: false`、`profile: false`）。
2. 复制 `packages/lynx/tests/block-component.test.ts` 为 `r5-probe.test.ts`，把下面的驱动代码接在
   文件末尾。它复用那个文件里的 `blockColumn`、`deliverTo`、`residentRunProgram` 等 helper。
3. 对 `packages/lynx/src/core/block-component.ts` 打下面的计数 patch。
4. `pnpm vitest run --project lynx packages/lynx/tests/r5-probe.test.ts -t "R5 probe"`。

## 计数的含义

| 列 | 含义 |
| --- | --- |
| `app` / `row` / `child` | root 组件、行组件、hole 里的子组件的函数体执行次数。用模板里一个不依赖 state 的 hole（`{tickApp()}` 等）计数：组件体每跑一次，这个 hole 求值一次；dirty replay 不求值它 |
| `forBody` | `list.render(item, index)` 的调用次数，即 `@for` 体被求值的次数 |
| `scan` | `renderRange` 里三个对齐 / 对换 / 删除扫描循环的迭代次数 |
| `full` | `renderRange` 保守路径主循环的迭代次数 |
| `commits` / `bytes` | 这一步产生的 commit 数，以及 `JSON.stringify(commit.batch).length` 之和 |

每一行是「这一步相对上一步」的增量。

## 全部结果

| N | 应用 | 步骤 | `app` | `row` | `child` | `forBody` | `scan` | `full` | commits | bytes |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | A pure setup | mount | 1 | 0 | 0 | 0 | 0 | 0 |  |  |
| 10 | A pure setup | bump | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | A pure setup | bump | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | B +useCallback | mount | 1 | 0 | 0 | 0 | 0 | 0 |  |  |
| 10 | B +useCallback | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | B +useCallback | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | B2 member read in setup | mount | 1 | 0 | 0 | 0 | 0 | 0 |  |  |
| 10 | B2 member read in setup | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 97 |
| 10 | B2 member read in setup | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 97 |
| 10 | C bench-shaped table | mount | 1 | 10 | 0 | 10 | 0 | 10 |  |  |
| 10 | C bench-shaped table | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | C bench-shaped table | select | 1 | 1 | 0 | 1 | 0 | 0 | 1 | 99 |
| 10 | C bench-shaped table | select | 1 | 2 | 0 | 2 | 0 | 0 | 1 | 147 |
| 10 | C bench-shaped table | update10th | 1 | 1 | 0 | 1 | 10 | 0 | 1 | 97 |
| 10 | C bench-shaped table | swap | 1 | 0 | 0 | 0 | 12 | 0 | 1 | 134 |
| 10 | C bench-shaped table | remove | 1 | 0 | 0 | 0 | 9 | 0 | 1 | 154 |
| 10 | C bench-shaped table | append | 1 | 1 | 0 | 1 | 0 | 10 | 1 | 374 |
| 10 | C2 table, pure setup | mount | 1 | 10 | 0 | 10 | 0 | 10 |  |  |
| 10 | C2 table, pure setup | bump | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | C2 table, pure setup | select | 0 | 1 | 0 | 1 | 0 | 0 | 1 | 98 |
| 10 | C2 table, pure setup | select | 0 | 2 | 0 | 2 | 0 | 0 | 1 | 145 |
| 10 | F table, call in row prop | mount | 1 | 10 | 0 | 10 | 0 | 10 |  |  |
| 10 | F table, call in row prop | bump | 1 | 0 | 0 | 10 | 0 | 10 | 1 | 94 |
| 10 | F table, call in row prop | select | 1 | 1 | 0 | 10 | 0 | 10 | 1 | 98 |
| 10 | F table, call in row prop | select | 1 | 2 | 0 | 10 | 0 | 10 | 1 | 145 |
| 10 | G table, inline host rows | mount | 1 | 0 | 0 | 10 | 0 | 10 |  |  |
| 10 | G table, inline host rows | bump | 1 | 0 | 0 | 10 | 0 | 10 | 1 | 94 |
| 10 | G table, inline host rows | select | 1 | 0 | 0 | 10 | 0 | 10 | 1 | 98 |
| 10 | G table, inline host rows | select | 1 | 0 | 0 | 10 | 0 | 10 | 1 | 145 |
| 10 | D stateful rows | mount | 1 | 10 | 0 | 10 | 0 | 10 |  |  |
| 10 | D stateful rows | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | D stateful rows | rowTap | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 95 |
| 10 | D2 memo(stateful row) | mount | 1 | 10 | 0 | 10 | 0 | 10 |  |  |
| 10 | D2 memo(stateful row) | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | D2 memo(stateful row) | rowTap | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 95 |
| 10 | D3 stateful rows, member-read row prop | mount | 1 | 10 | 0 | 10 | 0 | 10 |  |  |
| 10 | D3 stateful rows, member-read row prop | bump | 1 | 10 | 0 | 10 | 0 | 10 | 1 | 94 |
| 10 | D3 stateful rows, member-read row prop | rowTap | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 95 |
| 10 | E stateful child in hole | mount | 1 | 0 | 1 | 0 | 0 | 0 |  |  |
| 10 | E stateful child in hole | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 10 | E stateful child in hole | childTap | 0 | 0 | 1 | 0 | 0 | 0 | 1 | 90 |
| 1000 | A pure setup | mount | 1 | 0 | 0 | 0 | 0 | 0 |  |  |
| 1000 | A pure setup | bump | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | A pure setup | bump | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | B +useCallback | mount | 1 | 0 | 0 | 0 | 0 | 0 |  |  |
| 1000 | B +useCallback | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | B +useCallback | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | B2 member read in setup | mount | 1 | 0 | 0 | 0 | 0 | 0 |  |  |
| 1000 | B2 member read in setup | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 99 |
| 1000 | B2 member read in setup | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 99 |
| 1000 | C bench-shaped table | mount | 1 | 1000 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | C bench-shaped table | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | C bench-shaped table | select | 1 | 1 | 0 | 1 | 0 | 0 | 1 | 99 |
| 1000 | C bench-shaped table | select | 1 | 2 | 0 | 2 | 0 | 0 | 1 | 147 |
| 1000 | C bench-shaped table | update10th | 1 | 100 | 0 | 100 | 1000 | 0 | 1 | 5697 |
| 1000 | C bench-shaped table | swap | 1 | 0 | 0 | 0 | 1002 | 0 | 1 | 138 |
| 1000 | C bench-shaped table | remove | 1 | 0 | 0 | 0 | 999 | 0 | 1 | 162 |
| 1000 | C bench-shaped table | append | 1 | 1 | 0 | 1 | 0 | 1000 | 1 | 390 |
| 1000 | C2 table, pure setup | mount | 1 | 1000 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | C2 table, pure setup | bump | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | C2 table, pure setup | select | 0 | 1 | 0 | 1 | 0 | 0 | 1 | 98 |
| 1000 | C2 table, pure setup | select | 0 | 2 | 0 | 2 | 0 | 0 | 1 | 145 |
| 1000 | F table, call in row prop | mount | 1 | 1000 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | F table, call in row prop | bump | 1 | 0 | 0 | 1000 | 0 | 1000 | 1 | 94 |
| 1000 | F table, call in row prop | select | 1 | 1 | 0 | 1000 | 0 | 1000 | 1 | 98 |
| 1000 | F table, call in row prop | select | 1 | 2 | 0 | 1000 | 0 | 1000 | 1 | 145 |
| 1000 | G table, inline host rows | mount | 1 | 0 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | G table, inline host rows | bump | 1 | 0 | 0 | 1000 | 0 | 1000 | 1 | 94 |
| 1000 | G table, inline host rows | select | 1 | 0 | 0 | 1000 | 0 | 1000 | 1 | 98 |
| 1000 | G table, inline host rows | select | 1 | 0 | 0 | 1000 | 0 | 1000 | 1 | 145 |
| 1000 | D stateful rows | mount | 1 | 1000 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | D stateful rows | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | D stateful rows | rowTap | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 95 |
| 1000 | D2 memo(stateful row) | mount | 1 | 1000 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | D2 memo(stateful row) | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | D2 memo(stateful row) | rowTap | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 95 |
| 1000 | D3 stateful rows, member-read row prop | mount | 1 | 1000 | 0 | 1000 | 0 | 1000 |  |  |
| 1000 | D3 stateful rows, member-read row prop | bump | 1 | 1000 | 0 | 1000 | 0 | 1000 | 1 | 94 |
| 1000 | D3 stateful rows, member-read row prop | rowTap | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 95 |
| 1000 | E stateful child in hole | mount | 1 | 0 | 1 | 0 | 0 | 0 |  |  |
| 1000 | E stateful child in hole | bump | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 94 |
| 1000 | E stateful child in hole | childTap | 0 | 0 | 1 | 0 | 0 | 0 | 1 | 90 |

## Fixture

```tsx
import { memo, useCallback, useState } from 'octane';

export const R5 = { app: 0, row: 0, child: 0 };
const tickApp = (): string => (R5.app++, '');
const tickRow = (): string => (R5.row++, '');
const tickChild = (): string => (R5.child++, '');
const fmt = (row: ProbeRowValue): string => row.label;

export interface ProbeRowValue {
	readonly id: number;
	readonly label: string;
}
export interface ProbeProps {
	readonly rows: readonly ProbeRowValue[];
	readonly tag?: string;
}

// A: setup is only state + pure derivations (the shape dirty replay admits).
export function ProbePure(props: ProbeProps) @{
	const [count, setCount] = useState(0);
	<view class="pure">
		<text bindtap={() => setCount(count + 1)}>{'count:' + count as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// B: the same, plus one useCallback — what an ordinary handler looks like.
export function ProbeHooked(props: ProbeProps) @{
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="hooked">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// B2: pure setup, but a member read in setup (`props.rows.length`).
export function ProbeMemberRead(props: ProbeProps) @{
	const [count, setCount] = useState(0);
	const total = props.rows.length;
	<view class="member">
		<text bindtap={() => setCount(count + 1)}>{'count:' + count + '/' + total as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

function ProbeRow(
	props: {
		readonly row: ProbeRowValue;
		readonly isSelected: boolean;
		readonly onSelect?: (id: number) => void;
		readonly label?: string;
	},
) @{
	<view class={['row', props.isSelected && 'danger']}>
		<text>{props.row.label as string}</text>
		<text>{tickRow() as string}</text>
	</view>
}

// C: the benchmark App's shape — rows + selected + an unrelated counter,
// handlers through useCallback, hook-free component rows.
export function ProbeTable(props: ProbeProps) @{
	const [rows, setRows] = useState<readonly ProbeRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	const selectNext = useCallback(() => setSelected((s) => (s ?? 0) + 1), []);
	const select = useCallback((id: number) => setSelected(id), []);
	const update10 = useCallback(() => {
		setRows((prev) => {
			const next = prev.slice();
			for (let i = 0; i < next.length; i += 10) {
				next[i] = { id: next[i]!.id, label: next[i]!.label + ' !!!' };
			}
			return next;
		});
	}, []);
	const swap = useCallback(() => {
		setRows((prev) => {
			const next = prev.slice();
			const a = next[1]!;
			next[1] = next[next.length - 2]!;
			next[next.length - 2] = a;
			return next;
		});
	}, []);
	const remove = useCallback(() => setRows((prev) => prev.slice(0, 1).concat(prev.slice(2))), []);
	const append = useCallback(
		() => setRows((prev) => prev.concat([{ id: prev.length + 1000000, label: 'new' }])),
		[],
	);
	<view class="table">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text bindtap={selectNext}>{'select'}</text>
		<text bindtap={update10}>{'update10'}</text>
		<text bindtap={swap}>{'swap'}</text>
		<text bindtap={remove}>{'remove'}</text>
		<text bindtap={append}>{'append'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<ProbeRow row={row} isSelected={selected === row.id} onSelect={select} />
			}
		</view>
	</view>
}

// C2: the same table with setup reduced to what dirty replay admits.
export function ProbeTablePure(props: ProbeProps) @{
	const [rows, setRows] = useState<readonly ProbeRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	<view class="table">
		<text bindtap={() => setCount(count + 1)}>{'count:' + count as string}</text>
		<text bindtap={() => setSelected((selected ?? 0) + 1)}>{'select'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<ProbeRow row={row} isSelected={selected === row.id} />
			}
		</view>
	</view>
}

// F: benchmark shape, but one row prop is a call (`fmt(row)`).
export function ProbeTableCall(props: ProbeProps) @{
	const [rows, setRows] = useState<readonly ProbeRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	const selectNext = useCallback(() => setSelected((s) => (s ?? 0) + 1), []);
	<view class="table">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text bindtap={selectNext}>{'select'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<ProbeRow row={row} isSelected={selected === row.id} label={fmt(row)} />
			}
		</view>
	</view>
}

// G: benchmark shape with inline host rows instead of a row component.
export function ProbeTableInline(props: ProbeProps) @{
	const [rows, setRows] = useState<readonly ProbeRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	const selectNext = useCallback(() => setSelected((s) => (s ?? 0) + 1), []);
	<view class="table">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text bindtap={selectNext}>{'select'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<view class={selected === row.id ? 'row danger' : 'row'}>
					<text>{row.label as string}</text>
				</view>
			}
		</view>
	</view>
}

function ProbeStatefulRow(props: { readonly row: ProbeRowValue; readonly tag?: string }) @{
	const [taps, setTaps] = useState(0);
	<view class="row">
		<text bindtap={() => setTaps(taps + 1)}>{props.row.label + ':' + taps as string}</text>
		<text>{tickRow() as string}</text>
	</view>
}
const MemoStatefulRow = memo(ProbeStatefulRow);

// D: row-local state.
export function ProbeStatefulRows(props: ProbeProps) @{
	const [rows, setRows] = useState<readonly ProbeRowValue[]>(props.rows);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="table">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<ProbeStatefulRow row={row} />
			}
		</view>
	</view>
}

// D2: the same with memo() around the stateful row.
export function ProbeMemoStatefulRows(props: ProbeProps) @{
	const [rows, setRows] = useState<readonly ProbeRowValue[]>(props.rows);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="table">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<MemoStatefulRow row={row} />
			}
		</view>
	</view>
}

// D3: stateful rows with one row prop that is a member read (`props.tag`).
export function ProbeStatefulRowsFromProps(props: ProbeProps) @{
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="table">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of props.rows; key row.id) {
				<ProbeStatefulRow row={row} tag={props.tag} />
			}
		</view>
	</view>
}

function ProbeCounter() @{
	const [n, setN] = useState(0);
	<view class="counter">
		<text bindtap={() => setN(n + 1)}>{'n:' + n as string}</text>
		<text>{tickChild() as string}</text>
	</view>
}

// E: a stateful child component in a hole (not a keyed row).
export function ProbeChildHole(props: ProbeProps) @{
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="page">
		<text bindtap={bump}>{'count:' + count as string}</text>
		<text>{tickApp() as string}</text>
		<view class="slot">
			<ProbeCounter />
		</view>
	</view>
}
```

## 驱动代码

```ts
import {
	R5,
	ProbePure, ProbeHooked, ProbeMemberRead, ProbeTable, ProbeTablePure, ProbeTableCall,
	ProbeTableInline, ProbeStatefulRows, ProbeStatefulRowsFromProps, ProbeMemoStatefulRows, ProbeChildHole,
	type ProbeProps,
} from './_fixtures/r5-probe.block.lynx.tsrx';

function probeListener(
	commits: readonly LynxTransportCommitMessage[],
	path: readonly number[],
): LynxResolvedNativeEvent {
	const papi = createFakePAPI();
	const host = createLynxHostContainer(papi, { root: 1 });
	for (const commit of commits) prepareLynxHostBatch(host, commit.batch).apply();
	let node = papi.pages[0]!.children[0]!;
	for (const index of path) node = node.children[index]!;
	const resolved = resolveLynxHostNativeEvent(host, [...node.events.values()][0]);
	if (resolved === null) throw new Error('no event at ' + path.join('.'));
	return resolved;
}

describe('R5 probe', () => {
	it('counts body runs per update', async () => {
		const results: Record<string, unknown>[] = [];
		const makeRows = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ id: i + 1, label: 'row ' + (i + 1) }));
		const engine = () => ((globalThis as any).__r5 ??= { forBody: 0, scan: 0, full: 0 });
		const snap = () => ({ ...R5, ...engine() });
		const run = async (
			name: string,
			component: unknown,
			n: number,
			steps: readonly (readonly [string, readonly number[]])[],
		) => {
			const props: ProbeProps = { rows: makeRows(n) };
			const block = blockColumn<ProbeProps>(undefined, residentRunProgram);
			let before = snap();
			await block.render(component as never, props);
			await flushMicrotasks();
			const delta = () => {
				const now = snap();
				const out: Record<string, number> = {};
				for (const key of Object.keys(now)) out[key] = (now as any)[key] - (before as any)[key];
				before = now;
				return out;
			};
			results.push({ name, n, step: 'mount', ...delta() });
			for (const [label, path] of steps) {
				const commitsBefore = block.main.commits.length;
				deliverTo(block, probeListener(block.main.commits, path));
				await block.settle(Promise.resolve());
				await flushMicrotasks();
				const fresh = block.main.commits.slice(commitsBefore);
				results.push({
					name, n, step: label, ...delta(),
					commits: fresh.length,
					wireBytes: fresh.reduce((sum, c) => sum + JSON.stringify(c.batch).length, 0),
				});
			}
			await block.settle(block.background.unmountAsync());
		};
		const bump = ['bump', [0]] as const;
		const select = ['select', [1]] as const;
		for (const n of [10, 1000]) {
			await run('A pure setup', ProbePure, n, [bump, bump]);
			await run('B +useCallback', ProbeHooked, n, [bump, bump]);
			await run('B2 member read in setup', ProbeMemberRead, n, [bump, bump]);
			await run('C bench-shaped table', ProbeTable, n, [
				bump, select, select, ['update10th', [2]], ['swap', [3]], ['remove', [4]], ['append', [5]],
			]);
			await run('C2 table, pure setup', ProbeTablePure, n, [bump, select, select]);
			await run('F table, call in row prop', ProbeTableCall, n, [bump, select, select]);
			await run('G table, inline host rows', ProbeTableInline, n, [bump, select, select]);
			await run('D stateful rows', ProbeStatefulRows, n, [bump, ['rowTap', [2, 3, 0]]]);
			await run('D2 memo(stateful row)', ProbeMemoStatefulRows, n, [bump, ['rowTap', [2, 3, 0]]]);
			await run('D3 stateful rows, member-read row prop', ProbeStatefulRowsFromProps, n, [bump, ['rowTap', [2, 3, 0]]]);
			await run('E stateful child in hole', ProbeChildHole, n, [bump, ['childTap', [2, 0, 0]]]);
		}
		(await import('node:fs')).writeFileSync('r5-results.json', JSON.stringify(results, null, 1));
	});
});
```

## 计数 patch

```diff
diff --git a/packages/lynx/src/core/block-component.ts b/packages/lynx/src/core/block-component.ts
index 91a8b065..f25443e2 100644
--- a/packages/lynx/src/core/block-component.ts
+++ b/packages/lynx/src/core/block-component.ts
@@ -1861,6 +1861,7 @@ export function lynxBlockProgramForComponent<Props>(
 		contextValues: SemanticContexts,
 		parentVisible: boolean,
 	): SparseRangeRow | null => {
+		((globalThis as any).__r5 ??= {forBody:0,scan:0,full:0}).forBody++;
 		const produced = list.render(item, index);
 		const invocation = rowComponentInvocation(produced);
 		const component = keyedRowComponentOf(invocation);
@@ -2343,6 +2344,7 @@ export function lynxBlockProgramForComponent<Props>(
 			let aligned = true;
 			const changed: number[] = [];
 			for (let index = 0; index < sourceItems.length; index++) {
+				((globalThis as any).__r5 ??= {forBody:0,scan:0,full:0}).scan++;
 				const itemKey = (sourceItems[index] as Record<string, unknown>)[keyProp];
 				if (!Object.is(itemKey, previousKeys[index])) {
 					aligned = false;
@@ -2414,6 +2416,7 @@ export function lynxBlockProgramForComponent<Props>(
 			let right = -1;
 			let transposition = changed.length === 0;
 			for (let index = 0; index < sourceItems.length; index++) {
+				((globalThis as any).__r5 ??= {forBody:0,scan:0,full:0}).scan++;
 				if (!Object.is(materializedKeys![index], previousKeys[index])) {
 					if (left === -1) left = index;
 					else if (right === -1) right = index;
@@ -2496,6 +2499,7 @@ export function lynxBlockProgramForComponent<Props>(
 			let previousIndex = 0;
 			let reusable = true;
 			for (let index = 0; index < items.length; index++) {
+				((globalThis as any).__r5 ??= {forBody:0,scan:0,full:0}).scan++;
 				let retainedRow: RetainedRow | null | undefined;
 				let itemKey: unknown;
 				while (previousIndex < previousKeys.length) {
@@ -2574,6 +2578,7 @@ export function lynxBlockProgramForComponent<Props>(
 		// settles it for the rest.
 		let structural = previousKeys === null || previousKeys.length !== items.length;
 		for (let index = 0; index < items.length; index++) {
+			((globalThis as any).__r5 ??= {forBody:0,scan:0,full:0}).full++;
 			const item = items[index];
 			const itemKey = materializedKeys === null ? list.key(item, index) : materializedKeys[index];
 			// The core rejects a duplicate key too, but its rejection lands after
@@ -2624,6 +2629,7 @@ export function lynxBlockProgramForComponent<Props>(
 			// The `@for` body, which builds the row's props but does not call it.
 			// Lifted out of `renderRow` for exactly that reason: a row is skippable
 			// only if what it would be called with can be compared first.
+			((globalThis as any).__r5 ??= {forBody:0,scan:0,full:0}).forBody++;
 			const produced = list.render(item, index);
 			const invocation = rowComponentInvocation(produced);
 			const component = keyedRowComponentOf(invocation);
```
