// Process memory across create/clear, sampled from outside the app.
//   large:  baseline → create 5k → clear → t+5/30/60 s → 10 × (create 1k → clear)
//   cycles: baseline → 20 × (create 1k → clear), sampled after every clear → 8 s idle
// Android reads `dumpsys meminfo` PSS; iOS reads `footprint`, including the
// CoreAnimation region count that #383 (M7) reported as retained after a clear.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';

import { POINTS } from './lib.mjs';

const { values: args } = parseArgs({
	options: {
		platform: { type: 'string' },
		mode: { type: 'string' },
		rounds: { type: 'string', default: '2' },
		cell: { type: 'string', multiple: true },
		out: { type: 'string' },
		helper: { type: 'string' },
		port: { type: 'string', default: '18598' },
	},
});
const { platform } = args;
const cells = args.cell.map((value) => {
	const split = value.indexOf('=');
	return {
		label: value.slice(0, split),
		bytes: fs.readFileSync(path.resolve(value.slice(split + 1))),
	};
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command, rest) =>
	spawnSync(command, rest, { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout ?? '';
const udid = process.env.OWL_IOS_UDID;

const server = http.createServer((request, response) => {
	const cell = cells.find(({ label }) => request.url === `/${label}/main.lynx.bundle`);
	if (cell === undefined) return void response.writeHead(404).end();
	response.writeHead(200, { 'Content-Length': cell.bytes.length });
	response.end(cell.bytes);
});
await new Promise((resolve) => server.listen(Number(args.port), '127.0.0.1', resolve));

let helper = null;
if (platform === 'ios') {
	const child = spawn(args.helper, [], { stdio: ['pipe', 'pipe', 'ignore'] });
	const waiting = new Map();
	const lines = readline.createInterface({ input: child.stdout });
	await new Promise((resolve) => {
		lines.on('line', (line) => {
			const message = JSON.parse(line);
			if (message.method === 'ready') resolve();
			waiting.get(message.id)?.(message);
		});
	});
	let next = 0;
	const call = (method, params) =>
		new Promise((resolve) => {
			waiting.set(++next, resolve);
			child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`);
		});
	await call('attach', { udid });
	helper = { call, close: () => child.kill() };
}

let pid = 0;
async function open(label) {
	const url = `http://127.0.0.1:${args.port}/${label}/main.lynx.bundle`;
	if (platform === 'android') {
		run('adb', ['reverse', `tcp:${args.port}`, `tcp:${args.port}`]);
		run('adb', ['shell', 'am', 'force-stop', 'com.lynx.explorer']);
		await delay(500);
		run('adb', [
			'shell',
			'am',
			'start',
			'-W',
			'-n',
			'com.lynx.explorer/.LynxViewShellActivity',
			'--es',
			'url',
			url,
		]);
		await delay(3000);
		pid = Number(run('adb', ['shell', 'pidof', 'com.lynx.explorer']));
		return;
	}
	run('xcrun', ['simctl', 'terminate', udid, 'com.lynx.LynxExplorer']);
	pid = Number(
		/: (\d+)/.exec(run('xcrun', ['simctl', 'launch', udid, 'com.lynx.LynxExplorer']))?.[1],
	);
	await delay(2000);
	run('xcrun', ['simctl', 'openurl', udid, `lynx://open?url=${url}`]);
	await delay(3000);
}
async function tap(target, settle) {
	const [x, y] = POINTS[platform][target];
	if (platform === 'android') run('adb', ['shell', 'input', 'tap', `${x}`, `${y}`]);
	else await helper.call('tap', { x, y, holdMs: 20 });
	await delay(settle);
}
const toMb = (value, unit) =>
	Number(value) * { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 }[unit];
function measure() {
	if (platform === 'android') {
		const text = run('adb', ['shell', 'dumpsys', 'meminfo', 'com.lynx.explorer']);
		const kb = (pattern) => Number(pattern.exec(text)?.[1] ?? NaN) / 1024;
		return {
			total: kb(/TOTAL PSS:\s+(\d+)/),
			nativeHeap: kb(/Native Heap:\s+(\d+)/),
			javaHeap: kb(/Java Heap:\s+(\d+)/),
			graphics: kb(/Graphics:\s+(\d+)/),
			views: Number(/Views:\s+(\d+)/.exec(text)?.[1] ?? NaN),
		};
	}
	const text = run('footprint', [String(pid)]);
	const total = /Footprint: ([\d.]+) (B|KB|MB|GB)/.exec(text);
	// dirty | clean | reclaimable | regions | category
	const category = (name) => {
		const match = new RegExp(
			`^\\s*([\\d.]+) (B|KB|MB|GB)\\s.*?\\s(\\d+)\\s+${name}\\s*$`,
			'm',
		).exec(text);
		return match === null
			? { mb: 0, regions: 0 }
			: { mb: toMb(match[1], match[2]), regions: Number(match[3]) };
	};
	return {
		total: total === null ? null : toMb(total[1], total[2]),
		coreAnimation: category('CoreAnimation'),
		mallocSmall: category('MALLOC_SMALL'),
	};
}

for (let round = 0; round < Number(args.rounds); round++) {
	const order = round % 2 === 0 ? cells : [...cells].reverse();
	for (const { label } of order) {
		await open(label);
		const points = [];
		const sample = (at) => points.push({ at, ...measure() });
		sample('baseline');
		if (args.mode === 'large') {
			await tap('create5k', 20000);
			sample('after create 5k');
			await tap('clear', 5000);
			sample('clear +5s');
			await delay(25000);
			sample('clear +30s');
			await delay(30000);
			sample('clear +60s');
		}
		const count = args.mode === 'large' ? 10 : 20;
		for (let cycle = 1; cycle <= count; cycle++) {
			await tap('create1k', 1800);
			await tap('clear', 900);
			if (args.mode === 'cycles' || cycle === 1 || cycle === count) sample(`cycle ${cycle}`);
		}
		await delay(8000);
		sample('settled');
		fs.appendFileSync(
			args.out,
			`${JSON.stringify({ platform, mode: args.mode, round, label, pid, startedAt: new Date().toISOString(), points })}\n`,
		);
		console.log(
			round,
			label,
			points.map((point) => `${point.at}=${point.total?.toFixed(0)}`).join(' '),
		);
	}
}
helper?.close();
server.close();
