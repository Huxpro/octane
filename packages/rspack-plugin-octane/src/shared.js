import { normalizeRendererConfig } from 'octane/compiler/renderers';

const CLIENT_TARGETS = new Set(['web', 'webworker', 'electron-renderer', 'browserslist']);
const LYNX_BLOCK_TEMPLATE_FEATURE_KINDS = new Set([
	'activity',
	'component',
	'component-hole',
	'inline-render-prop',
	'local-component',
	'fragment',
	'host-ref',
	'if',
	'native-list',
	'portal',
	'program-root-event',
	'renderable-hole',
	'switch',
	'try',
]);

function targetValues(target) {
	if (Array.isArray(target)) return target.flatMap(targetValues);
	return typeof target === 'string' ? [target.toLowerCase()] : [];
}

/**
 * Infer which Octane runtime a Rspack compilation consumes. Explicit plugin
 * options remain authoritative; this helper covers Rspack's standard target
 * names when the environment is omitted.
 */
export function inferRspackEnvironment(target) {
	const values = targetValues(target);
	for (const value of values) {
		if (
			value === 'node' ||
			value.startsWith('node') ||
			value === 'async-node' ||
			value.startsWith('async-node') ||
			value === 'electron-main' ||
			value === 'electron-preload' ||
			value === 'nwjs' ||
			value.startsWith('nwjs')
		) {
			return 'server';
		}
	}
	for (const value of values) {
		if (CLIENT_TARGETS.has(value) || value.startsWith('web')) return 'client';
	}
	return 'client';
}

const SHARED_OPTION_KEYS = [
	'root',
	'environment',
	'hmr',
	'dev',
	'profile',
	'strong',
	'strongDependencies',
	'knownAttributeSpreads',
	'exclude',
	'renderers',
	'requireDirective',
	'universalRuntime',
	'mainThreadProgramBackend',
	'programAddressing',
	'layerSpecializations',
	'textTypes',
];
// The plugin sets `crossOriginWorkerHost` from Rspack's `output.publicPath`,
// and passes `sharedWorkerHost` on.
const LOADER_OPTION_KEYS = new Set([
	...SHARED_OPTION_KEYS,
	'crossOriginWorkerHost',
	'sharedWorkerHost',
]);
const PLUGIN_OPTION_KEYS = new Set([
	...SHARED_OPTION_KEYS,
	'parallel',
	'runtime',
	'transpile',
	'cssModuleConstants',
	'clientBuildMode',
	'dataWorker',
	'dataClient',
	'sharedWorkerHost',
	'data',
	'routes',
]);
const LAYER_SPECIALIZATION_KEYS = new Set([
	'runtime',
	'renderers',
	'universalRuntime',
	'mainThreadProgramBackend',
]);

/**
 * A renderer's build-time main-thread backend, as the build hands it over.
 *
 * A caller may pass either the live module or a serializable reference to it.
 * The latter keeps Rspack worker compilation available: the worker loads the
 * renderer-owned module itself instead of structured-cloning live functions.
 * `request` is deliberately paired with the signature rather than accepted as
 * a bare string, because the persistent cache needs the emitted shape's
 * identity before a loader runs.
 *
 * `signature` is required because this object reaches the persistent cache salt
 * and a build must not reuse transforms emitted by a different backend. An
 * object identity cannot be salted, and the presence of *a* backend is too weak
 * a key: two backends that both exist are not the same backend.
 */
