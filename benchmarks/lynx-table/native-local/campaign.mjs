// One command for the whole local campaign: build our bundles from this
// checkout, fetch the pinned peer bundles, run every plan on the leased device,
// and write a results directory that `analyze.mjs --baseline` can diff.
//
//   owl device run -- node campaign.mjs --platform android --out results/<date>-android
//   owl device run -- node campaign.mjs --platform ios --helper <touch-helper> --out …
//
// `--quick` runs a few rounds of `ops` only, for a smoke check of the harness.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const { values: args } = parseArgs({
	options: {
		platform: { type: 'string' },
		out: { type: 'string' },
		helper: { type: 'string' },
		cache: { type: 'string', default: path.join(repo, 'node_modules/.cache/native-local') },
		upstream: { type: 'string' }, // octanejs/octane checkout, built as the `upnew` arm
		plans: { type: 'string', default: 'ops,startup,scale,memory' },
		quick: { type: 'boolean', default: false },
	},
});
const { platform } = args;
if (!['android', 'ios'].includes(platform) || !args.out) {
	throw new Error(
		'usage: node campaign.mjs --platform android|ios --out <dir> [--helper …] [--upstream …]',
	);
}
if (platform === 'ios' && !args.helper)
	throw new Error('iOS needs --helper (simulator touch helper).');

// Peers are frozen black boxes: Huxpro/lynx-js-framework-benchmark PR #73 head.
const PEERS_COMMIT = '00d27aa';
const PEERS = {
	upstream: 'octane-m4-upstream', // octanejs/octane 676a4ee (0.7.1), the September peer
	react: 'reactlynx-m4-default',
	reactet: 'reactlynx-m4-et',
	vapor: 'vue-lynx-m4-vapor-default',
	vaporifr: 'vue-lynx-m4-vapor-ifr',
};
const EXPLORER = {
	android: {
		file: 'LynxExplorer-noasan-release.apk',
		sha256: '6ae29787a2166974c29c2f23d87f3b20a137abcf9a8c17903ad19f3fb7f00cb6',
	},
	ios: {
		file: 'LynxExplorer-arm64.app.tar.gz',
		sha256: '7b10e34ac2a0b1c3f6cd1003f68243a5565078304ebd4760b363557778ee4968',
	},
}[platform];

const sh = (command, rest, options = {}) =>
	execFileSync(command, rest, {
		stdio: ['ignore', 'pipe', 'inherit'],
		encoding: 'utf8',
		maxBuffer: 1 << 28,
		...options,
	});
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const out = path.resolve(args.out);
const cache = path.resolve(args.cache);
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(cache, { recursive: true });

// 1. Explorer 4.1.0, pinned by digest.
const explorer = path.join(cache, EXPLORER.file);
if (!fs.existsSync(explorer) || sha256(explorer) !== EXPLORER.sha256) {
	sh('gh', [
		'release',
		'download',
		'4.1.0',
		'-R',
		'lynx-family/lynx',
		'-p',
		EXPLORER.file,
		'-D',
		cache,
		'--clobber',
	]);
}
if (sha256(explorer) !== EXPLORER.sha256) throw new Error(`${EXPLORER.file} digest mismatch`);
if (platform === 'android') {
	sh('adb', ['install', '-r', explorer]);
} else {
	const app = path.join(cache, 'LynxExplorer.app');
	fs.rmSync(app, { recursive: true, force: true });
	fs.mkdirSync(app);
	sh('tar', ['xzf', explorer, '-C', app]);
	sh('xcrun', ['simctl', 'install', process.env.OWL_IOS_UDID, app]);
}

// 2. Peers.
const peers = path.join(cache, 'lynx-js-framework-benchmark');
if (!fs.existsSync(peers)) {
	sh('git', [
		'clone',
		'-q',
		'--filter=blob:none',
		'https://github.com/Huxpro/lynx-js-framework-benchmark',
		peers,
	]);
	sh('git', ['-C', peers, 'fetch', '-q', 'origin', 'refs/pull/73/head']);
}
sh('git', ['-C', peers, 'checkout', '-q', PEERS_COMMIT]);

