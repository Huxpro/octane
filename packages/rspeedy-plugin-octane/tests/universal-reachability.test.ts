// The Lynx path is meant to stop depending on the Universal renderer: no
// `universal-core` and no General transport in a production Block bundle. This
// suite is the ratchet for that goal. It builds real production applications
// through Rspeedy and this plugin, collects the modules each thread's chunk
// actually carries, and compares the Universal ones against a committed list of
// known violations. A Universal module that is not on the list fails the build
// of this test; a listed module that no longer ships fails too, so removing a
// dependency also removes its entry and the list can only shrink.
//
// Module membership is the claim. When `OCTANE_LYNX_REACHABILITY_REPORT` names
// a file, the suite also writes how many bytes of the minified thread program
// each module still contributes, attributed through the source map. Bytes are
// recorded, never asserted: they belong to the bundle-size benchmarks.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createRspeedy } from '@lynx-js/rspeedy';
import { afterAll, describe, expect, it } from 'vitest';

import { pluginOctane } from '../src/index.js';
import {
	LYNX_APPLICATION_SELECTION_ASSET_INFO,
	LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO,
	LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO,
} from '../src/program-coverage.js';

const APPLICATION_FIXTURE = resolve(import.meta.dirname, '_fixtures/application');
const KNOWN_VIOLATIONS_PATH = resolve(
	import.meta.dirname,
	'universal-reachability.known-violations.json',
);

const REPORT_PATH = process.env.OCTANE_LYNX_REACHABILITY_REPORT;

type Thread = 'background' | 'main-thread';
const THREADS: readonly Thread[] = ['background', 'main-thread'];

interface KnownViolations {
	readonly scenarios: Record<string, Record<Thread, readonly string[]>>;
}

/**
 * Modules of the `octane` package that are platform-neutral leaves. DOM shares
 * exactly these with Universal, and they carry no renderer semantics, so Lynx
 * may share them too. Everything else under `packages/octane/src` is the
 * Universal renderer (or one of its private helpers) as far as Lynx is
 * concerned. Growing this set is a design decision that belongs in review.
 */
const PLATFORM_NEUTRAL_OCTANE_MODULES = new Set([
	'packages/octane/src/has-own.ts',
	'packages/octane/src/profiling.ts',
	'packages/octane/src/renderer-bridge.ts',
	'packages/octane/src/shared-value-helpers.ts',
]);

/**
 * `@octanejs/lynx` modules that exist only for the General path: the Universal
 * root's client driver and host-command transport, its delta reconstruction,
 * the General first screen, the plan interpreter on the main thread, and the
 * shared command protocol. The target shape deletes every one of them.
 */
const GENERAL_PATH_LYNX_MODULES = new Set([
	'packages/lynx/src/core/client-driver.ts',
	'packages/lynx/src/core/delta-shadow.ts',
	'packages/lynx/src/core/first-screen.ts',
	'packages/lynx/src/core/host-driver.ts',
	'packages/lynx/src/core/protocol.ts',
	'packages/lynx/src/core/run-program.ts',
	'packages/lynx/src/core/transport.ts',
	'packages/lynx/src/main-renderer.ts',
	'packages/lynx/src/main-thread-implementation.ts',
]);

/**
 * Every other Lynx-side module a production bundle may carry: the Block core,
 * the compiled-program application, and their platform pieces. The two sets
 * together classify Lynx exhaustively, so a module in neither fails the suite.
 * That catches a new General-only file, and it stops a rename from passing
 * silently: moving Universal code into a new Lynx file makes that file show up
 * here as unclassified, and adding it is a visible review decision.
 *
 * `core/client-driver.compiled-program.ts` is classified as Lynx-owned. It is
 * the compiled-program replacement for the General `client-driver.ts`, and its
 * only link to the Universal renderer is the `UniversalHostDriver` type it
 * implements; replacing that vocabulary with Lynx types is K1 in the plan.
 */
