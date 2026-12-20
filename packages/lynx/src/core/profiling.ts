// Build-flag-gated wire-cost counters for the dual-thread commit pipeline.
//
// The Lynx transport's dominant costs are proportional to the serialized
// command stream: the background self-check and structured clone, and the
// main-thread validate/prepare/apply/acknowledge stages. Wall-clock timing of
// those stages is host-bound, but the command count and serialized byte size
// of each commit are deterministic for a fixed app and interaction, which
// makes them gateable (see benchmarks/lynx-table). This module is the one
// permanent home for those counters so measurement never needs an ad-hoc
// patch.
//
// `__OCTANE_LYNX_PROFILE__` is substituted by the build (Rspeedy/Rspack/Vite
// `define`, see benchmarks/lynx-table). Production bundles that do not define
// it fold `LYNX_PROFILE` to false and every guarded branch disappears; the
// hot dispatch/receive paths pay nothing. Node-hosted source tests keep the
// `typeof` guard, which reads as disabled.
declare const __OCTANE_LYNX_PROFILE__: boolean | undefined;

export const LYNX_PROFILE: boolean =
	typeof __OCTANE_LYNX_PROFILE__ !== 'undefined' && __OCTANE_LYNX_PROFILE__ === true;

/**
 * The phases of a synchronous first screen, in the order `renderFirstScreenNow`
 * runs them. `render` is the only one that never crosses the host boundary:
 * `renderLynxFirstScreen` takes no PAPI at all, so its whole cost is framework
 * script by construction rather than by subtraction.
 */
export type LynxFirstScreenPhase = 'render' | 'publish' | 'capture' | 'announce';

/**
 * What adoption did with a painted first screen, mirroring
 * `LynxPreparedHostBatch['firstTreeAction']`. Restated here rather than
 * imported because this module is the one thing every realm loads and it owes
 * nothing to the host driver, and because the assignment in `main-thread.ts` is
 * what type-checks the two spellings against each other: a member added there
 * and not here fails at the publish site.
 */
export type LynxFirstTreeAction = 'none' | 'adopt' | 'repair';

/**
 * Per-realm commit-pipeline counters. The background and main threads run in
 * separate realms, so each accumulates its own record under the same global
 * name: background fills the dispatch-side fields, main the receive-side ones.
 * Milliseconds are informational (host-bound); `commits`, `commands`, and
 * `bytes` are deterministic for a fixed app and interaction sequence.
 */
