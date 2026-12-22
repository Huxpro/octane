import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createRspeedy } from '@lynx-js/rspeedy';
import { describe, expect, it } from 'vitest';

import { pluginOctane } from '../src/index.js';
import { formatLynxSelectionFallbackWarning } from '../src/selection-warning.js';

const APPLICATION_FIXTURE = resolve(import.meta.dirname, '_fixtures/application');
const PREFIX = '@octanejs/rspeedy-plugin:';

class BuildWarningProbePlugin {
	constructor(private readonly messages: string[]) {}

	apply(compiler: any) {
		compiler.hooks.done.tap(this.constructor.name, (stats: any) => {
			for (const warning of stats.compilation.warnings) {
				// Rspack decorates the rendered message with a gutter; compare the text.
				const lines = String(warning.message).trimStart().split('\n');
				this.messages.push(lines.map((line) => line.replace(/^ *[⚠│] /, '')).join('\n'));
			}
		});
	}
}

/** Build the entries with the published plugin and return its own warnings. */
async function collectPluginWarnings(
	mode: 'development' | 'production',
	entry: Record<string, string>,
	core?: 'block' | 'universal',
): Promise<string[]> {
	const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-selection-warning-'));
	const messages: string[] = [];
	const rspeedy = await createRspeedy({
		cwd: APPLICATION_FIXTURE,
		loadEnv: false,
		environment: ['lynx'],
		rspeedyConfig: {
			mode,
			environments: { lynx: {} },
			dev: { hmr: false, liveReload: false },
			output: {
				cleanDistPath: true,
				distPath: { root: join(temporaryRoot, 'dist') },
				filenameHash: false,
				sourceMap: false,
			},
			source: { entry },
			splitChunks: false,
			plugins: [
				pluginOctane({ dev: mode === 'development', hmr: false, core }),
				{
					name: 'octane:build-warning-probe',
					setup(api: any) {
						api.modifyBundlerChain((chain: any) => {
							chain.plugin('octane:build-warning-probe').use(BuildWarningProbePlugin, [messages]);
						});
					},
				},
			],
		},
	});
	let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
	try {
		result = await rspeedy.build();
		return messages.filter((message) => message.includes(PREFIX));
	} finally {
		await result?.close();
		rmSync(temporaryRoot, { recursive: true, force: true });
	}
}

/** The cause lines printed under one entry heading, in order. */
function entryCauses(warning: string, entry: string): string[] {
	const lines = warning.split('\n');
	const start = lines.indexOf(`  entry "${entry}":`);
	expect(start, warning).not.toBe(-1);
	const causes: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (!line.startsWith('    - ')) break;
		causes.push(line.slice('    - '.length));
	}
	return causes;
}

