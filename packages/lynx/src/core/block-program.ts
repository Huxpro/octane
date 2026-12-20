/**
 * Issue-#103 B0 — what a component lowered onto the Block core is, and how a
 * component carries one.
 *
 * Deliberately its own module with no value import of the core: an application
 * that attaches a program still builds with `core: 'universal'`, and must not
 * drag `block-core.ts` and `block-root.ts` into that bundle for the sake of a
 * marker. Everything the context names is a type-only import, so the flag-off
 * bundle carries this file's two functions and nothing else.
 *
 * The compiler lowering emits this program shape. Semantic cells belong to the
 * component scopes the program retains, while template instances and physical
 * hosts remain core-owned — see `block-component.ts` and `block-background.ts`.
 */

import type { UniversalHostBatch } from 'octane/universal/native';
import type { LynxComponent } from '../intrinsics.js';
import type { LynxClientContainer } from './client-driver.js';
import type { LynxBlockCore } from './block-core.js';
import type { LynxBlockRoot } from './block-root.js';

/** Everything a block program is handed to drive one root. */
export interface LynxBlockProgramContext {
	readonly root: LynxBlockRoot;
	readonly core: LynxBlockCore;
	readonly container: LynxClientContainer;
	/**
	 * Send whatever the core has accumulated as one transported commit. Resolves
	 * with `null` when nothing changed, which sends no frame rather than an
	 * empty one.
	 */
	commit(): Promise<UniversalHostBatch | null>;
	/**
	 * Run lifecycle work only after the current commit has been acknowledged by
	 * the host. A render that throws before committing discards the task.
	 */
	afterCommit(task: () => void): void;
	/**
	 * Release a departing semantic owner after acknowledgement, ahead of every
	 * `afterCommit` task of the same commit. A departing scope enqueues its
	 * insertion/layout/passive cleanups when it is released, so releasing it
	 * first puts every departure's cleanup before the effects of the scopes that
	 * replaced it — the order the Universal core (and React) commit them in.
	 */
	afterDepartureCommit(task: () => void): void;
	/**
	 * Queue accepted insertion-effect work ahead of every layout phase. Lynx runs
	 * this after native acknowledgement rather than synchronously blocking paint.
	 */
	afterInsertionCommit(task: () => void): void;
	/** Queue accepted layout-effect work after every insertion phase. */
	afterLayoutCommit(task: () => void): void;
	/**
	 * Queue passive lifecycle work after the current commit is acknowledged and
	 * after its synchronous layout work. The owning background core schedules the
	 * task on its explicit Lynx microtask scheduler and flushes pending passive
	 * work before the next render starts.
	 */
	afterPassiveCommit(task: () => void): void;
	/** Restore program-local draft state when the host rejects before acknowledgement. */
	afterAbort(task: () => void): void;
	/**
	 * Run `work`, then commit it, serialized against every other render of this
	 * root.
	 *
	 * A program that re-renders itself — because a cell it owns changed, not
	 * because a caller handed it new props — has no caller to be serialized
	 * against. It matters because a commit flushes: two of them in flight at
	 * once means a second batch leaves with the first still unacknowledged, and
	 * the root rejects an acknowledgement that arrives behind a later accepted
	 * version. The returned promise settles when that frame is acknowledged and
	 * rejects with whatever the render or the commit threw, so a self-driven
	 * render has somewhere to report to.
	 */
	/** Schedule logical computation; false means no non-empty frame currently blocks commit. */
	schedulePreparation(work: (backpressured: boolean) => void): void;
	/** Queue host-neutral semantic work on this root's resolved Lynx microtask service. */
	scheduleMicrotask(work: () => void): void;
	/* Record a newer logical update folded into the one bounded pending draft. */
	noteRenderMerge(): void;
	scheduleRender(work: () => void): Promise<void>;
}

/**
 * A component lowered onto the Block core.
 *
 * `mount` runs once per `render`; `update` runs for a later `render` of the
 * same component with new props, and a program that omits it declines to be
 * re-rendered rather than silently ignoring the new props. `unmount` runs
 * before the root tears the transport down, which is the window in which a
 * program must release listeners it bound (see `LynxBlockRoot.releaseListeners`
 * and `block-core.ts`'s `departed` callback).
 */
export interface LynxBlockProgram<Props = unknown> {
	mount(context: LynxBlockProgramContext, props: Props): void | Promise<void>;
	update?(context: LynxBlockProgramContext, props: Props): void | Promise<void>;
	unmount?(context: LynxBlockProgramContext): void | Promise<void>;
}

const LYNX_BLOCK_PROGRAM = Symbol.for('octane.lynx.blockProgram');

interface LynxBlockProgramCarrier<Props> {
	[LYNX_BLOCK_PROGRAM]?: LynxBlockProgram<Props>;
}

/**
 * Attach a block program to a component without changing what the component is.
 *
 * The component is returned unchanged apart from the attachment, so a bundle
 * built with the universal core renders it exactly as it would have. Only a
 * bundle built with `core: 'block'` reads the attachment.
 */
export function withLynxBlockProgram<Props>(
	component: LynxComponent<Props>,
	program: LynxBlockProgram<Props>,
): LynxComponent<Props> {
	if (typeof component !== 'function') {
		throw new TypeError('withLynxBlockProgram expects a component function.');
	}
	if (program === null || typeof program !== 'object' || typeof program.mount !== 'function') {
		throw new TypeError('withLynxBlockProgram expects a block program with a mount().');
	}
	Object.defineProperty(component, LYNX_BLOCK_PROGRAM, {
		value: program,
		configurable: true,
	});
	return component;
}

/** Read the block program a component carries, if it carries one. */
export function readLynxBlockProgram<Props>(
	component: LynxComponent<Props>,
): LynxBlockProgram<Props> | undefined {
	return (component as unknown as LynxBlockProgramCarrier<Props>)[LYNX_BLOCK_PROGRAM];
}
