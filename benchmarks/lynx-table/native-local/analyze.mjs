// NDJSON from run.mjs → per-cell medians, paired ratios with bootstrap CIs,
// the A/A noise floor, and an honest list of failed sessions.
import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { median, pairedRatio, quantile, verdict } from './lib.mjs';

const { values: args, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		ours: { type: 'string', default: 'ord' },
		peers: { type: 'string', default: 'aa,et,react,vapor,upstream' },
		json: { type: 'string' },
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
console.log(
	`| cell | ${args.ours} ms (p10–p90) | ${peers.map((peer) => `${peer}: ms · ours/peer [95% CI]`).join(' | ')} |`,
);
console.log(`|---|---|${peers.map(() => '---|').join('')}`);
for (const [cell, labels] of cells) {
	const ours = labels.get(args.ours);
	if (ours === undefined) continue;
	const values = [...ours.values()];
	const columns = peers.map((peer) => {
		const theirs = labels.get(peer);
		if (theirs === undefined) return '—';
		const rounds = [...ours.keys()].filter((round) => theirs.has(round));
		if (rounds.length < 3) return `n=${rounds.length}`;
		const ratio = pairedRatio(rounds.map((round) => [ours.get(round), theirs.get(round)]));
		const outcome = verdict(ratio);
		(result.cells[cell] ??= { ours: median(values), n: values.length, peers: {} }).peers[peer] = {
			median: median([...theirs.values()]),
			...ratio,
			outcome,
		};
		return `${format(median([...theirs.values()]))} · **${ratio.ratio.toFixed(3)}** [${ratio.low.toFixed(3)}, ${ratio.high.toFixed(3)}] n=${ratio.n} ${outcome}`;
	});
	console.log(
		`| ${cell} | ${format(median(values))} (${format(quantile(values, 0.1))}–${format(quantile(values, 0.9))}) | ${columns.join(' | ')} |`,
	);
}
console.log(
	`\nfailed sessions: ${failures.length}${failures.map((line) => `\n- ${line}`).join('')}`,
);
if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(result, null, '\t')}\n`);
