import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createRspeedy } from '@lynx-js/rspeedy';
import {
	decode_napi as decodeNativeBundleWithNapi,
	decode_wasm as decodeNativeBundleWithWasm,
	supportNapi,
} from '@lynx-js/tasm';
import { getOctaneRspackBuildInfo } from '@octanejs/rspack-plugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as lynxMainThreadProgramBackend from '../../lynx/src/compiler/index.js';
import { pluginOctane } from '../src/index.js';
import {
	LYNX_APPLICATION_SELECTION_ASSET_INFO,
	LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO,
	LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_ASSET_INFO,
	LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO,
	LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_ASSET_INFO,
	LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_ASSET_INFO,
	LYNX_BLOCK_FEATURE_REQUIREMENTS_ASSET_INFO,
	LYNX_BLOCK_SELECTION_ASSET_INFO,
	LYNX_BLOCK_SEMANTIC_REQUIREMENTS_ASSET_INFO,
	LYNX_PROGRAM_COVERAGE_ASSET_INFO,
} from '../src/program-coverage.js';

const FIXTURE = resolve(import.meta.dirname, '_fixtures/background');
const APPLICATION_FIXTURE = resolve(import.meta.dirname, '_fixtures/application');
const BACKGROUND_ONLY_MARKER = 'octane-milestone-six-background-only-callback';
const FORBIDDEN_MODULE =
	/(?:^|[\\/])(?:runtime(?:\.server)?|universal-dom-boundary|dom-tables)\.[cm]?[jt]sx?$|octane[\\/](?:src|dist)[\\/]runtime[\\/]|(?:^|[\\/])hydration(?:[\\/]|\.[cm]?[jt]sx?$)|(?:^|[\\/])(?:react|react-dom|preact)(?:[\\/]|$)|@lynx-js[\\/]react/i;

afterEach(() => {
	vi.unstubAllEnvs();
});

const BUILD_CASES = [
	{
		entry: './src/background.ts',
		expectedModules: [
			'/packages/rspeedy-plugin-octane/tests/_fixtures/background/src/background.ts',
			'/packages/rspeedy-plugin-octane/tests/_fixtures/background/src/App.tsrx',
			'/packages/lynx/src/root.ts',
			'/packages/lynx/src/core/client-driver.ts',
			'/packages/lynx/src/core/protocol.ts',
			'/packages/lynx/src/core/transport.ts',
			'/packages/octane/src/universal-native.ts',
			'/packages/octane/src/universal-core.ts',
		],
		forbiddenModules: [
			'/packages/lynx/src/main-thread.ts',
			'/packages/lynx/src/core/host-driver.ts',
			'/packages/lynx/src/core/papi.ts',
		],
		thread: 'background',
	},
	{
		entry: './src/main-thread.ts',
		expectedModules: [
			'/packages/rspeedy-plugin-octane/tests/_fixtures/background/src/main-thread.ts',
			'/packages/lynx/src/main-thread.ts',
			'/packages/lynx/src/core/host-driver.ts',
			'/packages/lynx/src/core/papi.ts',
			'/packages/lynx/src/core/protocol.ts',
		],
		forbiddenModules: [
			'/packages/lynx/src/root.ts',
			'/packages/lynx/src/core/client-driver.ts',
			'/packages/lynx/src/core/transport.ts',
			'/packages/octane/src/universal-native.ts',
			'/packages/octane/src/universal-core.ts',
			'/packages/lynx/src/main-worklets.ts',
			'/packages/lynx/src/core/worklets.ts',
		],
		thread: 'main-thread',
	},
] as const;

function readJavaScript(directory: string): string {
	let output = '';
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const filename = join(directory, entry.name);
		if (entry.isDirectory()) output += readJavaScript(filename);
		else if (/\.(?:c|m)?js$/.test(entry.name)) output += readFileSync(filename, 'utf8');
	}
	return output;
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

async function decodeNativeBundle(content: Buffer): Promise<Record<string, unknown>> {
	return supportNapi()
		? decodeNativeBundleWithNapi(content)
		: await decodeNativeBundleWithWasm(content);
}

function containsEncodedText(content: Buffer, value: string): boolean {
	return content.includes(Buffer.from(value)) || content.includes(Buffer.from(value, 'utf16le'));
}

function withoutKnownDiagnosticText(content: string): string {
	// The native decoder includes receiver string tables. This describes a
	// first-screen render phase; it is not a reference to the browser global.
	return content.replaceAll('render window has closed', 'render phase has closed');
}

class MetadataProbePlugin {
	constructor(
		private readonly observed: unknown[],
		private readonly moduleIdentifiers: string[],
		private readonly layeredModules: { identifier: string; layer?: string | null }[],
		private readonly retainedModuleIdentifiers: string[],
		private readonly moduleSources: {
			identifier: string;
			layer?: string | null;
			code: string;
		}[] = [],
	) {}

	apply(compiler: any): void {
		compiler.hooks.compilation.tap(this.constructor.name, (compilation: any) => {
			compilation.hooks.finishModules.tap(this.constructor.name, (modules: Iterable<unknown>) => {
				for (const module of modules) {
					const record = module as {
						identifier?: () => string;
						layer?: string | null;
						nameForCondition?: () => string | null;
						originalSource?: () => { source?: () => unknown } | null;
					};
					const moduleIdentifier = record.identifier?.();
					if (typeof moduleIdentifier === 'string') {
						this.layeredModules.push({
							identifier: moduleIdentifier,
							...(record.layer === undefined ? null : { layer: record.layer }),
						});
						const source = record.originalSource?.()?.source?.();
						if (typeof source === 'string' || Buffer.isBuffer(source)) {
							this.moduleSources.push({
								identifier: moduleIdentifier,
								...(record.layer === undefined ? null : { layer: record.layer }),
								code: source.toString(),
							});
						}
					}
					for (const identifier of [record.identifier?.(), record.nameForCondition?.()]) {
						if (typeof identifier === 'string') this.moduleIdentifiers.push(identifier);
					}
					const metadata = getOctaneRspackBuildInfo(module);
					if (metadata !== null) this.observed.push(metadata);
				}
			});
			compilation.hooks.processAssets.tap(
				{
					name: `${this.constructor.name}:retained-modules`,
					stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
				},
				() => {
					const seen = new Set<unknown>();
					const visit = (module: {
						identifier?: () => string;
						modules?: Iterable<unknown>;
						rootModule?: unknown;
					}) => {
						if (seen.has(module)) return;
						seen.add(module);
						const identifier = module.identifier?.();
						if (typeof identifier === 'string') this.retainedModuleIdentifiers.push(identifier);
						for (const child of module.modules ?? []) visit(child as typeof module);
						if (module.rootModule != null) visit(module.rootModule as typeof module);
					};
					for (const module of compilation.modules as Iterable<Parameters<typeof visit>[0]>) {
						if (
							compilation.chunkGraph.getModuleChunksIterable(module)[Symbol.iterator]().next().done
						) {
							continue;
						}
						visit(module);
					}
				},
			);
		});
	}
}

function metadataProbe(
	observed: unknown[],
	moduleIdentifiers: string[],
	layeredModules: { identifier: string; layer?: string | null }[] = [],
	retainedModuleIdentifiers: string[] = [],
	moduleSources: {
		identifier: string;
		layer?: string | null;
		code: string;
	}[] = [],
) {
	return {
		name: 'octane:lynx-runtime-graph-probe',
		setup(api: any) {
			api.modifyBundlerChain((chain: any) => {
				chain
					.plugin('octane:lynx-runtime-graph-probe')
					.use(MetadataProbePlugin, [
						observed,
						moduleIdentifiers,
						layeredModules,
						retainedModuleIdentifiers,
						moduleSources,
					]);
			});
		},
	};
}

class NativeArtifactProbePlugin {
	constructor(
		private readonly styleSheets: string[],
		private readonly debugMetadata: string[],
	) {}

	apply(compiler: any): void {
		compiler.hooks.thisCompilation.tap(this.constructor.name, (compilation: any) => {
			compilation.hooks.processAssets.tap(
				{
					name: this.constructor.name,
					stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
				},
				() => {
					for (const asset of compilation.getAssets()) {
						if (asset.name.endsWith('.css')) {
							this.styleSheets.push(asset.source.source().toString());
						} else if (asset.name.endsWith('/debug-metadata.json')) {
							this.debugMetadata.push(asset.source.source().toString());
						}
					}
				},
			);
		});
	}
}

