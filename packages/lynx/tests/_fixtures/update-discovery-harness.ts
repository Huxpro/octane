/**
 * Drive an authored `*.block.lynx.tsrx` component through the production Block
 * background core, one interaction at a time, and record after every step what
 * a consumer of the core could observe and what the step cost.
 *
 * Observable: every commit the main thread received, what those commits painted
 * (`paint`), and the fixture's effect/ref journal. Cost: component-body runs,
 * counted by the fixtures themselves, and `@for` bodies evaluated, counted by
 * the Block core's profile. The caller has to set `__OCTANE_LYNX_PROFILE__`
 * before the core is imported for the `@for` count to move.
 *
 * Everything recorded is something an application or the main thread can see,
 * or the number of times authored code ran, so a different update-discovery
 * implementation is measured by the same harness. The one exception is
 * `withoutDirtyReplay`, which has to reach the compiler's replay metadata.
 */
import { createLynxBlockBackgroundCore } from '../../src/core/block-background.js';
import { createLynxBlockCore } from '../../src/core/block-core.js';
import { createLynxClientContainer } from '../../src/core/client-driver.js';
import { isLynxCompilerProgramValue } from '../../src/core/compiler-program.js';
import {
	createLynxHostContainer,
	prepareLynxHostBatch,
	resolveLynxHostNativeEvent,
} from '../../src/core/host-driver.js';
import { lynxWireProfile } from '../../src/core/profiling.js';
import {
	LYNX_TRANSPORT_PROTOCOL_VERSION,
	LYNX_TRANSPORT_RENDERER,
	type LynxTransportCommitMessage,
} from '../../src/core/protocol.js';
import { createLynxBackgroundTransport } from '../../src/core/transport.js';
import type { LynxComponent } from '../../src/intrinsics.js';
import { createFakePAPI } from './fake-element-papi.js';
import { FakeContextProxy, flushMicrotasks, installMainSide } from './fake-lynx-wire.js';
import { paint, type Painted } from './painted-commits.js';
import { BODY_RUNS, JOURNAL } from './update-discovery.block.lynx.tsrx';

const VALUE = Symbol.for('octane.universal.value');
const CHILDREN = Symbol.for('octane.universal.children');
const CONTEXT = Symbol.for('octane.universal.context');
const ACTIVITY = Symbol.for('octane.universal.activity');

/**
 * A page output with every compiler program value in it stripped of its dirty
 * computations, looking through the transparent wrappers the Block core looks
 * through to find the page's program: providers, activities, children, and a
 * plan whose root is one slot. Lazy parts stay lazy.
 */
function withoutComputations(output: unknown): unknown {
	if (output === null || typeof output !== 'object') return output;
	if (isLynxCompilerProgramValue(output)) return { ...output, computations: [] };
	const value = output as Record<string, unknown> & { $$kind?: unknown };
	const lazily = (key: string) => {
		const inner = value[key];
		return typeof inner === 'function'
			? { ...value, [key]: () => withoutComputations((inner as () => unknown)()) }
			: { ...value, [key]: withoutComputations(inner) };
	};
	if (value.$$kind === CONTEXT) return lazily('children');
	if (value.$$kind === ACTIVITY) return lazily('body');
	if (value.$$kind === CHILDREN) return lazily('render');
	if (value.$$kind === VALUE) {
		const wrapper = value as unknown as {
			plan: { root: { kind: string; slot?: number } };
			values: unknown[];
		};
		if (wrapper.plan.root.kind !== 'slot') return output;
		const values = [...wrapper.values];
		values[wrapper.plan.root.slot!] = withoutComputations(values[wrapper.plan.root.slot!]);
		return { ...value, values };
	}
	return output;
}

/**
 * The same component with the compiler's dirty computations withheld.
 *
 * A compiled render returns its program value together with the replay
 * computations the compiler proved for it. The Block core replays a state
 * update through them when it can and renders the component again when there
 * are none, so a component whose render returns none takes the full-render path
 * for every update while everything else (the program, its slots, its hook
 * scope, the core) stays identical. That makes it the reference a replay has
 * to be indistinguishable from.
 *
 * The component's own properties are carried over because the core reads the
 * compiler's metadata (hook-scope ownership among it) off the function. *
 * This is the suite's only tie to how replay is represented today. When update
 * discovery moves, replace this function with whatever switches the new one
 * off; the equivalence suite checks, from body counts alone, that the
 * reference really rendered the root on every step, so a stale adapter fails
 * loudly instead of comparing replay with itself.
 */
export function withoutDirtyReplay<Props>(component: LynxComponent<Props>): LynxComponent<Props> {
	const render = component as unknown as (...args: unknown[]) => unknown;
	const full = function (this: unknown, ...args: unknown[]): unknown {
		return withoutComputations(render.apply(this, args));
	};
	for (const key of Reflect.ownKeys(render)) {
		if (key === 'length' || key === 'name' || key === 'prototype') continue;
		Object.defineProperty(full, key, Object.getOwnPropertyDescriptor(render, key)!);
	}
	return full as unknown as LynxComponent<Props>;
}

/** A tap on the event site of the painted node at `path` below the page root. */
export interface Tap {
	readonly path: readonly number[];
}

/**
 * One interaction.
 *
 * `taps` are delivered in order. Without `overlap`, every frame is acknowledged
 * before the next tap. With it, each later tap lands while the previous tap's
 * frame is still unacknowledged, so the core prepares that update off the ACK
 * queue (the draft path) instead of computing it when its turn comes.
 *
 * `pipeline` (with `overlap`) acknowledges the older frame after each later
 * tap, so every tap from the third on lands while the frame of the tap before
 * it, itself sent from an adopted draft, awaits its ACK.
 */
