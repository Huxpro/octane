// Universal ↔ Block parity for every behavior `docs/lynx-block-semantics.md`
// marks as supported by the Block core (roadmap #372 R4 / R6 / R7).
//
// Each scenario is one authored `.tsrx` program, compiled twice exactly as the
// two production backgrounds compile it (`*.block.lynx.tsrx` and
// `?lynx-universal-core`, see `vitest.config.js`), and driven through one
// sequence of renders, native events, and out-of-band work (store writes,
// thenable settlement). After every step the two columns must agree on the
// painted tree, the public-handle journal, the event journal, and the ordered
// lifecycle log the program itself records (effects, cleanups, refs).
//
// The Universal core is the reference: it is the path being removed, so what it
// does today is what Block has to be shown to do before it goes. A divergence
// found here is not fixed here. It is pinned in `KNOWN` with its exact report
// and the reason, so fixing the core — or a new divergence in another step —
// fails the case and forces the entry to be revisited.
import { describe, expect, it } from 'vitest';

import type { UniversalComponent } from 'octane/universal/native';

import * as BlockFixtures from './_fixtures/block-parity.block.lynx.tsrx';
import type {
	ActivityParityProps,
	ContextParityProps,
	ControlFlowParityProps,
	LifecycleParityProps,
	MemoParityProps,
	NativeListParityProps,
	ParityRow,
	ParityStore,
	StoreParityProps,
	SuspenseParityProps,
	TransitionParityProps,
	WorkletParityProps,
} from './_fixtures/block-parity.block.lynx.tsrx';
import * as UniversalFixtures from './_fixtures/block-parity.block.lynx.tsrx?lynx-universal-core';
import {
	byClass,
	dualCore,
	type DualCore,
	type DualCoreBlockWire,
	DualCoreError,
	type DualCoreSide,
} from './_fixtures/dual-core-harness.js';

type FixtureName = keyof typeof BlockFixtures & keyof typeof UniversalFixtures;
type Log = (entry: string) => void;

function pair<Props>(name: FixtureName, wire: DualCoreBlockWire): DualCore<Props> {
	return dualCore<Props>(
		BlockFixtures[name] as unknown as UniversalComponent<any>,
		UniversalFixtures[name] as unknown as UniversalComponent<any>,
		wire,
	);
}

type Artifact = 'tree' | 'handles' | 'events' | 'log';

interface Oracle {
	/** `step: artifact` for every artifact that differed after a step. */
	readonly report: string[];
	/** Both lifecycle logs for each step whose log differed, for the failure message. */
	readonly details: string[];
	check(step: string): void;
}

/**
 * The parity oracle. `check(step)` compares every artifact after one step and
 * records each that differs, without stopping the ladder, so an early
 * divergence cannot hide a later one.
 */
function parity<Props>(dual: DualCore<Props>): Oracle {
	const report: string[] = [];
	const details: string[] = [];
	// Logs and handle journals are compared per step (what this step added), so
	// one early divergence is reported once instead of on every later step. The
	// painted tree is state and is compared whole; the event journal is ranked
	// over its whole history and is compared whole too.
	const seen = {
		universal: { log: 0, handles: 0 },
		block: { log: 0, handles: 0 },
	};
	return {
		report,
		details,
		check(step) {
			const { universal, block } = dual.snapshot();
			const added = (side: DualCoreSide, artifacts: typeof universal) => {
				const log = artifacts.log.slice(seen[side].log);
				const handles = artifacts.handlesByPosition.slice(seen[side].handles);
				seen[side] = { log: artifacts.log.length, handles: artifacts.handlesByPosition.length };
				return { log, handles };
			};
			const left = added('universal', universal);
			const right = added('block', block);
			const differs: Record<Artifact, boolean> = {
				tree: block.tree !== universal.tree,
				handles: JSON.stringify(right.handles) !== JSON.stringify(left.handles),
				events: block.events !== universal.events,
				log: JSON.stringify(right.log) !== JSON.stringify(left.log),
			};
			for (const artifact of Object.keys(differs) as Artifact[]) {
				if (!differs[artifact]) continue;
				report.push(`${step}: ${artifact}`);
				if (artifact === 'log') {
					details.push(
						`${step}\n  universal ${JSON.stringify(left.log)}\n  block     ${JSON.stringify(right.log)}`,
					);
				}
				if (artifact === 'handles') {
					details.push(
						`${step} handles\n  universal ${JSON.stringify(left.handles)}\n  block     ${JSON.stringify(right.handles)}`,
					);
				}
			}
		},
	};
}

