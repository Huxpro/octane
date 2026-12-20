/**
 * One authored program, one operation sequence, two background cores.
 *
 * The Universal core is the reference the Block core has to match before the
 * Universal path can be removed. Both columns run the production background
 * transport against the same fake main thread, and every artifact is read back
 * through the shared applier (`painted-commits.ts`), so the only difference
 * between the columns is which core built the frames.
 *
 * Unlike a render-only ladder, an operation here may be a native event: the
 * event site is resolved through the painted host on *each* column, the
 * delivery goes back over the real wire as the main thread would send it, and
 * both columns settle (every commit acknowledged) before they are compared. A
 * lifecycle log is kept per column, so effects, refs, and cleanups are compared
 * as an ordered journal next to the painted tree, handle journal, and event
 * journal.
 */
import { createUniversalRoot, type UniversalComponent } from 'octane/universal/native';

import { createLynxBlockBackgroundCore } from '../../src/core/block-background.js';
import { createLynxClientContainer, createLynxClientDriver } from '../../src/core/client-driver.js';
import {
	createLynxHostContainer,
	prepareLynxHostBatch,
	resolveLynxHostNativeEvent,
} from '../../src/core/host-driver.js';
import { residentRunProgram } from '../../src/core/program-registry.js';
import type { LynxTransportCommitMessage } from '../../src/core/protocol.js';
import { createLynxBackgroundTransport } from '../../src/core/transport.js';
import { createLynxMainThreadWorkletRegistry } from '../../src/core/worklets.js';
import { createFakePAPI, type FakeNode } from './fake-element-papi.js';
import {
	FakeContextProxy,
	flushMicrotasks,
	installMainSide,
	type MainSide,
} from './fake-lynx-wire.js';
import { paint, type Painted } from './painted-commits.js';

/**
 * A fresh replay host: element PAPI with native `list` support and a main-thread
 * worklet registry, so lists and `main-thread:*` props replay like any host.
 */
function replayHost() {
	const papi = createFakePAPI({ list: true });
	const host = createLynxHostContainer(papi, {
		root: 1,
		worklets: createLynxMainThreadWorkletRegistry(),
	});
	return { papi, host };
}

export type DualCoreSide = 'universal' | 'block';

/**
 * How the Block column's main thread is negotiated.
 *
 * `general` is a main thread that negotiates no capability, so the Block core
 * uses the per-host create vocabulary; `runs` is a main thread that negotiates
 * compact acknowledgement and template runs, so the production negotiation
 * (`block-background.ts`) lets the Block core emit compiler-addressed
 * `mount-program-run` against the resident program registry.
 */
export type DualCoreBlockWire = 'general' | 'runs';

export type NodeMatcher = (node: FakeNode) => boolean;

interface Column {
	readonly main: MainSide;
	/** Acknowledge (and complete) every commit main has received but not yet answered. */
	acknowledge(): void;
	render(props: unknown): Promise<unknown>;
	unmount(): Promise<unknown>;
}

function acknowledger(main: MainSide) {
	let acknowledged = 0;
	return () => {
		while (acknowledged < main.commits.length) main.acknowledge(main.commits[acknowledged++]!);
	};
}

function universalColumn(component: UniversalComponent<any>): Column {
	const context = new FakeContextProxy();
	const main = installMainSide(context);
	const container = createLynxClientContainer();
	const transport = createLynxBackgroundTransport(context, container);
	const root = createUniversalRoot(container, createLynxClientDriver(container), {
		transport,
		scheduleMicrotask: (callback) => callback(),
	});
	transport.bindRoot(root);
	return {
		main,
		acknowledge: acknowledger(main),
		render: (props) => root.renderAsync(component, props),
		unmount: () => root.unmountAsync(),
	};
}

function blockColumn(component: UniversalComponent<any>, wire: DualCoreBlockWire): Column {
	const context = new FakeContextProxy();
	const runs = wire === 'runs';
	const main = installMainSide(context, runs, runs ? residentRunProgram : undefined);
	const container = createLynxClientContainer();
	const transport = createLynxBackgroundTransport(context, container);
	const background = createLynxBlockBackgroundCore({
		container,
		transport,
		scheduleMicrotask: (callback) => void Promise.resolve().then(callback),
		transportRoot: 1,
	});
	transport.bindRoot(background);
	return {
		main,
		acknowledge: acknowledger(main),
		render: (props) => background.renderAsync(component as never, props as never),
		unmount: () => background.unmountAsync(),
	};
}

/** Consecutive commit-free microtask rounds, on both columns, that count as settled. */
const QUIET_ROUNDS = 32;
/** A core still producing commits after this many rounds never settles. */
const MAX_ROUNDS = 1000;

