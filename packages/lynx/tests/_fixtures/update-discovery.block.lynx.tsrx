// Update-discovery fixtures for the Block core (#377, #416).
//
// Two suites read this file. `block-update-discovery-counts.test.ts` records
// what one update costs on the background thread for each application shape;
// `block-replay-equivalence.test.ts` runs every shape twice, with and without
// the compiler's dirty replay, and requires the two to be indistinguishable.
//
// Body runs are counted from the fixtures themselves rather than from the
// runtime: each component renders one hole that reads no state, whose value is
// a call that bumps a counter. A component render evaluates it; a dirty replay
// recomputes only state-derived slots and never does. The hole renders an empty
// string, so it never reaches the painted tree.
import {
	createContext,
	memo,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useLinkedState,
	useMemo,
	useReducer,
	useRef,
	useState,
} from 'octane';

/** Component-body executions since the last reset, by role. */
export const BODY_RUNS = { app: 0, row: 0, child: 0 };
const tickApp = (): string => (BODY_RUNS.app++, '');
const tickRow = (): string => (BODY_RUNS.row++, '');
const tickChild = (): string => (BODY_RUNS.child++, '');

/** What effects and refs observed, in the order they observed it. */
export const JOURNAL: string[] = [];
const note = (entry: string): void => {
	JOURNAL.push(entry);
};

const fmt = (row: DiscoveryRowValue): string => row.label;

export interface DiscoveryRowValue {
	readonly id: number;
	readonly label: string;
}
export interface DiscoveryProps {
	readonly rows: readonly DiscoveryRowValue[];
	readonly tag?: string;
}

// ---------------------------------------------------------------------------
// Count shapes. Each root's first child is the tap target for an unrelated
// scalar update (`count`), so "bump" means the same thing in every shape.
// ---------------------------------------------------------------------------