describe('@octanejs/rspeedy-plugin automatic path fallback warning', () => {
	it('names the entry, source site, and authoring pattern for every Universal-core fallback', async () => {
		const warnings = await collectPluginWarnings('production', {
			cross: './src/fallback/cross-module.ts',
			fragment: './src/fallback/fragment.ts',
			hole: './src/fallback/hole.ts',
			hostKey: './src/fallback/host-key.ts',
			hostAttribute: './src/fallback/host-attribute.ts',
			rootEvent: './src/fallback/root-event.ts',
			mixed: './src/fallback/mixed.ts',
			lazy: './src/lazy.ts',
		});
		expect(warnings).toHaveLength(1);
		const [warning] = warnings;
		expect(warning).toContain('fell back to the Universal core');
		// Each environment compiles and decides separately, so its warning names it.
		expect(warning).toContain('this production build (environment "lynx") fell back');
		expect(warning).toContain("core: 'universal'");
		expect(entryCauses(warning, 'cross')).toEqual([
			expect.stringMatching(
				/^src\/fallback\/CrossModule\.tsrx:6:3 {2}<Row \/> renders a component imported from another module.*\[unsupported-template-feature\]$/,
			),
			expect.stringMatching(
				/^src\/fallback\/CrossModule\.tsrx:7:3 {2}@for row component <Row \/> is imported from another module \[unsupported-keyed-range-row\]$/,
			),
		]);
		expect(entryCauses(warning, 'fragment')).toEqual([
			expect.stringMatching(
				/^src\/fallback\/Fragment\.tsrx {2}1 of 1 templates could not be compiled.*\[partial-program-coverage\]$/,
			),
			expect.stringMatching(/^src\/fallback\/Fragment\.tsrx:4:3 {2}a fragment <>…<\/>/),
		]);
		expect(entryCauses(warning, 'hole')).toEqual([
			expect.stringMatching(/^src\/fallback\/Hole\.tsrx:5:21 {2}a non-text \{expr\} hole/),
		]);
		expect(entryCauses(warning, 'hostKey')).toEqual([
			expect.stringMatching(
				/^src\/fallback\/HostKey\.tsrx {2}1 of 1 templates could not be compiled.*host `key`.*\[partial-program-coverage\]$/,
			),
		]);
		expect(entryCauses(warning, 'hostAttribute')).toEqual([
			expect.stringMatching(
				/^src\/fallback\/HostAttribute\.tsrx {2}1 of 1 templates could not be compiled.*`lynx-test-tag`.*\[partial-program-coverage\]$/,
			),
		]);
		expect(entryCauses(warning, 'rootEvent')).toEqual([
			expect.stringMatching(
				/^src\/fallback\/RootEvent\.tsrx {2}1 of 2 templates could not be compiled.*\[partial-program-coverage\]$/,
			),
			expect.stringMatching(
				/^src\/fallback\/RootEvent\.tsrx:3:25 {2}an event handler \(bindtap\) on a component's root element/,
			),
		]);
		// A located cause elsewhere in the module does not explain an unaddressed
		// template, so the coverage line stays beside it.
		expect(entryCauses(warning, 'mixed')).toEqual([
			expect.stringMatching(
				/^src\/fallback\/Mixed\.tsrx {2}1 of 2 templates could not be compiled.*\[partial-program-coverage\]$/,
			),
			expect.stringMatching(/^src\/fallback\/Mixed\.tsrx:12:3 {2}<Row \/> renders a component/),
		]);
		expect(entryCauses(warning, 'lazy')).toEqual([
			expect.stringMatching(
				/^src\/LazyApp\.tsrx {2}1 of 4 templates could not be compiled.*\[partial-program-coverage\]$/,
			),
			expect.stringMatching(
				/^src\/LazyApp\.tsrx:3:18 {2}`lazy` from octane \[unsupported-runtime-use\]$/,
			),
			expect.stringMatching(/^src\/LazyApp\.tsrx:8:4 {2}<LazyCard \/> renders a component/),
		]);
	}, 120_000);

	it('names compact-application blockers when the Block core keeps the general application', async () => {
		const warnings = await collectPluginWarnings('production', {
			portal: './src/portal-eligible.ts',
			mainThread: './src/fallback/main-thread-prop.ts',
			explicitRoot: './src/block-eligible-explicit-root.ts',
		});
		expect(warnings).toHaveLength(1);
		const [warning] = warnings;
		expect(warning).toContain('uses the Block core but fell back to the general Lynx application');
		expect(warning).toContain(
			'  - src/block-eligible-explicit-root.ts  explicit root `createLynxRoot` [explicit-root-requires-general-application]',
		);
		expect(entryCauses(warning, 'portal')).toEqual([
			'src/PortalEligible.tsrx:12:3  createPortal(...) [compiled-program-unsupported-template-feature]',
		]);
		expect(entryCauses(warning, 'mainThread')).toEqual([
			'src/fallback/MainThreadProp.tsrx:6:33  main-thread attribute `main-thread:bindlongpress` [compiled-program-unsupported-main-thread-prop]',
		]);
		expect(warning).toContain('one ineligible entry moves every entry off the dedicated path');
	}, 120_000);

	it('stays quiet when nothing fell back automatically', async () => {
		// The dedicated path is selected.
		expect(await collectPluginWarnings('production', { main: './src/block-eligible.ts' })).toEqual(
			[],
		);
		// Development builds never select it, so the warning would only repeat.
		expect(
			await collectPluginWarnings('development', { main: './src/fallback/cross-module.ts' }),
		).toEqual([]);
		// An explicit Universal core is a choice, not a fallback.
		expect(
			await collectPluginWarnings(
				'production',
				{ main: './src/fallback/cross-module.ts' },
				'universal',
			),
		).toEqual([]);
	}, 180_000);

	it('keeps a module outside the project absolute and names a non-element @for row', () => {
		const external = import.meta.filename.replaceAll('\\', '/');
		const warning = formatLynxSelectionFallbackWarning({
			core: 'fallback',
			application: 'fallback',
			root: '/repo/app',
			causes: [],
			entries: [
				{
					name: 'main',
					causes: [
						{
							code: 'unsupported-keyed-range-row',
							module: external,
							line: 4,
							column: 2,
							kind: 'unknown',
							row: null,
						},
						{
							code: 'unsupported-template-feature',
							module: '/src/App.tsrx',
							line: 2,
							column: 0,
							kind: 'fragment',
							name: null,
						},
					],
				},
			],
		});
		expect(warning).toContain(
			`    - ${external}:4:3  @for row body is not a single host element or component`,
		);
		expect(warning).toContain('    - src/App.tsrx:2:1  a fragment <>…</> in a template');
		// A root-relative id that names a file under the project root reads as
		// project-relative, whatever happens to exist at the filesystem root.
		const packageRoot = resolve(import.meta.dirname, '..');
		expect(
			formatLynxSelectionFallbackWarning({
				core: 'fallback',
				application: 'fallback',
				root: packageRoot,
				causes: [],
				entries: [
					{
						name: 'main',
						causes: [{ code: 'future-reason', module: '/tests/selection-warning.test.ts' }],
					},
				],
			}),
		).toContain('    - tests/selection-warning.test.ts  future-reason');
	});

	it('formats unknown reasons verbatim and returns null when nothing fell back', () => {
		expect(
			formatLynxSelectionFallbackWarning({
				core: 'selected',
				application: 'selected',
				entries: [],
				causes: [],
			}),
		).toBeNull();
		expect(
			formatLynxSelectionFallbackWarning({
				core: 'fallback',
				application: 'fallback',
				root: '/repo',
				causes: [{ code: 'background-root-unavailable' }],
				entries: [
					{
						name: 'main',
						causes: [{ code: 'future-reason', module: '/repo/src/App.tsrx', detail: 3 }],
					},
				],
			}),
		).toBe(
			[
				`${PREFIX} this production build fell back to the Universal core and the general Lynx application instead of the dedicated Block path.`,
				'  - the @octanejs/lynx background root is not in the graph [background-root-unavailable]',
				'  entry "main":',
				'    - src/App.tsrx  future-reason (detail: 3)',
				"  The app still works; it ships the larger Universal runtime. Pass `core: 'universal'` to pluginOctane() to choose it explicitly and silence this warning.",
			].join('\n'),
		);
	});
});
