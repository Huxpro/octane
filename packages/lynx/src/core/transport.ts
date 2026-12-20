declare const __OCTANE_LYNX_DEVELOPMENT__: boolean | undefined;

import {
	UNIVERSAL_TRANSPORT_PROTOCOL_VERSION,
	type UniversalAsyncCommitTransport,
	type UniversalAsyncPreparedHostBatch,
	type UniversalHostBatch,
	type UniversalHostCommand,
	type UniversalHostProgramManifest,
	type UniversalHostTemplateProgram,
	type UniversalHostTemplateProgramValue,
	type UniversalRoot,
	type UniversalTransportAcknowledgement,
	type UniversalEventPriority,
	type UniversalTransportEventDelivery,
	type UniversalTransportIdentity,
	type UniversalSerializableValue,
} from 'octane/universal/native';
import { LYNX_PROFILE, lynxWireProfile, profileOutboundMessage } from './profiling.js';
import { producedRunProgram, promoteProducedProgramManifest } from './run-program.js';
import {
	acceptLynxTransportFrame,
	createLynxTransportFrameState,
	decodeLynxTransportValue,
	encodeLynxTransportValue,
	frameLynxTransportValue,
	type LynxStructuredValue,
} from './transport-codec.js';
import { createLynxDeltaShadow, type LynxPreparedDeltaShadow } from './delta-shadow.js';
import {
	decodeLynxTransportValue,
	encodeLynxTransportValue,
	type LynxStructuredValue,
} from './transport-codec.js';
import {
	applyLynxHostAttachments,
	hasLynxCompactHandleSegment,
	invalidateLynxClientContainer,
	isLynxClientEventTarget,
	prepareLynxCompactHandleDeltas,
	prepareLynxHandleDeltas,
	setLynxClientCapabilities,
	setLynxClientProgramManifests,
	type LynxClientContainer,
} from './client-driver.js';
import {
	LYNX_ANNOUNCED_PUBLIC_INSTANCES,
	LYNX_BACKGROUND_TO_MAIN_EVENT,
	LYNX_COMPACT_ACKNOWLEDGEMENT,
	LYNX_FIRST_TREE_PROGRAM_MANIFEST_READY_REQUEST_BASE,
	LYNX_DEFERRED_TEMPLATE_RUN_READY_REQUEST_BASE,
	LYNX_LAZY_PUBLIC_INSTANCES,
	LYNX_MAIN_TO_BACKGROUND_EVENT,
	LYNX_READY_ANNOUNCEMENT_REQUEST,
	LYNX_TRANSPORT_PROTOCOL_VERSION,
	LYNX_TRANSPORT_RENDERER,
	countLynxCompactAcknowledgementHosts,
	sameLynxTransportIdentity,
	selfCheckLynxBackgroundOutboundMessage,
	validateLynxBackgroundInboundMessage,
	validateLynxBackgroundOutboundMessage,
	type LynxValidationMode,
	resolveLynxValidationMode,
	type LynxBackgroundInboundMessage,
	type LynxBackgroundFunctionWireDescriptor,
	type LynxCallBackgroundMessage,
	type LynxCallMainErrorMessage,
	type LynxCallMainResultMessage,
	type LynxContextProxy,
	type LynxContextProxyEvent,
	type LynxDisposeAcknowledgement,
	type LynxDisposeRetryMessage,
	type LynxHostAttachmentMessage,
	type LynxHostFaultMessage,
	type LynxMainReadyReply,
	type LynxMainReadyRequest,
	type LynxMainThreadCapabilities,
	type LynxMainThreadWorkletWireDescriptor,
	type LynxTransportCommitMessage,
	type LynxTransportAcknowledgement,
} from './protocol.js';
import type { LynxBackgroundNativeEventDelivery } from './native-event-receiver.js';
import {
	isLynxMainThreadWorkletDescriptor,
	isolateLynxWorkletValue,
} from './transport-thread-function-feature.js';
import type { LynxWorkletValue } from './worklets.js';

export interface LynxBackgroundTransportOptions {
	readonly onDiagnostic?: (error: Error) => void;
	/** How much of an inbound message to re-derive. Defaults to `checked`. */
	readonly validation?: LynxValidationMode;
	/** Page-lifetime tombstone checked after receiver attachment and before readiness. */
	readonly isPageDestroyed?: () => boolean;
	/** Transactionally bind renderer-local worklet handles at the complete-batch boundary. */
	readonly prepareWorkletBatch?: (batch: UniversalHostBatch) => UniversalHostBatch;
	/** Release or publish background execution lifetimes at the host acceptance boundary. */
	readonly onWorkletBatchAccepted?: (batch: UniversalHostBatch) => void;
	readonly onWorkletBatchRejected?: (batch: UniversalHostBatch) => void;
	readonly executeBackgroundFunction?: (
		fn: LynxBackgroundFunctionWireDescriptor,
		args: readonly UniversalSerializableValue[],
	) => unknown;
}

interface FirstTreeProgramPromotion {
	readonly manifest: UniversalHostProgramManifest;
	readonly program: UniversalHostTemplateProgram;
	readonly firstId: number;
	readonly lastId: number;
	readonly width: number;
	readonly stride: number;
	readonly eventCount: number;
	readonly hasMainThreadBindings: boolean;
	values: UniversalHostTemplateProgramValue[] | null;
	readonly compactIndices: number[];
	creates: number;
	events: number;
	inserts: number;
	rootInserts: number;
}

/**
 * Replace the first background description with the resident command its
 * manifest already proves (issue #287, deletion slice). When main painted no
 * first tree, native-list roots become deferred declarations instead of eager
 * cell creation.
 *
 * This runs only after the correlated ready reply advertised the proof rung.
 * The in-memory expanded batch remains the acknowledgement/worklet fallback;
 * only this fresh wire view drops commands. A shape outside the exact producer
 * invariant returns the original batch, so the existing comparator and repair
 * path remain authoritative rather than approximating a compact encoding.
 */
function compactFirstTreeProgramBatch(
	batch: UniversalHostBatch,
	deferListItems: boolean,
): UniversalHostBatch {
	const manifests = batch.programs;
	if (manifests === undefined || manifests.length === 0) return batch;
	const decline = (reason: string): UniversalHostBatch => {
		if (LYNX_PROFILE) lynxWireProfile().firstTreeProgramCompactionFallback = reason;
		return batch;
	};
	const promotions: FirstTreeProgramPromotion[] = [];
	for (const manifest of manifests) {
		const program = producedRunProgram(manifest);
		if (program === undefined) return decline('producer program unavailable');
		const width = program.nodes.length;
		if (width === 0) return decline('empty program layout');
		if (manifest.before !== null) return decline('program layout has a before sibling');
		let mainThreadSlots: Set<number> | null = null;
		for (const node of program.nodes) {
			for (const name of Object.keys(node.props)) {
				if (name.startsWith('main-thread:')) return decline('static main-thread state');
			}
			for (const binding of node.bindings ?? []) {
				if (!binding.name.startsWith('main-thread:')) continue;
				if (
					binding.name === 'main-thread:ref' ||
					mainThreadSlots?.has(binding.valueIndex) === true
				) {
					return decline('ambiguous main-thread state');
				}
				(mainThreadSlots ??= new Set()).add(binding.valueIndex);
			}
		}
		const lastId = manifest.firstId + (manifest.count - 1) * manifest.stride + width - 1;
		if (!Number.isSafeInteger(lastId)) return decline('host range overflow');
		const previous = promotions[promotions.length - 1];
		if (previous !== undefined && manifest.firstId <= previous.lastId) {
			return decline('overlapping program ranges');
		}
		promotions.push({
			manifest,
			program,
			firstId: manifest.firstId,
			lastId,
			width,
			stride: manifest.stride,
			eventCount: program.events.length,
			hasMainThreadBindings: mainThreadSlots !== null,
			values: null,
			compactIndices: [],
			creates: 0,
			events: 0,
			inserts: 0,
			rootInserts: 0,
		});
	}
	const promotionFor = (id: number): FirstTreeProgramPromotion | undefined => {
		let low = 0;
		let high = promotions.length - 1;
		while (low <= high) {
			const middle = (low + high) >>> 1;
			const candidate = promotions[middle]!;
			if (id < candidate.firstId) high = middle - 1;
			else if (id > candidate.lastId) low = middle + 1;
			else {
				const within = id - candidate.firstId;
				return within % candidate.stride < candidate.width ? candidate : undefined;
			}
		}
		return undefined;
	};
	const compact: (UniversalHostCommand | null)[] = [];
	for (const command of batch.commands) {
		let promotion: FirstTreeProgramPromotion | undefined;
		if ('id' in command) promotion = promotionFor(command.id);
		else if ('firstId' in command) promotion = promotionFor(command.firstId);
		else if (command.op === 'mount-template') {
			if (command.nodes.some((node) => promotionFor(node.id) !== undefined)) {
				return decline('overlapping template command');
			}
		}
		if (promotion === undefined) {
			compact.push(command);
			continue;
		}
		if (command.op === 'create') {
			promotion.creates++;
			const relative = command.id - promotion.firstId;
			const instance = Math.floor(relative / promotion.stride);
			const descriptor = promotion.program.nodes[relative % promotion.stride]!;
			if (command.type !== descriptor.type) return decline('host type mismatch');
			if (promotion.hasMainThreadBindings) {
				const valueCount = promotion.manifest.values.length / promotion.manifest.count;
				for (const binding of descriptor.bindings ?? []) {
					if (!binding.name.startsWith('main-thread:')) continue;
					if (!Object.prototype.hasOwnProperty.call(command.props, binding.name)) {
						return decline('main-thread value unavailable');
					}
					(promotion.values ??= [...promotion.manifest.values])[
						instance * valueCount + binding.valueIndex
					] = command.props[binding.name] as UniversalHostTemplateProgramValue;
				}
			}
			continue;
		}
		if (command.op === 'event') {
			promotion.events++;
			continue;
		}
		if (command.op === 'insert') {
			promotion.inserts++;
			const relative = command.id - promotion.firstId;
			if (relative % promotion.stride === 0) {
				promotion.rootInserts++;
				if (
					command.parent !== promotion.manifest.parent ||
					command.before !== promotion.manifest.before
				) {
					return decline('program placement mismatch');
				}
				const instance = relative / promotion.stride;
				if (instance !== promotion.rootInserts - 1) {
					return decline('out-of-order program placement');
				}
				if (instance === 0) {
					promotion.compactIndices.push(compact.length);
					compact.push(null);
				}
			}
			continue;
		}
		// Public-instance, lifecycle, visibility, mutation, teardown, and an
		// already-compact overlapping command all need ordering or state the
		// manifest does not certify. Keep the complete legacy batch for them.
		return decline('overlapping stateful command');
	}
	for (const promotion of promotions) {
		const instances = promotion.manifest.count;
		if (
			promotion.creates !== instances * promotion.width ||
			promotion.inserts !== instances * promotion.width ||
			promotion.events !== instances * promotion.eventCount ||
			promotion.rootInserts !== instances ||
			promotion.compactIndices.length !== 1
		) {
			return decline('incomplete program description');
		}
		const values = promotion.values ?? promotion.manifest.values;
		const promoted = promoteProducedProgramManifest(promotion.manifest, values, {
			firstId: promotion.firstId,
			...(deferListItems && promotion.program.nodes[0]?.type === 'list-item'
				? { deferred: true as const }
				: promotion.stride === promotion.width
					? null
					: { stride: promotion.stride }),
			firstListenerId: promotion.manifest.firstListenerId,
			count: instances,
		});
		if (promoted === null) return decline('producer program unavailable');
		compact[promotion.compactIndices[0]!] = promoted.command;
	}
	if (LYNX_PROFILE) lynxWireProfile().firstTreeProgramCompactions++;
	return Object.freeze({
		renderer: batch.renderer,
		version: batch.version,
		commands: Object.freeze(compact as UniversalHostCommand[]),
	});
}

