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
// and once with the compiler's replay computations withheld, which sends every
// update through the full component render. After every step the two runs must
// agree on everything a consumer can observe:
//
//   batches   every commit the main thread received, byte for byte;
//   painted   what those commits painted, with handles and event sites;
//   journal   effect and ref callbacks, in order.
//
// Every assertion is on what the main thread received, what it painted, and
// what authored effects and refs saw, so the suite keeps its meaning when
// update discovery is reimplemented. The only coupling to today's replay is
// `withoutDirtyReplay`, and the reference is checked to have rerun the root on
// every root-state step, so an adapter that stops working fails here rather
// than silently comparing replay with replay.
//
// A shape here that replay does not admit compares the full render with
// itself. That is not wasted: it is the shape a later relaxation of the proof
// will admit, and the ladder is already written for the day it does. Which
// shapes replay today is pinned (the `app` column) in
// `block-update-discovery-counts.test.ts`.
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
	(globalThis as unknown as Record<string, unknown>).__OCTANE_LYNX_PROFILE__ = true;
});

import type { LynxComponent } from '../src/intrinsics.js';
import {
	runDiscovery,
	withoutDirtyReplay,
	type DiscoveryStep,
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
		steps: [tap('word', 0), tap('word', 0)],
		overlaps: [overlapped('word twice', [0], [0])],
	},
	{
		name: 'linked state sourced from state (#398)',
		component: ReplayLinkedSource as never,
		steps: [tap('word', 0), tap('linked edit', 1), tap('word', 0)],
		overlaps: [overlapped('word then edit', [0], [1])],
	},
	{
		name: 'reducer capturing state (#404)',
		component: ReplayReducerCapture as never,
		steps: [tap('n', 0), tap('dispatch', 1), tap('n', 0), tap('dispatch', 1)],
		overlaps: [overlapped('n then dispatch', [0], [1])],
	},
	{
		name: 'reducer capturing nothing',
		component: ReplayReducerPlain as never,
		steps: [tap('n', 0), tap('dispatch', 1), tap('n', 0)],
		overlaps: [overlapped('dispatch twice', [1], [1]), overlapped('n then dispatch', [0], [1])],
	},
	// Shapes replay admits today.
	{
		name: 'derived chain and a two-state handler',
		component: ReplayDerivedChain as never,
		steps: [tap('first', 0), tap('both', 1), tap('second', 2), tap('first', 0)],
		overlaps: [overlapped('first twice', [0], [0]), overlapped('second then first', [2], [0])],
	},
	{
		name: 'state branch',
		component: ReplayBranch as never,
		steps: [tap('label', 1), tap('toggle', 0), tap('label', 1), tap('toggle', 0)],
		overlaps: [overlapped('label twice', [1], [1]), overlapped('toggle then label', [0], [1])],
	},
	{
		name: 'child effects fed by root state',
		component: ReplayChildEffects as never,
		steps: [tap('word', 0), tap('other', 1), tap('word', 0)],
		overlaps: [overlapped('word twice', [0], [0]), overlapped('word then other', [0], [1])],
	},
	{
		name: 'host ref callback closing over state',
		component: ReplayRefCallback as never,
		steps: [tap('word', 0), tap('word', 0)],
		overlaps: [overlapped('word twice', [0], [0])],
	},
	{
		name: 'keyed rows reading root state',
		component: ReplayRowsReadState as never,
		props: PROPS,
		steps: [tap('suffix', 0), tap('rotate', 1), tap('suffix', 0)],
		overlaps: [overlapped('suffix twice', [0], [0]), overlapped('rotate then suffix', [1], [0])],
	},
	// The update-discovery count shapes.
	{
		name: 'A pure setup',
		component: DiscoveryPure as never,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
		overlaps: [overlapped('bump twice', [0], [0])],
	},
	{
		name: 'B useCallback',
		component: DiscoveryHooked as never,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
	},
	{
		name: 'B2 member read in setup',
		component: DiscoveryMemberRead as never,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
	},
	{
		name: 'B3 useRef and useMemo',
		component: DiscoveryRefMemo as never,
		props: PROPS,
		steps: [tap('bump', 0), tap('bump', 0)],
	},
	{
		name: 'C benchmark table',
		component: DiscoveryTable as never,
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
		props: PROPS,
		steps: [tap('bump', 0), tap('select', 1), tap('select', 1), tap('remove', 2)],
		overlaps: [overlapped('select twice', [1], [1]), overlapped('select then bump', [1], [0])],
	},
	{
		name: 'F call in a row prop',
		component: DiscoveryTableCall as never,
		props: PROPS,
		steps: [tap('bump', 0), tap('select', 1), tap('select', 1)],
	},
	{
		name: 'G inline host rows',
		component: DiscoveryTableInline as never,
		props: PROPS,
		steps: [tap('bump', 0), tap('select', 1), tap('select', 1)],
	},
	{
		name: 'D stateful rows',
		component: DiscoveryStatefulRows as never,
		props: PROPS,
		steps: [tap('bump', 0), localTap('row tap', 2, 3, 0), tap('bump', 0)],
	},
	{
		name: 'D2 memo stateful rows',
		component: DiscoveryMemoStatefulRows as never,
		props: PROPS,
		steps: [tap('bump', 0), localTap('row tap', 2, 3, 0), tap('bump', 0)],
	},
	{
		name: 'D3 stateful rows with a member-read prop',
		component: DiscoveryStatefulRowsFromProps as never,
		props: PROPS,
		steps: [tap('bump', 0), localTap('row tap', 2, 3, 0), tap('bump', 0)],
	},
	{
		name: 'E stateful child in a hole',
		component: DiscoveryChildHole as never,
		props: PROPS,
		steps: [tap('bump', 0), localTap('child tap', 2, 0, 0), tap('bump', 0)],
	},
];

