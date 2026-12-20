/**
 * Pins the boundary between the Block side's own host-protocol vocabulary
 * (`src/core/host-protocol-types.ts`) and the general path's
 * `octane/universal/native` types, which still meet in `core/transport.ts` and
 * `root.ts`. Each assertion is a structural claim that file's header makes;
 * if either side changes shape, this file stops typechecking.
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
type Same<A, B> = [Assignable<A, B>, Assignable<B, A>] extends [true, true] ? true : false;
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

// Transports: the general transport (still owned by `core/transport.ts`)
// satisfies the Block root's option, and the compact Block transport satisfies
// the Lynx contract it declares.
expectTrue<Assignable<LynxBackgroundTransport, LynxBlockRootOptions['transport']>>();
expectTrue<Assignable<LynxCompiledProgramBlockTransport, LynxAsyncCommitTransport<any>>>();
expectTrue<Assignable<UniversalAsyncCommitTransport<unknown>, LynxAsyncCommitTransport<unknown>>>();
