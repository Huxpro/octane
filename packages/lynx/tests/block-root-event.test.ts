// Plan #423 R-d: an event on the root host of a compiled program.
//
// `return <view bindtap={f}>…</view>` puts an event site on node 0, the same
// node the parent inserts. The Block core addresses the two separately: the
// parent places a block by its instance (and, on the compact wire, by the
// parent's `{instance, slot}`), while an event site is the block's own
// `firstListenerId + site` and resolves to `firstHost + event.node`. Nothing in
// that addressing reads whether `event.node` is 0, so a compiler program whose
// root carries events must mount, dispatch, rebind, move, and release exactly
// as one whose events sit on a child.
//
// Every scene renders the same authored component through both cores: the
// Universal core receives the plan (its template-program fast path declines a
// root event and takes the ordinary command path), and the Block core receives
// the compiler program the `compileLynx` lowering will emit. After every step
// the painted tree, the handle journal, the setEvent journal, the lifecycle log,
// and the deliveries a native tap reaches are compared.
import { describe, expect, it } from 'vitest';

import {
	createUniversalRoot,
	defineUniversalComponent,
	universalComponent,
	universalFor,
	universalIf,
	universalPlan,
	universalProps,
	universalValue,
	useEffect,
	useLayoutEffect,
	useState,
} from 'octane/universal/native';
import type { UniversalProgramPlan } from 'octane/universal/native';
import { emitLynxMainThreadProgram } from '../src/compiler/emit-main-thread-program.js';
import { deriveLynxProgramIR } from '../src/compiler/index.js';
import type { LynxProgramIR } from '../src/compiler/ir.js';
import { createLynxBlockBackgroundCore } from '../src/core/block-background.js';
import { createLynxClientContainer, createLynxClientDriver } from '../src/core/client-driver.js';
import { createLynxCompiledProgramBlockTransport } from '../src/core/compiled-program-block-transport.js';
import { paintLynxCompiledProgramFirstScreen } from '../src/core/compiled-program-first-screen.js';
import type { LynxCompiledProgramAdoptionSource } from '../src/core/compiled-program-store.js';
import * as mainThread from '../src/main-renderer.compiled-program.js';
import { installLynxCompiledProgramReceiver } from '../src/core/compiled-program-receiver.js';
import { decodeLynxNativeEventToken } from '../src/core/native-events.js';
import type { LynxElementPAPI } from '../src/core/papi.js';
import {
	lynxProgram,
	lynxProgramValue,
	type LynxCompilerProgram,
} from '../src/core/compiler-program.js';
import {
	createLynxHostContainer,
	prepareLynxHostBatch,
	resolveLynxHostNativeEvent,
} from '../src/core/host-driver.js';
import {
	LYNX_TRANSPORT_PROTOCOL_VERSION,
	LYNX_TRANSPORT_RENDERER,
	type LynxTransportCommitMessage,
} from '../src/core/protocol.js';
import { createLynxBackgroundTransport } from '../src/core/transport.js';
import type { LynxComponent } from '../src/intrinsics.js';
import { createFakePAPI, type FakeNode } from './_fixtures/fake-element-papi.js';
import {
	FakeContextProxy,
	flushMicrotasks,
	installMainSide,
	type MainSide,
} from './_fixtures/fake-lynx-wire.js';
import { paint, withoutAllocatorNumbers } from './_fixtures/painted-commits.js';

type Mode = 'universal' | 'block';
type PlanRoot = Parameters<typeof universalPlan>[1];

/**
 * The compiler program for `root`, with its root's events left on node 0.
 *
 * Today's derivation declines a root event, so this derives the same template
 * one level down — under a throwaway wrapper, where every site is an ordinary
 * child site — and then removes the wrapper. What remains is exactly the IR
 * the derivation produces for an event-free root, plus the root's sites at
 * node 0 in authored order: the shape `compileLynx` is to emit.
 */
function rootEventProgramIR(root: PlanRoot): LynxProgramIR {
	const wrapped = universalPlan(LYNX_TRANSPORT_RENDERER, {
		kind: 'host',
		type: 'view',
		props: {},
		children: [root],
	} as PlanRoot);
	const ir = deriveLynxProgramIR(wrapped.root as never);
	if (ir === null) throw new Error('the wrapped template is not describable as a program');
	// Every node-indexed field below is shifted past the wrapper. Refs are not,
	// so a ref-bearing scene must fail here rather than address the wrong node.
	if (ir.refs !== undefined) throw new Error('rootEventProgramIR does not remap refs');
	const nodes = ir.wire.nodes.slice(1).map((node) => ({
		...node,
		parent: node.parent <= 0 ? -1 : node.parent - 1,
	}));
	return {
		...ir,
		wire: {
			nodes,
			events: ir.wire.events.map((event) => ({ ...event, node: event.node - 1 })),
		},
		...(ir.resident === undefined
			? null
			: { resident: ir.resident.filter((node) => node !== 0).map((node) => node - 1) }),
		values: ir.values.map((value) => ({ ...value, node: value.node - 1 })),
		events: ir.events.map((event) => ({ ...event, node: event.node - 1 })),
		ranges: ir.ranges.map((range) => ({
			...range,
			node: range.node - 1,
			...(range.before === undefined || range.before === null
				? null
				: { before: range.before - 1 }),
		})),
	} as LynxProgramIR;
}

