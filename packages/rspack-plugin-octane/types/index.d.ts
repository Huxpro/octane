import type { Compiler, RspackPluginInstance } from '@rspack/core';
import type { KnownAttributeSpread, OctaneCssModuleConstants } from 'octane/compiler';
import type { RouteFilesOptions } from 'octane/compiler/bundler';

export type { OctaneCssModuleConstants } from 'octane/compiler';

export type OctaneRspackEnvironment = 'client' | 'server';

/** Exact JavaScript CSS-provider module from the current Rspack graph. */
export interface OctaneRspackCssModuleConstantModule {
	/** Full module identity, including its loader chain, resource query, and layer. */
	readonly id: string;
	/** The resolved NormalModule resource, including its query. */
	readonly resource: string;
	/** Completed loader output, inspected without evaluating the module. */
	readonly code: string;
	/** Provider metadata copied from the module's buildInfo. */
	readonly meta: Readonly<Record<string, unknown>>;
	readonly environment: OctaneRspackEnvironment;
	readonly layer?: string;
	readonly type: string;
}

export type OctaneRspackCssModuleConstantsProvider = (
	module: OctaneRspackCssModuleConstantModule,
) => OctaneCssModuleConstants | null | undefined;

export interface OctaneRendererRuleOptions {
	/** Glob or globs matched against canonical project-relative module IDs. */
	include: string | readonly string[];
	/** Optional glob or globs that remove files from this rule. */
	exclude?: string | readonly string[];
	/** Renderer alias declared in `registry`, or the built-in `dom` alias. */
	renderer: string;
}

/** @experimental Static source restrictions enforced for a renderer. */
export interface OctaneRendererValidationOptions {
	/** Host elements that may directly contain authored primitive text. */
	textParents?: readonly string[];
	/** Unbound JavaScript globals that renderer-owned source may not reference. */
	forbiddenGlobals?: readonly string[];
	/** Package IDs whose static imports, subpaths, and CommonJS requires are forbidden. */
	forbiddenImports?: readonly string[];
	/** Allowed static JSX attributes by host name; `*` supplies shared patterns. */
	hostProps?: Readonly<Record<string, readonly string[]>>;
}

export type OctaneRendererRegistryEntry =
	| string
	| {
			module: string;
			target?: 'dom' | 'universal';
			server?: 'render' | 'client-only' | 'unsupported';
			intrinsics?: string;
			text?: 'reject' | 'ignore' | 'host';
			capabilities?: readonly string[];
			/** Host event prop names or prefix patterns retained as first-screen listener sentinels. */
			firstScreenEvents?: readonly string[];
			/** Optional cold module that owns compiler-emitted thread-function helpers. */
			threadFunctionsModule?: string;
			validation?: OctaneRendererValidationOptions;
	  };

/** Static metadata for a component prop lowered for another renderer. */
export interface OctaneRendererBoundaryOptions {
	ownerRenderer: string;
	childRenderer: string;
	prop: string;
	server?: 'omit-child';
}

/** @experimental Declarative renderer selection shared with other Octane compilers. */
export interface OctaneRendererConfigOptions {
	registry?: Readonly<Record<string, OctaneRendererRegistryEntry>>;
	/** Boundary metadata keyed by stable module ID and export name. */
	boundaries?: Readonly<Record<string, Readonly<Record<string, OctaneRendererBoundaryOptions>>>>;
	default?: string;
	rules?: readonly OctaneRendererRuleOptions[];
}

/** Canonical renderer configuration accepted when another Octane integration resolved it. */
export interface OctaneResolvedRendererConfig {
	readonly registry: Readonly<
		Record<
			string,
			{
				readonly module: string;
				readonly target: 'dom' | 'universal';
				readonly server: 'render' | 'client-only' | 'unsupported';
				readonly intrinsics?: string;
				readonly text: 'reject' | 'ignore' | 'host';
				readonly capabilities: readonly string[];
				readonly firstScreenEvents?: readonly string[];
				readonly threadFunctionsModule?: string;
				readonly validation?: Readonly<OctaneRendererValidationOptions>;
			}
		>
	>;
	readonly boundaries: Readonly<
		Record<string, Readonly<Record<string, Readonly<OctaneRendererBoundaryOptions>>>>
	>;
	readonly default: string;
	readonly rules: readonly {
		readonly include: readonly string[];
		readonly exclude: readonly string[];
		readonly renderer: string;
	}[];
	readonly signature: string;
}

