declare const __OCTANE_LYNX_DEVELOPMENT__: boolean | undefined;

/**
 * Plan #423 R-c — the background half of a compiler-fixed spread site.
 *
 * `<view class="a" {...props} id={id} />` names a prop bag whose keys are not
 * known until it renders. The compiler still fixes the *shape*: which host node
 * owns the spread, which value slot carries the bag, and which props on that
 * node shadow it. The runtime never infers structure from the first value:
 *
 *   - One spread site per host node. The compiler folds every entry authored
 *     before the node's last spread into that slot's object, in authored order
 *     (`{ class: 'a', ...props }`), so the runtime receives one bag per render.
 *   - Every prop the program still states on the node — static props, bound
 *     values, event sites, an authored ref — was authored after the last spread
 *     and shadows it. That is `Object.assign` order, which is what Universal's
 *     `universalProps` does.
 *
 * What a spread key means is decided by `classifyLynxHostPropName`, the one
 * host-prop classification the planner and the drivers already share. This
 * module only decides, per route, whether the Block core can represent the key
 * and refuses before any write when it cannot. The per-key contract, each
 * checked against the Universal core (see `block-spread.test.ts`):
 *
 *   - `class`/`className`, `id`, `style`, `data-*`, attributes: data, written by
 *     the shared host-prop planner. `className` canonicalizes to `class` in
 *     authored order, as Universal host props do.
 *   - native events (`bindtap`, `catchtouchmove`, …): background handlers on
 *     listener ids the core allocates; `null`/`undefined` binds nothing.
 *   - `ref`: written to the site's compiler-declared ref slot. Without one it is
 *     shadowed by an authored ref on the node, and otherwise refused.
 *   - `key`: Universal remounts the host when it changes. A template node cannot
 *     remount alone, so the first key is accepted and a different later key is
 *     refused.
 *   - `children`: ignored when the node has authored children (Universal does
 *     the same); otherwise only an empty value (`null`, `undefined`, a boolean)
 *     is accepted, because rendering it needs a dynamic region at the node.
 *   - `main-thread:*`, native resources, the compiler-owned CSS scope, and the
 *     reserved namespaced names: refused.
 */

import type { UniversalHostTemplateProgram } from 'octane/universal/native';
import { isLynxNativeResource } from '../resource.js';
import { classifyLynxHostPropName, LYNX_CSS_SCOPE_PROP } from './host-props.js';
import { LYNX_NODES_REF_ATTRIBUTE } from './nodes-ref-attribute.js';

const DEVELOPMENT =
	typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__;

/** One compiler-declared spread site, as the background program carries it. */
export interface LynxCompilerProgramSpread {
	/** Host node that receives the spread. */
	readonly node: number;
	/** Plan value slot holding this render's prop bag (`null`/`undefined` is empty). */
	readonly slot: number;
	/**
	 * Optional plan value slot that receives the bag's `ref`. The compiler also
	 * lists `{ node, slot: ref }` in the program's `refs`, so the ordinary host
	 * ref path owns attach, detach, and Activity visibility.
	 */
	readonly ref?: number;
}

/** What a spread site means on one template, derived once per program. */
export interface LynxBlockSpreadSite {
	readonly node: number;
	readonly slot: number;
	readonly ref: number | undefined;
	/** Canonical prop names the node states after its spread. */
	readonly shadow: ReadonlySet<string>;
	/** Whether the node has authored children, so a spread `children` is ignored. */
	readonly children: boolean;
	/** Whether an authored ref on the node shadows the spread's `ref`. */
	readonly authoredRef: boolean;
}

/** One normalized render of a spread site. Frozen; compared key by key. */
export interface LynxBlockSpreadValue {
	readonly $$kind: typeof LYNX_BLOCK_SPREAD_VALUE;
	/** Data props in first-assignment order, already shadow-filtered. */
	readonly data: Readonly<Record<string, unknown>>;
	/** Event props bound to a handler; `null` when there are none. */
	readonly events: Readonly<Record<string, (...args: any[]) => unknown>> | null;
	readonly ref: unknown;
	readonly hasKey: boolean;
	readonly key: unknown;
}

const LYNX_BLOCK_SPREAD_VALUE: unique symbol = Symbol.for('octane.lynx.block-spread') as never;
const hasOwn = Object.prototype.hasOwnProperty;
const isEnumerable = Object.prototype.propertyIsEnumerable;