let modules = 0;

/** One authored template, as each core receives it. */
function template(root: PlanRoot) {
	const plan = universalPlan(LYNX_TRANSPORT_RENDERER, root);
	const module = `tests/RootEvent${modules++}.lynx.tsrx`;
	const program: LynxCompilerProgram = lynxProgram(LYNX_TRANSPORT_RENDERER, {
		...rootEventProgramIR(root),
		address: { module, index: 0, digest: module },
	});
	const render = (mode: Mode, values: readonly unknown[]) =>
		(mode === 'universal'
			? universalValue(plan, values)
			: lynxProgramValue(program, values)) as never;
	return Object.assign(render, { program });
}

// Every root-event form a background handler can take: bubbling bind, catch,
// and both capture phases, at discrete and continuous priority.
const BUTTON = template({
	kind: 'host',
	type: 'view',
	bindings: [
		['class', 0],
		['bindtap', 1],
		['catchlongpress', 2],
		['capture-bindtouchstart', 3],
		['capture-catchtouchend', 4],
		['bindscroll', 5],
	],
	children: [{ kind: 'host', type: 'text', props: {}, children: [{ kind: 'text', slot: 6 }] }],
});
const BUTTON_EVENTS = [
	'bindEvent:tap',
	'catchEvent:longpress',
	'capture-bind:touchstart',
	'capture-catch:touchend',
	'bindEvent:scroll',
] as const;

/** A row whose only event is on its own root, the shape an inline `@for` body emits. */
const ROW = template({
	kind: 'host',
	type: 'view',
	bindings: [
		['class', 0],
		['bindtap', 1],
	],
	children: [{ kind: 'host', type: 'text', props: {}, children: [{ kind: 'text', slot: 2 }] }],
});

/** A page whose root is static and whose one child is a structural hole. */
const PAGE = template({
	kind: 'host',
	type: 'view',
	props: { class: 'page' },
	children: [{ kind: 'slot', slot: 0 }],
});

/** A page whose own root has an event, around a structural hole. */
const TAPPABLE_PAGE = template({
	kind: 'host',
	type: 'view',
	props: { class: 'tappable-page' },
	bindings: [['bindtap', 0]],
	children: [{ kind: 'slot', slot: 1 }],
});

interface Column {
	readonly main: MainSide;
	render(props: unknown): Promise<void>;
	settle(): Promise<void>;
}

function acknowledging(main: MainSide) {
	let acknowledged = 0;
	return () => {
		while (acknowledged < main.commits.length) main.acknowledge(main.commits[acknowledged++]!);
	};
}

/** A root driven by the Universal core, over the transport a real page uses. */
function universalColumn(component: LynxComponent<never>): Column {
	const context = new FakeContextProxy();
	const main = installMainSide(context);
	const container = createLynxClientContainer();
	const transport = createLynxBackgroundTransport(context, container);
	const root = createUniversalRoot(container, createLynxClientDriver(container), {
		transport,
		scheduleMicrotask: (callback) => callback(),
	});
	transport.bindRoot(root);
	const acknowledge = acknowledging(main);
	const settle = async () => {
		for (let guard = 0; guard < 20; guard++) {
			await flushMicrotasks();
			acknowledge();
		}
	};
	return {
		main,
		settle,
		async render(props) {
			await settle();
			const rendering = root.renderAsync(component as never, props as never);
			await settle();
			await rendering;
			await settle();
		},
	};
}

/** The same component through the Block core, entered exactly as a bundle enters it. */
interface BlockColumn extends Column {
	unmount(): Promise<void>;
	/** Deliver one listener synchronously against the newest painted version. */
	deliver(resolved: { readonly listener: number; readonly priority: string }): void;
}

function blockColumn(component: LynxComponent<never>): BlockColumn {
	const context = new FakeContextProxy();
	const main = installMainSide(context);
	const container = createLynxClientContainer();
	const transport = createLynxBackgroundTransport(context, container);
	const background = createLynxBlockBackgroundCore({
		container,
		transport,
		scheduleMicrotask: (callback) => void Promise.resolve().then(callback),
		transportRoot: 1,
	});
	transport.bindRoot(background);
	const acknowledge = acknowledging(main);
	const settle = async () => {
		for (let guard = 0; guard < 20; guard++) {
			await flushMicrotasks();
			acknowledge();
		}
	};
	return {
		main,
		settle,
		async render(props) {
			const rendering = background.renderAsync(component as never, props as never);
			await settle();
			await rendering;
			await settle();
		},
		async unmount() {
			const unmounting = background.unmountAsync();
			await settle();
			await unmounting;
		},
		deliver(resolved) {
			background.dispatchTransportEvent({
				protocol: LYNX_TRANSPORT_PROTOCOL_VERSION,
				renderer: LYNX_TRANSPORT_RENDERER,
				root: 1,
				version: main.commits.at(-1)!.version,
				type: 'event',
				priority: resolved.priority,
				deliveries: [{ listener: resolved.listener, payload: null }],
			} as never);
		},
	};
}

