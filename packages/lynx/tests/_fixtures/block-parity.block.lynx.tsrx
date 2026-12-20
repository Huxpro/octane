// Authored programs for the Universal ↔ Block parity suite
// (`block-universal-parity.test.ts`). Each export is imported twice: once with
// the production `core: 'block'` compile and once with `?lynx-universal-core`,
// so both cores run the very same authored source.
import {
	Activity,
	createContext,
	memo,
	startTransition,
	use,
	useContext,
	useDeferredValue,
	useEffect,
	useInsertionEffect,
	useLayoutEffect,
	useState,
	useSyncExternalStore,
	useTransition,
} from 'octane';

type Log = (entry: string) => void;

export interface ParityRow {
	readonly id: number;
	readonly label: string;
}

// ── Context ────────────────────────────────────────────────────────────────

const Theme = createContext('none');
const Accent = createContext('plain');

function ContextLeaf(props: { readonly row: ParityRow; readonly log: Log }) @{
	const theme = useContext(Theme);
	const accent = useContext(Accent);
	const [taps, setTaps] = useState(0);
	const row = props.row;
	const log = props.log;
	useEffect(() => {
		log('ctx-effect:' + row.id + ':' + theme + ':' + accent);
		return () => log('ctx-cleanup:' + row.id + ':' + theme + ':' + accent);
	}, [theme, accent]);
	<view class={['ctx-row', theme]}>
		<text class="ctx-tap" bindtap={() => setTaps((value) => value + 1)}>{row.label + ':' + theme +
			':' +
			accent +
			':' +
			taps as string}</text>
	</view>
}

// A memo boundary whose props never change while the context does: the read
// has to pierce the bailout on both cores.
const MemoContextLeaf = memo(ContextLeaf);

const NESTED_ROW: ParityRow = { id: 0, label: 'nested' };

// A nested override owned by a component whose root is the Provider.
function ThemeOverride(props: { readonly theme: string; readonly log: Log }) @{
	<Theme.Provider value={props.theme + '-inner'}>
		<view class="ctx-override">
			<MemoContextLeaf row={NESTED_ROW} log={props.log} />
		</view>
	</Theme.Provider>
}

export interface ContextParityProps {
	readonly rows: readonly ParityRow[];
	readonly theme: string;
	readonly accent: string;
	readonly nested: boolean;
	readonly log: Log;
}

export function ContextParity(props: ContextParityProps) @{
	<Theme.Provider value={props.theme}>
		<Accent.Provider value={props.accent}>
			<view class="ctx-page">
				<view class="ctx-rows">
					@for (const row of props.rows; key row.id) {
						<MemoContextLeaf row={row} log={props.log} />
					}
				</view>
				@if (props.nested) {
					<view class="ctx-nested">
						<ThemeOverride theme={props.theme} log={props.log} />
					</view>
				}
			</view>
		</Accent.Provider>
	</Theme.Provider>
}

// The same consumer below a Provider that is a child of a host element rather
// than a component root (known divergence: Block refuses this shape).
export function ContextUnderHostParity(props: ContextParityProps) @{
	<view class="ctx-page">
		<Theme.Provider value={props.theme}>
			<view class="ctx-rows">
				@for (const row of props.rows; key row.id) {
					<MemoContextLeaf row={row} log={props.log} />
				}
			</view>
		</Theme.Provider>
	</view>
}

// ── Effect / ref lifecycle ────────────────────────────────────────────────

function LifecycleChild(props: {
	readonly name: string;
	readonly label: string;
	readonly log: Log;
	readonly refs: { current: unknown };
}) @{
	const name = props.name;
	const label = props.label;
	const log = props.log;
	useInsertionEffect(() => {
		log('insertion:' + name + ':' + label);
		return () => log('insertion-cleanup:' + name + ':' + label);
	}, [label]);
	useLayoutEffect(() => {
		log('layout:' + name + ':' + label);
		return () => log('layout-cleanup:' + name + ':' + label);
	}, [label]);
	useEffect(() => {
		log('passive:' + name + ':' + label);
		return () => log('passive-cleanup:' + name + ':' + label);
	}, [label]);
	const callback = (handle: unknown) => {
		log('ref:' + name + ':' + (handle === null ? 'null' : 'handle'));
		return () => log('ref-cleanup:' + name);
	};
	<view class="lifecycle-child" ref={[props.refs, callback]}>
		<text>{name + ':' + label as string}</text>
	</view>
}

