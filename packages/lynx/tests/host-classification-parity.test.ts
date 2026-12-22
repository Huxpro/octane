// The compiler backend's host classification agrees with the run-time driver.
//
// `src/compiler/host-classification.ts` is the data the build-time lowering
// asks instead of constructing `createLynxClientDriver()`. Until the run-time
// driver reads that module itself there are two copies of the same tables, and
// a disagreement would paint a first screen from one classification and update
// it against the other. This classifies one corpus through both and requires
// equal answers. Once `core/client-driver.ts` imports the module, there is one
// copy and this test can be deleted.
import { describe, expect, it } from 'vitest';

import type { UniversalHostPropCodecContext } from 'octane/universal/native';

import {
	classifyLynxEventProp,
	classifyLynxHostPropEncoding,
	isLynxNativeResourceValue,
	LYNX_CONTINUOUS_EVENT_NAMES,
	LYNX_DISCRETE_EVENT_NAMES,
	LYNX_NEGOTIATED_HOST_CAPABILITY_NAMES,
	LYNX_STATIC_HOST_CAPABILITIES,
} from '../src/compiler/host-classification.js';
import { BUILD_TIME_LOWERING_DRIVER } from '../src/compiler/derive-program.js';
import { createLynxClientDriver, type LynxClientContainer } from '../src/core/client-driver.js';
import { createLynxNativeResource, isLynxNativeResource } from '../src/resource.js';

const driver = createLynxClientDriver();

const PREFIXES = ['bind', 'catch', 'capture-bind', 'capture-catch', 'global-bind'] as const;

/**
 * Native event names independent of the module's two priority tables, so a
 * name the driver promotes to discrete or continuous that this module leaves at
 * default is caught even though it is in neither of its lists.
 */
const OTHER_EVENT_NAMES = [
	// Every name the driver currently prioritizes, spelled here rather than read
	// from the module, so a name dropped from one of its tables is still asked.
	'blur',
	'change',
	'focus',
	'input',
	'layoutchange',
	'longpress',
	'longtap',
	'scroll',
	'tap',
	'touchend',
	'touchmove',
	'touchstart',
	'wheel',
	'animationend',
	'animationstart',
	'click',
	'confirm',
	'error',
	'keydown',
	'keyup',
	'load',
	'mousedown',
	'mousemove',
	'mouseup',
	'scrollend',
	'scrolltolower',
	'scrolltoupper',
	'touchcancel',
	'transitionend',
	'uiappear',
	'uidisappear',
	// Case is significant: the native name is matched as written.
	'Tap',
	'TAP',
	'Scroll',
];

const EVENT_NAMES = [
	...new Set([...LYNX_DISCRETE_EVENT_NAMES, ...LYNX_CONTINUOUS_EVENT_NAMES, ...OTHER_EVENT_NAMES]),
];

/** Prop names that are not background event props, each for a different reason. */
const NON_EVENT_PROPS = [
	'',
	'bind',
	'catch',
	'capture-bind',
	'global-bind',
	'bind-tap',
	'bindtap1',
	'bind_tap',
	'bindtap ',
	' bindtap',
	'xbindtap',
	'bindtapé',
	'capturebindtap',
	'global-catchtap',
	'capture-',
	'onTap',
	'onClick',
	'class',
	'className',
	'style',
	'id',
	'text',
	'value',
	'ref',
	'key',
	'children',
	'main-thread:bindtap',
	'main-thread:catchscroll',
	'main-thread:ref',
	'data-bindtap',
];

/** Longer than the native-events parse cache admits, so both paths of it run. */
const LONG_EVENT_PROP = `bind${'x'.repeat(200)}`;

const ALL_PROP_NAMES = [
	...PREFIXES.flatMap((prefix) => EVENT_NAMES.map((name) => `${prefix}${name}`)),
	...NON_EVENT_PROPS,
	LONG_EVENT_PROP,
];