/** Replay a column's commits onto a fresh page so painted nodes can be addressed. */
function painted(commits: readonly LynxTransportCommitMessage[]) {
	const papi = createFakePAPI();
	const host = createLynxHostContainer(papi, { root: 1 });
	for (const commit of commits) prepareLynxHostBatch(host, commit.batch).apply();
	return { host, page: papi.pages[0]! };
}

function nodeAt(page: FakeNode, path: readonly number[]): FakeNode {
	let node = page;
	for (const index of path) {
		const child = node.children[index];
		if (child === undefined) throw new Error(`no painted node at [${path.join(', ')}]`);
		node = child;
	}
	return node;
}

/** The listener main would deliver for `type` at the painted node `path`. */
function listenerAt(column: Column, path: readonly number[], type: string) {
	const { host, page } = painted(column.main.commits);
	const token = nodeAt(page, path).events.get(type);
	return token === undefined ? null : resolveLynxHostNativeEvent(host, token as never);
}

/**
 * Fire one native event at the painted node `path`, as main would: resolve the
 * site the applier bound for `type`, then deliver its listener. Returns false
 * when the node carries no such site.
 */
async function fire(column: Column, path: readonly number[], type: string): Promise<boolean> {
	const resolved = listenerAt(column, path, type);
	if (resolved === null) return false;
	column.main.sendEvent(resolved.priority, [resolved.listener]);
	await column.settle();
	return true;
}

/**
 * The handle changes each frame published, as a set per frame.
 *
 * The background adopts a frame's whole delta at once, so the order inside a
 * frame is not observable, and the Block core's `@if` emits a replaced
 * branch's destroys before its successor's creates where the Universal core
 * emits them after. Identities are ranked across the stream first; a destroy
 * only names an earlier handle, so the ranking is independent of that order.
 */
function handleFrames(commits: readonly LynxTransportCommitMessage[]): unknown {
	const host = createLynxHostContainer(createFakePAPI(), { root: 1 });
	const frames = commits.map((commit) => {
		const prepared = prepareLynxHostBatch(host, commit.batch);
		const delta = [...prepared.handleDelta];
		prepared.apply();
		return delta.map((entry) => JSON.stringify(entry));
	});
	const ranked = JSON.parse(withoutAllocatorNumbers(JSON.stringify(frames))) as string[][];
	return ranked.filter((frame) => frame.length !== 0).map((frame) => frame.sort());
}

interface Dual {
	readonly universal: Column;
	readonly block: BlockColumn;
	readonly logs: { readonly universal: string[]; readonly block: string[] };
	render(props: unknown, step: string): Promise<void>;
	/** Fire on both columns; both must agree on whether a site existed. */
	fire(path: readonly number[], type: string, step: string): Promise<boolean>;
	clearLogs(): void;
}

function dual(scene: (mode: Mode, log: string[]) => LynxComponent<never>): Dual {
	const logs = { universal: [] as string[], block: [] as string[] };
	const universal = universalColumn(scene('universal', logs.universal));
	const block = blockColumn(scene('block', logs.block));
	const compare = (step: string) => {
		const left = paint(universal.main.commits);
		const right = paint(block.main.commits);
		expect(right.tree, `tree after ${step}`).toBe(left.tree);
		expect(handleFrames(block.main.commits), `handles after ${step}`).toEqual(
			handleFrames(universal.main.commits),
		);
		expect(right.events, `events after ${step}`).toBe(left.events);
		expect(logs.block, `log after ${step}`).toEqual(logs.universal);
	};
	return {
		universal,
		block,
		logs,
		async render(props, step) {
			await universal.render(props);
			await block.render(props);
			compare(step);
		},
		async fire(path, type, step) {
			const left = await fire(universal, path, type);
			const right = await fire(block, path, type);
			expect(right, `${type} site at [${path.join(', ')}] after ${step}`).toBe(left);
			compare(`${type} during ${step}`);
			return right;
		},
		clearLogs() {
			logs.universal.length = 0;
			logs.block.length = 0;
		},
	};
}

