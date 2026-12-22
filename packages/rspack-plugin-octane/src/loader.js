import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import remapping from '@jridgewell/remapping';
import {
	canonicalModuleId,
	cleanModuleId,
	createOctaneCompiler,
	moduleBlockRequest,
} from 'octane/compiler/bundler';
import { resolveRendererForFile } from 'octane/compiler/renderers';
import {
	clearCssModuleBuildInfo,
	CSS_MODULE_CONTEXT_KEY,
	finishCssModuleConstants,
	prepareCssModuleConstants,
} from './css-module-data.js';
import {
	inferRspackEnvironment,
	normalizeLoaderOptions,
	selectLayerCompilerOptions,
} from './shared.js';
import {
	COMPILER_OPTIONS_CONTEXT_KEY,
	getOctaneRspackModuleCompilerOptions,
} from './compiler-specialization.js';
import {
	crossCheckProgramAddresses,
	PROGRAM_ADDRESSES_BUILD_INFO_KEY,
} from './program-addresses.js';
import { loadDescriptorChildrenImports } from './descriptor-children.js';
import { textTypeFactsForLoader } from './text-types.js';
import { WORKER_HOSTS, workerBlockKey, workerUrlModule } from './worker-host.js';
import {
	clearVoidComponentBuildInfo,
	finishVoidComponents,
	prepareVoidComponents,
} from './void-component-data.js';

