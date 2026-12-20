import type {
	UniversalHostProgramAddress,
	UniversalSerializableValue,
} from 'octane/universal/native';
import { LYNX_BLOCK_SPREADS } from './block-component-features.js';
import { LYNX_COMPILED_PROGRAM_HOST_REFS } from './compiled-program-host-ref-feature.js';
import { decodeLynxTransportValue, encodeLynxTransportValue } from './transport-codec.js';

/**
 * Versioned header for the Lynx slot-delta wire format.
 *
 * Version 3 extends the v2 opcode set after the closure analysis on #61
 * refuted it. Five changes are load-bearing rather than cosmetic:
 *
 * - Every address is instance-qualified. A slot index is a per-template
 *   property, so a bare slot names one anchor per instance — in a 10,000-row
 *   list, 10,000 of them.
 * - `BRANCH` is gone. Retained Suspense keeps the committed arm and the pending
 *   arm live simultaneously, which a single-arm opcode cannot express, and every
 *   arm swap is already `REMOVE` + `RUN` into the same range site.
 * - `VIS` is added. Activity and retained Suspense are visibility transitions
 *   over instances whose identity does not change, and the draft had no way to
 *   say so.
 * - `DEFINE` assigns a page-local number to the build-proven `(module, index)`
 *   of a resident program. The address crosses once, before the first RUN that
 *   uses it; later frames carry only the number without trusting evaluation or
 *   discovery order in two isolated module graphs.
 * - `SET-RUN` carries equal-slot writes over an arithmetic instance sequence.
 *   It preserves sparse instance identity while amortizing framing, validation,
 *   and transport cost across the writes produced by a list update.
 *
 * Ordinary values remain scalars and byte-identical. Direct worklet and ref
 * descriptors opt into one escaped transport-codec field; only that explicitly
 * marked field is walked and validated, so scalar-only frames keep header-only
 * validation and the original allocation profile.
 */
export const LYNX_DELTA_PROTOCOL_VERSION = 3 as const;

const enum LynxDeltaOpcode {
	Run = 1,
	Set = 2,
	Remove = 3,
	Clear = 4,
	Move = 5,
	Vis = 6,
	Define = 7,
	RefRun = 8,
	SetRun = 9,
	Spread = 10,
}

/**
 * Per-entry tag inside a SPREAD frame. An event tag carries the listener's
 * scheduling priority, so the receiver mints the native token without a
 * classification table of its own.
 */
export const enum LynxSpreadTag {
	Set = 0,
	Remove = 1,
	EventDefault = 2,
	EventDiscrete = 3,
	EventContinuous = 4,
}

const enum LynxVisibilityState {
	Hidden = 0,
	Visible = 1,
}

/** Instance handle 0 is the `END` sentinel and never denotes a live instance. */
const END_INSTANCE = 0;
const MAX_INSTANCE = 2 ** 31 - 1;
const RUN_HEADER_FIELDS = 7;

/** A slot on a specific template instance. Slot indices are compiler-assigned. */
export interface LynxSlotAddress {
	readonly instance: number;
	readonly slot: number;
}

/** `null` appends into the range site's parent node rather than before a node. */
export type LynxDeltaAnchor = LynxSlotAddress | null;

/** Scalar values stay inline; direct worklet/ref descriptors use one escaped field. */
export type LynxDeltaScalar = string | number | boolean | null;
export type LynxDeltaValue = UniversalSerializableValue;

export interface LynxRunDelta {
	readonly op: 'run';
	readonly templateId: number;
	readonly parent: LynxSlotAddress;
	readonly before: LynxDeltaAnchor;
	readonly firstInstance: number;
	readonly count: number;
	readonly values: readonly LynxDeltaValue[];
}

export interface LynxSetDelta {
	readonly op: 'set';
	readonly instance: number;
	readonly slot: number;
	readonly value: LynxDeltaValue;
}

/** Equal-slot writes over an arithmetic instance sequence. */
export interface LynxSetRunDelta {
	readonly op: 'set-run';
	readonly firstInstance: number;
	readonly stride: number;
	readonly slot: number;
	readonly values: readonly LynxDeltaValue[];
}

