// What one update costs the Block background core to discover (#377, #416).
//
// This is an operation-count baseline, not a correctness suite: correctness of
// the same shapes is `block-replay-equivalence.test.ts`. Each row is one step of
// an interaction ladder on the production Block core (the `*.block.lynx.tsrx`
// compile), and each number is that step's delta:
//
//   app / row / child   component-body runs of the root, of keyed-row
//                       components, and of a child in a hole;
//   forBody             keyed-range `@for` bodies evaluated;
//   scan / full         items the range visited in its fast-path scans and in
//                       its conservative per-row loop;
//   commits / bytes     frames sent to the main thread and their JSON size.
//
// The counts are deterministic for a fixed compiler and core, which is what
// makes them assertable. They are pinned at today's values so that every change
// to update discovery has to restate the ones it moves: a slice that relaxes the
// replay proof should lower some of them and raise none. Raising one is a
// regression unless the commit says why.
//
// Each ladder runs at 10 and at 1000 rows. #377's acceptance is that adding
// unrelated rows does not add work to an update that does not touch them, so a
// count that differs between the two sizes on such a step is the gap itself.
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
	(globalThis as unknown as Record<string, unknown>).__OCTANE_LYNX_PROFILE__ = true;
});

import type { LynxComponent } from '../src/intrinsics.js';
import { runDiscovery, type DiscoveryStep } from './_fixtures/update-discovery-harness.js';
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
} from './_fixtures/update-discovery.block.lynx.tsrx';

const tap = (label: string, ...path: number[]): DiscoveryStep => ({ label, taps: [path] });
const bump = tap('bump', 0);
const select = tap('select', 1);

const SHAPES: readonly (readonly [string, LynxComponent<never>, readonly DiscoveryStep[]])[] = [
	['A pure setup', DiscoveryPure as never, [bump, bump]],
	['B useCallback', DiscoveryHooked as never, [bump, bump]],
	['B2 member read in setup', DiscoveryMemberRead as never, [bump, bump]],
	['B3 useRef + useMemo', DiscoveryRefMemo as never, [bump, bump]],
	[
		'C benchmark table',
		DiscoveryTable as never,
		[
			bump,
			select,
			select,
			tap('update10th', 2),
			tap('swap', 3),
			tap('remove', 4),
			tap('append', 5),
		],
	],
	['C2 table, pure setup', DiscoveryTablePure as never, [bump, select, select, tap('remove', 2)]],
	['F fmt(row) row prop', DiscoveryTableCall as never, [bump, select, select]],
	['G inline host rows', DiscoveryTableInline as never, [bump, select, select]],
	['D stateful rows', DiscoveryStatefulRows as never, [bump, tap('rowTap', 2, 3, 0)]],
	['D2 memo(stateful row)', DiscoveryMemoStatefulRows as never, [bump, tap('rowTap', 2, 3, 0)]],
	[
		'D3 stateful rows, props.tag',
		DiscoveryStatefulRowsFromProps as never,
		[bump, tap('rowTap', 2, 3, 0)],
	],
	['E stateful child in hole', DiscoveryChildHole as never, [bump, tap('childTap', 2, 0, 0)]],
];

const COLUMNS = ['app', 'row', 'child', 'forBody', 'scan', 'full', 'commits', 'bytes'] as const;

/** `shape | step | app row child forBody scan full commits bytes`, one string per step. */
async function measure(n: number): Promise<string[]> {
	const rows = Array.from({ length: n }, (_, i) => ({ id: i + 1, label: 'row ' + (i + 1) }));
	const lines: string[] = [];
	for (const [shape, component, steps] of SHAPES) {
		const records = await runDiscovery(component, { rows, tag: 'tag' } as never, steps);
		for (const record of records.slice(1)) {
			const counts = COLUMNS.map((column) => String(record.cost[column]).padStart(5)).join('');
			lines.push(`${shape.padEnd(28)}${record.label.padEnd(11)}${counts}`);
		}
	}
	return lines;
}

