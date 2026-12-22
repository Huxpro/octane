// Dirty replay is indistinguishable from rendering the component again.
//
// The compiler proves, per component, which state updates it may apply by
// recomputing a few slots instead of rerunning the component (`dirty replay`).
// Each such proof is an optimization claim about a render that did not happen,
// and every way it can be wrong has the same symptom: something the skipped
// render would have recomputed keeps the value it had at the last render. A
// provider value (#397), a linked-state source (#398) and a reducer closure
// (#404) each went stale this way, and each was found by reading the compiler.
//
// This suite checks the claim mechanically instead. Every application runs the
// same interaction ladder twice on the production Block core: once as compiled,
// and once with every replay computation the compiler emitted withheld, at the
// one helper every compiled component (root, row, or child) builds its output
// with, so every update takes the full component render. After every step the
// two runs must agree on everything a consumer can observe:
//
//   batches   every commit the main thread received, byte for byte;
//   painted   what those commits painted, with handles and event sites;
//   journal   effect and ref callbacks, in order.
//
// Every assertion is on what the main thread received, what it painted, and
// what authored effects and refs saw, so the suite keeps its meaning when
// update discovery is reimplemented. The only coupling to today's replay is the
// `lynxProgramValue` mock below, and the suite refuses to degenerate:
//
// - each ladder declares whether replay admits it (`replays`). A replaying
//   ladder must run strictly fewer component bodies than its reference and must
//   have had computations to withhold; a non-replaying one must run exactly as
//   many. A slice that admits a new shape therefore fails here until it flips
//   the declaration, and a mock that stops withholding fails every replaying
//   ladder instead of comparing replay with replay;
// - the reference must rerun the root on every root-state step.
//
// A non-replaying ladder compares the full render with itself. That is not
// wasted: it is a shape a later relaxation of the proof will admit, and the
// ladder is already written for the day it does.
import { describe, expect, it, vi } from 'vitest';

const WITHHOLD = vi.hoisted(() => {
	(globalThis as unknown as Record<string, unknown>).__OCTANE_LYNX_PROFILE__ = true;
	return { on: false, withheld: 0 };
});

// Compiled components hand their replay computations to the core through this
// one helper. Withholding them here reaches every component of the reference
// run, whatever its depth, without knowing how the output is wrapped.
vi.mock('../src/core/compiler-program.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/core/compiler-program.js')>();
	return {
		...original,
		lynxProgramValue: (...args: Parameters<typeof original.lynxProgramValue>) => {
			const [program, values, computations] = args;
			if (!WITHHOLD.on || computations === undefined || computations.length === 0) {
				return original.lynxProgramValue(...args);
			}
			WITHHOLD.withheld++;
			return original.lynxProgramValue(program, values, []);
		},
	};
});

import type { LynxComponent } from '../src/intrinsics.js';
import {
	runDiscovery,
	type DiscoveryStep,
	type StepRecord,
} from './_fixtures/update-discovery-harness.js';
import {
	DiscoveryChildHole,
	DiscoveryHooked,
	DiscoveryMemberRead,
	DiscoveryMemoStatefulRows,
	DiscoveryPure,
	DiscoveryRefMemo,
	DiscoveryStatefulRows,
	DiscoveryStatefulRowsFromProps,
	DiscoveryTable,
	DiscoveryTableCall,
	DiscoveryTableInline,
	DiscoveryTablePure,
	ReplayBranch,
	ReplayChildEffects,
	ReplayDerivedChain,
	ReplayLinkedSource,
	ReplayProviderValue,
	ReplayReducerCapture,
	ReplayReducerPlain,
	ReplayRefCallback,
	ReplayRowsReadState,
	type DiscoveryProps,
} from './_fixtures/update-discovery.block.lynx.tsrx';

const rows = (n: number) =>
	Array.from({ length: n }, (_, i) => ({ id: i + 1, label: 'row ' + (i + 1) }));
const tap = (label: string, ...path: number[]): DiscoveryStep => ({ label, taps: [path] });
/** A tap on state owned below the root, which a full render need not rerun the root for. */
const localTap = (label: string, ...path: number[]): DiscoveryStep => ({
	label,
	taps: [path],
	local: true,
});
/** Two taps, the second landing while the first one's frame awaits its ACK. */
const overlapped = (label: string, first: number[], second: number[]): DiscoveryStep => ({
	label,
	taps: [first, second],
	overlap: true,
});

interface Ladder {
	readonly name: string;
	readonly component: LynxComponent<never>;
	readonly props?: DiscoveryProps;
	/** Whether today's replay proof admits any update of this ladder. */
	readonly replays: boolean;
	/** One tap per step, every frame acknowledged before the next tap. */
	readonly steps: readonly DiscoveryStep[];
	/**
	 * Steps whose second tap lands while the first tap's frame is unacknowledged,
	 * run after `steps`. The Block core prepares such an update off the ACK queue
	 * and adopts the draft once the older frame settles, which is a second replay
	 * path with its own staleness question: what the draft read.
	 */
	readonly overlaps?: readonly DiscoveryStep[];
}