export function normalizeMainThreadProgramBackend(value, label) {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(
			`@octanejs/rspack-plugin: \`${label}\` must be a backend module or module reference.`,
		);
	}
	if ('request' in value) {
		for (const key of Object.keys(value)) {
			if (key !== 'request' && key !== 'signature') {
				throw new TypeError(`@octanejs/rspack-plugin: unknown \`${label}.${key}\` option.`);
			}
		}
		if (
			typeof value.request !== 'string' ||
			value.request.trim() !== value.request ||
			!value.request
		) {
			throw new TypeError(
				`@octanejs/rspack-plugin: \`${label}.request\` must be a non-empty module request string.`,
			);
		}
	} else {
		if (
			value.deriveLynxProgramIR !== undefined &&
			typeof value.deriveLynxProgramIR !== 'function'
		) {
			throw new TypeError(
				`@octanejs/rspack-plugin: \`${label}.deriveLynxProgramIR\` must be a function.`,
			);
		}
		if (
			typeof value.deriveLynxProgramIR !== 'function' &&
			typeof value.deriveLynxMainThreadProgram !== 'function'
		) {
			throw new TypeError(
				`@octanejs/rspack-plugin: \`${label}\` must expose a deriveLynxProgramIR ` +
					`function (or the legacy deriveLynxMainThreadProgram function).`,
			);
		}
		if (typeof value.emitLynxMainThreadProgram !== 'function') {
			throw new TypeError(
				`@octanejs/rspack-plugin: \`${label}.emitLynxMainThreadProgram\` must be a function.`,
			);
		}
	}
	if (
		typeof value.signature !== 'string' ||
		value.signature.trim() !== value.signature ||
		!value.signature
	) {
		throw new TypeError(
			`@octanejs/rspack-plugin: \`${label}.signature\` must be a non-empty identity string.`,
		);
	}
	return 'request' in value
		? Object.freeze({ request: value.request, signature: value.signature })
		: value;
}

function normalizeRuntimeRequest(value, label = 'runtime') {
	if (value !== undefined && (typeof value !== 'string' || value.trim() !== value || !value)) {
		throw new TypeError(
			`@octanejs/rspack-plugin: \`${label}\` must be a non-empty module request string.`,
		);
	}
	return value;
}

function normalizeUniversalRuntime(value) {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('@octanejs/rspack-plugin: `universalRuntime` must be an object.');
	}
	for (const key of Object.keys(value)) {
		if (key !== 'runtime' && key !== 'thread') {
			throw new TypeError(`@octanejs/rspack-plugin: unknown \`universalRuntime.${key}\` option.`);
		}
	}
	if (
		typeof value.runtime !== 'string' ||
		!/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(value.runtime)
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `universalRuntime.runtime` must be a lowercase runtime ID.',
		);
	}
	if (value.thread !== 'background' && value.thread !== 'main-thread') {
		throw new TypeError(
			'@octanejs/rspack-plugin: `universalRuntime.thread` must be "background" or "main-thread".',
		);
	}
	return Object.freeze({ runtime: value.runtime, thread: value.thread });
}

function normalizeLayerSpecializations(value) {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('@octanejs/rspack-plugin: `layerSpecializations` must be an object map.');
	}
	const entries = Object.entries(value).sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	const normalized = [];
	for (const [layer, specialization] of entries) {
		if (!layer || layer.trim() !== layer) {
			throw new TypeError(
				'@octanejs/rspack-plugin: `layerSpecializations` keys must be non-empty layer names without surrounding whitespace.',
			);
		}
		if (
			specialization === null ||
			typeof specialization !== 'object' ||
			Array.isArray(specialization)
		) {
			throw new TypeError(
				`@octanejs/rspack-plugin: \`layerSpecializations.${layer}\` must be an object.`,
			);
		}
		for (const key of Object.keys(specialization)) {
			if (!LAYER_SPECIALIZATION_KEYS.has(key)) {
				throw new TypeError(
					`@octanejs/rspack-plugin: unknown \`layerSpecializations.${layer}.${key}\` option.`,
				);
			}
		}
		const runtime = normalizeRuntimeRequest(
			specialization.runtime,
			`layerSpecializations.${layer}.runtime`,
		);
		const renderers =
			specialization.renderers === undefined
				? undefined
				: normalizeRendererConfig(specialization.renderers);
		const universalRuntime = normalizeUniversalRuntime(specialization.universalRuntime);
		const mainThreadProgramBackend = normalizeMainThreadProgramBackend(
			specialization.mainThreadProgramBackend,
			`layerSpecializations.${layer}.mainThreadProgramBackend`,
		);
		normalized.push([
			layer,
			Object.freeze({
				...(runtime === undefined ? null : { runtime }),
				...(renderers === undefined ? null : { renderers }),
				...(universalRuntime === undefined ? null : { universalRuntime }),
				...(mainThreadProgramBackend === undefined ? null : { mainThreadProgramBackend }),
			}),
		]);
	}
	return Object.freeze(Object.fromEntries(normalized));
}