function nativeArtifactProbe(styleSheets: string[], debugMetadata: string[]) {
	return {
		name: 'octane:lynx-native-artifact-probe',
		setup(api: any) {
			api.modifyBundlerChain((chain: any) => {
				chain
					.plugin('octane:lynx-native-artifact-probe')
					.use(NativeArtifactProbePlugin, [styleSheets, debugMetadata]);
			});
		},
	};
}

class ProgramCoverageProbePlugin {
	constructor(private readonly reports: unknown[]) {}

	apply(compiler: any): void {
		compiler.hooks.thisCompilation.tap(this.constructor.name, (compilation: any) => {
			compilation.hooks.processAssets.tap(
				{
					name: this.constructor.name,
					stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT + 1,
				},
				() => {
					for (const asset of compilation.getAssets()) {
						const program = asset.info[LYNX_PROGRAM_COVERAGE_ASSET_INFO];
						const semantic = asset.info[LYNX_BLOCK_SEMANTIC_REQUIREMENTS_ASSET_INFO];
						const feature = asset.info[LYNX_BLOCK_FEATURE_REQUIREMENTS_ASSET_INFO];
						const selection = asset.info[LYNX_BLOCK_SELECTION_ASSET_INFO];
						const core = asset.info[LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO];
						const application = asset.info[LYNX_APPLICATION_SELECTION_ASSET_INFO];
						const componentFeatures = asset.info[LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_ASSET_INFO];
						const compiledFeatures = asset.info[LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO];
						const hostRefFeature =
							asset.info[LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_ASSET_INFO];
						const nativeListFeature =
							asset.info[LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_ASSET_INFO];
						if (
							program !== undefined ||
							semantic !== undefined ||
							feature !== undefined ||
							selection !== undefined ||
							core !== undefined ||
							application !== undefined ||
							componentFeatures !== undefined ||
							compiledFeatures !== undefined ||
							hostRefFeature !== undefined ||
							nativeListFeature !== undefined
						) {
							this.reports.push({
								program,
								semantic,
								feature,
								selection,
								core,
								application,
								componentFeatures,
								compiledFeatures,
								hostRefFeature,
								nativeListFeature,
							});
						}
					}
				},
			);
		});
	}
}

function programCoverageProbe(reports: unknown[]) {
	return {
		name: 'octane:lynx-program-coverage-probe',
		setup(api: any) {
			api.modifyBundlerChain((chain: any) => {
				chain
					.plugin('octane:lynx-program-coverage-probe')
					.use(ProgramCoverageProbePlugin, [reports]);
			});
		},
	};
}

class BuildErrorProbePlugin {
	constructor(private readonly messages: string[]) {}

	apply(compiler: any) {
		compiler.hooks.done.tap(this.constructor.name, (stats: any) => {
			for (const error of stats.compilation.errors) this.messages.push(String(error.message));
		});
		compiler.hooks.failed.tap(this.constructor.name, (error: Error) => {
			this.messages.push(String(error.message));
		});
	}
}

/** Build one explicit Element Template entry that must fail, returning every diagnostic. */
async function collectElementTemplateBuildFailure(
	mode: 'development' | 'production',
	entry: string,
): Promise<string> {
	const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-element-template-refusal-'));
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
			source: { entry: { main: entry } },
			splitChunks: false,
			plugins: [
				pluginOctane({ dev: false, hmr: false, experimentalElementTemplate: true }),
				{
					name: 'octane:build-error-probe',
					setup(api: any) {
						api.modifyBundlerChain((chain: any) => {
							chain.plugin('octane:build-error-probe').use(BuildErrorProbePlugin, [messages]);
						});
					},
				},
			],
		},
	});
	try {
		let rejection: unknown;
		const result = await rspeedy.build().catch((error: unknown) => {
			rejection = error;
			return undefined;
		});
		await result?.close();
		expect(rejection).toBeInstanceOf(Error);
		return [(rejection as Error).message, ...messages].join('\n');
	} finally {
		rmSync(temporaryRoot, { recursive: true, force: true });
	}
}

async function collectCoreSelections(
	mode: 'development' | 'production',
	entry: Record<string, string>,
	field:
		| 'application'
		| 'compiledFeatures'
		| 'componentFeatures'
		| 'core'
		| 'hostRefFeature'
		| 'nativeListFeature' = 'core',
): Promise<unknown[]> {
	const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-core-selection-'));
	const reports: unknown[] = [];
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
				pluginOctane({ dev: mode === 'development', hmr: false }),
				programCoverageProbe(reports),
			],
		},
	});
	let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
	try {
		result = await rspeedy.build();
		return reports.map((report) => (report as Record<typeof field, unknown>)[field]);
	} finally {
		await result?.close();
		rmSync(temporaryRoot, { recursive: true, force: true });
	}
}