describe('Lynx Block compiler program with events on its root host', () => {
	it('accepts root sites as ordinary sites at node 0', () => {
		// The runtime ABI this slice accepts, pinned so the compiler lowering has a
		// fixed target: root sites keep their authored order and name node 0.
		expect(BUTTON.program.wire.events.map((event) => [event.node, event.type])).toEqual([
			[0, 'bindtap'],
			[0, 'catchlongpress'],
			[0, 'capture-bindtouchstart'],
			[0, 'capture-catchtouchend'],
			[0, 'bindscroll'],
		]);
		expect(BUTTON.program.events.map((event) => [event.node, event.slot])).toEqual([
			[0, 1],
			[0, 2],
			[0, 3],
			[0, 4],
			[0, 5],
		]);
		expect(BUTTON.program.wire.nodes[0]!.parent).toBe(-1);
	});

	it('dispatches every root event form and rebinds a swapped or conditional handler', async () => {
		interface ButtonProps {
			readonly generation: string;
			readonly bound: readonly boolean[];
		}
		const scene = (mode: Mode, log: string[]) =>
			defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Button(props: ButtonProps) {
				const handlers = BUTTON_EVENTS.map((type, index) =>
					props.bound[index] ? () => log.push(`${props.generation} ${type}`) : undefined,
				);
				return BUTTON(mode, [`button ${props.generation}`, ...handlers, props.generation]);
			}) as LynxComponent<never>;
		const columns = dual(scene);
		const tapAll = async (step: string) => {
			const fired: boolean[] = [];
			for (const type of BUTTON_EVENTS) fired.push(await columns.fire([0], type, step));
			return fired;
		};

		const all = [true, true, true, true, true];
		await columns.render({ generation: 'first', bound: all }, 'mount');
		expect(await tapAll('mount')).toEqual(all);
		expect(columns.logs.block).toEqual(BUTTON_EVENTS.map((type) => `first ${type}`));

		// A handler is a fresh closure every render; the same site must reach it.
		columns.clearLogs();
		await columns.render({ generation: 'second', bound: all }, 'handler swap');
		await tapAll('handler swap');
		expect(columns.logs.block).toEqual(BUTTON_EVENTS.map((type) => `second ${type}`));

		columns.clearLogs();
		await columns.render({ generation: 'third', bound: all }, 'second swap');
		await tapAll('second swap');
		expect(columns.logs.block).toEqual(BUTTON_EVENTS.map((type) => `third ${type}`));
	});

	it('leaves a conditional root handler unbound until a render supplies one', async () => {
		// A Block template keeps every site it was compiled with; an empty hole is
		// an unbound listener on that site, for a root site exactly as for a child
		// one (see the card test of the same name in block-component.test.ts).
		const taps: string[] = [];
		const Button = defineUniversalComponent(
			LYNX_TRANSPORT_RENDERER,
			function Button(props: { readonly generation: string; readonly bound: boolean }) {
				const handler = props.bound ? () => taps.push(props.generation) : undefined;
				return BUTTON('block', [
					'button',
					handler,
					() => taps.push(`${props.generation} longpress`),
					undefined,
					undefined,
					undefined,
					props.generation,
				]);
			},
		) as LynxComponent<never>;
		const block = blockColumn(Button);
		await block.render({ generation: 'empty', bound: false });
		await block.render({ generation: 'later', bound: true });
		const tap = listenerAt(block, [0], 'bindEvent:tap')!;
		block.deliver(tap);
		expect(taps).toEqual(['later']);

		await block.render({ generation: 'withdrawn', bound: false });
		expect(() => block.deliver(tap)).toThrow(/listener/i);
		// The neighbouring root site on the same node stays bound.
		block.deliver(listenerAt(block, [0], 'catchEvent:longpress')!);
		expect(taps).toEqual(['later', 'withdrawn longpress']);

		await block.render({ generation: 'restored', bound: true });
		block.deliver(listenerAt(block, [0], 'bindEvent:tap')!);
		expect(taps).toEqual(['later', 'withdrawn longpress', 'restored']);
	});

	it('releases its root listeners when the root unmounts', async () => {
		const taps: string[] = [];
		const Button = defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Button() {
			return BUTTON('block', [
				'button',
				() => taps.push('tap'),
				() => taps.push('longpress'),
				undefined,
				undefined,
				undefined,
				'label',
			]);
		}) as LynxComponent<never>;
		const block = blockColumn(Button);
		await block.render({});
		const tap = listenerAt(block, [0], 'bindEvent:tap')!;
		block.main.sendEvent(tap.priority, [tap.listener]);
		await block.settle();
		expect(taps).toEqual(['tap']);

		await block.unmount();
		expect(() => block.deliver(tap)).toThrow(/listener/i);
		expect(taps).toEqual(['tap']);
	});

	it('binds a child component root event that drives the child state and lifecycle', async () => {
		interface PageProps {
			readonly label: string;
		}
		const scene = (mode: Mode, log: string[]) => {
			const Toggle = defineUniversalComponent(
				LYNX_TRANSPORT_RENDERER,
				function Toggle(props: PageProps) {
					const [on, setOn] = useState(false, 'on');
					useLayoutEffect(
						() => {
							log.push(`layout ${props.label} ${on}`);
							return () => log.push(`unlayout ${props.label} ${on}`);
						},
						[props.label, on],
						'layout',
					);
					useEffect(
						() => {
							log.push(`effect ${props.label} ${on}`);
							return () => log.push(`uneffect ${props.label} ${on}`);
						},
						[props.label, on],
						'effect',
					);
					return ROW(mode, [
						on ? 'toggle on' : 'toggle',
						() => setOn((value) => !value),
						props.label,
					]);
				},
			);
			return defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Page(props: PageProps) {
				return PAGE(mode, [
					universalComponent(
						LYNX_TRANSPORT_RENDERER,
						Toggle,
						universalProps([['set', 'label', props.label]]),
					),
				]);
			}) as LynxComponent<never>;
		};
		const columns = dual(scene);
		await columns.render({ label: 'a' }, 'mount');
		expect(await columns.fire([0, 0], 'bindEvent:tap', 'mount')).toBe(true);
		expect(paint(columns.block.main.commits).tree).toContain('toggle on');
		await columns.render({ label: 'b' }, 'new props');
		expect(await columns.fire([0, 0], 'bindEvent:tap', 'new props')).toBe(true);
		expect(paint(columns.block.main.commits).tree).not.toContain('toggle on');
		expect(columns.logs.block).toContain('effect b false');
	});

	it('binds the root event of a branch and refuses it once the branch departs', async () => {
		interface BranchProps {
			readonly mode: 'inline' | 'component' | 'none';
			readonly label: string;
		}
		const scene = (mode: Mode, log: string[]) => {
			const Branch = defineUniversalComponent(
				LYNX_TRANSPORT_RENDERER,
				function Branch(props: { readonly label: string }) {
					useEffect(
						() => {
							log.push(`mount ${props.label}`);
							return () => log.push(`cleanup ${props.label}`);
						},
						[],
						'lifetime',
					);
					return ROW(mode, ['component', () => log.push(`component ${props.label}`), props.label]);
				},
			);
			return defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Page(props: BranchProps) {
				return PAGE(mode, [
					universalIf(
						props.mode !== 'none',
						() =>
							props.mode === 'inline'
								? ROW(mode, ['inline', () => log.push(`inline ${props.label}`), props.label])
								: universalComponent(
										LYNX_TRANSPORT_RENDERER,
										Branch,
										universalProps([['set', 'label', props.label]]),
									),
						null,
					),
				]);
			}) as LynxComponent<never>;
		};
		const columns = dual(scene);
		await columns.render({ mode: 'inline', label: 'a' }, 'inline branch');
		expect(await columns.fire([0, 0], 'bindEvent:tap', 'inline branch')).toBe(true);
		const departed = listenerAt(columns.block, [0, 0], 'bindEvent:tap')!;

		await columns.render({ mode: 'none', label: 'a' }, 'empty branch');
		expect(() => columns.block.deliver(departed)).toThrow(/listener/i);
		await columns.render({ mode: 'component', label: 'b' }, 'component branch');
		expect(await columns.fire([0, 0], 'bindEvent:tap', 'component branch')).toBe(true);
		await columns.render({ mode: 'component', label: 'c' }, 'component update');
		expect(await columns.fire([0, 0], 'bindEvent:tap', 'component update')).toBe(true);
		await columns.render({ mode: 'inline', label: 'd' }, 'back to inline');
		expect(await columns.fire([0, 0], 'bindEvent:tap', 'back to inline')).toBe(true);
		expect(columns.logs.block).toEqual([
			'inline a',
			'mount b',
			'component b',
			'component c',
			'cleanup b',
			'inline d',
		]);
	});

	it('routes a keyed row root event to its row through reorder, insertion, and removal', async () => {
		interface RowsProps {
			readonly ids: readonly number[];
			readonly rows: 'inline' | 'component';
			readonly generation: string;
		}
		const scene = (mode: Mode, log: string[]) => {
			const Row = defineUniversalComponent(
				LYNX_TRANSPORT_RENDERER,
				function Row(props: { readonly id: number; readonly generation: string }) {
					const [taps, setTaps] = useState(0, 'taps');
					return ROW(mode, [
						`row ${taps}`,
						() => {
							log.push(`${props.generation} component ${props.id}`);
							setTaps((value) => value + 1);
						},
						`${props.id}:${taps}`,
					]);
				},
			);
			return defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Rows(props: RowsProps) {
				return TAPPABLE_PAGE(mode, [
					() => log.push(`${props.generation} page`),
					universalFor(
						props.ids,
						(id: number) => id,
						(id: number) =>
							props.rows === 'inline'
								? ROW(mode, ['row', () => log.push(`${props.generation} inline ${id}`), String(id)])
								: universalComponent(
										LYNX_TRANSPORT_RENDERER,
										Row,
										universalProps([
											['set', 'id', id],
											['set', 'generation', props.generation],
										]),
									),
					),
				]);
			}) as LynxComponent<never>;
		};

		for (const rows of ['inline', 'component'] as const) {
			const columns = dual(scene);
			const tapRows = async (count: number, step: string) => {
				for (let row = 0; row < count; row++) {
					expect(await columns.fire([0, row], 'bindEvent:tap', step)).toBe(true);
				}
			};
			await columns.render({ ids: [1, 2, 3], rows, generation: 'g1' }, `${rows} mount`);
			await tapRows(3, `${rows} mount`);
			expect(await columns.fire([0], 'bindEvent:tap', `${rows} mount`)).toBe(true);

			await columns.render({ ids: [3, 1, 4, 2], rows, generation: 'g2' }, `${rows} reorder`);
			await tapRows(4, `${rows} reorder`);

			await columns.render({ ids: [4, 3], rows, generation: 'g3' }, `${rows} removal`);
			await tapRows(2, `${rows} removal`);
			expect(await columns.fire([0], 'bindEvent:tap', `${rows} removal`)).toBe(true);

			const label = rows === 'inline' ? 'inline' : 'component';
			expect(columns.logs.block).toEqual([
				`g1 ${label} 1`,
				`g1 ${label} 2`,
				`g1 ${label} 3`,
				'g1 page',
				`g2 ${label} 3`,
				`g2 ${label} 1`,
				`g2 ${label} 4`,
				`g2 ${label} 2`,
				`g3 ${label} 4`,
				`g3 ${label} 3`,
				'g3 page',
			]);
		}
	});
});

