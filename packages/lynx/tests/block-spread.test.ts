// Plan #423 R-c: a host spread (`<view {...props} id={id} />`) on the Block core.
//
// The oracle is the Universal core rendering the same authored element, which
// is what an application with a spread falls back to today. Every ladder
// renders both columns through the same steps and compares, after each step,
// what the shared applier painted: the physical tree, the published handle
// changes (as a set per frame), and the event journal. The Block side receives
// a hand-written compiler program whose spread site names the host node and the
// bag's value slot; the compiler lowering that will emit it is the compiler
// line's (C4) work.
import { describe, expect, it } from 'vitest';
import {
	createUniversalRoot,
	defineUniversalComponent,
	useEffect,
	useLayoutEffect,
	universalPlan,
	universalProps,
	universalValue,
	type UniversalPreparedAttempt,
	type UniversalProgramPlan,
	type UniversalTransaction,
} from 'octane/universal/native';

import { deriveLynxProgramIR } from '../src/compiler/index.js';
import { emitLynxMainThreadProgram } from '../src/compiler/emit-main-thread-program.js';
import { preparedLynxBlockDeltaBatch } from '../src/core/block-delta-producer.js';
import { createLynxCompiledProgramBlockTransport } from '../src/core/compiled-program-block-transport.js';
import { installLynxCompiledProgramReceiver } from '../src/core/compiled-program-receiver.js';
import { applyLynxCompiledProgramFrame } from '../src/core/compiled-program-frame.js';
import { createLynxCompiledProgramStore } from '../src/core/compiled-program-store.js';
import {
	decodeLynxDeltaMessage,
	encodeLynxDeltaMessage,
	type LynxSpreadEntry,
} from '../src/core/delta-protocol.js';
import { decodeLynxNativeEventToken } from '../src/core/native-events.js';
import type { LynxElementPAPI } from '../src/core/papi.js';
import type { LynxContextProxy, LynxContextProxyEvent } from '../src/core/protocol.js';
import { createLynxBlockBackgroundCore } from '../src/core/block-background.js';
import {
	createLynxClientContainer,
	createLynxClientDriver,
} from '../src/core/client-driver.js';
import { lynxProgram, lynxProgramValue } from '../src/core/compiler-program.js';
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
import {
	createFakePAPI,
	shape,
	withoutAllocatorIdentity,
	type FakeNode,
} from './_fixtures/fake-element-papi.js';
import { FakeContextProxy, flushMicrotasks, installMainSide } from './_fixtures/fake-lynx-wire.js';
import { paint, withoutAllocatorNumbers } from './_fixtures/painted-commits.js';

type Mode = 'universal' | 'block';
type Bag = Readonly<Record<string, unknown>> | null | undefined;

/** A root driven by the Universal core, over the transport a real page uses. */
function universalColumn<Props>(component: LynxComponent<Props>) {
	const context = new FakeContextProxy();
	const main = installMainSide(context);
	const container = createLynxClientContainer();
	const transport = createLynxBackgroundTransport(context, container);
	const root = createUniversalRoot(container, createLynxClientDriver(container), {
		transport,
		scheduleMicrotask: (callback) => callback(),
	});
	transport.bindRoot(root);
	let acknowledged = 0;
	const acknowledge = () => {
		while (acknowledged < main.commits.length) main.acknowledge(main.commits[acknowledged++]!);
	};
	return {
		main,
		async render(props: Props): Promise<void> {
			await flushMicrotasks();
			acknowledge();
			let settled = false;
			const rendering = root.renderAsync(component as never, props as never).finally(() => {
				settled = true;
			});
			for (let guard = 0; guard < 20 && !settled; guard++) {
				await flushMicrotasks();
				acknowledge();
			}
			await rendering;
			await flushMicrotasks();
		},
	};
}

