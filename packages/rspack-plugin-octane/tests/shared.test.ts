import { describe, expect, it } from 'vitest';
import {
	getOctaneRspackBuildInfo,
	inferRspackEnvironment,
	setOctaneRspackModuleCompilerOptions,
} from '../src/index.js';
import { getOctaneRspackModuleCompilerOptions } from '../src/compiler-specialization.js';
import { normalizeLoaderOptions, normalizePluginOptions } from '../src/shared.js';

describe('inferRspackEnvironment', () => {
	it.each([
		['web', 'client'],
		['webworker', 'client'],
		['electron-renderer', 'client'],
		['node', 'server'],
		['node22', 'server'],
		['async-node', 'server'],
		['electron-main', 'server'],
		[['es2022', 'node'], 'server'],
		[undefined, 'client'],
	] as const)('maps %j to %s', (target, expected) => {
		expect(inferRspackEnvironment(target)).toBe(expected);
	});
});

describe('declarative options', () => {
	it('copies and freezes loader option arrays', () => {
		const exclude = ['generated'];
		const options = normalizeLoaderOptions({ environment: 'client', exclude });
		exclude.push('later');
		expect(options).toEqual({ environment: 'client', exclude: ['generated'] });
		expect(Object.isFrozen(options)).toBe(true);
		expect(Object.isFrozen(options.exclude)).toBe(true);
	});

	it('normalizes and deeply freezes declarative renderer options', () => {
		const renderers = {
			registry: { object: '/src/object-renderer.js' },
			boundaries: {
				'/src/object-boundaries.js': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'object',
						prop: 'children',
					},
				},
			},
			rules: [{ include: ['src/**/*.object.tsrx'], renderer: 'object' }],
		};
		const options = normalizePluginOptions({ renderers });
		renderers.registry.object = '/src/later.js';
		renderers.boundaries['/src/object-boundaries.js'].Canvas.prop = 'content';
		renderers.rules[0].include.push('src/**/*.later.tsrx');
		const normalized = options.renderers!;

		expect(normalized).toMatchObject({
			registry: { object: { module: '/src/object-renderer.js', target: 'universal' } },
			boundaries: {
				'/src/object-boundaries.js': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'object',
						prop: 'children',
					},
				},
			},
			rules: [{ include: ['src/**/*.object.tsrx'], renderer: 'object' }],
		});
		expect(Object.isFrozen(normalized)).toBe(true);
		expect(Object.isFrozen(normalized.registry)).toBe(true);
		expect(Object.isFrozen(normalized.registry.object)).toBe(true);
		expect(Object.isFrozen(normalized.boundaries)).toBe(true);
		expect(Object.isFrozen(normalized.boundaries['/src/object-boundaries.js'])).toBe(true);
		expect(Object.isFrozen(normalized.boundaries['/src/object-boundaries.js'].Canvas)).toBe(true);
		expect(Object.isFrozen(normalized.rules)).toBe(true);
		expect(Object.isFrozen(normalized.rules[0].include)).toBe(true);
	});

	it('accepts the plugin-only transpile switch', () => {
		expect(normalizePluginOptions({ transpile: false })).toEqual({ transpile: false });
		expect(() => normalizeLoaderOptions({ transpile: false })).toThrow(
			/unknown option `transpile`/,
		);
	});

	it('keeps CSS-module proof providers on the class-plugin API', () => {
		const provider = () => ({ named: { root: 'mapped_root' } });
		expect(normalizePluginOptions({ cssModuleConstants: true })).toEqual({
			cssModuleConstants: true,
		});
		expect(normalizePluginOptions({ cssModuleConstants: false })).toEqual({
			cssModuleConstants: false,
		});
		expect(normalizePluginOptions({ cssModuleConstants: provider }).cssModuleConstants).toBe(
			provider,
		);
		expect(() => normalizeLoaderOptions({ cssModuleConstants: provider })).toThrow(
			/unknown option `cssModuleConstants`/,
		);
		for (const value of [null, 'yes', {}, []]) {
			expect(() => normalizePluginOptions({ cssModuleConstants: value })).toThrow(
				/cssModuleConstants.*boolean or a provider function/,
			);
		}
	});

	it('copies and freezes plugin-only parallel compilation settings', () => {
		const parallel = { maxWorkers: 2 };
		const options = normalizePluginOptions({ parallel });
		parallel.maxWorkers = 8;

		expect(options.parallel).toEqual({ maxWorkers: 2 });
		expect(Object.isFrozen(options.parallel)).toBe(true);
		expect(normalizePluginOptions({ parallel: false })).toEqual({ parallel: false });
		expect(() => normalizeLoaderOptions({ parallel: true })).toThrow(/unknown option `parallel`/);
	});

	it('accepts plugin-only file routes as a boolean or { dir, out }', () => {
		expect(normalizePluginOptions({ routes: true })).toEqual({ routes: true });
		expect(normalizePluginOptions({ routes: { dir: 'app/routes' } })).toEqual({
			routes: { dir: 'app/routes' },
		});
		expect(() => normalizePluginOptions({ routes: 'src/routes' })).toThrow(
			'`routes` must be a boolean or { dir?, out? }',
		);
		expect(() => normalizeLoaderOptions({ routes: true })).toThrow(/unknown option `routes`/);
	});

	it('preserves explicit Strong-mode choices for the plugin and standalone loader', () => {
		expect(normalizePluginOptions({ strong: true })).toEqual({ strong: true });
		expect(normalizeLoaderOptions({ strong: false })).toEqual({ strong: false });
	});

	it('accepts the shared IR hook and the legacy derivation hook for live backends', () => {
		const emitLynxMainThreadProgram = () => ({ source: '', valueCount: 0, eventCount: 0 });
		const shared = {
			signature: 'renderer-program/8',
			deriveLynxProgramIR: () => null,
			emitLynxMainThreadProgram,
		};
		const legacy = {
			signature: 'renderer-program/7',
			deriveLynxMainThreadProgram: () => null,
			emitLynxMainThreadProgram,
		};

		expect(normalizePluginOptions({ mainThreadProgramBackend: shared })).toEqual({
			mainThreadProgramBackend: shared,
		});
		expect(normalizePluginOptions({ mainThreadProgramBackend: legacy })).toEqual({
			mainThreadProgramBackend: legacy,
		});
	});

	it('copies and freezes serializable main-thread backend references', () => {
		const reference = { request: '@renderer/compiler', signature: 'renderer-program/7' };
		const options = normalizePluginOptions({ mainThreadProgramBackend: reference });
		reference.request = '@renderer/later';

		expect(options.mainThreadProgramBackend).toEqual({
			request: '@renderer/compiler',
			signature: 'renderer-program/7',
		});
		expect(Object.isFrozen(options.mainThreadProgramBackend)).toBe(true);
	});

	it('normalizes compile-runtime metadata and a plugin-only runtime request', () => {
		const universalRuntime = { runtime: 'lynx', thread: 'background' as const };
		const options = normalizePluginOptions({
			runtime: '@octanejs/lynx/renderer',
			universalRuntime,
		});
		universalRuntime.runtime = 'later';

		expect(options).toEqual({
			runtime: '@octanejs/lynx/renderer',
			universalRuntime: { runtime: 'lynx', thread: 'background' },
		});
		expect(Object.isFrozen(options.universalRuntime)).toBe(true);
		expect(() => normalizeLoaderOptions({ runtime: 'other' })).toThrow(/unknown option `runtime`/);
	});

	it('copies, orders, and deeply freezes layer compiler specializations', () => {
		const layerSpecializations = {
			'worker:main': {
				runtime: '@fixture/main-runtime',
				renderers: {
					registry: { native: '/src/main-renderer.js' },
					default: 'native',
				},
				universalRuntime: { runtime: 'native', thread: 'main-thread' as const },
			},
			'worker:background': {
				universalRuntime: { runtime: 'native', thread: 'background' as const },
			},
		};
		const options = normalizePluginOptions({ layerSpecializations });

		layerSpecializations['worker:main'].runtime = '@fixture/later-runtime';
		layerSpecializations['worker:main'].renderers.registry.native = '/src/later-renderer.js';
		(layerSpecializations['worker:main'].universalRuntime as { thread: string }).thread =
			'background';

		expect(Object.keys(options.layerSpecializations!)).toEqual([
			'worker:background',
			'worker:main',
		]);
		expect(options.layerSpecializations!['worker:main']).toMatchObject({
			runtime: '@fixture/main-runtime',
			renderers: {
				registry: {
					native: { module: '/src/main-renderer.js', target: 'universal' },
				},
				default: 'native',
			},
			universalRuntime: { runtime: 'native', thread: 'main-thread' },
		});
		expect(Object.isFrozen(options.layerSpecializations)).toBe(true);
		expect(Object.isFrozen(options.layerSpecializations!['worker:main'])).toBe(true);
		expect(Object.isFrozen(options.layerSpecializations!['worker:main'].renderers)).toBe(true);
		expect(Object.isFrozen(options.layerSpecializations!['worker:main'].universalRuntime)).toBe(
			true,
		);
		expect(normalizeLoaderOptions({ layerSpecializations })).toHaveProperty(
			'layerSpecializations.worker:main',
		);
	});

	it.each([
		[{ environment: 'worker' }, /environment/],
		[{ hmr: 'webpack' }, /hmr/],
		[{ strong: 'yes' }, /`strong` must be a boolean/],
		[{ exclude: 'vendor' }, /exclude/],
		[{ renderers: { default: 'missing' } }, /default references unknown renderer/],
		[{ universalRuntime: { runtime: 'lynx', thread: 'worker' } }, /thread/],
		[{ universalRuntime: { runtime: 'Lynx', thread: 'background' } }, /runtime/],
		[{ layerSpecializations: [] }, /layerSpecializations/],
		[{ layerSpecializations: { '': {} } }, /layer names/],
		[{ layerSpecializations: { main: null } }, /layerSpecializations\.main/],
		[{ layerSpecializations: { main: { environment: 'client' } } }, /unknown/],
		[{ layerSpecializations: { main: { runtime: ' later ' } } }, /runtime/],
		[
			{ layerSpecializations: { main: { universalRuntime: { runtime: 'native', thread: 'ui' } } } },
			/thread/,
		],
		[{ runtime: '' }, /runtime/],
		[{ mainThreadProgramBackend: 'octane/compiler' }, /backend module or module reference/],
		[{ mainThreadProgramBackend: { request: '', signature: 'x' } }, /request/],
		[
			{ mainThreadProgramBackend: { request: '@renderer/compiler', signature: 'x', extra: true } },
			/unknown.*extra/,
		],
		[{ mainThreadProgramBackend: { signature: 'x' } }, /deriveLynxProgramIR/],
		[
			{
				mainThreadProgramBackend: {
					signature: 'x',
					deriveLynxProgramIR: true,
					deriveLynxMainThreadProgram: () => null,
					emitLynxMainThreadProgram: () => ({}),
				},
			},
			/deriveLynxProgramIR.*function/,
		],
		[
			{
				mainThreadProgramBackend: {
					signature: ' spaced ',
					deriveLynxMainThreadProgram: () => null,
					emitLynxMainThreadProgram: () => ({}),
				},
			},
			/signature/,
		],
		[
			{
				layerSpecializations: {
					main: { mainThreadProgramBackend: { deriveLynxMainThreadProgram: () => null } },
				},
			},
			/layerSpecializations\.main\.mainThreadProgramBackend\.emitLynxMainThreadProgram/,
		],
		[{ textTypes: true }, /textTypes/],
		[{ textTypes: { tsconfig: '' } }, /textTypes/],
		[{ textTypes: { tsconfig: 'tsconfig.json', unknown: true } }, /textTypes/],
		[{ transform: () => {} }, /unknown option/],
	] as const)('rejects invalid options %#', (value, message) => {
		expect(() => normalizePluginOptions(value)).toThrow(message);
	});
});

