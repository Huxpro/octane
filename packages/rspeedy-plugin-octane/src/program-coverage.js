import {
	getOctaneRspackBuildInfo,
	setOctaneRspackModuleCompilerOptions,
} from '@octanejs/rspack-plugin';
import { lynxBlockRspeedyBackgroundRenderers } from '@octanejs/lynx/config';

import { installLynxBackgroundCoreReplacement } from './background-core.js';
import { installLynxBlockComponentFeatureReplacement } from './block-component-features.js';
import { installLynxCompiledProgramFeatureReplacement } from './compiled-program-features.js';
import { installLynxCompiledProgramHostRefFeatureReplacement } from './compiled-program-host-ref-feature.js';
import { installLynxCompiledProgramNativeListFeatureReplacement } from './compiled-program-native-list-feature.js';
import { installLynxApplicationSelectionReplacement } from './application-selection.js';
import {
	FLAT_KEYED_ELEMENT_TEMPLATE_MAIN_THREAD_PROGRAM_BACKEND,
	FLAT_KEYED_MAIN_THREAD_PROGRAM_BACKEND,
} from './program-backends.js';
import { formatLynxSelectionFallbackWarning } from './selection-warning.js';

export const LYNX_PROGRAM_COVERAGE_ASSET_INFO = 'octane:lynx-program-coverage';
export const LYNX_PROGRAM_COVERAGE_VERSION = 1;
export const LYNX_BLOCK_SEMANTIC_REQUIREMENTS_ASSET_INFO =
	'octane:lynx-block-semantic-requirements';
export const LYNX_BLOCK_SEMANTIC_REQUIREMENTS_VERSION = 1;
export const LYNX_BLOCK_FEATURE_REQUIREMENTS_ASSET_INFO = 'octane:lynx-block-feature-requirements';
export const LYNX_BLOCK_FEATURE_REQUIREMENTS_VERSION = 2;
export const LYNX_BLOCK_SELECTION_ASSET_INFO = 'octane:lynx-block-selection';
export const LYNX_BLOCK_SELECTION_VERSION = 1;
export const LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO = 'octane:lynx-background-core-selection';
export const LYNX_BACKGROUND_CORE_SELECTION_VERSION = 1;
export const LYNX_APPLICATION_SELECTION_ASSET_INFO = 'octane:lynx-application-selection';
export const LYNX_APPLICATION_SELECTION_VERSION = 2;
export const LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_ASSET_INFO =
	'octane:lynx-block-component-feature-selection';
export const LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_VERSION = 2;
export const LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO =
	'octane:lynx-compiled-program-feature-selection';
export const LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_VERSION = 1;
export const LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_ASSET_INFO =
	'octane:lynx-compiled-program-host-ref-feature-selection';
export const LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_VERSION = 1;
export const LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_ASSET_INFO =
	'octane:lynx-compiled-program-native-list-feature-selection';
export const LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_VERSION = 1;
export const LYNX_BLOCK_SUPPORT_MATRIX_VERSION = 28;
export const LYNX_BLOCK_SUPPORT_MATRIX = Object.freeze({
	version: LYNX_BLOCK_SUPPORT_MATRIX_VERSION,
	// Each name has an independent assertion through the Block component path.
	// Expanding this list is a semantic change, not a discovery heuristic.
	runtimeNames: Object.freeze([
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
	]),
	threadFunctions: Object.freeze(['background', 'main-thread']),
	mainThreadProps: true,
	templateFeatures: Object.freeze([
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
	]),
	keyedRanges: Object.freeze({
		empty: true,
		nested: true,
		siblings: true,
		lastChild: true,
		nonTail: true,
		rowKinds: Object.freeze(['inline-host', 'local-component']),
		rowHooks: true,
	}),
});
const MAIN_THREAD_ASSET = /main-thread(?:\.[A-Fa-f0-9]+)?\.js$/;
const LYNX_BACKGROUND_LAYER = 'octane:background';
const LYNX_BLOCK_RUNTIME_NAMES = new Set(LYNX_BLOCK_SUPPORT_MATRIX.runtimeNames);
const LYNX_BLOCK_RANGE_ROW_KINDS = new Set(LYNX_BLOCK_SUPPORT_MATRIX.keyedRanges.rowKinds);
const LYNX_BLOCK_TEMPLATE_FEATURES = new Set(LYNX_BLOCK_SUPPORT_MATRIX.templateFeatures);

function dependencyRequest(dependency) {
	return typeof dependency?.request === 'string' ? dependency.request : null;
}

function activeConnection(connection) {
	return (
		typeof connection?.getActiveState !== 'function' ||
		connection.getActiveState(undefined) !== false
	);
}

function oneShotProduction(compiler) {
	return (
		compiler.options.mode === 'production' && compiler.watchMode !== true && !compiler.options.watch
	);
}

function moduleResource(module) {
	const resource = module?.nameForCondition?.();
	return typeof resource === 'string' ? resource.replaceAll('\\', '/') : null;
}

function isLynxBackgroundRoot(module) {
	if (module?.layer !== LYNX_BACKGROUND_LAYER) return false;
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/packages/lynx/src/root.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/root.ts'))
	);
}

function isLynxBlockComponent(module) {
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/packages/lynx/src/core/block-component.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/block-component.ts'))
	);
}

function isLynxCompiledProgramFeatureOwner(module) {
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/packages/lynx/src/root.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/root.ts') ||
			resource.endsWith('/packages/lynx/src/core/compiled-program-block-transport.ts') ||
			resource.includes(
				'/node_modules/@octanejs/lynx/src/core/compiled-program-block-transport.ts',
			) ||
			resource.endsWith('/packages/lynx/src/core/host-props.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/host-props.ts') ||
			resource.endsWith('/packages/lynx/src/renderer.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/renderer.ts') ||
			resource.endsWith('/packages/lynx/src/core/transport.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/transport.ts') ||
			resource.endsWith('/packages/lynx/src/core/compiled-program-product-receiver.ts') ||
			resource.includes(
				'/node_modules/@octanejs/lynx/src/core/compiled-program-product-receiver.ts',
			) ||
			resource.endsWith('/packages/lynx/src/core/compiled-program-transport.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/compiled-program-transport.ts'))
	);
}

function isLynxCompiledProgramNativeListFeatureOwner(module) {
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/packages/lynx/src/core/compiled-program-first-screen.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/compiled-program-first-screen.ts') ||
			resource.endsWith('/packages/lynx/src/core/compiled-program-store.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/compiled-program-store.ts') ||
			resource.endsWith('/packages/lynx/src/core/papi.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/papi.ts'))
	);
}

function isLynxCompiledProgramHostRefFeatureOwner(module) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	return [
		'/packages/lynx/src/root.ts',
		'/packages/lynx/src/core/block-component.ts',
		'/packages/lynx/src/core/block-core.ts',
		'/packages/lynx/src/core/block-delta-producer.ts',
		'/packages/lynx/src/core/block-root.ts',
		'/packages/lynx/src/core/client-driver.compiled-program.ts',
		'/packages/lynx/src/core/compiled-program-block-transport.ts',
		'/packages/lynx/src/core/compiled-program-controller.ts',
		'/packages/lynx/src/core/delta-protocol.ts',
		'/packages/lynx/src/core/compiled-program-frame.ts',
		'/packages/lynx/src/core/compiled-program-store.ts',
		'/packages/lynx/src/core/compiled-program-transport.ts',
		'/packages/lynx/src/core/compiled-program-wire.ts',
		'/packages/lynx/src/core/compiler-program.ts',
		'/packages/lynx/src/core/papi.ts',
	].some(
		(suffix) =>
			resource.endsWith(suffix) ||
			resource.includes(
				`/node_modules/@octanejs/lynx/src${suffix.slice('/packages/lynx/src'.length)}`,
			),
	);
}

function isLynxCompiledProgramHostRefFeature(module, selected) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	return selected === 'no-host-refs'
		? resource.endsWith('/compiled-program-host-ref-feature.no-host-refs.ts')
		: resource.endsWith('/compiled-program-host-ref-feature.ts');
}

function verifyCompiledProgramHostRefFeatureSelection(compilation, owners, selected) {
	if (selected === 'no-host-refs' && owners.length === 0) {
		throw new Error(
			'@octanejs/rspeedy-plugin: compiled-program application disappeared during host-ref specialization.',
		);
	}
	for (const owner of owners) {
		const featureConnections = [...compilation.moduleGraph.getOutgoingConnections(owner)].filter(
			(connection) =>
				activeConnection(connection) &&
				connection.module != null &&
				(isLynxCompiledProgramHostRefFeature(connection.module, 'full') ||
					isLynxCompiledProgramHostRefFeature(connection.module, 'no-host-refs')),
		);
		if (featureConnections.length === 0) continue;
		if (
			!featureConnections.some((connection) =>
				isLynxCompiledProgramHostRefFeature(connection.module, selected),
			)
		) {
			throw new Error(
				`@octanejs/rspeedy-plugin: compiled-program host-ref owner ${moduleResource(owner)} did not resolve the selected ${selected} module.`,
			);
		}
	}
}

function isLynxCompiledProgramNativeListFeature(module, selected) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	return selected === 'no-native-list'
		? resource.endsWith('/compiled-program-native-list-feature.no-native-list.ts')
		: resource.endsWith('/compiled-program-native-list-feature.ts');
}

function verifyCompiledProgramNativeListFeatureSelection(compilation, owners, selected) {
	if (selected === 'no-native-list' && owners.length === 0) {
		throw new Error(
			'@octanejs/rspeedy-plugin: compiled-program store disappeared during native-list specialization.',
		);
	}
	for (const owner of owners) {
		const featureConnections = [...compilation.moduleGraph.getOutgoingConnections(owner)].filter(
			(connection) =>
				activeConnection(connection) &&
				connection.module != null &&
				(isLynxCompiledProgramNativeListFeature(connection.module, 'full') ||
					isLynxCompiledProgramNativeListFeature(connection.module, 'no-native-list')),
		);
		if (featureConnections.length === 0) continue;
		const resolved = featureConnections.some((connection) =>
			isLynxCompiledProgramNativeListFeature(connection.module, selected),
		);
		if (!resolved) {
			throw new Error(
				`@octanejs/rspeedy-plugin: compiled-program store did not resolve the selected ${selected} native-list feature module.`,
			);
		}
	}
}