/** The same component through the Block core, entered as a bundle enters it. */
function blockColumn<Props>() {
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
	let acknowledged = 0;
	const acknowledge = () => {
		while (acknowledged < main.commits.length) main.acknowledge(main.commits[acknowledged++]!);
	};
	const settle = async (work: Promise<unknown>): Promise<unknown> => {
		let settled = false;
		const tracked = work.then(
			(value) => ((settled = true), value),
			(error) => {
				settled = true;
				throw error;
			},
		);
		tracked.catch(() => undefined);
		for (let guard = 0; guard < 20 && !settled; guard++) {
			await flushMicrotasks();
			acknowledge();
		}
		return tracked;
	};
	return {
		main,
		background,
		settle,
		async render(component: LynxComponent<Props>, props: Props): Promise<void> {
			await settle(background.renderAsync(component as never, props as never));
		},
	};
}

/** Published handle changes, ranked and compared as a set per non-empty frame. */
function handleFrames(commits: readonly LynxTransportCommitMessage[]): unknown {
	const host = createLynxHostContainer(createFakePAPI(), { root: 1 });
	const frames = commits.map((commit) => {
		const prepared = prepareLynxHostBatch(host, commit.batch);
		const delta = [...prepared.handleDelta];
		prepared.apply();
		return delta;
	});
	const entries = JSON.stringify(frames.map((frame) => frame.map((entry) => JSON.stringify(entry))));
	const ranked = JSON.parse(withoutAllocatorNumbers(entries)) as string[][];
	return ranked.filter((frame) => frame.length !== 0).map((frame) => frame.sort());
}

/**
 * The shared fake host, made to keep what it otherwise drops: the last inline
 * style and dataset written to each node, as two attribute entries. That makes
 * the `style` and `data-*` routes of a spread observable in a painted tree.
 */
function recordingPAPI(): LynxElementPAPI<FakeNode> {
	const base = createFakePAPI();
	return {
		...base,
		setInlineStyles: (target, value) => void (target.attributes['@style'] = value),
		setDataset: (target, value) => void (target.attributes['@dataset'] = { ...value }),
	};
}

/** Apply every commit to one recording host and return it with its page. */
function livePage(commits: readonly LynxTransportCommitMessage[]) {
	const papi = recordingPAPI();
	const host = createLynxHostContainer(papi, { root: 1 });
	for (const commit of commits) prepareLynxHostBatch(host, commit.batch).apply();
	return { host, page: papi.pages[0]! };
}

let modules = 0;

/**
 * One authored element, `<view class="base" {...a} id={id} bindtap={onTap}>
 * <text>{label}</text></view>` beside a childless `<view {...b} />`, as each
 * core receives it. On the Universal side every attribute of a spread host is
 * an ordered props program, exactly as `compile-universal.js` emits it. On the
 * Block side the attributes authored after the spread stay ordinary bindings and
 * the ones before it are folded into the bag.
 */
function spreadScene() {
	const universal = universalPlan(LYNX_TRANSPORT_RENDERER, {
		kind: 'host',
		type: 'view',
		props: { class: 'shell' },
		children: [
			{
				kind: 'host',
				type: 'view',
				propsSlot: 0,
				children: [{ kind: 'host', type: 'text', props: {}, children: [{ kind: 'text', slot: 1 }] }],
			},
			{ kind: 'host', type: 'view', propsSlot: 2, children: [] },
		],
	});
	const blockPlan = universalPlan(LYNX_TRANSPORT_RENDERER, {
		kind: 'host',
		type: 'view',
		props: { class: 'shell' },
		children: [
			{
				kind: 'host',
				type: 'view',
				bindings: [
					['id', 0],
					['bindtap', 1],
				],
				children: [{ kind: 'host', type: 'text', props: {}, children: [{ kind: 'text', slot: 2 }] }],
			},
			{ kind: 'host', type: 'view', props: {} },
		],
	});
	const ir = deriveLynxProgramIR(blockPlan.root as never)!;
	const viewNodes = ir.wire.nodes.flatMap((node, index) => (node.type === 'view' ? [index] : []));
	const module = `tests/Spread${modules++}.lynx.tsrx`;
	const program = lynxProgram(LYNX_TRANSPORT_RENDERER, {
		...ir,
		address: { module, index: 0, digest: module },
		spreads: [
			{ node: viewNodes[1]!, slot: 3 },
			{ node: viewNodes[2]!, slot: 4 },
		],
	});
	const scene = (mode: Mode, props: SpreadProps) =>
		(mode === 'universal'
			? universalValue(universal, [
					universalProps(
						[
							['set', 'class', 'base'],
							['spread', props.a],
							['set', 'id', props.id],
							['set', 'bindtap', props.onTap],
						],
						undefined,
						true,
					),
					props.label,
					universalProps([['spread', props.b]], undefined, true),
				])
			: lynxProgramValue(program, [
					props.id,
					props.onTap,
					props.label,
					{ class: 'base', ...props.a },
					props.b,
				])) as never;
	return Object.assign(scene, { ir, module });
}

