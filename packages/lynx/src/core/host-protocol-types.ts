/**
 * Lynx's own vocabulary for the Block host batch and its async transport.
 *
 * Data-only: every export is a type, so this module emits nothing and loads no
 * graph. The Block core, its delta producer, and the compiled-program
 * transport describe their interfaces in these words instead of
 * `octane/universal/native`'s, so the Block side of the package no longer
 * needs the general renderer's type vocabulary to say what it sends.
 *
 * ## Where this meets the general path
 *
 * The general (`createUniversalRoot`) configuration and the Block core without
 * a compiled program still hand Block batches to `core/transport.ts`, which
 * speaks `UniversalHostBatch` / `UniversalAsyncCommitTransport`. The two
 * vocabularies meet structurally, without casts:
 *
 * - `LynxHostCommand` is the subset of `UniversalHostCommand` the Block core
 *   emits, so a `LynxHostBatch` is assignable to a `UniversalHostBatch`, and a
 *   transport that accepts the wider batch satisfies `LynxAsyncCommitTransport`.
 * - The transport identity, acknowledgement, completion, refusal, fault, and
 *   event messages have the same shape in both vocabularies, in both
 *   directions.
 *
 * `typetests/host-protocol-types.test.ts` pins both claims, so a change on
 * either side that breaks the boundary fails typecheck rather than drifting.
 */

/** The compiled-program and Block transport protocol revision. */
export type LynxTransportProtocolVersion = 1;

export type LynxEventPriority = 'discrete' | 'continuous' | 'default';

/**
 * A portal target as it appears in a host batch. The `$$kind` tag is the
 * existing wire value, shared with the general command backend that applies
 * portal ranges.
 */
export interface LynxPortalTargetHandle {
	readonly $$kind: 'octane.universal.portal-target';
	readonly renderer: string;
	readonly root: number;
	readonly id: string | number;
}

export type LynxHostParent = number | null | LynxPortalTargetHandle;

/** A value that survives the background → main thread crossing unchanged. */
export type LynxSerializableValue =
	| null
	| undefined
	| string
	| number
	| bigint
	| boolean
	| readonly LynxSerializableValue[]
	| Readonly<{ [name: string]: LynxSerializableValue }>;

/** One scalar instance value patched into a shared intrinsic host program. */
export interface LynxHostTemplateProgramBinding {
	readonly name: string;
	readonly valueIndex: number;
}

/** Immutable, renderer-encoded static host information shared by repeated mounts. */
export interface LynxHostTemplateProgramNode {
	readonly type: string;
	/** Earlier node index, or -1 for the program's one physical root. */
	readonly parent: number;
	readonly props: Readonly<Record<string, unknown>>;
	readonly bindings?: readonly LynxHostTemplateProgramBinding[];
}

/** A stable native listener site whose ID is derived from the instance range. */
export interface LynxHostTemplateProgramEvent {
	readonly node: number;
	readonly type: string;
	readonly priority: LynxEventPriority;
}

/** Immutable program reused by fresh intrinsic host subtrees. */
export interface LynxHostTemplateProgram {
	readonly nodes: readonly LynxHostTemplateProgramNode[];
	readonly events: readonly LynxHostTemplateProgramEvent[];
}

/**
 * A program value slot: a scalar, or a renderer-namespaced descriptor (a
 * worklet, a main-thread ref) the Block core forwards without interpreting.
 */
export type LynxHostTemplateProgramValue =
	string | number | boolean | bigint | null | undefined | object;

/** A build-addressed program as a batch names it: no digest on the wire. */
export interface LynxHostProgramAddress {
	readonly module: string;
	readonly index: number;
}

/** A build-addressed program with the digest both compiles agreed on. */
export interface LynxProgramAddress extends LynxHostProgramAddress {
	readonly digest: string;
}

/** Serializable listener identity carried by a host batch. */
export interface LynxEventListenerDescriptor {
	readonly id: number;
	readonly priority: LynxEventPriority;
}