export interface LifecycleParityProps {
	readonly names: readonly string[];
	readonly label: string;
	readonly log: Log;
	readonly refs: { current: unknown };
}

export function LifecycleParity(props: LifecycleParityProps) @{
	const log = props.log;
	const label = props.label;
	useLayoutEffect(() => {
		log('layout:page:' + label);
		return () => log('layout-cleanup:page:' + label);
	}, [label]);
	useEffect(() => {
		log('passive:page:' + label);
		return () => log('passive-cleanup:page:' + label);
	}, [label]);
	<view class="lifecycle-page">
		@for (const name of props.names; key name) {
			<LifecycleChild name={name} label={label} log={log} refs={props.refs} />
		}
	</view>
}

// ── memo ──────────────────────────────────────────────────────────────────

function MemoRowBody(props: {
	readonly row: ParityRow;
	readonly stamp: number;
	readonly log: Log;
}) @{
	const [taps, setTaps] = useState(0);
	props.log('render:' + props.row.id + ':' + props.stamp);
	<view class="memo-row">
		<text class="memo-tap" bindtap={() => setTaps((value) => value + 1)}>{props.row.label + ':' +
			props.stamp +
			':' +
			taps as string}</text>
	</view>
}

const DefaultMemoRow = memo(MemoRowBody);
// Ignores `stamp`: only a changed row identity re-renders.
const CustomMemoRow = memo(MemoRowBody, (previous, next) => previous.row === next.row);

export interface MemoParityProps {
	readonly rows: readonly ParityRow[];
	readonly stamp: number;
	readonly log: Log;
}

export function MemoParity(props: MemoParityProps) @{
	<view class="memo-page">
		<view class="memo-default">
			@for (const row of props.rows; key row.id) {
				<DefaultMemoRow row={row} stamp={props.stamp} log={props.log} />
			}
		</view>
		<view class="memo-custom">
			@for (const row of props.rows; key row.id) {
				<CustomMemoRow row={row} stamp={props.stamp} log={props.log} />
			}
		</view>
	</view>
}

// ── useSyncExternalStore ──────────────────────────────────────────────────

export interface ParityStore {
	subscribe(listener: () => void): () => void;
	get(): number;
}

function StoreReader(props: {
	readonly store: ParityStore;
	readonly name: string;
	readonly log: Log;
}) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.get);
	const name = props.name;
	const log = props.log;
	// The committed value, not the render count: how often a non-memo child
	// renders is not a contract either core makes.
	useEffect(() => log('store-commit:' + name + ':' + value), [value]);
	<text class="store-value">{props.name + '=' + value as string}</text>
}

export interface StoreParityProps {
	readonly store: ParityStore;
	readonly names: readonly string[];
	readonly log: Log;
}

export function StoreParity(props: StoreParityProps) @{
	<view class="store-page">
		@for (const name of props.names; key name) {
			<StoreReader store={props.store} name={name} log={props.log} />
		}
	</view>
}

// ── @if / @switch / @for … @empty / nested ranges ────────────────────────

export interface ParityGroup {
	readonly id: number;
	readonly tags: readonly string[];
}

function FlowCounter(props: { readonly name: string; readonly log: Log }) @{
	const [taps, setTaps] = useState(0);
	const name = props.name;
	const log = props.log;
	useEffect(() => {
		log('mount:' + name);
		return () => log('unmount:' + name);
	}, []);
	<view class="flow-counter">
		<text class="flow-tap" bindtap={() => setTaps((value) => value + 1)}>{name + ':' +
			taps as string}</text>
	</view>
}

export interface ControlFlowParityProps {
	readonly show: boolean;
	readonly mode: 'a' | 'b' | 'c';
	readonly groups: readonly ParityGroup[];
	readonly log: Log;
}

