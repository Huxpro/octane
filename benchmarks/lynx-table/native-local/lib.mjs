// Pure parts of the local-simulator campaign: measurement plans, engine-log
// parsing and statistics. No device access, so `lib.test.mjs` covers all of it.

const DP = 2.625; // Softoy Android emulator: 1080x2424 @ 420 dpi
const row = (index) => 615.6 + 18 * DP * (index + 0.5);

/** Tap targets. Android is in pixels; iOS is normalized 0..1 (402x874 pt). */
export const POINTS = {
	android: {
		create1k: [138, 386],
		create3k: [416, 386],
		create5k: [693, 386],
		create10k: [146, 451],
		append1k: [146, 517],
		update10th: [458, 517],
		swap: [720, 517],
		clear: [878, 517],
		label: (index) => [500, Math.round(row(index))],
		remove: (index) => [1040, Math.round(row(index))],
	},
	ios: {
		create1k: [0.143, 0.167],
		create3k: [0.43, 0.167],
		create5k: [0.72, 0.167],
		create10k: [0.15, 0.196],
		append1k: [0.15, 0.225],
		update10th: [0.472, 0.225],
		swap: [0.743, 0.225],
		clear: [0.911, 0.225],
		label: (index) => [0.3, 0.2787 + 0.02059 * index],
		remove: (index) => [0.932, 0.2787 + 0.02059 * index],
	},
};

const times = (count, make) => Array.from({ length: count }, (_, index) => make(index));

/**
 * A step is [cell, target, settleMs, rowIndex?]. A cell of `null` drives state
 * and is recorded but never compared. Settles are fixed and equal for every
 * framework; a step whose end marker is missing is a failure, never dropped.
 */
export const PLANS = {
	// The registered 1k interaction cells, one cold process per session.
	ops: [
		['create@1k', 'create1k', 1500],
		[null, 'label', 400, 4],
		...times(6, (i) => ['select@1k', 'label', 280, i % 2 === 0 ? 1 : 4]),
		...times(4, () => ['update10th@1k', 'update10th', 320]),
		...times(4, () => ['swap@1k', 'swap', 320]),
		...times(4, () => ['remove@1k', 'remove', 320, 2]),
		['shot', 'rows'],
		...times(2, () => ['replace@1k', 'create1k', 1500]),
		['append1k@1k', 'append1k', 1800],
		[null, 'create1k', 2000],
		['clear@1k', 'clear', 800],
		['recreate@1k', 'create1k', 1500],
		['clear@1k', 'clear', 800],
		['shot', 'empty'],
	],
	scale3k: [['create@3k', 'create3k', 4500]],
	scale5k: [['create@5k', 'create5k', 9000]],
	scale10k: [
		['create@10k', 'create10k', 30000],
		[null, 'label', 1500, 4],
		...times(4, (i) => ['select@10k', 'label', 1200, i % 2 === 0 ? 1 : 4]),
		...times(3, () => ['update10th@10k', 'update10th', 2500]),
		['clear@10k', 'clear', 6000],
	],
	startup: [],
};

const MARKERS = [
	['load', /start TemplateAssembler::LoadTemplate.*main\.lynx\.bundle/],
	['touch', /dispatchTouchEvent.*touch: 0|LynxView: hitTest/],
	['tap', /TouchEvent: tap with function/],
	['patch', /OnPatchFinishForFiber WithPatch!/],
	['layout', /\[Layout\] layout finish/],
	['error', /__NATIVE_BENCH_ERROR__/],
	['crash', /Fatal signal|global reference table overflow|FATAL EXCEPTION/],
];

/** One raw log line → `{ t, kind, receipt? }` in milliseconds, or null. */
export function parseLine(line, platform) {
	let t;
	let message = line;
	if (platform === 'ios') {
		if (!line.startsWith('{')) return null;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			return null;
		}
		const match = /^(\d+-\d+-\d+) (\d+:\d+:\d+)\.(\d+)([+-]\d{2})(\d{2})$/.exec(
			record.timestamp ?? '',
		);
		if (match === null) return null;
		t =
			Date.parse(`${match[1]}T${match[2]}${match[4]}:${match[5]}`) + Number(`0.${match[3]}`) * 1000;
		message = record.eventMessage;
	} else {
		const match = /^\s*(\d+)\.(\d+)\s/.exec(line);
		if (match === null) return null;
		t = Number(match[1]) * 1000 + Number(`0.${match[2]}`) * 1000;
	}
	if (message.includes('__NATIVE_BENCH_RESULT__')) {
		const json = /\{.*\}/.exec(message)?.[0];
		try {
			const value = JSON.parse(json);
			return {
				t,
				kind: 'receipt',
				receipt: {
					name: value.name,
					ackMs: value.commitAckMs === undefined ? null : value.commitAckMs - value.startMs,
					latencyMs: value.latencyMs,
					rowsBefore: value.preState?.rowCount ?? null,
					rowsAfter: value.postState?.rowCount ?? null,
					selectedAfter: value.postState?.selectedId ?? null,
				},
			};
		} catch {
			return { t, kind: 'receipt', receipt: null };
		}
	}
	for (const [kind, pattern] of MARKERS) if (pattern.test(message)) return { t, kind };
	return null;
}