describe('module compiler specialization', () => {
	it('normalizes a renderer override onto exactly one module', () => {
		const selected = {};
		const untouched = {};
		const renderers = {
			registry: {
				lynx: {
					module: '@octanejs/lynx/renderer',
					target: 'universal',
					capabilities: ['compiler-program-ir'],
				},
			},
			default: 'lynx',
		};

		setOctaneRspackModuleCompilerOptions(selected, { renderers });
		const options = getOctaneRspackModuleCompilerOptions(selected);
		expect(options?.renderers.registry.lynx.capabilities).toContain('compiler-program-ir');
		expect(options?.renderers.signature).toEqual(expect.any(String));
		expect(Object.isFrozen(options)).toBe(true);
		expect(getOctaneRspackModuleCompilerOptions(untouched)).toBeUndefined();
	});

	it('normalizes a main-thread backend override onto exactly one module', () => {
		const selected = {};
		const backend = { request: '/renderer/compiler.js', signature: 'renderer-program/2' };

		setOctaneRspackModuleCompilerOptions(selected, { mainThreadProgramBackend: backend });

		expect(getOctaneRspackModuleCompilerOptions(selected)).toEqual({
			mainThreadProgramBackend: backend,
		});
		expect(Object.isFrozen(getOctaneRspackModuleCompilerOptions(selected))).toBe(true);
	});

	it.each([
		[null, { renderers: {} }, /requires a module/],
		[{}, null, /must be an object/],
		[{}, {}, /require `renderers` or `mainThreadProgramBackend`/],
		[
			{},
			{ mainThreadProgramBackend: { request: '', signature: 'backend/1' } },
			/mainThreadProgramBackend\.request/,
		],
		[{}, { renderers: {}, runtime: 'other' }, /unknown module compiler option/],
	] as const)('rejects an invalid specialization %#', (module, options, message) => {
		expect(() =>
			setOctaneRspackModuleCompilerOptions(
				module as object,
				options as Parameters<typeof setOctaneRspackModuleCompilerOptions>[1],
			),
		).toThrow(message);
	});
});