export function ControlFlowParity(props: ControlFlowParityProps) @{
	<view class="flow-page">
		<view class="flow-if">
			@if (props.show) {
				<FlowCounter name="then" log={props.log} />
			} @else {
				<FlowCounter name="else" log={props.log} />
			}
		</view>
		<view class="flow-switch">
			@switch (props.mode) {
				@case 'a': {
					<FlowCounter name="case-a" log={props.log} />
				}
				@case 'b': {
					<FlowCounter name="case-b" log={props.log} />
				}
				@default: {
					<text class="flow-default">default</text>
				}
			}
		</view>
		<view class="flow-groups">
			@for (const group of props.groups; key group.id) {
				<view class="flow-group">
					<FlowCounter name={'group-' + group.id} log={props.log} />
					@for (const tag of group.tags; key tag) {
						<text class="flow-tag">{tag as string}</text>
					} @empty {
						<text class="flow-tag-empty">{'no tags ' + group.id as string}</text>
					}
				</view>
			} @empty {
				<FlowCounter name="empty" log={props.log} />
			}
			<text class="flow-tail">tail</text>
		</view>
	</view>
}

// ── @try / @pending / @catch (Suspense) ──────────────────────────────────

function SuspenseBody(props: { readonly promise: PromiseLike<string>; readonly log: Log }) @{
	const text = use(props.promise);
	const [taps, setTaps] = useState(0);
	const log = props.log;
	useLayoutEffect(() => {
		log('body-layout:' + text);
		return () => log('body-layout-cleanup:' + text);
	}, [text]);
	useEffect(() => {
		log('body-passive:' + text);
		return () => log('body-passive-cleanup:' + text);
	}, [text]);
	<view class="sus-body">
		<text class="sus-tap" bindtap={() => setTaps((value) => value + 1)}>{text + ':' +
			taps as string}</text>
	</view>
}

export interface SuspenseParityProps {
	readonly promise: PromiseLike<string>;
	readonly log: Log;
}

export function SuspenseParity(props: SuspenseParityProps) @{
	<view class="sus-page">
		@try {
			<SuspenseBody promise={props.promise} log={props.log} />
		} @pending {
			<view class="sus-pending">
				<text>pending</text>
			</view>
		} @catch (error, reset) {
			<view class="sus-error">
				<text class="sus-reset" bindtap={() => reset()}>{'error:' +
					(error as Error).message as string}</text>
			</view>
		}
	</view>
}

// ── Activity ─────────────────────────────────────────────────────────────

function ActivityChild(props: { readonly label: string; readonly log: Log }) @{
	const [taps, setTaps] = useState(0);
	const label = props.label;
	const log = props.log;
	useLayoutEffect(() => {
		log('act-layout:' + label + ':' + taps);
		return () => log('act-layout-cleanup:' + label + ':' + taps);
	}, [label, taps]);
	useEffect(() => {
		log('act-passive:' + label + ':' + taps);
		return () => log('act-passive-cleanup:' + label + ':' + taps);
	}, [label, taps]);
	const ref = (handle: unknown) => {
		log('act-ref:' + (handle === null ? 'null' : 'handle'));
		return () => log('act-ref-cleanup');
	};
	<view class="act-child" ref={ref}>
		<text class="act-tap" bindtap={() => setTaps((value) => value + 1)}>{label + ':' +
			taps as string}</text>
	</view>
}

export interface ActivityParityProps {
	readonly mode: 'visible' | 'hidden';
	readonly label: string;
	readonly log: Log;
}

export function ActivityParity(props: ActivityParityProps) @{
	<view class="act-page">
		<Activity mode={props.mode}>
			<view class="act-wrap">
				<ActivityChild label={props.label} log={props.log} />
			</view>
		</Activity>
	</view>
}

// ── startTransition / useTransition / useDeferredValue ───────────────────

function TransitionResult(props: { readonly promise: PromiseLike<string>; readonly log: Log }) @{
	const text = use(props.promise);
	const log = props.log;
	useEffect(() => log('result:' + text), [text]);
	<view class="tr-result">
		<text>{text as string}</text>
	</view>
}

export interface TransitionParityProps {
	readonly resource: (query: string) => PromiseLike<string>;
	readonly log: Log;
}

