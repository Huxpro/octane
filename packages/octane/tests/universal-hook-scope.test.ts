// Issue-#135 item 1b — hook cells for a core that is not a universal root.
//
// `useState` and its neighbours reach their cell through two pieces of module
// state in `universal-core.ts`: the render attempt and the owner the claim
// controller resolves. Only `UniversalRootImpl` sets them, so a second core in
// this family — one that owns its own commit protocol — cannot run a compiled
// component's setup, even though the hook functions are already linked into
// its bundle by the application module that calls them.
//
// `createUniversalHookScope` is the seam that lets it. These cases pin what the
// seam promises, and they call the hooks directly with explicit slots rather
// than through a compiled component: the claim is about the cells, and a
// component in the way would make a failure ambiguous between the two.
//
// The scheduling half is the part worth stating twice. An update raised by a
// *committed* setter — a tap handler, a timer — has no render in flight, so it
// schedules. An update raised *during* a render has one, so it does not: it
// folds into the draft cell and the render runs again inside the same attempt
// until it settles. Getting that backwards is an infinite loop in one direction
// and a dropped update in the other, so both have their own case.
import { describe, expect, it } from 'vitest';

import {
	__useLinkedStateWithGetter,
	createContext,
	createUniversalHookScope,
	startTransition,
	useActionState,
	useCallback,
	useContext,
	useEffect,
	useEffectEvent,
	useId,
	useImperativeHandle,
	useInsertionEffect,
	useLayoutEffect,
	useLinkedState,
	useMemo,
	useOptimistic,
	useRef,
	useState,
	useReducer,
	useSyncExternalStore,
	useTransition,
	type UniversalContext,
	type UniversalHookScope,
} from 'octane/universal/native';