/**
 * The main-thread registration the compiled-program build emits for `program`:
 * the resident create function from the same wire, plus its slot tables.
 */
function emittedMainThreadPlan(program: LynxCompilerProgram, name: string): UniversalProgramPlan {
	const emission = emitLynxMainThreadProgram(program.wire, {
		name,
		ranges: program.ranges,
		slotUpdates: true,
		structuralRuns: true,
	});
	const slotCount =
		1 +
		Math.max(
			-1,
			...program.values.map((value) => value.slot),
			...program.events.map((event) => event.slot),
			...program.ranges.map((range) => range.slot),
		);
	const slots: (string | null)[] = new Array(slotCount).fill(null);
	for (const value of program.values) slots[value.slot] = value.text ? 'c' : `p:${value.name}`;
	for (const event of program.events) slots[event.slot] = `e:${event.prop}`;
	for (const range of program.ranges) slots[range.slot] = 'r';
	return {
		kind: 'program',
		slots: slots as UniversalProgramPlan['slots'],
		nodes: program.wire.nodes.length,
		values: program.values.map((value) => value.slot),
		events: program.events.map((event) => ({
			node: event.node,
			slot: event.slot,
			type: event.type,
			priority: event.priority,
		})),
		ranges: program.ranges.map((range, index) => ({ ...range, id: rangePosition(program, index) })),
		wire: program.wire,
		bind: new Function(`return (${emission.source});`)() as UniversalProgramPlan['bind'],
	};
}