const PROPS: DiscoveryProps = { rows: rows(6), tag: 'tag' };
const LADDERS: readonly Ladder[] = [
	// Stale-capture shapes the replay proof once admitted.
	{
		name: 'state-read root provider value (#397)',
		component: ReplayProviderValue as never,
		replays: false,
		steps: [tap('word', 0), tap('word', 0)],
		overlaps: [overlapped('word twice', [0], [0])],
	},
	{
		name: 'linked state sourced from state (#398)',
		component: ReplayLinkedSource as never,
		replays: false,
		steps: [tap('word', 0), tap('linked edit', 1), tap('word', 0)],
		overlaps: [overlapped('word then edit', [0], [1])],
	},
	{
		name: 'reducer capturing state (#404)',
		component: ReplayReducerCapture as never,
		replays: false,
		steps: [tap('n', 0), tap('dispatch', 1), tap('n', 0), tap('dispatch', 1)],
		overlaps: [overlapped('n then dispatch', [0], [1])],
	},
	{
		name: 'reducer capturing nothing',
		component: ReplayReducerPlain as never,
		replays: true,
		steps: [tap('n', 0), tap('dispatch', 1), tap('n', 0)],
		overlaps: [overlapped('dispatch twice', [1], [1]), overlapped('n then dispatch', [0], [1])],
	},
	// Shapes written for replay.
	{
		name: 'derived chain and a two-state handler',
		component: ReplayDerivedChain as never,
		replays: true,
		steps: [tap('first', 0), tap('both', 1), tap('second', 2), tap('first', 0)],
		overlaps: [overlapped('first twice', [0], [0]), overlapped('second then first', [2], [0])],
	},
	{
		name: 'state branch',
		component: ReplayBranch as never,
		replays: true,
		steps: [tap('label', 1), tap('toggle', 0), tap('label', 1), tap('toggle', 0)],
		overlaps: [overlapped('label twice', [1], [1]), overlapped('toggle then label', [0], [1])],
	},
	{
		name: 'child effects fed by root state',
		component: ReplayChildEffects as never,
		replays: true,
		steps: [tap('word', 0), tap('other', 1), tap('word', 0)],
		overlaps: [overlapped('word twice', [0], [0]), overlapped('word then other', [0], [1])],
	},
	{
		name: 'host ref callback closing over state',
		component: ReplayRefCallback as never,
		replays: false,
		steps: [tap('word', 0), tap('word', 0)],
		overlaps: [overlapped('word twice', [0], [0])],
	},
	{
		name: 'keyed rows reading root state',
		component: ReplayRowsReadState as never,
		replays: true,
		props: PROPS,
		steps: [tap('suffix', 0), tap('rotate', 1), tap('suffix', 0)],
		overlaps: [overlapped('suffix twice', [0], [0]), overlapped('rotate then suffix', [1], [0])],
	},
	// The update-discovery count shapes.
	{
		name: 'A pure setup',
		component: DiscoveryPure as never,
		replays: true,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
		overlaps: [overlapped('bump twice', [0], [0])],
	},
	{
		name: 'B useCallback',
		component: DiscoveryHooked as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
	},
	{
		name: 'B2 member read in setup',
		component: DiscoveryMemberRead as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
	},
	{
		name: 'B3 useRef and useMemo',
		component: DiscoveryRefMemo as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
	},
	{
		name: 'C benchmark table',
		component: DiscoveryTable as never,
		replays: false,
		props: PROPS,
		steps: [
			tap('bump', 0),
			tap('select', 1),
			tap('select', 1),
			tap('update10th', 2),
			tap('swap', 3),
			tap('remove', 4),
			tap('append', 5),
		],
		overlaps: [overlapped('select then bump', [1], [0])],
	},
	{
		name: 'C2 table with pure setup',
		component: DiscoveryTablePure as never,
		replays: true,
		props: PROPS,
		steps: [tap('bump', 0), tap('select', 1), tap('select', 1), tap('remove', 2)],
		overlaps: [overlapped('select twice', [1], [1]), overlapped('select then bump', [1], [0])],
	},
	{
		name: 'F call in a row prop',
		component: DiscoveryTableCall as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), tap('select', 1), tap('select', 1)],
	},
	{
		name: 'G inline host rows',
		component: DiscoveryTableInline as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), tap('select', 1), tap('select', 1)],
	},
	{
		name: 'D stateful rows',
		component: DiscoveryStatefulRows as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), localTap('row tap', 2, 3, 0), tap('bump', 0)],
	},
	{
		name: 'D2 memo stateful rows',
		component: DiscoveryMemoStatefulRows as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), localTap('row tap', 2, 3, 0), tap('bump', 0)],
	},
	{
		name: 'D3 stateful rows with a member-read prop',
		component: DiscoveryStatefulRowsFromProps as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), localTap('row tap', 2, 3, 0), tap('bump', 0)],
	},
	{
		name: 'E stateful child in a hole',
		component: DiscoveryChildHole as never,
		replays: false,
		props: PROPS,
		steps: [tap('bump', 0), localTap('child tap', 2, 0, 0), tap('bump', 0)],
	},
];