/** Instances are allocated in dense runs, so removal takes a run at a time. */
export interface LynxRemoveDelta {
	readonly op: 'remove';
	readonly firstInstance: number;
	readonly count: number;
}

/** Valid only where the range site owns every child of its parent node. */
export interface LynxClearDelta {
	readonly op: 'clear';
	readonly parent: LynxSlotAddress;
}

export interface LynxMoveDelta {
	readonly op: 'move';
	readonly instance: number;
	readonly parent: LynxSlotAddress;
	readonly before: LynxDeltaAnchor;
}

export interface LynxVisibilityDelta {
	readonly op: 'vis';
	readonly instance: number;
	readonly state: 'hidden' | 'visible';
}

/**
 * Plan #423 R-c: the keys of one host's spread bag that changed since the last
 * frame. `set` carries the new value, `remove` withdraws a data key or an event,
 * and `event` binds a background listener id. The receiver keeps the previous
 * bag, so it diffs nothing and needs no shape table.
 */
export interface LynxSpreadDelta {
	readonly op: 'spread';
	readonly instance: number;
	readonly node: number;
	readonly entries: readonly LynxSpreadEntry[];
}

export type LynxSpreadEntry =
	| { readonly name: string; readonly kind: 'set'; readonly value: unknown }
	| { readonly name: string; readonly kind: 'remove' }
	| {
			readonly name: string;
			readonly kind: 'event';
			readonly listener: number;
			readonly priority: 'default' | 'discrete' | 'continuous';
	  };

/** Logical host identity for the ref-bearing nodes of one dense instance run. */
export interface LynxRefRunDelta {
	readonly op: 'ref-run';
	readonly firstInstance: number;
	readonly firstId: number;
	readonly stride: number;
}

export type LynxDeltaOperation =
	| LynxRunDelta
	| LynxSetDelta
	| LynxSetRunDelta
	| LynxRemoveDelta
	| LynxClearDelta
	| LynxMoveDelta
	| LynxVisibilityDelta
	| LynxRefRunDelta
	| LynxSpreadDelta;

export interface LynxDeltaMessage {
	readonly version: typeof LYNX_DELTA_PROTOCOL_VERSION;
	readonly templates: readonly LynxDeltaTemplate[];
	readonly operations: readonly LynxDeltaOperation[];
}

export type LynxEncodedDeltaMessage = readonly unknown[];

/** One build-proven resident address assigned a page-local compact id. */
export interface LynxDeltaTemplate {
	readonly id: number;
	readonly address: UniversalHostProgramAddress;
}

function fail(message: string): never {
	throw new TypeError(`Invalid Lynx delta protocol message: ${message}.`);
}

function requireIndex(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0)
		fail(`${name} must be a non-negative integer`);
	return value as number;
}

function requirePositiveCount(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value) || (value as number) <= 0)
		fail(`${name} must be a positive integer`);
	return value as number;
}

/** A live instance. Handle 0 is reserved for the `END` anchor sentinel. */
function requireInstance(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value) || (value as number) <= END_INSTANCE)
		fail(`${name} must be a positive instance handle`);
	if ((value as number) > MAX_INSTANCE) fail(`${name} exceeds the instance handle range`);
	return value as number;
}

function requireAddress(value: LynxSlotAddress | undefined, name: string): LynxSlotAddress {
	if (value === null || typeof value !== 'object') fail(`${name} must be an instance/slot pair`);
	return {
		instance: requireInstance(value.instance, `${name} instance`),
		slot: requireIndex(value.slot, `${name} slot`),
	};
}

/**
 * The single definition of "what is a wire scalar", shared with every producer
 * that must decline rather than encode a structured value (the delta shadow).
 * One `typeof`, never a walk — a hostile getter is never reached.
 */
export function isLynxDeltaValue(value: unknown): value is LynxDeltaScalar {
	if (value === null) return true;
	const type = typeof value;
	return type === 'string' || type === 'boolean' || (type === 'number' && Number.isFinite(value));
}