/** Select the compiler-facing options for a module's Rspack layer. */
export function selectLayerCompilerOptions(options, module) {
	const layer = typeof module?.layer === 'string' ? module.layer : undefined;
	const specialization = layer === undefined ? undefined : options.layerSpecializations?.[layer];
	return {
		renderers: specialization?.renderers ?? options.renderers,
		universalRuntime: specialization?.universalRuntime ?? options.universalRuntime,
		// Inherited like the options beside it. A graph with one thread has no
		// layer to specialize, and in a two-thread graph handing the background
		// layer a backend is safe by construction rather than by configuration:
		// the universal compiler declines every plan whose runtime thread is not
		// the main one, which is the gate that makes the byte-identity claim hold
		// without depending on who passed what.
		mainThreadProgramBackend:
			specialization?.mainThreadProgramBackend ?? options.mainThreadProgramBackend,
		// Not per layer, and not specializable. An address is positional, so the
		// two layers must decide eligibility for the same plan the same way; a
		// build where one layer addresses and the other does not is exactly the
		// miscompile the digest exists to catch, and there is no reason to let a
		// configuration produce it (issue #246 §6.3).
		programAddressing: options.programAddressing,
	};
}

function assertBooleanOption(options, key) {
	if (options[key] !== undefined && typeof options[key] !== 'boolean') {
		throw new TypeError(`@octanejs/rspack-plugin: \`${key}\` must be a boolean.`);
	}
}

function normalizeParallelOption(value) {
	if (value === undefined || typeof value === 'boolean') return value;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `parallel` must be a boolean or an options object.',
		);
	}
	for (const key of Object.keys(value)) {
		if (key !== 'maxWorkers') {
			throw new TypeError(`@octanejs/rspack-plugin: unknown \`parallel.${key}\` option.`);
		}
	}
	if (
		value.maxWorkers !== undefined &&
		(!Number.isSafeInteger(value.maxWorkers) || value.maxWorkers < 1)
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `parallel.maxWorkers` must be a positive integer.',
		);
	}
	return Object.freeze(value.maxWorkers === undefined ? {} : { maxWorkers: value.maxWorkers });
}