function DeferredView(props: { readonly count: number; readonly log: Log }) @{
	const deferred = useDeferredValue(props.count);
	const log = props.log;
	// Logged by kind first: a committed non-number here is a defect either way,
	// and the internal value's description is not comparable across cores.
	useEffect(
		() => log('deferred-commit:' + (typeof deferred === 'number' ? deferred : typeof deferred)),
		[deferred],
	);
	<text class="tr-deferred">{'deferred ' + String(deferred)}</text>
}

export function TransitionParity(props: TransitionParityProps) @{
	const [count, setCount] = useState(0);
	const [query, setQuery] = useState('a');
	const [pending, begin] = useTransition();
	const log = props.log;
	useEffect(() => log('tr-commit:' + count + ':' + (pending ? 'pending' : 'idle') + ':' + query), [
		count,
		pending,
		query,
	]);
	<view class="tr-page">
		<text class={pending ? 'tr-pending' : 'tr-ready'}>{'count ' + count + ' query ' +
			query as string}</text>
		<view class="tr-deferred-wrap">
			<DeferredView count={count} log={log} />
		</view>
		<text class="tr-urgent" bindtap={() => setCount((value) => value + 1)}>urgent</text>
		<text class="tr-begin" bindtap={() => begin(() => setCount((value) => value + 10))}>
			transition
		</text>
		<text class="tr-start" bindtap={() => startTransition(() => setCount((value) => value + 100))}>
			standalone
		</text>
		<text class="tr-query" bindtap={() => begin(() => setQuery((value) => value + 'b'))}>
			query
		</text>
		<view class="tr-results">
			@try {
				<TransitionResult promise={props.resource(query)} log={log} />
			} @pending {
				<view class="tr-fallback">
					<text>loading</text>
				</view>
			}
		</view>
	</view>
}

// One component that owns state, a deferred copy of it, and a transition
// (known divergence: the Universal core reports pending after mount).
export function DeferredTransitionParity() @{
	const [count, setCount] = useState(0);
	const deferred = useDeferredValue(count);
	const [pending, begin] = useTransition();
	<view class="dt-page">
		<text class="dt-begin" bindtap={() => begin(() => setCount((value) => value + 1))}>{'count ' +
			count +
			' deferred ' +
			String(deferred) +
			' ' +
			(pending ? 'pending' : 'idle') as string}</text>
	</view>
}

// A deferred value used directly in string concatenation (known divergence:
// the Universal core evaluates one render with an internal sentinel).
export function DeferredConcatParity() @{
	const [count, setCount] = useState(5);
	const deferred = useDeferredValue(count);
	<view class="dc-page">
		<text class="dc-tap" bindtap={() => setCount((value) => value + 1)}>
			{'deferred ' + deferred}
		</text>
	</view>
}

// ── Native list cells ────────────────────────────────────────────────────

function ListCell(props: { readonly row: ParityRow; readonly log: Log }) @{
	const [taps, setTaps] = useState(0);
	const row = props.row;
	const log = props.log;
	useEffect(() => {
		log('cell-mount:' + row.id);
		return () => log('cell-unmount:' + row.id);
	}, []);
	<list-item item-key={String(row.id)} reuse-identifier="parity-cell">
		<text class="cell-tap" bindtap={() => setTaps((value) => value + 1)}>{row.label + ':' +
			taps as string}</text>
	</list-item>
}

export interface NativeListParityProps {
	readonly rows: readonly ParityRow[];
	readonly log: Log;
}

export function NativeListParity(props: NativeListParityProps) @{
	<list class="parity-list">
		@for (const row of props.rows; key row.id) {
			<ListCell row={row} log={props.log} />
		}
	</list>
}

// ── Main-thread props / thread functions ────────────────────────────────

export interface WorkletParityProps {
	readonly label: string;
}

export function WorkletParity(props: WorkletParityProps) @{
	const label = props.label;
	// A main-thread function capturing a background value that changes.
	const onMainTap = () => {
		'main thread';
		return label;
	};
	<view class="worklet-page">
		<view class="worklet-target" main-thread:bindtap={onMainTap}>
			<text>{props.label as string}</text>
		</view>
	</view>
}