/**
 * Known divergences, by test name. Each is asserted to diverge today, so the
 * fix that removes the divergence also has to remove the entry.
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
const KNOWN_DIVERGENCES = new Set([
	'reducer capturing nothing, input during an unacknowledged frame',
	'derived chain and a two-state handler, input during an unacknowledged frame',
	'state branch, input during an unacknowledged frame',
	'keyed rows reading root state, input during an unacknowledged frame',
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

async function expectEquivalent(
	component: LynxComponent<never>,
	props: DiscoveryProps | undefined,
	steps: readonly DiscoveryStep[],
): Promise<void> {
	const input = (props ?? {}) as never;
	const replayed = await runDiscovery(component, input, steps);
	const rendered = await runDiscovery(withoutDirtyReplay(component), input, steps);
	expect(replayed.map((step) => step.label)).toEqual(rendered.map((step) => step.label));
	// The reference has to be a full render, or this compares replay with
	// itself. Checked from the root's body count, not from how replay is wired.
	// Thrown as a plain error, so it can never pass for a known divergence.
	steps.forEach((step, index) => {
		if (!step.local && rendered[index + 1]!.cost.app === 0) {
			throw new Error(`the reference did not rerun the root on "${step.label}"`);
		}
	});
	for (let index = 0; index < rendered.length; index++) {
		const at = `after step ${index} (${rendered[index]!.label})`;
		const observe = (step: (typeof rendered)[number]) => ({
			at,
			painted: step.painted,
			journal: step.journal,
			batches: step.batches.map(asApplied),
		});
		expect(observe(replayed[index]!)).toEqual(observe(rendered[index]!));
	}
}

describe('Block dirty replay is indistinguishable from a full component render', () => {
	for (const ladder of LADDERS) {
		it(ladder.name, () => expectEquivalent(ladder.component, ladder.props, ladder.steps));
		if (ladder.overlaps === undefined) continue;
		const name = `${ladder.name}, input during an unacknowledged frame`;
		const steps = [...ladder.steps, ...ladder.overlaps];
		if (!KNOWN_DIVERGENCES.has(name)) {
			it(name, () => expectEquivalent(ladder.component, ladder.props, steps));
			continue;
		}
		// Fails on the equivalence assertion itself, so a harness error cannot
		// pass for the known divergence, and a fix cannot pass silently.
		it(`${name} (known divergence)`, async () => {
			await expect(expectEquivalent(ladder.component, ladder.props, steps)).rejects.toMatchObject({
				name: 'AssertionError',
			});
		});
	}
});
