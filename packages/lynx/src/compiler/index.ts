/**
 * The Lynx compiler backend: the shared program IR and what a build emits into
 * the main-thread chunk.
 *
 * Kept separate from `src/core/`, which is what runs on a thread. Nothing here
 * is loaded by an application at runtime — a bundler calls it while building —
 * and the export map points a consuming build at this barrel rather than at a
 * module path that would become part of the surface the first time the backend
 * grows a second file.
 *
 * Nothing here constructs the run-time renderer driver. `derive-program.ts`
 * lowers a plan through the same `octane/universal/template-program` functions
 * the run-time lowering calls, and answers the driver questions that lowering
 * asks — "is this an event, and at what priority", "how is this value encoded"
 * — from `host-classification.ts`, data the run-time driver mirrors. A
 * build-time lowering that answered them differently from the run-time one
 * would paint a first screen from one derivation and update it against the
 * other, so `tests/host-classification-parity.test.ts` holds the two copies
 * equal until the run-time driver reads this module itself.
 */
export {
	deriveLynxMainThreadProgram,
	type LynxMainThreadDerivation,
} from './derive-main-thread-program.js';
export {
	deriveLynxElementTemplateProgram,
	deriveLynxStructuralElementTemplateProgram,
	type LynxElementTemplateAttribute,
	type LynxElementTemplateElementSlot,
	type LynxElementTemplateNode,
	type LynxElementTemplateProgram,
	type LynxElementTemplateSlotAttribute,
	type LynxElementTemplateStaticAttribute,
} from './derive-element-template.js';
export { deriveLynxProgramIR } from './derive-program.js';
export { LYNX_PROGRAM_IR_VERSION, type LynxProgramIR, type LynxProgramRef } from './ir.js';
export {
	emitLynxMainThreadProgram,
	LynxMainThreadEmitRefusal,
	type LynxMainThreadProgramEmission,
	type LynxMainThreadProgramRange,
} from './emit-main-thread-program.js';

/**
 * This backend's build identity, for a build's persistent-transform cache.
 *
 * A build salts its cached transforms with this, so it names the emitted
 * output's shape rather than the package: two backends that both exist are not
 * the same backend, and a cache keyed only on "a backend was configured" would
 * hand a build compiled create functions an older emitter wrote.
 *
 * **Bump the revision whenever anything in `src/compiler/` changes.**
 * `tests/main-thread-backend-signature.test.ts` pins the backend's source
 * against this string and fails until it is bumped, so the rule is a gate
 * rather than a comment. Over-invalidating a cache is the safe direction; a
 * comment-only edit bumping it costs one cold build and nothing else.
 */
export const signature = 'lynx-main-thread-program/37';