// A: setup is only state and pure derivations, the shape dirty replay admits.
export function DiscoveryPure(props: DiscoveryProps) @{
	const [count, setCount] = useState(0);
	<view class="pure">
		<text bindtap={() => setCount(count + 1)}>{('count:' + count) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// B: A plus one `useCallback`, which is what an ordinary handler looks like.
export function DiscoveryHooked(props: DiscoveryProps) @{
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="hooked">
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// B2: pure setup, but with one member read (`props.rows.length`).
export function DiscoveryMemberRead(props: DiscoveryProps) @{
	const [count, setCount] = useState(0);
	const total = props.rows.length;
	<view class="member">
		<text bindtap={() => setCount(count + 1)}>{('count:' + count + '/' + total) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// B3: pure setup plus `useRef` and `useMemo` that read no state.
export function DiscoveryRefMemo(props: DiscoveryProps) @{
	const [count, setCount] = useState(0);
	const total = useMemo(() => props.rows.length, [props.rows]);
	const last = useRef(0);
	<view class="ref-memo">
		<text bindtap={() => setCount(count + 1)}>{('count:' + count + '/' + total) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

function DiscoveryRow(props: {
	readonly row: DiscoveryRowValue;
	readonly isSelected: boolean;
	readonly onSelect?: (id: number) => void;
	readonly label?: string;
}) @{
	<view class={['row', props.isSelected && 'danger']}>
		<text>{props.row.label as string}</text>
		<text>{tickRow() as string}</text>
	</view>
}

// C: the benchmark App's shape: rows, a selection, an unrelated counter,
// handlers through `useCallback`, and hook-free component rows.
export function DiscoveryTable(props: DiscoveryProps) @{
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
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
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text bindtap={selectNext}>{'select'}</text>
		<text bindtap={update10}>{'update10'}</text>
		<text bindtap={swap}>{'swap'}</text>
		<text bindtap={remove}>{'remove'}</text>
		<text bindtap={append}>{'append'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<DiscoveryRow row={row} isSelected={selected === row.id} onSelect={select} />
			}
		</view>
	</view>
}

// C2: the same table with setup reduced to what dirty replay admits.
export function DiscoveryTablePure(props: DiscoveryProps) @{
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	<view class="table">
		<text bindtap={() => setCount(count + 1)}>{('count:' + count) as string}</text>
		<text bindtap={() => setSelected((selected ?? 0) + 1)}>{'select'}</text>
		<text bindtap={() => setRows(rows.slice(0, 1).concat(rows.slice(2)))}>{'remove'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<DiscoveryRow row={row} isSelected={selected === row.id} />
			}
		</view>
	</view>
}

// F: benchmark shape, but one row prop is a call (`fmt(row)`).
export function DiscoveryTableCall(props: DiscoveryProps) @{
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	const selectNext = useCallback(() => setSelected((s) => (s ?? 0) + 1), []);
	<view class="table">
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text bindtap={selectNext}>{'select'}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<DiscoveryRow row={row} isSelected={selected === row.id} label={fmt(row)} />
			}
		</view>
	</view>
}

// G: benchmark shape with inline host rows instead of a row component.
export function DiscoveryTableInline(props: DiscoveryProps) @{
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
	const [selected, setSelected] = useState<number | undefined>(undefined);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	const selectNext = useCallback(() => setSelected((s) => (s ?? 0) + 1), []);
	<view class="table">
		<text bindtap={bump}>{('count:' + count) as string}</text>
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

function DiscoveryStatefulRow(props: { readonly row: DiscoveryRowValue; readonly tag?: string }) @{
	const [taps, setTaps] = useState(0);
	<view class="row">
		<text bindtap={() => setTaps(taps + 1)}>{(props.row.label + ':' + taps) as string}</text>
		<text>{tickRow() as string}</text>
	</view>
}
const MemoStatefulRow = memo(DiscoveryStatefulRow);

// D: row-local state.
export function DiscoveryStatefulRows(props: DiscoveryProps) @{
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="table">
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<DiscoveryStatefulRow row={row} />
			}
		</view>
	</view>
}

// D2: D with `memo()` around the stateful row.
export function DiscoveryMemoStatefulRows(props: DiscoveryProps) @{
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="table">
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<MemoStatefulRow row={row} />
			}
		</view>
	</view>
}

// D3: stateful rows with one row prop that is a member read (`props.tag`).
export function DiscoveryStatefulRowsFromProps(props: DiscoveryProps) @{
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="table">
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text>{tickApp() as string}</text>
		<view class="rows">
			@for (const row of props.rows; key row.id) {
				<DiscoveryStatefulRow row={row} tag={props.tag} />
			}
		</view>
	</view>
}

function DiscoveryCounter() @{
	const [n, setN] = useState(0);
	<view class="counter">
		<text bindtap={() => setN(n + 1)}>{('n:' + n) as string}</text>
		<text>{tickChild() as string}</text>
	</view>
}

// E: a stateful child component in a hole rather than a keyed row.
export function DiscoveryChildHole(props: DiscoveryProps) @{
	const [count, setCount] = useState(0);
	const bump = useCallback(() => setCount((c) => c + 1), []);
	<view class="page">
		<text bindtap={bump}>{('count:' + count) as string}</text>
		<text>{tickApp() as string}</text>
		<view class="slot">
			<DiscoveryCounter />
		</view>
	</view>
}

// ---------------------------------------------------------------------------
// Replay shapes. Each is written so that its setup is, or was at some point,
// admitted by dirty replay, and each renders something that a replay which
// forgot to recompute it would leave stale. Tap targets are the root's first
// children, in order.
// ---------------------------------------------------------------------------

const ReplayTheme = createContext('default');

function ReplayThemeReader() @{
	const theme = useContext(ReplayTheme);
	<text>{('theme:' + theme) as string}</text>
}

// #397: a root provider whose value reads state.
export function ReplayProviderValue() @{
	const [word, setWord] = useState('a');
	<ReplayTheme value={'t' + word}>
		<view class="provider">
			<text bindtap={() => setWord(word + 'b')}>{('word:' + word) as string}</text>
			<ReplayThemeReader />
			<text>{tickApp() as string}</text>
		</view>
	</ReplayTheme>
}

// #398: linked state whose source is other state.
export function ReplayLinkedSource() @{
	const [word, setWord] = useState('a');
	const [linked, setLinked] = useLinkedState(word, (source: string) => 'linked:' + source);
	<view class="linked">
		<text bindtap={() => setWord(word + 'b')}>{('word:' + word) as string}</text>
		<text bindtap={() => setLinked(linked + '!')}>{('L=' + linked) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// #404: a reducer that captures other state.
export function ReplayReducerCapture() @{
	const [n, setN] = useState('a');
	const [t, dispatch] = useReducer((acc: string, x: string) => acc + x + n, '');
	<view class="reducer">
		<text bindtap={() => setN(n + 'b')}>{('n-' + n) as string}</text>
		<text bindtap={() => dispatch('x')}>{('t-' + t) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// The #404 neighbour: a reducer that captures nothing replay could stale.
export function ReplayReducerPlain() @{
	const [n, setN] = useState('a');
	const [t, dispatch] = useReducer((acc: string, x: string) => acc + x, '');
	<view class="reducer">
		<text bindtap={() => setN(n + 'b')}>{('n-' + n) as string}</text>
		<text bindtap={() => dispatch('x')}>{('t-' + t + '/' + n) as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// A chain of derived bindings, and one handler that writes two states.
export function ReplayDerivedChain() @{
	const [first, setFirst] = useState('a');
	const [second, setSecond] = useState(1);
	const label = first + ':' + second;
	const shout = label + '!';
	const tone = second % 2 === 0 ? 'even' : 'odd';
	<view class={['derived', tone]}>
		<text bindtap={() => setFirst(first + 'b')}>{label as string}</text>
		<text
			bindtap={() => {
				setFirst(first + 'c');
				setSecond(second + 1);
			}}
		>
			{shout as string}
		</text>
		<text bindtap={() => setSecond((s) => s + 1)}>{tone as string}</text>
		<text>{tickApp() as string}</text>
	</view>
}

// A structural branch on state.
export function ReplayBranch() @{
	const [on, setOn] = useState(false);
	const [label, setLabel] = useState('x');
	<view class="branch">
		<text bindtap={() => setOn(!on)}>{'toggle'}</text>
		<text bindtap={() => setLabel(label + 'y')}>{'label'}</text>
		@if (on) {
			<text class="on">{('on:' + label) as string}</text>
		} @else {
			<view class="off">
				<text>{('off:' + label) as string}</text>
			</view>
		}
		<text>{tickApp() as string}</text>
	</view>
}

function ReplayEffectEcho(props: { readonly value: string }) @{
	const value = props.value;
	useLayoutEffect(() => {
		note('layout:' + value);
		return () => note('layout-cleanup:' + value);
	}, [value]);
	useEffect(() => {
		note('passive:' + value);
		return () => note('passive-cleanup:' + value);
	}, [value]);
	<text>{('echo:' + value) as string}</text>
}

// A child with effects whose props come from replayable root state.
export function ReplayChildEffects() @{
	const [word, setWord] = useState('a');
	const [other, setOther] = useState(0);
	<view class="child-effects">
		<text bindtap={() => setWord(word + 'b')}>{('word:' + word) as string}</text>
		<text bindtap={() => setOther(other + 1)}>{('other:' + other) as string}</text>
		<ReplayEffectEcho value={word} />
		<text>{tickApp() as string}</text>
	</view>
}

// A host ref callback that closes over state.
export function ReplayRefCallback() @{
	const [word, setWord] = useState('a');
	<view class="ref">
		<text bindtap={() => setWord(word + 'b')}>{('word:' + word) as string}</text>
		<text ref={(node: unknown) => note((node === null ? 'ref-detach:' : 'ref-attach:') + word)}>
			{'target'}
		</text>
		<text>{tickApp() as string}</text>
	</view>
}

// A keyed range whose rows read root state directly, under pure setup.
export function ReplayRowsReadState(props: DiscoveryProps) @{
	const [suffix, setSuffix] = useState('');
	const [rows, setRows] = useState<readonly DiscoveryRowValue[]>(props.rows);
	<view class="rows-read-state">
		<text bindtap={() => setSuffix(suffix + '*')}>{'suffix'}</text>
		<text bindtap={() => setRows(rows.slice(1).concat(rows.slice(0, 1)))}>{'rotate'}</text>
		<view class="rows">
			@for (const row of rows; key row.id) {
				<text>{(row.label + suffix) as string}</text>
			}
		</view>
		<text>{tickApp() as string}</text>
	</view>
}