/**
 * A range's position in the create function's physical output order: the wire
 * nodes and earlier ranges it follows in pre-order.
 */
function rangePosition(program: LynxCompilerProgram, index: number): number {
	const range = program.ranges[index]!;
	let end = range.before ?? null;
	if (end === null) {
		const nodes = program.wire.nodes;
		const inside = new Set([range.node]);
		end = range.node + 1;
		while (end < nodes.length && inside.has(nodes[end]!.parent)) inside.add(end++);
	}
	return end + index;
}

/** A compiled-program PAPI whose intrinsic fast paths reach the fake page. */
function emittedHost(): LynxElementPAPI<FakeNode> {
	const base = createFakePAPI();
	return {
		...base,
		intrinsics: {
			view: (pageId) => base.createElement('view', pageId, ''),
			text: (pageId) => base.createElement('text', pageId, ''),
			rawText: (text) => base.createElement('#text', 0, text),
		},
		append: (parent, child) => base.insertBefore(parent, child, null),
	};
}

/** Synchronous ContextProxy pair: both threads in one test, no held replies. */
class LoopbackContext {
	private readonly listeners = new Map<string, Set<(event: never) => void>>();
	dispatchEvent(event: { readonly type: string }): void {
		for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event as never);
	}
	addEventListener(type: string, listener: (event: never) => void): void {
		let listeners = this.listeners.get(type);
		if (listeners === undefined) this.listeners.set(type, (listeners = new Set()));
		listeners.add(listener);
	}
	removeEventListener(type: string, listener: (event: never) => void): void {
		this.listeners.get(type)?.delete(listener);
	}
}

/** What a page painted, without allocator identity: enough to compare two hosts. */
function projection(node: FakeNode): unknown {
	return {
		type: node.type,
		classes: [...node.classes].sort().join(' '),
		text: node.text,
		events: [...node.events.keys()].sort(),
		children: node.children.map(projection),
	};
}