function isLynxCompiledProgramFeatures(module, selected) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	return selected === 'no-thread-functions'
		? resource.endsWith('/background-thread-function-feature.no-thread-functions.ts') ||
				resource.endsWith('/compiled-program-features.no-thread-functions.ts') ||
				resource.endsWith('/host-props-main-thread-feature.no-thread-functions.ts') ||
				resource.endsWith('/renderer-thread-function-feature.no-thread-functions.ts') ||
				resource.endsWith('/transport-thread-function-feature.no-thread-functions.ts')
		: resource.endsWith('/background-thread-function-feature.ts') ||
				resource.endsWith('/compiled-program-features.ts') ||
				resource.endsWith('/host-props-main-thread-feature.ts') ||
				resource.endsWith('/renderer-thread-function-feature.ts') ||
				resource.endsWith('/transport-thread-function-feature.ts');
}

function verifyCompiledProgramFeatureSelection(compilation, owners, selected) {
	if (selected === 'no-thread-functions' && owners.length === 0) {
		throw new Error(
			'@octanejs/rspeedy-plugin: compact application disappeared during feature specialization.',
		);
	}
	for (const owner of owners) {
		const featureConnections = [...compilation.moduleGraph.getOutgoingConnections(owner)].filter(
			(connection) =>
				activeConnection(connection) &&
				connection.module != null &&
				(isLynxCompiledProgramFeatures(connection.module, 'full') ||
					isLynxCompiledProgramFeatures(connection.module, 'no-thread-functions')),
		);
		// An unused re-export facade may remain in the module set after its feature
		// edge was tree-shaken. It carries neither implementation and needs no
		// replacement verification.
		if (featureConnections.length === 0) continue;
		const resolved = featureConnections.some((connection) =>
			isLynxCompiledProgramFeatures(connection.module, selected),
		);
		if (!resolved) {
			throw new Error(
				`@octanejs/rspeedy-plugin: compact application feature owner ${moduleResource(owner)} did not resolve the selected ${selected} module.`,
			);
		}
	}
}

function isLynxBlockComponentFeatures(module, selected) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	return selected === 'full'
		? resource.endsWith('/block-component-features.ts')
		: resource.endsWith(`/block-component-features.${selected}.ts`);
}

function verifyBlockComponentFeatureSelection(compilation, components, selected) {
	if (selected !== 'full' && components.length === 0) {
		throw new Error(
			'@octanejs/rspeedy-plugin: Block component lowering disappeared during feature specialization.',
		);
	}
	for (const component of components) {
		const resolved = [...compilation.moduleGraph.getOutgoingConnections(component)].some(
			(connection) =>
				activeConnection(connection) &&
				connection.module != null &&
				isLynxBlockComponentFeatures(connection.module, selected),
		);
		if (!resolved) {
			throw new Error(
				`@octanejs/rspeedy-plugin: Block component lowering did not resolve the selected ${selected} feature module.`,
			);
		}
	}
}

function isLynxApplicationSelectionOwner(module) {
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/packages/lynx/src/root.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/root.ts') ||
			resource.endsWith('/packages/lynx/src/main-renderer-product.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/main-renderer-product.ts') ||
			resource.endsWith('/packages/lynx/src/main-thread-product-application.ts') ||
			resource.includes('/node_modules/@octanejs/lynx/src/main-thread-product-application.ts'))
	);
}

function isApplicationSelection(module, selected) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	if (selected === 'compiled-program-element-template') {
		return (
			resource.endsWith('/application-selection.compiled-program.ts') ||
			resource.endsWith('/main-thread-application-selection.element-template.ts') ||
			resource.endsWith('/first-screen.compiled-program.ts') ||
			resource.endsWith('/client-driver.compiled-program.ts') ||
			resource.endsWith('/main-renderer-selection.compiled-program.ts')
		);
	}
	return selected === 'compiled-program'
		? resource.endsWith('/application-selection.compiled-program.ts') ||
				resource.endsWith('/main-thread-application-selection.compiled-program.ts') ||
				resource.endsWith('/first-screen.compiled-program.ts') ||
				resource.endsWith('/client-driver.compiled-program.ts') ||
				resource.endsWith('/main-renderer-selection.compiled-program.ts')
		: resource.endsWith('/application-selection.ts') ||
				resource.endsWith('/main-thread-application-selection.ts') ||
				resource.endsWith('/first-screen.ts') ||
				resource.endsWith('/client-driver.ts') ||
				resource.endsWith('/main-renderer-selection.ts');
}

function isLynxFirstScreenFacade(module) {
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/first-screen.ts') ||
			resource.endsWith('/first-screen.compiled-program.ts')) &&
		(resource.includes('/packages/lynx/src/') ||
			resource.includes('/node_modules/@octanejs/lynx/src/'))
	);
}

function importsLynxFirstScreenFacade(compilation, module) {
	return [...compilation.moduleGraph.getOutgoingConnections(module)].some(
		(connection) =>
			activeConnection(connection) &&
			connection.dependency?.request === '@octanejs/lynx/first-screen' &&
			connection.module != null &&
			isLynxFirstScreenFacade(connection.module),
	);
}

function isLynxClientDriver(module) {
	const resource = moduleResource(module);
	return (
		resource !== null &&
		(resource.endsWith('/client-driver.ts') ||
			resource.endsWith('/client-driver.compiled-program.ts')) &&
		(resource.includes('/packages/lynx/src/core/') ||
			resource.includes('/node_modules/@octanejs/lynx/src/core/'))
	);
}

function importsLynxClientDriver(compilation, module) {
	return [...compilation.moduleGraph.getOutgoingConnections(module)].some(
		(connection) =>
			activeConnection(connection) &&
			connection.module != null &&
			isLynxClientDriver(connection.module),
	);
}

function collectApplicationSelectionOwners(compilation) {
	return [...compilation.modules].filter(
		(module) =>
			isLynxApplicationSelectionOwner(module) ||
			importsLynxFirstScreenFacade(compilation, module) ||
			importsLynxClientDriver(compilation, module),
	);
}

function dependencyIds(dependency) {
	return Array.isArray(dependency?.ids)
		? dependency.ids.filter((id) => typeof id === 'string')
		: [];
}

/**
 * Prove that the compact product owns only the package singleton root.
 *
 * Rspack does not expose used-export state safely during `finishMake`, when
 * this plugin must make and rebuild the source-selection seam. Its active ESM
 * dependency edges do retain the exact imported/re-exported identifiers. Walk
 * those edges through re-export facades and fail closed for an explicit root
 * factory or an opaque import whose identifier set cannot be proved.
 */
function collectExplicitRootReasons(compilation, backgroundRoots) {
	const reasons = [];
	const pending = [...backgroundRoots];
	const seen = new Set();
	const reported = new Set();
	const report = (code, module) => {
		const resource = moduleResource(module);
		const key = `${code}:${resource ?? '<entry>'}`;
		if (reported.has(key)) return;
		reported.add(key);
		reasons.push(reason(code, { module: resource }));
	};
	while (pending.length !== 0) {
		const target = pending.pop();
		if (seen.has(target)) continue;
		seen.add(target);
		const byOrigin = new Map();
		for (const connection of compilation.moduleGraph.getIncomingConnections(target)) {
			if (!activeConnection(connection)) continue;
			const origin = connection.originModule ?? null;
			let connections = byOrigin.get(origin);
			if (connections === undefined) {
				connections = [];
				byOrigin.set(origin, connections);
			}
			connections.push(connection);
		}
		for (const [origin, connections] of byOrigin) {
			const exports = connections.filter((connection) =>
				String(connection.dependency?.type ?? '').includes('export import'),
			);
			const imports = connections.filter(
				(connection) =>
					String(connection.dependency?.type ?? '').includes('import') &&
					!String(connection.dependency?.type ?? '').includes('export import'),
			);
			const ids = connections.flatMap((connection) => dependencyIds(connection.dependency));
			if (exports.length !== 0 && origin !== null) {
				if (ids.includes('createLynxRoot') || ids.length === 0) pending.push(origin);
			}
			if (imports.length !== 0) {
				if (ids.includes('createLynxRoot')) {
					report('explicit-root-requires-general-application', origin);
				} else if (ids.length === 0) {
					report('opaque-root-import-requires-general-application', origin);
				}
			} else if (exports.length === 0) {
				report('opaque-root-import-requires-general-application', origin);
			}
		}
	}
	return reasons;
}

function verifyApplicationSelection(compilation, owners, selected) {
	if (selected !== 'general' && owners.length === 0) {
		throw new Error(
			'@octanejs/rspeedy-plugin: compiled-program application owners disappeared during specialization.',
		);
	}
	for (const owner of owners) {
		const resolved = [...compilation.moduleGraph.getOutgoingConnections(owner)].some(
			(connection) =>
				activeConnection(connection) &&
				connection.module != null &&
				isApplicationSelection(connection.module, selected),
		);
		if (!resolved) {
			throw new Error(
				`@octanejs/rspeedy-plugin: application owner ${moduleResource(owner) ?? '<unknown>'} did not resolve the selected ${selected} module.`,
			);
		}
	}
}

function isBackgroundCoreSelection(module, selectedCore) {
	const resource = moduleResource(module);
	if (resource === null) return false;
	return selectedCore === 'block'
		? resource.endsWith('/background-core-selection.block.ts')
		: resource.endsWith('/background-core-selection.ts');
}