export interface LynxWireProfile {
	/** Commit messages dispatched (background) or applied (main). */
	commits: number;
	/** Host commands across those commits. */
	commands: number;
	/**
	 * Commits that carried no host command at all. `commits` on its own cannot
	 * tell one large batch split into chunks from a stream that ran a render pass
	 * per state change and found nothing to say — both read as "more commits than
	 * changes", and they are opposite facts about a core. Separating them is what
	 * makes a storm's commit count readable.
	 */
	emptyCommits: number;
	/** Serialized commit size, as JSON bytes — a structured-clone-cost proxy. */
	bytes: number;
	/** Background: dev-mode outbound self-check time. */
	selfcheckMs: number;
	/** Background: transport encode time, the walk plus `JSON.stringify`. */
	encodeMs: number;
	/** Background: ContextProxy dispatch (structured clone + delivery) time. */
	dispatchMs: number;
	/** Main: transport decode time, `JSON.parse` plus any unescaping walk. */
	decodeMs: number;
	/** Main: inbound protocol validation time. */
	validateMs: number;
	/** Main: prepareLynxHostBatch staging time. */
	prepareMs: number;
	/** Main: prepared.apply() time, including the Element PAPI flush. */
	applyMs: number;
	/** Main: acknowledgement handle computation + dispatch time. */
	ackMs: number;
	/** Block: highest queued state-render depth, whether immediately runnable or backpressured. */
	blockRenderQueueMaxDepth: number;
	/** Block: newer notifications folded into the one bounded pending render. */
	blockRenderMerges: number;
	/** Block: compiler-proved scalar preparations executed off the ACK queue. */
	blockRenderPrepares: number;
	/** Block: preparations that overlapped an unacknowledged host frame. */
	blockRenderPreparesWhileAck: number;
	/** Block: non-empty host round trips started, including rejected attempts. */
	blockAckRoundTrips: number;
	/**
	 * Block: keyed-range `@for` bodies evaluated, one per `list.render(item)`.
	 * With `blockRangeScans` and `blockRangeRows`, this is what an update had to
	 * look at to find what changed (#377), as distinct from what it then sent.
	 */
	blockRangeBodies: number;
	/** Block: items visited by the keyed range's identity, swap, and removal scans. */
	blockRangeScans: number;
	/** Block: items visited by the keyed range's conservative per-row render loop. */
	blockRangeRows: number;
	/** Profiling-only shadow commits fully expressible by the typed delta ABI. */
	deltaCommits: number;
	/** Profiling-only shadow commits that still require the command ABI. */
	deltaMisses: number;
	/** Typed delta operations produced by expressible shadow commits. */
	deltaOps: number;
	/** Encoded typed-delta JSON bytes, excluding the unchanged transport envelope. */
	deltaBytes: number;
	/**
	 * Main: the first-screen phase currently running, or null outside one.
	 *
	 * This is the only counter here that is published for something else to read
	 * rather than accumulated for a report. A host-boundary instrument that wraps
	 * the Element PAPI sees every call but not which part of the first screen
	 * issued it, and the first screen is one uninterrupted synchronous run, so
	 * there is no other moment at which the two can be joined. Reading this marker
	 * at call time is what lets such an instrument attribute host time to a phase.
	 * The direction matters: the framework publishes, and never reads back.
	 */
	firstScreenPhase: LynxFirstScreenPhase | null;
	/**
	 * Main: wall time inside each first-screen phase. The first screen runs once
	 * per root and goes through none of the commit stages above — it is
	 * `renderFirstScreenNow`, not a commit — so these are the only counters that
	 * describe it at all.
	 */
	firstScreenRenderMs: number;
	firstScreenPublishMs: number;
	firstScreenCaptureMs: number;
	firstScreenAnnounceMs: number;
	/**
	 * Main: what the comparator decided for the first-tree commit, or null until
	 * one has been prepared.
	 *
	 * Published for something else to read, like `firstScreenPhase` and for the
	 * same reason one step later (issue #215 D7). A first screen the main thread
	 * painted is either adopted by the background that describes it or repaired
	 * over the command path, and the two cost wildly different things while
	 * looking identical from outside: both end with a correct page. An
	 * instrument measuring the window after paint without reading this would
	 * report a repaint as an adoption and never know.
	 */
	firstTreeAction: LynxFirstTreeAction | null;
	/**
	 * Main: 1 once the first-tree lifecycle has ended, and 0 before that.
	 *
	 * The end is not one moment for every outcome: an adoption ends at
	 * hand-over, a repair or a run that carried no first tree at all ends with
	 * the commit that decided so. This is the single answer to "is any of it
	 * still coming", which is what a window that has to close on it needs, and
	 * it is deliberately not a wall clock — a profiler owns the milliseconds.
	 */
	firstTreeSettled: number;
	/** Main: build-proven addressed program runs retained by first-screen capture. */
	firstTreeProgramManifestRuns: number;
	/** Main: those runs matched by an addressed background mount during adoption. */
	firstTreeProgramManifestMatches: number;
	/** Main: program-painted hosts that still reached the legacy per-host comparator. */
	firstTreeProgramNodeComparisons: number;
	/** Main: proof-covered program runs transferred as compressed ownership journals. */
	firstTreeProgramOwnershipRuns: number;
	/** Main: physical hosts retained by those compressed ownership journals. */
	firstTreeProgramOwnershipHosts: number;
	/** Main: compressed ownership runs that are still live in host containers. */
	firstTreeProgramOwnershipLiveRuns: number;
	/** Main: hosts that are still owned by a compressed run rather than a node journal. */
	firstTreeProgramOwnershipLiveHosts: number;
	/** Main: hosts promoted out of compressed ownership by a later sparse mutation. */
	firstTreeProgramOwnershipPromotedHosts: number;
	/** Main: why a proof-covered adoption could not retain run-level ownership. */
	firstTreeProgramOwnershipFallback: string | null;
	/** Background: first-tree manifest batches promoted to addressed runs. */
	firstTreeProgramCompactions: number;
	/** Background: why a manifest batch retained its complete host description. */
	firstTreeProgramCompactionFallback: string | null;
	/**
	 * Main: hand-over time — draining the events the adoption gated, releasing
	 * the first-screen journal, and reopening background calls. The counterpart
	 * to `prepareMs` and `applyMs` for the half of adoption that runs a message
	 * later, and 0 for a run that never adopted.
	 */
	handOverMs: number;
	/** Main: destroy-run expansion into certified teardown commands. */
	destroyRunExpandMs: number;
	/** Main: dense direct certification or expanded full-teardown validation. */
	denseValidateMs: number;
	/** Main: explicit native-event detach or structural journal release during dense apply. */
	eventDetachMs: number;
	/** Main: Element PAPI removal during dense destroy-run apply. */
	papiRemoveMs: number;
	/** Main: accepted-state and dense-store release during destroy-run apply. */
	denseReleaseMs: number;
	/** Main: commands synthesized from accepted state for destroy-run batches. */
	synthesizedCommands: number;
	/** Main: explicit Element PAPI native-event detachments completed during dense apply. */
	eventDetachCount: number;
	/** Main: Element PAPI removals completed during dense destroy-run apply. */
	papiRemoveCount: number;
	/** Main: dense host records released by destroy-run apply. */
	denseReleaseHostCount: number;
	/** Main: eligible addressed runs executed by a resident straight-line driver. */
	programRunDriverRuns: number;
	/** Main: row instances painted by resident straight-line run drivers. */
	programRunDriverRows: number;
	/** Main: physical hosts created by non-list compiled-program run attempts. */
	programRunOwnedHosts: number;
	/** Main: host references kept in those runs for later-observable nodes. */
	programRunRetainedHostRefs: number;
	/** Main: template-static host references omitted from long-lived run state. */
	programRunReleasedHostRefs: number;
	/** Main: retained host references still live in non-list compiled-program runs. */
	programRunLiveRetainedHostRefs: number;
	/** Main: eligible addressed runs that retained the descriptor interpreter. */
	programRunDriverFallbacks: number;
	/** Main: why the latest eligible addressed run retained the descriptor interpreter. */
	programRunDriverFallback: string | null;
	/** Main: fresh native-list cells painted by resident straight-line drivers. */
	listProgramCellRuns: number;
	/** Main: physical hosts painted by resident native-list cell drivers. */
	listProgramCellHosts: number;
	/** Main: later-observable host references retained by physical native-list cells. */
	listProgramCellRetainedHostRefs: number;
	/** Main: template-static host references released after native-list cell creation. */
	listProgramCellReleasedHostRefs: number;
	/** Main: retained host references still live in physical native-list cells. */
	listProgramCellLiveRetainedHostRefs: number;
	/** Main: logical native-list descriptors built after a per-instance cache miss. */
	listProgramItemDescriptorBuilds: number;
	/** Main: native-list descriptor plans built from immutable template metadata. */
	listProgramItemDescriptorPlanBuilds: number;
	/** Main: dynamic list metadata values read while building logical descriptors. */
	listProgramItemDescriptorValueReads: number;
	/** Main: physical cells resolved while settling an accepted logical-list delta. */
	listProgramCellSettlementLookups: number;
	/** Main: cell-scoped values arrays copied for legacy drivers or worklet rewriting. */
	listProgramCellValueCopies: number;
	/** Main: addressed native-list cells that retained generic materialization. */
	listProgramCellFallbacks: number;
	/** Main: why the latest addressed native-list cell retained the generic path. */
	listProgramCellFallback: string | null;
}