interface SpreadProps {
	readonly a: Bag;
	readonly b: Bag;
	readonly id?: string;
	readonly onTap?: () => void;
	readonly label: string;
}

function component(
	mode: Mode,
	scene = spreadScene(),
	log?: string[],
): LynxComponent<SpreadProps> {
	return defineUniversalComponent(LYNX_TRANSPORT_RENDERER, function SpreadScene(props: SpreadProps) {
		useLayoutEffect(
			() => {
				log?.push(`layout ${props.label}`);
				return () => log?.push(`unlayout ${props.label}`);
			},
			[props.label],
			'layout',
		);
		useEffect(
			() => {
				log?.push(`effect ${props.label}`);
				return () => log?.push(`uneffect ${props.label}`);
			},
			[props.label],
			'effect',
		);
		return scene(mode, props);
	}) as LynxComponent<SpreadProps>;
}

async function ladder(steps: readonly SpreadProps[], check?: (tree: string, step: number) => void) {
	const scene = spreadScene();
	const universalLog: string[] = [];
	const blockLog: string[] = [];
	const universal = universalColumn(component('universal', scene, universalLog));
	const block = blockColumn<SpreadProps>();
	const Block = component('block', scene, blockLog);
	for (const [step, props] of steps.entries()) {
		await universal.render(props);
		await block.render(Block, props);
		await flushMicrotasks();
		const left = paint(universal.main.commits);
		const right = paint(block.main.commits);
		expect(right.tree, `tree after step ${step}`).toBe(left.tree);
		expect(handleFrames(block.main.commits), `handles after step ${step}`).toEqual(
			handleFrames(universal.main.commits),
		);
		expect(right.events, `events after step ${step}`).toBe(left.events);
		expect(blockLog, `lifecycle after step ${step}`).toEqual(universalLog);
		const styled = comparable(livePage(block.main.commits).page);
		expect(styled, `styles and datasets after step ${step}`).toBe(
			comparable(livePage(universal.main.commits).page),
		);
		check?.(styled, step);
	}
	return { block, Block };
}

const noop = () => undefined;
const other = () => undefined;