/**
 * The host commands the Block core emits.
 *
 * Deliberately narrower than `UniversalHostCommand`: the Block core never
 * emits the general backend's `mount-template`, `mount-template-range`,
 * `ensure-public-instance`, `recreate`, `lifecycle`, or `local-callback`
 * commands. Adding a command here is a protocol change, so it belongs with the
 * Block change that starts emitting it.
 */
export type LynxHostCommand =
	| {
			readonly op: 'create';
			readonly id: number;
			readonly type: string;
			readonly props: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly op: 'mount-template-run';
			readonly parent: LynxHostParent;
			readonly before: number | null;
			readonly program: LynxHostTemplateProgram;
			readonly firstId: number;
			readonly firstListenerId: number | null;
			readonly count: number;
			readonly values: readonly LynxHostTemplateProgramValue[];
			readonly deferred?: true;
	  }
	| {
			readonly op: 'mount-program-run';
			readonly parent: LynxHostParent;
			readonly before: number | null;
			readonly address: LynxHostProgramAddress;
			readonly firstId: number;
			readonly stride?: number;
			readonly firstListenerId: number | null;
			readonly count: number;
			readonly values: readonly LynxHostTemplateProgramValue[];
			readonly deferred?: true;
	  }
	| {
			readonly op: 'update';
			readonly id: number;
			readonly props: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly op: 'insert' | 'move';
			readonly parent: LynxHostParent;
			readonly id: number;
			readonly before: number | null;
	  }
	| {
			readonly op: 'event';
			readonly id: number;
			readonly type: string;
			readonly listener: LynxEventListenerDescriptor | null;
	  }
	| {
			readonly op: 'visibility';
			readonly id: number;
			readonly state: 'hidden' | 'visible';
	  }
	| { readonly op: 'remove'; readonly parent: LynxHostParent; readonly id: number }
	| { readonly op: 'destroy'; readonly id: number }
	| {
			/** Removes and destroys `count` contiguous collapsed run instances of `width` hosts. */
			readonly op: 'destroy-run';
			readonly parent: LynxHostParent;
			readonly firstId: number;
			readonly count: number;
			readonly width: number;
	  };

/** One Block commit frame. The compact delta producer's frames carry no commands. */
export interface LynxHostBatch {
	readonly renderer: string;
	readonly version: number;
	readonly commands: readonly LynxHostCommand[];
}

export interface LynxTransportIdentity {
	readonly protocol: LynxTransportProtocolVersion;
	readonly renderer: string;
	readonly root: number;
	readonly version: number;
}

export interface LynxTransportAcknowledgement extends LynxTransportIdentity {
	readonly type: 'ack';
}

export interface LynxTransportCompleteMessage extends LynxTransportIdentity {
	readonly type: 'complete';
}

export interface LynxTransportError {
	readonly name: string;
	readonly message: string;
}

export interface LynxTransportRejectMessage extends LynxTransportIdentity {
	readonly type: 'reject';
	readonly error: LynxTransportError;
}

export interface LynxTransportFaultMessage extends LynxTransportIdentity {
	readonly type: 'fault';
	readonly error: LynxTransportError;
}

export interface LynxTransportEventDelivery {
	readonly listener: number;
	readonly payload: unknown;
}

export interface LynxTransportEventMessage extends LynxTransportIdentity {
	readonly type: 'event';
	readonly priority: LynxEventPriority;
	readonly deliveries: readonly LynxTransportEventDelivery[];
}

/**
 * A transported batch starts asynchronously. Calling `acknowledge` is the
 * irreversible host-acceptance point. Rejection before that call is a rejected
 * preparation; rejection afterwards is an accepted commit fault.
 */
export interface LynxAsyncPreparedHostBatch {
	apply(acknowledge: (message: LynxTransportAcknowledgement) => void): Promise<void>;
	/** Run adapter-local work after logical owner/listener publication. */
	afterAccept?(): void;
	abort(): void;
}

export interface LynxAsyncCommitTransport<Container = unknown> {
	readonly mode: 'async';
	prepareBatch(
		container: Container,
		batch: LynxHostBatch,
		identity: LynxTransportIdentity,
	): LynxAsyncPreparedHostBatch;
}