export interface LynxThreadCall<Result = UniversalSerializableValue> {
	readonly promise: Promise<Result>;
	cancel(reason?: unknown): void;
}

export interface LynxBackgroundTransport extends UniversalAsyncCommitTransport<LynxClientContainer> {
	readonly mode: 'async';
	readonly ready: Promise<void>;
	bindRoot(root: Pick<UniversalRoot, 'dispatchTransportEvent'>): void;
	/** Deliver one native propagation path received on the background thread. */
	dispatchNativeEventBatch(deliveries: readonly LynxBackgroundNativeEventDelivery[]): void;
	/** Bind logical background cleanup to the native page lifetime broadcast. */
	bindPageDestroy(handler: () => void | Promise<void>): void;
	acceptedIdentity(): UniversalTransportIdentity | null;
	/**
	 * Root this transport serves, known from its first commit — before any
	 * acknowledgement, and therefore before main can install a native token.
	 */
	ownedRoot(): number | null;
	/** Cancel commits that have not crossed the readiness/send boundary. */
	cancelPendingBeforeReady(reason?: unknown): Promise<boolean>;
	/** Internal facade state used to classify teardown without probing the host. */
	preparationCount(): number;
	closedReason(): Error | null;
	enableLogicalTeardown(): void;
	dispose(): Promise<void>;
	callMain(
		worklet: LynxMainThreadWorkletWireDescriptor,
		args: readonly UniversalSerializableValue[],
	): LynxThreadCall;
	close(reason?: unknown): void;
	diagnostics(): readonly Error[];
}

interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly settled: boolean;
	resolve(value: T): void;
	reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
	let resolvePromise!: (value: T) => void;
	let rejectPromise!: (error: unknown) => void;
	let settled = false;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		get settled() {
			return settled;
		},
		resolve(value) {
			if (settled) return;
			settled = true;
			resolvePromise(value);
		},
		reject(error) {
			if (settled) return;
			settled = true;
			rejectPromise(error);
		},
	};
}

interface PreparedTokenState {
	status: 'prepared' | 'applying' | 'settled' | 'aborted';
	entry: PendingCommit | null;
}

interface PendingCommit {
	readonly identity: UniversalTransportIdentity;
	readonly batch: UniversalHostBatch;
	/** Wire-equivalent declaration semantics used only to validate a full ACK. */
	acknowledgementBatch: UniversalHostBatch | null;
	readonly acknowledge: (message: UniversalTransportAcknowledgement) => void;
	readonly deferred: Deferred<void>;
	readonly token: PreparedTokenState;
	state: 'waiting-ready' | 'sent' | 'acknowledged';
	compactRequested: boolean;
	firstTreeProgramCompactRequested: boolean;
	incrementalCompactRequested: boolean;
	compactHostCount: number | null;
	abortRequested: boolean;
	deferredResponse: CommitSettlement | null;
	readonly deltaShadow: LynxPreparedDeltaShadow | null;
}

type CommitSettlement = Extract<
	LynxBackgroundInboundMessage,
	{ readonly type: 'complete' | 'reject' | 'fault' }
>;

interface PendingMainThreadCall {
	readonly call: number;
	readonly worklet: LynxMainThreadWorkletWireDescriptor;
	readonly args: readonly UniversalSerializableValue[];
	readonly deferred: Deferred<UniversalSerializableValue>;
	identity: UniversalTransportIdentity | null;
	state: 'queued' | 'sent';
}

interface RunningBackgroundCall {
	readonly identity: UniversalTransportIdentity;
	cancelled: boolean;
}

let NEXT_READY_REQUEST = 1;
const READINESS_SIGNAL_DELAY_MS = 16;
const MAX_DISPOSE_ATTEMPTS = 3;
const MAX_QUEUED_THREAD_CALLS = 128;

function isRootIndependentDataMessage(value: unknown): boolean {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	try {
		const descriptor = Object.getOwnPropertyDescriptor(value, 'type');
		return (
			descriptor !== undefined &&
			Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
			(descriptor.value === 'page-data' || descriptor.value === 'global-props')
		);
	} catch {
		return false;
	}
}

function errorFrom(value: unknown, fallback: string): Error {
	if (value instanceof Error) return value;
	return new Error(value === undefined ? fallback : String(value));
}

function remoteError(error: { readonly name: string; readonly message: string }): Error {
	const result = new Error(error.message);
	result.name = error.name;
	return result;
}

function frozenIdentity(identity: UniversalTransportIdentity): UniversalTransportIdentity {
	return Object.freeze({
		protocol: identity.protocol,
		renderer: identity.renderer,
		root: identity.root,
		version: identity.version,
	});
}

function isLogicalTeardownBatch(batch: UniversalHostBatch): boolean {
	if (batch.commands.length === 0) return false;
	for (const command of batch.commands) {
		if (command.op === 'remove' || command.op === 'destroy') continue;
		if (
			(command.op === 'event' || command.op === 'lifecycle' || command.op === 'local-callback') &&
			command.listener === null
		) {
			continue;
		}
		return false;
	}
	return true;
}