interface Deferred<Value> {
	readonly promise: Promise<Value>;
	resolve(value: Value): void;
	reject(error: Error): void;
}

function deferred<Value>(): Deferred<Value> {
	let resolve!: (value: Value) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<Value>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	// A rejection is observed by the program under test, not by this helper.
	promise.catch(() => undefined);
	return { promise, resolve, reject };
}

/** One thenable per column per name, settled together. */
function sharedThenables() {
	const entries = new Map<string, Record<DualCoreSide, Deferred<string>>>();
	const get = (name: string) => {
		let entry = entries.get(name);
		if (entry === undefined) {
			entry = { universal: deferred<string>(), block: deferred<string>() };
			entries.set(name, entry);
		}
		return entry;
	};
	return {
		for: (name: string, side: DualCoreSide) => get(name)[side].promise,
		resolve(name: string, value: string) {
			get(name).universal.resolve(value);
			get(name).block.resolve(value);
		},
		reject(name: string, message: string) {
			get(name).universal.reject(new Error(message));
			get(name).block.reject(new Error(message));
		},
	};
}

/**
 * Run a ladder whose operation may throw on one column, and record the throw
 * (with the column it came from) as the scenario's last report entry instead of
 * failing before the report is compared.
 */
async function guarded(oracle: Oracle, ladder: () => Promise<void>): Promise<void> {
	try {
		await ladder();
	} catch (error) {
		if (!(error instanceof DualCoreError)) throw error;
		// Each column's diagnostic, without the generic remediation advice.
		for (const [side, failure] of error.failures) {
			const message = (failure as Error).message
				.split('\n')[0]!
				.replace(/ Attach a block program.*$/, '');
			oracle.report.push(`threw on ${side}: ${message}`);
		}
	}
}

const rows = (...ids: number[]): ParityRow[] => ids.map((id) => ({ id, label: 'row' + id }));

interface Scenario {
	readonly oracle: Oracle;
	readonly dual: DualCore<any>;
}

// ── Scenarios ────────────────────────────────────────────────────────────

async function contextScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<ContextParityProps>('ContextParity', wire);
	const oracle = parity(dual);
	const [one, two] = rows(1, 2);
	const props =
		(list: readonly ParityRow[], theme: string, accent: string, nested: boolean) =>
		(log: Log): ContextParityProps => ({ rows: list, theme, accent, nested, log });

	await dual.render(props([one!, two!], 'dark', 'red', false));
	oracle.check('mount');
	await dual.tap(byClass('ctx-tap'), 0);
	oracle.check('local tap in a memo row');
	await dual.render(props([one!, two!], 'light', 'red', false));
	oracle.check('provider value change under unchanged memo props');
	await dual.render(props([two!, one!], 'light', 'red', true));
	oracle.check('keyed move plus nested override mount');
	await dual.render(props([two!, one!], 'light', 'blue', true));
	oracle.check('outer accent change through the nested override');
	await dual.tap(byClass('ctx-tap'), 1);
	oracle.check('tap after the move keeps per-row state');
	await dual.render(props([one!], 'dark', 'blue', false));
	oracle.check('removal and nested override unmount');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

async function contextUnderHostScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<ContextParityProps>('ContextUnderHostParity', wire);
	const oracle = parity(dual);
	const props =
		(theme: string) =>
		(log: Log): ContextParityProps => ({
			rows: rows(1),
			theme,
			accent: 'none',
			nested: false,
			log,
		});
	await guarded(oracle, async () => {
		await dual.render(props('dark'));
		oracle.check('mount');
		await dual.render(props('light'));
		oracle.check('provider value change');
	});
	return { oracle, dual };
}