interface LynxProfileGlobals {
	__OCTANE_LYNX_PROF?: LynxWireProfile;
}

/** The realm's counter record, created on first use. */
export function lynxWireProfile(): LynxWireProfile {
	const globals = globalThis as LynxProfileGlobals;
	return (globals.__OCTANE_LYNX_PROF ??= {
		commits: 0,
		commands: 0,
		emptyCommits: 0,
		bytes: 0,
		selfcheckMs: 0,
		encodeMs: 0,
		dispatchMs: 0,
		decodeMs: 0,
		validateMs: 0,
		prepareMs: 0,
		applyMs: 0,
		ackMs: 0,
		blockRenderQueueMaxDepth: 0,
		blockRenderMerges: 0,
		blockRenderPrepares: 0,
		blockRenderPreparesWhileAck: 0,
		blockAckRoundTrips: 0,
		blockRangeBodies: 0,
		blockRangeScans: 0,
		blockRangeRows: 0,
		deltaCommits: 0,
		deltaMisses: 0,
		deltaOps: 0,
		deltaBytes: 0,
		firstScreenPhase: null,
		firstScreenRenderMs: 0,
		firstScreenPublishMs: 0,
		firstScreenCaptureMs: 0,
		firstScreenAnnounceMs: 0,
		firstTreeAction: null,
		firstTreeSettled: 0,
		firstTreeProgramManifestRuns: 0,
		firstTreeProgramManifestMatches: 0,
		firstTreeProgramNodeComparisons: 0,
		firstTreeProgramOwnershipRuns: 0,
		firstTreeProgramOwnershipHosts: 0,
		firstTreeProgramOwnershipLiveRuns: 0,
		firstTreeProgramOwnershipLiveHosts: 0,
		firstTreeProgramOwnershipPromotedHosts: 0,
		firstTreeProgramOwnershipFallback: null,
		firstTreeProgramCompactions: 0,
		firstTreeProgramCompactionFallback: null,
		handOverMs: 0,
		destroyRunExpandMs: 0,
		denseValidateMs: 0,
		eventDetachMs: 0,
		papiRemoveMs: 0,
		denseReleaseMs: 0,
		synthesizedCommands: 0,
		eventDetachCount: 0,
		papiRemoveCount: 0,
		denseReleaseHostCount: 0,
		programRunDriverRuns: 0,
		programRunDriverRows: 0,
		programRunOwnedHosts: 0,
		programRunRetainedHostRefs: 0,
		programRunReleasedHostRefs: 0,
		programRunLiveRetainedHostRefs: 0,
		programRunDriverFallbacks: 0,
		programRunDriverFallback: null,
		listProgramCellRuns: 0,
		listProgramCellHosts: 0,
		listProgramCellRetainedHostRefs: 0,
		listProgramCellReleasedHostRefs: 0,
		listProgramCellLiveRetainedHostRefs: 0,
		listProgramItemDescriptorBuilds: 0,
		listProgramItemDescriptorPlanBuilds: 0,
		listProgramItemDescriptorValueReads: 0,
		listProgramCellSettlementLookups: 0,
		listProgramCellValueCopies: 0,
		listProgramCellFallbacks: 0,
		listProgramCellFallback: null,
	});
}