describe('Lynx host classification parity with the run-time driver', () => {
	it('classifies every event prop name identically, including priority', () => {
		const classify = driver.events!.classify;
		for (const name of ALL_PROP_NAMES) {
			expect(classifyLynxEventProp(name), name).toEqual(classify(name));
		}
		// Asked twice, so a cached answer on either side is compared as well.
		for (const name of ALL_PROP_NAMES) {
			expect(classifyLynxEventProp(name), name).toEqual(classify(name));
		}
	});

	it('exercises every classification branch', () => {
		const priorities = new Set(
			ALL_PROP_NAMES.map((name) => classifyLynxEventProp(name)?.priority ?? null),
		);
		expect(priorities).toEqual(new Set(['discrete', 'continuous', 'default', null]));
	});

	it('claims the same static capabilities and negotiates the same ones', () => {
		const capabilities = driver.capabilities! as Readonly<Record<string, unknown>>;
		expect(Object.keys(capabilities).sort()).toEqual(
			[
				...Object.keys(LYNX_STATIC_HOST_CAPABILITIES),
				...LYNX_NEGOTIATED_HOST_CAPABILITY_NAMES,
			].sort(),
		);
		for (const [name, value] of Object.entries(LYNX_STATIC_HOST_CAPABILITIES)) {
			expect(capabilities[name], name).toBe(value);
		}
		// A driver built without a container negotiates nothing.
		for (const name of LYNX_NEGOTIATED_HOST_CAPABILITY_NAMES) {
			expect(capabilities[name], name).toBe(false);
			const descriptor = Object.getOwnPropertyDescriptor(capabilities, name);
			expect(typeof descriptor?.get, `${name} is negotiated`).toBe('function');
		}
		for (const name of Object.keys(LYNX_STATIC_HOST_CAPABILITIES)) {
			const descriptor = Object.getOwnPropertyDescriptor(capabilities, name);
			expect(descriptor?.get, `${name} is static`).toBeUndefined();
		}
	});

	it('recognizes the same native resource markers', () => {
		const values: unknown[] = [
			createLynxNativeResource('image'),
			createLynxNativeResource(0),
			createLynxNativeResource(-1),
			{ $$kind: 'octane.lynx.resource', id: 'plain' },
			{ $$kind: 'octane.lynx.resource', id: '' },
			{ $$kind: 'octane.lynx.resource', id: null },
			{ $$kind: 'octane.lynx.resource', id: {} },
			{ $$kind: 'octane.lynx.resource' },
			{ $$kind: 'octane.universal.resource', id: 1 },
			Object.assign([], { $$kind: 'octane.lynx.resource', id: 1 }),
			Object.create({ $$kind: 'octane.lynx.resource', id: 2 }),
			null,
			undefined,
			0,
			'octane.lynx.resource',
			() => {},
		];
		for (const value of values) {
			expect(isLynxNativeResourceValue(value)).toBe(isLynxNativeResource(value));
		}
		expect(values.filter(isLynxNativeResourceValue)).toHaveLength(5);
	});

	it('routes every prop value to the same encoding branch', () => {
		const encode = driver.props!.encode;
		const context = (name: string, value: unknown) =>
			({
				container: undefined as never,
				renderer: 'lynx',
				hostType: 'view',
				name,
				value,
				createResourceHandle: (id: string | number) => ({ id }) as never,
			}) as UniversalHostPropCodecContext<LynxClientContainer>;
		const driverBranch = (name: string, value: unknown) => {
			try {
				return encode(context(name, value)).kind;
			} catch (error) {
				// A non-worklet value under a `main-thread:` prop is refused by the
				// worklet codec, which is how the driver says it took that branch.
				expect(error).toBeInstanceOf(TypeError);
				return 'main-thread';
			}
		};
		const names = [
			...ALL_PROP_NAMES,
			'main-thread:bindtap',
			'main-thread:style',
			'main-thread:ref',
		];
		const values: unknown[] = [
			'text',
			7,
			true,
			{ nested: 1 },
			createLynxNativeResource('image'),
			// Not a compiler-transformed worklet, so the driver refuses it under a
			// `main-thread:` prop and passes it through anywhere else.
			function notAWorklet() {},
		];
		const seen = new Set<string>();
		for (const name of names) {
			for (const value of values) {
				const branch = classifyLynxHostPropEncoding(name, value);
				seen.add(branch);
				expect(branch, `${name} = ${JSON.stringify(value)}`).toBe(driverBranch(name, value));
			}
		}
		expect(seen).toEqual(new Set(['resource', 'main-thread', 'value']));
	});
});

// The classification functions agreeing is not enough: the build-time driver
// assembles its own `encode` from them, with one deliberate exception. Ask that
// driver itself, so a branch it gets wrong — a resource under an ordinary prop
// left as a value, a `main-thread:` prop sent through the resource path — is
// red even while every function it reads still agrees.
describe('the build-time lowering driver against the run-time driver', () => {
	const createResourceHandle = (id: string | number) => ({ handle: id }) as never;
	const context = <C>(name: string, value: unknown) =>
		({
			container: undefined as never,
			renderer: 'lynx',
			hostType: 'view',
			name,
			value,
			createResourceHandle,
		}) as UniversalHostPropCodecContext<C>;
	const resource = createLynxNativeResource('image');
	const values: unknown[] = ['text', 7, true, { nested: 1 }, resource, function notAWorklet() {}];

	it('encodes every ordinary prop exactly as the run-time driver does', () => {
		const runtime = driver.props!.encode;
		const buildTime = BUILD_TIME_LOWERING_DRIVER.props!.encode;
		const kinds = new Set<string>();
		for (const name of ALL_PROP_NAMES) {
			if (name.startsWith('main-thread:')) continue;
			for (const value of values) {
				const encoded = buildTime(context<never>(name, value));
				kinds.add(encoded.kind);
				expect(encoded, `${name} = ${String(value)}`).toEqual(
					runtime(context<LynxClientContainer>(name, value)),
				);
			}
		}
		expect(kinds).toEqual(new Set(['resource', 'value']));
	});

	it('keeps every `main-thread:` prop as its own value, resources included', () => {
		const buildTime = BUILD_TIME_LOWERING_DRIVER.props!.encode;
		for (const name of ['main-thread:bindtap', 'main-thread:style', 'main-thread:ref']) {
			for (const value of values) {
				const encoded = buildTime(context<never>(name, value));
				expect(encoded.kind, name).toBe('value');
				expect((encoded as { value: unknown }).value, name).toBe(value);
			}
		}
	});

	it('classifies events with the run-time driver', () => {
		const classify = BUILD_TIME_LOWERING_DRIVER.events!.classify;
		for (const name of ALL_PROP_NAMES) {
			expect(classify(name), name).toEqual(driver.events!.classify(name));
		}
	});

	it('claims the run-time capabilities, with only template program mount forced on', () => {
		const runtime = driver.capabilities! as Readonly<Record<string, unknown>>;
		const buildTime = BUILD_TIME_LOWERING_DRIVER.capabilities! as Readonly<Record<string, unknown>>;
		expect(Object.keys(buildTime).sort()).toEqual(Object.keys(runtime).sort());
		for (const name of Object.keys(runtime)) {
			expect(buildTime[name], name).toBe(name === 'templateProgramMount' ? true : runtime[name]);
		}
	});
});
