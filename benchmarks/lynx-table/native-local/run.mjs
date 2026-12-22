// Cross-framework Lynx table timing on one local simulator/emulator.
// See README.md. Run under a device lease: `owl device run -- node run.mjs …`.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

import { parseLine, PLANS, POINTS, segment, startupSample } from './lib.mjs';

const { values: args } = parseArgs({
	options: {
		platform: { type: 'string' },
		plan: { type: 'string' },
		rounds: { type: 'string', default: '1' },
		'first-round': { type: 'string', default: '0' },
		cell: { type: 'string', multiple: true }, // label=/abs/main.lynx.bundle
		out: { type: 'string' }, // append-only NDJSON
		shots: { type: 'string' }, // directory for state screenshots
		helper: { type: 'string' }, // iOS touch helper (JSON-RPC on stdio)
		'jsc-jit': { type: 'string', default: '1' }, // iOS simulator only
		port: { type: 'string', default: '18597' },
		rows: { type: 'string', default: '0' }, // startup plan: rows baked into the bundles
		settle: { type: 'string', default: '4000' }, // startup plan only
	},
});
const { platform } = args;
const plan = PLANS[args.plan];
if (!POINTS[platform] || plan === undefined || !args.cell?.length || !args.out) {
	throw new Error('usage: --platform android|ios --plan … --cell label=bundle … --out file.ndjson');
}
const cells = args.cell.map((value) => {
	const split = value.indexOf('=');
	const file = path.resolve(value.slice(split + 1));
	const bytes = fs.readFileSync(file);
	const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
	return { label: value.slice(0, split), file, bytes, sha256 };
});

const APP = { android: 'com.lynx.explorer', ios: 'com.lynx.LynxExplorer' }[platform];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command, commandArgs, options = {}) => {
	const result = spawnSync(command, commandArgs, {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		...options,
	});
	return result.stdout ?? '';
};
const adb = (...rest) => run('adb', rest);
const simctl = (...rest) => run('xcrun', ['simctl', ...rest]);
const udid = process.env.OWL_IOS_UDID;

const server = http.createServer((request, response) => {
	const cell = cells.find((candidate) => request.url === `/${candidate.label}/main.lynx.bundle`);
	if (cell === undefined) return void response.writeHead(404).end();
	response.writeHead(200, {
		'Content-Type': 'application/octet-stream',
		'Content-Length': cell.bytes.length,
		'Cache-Control': 'no-store',
	});
	response.end(cell.bytes);
});
await new Promise((resolve, reject) =>
	server.once('error', reject).listen(Number(args.port), '127.0.0.1', resolve),
);

/** Minimal JSON-RPC client for the simulator touch helper. */
async function openHelper() {
	const child = spawn(args.helper, [], { stdio: ['pipe', 'pipe', 'ignore'] });
	const waiting = new Map();
	let ready;
	const started = new Promise((resolve) => (ready = resolve));
	readline.createInterface({ input: child.stdout }).on('line', (line) => {
		const message = JSON.parse(line);
		if (message.method === 'ready') ready();
		waiting.get(message.id)?.(message);
		waiting.delete(message.id);
	});
	await started;
	let next = 0;
	const call = (method, params) =>
		new Promise((resolve, reject) => {
			const id = ++next;
			waiting.set(id, (message) =>
				message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result),
			);
			child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		});
	await call('attach', { udid });
	return { call, close: () => child.kill() };
}