/** A Block root on the production compact wire, against an emitted main thread. */
async function compactColumn(
	component: LynxComponent<never>,
	programs: readonly LynxCompilerProgram[],
	firstScreen?: (
		papi: LynxElementPAPI<FakeNode>,
		page: FakeNode,
		plans: Map<string, UniversalProgramPlan>,
	) => LynxCompiledProgramAdoptionSource<FakeNode>,
) {
	const context = new LoopbackContext();
	const papi = emittedHost();
	const page = papi.createPage('0', 0);
	const plans = new Map(
		programs.map((program, index) => [
			program.address.module,
			emittedMainThreadPlan(program, `createRootEvent${index}`),
		]),
	);
	const adoption = firstScreen?.(papi, page, plans);
	const receiver = installLynxCompiledProgramReceiver({
		context: context as never,
		page,
		papi,
		resolveProgram: (module, index) => (index === 0 ? plans.get(module) : undefined),
		...(adoption === undefined ? null : { adoption }),
	});
	const container = createLynxClientContainer();
	const transport = createLynxCompiledProgramBlockTransport(context as never, container);
	const background = createLynxBlockBackgroundCore({
		container,
		transport,
		scheduleMicrotask: (callback) => void Promise.resolve().then(callback),
		// Main paints a first screen for the realm's first root before any background exists.
		transportRoot: 1,
	});
	transport.bindRoot({
		acceptsNativeEvent: background.acceptsNativeEvent!,
		dispatchHostAttachments: background.dispatchHostAttachments!,
		dispatchTransportEvent: background.dispatchTransportEvent,
	});
	receiver.markProgramsReady();
	receiver.markPageReady();
	await transport.ready;
	const settle = async () => {
		for (let guard = 0; guard < 20; guard++) await flushMicrotasks();
	};
	return {
		page,
		async render(props: unknown) {
			await background.renderAsync(component as never, props as never);
			await settle();
		},
		/** Tap the main page's node at `path` with the token main painted there. */
		async fire(path: readonly number[], type: string): Promise<boolean> {
			const token = nodeAt(page, path).events.get(type);
			if (token === undefined) return false;
			transport.dispatchNativeEventBatch([
				{ identity: decodeLynxNativeEventToken(token), payload: null } as never,
			]);
			await settle();
			return true;
		},
		diagnostics: () => transport.diagnostics(),
		async close() {
			await background.unmountAsync();
			transport.close();
			receiver.close();
		},
	};
}

describe('Lynx compact Block wire with events on a compiled root host', () => {
	it('paints, dispatches, moves, and releases root sites like the Universal core', async () => {
		interface RowsProps {
			readonly ids: readonly number[];
			readonly generation: string;
			readonly child: boolean;
		}
		const scene = (mode: Mode, log: string[]) => {
			const Child = defineUniversalComponent(
				LYNX_TRANSPORT_RENDERER,
				function Child(props: { readonly generation: string }) {
					const [taps, setTaps] = useState(0, 'taps');
					return ROW(mode, [
						'child',
						() => {
							log.push(`${props.generation} child`);
							setTaps((value) => value + 1);
						},
						`child:${taps}`,
					]);
				},
			);
			const Rows = defineUniversalComponent(
				LYNX_TRANSPORT_RENDERER,
				function Rows(props: RowsProps) {
					return TAPPABLE_PAGE(mode, [
						() => log.push(`${props.generation} rows`),
						universalFor(
							props.ids,
							(id: number) => id,
							(id: number) =>
								ROW(mode, ['row', () => log.push(`${props.generation} row ${id}`), String(id)]),
						),
					]);
				},
			);
			return defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Page(props: RowsProps) {
				return PAGE(mode, [
					universalIf(
						props.child,
						() =>
							universalComponent(
								LYNX_TRANSPORT_RENDERER,
								Child,
								universalProps([['set', 'generation', props.generation]]),
							),
						() =>
							universalComponent(
								LYNX_TRANSPORT_RENDERER,
								Rows,
								universalProps([
									['set', 'ids', props.ids],
									['set', 'generation', props.generation],
									['set', 'child', props.child],
								]),
							),
					),
				]);
			}) as LynxComponent<never>;
		};
		const universalLog: string[] = [];
		const compactLog: string[] = [];
		const universal = universalColumn(scene('universal', universalLog));
		const compact = await compactColumn(scene('block', compactLog), [
			PAGE.program,
			TAPPABLE_PAGE.program,
			ROW.program,
		]);
		const compare = (step: string) => {
			const { page } = painted(universal.main.commits);
			expect(projection(compact.page), `tree after ${step}`).toEqual(projection(page));
			expect(compactLog, `log after ${step}`).toEqual(universalLog);
			expect(compact.diagnostics(), `diagnostics after ${step}`).toEqual([]);
		};
		const step = async (props: RowsProps, name: string, taps: readonly (readonly number[])[]) => {
			await universal.render(props);
			await compact.render(props);
			compare(name);
			for (const path of taps) {
				const left = await fire(universal, path, 'bindEvent:tap');
				const right = await compact.fire(path, 'bindEvent:tap');
				expect(right, `site at [${path.join(', ')}] after ${name}`).toBe(left);
				expect(right, `site at [${path.join(', ')}] after ${name}`).toBe(true);
				compare(`tap [${path.join(', ')}] after ${name}`);
			}
		};

		const rowsAndPage = (count: number) => [
			...Array.from({ length: count }, (_, row) => [0, 0, row]),
			[0, 0],
		];
		await step({ ids: [1, 2, 3], generation: 'g1', child: false }, 'mount', rowsAndPage(3));
		await step({ ids: [3, 1, 4, 2], generation: 'g2', child: false }, 'reorder', rowsAndPage(4));
		await step({ ids: [4, 3], generation: 'g3', child: false }, 'removal', rowsAndPage(2));
		await step({ ids: [], generation: 'g4', child: true }, 'child branch', [
			[0, 0],
			[0, 0],
		]);
		await step({ ids: [5], generation: 'g5', child: false }, 'rows again', rowsAndPage(1));
		expect(compactLog.length).toBeGreaterThan(10);
		await compact.close();
	});
});