function normalizeOptions(value, plugin) {
	const options = value ?? {};
	if (typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('@octanejs/rspack-plugin: options must be an object.');
	}
	const allowed = plugin ? PLUGIN_OPTION_KEYS : LOADER_OPTION_KEYS;
	for (const key of Object.keys(options)) {
		if (!allowed.has(key)) {
			throw new TypeError(`@octanejs/rspack-plugin: unknown option \`${key}\`.`);
		}
	}
	if (options.root !== undefined && typeof options.root !== 'string') {
		throw new TypeError('@octanejs/rspack-plugin: `root` must be a path string.');
	}
	if (plugin) normalizeRuntimeRequest(options.runtime);
	if (plugin) normalizeRuntimeRequest(options.dataWorker, 'dataWorker');
	if (plugin) normalizeRuntimeRequest(options.dataClient, 'dataClient');
	if (plugin && options.dataClient !== undefined && options.dataWorker !== undefined) {
		throw new TypeError('@octanejs/rspack-plugin: pass `dataClient` or `dataWorker`, not both.');
	}
	if (options.sharedWorkerHost !== undefined && options.sharedWorkerHost !== 'dataWorker') {
		throw new TypeError("@octanejs/rspack-plugin: `sharedWorkerHost` must be 'dataWorker'.");
	}
	if (
		plugin &&
		options.sharedWorkerHost !== undefined &&
		options.dataWorker === undefined &&
		options.dataClient === undefined
	) {
		throw new TypeError(
			"@octanejs/rspack-plugin: `sharedWorkerHost: 'dataWorker'` needs `dataWorker` or `dataClient`.",
		);
	}
	if (
		plugin &&
		options.routes !== undefined &&
		typeof options.routes !== 'boolean' &&
		(options.routes === null || typeof options.routes !== 'object' || Array.isArray(options.routes))
	) {
		throw new TypeError('@octanejs/rspack-plugin: `routes` must be a boolean or { dir?, out? }.');
	}
	if (plugin && options.dataClient !== undefined && options.data === false) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `dataClient` needs the generated `octane/data/manifest`; drop `data: false`.',
		);
	}
	if (plugin && options.data !== undefined && typeof options.data !== 'boolean') {
		throw new TypeError('@octanejs/rspack-plugin: `data` must be a boolean when provided.');
	}
	if (
		plugin &&
		options.clientBuildMode !== undefined &&
		options.clientBuildMode !== 'production' &&
		options.clientBuildMode !== 'development'
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `clientBuildMode` must be "production" or "development".',
		);
	}
	if (
		options.environment !== undefined &&
		options.environment !== 'client' &&
		options.environment !== 'server'
	) {
		throw new TypeError('@octanejs/rspack-plugin: `environment` must be "client" or "server".');
	}
	assertBooleanOption(options, 'hmr');
	assertBooleanOption(options, 'dev');
	assertBooleanOption(options, 'profile');
	assertBooleanOption(options, 'strong');
	assertBooleanOption(options, 'requireDirective');
	assertBooleanOption(options, 'crossOriginWorkerHost');
	if (
		options.exclude !== undefined &&
		(!Array.isArray(options.exclude) || options.exclude.some((entry) => typeof entry !== 'string'))
	) {
		throw new TypeError('@octanejs/rspack-plugin: `exclude` must be an array of path strings.');
	}
	if (plugin) assertBooleanOption(options, 'transpile');
	if (options.textTypes !== undefined) {
		if (
			options.textTypes === null ||
			typeof options.textTypes !== 'object' ||
			Array.isArray(options.textTypes) ||
			Object.keys(options.textTypes).some((key) => key !== 'tsconfig') ||
			typeof options.textTypes.tsconfig !== 'string' ||
			options.textTypes.tsconfig.trim() !== options.textTypes.tsconfig ||
			!options.textTypes.tsconfig
		) {
			throw new TypeError(
				'@octanejs/rspack-plugin: `textTypes` must be an object with a non-empty `tsconfig` path.',
			);
		}
	}
	if (
		plugin &&
		options.cssModuleConstants !== undefined &&
		typeof options.cssModuleConstants !== 'boolean' &&
		typeof options.cssModuleConstants !== 'function'
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `cssModuleConstants` must be a boolean or a provider function.',
		);
	}
	const parallel = plugin ? normalizeParallelOption(options.parallel) : undefined;
	const renderers =
		options.renderers === undefined ? undefined : normalizeRendererConfig(options.renderers);
	const universalRuntime = normalizeUniversalRuntime(options.universalRuntime);
	const mainThreadProgramBackend = normalizeMainThreadProgramBackend(
		options.mainThreadProgramBackend,
		'mainThreadProgramBackend',
	);
	assertBooleanOption(options, 'programAddressing');
	const layerSpecializations = normalizeLayerSpecializations(options.layerSpecializations);

	const normalized = {
		...(options.root === undefined ? null : { root: options.root }),
		...(options.environment === undefined ? null : { environment: options.environment }),
		...(options.hmr === undefined ? null : { hmr: options.hmr }),
		...(options.dev === undefined ? null : { dev: options.dev }),
		...(options.profile === undefined ? null : { profile: options.profile }),
		...(options.strong === undefined ? null : { strong: options.strong }),
		...(options.strongDependencies === undefined
			? null
			: { strongDependencies: options.strongDependencies }),
		...(options.knownAttributeSpreads === undefined
			? null
			: { knownAttributeSpreads: options.knownAttributeSpreads }),
		...(options.exclude === undefined ? null : { exclude: [...options.exclude] }),
		...(renderers === undefined ? null : { renderers }),
		...(universalRuntime === undefined ? null : { universalRuntime }),
		...(mainThreadProgramBackend === undefined ? null : { mainThreadProgramBackend }),
		...(options.programAddressing === undefined
			? null
			: { programAddressing: options.programAddressing }),
		...(layerSpecializations === undefined ? null : { layerSpecializations }),
		...(options.requireDirective === undefined
			? null
			: { requireDirective: options.requireDirective }),
		...(options.textTypes === undefined
			? null
			: { textTypes: Object.freeze({ tsconfig: options.textTypes.tsconfig }) }),
		...(options.crossOriginWorkerHost === undefined
			? null
			: { crossOriginWorkerHost: options.crossOriginWorkerHost }),
		...(options.sharedWorkerHost === undefined
			? null
			: { sharedWorkerHost: options.sharedWorkerHost }),
		...(plugin && parallel !== undefined ? { parallel } : null),
		...(plugin && options.clientBuildMode !== undefined
			? { clientBuildMode: options.clientBuildMode }
			: null),
		...(plugin && options.transpile !== undefined ? { transpile: options.transpile } : null),
		...(plugin && options.runtime !== undefined ? { runtime: options.runtime } : null),
		...(plugin && options.dataWorker !== undefined ? { dataWorker: options.dataWorker } : null),
		...(plugin && options.dataClient !== undefined ? { dataClient: options.dataClient } : null),
		...(plugin && options.data !== undefined ? { data: options.data } : null),
		...(plugin && options.routes !== undefined ? { routes: options.routes } : null),
		...(plugin && options.cssModuleConstants !== undefined
			? { cssModuleConstants: options.cssModuleConstants }
			: null),
	};
	if (normalized.exclude) Object.freeze(normalized.exclude);
	return Object.freeze(normalized);
}