function realRoot(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function realModuleId(id) {
	const file = cleanModuleId(id);
	return realRoot(file) + id.slice(file.length);
}

function clearBuildInfo(module) {
	if (module?.buildInfo && typeof module.buildInfo === 'object') {
		delete module.buildInfo.octane;
		delete module.buildInfo[PROGRAM_ADDRESSES_BUILD_INFO_KEY];
	}
}

function setBuildInfo(module, value) {
	if (!module || typeof module !== 'object') return;
	if (!module.buildInfo || typeof module.buildInfo !== 'object') module.buildInfo = {};
	module.buildInfo.octane = value;
}

function setProgramAddresses(module, value) {
	if (!module || typeof module !== 'object') return;
	if (!module.buildInfo || typeof module.buildInfo !== 'object') module.buildInfo = {};
	module.buildInfo[PROGRAM_ADDRESSES_BUILD_INFO_KEY] = value;
}

const LOADED_MAIN_THREAD_PROGRAM_BACKENDS = new Map();

/**
 * tsx (and the esbuild it starts) loads on the first backend request, not with
 * the loader: a build that names no main-thread program backend never needs it,
 * and esbuild refuses to initialize under a non-Node `TextEncoder` (jsdom).
 */
let requireTypeScript;
function requireTypeScriptModule(request, parentURL) {
	requireTypeScript ??= createRequire(import.meta.url)('tsx/cjs/api').require;
	return requireTypeScript(request, parentURL);
}

/** Load and verify a serializable renderer-backend reference in this loader process. */
function loadMainThreadProgramBackend(value, root) {
	if (value === undefined || !('request' in value)) return value;
	const parentURL = pathToFileURL(resolve(root, '__octane_main_thread_program_backend__.mjs')).href;
	const cacheKey = `${parentURL}\0${value.request}\0${value.signature}`;
	const cached = LOADED_MAIN_THREAD_PROGRAM_BACKENDS.get(cacheKey);
	if (cached !== undefined) return cached;
	let loaded;
	try {
		loaded = requireTypeScriptModule(value.request, parentURL);
	} catch (error) {
		throw new Error(
			`@octanejs/rspack-plugin: could not load main-thread program backend ` +
				`${JSON.stringify(value.request)}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	if (
		loaded?.deriveLynxProgramIR !== undefined &&
		typeof loaded.deriveLynxProgramIR !== 'function'
	) {
		throw new TypeError(
			`@octanejs/rspack-plugin: main-thread program backend ${JSON.stringify(value.request)} ` +
				'must export deriveLynxProgramIR as a function when provided.',
		);
	}
	if (
		typeof loaded?.deriveLynxProgramIR !== 'function' &&
		typeof loaded?.deriveLynxMainThreadProgram !== 'function'
	) {
		throw new TypeError(
			`@octanejs/rspack-plugin: main-thread program backend ` +
				`${JSON.stringify(value.request)} must export a deriveLynxProgramIR function ` +
				`(or the legacy deriveLynxMainThreadProgram function).`,
		);
	}
	if (typeof loaded?.emitLynxMainThreadProgram !== 'function') {
		throw new TypeError(
			`@octanejs/rspack-plugin: main-thread program backend ` +
				`${JSON.stringify(value.request)} must export an emitLynxMainThreadProgram function.`,
		);
	}
	if (loaded.signature !== value.signature) {
		throw new Error(
			`@octanejs/rspack-plugin: main-thread program backend ` +
				`${JSON.stringify(value.request)} exports signature ${JSON.stringify(loaded.signature)}, ` +
				`but the configured cache identity is ${JSON.stringify(value.signature)}.`,
		);
	}
	LOADED_MAIN_THREAD_PROGRAM_BACKENDS.set(cacheKey, loaded);
	return loaded;
}

function registerDependencies(context, result) {
	for (const dependency of new Set(result.dependencies ?? [])) {
		context.addDependency?.(dependency);
	}
	for (const dependency of new Set(result.missingDependencies ?? [])) {
		context.addMissingDependency?.(dependency);
	}
}

function composeSourceMaps(outputMap, inputSourceMap) {
	if (!outputMap || !inputSourceMap) return outputMap ?? inputSourceMap;
	const input = typeof inputSourceMap === 'string' ? JSON.parse(inputSourceMap) : inputSourceMap;
	const chained = remapping([outputMap, input], () => null);
	return String(chained.mappings).length > 0 ? chained : outputMap;
}

async function resolveClientOnlyImports(context, compiler, source, id) {
	if (typeof context.getResolve !== 'function') return [];
	const requests = compiler.findServerImportRequests(String(source), id);
	if (requests.length === 0) return [];
	const resolver = context.getResolve({ dependencyType: 'esm' });
	const issuer = dirname(cleanModuleId(id));
	const classified = [];
	await Promise.all(
		requests.map(async (request) => {
			let resolved;
			try {
				resolved = await resolver(issuer, request);
			} catch {
				// Rspack's normal dependency factory reports unresolved imports with its
				// full request/issuer trace. Do not replace that diagnostic here.
				return;
			}
			if (typeof resolved !== 'string') return;
			const reference = compiler.clientReferenceForFile(resolved);
			if (reference !== null) classified.push({ request, resolvedId: resolved, reference });
		}),
	);
	return classified.sort((left, right) =>
		left.request < right.request ? -1 : left.request > right.request ? 1 : 0,
	);
}

/**
 * Rspack's ESM loader entry. A compiler instance is intentionally scoped to
 * one invocation: Rspack owns output caching and invalidates it from the file
 * and missing-file dependencies registered below, while a fresh neutral
 * compiler instance cannot retain stale manifest discovery across rebuilds.
 */
export default function octaneLoader(source, inputSourceMap) {
	this.cacheable?.(true);
	clearBuildInfo(this._module);
	clearCssModuleBuildInfo(this._module);
	clearVoidComponentBuildInfo(this._module);

	try {
		const options = normalizeLoaderOptions(this.getOptions?.() ?? {});
		const loaderRoot = this.rootContext ?? process.cwd();
		const root = realRoot(
			options.root
				? isAbsolute(options.root)
					? options.root
					: resolve(loaderRoot, options.root)
				: loaderRoot,
		);
		const environment = options.environment ?? inferRspackEnvironment(this.target);
		const hmr =
			environment === 'client' && this.hot === true && options.hmr !== false ? 'webpack' : false;
		const dev =
			environment === 'client' &&
			(options.dev ?? (this.mode === undefined || this.mode !== 'production'));
		const profile = environment === 'client' && options.profile === true;
		const layerCompilerOptions =
			options.layerSpecializations === undefined
				? options
				: selectLayerCompilerOptions(options, this._module);
		const moduleCompilerOptions =
			this[COMPILER_OPTIONS_CONTEXT_KEY] ?? getOctaneRspackModuleCompilerOptions(this._module);
		const compilerOptions =
			moduleCompilerOptions === undefined
				? layerCompilerOptions
				: { ...layerCompilerOptions, ...moduleCompilerOptions };
		const mainThreadProgramBackend = loadMainThreadProgramBackend(
			compilerOptions.mainThreadProgramBackend,
			root,
		);
		const compiler = createOctaneCompiler({
			root,
			profile,
			...(options.strong === undefined ? null : { strong: options.strong }),
			...(options.strongDependencies === undefined
				? null
				: { strongDependencies: options.strongDependencies }),
			...(options.knownAttributeSpreads === undefined
				? null
				: { knownAttributeSpreads: options.knownAttributeSpreads }),
			...(options.exclude === undefined ? null : { exclude: options.exclude }),
			...(compilerOptions.renderers === undefined
				? null
				: { renderers: compilerOptions.renderers }),
			...(compilerOptions.universalRuntime === undefined
				? null
				: { universalRuntime: compilerOptions.universalRuntime }),
			// Selected by layer, so only the thread whose chunk carries compiled
			// programs is given one. Every other layer compiles as it always did.
			...(mainThreadProgramBackend === undefined ? null : { mainThreadProgramBackend }),
			// Whole-build rather than per layer: the address is positional, so both
			// compiles have to agree about which plans get one (issue #246).
			...(compilerOptions.programAddressing === undefined
				? null
				: { programAddressing: compilerOptions.programAddressing }),
			...(options.requireDirective === undefined
				? null
				: { requireDirective: options.requireDirective }),
			// Ownership diagnostics surface through Rspack's own module warnings.
			warn: (message) => this.emitWarning?.(new Error(message)),
		});
		const id = realModuleId(this.resource ?? this.resourcePath);
		const authoredSource = String(source);
		const blockRequest = moduleBlockRequest(id);
		if (blockRequest === 'worker-url' || blockRequest === 'shared-worker-url') {
			const key = workerBlockKey(root, cleanModuleId(id));
			this.callback(
				null,
				workerUrlModule(
					key,
					environment === 'client' && this.hot === true,
					options.crossOriginWorkerHost,
					WORKER_HOSTS[blockRequest],
					options.sharedWorkerHost === 'dataWorker',
				),
			);
			return;
		}
		// `x.tsrx?server` and the worker's requests hold only a block, so none of
		// the component preparation below applies.
		const blockOnly = blockRequest !== null;
		const textTypeCandidate =
			!blockOnly &&
			options.textTypes !== undefined &&
			this.mode === 'production' &&
			!dev &&
			this.hot !== true;
		let textTypeFilename;
		if (textTypeCandidate) {
			const file = cleanModuleId(id);
			if (
				/(?:\.tsrx|\.tsx)$/i.test(file) &&
				existsSync(file) &&
				compiler._isProjectOwnedSource(file)
			) {
				const canonical = compiler._canonicalModuleId(file);
				const pragmaOwned =
					file.endsWith('.tsx') && compiler._pragmaClaimsOwnership(authoredSource);
				if (compiler._passesOwnershipGate(file, canonical, pragmaOwned)) {
					const renderer = resolveRendererForFile(compiler.renderers, canonical);
					if (
						renderer.target === 'dom' &&
						!(environment === 'server' && renderer.server === 'client-only')
					) {
						textTypeFilename = canonical;
					}
				}
			}
		}
		if (textTypeFilename !== undefined) {
			// An imported type can change while this module's source stays the same.
			// Rspack's persistent module cache has no dependency edges to every TS
			// Program input. Production watches stay syntax-only but must not persist
			// their generic output for a later one-shot typed build either.
			this.cacheable?.(false);
		}
		// A worker's child compiler holds no project and is never in watch mode
		// itself, so both come from the page's compiler, its root.
		const textTypeCompiler = this._compiler?.root;
		const textTypes =
			textTypeFilename !== undefined &&
			textTypeCompiler?.watchMode !== true &&
			textTypeCompiler?.options?.watch !== true;
		const cssModuleConstants =
			!blockOnly && this[CSS_MODULE_CONTEXT_KEY]?.enabled === true
				? prepareCssModuleConstants(this, compiler, authoredSource, id, {
						environment,
						hmr,
						dev,
					})
				: null;
		const voidComponents = blockOnly
			? null
			: prepareVoidComponents(this, authoredSource, id, {
					environment,
					hmr,
					dev,
					profile,
				});
		const finish = (clientOnlyImports, componentContracts, textTypeFacts, callback) => {
			try {
				const result = compiler.transform(authoredSource, id, {
					environment,
					hmr,
					dev,
					profile,
					...(clientOnlyImports.length > 0 ? { clientOnlyImports } : null),
					...componentContracts,
					...(textTypeFacts === undefined ? null : { textTypeFacts }),
					...cssModuleConstants?.transformOptions,
					...voidComponents?.transformOptions,
				});

				finishVoidComponents(this, voidComponents, result);
				if (result === null) {
					callback(null, source, this.sourceMap === false ? undefined : inputSourceMap);
					return;
				}

				registerDependencies(this, result);
				if (result.programAddresses !== undefined) {
					setProgramAddresses(this._module, result.programAddresses);
					crossCheckProgramAddresses(this._compilation, result.programAddresses);
				}
				finishCssModuleConstants(this, cssModuleConstants, result);
				if (result.kind === 'none') {
					callback(null, source, this.sourceMap === false ? undefined : inputSourceMap);
					return;
				}
				setBuildInfo(this._module, {
					canonicalId: canonicalModuleId(id, root),
					resourceQuery: id.slice(cleanModuleId(id).length),
					transformKind: result.kind,
					...(result.streamedSignals === true ? { streamedSignals: true } : null),
					serverRpc:
						(result.kind === 'compile' || result.kind === 'server-stubs') &&
						(result.code.includes('_$__serverRpc') ||
							result.code.includes('export const _$_server_$_')),
					...(Array.isArray(result.independentWidgets) && result.independentWidgets.length > 0
						? { independentWidgets: result.independentWidgets }
						: null),
					...(result.universalRuntime === undefined
						? null
						: { universalRuntime: result.universalRuntime }),
					...(result.mainThreadProgramCoverage === undefined
						? null
						: { mainThreadProgramCoverage: result.mainThreadProgramCoverage }),
					...(result.lynxElementTemplates === undefined
						? null
						: { lynxElementTemplates: result.lynxElementTemplates }),
					...(result.lynxElementTemplateCoverage === undefined
						? null
						: { lynxElementTemplateCoverage: result.lynxElementTemplateCoverage }),
					...(result.lynxBlockSemanticRequirements === undefined
						? null
						: { lynxBlockSemanticRequirements: result.lynxBlockSemanticRequirements }),
					...(result.lynxBlockFeatureRequirements === undefined
						? null
						: { lynxBlockFeatureRequirements: result.lynxBlockFeatureRequirements }),
					...(result.clientReference === undefined
						? null
						: { clientReference: { ...result.clientReference } }),
				});
				const sourceMap =
					this.sourceMap === false ? undefined : composeSourceMaps(result.map, inputSourceMap);
				callback(null, result.code, sourceMap);
			} catch (error) {
				callback(error instanceof Error ? error : new Error(String(error)));
			}
		};

		const callback = this.callback.bind(this);
		const currentReference =
			environment === 'server' && typeof compiler.clientReferenceForFile === 'function'
				? compiler.clientReferenceForFile(id)
				: null;
		const needsServerImports =
			!blockOnly &&
			environment === 'server' &&
			currentReference === null &&
			typeof this.getResolve === 'function';
		const requests = needsServerImports
			? compiler.findServerImportRequests(authoredSource, id)
			: [];
		const mayUseDescriptorImports =
			!blockOnly &&
			typeof this.getResolve === 'function' &&
			(environment !== 'server' || currentReference === null) &&
			/\.(?:tsrx|tsx)$/.test(cleanModuleId(id)) &&
			/<\s*[A-Z_$]/.test(authoredSource) &&
			authoredSource.includes('import');
		if (requests.length > 0 || mayUseDescriptorImports || textTypes) {
			const asyncCallback = this.async?.() ?? callback;
			Promise.all([
				requests.length > 0 ? resolveClientOnlyImports(this, compiler, authoredSource, id) : [],
				mayUseDescriptorImports ? loadDescriptorChildrenImports(this, authoredSource, id) : null,
				textTypes
					? textTypeFactsForLoader(
							textTypeCompiler,
							options.textTypes.tsconfig,
							compilerOptions.renderers,
							cleanModuleId(id),
							authoredSource,
						).then((facts) => ({
							...facts,
							// The neutral compiler uses a project-relative module identity;
							// the checker necessarily reads the real filesystem filename.
							filename: textTypeFilename,
						}))
					: undefined,
			]).then(
				([imports, componentContracts, textTypeFacts]) =>
					finish(imports, componentContracts, textTypeFacts, asyncCallback),
				(error) => asyncCallback(error instanceof Error ? error : new Error(String(error))),
			);
			return;
		}
		finish([], null, undefined, callback);
	} catch (error) {
		this.callback(error instanceof Error ? error : new Error(String(error)));
	}
}