/**
 * The host binding name a spread slot carries on the Block side. It contains a
 * colon so the generic value checks treat its object payload as renderer-owned,
 * and no Lynx prop can be named this.
 */
export const LYNX_BLOCK_SPREAD_BINDING = 'octane:spread';

const EMPTY_SPREAD: LynxBlockSpreadValue = Object.freeze({
	$$kind: LYNX_BLOCK_SPREAD_VALUE,
	data: Object.freeze({}),
	events: null,
	ref: undefined,
	hasKey: false,
	key: undefined,
});

export function lynxBlockSpreadError(message: string | false): TypeError {
	return new TypeError(DEVELOPMENT ? `Octane Lynx spread: ${message}.` : 'Octane Lynx OL516');
}

function fail(message: string | false): never {
	throw lynxBlockSpreadError(message);
}

export function isLynxBlockSpreadValue(value: unknown): value is LynxBlockSpreadValue {
	return (value as { $$kind?: unknown } | null)?.$$kind === LYNX_BLOCK_SPREAD_VALUE;
}

/**
 * Validate compiler-declared spread sites against one background wire and
 * derive what each site shadows. Throws on an invalid site; returns `null` for
 * a program without spreads.
 */
export function prepareLynxBlockSpreadSites(
	wire: UniversalHostTemplateProgram,
	spreads: readonly LynxCompilerProgramSpread[] | undefined,
	refs: readonly { readonly node: number; readonly slot: number }[] | undefined,
	ranges: readonly { readonly node: number }[] = [],
): readonly LynxBlockSpreadSite[] | null {
	if (spreads === undefined || spreads.length === 0) return null;
	if (!Array.isArray(spreads)) fail('spread sites must be an array');
	const seen = new Set<number>();
	const sites: LynxBlockSpreadSite[] = [];
	for (const spread of spreads) {
		const node = spread?.node;
		if (
			spread === null ||
			typeof spread !== 'object' ||
			!Number.isSafeInteger(node) ||
			node < 0 ||
			node >= wire.nodes.length ||
			!Number.isSafeInteger(spread.slot) ||
			spread.slot < 0 ||
			(spread.ref !== undefined && (!Number.isSafeInteger(spread.ref) || spread.ref < 0))
		) {
			fail('a spread site requires an in-range host node and non-negative value slots');
		}
		const host = wire.nodes[node]!;
		if (host.type === '#text' || host.type === 'raw-text') {
			fail(DEVELOPMENT && `node ${node} is ${host.type}, which has no prop surface to spread onto`);
		}
		if (seen.has(node)) {
			fail(DEVELOPMENT && `node ${node} has more than one spread site; fold them into one bag`);
		}
		seen.add(node);
		if (
			spread.ref !== undefined &&
			refs?.some((ref) => ref.node === node && ref.slot === spread.ref) !== true
		) {
			fail(DEVELOPMENT && `node ${node} declares a spread ref slot that is not a host-ref site`);
		}
		const shadow = new Set<string>();
		const add = (name: string): void => {
			shadow.add(name === 'className' ? 'class' : name);
		};
		for (const name of Object.keys(host.props)) add(name);
		for (const binding of host.bindings ?? []) add(binding.name);
		for (const event of wire.events) if (event.node === node) add(event.type);
		let children = ranges.some((range) => range.node === node);
		for (let index = node + 1; !children && index < wire.nodes.length; index++) {
			if (wire.nodes[index]!.parent === node) children = true;
		}
		sites.push(
			Object.freeze({
				node,
				slot: spread.slot,
				ref: spread.ref,
				shadow,
				children,
				authoredRef:
					spread.ref === undefined && refs?.some((ref) => ref.node === node) === true,
			}),
		);
	}
	return Object.freeze(sites);
}

function emptyChild(value: unknown): boolean {
	return value === null || value === undefined || typeof value === 'boolean';
}

/**
 * Normalize one render's bag for `site`, or refuse it.
 *
 * Runs during render, before the Block core writes anything, so a key the core
 * cannot represent fails the attempt with the tree untouched. Own enumerable
 * string keys are read once each, in `Object.assign` order; symbol keys are not
 * props.
 */