export function createLynxBackgroundTransport(
	context: LynxContextProxy,
	container: LynxClientContainer,
	options: LynxBackgroundTransportOptions = {},
): LynxBackgroundTransport {
	if (UNIVERSAL_TRANSPORT_PROTOCOL_VERSION !== LYNX_TRANSPORT_PROTOCOL_VERSION) {
		throw new Error(
			typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
				? 'Octane Lynx transport protocol does not match the universal runtime.'
				: 'Octane Lynx OL190',
		);
	}
	if (
		context === null ||
		typeof context !== 'object' ||
		typeof context.dispatchEvent !== 'function' ||
		typeof context.addEventListener !== 'function' ||
		typeof context.removeEventListener !== 'function'
	) {
		throw new TypeError(
			typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
				? 'Octane Lynx background transport requires ContextProxy dispatchEvent/addEventListener/removeEventListener.'
				: 'Octane Lynx OL191',
		);
	}
	if (container.renderer !== LYNX_TRANSPORT_RENDERER) {
		throw new Error(
			typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
				? 'Octane Lynx background transport received a foreign client container.'
				: 'Octane Lynx OL192',
		);
	}

	const validation = resolveLynxValidationMode(options.validation);

	const reported: Error[] = [];
	const pending = new Map<number, PendingCommit>();
	const pendingMainCalls = new Map<number, PendingMainThreadCall>();
	const runningBackgroundCalls = new Map<number, RunningBackgroundCall>();
	// The readiness ladder is cumulative: announcing at a rung declares readiness
	// for every rung below it, because a main thread that understands the newest
	// request shape necessarily understands the older ones. Upstream announces at
	// `LYNX_TEARDOWN_RUN_READY_REQUEST_BASE`; deferred template runs sit one rung
	// above that (issue #227), so announcing here subsumes the teardown rung
	// rather than skipping it. First-tree presence sits one rung above again
	// (issue #231): this background reads the painted first screen as a fact, so
	// it says so and is spared a description proportional to the painted page.
	// Addressed program runs sit one rung above that (issue #246): this
	// background can read a reply that says the peer resolves a named program,
	// and stops shipping a descriptor it already holds a copy of.
	const readyRequest = LYNX_FIRST_TREE_PROGRAM_MANIFEST_READY_REQUEST_BASE + NEXT_READY_REQUEST++;
	if (!Number.isSafeInteger(readyRequest)) {
		throw new Error(
			typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
				? 'Octane Lynx capability-ready request identities are exhausted.'
				: 'Octane Lynx OL193',
		);
	}
	const readinessRequest: LynxMainReadyRequest = Object.freeze({
		protocol: LYNX_TRANSPORT_PROTOCOL_VERSION,
		renderer: LYNX_TRANSPORT_RENDERER,
		type: 'main-ready-request',
		request: readyRequest,
	});
	const readyDeferred = createDeferred<void>();
	// A transport can be synchronously closed before a root observes `ready`.
	void readyDeferred.promise.catch(() => {});
	let accepted: UniversalTransportIdentity | null = null;
	let boundRoot: Pick<UniversalRoot, 'dispatchTransportEvent'> | null = null;
	let closedError: Error | null = null;
	let transportRoot: number | null = null;
	let readyReceived = false;
	let compactAcknowledgements = false;
	let lazyPublicInstances = false;
	let firstTreeProgramManifests = false;
	let initialAddressedProgramManifests = false;
	let programManifestBatchPrepared = false;
	let postFirstTreeLazyPublicInstances = false;
	let deferredFirstTreeCapabilities: LynxMainThreadCapabilities | undefined;
	let readinessSignal: ReturnType<typeof setTimeout> | null = null;
	let disposeDeferred: Deferred<void> | null = null;
	let disposeIdentity: UniversalTransportIdentity | null = null;
	let disposeAttempts = 0;
	let disposeRetryQueued = false;
	let dispatchingCommit: PendingCommit | null = null;
	let terminalDisposeIdentity: UniversalTransportIdentity | null = null;
	let terminalDisposeAttempts = 0;
	let terminalDisposeRetryQueued = false;
	let receiverAttached = false;
	let publishingAcknowledgement = false;
	let drainingMainThreadCalls = false;
	let mainThreadCallsNeedDrain = false;
	let preparationCount = 0;
	let logicalTeardownEnabled = false;
	let nextThreadCall = 1;
	let lastBackgroundCall = 0;
	let pageDestroyReceived = false;
	let pageDestroyHandler: (() => void | Promise<void>) | null = null;
	let pageDestroyHandlerInvoked = false;
	let nextFrameSequence = 1;
	const inboundFrames = createLynxTransportFrameState();
	const finalizedWorkletBatches = new WeakSet<object>();
	const deltaShadow = LYNX_PROFILE ? createLynxDeltaShadow() : null;

	const report = (
		error: unknown,
		fallback = typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
			? 'Octane Lynx transport protocol error.'
			: 'Octane Lynx OL194',
	) => {
		const normalized = errorFrom(error, fallback);
		reported.push(normalized);
		try {
			options.onDiagnostic?.(normalized);
		} catch (diagnosticError) {
			reported.push(
				errorFrom(
					diagnosticError,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx diagnostic callback failed.'
						: 'Octane Lynx OL195',
				),
			);
		}
		return normalized;
	};

	const finalizeWorkletBatch = (batch: UniversalHostBatch, acceptedByHost: boolean): void => {
		if (finalizedWorkletBatches.has(batch)) return;
		finalizedWorkletBatches.add(batch);
		try {
			(acceptedByHost ? options.onWorkletBatchAccepted : options.onWorkletBatchRejected)?.(batch);
		} catch (error) {
			report(
				error,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx could not finalize background worklet lifetimes.'
					: 'Octane Lynx OL196',
			);
		}
	};
	const reportEncodingDiagnostic = (error: Error): void => {
		report(error);
	};

	const reportEncodingDiagnostic = (error: Error): void => {
		report(error);
	};

	const dispatch = (message: Parameters<typeof validateLynxBackgroundOutboundMessage>[0]) => {
		if (closedError !== null) throw closedError;
		if (LYNX_PROFILE) {
			const profile = lynxWireProfile();
			const startedSelfCheck = performance.now();
			const validated = selfCheckLynxBackgroundOutboundMessage(message, producedRunProgram);
			const startedEncode = performance.now();
			const encoded = encodeLynxTransportValue(validated, reportEncodingDiagnostic);
			const startedDispatch = performance.now();
			const frames = frameLynxTransportValue(encoded, nextFrameSequence++);
			for (const data of frames) {
				context.dispatchEvent({ type: LYNX_BACKGROUND_TO_MAIN_EVENT, data });
			}
			profile.dispatchMs += performance.now() - startedDispatch;
			profile.encodeMs += startedDispatch - startedEncode;
			profile.selfcheckMs += startedEncode - startedSelfCheck;
			profileOutboundMessage(profile, message, encoded);
			return;
		}
		const validated = selfCheckLynxBackgroundOutboundMessage(message, producedRunProgram);
		const encoded = encodeLynxTransportValue(validated, reportEncodingDiagnostic);
		const frames = frameLynxTransportValue(encoded, nextFrameSequence++);
		for (const data of frames) {
			context.dispatchEvent({ type: LYNX_BACKGROUND_TO_MAIN_EVENT, data });
		}
	};

	const wireError = (value: unknown, fallback: string) => {
		const error = errorFrom(value, fallback);
		return Object.freeze({
			name: error.name.length === 0 ? 'Error' : error.name,
			message: error.message,
		});
	};

	const callIdentityMatches = (
		identity: UniversalTransportIdentity | null,
		message: UniversalTransportIdentity,
	): boolean => identity !== null && sameLynxTransportIdentity(identity, message);

	const sendMainThreadCall = (entry: PendingMainThreadCall): void => {
		if (accepted === null || entry.state !== 'queued') return;
		entry.identity = frozenIdentity(accepted);
		entry.state = 'sent';
		try {
			dispatch({
				...entry.identity,
				type: 'call-main',
				call: entry.call,
				worklet: entry.worklet,
				args: entry.args,
			});
		} catch (error) {
			// ContextProxy delivery may settle synchronously before dispatchEvent throws.
			// First settlement wins; never overwrite that result with the delivery error.
			if (pendingMainCalls.get(entry.call) !== entry) return;
			pendingMainCalls.delete(entry.call);
			entry.deferred.reject(
				report(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx could not deliver a main-thread call.'
						: 'Octane Lynx OL197',
				),
			);
		}
	};

	const drainMainThreadCalls = (): void => {
		if (
			accepted === null ||
			closedError !== null ||
			publishingAcknowledgement ||
			drainingMainThreadCalls ||
			!mainThreadCallsNeedDrain
		) {
			return;
		}
		drainingMainThreadCalls = true;
		try {
			// Map iterators preserve insertion order and include entries appended while
			// dispatch synchronously re-enters the background thread. Keeping one drain
			// active therefore prevents a newer call from overtaking queued lower IDs.
			for (const entry of pendingMainCalls.values()) {
				if (entry.state === 'queued') sendMainThreadCall(entry);
			}
			mainThreadCallsNeedDrain = false;
		} finally {
			drainingMainThreadCalls = false;
		}
	};

	const settleMainThreadCall = (
		message: LynxCallMainResultMessage | LynxCallMainErrorMessage,
	): void => {
		const entry = pendingMainCalls.get(message.call);
		if (entry === undefined) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx received a late or duplicate main-thread call result ${message.call}.`
						: 'Octane Lynx OL198',
				),
			);
			return;
		}
		if (!callIdentityMatches(entry.identity, message)) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx received a stale or foreign main-thread call result ${message.call}.`
						: 'Octane Lynx OL199',
				),
			);
			return;
		}
		pendingMainCalls.delete(message.call);
		if (message.type === 'call-main-result') {
			try {
				entry.deferred.resolve(
					isolateLynxWorkletValue(
						message.value as LynxWorkletValue,
						'main-thread call result',
					) as UniversalSerializableValue,
				);
			} catch (error) {
				entry.deferred.reject(
					report(
						error,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx received an invalid main-thread result.'
							: 'Octane Lynx OL200',
					),
				);
			}
		} else entry.deferred.reject(remoteError(message.error));
	};

	const dispatchBackgroundCallError = (
		message: LynxCallBackgroundMessage,
		error: unknown,
	): void => {
		try {
			dispatch({
				...frozenIdentity(message),
				type: 'call-background-error',
				call: message.call,
				error: wireError(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx background function failed.'
						: 'Octane Lynx OL201',
				),
			});
		} catch (dispatchError) {
			report(
				dispatchError,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx could not deliver a background call error.'
					: 'Octane Lynx OL202',
			);
		}
	};

	const handleBackgroundCall = (message: LynxCallBackgroundMessage): void => {
		if (
			accepted === null ||
			message.root !== accepted.root ||
			message.version > accepted.version ||
			transportRoot !== message.root
		) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx received a stale or foreign background call ${message.call}.`
						: 'Octane Lynx OL203',
				),
			);
			dispatchBackgroundCallError(
				message,
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx background call is stale.'
						: 'Octane Lynx OL204',
				),
			);
			return;
		}
		// The main side allocates call IDs monotonically and ContextProxy preserves
		// sender order. A scalar high-water mark rejects in-flight and settled
		// replays while keeping transport memory bounded for long-lived roots.
		if (message.call <= lastBackgroundCall) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx received duplicate background call ${message.call}.`
						: 'Octane Lynx OL205',
				),
			);
			return;
		}
		lastBackgroundCall = message.call;
		const running: RunningBackgroundCall = {
			identity: frozenIdentity(message),
			cancelled: false,
		};
		runningBackgroundCalls.set(message.call, running);
		let result: unknown;
		try {
			if (options.executeBackgroundFunction === undefined) {
				throw new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx has no background function registry installed.'
						: 'Octane Lynx OL206',
				);
			}
			result = options.executeBackgroundFunction(message.fn, message.args);
		} catch (error) {
			runningBackgroundCalls.delete(message.call);
			dispatchBackgroundCallError(message, error);
			return;
		}
		void Promise.resolve(result).then(
			(value) => {
				if (
					runningBackgroundCalls.get(message.call) !== running ||
					running.cancelled ||
					closedError !== null
				) {
					return;
				}
				runningBackgroundCalls.delete(message.call);
				try {
					const isolated = isolateLynxWorkletValue(
						value as LynxWorkletValue,
						'background call result',
					);
					dispatch({
						...running.identity,
						type: 'call-background-result',
						call: message.call,
						value: isolated as UniversalSerializableValue,
					});
				} catch (error) {
					dispatchBackgroundCallError(message, error);
				}
			},
			(error) => {
				if (
					runningBackgroundCalls.get(message.call) !== running ||
					running.cancelled ||
					closedError !== null
				) {
					return;
				}
				runningBackgroundCalls.delete(message.call);
				dispatchBackgroundCallError(message, error);
			},
		);
	};

	const closeEntry = (entry: PendingCommit, error: unknown) => {
		if (pending.get(entry.identity.version) !== entry) return;
		pending.delete(entry.identity.version);
		if (entry.state !== 'acknowledged') finalizeWorkletBatch(entry.batch, false);
		entry.token.entry = null;
		entry.token.status = 'settled';
		entry.deferred.reject(error);
	};

	const completeEntry = (entry: PendingCommit) => {
		if (pending.get(entry.identity.version) !== entry) return;
		pending.delete(entry.identity.version);
		entry.token.entry = null;
		entry.token.status = 'settled';
		entry.deferred.resolve(undefined);
	};

	const entryFor = (message: UniversalTransportIdentity, label: string): PendingCommit | null => {
		const entry = pending.get(message.version);
		if (entry === undefined) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received late or duplicate ${label} ${message.version}.`
						: 'Octane Lynx OL207',
				),
			);
			return null;
		}
		if (!sameLynxTransportIdentity(entry.identity, message)) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received stale or foreign ${label} ${message.version}.`
						: 'Octane Lynx OL208',
				),
			);
			return null;
		}
		return entry;
	};

	const detachReceiver = (): void => {
		if (!receiverAttached) return;
		receiverAttached = false;
		try {
			context.removeEventListener(LYNX_MAIN_TO_BACKGROUND_EVENT, receive);
		} catch (removeError) {
			report(
				removeError,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx failed to remove its transport listener.'
					: 'Octane Lynx OL209',
			);
		}
	};

	const closeThreadCalls = (error: Error, notifyMain = true): void => {
		for (const entry of [...pendingMainCalls.values()]) {
			pendingMainCalls.delete(entry.call);
			if (notifyMain && entry.state === 'sent' && entry.identity !== null) {
				try {
					dispatch({ ...entry.identity, type: 'cancel-main', call: entry.call });
				} catch (cancelError) {
					report(
						cancelError,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx could not cancel a closing main-thread call.'
							: 'Octane Lynx OL210',
					);
				}
			}
			entry.deferred.reject(error);
		}
		for (const running of runningBackgroundCalls.values()) running.cancelled = true;
		runningBackgroundCalls.clear();
	};

	const stopReadinessSignal = (): void => {
		if (readinessSignal === null) return;
		clearTimeout(readinessSignal);
		readinessSignal = null;
	};

	const closeClientState = (
		error: Error,
		preserveDisposeResolution: boolean,
		notifyMain = true,
	): boolean => {
		if (closedError !== null) return false;
		stopReadinessSignal();
		closeThreadCalls(error, notifyMain);
		// Nothing will acknowledge a held native event once the transport closes.
		dropDeferredNativeEvents();
		closedError = error;
		readyDeferred.reject(error);
		for (const entry of [...pending.values()]) closeEntry(entry, error);
		if (!preserveDisposeResolution) disposeDeferred?.reject(error);
		try {
			invalidateLynxClientContainer(container);
		} catch (invalidationError) {
			report(
				invalidationError,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx failed to invalidate its public handles.'
					: 'Octane Lynx OL211',
			);
		}
		return true;
	};

	const closeInternal = (error: Error, preserveDisposeResolution: boolean) => {
		if (!closeClientState(error, preserveDisposeResolution)) return;
		detachReceiver();
	};

	const sendReadinessSignal = (): void => {
		readinessSignal = null;
		if (closedError !== null || readyReceived || readyDeferred.settled) {
			return;
		}
		try {
			dispatch(readinessRequest);
		} catch (error) {
			closeInternal(report(error, 'Octane Lynx failed to signal main readiness.'), false);
			return;
		}
		if (closedError === null && !readyReceived && !readyDeferred.settled) {
			readinessSignal = setTimeout(sendReadinessSignal, READINESS_SIGNAL_DELAY_MS);
		}
	};

	const startReadinessSignal = (): void => {
		if (
			closedError !== null ||
			readyReceived ||
			readyDeferred.settled ||
			readinessSignal !== null
		) {
			return;
		}
		sendReadinessSignal();
	};

	const queuePageDestroyHandler = (): void => {
		if (!pageDestroyReceived || pageDestroyHandler === null || pageDestroyHandlerInvoked) return;
		pageDestroyHandlerInvoked = true;
		const handler = pageDestroyHandler;
		// Let a synchronously rejected commit unwind before universal teardown stages
		// its logical remove batch. This keeps a destroy fired during PAPI work from
		// racing the transaction that was active when the lifetime ended.
		void Promise.resolve()
			.then(() => handler())
			.catch((error) => {
				report(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx background page-destroy cleanup failed.'
						: 'Octane Lynx OL212',
				);
			});
	};

	const handlePageDestroy = (): void => {
		if (pageDestroyReceived) return;
		pageDestroyReceived = true;
		terminalDisposeIdentity = null;
		terminalDisposeRetryQueued = false;
		logicalTeardownEnabled = true;
		closeClientState(
			new Error(
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx native page lifetime was destroyed.'
					: 'Octane Lynx OL213',
			),
			false,
			false,
		);
		detachReceiver();
		queuePageDestroyHandler();
	};

	const finishTerminalDispose = (): void => {
		terminalDisposeIdentity = null;
		terminalDisposeRetryQueued = false;
		detachReceiver();
	};

	function queueTerminalDisposeRetry(error: Error): void {
		if (terminalDisposeIdentity === null) return;
		if (terminalDisposeAttempts >= MAX_DISPOSE_ATTEMPTS) {
			report(
				error,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx terminal cleanup exhausted its retry budget.'
					: 'Octane Lynx OL214',
			);
			finishTerminalDispose();
			return;
		}
		if (terminalDisposeRetryQueued) return;
		terminalDisposeRetryQueued = true;
		void Promise.resolve().then(() => {
			terminalDisposeRetryQueued = false;
			sendTerminalDisposeRequest();
		});
	}

	function sendTerminalDisposeRequest(): void {
		const identity = terminalDisposeIdentity;
		if (identity === null) return;
		terminalDisposeAttempts++;
		try {
			const message = validateLynxBackgroundOutboundMessage({
				...identity,
				type: 'terminal-dispose',
			});
			context.dispatchEvent({
				type: LYNX_BACKGROUND_TO_MAIN_EVENT,
				data: encodeLynxTransportValue(message, reportEncodingDiagnostic),
			});
		} catch (disposeError) {
			queueTerminalDisposeRetry(
				report(
					disposeError,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx terminal cleanup attempt ${terminalDisposeAttempts} could not be delivered.`
						: 'Octane Lynx OL215',
				),
			);
		}
	}

	const terminalCloseAfterHostAcceptance = (
		identity: UniversalTransportIdentity,
		error: Error,
	): void => {
		if (closedError !== null) return;
		const terminalIdentity = frozenIdentity(identity);
		terminalDisposeIdentity = terminalIdentity;
		terminalDisposeAttempts = 0;
		terminalDisposeRetryQueued = false;
		// Reject logical work and invalidate handles immediately, while retaining
		// only the inbound listener needed for asynchronous cleanup ACK/retry.
		closeClientState(error, false);
		sendTerminalDisposeRequest();
	};

	const publishAcknowledgementMainCalls = (message: LynxTransportAcknowledgement): boolean => {
		let hasQueuedCall = false;
		if (mainThreadCallsNeedDrain) {
			for (const entry of pendingMainCalls.values()) {
				if (entry.state !== 'queued') continue;
				hasQueuedCall = true;
				break;
			}
		}
		if (!hasQueuedCall) {
			mainThreadCallsNeedDrain = false;
			publishingAcknowledgement = false;
			return true;
		}

		let phase: 'open' | 'calls' | 'close' = 'open';
		try {
			// Keep acknowledgement publication closed to direct sends until main has
			// opened the matching ref-owner lifetime window. ContextProxy sender order
			// then places every queued call before the close marker, even when the two
			// runtimes take a microtask checkpoint between individual messages.
			dispatch({ ...frozenIdentity(message), type: 'main-call-publication', phase: 'open' });
			phase = 'calls';
			publishingAcknowledgement = false;
			drainMainThreadCalls();
			phase = 'close';
			dispatch({ ...frozenIdentity(message), type: 'main-call-publication', phase: 'close' });
			return true;
		} catch (error) {
			terminalCloseAfterHostAcceptance(
				message,
				report(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx could not publish acknowledgement-time main-thread ${phase}.`
						: 'Octane Lynx OL216',
				),
			);
			return false;
		} finally {
			publishingAcknowledgement = false;
		}
	};

	const handleReady = (message: LynxMainReadyReply) => {
		if (message.request === LYNX_READY_ANNOUNCEMENT_REQUEST) {
			if (readyReceived || readyDeferred.settled) return;
			// Request 0 is only an availability hint. Re-send this transport's
			// correlation ID so main can order queued page data before the reply.
			readinessRetrySent = true;
			try {
				dispatch(readinessRequest);
			} catch (error) {
				closeInternal(
					report(
						error,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx failed to retry main readiness.'
							: 'Octane Lynx OL217',
					),
					false,
				);
			}
			return;
		}
		if (message.request !== readyRequest) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received foreign main-ready request ${message.request}.`
						: 'Octane Lynx OL218',
				),
			);
			return;
		}
		if (readyReceived || readyDeferred.settled) {
			return;
		}
		// Either encoding of the same fact (issue #231). A peer at the presence rung
		// states it as `firstTreePainted`; one below it can only state it by
		// attaching the whole description, which is what this used to require.
		const adoptingFirstTree = message.firstTree !== undefined || message.firstTreePainted === 1;
		const capabilities = adoptingFirstTree ? undefined : message.capabilities;
		// The first background batch must preserve main's exact first-screen IDs.
		// New peers can advertise future intrinsic programs on the same correlated
		// reply; older peers never advertised templateProgram alongside firstTree.
		deferredFirstTreeCapabilities =
			adoptingFirstTree && message.capabilities?.templateProgram === 1
				? message.capabilities
				: undefined;
		compactAcknowledgements = capabilities?.compactAck === 1;
		lazyPublicInstances = capabilities?.lazyPublicInstances === 1;
		firstTreeProgramManifests = message.capabilities?.firstTreeProgramManifests === 1;
		initialAddressedProgramManifests =
			!adoptingFirstTree && message.capabilities?.addressedProgramRuns === 1;
		setLynxClientCapabilities(container, capabilities);
		setLynxClientProgramManifests(
			container,
			!programManifestBatchPrepared &&
				((adoptingFirstTree && firstTreeProgramManifests) || initialAddressedProgramManifests),
		);
		readyReceived = true;
		stopReadinessSignal();
		readyDeferred.resolve(undefined);
	};

	const handleAcknowledgement = (message: LynxTransportAcknowledgement) => {
		const entry = entryFor(message, 'acknowledgement');
		if (entry === null) return;
		if (entry.state !== 'sent') {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received an acknowledgement while batch ${message.version} was ${entry.state}.`
						: 'Octane Lynx OL219',
				),
			);
			return;
		}
		let handles;
		const previousAccepted = accepted;
		try {
			if (message.encoding === LYNX_COMPACT_ACKNOWLEDGEMENT) {
				if (
					(!compactAcknowledgements && !entry.firstTreeProgramCompactRequested) ||
					!entry.compactRequested ||
					(previousAccepted !== null && !entry.incrementalCompactRequested)
				) {
					throw new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx received an unnegotiated compact acknowledgement.'
							: 'Octane Lynx OL220',
					);
				}
				if (entry.firstTreeProgramCompactRequested !== (message.adoption !== undefined)) {
					throw new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx compact first-tree acknowledgement has a mismatched adoption verdict.'
							: 'Octane Lynx OL221',
					);
				}
				handles = prepareLynxCompactHandleDeltas(
					container,
					entry.batch,
					message.count,
					message,
					entry.compactHostCount ?? undefined,
					entry.incrementalCompactRequested,
				);
			} else {
				handles = prepareLynxHandleDeltas(
					container,
					entry.acknowledgementBatch ?? entry.batch,
					message.handles,
					message,
				);
			}
			// Applying handle deltas and acceptance callbacks can invoke user code.
			// Queue any resulting calls until all older pre-acceptance IDs can drain.
			publishingAcknowledgement = true;
			handles.apply();
			entry.state = 'acknowledged';
			accepted = frozenIdentity(message);
			finalizeWorkletBatch(entry.batch, true);
			entry.acknowledge(message);
			entry.deltaShadow?.commit();
		} catch (error) {
			publishingAcknowledgement = false;
			accepted = previousAccepted;
			handles?.rollback();
			const terminalError = report(
				error,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? `Octane Lynx could not accept acknowledgement ${message.version}.`
					: 'Octane Lynx OL222',
			);
			// Main emits ACK only after crossing the physical mutation boundary. If
			// background validation fails here, neither side can safely continue.
			terminalCloseAfterHostAcceptance(message, terminalError);
			return;
		}
		if (message.adoption === 'adopted') {
			try {
				dispatch({ ...frozenIdentity(message), type: 'adoption-ready' });
			} catch (error) {
				publishingAcknowledgement = false;
				terminalCloseAfterHostAcceptance(
					message,
					report(
						error,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? `Octane Lynx could not confirm adoption ${message.version}.`
							: 'Octane Lynx OL223',
					),
				);
				return;
			}
		}
		if (
			(message.adoption === 'adopted' || message.adoption === 'repaired') &&
			deferredFirstTreeCapabilities !== undefined
		) {
			// Main releases the adopted journal synchronously while handling
			// adoption-ready; repaired journals are disposed before their ACK.
			// The first adopted batch remains legacy. A later safe run can reuse
			// compact-v1 only after this identity-correlated handoff completes.
			setLynxClientCapabilities(container, deferredFirstTreeCapabilities);
			compactAcknowledgements = deferredFirstTreeCapabilities.compactAck === 1;
			lazyPublicInstances = deferredFirstTreeCapabilities.lazyPublicInstances === 1;
			postFirstTreeLazyPublicInstances = deferredFirstTreeCapabilities.lazyPublicInstances === 1;
			deferredFirstTreeCapabilities = undefined;
		}
		publishAcknowledgementMainCalls(message);
		// The acknowledgement just published this batch's hosts, which is what a
		// tap racing main's apply was waiting for.
		flushDeferredNativeEvents();
	};

	const settleCommitResponse = (entry: PendingCommit, message: CommitSettlement): void => {
		if (message.type === 'complete') {
			completeEntry(entry);
			return;
		}
		if (message.type === 'reject') {
			closeEntry(entry, remoteError(message.error));
			return;
		}
		closeEntry(entry, remoteError(message.error));
	};

	const handleCommitResponse = (message: LynxBackgroundInboundMessage) => {
		if (message.type === 'ack') {
			handleAcknowledgement(message);
			return;
		}
		if (
			message.type === 'call-background' ||
			message.type === 'cancel-background' ||
			message.type === 'call-main-result' ||
			message.type === 'call-main-error' ||
			message.type === 'event' ||
			message.type === 'host-attachment' ||
			message.type === 'host-fault' ||
			message.type === 'dispose-ack' ||
			message.type === 'dispose-retry' ||
			message.type === 'main-ready' ||
			message.type === 'page-destroy' ||
			message.type === 'page-data' ||
			message.type === 'global-props'
		) {
			return;
		}
		const entry = entryFor(message, message.type);
		if (entry === null) return;
		if (message.type === 'complete') {
			if (entry.state !== 'acknowledged') {
				const error = report(
					new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? `Octane Lynx transport completed batch ${message.version} before acknowledgement.`
							: 'Octane Lynx OL224',
					),
				);
				terminalCloseAfterHostAcceptance(message, error);
				return;
			}
			if (dispatchingCommit === entry) entry.deferredResponse = message;
			else settleCommitResponse(entry, message);
			return;
		}
		if (message.type === 'reject') {
			if (entry.state === 'acknowledged') {
				const error = report(
					new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? `Octane Lynx transport received pre-ACK rejection after batch ${message.version} was accepted.`
							: 'Octane Lynx OL225',
					),
				);
				terminalCloseAfterHostAcceptance(message, error);
				return;
			}
			if (dispatchingCommit === entry) entry.deferredResponse = message;
			else settleCommitResponse(entry, message);
			return;
		}
		if (entry.state !== 'acknowledged') {
			const error = report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport faulted batch ${message.version} before acknowledgement.`
						: 'Octane Lynx OL226',
				),
			);
			terminalCloseAfterHostAcceptance(message, error);
			return;
		}
		if (dispatchingCommit === entry) entry.deferredResponse = message;
		else settleCommitResponse(entry, message);
	};

	/**
	 * A native tap can land between main applying a commit and this thread
	 * accepting its acknowledgement.
	 *
	 * Main installs `__AddEvent` tokens while it applies a commit, so the element
	 * is tappable the moment that apply lands. The acknowledgement that teaches
	 * this thread the host's generation and attachment is still in flight, and a
	 * tap is an engine call rather than a ContextProxy message, so it can arrive
	 * first. Such a delivery is early, not stale: it names a host that genuinely
	 * exists on main. Hold it for the acknowledgement it is racing, then dispatch
	 * or diagnose it. `acknowledgements` is the grace it has left; one is exact,
	 * because main sends the acknowledgement immediately after the apply that
	 * installed the token.
	 */
	interface DeferredNativeEventBatch {
		readonly deliveries: readonly LynxBackgroundNativeEventDelivery[];
		readonly priority: UniversalEventPriority;
		acknowledgements: number;
	}

	const MAX_DEFERRED_NATIVE_EVENT_DELIVERIES = 64;
	let deferredNativeEvents: DeferredNativeEventBatch[] = [];

	const resolveNativeEventBatch = (
		batch: DeferredNativeEventBatch,
	): readonly UniversalTransportEventDelivery[] | null => {
		if (accepted === null) return null;
		const transported: UniversalTransportEventDelivery[] = [];
		for (const delivery of batch.deliveries) {
			const { identity } = delivery;
			// The background owns the listener table but main owns the physical
			// tree, so the generation and attachment recorded at acknowledgement
			// are what prove this token still names a live, mounted host.
			if (
				identity.root !== accepted.root ||
				!isLynxClientEventTarget(container, identity.root, identity.id, identity.generation)
			) {
				return null;
			}
			transported.push({ listener: identity.listener, payload: delivery.payload });
		}
		return Object.freeze(transported);
	};

	const dispatchNativeEventBatchNow = (
		batch: DeferredNativeEventBatch,
		transported: readonly UniversalTransportEventDelivery[],
	): void => {
		handleEvent({
			protocol: LYNX_TRANSPORT_PROTOCOL_VERSION,
			renderer: LYNX_TRANSPORT_RENDERER,
			root: accepted!.root,
			version: accepted!.version,
			type: 'event',
			priority: batch.priority,
			deliveries: transported,
		});
	};

	const reportUnresolvedNativeEventBatch = (batch: DeferredNativeEventBatch): void => {
		const first = batch.deliveries[0]!.identity;
		report(
			new Error(
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? `Octane Lynx received a stale native event for host ${first.id}:${first.generation}.`
					: 'Octane Lynx OL227',
			),
		);
	};

	const deferNativeEventBatch = (batch: DeferredNativeEventBatch): void => {
		const transported = resolveNativeEventBatch(batch);
		if (transported !== null) {
			dispatchNativeEventBatchNow(batch, transported);
			return;
		}
		const queued = deferredNativeEvents.reduce((count, held) => count + held.deliveries.length, 0);
		if (queued + batch.deliveries.length > MAX_DEFERRED_NATIVE_EVENT_DELIVERIES) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx dropped a native event batch after ${MAX_DEFERRED_NATIVE_EVENT_DELIVERIES} deliveries awaiting acknowledgement.`
						: 'Octane Lynx OL228',
				),
			);
			return;
		}
		deferredNativeEvents.push(batch);
	};

	/** Retry deliveries held for an acknowledgement, once that acknowledgement lands. */
	const flushDeferredNativeEvents = (): void => {
		if (deferredNativeEvents.length === 0) return;
		const held = deferredNativeEvents;
		deferredNativeEvents = [];
		for (const batch of held) {
			const transported = resolveNativeEventBatch(batch);
			if (transported !== null) {
				dispatchNativeEventBatchNow(batch, transported);
				continue;
			}
			if (--batch.acknowledgements <= 0) {
				reportUnresolvedNativeEventBatch(batch);
				continue;
			}
			deferredNativeEvents.push(batch);
		}
	};

	/** Fail deliveries that can no longer be acknowledged by anything. */
	const dropDeferredNativeEvents = (): void => {
		if (deferredNativeEvents.length === 0) return;
		const held = deferredNativeEvents;
		deferredNativeEvents = [];
		for (const batch of held) reportUnresolvedNativeEventBatch(batch);
	};

	const handleEvent = (message: Extract<LynxBackgroundInboundMessage, { type: 'event' }>) => {
		if (accepted === null || !sameLynxTransportIdentity(accepted, message)) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received a stale or foreign event ${message.version}.`
						: 'Octane Lynx OL229',
				),
			);
			return;
		}
		if (boundRoot === null) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transport received an event before the root was bound.'
						: 'Octane Lynx OL230',
				),
			);
			return;
		}
		try {
			boundRoot.dispatchTransportEvent(message);
		} catch (error) {
			report(
				error,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx transported event failed.'
					: 'Octane Lynx OL231',
			);
		}
	};

	const handleHostAttachment = (message: LynxHostAttachmentMessage): void => {
		if (accepted === null || !sameLynxTransportIdentity(accepted, message)) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received a stale or foreign host attachment ${message.version}.`
						: 'Octane Lynx OL232',
				),
			);
			return;
		}
		try {
			applyLynxHostAttachments(container, message.changes);
		} catch (error) {
			terminalCloseAfterHostAcceptance(
				message,
				report(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transported host attachment failed.'
						: 'Octane Lynx OL233',
				),
			);
		}
	};

	const handleHostFault = (message: LynxHostFaultMessage): void => {
		if (accepted === null || !sameLynxTransportIdentity(accepted, message)) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx transport received a stale or foreign host fault ${message.version}.`
						: 'Octane Lynx OL234',
				),
			);
			return;
		}
		terminalCloseAfterHostAcceptance(message, remoteError(message.error));
	};

	const handleCancelBackgroundCall = (
		message: Extract<LynxBackgroundInboundMessage, { type: 'cancel-background' }>,
	): void => {
		const running = runningBackgroundCalls.get(message.call);
		if (running === undefined) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx received a late or duplicate background cancellation ${message.call}.`
						: 'Octane Lynx OL235',
				),
			);
			return;
		}
		if (!sameLynxTransportIdentity(running.identity, message)) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx received a stale or foreign background cancellation ${message.call}.`
						: 'Octane Lynx OL236',
				),
			);
			return;
		}
		runningBackgroundCalls.delete(message.call);
		running.cancelled = true;
	};

	function queueDisposeRetry(error: Error): void {
		if (disposeDeferred === null || disposeDeferred.settled || closedError !== null) return;
		if (disposeAttempts >= MAX_DISPOSE_ATTEMPTS) {
			closeInternal(error, false);
			return;
		}
		if (disposeRetryQueued) return;
		disposeRetryQueued = true;
		void Promise.resolve().then(() => {
			disposeRetryQueued = false;
			sendDisposeRequest();
		});
	}

	function sendDisposeRequest(): void {
		const deferred = disposeDeferred;
		const identity = disposeIdentity;
		if (deferred === null || deferred.settled || identity === null || closedError !== null) {
			return;
		}
		disposeAttempts++;
		try {
			dispatch({ ...identity, type: 'dispose' });
		} catch (error) {
			queueDisposeRetry(
				report(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? `Octane Lynx dispose attempt ${disposeAttempts} could not be delivered.`
						: 'Octane Lynx OL237',
				),
			);
		}
	}

	const handleDisposeAcknowledgement = (message: LynxDisposeAcknowledgement) => {
		if (
			terminalDisposeIdentity !== null &&
			sameLynxTransportIdentity(terminalDisposeIdentity, message)
		) {
			finishTerminalDispose();
			return;
		}
		const deferred = disposeDeferred;
		if (
			deferred === null ||
			deferred.settled ||
			disposeIdentity === null ||
			!sameLynxTransportIdentity(disposeIdentity, message)
		) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transport received a late or foreign dispose acknowledgement.'
						: 'Octane Lynx OL238',
				),
			);
			return;
		}
		deferred.resolve(undefined);
		closeInternal(
			new Error(
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx background transport was disposed.'
					: 'Octane Lynx OL239',
			),
			true,
		);
	};

	const handleDisposeRetry = (message: LynxDisposeRetryMessage): void => {
		if (
			terminalDisposeIdentity !== null &&
			sameLynxTransportIdentity(terminalDisposeIdentity, message)
		) {
			queueTerminalDisposeRetry(
				report(
					remoteError(message.error),
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx main thread requested terminal cleanup retry.'
						: 'Octane Lynx OL240',
				),
			);
			return;
		}
		if (
			disposeDeferred === null ||
			disposeDeferred.settled ||
			disposeIdentity === null ||
			!sameLynxTransportIdentity(disposeIdentity, message)
		) {
			report(
				new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transport received a late or foreign dispose retry.'
						: 'Octane Lynx OL241',
				),
			);
			return;
		}
		queueDisposeRetry(
			report(
				remoteError(message.error),
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx main thread requested a dispose retry.'
					: 'Octane Lynx OL242',
			),
		);
	};

	const rejectExpectedMalformed = (value: unknown, error: Error) => {
		if (value === null || typeof value !== 'object') return;
		const raw = value as Record<string, unknown>;
		if (
			(raw.type === 'call-main-result' || raw.type === 'call-main-error') &&
			Number.isSafeInteger(raw.call) &&
			(raw.call as number) > 0
		) {
			const entry = pendingMainCalls.get(raw.call as number);
			if (
				entry?.identity !== null &&
				entry?.identity !== undefined &&
				raw.protocol === entry.identity.protocol &&
				raw.renderer === entry.identity.renderer &&
				raw.root === entry.identity.root &&
				raw.version === entry.identity.version
			) {
				pendingMainCalls.delete(entry.call);
				entry.deferred.reject(error);
				return;
			}
		}
		if (
			raw.type === 'call-background' &&
			accepted !== null &&
			Number.isSafeInteger(raw.call) &&
			(raw.call as number) > 0 &&
			raw.protocol === accepted.protocol &&
			raw.renderer === accepted.renderer &&
			raw.root === accepted.root &&
			raw.root === transportRoot &&
			Number.isSafeInteger(raw.version) &&
			(raw.version as number) > 0 &&
			(raw.version as number) <= accepted.version
		) {
			try {
				dispatch({
					protocol: accepted.protocol,
					renderer: accepted.renderer,
					root: accepted.root,
					version: raw.version as number,
					type: 'call-background-error',
					call: raw.call as number,
					error: wireError(
						error,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx received a malformed background call.'
							: 'Octane Lynx OL243',
					),
				});
			} catch (dispatchError) {
				closeInternal(
					report(
						dispatchError,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx could not reject a malformed background call.'
							: 'Octane Lynx OL244',
					),
					false,
				);
			}
			return;
		}
		if (
			raw.type === 'main-ready' &&
			(raw.request === readyRequest || raw.request === LYNX_READY_ANNOUNCEMENT_REQUEST) &&
			!readyDeferred.settled
		) {
			closeInternal(error, false);
			return;
		}
		if (
			(raw.type === 'dispose-ack' || raw.type === 'dispose-retry') &&
			terminalDisposeIdentity !== null &&
			raw.protocol === terminalDisposeIdentity.protocol &&
			raw.renderer === terminalDisposeIdentity.renderer &&
			raw.root === terminalDisposeIdentity.root &&
			raw.version === terminalDisposeIdentity.version
		) {
			queueTerminalDisposeRetry(error);
			return;
		}
		if (
			(raw.type === 'dispose-ack' || raw.type === 'dispose-retry') &&
			disposeDeferred !== null &&
			!disposeDeferred.settled &&
			disposeIdentity !== null &&
			raw.protocol === disposeIdentity.protocol &&
			raw.renderer === disposeIdentity.renderer &&
			raw.root === disposeIdentity.root &&
			raw.version === disposeIdentity.version
		) {
			queueDisposeRetry(error);
			return;
		}
		if (
			(raw.type === 'host-fault' || raw.type === 'host-attachment') &&
			accepted !== null &&
			raw.protocol === accepted.protocol &&
			raw.renderer === accepted.renderer &&
			raw.root === accepted.root &&
			raw.version === accepted.version
		) {
			// These unsolicited messages are emitted only for an already-mutated
			// accepted root. A malformed exact identity is therefore fail-stop; a
			// stale or foreign identity remains diagnostic-only.
			terminalCloseAfterHostAcceptance(accepted, error);
			return;
		}
		if (!Number.isSafeInteger(raw.version)) return;
		const entry = pending.get(raw.version as number);
		if (
			entry !== undefined &&
			raw.protocol === entry.identity.protocol &&
			raw.renderer === entry.identity.renderer &&
			raw.root === entry.identity.root
		) {
			if (
				(entry.state === 'sent' &&
					(raw.type === 'ack' || raw.type === 'complete' || raw.type === 'fault')) ||
				(entry.state === 'acknowledged' &&
					(raw.type === 'ack' ||
						raw.type === 'complete' ||
						raw.type === 'fault' ||
						raw.type === 'reject'))
			) {
				// These responses are emitted only after main has already mutated.
				terminalCloseAfterHostAcceptance(entry.identity, error);
			} else {
				closeEntry(entry, error);
			}
		}
	};

	function receive(event: LynxContextProxyEvent): void {
		// Decode before anything reads the payload. `event.data` is whatever the
		// host handed across, and on device that can be a native-backed reference
		// that throws on `Reflect.ownKeys` and answers `Object(v) !== v`; every
		// read below is written for ordinary local data, so the materialization
		// has to happen first or not at all.
		let data: LynxStructuredValue;
		try {
			const framed = acceptLynxTransportFrame(event.data, inboundFrames);
			if (framed === null) return;
			data = decodeLynxTransportValue(framed);
		} catch (error) {
			if (closedError !== null && terminalDisposeIdentity === null) return;
			// Nothing in an undecodable payload is safe to reflect on, so unlike a
			// schema failure there is no identity to recover and no pending call to
			// reject against — it can only be reported and dropped.
			report(
				error,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx received an inbound message it could not decode.'
					: 'Octane Lynx OL245',
			);
			return;
		}
		if (isRootIndependentDataMessage(data)) return;
		if (closedError !== null && terminalDisposeIdentity === null) return;
		let message: LynxBackgroundInboundMessage;
		try {
			message = validateLynxBackgroundInboundMessage(data, validation);
		} catch (error) {
			const normalized = report(
				error,
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx received a malformed inbound message.'
					: 'Octane Lynx OL246',
			);
			rejectExpectedMalformed(data, normalized);
			return;
		}
		if (message.type === 'page-destroy') {
			handlePageDestroy();
			return;
		}
		if (closedError !== null) {
			if (message.type === 'dispose-ack') handleDisposeAcknowledgement(message);
			else if (message.type === 'dispose-retry') handleDisposeRetry(message);
			return;
		}
		if (message.type === 'page-data' || message.type === 'global-props') {
			// Root-independent data is owned by the page-lifetime background receiver.
			return;
		}
		if (message.type === 'main-ready') {
			handleReady(message);
			return;
		}
		if (message.type === 'call-main-result' || message.type === 'call-main-error') {
			settleMainThreadCall(message);
			return;
		}
		if (message.type === 'call-background') {
			handleBackgroundCall(message);
			return;
		}
		if (message.type === 'cancel-background') {
			handleCancelBackgroundCall(message);
			return;
		}
		if (message.type === 'event') {
			handleEvent(message);
			return;
		}
		if (message.type === 'host-attachment') {
			handleHostAttachment(message);
			return;
		}
		if (message.type === 'host-fault') {
			handleHostFault(message);
			return;
		}
		if (message.type === 'dispose-ack') {
			handleDisposeAcknowledgement(message);
			return;
		}
		if (message.type === 'dispose-retry') {
			handleDisposeRetry(message);
			return;
		}
		handleCommitResponse(message);
	}

	receiverAttached = true;
	try {
		context.addEventListener(LYNX_MAIN_TO_BACKGROUND_EVENT, receive);
	} catch (error) {
		const registrationError = report(
			error,
			typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
				? 'Octane Lynx failed to install its background transport listener.'
				: 'Octane Lynx OL247',
		);
		closeInternal(registrationError, false);
		throw registrationError;
	}
	let pageDestroyedBeforeReady = false;
	try {
		pageDestroyedBeforeReady = options.isPageDestroyed?.() === true;
	} catch (error) {
		const tombstoneError = report(
			error,
			typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
				? 'Octane Lynx failed to read its native page-lifetime tombstone.'
				: 'Octane Lynx OL248',
		);
		closeInternal(tombstoneError, false);
		throw tombstoneError;
	}
	if (pageDestroyedBeforeReady) {
		handlePageDestroy();
	} else if (closedError === null && !readyReceived && !readinessRetrySent) {
		try {
			dispatch(readinessRequest);
		} catch (error) {
			closeInternal(
				report(
					error,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx failed to request main readiness.'
						: 'Octane Lynx OL249',
				),
				false,
			);
		}
	}

	const transport: LynxBackgroundTransport = {
		mode: 'async',
		ready: readyDeferred.promise,
		prepareBatch(target, batch, identity): UniversalAsyncPreparedHostBatch {
			if (target !== container) {
				throw new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transport received a foreign client container.'
						: 'Octane Lynx OL250',
				);
			}
			preparationCount++;
			// A manifest only certifies the batch that can adopt the painted first
			// tree. Turn generation off as soon as that batch exists, before a
			// concurrent follow-up render can pay the same plan scan again.
			if (!programManifestBatchPrepared) {
				programManifestBatchPrepared = true;
				setLynxClientProgramManifests(container, false);
			}
			if (closedError !== null) {
				if (!logicalTeardownEnabled || !isLogicalTeardownBatch(batch)) throw closedError;
				if (
					identity.protocol !== LYNX_TRANSPORT_PROTOCOL_VERSION ||
					identity.renderer !== LYNX_TRANSPORT_RENDERER ||
					identity.version !== batch.version ||
					!Number.isSafeInteger(identity.root) ||
					identity.root <= 0
				) {
					throw new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx logical teardown received a foreign identity.'
							: 'Octane Lynx OL251',
					);
				}
				let status: 'prepared' | 'applied' | 'aborted' = 'prepared';
				return Object.freeze({
					apply(acknowledge: (message: UniversalTransportAcknowledgement) => void) {
						if (status !== 'prepared') {
							return Promise.reject(
								new Error(
									typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
										? 'Octane Lynx logical teardown apply() may only run once.'
										: 'Octane Lynx OL252',
								),
							);
						}
						status = 'applied';
						logicalTeardownEnabled = false;
						const previousAccepted = accepted;
						accepted = frozenIdentity(identity);
						try {
							acknowledge({ ...identity, type: 'ack' });
							return Promise.resolve();
						} catch (error) {
							accepted = previousAccepted;
							return Promise.reject(error);
						}
					},
					abort() {
						if (status === 'prepared') status = 'aborted';
					},
				});
			}
			const preparedBatch = options.prepareWorkletBatch?.(batch) ?? batch;
			const preparedDeltaShadow = deltaShadow?.prepare(preparedBatch) ?? null;
			if (LYNX_PROFILE) {
				const profile = lynxWireProfile();
				if (preparedDeltaShadow === null) {
					profile.deltaMisses++;
				} else {
					profile.deltaCommits++;
					profile.deltaOps += preparedDeltaShadow.operations.length;
					try {
						profile.deltaBytes += JSON.stringify(preparedDeltaShadow.encoded).length;
					} catch {
						// The command self-check remains authoritative for diagnostics.
					}
				}
			}
			const commit: LynxTransportCommitMessage = {
				...identity,
				type: 'commit',
				batch: preparedBatch,
			};
			// Deferring this commit's handle deltas needs the negotiated capability,
			// captured here rather than read at dispatch: dispatch happens after main
			// readiness resolves, so a batch composed before the reply that granted it
			// would claim a deferral the peer never agreed to.
			const deferrablePublicInstances = lazyPublicInstances;
			try {
				selfCheckLynxBackgroundOutboundMessage(commit, producedRunProgram);
			} catch (error) {
				finalizeWorkletBatch(preparedBatch, false);
				throw error;
			}
			const token: PreparedTokenState = { status: 'prepared', entry: null };
			return {
				apply(acknowledge) {
					if (token.status !== 'prepared') {
						return Promise.reject(
							new Error(
								typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
									? 'Octane Lynx prepared batch apply() may only run once.'
									: 'Octane Lynx OL253',
							),
						);
					}
					if (closedError !== null) {
						finalizeWorkletBatch(preparedBatch, false);
						return Promise.reject(closedError);
					}
					if (transportRoot === null) transportRoot = identity.root;
					else if (transportRoot !== identity.root) {
						finalizeWorkletBatch(preparedBatch, false);
						return Promise.reject(
							new Error(
								typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
									? 'Octane Lynx transport cannot serve a foreign root.'
									: 'Octane Lynx OL254',
							),
						);
					}
					if (pending.has(identity.version)) {
						finalizeWorkletBatch(preparedBatch, false);
						return Promise.reject(
							new Error(
								typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
									? `Octane Lynx transport already has batch ${identity.version}.`
									: 'Octane Lynx OL255',
							),
						);
					}
					token.status = 'applying';
					const entry: PendingCommit = {
						identity: frozenIdentity(identity),
						batch: preparedBatch,
						acknowledgementBatch: null,
						acknowledge,
						deferred: createDeferred<void>(),
						token,
						state: 'waiting-ready',
						compactRequested: false,
						firstTreeProgramCompactRequested: false,
						incrementalCompactRequested: false,
						compactHostCount: null,
						abortRequested: false,
						deferredResponse: null,
						deltaShadow: preparedDeltaShadow,
					};
					token.entry = entry;
					pending.set(identity.version, entry);
					void readyDeferred.promise.then(
						() => {
							if (pending.get(identity.version) !== entry) return;
							entry.state = 'sent';
							const wireBatch =
								firstTreeProgramManifests || initialAddressedProgramManifests
									? compactFirstTreeProgramBatch(preparedBatch, initialAddressedProgramManifests)
									: preparedBatch.programs === undefined
										? preparedBatch
										: Object.freeze({
												renderer: preparedBatch.renderer,
												version: preparedBatch.version,
												commands: preparedBatch.commands,
											});
							const firstTreeProgramCompact =
								accepted === null &&
								wireBatch !== preparedBatch &&
								wireBatch.commands.some((command) => command.op === 'mount-program-run');
							// Eager program promotion preserves the prepared batch's handle
							// semantics. A native-list promotion deliberately does not: it
							// replaces logical eager hosts with deferred declarations, whose
							// full acknowledgement publishes no handles. Validate that one
							// against what main actually accepted so the background records the
							// same declared ranges instead of demanding phantom upserts.
							entry.acknowledgementBatch =
								wireBatch !== preparedBatch &&
								wireBatch.commands.some(
									(command) => command.op === 'mount-program-run' && command.deferred === true,
								)
									? wireBatch
									: null;
							const incrementalRun =
								preparedBatch.commands.length === 1 ? preparedBatch.commands[0] : undefined;
							const incrementalCompactEligible =
								accepted !== null &&
								postFirstTreeLazyPublicInstances &&
								!hasLynxCompactHandleSegment(container) &&
								(incrementalRun?.op === 'mount-template-run' ||
									incrementalRun?.op === 'mount-program-run') &&
								Object.isFrozen(incrementalRun) &&
								// An addressed run has no `program` field to freeze; what it
								// names is a resident object the chunk froze once. Its address
								// is frozen with the command itself, checked above.
								(incrementalRun.op === 'mount-program-run' ||
									Object.isFrozen(incrementalRun.program)) &&
								Object.isFrozen(incrementalRun.values);
							const count =
								compactAcknowledgements && (accepted === null || incrementalCompactEligible)
									? countLynxCompactAcknowledgementHosts(preparedBatch, producedRunProgram)
									: firstTreeProgramCompact
										? countLynxCompactAcknowledgementHosts(preparedBatch, producedRunProgram, {
												allowMainThreadState: true,
											})
										: null;
							const compact = count !== null;
							entry.compactRequested = compact;
							entry.firstTreeProgramCompactRequested = firstTreeProgramCompact && compact;
							entry.compactHostCount = count;
							entry.incrementalCompactRequested = compact && incrementalCompactEligible;
							const deferPublicInstances =
								compact &&
								deferrablePublicInstances &&
								(accepted === null ||
									(postFirstTreeLazyPublicInstances &&
										preparedBatch.commands.every(
											(command) =>
												command.op === 'mount-template-range' ||
												command.op === 'mount-template-run' ||
												command.op === 'mount-program-run',
										))) &&
								preparedBatch.commands.some(
									(command) =>
										command.op === 'mount-template-range' ||
										command.op === 'mount-template-run' ||
										command.op === 'mount-program-run',
								);
							// The announcement is a property of this background rather than
							// of the session: every batch it composes names the hosts it
							// will query, so every commit — the pre-handshake first one
							// included — carries the promise unconditionally.
							const announces = { announces: LYNX_ANNOUNCED_PUBLIC_INSTANCES } as const;
							const wireCommit =
								wireBatch === preparedBatch ? commit : { ...commit, batch: wireBatch };
							const outboundCommit: LynxTransportCommitMessage = compact
								? {
										...wireCommit,
										ack: LYNX_COMPACT_ACKNOWLEDGEMENT,
										...(deferPublicInstances ? { instances: LYNX_LAZY_PUBLIC_INSTANCES } : null),
										...announces,
									}
								: { ...wireCommit, ...announces };
							let dispatchError: Error | null = null;
							dispatchingCommit = entry;
							try {
								dispatch(outboundCommit);
							} catch (error) {
								dispatchError = report(
									error,
									typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
										? `Octane Lynx could not deliver commit ${identity.version}.`
										: 'Octane Lynx OL256',
								);
							} finally {
								dispatchingCommit = null;
							}
							if (dispatchError !== null) {
								terminalCloseAfterHostAcceptance(entry.identity, dispatchError);
								return;
							}
							const response = entry.deferredResponse;
							entry.deferredResponse = null;
							if (response !== null && pending.get(identity.version) === entry) {
								settleCommitResponse(entry, response);
							}
						},
						(error) => closeEntry(entry, error),
					);
					return entry.deferred.promise;
				},
				abort() {
					if (token.status === 'aborted' || token.status === 'settled') return;
					if (token.status === 'prepared') {
						token.status = 'aborted';
						finalizeWorkletBatch(preparedBatch, false);
						return;
					}
					const entry = token.entry;
					if (entry === null || entry.state === 'acknowledged') return;
					if (entry.state === 'waiting-ready') {
						token.status = 'aborted';
						closeEntry(
							entry,
							new Error(
								typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
									? `Octane Lynx transport batch ${entry.identity.version} was aborted.`
									: 'Octane Lynx OL257',
							),
						);
						return;
					}
					if (entry.abortRequested) return;
					entry.abortRequested = true;
					try {
						dispatch({ ...entry.identity, type: 'abort' });
					} catch (error) {
						terminalCloseAfterHostAcceptance(
							entry.identity,
							report(
								error,
								typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
									? 'Octane Lynx failed to send an abort.'
									: 'Octane Lynx OL258',
							),
						);
					}
				},
			};
		},
		bindRoot(root) {
			if (boundRoot !== null && boundRoot !== root) {
				throw new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transport is already bound to another root.'
						: 'Octane Lynx OL259',
				);
			}
			boundRoot = root;
		},
		bindPageDestroy(handler) {
			if (typeof handler !== 'function') {
				throw new TypeError(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx page-destroy handler must be a function.'
						: 'Octane Lynx OL260',
				);
			}
			if (pageDestroyHandler !== null && pageDestroyHandler !== handler) {
				throw new Error(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx transport already has a page-destroy handler.'
						: 'Octane Lynx OL261',
				);
			}
			pageDestroyHandler = handler;
			queuePageDestroyHandler();
		},
		acceptedIdentity() {
			return accepted;
		},
		ownedRoot() {
			return transportRoot;
		},
		dispatchNativeEventBatch(deliveries) {
			if (deliveries.length === 0) return;
			if (closedError !== null) {
				report(
					closedError,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx received a native event after the transport closed.'
						: 'Octane Lynx OL262',
				);
				return;
			}
			const priority = deliveries[0]!.identity.priority;
			for (const delivery of deliveries) {
				const { identity } = delivery;
				if (transportRoot !== null && identity.root !== transportRoot) {
					report(
						new Error(
							typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
								? `Octane Lynx received a foreign native event for root ${identity.root}.`
								: 'Octane Lynx OL263',
						),
					);
					return;
				}
				if (identity.priority !== priority) {
					report(
						new Error(
							typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
								? 'Octane Lynx native event batch mixes listener priorities.'
								: 'Octane Lynx OL264',
						),
					);
					return;
				}
			}
			deferNativeEventBatch({ deliveries, priority, acknowledgements: 1 });
		},
		async cancelPendingBeforeReady(reason) {
			if (closedError !== null || accepted !== null || pending.size === 0) return false;
			const entries = [...pending.values()];
			if (entries.some((entry) => entry.state !== 'waiting-ready')) return false;
			const settlements = entries.map((entry) => entry.deferred.promise.then(undefined, () => {}));
			closeInternal(
				errorFrom(
					reason,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx root was unmounted before main became ready.'
						: 'Octane Lynx OL265',
				),
				false,
			);
			await Promise.all(settlements);
			return true;
		},
		preparationCount() {
			return preparationCount;
		},
		closedReason() {
			return closedError;
		},
		enableLogicalTeardown() {
			logicalTeardownEnabled = true;
		},
		dispose() {
			if (disposeDeferred !== null) return disposeDeferred.promise;
			if (closedError !== null) return Promise.reject(closedError);
			if (accepted === null) {
				return Promise.reject(
					new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx transport cannot dispose before a batch is accepted.'
							: 'Octane Lynx OL266',
					),
				);
			}
			disposeIdentity = accepted;
			disposeDeferred = createDeferred<void>();
			const deferred = disposeDeferred;
			void readyDeferred.promise.then(
				() => {
					if (deferred.settled || disposeIdentity === null) return;
					sendDisposeRequest();
				},
				(error) => deferred.reject(error),
			);
			return deferred.promise;
		},
		callMain(worklet, args) {
			if (closedError !== null) {
				const deferred = createDeferred<UniversalSerializableValue>();
				deferred.reject(closedError);
				return Object.freeze({ promise: deferred.promise, cancel() {} });
			}
			if (pendingMainCalls.size >= MAX_QUEUED_THREAD_CALLS) {
				const deferred = createDeferred<UniversalSerializableValue>();
				deferred.reject(
					new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? `Octane Lynx main-thread call queue is limited to ${MAX_QUEUED_THREAD_CALLS} entries.`
							: 'Octane Lynx OL267',
					),
				);
				return Object.freeze({ promise: deferred.promise, cancel() {} });
			}
			if (nextThreadCall > Number.MAX_SAFE_INTEGER) {
				const deferred = createDeferred<UniversalSerializableValue>();
				deferred.reject(
					new Error(
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx main-thread call identity space is exhausted.'
							: 'Octane Lynx OL268',
					),
				);
				return Object.freeze({ promise: deferred.promise, cancel() {} });
			}
			const isolatedWorklet = isolateLynxWorkletValue(
				worklet as LynxWorkletValue,
				'main-thread call target',
			);
			if (!isLynxMainThreadWorkletDescriptor(isolatedWorklet)) {
				throw new TypeError(
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx main-thread call target is invalid.'
						: 'Octane Lynx OL269',
				);
			}
			const isolatedArgs = isolateLynxWorkletValue(
				args as unknown as LynxWorkletValue[],
				'main-thread call arguments',
			);
			const entry: PendingMainThreadCall = {
				call: nextThreadCall++,
				worklet: isolatedWorklet as LynxMainThreadWorkletWireDescriptor,
				args: isolatedArgs as readonly UniversalSerializableValue[],
				deferred: createDeferred<UniversalSerializableValue>(),
				identity: null,
				state: 'queued',
			};
			pendingMainCalls.set(entry.call, entry);
			if (accepted !== null && !publishingAcknowledgement && !drainingMainThreadCalls) {
				sendMainThreadCall(entry);
			} else {
				mainThreadCallsNeedDrain = true;
			}
			return Object.freeze({
				promise: entry.deferred.promise,
				cancel(reason?: unknown) {
					if (pendingMainCalls.get(entry.call) !== entry) return;
					pendingMainCalls.delete(entry.call);
					if (entry.state === 'sent' && entry.identity !== null && closedError === null) {
						try {
							dispatch({ ...entry.identity, type: 'cancel-main', call: entry.call });
						} catch (error) {
							report(
								error,
								typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
									? 'Octane Lynx could not deliver a main-thread cancellation.'
									: 'Octane Lynx OL270',
							);
						}
					}
					const cancellation = errorFrom(
						reason,
						typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
							? 'Octane Lynx main-thread call was cancelled.'
							: 'Octane Lynx OL271',
					);
					if (reason === undefined) cancellation.name = 'AbortError';
					entry.deferred.reject(cancellation);
				},
			});
		},
		close(reason) {
			closeInternal(
				errorFrom(
					reason,
					typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
						? 'Octane Lynx background transport was closed.'
						: 'Octane Lynx OL272',
				),
				false,
			);
		},
		diagnostics() {
			return Object.freeze([...reported]);
		},
	};
	return Object.freeze(transport);
}