export function normalizeLoaderOptions(value) {
	return normalizeOptions(value, false);
}

export function normalizePluginOptions(value) {
	return normalizeOptions(value, true);
}

function sourceSiteValid(site) {
	return (
		site !== null &&
		typeof site === 'object' &&
		typeof site.name === 'string' &&
		site.name.length > 0 &&
		Number.isSafeInteger(site.line) &&
		site.line >= 0 &&
		Number.isSafeInteger(site.column) &&
		site.column >= 0
	);
}

function sourcePositionValid(site) {
	return (
		site !== null &&
		typeof site === 'object' &&
		Number.isSafeInteger(site.line) &&
		site.line >= 0 &&
		Number.isSafeInteger(site.column) &&
		site.column >= 0
	);
}

const LYNX_BLOCK_OPAQUE_RUNTIME_ACCESS_NAMES = new Set([
	'commonjs-require',
	'dynamic-import',
	'export-all',
	'import-equals',
	'namespace-export',
	'unknown-export',
]);

function lynxBlockSemanticRequirementsValid(requirements) {
	return (
		requirements !== null &&
		typeof requirements === 'object' &&
		requirements.version === 1 &&
		Array.isArray(requirements.runtimeUses) &&
		requirements.runtimeUses.every(sourceSiteValid) &&
		Array.isArray(requirements.runtimeExports) &&
		requirements.runtimeExports.every(sourceSiteValid) &&
		Array.isArray(requirements.opaqueRuntimeAccesses) &&
		requirements.opaqueRuntimeAccesses.every(
			(site) => sourceSiteValid(site) && LYNX_BLOCK_OPAQUE_RUNTIME_ACCESS_NAMES.has(site.name),
		) &&
		Array.isArray(requirements.components) &&
		requirements.components.every(
			(component) =>
				sourceSiteValid(component) &&
				(component.exportKind === null ||
					component.exportKind === 'named' ||
					component.exportKind === 'default') &&
				Array.isArray(component.hooks) &&
				component.hooks.every(sourceSiteValid),
		)
	);
}