// Columns: shape, step, then app row child forBody scan full commits bytes.
// prettier-ignore
const AT_10_ROWS: readonly string[] = [
	'A pure setup                bump           0    0    0    0    0    0    1   94',
	'A pure setup                bump           0    0    0    0    0    0    1   94',
	'B useCallback               bump           1    0    0    0    0    0    1   94',
	'B useCallback               bump           1    0    0    0    0    0    1   94',
	'B2 member read in setup     bump           1    0    0    0    0    0    1   97',
	'B2 member read in setup     bump           1    0    0    0    0    0    1   97',
	'B3 useRef + useMemo         bump           1    0    0    0    0    0    1   97',
	'B3 useRef + useMemo         bump           1    0    0    0    0    0    1   97',
	'C benchmark table           bump           1    0    0    0    0    0    1   94',
	'C benchmark table           select         1    1    0    1    0    0    1   99',
	'C benchmark table           select         1    2    0    2    0    0    1  147',
	'C benchmark table           update10th     1    1    0    1   10    0    1   97',
	'C benchmark table           swap           1    0    0    0   12    0    1  134',
	'C benchmark table           remove         1    0    0    0    9    0    1  154',
	'C benchmark table           append         1    1    0    1    0   10    1  374',
	'C2 table, pure setup        bump           0    0    0    0    0    0    1   94',
	'C2 table, pure setup        select         0    1    0    1    0    0    1   98',
	'C2 table, pure setup        select         0    2    0    2    0    0    1  146',
	'C2 table, pure setup        remove         0    0    0    0    9    0    1  154',
	'F fmt(row) row prop         bump           1    0    0   10    0   10    1   94',
	'F fmt(row) row prop         select         1    1    0   10    0   10    1   98',
	'F fmt(row) row prop         select         1    2    0   10    0   10    1  145',
	'G inline host rows          bump           1    0    0   10    0   10    1   94',
	'G inline host rows          select         1    0    0   10    0   10    1   98',
	'G inline host rows          select         1    0    0   10    0   10    1  145',
	'D stateful rows             bump           1    0    0    0    0    0    1   94',
	'D stateful rows             rowTap         0    1    0    0    0    0    1   95',
	'D2 memo(stateful row)       bump           1    0    0    0    0    0    1   94',
	'D2 memo(stateful row)       rowTap         0    1    0    0    0    0    1   95',
	'D3 stateful rows, props.tag bump           1   10    0   10    0   10    1   94',
	'D3 stateful rows, props.tag rowTap         0    1    0    0    0    0    1   95',
	'E stateful child in hole    bump           1    0    0    0    0    0    1   94',
	'E stateful child in hole    childTap       0    0    1    0    0    0    1   90',
];

// prettier-ignore
const AT_1000_ROWS: readonly string[] = [
	'A pure setup                bump           0    0    0    0    0    0    1   94',
	'A pure setup                bump           0    0    0    0    0    0    1   94',
	'B useCallback               bump           1    0    0    0    0    0    1   94',
	'B useCallback               bump           1    0    0    0    0    0    1   94',
	'B2 member read in setup     bump           1    0    0    0    0    0    1   99',
	'B2 member read in setup     bump           1    0    0    0    0    0    1   99',
	'B3 useRef + useMemo         bump           1    0    0    0    0    0    1   99',
	'B3 useRef + useMemo         bump           1    0    0    0    0    0    1   99',
	'C benchmark table           bump           1    0    0    0    0    0    1   94',
	'C benchmark table           select         1    1    0    1    0    0    1   99',
	'C benchmark table           select         1    2    0    2    0    0    1  147',
	'C benchmark table           update10th     1  100    0  100 1000    0    1 5697',
	'C benchmark table           swap           1    0    0    0 1002    0    1  138',
	'C benchmark table           remove         1    0    0    0  999    0    1  162',
	'C benchmark table           append         1    1    0    1    0 1000    1  390',
	'C2 table, pure setup        bump           0    0    0    0    0    0    1   94',
	'C2 table, pure setup        select         0    1    0    1    0    0    1   98',
	'C2 table, pure setup        select         0    2    0    2    0    0    1  146',
	'C2 table, pure setup        remove         0    0    0    0  999    0    1  154',
	'F fmt(row) row prop         bump           1    0    0 1000    0 1000    1   94',
	'F fmt(row) row prop         select         1    1    0 1000    0 1000    1   98',
	'F fmt(row) row prop         select         1    2    0 1000    0 1000    1  145',
	'G inline host rows          bump           1    0    0 1000    0 1000    1   94',
	'G inline host rows          select         1    0    0 1000    0 1000    1   98',
	'G inline host rows          select         1    0    0 1000    0 1000    1  145',
	'D stateful rows             bump           1    0    0    0    0    0    1   94',
	'D stateful rows             rowTap         0    1    0    0    0    0    1   95',
	'D2 memo(stateful row)       bump           1    0    0    0    0    0    1   94',
	'D2 memo(stateful row)       rowTap         0    1    0    0    0    0    1   95',
	'D3 stateful rows, props.tag bump           1 1000    0 1000    0 1000    1   94',
	'D3 stateful rows, props.tag rowTap         0    1    0    0    0    0    1   95',
	'E stateful child in hole    bump           1    0    0    0    0    0    1   94',
	'E stateful child in hole    childTap       0    0    1    0    0    0    1   90',
];

describe('Block update discovery: work per update', () => {
	it('at 10 rows', async () => {
		expect(await measure(10)).toEqual(AT_10_ROWS);
	});
	it('at 1000 rows', async () => {
		expect(await measure(1000)).toEqual(AT_1000_ROWS);
	});
});