// 3. Ours, and optionally the latest upstream, built for every row count used.
const bundles = path.join(out, 'bundles');
const place = (label, rows, file) => {
	const dir = path.join(bundles, `rows-${rows}`, label);
	fs.mkdirSync(dir, { recursive: true });
	fs.copyFileSync(file, path.join(dir, 'main.lynx.bundle'));
};
const app = path.join(repo, 'benchmarks/lynx-table/app');
const build = (env) =>
	sh(process.execPath, [path.join(repo, 'benchmarks/lynx-table/scripts/build-app.mjs')], {
		cwd: repo,
		env: { ...process.env, BENCH_CORE: 'automatic', ...env },
		stdio: ['ignore', 'ignore', 'inherit'],
	});
for (const rows of [0, 1000]) {
	const suffix = rows === 0 ? '' : `-rows${rows}`;
	build({ BENCH_AUTOROWS: String(rows) });
	place('ord', rows, path.join(app, `dist-automatic${suffix}/main.lynx.bundle`));
	build({ BENCH_AUTOROWS: String(rows), BENCH_ELEMENT_TEMPLATE: '1' });
	place('et', rows, path.join(app, `dist-automatic-element-template${suffix}/main.lynx.bundle`));
	for (const [label, entry] of Object.entries(PEERS)) {
		place(
			label,
			rows,
			path.join(peers, 'entries', entry, 'dist', `rows-${rows}`, 'main.lynx.bundle'),
		);
	}
}
build({ BENCH_DISABLE_QUICK_TRACING_GC: '1', BENCH_DIST_TAG: 'rc' });
place('rc', 0, path.join(app, 'dist-automatic-rc/main.lynx.bundle'));
if (args.upstream) {
	const upstream = path.resolve(args.upstream);
	sh(process.execPath, [path.join(peers, 'scripts/build-octane-upstream.mjs'), upstream], {
		env: { ...process.env, BENCH_CORE: 'universal', BENCH_ROWS: '0,1000' },
		stdio: ['ignore', 'ignore', 'inherit'],
	});
	place('upnew', 0, path.join(upstream, 'benchmarks/lynx-table/app/dist/main.lynx.bundle'));
	place(
		'upnew',
		1000,
		path.join(upstream, 'benchmarks/lynx-table/app/dist-rows1000/main.lynx.bundle'),
	);
}
const arms = (labels) => labels.filter((label) => label !== 'upnew' || args.upstream);
const cell = (rows, label) =>
	`--cell=${label === 'aa' ? 'aa' : label}=${path.join(bundles, `rows-${rows}`, label === 'aa' ? 'ord' : label, 'main.lynx.bundle')}`;