describe('Lynx Block root events after a main-painted first screen', () => {
	it('adopts painted root sites and dispatches through them before and after an update', async () => {
		interface RowsProps {
			readonly ids: readonly number[];
			readonly generation: string;
		}
		const scene = (mode: Mode, log: string[]) =>
			defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function Rows(props: RowsProps) {
				return TAPPABLE_PAGE(mode, [
					() => log.push(`${props.generation} page`),
					universalFor(
						props.ids,
						(id: number) => id,
						(id: number) =>
							ROW(mode, ['row', () => log.push(`${props.generation} row ${id}`), String(id)]),
					),
				]);
			}) as LynxComponent<never>;

		const first: RowsProps = { ids: [1, 2, 3], generation: 'g1' };
		let painted: FakeNode | null = null;
		const compactLog: string[] = [];
		const compact = await compactColumn(
			scene('block', compactLog),
			[TAPPABLE_PAGE.program, ROW.program],
			(papi, page, plans) => {
				// Main's half of the same component: the emitted registrations under the
				// background's addresses, and a first-screen sentinel in every event hole.
				// The registered plan is what the receiver resolves, exactly as in a build.
				const mainPlan = (program: LynxCompilerProgram) => {
					const registered = mainThread.universalPlan(
						'lynx',
						plans.get(program.address.module)!,
						program.address,
					);
					plans.set(program.address.module, registered);
					return registered;
				};
				const pagePlan = mainPlan(TAPPABLE_PAGE.program);
				const rowPlan = mainPlan(ROW.program);
				const MainRows = mainThread.defineUniversalComponent('lynx', (props: RowsProps) =>
					mainThread.universalValue(pagePlan, [
						mainThread.firstScreenEvent,
						mainThread.universalFor(
							props.ids,
							(id: number) => id,
							(id: number) =>
								mainThread.universalValue(rowPlan, [
									'row',
									mainThread.firstScreenEvent,
									String(id),
								]),
						),
					]),
				);
				const result = mainThread.renderLynxFirstScreen(MainRows, first);
				const adoption = paintLynxCompiledProgramFirstScreen(result, papi, page);
				painted = page.children[0]!;
				return adoption;
			},
		);
		const universalLog: string[] = [];
		const universal = universalColumn(scene('universal', universalLog));

		// Main painted the root sites before any background frame existed.
		expect(painted).not.toBeNull();
		expect([...painted!.events.keys()]).toEqual(['bindEvent:tap']);
		expect(painted!.children.map((row) => [...row.events.keys()])).toEqual([
			['bindEvent:tap'],
			['bindEvent:tap'],
			['bindEvent:tap'],
		]);

		const compare = (step: string) => {
			expect(projection(compact.page), `tree after ${step}`).toEqual(
				projection(paintedPage(universal.main.commits)),
			);
			expect(compactLog, `log after ${step}`).toEqual(universalLog);
			expect(compact.diagnostics(), `diagnostics after ${step}`).toEqual([]);
		};
		const step = async (props: RowsProps, name: string, rows: number) => {
			await universal.render(props);
			await compact.render(props);
			compare(name);
			for (const path of [...Array.from({ length: rows }, (_, row) => [0, row]), [0]]) {
				expect(await fire(universal, path, 'bindEvent:tap')).toBe(true);
				expect(
					await compact.fire(path, 'bindEvent:tap'),
					`[${path.join(', ')}] after ${name}`,
				).toBe(true);
				compare(`tap [${path.join(', ')}] after ${name}`);
			}
		};
		await step(first, 'first-screen adoption', 3);
		// Adoption kept main's painted hosts rather than repainting them.
		expect(compact.page.children[0]).toBe(painted);
		await step({ ids: [3, 1, 4], generation: 'g2' }, 'update', 3);
		expect(compactLog).toContain('g1 page');
		expect(compactLog).toContain('g2 row 4');
		await compact.close();
	});
});

function paintedPage(commits: readonly LynxTransportCommitMessage[]): FakeNode {
	return painted(commits).page;
}
