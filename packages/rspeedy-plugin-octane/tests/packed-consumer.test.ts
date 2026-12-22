import { execFileSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

import {
	decode_napi as decodeNativeBundleWithNapi,
	decode_wasm as decodeNativeBundleWithWasm,
	supportNapi,
} from '@lynx-js/tasm';
import { describe, expect, it } from 'vitest';

import { LYNX_TOOLCHAIN_LANES } from '../src/toolchain-lanes.js';
import { renderPackedExampleWorkspace } from '../../../scripts/package-pack-canaries.mjs';

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..');
const APPLICATION_FIXTURE = resolve(import.meta.dirname, '_fixtures/application');
const PACKAGES = {
	octane: resolve(WORKSPACE_ROOT, 'packages/octane'),
	'@octanejs/lynx': resolve(WORKSPACE_ROOT, 'packages/lynx'),
	'@octanejs/rspack-plugin': resolve(WORKSPACE_ROOT, 'packages/rspack-plugin-octane'),
	'@octanejs/rspeedy-plugin': resolve(WORKSPACE_ROOT, 'packages/rspeedy-plugin-octane'),
} as const;
const PACKAGE_VERSIONS = Object.fromEntries(
	Object.entries(PACKAGES).map(([name, directory]) => [
		name,
		JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version as string,
	]),
) as Record<keyof typeof PACKAGES, string>;

function nativeScriptText(script: unknown): string {
	if (typeof script === 'string') return script;
	if (Array.isArray(script)) {
		if (script.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) {
			return Buffer.from(script).toString('latin1');
		}
		return script.map(nativeScriptText).join('\n');
	}
	if (script !== null && typeof script === 'object') {
		return Object.values(script).map(nativeScriptText).join('\n');
	}
	return '';
}

function outputFiles(directory: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const filename = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...outputFiles(filename));
		else files.push(filename);
	}
	return files;
}

function containsEncodedText(content: Buffer, value: string): boolean {
	return content.includes(Buffer.from(value)) || content.includes(Buffer.from(value, 'utf16le'));
}