describe('Lynx Block spread sites', () => {
	it('matches the Universal core as keys are added, changed, removed, and the bag is replaced', async () => {
		await ladder(
			[
				{
					a: {
						className: 'x',
						'data-k': 1,
						style: { color: 'red' },
						title: 'first',
						catchtouchmove: noop,
					},
					b: undefined,
					id: 'a',
					onTap: noop,
					label: 'one',
				},
				// Changed values, an equal but fresh style object, a fresh closure.
				{
					a: { className: 'y', 'data-k': 2, style: { color: 'red' }, catchtouchmove: other },
					b: { class: 'bee', bindlongpress: noop },
					id: 'a',
					onTap: noop,
					label: 'one',
				},
				// Keys withdrawn: the dataset, style, attribute, and both events.
				{ a: { className: 'y' }, b: null, id: 'a', onTap: noop, label: 'two' },
				// The whole bag replaced.
				{
					a: { title: 'replaced', 'data-x': 'q' },
					b: { style: 'color: blue', 'aria-label': 'b' },
					id: 'b',
					onTap: noop,
					label: 'two',
				},
				{ a: undefined, b: {}, id: 'b', onTap: noop, label: 'three' },
				{ a: { class: 'z', bindtap: other }, b: { bindtap: noop }, id: 'c', onTap: noop, label: 'three' },
			],
			(tree, step) => {
				if (step === 0) expect(tree).toContain('"classes":"x"');
				if (step === 0) expect(tree).toContain('"@dataset":{"k":#');
				if (step === 0) expect(tree).toContain('"@style":"color');
				if (step === 1) expect(tree).toContain('"classes":"bee"');
				if (step === 4) expect(tree).not.toContain('replaced');
			},
		);
	});

	it('lets every prop authored after the spread shadow its keys, as Object.assign order does', async () => {
		await ladder(
			[
				// `id` and `bindtap` follow the spread, so they win even when empty;
				// `class` precedes it, so the bag's `className` replaces it.
				{
					a: { id: 'from-spread', bindtap: noop, className: 'spread' },
					b: undefined,
					id: 'authored',
					onTap: noop,
					label: 'x',
				},
				{
					a: { id: 'from-spread', bindtap: other },
					b: undefined,
					id: undefined,
					onTap: noop,
					label: 'x',
				},
			],
			(tree, step) => {
				if (step === 0) expect(tree).toContain('"id":"authored"');
				if (step === 1) expect(tree).not.toContain('from-spread');
			},
		);
	});

	it('routes a spread event to the latest closure without rewriting the wire', async () => {
		const block = blockColumn<SpreadProps>();
		const Block = component('block');
		const calls: string[] = [];
		const render = (name: string, extra?: Bag) =>
			block.render(Block, {
				a: { catchtap: () => calls.push(name), ...extra },
				b: undefined,
				id: 'a',
				onTap: noop,
				label: 'x',
			});
		const listener = () => {
			const { host, page } = livePage(block.main.commits);
			const view = page.children[0]!.children[0]!;
			const token = view.events.get('catchEvent:tap');
			if (token === undefined) return null;
			return resolveLynxHostNativeEvent(host, token);
		};
		const deliver = (resolved: NonNullable<ReturnType<typeof listener>>) =>
			block.background.dispatchTransportEvent({
				protocol: LYNX_TRANSPORT_PROTOCOL_VERSION,
				renderer: LYNX_TRANSPORT_RENDERER,
				root: 1,
				version: block.main.commits.at(-1)!.version,
				type: 'event',
				priority: resolved.priority,
				deliveries: [{ listener: resolved.listener, payload: null }],
			} as never);

		await render('first');
		const first = listener()!;
		expect(first.priority).toBe('discrete');
		deliver(first);
		const frames = block.main.commits.length;
		await render('second');
		// Only the closure changed: no frame, and the same listener reaches it.
		expect(block.main.commits.length).toBe(frames);
		deliver(first);
		expect(calls).toEqual(['first', 'second']);

		await render('third', { catchtap: undefined });
		expect(listener()).toBeNull();
		expect(() => deliver(first)).toThrow(/listener/i);
		expect(calls).toEqual(['first', 'second']);
	});

	it('refuses spread keys the Block core cannot represent before the tree changes', async () => {
		const cases: readonly [string, Bag, Bag, RegExp][] = [
			['a changed key', { key: 'one' }, { key: 'two' }, /key changed/],
			['children on a childless host', undefined, undefined, /dynamic region/],
			['a ref without a ref slot', undefined, undefined, /ref slot/],
			['a main-thread prop', undefined, undefined, /not supported in a spread/],
		];
		for (const [name, first, second, error] of cases) {
			const block = blockColumn<SpreadProps>();
			const Block = component('block');
			await block.render(Block, { a: first, b: { 'data-ok': 1 }, id: 'a', onTap: noop, label: 'x' });
			const before = paint(block.main.commits).tree;
			const b =
				name === 'children on a childless host'
					? { children: 'text' }
					: name === 'a ref without a ref slot'
						? { ref: () => undefined }
						: name === 'a main-thread prop'
							? { 'main-thread:bindtap': { _wkltId: 'w' } }
							: { 'data-ok': 1 };
			await expect(
				block.settle(block.background.renderAsync(Block as never, { a: second, b, id: 'a', onTap: noop, label: 'y' } as never)),
				name,
			).rejects.toThrow(error);
			await flushMicrotasks();
			expect(paint(block.main.commits).tree, name).toBe(before);
		}
	});

	it('attaches and detaches a spread ref through its compiler-declared ref slot', async () => {
		const universalPlanned = universalPlan(LYNX_TRANSPORT_RENDERER, {
			kind: 'host',
			type: 'view',
			props: {},
			children: [{ kind: 'host', type: 'view', propsSlot: 0, children: [] }],
		});
		const blockPlanned = universalPlan(LYNX_TRANSPORT_RENDERER, {
			kind: 'host',
			type: 'view',
			props: {},
			children: [{ kind: 'host', type: 'view', props: {} }],
		});
		const ir = deriveLynxProgramIR(blockPlanned.root as never)!;
		const module = `tests/SpreadRef${modules++}.lynx.tsrx`;
		const program = lynxProgram(LYNX_TRANSPORT_RENDERER, {
			...ir,
			address: { module, index: 0, digest: module },
			refs: [{ node: 1, slot: 1 }],
			spreads: [{ node: 1, slot: 0, ref: 1 }],
		});
		interface RefProps {
			readonly bag: Bag;
		}
		const scene = (mode: Mode) =>
			defineUniversalComponent(LYNX_TRANSPORT_RENDERER, ({ bag }: RefProps) =>
				mode === 'universal'
					? (universalValue(universalPlanned, [
							universalProps([['spread', bag]], undefined, true),
						]) as never)
					: (lynxProgramValue(program, [bag, undefined]) as never),
			) as LynxComponent<RefProps>;
		const seen: Record<Mode, string[]> = { universal: [], block: [] };
		const ref = (mode: Mode) => (handle: unknown) =>
			seen[mode].push(
				handle === null ? 'null' : String((handle as { readonly type?: unknown }).type),
			);
		const refs = { universal: ref('universal'), block: ref('block') };
		const universal = universalColumn(scene('universal'));
		const block = blockColumn<RefProps>();
		const Block = scene('block');
		for (const mode of ['universal', 'block'] as const) {
			const steps: Bag[] = [{ ref: refs[mode], title: 'a' }, { title: 'b' }, { ref: refs[mode] }];
			for (const bag of steps) {
				if (mode === 'universal') await universal.render({ bag });
				else await block.render(Block, { bag });
			}
		}
		expect(seen.block).toEqual(['view', 'null', 'view']);
		expect(seen.block).toEqual(seen.universal);
		expect(paint(block.main.commits).tree).toBe(paint(universal.main.commits).tree);
	});

	it('accepts the spread keys Universal ignores or keeps stable', async () => {
		await ladder([
			// An unchanged key, `children` on a host with authored children, an
			// empty `children` on a childless one, a `css-id` the planner skips.
			{
				a: { key: 'k', children: 'ignored', 'css-id': 3 },
				b: { children: false },
				id: 'a',
				onTap: noop,
				label: 'x',
			},
			{ a: { key: 'k', title: 't' }, b: { children: null }, id: 'a', onTap: noop, label: 'y' },
		]);
	});
});