/** A scope plus the schedule calls it made, which is half of what is asserted. */
function scopeWithLog() {
	const scheduled: number[] = [];
	let renders = 0;
	const scope = createUniversalHookScope({
		renderer: 'test',
		scheduleRender() {
			scheduled.push(renders);
		},
	});
	return {
		scope,
		scheduled,
		/** Render, commit, and hand back what the setup returned. */
		pass<T>(setup: () => T): T {
			renders += 1;
			const value = scope.render(setup);
			scope.commit();
			return value;
		},
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

/**
 * A transition-capable scope whose host microtasks run on the real queue.
 * Errors a host microtask throws are collected instead of escaping the test.
 */
function actionScope() {
	const errors: unknown[] = [];
	const scope = createUniversalHookScope({
		renderer: 'test',
		scheduleRender() {},
		scheduleTransitionRender() {},
		// useActionState retargets its queue to an accepted action in a layout effect.
		scheduleLayoutEffectCommit(task) {
			task();
		},
		scheduleMicrotask(task) {
			queueMicrotask(() => {
				try {
					task();
				} catch (error) {
					errors.push(error);
				}
			});
		},
	});
	return {
		scope,
		errors,
		/** Render every promoted transition lane when one is waiting, then commit. */
		pass<T>(setup: () => T): T {
			const value = scope.hasTransitionWork() ? scope.renderTransition(setup) : scope.render(setup);
			scope.commit();
			return value;
		},
	};
}

async function drainActions(): Promise<void> {
	for (let index = 0; index < 20; index++) await Promise.resolve();
}

describe('universal hook scope', () => {
	it('shows an out-of-action optimistic value once and then reverts through host scheduling', () => {
		const renders: unknown[] = [];
		const transitions: unknown[] = [];
		const microtasks: Array<() => void> = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				renders.push(slot);
			},
			scheduleTransitionRender(slot) {
				transitions.push(slot);
			},
			scheduleMicrotask(task) {
				microtasks.push(task);
			},
		});
		let add!: (value: number) => void;
		const setup = (): number => {
			const [value, update] = useOptimistic(
				10,
				(current: number, next: number) => current + next,
				'optimistic',
			);
			add = update;
			return value;
		};

		expect(scope.render(setup)).toBe(10);
		scope.commit();
		add(5);
		expect(renders).toHaveLength(1);
		expect(scope.render(setup)).toBe(15);
		scope.commit();
		// Outside an action the revert is its own transition, which the host
		// schedules like any other transition render.
		while (microtasks.length !== 0) microtasks.shift()!();
		expect(transitions).toHaveLength(1);
		expect(scope.hasTransitionWork()).toBe(true);
		expect(scope.renderTransition(setup)).toBe(10);
		scope.commit();
		scope.dispose();
	});

	it('keeps an action-state queue running after reporting an action error', async () => {
		const { errors, pass, scope } = actionScope();
		const calls: Array<[number, number]> = [];
		const setup = () => {
			const [state, run, pending] = useActionState(
				(previous: number, payload: number) => {
					calls.push([previous, payload]);
					if (payload < 0) throw new Error('action failed');
					return previous + payload;
				},
				10,
				undefined,
				'action',
			);
			return { state, run, pending };
		};

		const mounted = pass(setup);
		expect(mounted).toMatchObject({ state: 10, pending: false });
		mounted.run(-1);
		mounted.run(5);
		await drainActions();

		expect(calls).toEqual([
			[10, -1],
			[10, 5],
		]);
		// A scope has no semantic parent that could own a boundary, so the error
		// surfaces exactly once through the adopting host's microtask service.
		expect(errors).toEqual([new Error('action failed')]);
		expect(pass(setup)).toMatchObject({ state: 15, pending: false });
		scope.dispose();
	});

	it('keeps one action-state dispatcher and runs queued work with the action accepted at dispatch', async () => {
		const { pass, scope } = actionScope();
		const gate = deferred<void>();
		const calls: string[] = [];
		const setup = (version: string) => () => {
			const [state, run, pending] = useActionState(
				async (previous: string, payload: string) => {
					calls.push(`${version}:${payload}`);
					if (payload === 'first') await gate.promise;
					return `${previous}|${version}:${payload}`;
				},
				'init',
				undefined,
				'action',
			);
			return { state, run, pending };
		};

		const first = pass(setup('v1'));
		const second = pass(setup('v2'));
		// The DOM runtime hands out one dispatcher for the hook's lifetime, even
		// when the action is a fresh inline closure on every render.
		expect(second.run).toBe(first.run);

		first.run('first');
		first.run('second');
		await drainActions();
		// The dispatcher captured on the first render runs the accepted action.
		expect(calls).toEqual(['v2:first']);

		// A rejected attempt must not publish its action to queued work.
		scope.render(setup('rejected'));
		scope.abort();
		const third = pass(setup('v3'));
		expect(third).toMatchObject({ state: 'init', pending: true });
		expect(third.run).toBe(first.run);

		gate.resolve();
		await drainActions();
		expect(calls).toEqual(['v2:first', 'v2:second']);
		const settled = pass(setup('v3'));
		expect(settled).toMatchObject({ state: 'init|v2:first|v2:second', pending: false });
		expect(settled.run).toBe(first.run);
		scope.dispose();
	});

	it('runs action-state work in a transition so optimistic updates hold until it settles', async () => {
		const { pass, scope } = actionScope();
		const gate = deferred<void>();
		let addOptimistic!: (value: number) => void;
		const setup = () => {
			const [state, run, pending] = useActionState(
				async (previous: number, payload: number) => {
					addOptimistic(payload);
					await gate.promise;
					return previous + payload;
				},
				10,
				undefined,
				'action',
			);
			const [optimistic, add] = useOptimistic(
				state,
				(current: number, next: number) => current + next,
				'optimistic',
			);
			addOptimistic = add;
			return { state, optimistic, pending, run };
		};

		pass(setup).run(5);
		await drainActions();
		expect(pass(setup)).toMatchObject({ state: 10, optimistic: 15, pending: true });
		// Outside a transition an optimistic value reverts on the next microtask.
		// Inside the action's transition it holds until the action settles.
		await drainActions();
		expect(pass(setup)).toMatchObject({ state: 10, optimistic: 15, pending: true });

		gate.resolve();
		await drainActions();
		expect(pass(setup)).toMatchObject({ state: 15, optimistic: 15, pending: false });
		scope.dispose();
	});

	it('publishes imperative handles only from accepted visible hook-scope drafts', () => {
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit(task) {
				task();
			},
		});
		const history: Array<string | null> = [];
		let current: string | null = null;
		const ref = (value: { readonly label: string } | null) => {
			current = value?.label ?? null;
			history.push(current);
		};
		const render = (label: string): void =>
			scope.render(() => useImperativeHandle(ref, () => ({ label }), [label], 'handle'));

		render('alpha');
		expect(current).toBeNull();
		expect(history).toEqual([]);
		scope.commit();
		expect(current).toBe('alpha');

		render('beta');
		expect(current).toBe('alpha');
		scope.abort();
		expect(history).toEqual(['alpha']);

		render('beta');
		scope.commit(false);
		expect(current).toBeNull();
		expect(history).toEqual(['alpha', null]);

		render('gamma');
		scope.commit(false);
		expect(history).toEqual(['alpha', null]);
		scope.commit(true);
		expect(current).toBe('gamma');

		scope.dispose();
		expect(current).toBeNull();
		expect(history).toEqual(['alpha', null, 'gamma', null]);
	});

	it('activates effect events only from the latest accepted hook-scope draft', () => {
		const scope = createUniversalHookScope({ renderer: 'test', scheduleRender() {} });
		const render = (value: string): (() => string) =>
			scope.render(() => useEffectEvent(() => value, 'event'));

		const event = render('alpha');
		expect(() => event()).toThrow(/cannot run before commit/);
		scope.commit();
		expect(event()).toBe('alpha');

		expect(render('beta')).toBe(event);
		expect(event()).toBe('alpha');
		scope.abort();
		expect(event()).toBe('alpha');

		expect(render('gamma')).toBe(event);
		expect(event()).toBe('alpha');
		scope.commit();
		expect(event()).toBe('gamma');
		scope.dispose();
		expect(() => event()).toThrow(/cannot run before commit/);
	});

	it('publishes linked-state source generations only when the adopting host commits', () => {
		const scheduled: unknown[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				scheduled.push(slot);
			},
		});
		let update!: (value: string | ((previous: string) => string)) => void;
		const render = (source: string): string =>
			scope.render(() => {
				const [value, setValue] = useLinkedState<string, string>(
					source,
					(next, previous) =>
						previous === undefined ? `initial:${next}` : `${next}<-${previous.value}`,
					undefined,
					'linked',
				);
				update = setValue;
				return value;
			});
		const pass = (source: string): string => {
			const value = render(source);
			scope.commit();
			return value;
		};

		expect(pass('alpha')).toBe('initial:alpha');
		update((value) => value + '!');
		expect(scheduled).toEqual(['linked']);
		expect(pass('alpha')).toBe('initial:alpha!');

		expect(render('beta')).toBe('beta<-initial:alpha!');
		scope.abort();
		expect(pass('alpha')).toBe('initial:alpha!');
		expect(pass('beta')).toBe('beta<-initial:alpha!');
		scope.dispose();
	});

	it('projects local linked-state edits while preserving source reconciliation', () => {
		const scheduled: unknown[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				scheduled.push(slot);
			},
		});
		let update!: (value: string | ((previous: string) => string)) => void;
		let getValue!: () => string;
		const render = (source: string): string =>
			scope.render(() => {
				const [value, setValue, get] = __useLinkedStateWithGetter<string, string>(
					source,
					(next, previous) =>
						previous === undefined ? `initial:${next}` : `${next}<-${previous.value}`,
					undefined,
					'linked',
				);
				update = setValue;
				getValue = get;
				return value;
			});

		expect(render('alpha')).toBe('initial:alpha');
		scope.commit();
		update((value) => value + '!');
		expect(scheduled).toEqual(['linked']);

		let projected = '';
		expect(
			scope.renderDirty(['linked'], (sources) => {
				projected = sources[0]!() as string;
			}),
		).toBe(true);
		expect(projected).toBe('initial:alpha!');
		scope.abort();

		expect(
			scope.renderDirty(['linked'], (sources) => {
				projected = sources[0]!() as string;
			}),
		).toBe(true);
		scope.commit();
		expect(getValue()).toBe('initial:alpha!');

		expect(render('beta')).toBe('beta<-initial:alpha!');
		scope.commit();
		scope.dispose();
	});

	it('declines linked-state projection when no current-value getter exists', () => {
		const scope = createUniversalHookScope({ renderer: 'test', scheduleRender() {} });
		scope.render(() =>
			useLinkedState<string, string>('alpha', (source) => `initial:${source}`, undefined, 'linked'),
		);
		scope.commit();
		let ran = false;
		expect(
			scope.renderDirty(['linked'], () => {
				ran = true;
			}),
		).toBe(false);
		expect(ran).toBe(false);
		scope.dispose();
	});

	it('keeps a state cell across renders and schedules when a committed setter writes it', () => {
		const { scope, scheduled, pass } = scopeWithLog();

		let set!: (value: number | ((previous: number) => number)) => void;
		const first = pass(() => {
			const [value, update] = useState(1, 'count');
			set = update;
			return value;
		});
		expect(first).toBe(1);
		expect(scheduled).toEqual([]);

		// No render is in flight, so this is the committed path: the update is
		// queued and the core is asked to render again.
		//
		// A functional updater rather than a value, deliberately: replaying a
		// plain `set(2)` lands on 2 again, so a commit that failed to drain the
		// queue would be indistinguishable from one that drained it.
		set((previous) => previous + 1);
		expect(scheduled).toEqual([1]);

		expect(pass(() => useState(1, 'count')[0])).toBe(2);

		// The queue drained on commit, so a third render re-reads the cell
		// rather than folding the increment into it a second time.
		expect(pass(() => useState(1, 'count')[0])).toBe(2);
		expect(scheduled).toEqual([1]);
		scope.dispose();
	});
	it('projects named state and reducer queues without rerunning the component', () => {
		const scheduled: unknown[] = [];
		const accepted: (() => void)[] = [];
		const lifecycle: string[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				scheduled.push(slot);
			},
			scheduleLayoutEffectCommit(task) {
				accepted.push(task);
			},
		});
		let setCount!: (value: number | ((previous: number) => number)) => void;
		let addTotal!: (value: number) => void;

		scope.render(() => {
			const [, updateCount] = useState(1, 'count');
			const [, dispatchTotal] = useReducer(
				(state: number, value: number) => state + value,
				10,
				'total',
			);
			useLayoutEffect(
				() => {
					lifecycle.push('create');
					return () => lifecycle.push('cleanup');
				},
				[],
				'effect',
			);
			setCount = updateCount;
			addTotal = dispatchTotal;
		});
		scope.commit();
		accepted.shift()!();
		expect(lifecycle).toEqual(['create']);

		setCount((previous) => previous + 1);
		addTotal(2);
		addTotal(3);
		expect(scheduled).toEqual(['count', 'total', 'total']);

		let projected: readonly unknown[] = [];
		expect(
			scope.renderDirty(['count', 'total'], (sources) => {
				projected = sources.map((read) => read());
			}),
		).toBe(true);
		expect(projected).toEqual([2, 15]);
		scope.abort();

		// Abort retains both queues; the retry projects the same values and only
		// its accepted transaction drains them.
		expect(
			scope.renderDirty(['count', 'total'], (sources) => {
				projected = sources.map((read) => read());
			}),
		).toBe(true);
		expect(projected).toEqual([2, 15]);
		scope.commit();
		expect(accepted).toEqual([]);
		expect(lifecycle).toEqual(['create']);

		const published = scope.render(() => [
			useState(0, 'count')[0],
			useReducer((state: number, value: number) => state + value, 0, 'total')[0],
		]);
		expect(published).toEqual([2, 15]);
		scope.abort();

		scope.dispose();
		accepted.shift()!();
		expect(lifecycle).toEqual(['create', 'cleanup']);
	});

	it('detaches a projected draft while an older host transaction is in flight', () => {
		const { scope, pass } = scopeWithLog();
		let set!: (value: number | ((previous: number) => number)) => void;
		pass(() => {
			const [, update] = useState(0, 'count');
			set = update;
		});

		set((previous) => previous + 1);
		let first = -1;
		expect(
			scope.renderDirty(['count'], (sources) => {
				first = sources[0]!() as number;
			}),
		).toBe(true);

		set((previous) => previous + 1);
		let projected = -1;
		const prepared = scope.prepareDirty(['count'], (sources) => {
			projected = sources[0]!() as number;
		});
		expect(first).toBe(1);
		expect(projected).toBe(2);

		// This arrived after the detached boundary. Neither accepted transaction
		// may consume it, even though both projected through the same queue object.
		set((previous) => previous + 1);
		scope.commit();
		prepared!.commit();

		let remaining = -1;
		expect(
			scope.renderDirty(['count'], (sources) => {
				remaining = sources[0]!() as number;
			}),
		).toBe(true);
		expect(remaining).toBe(3);
		scope.commit();
		expect(pass(() => useState(0, 'count')[0])).toBe(3);
		scope.dispose();
	});

	it('refuses an unknown dirty slot before opening a transaction', () => {
		const { scope, pass } = scopeWithLog();
		let set!: (value: number) => void;
		pass(() => {
			const [, update] = useState(1, 'count');
			set = update;
		});
		set(4);

		let ran = false;
		expect(
			scope.renderDirty(['missing'], () => {
				ran = true;
			}),
		).toBe(false);
		expect(ran).toBe(false);
		expect(pass(() => useState(0, 'count')[0])).toBe(4);
		scope.dispose();
	});

	it('folds an update raised during a render into that render instead of scheduling', () => {
		const { scope, scheduled } = scopeWithLog();

		const seen: number[] = [];
		scope.render(() => {
			const [value, update] = useState(0, 'count');
			seen.push(value);
			// Raised while this render is in flight: there is a draft cell to
			// write, so it settles inside this attempt rather than scheduling.
			if (value === 0) update(7);
		});
		expect(seen).toEqual([0, 7]);
		expect(scheduled).toEqual([]);
		scope.commit();

		// And the settled value is what was published, not the initial one.
		expect(scope.render(() => useState(0, 'count')[0])).toBe(7);
		expect(scheduled).toEqual([]);
		scope.dispose();
	});

	it('caps a setup that writes its own state forever instead of hanging', () => {
		const { scope } = scopeWithLog();
		expect(() =>
			scope.render(() => {
				const [value, update] = useState(0, 'count');
				update(value + 1);
			}),
		).toThrow(/Too many universal render-phase updates/);
		scope.dispose();
	});

	it('schedules nothing when a committed setter writes the value already there', () => {
		const { scope, scheduled, pass } = scopeWithLog();
		let set!: (value: number) => void;
		pass(() => {
			const [, update] = useState(3, 'count');
			set = update;
		});

		set(3);
		expect(scheduled).toEqual([]);

		set(4);
		expect(scheduled).toEqual([1]);
		scope.dispose();
	});

	it('holds memo and ref cells across renders on the same terms as a root', () => {
		const { scope, pass } = scopeWithLog();

		const computed: number[] = [];
		const render = (dep: number) =>
			pass(() => {
				const memo = useMemo(
					() => {
						computed.push(dep);
						return { dep };
					},
					[dep],
					'memo',
				);
				const callback = useCallback(() => dep, [dep], 'callback');
				const ref = useRef(0, 'ref');
				ref.current += 1;
				return { memo, callback, ref };
			});

		const a = render(1);
		const b = render(1);
		expect(computed).toEqual([1]);
		expect(b.memo).toBe(a.memo);
		expect(b.callback).toBe(a.callback);
		// One ref cell, written twice — not two cells written once.
		expect(b.ref.current).toBe(2);

		const c = render(2);
		expect(computed).toEqual([1, 2]);
		expect(c.memo).not.toBe(a.memo);
		expect(c.ref.current).toBe(3);
		scope.dispose();
	});

	it('leaves the committed cells alone when a render is aborted', () => {
		const { scope, pass } = scopeWithLog();
		pass(() => useState(1, 'count'));

		expect(
			scope.render(() => {
				const [, update] = useState(1, 'count');
				update(9);
				return useState(1, 'count')[0];
			}),
		).toBe(9);
		scope.abort();

		// That render settled on 9 in its draft. Committing nothing means the
		// next render starts from the published cell, not from the draft.
		expect(pass(() => useState(1, 'count')[0])).toBe(1);
		scope.dispose();
	});

	it('ignores a setter that fires after the scope is disposed', () => {
		const { scope, scheduled, pass } = scopeWithLog();
		let set!: (value: number) => void;
		pass(() => {
			const [, update] = useState(0, 'count');
			set = update;
		});

		scope.dispose();
		set(5);
		expect(scheduled).toEqual([]);
		expect(() => scope.render(() => undefined)).toThrow(/disposed/);
	});

	it('refuses a setup that declares an effect instead of never running it', () => {
		const { scope } = scopeWithLog();
		// The refusal is the contract: a scope has no commit phase, so an
		// accepted effect would be a subscription that silently never happens.
		expect(() =>
			scope.render(() => {
				useState(0, 'count');
				useEffect(() => undefined, [], 'subscribe');
			}),
		).toThrow(/declared an effect/);
		// The refused render left no draft, so nothing publishes.
		scope.commit();
		expect(scope.render(() => useState(3, 'count')[0])).toBe(3);
		scope.dispose();
	});

	it('judges effects by the settled pass, not by every pass a render took', () => {
		const { scope } = scopeWithLog();
		// The first pass declares an effect and then writes state, so the render
		// runs again; the settled pass declares none. Judging the accumulated
		// list would refuse a component whose final render is effect-free.
		expect(
			scope.render(() => {
				const [value, update] = useState(0, 'count');
				if (value === 0) {
					useEffect(() => undefined, [], 'subscribe');
					update(1);
				}
				return value;
			}),
		).toBe(1);
		scope.dispose();
	});

	it('publishes layout-effect subscriptions only through the accepting core', () => {
		const scheduled: number[] = [];
		const accepted: (() => void)[] = [];
		const lifecycle: string[] = [];
		let snapshot = 1;
		let notify: (() => void) | null = null;
		const subscribe = (listener: () => void) => {
			lifecycle.push('subscribe');
			notify = listener;
			return () => {
				lifecycle.push('unsubscribe');
				notify = null;
			};
		};
		const getSnapshot = () => snapshot;
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {
				scheduled.push(snapshot);
			},
			scheduleLayoutEffectCommit(task) {
				accepted.push(task);
			},
		});

		expect(
			scope.render(() => useSyncExternalStore(subscribe, getSnapshot, undefined, 'store')),
		).toBe(1);
		scope.commit();
		// Publishing cells is not host acceptance: the subscription must not become
		// live until the owning core says the frame was accepted.
		expect(lifecycle).toEqual([]);
		expect(accepted).toHaveLength(1);
		accepted.shift()!();
		expect(lifecycle).toEqual(['subscribe']);

		// A notification whose selected snapshot did not move schedules no render.
		notify!();
		expect(scheduled).toEqual([]);
		snapshot = 2;
		notify!();
		expect(scheduled).toEqual([2]);

		expect(
			scope.render(() => useSyncExternalStore(subscribe, getSnapshot, undefined, 'store')),
		).toBe(2);
		scope.commit();
		accepted.shift()!();
		// The stable subscribe function keeps the established connection.
		expect(lifecycle).toEqual(['subscribe']);

		scope.dispose();
		expect(lifecycle).toEqual(['subscribe']);
		accepted.shift()!();
		expect(lifecycle).toEqual(['subscribe', 'unsubscribe']);
	});

	it('switches external-store subscriptions in cleanup/create order after acceptance', () => {
		const accepted: (() => void)[] = [];
		const lifecycle: string[] = [];
		const subscribe = (name: string) => () => {
			lifecycle.push(`subscribe ${name}`);
			return () => lifecycle.push(`unsubscribe ${name}`);
		};
		const first = subscribe('first');
		const second = subscribe('second');
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit(task) {
				accepted.push(task);
			},
		});
		const getSnapshot = () => 1;

		scope.render(() => useSyncExternalStore(first, getSnapshot, undefined, 'store'));
		scope.commit();
		accepted.shift()!();
		expect(lifecycle).toEqual(['subscribe first']);

		scope.render(() => useSyncExternalStore(second, getSnapshot, undefined, 'store'));
		scope.commit();
		expect(lifecycle).toEqual(['subscribe first']);
		accepted.shift()!();
		expect(lifecycle).toEqual(['subscribe first', 'unsubscribe first', 'subscribe second']);

		scope.dispose();
		accepted.shift()!();
		expect(lifecycle.at(-1)).toBe('unsubscribe second');
	});

	it('cleans up a removed layout effect only after the accepting commit', () => {
		const accepted: (() => void)[] = [];
		const lifecycle: string[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit(task) {
				accepted.push(task);
			},
		});

		scope.render(() =>
			useLayoutEffect(
				() => {
					lifecycle.push('create');
					return () => lifecycle.push('cleanup');
				},
				[],
				'conditional',
			),
		);
		scope.commit();
		accepted.shift()!();
		expect(lifecycle).toEqual(['create']);

		scope.render(() => undefined);
		scope.commit();
		expect(lifecycle).toEqual(['create']);
		accepted.shift()!();
		expect(lifecycle).toEqual(['create', 'cleanup']);
		scope.dispose();
	});

	it('still refuses passive effects when a core implements only layout commits', () => {
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit(task) {
				task();
			},
		});
		expect(() => scope.render(() => useEffect(() => undefined, [], 'passive'))).toThrow(
			/declared an effect/,
		);
		// Prove the capability is phase-specific rather than a dead option.
		expect(() => scope.render(() => useLayoutEffect(() => undefined, [], 'layout'))).not.toThrow();
		scope.abort();
		scope.dispose();
	});

	it('keeps passive effects behind their own accepted asynchronous phase', () => {
		const layout: (() => void)[] = [];
		const passive: (() => void)[] = [];
		const lifecycle: string[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit(task) {
				layout.push(task);
			},
			schedulePassiveEffectCommit(task) {
				passive.push(task);
			},
		});
		const render = (value: number) => {
			scope.render(() => {
				useLayoutEffect(
					() => {
						lifecycle.push(`layout:${value}`);
						return () => lifecycle.push(`layout-cleanup:${value}`);
					},
					[value],
					'layout',
				);
				useEffect(
					() => {
						lifecycle.push(`passive:${value}`);
						return () => lifecycle.push(`passive-cleanup:${value}`);
					},
					[value],
					'passive',
				);
			});
			scope.commit();
		};

		render(0);
		expect(lifecycle).toEqual([]);
		layout.shift()!();
		expect(lifecycle).toEqual(['layout:0']);
		passive.shift()!();
		expect(lifecycle).toEqual(['layout:0', 'passive:0']);

		render(1);
		layout.shift()!();
		expect(lifecycle).toEqual(['layout:0', 'passive:0', 'layout-cleanup:0', 'layout:1']);
		passive.shift()!();
		expect(lifecycle).toEqual([
			'layout:0',
			'passive:0',
			'layout-cleanup:0',
			'layout:1',
			'passive-cleanup:0',
			'passive:1',
		]);

		scope.dispose();
		layout.shift()!();
		passive.shift()!();
		expect(lifecycle.slice(-2)).toEqual(['layout-cleanup:1', 'passive-cleanup:1']);
	});

	it('retains cells while Activity visibility disconnects and reconnects effects', () => {
		const layout: (() => void)[] = [];
		const passive: (() => void)[] = [];
		const lifecycle: string[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit(task) {
				layout.push(task);
			},
			schedulePassiveEffectCommit(task) {
				passive.push(task);
			},
		});
		let update!: (value: number) => void;
		const render = (value: string) =>
			scope.render(() => {
				const [count, setCount] = useState(1, 'count');
				update = setCount;
				useLayoutEffect(
					() => {
						lifecycle.push(`layout:create:${value}:${count}`);
						return () => lifecycle.push(`layout:cleanup:${value}:${count}`);
					},
					[value, count],
					'layout',
				);
				useEffect(
					() => {
						lifecycle.push(`passive:create:${value}:${count}`);
						return () => lifecycle.push(`passive:cleanup:${value}:${count}`);
					},
					[value, count],
					'passive',
				);
				return count;
			});

		expect(render('hidden')).toBe(1);
		scope.commit(false);
		expect(layout).toEqual([]);
		expect(passive).toEqual([]);

		update(2);
		expect(render('latest')).toBe(2);
		scope.commit();
		expect(layout).toEqual([]);
		expect(passive).toEqual([]);

		scope.commit(true);
		layout.shift()!();
		passive.shift()!();
		expect(lifecycle).toEqual(['layout:create:latest:2', 'passive:create:latest:2']);

		scope.commit(false);
		layout.shift()!();
		passive.shift()!();
		expect(lifecycle).toEqual([
			'layout:create:latest:2',
			'passive:create:latest:2',
			'layout:cleanup:latest:2',
			'passive:cleanup:latest:2',
		]);

		scope.commit(true);
		layout.shift()!();
		passive.shift()!();
		expect(lifecycle.slice(-2)).toEqual(['layout:create:latest:2', 'passive:create:latest:2']);
		scope.dispose();
	});

	it('cleans up an effect in its previous phase when a slot changes phase', () => {
		const layout: (() => void)[] = [];
		const passive: (() => void)[] = [];
		const lifecycle: string[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit: (task) => layout.push(task),
			schedulePassiveEffectCommit: (task) => passive.push(task),
		});

		scope.render(() =>
			useLayoutEffect(
				() => {
					lifecycle.push('layout:create');
					return () => lifecycle.push('layout:cleanup');
				},
				[],
				'effect',
			),
		);
		scope.commit();
		layout.shift()!();

		scope.render(() =>
			useEffect(
				() => {
					lifecycle.push('passive:create');
					return () => lifecycle.push('passive:cleanup');
				},
				[],
				'effect',
			),
		);
		scope.commit();
		layout.shift()!();
		expect(lifecycle).toEqual(['layout:create', 'layout:cleanup']);
		passive.shift()!();
		expect(lifecycle).toEqual(['layout:create', 'layout:cleanup', 'passive:create']);

		scope.dispose();
		passive.shift()!();
		expect(lifecycle.at(-1)).toBe('passive:cleanup');
	});

	it('still refuses insertion effects when both post-mutation phases exist', () => {
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleLayoutEffectCommit() {},
			schedulePassiveEffectCommit() {},
		});
		expect(() => scope.render(() => useInsertionEffect(() => undefined, [], 'insertion'))).toThrow(
			/declared an effect/,
		);
		scope.dispose();
	});

	it('publishes insertion effects in their own phase and keeps them connected while hidden', () => {
		const insertion: (() => void)[] = [];
		const layout: (() => void)[] = [];
		const lifecycle: string[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleInsertionEffectCommit: (task) => insertion.push(task),
			scheduleLayoutEffectCommit: (task) => layout.push(task),
		});
		const render = (version: number, visible: boolean): void => {
			scope.render(() => {
				useInsertionEffect(
					() => {
						lifecycle.push(`insertion:create:${version}`);
						return () => lifecycle.push(`insertion:cleanup:${version}`);
					},
					[version],
					'insertion',
				);
				useLayoutEffect(
					() => {
						lifecycle.push(`layout:create:${version}`);
						return () => lifecycle.push(`layout:cleanup:${version}`);
					},
					[version],
					'layout',
				);
			});
			scope.commit(visible);
		};

		render(0, false);
		expect(insertion).toHaveLength(1);
		expect(layout).toEqual([]);
		insertion.shift()!();
		expect(lifecycle).toEqual(['insertion:create:0']);

		render(1, false);
		expect(insertion).toHaveLength(1);
		expect(layout).toEqual([]);
		insertion.shift()!();
		expect(lifecycle.slice(-2)).toEqual(['insertion:cleanup:0', 'insertion:create:1']);

		render(1, true);
		expect(insertion).toEqual([]);
		expect(layout).toHaveLength(1);
		layout.shift()!();
		expect(lifecycle.at(-1)).toBe('layout:create:1');

		scope.dispose();
		expect(insertion).toHaveLength(1);
		expect(layout).toHaveLength(1);
		insertion.shift()!();
		layout.shift()!();
		expect(lifecycle.slice(-2)).toEqual(['insertion:cleanup:1', 'layout:cleanup:1']);
	});

	it('refuses a context read instead of silently answering the default value', () => {
		const { scope } = scopeWithLog();
		const Theme = createContext('light');
		// A scope has no provider chain, so the default is the only answer it
		// could ever give — and under a provider that answer is silently wrong,
		// which is why the read refuses rather than resolves.
		expect(() => scope.render(() => useContext(Theme))).toThrow(/read a context/);
		scope.dispose();
	});

	it('reads context through the adopting core service and observes later values', () => {
		const Theme = createContext('light');
		let value = 'dark';
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			readContext<T>(context: UniversalContext<T>): T {
				return context === (Theme as unknown as UniversalContext<T>)
					? (value as T)
					: context.defaultValue;
			},
		});

		expect(scope.render(() => useContext(Theme))).toBe('dark');
		scope.commit();
		value = 'blue';
		expect(scope.render(() => useContext(Theme))).toBe('blue');
		scope.abort();
		scope.dispose();
	});

	it('keeps useId values distinct across scopes, as roots keep them across roots', () => {
		const { scope, pass } = scopeWithLog();
		const other = scopeWithLog();
		const a = pass(() => useId('id'));
		const b = other.pass(() => useId('id'));
		expect(a).not.toBe(b);
		scope.dispose();
		other.scope.dispose();
	});

	it('draws useId values from the adopting core namespace and keeps them once accepted', () => {
		const issued: string[] = [];
		const allocateId = (): string => {
			const id = `:root-${issued.length}:`;
			issued.push(id);
			return id;
		};
		const scopes = [0, 1].map(() =>
			createUniversalHookScope({ renderer: 'test', scheduleRender() {}, allocateId }),
		);
		const [page, row] = scopes as [UniversalHookScope, UniversalHookScope];

		// Mounting instances in tree order draws their ids in that order, so a
		// core that allocates positionally reproduces another thread's first tree.
		expect(page.render(() => [useId('first'), useId('second')])).toEqual([':root-0:', ':root-1:']);
		page.commit();
		expect(row.render(() => useId('id'))).toBe(':root-2:');
		// An abandoned draft keeps nothing; the next render asks the core again.
		row.abort();
		expect(row.render(() => useId('id'))).toBe(':root-3:');
		row.commit();

		// Accepted ids are cells: later renders reuse them without allocating.
		expect(page.render(() => [useId('first'), useId('second')])).toEqual([':root-0:', ':root-1:']);
		page.commit();
		expect(row.render(() => useId('id'))).toBe(':root-3:');
		row.commit();
		expect(issued).toHaveLength(4);
		for (const scope of scopes) scope.dispose();
	});

	it('runs a committed setter urgently inside startTransition instead of staging it', () => {
		const { scope, scheduled, pass } = scopeWithLog();
		let set!: (value: number) => void;
		pass(() => {
			const [, update] = useState(0, 'count');
			set = update;
		});

		// A transition is a scheduling hint. The scope's stand-in root has no
		// promotion machinery, so the update runs on the urgent path: it
		// schedules a render now and the value is there when it runs.
		startTransition(() => {
			set(5);
		});
		expect(scheduled).toEqual([1]);
		expect(pass(() => useState(0, 'count')[0])).toBe(5);
		scope.dispose();
	});

	it('publishes pending around an adopting core transition without exposing its staged value', () => {
		const urgent: unknown[] = [];
		const transition: number[] = [];
		const microtasks: (() => void)[] = [];
		const layout: (() => void)[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				urgent.push(slot);
			},
			scheduleTransitionRender() {
				transition.push(transition.length + 1);
			},
			scheduleMicrotask(task) {
				microtasks.push(task);
			},
			scheduleLayoutEffectCommit(task) {
				layout.push(task);
			},
		});
		let begin!: () => void;
		const render = (lane: 'urgent' | 'transition') =>
			(lane === 'transition' ? scope.renderTransition : scope.render)(() => {
				const [count, setCount] = useState(0, 'count');
				const [pending, start] = useTransition('transition');
				begin = () => start(() => setCount(1));
				return [pending, count] as const;
			});

		expect(render('urgent')).toEqual([false, 0]);
		scope.commit();
		layout.shift()!();
		begin();
		// Pending is an urgent observable; the staged count is not.
		expect(urgent).toHaveLength(1);
		expect(render('urgent')).toEqual([true, 0]);
		scope.commit();
		expect(transition).toEqual([]);

		microtasks.shift()!();
		expect(transition).toEqual([1]);
		expect(scope.hasTransitionWork()).toBe(true);
		expect(render('transition')).toEqual([true, 1]);
		scope.commit();
		// Settling the accepted lane publishes pending=false urgently.
		expect(urgent).toHaveLength(2);
		expect(scope.hasTransitionWork()).toBe(false);
		expect(render('urgent')).toEqual([false, 1]);
		scope.commit();
		scope.dispose();
	});

	it('holds an accepted transition lane until its adopting core reveals it', () => {
		const urgent: unknown[] = [];
		const transition: unknown[] = [];
		const microtasks: (() => void)[] = [];
		const layout: (() => void)[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				urgent.push(slot);
			},
			scheduleTransitionRender() {
				transition.push('render');
			},
			scheduleMicrotask(task) {
				microtasks.push(task);
			},
			scheduleLayoutEffectCommit(task) {
				layout.push(task);
			},
		});
		let begin!: () => void;
		const read = (lane: 'urgent' | 'transition') =>
			(lane === 'transition' ? scope.renderTransition : scope.render)(() => {
				const [count, setCount] = useState(0, 'count');
				const [pending, start] = useTransition('transition');
				begin = () => start(() => setCount(1));
				return [pending, count] as const;
			});

		expect(read('urgent')).toEqual([false, 0]);
		scope.commit();
		layout.shift()!();
		begin();
		expect(read('urgent')).toEqual([true, 0]);
		scope.commit();
		microtasks.shift()!();

		expect(read('transition')).toEqual([true, 1]);
		scope.commit(undefined, true);
		expect(scope.hasTransitionWork()).toBe(true);
		expect(urgent).toHaveLength(1);

		// A Suspense-capable adopter may have accepted bookkeeping without
		// revealing the staged frame. Only the eventual reveal settles pending.
		scope.finishTransitions();
		expect(scope.hasTransitionWork()).toBe(false);
		expect(urgent).toHaveLength(2);
		expect(read('urgent')).toEqual([false, 1]);
		scope.commit();
		scope.dispose();
	});

	it('keeps a lane promoted during an accepted transition draft for its own render', () => {
		const microtasks: (() => void)[] = [];
		const transition: unknown[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender() {},
			scheduleTransitionRender() {
				transition.push('render');
			},
			scheduleMicrotask(task) {
				microtasks.push(task);
			},
		});
		let setCount!: (value: number) => void;
		const read = (lane: 'urgent' | 'transition') =>
			(lane === 'transition' ? scope.renderTransition : scope.render)(() => {
				const [count, update] = useState(0, 'count');
				setCount = update;
				return count;
			});

		expect(read('urgent')).toBe(0);
		scope.commit();
		startTransition(() => setCount(1));
		microtasks.shift()!();
		expect(read('transition')).toBe(1);

		// A second lane promotes while the first draft awaits host acceptance.
		startTransition(() => setCount(2));
		microtasks.shift()!();
		expect(transition).toEqual(['render', 'render']);
		scope.commit();
		// The accepted reveal settles what it rendered, not the queued lane.
		scope.finishTransitions(true);
		expect(scope.hasTransitionWork()).toBe(true);
		expect(read('transition')).toBe(2);
		scope.commit();
		expect(scope.hasTransitionWork()).toBe(false);
		expect(read('urgent')).toBe(2);
		scope.commit();
		scope.dispose();
	});

	it('rebases a later urgent scope update over an older transition lane', () => {
		const urgent: unknown[] = [];
		const transitions: unknown[] = [];
		const microtasks: (() => void)[] = [];
		const layout: (() => void)[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				urgent.push(slot);
			},
			scheduleTransitionRender() {
				transitions.push('render');
			},
			scheduleMicrotask(task) {
				microtasks.push(task);
			},
			scheduleLayoutEffectCommit(task) {
				layout.push(task);
			},
		});
		let set!: (value: number | ((previous: number) => number)) => void;
		let begin!: () => void;
		const read = (lane: 'urgent' | 'transition') =>
			(lane === 'transition' ? scope.renderTransition : scope.render)(() => {
				const [count, update] = useState(0, 'count');
				const [pending, start] = useTransition('transition');
				set = update;
				begin = () => start(() => update(10));
				return [pending, count] as const;
			});

		expect(read('urgent')).toEqual([false, 0]);
		scope.commit();
		layout.shift()!();
		begin();
		expect(read('urgent')).toEqual([true, 0]);
		scope.commit();
		microtasks.shift()!();
		set((value) => value + 1);
		expect(read('urgent')).toEqual([true, 1]);
		scope.commit();

		// The transition was older, so its replacement lands first and the later
		// urgent functional update is replayed on top of it.
		expect(read('transition')).toEqual([true, 11]);
		scope.commit();
		expect(read('urgent')).toEqual([false, 11]);
		scope.commit();
		expect(transitions).toEqual(['render']);
		scope.dispose();
	});

	it('discards an unaccepted transition draft when its adopting core fails', () => {
		const urgent: unknown[] = [];
		const microtasks: (() => void)[] = [];
		const layout: (() => void)[] = [];
		const scope = createUniversalHookScope({
			renderer: 'test',
			scheduleRender(slot) {
				urgent.push(slot);
			},
			scheduleTransitionRender() {},
			scheduleMicrotask(task) {
				microtasks.push(task);
			},
			scheduleLayoutEffectCommit(task) {
				layout.push(task);
			},
		});
		let begin!: () => void;
		const read = (lane: 'urgent' | 'transition') =>
			(lane === 'transition' ? scope.renderTransition : scope.render)(() => {
				const [count, setCount] = useState(0, 'count');
				const [pending, start] = useTransition('transition');
				begin = () => start(() => setCount(1));
				return [pending, count] as const;
			});

		expect(read('urgent')).toEqual([false, 0]);
		scope.commit();
		layout.shift()!();
		begin();
		expect(read('urgent')).toEqual([true, 0]);
		scope.commit();
		microtasks.shift()!();
		expect(read('transition')).toEqual([true, 1]);

		// The adopting transaction failed before publishing this draft. Canceling
		// it must drop the staged value as well as the pending batch root.
		scope.finishTransitions();
		expect(scope.hasTransitionWork()).toBe(false);
		expect(read('urgent')).toEqual([false, 0]);
		scope.commit();
		expect(urgent).toHaveLength(2);
		scope.dispose();
	});

	it('refuses a second render while one is in flight', () => {
		const { scope } = scopeWithLog();
		const other = createUniversalHookScope({ renderer: 'test', scheduleRender() {} });
		expect(() =>
			scope.render(() => {
				other.render(() => undefined);
			}),
		).toThrow(/already in flight/);
		// The failed nesting must not strand the outer scope's attempt.
		expect(() => scope.render(() => useState(0, 'count')[0])).not.toThrow();
		scope.dispose();
		other.dispose();
	});
});