const LYNX_OWNED_MODULES = new Set([
	'packages/lynx/src/compiled-program-application.ts',
	'packages/lynx/src/core/application-selection.compiled-program.ts',
	'packages/lynx/src/core/background-core-selection.block.ts',
	'packages/lynx/src/core/background-lifecycle.ts',
	'packages/lynx/src/core/background-thread-function-feature.no-thread-functions.ts',
	'packages/lynx/src/core/block-background.ts',
	'packages/lynx/src/core/block-component-features.structural.ts',
	'packages/lynx/src/core/block-component-features.ts',
	'packages/lynx/src/core/block-component.ts',
	'packages/lynx/src/core/block-core.ts',
	'packages/lynx/src/core/block-delta-producer.ts',
	// Block dynamic regions. Their only Universal imports are type-only.
	'packages/lynx/src/core/block-dynamic-region-kind.ts',
	'packages/lynx/src/core/block-dynamic-region.ts',
	'packages/lynx/src/core/block-dynamic-text-resident.ts',
	'packages/lynx/src/core/block-program.ts',
	'packages/lynx/src/core/block-root.ts',
	'packages/lynx/src/core/client-driver.compiled-program.ts',
	'packages/lynx/src/core/compact-host-ref-feature.ts',
	'packages/lynx/src/core/compact-host-refs.ts',
	'packages/lynx/src/core/compiled-program-application-lifecycle.ts',
	'packages/lynx/src/core/compiled-program-background-worklets.ts',
	'packages/lynx/src/core/compiled-program-block-transport.ts',
	'packages/lynx/src/core/compiled-program-features.no-thread-functions.ts',
	'packages/lynx/src/core/compiled-program-features.ts',
	'packages/lynx/src/core/compiled-program-first-screen.ts',
	'packages/lynx/src/core/compiled-program-frame.ts',
	'packages/lynx/src/core/compiled-program-host-ref-feature.no-host-refs.ts',
	'packages/lynx/src/core/compiled-program-host-ref-feature.ts',
	'packages/lynx/src/core/compiled-program-native-list-feature.no-native-list.ts',
	'packages/lynx/src/core/compiled-program-native-list-feature.ts',
	'packages/lynx/src/core/compiled-program-native-owner.ts',
	'packages/lynx/src/core/compiled-program-product-receiver.ts',
	'packages/lynx/src/core/compiled-program-store.ts',
	'packages/lynx/src/core/compiled-program-thread-functions-unavailable.ts',
	'packages/lynx/src/core/compiled-program-transport.ts',
	'packages/lynx/src/core/compiled-program-wire.ts',
	'packages/lynx/src/core/compiled-program-worklets.ts',
	'packages/lynx/src/core/compiler-program.ts',
	'packages/lynx/src/core/delta-protocol.ts',
	'packages/lynx/src/core/environment.ts',
	'packages/lynx/src/core/first-screen-host.ts',
	'packages/lynx/src/core/host-prop-error.ts',
	'packages/lynx/src/core/host-prop-value.ts',
	'packages/lynx/src/core/host-props-main-thread-feature.no-thread-functions.ts',
	'packages/lynx/src/core/host-props-main-thread-feature.ts',
	'packages/lynx/src/core/host-props.ts',
	'packages/lynx/src/core/lifecycle-data.ts',
	'packages/lynx/src/core/list.ts',
	'packages/lynx/src/core/main-thread-application-selection.compiled-program.ts',
	'packages/lynx/src/core/main-thread-element.ts',
	'packages/lynx/src/core/main-thread-worklet-feature.ts',
	'packages/lynx/src/core/native-event-receiver.ts',
	'packages/lynx/src/core/native-events.ts',
	'packages/lynx/src/core/nodes-ref-attribute.ts',
	'packages/lynx/src/core/nodes-ref.ts',
	'packages/lynx/src/core/own-symbols.ts',
	'packages/lynx/src/core/papi.ts',
	'packages/lynx/src/core/plain-object.ts',
	'packages/lynx/src/core/portal.ts',
	'packages/lynx/src/core/profiling.ts',
	'packages/lynx/src/core/program-abi.ts',
	'packages/lynx/src/core/program-registry.ts',
	'packages/lynx/src/core/renderer-id.ts',
	'packages/lynx/src/core/transport-codec.ts',
	'packages/lynx/src/core/transport-identity.ts',
	'packages/lynx/src/core/transport-thread-function-feature.no-thread-functions.ts',
	'packages/lynx/src/core/worklets.ts',
	'packages/lynx/src/first-screen.compiled-program.ts',
	'packages/lynx/src/first-screen.ts',
	'packages/lynx/src/main-renderer.compiled-program.ts',
	'packages/lynx/src/main-thread-product-application.ts',
	'packages/lynx/src/main-worklets.ts',
	'packages/lynx/src/renderer-thread-function-feature.ts',
	'packages/lynx/src/resource.ts',
	'packages/lynx/src/root.ts',
	'packages/rspeedy-plugin-octane/src/main-thread-entry.production.js',
	'packages/rspeedy-plugin-octane/src/main-thread-process-data.js',
	'packages/rspeedy-plugin-octane/src/main-thread-ready.js',
]);