/**
 * Count one outbound message; commits also add commands and wire bytes.
 *
 * `encoded` is the string the transport is about to dispatch, so `bytes` is the
 * exact wire length rather than a re-serialization of the same message — which
 * is both cheaper and, unlike a second `JSON.stringify`, unable to disagree
 * with what was actually sent.
 */
export function profileOutboundMessage(
	profile: LynxWireProfile,
	message: unknown,
	encoded: string,
): void {
	const record = message as { type?: unknown; batch?: { commands?: readonly unknown[] } };
	if (record.type !== 'commit') return;
	profile.commits += 1;
	if ((record.batch?.commands?.length ?? 0) === 0) profile.emptyCommits += 1;
	profile.commands += record.batch?.commands?.length ?? 0;
	profile.bytes += encoded.length;
}

/**
 * Close the first-screen phase that is open and start `phase`; `null` ends the
 * sequence.
 *
 * One statement between existing statements, rather than a wrapper that takes
 * the phase body as a callback. `renderFirstScreenNow` returns early when a
 * rendered tree turns out to be unadoptable, and settles the source through a
 * `catch` and a `finally` when it faults — control flow the first screen's own
 * cleanup contract depends on, and which threading four closures through it
 * would rewrite. Marking is not allowed to be the reason any of that changes.
 *
 * Closing on `null` from a `finally` is what keeps a faulted or declined first
 * screen from leaving a phase open for whatever runs next in the realm.
 */
export function markFirstScreenPhase(phase: LynxFirstScreenPhase | null): void {
	if (!LYNX_PROFILE) return;
	const profile = lynxWireProfile();
	const now = performance.now();
	const open = profile.firstScreenPhase;
	if (open !== null) {
		const elapsed = now - firstScreenPhaseStart;
		if (open === 'render') profile.firstScreenRenderMs += elapsed;
		else if (open === 'publish') profile.firstScreenPublishMs += elapsed;
		else if (open === 'capture') profile.firstScreenCaptureMs += elapsed;
		else profile.firstScreenAnnounceMs += elapsed;
	}
	profile.firstScreenPhase = phase;
	firstScreenPhaseStart = now;
}

// Realm-local, not a profile field: the open phase's start is scratch for the
// next `markFirstScreenPhase` call, where every field on the record is either
// accumulated across the run or published for an instrument to read.
let firstScreenPhaseStart = 0;