function lynxBlockKeyedRowRequirementValid(row) {
	if (row === null || typeof row !== 'object') return false;
	if (row.kind === 'local-component') {
		return (
			typeof row.name === 'string' &&
			row.name.length > 0 &&
			Array.isArray(row.hooks) &&
			row.hooks.every(sourceSiteValid)
		);
	}
	if (row.kind === 'external-component' || row.kind === 'inline-host') {
		return typeof row.name === 'string' && row.name.length > 0;
	}
	return (row.kind === 'dynamic-component' || row.kind === 'unknown') && row.name === null;
}

function lynxBlockFeatureRequirementsValid(requirements) {
	return (
		requirements !== null &&
		typeof requirements === 'object' &&
		requirements.version === 2 &&
		Array.isArray(requirements.threadFunctions) &&
		requirements.threadFunctions.every(
			(site) =>
				sourcePositionValid(site) &&
				(site.kind === 'background' || site.kind === 'main-thread') &&
				typeof site.id === 'string' &&
				site.id.length > 0 &&
				Array.isArray(site.captures) &&
				site.captures.every((capture) => typeof capture === 'string' && capture.length > 0),
		) &&
		Array.isArray(requirements.mainThreadProps) &&
		requirements.mainThreadProps.every(
			(site) => sourceSiteValid(site) && site.name.startsWith('main-thread:'),
		) &&
		Array.isArray(requirements.templateFeatures) &&
		requirements.templateFeatures.every(
			(feature) =>
				sourcePositionValid(feature) &&
				LYNX_BLOCK_TEMPLATE_FEATURE_KINDS.has(feature.kind) &&
				(feature.kind === 'local-component' || feature.kind === 'inline-render-prop'
					? typeof feature.name === 'string' && feature.name.length > 0
					: feature.kind === 'component'
						? feature.name === null || (typeof feature.name === 'string' && feature.name.length > 0)
						: feature.kind === 'host-ref' || feature.kind === 'program-root-event'
							? typeof feature.name === 'string' && feature.name.length > 0
							: feature.kind === 'native-list'
								? feature.name === 'list' || feature.name === 'list-item'
								: feature.name === null),
		) &&
		Array.isArray(requirements.keyedRanges) &&
		requirements.keyedRanges.every(
			(range) =>
				sourcePositionValid(range) &&
				typeof range.empty === 'boolean' &&
				typeof range.nested === 'boolean' &&
				typeof range.lastChild === 'boolean' &&
				lynxBlockKeyedRowRequirementValid(range.row),
		)
	);
}