/** Application code of the fixtures themselves. */
const FIXTURE_PREFIX = 'packages/rspeedy-plugin-octane/tests/_fixtures/';

type Classification = 'universal' | 'lynx' | 'unclassified';

function classify(module: string): Classification {
	if (module.startsWith('packages/octane/src/')) {
		return PLATFORM_NEUTRAL_OCTANE_MODULES.has(module) ? 'lynx' : 'universal';
	}
	if (GENERAL_PATH_LYNX_MODULES.has(module)) return 'universal';
	if (LYNX_OWNED_MODULES.has(module) || module.startsWith(FIXTURE_PREFIX)) return 'lynx';
	return 'unclassified';
}

/**
 * Production applications that select the dedicated Lynx path. Each scenario
 * pins the selection it expects, so a fixture that silently falls back to the
 * Universal core fails here instead of turning the ratchet into a no-op.
 */
const SCENARIOS = [
	{
		name: 'compiled-program',
		entry: './src/block-eligible.ts',
		compiledFeatures: 'no-thread-functions',
	},
	{
		name: 'compiled-program-thread-functions',
		entry: './src/thread-function-eligible.ts',
		compiledFeatures: 'full',
	},
	{
		name: 'compiled-program-host-refs',
		entry: './src/block-ref.ts',
		compiledFeatures: 'no-thread-functions',
	},
	{
		name: 'compiled-program-native-list',
		entry: './src/native-list.ts',
		compiledFeatures: 'no-thread-functions',
	},
] as const;

interface ThreadProgram {
	readonly modules: Set<string>;
	/** Every JavaScript file the thread's chunks emit (an async chunk adds one). */
	readonly files: { readonly code: string; readonly map: RawSourceMap | null }[];
}

interface RawSourceMap {
	readonly sources: readonly string[];
	readonly mappings: string;
}

interface BuildObservation {
	readonly selections: Record<string, unknown>;
	readonly threads: Partial<Record<Thread, ThreadProgram>>;
}

/** Repository-relative path of the resource a module identifier names, if it is ours. */
function repositoryPath(identifier: string): string | null {
	const resource = identifier
		.split('!')
		.at(-1)!
		.replace(/\|octane:(?:background|main-thread).*$/, '')
		.split('?', 1)[0]
		.replaceAll('\\', '/');
	const match = /(?:^|\/)(packages\/(?!.*\/node_modules\/).+)$/.exec(resource);
	return match === null || resource.includes('/node_modules/') ? null : match[1];
}

function threadOfChunk(name: string | undefined): Thread {
	return name !== undefined && name.endsWith('__octane_main_thread') ? 'main-thread' : 'background';
}

