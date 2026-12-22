/**
 * The Lynx host's prop and event classification, as data a build can read
 * without loading the renderer.
 *
 * ## Why this exists
 *
 * `derive-program.ts` lowers a plan at build time through the same
 * `octane/universal/template-program` functions the run-time lowering calls, and
 * those functions ask a renderer driver three questions: which capabilities the
 * host claims, whether a prop name is an event and at what dispatch priority,
 * and how a prop value is encoded. Until now the build answered them by
 * constructing `createLynxClientDriver()` — the run-time driver, with its
 * container state, portal and attachment machinery and transport hooks — only to
 * read back three answers that are pure functions of a name or a value.
 *
 * This module is those answers and nothing else. It imports no renderer code (a
 * type-only import is erased), so the compiler backend no longer constructs the
 * run-time driver, and that driver can be replaced or removed without the build
 * moving. The backend does still import from `src/core/`: the renderer id from
 * `protocol.ts` and the event-prop parsers from `native-events.ts`.
 *
 * ## The drift this trades, and what guards it
 *
 * The run-time driver in `core/client-driver.ts` still carries its own copy of
 * the same tables until it is switched to read this module. Between the two
 * steps there are two copies, and a disagreement would paint a first screen from
 * one classification and update it against the other.
 * `tests/host-classification-parity.test.ts` classifies one corpus of prop names,
 * event names, and prop values through both and requires equal answers, so the
 * window is a gate rather than a hope. Once the driver imports this module the
 * parity test has nothing left to compare and can go.
 *
 * Every value here is copied from `core/client-driver.ts`,
 * `core/native-events.ts`, and `resource.ts` without reinterpretation. A change
 * belongs in both places until the driver reads it from here.
 */

import type { UniversalEventPriority } from 'octane/universal/native';

/**
 * The native event names a Lynx host dispatches as discrete input: a tap, a
 * keystroke, a focus change. Updates they schedule flush at the highest
 * priority, matching what a user expects from a direct action.
 */
export const LYNX_DISCRETE_EVENT_NAMES: readonly string[] = Object.freeze([
	'blur',
	'change',
	'focus',
	'input',
	'longpress',
	'longtap',
	'tap',
	'touchend',
	'touchstart',
]);

/** The native event names a Lynx host dispatches as a continuous stream. */
export const LYNX_CONTINUOUS_EVENT_NAMES: readonly string[] = Object.freeze([
	'layoutchange',
	'scroll',
	'touchmove',
	'wheel',
]);

const DISCRETE_EVENTS: ReadonlySet<string> = new Set(LYNX_DISCRETE_EVENT_NAMES);
const CONTINUOUS_EVENTS: ReadonlySet<string> = new Set(LYNX_CONTINUOUS_EVENT_NAMES);

/**
 * A background-thread Lynx event prop: an Element PAPI prefix followed by the
 * native event name. Identical to `EVENT_PROP` in `core/native-events.ts`.
 */
const LYNX_EVENT_PROP = /^(capture-bind|capture-catch|global-bind|bind|catch)([A-Za-z]+)$/;

/** What the lowering records for a prop it classifies as an event. */
export interface LynxEventClassification {
	readonly type: string;
	readonly priority: UniversalEventPriority;
}

/**
 * Whether `name` is a Lynx event prop, and the priority its dispatch runs at.
 *
 * `null` means the prop is an ordinary host prop. A `main-thread:` event prop is
 * not an event here: it carries a worklet that runs on the main thread, so the
 * background lowering treats it as a value and the worklet machinery owns it.
 *
 * Not memoized: the encoder that asks this caches its own answers per name, and
 * a build classifies each authored prop name a handful of times.
 */
export function classifyLynxEventProp(name: string): LynxEventClassification | null {
	if (typeof name !== 'string') return null;
	const match = LYNX_EVENT_PROP.exec(name);
	if (match === null) return null;
	const nativeName = match[2]!;
	return {
		type: name,
		priority: DISCRETE_EVENTS.has(nativeName)
			? 'discrete'
			: CONTINUOUS_EVENTS.has(nativeName)
				? 'continuous'
				: 'default',
	};
}

/**
 * The capabilities the Lynx host claims whatever main thread it is mounted on.
 *
 * The run-time driver also reports a set of capabilities negotiated with the
 * main thread at mount; those are not data and are not here. A caller with no
 * main thread to negotiate with states its own answers for them.
 */
export const LYNX_STATIC_HOST_CAPABILITIES = Object.freeze({
	text: 'host' as const,
	visibility: true,
	stableStaticHostProps: true,
	collapsedTemplateMount: true,
	publicInstanceAnnouncements: true,
});

/**
 * The capabilities a run-time driver negotiates with the main thread at mount.
 * A driver built without a container reports each of them as `false`.
 */
export const LYNX_NEGOTIATED_HOST_CAPABILITY_NAMES: readonly string[] = Object.freeze([
	'templateMount',
	'templateProgramMount',
	'templateProgramRuns',
	'deferredTemplateProgramRuns',
	'addressedProgramRuns',
	'programManifests',
	'teardownRuns',
	'lazyPublicInstances',
]);

/** How the Lynx host encodes one prop value before it crosses threads. */
export type LynxHostPropEncoding =
	/** An application-owned native resource, replaced by a root-scoped handle. */
	| 'resource'
	/** A `main-thread:` worklet prop, sent as its transport descriptor. */
	| 'main-thread'
	/** Everything else, cloned under the wire value contract. */
	| 'value';

/**
 * Which encoding the Lynx host applies to `value` under prop `name`.
 *
 * Order matters and matches the run-time driver: a native resource is a
 * resource whatever prop carries it, and `main-thread:ref` is an ordinary value
 * (the ref machinery, not the worklet codec, owns it).
 */
export function classifyLynxHostPropEncoding(name: string, value: unknown): LynxHostPropEncoding {
	if (isLynxNativeResourceValue(value)) return 'resource';
	if (name.startsWith('main-thread:') && name !== 'main-thread:ref') return 'main-thread';
	return 'value';
}

/**
 * Whether `value` is a Lynx native resource marker. Identical to
 * `isLynxNativeResource` in `resource.ts`, which is application-facing code this
 * module does not import.
 */
export function isLynxNativeResourceValue(
	value: unknown,
): value is { readonly $$kind: 'octane.lynx.resource'; readonly id: string | number } {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const candidate = value as { readonly $$kind?: unknown; readonly id?: unknown };
	return (
		candidate.$$kind === 'octane.lynx.resource' &&
		((typeof candidate.id === 'string' && candidate.id !== '') || typeof candidate.id === 'number')
	);
}
