import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { defineConfig } from '@lynx-js/rspeedy';
import { pluginOctane } from '@octanejs/rspeedy-plugin';

// BENCH_AUTOROWS=N builds a variant whose table is already populated at mount,
// so create cost is measurable without taps (mount-create ladder).
const autoRows = Number(process.env.BENCH_AUTOROWS ?? '0') || 0;
const autoSuffix = autoRows > 0 ? `-rows${autoRows}` : '';
const listRows = Number(process.env.BENCH_LIST_ROWS ?? '0') || 0;
const listLifecycle = process.env.BENCH_LIST_LIFECYCLE === '1';
if (autoRows > 0 && listRows > 0) {
	throw new TypeError('BENCH_AUTOROWS and BENCH_LIST_ROWS are mutually exclusive.');
}
if (listLifecycle && listRows === 0) {
	throw new TypeError('BENCH_LIST_LIFECYCLE=1 requires BENCH_LIST_ROWS.');
}
const listSuffix = listRows > 0 ? `-list${listLifecycle ? '-lifecycle' : ''}-rows${listRows}` : '';

// OCTANE_LYNX_PROFILE=1 turns on the wire-cost counters in @octanejs/lynx
// (globalThis.__OCTANE_LYNX_PROF on both threads). Off by default so the
// default bundle measures the shipping configuration.
const profile = process.env.OCTANE_LYNX_PROFILE === '1';
// BENCH_ELEMENT_TEMPLATE=1 selects the explicit, whole-root Template Definition
// backend. It fails the build when any reachable main-thread plan cannot lower.
const elementTemplate = process.env.BENCH_ELEMENT_TEMPLATE === '1';
const elementTemplateSuffix = elementTemplate ? '-element-template' : '';

/** The Block core's drive modes, spelled once. `scoped` carries no suffix. */
const BLOCK_MODES = new Set(['scoped', 'reconcile', 'derived']);

// BENCH_CORE=block builds the issue-#103 Block background core instead of the
// universal one, and BENCH_BLOCK_MODE picks what drives that core: `scoped` and
// `reconcile` are the hand-written program's two modes (see
// app/src/block-program.ts), and `derived` is the compiled `App` itself, lowered
// onto the core by the framework (issue-#135 item 1b). The main-thread first
// screen is the same program in every case; only the background driver changes.
// Normal dual-thread builds now receive the package's serializable main-thread
// program backend from pluginOctane itself, so the main-thread chunk's eligible
// templates lower to straight-line create functions driving the Element PAPI.
// BENCH_MTS_PROGRAM=1 remains the explicit-source arm used by the historical
// emitter A/B stages: it loads the checkout's live backend object and gives the
// result a distinct directory name. The background chunk is untouched by either
// route — that is #163's byte-identity promise, and
// `benchmarks/lynx-bundle-size/core-switch.mjs` asserts it rather than assuming
// it.
//
// The backend is TypeScript reaching into the renderer's own run-time lowering,
// which this plain-JavaScript config cannot import unaided: Node strips types by
// itself but will not rewrite an authored `./x.js` specifier to the `./x.ts`
// beside it. `ts-source-resolution.mjs` closes exactly that gap and nothing
// else. Both imports are dynamic and behind the flag, so an unflagged benchmark
// config does not load a second live backend; it exercises the same serializable
// default-ref path a normal consumer build does in the loader worker.
//
// BENCH_REPO_ROOT is the repository this config was staged out of: the build
// copies these sources into the Rspeedy plugin's examples directory, so a
// relative path from here would point at the stage rather than the source.
const mtsProgram = process.env.BENCH_MTS_PROGRAM === '1';
const programSuffix = mtsProgram ? '-mtsprogram' : '';
const mainThreadProgramBackend = mtsProgram ? await loadMainThreadProgramBackend() : undefined;
if (elementTemplate && mainThreadProgramBackend !== undefined) {
	throw new Error('BENCH_ELEMENT_TEMPLATE and BENCH_MTS_PROGRAM are mutually exclusive.');
}

async function loadMainThreadProgramBackend() {
	const repo = process.env.BENCH_REPO_ROOT;
	if (repo === undefined) {
		throw new Error('BENCH_MTS_PROGRAM=1 needs BENCH_REPO_ROOT to locate the compiler backend.');
	}
	const from = (relative) => pathToFileURL(path.join(repo, relative)).href;
	const { registerTypeScriptSourceResolution } = await import(
		from('benchmarks/lynx-bundle-size/ts-source-resolution.mjs')
	);
	registerTypeScriptSourceResolution();
	return await import(from('packages/lynx/src/compiler/index.js'));
}