function verifyBackgroundCoreSelection(compilation, roots, selectedCore) {
	if (selectedCore === 'block' && roots.length === 0) {
		throw new Error(
			'@octanejs/rspeedy-plugin: background root disappeared during Block specialization.',
		);
	}
	for (const root of roots) {
		const selected = [...compilation.moduleGraph.getOutgoingConnections(root)].some(
			(connection) =>
				activeConnection(connection) &&
				connection.module != null &&
				isBackgroundCoreSelection(connection.module, selectedCore),
		);
		if (!selected) {
			throw new Error(
				`@octanejs/rspeedy-plugin: background root did not resolve the selected ${selectedCore} core module.`,
			);
		}
	}
}

function orderLynxRebuilds(compilation, modules) {
	const selected = new Set(modules);
	const visiting = new Set();
	const visited = new Set();
	const ordered = [];
	const visit = (module) => {
		if (visited.has(module) || visiting.has(module)) return;
		visiting.add(module);
		for (const connection of compilation.moduleGraph.getOutgoingConnections(module)) {
			if (!activeConnection(connection) || !selected.has(connection.module)) continue;
			visit(connection.module);
		}
		visiting.delete(module);
		visited.add(module);
		ordered.push(module);
	};
	for (const module of [...modules].sort((left, right) =>
		(moduleResource(left) ?? '').localeCompare(moduleResource(right) ?? ''),
	)) {
		visit(module);
	}
	return ordered;
}

async function rebuildLynxBackgroundRoots(compilation, roots) {
	// Rebuilding an importer may detach the old dependency module. Rspack then
	// rejects a later rebuild of that stale module (and older versions panic).
	// Rebuild selected dependencies before their importers, and serialize the
	// short build-only list so every module is still resident when visited.
	for (const module of orderLynxRebuilds(compilation, roots)) {
		await new Promise((resolve, reject) => {
			compilation.rebuildModule(module, (error) => (error ? reject(error) : resolve()));
		});
	}
}

const rebuildLynxModules = rebuildLynxBackgroundRoots;

function collectReachableModules(compilation, entryName, authoredRequests) {
	const entry = compilation.entries.get(entryName);
	if (entry === undefined) return { modules: new Set(), missing: [...authoredRequests] };
	const pending = [];
	const found = new Set();
	for (const dependency of entry.dependencies) {
		const request = dependencyRequest(dependency);
		if (request === null || !authoredRequests.has(request)) continue;
		const module = compilation.moduleGraph.getConnection(dependency)?.module;
		if (module === null || module === undefined) continue;
		found.add(request);
		pending.push(module);
	}
	const modules = new Set();
	while (pending.length !== 0) {
		const module = pending.pop();
		if (modules.has(module)) continue;
		modules.add(module);
		for (const connection of compilation.moduleGraph.getOutgoingConnections(module)) {
			if (!activeConnection(connection) || connection.module == null) continue;
			pending.push(connection.module);
		}
	}
	return {
		modules,
		missing: [...authoredRequests].filter((request) => !found.has(request)),
	};
}

function collectApplicationEntryModules(compilation, options) {
	const authoredRequests = new Set(options.authoredRequests);
	return {
		background: collectReachableModules(compilation, options.backgroundEntry, authoredRequests),
		main: collectReachableModules(compilation, options.mainThreadEntry, authoredRequests),
	};
}

/** Background source modules in an already-collected graph that can receive BTS IR. */
function lynxBackgroundCompilerModules(entryModules) {
	return Object.freeze(
		[...entryModules.background.modules].filter((module) => {
			const info = getOctaneRspackBuildInfo(module);
			return (
				info?.transformKind === 'compile' &&
				info.universalRuntime?.runtime === 'lynx' &&
				info.universalRuntime.thread === 'background'
			);
		}),
	);
}

/** Main-thread source modules in an already-collected graph that emit programs. */
function lynxMainThreadCompilerModules(entryModules) {
	return Object.freeze(
		[...entryModules.main.modules].filter((module) => {
			const info = getOctaneRspackBuildInfo(module);
			return (
				info?.transformKind === 'compile' &&
				info.universalRuntime?.runtime === 'lynx' &&
				info.universalRuntime.thread === 'main-thread'
			);
		}),
	);
}

function layerCoverage(modules, thread) {
	const observations = new Map();
	const unavailable = [];
	for (const module of modules) {
		const info = getOctaneRspackBuildInfo(module);
		if (info === null) {
			const raw = module?.buildInfo?.octane;
			if (raw !== undefined) {
				unavailable.push(
					Object.freeze({
						module:
							raw !== null && typeof raw === 'object' && typeof raw.canonicalId === 'string'
								? raw.canonicalId
								: null,
						invalidMetadata: true,
					}),
				);
			}
			continue;
		}
		if (info.transformKind !== 'compile' || info.universalRuntime?.runtime !== 'lynx') continue;
		if (info.universalRuntime.thread !== thread) {
			unavailable.push(
				Object.freeze({ module: info.canonicalId, observedThread: info.universalRuntime.thread }),
			);
			continue;
		}
		if (info.mainThreadProgramCoverage === undefined) {
			unavailable.push(Object.freeze({ module: info.canonicalId }));
			continue;
		}
		let moduleObservations = observations.get(info.canonicalId);
		if (moduleObservations === undefined) {
			moduleObservations = new Map();
			observations.set(info.canonicalId, moduleObservations);
		}
		const value = Object.freeze({
			total: info.mainThreadProgramCoverage.total,
			addressed: info.mainThreadProgramCoverage.addressed,
		});
		moduleObservations.set(`${value.total}:${value.addressed}`, value);
	}
	const coverage = new Map();
	const conflicts = [];
	for (const id of [...observations.keys()].sort()) {
		const values = [...observations.get(id).values()].sort(
			(left, right) => left.total - right.total || left.addressed - right.addressed,
		);
		coverage.set(id, values[0]);
		if (values.length > 1) {
			conflicts.push(Object.freeze({ module: id, observations: Object.freeze(values) }));
		}
	}
	unavailable.sort((left, right) => String(left.module).localeCompare(String(right.module)));
	return { coverage, conflicts, unavailable };
}

function reason(code, details = {}) {
	return Object.freeze({ code, ...details });
}

function cloneSourceSite(site) {
	return Object.freeze({ name: site.name, line: site.line, column: site.column });
}

function cloneSemanticRequirements(requirements) {
	return Object.freeze({
		version: LYNX_BLOCK_SEMANTIC_REQUIREMENTS_VERSION,
		runtimeUses: Object.freeze(requirements.runtimeUses.map(cloneSourceSite)),
		runtimeExports: Object.freeze(requirements.runtimeExports.map(cloneSourceSite)),
		opaqueRuntimeAccesses: Object.freeze(requirements.opaqueRuntimeAccesses.map(cloneSourceSite)),
		components: Object.freeze(
			requirements.components.map((component) =>
				Object.freeze({
					name: component.name,
					exportKind: component.exportKind,
					line: component.line,
					column: component.column,
					hooks: Object.freeze(component.hooks.map(cloneSourceSite)),
				}),
			),
		),
	});
}

function cloneFeatureRequirements(requirements) {
	return Object.freeze({
		version: LYNX_BLOCK_FEATURE_REQUIREMENTS_VERSION,
		threadFunctions: Object.freeze(
			requirements.threadFunctions.map((site) =>
				Object.freeze({
					kind: site.kind,
					id: site.id,
					line: site.line,
					column: site.column,
					captures: Object.freeze([...site.captures]),
				}),
			),
		),
		mainThreadProps: Object.freeze(requirements.mainThreadProps.map(cloneSourceSite)),
		templateFeatures: Object.freeze(
			requirements.templateFeatures.map((feature) =>
				Object.freeze({
					kind: feature.kind,
					name: feature.name,
					line: feature.line,
					column: feature.column,
				}),
			),
		),
		keyedRanges: Object.freeze(
			requirements.keyedRanges.map((range) =>
				Object.freeze({
					line: range.line,
					column: range.column,
					empty: range.empty,
					nested: range.nested,
					lastChild: range.lastChild,
					row: Object.freeze({
						kind: range.row.kind,
						name: range.row.name,
						...(range.row.kind === 'local-component'
							? { hooks: Object.freeze(range.row.hooks.map(cloneSourceSite)) }
							: null),
					}),
				}),
			),
		),
	});
}

function layerSemanticRequirements(modules, thread) {
	const observations = new Map();
	const unavailable = [];
	for (const module of modules) {
		const info = getOctaneRspackBuildInfo(module);
		if (info === null) {
			const raw = module?.buildInfo?.octane;
			if (raw !== undefined) {
				unavailable.push(
					Object.freeze({
						module:
							raw !== null && typeof raw === 'object' && typeof raw.canonicalId === 'string'
								? raw.canonicalId
								: null,
						invalidMetadata: true,
					}),
				);
			}
			continue;
		}
		if (info.transformKind !== 'compile' || info.universalRuntime?.runtime !== 'lynx') continue;
		if (info.universalRuntime.thread !== thread) {
			unavailable.push(
				Object.freeze({ module: info.canonicalId, observedThread: info.universalRuntime.thread }),
			);
			continue;
		}
		if (info.lynxBlockSemanticRequirements === undefined) {
			unavailable.push(Object.freeze({ module: info.canonicalId }));
			continue;
		}
		let moduleObservations = observations.get(info.canonicalId);
		if (moduleObservations === undefined) {
			moduleObservations = new Map();
			observations.set(info.canonicalId, moduleObservations);
		}
		const value = cloneSemanticRequirements(info.lynxBlockSemanticRequirements);
		moduleObservations.set(JSON.stringify(value), value);
	}
	const requirements = new Map();
	const conflicts = [];
	for (const id of [...observations.keys()].sort()) {
		const values = [...observations.get(id).entries()]
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([, value]) => value);
		requirements.set(id, values[0]);
		if (values.length > 1) {
			conflicts.push(Object.freeze({ module: id, observations: Object.freeze(values) }));
		}
	}
	unavailable.sort((left, right) => {
		const leftModule = String(left.module);
		const rightModule = String(right.module);
		return leftModule < rightModule ? -1 : leftModule > rightModule ? 1 : 0;
	});
	return { requirements, conflicts, unavailable };
}