const manifest = {
	createdAt: new Date().toISOString(),
	platform,
	commit: sh('git', ['-C', repo, 'rev-parse', 'HEAD']).trim(),
	dirty: sh('git', ['-C', repo, 'status', '--porcelain']).trim() !== '',
	upstreamCommit: args.upstream
		? sh('git', ['-C', args.upstream, 'rev-parse', 'HEAD']).trim()
		: null,
	peersCommit: sh('git', ['-C', peers, 'rev-parse', 'HEAD']).trim(),
	explorer: EXPLORER,
	bundles: Object.fromEntries(
		fs
			.readdirSync(bundles)
			.flatMap((rows) =>
				fs
					.readdirSync(path.join(bundles, rows))
					.map((label) => [
						`${rows}/${label}`,
						sha256(path.join(bundles, rows, label, 'main.lynx.bundle')),
					]),
			),
	),
};
fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, '\t')}\n`);

// 4. Run. Rounds match the 2026-12-20 baseline so the two can be compared.
const plans = new Set(args.plans.split(','));
const node = (script, rest) =>
	sh(
		process.execPath,
		[
			path.join(here, script),
			`--platform=${platform}`,
			...(args.helper ? [`--helper=${args.helper}`] : []),
			...rest,
		],
		{
			stdio: ['ignore', 'inherit', 'inherit'],
		},
	);
const timing = (plan, rounds, rows, labels, extra = []) =>
	node('run.mjs', [
		`--plan=${plan}`,
		`--rounds=${rounds}`,
		`--out=${path.join(out, `${platform}-${plan === 'startup' ? 'startup' : plan}.ndjson`)}`,
		`--shots=${path.join(out, 'shots')}`,
		...extra,
		...arms(labels).map((label) => cell(rows, label)),
	]);
const OPS = ['ord', 'aa', 'et', 'react', 'vapor', 'upstream', 'upnew'];
if (args.quick) {
	timing('ops', 2, 0, ['ord', 'aa', 'vapor']);
} else {
	if (plans.has('ops')) timing('ops', platform === 'android' ? 15 : 12, 0, OPS);
	if (plans.has('ops') && platform === 'ios') {
		node('run.mjs', [
			'--plan=ops',
			'--rounds=8',
			'--jsc-jit=0',
			`--out=${path.join(out, 'ios-ops-nojit.ndjson')}`,
			...arms(['ord', 'aa', 'react', 'vapor', 'upnew']).map((label) => cell(0, label)),
		]);
	}
	if (plans.has('startup')) {
		// The iOS baseline left the 0.7.1 upstream out of startup to fit the lease.
		const labels = [
			'ord',
			'et',
			'react',
			'vapor',
			'vaporifr',
			...(platform === 'android' ? ['upstream'] : []),
			'upnew',
		];
		timing('startup', platform === 'android' ? 12 : 8, 0, labels, ['--rows=0', '--settle=2500']);
		timing('startup', platform === 'android' ? 12 : 8, 1000, labels, [
			'--rows=1000',
			'--settle=3500',
		]);
	}
	if (plans.has('scale') && platform === 'android') {
		timing('scale3k', 8, 0, ['ord', 'et', 'react', 'vapor', 'upstream', 'upnew']);
		timing('scale5k', 6, 0, ['ord', 'et', 'react', 'vapor', 'upstream', 'upnew']);
		timing('scale10k', 4, 0, ['ord', 'et', 'react', 'vapor', 'upnew']);
	}
	if (plans.has('memory')) {
		const memory = (mode, rounds, labels) =>
			node('memory.mjs', [
				`--mode=${mode}`,
				`--rounds=${rounds}`,
				`--out=${path.join(out, `${platform}-mem-${mode}.ndjson`)}`,
				...arms(labels).map((label) => cell(0, label)),
			]);
		if (platform === 'android') memory('cycles', 3, ['ord', 'et', 'react', 'vapor', 'upnew']);
		memory('large', 2, ['ord', 'rc', 'et', 'react', 'vapor', 'upnew']);
	}
}

// 5. Summaries next to the raw data.
for (const file of fs
	.readdirSync(out)
	.filter((name) => /^(android|ios)-(ops|ops-nojit|startup|scale\w+)\.ndjson$/.test(name))) {
	const base = file.replace(/\.ndjson$/, '');
	const ours = /scale10k/.test(base)
		? ['--ours=et', '--peers=ord,react,vapor,upnew']
		: /ops/.test(base)
			? []
			: ['--ours=ord', '--peers=et,react,vapor,vaporifr,upstream,upnew'];
	const table = sh(process.execPath, [
		path.join(here, 'analyze.mjs'),
		path.join(out, file),
		`--json=${path.join(out, `${base}.summary.json`)}`,
		...ours,
	]);
	fs.writeFileSync(path.join(out, `${base}.md`), table);
}
console.log(`campaign written to ${out}`);