/** Compile-only host identity attached to a universal renderer graph. */
export interface OctaneUniversalRuntimeOptions {
	readonly runtime: string;
	readonly thread: 'background' | 'main-thread';
}

/**
 * A renderer's build-time backend for compiling a main-thread chunk's template
 * programs. `signature` names the emitted output's shape, and a build salts its
 * persistent transform cache with it.
 */
interface OctaneMainThreadProgramBackendBase {
	readonly signature: string;
	readonly emitLynxMainThreadProgram: (
		program: unknown,
		options: { readonly name: string },
	) => { readonly source: string; readonly valueCount: number; readonly eventCount: number };
}

/**
 * New backends derive the versioned, thread-neutral Lynx program IR. The legacy
 * main-thread-named hook remains accepted while renderer integrations migrate.
 */
export type OctaneMainThreadProgramBackend = OctaneMainThreadProgramBackendBase &
	(
		| {
				readonly deriveLynxProgramIR: (planRoot: unknown) => unknown;
				readonly deriveLynxMainThreadProgram?: (planRoot: unknown) => unknown;
		  }
		| {
				readonly deriveLynxProgramIR?: never;
				readonly deriveLynxMainThreadProgram: (planRoot: unknown) => unknown;
		  }
	);

/**
 * Serializable reference to a renderer-owned backend module. The loader reads
 * the module in its own process, which keeps Rspack worker compilation enabled.
 * The loaded module must export the same signature and backend functions.
 */
export interface OctaneMainThreadProgramBackendReference {
	readonly request: string;
	readonly signature: string;
}

export type OctaneMainThreadProgramBackendOption =
	OctaneMainThreadProgramBackend | OctaneMainThreadProgramBackendReference;

/** Compiler options selected for modules issued from one Rspack layer. */
export interface OctaneRspackLoaderLayerSpecializationOptions {
	renderers?: OctaneRendererConfigOptions | OctaneResolvedRendererConfig;
	universalRuntime?: OctaneUniversalRuntimeOptions;
	/** @experimental Compile this layer's eligible templates into main-thread create functions. */
	mainThreadProgramBackend?: OctaneMainThreadProgramBackendOption;
}

/** Plugin-owned compiler and runtime options selected for one Rspack layer. */
export interface OctaneRspackLayerSpecializationOptions extends OctaneRspackLoaderLayerSpecializationOptions {
	/** Override exact `octane` imports for modules issued from this layer. */
	runtime?: string;
}