function layerFeatureRequirements(modules, thread) {
	const observations = new Map();
	const unavailable = [];
	for (const module of modules) {
		const info = getOctaneRspackBuildInfo(module);
		if (info === null) {
			const raw = module?.buildInfo?.octane;
			if (raw !== undefined) {
				unavailable.push(
					Object.freeze({
						module:
							raw !== null && typeof raw === 'object' && typeof raw.canonicalId === 'string'
								? raw.canonicalId
								: null,
						invalidMetadata: true,
					}),
				);
			}
			continue;
		}
		if (info.transformKind !== 'compile' || info.universalRuntime?.runtime !== 'lynx') continue;
		if (info.universalRuntime.thread !== thread) {
			unavailable.push(
				Object.freeze({ module: info.canonicalId, observedThread: info.universalRuntime.thread }),
			);
			continue;
		}
		if (info.lynxBlockFeatureRequirements === undefined) {
			unavailable.push(Object.freeze({ module: info.canonicalId }));
			continue;
		}
		let moduleObservations = observations.get(info.canonicalId);
		if (moduleObservations === undefined) {
			moduleObservations = new Map();
			observations.set(info.canonicalId, moduleObservations);
		}
		const value = cloneFeatureRequirements(info.lynxBlockFeatureRequirements);
		moduleObservations.set(JSON.stringify(value), value);
	}
	const requirements = new Map();
	const conflicts = [];
	for (const id of [...observations.keys()].sort()) {
		const values = [...observations.get(id).entries()]
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([, value]) => value);
		requirements.set(id, values[0]);
		if (values.length > 1) {
			conflicts.push(Object.freeze({ module: id, observations: Object.freeze(values) }));
		}
	}
	unavailable.sort((left, right) => String(left.module).localeCompare(String(right.module)));
	return { requirements, conflicts, unavailable };
}

function summarizeSemanticRequirements(modules, thread) {
	const runtimeUses = new Set();
	const runtimeExports = new Set();
	const opaqueRuntimeAccesses = new Set();
	const hooks = new Set();
	for (const module of modules) {
		const requirements = module[thread];
		for (const site of requirements.runtimeUses) runtimeUses.add(site.name);
		for (const site of requirements.runtimeExports) runtimeExports.add(site.name);
		for (const site of requirements.opaqueRuntimeAccesses) opaqueRuntimeAccesses.add(site.name);
		for (const component of requirements.components) {
			for (const hook of component.hooks) hooks.add(hook.name);
		}
	}
	return Object.freeze({
		runtimeUses: Object.freeze([...runtimeUses].sort()),
		runtimeExports: Object.freeze([...runtimeExports].sort()),
		opaqueRuntimeAccesses: Object.freeze([...opaqueRuntimeAccesses].sort()),
		hooks: Object.freeze([...hooks].sort()),
	});
}

/**
 * Pair validated module-local Block requirements across one application entry.
 *
 * `paired` proves only that both active Lynx graphs supplied valid facts for
 * every observed universal module. It is not Block eligibility: the support
 * matrix and independent lifecycle/ref/worklet proofs consume this report in a
 * later selector.
 */
function collectLynxBlockSemanticRequirementsFromEntryModules(entryModules) {
	const { background, main } = entryModules;
	const reasons = [];
	for (const request of background.missing) {
		reasons.push(reason('missing-background-entry-import', { request }));
	}
	for (const request of main.missing) {
		reasons.push(reason('missing-main-thread-entry-import', { request }));
	}
	const backgroundLayer = layerSemanticRequirements(background.modules, 'background');
	const mainLayer = layerSemanticRequirements(main.modules, 'main-thread');
	for (const conflict of backgroundLayer.conflicts) {
		reasons.push(reason('background-semantic-requirements-conflict', conflict));
	}
	for (const conflict of mainLayer.conflicts) {
		reasons.push(reason('main-thread-semantic-requirements-conflict', conflict));
	}
	for (const unavailable of backgroundLayer.unavailable) {
		reasons.push(reason('background-semantic-requirements-unavailable', unavailable));
	}
	for (const unavailable of mainLayer.unavailable) {
		reasons.push(reason('main-thread-semantic-requirements-unavailable', unavailable));
	}
	const backgroundRequirements = backgroundLayer.requirements;
	const mainRequirements = mainLayer.requirements;
	const ids = [...new Set([...backgroundRequirements.keys(), ...mainRequirements.keys()])].sort();
	const modules = [];
	for (const id of ids) {
		const backgroundModule = backgroundRequirements.get(id);
		const mainModule = mainRequirements.get(id);
		if (backgroundModule === undefined) {
			reasons.push(reason('missing-background-semantic-requirements', { module: id }));
			continue;
		}
		if (mainModule === undefined) {
			reasons.push(reason('missing-main-thread-semantic-requirements', { module: id }));
			continue;
		}
		modules.push(
			Object.freeze({ module: id, background: backgroundModule, mainThread: mainModule }),
		);
	}
	if (modules.length === 0) reasons.push(reason('no-paired-semantic-modules'));
	const frozenModules = Object.freeze(modules);
	return Object.freeze({
		version: LYNX_BLOCK_SEMANTIC_REQUIREMENTS_VERSION,
		paired: reasons.length === 0,
		requirements: Object.freeze({
			background: summarizeSemanticRequirements(frozenModules, 'background'),
			mainThread: summarizeSemanticRequirements(frozenModules, 'mainThread'),
		}),
		modules: frozenModules,
		reasons: Object.freeze(reasons),
	});
}

export function collectLynxBlockSemanticRequirements(compilation, options) {
	return collectLynxBlockSemanticRequirementsFromEntryModules(
		collectApplicationEntryModules(compilation, options),
	);
}

function collectLynxBlockFeatureRequirementsFromEntryModules(entryModules) {
	const { background, main } = entryModules;
	const reasons = [];
	for (const request of background.missing) {
		reasons.push(reason('missing-background-entry-import', { request }));
	}
	for (const request of main.missing) {
		reasons.push(reason('missing-main-thread-entry-import', { request }));
	}
	const backgroundLayer = layerFeatureRequirements(background.modules, 'background');
	const mainLayer = layerFeatureRequirements(main.modules, 'main-thread');
	for (const conflict of backgroundLayer.conflicts) {
		reasons.push(reason('background-feature-requirements-conflict', conflict));
	}
	for (const conflict of mainLayer.conflicts) {
		reasons.push(reason('main-thread-feature-requirements-conflict', conflict));
	}
	for (const unavailable of backgroundLayer.unavailable) {
		reasons.push(reason('background-feature-requirements-unavailable', unavailable));
	}
	for (const unavailable of mainLayer.unavailable) {
		reasons.push(reason('main-thread-feature-requirements-unavailable', unavailable));
	}
	const backgroundRequirements = backgroundLayer.requirements;
	const mainRequirements = mainLayer.requirements;
	const ids = [...new Set([...backgroundRequirements.keys(), ...mainRequirements.keys()])].sort();
	const modules = [];
	for (const id of ids) {
		const backgroundModule = backgroundRequirements.get(id);
		const mainModule = mainRequirements.get(id);
		if (backgroundModule === undefined) {
			reasons.push(reason('missing-background-feature-requirements', { module: id }));
			continue;
		}
		if (mainModule === undefined) {
			reasons.push(reason('missing-main-thread-feature-requirements', { module: id }));
			continue;
		}
		modules.push(
			Object.freeze({ module: id, background: backgroundModule, mainThread: mainModule }),
		);
	}
	if (modules.length === 0) reasons.push(reason('no-paired-feature-modules'));
	return Object.freeze({
		version: LYNX_BLOCK_FEATURE_REQUIREMENTS_VERSION,
		paired: reasons.length === 0,
		modules: Object.freeze(modules),
		reasons: Object.freeze(reasons),
	});
}

export function collectLynxBlockFeatureRequirements(compilation, options) {
	return collectLynxBlockFeatureRequirementsFromEntryModules(
		collectApplicationEntryModules(compilation, options),
	);
}

/**
 * Collect exact paired-layer resident-program coverage for one application entry.
 *
 * `complete` proves only that every discovered universal plan has a matching
 * resident address in both thread graphs. It is deliberately not a compact-
 * application capability claim: lifecycle data, worklets, refs, and Block-core
 * semantic coverage are independent gates that a selector must add beside it.
 */