async function lifecycleScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const refs: Record<DualCoreSide, { current: unknown }> = {
		universal: { current: null },
		block: { current: null },
	};
	const dual = pair<LifecycleParityProps>('LifecycleParity', wire);
	const oracle = parity(dual);
	const props =
		(names: readonly string[], label: string) =>
		(log: Log, side: DualCoreSide): LifecycleParityProps => ({
			names,
			label,
			log,
			refs: refs[side],
		});
	const refAttached = (step: string) => {
		if ((refs.block.current === null) !== (refs.universal.current === null)) {
			oracle.report.push(`${step}: ref object`);
		}
	};

	await dual.render(props(['a', 'b'], 'one'));
	oracle.check('mount');
	refAttached('mount');
	await dual.render(props(['a', 'b'], 'two'));
	oracle.check('dependency update');
	await dual.render(props(['b', 'c'], 'two'));
	oracle.check('keyed removal and insertion');
	await dual.render(props(['c', 'b'], 'three'));
	oracle.check('move plus update');
	await dual.unmount();
	oracle.check('unmount');
	refAttached('unmount');
	return { oracle, dual };
}

async function memoScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<MemoParityProps>('MemoParity', wire);
	const oracle = parity(dual);
	const [one, two, three] = rows(1, 2, 3);
	const props =
		(list: readonly ParityRow[], stamp: number) =>
		(log: Log): MemoParityProps => ({ rows: list, stamp, log });

	await dual.render(props([one!, two!], 0));
	oracle.check('mount');
	await dual.render(props([one!, two!], 0));
	oracle.check('identical props bail out');
	await dual.render(props([one!, two!], 1));
	oracle.check('stamp change: default re-renders, custom bails out');
	await dual.tap(byClass('memo-tap'), 3);
	oracle.check('local state inside a bailed-out custom memo row');
	await dual.render(props([two!, { ...one!, label: 'one!' }, three!], 1));
	oracle.check('move, replaced row identity, insertion');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

function store(): ParityStore & { set(value: number): void; readonly listeners: Set<() => void> } {
	let value = 0;
	const listeners = new Set<() => void>();
	return {
		listeners,
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		get: () => value,
		set(next) {
			value = next;
			for (const listener of [...listeners]) listener();
		},
	};
}

async function storeScenario(
	wire: DualCoreBlockWire,
): Promise<Scenario & { listeners: () => string }> {
	const stores = { universal: store(), block: store() };
	const dual = pair<StoreParityProps>('StoreParity', wire);
	const oracle = parity(dual);
	const props =
		(names: readonly string[]) =>
		(log: Log, side: DualCoreSide): StoreParityProps => ({ store: stores[side], names, log });
	const write = (value: number) => () => {
		stores.universal.set(value);
		stores.block.set(value);
	};
	const subscriptions = (step: string) => {
		if (stores.block.listeners.size !== stores.universal.listeners.size) {
			oracle.report.push(`${step}: subscriptions`);
		}
	};

	await dual.render(props(['x', 'y']));
	oracle.check('mount');
	subscriptions('mount');
	await dual.act(write(1));
	oracle.check('external write');
	await dual.act(write(1));
	oracle.check('same-value write');
	await dual.render(props(['y']));
	oracle.check('reader removal');
	subscriptions('reader removal');
	await dual.act(write(2));
	oracle.check('write after removal');
	await dual.unmount();
	oracle.check('unmount');
	subscriptions('unmount');
	return {
		oracle,
		dual,
		listeners: () => `${stores.universal.listeners.size}/${stores.block.listeners.size}`,
	};
}

async function controlFlowScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<ControlFlowParityProps>('ControlFlowParity', wire);
	const oracle = parity(dual);
	const props =
		(
			show: boolean,
			mode: ControlFlowParityProps['mode'],
			groups: ControlFlowParityProps['groups'],
		) =>
		(log: Log): ControlFlowParityProps => ({ show, mode, groups, log });

	await dual.render(props(true, 'a', []));
	oracle.check('mount with empty outer range');
	await dual.tap(byClass('flow-tap'), 0);
	await dual.tap(byClass('flow-tap'), 1);
	await dual.tap(byClass('flow-tap'), 2);
	oracle.check('state in each region');
	await dual.render(
		props(true, 'a', [
			{ id: 1, tags: [] },
			{ id: 2, tags: ['x', 'y'] },
		]),
	);
	oracle.check('outer fill; inner empty and filled');
	await dual.tap(byClass('flow-tap'), 3);
	oracle.check('state in a nested row');
	await dual.render(
		props(false, 'b', [
			{ id: 2, tags: ['y', 'z'] },
			{ id: 1, tags: ['w'] },
		]),
	);
	oracle.check('branch flips, outer move, inner churn');
	await dual.render(props(true, 'c', [{ id: 1, tags: [] }]));
	oracle.check('branch back, default case, inner back to empty');
	await dual.render(props(true, 'a', []));
	oracle.check('outer back to empty');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