describe('@octanejs/rspeedy-plugin resident-program coverage', () => {
	it('selects host-ref support from paired authored template facts', async () => {
		expect(
			await collectCoreSelections(
				'production',
				{ main: './src/block-eligible.ts' },
				'hostRefFeature',
			),
		).toEqual([{ version: 1, selected: 'no-host-refs', reasons: [] }]);
		expect(
			await collectCoreSelections('production', { main: './src/block-ref.ts' }, 'hostRefFeature'),
		).toEqual([
			{
				version: 1,
				selected: 'full',
				reasons: [{ code: 'entry-requires-host-refs', entry: 'main__octane_main_thread' }],
			},
		]);
	}, 120_000);

	it('selects native-list support from paired authored template facts', async () => {
		expect(
			await collectCoreSelections(
				'production',
				{ main: './src/block-eligible.ts' },
				'nativeListFeature',
			),
		).toEqual([{ version: 1, selected: 'no-native-list', reasons: [] }]);
		expect(
			await collectCoreSelections(
				'production',
				{ main: './src/native-list.ts' },
				'nativeListFeature',
			),
		).toEqual([
			{
				version: 1,
				selected: 'full',
				reasons: [{ code: 'entry-requires-native-list', entry: 'main__octane_main_thread' }],
			},
		]);
	}, 120_000);

	it('specializes a production graph with structural semantics only', async () => {
		expect(
			await collectCoreSelections(
				'production',
				{ main: './src/block-ref.ts' },
				'componentFeatures',
			),
		).toEqual([{ version: 2, selected: 'structural', reasons: [] }]);
	}, 120_000);

	it('keeps an eligible development graph on universal with a diagnostic reason', async () => {
		expect(await collectCoreSelections('development', { main: './src/block-eligible.ts' })).toEqual(
			[
				{
					version: 1,
					mode: 'automatic',
					selected: 'universal',
					eligible: true,
					reasons: [{ code: 'automatic-selection-requires-one-shot-production' }],
				},
			],
		);
	}, 120_000);

	it('fails the whole production choice closed when any authored entry is ineligible', async () => {
		const selections = await collectCoreSelections('production', {
			eligible: './src/block-eligible.ts',
			incompatible: './src/background.ts',
		});
		expect(selections).toHaveLength(2);
		for (const selection of selections) {
			expect(selection).toEqual({
				version: 1,
				mode: 'automatic',
				selected: 'universal',
				eligible: false,
				reasons: [{ code: 'entry-ineligible', entry: 'incompatible__octane_main_thread' }],
			});
		}
	}, 120_000);

	it('keeps explicit roots on the general application while retaining the proven Block core', async () => {
		const entry = { main: './src/block-eligible-explicit-root.ts' };
		expect(await collectCoreSelections('production', entry)).toEqual([
			{
				version: 1,
				mode: 'automatic',
				selected: 'block',
				eligible: true,
				reasons: [],
			},
		]);
		expect(await collectCoreSelections('production', entry, 'application')).toEqual([
			{
				version: 2,
				selected: 'general',
				reasons: [
					{
						code: 'explicit-root-requires-general-application',
						module: expect.stringMatching(/block-eligible-explicit-root\.ts$/),
					},
				],
			},
		]);
	}, 120_000);

	it('keeps compiler-proved portals on the general application with the Block core', async () => {
		const entry = { main: './src/portal-eligible.ts' };
		expect(await collectCoreSelections('production', entry)).toEqual([
			{
				version: 1,
				mode: 'automatic',
				selected: 'block',
				eligible: true,
				reasons: [],
			},
		]);
		expect(await collectCoreSelections('production', entry, 'application')).toEqual([
			{
				version: 2,
				selected: 'general',
				reasons: [{ code: 'entry-ineligible', entry: 'main__octane_main_thread' }],
			},
		]);
	}, 120_000);

	it('selects the compact Block application for compiler-proved transitions', async () => {
		const entry = { main: './src/transition-eligible.ts' };
		expect(await collectCoreSelections('production', entry)).toEqual([
			{
				version: 1,
				mode: 'automatic',
				selected: 'block',
				eligible: true,
				reasons: [],
			},
		]);
		expect(await collectCoreSelections('production', entry, 'application')).toEqual([
			{
				version: 2,
				selected: 'compiled-program',
				reasons: [],
			},
		]);
	}, 120_000);

	it('publishes an eligible verdict for a real production Block-compatible graph', async () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-block-eligibility-'));
		const reports: unknown[] = [];
		const moduleIdentifiers: string[] = [];
		const retainedModuleIdentifiers: string[] = [];
		const moduleSources: {
			identifier: string;
			layer?: string | null;
			code: string;
		}[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					distPath: { root: join(temporaryRoot, 'dist') },
					filenameHash: false,
					sourceMap: false,
				},
				source: {
					entry: { main: './src/block-eligible.ts' },
				},
				splitChunks: false,
				plugins: [
					pluginOctane({
						dev: false,
						hmr: false,
					}),
					programCoverageProbe(reports),
					metadataProbe([], moduleIdentifiers, [], retainedModuleIdentifiers, moduleSources),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatchObject({
				program: {
					version: 1,
					complete: true,
					pairedPlans: 18,
					pairedAddressed: 18,
					reasons: [],
				},
				semantic: {
					version: 1,
					paired: true,
					requirements: {
						background: {
							runtimeUses: [
								'Activity',
								'createContext',
								'memo',
								'startTransition',
								'useActionState',
								'useContext',
								'useDebugValue',
								'useEffectEvent',
								'useId',
								'useImperativeHandle',
								'useInsertionEffect',
								'useLayoutEffect',
								'useLinkedState',
								'useMemo',
								'useOptimistic',
								'useReducer',
								'useRef',
							],
						},
						mainThread: {
							runtimeUses: [
								'Activity',
								'createContext',
								'memo',
								'startTransition',
								'useActionState',
								'useContext',
								'useDebugValue',
								'useEffectEvent',
								'useId',
								'useImperativeHandle',
								'useInsertionEffect',
								'useLayoutEffect',
								'useLinkedState',
								'useMemo',
								'useOptimistic',
								'useReducer',
								'useRef',
							],
						},
					},
					reasons: [],
				},
				feature: {
					version: 2,
					paired: true,
					modules: [
						{
							background: {
								templateFeatures: [
									expect.objectContaining({ kind: 'if' }),
									expect.objectContaining({ kind: 'switch' }),
									expect.objectContaining({ kind: 'component-hole' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockSelection' }),
									expect.objectContaining({ kind: 'activity' }),
									expect.objectContaining({ kind: 'try' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockFrame' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockRenderFrame' }),
									expect.objectContaining({ kind: 'inline-render-prop', name: 'render' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockShell' }),
								],
								keyedRanges: [
									expect.objectContaining({
										empty: true,
										nested: false,
										lastChild: false,
										row: {
											kind: 'local-component',
											name: 'BlockEligibleRow',
											hooks: [
												expect.objectContaining({ name: 'useReducer' }),
												expect.objectContaining({ name: 'useOptimistic' }),
												expect.objectContaining({ name: 'useActionState' }),
												expect.objectContaining({ name: 'useId' }),
												expect.objectContaining({ name: 'useLinkedState' }),
												expect.objectContaining({ name: 'useContext' }),
												expect.objectContaining({ name: 'useDebugValue' }),
												expect.objectContaining({ name: 'useMemo' }),
												expect.objectContaining({ name: 'useInsertionEffect' }),
												expect.objectContaining({ name: 'useLayoutEffect' }),
												expect.objectContaining({ name: 'useRef' }),
												expect.objectContaining({ name: 'useImperativeHandle' }),
												expect.objectContaining({ name: 'useEffectEvent' }),
											],
										},
									}),
									expect.objectContaining({
										empty: true,
										nested: true,
										lastChild: true,
										row: { kind: 'inline-host', name: 'view' },
									}),
									expect.objectContaining({
										empty: true,
										nested: false,
										lastChild: false,
										row: { kind: 'inline-host', name: 'text' },
									}),
									expect.objectContaining({
										empty: true,
										nested: false,
										lastChild: true,
										row: { kind: 'inline-host', name: 'text' },
									}),
								],
							},
							mainThread: {
								templateFeatures: [
									expect.objectContaining({ kind: 'if' }),
									expect.objectContaining({ kind: 'switch' }),
									expect.objectContaining({ kind: 'component-hole' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockSelection' }),
									expect.objectContaining({ kind: 'activity' }),
									expect.objectContaining({ kind: 'try' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockFrame' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockRenderFrame' }),
									expect.objectContaining({ kind: 'inline-render-prop', name: 'render' }),
									expect.objectContaining({ kind: 'local-component', name: 'BlockShell' }),
								],
								keyedRanges: [
									expect.objectContaining({
										empty: true,
										nested: false,
										lastChild: false,
										row: {
											kind: 'local-component',
											name: 'BlockEligibleRow',
											hooks: [
												expect.objectContaining({ name: 'useReducer' }),
												expect.objectContaining({ name: 'useOptimistic' }),
												expect.objectContaining({ name: 'useActionState' }),
												expect.objectContaining({ name: 'useId' }),
												expect.objectContaining({ name: 'useLinkedState' }),
												expect.objectContaining({ name: 'useContext' }),
												expect.objectContaining({ name: 'useDebugValue' }),
												expect.objectContaining({ name: 'useMemo' }),
												expect.objectContaining({ name: 'useInsertionEffect' }),
												expect.objectContaining({ name: 'useLayoutEffect' }),
												expect.objectContaining({ name: 'useRef' }),
												expect.objectContaining({ name: 'useImperativeHandle' }),
												expect.objectContaining({ name: 'useEffectEvent' }),
											],
										},
									}),
									expect.objectContaining({
										empty: true,
										nested: true,
										lastChild: true,
										row: { kind: 'inline-host', name: 'view' },
									}),
									expect.objectContaining({
										empty: true,
										nested: false,
										lastChild: false,
										row: { kind: 'inline-host', name: 'text' },
									}),
									expect.objectContaining({
										empty: true,
										nested: false,
										lastChild: true,
										row: { kind: 'inline-host', name: 'text' },
									}),
								],
							},
						},
					],
					reasons: [],
				},
				selection: { version: 1, eligible: true, reasons: [] },
				core: {
					version: 1,
					mode: 'automatic',
					selected: 'block',
					eligible: true,
					reasons: [],
				},
				application: { version: 2, selected: 'compiled-program', reasons: [] },
				componentFeatures: {
					version: 2,
					selected: 'full',
					reasons: [
						{
							code: 'entry-requires-optional-block-semantics',
							entry: 'main__octane_main_thread',
						},
					],
				},
				compiledFeatures: {
					version: 1,
					selected: 'no-thread-functions',
					reasons: [],
				},
				hostRefFeature: {
					version: 1,
					selected: 'no-host-refs',
					reasons: [],
				},
				nativeListFeature: {
					version: 1,
					selected: 'no-native-list',
					reasons: [],
				},
			});
			const retained = retainedModuleIdentifiers.map((identifier) =>
				identifier
					.split('!')
					.at(-1)!
					.replace(/\|octane:(?:background|main-thread).*$/, '')
					.split('?', 1)[0]
					.replaceAll('\\', '/'),
			);
			expect(
				retained.some((identifier) =>
					identifier.endsWith('/packages/lynx/src/core/background-core-selection.block.ts'),
				),
				retained.join('\n'),
			).toBe(true);
			expect(
				retained.some((identifier) =>
					identifier.endsWith('/packages/lynx/src/core/background-core-selection.ts'),
				),
			).toBe(false);
			for (const module of [
				'compiled-program-application.ts',
				'main-thread-product-application.ts',
				'core/application-selection.compiled-program.ts',
				'core/block-background.ts',
				'core/block-component.ts',
				'core/client-driver.compiled-program.ts',
				'core/compact-host-ref-feature.ts',
				'first-screen.compiled-program.ts',
				'core/compiled-program-block-transport.ts',
				'core/compiled-program-first-screen.ts',
				'core/compiled-program-product-receiver.ts',
				'core/compiled-program-store.ts',
				'main-renderer.compiled-program.ts',
				'core/main-thread-application-selection.compiled-program.ts',
			]) {
				expect(
					retained.some((identifier) => identifier.endsWith(`/packages/lynx/src/${module}`)),
					retained.join('\n'),
				).toBe(true);
			}
			for (const module of [
				'core/application-selection.ts',
				'core/client-driver.ts',
				'core/compact-host-refs.ts',
				'core/compiled-program-worklets.ts',
				'core/worklets.ts',
				'main-worklets.ts',
				'main-renderer.ts',
				'core/main-thread-application-selection.ts',
			]) {
				expect(
					retained.some((identifier) => identifier.endsWith(`/packages/lynx/src/${module}`)),
					`${module}\n${retained.join('\n')}`,
				).toBe(false);
			}
			expect(
				retained.some((identifier) =>
					identifier.endsWith(
						'/packages/lynx/src/core/compiled-program-host-ref-feature.no-host-refs.ts',
					),
				),
				retained.join('\n'),
			).toBe(true);
			expect(
				retained.some((identifier) =>
					identifier.endsWith('/packages/lynx/src/core/compiled-program-host-ref-feature.ts'),
				),
			).toBe(false);
			expect(
				retained.some((identifier) =>
					identifier.endsWith(
						'/packages/lynx/src/core/compiled-program-native-list-feature.no-native-list.ts',
					),
				),
				retained.join('\n'),
			).toBe(true);
			expect(
				retained.some((identifier) =>
					identifier.endsWith('/packages/lynx/src/core/compiled-program-native-list-feature.ts'),
				),
			).toBe(false);
			const product = readFileSync(join(temporaryRoot, 'dist/main.lynx.bundle'));
			expect(product.includes('octane-lynx:compiled-program-background-to-main')).toBe(true);
			expect(product.includes('octane-lynx:compiled-program-main-to-background')).toBe(true);
			expect(product.includes('octane-lynx:background-to-main')).toBe(false);
			expect(product.includes('octane-lynx:main-to-background')).toBe(false);
			expect(
				moduleSources.some((module) =>
					module.identifier
						.replaceAll(String.fromCharCode(92), '/')
						.endsWith('/packages/lynx/src/core/nodes-ref.ts'),
				),
			).toBe(false);
			const backgroundProgram = moduleSources.find(
				(module) =>
					module.layer === 'octane:background' &&
					module.identifier.replaceAll('\\\\', '/').includes('/src/BlockEligible.tsrx'),
			);
			expect(backgroundProgram?.code).toContain('lynxProgram as');
			expect(backgroundProgram?.code).toContain('lynxProgramValue as');
			expect(backgroundProgram?.code).not.toContain('universalPlan as');
			expect(backgroundProgram?.code).not.toContain('universalValue as');
			expect(backgroundProgram?.code).toContain('"type": "image"');
			const mainProgram = moduleSources.find(
				(module) =>
					module.layer === 'octane:main-thread' &&
					module.identifier.replaceAll('\\\\', '/').includes('/src/BlockEligible.tsrx'),
			);
			expect(mainProgram?.code).toContain('"kind": "program"');
			expect(mainProgram?.code).toContain('"version": 1');
			expect(mainProgram?.code).toContain('papi.createElement("image", pageId');
			const decoded = await decodeNativeBundle(product);
			const backgroundScript = nativeScriptText(decoded['background-thread-script']);
			const mainThreadScript = nativeScriptText(decoded['main-thread-script']);
			expect(backgroundScript).toContain('octane-r10-background-selection');
			expect(mainThreadScript).not.toContain('octane-r10-background-selection');
			const scripts = `${backgroundScript}\n${mainThreadScript}`;
			for (const fullHostRefPath of [
				'REF-RUN first instance',
				'received the wrong host-attachment field count',
				'host attachment id',
			]) {
				expect(scripts).not.toContain(fullHostRefPath);
			}
			expect(scripts).toContain('REF-RUN reached a bundle compiled without host-ref support');
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it('encodes and selects the explicit whole-root Element Template application', async () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-element-template-'));
		const reports: unknown[] = [];
		const retainedModuleIdentifiers: string[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					distPath: { root: join(temporaryRoot, 'dist') },
					filenameHash: false,
					sourceMap: false,
				},
				source: { entry: { main: './src/block-eligible.ts' } },
				splitChunks: false,
				plugins: [
					pluginOctane({ dev: false, hmr: false, experimentalElementTemplate: true }),
					programCoverageProbe(reports),
					metadataProbe([], [], [], retainedModuleIdentifiers),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatchObject({
				program: { version: 1, complete: true, reasons: [] },
				selection: { version: 1, eligible: true, reasons: [] },
				core: { version: 1, selected: 'block', reasons: [] },
				application: {
					version: 2,
					selected: 'compiled-program-element-template',
					reasons: [],
				},
			});
			const retained = retainedModuleIdentifiers.map((identifier) =>
				identifier
					.split('!')
					.at(-1)!
					.replace(/\|octane:(?:background|main-thread).*$/, '')
					.split('?', 1)[0]
					.replaceAll('\\', '/'),
			);
			for (const module of [
				'core/main-thread-application-selection.element-template.ts',
				'core/element-template-first-screen.ts',
				'core/element-template-papi.ts',
				'core/element-template-program-store.ts',
			]) {
				expect(
					retained.some((identifier) => identifier.endsWith(`/packages/lynx/src/${module}`)),
					retained.join('\n'),
				).toBe(true);
			}
			expect(
				retained.some((identifier) =>
					identifier.endsWith(
						'/packages/lynx/src/core/main-thread-application-selection.compiled-program.ts',
					),
				),
			).toBe(false);
			const product = readFileSync(join(temporaryRoot, 'dist/main.lynx.bundle'));
			const decoded = await decodeNativeBundle(product);
			expect(JSON.parse(decoded['page-config'] as string)).toMatchObject({
				enableUnifyFixedBehavior: true,
			});
			expect(decoded['engine-version']).toBe('3.2');
			expect(decoded.compilerOptions).toMatchObject({ target_sdk_version_: '3.2' });
			const mainThreadScript = nativeScriptText(decoded['main-thread-script']);
			expect(mainThreadScript).toContain('__CreateTypedElementTemplate');
			expect(mainThreadScript).not.toMatch(/__CreateElement(?!Template)/);
			expect(mainThreadScript).not.toContain('__CreatePage');
			expect(mainThreadScript).toMatch(/_et_[a-f0-9]{12}/);
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it('selects the structural Element Template visibility policy in a production graph', async () => {
		const temporaryRoot = mkdtempSync(
			join(tmpdir(), 'octane-rspeedy-element-template-structural-'),
		);
		const reports: unknown[] = [];
		const compilerMetadata: any[] = [];
		const retainedModuleIdentifiers: string[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					distPath: { root: join(temporaryRoot, 'dist') },
					filenameHash: false,
					sourceMap: false,
				},
				source: { entry: { main: './src/element-template-structural.ts' } },
				splitChunks: false,
				plugins: [
					pluginOctane({ dev: false, hmr: false, experimentalElementTemplate: true }),
					programCoverageProbe(reports),
					metadataProbe(compilerMetadata, [], [], retainedModuleIdentifiers),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatchObject({
				core: { selected: 'block' },
				application: { selected: 'compiled-program-element-template' },
				componentFeatures: { selected: 'structural', reasons: [] },
			});
			const retained = retainedModuleIdentifiers.map((identifier) =>
				identifier.replaceAll('\\', '/'),
			);
			expect(
				retained.some((identifier) =>
					identifier.includes('/core/block-component-features.structural.ts'),
				),
			).toBe(true);
			expect(
				retained.some((identifier) => identifier.includes('/core/element-template-visibility.ts')),
			).toBe(false);
			const structuralModule = compilerMetadata.find(
				(metadata) =>
					metadata.canonicalId?.endsWith('/ElementTemplateStructural.tsrx') &&
					metadata.universalRuntime?.thread === 'main-thread',
			);
			expect(structuralModule?.lynxElementTemplates).toHaveLength(2);
			for (const record of structuralModule.lynxElementTemplates) {
				expect(
					record.compiledTemplate.attributesArray.some(
						(attribute: { key?: string }) => attribute.key === 'hidden',
					),
				).toBe(false);
			}
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it('fails the explicit Element Template build before encoding an unsupported native list', async () => {
		const diagnostics = await collectElementTemplateBuildFailure(
			'production',
			'./src/native-list.ts',
		);
		// The refusal names the module whose plans did not lower, not only a count.
		expect(diagnostics).toMatch(
			/Element Template lowering covered 0 of \d+ main-thread plans; not lowered: \S*NativeListApp\.tsrx \(0 of \d+\)/,
		);
	}, 120_000);

	it('fails an explicit Element Template build whose application is not compiled-program eligible', async () => {
		// A portal keeps the entry off the compact compiled-program application. The
		// explicit whole-root option must refuse that graph rather than silently
		// building the general Element owner.
		const diagnostics = await collectElementTemplateBuildFailure(
			'production',
			'./src/portal-eligible.ts',
		);
		expect(diagnostics).toContain(
			'`experimentalElementTemplate` could not select the whole-root Element Template application',
		);
		expect(diagnostics).toContain('entry-ineligible (entry: main__octane_main_thread)');
		expect(diagnostics).toMatch(
			/compiled-program-unsupported-template-feature \(module: \S*PortalEligible\.tsrx, thread: background, kind: portal/,
		);
	}, 120_000);

	it('fails an explicit Element Template development build instead of falling back', async () => {
		const diagnostics = await collectElementTemplateBuildFailure(
			'development',
			'./src/block-eligible.ts',
		);
		expect(diagnostics).toContain('compiled-program-selection-requires-one-shot-production');
		expect(diagnostics).toContain('requires a one-shot production build');
	}, 120_000);

	it('builds a fixed-shape native list as the compact production application', async () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-native-list-'));
		const reports: unknown[] = [];
		const moduleIdentifiers: string[] = [];
		const retainedModuleIdentifiers: string[] = [];
		const moduleSources: {
			identifier: string;
			layer?: string | null;
			code: string;
		}[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					dataUriLimit: 0,
					distPath: { root: join(temporaryRoot, 'dist') },
					filenameHash: false,
					sourceMap: false,
				},
				source: { entry: { main: './src/native-list.ts' } },
				splitChunks: false,
				plugins: [
					pluginOctane({ dev: false, hmr: false }),
					programCoverageProbe(reports),
					metadataProbe([], moduleIdentifiers, [], retainedModuleIdentifiers, moduleSources),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatchObject({
				program: { version: 1, complete: true, reasons: [] },
				semantic: { version: 1, paired: true, reasons: [] },
				feature: {
					version: 2,
					paired: true,
					modules: [
						{
							background: {
								templateFeatures: expect.arrayContaining([
									expect.objectContaining({ kind: 'native-list', name: 'list' }),
									expect.objectContaining({ kind: 'native-list', name: 'list-item' }),
								]),
								keyedRanges: [
									expect.objectContaining({
										row: expect.objectContaining({
											kind: 'local-component',
											name: 'NativeListRow',
										}),
									}),
								],
							},
						},
					],
					reasons: [],
				},
				selection: { version: 1, eligible: true, reasons: [] },
				core: { version: 1, mode: 'automatic', selected: 'block', reasons: [] },
				application: { version: 2, selected: 'compiled-program', reasons: [] },
			});

			const retained = retainedModuleIdentifiers.map((identifier) =>
				identifier
					.split('!')
					.at(-1)!
					.replace(/\|octane:(?:background|main-thread).*$/, '')
					.split('?', 1)[0]
					.replaceAll('\\\\', '/'),
			);
			for (const module of [
				'core/application-selection.ts',
				'core/client-driver.ts',
				'core/compact-host-refs.ts',
				'core/compiled-program-worklets.ts',
				'main-worklets.ts',
				'main-renderer.ts',
				'core/main-thread-application-selection.ts',
			]) {
				expect(
					retained.some((identifier) => identifier.endsWith(`/packages/lynx/src/${module}`)),
					`${module}\n${retained.join('\n')}`,
				).toBe(false);
			}
			const backgroundProgram = moduleSources
				.filter((module) => module.layer === 'octane:background')
				.map((module) => module.code)
				.join('\n');
			const mainProgram = moduleSources
				.filter((module) => module.layer === 'octane:main-thread')
				.map((module) => module.code)
				.join('\n');
			expect(backgroundProgram).toContain('"type": "list"');
			expect(backgroundProgram).toContain('"type": "list-item"');
			expect(mainProgram).toContain('papi.createElement("list", pageId');
			expect(mainProgram).toContain('papi.createElement("list-item", pageId');

			const product = readFileSync(join(temporaryRoot, 'dist/main.lynx.bundle'));
			expect(product.includes('octane-lynx:compiled-program-background-to-main')).toBe(true);
			expect(product.includes('octane-lynx:background-to-main')).toBe(false);
			expect(readdirSync(join(temporaryRoot, 'dist/static/svg'))).toContain('badge.svg');
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it('aggregates the real two-layer application graph into main-thread asset metadata', async () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-program-coverage-'));
		const reports: unknown[] = [];
		const moduleIdentifiers: string[] = [];
		const retainedModuleIdentifiers: string[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					distPath: { root: join(temporaryRoot, 'dist') },
					filenameHash: false,
					sourceMap: false,
				},
				source: { entry: { main: './src/background.ts' } },
				splitChunks: false,
				plugins: [
					pluginOctane({
						dev: false,
						hmr: false,
						mainThreadProgramBackend: lynxMainThreadProgramBackend,
					}),
					programCoverageProbe(reports),
					metadataProbe([], moduleIdentifiers, [], retainedModuleIdentifiers),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			expect(reports).toEqual([
				{
					program: {
						version: 1,
						complete: false,
						pairedPlans: 1,
						pairedAddressed: 0,
						modules: [{ module: '/src/App.tsrx', total: 1, addressed: 0 }],
						reasons: [
							{
								code: 'partial-program-coverage',
								module: '/src/App.tsrx',
								total: 1,
								addressed: 0,
							},
						],
					},
					semantic: {
						version: 1,
						paired: true,
						requirements: {
							background: {
								runtimeUses: ['useEffect'],
								runtimeExports: [],
								opaqueRuntimeAccesses: [],
								hooks: ['useEffect', 'useMainThreadRef'],
							},
							mainThread: {
								runtimeUses: ['useEffect'],
								runtimeExports: [],
								opaqueRuntimeAccesses: [],
								hooks: ['useEffect', 'useMainThreadRef'],
							},
						},
						modules: [
							{
								module: '/src/App.tsrx',
								background: {
									version: 1,
									runtimeUses: [{ name: 'useEffect', line: 20, column: 1 }],
									runtimeExports: [],
									opaqueRuntimeAccesses: [],
									components: [
										{
											name: 'App',
											exportKind: 'named',
											line: 9,
											column: 7,
											hooks: [
												{ name: 'useMainThreadRef', line: 10, column: 23 },
												{ name: 'useEffect', line: 20, column: 1 },
											],
										},
									],
								},
								mainThread: {
									version: 1,
									runtimeUses: [{ name: 'useEffect', line: 20, column: 1 }],
									runtimeExports: [],
									opaqueRuntimeAccesses: [],
									components: [
										{
											name: 'App',
											exportKind: 'named',
											line: 9,
											column: 7,
											hooks: [
												{ name: 'useMainThreadRef', line: 10, column: 23 },
												{ name: 'useEffect', line: 20, column: 1 },
											],
										},
									],
								},
							},
						],
						reasons: [],
					},
					feature: {
						version: 2,
						paired: true,
						modules: [
							{
								module: '/src/App.tsrx',
								background: expect.objectContaining({
									version: 2,
									threadFunctions: expect.arrayContaining([
										expect.objectContaining({ kind: 'background', captures: [] }),
										expect.objectContaining({
											kind: 'main-thread',
											captures: ['readInBackground', 'mainThreadRef'],
										}),
									]),
									mainThreadProps: [
										expect.objectContaining({ name: 'main-thread:bindlongpress' }),
										expect.objectContaining({ name: 'main-thread:ref' }),
									],
									keyedRanges: [],
								}),
								mainThread: expect.objectContaining({
									version: 2,
									threadFunctions: expect.arrayContaining([
										expect.objectContaining({ kind: 'background', captures: [] }),
										expect.objectContaining({
											kind: 'main-thread',
											captures: ['readInBackground', 'mainThreadRef'],
										}),
									]),
									mainThreadProps: [
										expect.objectContaining({ name: 'main-thread:bindlongpress' }),
										expect.objectContaining({ name: 'main-thread:ref' }),
									],
									keyedRanges: [],
								}),
							},
						],
						reasons: [],
					},
					selection: {
						version: 1,
						matrix: {
							version: 28,
							runtimeNames: [
								'Activity',
								'createContext',
								'createPortal',
								'memo',
								'startTransition',
								'use',
								'useActionState',
								'useOptimistic',
								'useBatch',
								'useCallback',
								'useContext',
								'useDeferredValue',
								'useDebugValue',
								'useEffect',
								'useEffectEvent',
								'useId',
								'useImperativeHandle',
								'useInsertionEffect',
								'useLayoutEffect',
								'useLinkedState',
								'useMemo',
								'useReducer',
								'useRef',
								'useState',
								'useSyncExternalStore',
								'useTransition',
							],
							threadFunctions: ['background', 'main-thread'],
							mainThreadProps: true,
							templateFeatures: [
								'activity',
								'component-hole',
								'host-ref',
								'if',
								'inline-render-prop',
								'local-component',
								'native-list',
								'portal',
								'switch',
								'try',
							],
							keyedRanges: {
								empty: true,
								nested: true,
								lastChild: true,
								nonTail: true,
								rowKinds: ['inline-host', 'local-component'],
								rowHooks: true,
								siblings: true,
							},
						},
						eligible: false,
						reasons: [
							{
								code: 'program-coverage-incomplete',
								reasons: [
									{
										code: 'partial-program-coverage',
										module: '/src/App.tsrx',
										total: 1,
										addressed: 0,
									},
								],
							},
						],
					},
					core: {
						version: 1,
						mode: 'automatic',
						selected: 'universal',
						eligible: false,
						reasons: [{ code: 'entry-ineligible', entry: 'main__octane_main_thread' }],
					},
					application: {
						version: 2,
						selected: 'general',
						reasons: [
							{ code: 'compiled-program-requires-block-core' },
							{ code: 'entry-ineligible', entry: 'main__octane_main_thread' },
						],
					},
					componentFeatures: {
						version: 2,
						selected: 'full',
						reasons: [
							{ code: 'feature-specialization-requires-block-core' },
							{ code: 'entry-ineligible', entry: 'main__octane_main_thread' },
						],
					},
					compiledFeatures: {
						version: 1,
						selected: 'full',
						reasons: [
							{
								code: 'compiled-feature-specialization-requires-compiled-application',
							},
							{ code: 'entry-ineligible', entry: 'main__octane_main_thread' },
						],
					},
					hostRefFeature: {
						version: 1,
						selected: 'full',
						reasons: [
							{
								code: 'host-ref-specialization-requires-compiled-application',
							},
							{ code: 'entry-ineligible', entry: 'main__octane_main_thread' },
						],
					},
					nativeListFeature: {
						version: 1,
						selected: 'full',
						reasons: [
							{
								code: 'native-list-specialization-requires-compiled-application',
							},
							{ code: 'entry-ineligible', entry: 'main__octane_main_thread' },
						],
					},
				},
			]);
			const retained = retainedModuleIdentifiers.map((identifier) =>
				identifier
					.split('!')
					.at(-1)!
					.replace(/\|octane:(?:background|main-thread).*$/, '')
					.split('?', 1)[0]
					.replaceAll('\\', '/'),
			);
			expect(
				retained.some((identifier) =>
					identifier.endsWith('/packages/lynx/src/core/background-core-selection.ts'),
				),
				retained.join('\n'),
			).toBe(true);
			expect(
				retained.some((identifier) =>
					identifier.endsWith('/packages/lynx/src/core/background-core-selection.block.ts'),
				),
			).toBe(false);
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);
});

describe('@octanejs/rspeedy-plugin native production entries', () => {
	it.each(BUILD_CASES)(
		'bundles the $thread entry as its isolated DOM-free graph',
		async ({ entry, expectedModules, forbiddenModules, thread }) => {
			const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-build-'));
			const outputRoot = join(temporaryRoot, 'dist');
			const observed: unknown[] = [];
			const moduleIdentifiers: string[] = [];
			const retainedModuleIdentifiers: string[] = [];
			const rspeedy = await createRspeedy({
				cwd: FIXTURE,
				loadEnv: false,
				environment: ['lynx'],
				rspeedyConfig: {
					mode: 'production',
					environments: { lynx: {} },
					dev: { hmr: false, liveReload: false },
					output: {
						cleanDistPath: true,
						distPath: { root: outputRoot },
						filenameHash: false,
						sourceMap: false,
					},
					source: { entry: { main: entry } },
					splitChunks: false,
					plugins: [
						pluginOctane({ thread, hmr: false, dev: false }),
						metadataProbe(observed, moduleIdentifiers, [], retainedModuleIdentifiers),
					],
				},
			});
			let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
			try {
				result = await rspeedy.build();
				const canonicalModules = new Set(
					moduleIdentifiers.map((identifier) =>
						identifier.split(/[?!]/, 1)[0].replaceAll('\\', '/'),
					),
				);

				for (const suffix of expectedModules) {
					expect(
						[...canonicalModules].some((identifier) => identifier.endsWith(suffix)),
						`expected ${thread} graph to contain ${suffix}`,
					).toBe(true);
				}
				const retainedModules = retainedModuleIdentifiers.map((identifier) =>
					identifier.split(/[?!]/, 1)[0].replaceAll('\\', '/'),
				);
				for (const suffix of forbiddenModules) {
					expect(
						retainedModules.some((identifier) => identifier.endsWith(suffix)),
						`expected ${thread} graph to exclude ${suffix}`,
					).toBe(false);
				}
				expect([...canonicalModules].some((identifier) => FORBIDDEN_MODULE.test(identifier))).toBe(
					false,
				);
				if (thread === 'background') {
					expect(observed).toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								transformKind: 'compile',
								universalRuntime: { runtime: 'lynx', thread },
							}),
						]),
					);
				} else {
					expect(observed).toEqual([]);
				}

				const output = readJavaScript(outputRoot);
				if (thread === 'background') expect(output).toContain('octane-phase1-es2017');
				expect(output).toContain('Octane Lynx OL');
				expect(output).not.toContain(
					'Octane Lynx transport received a payload nesting deeper than 512 levels.',
				);
				expect(output).not.toMatch(/\?\.|\?\?/);
				expect(withoutKnownDiagnosticText(output)).not.toMatch(
					/\b(?:document|window|HTMLElement|MutationObserver)\b/,
				);
			} finally {
				await result?.close();
				rmSync(temporaryRoot, { recursive: true, force: true });
			}
		},
		60_000,
	);

	it('assembles self-contained native bundles for every authored application entry', async () => {
		// Rspeedy 0.17 intentionally omits debug metadata from local production
		// builds. Exercise the automated-build contract that CI and release
		// qualification use so the probe can observe metadata before it is stripped.
		vi.stubEnv('BUILD_VERSION', 'octane-rspeedy-build-test');
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-application-'));
		const outputRoot = join(temporaryRoot, 'dist');
		const observed: unknown[] = [];
		const moduleIdentifiers: string[] = [];
		const layeredModules: { identifier: string; layer?: string | null }[] = [];
		const styleSheets: string[] = [];
		const debugMetadata: string[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					dataUriLimit: 0,
					distPath: { root: outputRoot },
					filename: { js: '[name].[contenthash:6].js' },
					sourceMap: { css: true, js: 'source-map' },
				},
				source: {
					entry: {
						main: './src/background.ts',
						secondary: './src/secondary.ts',
					},
				},
				splitChunks: false,
				plugins: [
					pluginOctane({ hmr: false, dev: false }),
					metadataProbe(observed, moduleIdentifiers, layeredModules),
					nativeArtifactProbe(styleSheets, debugMetadata),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			const bundlePath = join(outputRoot, 'main.lynx.bundle');
			const bundle = readFileSync(bundlePath);
			const decoded = await decodeNativeBundle(bundle);
			const mainThread = nativeScriptText(decoded['main-thread-script']);
			const background = nativeScriptText(decoded['background-thread-script']);
			const completeBundleText = nativeScriptText(decoded);
			const secondaryBundle = await decodeNativeBundle(
				readFileSync(join(outputRoot, 'secondary.lynx.bundle')),
			);
			const secondaryMainThread = nativeScriptText(secondaryBundle['main-thread-script']);
			const secondaryBackground = nativeScriptText(secondaryBundle['background-thread-script']);

			expect(decoded['engine-version']).toBe('3.9');
			expect(mainThread).toMatch(/\b__CreateElement\b/);
			expect(mainThread).not.toMatch(/\b__Create(?:Typed)?ElementTemplate\b/);
			expect(mainThread).toMatch(/getJSContext/);
			expect(mainThread).not.toMatch(/getCoreContext/);
			expect(background).toMatch(/getCoreContext/);
			expect(background).not.toMatch(/getJSContext/);
			expect(mainThread).toContain('milestone-five');
			expect(mainThread).toContain('Native bundle');
			expect(mainThread).toContain('Octane Lynx OL099');
			expect(mainThread).not.toContain(
				'first tree can only be captured from a stable accepted root.',
			);
			expect(mainThread).toContain('Octane Lynx OL174');
			expect(mainThread).not.toContain('must match the template shape length.');
			expect(mainThread).toContain('Octane Lynx OL100');
			expect(mainThread).not.toContain('dataset prop `data-` requires a non-empty key.');
			expect(mainThread).toContain('Octane Lynx OL273');
			expect(mainThread).not.toContain('main-thread worklet implementation');
			expect(mainThread).toContain('octane-m7-main-thread-worklet');
			expect(mainThread).not.toContain('octane-m7-background-function');
			expect(mainThread).not.toContain(BACKGROUND_ONLY_MARKER);
			expect(background).toContain('milestone-five');
			expect(background).not.toContain('octane-m7-main-thread-worklet');
			expect(background).toContain('octane-m7-background-function');
			expect(background).toContain(BACKGROUND_ONLY_MARKER);
			expect(background).toContain('Octane Lynx OL174');
			expect(background).not.toContain('must match the template shape length.');
			expect(background).toContain('Octane Lynx OL100');
			expect(background).not.toContain('dataset prop `data-` requires a non-empty key.');
			expect(background).toContain('Octane Lynx OL273');
			expect(background).not.toContain('main-thread worklet implementation');
			expect(mainThread).not.toContain('Secondary bundle');
			expect(background).not.toContain('Secondary bundle');
			expect(secondaryMainThread).toContain('Secondary bundle');
			expect(secondaryMainThread).not.toContain('Native bundle');
			expect(secondaryBackground).toContain('Secondary bundle');
			expect(secondaryBackground).not.toContain('Native bundle');
			expect(completeBundleText).not.toMatch(
				/@lynx-js[\\/]react|ReactLynx|\b(?:react-dom|preact)\b/i,
			);
			expect(withoutKnownDiagnosticText(completeBundleText)).not.toMatch(
				/\b(?:document|window|HTMLElement|MutationObserver)\b/,
			);

			const canonicalModules = new Set(
				moduleIdentifiers.map((identifier) => identifier.split(/[?!]/, 1)[0].replaceAll('\\', '/')),
			);
			for (const suffix of [
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/background.ts',
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/App.tsrx',
				'/packages/lynx/src/root.ts',
				'/packages/lynx/src/main-thread-application.ts',
				'/packages/lynx/src/main-thread-implementation.ts',
				'/packages/lynx/src/main-worklets.ts',
				'/packages/lynx/src/core/worklets.ts',
			]) {
				expect(
					[...canonicalModules].some((identifier) => identifier.endsWith(suffix)),
					`expected native application graph to contain ${suffix}`,
				).toBe(true);
			}
			expect([...canonicalModules].some((identifier) => FORBIDDEN_MODULE.test(identifier))).toBe(
				false,
			);
			expect(observed).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						transformKind: 'compile',
						universalRuntime: { runtime: 'lynx', thread: 'background' },
					}),
					expect.objectContaining({
						transformKind: 'compile',
						universalRuntime: { runtime: 'lynx', thread: 'main-thread' },
					}),
				]),
			);
			const modulesForLayer = (layer: string) =>
				new Set(
					layeredModules
						.filter((module) => module.layer === layer)
						.map((module) =>
							module.identifier
								.slice(module.identifier.lastIndexOf('!') + 1)
								.replace(/\|octane:(?:background|main-thread)$/, '')
								.split('?', 1)[0]
								.replaceAll('\\', '/'),
						),
				);
			const hasSuffix = (modules: Set<string>, suffix: string) =>
				[...modules].some((identifier) => identifier.endsWith(suffix));
			const backgroundModules = modulesForLayer('octane:background');
			const mainModules = modulesForLayer('octane:main-thread');
			for (const suffix of [
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/background.ts',
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/App.tsrx',
				'/packages/lynx/src/root.ts',
			]) {
				expect(hasSuffix(backgroundModules, suffix), `missing ${suffix} from background`).toBe(
					true,
				);
			}
			for (const suffix of [
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/background.ts',
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/App.tsrx',
				'/packages/rspeedy-plugin-octane/src/main-thread-entry.production.js',
				'/packages/rspeedy-plugin-octane/src/main-thread-ready.js',
				'/packages/lynx/src/first-screen.ts',
				'/packages/lynx/src/main-renderer.ts',
				'/packages/lynx/src/main-thread-application.ts',
				'/packages/lynx/src/main-thread-implementation.ts',
				'/packages/lynx/src/main-worklets.ts',
				'/packages/lynx/src/core/worklets.ts',
			]) {
				expect(hasSuffix(mainModules, suffix), `missing ${suffix} from main thread`).toBe(true);
			}
			for (const suffix of [
				'/packages/rspeedy-plugin-octane/src/main-thread-entry.production.js',
				'/packages/rspeedy-plugin-octane/src/main-thread-ready.js',
				'/packages/lynx/src/first-screen.ts',
				'/packages/lynx/src/main-renderer.ts',
				'/packages/lynx/src/main-thread-application.ts',
				'/packages/lynx/src/main-thread-implementation.ts',
			]) {
				expect(hasSuffix(backgroundModules, suffix), `unexpected ${suffix} in background`).toBe(
					false,
				);
			}
			for (const suffix of [
				'/packages/lynx/src/main-thread.ts',
				'/packages/lynx/src/root.ts',
				'/packages/lynx/src/core/client-driver.ts',
				'/packages/octane/src/universal-core.ts',
			]) {
				expect(hasSuffix(mainModules, suffix), `unexpected ${suffix} in main thread`).toBe(false);
			}

			const extractedCSS = styleSheets.join('\n');
			expect(extractedCSS).toContain('#123456');
			expect(extractedCSS).toContain('7px');
			expect(extractedCSS).toContain('.application-shell');
			expect(extractedCSS).toContain('17px');
			const moduleClass = [...extractedCSS.matchAll(/\.([_a-zA-Z][\w-]*)\s*\{/g)]
				.map((match) => match[1])
				.find((className) => className !== 'application-shell');
			expect(moduleClass).toBeDefined();
			expect(moduleClass).not.toBe('card');
			expect(background).toContain(moduleClass!);
			expect(mainThread).toContain(moduleClass!);
			expect(bundle.includes(Buffer.from('#123456'))).toBe(true);
			expect(bundle.includes(Buffer.from('application-shell'))).toBe(true);

			const emittedAsset = outputFiles(outputRoot).find((filename) => filename.endsWith('.svg'));
			expect(emittedAsset).toBeDefined();
			expect(readFileSync(emittedAsset!, 'utf8')).toContain('data-octane-asset="milestone-five"');
			expect(bundle.includes(Buffer.from(emittedAsset!.split(/[\\/]/).at(-1)!))).toBe(true);
			expect(mainThread).toContain(emittedAsset!.split(/[\\/]/).at(-1)!);

			const metadataRecords = debugMetadata.map((value) => JSON.parse(value));
			const metadata = metadataRecords.find((value) =>
				value.buildInfo?.rspeedy?.entryFiles?.some((filename: string) =>
					filename.endsWith('/src/background.ts'),
				),
			);
			const secondaryMetadata = metadataRecords.find((value) =>
				value.buildInfo?.rspeedy?.entryFiles?.some((filename: string) =>
					filename.endsWith('/src/secondary.ts'),
				),
			);
			expect(metadata).toBeDefined();
			expect(secondaryMetadata).toBeDefined();
			expect(metadata.buildInfo.rspeedy.entryFiles).toEqual(
				expect.arrayContaining([
					expect.stringMatching(
						/packages\/rspeedy-plugin-octane\/tests\/_fixtures\/application\/src\/background\.ts$/,
					),
				]),
			);
			expect(metadata.artifacts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ kind: 'main-thread' }),
					expect.objectContaining({
						kind: 'background',
						path: expect.stringMatching(/^\.rspeedy\/main\/background\.[A-Fa-f0-9]{6}\.js$/),
					}),
					expect.objectContaining({ kind: 'css' }),
				]),
			);
			const sourceMaps = metadata.artifacts.flatMap((artifact: any) =>
				artifact.debugSources
					.filter((source: any) => source.kind === 'source-map')
					.map((source: any) => source.map),
			);
			expect(sourceMaps).not.toHaveLength(0);
			expect(JSON.stringify(sourceMaps)).toMatch(/App\.tsrx|background\.ts/);
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it('emits a production lazy bundle specialized for both native threads', async () => {
		vi.stubEnv('BUILD_VERSION', 'octane-rspeedy-build-test');
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-lazy-'));
		const outputRoot = join(temporaryRoot, 'dist');
		const moduleIdentifiers: string[] = [];
		const layeredModules: { identifier: string; layer?: string | null }[] = [];
		const debugMetadata: string[] = [];
		const reports: unknown[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['lynx'],
			rspeedyConfig: {
				mode: 'production',
				environments: { lynx: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					distPath: { root: outputRoot },
					filenameHash: true,
					sourceMap: { css: false, js: 'source-map' },
				},
				source: { entry: { main: './src/lazy.ts' } },
				splitChunks: false,
				plugins: [
					pluginOctane({ hmr: false, dev: false }),
					programCoverageProbe(reports),
					metadataProbe([], moduleIdentifiers, layeredModules),
					nativeArtifactProbe([], debugMetadata),
				],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			const decoded = await decodeNativeBundle(readFileSync(join(outputRoot, 'main.lynx.bundle')));
			const mainThread = nativeScriptText(decoded['main-thread-script']);
			const background = nativeScriptText(decoded['background-thread-script']);
			expect(mainThread).toContain('octane-m8-lazy-pending');
			expect(background).toContain('octane-m8-lazy-pending');
			expect(background).not.toContain('Octane Lynx OL013');
			expect(reports).toHaveLength(1);
			expect((reports[0] as { core: unknown }).core).toEqual({
				version: 1,
				mode: 'automatic',
				selected: 'universal',
				eligible: false,
				reasons: [{ code: 'entry-ineligible', entry: 'main__octane_main_thread' }],
			});

			const lazyBundlePath = outputFiles(outputRoot).find((filename) =>
				/[\\/]lazy-bundle[\\/]src_LazyCard\.tsrx\.[A-Fa-f0-9]+\.bundle$/.test(filename),
			);
			expect(lazyBundlePath).toBeDefined();
			const lazyBundle = readFileSync(lazyBundlePath!);
			expect(containsEncodedText(lazyBundle, 'octane-m8-lazy-chunk')).toBe(true);
			expect(lazyBundlePath).not.toBe(join(outputRoot, 'main.lynx.bundle'));

			const canonicalLayeredModules = layeredModules.map((module) => ({
				identifier: module.identifier
					.slice(module.identifier.lastIndexOf('!') + 1)
					.replace(/\|octane:(?:background|main-thread)$/, '')
					.split('?', 1)[0]
					.replaceAll('\\', '/'),
				layer: module.layer,
			}));
			const lazyModuleSuffix =
				'/packages/rspeedy-plugin-octane/tests/_fixtures/application/src/LazyCard.tsrx';
			for (const layer of ['octane:background', 'octane:main-thread']) {
				expect(
					canonicalLayeredModules.some(
						(module) => module.layer === layer && module.identifier.endsWith(lazyModuleSuffix),
					),
					`expected the lazy module in ${layer}`,
				).toBe(true);
			}
			const canonicalModules = moduleIdentifiers.map((identifier) =>
				identifier.split(/[?!]/, 1)[0].replaceAll('\\', '/'),
			);
			expect(canonicalModules.some((identifier) => identifier.endsWith(lazyModuleSuffix))).toBe(
				true,
			);
			expect(canonicalModules.some((identifier) => FORBIDDEN_MODULE.test(identifier))).toBe(false);

			const metadataRecords = debugMetadata.map((value) => JSON.parse(value));
			const lazyMetadata = metadataRecords.find((value) =>
				value.buildInfo?.rspeedy?.entryFiles?.some((filename: string) =>
					filename.endsWith('/src/LazyCard.tsrx'),
				),
			);
			expect(lazyMetadata?.artifacts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						kind: 'background',
						path: expect.stringMatching(
							/^\.rspeedy\/lazy-bundle\/src_LazyCard\.tsrx\/background\.js$/,
						),
					}),
					expect.objectContaining({
						kind: 'main-thread',
						path: expect.stringMatching(
							/^\.rspeedy\/lazy-bundle\/src_LazyCard\.tsrx\/main-thread\.js$/,
						),
					}),
				]),
			);
			expect(JSON.stringify(lazyMetadata)).toContain('LazyCard.tsrx');
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it('emits a build-only Web bundle from the same application graphs', async () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-web-'));
		const outputRoot = join(temporaryRoot, 'dist');
		const moduleIdentifiers: string[] = [];
		const rspeedy = await createRspeedy({
			cwd: APPLICATION_FIXTURE,
			loadEnv: false,
			environment: ['web'],
			rspeedyConfig: {
				mode: 'production',
				environments: { web: {} },
				dev: { hmr: false, liveReload: false },
				output: {
					cleanDistPath: true,
					distPath: { root: outputRoot },
					filenameHash: false,
					sourceMap: false,
				},
				source: { entry: { main: './src/background.ts' } },
				splitChunks: false,
				plugins: [pluginOctane({ hmr: false, dev: false }), metadataProbe([], moduleIdentifiers)],
			},
		});
		let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
		try {
			result = await rspeedy.build();
			const output = readFileSync(join(outputRoot, 'main.web.bundle'));
			expect(containsEncodedText(output, 'milestone-five')).toBe(true);
			expect(containsEncodedText(output, 'getJSContext')).toBe(true);
			expect(containsEncodedText(output, 'getCoreContext')).toBe(true);
			const canonicalModules = moduleIdentifiers.map((identifier) =>
				identifier.split(/[?!]/, 1)[0].replaceAll('\\', '/'),
			);
			for (const suffix of [
				'/packages/lynx/src/root.ts',
				'/packages/lynx/src/main-thread-application.ts',
				'/packages/lynx/src/main-thread-implementation.ts',
			]) {
				expect(canonicalModules.some((identifier) => identifier.endsWith(suffix))).toBe(true);
			}
			expect(canonicalModules.some((identifier) => FORBIDDEN_MODULE.test(identifier))).toBe(false);
		} finally {
			await result?.close();
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}, 60_000);
});