function collectLynxProgramCoverageFromEntryModules(options, entryModules) {
	if (!options.enabled) {
		return Object.freeze({
			version: LYNX_PROGRAM_COVERAGE_VERSION,
			complete: false,
			pairedPlans: 0,
			pairedAddressed: 0,
			modules: Object.freeze([]),
			reasons: Object.freeze([reason('program-addressing-disabled')]),
		});
	}
	const { background, main } = entryModules;
	const reasons = [];
	for (const request of background.missing) {
		reasons.push(reason('missing-background-entry-import', { request }));
	}
	for (const request of main.missing) {
		reasons.push(reason('missing-main-thread-entry-import', { request }));
	}
	const backgroundLayer = layerCoverage(background.modules, 'background');
	const mainLayer = layerCoverage(main.modules, 'main-thread');
	for (const conflict of backgroundLayer.conflicts) {
		reasons.push(reason('background-coverage-conflict', conflict));
	}
	for (const conflict of mainLayer.conflicts) {
		reasons.push(reason('main-thread-coverage-conflict', conflict));
	}
	for (const unavailable of backgroundLayer.unavailable) {
		reasons.push(reason('background-coverage-unavailable', unavailable));
	}
	for (const unavailable of mainLayer.unavailable) {
		reasons.push(reason('main-thread-coverage-unavailable', unavailable));
	}
	const backgroundCoverage = backgroundLayer.coverage;
	const mainCoverage = mainLayer.coverage;
	const ids = [...new Set([...backgroundCoverage.keys(), ...mainCoverage.keys()])].sort();
	const modules = [];
	let pairedPlans = 0;
	let pairedAddressed = 0;
	for (const id of ids) {
		const backgroundModule = backgroundCoverage.get(id);
		const mainModule = mainCoverage.get(id);
		if (backgroundModule === undefined) {
			reasons.push(reason('missing-background-coverage', { module: id, ...mainModule }));
			continue;
		}
		if (mainModule === undefined) {
			reasons.push(reason('missing-main-thread-coverage', { module: id, ...backgroundModule }));
			continue;
		}
		if (
			backgroundModule.total !== mainModule.total ||
			backgroundModule.addressed !== mainModule.addressed
		) {
			reasons.push(
				reason('thread-coverage-mismatch', {
					module: id,
					background: backgroundModule,
					mainThread: mainModule,
				}),
			);
			continue;
		}
		const record = Object.freeze({
			module: id,
			total: backgroundModule.total,
			addressed: backgroundModule.addressed,
		});
		modules.push(record);
		pairedPlans += record.total;
		pairedAddressed += record.addressed;
		if (record.addressed !== record.total) {
			reasons.push(
				reason('partial-program-coverage', {
					module: id,
					total: record.total,
					addressed: record.addressed,
				}),
			);
		}
	}
	if (pairedPlans === 0) reasons.push(reason('no-paired-programs'));
	return Object.freeze({
		version: LYNX_PROGRAM_COVERAGE_VERSION,
		complete: reasons.length === 0,
		pairedPlans,
		pairedAddressed,
		modules: Object.freeze(modules),
		reasons: Object.freeze(reasons),
	});
}

export function collectLynxProgramCoverage(compilation, options) {
	if (!options.enabled) {
		return collectLynxProgramCoverageFromEntryModules(options);
	}
	return collectLynxProgramCoverageFromEntryModules(
		options,
		collectApplicationEntryModules(compilation, options),
	);
}

function proofVersionSupported(report, supported, label, reasons) {
	if (report?.version === supported) return true;
	reasons.push(
		reason(`unsupported-${label}-version`, {
			observed: report?.version ?? null,
			supported,
		}),
	);
	return false;
}

function sameStrings(left, right) {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function proofModules(report) {
	return report.modules.map((module) => module.module).sort();
}

function unsupportedRuntimeReasons(reasons, module, thread, requirements) {
	for (const site of requirements.runtimeUses) {
		if (!LYNX_BLOCK_RUNTIME_NAMES.has(site.name)) {
			reasons.push(reason('unsupported-runtime-use', { module, thread, ...cloneSourceSite(site) }));
		}
	}
	for (const site of requirements.runtimeExports) {
		if (!LYNX_BLOCK_RUNTIME_NAMES.has(site.name)) {
			reasons.push(
				reason('unsupported-runtime-export', { module, thread, ...cloneSourceSite(site) }),
			);
		}
	}
	for (const site of requirements.opaqueRuntimeAccesses) {
		reasons.push(reason('opaque-runtime-access', { module, thread, ...cloneSourceSite(site) }));
	}
}

function unsupportedFeatureReasons(reasons, module, thread, requirements) {
	for (const range of requirements.keyedRanges) {
		const site = { module, thread, line: range.line, column: range.column };
		if (range.empty && !LYNX_BLOCK_SUPPORT_MATRIX.keyedRanges.empty)
			reasons.push(reason('keyed-range-empty-branch', site));
		if (range.nested && !LYNX_BLOCK_SUPPORT_MATRIX.keyedRanges.nested)
			reasons.push(reason('keyed-range-nested', site));
		if (!range.lastChild && !LYNX_BLOCK_SUPPORT_MATRIX.keyedRanges.nonTail)
			reasons.push(reason('keyed-range-not-last-child', site));
		if (!LYNX_BLOCK_RANGE_ROW_KINDS.has(range.row.kind)) {
			reasons.push(
				reason('unsupported-keyed-range-row', {
					...site,
					kind: range.row.kind,
					row: range.row.name,
				}),
			);
		}
	}
	for (const feature of requirements.templateFeatures) {
		if (LYNX_BLOCK_TEMPLATE_FEATURES.has(feature.kind)) continue;
		reasons.push(
			reason('unsupported-template-feature', {
				module,
				thread,
				kind: feature.kind,
				name: feature.name,
				line: feature.line,
				column: feature.column,
			}),
		);
	}
}

/**
 * Evaluate the immutable intersection of the three application-graph proofs.
 *
 * The report itself is a pure, immutable eligibility decision. Application
 * builds consume it only after every authored entry has been evaluated;
 * unknown versions, incomplete facts, and graph drift all fail closed before
 * the static core-selection module can change.
 */
export function evaluateLynxBlockEligibility({
	programCoverage,
	semanticRequirements,
	featureRequirements,
}) {
	const reasons = [];
	let programReady = false;
	if (
		proofVersionSupported(
			programCoverage,
			LYNX_PROGRAM_COVERAGE_VERSION,
			'program-coverage',
			reasons,
		)
	) {
		programReady = programCoverage.complete;
		if (!programReady) {
			reasons.push(
				reason('program-coverage-incomplete', {
					reasons: Object.freeze([...programCoverage.reasons]),
				}),
			);
		}
	}
	let semanticReady = false;
	if (
		proofVersionSupported(
			semanticRequirements,
			LYNX_BLOCK_SEMANTIC_REQUIREMENTS_VERSION,
			'semantic-requirements',
			reasons,
		)
	) {
		semanticReady = semanticRequirements.paired;
		if (!semanticReady) {
			reasons.push(
				reason('semantic-requirements-unpaired', {
					reasons: Object.freeze([...semanticRequirements.reasons]),
				}),
			);
		}
	}
	let featureReady = false;
	if (
		proofVersionSupported(
			featureRequirements,
			LYNX_BLOCK_FEATURE_REQUIREMENTS_VERSION,
			'feature-requirements',
			reasons,
		)
	) {
		featureReady = featureRequirements.paired;
		if (!featureReady) {
			reasons.push(
				reason('feature-requirements-unpaired', {
					reasons: Object.freeze([...featureRequirements.reasons]),
				}),
			);
		}
	}
	if (programReady && semanticReady && featureReady) {
		const programModules = proofModules(programCoverage);
		const semanticModules = proofModules(semanticRequirements);
		const featureModules = proofModules(featureRequirements);
		if (
			!sameStrings(programModules, semanticModules) ||
			!sameStrings(programModules, featureModules)
		) {
			reasons.push(
				reason('proof-module-set-mismatch', {
					programCoverage: Object.freeze(programModules),
					semanticRequirements: Object.freeze(semanticModules),
					featureRequirements: Object.freeze(featureModules),
				}),
			);
		} else {
			for (const module of [...semanticRequirements.modules].sort((left, right) =>
				left.module.localeCompare(right.module),
			)) {
				unsupportedRuntimeReasons(reasons, module.module, 'background', module.background);
				unsupportedRuntimeReasons(reasons, module.module, 'main-thread', module.mainThread);
			}
			for (const module of [...featureRequirements.modules].sort((left, right) =>
				left.module.localeCompare(right.module),
			)) {
				unsupportedFeatureReasons(reasons, module.module, 'background', module.background);
				unsupportedFeatureReasons(reasons, module.module, 'main-thread', module.mainThread);
			}
		}
	}
	return Object.freeze({
		version: LYNX_BLOCK_SELECTION_VERSION,
		matrix: LYNX_BLOCK_SUPPORT_MATRIX,
		eligible: reasons.length === 0,
		reasons: Object.freeze(reasons),
	});
}

/**
 * The compact product owns worklet/ref state sparsely from resident descriptors.
 * Selection therefore requires paired feature facts and Block eligibility; the
 * same support matrix has already validated the reported thread channels.
 */
export function evaluateLynxCompiledProgramEligibility({ blockSelection, featureRequirements }) {
	const reasons = [];
	if (blockSelection?.version !== LYNX_BLOCK_SELECTION_VERSION) {
		reasons.push(reason('unsupported-block-selection-version'));
	} else if (blockSelection.eligible !== true) {
		reasons.push(reason('block-selection-ineligible', { reasons: blockSelection.reasons }));
	}
	if (featureRequirements?.version !== LYNX_BLOCK_FEATURE_REQUIREMENTS_VERSION) {
		reasons.push(reason('unsupported-feature-requirements-version'));
	} else if (featureRequirements.paired !== true) {
		reasons.push(reason('feature-requirements-unpaired'));
	} else {
		for (const module of [...featureRequirements.modules].sort((left, right) =>
			left.module.localeCompare(right.module),
		)) {
			for (const [thread, requirements] of [
				['background', module.background],
				['main-thread', module.mainThread],
			]) {
				// The compact client encodes host props without a `main-thread:*`
				// lane, so an authored main-thread binding or ref cannot mount there.
				for (const prop of requirements.mainThreadProps) {
					reasons.push(
						reason('compiled-program-unsupported-main-thread-prop', {
							module: module.module,
							thread,
							name: prop.name,
							line: prop.line,
							column: prop.column,
						}),
					);
				}
				for (const feature of requirements.templateFeatures) {
					if (feature.kind !== 'portal') continue;
					reasons.push(
						reason('compiled-program-unsupported-template-feature', {
							module: module.module,
							thread,
							kind: feature.kind,
							name: feature.name,
							line: feature.line,
							column: feature.column,
						}),
					);
				}
			}
		}
	}
	return Object.freeze({
		version: LYNX_APPLICATION_SELECTION_VERSION,
		eligible: reasons.length === 0,
		reasons: Object.freeze(reasons),
	});
}

function collectApplicationReports(compilation, entries, enabled) {
	const reports = new Map();
	for (const entry of entries) {
		const entryModules = collectApplicationEntryModules(compilation, entry);
		const programCoverage = collectLynxProgramCoverageFromEntryModules(
			{ ...entry, enabled },
			entryModules,
		);
		const semanticRequirements = collectLynxBlockSemanticRequirementsFromEntryModules(entryModules);
		const featureRequirements = collectLynxBlockFeatureRequirementsFromEntryModules(entryModules);
		const selection = evaluateLynxBlockEligibility({
			programCoverage,
			semanticRequirements,
			featureRequirements,
		});
		reports.set(
			entry.mainThreadEntry,
			Object.freeze({
				backgroundCompilerModules: lynxBackgroundCompilerModules(entryModules),
				mainThreadCompilerModules: lynxMainThreadCompilerModules(entryModules),
				programCoverage,
				semanticRequirements,
				featureRequirements,
				selection,
				compiledProgramSelection: evaluateLynxCompiledProgramEligibility({
					blockSelection: selection,
					featureRequirements,
				}),
			}),
		);
	}
	return reports;
}

function decideApplication(
	compiler,
	entries,
	reports,
	coreDecision,
	ownersAvailable,
	explicitRootReasons,
	elementTemplate,
) {
	const reasons = [];
	if (!oneShotProduction(compiler)) {
		reasons.push(reason('compiled-program-selection-requires-one-shot-production'));
	}
	if (coreDecision.selected !== 'block')
		reasons.push(reason('compiled-program-requires-block-core'));
	if (!ownersAvailable) reasons.push(reason('application-selection-owner-unavailable'));
	reasons.push(...explicitRootReasons);
	for (const entry of entries) {
		const report = reports.get(entry.mainThreadEntry);
		if (report === undefined)
			reasons.push(reason('selection-report-missing', { entry: entry.mainThreadEntry }));
		else if (report.compiledProgramSelection.eligible !== true) {
			reasons.push(reason('entry-ineligible', { entry: entry.mainThreadEntry }));
		}
	}
	return Object.freeze({
		version: LYNX_APPLICATION_SELECTION_VERSION,
		selected:
			reasons.length === 0 && entries.length !== 0
				? elementTemplate
					? 'compiled-program-element-template'
					: 'compiled-program'
				: 'general',
		reasons: Object.freeze(reasons),
	});
}

function decideBackgroundCore(compiler, entries, reports, configuredCore, backgroundRootAvailable) {
	const missing = entries
		.map((entry) => entry.mainThreadEntry)
		.filter((entryName) => !reports.has(entryName));
	const ineligible = entries
		.map((entry) => entry.mainThreadEntry)
		.filter(
			(entryName) => reports.has(entryName) && reports.get(entryName).selection.eligible !== true,
		);
	const eligible = missing.length === 0 && ineligible.length === 0 && entries.length !== 0;
	if (configuredCore !== undefined) {
		return Object.freeze({
			version: LYNX_BACKGROUND_CORE_SELECTION_VERSION,
			mode: 'explicit',
			selected: configuredCore,
			eligible,
			reasons: Object.freeze([]),
		});
	}
	const reasons = [];
	if (!oneShotProduction(compiler)) {
		reasons.push(reason('automatic-selection-requires-one-shot-production'));
	}
	if (!backgroundRootAvailable) reasons.push(reason('background-root-unavailable'));
	for (const entry of missing) reasons.push(reason('selection-report-missing', { entry }));
	for (const entry of ineligible) reasons.push(reason('entry-ineligible', { entry }));
	return Object.freeze({
		version: LYNX_BACKGROUND_CORE_SELECTION_VERSION,
		mode: 'automatic',
		selected: reasons.length === 0 && eligible ? 'block' : 'universal',
		eligible,
		reasons: Object.freeze(reasons),
	});
}

function reportRequiresOptionalBlockSemantics(report) {
	if (report?.featureRequirements?.paired !== true) return true;
	for (const module of report.featureRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			for (const feature of requirements.templateFeatures) {
				if (feature.kind === 'activity' || feature.kind === 'try' || feature.kind === 'portal') {
					return true;
				}
			}
		}
	}
	if (report?.semanticRequirements?.paired !== true) return true;
	// An action-state dispatch runs its action in a transition, like the DOM runtime.
	const transitions = new Set([
		'startTransition',
		'useActionState',
		'useDeferredValue',
		'useTransition',
	]);
	for (const module of report.semanticRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			for (const site of [...requirements.runtimeUses, ...requirements.runtimeExports]) {
				if (transitions.has(site.name)) return true;
			}
		}
	}
	return false;
}