async function suspenseScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const thenables = sharedThenables();
	const dual = pair<SuspenseParityProps>('SuspenseParity', wire);
	const oracle = parity(dual);
	const props =
		(name: string) =>
		(log: Log, side: DualCoreSide): SuspenseParityProps => ({
			promise: thenables.for(name, side),
			log,
		});

	await dual.render(props('first'));
	oracle.check('mount suspended');
	await dual.act(() => thenables.resolve('first', 'one'));
	oracle.check('reveal');
	await dual.tap(byClass('sus-tap'));
	oracle.check('state in the revealed body');
	await dual.render(props('second'));
	oracle.check('committed body suspends again');
	await dual.act(() => thenables.resolve('second', 'two'));
	oracle.check('reveal the retained body');
	await dual.render(props('broken'));
	await dual.act(() => thenables.reject('broken', 'boom'));
	oracle.check('rejection reaches @catch');
	thenables.resolve('fixed', 'three');
	await dual.render(props('fixed'));
	await dual.tap(byClass('sus-reset'));
	oracle.check('reset retries the body');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

async function activityScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<ActivityParityProps>('ActivityParity', wire);
	const oracle = parity(dual);
	const props =
		(mode: ActivityParityProps['mode'], label: string) =>
		(log: Log): ActivityParityProps => ({
			mode,
			label,
			log,
		});

	await dual.render(props('visible', 'one'));
	oracle.check('mount visible');
	await dual.tap(byClass('act-tap'));
	oracle.check('state while visible');
	await dual.render(props('hidden', 'one'));
	oracle.check('hide');
	await dual.render(props('hidden', 'two'));
	oracle.check('update while hidden');
	await dual.render(props('visible', 'two'));
	oracle.check('reveal keeps state');
	await dual.tap(byClass('act-tap'));
	oracle.check('state after reveal');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

async function transitionScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const thenables = sharedThenables();
	thenables.resolve('a', 'result-a');
	const dual = pair<TransitionParityProps>('TransitionParity', wire);
	const oracle = parity(dual);
	const props =
		() =>
		(log: Log, side: DualCoreSide): TransitionParityProps => ({
			resource: (query) => thenables.for(query, side),
			log,
		});

	await dual.render(props());
	oracle.check('mount');
	await dual.tap(byClass('tr-urgent'));
	oracle.check('urgent update');
	await dual.tap(byClass('tr-begin'));
	oracle.check('useTransition update');
	await dual.tap(byClass('tr-start'));
	oracle.check('standalone startTransition');
	await dual.tap(byClass('tr-query'));
	oracle.check('suspending transition keeps the committed result');
	await dual.tap(byClass('tr-urgent'));
	oracle.check('urgent update interrupts the pending transition');
	await dual.act(() => thenables.resolve('ab', 'result-ab'));
	oracle.check('transition reveals atomically');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

async function deferredTransitionScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<Record<string, never>>('DeferredTransitionParity', wire);
	const oracle = parity(dual);
	await guarded(oracle, async () => {
		await dual.render(() => ({}));
		oracle.check('mount');
		await dual.tap(byClass('dt-begin'));
		oracle.check('transition');
		// The ladder has to reach a settled, non-pending state on both columns.
		for (const side of ['universal', 'block'] as const) {
			if (!dual.painted(side).tree.includes('idle'))
				oracle.report.push(`transition: ${side} not idle`);
		}
		await dual.unmount();
		oracle.check('unmount');
	});
	return { oracle, dual };
}

async function deferredConcatScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<Record<string, never>>('DeferredConcatParity', wire);
	const oracle = parity(dual);
	await guarded(oracle, async () => {
		await dual.render(() => ({}));
		oracle.check('mount');
		await dual.tap(byClass('dc-tap'));
		oracle.check('update');
	});
	return { oracle, dual };
}