/** A synchronous context proxy for the compact receiver and transport. */
class LoopbackContext implements LynxContextProxy {
	private readonly listeners = new Map<string, Set<(event: LynxContextProxyEvent) => void>>();
	dispatchEvent(event: LynxContextProxyEvent): void {
		for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
	}
	addEventListener(type: string, listener: (event: LynxContextProxyEvent) => void): void {
		let listeners = this.listeners.get(type);
		if (listeners === undefined) this.listeners.set(type, (listeners = new Set()));
		listeners.add(listener);
	}
	removeEventListener(type: string, listener: (event: LynxContextProxyEvent) => void): void {
		this.listeners.get(type)?.delete(listener);
	}
}

function emittedHost(): LynxElementPAPI<FakeNode> {
	const base = recordingPAPI();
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

/** The main-thread program the compiler emits for the scene's wire; it knows no spread. */
function mainThreadPlan(scene: ReturnType<typeof spreadScene>): UniversalProgramPlan {
	const { ir } = scene;
	const emission = emitLynxMainThreadProgram(ir.wire, {
		name: 'createSpreadScene',
		ranges: ir.ranges,
		slotUpdates: true,
		structuralRuns: true,
	});
	return {
		kind: 'program',
		slots: ['p:id', 'e:bindtap', 'c'],
		nodes: ir.wire.nodes.length,
		values: ir.values.map((value) => value.slot),
		events: ir.events.map((event) => ({ ...event })),
		ranges: [],
		wire: ir.wire,
		bind: new Function(`return (${emission.source});`)() as UniversalProgramPlan['bind'],
	};
}

/** The painted page without what only the command path stamps (ref selectors). */
function comparable(page: FakeNode): string {
	return withoutAllocatorNumbers(
		JSON.stringify(withoutAllocatorIdentity(shape(page)), (key, value) =>
			key === 'selector' ? undefined : value,
		),
	);
}

function transaction(attempt: UniversalPreparedAttempt): UniversalTransaction {
	if (!('batch' in attempt)) throw new Error('The compact spread test unexpectedly suspended.');
	return attempt;
}

async function compactColumn(scene: ReturnType<typeof spreadScene>) {
	const context = new LoopbackContext();
	const papi = emittedHost();
	const page = papi.createPage('0', 0);
	const plan = mainThreadPlan(scene);
	const receiver = installLynxCompiledProgramReceiver({
		context,
		page,
		papi,
		resolveProgram: (module, index) => (module === scene.module && index === 0 ? plan : undefined),
	});
	const container = createLynxClientContainer();
	const transport = createLynxCompiledProgramBlockTransport(context, container);
	const background = createLynxBlockBackgroundCore({
		container,
		transport,
		scheduleMicrotask: (callback) => void Promise.resolve().then(callback),
		transportRoot: 93,
	});
	transport.bindRoot({
		acceptsNativeEvent: background.acceptsNativeEvent!,
		dispatchHostAttachments: background.dispatchHostAttachments!,
		dispatchTransportEvent: background.dispatchTransportEvent,
	});
	receiver.markProgramsReady();
	receiver.markPageReady();
	await transport.ready;
	return {
		page,
		background,
		render: async (component: LynxComponent<SpreadProps>, props: SpreadProps) =>
			transaction(await background.renderAsync(component as never, props as never)),
		close() {
			transport.close();
			receiver.close();
		},
	};
}

describe('Lynx compact spread frames', () => {
	it('drives SPREAD through the real producer and receiver in step with the Universal core', async () => {
		const scene = spreadScene();
		const universal = universalColumn(component('universal', scene));
		const compact = await compactColumn(scene);
		const Block = component('block', scene);
		const steps: readonly SpreadProps[] = [
			{
				a: { className: 'x', 'data-k': 1, style: { color: 'red' }, title: 'first', catchtap: noop },
				b: undefined,
				id: 'a',
				onTap: noop,
				label: 'one',
			},
			{
				a: { className: 'y', 'data-k': 2, style: { color: 'red' }, catchtap: other },
				b: { class: 'bee', bindlongpress: noop, 'aria-label': 'b' },
				id: 'a',
				onTap: noop,
				label: 'two',
			},
			{ a: { className: 'y' }, b: null, id: 'a', onTap: noop, label: 'two' },
			{
				a: { title: 'replaced', 'data-x': 'q' },
				b: { style: 'color: blue' },
				id: 'b',
				onTap: noop,
				label: 'three',
			},
			{ a: undefined, b: {}, id: 'b', onTap: noop, label: 'three' },
			{
				a: { class: 'z', bindtap: other, style: { color: 'blue' }, catchtap: () => undefined },
				b: { 'data-y': 0 },
				id: 'c',
				onTap: noop,
				label: 'four',
			},
		];
		const operations: string[][] = [];
		for (const [step, props] of steps.entries()) {
			await universal.render(props);
			const committed = await compact.render(Block, props);
			operations.push(
				(preparedLynxBlockDeltaBatch(committed.batch)?.operations ?? []).map((op) => op.op),
			);
			expect(comparable(compact.page), `tree after step ${step}`).toBe(
				comparable(livePage(universal.main.commits).page),
			);
		}
		// The same props again, with a fresh but equal style object and fresh
		// closures: nothing on the wire changes, so no frame is sent at all.
		const repeat = await compact.render(Block, { ...steps.at(-1)!, a: { ...steps.at(-1)!.a } });
		expect(preparedLynxBlockDeltaBatch(repeat.batch)).toBeNull();
		expect(operations[0]).toEqual(['run', 'spread']);
		expect(operations[1]).toEqual(expect.arrayContaining(['spread', 'set']));
		// The instances survive every step: spreads patch in place, never remount.
		expect(operations.slice(1).flat()).not.toContain('run');

		await compact.background.unmountAsync();
		expect(compact.page.children).toEqual([]);
		compact.close();
	});

	it('applies SPREAD frames transactionally and keeps spread events off hidden instances', () => {
		const scene = spreadScene();
		const papi = emittedHost();
		const page = papi.createPage('0', 0);
		const store = createLynxCompiledProgramStore(papi, papi.getUniqueId(page), 73);
		const plan = mainThreadPlan(scene);
		const resolve = (module: string, index: number) =>
			module === scene.module && index === 0 ? plan : undefined;
		const node = scene.ir.wire.nodes.findIndex((host, index) => index > 0 && host.type === 'view');
		const spread = (entries: LynxSpreadEntry[]) =>
			({ op: 'spread', instance: 2, node, entries }) as const;
		const first = encodeLynxDeltaMessage(
			[
				{
					op: 'run',
					templateId: 1,
					parent: { instance: 1, slot: 0 },
					before: null,
					firstInstance: 2,
					count: 1,
					values: ['authored', 'label'],
				},
				spread([
					{ name: 'class', kind: 'set', value: 'a' },
					{ name: 'data-k', kind: 'set', value: 1 },
					{ name: 'style', kind: 'set', value: { color: 'red' } },
					{ name: 'catchtap', kind: 'event', listener: 5, priority: 'discrete' },
				]),
			],
			[{ id: 1, address: { module: scene.module, index: 0 } }],
		);
		expect(decodeLynxDeltaMessage(first).operations[1]).toEqual(
			spread([
				{ name: 'class', kind: 'set', value: 'a' },
				{ name: 'data-k', kind: 'set', value: 1 },
				{ name: 'style', kind: 'set', value: { color: 'red' } },
				{ name: 'catchtap', kind: 'event', listener: 5, priority: 'discrete' },
			]),
		);
		applyLynxCompiledProgramFrame(store, page, resolve, first);
		const view = () => page.children[0]!.children[0]!;
		const painted = () => shape(view()) as unknown as Record<string, unknown>;
		expect(painted()).toMatchObject({ classes: 'a', id: 'authored' });
		expect(view().attributes['@dataset']).toEqual({ k: 1 });
		expect(view().attributes['@style']).toBe('color:red');
		expect(decodeLynxNativeEventToken(view().events.get('catchEvent:tap'))).toMatchObject({
			root: 73,
			listener: 5,
			priority: 'discrete',
		});

		// A frame that fails after its SPREAD leaves the spread exactly as accepted.
		const failing = encodeLynxDeltaMessage([
			spread([
				{ name: 'class', kind: 'set', value: 'b' },
				{ name: 'catchtap', kind: 'remove' },
			]),
		]);
		expect(() => applyLynxCompiledProgramFrame(store, page, resolve, [...failing, 99, 0])).toThrow(
			/opcode 99/,
		);
		expect(painted()).toMatchObject({ classes: 'a' });
		expect(view().events.has('catchEvent:tap')).toBe(true);

		applyLynxCompiledProgramFrame(
			store,
			page,
			resolve,
			encodeLynxDeltaMessage([{ op: 'vis', instance: 2, state: 'hidden' }]),
		);
		expect(view().events.has('catchEvent:tap')).toBe(false);
		applyLynxCompiledProgramFrame(
			store,
			page,
			resolve,
			encodeLynxDeltaMessage([{ op: 'vis', instance: 2, state: 'visible' }]),
		);
		expect(decodeLynxNativeEventToken(view().events.get('catchEvent:tap')).listener).toBe(5);

		applyLynxCompiledProgramFrame(
			store,
			page,
			resolve,
			encodeLynxDeltaMessage([
				spread([
					{ name: 'data-k', kind: 'remove' },
					{ name: 'catchtap', kind: 'remove' },
				]),
			]),
		);
		expect(view().attributes['@dataset']).toEqual({});
		expect(view().events.has('catchEvent:tap')).toBe(false);
		expect(painted()).toMatchObject({ classes: 'a', id: 'authored' });
	});
});

export type { FakeNode };