const LYNX_FLAT_KEYED_RUNTIME_NAMES = new Set(['useCallback', 'useRef', 'useState']);

function reportSupportsFlatKeyedBlockSemantics(report) {
	if (report?.featureRequirements?.paired !== true) return false;
	let keyedRange = false;
	for (const module of report.featureRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			if (requirements.templateFeatures.length !== 0) return false;
			for (const range of requirements.keyedRanges) {
				keyedRange = true;
				if (
					range.empty ||
					range.nested ||
					!range.lastChild ||
					range.row.kind !== 'local-component' ||
					range.row.hooks.length !== 0
				) {
					return false;
				}
			}
		}
	}
	if (!keyedRange) return false;
	if (report?.semanticRequirements?.paired !== true) return false;
	for (const module of report.semanticRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			if (requirements.opaqueRuntimeAccesses.length !== 0) return false;
			for (const site of [...requirements.runtimeUses, ...requirements.runtimeExports]) {
				if (!LYNX_FLAT_KEYED_RUNTIME_NAMES.has(site.name)) return false;
			}
			for (const component of requirements.components) {
				for (const hook of component.hooks) {
					if (!LYNX_FLAT_KEYED_RUNTIME_NAMES.has(hook.name)) return false;
				}
			}
		}
	}
	return true;
}

/**
 * Select the smallest Block component implementation proved sufficient for
 * every authored entry. Unknown or unsupported graphs retain the source-safe
 * full feature module.
 */