function descriptorKind(value: unknown): 'worklet' | 'ref' | null {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
	const keys = Object.keys(value);
	if (keys.includes('_wkltId')) {
		if (!keys.every((key) => key === '_wkltId' || key === '_c')) return null;
		return typeof (value as { _wkltId?: unknown })._wkltId === 'string' ? 'worklet' : null;
	}
	if (keys.includes('_wvid')) {
		if (!keys.every((key) => key === '_wvid' || key === '_initValue')) return null;
		return typeof (value as { _wvid?: unknown })._wvid === 'string' ? 'ref' : null;
	}
	return null;
}

export function prepareLynxDeltaValue(value: unknown, name = 'value'): LynxDeltaValue {
	if (isLynxDeltaValue(value)) return value;
	if (value !== undefined && descriptorKind(value) === null) {
		fail(name + ' must be a finite scalar, direct worklet, ref, or undefined');
	}
	try {
		const isolated = decodeLynxTransportValue(
			encodeLynxTransportValue(value as UniversalSerializableValue),
		);
		if (isolated !== undefined && descriptorKind(isolated) === null)
			fail(name + ' descriptor is invalid');
		return isolated as UniversalSerializableValue;
	} catch (error) {
		if (
			error instanceof TypeError &&
			error.message.startsWith('Invalid Lynx delta protocol message:')
		)
			throw error;
		fail(name + ' is not clone-safe');
	}
}

function encodeValue(value: LynxDeltaValue, name: string): unknown {
	const prepared = prepareLynxDeltaValue(value, name);
	return isLynxDeltaValue(prepared) ? prepared : [encodeLynxTransportValue(prepared)];
}

export function decodeLynxDeltaValue(value: unknown, name = 'value'): LynxDeltaValue {
	if (isLynxDeltaValue(value)) return value;
	if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string') {
		fail(name + ' must be a scalar or escaped direct value');
	}
	let decoded: unknown;
	try {
		decoded = decodeLynxTransportValue(value[0]);
	} catch {
		fail(name + ' carries an invalid escaped value');
	}
	return prepareLynxDeltaValue(decoded, name);
}

function encodeAnchor(anchor: LynxDeltaAnchor, name: string): readonly [number, number] {
	if (anchor === null) return [END_INSTANCE, 0];
	const address = requireAddress(anchor, name);
	return [address.instance, address.slot];
}

function decodeAnchor(instance: unknown, slot: unknown, name: string): LynxDeltaAnchor {
	const handle = requireIndex(instance, `${name} instance`);
	const index = requireIndex(slot, `${name} slot`);
	if (handle === END_INSTANCE) {
		if (index !== 0) fail(`${name} must not carry a slot with the END sentinel`);
		return null;
	}
	if (handle > MAX_INSTANCE) fail(`${name} instance exceeds the instance handle range`);
	return { instance: handle, slot: index };
}

/** A spread data value: scalars inline, anything else as one escaped codec field. */
export function encodeLynxSpreadValue(value: unknown): unknown {
	return isLynxDeltaValue(value) ? value : [encodeLynxTransportValue(value as never)];
}

export function decodeLynxSpreadValue(value: unknown): unknown {
	if (isLynxDeltaValue(value)) return value;
	if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string') {
		fail('SPREAD value must be a scalar or escaped value');
	}
	return decodeLynxTransportValue(value[0]);
}

function spreadEventTag(priority: unknown): LynxSpreadTag {
	return priority === 'discrete'
		? LynxSpreadTag.EventDiscrete
		: priority === 'continuous'
			? LynxSpreadTag.EventContinuous
			: priority === 'default'
				? LynxSpreadTag.EventDefault
				: fail('SPREAD event priority is unsupported');
}

function pushFrame(target: unknown[], opcode: LynxDeltaOpcode, payload: readonly unknown[]): void {
	target.push(opcode, payload.length, ...payload);
}