export interface OctaneRspackLoaderOptions {
	/** Project root used to canonicalize module IDs and discover package manifests. */
	root?: string;
	/** Explicit compiler target. Standard Rspack web/node targets are inferred when omitted. */
	environment?: OctaneRspackEnvironment;
	/** Allow webpack-dialect HMR codegen when the loader context is hot. Default `true`. */
	hmr?: boolean;
	/** Emit client development metadata. Defaults to Rspack's non-production mode. */
	dev?: boolean;
	/** Emit client profiling metadata and enable the profiling runtime. Default `false`. */
	profile?: boolean;
	/**
	 * Assert pure immutable-snapshot renders and enable Strong-mode compiler
	 * checks for project-owned modules. Dependencies remain compatible unless
	 * their own module begins with `"use strong"`.
	 * @default false
	 */
	strong?: boolean;
	/** Fixed native-attribute shapes for trusted imported spread helpers. */
	knownAttributeSpreads?: readonly KnownAttributeSpread[];
	/**
	 * Path fragments excluded from the plain `.ts`/`.js` hook-slot pass. With
	 * `requireDirective`, excluded paths are exempt from Octane ownership
	 * entirely — including `.tsrx`/`.tsx` — for projects routing those paths
	 * through a different tsrx compiler (e.g. `@tsrx/react`).
	 */
	exclude?: string[];
	/** @experimental Renderer registry and ordered per-file selection rules. */
	renderers?: OctaneRendererConfigOptions | OctaneResolvedRendererConfig;
	/** Compile-only host runtime/thread identity for a universal renderer graph. */
	universalRuntime?: OctaneUniversalRuntimeOptions;
	/**
	 * @experimental Compile eligible templates into main-thread create functions
	 * instead of the descriptions an interpreter walks. A layer specialization
	 * overrides this; without one every layer inherits it, which is safe because
	 * the compiler emits a program only for a main-thread universal runtime.
	 */
	mainThreadProgramBackend?: OctaneMainThreadProgramBackendOption;
	/**
	 * @experimental Give each compiled main-thread program a positional address —
	 * its module id and its index in that module's plan order — so a background
	 * run command can name a program the main-thread chunk already holds instead
	 * of carrying its description.
	 *
	 * Whole-build and deliberately not specializable: an address is positional,
	 * so the two layers have to decide eligibility for the same plan the same
	 * way. Both compiles run the same derivation as the oracle, so they agree by
	 * construction, and each emits a structural digest of the derived wire for
	 * the build to cross-check.
	 */
	programAddressing?: boolean;
	/**
	 * Compiler options selected by the current module's Rspack layer. Unknown
	 * layers retain the top-level compiler options. Runtime aliases remain a
	 * class-plugin concern and cannot be configured by the standalone loader.
	 */
	layerSpecializations?: Readonly<Record<string, OctaneRspackLoaderLayerSpecializationOptions>>;
	/**
	 * Mixed-toolchain ownership gate: when `true`, a project `.tsrx` is
	 * Octane's by extension, and a project `.tsx` (full compile) or plain
	 * `.ts`/`.js` (hook slotting) is Octane's only when it opens with a
	 * leading `@jsxImportSource octane` pragma comment (any registered
	 * renderer's intrinsics module also counts). Unmarked project modules
	 * pass through to the host framework's own pipeline. Installed and
	 * linked packages keep their Octane package-manifest decision.
	 * @default false
	 */
	requireDirective?: boolean;
}

export interface OctaneRspackPluginOptions extends OctaneRspackLoaderOptions {
	/**
	 * The app's data worker module, which calls `serveDataOwner` from
	 * `octane/data`. Client builds emit it as the `octane-data-worker` entry at
	 * `_octane/data-worker.js` under `output.publicPath`, so every deploy's tabs
	 * share one owner through `sharedOwner`. Leave that entry out of the pages'
	 * HTML. A request resolved from the compiler's context.
	 */
	dataWorker?: string;
	/**
	 * The app's data client module, whose default export is
	 * `defineDataClient({ transport, listen?, persist? })` from `octane/data`.
	 * The plugin generates the data worker from it, emitted as `dataWorker` is,
	 * and `octane/data/client`, whose `openDataStore(account, options?)` opens a
	 * page's store over that worker. Not with `dataWorker`, and not with
	 * `data: false`. A path resolved from the compiler's context.
	 */
	dataClient?: string;
	/**
	 * Where the app's `module sharedWorker` blocks run. By default, in a worker
	 * of their own, `_octane/shared-worker-<hash>.js`. `'dataWorker'` also
	 * builds them into the data worker, which then serves a tab's calls and its
	 * data store on separate ports of one worker per `sharedWorkerScope`: pass
	 * the scope the same name the tab opens its store with. A tab whose build's
	 * blocks the data worker doesn't run, such as one of a newer deploy, still
	 * runs them in their own worker. Needs `dataWorker` or `dataClient`.
	 */
	sharedWorkerHost?: 'dataWorker';
	/**
	 * The `octane/data` contract check and the generated `octane/data/manifest`.
	 * On once the app imports `octane/data/manifest`; `true` turns the check on
	 * without it, and `false` turns both off.
	 */
	data?: boolean;
	/**
	 * octane/router file routes: writes `src/routeTree.gen.ts` from the route
	 * files under `src/routes` before each build, and watches that directory for
	 * added and removed files. An object moves either path, resolved from the
	 * compiler's context.
	 */
	routes?: boolean | RouteFilesOptions;
	/** Build intent for SSR metadata; independent of optimization/HMR settings. */
	clientBuildMode?: 'production' | 'development';
	/**
	 * @experimental Prove primitive DOM text children from the TypeScript project
	 * in one-shot production builds. Relative paths resolve from the plugin root.
	 * Requires the optional TypeScript peer. Uses one main-thread checker per
	 * compiler, and typed modules bypass Rspack's persistent module cache so
	 * imported type edits are observed on the next build. Watch/HMR and
	 * development builds retain syntax-only classification. Configure the same
	 * tsconfig and renderers for browser and server compilation.
	 * @default undefined
	 */
	textTypes?: { tsconfig: string };
	/**
	 * @experimental Fold proven CSS-module strings in one-shot production builds.
	 * `true` accepts only pure, initialized named ESM string exports. A provider
	 * may additionally authenticate immutable exports against the exact completed
	 * loader source; ordinary mutable default maps are not constants. The provider
	 * runs on the main thread, never in a loader worker. Malformed or stale facts
	 * fail the build. Native `css/module`, development, HMR, and watch builds keep
	 * their ordinary compilation. Eligible consumers are rebuilt once and are not
	 * stored in Rspack's persistent module cache. Requires the class plugin.
	 * @default false
	 */
	cssModuleConstants?: boolean | OctaneRspackCssModuleConstantsProvider;
	/**
	 * Compile Octane modules in Rspack worker threads. Enabled by default with
	 * at most four workers; set `false` to keep compilation on the main thread.
	 * Provide `maxWorkers` to request a different shared worker-pool limit.
	 * @default true
	 */
	parallel?: boolean | { maxWorkers?: number };
	/**
	 * Compiler and exact-runtime overrides selected by the current module's
	 * Rspack layer. Unknown layers retain the top-level plugin options.
	 */
	layerSpecializations?: Readonly<Record<string, OctaneRspackLayerSpecializationOptions>>;
	/**
	 * Override the exact module used for plain `octane` imports in this graph.
	 * Universal host integrations use this to share one hook/context runtime
	 * between compiled templates and plain TypeScript custom hooks.
	 */
	runtime?: string;
	/**
	 * Add Rspack's built-in SWC loader to strip TypeScript after Octane runs.
	 * Disable this when another rule already owns TypeScript transpilation.
	 * @default true
	 */
	transpile?: boolean;
}

