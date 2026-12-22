declare const __OCTANE_LYNX_DEVELOPMENT__: boolean | undefined;

/**
 * Issue-#103 B0 — the Block core standing where the universal core stands, on
 * the background side of a real Lynx root.
 *
 * `block-root.ts` proved the core's frames survive the real transport.
 * `block-core.ts` proved the Block model emits a change-proportional update.
 * This is the seam that makes the choice real — selected through a build-time
 * module replacement by `@octanejs/rspeedy-plugin`, never per root.
 *
 * ## What flag-on can and cannot drive today, stated plainly
 *
 * Two things can be a program here, in this order.
 *
 * A component may **carry** one, attached by `withLynxBlockProgram`. That is
 * what a hand-written benchmark fixture supplies, and it stays first because it
 * is the explicit answer: a component that says what it is on the Block core is
 * never second-guessed by a derivation. A hand-written program is an
 * architecture floor, not a framework measurement, exactly as
 * `benchmarks/lynx-table/block-workload.ts` says of its own; any number
 * produced through one must carry that label.
 *
 * A compiled component that carries nothing is **derived** — `block-component.ts`
 * runs its setup, lowers the plan it returns to a template program, and makes
 * its slot values the block's values. A keyed range in that plan is lifted out
 * of the template and becomes a range site on the host node that held it, so a
 * list is reconciled by the core rather than repainted. Stateful pages and
 * keyed rows get independent scopes backed by the universal hook kernel;
 * compiler-proven stateless components allocate none. Those scopes publish or
 * abort at this root's host acknowledgement boundary without creating Universal
 * host records. Deriving is what makes a number from this core a framework
 * measurement rather than a floor, for the shapes it reaches.
 *
 * Either way a single application entry — `root.render(App)` — is driven by the
 * universal core with the flag off and by the Block core with the flag on,
 * which is what makes an A/B between the two cores a single-variable comparison
 * rather than two applications that merely resemble each other.
 *
 * ## The borrowed transport root id stops being borrowed
 *
 * `block-root.ts` records that `universal-core.ts` mints transport root ids
 * from a module-private counter it does not export, so a second core in one
 * page could collide with it silently. The compile-time switch resolves that
 * rather than working around it: a bundle carries exactly one core, so the two
 * allocators are never in the same page, and this module can mint from its own
 * counter without a collision to avoid.
 */

import type {
	UniversalComponent,
	UniversalEventPriority,
	UniversalHostBatch,
	UniversalPreparedAttempt,
	UniversalTransaction,
	UniversalTransportEventMessage,
} from 'octane/universal/native';
import { runUniversalEventScope } from 'octane/universal/native';
import type { LynxComponent } from '../intrinsics.js';
import type { LynxHostAttachmentChange } from './protocol.js';
import { lynxClientTemplateRunsNegotiated, type LynxClientContainer } from './client-driver.js';
import { createLynxBlockCore, type LynxBlockCore } from './block-core.js';
import { lynxBlockProgramForComponent } from './block-component.js';
import { createLynxBlockRoot } from './block-root.js';
import {
	readLynxBlockProgram,
	type LynxBlockProgram,
	type LynxBlockProgramContext,
} from './block-program.js';
import { LYNX_TRANSPORT_RENDERER } from './transport-identity.js';
import type { LynxBackgroundTransport } from './transport.js';
import type { LynxCompiledProgramBlockTransport } from './compiled-program-block-transport.js';
import { LYNX_PROFILE, lynxWireProfile } from './profiling.js';

/**
 * The members `root.ts` uses from whichever core the bundle carries.
 *
 * A structural interface rather than a class hierarchy: `UniversalRoot`
 * satisfies it as authored, so selecting the universal core costs nothing and
 * changes nothing about the path this replaces.
 */
export interface LynxBackgroundCore {
	renderAsync(component: UniversalComponent<any>, props: any): Promise<UniversalPreparedAttempt>;
	flushTransport(): Promise<void>;
	unmountAsync(): Promise<void>;
	dispatchTransportEvent(message: UniversalTransportEventMessage): readonly unknown[];
	/** Present on the Block facade selected with the compact native-event transport. */
	acceptsNativeEvent?(listener: number, priority: UniversalEventPriority): boolean;
	/** Present on the Block facade selected with the compact attachment wire. */
	dispatchHostAttachments?(changes: readonly LynxHostAttachmentChange[]): void;
}