export function encodeLynxDeltaMessage(
	operations: readonly LynxDeltaOperation[],
	templates: readonly LynxDeltaTemplate[] = [],
): LynxEncodedDeltaMessage {
	const encoded: unknown[] = [LYNX_DELTA_PROTOCOL_VERSION];
	for (const template of templates) {
		const module = template.address.module;
		if (typeof module !== 'string' || module.length === 0) fail('DEFINE module must be a string');
		pushFrame(encoded, LynxDeltaOpcode.Define, [
			requirePositiveCount(template.id, 'DEFINE template id'),
			module,
			requireIndex(template.address.index, 'DEFINE program index'),
		]);
	}
	for (const operation of operations) {
		switch (operation.op) {
			case 'run': {
				const parent = requireAddress(operation.parent, 'RUN parent site');
				const before = encodeAnchor(operation.before, 'RUN anchor');
				pushFrame(encoded, LynxDeltaOpcode.Run, [
					requireIndex(operation.templateId, 'RUN template id'),
					parent.instance,
					parent.slot,
					before[0],
					before[1],
					requireInstance(operation.firstInstance, 'RUN first instance'),
					requirePositiveCount(operation.count, 'RUN count'),
					...operation.values.map((value, index) => encodeValue(value, `RUN value ${index}`)),
				]);
				break;
			}
			case 'set':
				pushFrame(encoded, LynxDeltaOpcode.Set, [
					requireInstance(operation.instance, 'SET instance'),
					requireIndex(operation.slot, 'SET slot'),
					encodeValue(operation.value, 'SET value'),
				]);
				break;
			case 'set-run':
				if (operation.values.length === 0) fail('SET-RUN requires at least one value');
				if (
					operation.firstInstance + operation.stride * (operation.values.length - 1) >
					MAX_INSTANCE
				) {
					fail('SET-RUN exceeds the instance handle range');
				}
				pushFrame(encoded, LynxDeltaOpcode.SetRun, [
					requireInstance(operation.firstInstance, 'SET-RUN first instance'),
					requirePositiveCount(operation.stride, 'SET-RUN stride'),
					requireIndex(operation.slot, 'SET-RUN slot'),
					...operation.values.map((value, index) => encodeValue(value, `SET-RUN value ${index}`)),
				]);
				break;
			case 'remove':
				pushFrame(encoded, LynxDeltaOpcode.Remove, [
					requireInstance(operation.firstInstance, 'REMOVE first instance'),
					requirePositiveCount(operation.count, 'REMOVE count'),
				]);
				break;
			case 'clear': {
				const parent = requireAddress(operation.parent, 'CLEAR range site');
				pushFrame(encoded, LynxDeltaOpcode.Clear, [parent.instance, parent.slot]);
				break;
			}
			case 'move': {
				const parent = requireAddress(operation.parent, 'MOVE parent site');
				const before = encodeAnchor(operation.before, 'MOVE anchor');
				pushFrame(encoded, LynxDeltaOpcode.Move, [
					requireInstance(operation.instance, 'MOVE instance'),
					parent.instance,
					parent.slot,
					before[0],
					before[1],
				]);
				break;
			}
			case 'vis':
				if (operation.state !== 'hidden' && operation.state !== 'visible')
					fail('VIS state must be hidden or visible');
				pushFrame(encoded, LynxDeltaOpcode.Vis, [
					requireInstance(operation.instance, 'VIS instance'),
					operation.state === 'hidden' ? LynxVisibilityState.Hidden : LynxVisibilityState.Visible,
				]);
				break;
			case 'spread': {
				if (!LYNX_BLOCK_SPREADS) fail('SPREAD reached a bundle compiled without spread support');
				if (operation.entries.length === 0) fail('SPREAD requires at least one entry');
				const payload: unknown[] = [
					requireInstance(operation.instance, 'SPREAD instance'),
					requireIndex(operation.node, 'SPREAD node'),
				];
				for (const entry of operation.entries) {
					if (typeof entry.name !== 'string' || entry.name.length === 0) {
						fail('SPREAD entry name must be a non-empty string');
					}
					if (entry.kind === 'set') {
						payload.push(entry.name, LynxSpreadTag.Set, encodeLynxSpreadValue(entry.value));
					} else if (entry.kind === 'remove') {
						payload.push(entry.name, LynxSpreadTag.Remove, 0);
					} else {
						payload.push(
							entry.name,
							spreadEventTag(entry.priority),
							requirePositiveCount(entry.listener, 'SPREAD listener'),
						);
					}
				}
				pushFrame(encoded, LynxDeltaOpcode.Spread, payload);
				break;
			}
			case 'ref-run':
				if (LYNX_COMPILED_PROGRAM_HOST_REFS) {
					pushFrame(encoded, LynxDeltaOpcode.RefRun, [
						requireInstance(operation.firstInstance, 'REF-RUN first instance'),
						requireInstance(operation.firstId, 'REF-RUN first host id'),
						requirePositiveCount(operation.stride, 'REF-RUN stride'),
					]);
				} else {
					fail('REF-RUN reached a bundle compiled without host-ref support');
				}
				break;
		}
	}
	return encoded;
}