// BENCH_DIST_TAG changes where a build lands and nothing about what it
// contains, so issue-#163 C8 can build one configuration twice — once from each
// revision of the main-thread emitter — and hold both bundles in a single
// measurement window. Spelled the same way here and in
// `scripts/build-app.mjs`, which validates it; a build reaching this file with
// a tag that file would have refused has bypassed the only caller that writes
// it, so it is refused here too rather than silently naming a directory nothing
// will copy from.
const distTag = process.env.BENCH_DIST_TAG ?? '';
if (distTag !== '' && !/^[a-z0-9][a-z0-9-]*$/.test(distTag)) {
	throw new TypeError(
		`BENCH_DIST_TAG must be lowercase alphanumeric with dashes, received ${JSON.stringify(distTag)}.`,
	);
}
const tagSuffix = distTag === '' ? '' : `-${distTag}`;

const core =
	process.env.BENCH_CORE === 'block' || process.env.BENCH_CORE === 'automatic'
		? process.env.BENCH_CORE
		: 'universal';
const blockMode = BLOCK_MODES.has(process.env.BENCH_BLOCK_MODE)
	? process.env.BENCH_BLOCK_MODE
	: 'scoped';
const coreSuffix =
	core === 'block'
		? blockMode === 'scoped'
			? '-block'
			: `-block-${blockMode}`
		: core === 'automatic'
			? '-automatic'
			: '';

// BENCH_DISABLE_QUICK_TRACING_GC=1 sets the one page-config bit that moves the
// main thread from LepusNG's tracing GC to reference counting. It is the control
// arm for after-clear memory (#383, M7); no shipping cell sets it.
const disableQuickTracingGC = process.env.BENCH_DISABLE_QUICK_TRACING_GC === '1';
const pluginDisableQuickTracingGC = {
	name: 'bench:disable-quick-tracing-gc',
	setup(api) {
		api.modifyBundlerChain((chain) => {
			chain.plugin('bench:disable-quick-tracing-gc').use({
				apply(compiler) {
					compiler.hooks.thisCompilation.tap('bench', (compilation) => {
						const { LynxTemplatePlugin } = api.useExposed(Symbol.for('LynxTemplatePlugin'));
						LynxTemplatePlugin.getLynxTemplatePluginHooks(compilation).beforeEncode.tap(
							'bench',
							(args) => {
								args.encodeData.sourceContent.config.disableQuickTracingGC = true;
								return args;
							},
						);
					});
				},
			});
		});
	},
};

export default defineConfig(({ command }) => {
	// BENCH_DEV=1 keeps development diagnostics (transport self-checks, error
	// reporting) in a `rspeedy build` bundle, for debugging the web harness.
	const development = command === 'dev' || process.env.BENCH_DEV === '1';

	return {
		mode: development ? 'development' : 'production',
		environments: {
			lynx: {},
			web: {},
		},
		output: {
			cleanDistPath: true,
			filename: {
				bundle: '[name].[platform].bundle',
			},
			filenameHash: false,
			distPath: {
				root:
					'dist' +
					coreSuffix +
					programSuffix +
					elementTemplateSuffix +
					tagSuffix +
					autoSuffix +
					listSuffix +
					(profile ? '-profile' : ''),
			},
		},
		source: {
			entry: {
				main:
					listRows > 0
						? listLifecycle
							? './src/list-lifecycle-index.ts'
							: './src/list-index.ts'
						: './src/index.ts',
			},
			define: {
				__BENCH_AUTOROWS__: JSON.stringify(autoRows),
				__BENCH_LIST_ROWS__: JSON.stringify(listRows),
				__OCTANE_LYNX_PROFILE__: JSON.stringify(profile),
				__BENCH_CORE__: JSON.stringify(core),
				__BENCH_BLOCK_MODE__: JSON.stringify(blockMode),
			},
		},
		splitChunks: false,
		plugins: [
			pluginOctane({
				...(core === 'automatic' ? null : { core }),
				// The CPU-attribution build is production-minified but retains the
				// descriptive diagnostics its probe table uses as stable source anchors.
				// It is a profile-only build; shipping cells keep this false.
				dev: development || profile,
				hmr: command === 'dev',
				...(mainThreadProgramBackend === undefined ? null : { mainThreadProgramBackend }),
				...(elementTemplate ? { experimentalElementTemplate: true } : null),
			}),
			...(disableQuickTracingGC ? [pluginDisableQuickTracingGC] : []),
		],
	};
});
