/**
 * Pins the boundary between the Block side's own host-protocol vocabulary
 * (`src/core/host-protocol-types.ts`) and the general path's
 * `octane/universal/native` types, which still meet in `core/transport.ts` and
 * `root.ts`.
 *
 * What this catches: any member added, removed, made optional, or retyped on
 * either side of a shared data shape (exact identity, not mutual
 * assignability); the Block command union growing a command the general
 * backend does not know, or stopping being a strict subset; and the batch
 * parameter of each Block-side transport drifting from `LynxHostBatch`.
 *
 * What it cannot catch: a transport assigned across vocabularies as a whole.
 * `prepareBatch` is a method, so TypeScript compares its parameters
 * bivariantly and whole-transport assignability holds in both directions; the
 * known `root.ts` hole is recorded below instead of asserted away.
 */
import type {
	UNIVERSAL_TRANSPORT_PROTOCOL_VERSION,
	UniversalAsyncCommitTransport,
	UniversalAsyncPreparedHostBatch,
	UniversalEventPriority,
	UniversalHostBatch,
	UniversalHostCommand,
	UniversalHostParent,
	UniversalHostProgramAddress,
	UniversalHostTemplateProgram,
	UniversalHostTemplateProgramValue,
	UniversalProgramAddress,
	UniversalSerializableValue,
	UniversalTransportAcknowledgement,
	UniversalTransportCompleteMessage,
	UniversalTransportError,
	UniversalTransportEventDelivery,
	UniversalTransportEventMessage,
	UniversalTransportFaultMessage,
	UniversalTransportIdentity,
	UniversalTransportRejectMessage,
} from 'octane/universal/native';
import type {
	LynxAsyncCommitTransport,
	LynxAsyncPreparedHostBatch,
	LynxEventPriority,
	LynxHostBatch,
	LynxHostCommand,
	LynxHostParent,
	LynxHostProgramAddress,
	LynxHostTemplateProgram,
	LynxHostTemplateProgramValue,
	LynxProgramAddress,
	LynxSerializableValue,
	LynxTransportAcknowledgement,
	LynxTransportCompleteMessage,
	LynxTransportError,
	LynxTransportEventDelivery,
	LynxTransportEventMessage,
	LynxTransportFaultMessage,
	LynxTransportIdentity,
	LynxTransportProtocolVersion,
	LynxTransportRejectMessage,
} from '../src/core/host-protocol-types.js';
import type { LynxCompiledProgramBlockTransport } from '../src/core/compiled-program-block-transport.js';
import type { LynxBackgroundTransport } from '../src/core/transport.js';
import type { LynxBlockRootOptions } from '../src/core/block-root.js';

type Assignable<From, To> = [From] extends [To] ? true : false;
/** Exact type identity: mutual assignability misses an added optional member. */
type Same<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type BatchParameter<Transport extends { prepareBatch(...args: any[]): unknown }> = Parameters<
	Transport['prepareBatch']
>[1];
function expectTrue<T extends true>(): T | void {}
function expectFalse<T extends false>(): T | void {}

// Shared data shapes: identical in both directions.
expectTrue<Same<LynxTransportProtocolVersion, typeof UNIVERSAL_TRANSPORT_PROTOCOL_VERSION>>();
expectTrue<Same<LynxEventPriority, UniversalEventPriority>>();
expectTrue<Same<LynxHostParent, UniversalHostParent>>();
expectTrue<Same<LynxSerializableValue, UniversalSerializableValue>>();
expectTrue<Same<LynxHostTemplateProgram, UniversalHostTemplateProgram>>();
expectTrue<Same<LynxHostTemplateProgramValue, UniversalHostTemplateProgramValue>>();
expectTrue<Same<LynxHostProgramAddress, UniversalHostProgramAddress>>();
expectTrue<Same<LynxProgramAddress, UniversalProgramAddress>>();
expectTrue<Same<LynxTransportIdentity, UniversalTransportIdentity>>();
expectTrue<Same<LynxTransportAcknowledgement, UniversalTransportAcknowledgement>>();
expectTrue<Same<LynxTransportCompleteMessage, UniversalTransportCompleteMessage>>();
expectTrue<Same<LynxTransportError, UniversalTransportError>>();
expectTrue<Same<LynxTransportRejectMessage, UniversalTransportRejectMessage>>();
expectTrue<Same<LynxTransportFaultMessage, UniversalTransportFaultMessage>>();
expectTrue<Same<LynxTransportEventDelivery, UniversalTransportEventDelivery>>();
expectTrue<Same<LynxTransportEventMessage, UniversalTransportEventMessage>>();
expectTrue<Same<LynxAsyncPreparedHostBatch, UniversalAsyncPreparedHostBatch>>();

// Block commands are a strict subset of the general backend's commands, so a
// Block batch can always go to the general transport, never the reverse.
expectTrue<Assignable<LynxHostCommand, UniversalHostCommand>>();
expectFalse<Assignable<UniversalHostCommand, LynxHostCommand>>();
expectTrue<Assignable<LynxHostBatch, UniversalHostBatch>>();
expectFalse<Assignable<UniversalHostBatch, LynxHostBatch>>();

// Transports: pin the batch parameter itself, since whole-transport
// assignability is bivariant and proves nothing about direction.
expectTrue<Same<BatchParameter<LynxAsyncCommitTransport>, LynxHostBatch>>();
expectTrue<Same<BatchParameter<LynxBlockRootOptions['transport']>, LynxHostBatch>>();
expectTrue<Same<BatchParameter<LynxCompiledProgramBlockTransport>, LynxHostBatch>>();
// The general transport (still owned by `core/transport.ts`) accepts every
// Block batch, so Block root can hand it one without a conversion.
expectTrue<Assignable<LynxHostBatch, BatchParameter<LynxBackgroundTransport>>>();
expectTrue<Assignable<LynxBackgroundTransport, LynxBlockRootOptions['transport']>>();

// KNOWN HOLE: `root.ts` passes `LynxBackgroundTransport |
// LynxCompiledProgramBlockTransport` to `createUniversalRoot({ transport })`.
// It typechecks only through method-parameter bivariance; at run time the
// compact Block transport is only ever paired with the Block core. Flip this to
// `expectFalse` (or delete it) when the General arm of `root.ts` is removed.
expectTrue<Assignable<LynxCompiledProgramBlockTransport, UniversalAsyncCommitTransport<any>>>();