describe('getOctaneRspackBuildInfo', () => {
	it('returns only a complete serializable record', () => {
		const value = {
			canonicalId: '/src/App.tsrx',
			transformKind: 'compile' as const,
			serverRpc: true,
		};
		expect(getOctaneRspackBuildInfo({ buildInfo: { octane: value } })).toBe(value);
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						universalRuntime: { runtime: 'lynx', thread: 'background' },
					},
				},
			}),
		).toEqual({
			...value,
			universalRuntime: { runtime: 'lynx', thread: 'background' },
		});
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						universalRuntime: { runtime: 'lynx', thread: 'background' },
						mainThreadProgramCoverage: { total: 3, addressed: 2 },
						lynxBlockSemanticRequirements: {
							version: 1,
							runtimeUses: [{ name: 'useState', line: 2, column: 3 }],
							runtimeExports: [],
							opaqueRuntimeAccesses: [],
							components: [
								{
									name: 'App',
									exportKind: 'named',
									line: 1,
									column: 7,
									hooks: [{ name: 'useState', line: 2, column: 3 }],
								},
							],
						},
						lynxBlockFeatureRequirements: {
							version: 2,
							threadFunctions: [
								{
									kind: 'main-thread',
									id: 'thread_0',
									line: 4,
									column: 5,
									captures: ['count'],
								},
							],
							mainThreadProps: [{ name: 'main-thread:ref', line: 7, column: 8 }],
							templateFeatures: [
								{ kind: 'component', name: 'Panel', line: 8, column: 2 },
								{ kind: 'component-hole', name: null, line: 8, column: 9 },
								{ kind: 'local-component', name: 'Frame', line: 9, column: 2 },
								{ kind: 'inline-render-prop', name: 'render', line: 9, column: 8 },
							],
							keyedRanges: [
								{
									line: 10,
									column: 3,
									empty: true,
									nested: false,
									lastChild: true,
									row: {
										kind: 'local-component',
										name: 'Row',
										hooks: [{ name: 'useState', line: 2, column: 3 }],
									},
								},
							],
						},
					},
				},
			}),
		).toEqual({
			...value,
			universalRuntime: { runtime: 'lynx', thread: 'background' },
			mainThreadProgramCoverage: { total: 3, addressed: 2 },
			lynxBlockSemanticRequirements: {
				version: 1,
				runtimeUses: [{ name: 'useState', line: 2, column: 3 }],
				runtimeExports: [],
				opaqueRuntimeAccesses: [],
				components: [
					{
						name: 'App',
						exportKind: 'named',
						line: 1,
						column: 7,
						hooks: [{ name: 'useState', line: 2, column: 3 }],
					},
				],
			},
			lynxBlockFeatureRequirements: {
				version: 2,
				threadFunctions: [
					{
						kind: 'main-thread',
						id: 'thread_0',
						line: 4,
						column: 5,
						captures: ['count'],
					},
				],
				mainThreadProps: [{ name: 'main-thread:ref', line: 7, column: 8 }],
				templateFeatures: [
					{ kind: 'component', name: 'Panel', line: 8, column: 2 },
					{ kind: 'component-hole', name: null, line: 8, column: 9 },
					{ kind: 'local-component', name: 'Frame', line: 9, column: 2 },
					{ kind: 'inline-render-prop', name: 'render', line: 9, column: 8 },
				],
				keyedRanges: [
					{
						line: 10,
						column: 3,
						empty: true,
						nested: false,
						lastChild: true,
						row: {
							kind: 'local-component',
							name: 'Row',
							hooks: [{ name: 'useState', line: 2, column: 3 }],
						},
					},
				],
			},
		});
		for (const lynxBlockSemanticRequirements of [
			{ version: 2, runtimeUses: [], components: [] },
			{
				version: 1,
				runtimeUses: [{ name: 'useState', line: -1, column: 0 }],
				runtimeExports: [],
				opaqueRuntimeAccesses: [],
				components: [],
			},
			{
				version: 1,
				runtimeUses: [],
				runtimeExports: [{ name: 'useState', line: 1.5, column: 0 }],
				opaqueRuntimeAccesses: [],
				components: [],
			},
			{
				version: 1,
				runtimeUses: [],
				runtimeExports: [],
				opaqueRuntimeAccesses: [{ name: 'dynamic-import', line: 1, column: -1 }],
				components: [],
			},
			{
				version: 1,
				runtimeUses: [],
				runtimeExports: [],
				opaqueRuntimeAccesses: [{ name: 'eval', line: 1, column: 0 }],
				components: [],
			},
			{
				version: 1,
				runtimeUses: [],
				runtimeExports: [],
				opaqueRuntimeAccesses: [],
				components: [{ name: 'App', exportKind: 'private', line: 1, column: 0, hooks: [] }],
			},
		] as const) {
			expect(
				getOctaneRspackBuildInfo({
					buildInfo: {
						octane: {
							...value,
							universalRuntime: { runtime: 'lynx', thread: 'background' },
							lynxBlockSemanticRequirements,
						},
					},
				}),
			).toBeNull();
		}
		for (const mainThreadProgramCoverage of [
			{ total: 1, addressed: 2 },
			{ total: -1, addressed: 0 },
			{ total: 1.5, addressed: 1 },
			{ total: 1, addressed: -1 },
		]) {
			expect(
				getOctaneRspackBuildInfo({
					buildInfo: {
						octane: {
							...value,
							universalRuntime: { runtime: 'lynx', thread: 'background' },
							mainThreadProgramCoverage,
						},
					},
				}),
			).toBeNull();
		}
		for (const lynxBlockFeatureRequirements of [
			{
				version: 1,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [{ kind: 'worker', id: 'thread_0', line: 1, column: 0, captures: [] }],
				mainThreadProps: [],
				templateFeatures: [],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [{ kind: 'background', id: '', line: 1, column: 0, captures: [] }],
				mainThreadProps: [],
				templateFeatures: [],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [
					{ kind: 'background', id: 'thread_0', line: 1, column: 0, captures: [''] },
				],
				mainThreadProps: [],
				templateFeatures: [],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [{ name: 'bindtap', line: 1, column: 0 }],
				templateFeatures: [],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [{ name: 'main-thread:ref', line: -1, column: 0 }],
				templateFeatures: [],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [{ kind: 'unknown-feature', name: null, line: 1, column: 0 }],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [{ kind: 'local-component', name: null, line: 1, column: 0 }],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [{ kind: 'if', name: 'condition', line: 1, column: 0 }],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [{ kind: 'native-list', name: 'view', line: 1, column: 0 }],
				keyedRanges: [],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [],
				keyedRanges: [
					{
						line: 1,
						column: 0,
						empty: 'yes',
						nested: false,
						lastChild: true,
						row: { kind: 'inline-host', name: 'view' },
					},
				],
			},
			{
				version: 2,
				threadFunctions: [],
				mainThreadProps: [],
				templateFeatures: [],
				keyedRanges: [
					{
						line: 1,
						column: 0,
						empty: false,
						nested: false,
						lastChild: true,
						row: { kind: 'local-component', name: 'Row', hooks: 'useState' },
					},
				],
			},
		] as const) {
			expect(
				getOctaneRspackBuildInfo({
					buildInfo: {
						octane: {
							...value,
							universalRuntime: { runtime: 'lynx', thread: 'background' },
							lynxBlockFeatureRequirements,
						},
					},
				}),
			).toBeNull();
		}
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						mainThreadProgramCoverage: { total: 1, addressed: 1 },
					},
				},
			}),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						lynxBlockFeatureRequirements: {
							version: 2,
							threadFunctions: [],
							mainThreadProps: [],
							templateFeatures: [],
							keyedRanges: [],
						},
					},
				},
			}),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						lynxBlockSemanticRequirements: {
							version: 1,
							runtimeUses: [],
							runtimeExports: [],
							opaqueRuntimeAccesses: [],
							components: [],
						},
					},
				},
			}),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						clientReference: {
							id: 'octane-client-reference-v1:object:/src/App.tsrx',
							moduleId: '/src/App.tsrx',
							renderer: 'object',
						},
					},
				},
			}),
		).toEqual({
			...value,
			clientReference: {
				id: 'octane-client-reference-v1:object:/src/App.tsrx',
				moduleId: '/src/App.tsrx',
				renderer: 'object',
			},
		});
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						clientReference: { id: 'partial' },
					},
				},
			}),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({ buildInfo: { octane: { ...value, serverRpc: 'yes' } } }),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						universalRuntime: { runtime: 'lynx', thread: 'worker' },
					},
				},
			}),
		).toBeNull();
		expect(getOctaneRspackBuildInfo(null)).toBeNull();
	});

	it('validates Element Template visibility coverage as paired main-thread metadata', () => {
		const template = {
			templateId: '_et_0123456789ab',
			compiledTemplate: { kind: 'element', type: 'view' },
			sourceFile: '/src/App.tsrx',
		};
		const value = {
			canonicalId: '/src/App.tsrx',
			transformKind: 'compile' as const,
			serverRpc: false,
			universalRuntime: { runtime: 'lynx', thread: 'main-thread' as const },
			lynxElementTemplateCoverage: { total: 2, lowered: 2, visibilitySlots: 0 },
			lynxElementTemplates: [template],
		};

		expect(getOctaneRspackBuildInfo({ buildInfo: { octane: value } })).toBe(value);
		for (const coverage of [
			{ total: 2, lowered: 2 },
			{ total: 2, lowered: 2, visibilitySlots: 3 },
			{ total: 2, lowered: 1, visibilitySlots: 2 },
			{ total: 2, lowered: 2, visibilitySlots: -1 },
		]) {
			expect(
				getOctaneRspackBuildInfo({
					buildInfo: {
						octane: { ...value, lynxElementTemplateCoverage: coverage },
					},
				}),
			).toBeNull();
		}
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: { octane: { ...value, lynxElementTemplates: undefined } },
			}),
		).toBeNull();
	});
});
