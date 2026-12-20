declare const __OCTANE_LYNX_DEVELOPMENT__: boolean | undefined;

/**
 * Plan #423 R-b — the background half of a Block dynamic region.
 *
 * `block-component.ts` owns the region semantics: it reads the compiler-fixed
 * kind from the range definition and lowers every accepted value onto an
 * existing Block range shape, so a region gets the same attempt/ACK journal,
 * hook scopes, effect phases, refs, visibility, and LIS reconciler as the
 * structural sites the compiler already proves. This module holds only what
 * that lowering needs and the component layer does not otherwise own:
 *
 * - the one runtime-owned template, a raw-text member for a `text` region,
 *   adopted lazily so a graph with no text region never builds it;
 * - the adapter that turns a `keyed` region's array into the keyed-range
 *   descriptor `renderRange` already reconciles. Both of its callbacks are
 *   module constants, so a render allocates one descriptor and no closures.
 */
import type { UniversalForValue } from 'octane/universal/native';
import {
	LYNX_COMPILER_PROGRAM_VERSION,
	type LynxCompilerProgram,
	type LynxCompilerProgramValue,
} from './compiler-program.js';
import {
	LYNX_BLOCK_TEXT_PROGRAM_DIGEST,
	LYNX_BLOCK_TEXT_PROGRAM_MODULE,
} from './block-dynamic-region-kind.js';
import { LYNX_TRANSPORT_RENDERER } from './transport-identity.js';

const DEVELOPMENT =
	typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__;

const UNIVERSAL_FOR: symbol = Symbol.for('octane.universal.for');
const UNIVERSAL_VALUE: symbol = Symbol.for('octane.universal.value');
const UNIVERSAL_KEYED: symbol = Symbol.for('octane.universal.keyed');
const UNIVERSAL_COMPONENT_VALUE: symbol = Symbol.for('octane.universal.component-value');

/** Range-member identity shared by every text value of one region. */
export const BLOCK_REGION_TEXT_IDENTITY: object = Object.freeze({});

const LYNX_COMPILER_PROGRAM: symbol = Symbol.for('octane.lynx.compiler-program');
const LYNX_COMPILER_PROGRAM_VALUE: symbol = Symbol.for('octane.lynx.compiler-program-value');
const NO_COMPUTATIONS: readonly never[] = Object.freeze([]);

let textProgram: LynxCompilerProgram | null = null;

/**
 * The resident raw-text template, under the address the main thread registers.
 *
 * Built as the frozen definition `lynxProgram()` would return rather than
 * through it: this is runtime-owned constant data, so the compiler-input
 * validation would only add that validator to every Block background graph.
 * `block-component.test.ts` pins the shape against a validated definition.
 */
export function blockRegionTextValue(text: string): LynxCompilerProgramValue {
	textProgram ??= Object.freeze({
		$$kind: LYNX_COMPILER_PROGRAM,
		renderer: LYNX_TRANSPORT_RENDERER,
		version: LYNX_COMPILER_PROGRAM_VERSION,
		address: Object.freeze({
			module: LYNX_BLOCK_TEXT_PROGRAM_MODULE,
			index: 0,
			digest: LYNX_BLOCK_TEXT_PROGRAM_DIGEST,
		}),
		wire: Object.freeze({
			nodes: Object.freeze([
				Object.freeze({
					type: '#text',
					parent: -1,
					props: Object.freeze({}),
					bindings: Object.freeze([Object.freeze({ name: 'value', valueIndex: 0 })]),
				}),
			]),
			events: Object.freeze([]),
		}),
		values: Object.freeze([Object.freeze({ node: 0, name: 'value', slot: 0, text: true })]),
		events: Object.freeze([]),
		ranges: Object.freeze([]),
	}) as LynxCompilerProgram;
	return {
		$$kind: LYNX_COMPILER_PROGRAM_VALUE,
		program: textProgram,
		values: [text],
		computations: NO_COMPUTATIONS,
	};
}

function failKeyed(message: string | false): never {
	// The value is outside what the compiler proved this site may hold.
	throw new Error(
		DEVELOPMENT
			? `Octane Lynx cannot lower a keyed dynamic region onto the Block core: ${message}.`
			: 'Octane Lynx OL516',
	);
}

/**
 * The authored key of one keyed-region item, read the way the Universal core
 * reads it (`renderableKey`): a keyed plan value, a `universalKey` wrapper, or
 * a component carrying `key`. A missing key is a broken compiler contract —
 * the compiler assigns `keyed` only where every item is keyed — so it refuses
 * rather than falling back to the Universal core's positional identity.
 */
function keyedRegionItemKey(item: unknown): unknown {
	if (item !== null && typeof item === 'object') {
		const kind = (item as { $$kind?: unknown }).$$kind;
		if (kind === UNIVERSAL_KEYED) return (item as { key: unknown }).key;
		if (kind === UNIVERSAL_VALUE) {
			const key = (item as { key: unknown }).key;
			if (key !== null && key !== undefined) return key;
		} else if (kind === UNIVERSAL_COMPONENT_VALUE) {
			if ((item as { hasKey: boolean }).hasKey) return (item as { key: unknown }).key;
		}
	}
	return failKeyed(
		DEVELOPMENT &&
			'every item of a keyed dynamic region must carry an authored key; the compiler assigns this region kind only to keyed elements',
	);
}

function keyedRegionItemRender(item: unknown): unknown {
	return (item as { $$kind?: unknown }).$$kind === UNIVERSAL_KEYED
		? (item as { value: unknown }).value
		: item;
}

const EMPTY_ITEMS: readonly unknown[] = Object.freeze([]);

/** The keyed-range descriptor for one render of a `keyed` region. */
export function blockRegionKeyedList(value: unknown): UniversalForValue {
	let items: readonly unknown[];
	if (value === null || value === undefined || typeof value === 'boolean') items = EMPTY_ITEMS;
	else if (Array.isArray(value)) items = value;
	else {
		return failKeyed(
			DEVELOPMENT && 'a keyed dynamic region held a value that is neither an array nor empty',
		);
	}
	return {
		$$kind: UNIVERSAL_FOR,
		items,
		key: keyedRegionItemKey,
		render: keyedRegionItemRender,
		empty: null,
		ownerless: false,
		compact: false,
	} as unknown as UniversalForValue;
}