class ReachabilityProbePlugin {
	constructor(private readonly observation: BuildObservation) {}

	apply(compiler: any): void {
		compiler.hooks.thisCompilation.tap(this.constructor.name, (compilation: any) => {
			compilation.hooks.processAssets.tap(
				{
					name: this.constructor.name,
					// The plugin publishes its selections at the report stage itself.
					stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT + 1,
				},
				() => {
					for (const asset of compilation.getAssets()) {
						for (const key of [
							LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO,
							LYNX_APPLICATION_SELECTION_ASSET_INFO,
							LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO,
						]) {
							if (asset.info[key] !== undefined) this.observation.selections[key] = asset.info[key];
						}
					}
					for (const chunk of compilation.chunks) {
						const thread = threadOfChunk(chunk.name);
						const program = (this.observation.threads[thread] ??= {
							modules: new Set(),
							files: [],
						});
						const seen = new Set<unknown>();
						const visit = (module: any) => {
							if (seen.has(module)) return;
							seen.add(module);
							const identifier = module.identifier?.();
							if (typeof identifier === 'string') {
								const path = repositoryPath(identifier);
								if (path !== null) program.modules.add(path);
							}
							for (const child of module.modules ?? []) visit(child);
							if (module.rootModule != null) visit(module.rootModule);
						};
						for (const module of compilation.chunkGraph.getChunkModulesIterable(chunk)) {
							visit(module);
						}
						for (const file of chunk.files as Iterable<string>) {
							if (!file.endsWith('.js')) continue;
							const mapAsset = compilation.getAsset(`${file}.map`);
							program.files.push({
								code: String(compilation.getAsset(file).source.source()),
								map:
									mapAsset === undefined
										? null
										: (JSON.parse(String(mapAsset.source.source())) as RawSourceMap),
							});
						}
					}
				},
			);
		});
	}
}

async function buildProduction(entry: string): Promise<BuildObservation> {
	const temporaryRoot = mkdtempSync(join(tmpdir(), 'octane-rspeedy-universal-reachability-'));
	const observation: BuildObservation = { selections: {}, threads: {} };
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
				// Only the byte report reads the map.
				sourceMap: REPORT_PATH ? { js: 'source-map' } : false,
			},
			source: { entry: { main: entry } },
			splitChunks: false,
			plugins: [
				pluginOctane({ dev: false, hmr: false }),
				{
					name: 'octane:universal-reachability-probe',
					setup(api: any) {
						api.modifyBundlerChain((chain: any) => {
							chain
								.plugin('octane:universal-reachability-probe')
								.use(ReachabilityProbePlugin, [observation]);
						});
					},
				},
			],
		},
	});
	let result: Awaited<ReturnType<typeof rspeedy.build>> | undefined;
	try {
		result = await rspeedy.build();
		return observation;
	} finally {
		await result?.close();
		rmSync(temporaryRoot, { recursive: true, force: true });
	}
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decode one line of source-map VLQ segments into [generatedColumn, sourceIndex?] pairs. */
function decodeMappingLine(line: string, state: { source: number }): [number, number | null][] {
	const segments: [number, number | null][] = [];
	let column = 0;
	for (const segment of line.split(',')) {
		if (segment === '') continue;
		const values: number[] = [];
		let value = 0;
		let shift = 0;
		for (const character of segment) {
			const digit = BASE64.indexOf(character);
			value += (digit & 31) << shift;
			if (digit & 32) {
				shift += 5;
			} else {
				values.push(value & 1 ? -(value >>> 1) : value >>> 1);
				value = 0;
				shift = 0;
			}
		}
		column += values[0];
		if (values.length >= 4) {
			state.source += values[1];
			segments.push([column, state.source]);
		} else {
			segments.push([column, null]);
		}
	}
	return segments;
}

/**
 * Bytes of the minified program attributed to each original source. Every
 * generated character between one mapping segment and the next belongs to the
 * first segment's source; characters on unmapped segments are not counted.
 */