export interface DiscoveryStep {
	readonly label: string;
	readonly taps: readonly (readonly number[])[];
	readonly overlap?: boolean;
	readonly pipeline?: boolean;
	/**
	 * The taps write only state owned below the root (a row's, a child's), so a
	 * full render of the step need not rerun the root.
	 */
	readonly local?: boolean;
}

export interface StepCost {
	/** Root component-body runs. */
	readonly app: number;
	/** Row component-body runs. */
	readonly row: number;
	/** Child (non-row) component-body runs. */
	readonly child: number;
	/** Keyed-range `@for` bodies evaluated. */
	readonly forBody: number;
	/** Commits the main thread received. */
	readonly commits: number;
	/** `JSON.stringify(batch).length`, summed over those commits. */
	readonly bytes: number;
}

export interface StepRecord {
	readonly label: string;
	readonly cost: StepCost;
	/** Every batch received so far, verbatim. */
	readonly batches: readonly string[];
	readonly painted: Painted;
	/** The fixture journal so far. */
	readonly journal: readonly string[];
}

function counters() {
	const profile = lynxWireProfile();
	return {
		app: BODY_RUNS.app,
		row: BODY_RUNS.row,
		child: BODY_RUNS.child,
		forBody: profile.blockRangeBodies,
	};
}

function tapListener(commits: readonly LynxTransportCommitMessage[], path: readonly number[]) {
	const papi = createFakePAPI();
	const host = createLynxHostContainer(papi, { root: 1 });
	for (const commit of commits) prepareLynxHostBatch(host, commit.batch).apply();
	let node = papi.pages[0]!.children[0]!;
	for (const index of path) {
		const next = node.children[index];
		if (next === undefined) throw new Error(`nothing painted at ${path.join('.')}`);
		node = next;
	}
	const site = [...node.events.values()][0];
	const resolved = site === undefined ? null : resolveLynxHostNativeEvent(host, site);
	if (resolved === null) throw new Error(`no event site at ${path.join('.')}`);
	return resolved;
}

/**
 * Mount `component` with `props`, run `steps`, and return one record for the
 * mount followed by one per step. Each record's cost is that step's delta.
 */
export async function runDiscovery<Props>(
	component: LynxComponent<Props>,
	props: Props,
	steps: readonly DiscoveryStep[],
): Promise<StepRecord[]> {
	BODY_RUNS.app = BODY_RUNS.row = BODY_RUNS.child = 0;
	JOURNAL.length = 0;
	const context = new FakeContextProxy();
	const main = installMainSide(context);
	const container = createLynxClientContainer();
	const transport = createLynxBackgroundTransport(context, container);
	const background = createLynxBlockBackgroundCore({
		container,
		transport,
		scheduleMicrotask: (callback) => void Promise.resolve().then(callback),
		transportRoot: 1,
		core: createLynxBlockCore({ templateRuns: () => false }),
	});
	transport.bindRoot(background);
	let acknowledged = 0;
	const acknowledgePending = () => {
		while (acknowledged < main.commits.length) main.acknowledge(main.commits[acknowledged++]!);
	};
	const settle = async (work: Promise<unknown>) => {
		let settled = false;
		const tracked = work.finally(() => {
			settled = true;
		});
		for (let guard = 0; guard < 40 && !settled; guard++) {
			await flushMicrotasks();
			acknowledgePending();
		}
		await tracked;
		// Passive effects and anything they schedule.
		for (let guard = 0; guard < 4; guard++) {
			await flushMicrotasks();
			acknowledgePending();
		}
	};
	const deliver = (path: readonly number[]) => {
		const listener = tapListener(main.commits, path);
		background.dispatchTransportEvent({
			protocol: LYNX_TRANSPORT_PROTOCOL_VERSION,
			renderer: LYNX_TRANSPORT_RENDERER,
			root: 1,
			// An event names the batch main last accepted. With a frame in flight
			// that is not the newest one sent.
			version: main.commits[acknowledged - 1]!.version,
			type: 'event',
			priority: listener.priority,
			deliveries: [{ listener: listener.listener, payload: null }],
		} as never);
	};

	const records: StepRecord[] = [];
	let before = counters();
	let commitsBefore = 0;
	const record = (label: string) => {
		const now = counters();
		const fresh = main.commits.slice(commitsBefore);
		commitsBefore = main.commits.length;
		records.push({
			label,
			cost: {
				app: now.app - before.app,
				row: now.row - before.row,
				child: now.child - before.child,
				forBody: now.forBody - before.forBody,
				commits: fresh.length,
				bytes: fresh.reduce((sum, commit) => sum + JSON.stringify(commit.batch).length, 0),
			},
			batches: main.commits.map((commit) => JSON.stringify(commit.batch)),
			painted: paint(main.commits),
			journal: [...JOURNAL],
		});
		before = now;
	};

	await settle(background.renderAsync(component as never, props as never));
	record('mount');
	for (const step of steps) {
		for (let index = 0; index < step.taps.length; index++) {
			if (step.overlap && index > 0 && acknowledged === main.commits.length) {
				throw new Error(`${step.label}: no frame was awaiting its ACK when tap ${index} landed.`);
			}
			deliver(step.taps[index]!);
			if (step.overlap && index < step.taps.length - 1) {
				if (step.pipeline && index > 0) acknowledgePending();
				// Let the render run and its frame leave, but hold the ACK.
				for (let turn = 0; turn < 4; turn++) await flushMicrotasks();
			} else {
				await settle(background.flushTransport());
			}
		}
		await settle(background.flushTransport());
		record(step.label);
	}
	await settle(background.unmountAsync());
	return records;
}