export function decideLynxBlockComponentFeatures(compiler, entries, reports, coreDecision) {
	const reasons = [];
	let flatKeyed = true;
	if (!oneShotProduction(compiler)) {
		reasons.push(reason('feature-specialization-requires-one-shot-production'));
	}
	if (coreDecision.selected !== 'block') {
		reasons.push(reason('feature-specialization-requires-block-core'));
	}
	for (const entry of entries) {
		const report = reports.get(entry.mainThreadEntry);
		if (report === undefined) {
			flatKeyed = false;
			reasons.push(reason('selection-report-missing', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (report.selection.eligible !== true) {
			flatKeyed = false;
			reasons.push(reason('entry-ineligible', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (reportRequiresOptionalBlockSemantics(report)) {
			flatKeyed = false;
			reasons.push(
				reason('entry-requires-optional-block-semantics', { entry: entry.mainThreadEntry }),
			);
		}
		if (!reportSupportsFlatKeyedBlockSemantics(report)) flatKeyed = false;
	}
	if (entries.length === 0) {
		flatKeyed = false;
		reasons.push(reason('no-authored-entries'));
	}
	return Object.freeze({
		version: LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_VERSION,
		selected: reasons.length === 0 ? (flatKeyed ? 'flat-keyed' : 'structural') : 'full',
		reasons: Object.freeze(reasons),
	});
}

const LYNX_THREAD_FUNCTION_RUNTIME_NAMES = new Set([
	'attachThreadFunction',
	'bindThreadFunction',
	'invokeThreadFunction',
	'registerThreadFunction',
	'runOnBackground',
	'runOnMainThread',
	'unregisterThreadFunction',
	'useMainThreadRef',
]);

function semanticRequirementsUseThreadFunctions(requirements) {
	for (const site of [...requirements.runtimeUses, ...requirements.runtimeExports]) {
		if (LYNX_THREAD_FUNCTION_RUNTIME_NAMES.has(site.name)) return true;
	}
	for (const component of requirements.components) {
		for (const hook of component.hooks) {
			if (LYNX_THREAD_FUNCTION_RUNTIME_NAMES.has(hook.name)) return true;
		}
	}
	return false;
}

function reportRequiresThreadFunctions(report) {
	if (report?.featureRequirements?.paired !== true) return true;
	for (const module of report.featureRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			if (requirements.threadFunctions.length !== 0 || requirements.mainThreadProps.length !== 0) {
				return true;
			}
		}
	}
	if (report?.semanticRequirements?.paired !== true) return true;
	for (const module of report.semanticRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			if (semanticRequirementsUseThreadFunctions(requirements)) return true;
		}
	}
	return false;
}

/**
 * Remove the compact cross-thread-function closure only after every paired
 * compiler ledger proves that neither thread can author one. Missing facts,
 * non-production graphs, and general applications retain the source-safe full
 * implementation.
 */
export function decideLynxCompiledProgramFeatures(compiler, entries, reports, applicationDecision) {
	const reasons = [];
	if (!oneShotProduction(compiler)) {
		reasons.push(reason('compiled-feature-specialization-requires-one-shot-production'));
	}
	if (applicationDecision.selected === 'general') {
		reasons.push(reason('compiled-feature-specialization-requires-compiled-application'));
	}
	for (const entry of entries) {
		const report = reports.get(entry.mainThreadEntry);
		if (report === undefined) {
			reasons.push(reason('selection-report-missing', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (report.compiledProgramSelection.eligible !== true) {
			reasons.push(reason('entry-ineligible', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (reportRequiresThreadFunctions(report)) {
			reasons.push(reason('entry-requires-thread-functions', { entry: entry.mainThreadEntry }));
		}
	}
	if (entries.length === 0) reasons.push(reason('no-authored-entries'));
	return Object.freeze({
		version: LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_VERSION,
		selected: reasons.length === 0 ? 'no-thread-functions' : 'full',
		reasons: Object.freeze(reasons),
	});
}

function reportRequiresNativeList(report) {
	if (report?.featureRequirements?.paired !== true) return true;
	for (const module of report.featureRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			for (const feature of requirements.templateFeatures) {
				if (feature.kind === 'native-list') return true;
			}
		}
	}
	return false;
}

/**
 * Remove resident native-list support only when every paired compiler ledger
 * proves that neither thread can author a list. Unknown, non-production, and
 * general application graphs retain the source-safe full implementation.
 */
export function decideLynxCompiledProgramNativeListFeature(
	compiler,
	entries,
	reports,
	applicationDecision,
) {
	const reasons = [];
	if (!oneShotProduction(compiler)) {
		reasons.push(reason('native-list-specialization-requires-one-shot-production'));
	}
	if (
		applicationDecision?.selected !== 'compiled-program' &&
		applicationDecision?.selected !== 'compiled-program-element-template'
	) {
		reasons.push(reason('native-list-specialization-requires-compiled-application'));
	}
	for (const entry of entries) {
		const report = reports.get(entry.mainThreadEntry);
		if (report === undefined) {
			reasons.push(reason('selection-report-missing', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (report.compiledProgramSelection?.eligible !== true) {
			reasons.push(reason('entry-ineligible', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (reportRequiresNativeList(report)) {
			reasons.push(reason('entry-requires-native-list', { entry: entry.mainThreadEntry }));
		}
	}
	if (entries.length === 0) reasons.push(reason('no-authored-entries'));
	return Object.freeze({
		version: LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_VERSION,
		selected: reasons.length === 0 ? 'no-native-list' : 'full',
		reasons: Object.freeze(reasons),
	});
}

function reportRequiresHostRefs(report) {
	if (report?.featureRequirements?.paired !== true) return true;
	for (const module of report.featureRequirements.modules) {
		for (const requirements of [module.background, module.mainThread]) {
			for (const feature of requirements.templateFeatures) {
				if (feature.kind === 'host-ref') return true;
			}
		}
	}
	return false;
}

/**
 * Remove resident host-ref publication only when every paired compiler ledger
 * proves that neither thread can author a ref. Unknown, non-production, and
 * general application graphs retain the source-safe full implementation.
 */
export function decideLynxCompiledProgramHostRefFeature(
	compiler,
	entries,
	reports,
	applicationDecision,
) {
	const reasons = [];
	if (!oneShotProduction(compiler)) {
		reasons.push(reason('host-ref-specialization-requires-one-shot-production'));
	}
	if (
		applicationDecision?.selected !== 'compiled-program' &&
		applicationDecision?.selected !== 'compiled-program-element-template'
	) {
		reasons.push(reason('host-ref-specialization-requires-compiled-application'));
	}
	for (const entry of entries) {
		const report = reports.get(entry.mainThreadEntry);
		if (report === undefined) {
			reasons.push(reason('selection-report-missing', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (report.compiledProgramSelection?.eligible !== true) {
			reasons.push(reason('entry-ineligible', { entry: entry.mainThreadEntry }));
			continue;
		}
		if (reportRequiresHostRefs(report)) {
			reasons.push(reason('entry-requires-host-refs', { entry: entry.mainThreadEntry }));
		}
	}
	if (entries.length === 0) reasons.push(reason('no-authored-entries'));
	return Object.freeze({
		version: LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_VERSION,
		selected: reasons.length === 0 ? 'no-host-refs' : 'full',
		reasons: Object.freeze(reasons),
	});
}

function formatReasonDetail(value) {
	if (Array.isArray(value)) return `[${value.map(formatReasonDetail).join('; ')}]`;
	if (value !== null && typeof value === 'object') {
		return typeof value.code === 'string' ? formatReason(value) : JSON.stringify(value);
	}
	return String(value);
}

function formatReason({ code, ...details }) {
	const entries = Object.entries(details);
	return entries.length === 0
		? code
		: `${code} (${entries.map(([key, value]) => `${key}: ${formatReasonDetail(value)}`).join(', ')})`;
}

/** Replace every reason that only aggregates nested reasons with its leaves. */
function leafReasons(reasons, out = []) {
	for (const item of reasons) {
		if (Array.isArray(item.reasons)) leafReasons(item.reasons, out);
		else out.push(item);
	}
	return out;
}

/**
 * The authored source sites that keep one entry off the dedicated path.
 *
 * Block eligibility stops at the first failed proof, so an entry with
 * incomplete program coverage never reaches the per-site matrix checks. For a
 * diagnostic, also run those checks over whatever requirements did pair; the
 * decision itself already happened and does not read this.
 */
function entryFallbackCauses(report, coreFellBack) {
	const causes = leafReasons(
		coreFellBack || report.compiledProgramSelection.eligible
			? report.selection.reasons
			: report.compiledProgramSelection.reasons,
	);
	if (!report.selection.eligible && report.semanticRequirements.paired) {
		for (const module of report.semanticRequirements.modules) {
			unsupportedRuntimeReasons(causes, module.module, 'background', module.background);
			unsupportedRuntimeReasons(causes, module.module, 'main-thread', module.mainThread);
		}
	}
	if (!report.selection.eligible && report.featureRequirements.paired) {
		for (const module of report.featureRequirements.modules) {
			unsupportedFeatureReasons(causes, module.module, 'background', module.background);
			unsupportedFeatureReasons(causes, module.module, 'main-thread', module.mainThread);
		}
	}
	// One authored site is usually reported once per thread.
	const unique = new Map();
	for (const { thread, ...cause } of causes) {
		const key = JSON.stringify(cause);
		if (!unique.has(key)) unique.set(key, cause);
	}
	return [...unique.values()].sort(
		(left, right) =>
			String(left.module ?? '').localeCompare(String(right.module ?? '')) ||
			(left.line ?? 0) - (right.line ?? 0) ||
			(left.column ?? 0) - (right.column ?? 0),
	);
}

/**
 * Explain an automatic fallback in the build output.
 *
 * Development and watch builds never select the dedicated path, so warning
 * there would repeat on every build and rebuild without saying anything about
 * the app. An explicit `core: 'universal'` is a choice, not a fallback.
 */
function selectionFallbackWarning(compiler, entries, state, configuredCore) {
	if (!oneShotProduction(compiler)) return null;
	const coreFellBack = configuredCore === undefined && state.decision.selected === 'universal';
	const applicationFellBack =
		state.decision.selected === 'block' && state.applicationDecision.selected === 'general';
	if (!coreFellBack && !applicationFellBack) return null;
	const entryCodes = new Set([
		'entry-ineligible',
		'selection-report-missing',
		'compiled-program-requires-block-core',
		'compiled-program-selection-requires-one-shot-production',
		'automatic-selection-requires-one-shot-production',
	]);
	const graphReasons = coreFellBack ? state.decision.reasons : state.applicationDecision.reasons;
	return formatLynxSelectionFallbackWarning({
		core: coreFellBack ? 'fallback' : 'selected',
		application: applicationFellBack ? 'fallback' : 'selected',
		root: compiler.context,
		environment: compiler.name,
		causes: graphReasons.filter((item) => !entryCodes.has(item.code)),
		entries: entries.map((entry) => {
			const report = state.reports.get(entry.mainThreadEntry);
			return {
				name: entry.backgroundEntry,
				causes:
					report === undefined
						? [reason('selection-report-missing')]
						: (coreFellBack ? report.selection.eligible : report.compiledProgramSelection.eligible)
							? []
							: entryFallbackCauses(report, coreFellBack),
			};
		}),
	});
}

/**
 * The explicit Element Template option selects one whole-root owner and has no
 * general fallback: name every reason the application proof declined it, and
 * expand an ineligible entry into its compiled-program reasons.
 */
function elementTemplateRefusal(decision, reports) {
	const lines = [];
	for (const item of decision.reasons) {
		lines.push(`  - ${formatReason(item)}`);
		if (item.code === 'compiled-program-selection-requires-one-shot-production') {
			lines.push(
				"    `experimentalElementTemplate` requires a one-shot production build (mode 'production', no watch or dev server).",
			);
		}
		if (item.code === 'entry-ineligible') {
			for (const cause of reports.get(item.entry)?.compiledProgramSelection.reasons ?? []) {
				lines.push(`    - ${formatReason(cause)}`);
			}
		}
	}
	if (lines.length === 0) lines.push('  - no application entry was collected');
	return [
		'@octanejs/rspeedy-plugin: `experimentalElementTemplate` could not select the whole-root Element Template application, and it never falls back to the general application:',
		...lines,
	].join('\n');
}

/** Attach versioned proofs and specialize the one-core production graph. */
export class LynxProgramCoveragePlugin {
	constructor(
		entries,
		enabled,
		configuredCore,
		elementTemplate = false,
		structuralElementTemplateBackend,
	) {
		this.entries = entries;
		this.enabled = enabled;
		this.configuredCore = configuredCore;
		this.elementTemplate = elementTemplate;
		this.structuralElementTemplateBackend = structuralElementTemplateBackend;
	}

	apply(compiler) {
		if (typeof compiler.hooks.finishMake?.tapPromise !== 'function') {
			throw new TypeError(
				'@octanejs/rspeedy-plugin: automatic background-core selection requires Rspack finishMake.',
			);
		}
		let activeState = null;
		installLynxBackgroundCoreReplacement(
			compiler,
			() => activeState?.decision.selected ?? this.configuredCore ?? 'universal',
		);
		installLynxBlockComponentFeatureReplacement(
			compiler,
			() => activeState?.blockComponentFeatures.selected ?? 'full',
		);
		installLynxCompiledProgramFeatureReplacement(
			compiler,
			() => activeState?.compiledProgramFeatures.selected ?? 'full',
		);
		installLynxCompiledProgramHostRefFeatureReplacement(
			compiler,
			() => activeState?.compiledProgramHostRefFeature.selected ?? 'full',
		);
		installLynxCompiledProgramNativeListFeatureReplacement(
			compiler,
			() => activeState?.compiledProgramNativeListFeature.selected ?? 'full',
		);
		installLynxApplicationSelectionReplacement(
			compiler,
			() => activeState?.applicationDecision.selected ?? 'general',
		);
		const states = new WeakMap();
		compiler.hooks.thisCompilation.tap(this.constructor.name, (compilation) => {
			const state = {
				reports: new Map(),
				decision: Object.freeze({
					version: LYNX_BACKGROUND_CORE_SELECTION_VERSION,
					mode: this.configuredCore === undefined ? 'automatic' : 'explicit',
					selected: this.configuredCore ?? 'universal',
					eligible: false,
					reasons: Object.freeze([reason('application-graph-not-collected')]),
				}),
				applicationDecision: Object.freeze({
					version: LYNX_APPLICATION_SELECTION_VERSION,
					selected: 'general',
					reasons: Object.freeze([reason('application-graph-not-collected')]),
				}),
				blockComponentFeatures: Object.freeze({
					version: LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_VERSION,
					selected: 'full',
					reasons: Object.freeze([reason('application-graph-not-collected')]),
				}),
				compiledProgramFeatures: Object.freeze({
					version: LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_VERSION,
					selected: 'full',
					reasons: Object.freeze([reason('application-graph-not-collected')]),
				}),
				compiledProgramHostRefFeature: Object.freeze({
					version: LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_VERSION,
					selected: 'full',
					reasons: Object.freeze([reason('application-graph-not-collected')]),
				}),
				compiledProgramNativeListFeature: Object.freeze({
					version: LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_VERSION,
					selected: 'full',
					reasons: Object.freeze([reason('application-graph-not-collected')]),
				}),
			};
			states.set(compilation, state);
			activeState = state;
			compilation.hooks.processAssets.tap(
				{
					name: this.constructor.name,
					stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
				},
				() => {
					for (const [entryName, report] of state.reports) {
						const entrypoint = compilation.entrypoints.get(entryName);
						for (const chunk of entrypoint?.chunks ?? []) {
							for (const filename of chunk.files ?? []) {
								if (!MAIN_THREAD_ASSET.test(filename)) continue;
								const asset = compilation.getAsset(filename);
								if (asset === undefined) continue;
								compilation.updateAsset(filename, asset.source, {
									...asset.info,
									[LYNX_PROGRAM_COVERAGE_ASSET_INFO]: report.programCoverage,
									[LYNX_BLOCK_SEMANTIC_REQUIREMENTS_ASSET_INFO]: report.semanticRequirements,
									[LYNX_BLOCK_FEATURE_REQUIREMENTS_ASSET_INFO]: report.featureRequirements,
									[LYNX_BLOCK_SELECTION_ASSET_INFO]: report.selection,
									[LYNX_BACKGROUND_CORE_SELECTION_ASSET_INFO]: state.decision,
									[LYNX_APPLICATION_SELECTION_ASSET_INFO]: state.applicationDecision,
									[LYNX_BLOCK_COMPONENT_FEATURE_SELECTION_ASSET_INFO]: state.blockComponentFeatures,
									[LYNX_COMPILED_PROGRAM_FEATURE_SELECTION_ASSET_INFO]:
										state.compiledProgramFeatures,
									[LYNX_COMPILED_PROGRAM_HOST_REF_FEATURE_SELECTION_ASSET_INFO]:
										state.compiledProgramHostRefFeature,
									[LYNX_COMPILED_PROGRAM_NATIVE_LIST_FEATURE_SELECTION_ASSET_INFO]:
										state.compiledProgramNativeListFeature,
								});
							}
						}
					}
				},
			);
		});
		compiler.hooks.finishMake.tapPromise(this.constructor.name, async (compilation) => {
			const state = states.get(compilation);
			if (state === undefined) return;
			state.reports = collectApplicationReports(compilation, this.entries, this.enabled);
			const backgroundRoots = [...compilation.modules].filter(isLynxBackgroundRoot);
			const applicationOwners = collectApplicationSelectionOwners(compilation);
			const explicitRootReasons = collectExplicitRootReasons(compilation, backgroundRoots);
			state.decision = decideBackgroundCore(
				compiler,
				this.entries,
				state.reports,
				this.configuredCore,
				backgroundRoots.length !== 0,
			);
			state.applicationDecision = decideApplication(
				compiler,
				this.entries,
				state.reports,
				state.decision,
				applicationOwners.length !== 0,
				explicitRootReasons,
				this.elementTemplate,
			);
			if (
				this.elementTemplate &&
				state.applicationDecision.selected !== 'compiled-program-element-template'
			) {
				throw new Error(elementTemplateRefusal(state.applicationDecision, state.reports));
			}
			const fallbackWarning = selectionFallbackWarning(
				compiler,
				this.entries,
				state,
				this.configuredCore,
			);
			if (fallbackWarning !== null) {
				compilation.warnings.push(new compiler.webpack.WebpackError(fallbackWarning));
			}
			state.blockComponentFeatures = decideLynxBlockComponentFeatures(
				compiler,
				this.entries,
				state.reports,
				state.decision,
			);
			state.compiledProgramFeatures = decideLynxCompiledProgramFeatures(
				compiler,
				this.entries,
				state.reports,
				state.applicationDecision,
			);
			state.compiledProgramHostRefFeature = decideLynxCompiledProgramHostRefFeature(
				compiler,
				this.entries,
				state.reports,
				state.applicationDecision,
			);
			state.compiledProgramNativeListFeature = decideLynxCompiledProgramNativeListFeature(
				compiler,
				this.entries,
				state.reports,
				state.applicationDecision,
			);
			activeState = state;
			const rebuild = new Set();
			if (this.configuredCore === undefined && state.decision.selected === 'block') {
				for (const root of backgroundRoots) rebuild.add(root);
				// The first pass stays conservative so an ineligible ordinary app can
				// fall back to Universal. Once the complete paired graph proves Block,
				// rebuild only its authored background modules with the independent
				// compiler-program renderer. This is the compiler-output seam; the
				// compact product selected below remains the transport/owner seam.
				for (const report of state.reports.values()) {
					for (const module of report.backgroundCompilerModules) {
						setOctaneRspackModuleCompilerOptions(module, {
							renderers: lynxBlockRspeedyBackgroundRenderers,
						});
						rebuild.add(module);
					}
				}
			}
			if (state.applicationDecision.selected !== 'general') {
				for (const owner of applicationOwners) rebuild.add(owner);
			}
			if (state.blockComponentFeatures.selected !== 'full') {
				for (const component of [...compilation.modules].filter(isLynxBlockComponent)) {
					rebuild.add(component);
				}
			}
			if (state.compiledProgramFeatures.selected !== 'full') {
				for (const owner of [...compilation.modules].filter(isLynxCompiledProgramFeatureOwner)) {
					rebuild.add(owner);
				}
			}
			if (state.compiledProgramHostRefFeature.selected !== 'full') {
				for (const owner of [...compilation.modules].filter(
					isLynxCompiledProgramHostRefFeatureOwner,
				)) {
					rebuild.add(owner);
				}
			}
			if (state.compiledProgramNativeListFeature.selected !== 'full') {
				for (const owner of [...compilation.modules].filter(
					isLynxCompiledProgramNativeListFeatureOwner,
				)) {
					rebuild.add(owner);
				}
			}
			if (state.blockComponentFeatures.selected === 'flat-keyed') {
				const backend =
					state.applicationDecision.selected === 'compiled-program-element-template'
						? FLAT_KEYED_ELEMENT_TEMPLATE_MAIN_THREAD_PROGRAM_BACKEND
						: FLAT_KEYED_MAIN_THREAD_PROGRAM_BACKEND;
				for (const report of state.reports.values()) {
					for (const module of report.mainThreadCompilerModules) {
						setOctaneRspackModuleCompilerOptions(module, {
							mainThreadProgramBackend: backend,
						});
						rebuild.add(module);
					}
				}
			} else if (
				state.applicationDecision.selected === 'compiled-program-element-template' &&
				state.blockComponentFeatures.selected === 'structural'
			) {
				if (this.structuralElementTemplateBackend === undefined) {
					throw new Error(
						'@octanejs/rspeedy-plugin: structural Element Template selection has no compiler backend.',
					);
				}
				for (const report of state.reports.values()) {
					for (const module of report.mainThreadCompilerModules) {
						setOctaneRspackModuleCompilerOptions(module, {
							mainThreadProgramBackend: this.structuralElementTemplateBackend,
						});
						rebuild.add(module);
					}
				}
			}
			if (rebuild.size !== 0) await rebuildLynxModules(compilation, [...rebuild]);
			const selectedBackgroundRoots = [...compilation.modules].filter(isLynxBackgroundRoot);
			const selectedApplicationOwners = collectApplicationSelectionOwners(compilation);
			verifyBackgroundCoreSelection(compilation, selectedBackgroundRoots, state.decision.selected);
			verifyApplicationSelection(
				compilation,
				selectedApplicationOwners,
				state.applicationDecision.selected,
			);
			verifyBlockComponentFeatureSelection(
				compilation,
				[...compilation.modules].filter(isLynxBlockComponent),
				state.blockComponentFeatures.selected,
			);
			verifyCompiledProgramFeatureSelection(
				compilation,
				[...compilation.modules].filter(isLynxCompiledProgramFeatureOwner),
				state.compiledProgramFeatures.selected,
			);
			verifyCompiledProgramHostRefFeatureSelection(
				compilation,
				[...compilation.modules].filter(isLynxCompiledProgramHostRefFeatureOwner),
				state.compiledProgramHostRefFeature.selected,
			);
			verifyCompiledProgramNativeListFeatureSelection(
				compilation,
				[...compilation.modules].filter(isLynxCompiledProgramNativeListFeatureOwner),
				state.compiledProgramNativeListFeature.selected,
			);
		});
	}
}