function bytesBySource(program: ThreadProgram): Map<string, number> {
	const totals = new Map<string, number>();
	for (const { code, map } of program.files) {
		if (map === null) continue;
		const sources = map.sources.map((source) => repositoryPath(source) ?? source);
		const lines = code.split('\n');
		const state = { source: 0 };
		map.mappings.split(';').forEach((mappingLine, lineIndex) => {
			const text = lines[lineIndex] ?? '';
			const segments = decodeMappingLine(mappingLine, state);
			segments.forEach(([column, source], index) => {
				if (source === null) return;
				const end = index + 1 < segments.length ? segments[index + 1][0] : text.length;
				const bytes = Buffer.byteLength(text.slice(column, end));
				totals.set(sources[source], (totals.get(sources[source]) ?? 0) + bytes);
			});
		});
	}
	return totals;
}

/** Program size without the `//# sourceMappingURL` trailer the report build adds. */
function programBytes(program: ThreadProgram): number {
	return program.files.reduce(
		(sum, { code }) =>
			sum + Buffer.byteLength(code.replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/, '')),
		0,
	);
}

const knownViolations = JSON.parse(readFileSync(KNOWN_VIOLATIONS_PATH, 'utf8')) as KnownViolations;
const report: Record<string, unknown> = {};

afterAll(() => {
	if (REPORT_PATH) writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, '\t')}\n`);
});

describe('Lynx production bundles and the Universal renderer', () => {
	it('lists every scenario the suite builds, and nothing else', () => {
		expect(Object.keys(knownViolations.scenarios).sort()).toEqual(
			SCENARIOS.map((scenario) => scenario.name).sort(),
		);
	});

	for (const scenario of SCENARIOS) {
		it(`${scenario.name}: ships no Universal module beyond the known violations`, async () => {
			const observation = await buildProduction(scenario.entry);
			expect(observation.selections).toEqual({
				[LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO]: expect.objectContaining({
					selected: 'block',
				}),
				[LYNX_APPLICATION_SELECTION_ASSET_INFO]: expect.objectContaining({
					selected: 'compiled-program',
				}),
				[LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO]: expect.objectContaining({
					selected: scenario.compiledFeatures,
				}),
			});

			const scenarioReport: Record<string, unknown> = {};
			report[scenario.name] = scenarioReport;
			const drift: Record<string, { added: string[]; removed: string[]; unclassified: string[] }> =
				{};
			for (const thread of THREADS) {
				const program = observation.threads[thread];
				expect(program, `${thread} chunk`).toBeDefined();
				const modules = [...program!.modules].sort();
				const shipped = modules.filter((module) => classify(module) === 'universal');
				const known = [...(knownViolations.scenarios[scenario.name]?.[thread] ?? [])].sort();
				drift[thread] = {
					added: shipped.filter((module) => !known.includes(module)),
					removed: known.filter((module) => !shipped.includes(module)),
					unclassified: modules.filter((module) => classify(module) === 'unclassified'),
				};
				const bytes = bytesBySource(program!);
				scenarioReport[thread] = {
					programBytes: programBytes(program!),
					attributedBytes: [...bytes.values()].reduce((sum, value) => sum + value, 0),
					universalBytes: shipped.reduce((sum, module) => sum + (bytes.get(module) ?? 0), 0),
					modules: Object.fromEntries(shipped.map((module) => [module, bytes.get(module) ?? 0])),
				};
			}

			// `added`: remove the new dependency; never list it. `removed`: delete the
			// entry from universal-reachability.known-violations.json so it cannot return.
			// `unclassified`: decide whether the module is Lynx-owned or General and add
			// it to the matching set above.
			expect(drift, `${scenario.name}: Universal modules differ from the known violations`).toEqual(
				{
					background: { added: [], removed: [], unclassified: [] },
					'main-thread': { added: [], removed: [], unclassified: [] },
				},
			);
		}, 300_000);
	}
});