async function nativeListScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<NativeListParityProps>('NativeListParity', wire);
	const oracle = parity(dual);
	const props =
		(list: readonly ParityRow[]) =>
		(log: Log): NativeListParityProps => ({ rows: list, log });
	await guarded(oracle, async () => {
		await dual.render(props(rows(1, 2, 3)));
		oracle.check('mount');
		await dual.render(props(rows(3, 1)));
		oracle.check('move and removal');
		await dual.unmount();
		oracle.check('unmount');
	});
	return { oracle, dual };
}

async function workletScenario(wire: DualCoreBlockWire): Promise<Scenario> {
	const dual = pair<WorkletParityProps>('WorkletParity', wire);
	const oracle = parity(dual);
	await dual.render(() => ({ label: 'one' }));
	oracle.check('mount');
	await dual.render(() => ({ label: 'two' }));
	oracle.check('captured value changes');
	await dual.unmount();
	oracle.check('unmount');
	return { oracle, dual };
}

// ── Known divergences ────────────────────────────────────────────────────
//
// Each entry is the exact report a scenario produces today. They are not fixed
// in this suite; the PR that adds it carries the full table. Classes:
//   BLOCK BUG       Block departs from the Universal reference and from what
//                   docs/lynx-block-semantics.md claims.
//   UNIVERSAL BUG   the reference itself is wrong; Block does what is claimed.
//   SHARED DEFECT   both cores do the same wrong thing; parity holds.

// BLOCK BUG (effect phases). Universal runs each commit phase root-wide:
// insertion cleanups then creates, layout cleanups, ref detach, ref attach,
// layout creates, then passive cleanups before passive creates, and it unmounts
// a replaced arm / emptied range before mounting its successor. Block runs each
// component's cleanup immediately followed by its create, attaches refs before
// insertion effects, and mounts a successor before unmounting its predecessor.
// On unmount Block runs layout cleanup before passive cleanup (React's order),
// where Universal runs passive cleanup first.
const EFFECT_PHASES = {
	context: [
		'provider value change under unchanged memo props: log',
		'outer accent change through the nested override: log',
		'removal and nested override unmount: log',
	],
	lifecycle: [
		'mount: log',
		'dependency update: log',
		'keyed removal and insertion: log',
		'move plus update: log',
		'unmount: log',
	],
	activity: ['state while visible: log', 'hide: log', 'state after reveal: log', 'unmount: log'],
	suspense: ['unmount: log'],
} as const;

const KNOWN: Partial<Record<string, readonly string[]>> = {
	context: EFFECT_PHASES.context,
	lifecycle: EFFECT_PHASES.lifecycle,
	activity: EFFECT_PHASES.activity,
	suspense: EFFECT_PHASES.suspense,
	// BLOCK BUG (effect phases, as above) for the logs, plus UNIVERSAL BUG for
	// the two handle entries: when the outer `@for … @empty` switches between
	// empty and filled, Universal destroys and recreates the static `flow-tail`
	// sibling that follows the range; Block retains it, as the matrix promises.
	'control-flow': [
		'outer fill; inner empty and filled: handles',
		'outer fill; inner empty and filled: log',
		'branch flips, outer move, inner churn: log',
		'branch back, default case, inner back to empty: handles',
		'branch back, default case, inner back to empty: log',
		'outer back to empty: log',
	],
	// BLOCK BUG (Provider placement). A Provider that is a child of a host element
	// is refused at mount; the same Provider at a component root is admitted.
	'context-under-host': [
		'threw on block: Octane Lynx cannot lower component ContextUnderHostParity onto the Block core: a structural hole later held a non-structural value, and a block holds one region kind for its lifetime.',
	],
	// BLOCK BUG (suspending transition). While a transition is suspended, Block
	// paints the transition's own state outside the boundary (`query ab`) next
	// to the retained result; after an urgent update it also mounts the
	// `@pending` arm beside the retained body, and it commits the deferred value
	// before the transition reveals. Universal holds the whole transition.
	transition: [
		'suspending transition keeps the committed result: tree',
		'suspending transition keeps the committed result: log',
		'urgent update interrupts the pending transition: tree',
		'urgent update interrupts the pending transition: handles',
		'urgent update interrupts the pending transition: log',
		'transition reveals atomically: tree',
		'transition reveals atomically: handles',
		'transition reveals atomically: log',
	],
	// SHARED DEFECT. Both cores evaluate one render with the hook's internal
	// sentinel as the deferred value (and commit it: see `deferred-commit:symbol`
	// in the transition ladder), so string concatenation throws on both.
	'deferred-concat': [
		'threw on universal: Cannot convert a Symbol value to a string',
		'threw on block: Cannot convert a Symbol value to a string',
	],
	// BLOCK BUG (runs wire only). With template runs negotiated, Block emits a
	// program containing a native `list` host as a program run, which the
	// transport's own outbound check refuses before it reaches main.
	'native-list/runs': [
		'threw on block: Octane Lynx transport commit.batch.commands[0].program.nodes[0].type: must not be a native-list host.',
	],
};