export function normalizeLynxBlockSpread(
	site: LynxBlockSpreadSite,
	input: unknown,
): LynxBlockSpreadValue {
	if (isLynxBlockSpreadValue(input)) return input;
	if (input === null || input === undefined) return EMPTY_SPREAD;
	if (typeof input !== 'object') fail('a spread value must be an object, null, or undefined');
	let data: Record<string, unknown> | null = null;
	let events: Record<string, (...args: any[]) => unknown> | null = null;
	let ref: unknown;
	let hasKey = false;
	let key: unknown;
	const source = input as Record<string, unknown>;
	for (const raw of Object.keys(source)) {
		if (!isEnumerable.call(source, raw)) continue;
		const value = source[raw];
		const name = raw === 'className' ? 'class' : raw;
		if (name === 'key') {
			hasKey = true;
			key = value;
			continue;
		}
		if (site.shadow.has(name)) continue;
		if (name === 'ref') {
			if (site.ref !== undefined || site.authoredRef) {
				ref = value;
				continue;
			}
			if (value !== null && value !== undefined) {
				fail('a spread ref needs a compiler-declared ref slot on its host');
			}
			continue;
		}
		if (name === 'children') {
			if (!site.children && !emptyChild(value)) {
				fail('spread children on a host without authored children need a dynamic region');
			}
			continue;
		}
		const route = classifyLynxHostPropName(name);
		if (route === 'event') {
			// A later spread entry of the same name replaces an earlier one, even
			// with an empty value, exactly as the assignment it stands for.
			if (events !== null && hasOwn.call(events, name)) delete events[name];
			if (value === null || value === undefined) continue;
			if (typeof value !== 'function') {
				fail(DEVELOPMENT && `event prop ${JSON.stringify(name)} must be a function`);
			}
			(events ??= {})[name] = value as (...args: any[]) => unknown;
			continue;
		}
		if (
			route === 'main-thread-event' ||
			route === 'main-thread-ref' ||
			route === 'css-scope' ||
			name === LYNX_NODES_REF_ATTRIBUTE
		) {
			if (value === null || value === undefined) continue;
			fail(DEVELOPMENT && `${JSON.stringify(name)} is not supported in a spread yet`);
		}
		if (route === 'reserved') {
			if (name.includes(':')) {
				fail(DEVELOPMENT && `namespaced prop ${JSON.stringify(name)} is not a Lynx host prop`);
			}
			// `css-id` and the like: Universal's planner writes nothing for them.
			continue;
		}
		if (typeof value === 'function' || typeof value === 'symbol') {
			fail(DEVELOPMENT && `prop ${JSON.stringify(name)} holds a ${typeof value}`);
		}
		if (isLynxNativeResource(value)) {
			fail(DEVELOPMENT && `prop ${JSON.stringify(name)} holds a native resource`);
		}
		(data ??= {})[name] = value;
	}
	if (data === null && events === null && ref === undefined && !hasKey) return EMPTY_SPREAD;
	return Object.freeze({
		$$kind: LYNX_BLOCK_SPREAD_VALUE,
		data: Object.freeze(data ?? {}),
		events: events === null ? null : Object.freeze(events),
		ref,
		hasKey,
		key,
	});
}

/**
 * Refuse a later render whose spread `key` differs from the mounted one.
 * Universal remounts the host on a key change; a template node cannot.
 */
export function assertLynxBlockSpreadKey(
	previous: LynxBlockSpreadValue,
	next: LynxBlockSpreadValue,
): void {
	if (previous.hasKey !== next.hasKey || !Object.is(previous.key, next.key)) {
		fail('a spread key changed, which would remount the host');
	}
}

export const EMPTY_LYNX_BLOCK_SPREAD: LynxBlockSpreadValue = EMPTY_SPREAD;

/**
 * Equality for spread data values: identity, or the same plain arrays/objects
 * of equal leaves. A data value has already been refused if it holds a function,
 * symbol, or resource, so this decides exactly what the wire would carry.
 */
export function sameLynxBlockSpreadData(previous: unknown, next: unknown): boolean {
	if (Object.is(previous, next)) return true;
	if (
		previous === null ||
		next === null ||
		typeof previous !== 'object' ||
		typeof next !== 'object' ||
		Array.isArray(previous) !== Array.isArray(next)
	) {
		return false;
	}
	const left = Object.keys(previous);
	const right = Object.keys(next);
	if (left.length !== right.length) return false;
	for (const key of left) {
		if (
			!hasOwn.call(next, key) ||
			!sameLynxBlockSpreadData(
				(previous as Record<string, unknown>)[key],
				(next as Record<string, unknown>)[key],
			)
		) {
			return false;
		}
	}
	return true;
}