let pid = '';
const drivers = {
	android: {
		async open(url) {
			adb('reverse', `tcp:${args.port}`, `tcp:${args.port}`);
			adb('shell', 'am', 'force-stop', APP);
			adb('logcat', '-G', '16M');
			adb('logcat', '-c');
			await delay(400);
			adb('shell', 'am', 'start', '-W', '-n', `${APP}/.LynxViewShellActivity`, '--es', 'url', url);
			pid = adb('shell', 'pidof', APP).trim();
		},
		tap: async ([x, y]) => void adb('shell', 'input', 'tap', String(x), String(y)),
		async shot(file) {
			const result = spawnSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 1 << 26 });
			fs.writeFileSync(file, result.stdout);
		},
		// Only Explorer's own lines: another process dying is not our failure.
		log: async () => adb('logcat', '-d', '-v', 'epoch,usec', `--pid=${pid}`).split('\n'),
		alive: () => adb('shell', 'pidof', APP).trim() !== '',
	},
	ios: {
		stream: null,
		lines: [],
		async open(url) {
			simctl('terminate', udid, APP);
			this.lines = [];
			const marks = [
				'LoadTemplate',
				'hitTest',
				'tap with function',
				'WithPatch!',
				'layout finish',
				'NATIVE_BENCH_',
			];
			const predicate = `process == "LynxExplorer" AND (${marks.map((mark) => `eventMessage CONTAINS "${mark}"`).join(' OR ')})`;
			this.stream = spawn(
				'xcrun',
				[
					'simctl',
					'spawn',
					udid,
					'log',
					'stream',
					'--level',
					'info',
					'--style',
					'ndjson',
					'--predicate',
					predicate,
				],
				{ stdio: ['ignore', 'pipe', 'ignore'] },
			);
			const reader = readline.createInterface({ input: this.stream.stdout });
			await new Promise((resolve) => {
				reader.on('line', (line) => {
					if (line.startsWith('Filtering')) resolve();
					this.lines.push(line);
				});
			});
			run('xcrun', ['simctl', 'launch', udid, APP], {
				env: { ...process.env, SIMCTL_CHILD_JSC_useJIT: args['jsc-jit'] },
			});
			await delay(1800);
			simctl('openurl', udid, `lynx://open?url=${url}`);
		},
		tap: async ([x, y]) => void (await helper.call('tap', { x, y, holdMs: 20 })),
		shot: async (file) => void (await helper.call('screenshot', { path: file })),
		async log() {
			await delay(400);
			this.stream.kill();
			return this.lines;
		},
		alive: () => simctl('spawn', udid, 'launchctl', 'list').includes(APP),
	},
};
const driver = drivers[platform];
const helper = platform === 'ios' ? await openHelper() : null;

const order = (round) => {
	// Rotate the start, and reverse on odd rounds, so neither position nor
	// direction in a round is tied to one framework.
	const rotated = cells.map((_, index) => cells[(index + round) % cells.length]);
	return round % 2 === 0 ? rotated : rotated.reverse();
};

let failures = 0;
let sequence = 0;
const first = Number(args['first-round']);
for (let round = first; round < first + Number(args.rounds); round++) {
	for (const [position, cell] of order(round).entries()) {
		const hostLoad = os.loadavg()[0];
		const startedAt = new Date().toISOString();
		await driver.open(`http://127.0.0.1:${args.port}/${cell.label}/main.lynx.bundle`);
		await delay(args.plan === 'startup' ? Number(args.settle) : 1200);
		for (const [cellName, target, settle, index] of plan) {
			if (cellName === 'shot') {
				if (args.shots) {
					fs.mkdirSync(args.shots, { recursive: true });
					await driver.shot(
						path.resolve(args.shots, `${args.plan}-${cell.label}-${round}-${target}.png`),
					);
				}
				continue;
			}
			const point = POINTS[platform][target];
			await driver.tap(typeof point === 'function' ? point(index) : point);
			await delay(settle);
			if (settle >= 6000 && !driver.alive()) break;
		}
		const alive = driver.alive();
		const lines = (await driver.log()).filter((line) => parseLine(line, platform) !== null);
		const events = lines.map((line) => parseLine(line, platform));
		const rawDir = `${args.out}.raw`;
		const raw = `${args.plan}-r${round}-${cell.label}-${Date.now()}-${++sequence}.log.gz`;
		fs.mkdirSync(rawDir, { recursive: true });
		fs.writeFileSync(path.join(rawDir, raw), zlib.gzipSync(lines.join('\n')));
		const result =
			args.plan === 'startup'
				? { ok: startupSample(events) !== null, reason: null, loadToLayout: startupSample(events) }
				: segment(events, plan);
		if (!alive)
			Object.assign(result, { ok: false, reason: `${result.reason ?? ''} process died`.trim() });
		if (!result.ok) failures++;
		fs.appendFileSync(
			args.out,
			`${JSON.stringify({ platform, plan: args.plan, rows: args.plan === 'startup' ? Number(args.rows) : undefined, jscJit: platform === 'ios' ? args['jsc-jit'] : null, round, position, label: cell.label, sha256: cell.sha256, startedAt, raw, hostLoad, ...result })}\n`,
		);
		console.log(
			`${args.plan} r${round} ${cell.label} ${result.ok ? 'ok' : `FAIL ${result.reason}`} load=${hostLoad.toFixed(0)}`,
		);
	}
}
helper?.close();
server.close();
console.log(`done, ${failures} failed sessions`);