export interface OctaneRspackSourceSite {
	readonly name: string;
	readonly line: number;
	readonly column: number;
}

export interface OctaneLynxBlockComponentRequirements extends OctaneRspackSourceSite {
	readonly exportKind: 'named' | 'default' | null;
	readonly hooks: readonly OctaneRspackSourceSite[];
}

export interface OctaneLynxOpaqueRuntimeAccess extends OctaneRspackSourceSite {
	readonly name:
		| 'commonjs-require'
		| 'dynamic-import'
		| 'export-all'
		| 'import-equals'
		| 'namespace-export'
		| 'unknown-export';
}

export interface OctaneLynxBlockSemanticRequirements {
	readonly version: 1;
	readonly runtimeUses: readonly OctaneRspackSourceSite[];
	readonly runtimeExports: readonly OctaneRspackSourceSite[];
	/** Runtime access forms whose selected public API cannot be proven statically. */
	readonly opaqueRuntimeAccesses: readonly OctaneLynxOpaqueRuntimeAccess[];
	readonly components: readonly OctaneLynxBlockComponentRequirements[];
}

export interface OctaneLynxBlockThreadFunctionRequirement {
	readonly kind: 'background' | 'main-thread';
	readonly id: string;
	readonly line: number;
	readonly column: number;
	readonly captures: readonly string[];
}

export type OctaneLynxBlockKeyedRowRequirement =
	| {
			readonly kind: 'local-component';
			readonly name: string;
			readonly hooks: readonly OctaneRspackSourceSite[];
	  }
	| {
			readonly kind: 'external-component' | 'inline-host';
			readonly name: string;
	  }
	| {
			readonly kind: 'dynamic-component' | 'unknown';
			readonly name: null;
	  };

export interface OctaneLynxBlockKeyedRangeRequirement {
	readonly line: number;
	readonly column: number;
	readonly empty: boolean;
	readonly nested: boolean;
	readonly lastChild: boolean;
	readonly row: OctaneLynxBlockKeyedRowRequirement;
}

export interface OctaneLynxBlockTemplateFeatureRequirement {
	readonly kind:
		| 'activity'
		| 'component'
		| 'component-hole'
		| 'local-component'
		| 'fragment'
		| 'host-ref'
		| 'if'
		| 'inline-render-prop'
		| 'native-list'
		| 'portal'
		| 'program-root-event'
		| 'renderable-hole'
		| 'switch'
		| 'try';
	readonly name: string | null;
	readonly line: number;
	readonly column: number;
}