export interface LynxBlockBackgroundCoreOptions {
	readonly container: LynxClientContainer;
	readonly transport: LynxBackgroundTransport | LynxCompiledProgramBlockTransport;
	/** The root's resolved Lynx-safe microtask scheduler. */
	readonly scheduleMicrotask: (callback: () => void) => void;
	/** Bring your own core and root id, primarily so a test can pin allocators. */
	readonly core?: LynxBlockCore;
	readonly transportRoot?: number;
}

// See the header: with one core per bundle there is no second allocator to
// collide with, so this counter is the whole of the identity discipline the
// block root needs from its caller.
let NEXT_BLOCK_TRANSPORT_ROOT = 1;

/** The frame a render that changed nothing did not send. */
const EMPTY_LYNX_BATCH: UniversalHostBatch = Object.freeze({
	renderer: LYNX_TRANSPORT_RENDERER,
	version: 0,
	commands: Object.freeze([]),
});

function committedTransaction(batch: UniversalHostBatch | null): UniversalTransaction {
	// The block path commits inside `render`, exactly as the universal path does
	// on an asynchronous transport, so what comes back is a settled transaction.
	// `commit`/`abort` are the synchronous channel of a transaction that has not
	// been sent yet; they refuse rather than pretending to re-run a sent commit.
	const settled: UniversalTransaction = {
		status: 'committed',
		// A render that changed nothing sends no frame. The transaction still has
		// to answer `batch`, so it answers with the empty frame that was not sent.
		batch: batch ?? EMPTY_LYNX_BATCH,
		commit() {
			throw new Error(
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx block commits are asynchronous; this batch is already sent.'
					: 'Octane Lynx OL009',
			);
		},
		commitAsync() {
			return Promise.resolve();
		},
		abort() {
			throw new Error(
				typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
					? 'Octane Lynx block root cannot abort a batch the host has accepted.'
					: 'Octane Lynx OL010',
			);
		},
	};
	return Object.freeze(settled);
}

/**
 * Create the background core a `core: 'block'` bundle drives its root with.
 *
 * One `LynxBlockRoot` over the caller's real transport and container: same
 * identity discipline, same outbound self-check, same acknowledgement
 * handshake, same inbound event routing. Only render is different, because
 * only render is what the Block core does not have yet.
 */