/** Every painted node in document order. */
function walk(node: FakeNode, into: FakeNode[] = []): FakeNode[] {
	into.push(node);
	for (const child of node.children) walk(child, into);
	return into;
}

/** A node whose class list contains `name`. */
export function byClass(name: string): NodeMatcher {
	return (node) => node.classes.split(/\s+/).includes(name);
}

/** An operation that threw on one or both columns, each failure named by its column. */
export class DualCoreError extends Error {
	constructor(readonly failures: readonly (readonly [DualCoreSide, unknown])[]) {
		super(
			failures
				.map(
					([side, error]) => `${side}: ${error instanceof Error ? error.message : String(error)}`,
				)
				.join(' / '),
			{ cause: failures[0]![1] },
		);
	}
}

export interface DualCoreArtifacts extends Painted {
	/** One entry per commit that changed a handle; see `handlesByPosition`. */
	readonly handlesByPosition: readonly string[];
	readonly log: readonly string[];
}

export interface DualCore<Props> {
	readonly logs: Record<DualCoreSide, string[]>;
	readonly mains: Record<DualCoreSide, MainSide>;
	/** Render the same props on both cores; `log` appends to that core's journal. */
	render(props: (log: (entry: string) => void, side: DualCoreSide) => Props): Promise<void>;
	/** Deliver a native event to the `index`th painted node that matches, on both cores. */
	tap(
		match: NodeMatcher,
		index?: number,
		priority?: 'discrete' | 'continuous' | 'default',
	): Promise<void>;
	/** Run the same out-of-band work (store write, thenable settle) and settle both cores. */
	act(work?: () => unknown): Promise<void>;
	unmount(): Promise<void>;
	painted(side: DualCoreSide): Painted;
	/** Both columns' artifacts, ready for `toEqual`. */
	snapshot(): Record<DualCoreSide, DualCoreArtifacts>;
}

export function dualCore<Props>(
	block: UniversalComponent<any>,
	universal: UniversalComponent<any>,
	wire: DualCoreBlockWire = 'general',
): DualCore<Props> {
	const columns: Record<DualCoreSide, Column> = {
		universal: universalColumn(universal),
		block: blockColumn(block, wire),
	};
	const logs: Record<DualCoreSide, string[]> = { universal: [], block: [] };
	// One stable logger per column, so passing it as a prop never defeats a
	// memo comparison or an effect dependency by itself.
	const loggers: Record<DualCoreSide, (entry: string) => void> = {
		universal: (entry) => void logs.universal.push(entry),
		block: (entry) => void logs.block.push(entry),
	};
	const sides: readonly DualCoreSide[] = ['universal', 'block'];
	// Name the column an operation failed on, so a refusal or a crash in one
	// core is never mistaken for the other's.
	/**
	 * Start one operation on every column, then settle both together.
	 *
	 * Both columns share one microtask queue, so they are acknowledged before
	 * the operation starts and settled jointly afterwards: a commit one core
	 * produces while the other is being driven is answered like any other,
	 * rather than left awaiting an ACK. Settled means every started operation
	 * finished and neither column received a commit for `QUIET_ROUNDS`
	 * consecutive rounds — the cores take different numbers of microtask hops
	 * to reach the same accepted state (a deferred or retry pass may follow an
	 * ACK). Every column runs even when another throws, so a crash in one core
	 * still records what the other did.
	 */
	const operate = async (start: (side: DualCoreSide) => Promise<unknown> | void) => {
		const failures: [DualCoreSide, unknown][] = [];
		const pending = new Set<DualCoreSide>();
		for (const side of sides) {
			columns[side].acknowledge();
			try {
				const work = start(side);
				if (work !== undefined) {
					pending.add(side);
					work.then(
						() => pending.delete(side),
						(error) => {
							pending.delete(side);
							failures.push([side, error]);
						},
					);
				}
			} catch (error) {
				failures.push([side, error]);
			}
		}
		let quiet = 0;
		for (let round = 0; round < MAX_ROUNDS && (quiet < QUIET_ROUNDS || pending.size > 0); round++) {
			const before = columns.universal.main.commits.length + columns.block.main.commits.length;
			await flushMicrotasks();
			for (const side of sides) columns[side].acknowledge();
			const after = columns.universal.main.commits.length + columns.block.main.commits.length;
			quiet = after === before ? quiet + 1 : 0;
		}
		for (const side of pending) failures.push([side, new Error('the operation did not settle')]);
		if (quiet < QUIET_ROUNDS) failures.push(['universal', new Error('the columns did not settle')]);
		if (failures.length > 0) {
			failures.sort(([left], [right]) => sides.indexOf(left) - sides.indexOf(right));
			throw new DualCoreError(failures);
		}
	};
	const painted = (side: DualCoreSide) =>
		paint(columns[side].main.commits, {
			list: true,
			worklets: createLynxMainThreadWorkletRegistry(),
		});
	return {
		logs,
		mains: { universal: columns.universal.main, block: columns.block.main },
		render: (props) => operate((side) => columns[side].render(props(loggers[side], side))),
		tap: (match, index = 0, priority = 'discrete') =>
			operate((side) => {
				const { main } = columns[side];
				main.sendEvent(priority, [resolveListener(main.commits, match, index, side)]);
			}),
		async act(work) {
			work?.();
			await operate(() => undefined);
		},
		unmount: () => operate((side) => columns[side].unmount()),
		painted,
		snapshot() {
			const artifacts = (side: DualCoreSide): DualCoreArtifacts => ({
				...painted(side),
				handlesByPosition: handlesByPosition(columns[side].main.commits),
				log: [...logs[side]],
			});
			return { universal: artifacts('universal'), block: artifacts('block') };
		},
	};
}

