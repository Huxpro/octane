/**
 * Plan #423 R-b — the main-thread half of a Block `text` dynamic region.
 *
 * A compiled program becomes resident on the main thread because the compiler
 * emits its registration into the module that declares it. A text member has
 * no authored module: it is the runtime's own one-node program, so this module
 * registers it, under the reserved address the background names in
 * `block-dynamic-region.ts`.
 *
 * The `bind` is the exact shape `emitLynxMainThreadProgram` produces for a lone
 * `#text` root with slot updates and structural runs (`create(page, v0)`, a
 * dense `run`, and an offset-aware `set`), hand-written so the main-thread
 * chunk carries no compiler. The descriptor beside it serves the general
 * command path, which applies an addressed run from the resident wire.
 *
 * Import for its side effect. Only a graph that can receive a `text` region
 * needs it; the compiler lowering that assigns such a site is expected to emit
 * this import into the main-thread chunk, the same way it emits every other
 * resident registration.
 */
import type { UniversalProgramPlan } from 'octane/universal/native';
import { LYNX_PROGRAM_ABI_VERSION } from './program-abi.js';
import { registerUniversalProgram } from './program-registry.js';
import type { LynxElementPAPI, LynxElementRef } from './papi.js';
import {
	LYNX_BLOCK_TEXT_PROGRAM_DIGEST,
	LYNX_BLOCK_TEXT_PROGRAM_MODULE,
} from './block-dynamic-region-kind.js';

function bindBlockText(host: unknown) {
	const papi = host as LynxElementPAPI<LynxElementRef>;
	const rawText =
		papi.intrinsics?.rawText ?? ((text: string) => papi.createElement('raw-text', 0, text));
	const create = (_pageId: unknown, value: unknown): readonly unknown[] => {
		const out = new Array<unknown>(1);
		create.run(_pageId, 1, [value], [], [], out);
		return out;
	};
	create.run = (
		_pageId: unknown,
		count: number,
		values: readonly unknown[],
		_events: readonly unknown[],
		_ranges: readonly unknown[],
		out: unknown[],
	): void => {
		for (let index = 0; index < count; index++) out[index] = rawText(values[index] as string);
	};
	create.set = (nodes: readonly unknown[], slot: number, value: unknown, offset = 0): boolean => {
		if (slot !== 0) return false;
		papi.setAttribute(nodes[offset] as LynxElementRef, 'text', value);
		return true;
	};
	return create;
}

export const LYNX_BLOCK_TEXT_RESIDENT_PROGRAM: UniversalProgramPlan = Object.freeze({
	kind: 'program',
	version: LYNX_PROGRAM_ABI_VERSION,
	slots: Object.freeze(['c']),
	nodes: 1,
	values: Object.freeze([0]),
	events: Object.freeze([]),
	ranges: Object.freeze([]),
	wire: {
		nodes: [{ type: '#text', parent: -1, props: {}, bindings: [{ name: 'value', valueIndex: 0 }] }],
		events: [],
	},
	bind: bindBlockText,
}) as UniversalProgramPlan;

registerUniversalProgram(
	LYNX_BLOCK_TEXT_PROGRAM_MODULE,
	0,
	LYNX_BLOCK_TEXT_RESIDENT_PROGRAM,
	LYNX_BLOCK_TEXT_PROGRAM_DIGEST,
);