export function createLynxBlockBackgroundCore(
	options: LynxBlockBackgroundCoreOptions,
): LynxBackgroundCore {
	const { container, transport } = options;
	if (typeof options.scheduleMicrotask !== 'function') {
		throw new TypeError('Octane Lynx block root requires a microtask scheduler.');
	}
	// The negotiation the Block core has to respect, read per mount. A main
	// thread that painted a first screen keeps template runs dormant until the
	// background's first batch has adopted or repaired it, so the first commit
	// mounts in the legacy vocabulary and every later one is a run. Without this
	// the whole first mount is rejected as an unnegotiated template run and the
	// page never leaves its first screen.
	const core =
		options.core ??
		createLynxBlockCore({
			templateRuns: () => lynxClientTemplateRunsNegotiated(container),
			...('blockDeltaProducer' in transport
				? { deltaProducer: transport.blockDeltaProducer }
				: null),
		});
	const blockRoot = createLynxBlockRoot({
		container,
		transport,
		transportRoot: options.transportRoot ?? NEXT_BLOCK_TRANSPORT_ROOT++,
		core,
		eventScope: runUniversalEventScope,
	});
	let afterCommitTasks: (() => void)[] = [];
	let afterDepartureCommitTasks: (() => void)[] = [];
	let afterInsertionCommitTasks: (() => void)[] = [];
	let afterLayoutCommitTasks: (() => void)[] = [];
	let afterPassiveCommitTasks: (() => void)[] = [];
	let afterAbortTasks: (() => void)[] = [];
	let passiveTasks: (() => void)[] = [];
	let passiveScheduled = false;
	let acceptedPublicationGeneration = 0;
	let attemptActive = false;
	let commitsInFlight = 0;
	let renderQueueDepth = 0;
	const runTasks = (tasks: readonly (() => void)[]): void => {
		let hasError = false;
		let firstError: unknown;
		for (const task of tasks) {
			try {
				task();
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
			}
		}
		if (hasError) throw firstError;
	};
	const flushPassiveTasks = (): void => {
		passiveScheduled = false;
		if (passiveTasks.length === 0) return;
		const tasks = passiveTasks;
		passiveTasks = [];
		runTasks(tasks);
	};
	const enqueuePassiveTasks = (tasks: readonly (() => void)[]): void => {
		if (tasks.length === 0) return;
		for (const task of tasks) passiveTasks.push(task);
		if (passiveScheduled) return;
		passiveScheduled = true;
		options.scheduleMicrotask(flushPassiveTasks);
	};
	const publishAccepted = (): void => {
		acceptedPublicationGeneration++;
		afterAbortTasks = [];
		let hasError = false;
		let firstError: unknown;
		try {
			// A scope publication may enqueue insertion/layout phases while this
			// drain is running. Publish every semantic scope first, then cross the
			// root-wide insertion and layout boundaries below; otherwise keyed child
			// scopes could interleave insertion(row A), layout(row A), insertion(row B).
			// Departures go first, so a released scope's cleanups precede the
			// effects of whatever replaced it in every root-wide phase below.
			while (afterDepartureCommitTasks.length !== 0 || afterCommitTasks.length !== 0) {
				const departing = afterDepartureCommitTasks.length !== 0;
				const tasks = departing ? afterDepartureCommitTasks : afterCommitTasks;
				if (departing) afterDepartureCommitTasks = [];
				else afterCommitTasks = [];
				try {
					runTasks(tasks);
				} catch (error) {
					if (!hasError) {
						hasError = true;
						firstError = error;
					}
				}
			}
		} finally {
			const insertion = afterInsertionCommitTasks;
			afterInsertionCommitTasks = [];
			const layout = afterLayoutCommitTasks;
			afterLayoutCommitTasks = [];
			try {
				runTasks(insertion);
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
			}
			try {
				runTasks(layout);
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
			}
			const passive = afterPassiveCommitTasks;
			afterPassiveCommitTasks = [];
			// Match the universal root: accepted passive work is not stranded by
			// a layout callback that throws during the same commit.
			enqueuePassiveTasks(passive);
		}
		if (hasError) throw firstError;
	};
	const beginAttempt = (): void => {
		if (attemptActive) return;
		blockRoot.beginAttempt();
		attemptActive = true;
	};
	const abortAttempt = (): boolean => {
		if (!attemptActive) return false;
		attemptActive = false;
		if (!blockRoot.abortAttempt()) return false;
		const tasks = afterAbortTasks;
		afterAbortTasks = [];
		afterCommitTasks = [];
		afterDepartureCommitTasks = [];
		afterInsertionCommitTasks = [];
		afterLayoutCommitTasks = [];
		afterPassiveCommitTasks = [];
		runTasks(tasks);
		return true;
	};
	const resumeAfterFailure = (error: unknown): never => {
		let hasAbortError = false;
		let abortError: unknown;
		try {
			abortAttempt();
		} catch (caught) {
			hasAbortError = true;
			abortError = caught;
		} finally {
			// Keep one empty draft open after every settlement. Hand-written block
			// programs mutate the core before calling context.commit(), so opening
			// only inside renderAsync would leave those public writes unjournaled.
			beginAttempt();
		}
		if (hasAbortError) {
			throw typeof AggregateError === 'function'
				? new AggregateError([error, abortError], 'Lynx block render and rollback both failed.')
				: error;
		}
		throw error;
	};
	const publishAndContinue = (publishRefs: () => void): void => {
		// ACK closes the submitted draft synchronously. Open the next one before
		// lifecycle publication: main may drain a native event before `complete`,
		// and a hand-written handler is allowed to mutate then call commit().
		attemptActive = false;
		beginAttempt();
		afterCommitTasks.push(publishRefs);
		publishAccepted();
	};
	const commitAccepted = async (): Promise<UniversalHostBatch | null> => {
		let frameInFlight = false;
		try {
			return await blockRoot.commit(publishAndContinue, () => {
				frameInFlight = true;
				commitsInFlight++;
			});
		} catch (error) {
			return resumeAfterFailure(error);
		} finally {
			if (frameInFlight) commitsInFlight--;
		}
	};
	const context: LynxBlockProgramContext = Object.freeze({
		root: blockRoot,
		core,
		container,
		commit() {
			return commitAccepted();
		},
		afterCommit(task: () => void): void {
			afterCommitTasks.push(task);
		},
		afterDepartureCommit(task: () => void): void {
			afterDepartureCommitTasks.push(task);
		},
		afterInsertionCommit(task: () => void): void {
			afterInsertionCommitTasks.push(task);
		},
		afterLayoutCommit(task: () => void): void {
			afterLayoutCommitTasks.push(task);
		},
		afterPassiveCommit(task: () => void): void {
			afterPassiveCommitTasks.push(task);
		},
		afterAbort(task: () => void): void {
			afterAbortTasks.push(task);
		},
		schedulePreparation(work: (backpressured: boolean) => void): void {
			options.scheduleMicrotask(() => {
				const backpressured = commitsInFlight !== 0;
				if (LYNX_PROFILE && backpressured) {
					const profile = lynxWireProfile();
					profile.blockRenderPrepares++;
					profile.blockRenderPreparesWhileAck++;
				}
				work(backpressured);
			});
		},
		scheduleMicrotask(work: () => void): void {
			options.scheduleMicrotask(work);
		},
		noteRenderMerge(): void {
			if (LYNX_PROFILE) lynxWireProfile().blockRenderMerges++;
		},
		scheduleRender(work: () => void): Promise<void> {
			renderQueueDepth++;
			if (LYNX_PROFILE) {
				const profile = lynxWireProfile();
				if (renderQueueDepth > profile.blockRenderQueueMaxDepth) {
					profile.blockRenderQueueMaxDepth = renderQueueDepth;
				}
			}
			// The same queue `renderAsync` takes its turn in, for the same
			// reason: one render at a time, one commit in flight at a time. A
			// program driving its own re-render out of band would otherwise
			// overlap a caller's, and both would flush the core.
			const run = renderQueue.then(async () => {
				renderQueueDepth--;
				beginAttempt();
				try {
					flushPassiveTasks();
					work();
				} catch (error) {
					return resumeAfterFailure(error);
				}
				await commitAccepted();
			});
			renderQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return track(run);
		},
	});
	// A derived program holds the block it mounted, so it belongs to this core
	// rather than to the component: two roots rendering the same component are
	// two programs. The memo is load-bearing for identity, not economy —
	// deriving only builds closures (the component's setup runs per render
	// either way), but a second render handed a *fresh* program object would be
	// refused as a program swap by the mounted-program check below.
	const derived = new WeakMap<LynxComponent<unknown>, LynxBlockProgram<unknown>>();
	const programFor = (component: LynxComponent<unknown>): LynxBlockProgram<unknown> => {
		const carried = readLynxBlockProgram(component);
		if (carried !== undefined) return carried;
		let program = derived.get(component);
		if (program === undefined) {
			program = lynxBlockProgramForComponent(component);
			derived.set(component, program);
		}
		return program;
	};
	let mounted: LynxBlockProgram<never> | null = null;
	// Renders serialize. `mounted` is only assigned after `program.mount`
	// yields, so two un-awaited renderAsync calls would otherwise both read
	// `mounted === null` and mount the program twice over one page tree; the
	// universal core supports and coalesces exactly that calling pattern, so
	// the second render must instead run after the first and become an update.
	let renderQueue: Promise<unknown> = Promise.resolve();
	// Every commit this core starts, so `flushTransport` and `unmountAsync` wait
	// for work a program started and did not await rather than tearing the
	// transport down underneath it.
	let pending: Promise<unknown> = Promise.resolve();
	const track = <T>(work: Promise<T>): Promise<T> => {
		// Attach the rejection branch now, while preserving `work` for its caller:
		// a rejection the caller already handled must not resurface out of an
		// unrelated flushTransport(). Chain the fulfilled tracker behind the
		// preceding one so a flush still waits for every started commit. Lynx's
		// background runtime is ES2015 and does not provide Promise.allSettled.
		const settled = work.then(
			() => undefined,
			() => undefined,
		);
		pending = pending.then(() => settled);
		return work;
	};

	return Object.freeze({
		async renderAsync(
			component: UniversalComponent<any>,
			props: unknown,
		): Promise<UniversalTransaction> {
			const program = programFor(component as unknown as LynxComponent<unknown>);
			const run = renderQueue.then(async () => {
				beginAttempt();
				try {
					flushPassiveTasks();
					if (mounted === null) {
						await program.mount(context, props);
						afterCommitTasks.unshift(() => {
							mounted = program as unknown as LynxBlockProgram<never>;
						});
					} else if (mounted !== (program as unknown as LynxBlockProgram<never>)) {
						throw new Error(
							typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
								? 'Octane Lynx block root cannot swap the program it mounted.'
								: 'Octane Lynx OL011',
						);
					} else if (typeof program.update === 'function') {
						await program.update(context, props);
					} else {
						throw new Error(
							(typeof __OCTANE_LYNX_DEVELOPMENT__ === 'undefined' || __OCTANE_LYNX_DEVELOPMENT__
								? 'Octane Lynx block program declined a re-render: it has no update(). '
								: 'Octane Lynx OL012') +
								'A program that accepts new props must implement update().',
						);
					}
				} catch (error) {
					return resumeAfterFailure(error);
				}
				return committedTransaction(await commitAccepted());
			});
			// A rejected render surfaces to its own caller through `run`; it must
			// not wedge every later render behind the same rejection.
			renderQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return track(run);
		},

		async flushTransport() {
			// An accepted lifecycle callback may append another render while the frame
			// that published it is settling. Follow work across accepted publication
			// boundaries, but do not absorb a retry queued after rejection: that retry
			// is a distinct attempt whose failure remains owned by its scheduler path.
			let publication = acceptedPublicationGeneration;
			while (true) {
				const tail = pending;
				await tail;
				// Accepted passive effects run on the host scheduler, which may be
				// serviced only after this promise chain settles (lynx.queueMicrotask).
				// A render they request is tracked synchronously, so one host turn
				// behind the queued flush is enough to observe it before re-reading
				// `pending`.
				if (passiveScheduled) {
					await new Promise<void>((resolve) => options.scheduleMicrotask(resolve));
					continue;
				}
				if (publication === acceptedPublicationGeneration) return;
				publication = acceptedPublicationGeneration;
			}
		},

		async unmountAsync() {
			// Teardown is a render-queue operation, not a snapshot wait on `pending`.
			// Taking a queue position here is the linearization point: work already
			// queued drains before teardown, while a state notification arriving after
			// the request queues behind it and observes the program's accepted disposal.
			const run = renderQueue.then(async () => {
				flushPassiveTasks();
				if (mounted !== null && typeof mounted.unmount === 'function') {
					try {
						await mounted.unmount(context);
						afterCommitTasks.unshift(() => {
							mounted = null;
						});
					} catch (error) {
						return resumeAfterFailure(error);
					}
					await commitAccepted();
				}
			});
			renderQueue = run.then(
				() => undefined,
				() => undefined,
			);
			return track(run);
		},

		dispatchTransportEvent(message: UniversalTransportEventMessage): readonly unknown[] {
			return blockRoot.dispatchTransportEvent(message);
		},

		dispatchHostAttachments(changes: readonly LynxHostAttachmentChange[]): void {
			blockRoot.dispatchHostAttachments(changes);
		},

		acceptsNativeEvent(listener: number, priority: UniversalEventPriority): boolean {
			return blockRoot.acceptsNativeEvent(listener, priority);
		},
	});
}