/** `page > 0 > 2 > 1`-style position of a painted node, with each step's host type. */
function position(node: FakeNode): string {
	const steps: string[] = [];
	for (let current: FakeNode | null = node; current !== null; current = current.parent) {
		const parent = current.parent;
		steps.push(
			parent === null ? current.type : `${current.type}[${parent.children.indexOf(current)}]`,
		);
	}
	return steps.reverse().join('>');
}

/**
 * The public-handle journal, keyed by where each handle's node sits rather than
 * by the order its creation was serialized in.
 *
 * Main publishes a commit's handle changes together, before acknowledging that
 * commit, so the background can only observe the *set* of changes per commit.
 * The two cores do serialize creation differently — Universal walks the tree
 * depth-first, Block creates a program's static skeleton before its ranges —
 * and comparing that order would compare an allocation choice neither core
 * promises. What stays strict: which commit a change lands in, the change
 * (create / recreate / destroy), the host type, its generation, and the painted
 * position of the node it names (taken before the commit for a destroy, after
 * it for a create). Commits that change no handle are skipped: Universal sends
 * an empty frame for a render that moved nothing and Block sends none, and that
 * frame changes nothing the host or the background can observe.
 */
export function handlesByPosition(commits: readonly LynxTransportCommitMessage[]): string[] {
	const { papi, host } = replayHost();
	const placed = (): Map<number, string> => {
		const byId = new Map<number, string>();
		const page = papi.pages[0];
		if (page === undefined) return byId;
		for (const node of walk(page)) {
			const match = /^r\d+-h(\d+)-g\d+$/.exec(node.selector);
			if (match !== null) byId.set(Number(match[1]), position(node));
		}
		return byId;
	};
	const out: string[] = [];
	for (const commit of commits) {
		const before = placed();
		const prepared = prepareLynxHostBatch(host, commit.batch);
		const deltas = prepared.handleDelta;
		prepared.apply();
		const after = placed();
		const destroyed = (id: number, generation: number) => {
			return `destroy:g${generation}:${before.get(id) ?? 'unplaced'}`;
		};
		const entries = deltas.flatMap((delta) => {
			if (delta.op === 'destroy') return [destroyed(delta.id, delta.generation)];
			// A run retirement is an encoding of the same per-host destroys.
			if (delta.op === 'destroy-run') {
				return Array.from({ length: delta.hostCount }, (_, offset) =>
					destroyed(delta.firstId + offset, delta.generation),
				);
			}
			const where = after.get(delta.handle.id) ?? 'unplaced';
			return [`${delta.op}:${delta.handle.type}:g${delta.handle.generation}:${where}`];
		});
		// A commit that changed no handle (an update-only or empty frame) is not a
		// boundary the background can observe in this journal.
		if (entries.length > 0) out.push(entries.sort().join('\n'));
	}
	return out;
}

function resolveListener(
	commits: readonly LynxTransportCommitMessage[],
	match: NodeMatcher,
	index: number,
	side: DualCoreSide,
): number {
	const { papi, host } = replayHost();
	for (const commit of commits) prepareLynxHostBatch(host, commit.batch).apply();
	const page = papi.pages[0];
	const target = page === undefined ? undefined : walk(page).filter(match)[index];
	if (target === undefined) throw new Error(`${side}: no painted node #${index} matches`);
	const token = [...target.events.values()][0];
	const resolved = resolveLynxHostNativeEvent(host, token);
	if (resolved === null) throw new Error(`${side}: painted node #${index} has no live event site`);
	return resolved.listener;
}