/**
 * Split a session's events into one sample per measured step. The k-th tap the
 * engine dispatched is the k-th step: a tap that never reached the page, or an
 * extra one, makes the counts disagree and fails the whole session.
 */
export function segment(events, plan) {
	const steps = plan.filter((step) => step[0] !== 'shot');
	const taps = events.filter((event) => event.kind === 'tap');
	const crash = events.some((event) => event.kind === 'crash');
	const errors = events.filter((event) => event.kind === 'error').length;
	if (taps.length !== steps.length && !crash) {
		return { ok: false, reason: `tap count ${taps.length} != ${steps.length}`, samples: [] };
	}
	const samples = taps.slice(0, steps.length).map((tap, index) => {
		const until = taps[index + 1]?.t ?? Infinity;
		const touch = events.findLast((event) => event.kind === 'touch' && event.t <= tap.t);
		const first = events
			.filter((event) => event.kind === 'touch' && event.t <= tap.t)
			.filter((event) => index === 0 || event.t > taps[index - 1].t)[0];
		const inside = events.filter((event) => event.t >= tap.t && event.t < until);
		const last = (kind) => inside.findLast((event) => event.kind === kind)?.t ?? null;
		const patch = last('patch');
		const firstPatch = inside.find((event) => event.kind === 'patch');
		const layout = last('layout');
		const [cell] = steps[index];
		const selects = steps[index][1] === 'label';
		const end = selects ? patch : layout;
		return {
			cell,
			index,
			touchToTap: tap.t - (first ?? touch ?? tap).t,
			// Vapor flushes twice for one select, so first and last are both kept.
			tapToFirstPatch: firstPatch === undefined ? null : firstPatch.t - tap.t,
			tapToPatch: patch === null ? null : patch - tap.t,
			tapToEnd: end === null ? null : end - tap.t,
			endKind: selects ? 'patch' : 'layout',
			receipt: inside.find((event) => event.kind === 'receipt')?.receipt ?? null,
		};
	});
	const missing = samples.filter((sample) => sample.tapToEnd === null);
	return {
		ok: !crash && errors === 0 && missing.length === 0,
		reason: crash
			? 'native crash'
			: errors > 0
				? 'app error'
				: missing.length > 0
					? `no end marker: ${missing.map((sample) => `${sample.index}:${sample.cell}`).join(',')}`
					: null,
		samples,
	};
}

/** LoadTemplate → last layout of a page that paints its rows at mount. */
export function startupSample(events) {
	const load = events.findLast((event) => event.kind === 'load');
	if (load === undefined) return null;
	const layout = events.findLast((event) => event.kind === 'layout' && event.t > load.t);
	return layout === undefined ? null : layout.t - load.t;
}

export const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export function quantile(values, q) {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (sorted.length - 1) * q;
	const low = Math.floor(at);
	return sorted[low] + (sorted[Math.min(low + 1, sorted.length - 1)] - sorted[low]) * (at - low);
}

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Geometric-mean ratio over rounds, with a percentile bootstrap 95% CI that
 * resamples rounds (the independent unit), never the taps inside a session.
 */
export function pairedRatio(pairs, { resamples = 10_000, seed = 291 } = {}) {
	const logs = pairs.map(([a, b]) => Math.log(a / b));
	const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
	const random = mulberry32(seed);
	const draws = times(resamples, () =>
		mean(logs.map(() => logs[Math.floor(random() * logs.length)])),
	);
	return {
		n: logs.length,
		ratio: Math.exp(mean(logs)),
		low: Math.exp(quantile(draws, 0.025)),
		high: Math.exp(quantile(draws, 0.975)),
	};
}

/** #291's rules: strict win needs CI upper < 1, non-inferiority <= 1.05. */
export function verdict({ low, high }) {
	if (high < 1) return 'win';
	if (low > 1) return high <= 1.05 ? 'loss (within 1.05)' : 'loss';
	return high <= 1.05 ? 'non-inferior' : 'inconclusive';
}