/** Read the serializable metadata attached to an Octane-transformed module. */
export function getOctaneRspackBuildInfo(module) {
	const value = module?.buildInfo?.octane;
	const nestedReferenceValid =
		value?.clientReference !== null &&
		typeof value?.clientReference === 'object' &&
		typeof value.clientReference.id === 'string' &&
		typeof value.clientReference.moduleId === 'string' &&
		typeof value.clientReference.renderer === 'string';
	const universalRuntimeValid =
		value?.universalRuntime !== null &&
		typeof value?.universalRuntime === 'object' &&
		typeof value.universalRuntime.runtime === 'string' &&
		(value.universalRuntime.thread === 'background' ||
			value.universalRuntime.thread === 'main-thread');
	const mainThreadProgramCoverageValid =
		value?.mainThreadProgramCoverage !== null &&
		typeof value?.mainThreadProgramCoverage === 'object' &&
		Number.isSafeInteger(value.mainThreadProgramCoverage.total) &&
		value.mainThreadProgramCoverage.total >= 0 &&
		Number.isSafeInteger(value.mainThreadProgramCoverage.addressed) &&
		value.mainThreadProgramCoverage.addressed >= 0 &&
		value.mainThreadProgramCoverage.addressed <= value.mainThreadProgramCoverage.total;
	const lynxElementTemplateCoverageValid =
		value?.lynxElementTemplateCoverage !== null &&
		typeof value?.lynxElementTemplateCoverage === 'object' &&
		Number.isSafeInteger(value.lynxElementTemplateCoverage.total) &&
		value.lynxElementTemplateCoverage.total >= 0 &&
		Number.isSafeInteger(value.lynxElementTemplateCoverage.lowered) &&
		value.lynxElementTemplateCoverage.lowered >= 0 &&
		value.lynxElementTemplateCoverage.lowered <= value.lynxElementTemplateCoverage.total &&
		Number.isSafeInteger(value.lynxElementTemplateCoverage.visibilitySlots) &&
		value.lynxElementTemplateCoverage.visibilitySlots >= 0 &&
		value.lynxElementTemplateCoverage.visibilitySlots <= value.lynxElementTemplateCoverage.lowered;
	const lynxElementTemplatesValid =
		Array.isArray(value?.lynxElementTemplates) &&
		value.lynxElementTemplates.every(
			(template) =>
				template !== null &&
				typeof template === 'object' &&
				typeof template.templateId === 'string' &&
				template.templateId.length > 0 &&
				template.compiledTemplate !== null &&
				typeof template.compiledTemplate === 'object' &&
				!Array.isArray(template.compiledTemplate) &&
				typeof template.sourceFile === 'string' &&
				template.sourceFile.length > 0,
		);
	if (
		value &&
		typeof value === 'object' &&
		typeof value.canonicalId === 'string' &&
		(value.transformKind === 'compile' ||
			value.transformKind === 'slots' ||
			value.transformKind === 'client-only-stub' ||
			value.transformKind === 'server-stubs') &&
		typeof value.serverRpc === 'boolean' &&
		(value.resourceQuery === undefined || typeof value.resourceQuery === 'string') &&
		(value.independentWidgets === undefined || Array.isArray(value.independentWidgets)) &&
		(value.clientReference === undefined || nestedReferenceValid) &&
		(value.universalRuntime === undefined || universalRuntimeValid) &&
		(value.mainThreadProgramCoverage === undefined ||
			(value.transformKind === 'compile' &&
				universalRuntimeValid &&
				mainThreadProgramCoverageValid)) &&
		(value.lynxElementTemplateCoverage === undefined ||
			(value.transformKind === 'compile' &&
				universalRuntimeValid &&
				value.universalRuntime.runtime === 'lynx' &&
				value.universalRuntime.thread === 'main-thread' &&
				lynxElementTemplateCoverageValid)) &&
		(value.lynxElementTemplates === undefined ||
			(value.transformKind === 'compile' &&
				universalRuntimeValid &&
				value.universalRuntime.runtime === 'lynx' &&
				value.universalRuntime.thread === 'main-thread' &&
				lynxElementTemplatesValid)) &&
		(value.lynxElementTemplateCoverage === undefined) ===
			(value.lynxElementTemplates === undefined) &&
		(value.lynxBlockSemanticRequirements === undefined ||
			(value.transformKind === 'compile' &&
				universalRuntimeValid &&
				value.universalRuntime.runtime === 'lynx' &&
				lynxBlockSemanticRequirementsValid(value.lynxBlockSemanticRequirements))) &&
		(value.lynxBlockFeatureRequirements === undefined ||
			(value.transformKind === 'compile' &&
				universalRuntimeValid &&
				value.universalRuntime.runtime === 'lynx' &&
				lynxBlockFeatureRequirementsValid(value.lynxBlockFeatureRequirements)))
	) {
		return value;
	}
	return null;
}