export interface OctaneLynxBlockFeatureRequirements {
	readonly version: 2;
	readonly threadFunctions: readonly OctaneLynxBlockThreadFunctionRequirement[];
	readonly mainThreadProps: readonly OctaneRspackSourceSite[];
	readonly templateFeatures: readonly OctaneLynxBlockTemplateFeatureRequirement[];
	readonly keyedRanges: readonly OctaneLynxBlockKeyedRangeRequirement[];
}

export interface OctaneRspackBuildInfo {
	canonicalId: string;
	/** Resource query retained separately from the canonical source identity. */
	resourceQuery?: string;
	/** `server-stubs`: an `x.tsrx?server` module, only the file's `module server` exports. */
	transformKind: 'compile' | 'slots' | 'client-only-stub' | 'server-stubs';
	streamedSignals?: true;
	serverRpc: boolean;
	/** Strict-independent Hydrate templates completed into the emitted client manifest. */
	independentWidgets?: readonly {
		readonly version: 1;
		readonly boundaryId: string;
		readonly moduleId: string;
		readonly exportName: string;
		readonly request: string;
		readonly captureSchema: readonly { readonly name: string; readonly type: 'json' }[];
		readonly hookSeed: number;
		readonly idSeed: number;
		readonly signalSites: readonly string[];
		readonly styles: readonly string[];
		readonly parentDependencies: false;
	}[];
	/** Universal host runtime/thread identity, when this module was specialized. */
	universalRuntime?: OctaneUniversalRuntimeOptions;
	/** Build-time proof of how many universal plans received resident-program addresses. */
	mainThreadProgramCoverage?: {
		readonly total: number;
		readonly addressed: number;
	};
	/** Compiler-proved native Template Definition coverage and visibility shape. */
	lynxElementTemplateCoverage?: {
		readonly total: number;
		readonly lowered: number;
		readonly visibilitySlots: number;
	};
	/** Native Template Definitions emitted out of band from main-thread JavaScript. */
	lynxElementTemplates?: readonly {
		readonly templateId: string;
		readonly compiledTemplate: Readonly<Record<string, unknown>>;
		readonly sourceFile: string;
	}[];
	/**
	 * Module-local authored facts for a later Block-core graph selector. This is
	 * not, by itself, a compatibility or selection decision.
	 */
	lynxBlockSemanticRequirements?: OctaneLynxBlockSemanticRequirements;
	/** Module-local thread/ref/worklet and keyed-row topology facts. */
	lynxBlockFeatureRequirements?: OctaneLynxBlockFeatureRequirements;
	/** Stable identity shared by the client compile and its inert server stub. */
	clientReference?: {
		readonly id: string;
		readonly moduleId: string;
		readonly renderer: string;
	};
}

export declare class OctaneRspackPlugin implements RspackPluginInstance {
	constructor(options?: OctaneRspackPluginOptions);
	readonly options: Readonly<OctaneRspackPluginOptions>;
	/** Raw installed packages discovered from Octane package manifests after compilation starts. */
	sourceDependencies: readonly string[];
	apply(compiler: Compiler): void;
}

export declare function octaneRspack(options?: OctaneRspackPluginOptions): OctaneRspackPlugin;

/** Infer client/server compilation from standard Rspack target names. */
export declare function inferRspackEnvironment(target: unknown): OctaneRspackEnvironment;

/** Read the serializable metadata emitted by the loader for app-level collectors. */
export declare function getOctaneRspackBuildInfo(module: unknown): OctaneRspackBuildInfo | null;

/**
 * Select compiler options for one Rspack NormalModule's next build.
 * Framework integrations use this after a whole-graph proof and then rebuild
 * that exact module; unrelated graphs retain the configured compiler options.
 */
export declare function setOctaneRspackModuleCompilerOptions(
	module: object,
	options: {
		readonly renderers?: OctaneRendererConfigOptions | OctaneResolvedRendererConfig;
		readonly mainThreadProgramBackend?: OctaneMainThreadProgramBackendOption;
	},
): void;