function expectReport(name: string, wire: DualCoreBlockWire, { oracle }: Scenario): void {
	expect(oracle.report, JSON.stringify(oracle.report) + '\n' + oracle.details.join('\n')).toEqual(
		KNOWN[`${name}/${wire}`] ?? KNOWN[name] ?? [],
	);
}

const WIRES: readonly DualCoreBlockWire[] = ['general', 'runs'];

describe.each(WIRES)('Universal ↔ Block parity (%s Block wire)', (wire) => {
	it('context: provider value changes, nested overrides, and reads through memo across keyed moves', async () => {
		const scenario = await contextScenario(wire);
		expectReport('context', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('ctx-effect:0:light-inner:blue');
	});

	it('context: a Provider that is a child of a host element', async () => {
		const scenario = await contextUnderHostScenario(wire);
		expectReport('context-under-host', wire, scenario);
		// Universal renders the shape; only Block refuses it.
		expect(scenario.dual.painted('universal').tree).toContain('ctx-row dark');
	});

	it('effect and ref lifecycle order across mount, update, keyed churn, ref cleanup, and ref arrays', async () => {
		const scenario = await lifecycleScenario(wire);
		expectReport('lifecycle', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('ref-cleanup:a');
	});

	it('memo: default and custom comparators with unchanged, changed, and moved rows', async () => {
		const scenario = await memoScenario(wire);
		expectReport('memo', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('render:3:1');
	});

	it('useSyncExternalStore: external writes, same-value writes, and unsubscribe on removal', async () => {
		const scenario = await storeScenario(wire);
		expectReport('store', wire, scenario);
		expect(scenario.listeners()).toBe('0/0');
		expect(scenario.dual.logs.universal).toContain('store-commit:y:2');
	});

	it('@if / @switch / @for … @empty with nested ranges, state, and mount/unmount', async () => {
		const scenario = await controlFlowScenario(wire);
		expectReport('control-flow', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('unmount:case-b');
	});

	it('@try / @pending / @catch: suspend, reveal, retained body, rejection, and reset', async () => {
		const scenario = await suspenseScenario(wire);
		expectReport('suspense', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('body-passive:three');
	});

	it('Activity: retained state, hidden effects and refs, update while hidden, reveal', async () => {
		const scenario = await activityScenario(wire);
		expectReport('activity', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('act-passive:two:2');
	});

	it('transitions: urgent, useTransition, startTransition, deferred value, and an interrupted suspending transition', async () => {
		const scenario = await transitionScenario(wire);
		expectReport('transition', wire, scenario);
		expect(scenario.dual.logs.universal).toContain('result:result-ab');
		// SHARED DEFECT, both cores: the deferred value's first commit is the hook's internal sentinel.
		expect(scenario.dual.logs.block[0]).toBe('deferred-commit:symbol');
		expect(scenario.dual.logs.universal[0]).toBe('deferred-commit:symbol');
		expect(scenario.dual.logs.universal).toContain('deferred-commit:112');
	});

	it('transitions: useDeferredValue and useTransition in one component', async () => {
		const scenario = await deferredTransitionScenario(wire);
		expectReport('deferred-transition', wire, scenario);
	});

	it('transitions: a deferred value in string concatenation', async () => {
		const scenario = await deferredConcatScenario(wire);
		expectReport('deferred-concat', wire, scenario);
	});

	it('native list: keyed list-item cells', async () => {
		const scenario = await nativeListScenario(wire);
		expectReport('native-list', wire, scenario);
	});

	it('main-thread props: a main-thread bindtap capturing a changing value', async () => {
		const scenario = await workletScenario(wire);
		expectReport('worklet', wire, scenario);
		expect(scenario.dual.painted('universal').events).toContain('worklet');
	});
});