/**
 * Known divergences: the ladder, and the overlapping step at which replay and
 * the reference first disagree. Each is asserted to diverge exactly there, so
 * a new regression earlier in the ladder cannot hide behind the entry, and the
 * fix that removes the divergence also has to remove it.
 *
 * All four are one defect. When a second update arrives while a replayed frame
 * awaits its ACK, the core prepares the second update as a draft. The draft
 * replays against the scope's committed cells, which do not include the
 * in-flight frame's update yet, and it is adopted after that frame settles
 * because a replayed frame does not invalidate prepared drafts. A computation
 * of the second update that reads the first update's state therefore paints
 * the value from before the first update. Smallest reproduction: the state
 * branch, tapping `toggle` and then `label` inside one round trip, paints the
 * branch `toggle` just left.
 */
const KNOWN_DIVERGENCES = new Map([
	['reducer capturing nothing', 'n then dispatch'],
	['derived chain and a two-state handler', 'second then first'],
	['state branch', 'toggle then label'],
	['keyed rows reading root state', 'rotate then suffix'],
]);

/**
 * A batch as the host experiences it. The host applies a batch as a unit, so
 * two `update` commands on different nodes commute; replay writes them in
 * computation order and a render in slot order. Each run of consecutive updates
 * is ordered by node, stably, so updates to one node keep their order. Every
 * other command stays where it is.
 */
function asApplied(batch: string): unknown {
	const parsed = JSON.parse(batch) as { commands?: { op: string; id?: number }[] };
	const commands = parsed.commands;
	if (!Array.isArray(commands)) return parsed;
	const ordered: unknown[] = [];
	let run: { op: string; id?: number }[] = [];
	const flush = () => {
		ordered.push(...run.sort((left, right) => (left.id ?? 0) - (right.id ?? 0)));
		run = [];
	};
	for (const command of commands) {
		if (command.op === 'update') run.push(command);
		else {
			flush();
			ordered.push(command);
		}
	}
	flush();
	return { ...parsed, commands: ordered };
}

const bodies = (records: readonly StepRecord[]) =>
	records.reduce((sum, record) => sum + record.cost.app + record.cost.row + record.cost.child, 0);

async function expectEquivalent(ladder: Ladder, steps: readonly DiscoveryStep[]): Promise<void> {
	const input = (ladder.props ?? {}) as never;
	const replayed = await runDiscovery(ladder.component, input, steps);
	WITHHOLD.on = true;
	WITHHOLD.withheld = 0;
	let rendered: StepRecord[];
	try {
		rendered = await runDiscovery(ladder.component, input, steps);
	} finally {
		WITHHOLD.on = false;
	}
	// The degeneration checks throw plain errors, so none of them can pass for a
	// known divergence, which accepts only a failed equivalence assertion.
	steps.forEach((step, index) => {
		if (!step.local && rendered[index + 1]!.cost.app === 0) {
			throw new Error(`the reference did not rerun the root on "${step.label}"`);
		}
	});
	const replayedBodies = bodies(replayed);
	const renderedBodies = bodies(rendered);
	if (ladder.replays && (WITHHOLD.withheld === 0 || replayedBodies >= renderedBodies)) {
		throw new Error(
			`declared replaying, but ${WITHHOLD.withheld} computations were withheld and ` +
				`${replayedBodies} bodies ran against the reference's ${renderedBodies}`,
		);
	}
	if (!ladder.replays && replayedBodies !== renderedBodies) {
		throw new Error(
			`declared not replaying, but ${replayedBodies} bodies ran against the reference's ` +
				`${renderedBodies}: replay now admits this ladder, so declare it`,
		);
	}
	for (let index = 0; index < rendered.length; index++) {
		const at = `after step ${index} (${rendered[index]!.label})`;
		const observe = (step: StepRecord) => ({
			painted: step.painted,
			journal: step.journal,
			batches: step.batches.map(asApplied),
		});
		expect(observe(replayed[index]!), at).toEqual(observe(rendered[index]!));
	}
}

describe('Block dirty replay is indistinguishable from a full component render', () => {
	for (const ladder of LADDERS) {
		it(ladder.name, () => expectEquivalent(ladder, ladder.steps));
		if (ladder.overlaps === undefined) continue;
		const name = `${ladder.name}, input during an unacknowledged frame`;
		const steps = [...ladder.steps, ...ladder.overlaps];
		const diverges = KNOWN_DIVERGENCES.get(ladder.name);
		if (diverges === undefined) {
			it(name, () => expectEquivalent(ladder, steps));
			continue;
		}
		const at = `after step ${steps.findIndex((step) => step.label === diverges) + 1} (${diverges})`;
		it(`${name} (known divergence ${at})`, async () => {
			await expect(expectEquivalent(ladder, steps)).rejects.toMatchObject({
				name: 'AssertionError',
				message: expect.stringContaining(at),
			});
		});
	}
});
