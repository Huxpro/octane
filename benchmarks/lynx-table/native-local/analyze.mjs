// NDJSON from run.mjs → per-cell medians, paired ratios with bootstrap CIs,
// the A/A noise floor, and an honest list of failed sessions.
import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { median, pairedRatio, quantile, verdict } from './lib.mjs';

const { values: args, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		// Comma-separated labels of one bundle: their sessions in a round are averaged.
		ours: { type: 'string', default: 'ord,aa' },
		peers: { type: 'string', default: 'et,react,vapor,upstream,upnew' },
		json: { type: 'string' },
		// A previous run's --json output: compares ours/peer now against then.
		baseline: { type: 'string' },
		// tap: engine tap dispatch → end. touch: adds press latency (#383's start).
		// first: tap → first patch. ack: the framework's own commit receipt.
		boundary: { type: 'string', default: 'tap' },
	},
});
const records = positionals.flatMap((file) =>
	fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line)),
);

const read = {
	tap: (sample) => sample.tapToEnd,
	touch: (sample) => sample.tapToEnd + sample.touchToTap,
	first: (sample) => sample.tapToFirstPatch,
	ack: (sample) => sample.receipt?.ackMs ?? null,
}[args.boundary];

// session value = median of the taps inside one cold process
const cells = new Map();
const put = (cell, label, round, value) => {
	if (!cells.has(cell)) cells.set(cell, new Map());
	const labels = cells.get(cell);
	if (!labels.has(label)) labels.set(label, new Map());
	labels.get(label).set(round, value);
};
const failures = [];
for (const record of records) {
	if (!record.ok) {
		failures.push(`${record.plan} r${record.round} ${record.label}: ${record.reason}`);
		continue;
	}
	if (record.plan === 'startup') {
		put(`startup@${record.rows ?? '?'}`, record.label, record.round, record.loadToLayout);
		continue;
	}
	const grouped = Map.groupBy(
		record.samples.filter((sample) => sample.cell !== null),
		(sample) => sample.cell,
	);
	for (const [cell, samples] of grouped) {
		const values = samples.map(read).filter((value) => value !== null);
		if (values.length > 0) put(cell, record.label, record.round, median(values));
	}
}

const format = (value) => (value >= 100 ? value.toFixed(0) : value.toFixed(1));
const result = { boundary: args.boundary, ours: args.ours, cells: {}, failures };
const peers = args.peers.split(',');
const oursLabels = args.ours.split(',');
/** Geometric mean of our arms, only over rounds where every arm succeeded. */
const pooled = (labels) => {
	const arms = oursLabels.map((label) => labels.get(label)).filter(Boolean);
	if (arms.length === 0) return undefined;
	const rounds = [...arms[0].keys()].filter((round) => arms.every((arm) => arm.has(round)));
	return new Map(
		rounds.map((round) => [
			round,
			Math.exp(arms.reduce((sum, arm) => sum + Math.log(arm.get(round)), 0) / arms.length),
		]),
	);
};
/** Same bundle against itself: the widest deviation a null effect produced. */
const noise = (labels) => {
	const [a, b] = oursLabels.map((label) => labels.get(label));
	if (!a || !b) return null;
	const rounds = [...a.keys()].filter((round) => b.has(round));
	if (rounds.length < 3) return null;
	const ratio = pairedRatio(rounds.map((round) => [a.get(round), b.get(round)]));
	const floor = Math.exp(Math.max(Math.abs(Math.log(ratio.low)), Math.abs(Math.log(ratio.high))));
	return { ...ratio, floor };
};
console.log(
	`| cell | ours ms (p10–p90) | A/A noise | ${peers.map((peer) => `${peer}: ms · ours/peer [95% CI]`).join(' | ')} |`,
);
console.log(`|---|---|---|${peers.map(() => '---|').join('')}`);
for (const [cell, labels] of cells) {
	const ours = pooled(labels);
	const aa = noise(labels);
	if (ours === undefined || ours.size === 0) continue;
	const values = [...ours.values()];
	const columns = peers.map((peer) => {
		const theirs = labels.get(peer);
		if (theirs === undefined) return '—';
		const rounds = [...ours.keys()].filter((round) => theirs.has(round));
		if (rounds.length < 3) return `n=${rounds.length}`;
		const ratio = pairedRatio(rounds.map((round) => [ours.get(round), theirs.get(round)]));
		const inNoise = aa !== null && Math.abs(Math.log(ratio.ratio)) <= Math.log(aa.floor);
		const outcome = inNoise ? 'within noise' : verdict(ratio);
		(result.cells[cell] ??= { ours: median(values), n: values.length, aa, peers: {} }).peers[peer] =
			{
				median: median([...theirs.values()]),
				...ratio,
				outcome,
			};
		return `${format(median([...theirs.values()]))} · **${ratio.ratio.toFixed(3)}** [${ratio.low.toFixed(3)}, ${ratio.high.toFixed(3)}] n=${ratio.n} ${outcome}`;
	});
	console.log(
		`| ${cell} | ${format(median(values))} (${format(quantile(values, 0.1))}–${format(quantile(values, 0.9))}) | ${aa === null ? '—' : `${aa.ratio.toFixed(3)} [${aa.low.toFixed(3)}, ${aa.high.toFixed(3)}]`} | ${columns.join(' | ')} |`,
	);
}
console.log(
	`\nfailed sessions: ${failures.length}${failures.map((line) => `\n- ${line}`).join('')}`,
);
if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(result, null, '\t')}\n`);

// Rerun acceptance. Two runs are different processes on different days, so
// nothing pairs across them; what stays comparable is ours/peer, because every
// peer bundle is byte-identical between runs and absorbs device and host drift.
// A cell moved when the two ratio CIs do not overlap; peer ms drift is printed
// so a slower host is visible instead of read as a regression.
if (args.baseline) {
	const before = JSON.parse(fs.readFileSync(args.baseline, 'utf8'));
	console.log(
		`\n| cell | peer | ours/peer before [CI] | now [CI] | now/before | peer ms before→now | |`,
	);
	console.log('|---|---|---|---|---|---|---|');
	for (const [cell, now] of Object.entries(result.cells)) {
		for (const [peer, ratio] of Object.entries(now.peers)) {
			const then = before.cells?.[cell]?.peers?.[peer];
			if (!then) continue;
			const moved = ratio.high < then.low ? 'faster' : ratio.low > then.high ? 'slower' : 'same';
			console.log(
				`| ${cell} | ${peer} | ${then.ratio.toFixed(3)} [${then.low.toFixed(3)}, ${then.high.toFixed(3)}] | ${ratio.ratio.toFixed(3)} [${ratio.low.toFixed(3)}, ${ratio.high.toFixed(3)}] | ${(ratio.ratio / then.ratio).toFixed(3)} | ${format(then.median)}→${format(ratio.median)} | ${moved} |`,
			);
		}
	}
}