export function decodeLynxDeltaMessage(input: unknown): LynxDeltaMessage {
	if (!Array.isArray(input)) fail('the envelope must be an array');
	if (input[0] !== LYNX_DELTA_PROTOCOL_VERSION) fail('the protocol version is unsupported');

	const templates: LynxDeltaTemplate[] = [];
	const operations: LynxDeltaOperation[] = [];
	let cursor = 1;
	while (cursor < input.length) {
		const opcode = requirePositiveCount(input[cursor++], 'opcode');
		if (opcode > (LYNX_BLOCK_SPREADS ? LynxDeltaOpcode.Spread : LynxDeltaOpcode.SetRun)) {
			fail('opcode is outside the supported range');
		}
		const arity = requireIndex(input[cursor++], 'frame arity');
		const end = cursor + arity;
		if (end > input.length) fail('frame arity extends past the message');

		switch (opcode) {
			case LynxDeltaOpcode.Define: {
				if (arity !== 3) fail('DEFINE requires exactly three fields');
				const module = input[cursor + 1];
				if (typeof module !== 'string' || module.length === 0)
					fail('DEFINE module must be a string');
				templates.push({
					id: requirePositiveCount(input[cursor], 'DEFINE template id'),
					address: {
						module,
						index: requireIndex(input[cursor + 2], 'DEFINE program index'),
					},
				});
				break;
			}
			case LynxDeltaOpcode.Run: {
				if (arity < RUN_HEADER_FIELDS) fail('RUN requires seven header fields');
				operations.push({
					op: 'run',
					templateId: requireIndex(input[cursor], 'RUN template id'),
					parent: {
						instance: requireInstance(input[cursor + 1], 'RUN parent site instance'),
						slot: requireIndex(input[cursor + 2], 'RUN parent site slot'),
					},
					before: decodeAnchor(input[cursor + 3], input[cursor + 4], 'RUN anchor'),
					firstInstance: requireInstance(input[cursor + 5], 'RUN first instance'),
					count: requirePositiveCount(input[cursor + 6], 'RUN count'),
					values: input
						.slice(cursor + RUN_HEADER_FIELDS, end)
						.map((value, index) => decodeLynxDeltaValue(value, `RUN value ${index}`)),
				});
				break;
			}
			case LynxDeltaOpcode.Set:
				if (arity !== 3) fail('SET requires exactly three fields');
				operations.push({
					op: 'set',
					instance: requireInstance(input[cursor], 'SET instance'),
					slot: requireIndex(input[cursor + 1], 'SET slot'),
					value: decodeLynxDeltaValue(input[cursor + 2], 'SET value'),
				});
				break;
			case LynxDeltaOpcode.SetRun: {
				if (arity < 4) fail('SET-RUN requires three header fields and at least one value');
				const firstInstance = requireInstance(input[cursor], 'SET-RUN first instance');
				const stride = requirePositiveCount(input[cursor + 1], 'SET-RUN stride');
				const finalInstance = firstInstance + stride * (arity - 4);
				if (!Number.isSafeInteger(finalInstance) || finalInstance > MAX_INSTANCE) {
					fail('SET-RUN exceeds the instance handle range');
				}
				operations.push({
					op: 'set-run',
					firstInstance,
					stride,
					slot: requireIndex(input[cursor + 2], 'SET-RUN slot'),
					values: input
						.slice(cursor + 3, end)
						.map((value, index) => decodeLynxDeltaValue(value, `SET-RUN value ${index}`)),
				});
				break;
			}
			case LynxDeltaOpcode.Remove:
				if (arity !== 2) fail('REMOVE requires exactly two fields');
				operations.push({
					op: 'remove',
					firstInstance: requireInstance(input[cursor], 'REMOVE first instance'),
					count: requirePositiveCount(input[cursor + 1], 'REMOVE count'),
				});
				break;
			case LynxDeltaOpcode.Clear:
				if (arity !== 2) fail('CLEAR requires exactly two fields');
				operations.push({
					op: 'clear',
					parent: {
						instance: requireInstance(input[cursor], 'CLEAR range site instance'),
						slot: requireIndex(input[cursor + 1], 'CLEAR range site slot'),
					},
				});
				break;
			case LynxDeltaOpcode.Move:
				if (arity !== 5) fail('MOVE requires exactly five fields');
				operations.push({
					op: 'move',
					instance: requireInstance(input[cursor], 'MOVE instance'),
					parent: {
						instance: requireInstance(input[cursor + 1], 'MOVE parent site instance'),
						slot: requireIndex(input[cursor + 2], 'MOVE parent site slot'),
					},
					before: decodeAnchor(input[cursor + 3], input[cursor + 4], 'MOVE anchor'),
				});
				break;
			case LynxDeltaOpcode.Vis: {
				if (arity !== 2) fail('VIS requires exactly two fields');
				const instance = requireInstance(input[cursor], 'VIS instance');
				const state = input[cursor + 1];
				if (state !== LynxVisibilityState.Hidden && state !== LynxVisibilityState.Visible)
					fail('VIS state is unsupported');
				operations.push({
					op: 'vis',
					instance,
					state: state === LynxVisibilityState.Hidden ? 'hidden' : 'visible',
				});
				break;
			}
			case LynxDeltaOpcode.Spread: {
				if (arity < 5 || (arity - 2) % 3 !== 0) {
					fail('SPREAD requires an instance, a node, and whole entries');
				}
				const entries: LynxSpreadEntry[] = [];
				for (let at = cursor + 2; at < end; at += 3) {
					const name = input[at];
					if (typeof name !== 'string' || name.length === 0) {
						fail('SPREAD entry name must be a non-empty string');
					}
					const tag = input[at + 1];
					if (tag === LynxSpreadTag.Set) {
						entries.push({ name, kind: 'set', value: decodeLynxSpreadValue(input[at + 2]) });
					} else if (tag === LynxSpreadTag.Remove) {
						entries.push({ name, kind: 'remove' });
					} else if (
						tag === LynxSpreadTag.EventDefault ||
						tag === LynxSpreadTag.EventDiscrete ||
						tag === LynxSpreadTag.EventContinuous
					) {
						entries.push({
							name,
							kind: 'event',
							listener: requirePositiveCount(input[at + 2], 'SPREAD listener'),
							priority:
								tag === LynxSpreadTag.EventDiscrete
									? 'discrete'
									: tag === LynxSpreadTag.EventContinuous
										? 'continuous'
										: 'default',
						});
					} else {
						fail('SPREAD entry tag is unsupported');
					}
				}
				operations.push({
					op: 'spread',
					instance: requireInstance(input[cursor], 'SPREAD instance'),
					node: requireIndex(input[cursor + 1], 'SPREAD node'),
					entries,
				});
				break;
			}
			case LynxDeltaOpcode.RefRun:
				if (LYNX_COMPILED_PROGRAM_HOST_REFS) {
					if (arity !== 3) fail('REF-RUN requires exactly three fields');
					operations.push({
						op: 'ref-run',
						firstInstance: requireInstance(input[cursor], 'REF-RUN first instance'),
						firstId: requireInstance(input[cursor + 1], 'REF-RUN first host id'),
						stride: requirePositiveCount(input[cursor + 2], 'REF-RUN stride'),
					});
				} else {
					fail('REF-RUN reached a bundle compiled without host-ref support');
				}
				break;
		}
		cursor = end;
	}

	return { version: LYNX_DELTA_PROTOCOL_VERSION, templates, operations };
}