function isWithin(directory: string, target: string): boolean {
	const path = relative(directory, target);
	return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function packWorkspacePackages(root: string): Record<keyof typeof PACKAGES, string> {
	return Object.fromEntries(
		Object.entries(PACKAGES).map(([name, directory]) => {
			const destination = join(root, name.replaceAll('/', '-').replaceAll('@', ''));
			mkdirSync(destination, { recursive: true });
			execFileSync('pnpm', ['--dir', directory, 'pack', '--pack-destination', destination], {
				cwd: WORKSPACE_ROOT,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 120_000,
			});
			const archives = readdirSync(destination).filter((entry) => entry.endsWith('.tgz'));
			expect(archives, `${name} should produce one package archive`).toHaveLength(1);
			return [name, join(destination, archives[0])];
		}),
	) as Record<keyof typeof PACKAGES, string>;
}

function renderOverrides(archives: Record<keyof typeof PACKAGES, string>): string {
	// pnpm identifies an overridden local tarball by its `file:` locator rather
	// than the version inside its manifest, so an exact Octane peer appears
	// invalid even when the installed archive is exactly 0.1.47. Exempt that one
	// transport-shaped comparison, then assert the installed manifest version
	// below; every other runtime and build-tool peer remains strict here.
	return `${renderPackedExampleWorkspace(
		Object.fromEntries(
			Object.entries(archives).map(([name, archive]) => [name, `file:${archive}`]),
		),
	)}peerDependencyRules:\n  allowAny:\n    - octane\n`;
}

async function decodeNativeBundle(content: Buffer): Promise<Record<string, unknown>> {
	return supportNapi()
		? decodeNativeBundleWithNapi(content)
		: await decodeNativeBundleWithWasm(content);
}

describe('@octanejs/rspeedy-plugin packed consumer', () => {
	it('builds a native bundle from installed package archives outside the workspace', async () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-packed-'));
		const consumerRoot = join(temporaryRoot, 'consumer');
		const outputRoot = join(consumerRoot, 'dist');
		const developmentOutputRoot = join(consumerRoot, 'dist-development');
		const blockOutputRoot = join(consumerRoot, 'dist-block');
		const blockDevelopmentOutputRoot = join(consumerRoot, 'dist-block-development');
		const eligibleOutputRoot = join(consumerRoot, 'dist-eligible');
		const eligibleUniversalOutputRoot = join(consumerRoot, 'dist-eligible-universal');
		const lazyOutputRoot = join(consumerRoot, 'dist-lazy');
		const nativeListOutputRoot = join(consumerRoot, 'dist-native-list');
		try {
			const archives = packWorkspacePackages(join(temporaryRoot, 'archives'));
			mkdirSync(consumerRoot, { recursive: true });
			cpSync(join(APPLICATION_FIXTURE, 'src'), join(consumerRoot, 'src'), { recursive: true });
			writeFileSync(
				join(consumerRoot, 'package.json'),
				`${JSON.stringify(
					{
						name: 'octane-rspeedy-packed-consumer',
						private: true,
						type: 'module',
						dependencies: {
							...LYNX_TOOLCHAIN_LANES.minimum.packages,
							'@octanejs/lynx': PACKAGE_VERSIONS['@octanejs/lynx'],
							'@octanejs/rspack-plugin': PACKAGE_VERSIONS['@octanejs/rspack-plugin'],
							'@octanejs/rspeedy-plugin': PACKAGE_VERSIONS['@octanejs/rspeedy-plugin'],
							octane: PACKAGE_VERSIONS.octane,
						},
					},
					null,
					2,
				)}\n`,
				'utf8',
			);
			writeFileSync(join(consumerRoot, 'pnpm-workspace.yaml'), renderOverrides(archives), 'utf8');
			writeFileSync(
				join(consumerRoot, 'build.mjs'),
				`import { createRspeedy } from '@lynx-js/rspeedy';
import { pluginOctane } from '@octanejs/rspeedy-plugin';

const mode = process.argv[2] ?? 'production';
const outputRoot = process.argv[3] ?? ${JSON.stringify(outputRoot)};
const coreArgument = process.argv[4];
const core = coreArgument === undefined || coreArgument === 'auto' ? undefined : coreArgument;
const entry = process.argv[5] ?? './src/background.ts';
const rspeedy = await createRspeedy({
  cwd: ${JSON.stringify(consumerRoot)},
  loadEnv: false,
  environment: ['lynx'],
  rspeedyConfig: {
    mode,
    environments: { lynx: {} },
    dev: { hmr: mode === 'development', liveReload: mode === 'development' },
    output: {
      cleanDistPath: true,
      dataUriLimit: 0,
      distPath: { root: outputRoot },
      filenameHash: false,
      sourceMap: false,
    },
    source: { entry: { main: entry } },
    splitChunks: false,
    plugins: [
      pluginOctane({
        ...(core === undefined ? {} : { core }),
        hmr: mode === 'development',
        dev: mode === 'development',
      }),
    ],
  },
});
let result;
try {
  result = await rspeedy.build();
} finally {
  await result?.close();
}
`,
				'utf8',
			);

			execFileSync(
				'pnpm',
				[
					'install',
					'--prefer-offline',
					'--ignore-scripts',
					'--no-frozen-lockfile',
					'--config.auto-install-peers=false',
					'--strict-peer-dependencies',
				],
				{
					cwd: consumerRoot,
					encoding: 'utf8',
					env: { ...process.env, CI: '1' },
					stdio: ['ignore', 'pipe', 'pipe'],
					timeout: 120_000,
				},
			);

			const consumerRequire = createRequire(join(consumerRoot, 'package.json'));
			for (const packageName of Object.keys(PACKAGES)) {
				const installed = realpathSync(consumerRequire.resolve(packageName));
				const packageRoot = join(consumerRoot, 'node_modules', ...packageName.split('/'));
				expect(existsSync(packageRoot), `${packageName} should be installed for the consumer`).toBe(
					true,
				);
				expect(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version).toBe(
					PACKAGE_VERSIONS[packageName as keyof typeof PACKAGES],
				);
				expect(
					isWithin(WORKSPACE_ROOT, installed),
					`${packageName} must not resolve to source`,
				).toBe(false);
			}
			const virtualStore = join(consumerRoot, 'node_modules/.pnpm');
			expect(
				readdirSync(virtualStore).some((entry) => /^(?:react|react-dom|preact)@/.test(entry)),
			).toBe(false);

			execFileSync(process.execPath, ['build.mjs'], {
				cwd: consumerRoot,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 120_000,
			});
			const bundlePath = join(outputRoot, 'main.lynx.bundle');
			expect(existsSync(bundlePath)).toBe(true);
			const decoded = await decodeNativeBundle(readFileSync(bundlePath));
			const mainThread = nativeScriptText(decoded['main-thread-script']);
			const background = nativeScriptText(decoded['background-thread-script']);
			expect(decoded['engine-version']).toBe('3.9');
			expect(mainThread).toMatch(/getJSContext/);
			expect(mainThread).toContain('milestone-five');
			expect(background).toMatch(/getCoreContext/);
			expect(background).toContain('milestone-five');
			expect(mainThread).toContain('Octane Lynx OL273');
			expect(mainThread).not.toContain('main-thread worklet implementation');
			expect(background).toContain('Octane Lynx OL273');
			expect(background).not.toContain('main-thread worklet implementation');
			expect(background).not.toContain('Octane Lynx OL013');
			expect(readdirSync(join(outputRoot, 'static/svg'))).toContain('badge.svg');

			execFileSync(
				process.execPath,
				['build.mjs', 'production', eligibleOutputRoot, 'auto', './src/block-eligible.ts'],
				{
					cwd: consumerRoot,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe'],
					timeout: 120_000,
				},
			);
			const eligibleDecoded = await decodeNativeBundle(
				readFileSync(join(eligibleOutputRoot, 'main.lynx.bundle')),
			);
			const eligibleMainThread = nativeScriptText(eligibleDecoded['main-thread-script']);
			const eligibleBackground = nativeScriptText(eligibleDecoded['background-thread-script']);
			// Both layers carry the same positional address only when the installed
			// default backend derived this real host-only program successfully.
			expect(eligibleMainThread).toContain('src/BlockEligible.tsrx');
			expect(eligibleBackground).toContain('src/BlockEligible.tsrx');
			expect(eligibleBackground).toContain('Octane Lynx OL013');
			expect(eligibleBackground).toContain('octane-r10-background-selection');
			expect(eligibleMainThread).not.toContain('octane-r10-background-selection');

			execFileSync(
				process.execPath,
				['build.mjs', 'production', nativeListOutputRoot, 'auto', './src/native-list.ts'],
				{
					cwd: consumerRoot,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe'],
					timeout: 120_000,
				},
			);
			const nativeListDecoded = await decodeNativeBundle(
				readFileSync(join(nativeListOutputRoot, 'main.lynx.bundle')),
			);
			const nativeListMainThread = nativeScriptText(nativeListDecoded['main-thread-script']);
			const nativeListBackground = nativeScriptText(nativeListDecoded['background-thread-script']);
			expect(nativeListMainThread).toContain('src/NativeListApp.tsrx');
			expect(nativeListBackground).toContain('src/NativeListApp.tsrx');
			expect(nativeListBackground).toContain('Octane Lynx OL013');
			expect(nativeListBackground).toContain('release-candidate-native-list');
			expect(readdirSync(join(nativeListOutputRoot, 'static/svg'))).toContain('badge.svg');

			execFileSync(
				process.execPath,
				['build.mjs', 'production', lazyOutputRoot, 'auto', './src/lazy.ts'],
				{
					cwd: consumerRoot,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe'],
					timeout: 120_000,
				},
			);
			const lazyDecoded = await decodeNativeBundle(
				readFileSync(join(lazyOutputRoot, 'main.lynx.bundle')),
			);
			expect(nativeScriptText(lazyDecoded['main-thread-script'])).toContain(
				'octane-m8-lazy-pending',
			);
			expect(nativeScriptText(lazyDecoded['background-thread-script'])).toContain(
				'octane-m8-lazy-pending',
			);
			const lazyBundle = outputFiles(lazyOutputRoot).find(
				(filename) =>
					filename !== join(lazyOutputRoot, 'main.lynx.bundle') && filename.endsWith('.bundle'),
			);
			expect(lazyBundle).toBeDefined();
			expect(containsEncodedText(readFileSync(lazyBundle!), 'octane-m8-lazy-chunk')).toBe(true);

			execFileSync(
				process.execPath,
				[
					'build.mjs',
					'production',
					eligibleUniversalOutputRoot,
					'universal',
					'./src/block-eligible.ts',
				],
				{
					cwd: consumerRoot,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe'],
					timeout: 120_000,
				},
			);
			const eligibleUniversalDecoded = await decodeNativeBundle(
				readFileSync(join(eligibleUniversalOutputRoot, 'main.lynx.bundle')),
			);
			const eligibleUniversalMainThread = nativeScriptText(
				eligibleUniversalDecoded['main-thread-script'],
			);
			const eligibleUniversalBackground = nativeScriptText(
				eligibleUniversalDecoded['background-thread-script'],
			);
			expect(eligibleUniversalMainThread).toContain('src/BlockEligible.tsrx');
			expect(eligibleUniversalBackground).toContain('src/BlockEligible.tsrx');
			expect(eligibleUniversalBackground).not.toContain('Octane Lynx OL013');

			execFileSync(process.execPath, ['build.mjs', 'development', developmentOutputRoot], {
				cwd: consumerRoot,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 120_000,
			});
			const developmentBundlePath = join(developmentOutputRoot, 'main.lynx.bundle');
			expect(existsSync(developmentBundlePath)).toBe(true);
			const developmentDecoded = await decodeNativeBundle(readFileSync(developmentBundlePath));
			const developmentMainThread = nativeScriptText(developmentDecoded['main-thread-script']);
			const developmentBackground = nativeScriptText(
				developmentDecoded['background-thread-script'],
			);
			expect(developmentMainThread).toContain('milestone-five');
			expect(developmentMainThread).toContain(
				'first tree can only be captured from a stable accepted root.',
			);
			expect(developmentMainThread).toContain('must match the template shape length.');
			expect(developmentBackground).toContain('must match the template shape length.');
			expect(developmentMainThread).toContain('dataset prop `data-` requires a non-empty key.');
			expect(developmentBackground).toContain('dataset prop `data-` requires a non-empty key.');
			expect(developmentMainThread).toContain('main-thread worklet implementation');
			expect(developmentBackground).toContain('main-thread worklet implementation');
			expect(developmentBackground).toMatch(/pathname=(?:\/|%2F)rsbuild-hmr/);
			expect(developmentBackground).toContain('hot=true');
			expect(developmentBackground).toContain('live-reload=true');
			expect(developmentBackground).toContain('protocol=ws');

			execFileSync(process.execPath, ['build.mjs', 'production', blockOutputRoot, 'block'], {
				cwd: consumerRoot,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 120_000,
			});
			const blockBundlePath = join(blockOutputRoot, 'main.lynx.bundle');
			expect(existsSync(blockBundlePath)).toBe(true);
			const blockDecoded = await decodeNativeBundle(readFileSync(blockBundlePath));
			const blockMainThread = nativeScriptText(blockDecoded['main-thread-script']);
			const blockBackground = nativeScriptText(blockDecoded['background-thread-script']);
			expect(blockBackground).toContain('Octane Lynx OL013');
			expect(blockBackground).not.toContain('Attach a block program with withLynxBlockProgram()');
			expect(blockBackground).not.toContain(
				'its setup reads a context, which needs the owner chain',
			);
			expect(blockBackground).toContain('Octane Lynx OL015');
			expect(blockBackground).not.toContain('a template needs at least one host node');
			expect(blockMainThread).not.toContain('Octane Lynx OL013');
			expect(blockMainThread).not.toContain('Octane Lynx OL015');

			execFileSync(
				process.execPath,
				['build.mjs', 'development', blockDevelopmentOutputRoot, 'block'],
				{
					cwd: consumerRoot,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe'],
					timeout: 120_000,
				},
			);
			const blockDevelopmentBundlePath = join(blockDevelopmentOutputRoot, 'main.lynx.bundle');
			expect(existsSync(blockDevelopmentBundlePath)).toBe(true);
			const blockDevelopmentDecoded = await decodeNativeBundle(
				readFileSync(blockDevelopmentBundlePath),
			);
			const blockDevelopmentMainThread = nativeScriptText(
				blockDevelopmentDecoded['main-thread-script'],
			);
			const blockDevelopmentBackground = nativeScriptText(
				blockDevelopmentDecoded['background-thread-script'],
			);
			expect(blockDevelopmentBackground).toContain(
				'Attach a block program with withLynxBlockProgram()',
			);
			expect(blockDevelopmentBackground).not.toContain(
				'its setup reads a context, which needs the owner chain',
			);
			expect(blockDevelopmentBackground).toContain('a template needs at least one host node');
			expect(blockDevelopmentMainThread).not.toContain('Octane Lynx OL013');
			expect(blockDevelopmentMainThread).not.toContain('Octane Lynx OL015');
		} finally {
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 360_000);
});
