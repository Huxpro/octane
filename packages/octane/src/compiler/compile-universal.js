/**
 * Experimental universal-target lowering.
 *
 * This is intentionally separate from the mature DOM planner. It lowers host
 * JSX to immutable host/range/text/slot plans plus explicit component and
 * control-flow descriptors. The resulting JSX-free AST is handed directly to
 * the client hook/dependency pass with its final runtime imports already routed
 * to the selected renderer module.
 */
import { builders as b, clone_ast_node, DIAGNOSTIC_CODES, parseModule } from '@tsrx/core';
import { createStyleScopePass } from './style-scopes.js';
import { adoptTemplateShape } from './parser-template-shape.js';
import { normalizeUniversalRuntime } from './universal-runtime.js';
import { createContextSourceFacts } from './context-provider.js';
import { inheritGeneratedOrigin } from './generated-origin.js';
import { IMMUTABLE_AMBIENT_GLOBALS, SETUP_PURE_GLOBAL_CALLEES } from './ambient-globals.js';
import { ARM_BREAK_MESSAGE, ARM_VALUE_RETURN_MESSAGE, armJump } from './arm-exits.js';
import { importsSignalModule, nativeReadOptions } from './native-read-diagnostics.js';

// Keep CSS transformation in the DOM/SSR scope pass; only delivery is host-specific.
const { applyStyleScopes } = createStyleScopePass({
	inheritOriginLoc: inheritGeneratedOrigin,
	markSynthesized: (node) => {
		if (node != null) (node.metadata ??= {}).tsrx_synthesized_origin = true;
		return node;
	},
	markSynthesizedAttr: (attr) => {
		for (const node of [attr.name, attr.value]) {
			if (node != null) (node.metadata ??= {}).tsrx_synthesized_origin = true;
		}
		return attr;
	},
	headResourceKind: () => null,
	isCompositeJsxTag: (node) => {
		const name = node.openingElement?.name;
		return (
			name?.type === 'JSXMemberExpression' ||
			(name?.type === 'JSXIdentifier' && /^[A-Z]/.test(name.name))
		);
	},
	isStyleCall: (node) =>
		node?.type === 'CallExpression' &&
		node.callee?.type === 'Identifier' &&
		node.callee.name === 'style' &&
		node.arguments.length === 1,
});

function scopeUniversalStyles(ast, state) {
	if (!rendererHasCapability(state, 'scoped-styles')) return ast;
	state.helpers.normalizeClass = allocName(
		state,
		`${state.planPrefix ?? '__octane'}NormalizeClass`,
	);
	const ctx = {
		cssInjections: [],
		runtimeNeeded: new Set(),
		mode: 'client',
		normalizeClassName: state.helpers.normalizeClass,
		// A signals module keeps class handles bindable: the chain is appended at runtime.
		scopedClassName: state.signalModule
			? (state.helpers.scopedClass = allocName(
					state,
					`${state.planPrefix ?? '__octane'}ScopedClass`,
				))
			: undefined,
	};
	const body = ast.body.map((node) => applyStyleScopes(node, ctx).node);
	if (ctx.runtimeNeeded.has('normalizeClass')) referenceHelper(state, 'normalizeClass');
	if (ctx.runtimeNeeded.has('scopedClass')) referenceHelper(state, 'scopedClass');
	state.styles = ctx.cssInjections.sort((a, b) => a.order - b.order);
	return { ...ast, body };
}

// A captured class string does not transport the owner's CSS into another
// renderer. Diagnose statically identifiable theme captures, including aliases,
// while allowing themes declared inside the specialized unit itself.
function validateRegionStyleCaptures(ast, authoredAst, state) {
	if (!authoredAst || !rendererHasCapability(state, 'scoped-styles')) return;
	const walk = (node, visit, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		visit(node, parent, key);
		forEachRuntimeAstChild(node, (child, childKey) => walk(child, visit, node, childKey));
	};
	const includedStyles = new Set();
	walk(ast, (node) => {
		if (node.type === 'JSXStyleElement') includedStyles.add(node.start);
	});
	const lexical = createLexicalAnalysis(authoredAst);
	const declarations = [];
	const bindings = new Map();
	walk(authoredAst, (node) => {
		if (node.type !== 'VariableDeclarator' || !node.init) return;
		const record = { init: node.init, external: false, users: [] };
		declarations.push(record);
		const names = new Set();
		addPatternNames(node.id, names);
		for (const name of names) {
			const scope = lexical.resolveBinding(
				lexical.nodeScopes.get(node.id) ?? lexical.rootScope,
				name,
			)?.scope;
			if (!scope) continue;
			if (!bindings.has(scope)) bindings.set(scope, new Map());
			bindings.get(scope).set(name, record);
		}
	});
	const bindingFor = (node) => {
		const scope = lexical.resolveBinding(
			lexical.nodeScopes.get(node) ?? lexical.rootScope,
			node.name,
		)?.scope;
		return bindings.get(scope)?.get(node.name);
	};
	const queue = [];
	for (const record of declarations) {
		walk(record.init, (node) => {
			if (node.type === 'JSXStyleElement' && !includedStyles.has(node.start))
				record.external = true;
		});
		for (const capture of collectEntryCaptures(record.init, new Set())) {
			for (const node of capture.nodes) bindingFor(node)?.users.push(record);
		}
		if (record.external) queue.push(record);
	}
	for (let index = 0; index < queue.length; index++) {
		for (const user of queue[index].users) {
			if (!user.external) {
				user.external = true;
				queue.push(user);
			}
		}
	}
	const externalReferences = new Map();
	walk(authoredAst, (node, parent, key) => {
		if (
			node.type === 'Identifier' &&
			isIdentifierReference(node, parent, key, lexical) &&
			bindingFor(node)?.external
		) {
			externalReferences.set(node.start, node.name);
		}
	});
	for (const capture of collectEntryCaptures(ast, new Set())) {
		for (const node of capture.nodes) {
			if (!externalReferences.has(node.start)) continue;
			throw universalError(
				'OCTANE_UNIVERSAL_THEME_BOUNDARY',
				state.filename,
				node,
				`theme ${JSON.stringify(externalReferences.get(node.start))} crosses a renderer boundary without its CSS; declare the theme inside the universal region or in a module compiled for that renderer.`,
			);
		}
	}
}

// Register before HMR scaffolding: a throwing host must not install its cleanup.
function universalStyleStatementsAst(state, origin) {
	if (!state.styles?.length) return [];
	state.helpers.styles = allocName(state, `${state.planPrefix ?? '__octane'}RegisterStyles`);
	const call = generatedCall(
		referenceHelper(state, 'styles'),
		[
			b.literal(`${state.filename}${state.planPrefix ? `#${state.planPrefix}` : ''}`),
			b.array(
				state.styles.map((sheet) =>
					jsonValueToAst(
						{ id: sheet.hash, css: sheet.css },
						sheet.origins?.[0] ?? sheet.origin ?? origin,
					),
				),
			),
		],
		origin,
	);
	if (!state.hmr) return [inheritGeneratedOrigin(b.stmt(call), origin)];
	state.styleDisposal = allocName(state, `${state.planPrefix ?? '__octane'}DisposeStyles`);
	return [generatedConst(state.styleDisposal, call, origin)];
}

// Keep this catalogue in the compiler, never in generated application code. It
// is the union of actual constructor exports from Three r156, r172, and r183,
// so an authored built-in gets a tree-shakable named import while custom host
// names and primitives remain on their explicit-registration paths.
const THREE_BUILTIN_CONSTRUCTORS = new Set([
	'AmbientLight',
	'AmbientLightProbe',
	'AnimationAction',
	'AnimationClip',
	'AnimationLoader',
	'AnimationMixer',
	'AnimationObjectGroup',
	'AnimationUtils',
	'ArcCurve',
	'ArrayCamera',
	'ArrowHelper',
	'Audio',
	'AudioAnalyser',
	'AudioContext',
	'AudioListener',
	'AudioLoader',
	'AxesHelper',
	'BatchedMesh',
	'BezierInterpolant',
	'Bone',
	'BooleanKeyframeTrack',
	'Box2',
	'Box3',
	'Box3Helper',
	'BoxGeometry',
	'BoxHelper',
	'BufferAttribute',
	'BufferGeometry',
	'BufferGeometryLoader',
	'Camera',
	'CameraHelper',
	'CanvasTexture',
	'CapsuleGeometry',
	'CatmullRomCurve3',
	'CircleGeometry',
	'Clock',
	'Color',
	'ColorKeyframeTrack',
	'CompressedArrayTexture',
	'CompressedCubeTexture',
	'CompressedTexture',
	'CompressedTextureLoader',
	'ConeGeometry',
	'Controls',
	'CubeCamera',
	'CubeDepthTexture',
	'CubeTexture',
	'CubeTextureLoader',
	'CubicBezierCurve',
	'CubicBezierCurve3',
	'CubicInterpolant',
	'Curve',
	'CurvePath',
	'CylinderGeometry',
	'Cylindrical',
	'Data3DTexture',
	'DataArrayTexture',
	'DataTexture',
	'DataTextureLoader',
	'DataUtils',
	'DepthTexture',
	'DirectionalLight',
	'DirectionalLightHelper',
	'DiscreteInterpolant',
	'DodecahedronGeometry',
	'EdgesGeometry',
	'EllipseCurve',
	'Euler',
	'EventDispatcher',
	'ExternalTexture',
	'ExtrudeGeometry',
	'FileLoader',
	'Float16BufferAttribute',
	'Float32BufferAttribute',
	'Float64BufferAttribute',
	'Fog',
	'FogExp2',
	'FramebufferTexture',
	'Frustum',
	'FrustumArray',
	'GLBufferAttribute',
	'GridHelper',
	'Group',
	'HemisphereLight',
	'HemisphereLightHelper',
	'HemisphereLightProbe',
	'IcosahedronGeometry',
	'ImageBitmapLoader',
	'ImageLoader',
	'ImageUtils',
	'InstancedBufferAttribute',
	'InstancedBufferGeometry',
	'InstancedInterleavedBuffer',
	'InstancedMesh',
	'Int16BufferAttribute',
	'Int32BufferAttribute',
	'Int8BufferAttribute',
	'InterleavedBuffer',
	'InterleavedBufferAttribute',
	'Interpolant',
	'KeyframeTrack',
	'LOD',
	'LatheGeometry',
	'Layers',
	'Light',
	'LightProbe',
	'Line',
	'Line3',
	'LineBasicMaterial',
	'LineCurve',
	'LineCurve3',
	'LineDashedMaterial',
	'LineLoop',
	'LineSegments',
	'LinearInterpolant',
	'Loader',
	'LoaderUtils',
	'LoadingManager',
	'Material',
	'MaterialLoader',
	'Matrix2',
	'Matrix3',
	'Matrix4',
	'Mesh',
	'MeshBasicMaterial',
	'MeshDepthMaterial',
	'MeshDistanceMaterial',
	'MeshLambertMaterial',
	'MeshMatcapMaterial',
	'MeshNormalMaterial',
	'MeshPhongMaterial',
	'MeshPhysicalMaterial',
	'MeshStandardMaterial',
	'MeshToonMaterial',
	'NumberKeyframeTrack',
	'Object3D',
	'ObjectLoader',
	'OctahedronGeometry',
	'OrthographicCamera',
	'PMREMGenerator',
	'Path',
	'PerspectiveCamera',
	'Plane',
	'PlaneGeometry',
	'PlaneHelper',
	'PointLight',
	'PointLightHelper',
	'Points',
	'PointsMaterial',
	'PolarGridHelper',
	'PolyhedronGeometry',
	'PositionalAudio',
	'PropertyBinding',
	'PropertyMixer',
	'QuadraticBezierCurve',
	'QuadraticBezierCurve3',
	'Quaternion',
	'QuaternionKeyframeTrack',
	'QuaternionLinearInterpolant',
	'RawShaderMaterial',
	'Ray',
	'Raycaster',
	'RectAreaLight',
	'RenderTarget',
	'RenderTarget3D',
	'RenderTargetArray',
	'RingGeometry',
	'Scene',
	'ShaderMaterial',
	'ShadowMaterial',
	'Shape',
	'ShapeGeometry',
	'ShapePath',
	'ShapeUtils',
	'Skeleton',
	'SkeletonHelper',
	'SkinnedMesh',
	'Source',
	'Sphere',
	'SphereGeometry',
	'Spherical',
	'SphericalHarmonics3',
	'SplineCurve',
	'SpotLight',
	'SpotLightHelper',
	'Sprite',
	'SpriteMaterial',
	'StereoCamera',
	'StringKeyframeTrack',
	'TetrahedronGeometry',
	'Texture',
	'TextureLoader',
	'TextureUtils',
	'Timer',
	'TorusGeometry',
	'TorusKnotGeometry',
	'Triangle',
	'TubeGeometry',
	'Uint16BufferAttribute',
	'Uint32BufferAttribute',
	'Uint8BufferAttribute',
	'Uint8ClampedBufferAttribute',
	'Uniform',
	'UniformsGroup',
	'Vector2',
	'Vector3',
	'Vector4',
	'VectorKeyframeTrack',
	'VideoFrameTexture',
	'VideoTexture',
	'WebGL1Renderer',
	'WebGL3DRenderTarget',
	'WebGLArrayRenderTarget',
	'WebGLCubeRenderTarget',
	'WebGLMultipleRenderTargets',
	'WebGLRenderTarget',
	'WebGLRenderer',
	'WebXRController',
	'WireframeGeometry',
]);

const UNIVERSAL_RUNTIME_IMPORTS = new Set([
	'Activity',
	'cache',
	'cacheSignal',
	'Children',
	'descriptorChildren',
	'createContext',
	'createPortal',
	'lazy',
	'memo',
	'requestFormReset',
	'startTransition',
	'use',
	'useActionState',
	'useFormState',
	'useCallback',
	'useContext',
	'useDebugValue',
	'useDeferredValue',
	'useEffect',
	'useEffectEvent',
	'useFormStatus',
	'useId',
	'useImperativeHandle',
	'useInsertionEffect',
	'useLayoutEffect',
	'useLinkedState',
	'useMemo',
	'useOptimistic',
	'useReducer',
	'useRef',
	'useLazyRef',
	'useInitialValue',
	'useState',
	'useSyncExternalStore',
	'useTransition',
]);

// The layout phase API (#2309) needs a host that can read its committed layout
// synchronously, so a renderer opts in with `capabilities: ['layout-snapshot']`.
// Lynx's background thread cannot, and its renderer modules need not export these.
export const UNIVERSAL_LAYOUT_RUNTIME_IMPORTS = new Set([
	'RenderingPhase',
	'flushLayoutSync',
	'getPhase',
	'readLayout',
	'setLayoutSnapshotTiming',
	'useLayoutSnapshot',
	'writeLayout',
]);

// A renderer must opt in explicitly before main-thread metadata changes emitted
// code. This keeps universalRuntime useful as cache/diagnostic identity for
// ordinary renderers while allowing native first-screen programs to erase
// background-owned callbacks from their render-only specialization.
const MAIN_THREAD_RENDER_ONLY_CAPABILITY = 'main-thread-render-only';
const COMPONENT_SCOPE_FOR_CAPABILITY = 'component-scope-for';
const THREAD_FUNCTION_CAPABILITY = 'thread-functions';
const THREAD_DIRECTIVES = new Map([
	['main thread', 'main-thread'],
	['background only', 'background'],
]);
const UNIVERSAL_REALM_GLOBALS = new Set([
	'Array',
	'ArrayBuffer',
	'Atomics',
	'BigInt',
	'BigInt64Array',
	'BigUint64Array',
	'Boolean',
	'DataView',
	'Date',
	'Error',
	'EvalError',
	'FinalizationRegistry',
	'Float32Array',
	'Float64Array',
	'Function',
	'Infinity',
	'Int16Array',
	'Int32Array',
	'Int8Array',
	'Intl',
	'JSON',
	'Map',
	'Math',
	'NaN',
	'Number',
	'Object',
	'Promise',
	'Proxy',
	'RangeError',
	'ReferenceError',
	'Reflect',
	'RegExp',
	'Set',
	'SharedArrayBuffer',
	'String',
	'Symbol',
	'SyntaxError',
	'TypeError',
	'URIError',
	'Uint16Array',
	'Uint32Array',
	'Uint8Array',
	'Uint8ClampedArray',
	'WeakMap',
	'WeakRef',
	'WeakSet',
	'WebAssembly',
	'console',
	'decodeURI',
	'decodeURIComponent',
	'encodeURI',
	'encodeURIComponent',
	'escape',
	'eval',
	'globalThis',
	'isFinite',
	'isNaN',
	'parseFloat',
	'parseInt',
	'undefined',
	'unescape',
]);
const MAIN_THREAD_BACKGROUND_EFFECTS = new Set([
	'useEffect',
	'useEffectEvent',
	'useImperativeHandle',
	'useInsertionEffect',
	'useLayoutEffect',
]);

function isMainThreadRenderOnly(state) {
	return (
		state.universalRuntime?.thread === 'main-thread' &&
		rendererHasCapability(state, MAIN_THREAD_RENDER_ONLY_CAPABILITY)
	);
}

function isFirstScreenEvent(name, state) {
	return (state.renderer.firstScreenEvents ?? []).some((pattern) => hostPropMatches(name, pattern));
}

function unwrapFirstScreenExpression(node) {
	while (
		node &&
		(node.type === 'ParenthesizedExpression' ||
			node.type === 'ChainExpression' ||
			node.type === 'TSAsExpression' ||
			node.type === 'TSNonNullExpression' ||
			node.type === 'TSSatisfiesExpression' ||
			node.type === 'TSTypeAssertion')
	) {
		node = node.expression;
	}
	return node;
}

// Every emitted reference to a renderer helper goes through here, so a module
// imports exactly the helpers its output calls (UNIVERSAL_RENDERER_HELPER_IMPORTS).
function referenceHelper(state, key) {
	state.usedHelpers.add(key);
	return state.helpers[key];
}

function collectMainThreadFirstScreenEventExpressions(ast, state) {
	const erasedFunctions = new WeakSet();
	const erasedFunctionRoots = [];
	const directLeaves = new WeakSet();
	const collectValue = (expression) => {
		const value = unwrapFirstScreenExpression(expression);
		if (value?.type === 'ArrowFunctionExpression' || value?.type === 'FunctionExpression') {
			erasedFunctions.add(value);
			erasedFunctionRoots.push(expression);
			return;
		}
		if (value?.type === 'ConditionalExpression') {
			collectValue(value.consequent);
			collectValue(value.alternate);
			return;
		}
		if (value && typeof value === 'object') directLeaves.add(value);
	};
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if ((node.type === 'JSXElement' || node.type === 'Element') && !isComponentElement(node)) {
			for (const attribute of node.openingElement?.attributes ?? node.attributes ?? []) {
				if (
					attribute.type === 'JSXSpreadAttribute' ||
					attribute.type === 'SpreadAttribute' ||
					!isFirstScreenEvent(hostAttributeName(attribute, state), state)
				) {
					continue;
				}
				const value = attribute.value;
				if (
					value?.type === 'JSXExpressionContainer' &&
					value.expression &&
					value.expression.type !== 'JSXEmptyExpression'
				) {
					collectValue(value.expression);
				}
			}
		}
		forEachRuntimeAstChild(node, visit);
	};
	visit(ast);
	return { directLeaves, erasedFunctions, erasedFunctionRoots };
}

function eraseMainThreadEventOnlyCallbacks(ast, state, lexicalAnalysis, erasedArguments) {
	const { nodeScopes, resolveBinding, rootScope } = lexicalAnalysis;
	const { directLeaves, erasedFunctions, erasedFunctionRoots } =
		collectMainThreadFirstScreenEventExpressions(ast, state);
	erasedArguments.push(...erasedFunctionRoots);
	const candidates = [];
	const seen = new WeakSet();
	const collect = (node) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) collect(child);
			return;
		}
		if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
			const direct = unwrapFirstScreenExpression(node.init);
			const call =
				node.init?.type === 'CallExpression' &&
				node.init.callee?.type === 'Identifier' &&
				state.runtimeImports.get(node.init.callee.name) === 'useCallback' &&
				resolveBinding(nodeScopes.get(node.init.callee) ?? rootScope, node.init.callee.name)
					?.importSource?.value === 'octane'
					? node.init
					: null;
			const callback = unwrapFirstScreenExpression(call === null ? direct : call.arguments?.[0]);
			const binding = resolveBinding(nodeScopes.get(node.id) ?? rootScope, node.id.name);
			if (
				(callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression') &&
				binding !== null &&
				binding.scope !== rootScope
			) {
				candidates.push({
					name: node.id.name,
					scope: binding.scope,
					initializer: node.init,
					call,
					callback: call === null ? callback : call.arguments[0],
					direct: call === null,
				});
			}
		}
		forEachRuntimeAstChild(node, collect);
	};
	collect(ast);

	for (const candidate of candidates) {
		let unsafe = false;
		const directEventReferences = [];
		const visited = new WeakSet();
		const visit = (node, eventExpression = null, parent = null, parentKey = null) => {
			if (!node || typeof node !== 'object' || visited.has(node) || unsafe) return;
			visited.add(node);
			if (node === candidate.callback) return;
			if (Array.isArray(node)) {
				for (const child of node) visit(child, eventExpression, parent, parentKey);
				return;
			}
			const event = erasedFunctions.has(node) ? node : eventExpression;
			if (
				node.type === 'Identifier' &&
				node.name === candidate.name &&
				isIdentifierReference(node, parent, parentKey, lexicalAnalysis) &&
				resolveBinding(nodeScopes.get(node) ?? rootScope, node.name)?.scope === candidate.scope
			) {
				if (event !== null) {
					// The whole function value becomes the first-screen sentinel, so
					// neither its body nor anything captured by it is evaluated here.
				} else if (directLeaves.has(node)) {
					directEventReferences.push(node);
				} else {
					unsafe = true;
				}
				return;
			}
			for (const [key, child] of Object.entries(node)) {
				if (AST_SKIP_KEYS.has(key)) continue;
				visit(child, event, node, key);
			}
		};
		visit(ast);
		if (unsafe) continue;
		const trailingArguments = candidate.call?.arguments?.slice(1) ?? [];
		const canEraseInitializer =
			candidate.direct || trailingArguments.every((argument) => argument?.type !== 'SpreadElement');
		if (canEraseInitializer) {
			const replacement =
				trailingArguments.length === 0
					? b.id('undefined')
					: b.sequence([...trailingArguments, b.id('undefined')]);
			state.astNodeReplacements.set(
				candidate.initializer,
				inheritGeneratedOrigin(replacement, candidate.initializer),
			);
			erasedArguments.push(candidate.callback);
		} else {
			state.astNodeReplacements.set(
				candidate.callback,
				inheritGeneratedOrigin(b.id('undefined'), candidate.callback),
			);
			erasedArguments.push(candidate.callback);
		}
		const proven = (state.provenFirstScreenEventExpressions ??= new WeakSet());
		for (const expression of directEventReferences) proven.add(expression);
	}
}

function firstScreenEventHelper(state) {
	state.helpers.firstScreenEvent ??= allocName(state, '__octaneFirstScreenEvent');
	return referenceHelper(state, 'firstScreenEvent');
}

// `code` is Octane's code for the mistake, or core's for one `@tsrx/core` also reports.
function universalError(code, filename, node, message) {
	const start = node?.loc?.start;
	const at = start ? ` at ${filename}:${start.line}:${start.column}` : '';
	return Object.assign(new Error(`Octane universal compiler: ${message}${at}`), { code });
}

const AST_SKIP_KEYS = new Set(['end', 'loc', 'metadata', 'parent', 'range', 'start']);
const PLAN_ORIGIN = Symbol('octane.universalPlanOrigin');

function withPlanOrigin(value, origin) {
	if (value && typeof value === 'object' && origin) {
		Object.defineProperty(value, PLAN_ORIGIN, {
			configurable: false,
			enumerable: false,
			value: origin,
			writable: false,
		});
	}
	return value;
}

function jsonValueToAst(value, origin) {
	const valueOrigin =
		value && typeof value === 'object' && value[PLAN_ORIGIN] ? value[PLAN_ORIGIN] : origin;
	let node;
	if (value === null) node = b.literal(null, 'null');
	else if (typeof value === 'string') node = b.literal(value, JSON.stringify(value));
	else if (typeof value === 'number' || typeof value === 'boolean') node = b.literal(value);
	else if (Array.isArray(value)) {
		node = b.array(value.map((item) => jsonValueToAst(item, valueOrigin)));
	} else {
		node = b.object(
			Object.entries(value).map(([key, item]) =>
				b.prop('init', b.literal(key, JSON.stringify(key)), jsonValueToAst(item, valueOrigin)),
			),
		);
	}
	return inheritGeneratedOrigin(node, valueOrigin);
}

function generatedIdentifier(name, origin) {
	return inheritGeneratedOrigin(b.id(name), origin);
}

function generatedCall(callee, args, origin) {
	return inheritGeneratedOrigin(b.call(callee, ...args), origin);
}

function generatedArrow(params, body, origin) {
	return inheritGeneratedOrigin(b.arrow(params, body), origin);
}

function generatedConst(name, init, origin, kind = 'const') {
	const declaration =
		kind === 'let' ? b.let(name, init) : kind === 'var' ? b.var(name, init) : b.const(name, init);
	return inheritGeneratedOrigin(declaration, origin);
}

function isTemplateNode(node) {
	return (
		node?.type === 'JSXElement' ||
		node?.type === 'Element' ||
		node?.type === 'JSXFragment' ||
		node?.type === 'Fragment' ||
		node?.type === 'JSXForExpression' ||
		node?.type === 'JSXIfExpression' ||
		node?.type === 'JSXSwitchExpression' ||
		node?.type === 'JSXTryExpression' ||
		node?.type === 'JSXCodeBlock'
	);
}

function universalStyleError(node, state) {
	return universalError(
		'OCTANE_UNIVERSAL_STYLE',
		state.filename,
		node,
		rendererHasCapability(state, 'scoped-styles')
			? 'scoped-styles supports static raw CSS blocks, not browser <style> elements or stylesheet resources.'
			: 'scoped <style> requires renderer capabilities: ["scoped-styles"] and a registerUniversalStyles export.',
	);
}

function assertNoResidualTemplate(node, state, context) {
	if (node == null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) assertNoResidualTemplate(child, state, context);
		return;
	}
	if (node.type === 'JSXStyleElement') {
		throw universalStyleError(node, state);
	}
	if (
		typeof node.type === 'string' &&
		(node.type.startsWith('JSX') || node.type === 'Element' || node.type === 'Fragment')
	) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			node,
			`JSX in ${context} requires universal plan lowering and cannot fall back to DOM codegen.`,
		);
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === 'loc' || key === 'start' || key === 'end') continue;
		assertNoResidualTemplate(value, state, context);
	}
}

// Signal hook entries whose hooks need the DOM or server runtime, and the twin a
// universal module imports in their place: its hooks use the universal owner.
const UNIVERSAL_SIGNAL_REQUESTS = {
	'octane/signals/client': 'octane/signals/universal',
	'octane/signals/server': 'octane/signals/universal',
};

function rendererBindsSignals(renderer) {
	return Array.isArray(renderer?.capabilities) && renderer.capabilities.includes('signal-bindings');
}

/**
 * A renderer with signal bindings owns the optional signal hooks of its modules
 * (`useSignal$`): route their entry to the universal twin, so the module never
 * reaches the DOM runtime. Hook slots key the call by its imported name, which
 * the twin keeps.
 */
function routeUniversalSignalImports(ast, renderer) {
	if (!rendererBindsSignals(renderer)) return ast;
	let body = null;
	for (let index = 0; index < (ast.body?.length ?? 0); index++) {
		const node = ast.body[index];
		if (
			(node.type !== 'ImportDeclaration' &&
				node.type !== 'ExportNamedDeclaration' &&
				node.type !== 'ExportAllDeclaration') ||
			!Object.hasOwn(UNIVERSAL_SIGNAL_REQUESTS, node.source?.value)
		)
			continue;
		const target = UNIVERSAL_SIGNAL_REQUESTS[node.source.value];
		body ??= ast.body.slice();
		body[index] = {
			...node,
			source: { ...node.source, value: target, raw: JSON.stringify(target) },
		};
	}
	return body === null ? ast : { ...ast, body };
}

function validateRuntimeImports(ast, state) {
	for (const node of ast.body ?? []) {
		if (node.type !== 'ImportDeclaration' || node.source?.value !== 'octane') continue;
		if (node.importKind === 'type') continue;
		for (const specifier of node.specifiers ?? []) {
			if (specifier.importKind === 'type') continue;
			if (specifier.type !== 'ImportSpecifier') {
				throw universalError(
					'OCTANE_UNIVERSAL_UNSUPPORTED',
					state.filename,
					specifier,
					'universal renderer modules require named imports from octane.',
				);
			}
			const imported = specifier.imported?.name ?? specifier.imported?.value;
			if (specifier.local?.name) state.runtimeImports.set(specifier.local.name, imported);
			if (UNIVERSAL_LAYOUT_RUNTIME_IMPORTS.has(imported)) {
				if (rendererHasCapability(state, 'layout-snapshot')) continue;
				throw universalError(
					'OCTANE_UNIVERSAL_UNSUPPORTED',
					state.filename,
					specifier,
					`runtime import ${JSON.stringify(imported)} requires renderer capabilities: ["layout-snapshot"].`,
				);
			}
			if (!UNIVERSAL_RUNTIME_IMPORTS.has(imported)) {
				throw universalError(
					'OCTANE_UNIVERSAL_UNSUPPORTED',
					state.filename,
					specifier,
					`runtime import ${JSON.stringify(imported)} has no universal renderer implementation.`,
				);
			}
		}
	}
}

const NON_RUNTIME_AST_KEYS = new Set([
	'end',
	'implements',
	'loc',
	'metadata',
	'returnType',
	'start',
	'superTypeArguments',
	'superTypeParameters',
	'typeAnnotation',
	'typeArguments',
	'typeParameters',
]);
const RUNTIME_TYPESCRIPT_NODES = new Set([
	'TSAsExpression',
	'TSEnumBody',
	'TSEnumDeclaration',
	'TSEnumMember',
	'TSExportAssignment',
	'TSImportEqualsDeclaration',
	'TSInstantiationExpression',
	'TSModuleBlock',
	'TSModuleDeclaration',
	'TSNonNullExpression',
	'TSParameterProperty',
	'TSQualifiedName',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
]);

export function forEachRuntimeAstChild(node, visit) {
	if (
		typeof node?.type === 'string' &&
		node.type.startsWith('TS') &&
		!RUNTIME_TYPESCRIPT_NODES.has(node.type)
	) {
		return;
	}
	for (const [key, value] of Object.entries(node)) {
		if (NON_RUNTIME_AST_KEYS.has(key) || value === null || typeof value !== 'object') continue;
		if (Array.isArray(value)) {
			for (const child of value) visit(child, key);
		} else {
			visit(value, key);
		}
	}
}

function forbiddenImportMatch(source, forbidden) {
	return forbidden.find((packageId) => source === packageId || source.startsWith(`${packageId}/`));
}

function validateForbiddenImports(
	ast,
	state,
	validation,
	isAuthored,
	lexicalAnalysis = null,
	referencedStaticSources = null,
) {
	const forbidden = validation.forbiddenImports;
	if (!forbidden || forbidden.length === 0) return;
	const { nodeScopes, rootScope, isBound } = lexicalAnalysis ?? createLexicalAnalysis(ast);
	const requests = [];
	const collectRequest = (sourceNode, kind = 'import') => {
		const source = sourceNode?.value;
		if (
			typeof source !== 'string' ||
			!isThreadNodeActive(state, sourceNode) ||
			isThreadImportElided(state, sourceNode) ||
			(!isAuthored(sourceNode) && !referencedStaticSources?.has(sourceNode))
		) {
			return;
		}
		const matched = forbiddenImportMatch(source, forbidden);
		if (matched !== undefined) requests.push({ kind, matched, source, sourceNode });
	};
	for (const node of ast.body ?? []) {
		let sourceNode = null;
		if (
			node.type === 'ImportDeclaration' ||
			node.type === 'ExportNamedDeclaration' ||
			node.type === 'ExportAllDeclaration'
		) {
			sourceNode = node.source;
		} else if (node.type === 'TSImportEqualsDeclaration') {
			sourceNode = node.moduleReference?.expression;
		}
		collectRequest(sourceNode);
	}
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (!isThreadNodeActive(state, node)) return;
		if (node.type === 'ImportExpression') collectRequest(node.source);
		if (node.type === 'CallExpression') {
			let bindingName = null;
			if (node.callee?.type === 'Identifier' && node.callee.name === 'require') {
				bindingName = 'require';
			} else if (
				(node.callee?.type === 'MemberExpression' ||
					node.callee?.type === 'OptionalMemberExpression') &&
				node.callee.object?.type === 'Identifier' &&
				node.callee.object.name === 'module'
			) {
				const propertyName = node.callee.computed
					? node.callee.property?.value
					: node.callee.property?.name;
				if (propertyName === 'require') bindingName = 'module';
			}
			const scope = nodeScopes.get(node) ?? rootScope;
			if (bindingName !== null && !isBound(scope, bindingName)) {
				collectRequest(node.arguments?.[0], 'CommonJS require');
			}
		}
		forEachRuntimeAstChild(node, visit);
	};
	visit(ast);
	if (requests.length > 0) {
		requests.sort((left, right) => (left.sourceNode.start ?? 0) - (right.sourceNode.start ?? 0));
		const { kind, matched, source, sourceNode } = requests[0];
		throw universalError(
			'OCTANE_RENDERER_VALIDATION',
			state.filename,
			sourceNode,
			`renderer ${JSON.stringify(state.renderer.id)} forbids static ${kind} ${JSON.stringify(source)} (matched ${JSON.stringify(matched)}).`,
		);
	}
}

function createLexicalScope(parent, isFunction = false) {
	const scope = { bindings: new Set(), functionScope: null, importSources: new Map(), parent };
	scope.functionScope = isFunction ? scope : (parent?.functionScope ?? scope);
	return scope;
}

// Rewrites are copy-on-write, so an analysis depends only on its root node.
// A pass that leaves the module unchanged hands the next pass the same root,
// which reuses this analysis instead of walking the module again. Callers
// share the result, so it is frozen; copy it to attach pass-local state.
const lexicalAnalyses = new WeakMap();

export function createLexicalAnalysis(ast) {
	let analysis = lexicalAnalyses.get(ast);
	if (analysis !== undefined) return analysis;
	const bindingNodes = new WeakSet();
	const nonReferenceNodes = new WeakSet();
	const nodeScopes = new WeakMap();
	const rootScope = createLexicalScope(null, true);
	const hasBinding = (scope, name) => {
		for (let current = scope; current; current = current.parent) {
			if (current.bindings.has(name)) return true;
		}
		return false;
	};
	const commonJsSource = (node, scope) => {
		if (node?.type !== 'CallExpression') return null;
		if (
			node.callee?.type === 'Identifier' &&
			node.callee.name === 'require' &&
			!hasBinding(scope, 'require')
		) {
			return node.arguments?.[0] ?? null;
		}
		if (
			(node.callee?.type === 'MemberExpression' ||
				node.callee?.type === 'OptionalMemberExpression') &&
			node.callee.object?.type === 'Identifier' &&
			node.callee.object.name === 'module' &&
			!hasBinding(scope, 'module')
		) {
			const propertyName = node.callee.computed
				? node.callee.property?.value
				: node.callee.property?.name;
			if (propertyName === 'require') return node.arguments?.[0] ?? null;
		}
		return null;
	};
	const declarePattern = (pattern, scope, importSource = null) => {
		if (!pattern) return;
		if (pattern.type === 'Identifier') {
			if (scope !== null) {
				scope.bindings.add(pattern.name);
				if (importSource !== null) scope.importSources.set(pattern.name, importSource);
			}
			bindingNodes.add(pattern);
			return;
		}
		if (pattern.type === 'RestElement') {
			declarePattern(pattern.argument, scope, importSource);
			return;
		}
		if (pattern.type === 'AssignmentPattern') {
			declarePattern(pattern.left, scope, importSource);
			return;
		}
		if (pattern.type === 'TSParameterProperty') {
			declarePattern(pattern.parameter, scope, importSource);
			return;
		}
		if (pattern.type === 'ArrayPattern') {
			for (const element of pattern.elements ?? []) {
				declarePattern(element, scope, importSource);
			}
			return;
		}
		if (pattern.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				declarePattern(property.argument ?? property.value, scope, importSource);
			}
		}
	};
	const visitScopes = (node, scope) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visitScopes(child, scope);
			return;
		}
		nodeScopes.set(node, scope);

		if (node.type === 'ImportDeclaration') {
			if (node.importKind !== 'type') {
				for (const specifier of node.specifiers ?? []) {
					if (specifier.importKind !== 'type' && specifier.local) {
						declarePattern(specifier.local, scope, node.source);
					}
				}
			}
			forEachRuntimeAstChild(node, (child) => visitScopes(child, scope));
			return;
		}
		if (
			node.type === 'ExportNamedDeclaration' &&
			(node.source != null || node.exportKind === 'type')
		) {
			for (const specifier of node.specifiers ?? []) {
				if (specifier.local) nonReferenceNodes.add(specifier.local);
				if (specifier.exported) nonReferenceNodes.add(specifier.exported);
			}
			forEachRuntimeAstChild(node, (child) => visitScopes(child, scope));
			return;
		}
		if (node.type === 'VariableDeclaration') {
			const bindingScope = node.kind === 'var' ? scope.functionScope : scope;
			for (const declaration of node.declarations ?? []) {
				declarePattern(
					declaration.id,
					node.declare === true ? null : bindingScope,
					node.declare === true ? null : commonJsSource(declaration.init, scope),
				);
			}
			forEachRuntimeAstChild(node, (child) => visitScopes(child, scope));
			return;
		}
		if (
			node.type === 'FunctionDeclaration' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ArrowFunctionExpression'
		) {
			if (node.type === 'FunctionDeclaration' && node.id) declarePattern(node.id, scope);
			const parameterScope = createLexicalScope(scope, true);
			const binding = node.metadata?.octaneMutableComponent;
			const self = binding ? binding.self : node.type === 'FunctionExpression' ? node.id : null;
			if (self) declarePattern(self, parameterScope);
			for (const parameter of node.params ?? []) declarePattern(parameter, parameterScope);
			if (node.id) visitScopes(node.id, parameterScope);
			for (const parameter of node.params ?? []) visitScopes(parameter, parameterScope);
			const bodyScope = createLexicalScope(parameterScope, true);
			visitScopes(node.body, bodyScope);
			return;
		}
		if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
			if (node.declare === true) {
				if (node.id) declarePattern(node.id, null);
				return;
			}
			if (node.type === 'ClassDeclaration' && node.id) declarePattern(node.id, scope);
			for (const decorator of node.decorators ?? []) visitScopes(decorator, scope);
			const classScope = createLexicalScope(scope);
			if (node.id) {
				declarePattern(node.id, classScope);
				visitScopes(node.id, classScope);
			}
			visitScopes(node.superClass, classScope);
			visitScopes(node.body, classScope);
			return;
		}
		if (node.type === 'BlockStatement' || node.type === 'JSXCodeBlock') {
			const blockScope = createLexicalScope(scope);
			forEachRuntimeAstChild(node, (child) => visitScopes(child, blockScope));
			return;
		}
		if (node.type === 'StaticBlock') {
			const staticScope = createLexicalScope(scope, true);
			forEachRuntimeAstChild(node, (child) => visitScopes(child, staticScope));
			return;
		}
		if (
			node.type === 'ForStatement' ||
			node.type === 'ForInStatement' ||
			node.type === 'ForOfStatement' ||
			node.type === 'SwitchStatement'
		) {
			const blockScope = createLexicalScope(scope);
			forEachRuntimeAstChild(node, (child) => visitScopes(child, blockScope));
			return;
		}
		if (node.type === 'CatchClause') {
			const catchScope = createLexicalScope(scope);
			declarePattern(node.param, catchScope);
			visitScopes(node.param, catchScope);
			visitScopes(node.body, catchScope);
			return;
		}
		if (node.type === 'JSXSwitchExpression') {
			visitScopes(node.discriminant, scope);
			for (const arm of node.cases) {
				nodeScopes.set(arm, scope);
				visitScopes(arm.test, scope);
				visitScopes(arm.consequent, createLexicalScope(scope));
			}
			return;
		}
		if (node.type === 'JSXForExpression') {
			visitScopes(node.right, scope);
			const itemScope = createLexicalScope(scope);
			if (node.left?.type === 'VariableDeclaration') {
				for (const declaration of node.left.declarations ?? []) {
					declarePattern(declaration.id, itemScope);
				}
			} else {
				declarePattern(node.left, itemScope);
			}
			declarePattern(node.index, itemScope);
			visitScopes(node.left, itemScope);
			visitScopes(node.index, itemScope);
			visitScopes(node.key, itemScope);
			visitScopes(node.body, itemScope);
			visitScopes(node.empty, scope);
			return;
		}
		if (node.type === 'JSXTryExpression') {
			visitScopes(node.block, scope);
			visitScopes(node.pending, scope);
			if (node.handler) {
				const catchScope = createLexicalScope(scope);
				declarePattern(node.handler.param, catchScope);
				declarePattern(node.handler.resetParam, catchScope);
				visitScopes(node.handler.param, catchScope);
				visitScopes(node.handler.resetParam, catchScope);
				visitScopes(node.handler.body, catchScope);
			}
			return;
		}
		if (node.type === 'TSModuleDeclaration') {
			if (node.declare === true || node.kind === 'global') {
				if (node.id) declarePattern(node.id, null);
				return;
			}
			if (node.id) declarePattern(node.id, scope);
			const moduleScope = createLexicalScope(scope, true);
			if (node.id) {
				declarePattern(node.id, moduleScope);
				visitScopes(node.id, moduleScope);
			}
			visitScopes(node.body, moduleScope);
			return;
		}
		if (node.type === 'TSEnumDeclaration') {
			if (node.id) declarePattern(node.id, node.declare === true ? null : scope);
			if (node.declare === true) return;
			const enumScope = createLexicalScope(scope);
			if (node.id) declarePattern(node.id, enumScope);
			for (const member of node.body?.members ?? []) {
				if (member.computed !== true && member.id?.type === 'Identifier') {
					declarePattern(member.id, enumScope);
				}
			}
			forEachRuntimeAstChild(node, (child) => visitScopes(child, enumScope));
			return;
		}
		if (node.type === 'TSImportEqualsDeclaration') {
			if (node.id) {
				declarePattern(
					node.id,
					node.declare === true ? null : scope,
					node.moduleReference?.expression ?? null,
				);
			}
			if (node.declare === true) return;
			forEachRuntimeAstChild(node, (child) => visitScopes(child, scope));
			return;
		}

		forEachRuntimeAstChild(node, (child) => visitScopes(child, scope));
	};
	visitScopes(ast, rootScope);
	const resolveBinding = (scope, name) => {
		for (let current = scope; current; current = current.parent) {
			if (current.bindings.has(name)) {
				return {
					importSource: current.importSources.get(name) ?? null,
					scope: current,
				};
			}
		}
		return null;
	};
	const isBound = (scope, name) => resolveBinding(scope, name) !== null;
	analysis = Object.freeze({
		bindingNodes,
		commonJsSource,
		nonReferenceNodes,
		nodeScopes,
		rootScope,
		isBound,
		resolveBinding,
	});
	lexicalAnalyses.set(ast, analysis);
	return analysis;
}

export function isIdentifierReference(node, parent, key, lexicalAnalysis) {
	const { bindingNodes, nonReferenceNodes } = lexicalAnalysis;
	if (bindingNodes.has(node) || nonReferenceNodes.has(node)) return false;
	if (
		parent?.type === 'ImportSpecifier' ||
		parent?.type === 'ImportDefaultSpecifier' ||
		parent?.type === 'ImportNamespaceSpecifier'
	) {
		return false;
	}
	if (
		(parent?.type === 'ExportSpecifier' && key === 'exported') ||
		(parent?.type === 'ExportAllDeclaration' && key === 'exported') ||
		parent?.type === 'ExportNamespaceSpecifier'
	) {
		return false;
	}
	if (
		(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
		key === 'property' &&
		!parent.computed
	) {
		return false;
	}
	if (parent?.type === 'Property' && key === 'key' && !parent.computed) {
		return parent.shorthand === true && parent.value === node;
	}
	if (
		(parent?.type === 'MethodDefinition' ||
			parent?.type === 'PropertyDefinition' ||
			parent?.type === 'TSEnumMember') &&
		(key === 'key' || key === 'id') &&
		!parent.computed
	) {
		return false;
	}
	if (parent?.type === 'TSQualifiedName' && key === 'right') return false;
	if (
		(parent?.type === 'LabeledStatement' && key === 'label') ||
		((parent?.type === 'BreakStatement' || parent?.type === 'ContinueStatement') &&
			key === 'label') ||
		(parent?.type === 'ImportAttribute' && key === 'key' && !parent.computed) ||
		parent?.type === 'MetaProperty'
	) {
		return false;
	}
	return true;
}

function threadHash(value) {
	let left = 5381;
	let right = 52711;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		left = (Math.imul(left, 33) + code) | 0;
		right = (Math.imul(right, 31) ^ code) | 0;
	}
	return `${(left >>> 0).toString(36)}${(right >>> 0).toString(36)}`;
}

function compareSourcePosition(left, right) {
	if (left.line !== right.line) return left.line - right.line;
	return left.column - right.column;
}

function isThreadNodeActive(state, node) {
	const ranges = state.threadErasedRanges ?? [];
	const position = node?.loc?.start;
	if (position === undefined || ranges.length === 0) return true;
	let low = 0;
	let high = ranges.length - 1;
	while (low <= high) {
		const middle = (low + high) >>> 1;
		const range = ranges[middle];
		if (compareSourcePosition(position, range.start) < 0) {
			high = middle - 1;
		} else if (compareSourcePosition(position, range.end) >= 0) {
			low = middle + 1;
		} else {
			return false;
		}
	}
	return true;
}

function isThreadImportElided(state, sourceNode) {
	const position = sourceNode?.loc?.start;
	return (
		position !== undefined &&
		(state.threadElidedImportLocations ?? []).some(
			(candidate) => compareSourcePosition(position, candidate) === 0,
		)
	);
}

function scopeContains(scope, boundary) {
	for (let current = scope; current; current = current.parent) {
		if (current === boundary) return true;
	}
	return false;
}

function threadFunctionCaptures(site, state, lexicalAnalysis) {
	const { fn, directive } = site;
	const { nodeScopes, resolveBinding, rootScope } = lexicalAnalysis;
	const bodyScope = nodeScopes.get(fn.body);
	const functionBoundary = bodyScope?.parent ?? bodyScope;
	const captures = new Map();
	const seen = new WeakSet();
	const visit = (node, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, key);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (node === directive) return;
		if (isTemplateNode(node)) {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				node,
				'thread functions cannot contain JSX or TSRX template syntax.',
			);
		}
		if (node.type === 'ThisExpression' || node.type === 'Super') {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				node,
				'thread functions cannot reference this or super; pass serializable values explicitly.',
			);
		}
		if (
			node.type === 'MetaProperty' &&
			node.meta?.name === 'new' &&
			node.property?.name === 'target'
		) {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				node,
				'thread functions cannot reference new.target.',
			);
		}
		if (
			node.type === 'Identifier' &&
			node.name === 'arguments' &&
			isIdentifierReference(node, parent, key, lexicalAnalysis)
		) {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				node,
				'thread functions cannot capture arguments; use an explicit rest parameter.',
			);
		}
		if (node.type === 'CallExpression' && node.callee?.type === 'Identifier') {
			const binding = resolveBinding(nodeScopes.get(node.callee) ?? rootScope, node.callee.name);
			if (node.callee.name === 'eval' && binding === null) {
				throw universalError(
					'OCTANE_THREAD_FUNCTION',
					state.filename,
					node.callee,
					'thread functions cannot call direct eval.',
				);
			}
			const imported = state.runtimeImports.get(node.callee.name);
			if (imported === 'use' || /^use[A-Z]/.test(imported ?? node.callee.name)) {
				throw universalError(
					'OCTANE_THREAD_FUNCTION',
					state.filename,
					node.callee,
					'thread functions cannot call hooks.',
				);
			}
		}
		if (node.type === 'Identifier' && isIdentifierReference(node, parent, key, lexicalAnalysis)) {
			const binding = resolveBinding(nodeScopes.get(node) ?? rootScope, node.name);
			if (
				(binding === null && state.threadExternalCaptures?.has(node.name)) ||
				(binding !== null &&
					binding.scope !== rootScope &&
					!scopeContains(binding.scope, functionBoundary))
			) {
				const existing = captures.get(node.name);
				if (existing === undefined || (node.start ?? Infinity) < existing.offset) {
					captures.set(node.name, { name: node.name, offset: node.start ?? Infinity });
				}
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	};
	for (const parameter of fn.params ?? []) visit(parameter, fn, 'params');
	visit(fn.body, fn, 'body');
	return [...captures.values()].sort((left, right) => left.offset - right.offset);
}

function keepThreadImportBinding(references, source, name) {
	const counts = references.get(source)?.get(name);
	return counts === undefined || counts.total === 0 || counts.active > 0;
}

function isStaticThreadImportSource(source) {
	return source?.type === 'Literal' && typeof source.value === 'string';
}

/**
 * Remove pure module-local function declarations whose only live path began in
 * an erased background-effect argument.
 *
 * This is intentionally narrower than general dead-code elimination. A helper
 * imported from another module can carry initialization side effects, and an
 * arbitrary variable initializer can execute while the module loads, so those
 * remain for the bundler to reason about. Function declarations and a single
 * arrow/function declarator have no definition-time behavior; after the
 * main-thread capability replaces every effect argument with `undefined`, they
 * are safe to omit when no surviving statement can reach them. Following the
 * small candidate dependency graph also removes helper chains and cycles
 * without mutating the parser AST.
 */
function pruneMainThreadEffectHelpers(ast, state, lexicalAnalysis, erasedArguments) {
	if (erasedArguments.length === 0) return [];
	const { nodeScopes, resolveBinding, rootScope } = lexicalAnalysis;
	const candidates = new Map();
	const candidateByStatement = new Map();
	for (const statement of ast.body ?? []) {
		if (statement.type === 'FunctionDeclaration' && statement.id?.type === 'Identifier') {
			const candidate = { name: statement.id.name, statement };
			candidates.set(candidate.name, candidate);
			candidateByStatement.set(statement, candidate);
			continue;
		}
		if (
			statement.type === 'VariableDeclaration' &&
			statement.declare !== true &&
			statement.declarations?.length === 1
		) {
			const declaration = statement.declarations[0];
			if (
				declaration.id?.type === 'Identifier' &&
				(declaration.init?.type === 'ArrowFunctionExpression' ||
					declaration.init?.type === 'FunctionExpression')
			) {
				const candidate = { name: declaration.id.name, statement };
				candidates.set(candidate.name, candidate);
				candidateByStatement.set(statement, candidate);
			}
		}
	}
	if (candidates.size === 0) return [];

	const erased = new WeakSet(erasedArguments);
	const references = (root, skipErased) => {
		const output = new Set();
		const seen = new WeakSet();
		const visit = (node, parent = null, key = null) => {
			if (!node || typeof node !== 'object' || seen.has(node)) return;
			if (skipErased && erased.has(node)) return;
			seen.add(node);
			if (Array.isArray(node)) {
				for (const child of node) visit(child, parent, key);
				return;
			}
			if (node.type === 'Identifier' && isIdentifierReference(node, parent, key, lexicalAnalysis)) {
				const candidate = candidates.get(node.name);
				if (
					candidate !== undefined &&
					resolveBinding(nodeScopes.get(node) ?? rootScope, node.name)?.scope === rootScope
				) {
					output.add(candidate.name);
				}
			}
			forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
		};
		visit(root);
		return output;
	};
	const dependencies = new Map();
	for (const candidate of candidates.values()) {
		const refs = references(candidate.statement, true);
		refs.delete(candidate.name);
		dependencies.set(candidate.name, refs);
	}
	const expand = (roots) => {
		const output = new Set(roots);
		const pending = [...output];
		for (let index = 0; index < pending.length; index++) {
			for (const dependency of dependencies.get(pending[index]) ?? []) {
				if (output.has(dependency)) continue;
				output.add(dependency);
				pending.push(dependency);
			}
		}
		return output;
	};
	const erasedReachable = expand(
		erasedArguments.flatMap((argument) => [...references(argument, false)]),
	);
	if (erasedReachable.size === 0) return [];
	const liveRoots = new Set();
	for (const statement of ast.body ?? []) {
		if (candidateByStatement.has(statement)) continue;
		for (const name of references(statement, true)) liveRoots.add(name);
	}
	const live = expand(liveRoots);
	const pruned = [];
	for (const name of erasedReachable) {
		if (live.has(name)) continue;
		const statement = candidates.get(name).statement;
		state.astNodeReplacements.set(statement, null);
		pruned.push(statement);
	}
	return pruned;
}

function prepareMainThreadRenderOnlyAstReplacements(ast, state) {
	if (!isMainThreadRenderOnly(state)) return null;
	state.astNodeReplacements ??= new WeakMap();
	const lexicalAnalysis = createLexicalAnalysis(ast);
	const { nodeScopes, resolveBinding, rootScope } = lexicalAnalysis;
	const erasedArguments = [];
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (
			node.type === 'CallExpression' &&
			node.callee?.type === 'Identifier' &&
			resolveBinding(nodeScopes.get(node.callee) ?? rootScope, node.callee.name)?.importSource
				?.value === 'octane' &&
			MAIN_THREAD_BACKGROUND_EFFECTS.has(state.runtimeImports.get(node.callee.name))
		) {
			for (const argument of node.arguments ?? []) {
				if (argument && typeof argument === 'object') {
					erasedArguments.push(argument);
					state.astNodeReplacements.set(
						argument,
						inheritGeneratedOrigin(b.id('undefined'), argument),
					);
				}
			}
			return;
		}
		for (const [key, child] of Object.entries(node)) {
			if (!AST_SKIP_KEYS.has(key)) visit(child);
		}
	};
	visit(ast);
	eraseMainThreadEventOnlyCallbacks(ast, state, lexicalAnalysis, erasedArguments);
	const prunedStatements = pruneMainThreadEffectHelpers(
		ast,
		state,
		lexicalAnalysis,
		erasedArguments,
	);
	return { erasedArguments, prunedStatements };
}

/**
 * Source-range form of the main-thread pruning contract for surgical plain
 * `.ts`/`.js` hook slotting. Universal template lowering consumes the same
 * implementation through AST replacements below.
 */
export function collectMainThreadRenderOnlySourcePruning(ast, renderer, universalRuntime) {
	const runtimeImports = new Map();
	for (const statement of ast.body ?? []) {
		if (statement.type !== 'ImportDeclaration' || statement.source?.value !== 'octane') continue;
		for (const specifier of statement.specifiers ?? []) {
			if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue;
			const imported = specifier.imported?.name ?? specifier.imported?.value;
			if (specifier.local?.name && typeof imported === 'string') {
				runtimeImports.set(specifier.local.name, imported);
			}
		}
	}
	return prepareMainThreadRenderOnlyAstReplacements(ast, {
		astNodeReplacements: new WeakMap(),
		renderer,
		runtimeImports,
		universalRuntime,
	});
}

function threadFunctionExpression(site) {
	const fn = clone_ast_node(site.fn);
	if (fn.type === 'FunctionDeclaration') fn.type = 'FunctionExpression';
	fn.body = { ...fn.body, body: (fn.body.body ?? []).slice(1) };
	return fn;
}

function prepareThreadFunctionAstReplacements(ast, state) {
	if (!rendererHasCapability(state, THREAD_FUNCTION_CAPABILITY)) return;
	const parents = new WeakMap();
	const directives = [];
	const seen = new WeakSet();
	const visit = (node, parent = null) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent);
			return;
		}
		if (parent !== null) parents.set(node, parent);
		if (
			node.type === 'ExpressionStatement' &&
			THREAD_DIRECTIVES.has(node.directive ?? node.expression?.value)
		) {
			directives.push(node);
		}
		forEachRuntimeAstChild(node, (child) => visit(child, node));
	};
	visit(ast);
	if (directives.length === 0) return;

	const sites = [];
	for (const directive of directives.sort((left, right) => left.start - right.start)) {
		const directiveValue = directive.directive ?? directive.expression.value;
		let fn = parents.get(directive);
		while (
			fn &&
			fn.type !== 'FunctionDeclaration' &&
			fn.type !== 'FunctionExpression' &&
			fn.type !== 'ArrowFunctionExpression'
		) {
			fn = parents.get(fn);
		}
		if (!fn || fn.body?.type !== 'BlockStatement' || fn.body.body?.[0] !== directive) {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				directive,
				`${JSON.stringify(directiveValue)} must be the first statement of a function body.`,
			);
		}
		const parent = parents.get(fn);
		if (
			parent?.type === 'MethodDefinition' ||
			(parent?.type === 'Property' && (parent.method === true || parent.kind !== 'init'))
		) {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				directive,
				'thread directives are not supported in methods, getters, setters, or constructors; use a function-valued field or declaration.',
			);
		}
		let declarationContainer = null;
		if (fn.type === 'FunctionDeclaration') {
			const declarationParent = parents.get(fn);
			declarationContainer =
				declarationParent?.type === 'ExportNamedDeclaration' ||
				declarationParent?.type === 'ExportDefaultDeclaration'
					? parents.get(declarationParent)
					: declarationParent;
			if (
				declarationContainer?.type !== 'Program' &&
				declarationContainer?.type !== 'BlockStatement' &&
				declarationContainer?.type !== 'JSXCodeBlock'
			) {
				throw universalError(
					'OCTANE_THREAD_FUNCTION',
					state.filename,
					directive,
					'thread function declarations require a module or block statement container.',
				);
			}
		}
		const kind = THREAD_DIRECTIVES.get(directiveValue);
		if (fn.generator || (kind === 'main-thread' && fn.async)) {
			throw universalError(
				'OCTANE_THREAD_FUNCTION',
				state.filename,
				directive,
				kind === 'main-thread' && fn.async
					? 'main-thread functions cannot be async functions.'
					: 'thread functions cannot be generator functions.',
			);
		}
		sites.push({ fn, directive, kind, declarationContainer });
	}
	for (let index = 0; index < sites.length; index++) {
		const outer = sites[index];
		for (let nestedIndex = index + 1; nestedIndex < sites.length; nestedIndex++) {
			const nested = sites[nestedIndex];
			if (nested.fn.start >= outer.fn.end) break;
			if (nested.fn.end <= outer.fn.end) {
				throw universalError(
					'OCTANE_THREAD_FUNCTION',
					state.filename,
					nested.directive,
					'thread functions cannot contain another thread function.',
				);
			}
		}
	}
	if (state.universalRuntime === undefined) {
		throw universalError(
			'OCTANE_THREAD_FUNCTION',
			state.filename,
			sites[0].directive,
			'thread directives require universalRuntime.thread to select the current execution layer.',
		);
	}

	state.astNodeReplacements ??= new WeakMap();
	state.threadFunctionNodes = new WeakSet(sites.map((site) => site.fn));
	state.threadFunctionRegistrationsAst = [];
	state.threadFunctionDisposals = [];
	state.threadErasedRanges = sites
		.filter((site) => site.kind !== state.universalRuntime.thread)
		.map((site) => ({ start: site.fn.loc?.start, end: site.fn.loc?.end }))
		.sort((left, right) => compareSourcePosition(left.start, right.start));
	if (sites.some((site) => site.kind === state.universalRuntime.thread)) {
		state.helpers.registerThreadFunction = allocName(
			state,
			`${state.planPrefix ?? '__octane'}RegisterThreadFunction`,
		);
		if (state.hmr) {
			state.helpers.unregisterThreadFunction = allocName(
				state,
				`${state.planPrefix ?? '__octane'}UnregisterThreadFunction`,
			);
		}
	}
	if (sites.some((site) => site.fn.type !== 'FunctionDeclaration')) {
		state.helpers.bindThreadFunction = allocName(
			state,
			`${state.planPrefix ?? '__octane'}BindThreadFunction`,
		);
	}
	if (sites.some((site) => site.fn.type === 'FunctionDeclaration')) {
		state.helpers.attachThreadFunction = allocName(
			state,
			`${state.planPrefix ?? '__octane'}AttachThreadFunction`,
		);
		state.helpers.invokeThreadFunction = allocName(
			state,
			`${state.planPrefix ?? '__octane'}InvokeThreadFunction`,
		);
	}
	const captureParameter = allocName(state, '__octaneThreadCaptures');
	const receiverParameter = allocName(state, '__octaneThreadReceiver');
	const argumentParameter = allocName(state, '__octaneThreadArguments');
	const wrapperArguments = allocName(state, '__octaneThreadCallArguments');
	const lexicalAnalysis = createLexicalAnalysis(ast);

	for (const site of sites) {
		const captures = threadFunctionCaptures(site, state, lexicalAnalysis);
		const loc = site.fn.loc?.start;
		const id = `tf_${threadHash(
			`${state.profileFilename || state.filename || '<anon>'}\0${site.kind}\0${loc?.line ?? 0}:${
				loc?.column ?? 0
			}`,
		)}`;
		const metadata = {
			file: (state.profileFilename || state.filename || '<anon>').split(/[\\/]/).pop(),
			line: loc?.line ?? 0,
			column: loc?.column ?? 0,
		};
		const captureProvider = generatedArrow(
			[],
			inheritGeneratedOrigin(b.array(captures.map((capture) => b.id(capture.name))), site.fn),
			site.fn,
		);
		const helperArguments = [
			b.literal(site.kind),
			b.literal(id),
			captureProvider,
			jsonValueToAst(metadata, site.fn),
		];
		Object.assign(site, { captures, id, metadata, helperArguments });
	}
	state.threadFunctionRequirements = Object.freeze(
		sites.map((site) =>
			Object.freeze({
				kind: site.kind,
				id: site.id,
				line: site.metadata.line,
				column: site.metadata.column,
				captures: Object.freeze(site.captures.map((capture) => capture.name)),
			}),
		),
	);

	const declarationAttachments = new Map();
	for (const site of sites) {
		const { captures, id, helperArguments } = site;
		if (site.fn.type === 'FunctionDeclaration') {
			let name = site.fn.id?.name;
			if (!name) name = allocName(state, '__octaneThreadDefault');
			const attachment = inheritGeneratedOrigin(
				b.stmt(
					generatedCall(
						state.helpers.attachThreadFunction,
						[generatedIdentifier(name, site.fn), ...helperArguments],
						site.fn,
					),
				),
				site.fn,
			);
			const wrapper = inheritGeneratedOrigin(
				{
					...site.fn,
					id: generatedIdentifier(name, site.fn),
					params: [b.rest(generatedIdentifier(wrapperArguments, site.fn))],
					body: b.block([
						attachment,
						b.return(
							generatedCall(
								state.helpers.invokeThreadFunction,
								[
									generatedIdentifier(name, site.fn),
									b.this,
									generatedIdentifier(wrapperArguments, site.fn),
								],
								site.fn,
							),
						),
					]),
				},
				site.fn,
			);
			state.astNodeReplacements.set(site.fn, wrapper);
			let attachments = declarationAttachments.get(site.declarationContainer);
			if (attachments === undefined) {
				attachments = [];
				declarationAttachments.set(site.declarationContainer, attachments);
			}
			attachments.push(attachment);
		} else {
			state.astNodeReplacements.set(
				site.fn,
				generatedCall(state.helpers.bindThreadFunction, helperArguments, site.fn),
			);
		}
		if (site.kind === state.universalRuntime.thread) {
			const registrationBody = [];
			if (captures.length > 0) {
				registrationBody.push(
					inheritGeneratedOrigin(
						b.let(
							b.array_pattern(captures.map((capture) => b.id(capture.name))),
							b.id(captureParameter),
						),
						site.fn,
					),
				);
			}
			const stripped = inheritGeneratedOrigin(threadFunctionExpression(site), site.fn);
			registrationBody.push(
				inheritGeneratedOrigin(
					b.return(
						b.call(b.member(stripped, 'apply'), b.id(receiverParameter), b.id(argumentParameter)),
					),
					site.fn,
				),
			);
			const runtimeFunction = inheritGeneratedOrigin(
				b.function(
					null,
					[b.id(captureParameter), b.id(receiverParameter), b.id(argumentParameter)],
					b.block(registrationBody),
				),
				site.fn,
			);
			state.threadFunctionRegistrationsAst.push(
				inheritGeneratedOrigin(
					b.stmt(
						generatedCall(
							state.helpers.registerThreadFunction,
							[
								b.literal(site.kind),
								b.literal(id),
								runtimeFunction,
								jsonValueToAst(site.metadata, site.fn),
							],
							site.fn,
						),
					),
					site.fn,
				),
			);
			if (state.hmr) state.threadFunctionDisposals.push({ kind: site.kind, id });
		}
	}
	state.astNodePrefixes ??= new WeakMap();
	for (const [container, attachments] of declarationAttachments) {
		if (container?.type === 'Program') {
			state.threadFunctionRegistrationsAst.push(...attachments);
			continue;
		}
		const firstStatement = (container?.body ?? []).find(
			(statement) => statement?.type !== 'ExpressionStatement' || statement.directive === undefined,
		);
		if (firstStatement === undefined) continue;
		state.astNodePrefixes.set(firstStatement, [
			...(state.astNodePrefixes.get(firstStatement) ?? []),
			...attachments,
		]);
	}

	const importReferences = new Map();
	const visitImportReferences = (node, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visitImportReferences(child, parent, key);
			return;
		}
		if (
			(node.type === 'Identifier' && isIdentifierReference(node, parent, key, lexicalAnalysis)) ||
			isJsxBindingReference(node, parent, key)
		) {
			const binding = lexicalAnalysis.resolveBinding(
				lexicalAnalysis.nodeScopes.get(node) ?? lexicalAnalysis.rootScope,
				node.name,
			);
			if (binding?.importSource) {
				let references = importReferences.get(binding.importSource);
				if (references === undefined) {
					references = new Map();
					importReferences.set(binding.importSource, references);
				}
				const counts = references.get(node.name) ?? { active: 0, total: 0 };
				counts.total++;
				if (isThreadNodeActive(state, node)) counts.active++;
				references.set(node.name, counts);
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => visitImportReferences(child, node, childKey));
	};
	visitImportReferences(ast);
	state.threadElidedImportLocations = [];
	for (const node of ast.body ?? []) {
		if (node.type === 'ImportDeclaration' && (node.specifiers?.length ?? 0) > 0) {
			const keptSpecifiers = (node.specifiers ?? []).filter((specifier) => {
				if (node.importKind === 'type' || specifier.importKind === 'type') return true;
				return keepThreadImportBinding(importReferences, node.source, specifier.local?.name);
			});
			if (keptSpecifiers.length === (node.specifiers ?? []).length) continue;
			state.astNodeReplacements.set(
				node,
				keptSpecifiers.length === 0 ? null : { ...node, specifiers: keptSpecifiers },
			);
			if (keptSpecifiers.length === 0 && node.source?.loc?.start) {
				state.threadElidedImportLocations.push(node.source.loc.start);
			}
			continue;
		}
		if (node.type === 'TSImportEqualsDeclaration') {
			const source = node.moduleReference?.expression;
			if (
				node.isExport !== true &&
				isStaticThreadImportSource(source) &&
				!keepThreadImportBinding(importReferences, source, node.id?.name)
			) {
				state.astNodeReplacements.set(node, null);
				if (source.loc?.start) state.threadElidedImportLocations.push(source.loc.start);
			}
			continue;
		}
		if (node.type === 'VariableDeclaration' && node.declare !== true) {
			const removedSources = [];
			const keptDeclarations = (node.declarations ?? []).filter((declaration) => {
				const source = lexicalAnalysis.commonJsSource(
					declaration.init,
					lexicalAnalysis.nodeScopes.get(declaration.init) ?? lexicalAnalysis.rootScope,
				);
				if (!isStaticThreadImportSource(source)) return true;
				const names = new Set();
				addPatternNames(declaration.id, names);
				if (
					names.size === 0 ||
					[...names].some((name) => keepThreadImportBinding(importReferences, source, name))
				) {
					return true;
				}
				removedSources.push(source);
				return false;
			});
			if (keptDeclarations.length === (node.declarations ?? []).length) continue;
			state.astNodeReplacements.set(
				node,
				keptDeclarations.length === 0 ? null : { ...node, declarations: keptDeclarations },
			);
			for (const source of removedSources) {
				if (source.loc?.start) state.threadElidedImportLocations.push(source.loc.start);
			}
		}
	}
}

export function isJsxBindingReference(node, parent, key) {
	if (node.type !== 'JSXIdentifier') return false;
	if (
		(parent?.type === 'JSXOpeningElement' || parent?.type === 'JSXClosingElement') &&
		key === 'name'
	) {
		return !/^[a-z]/.test(node.name) && !node.name.includes('-');
	}
	return parent?.type === 'JSXMemberExpression' && key === 'object';
}

function referencedImportSources(ast, lexicalAnalysis, isAuthored, isActive = () => true) {
	const { nodeScopes, resolveBinding, rootScope } = lexicalAnalysis;
	const sources = new Set();
	const seen = new WeakSet();
	const visit = (node, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, key);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (!isActive(node)) return;
		if (
			isAuthored(node) &&
			((node.type === 'Identifier' && isIdentifierReference(node, parent, key, lexicalAnalysis)) ||
				isJsxBindingReference(node, parent, key))
		) {
			const binding = resolveBinding(nodeScopes.get(node) ?? rootScope, node.name);
			if (binding?.importSource !== null && binding?.importSource !== undefined) {
				sources.add(binding.importSource);
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	};
	visit(ast);
	return sources;
}

function importSourceRanges(sources) {
	return [...sources]
		.filter((source) => typeof source.start === 'number' && typeof source.end === 'number')
		.map((source) => Object.freeze({ end: source.end, start: source.start }))
		.sort((left, right) => left.start - right.start || left.end - right.end);
}

/** Validate a renderer-selected helper module without compiling or rewriting it. */
export function validateRendererModuleSource(source, filename, renderer) {
	if (renderer?.validation === undefined) return;
	const ast = adoptTemplateShape(parseModule(source, filename));
	validateRendererAst(ast, filename, renderer);
}

/** Reuse renderer restrictions without reparsing an already adopted AST. */
export function validateRendererAst(ast, filename, renderer) {
	if (renderer?.validation === undefined) return;
	validateRendererSource(ast, { filename, renderer });
}

function validateForbiddenGlobals(ast, state, validation, isAuthored, lexicalAnalysis = null) {
	const forbidden = new Set(validation.forbiddenGlobals ?? []);
	if (forbidden.size === 0) return;
	const analysis = lexicalAnalysis ?? createLexicalAnalysis(ast);
	const { nodeScopes, rootScope, isBound } = analysis;
	const references = [];
	const seen = new WeakSet();
	const visitReferences = (node, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visitReferences(child, parent, key);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (!isThreadNodeActive(state, node)) return;
		const scope = nodeScopes.get(node) ?? rootScope;
		if (
			node.type === 'Identifier' &&
			forbidden.has(node.name) &&
			isAuthored(node) &&
			isIdentifierReference(node, parent, key, analysis) &&
			!isBound(scope, node.name)
		) {
			references.push({ name: node.name, node });
		}
		if (
			(node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
			node.object?.type === 'Identifier' &&
			node.object.name === 'globalThis' &&
			!isBound(nodeScopes.get(node.object) ?? scope, 'globalThis')
		) {
			const name = node.computed ? node.property?.value : node.property?.name;
			if (typeof name === 'string' && forbidden.has(name) && isAuthored(node.property ?? node)) {
				references.push({ name, node: node.property ?? node });
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => visitReferences(child, node, childKey));
	};
	visitReferences(ast);
	if (references.length > 0) {
		references.sort((left, right) => (left.node.start ?? 0) - (right.node.start ?? 0));
		const reference = references[0];
		throw universalError(
			'OCTANE_RENDERER_VALIDATION',
			state.filename,
			reference.node,
			`renderer ${JSON.stringify(state.renderer.id)} forbids unbound global ${JSON.stringify(reference.name)}.`,
		);
	}
}

function hostPropMatches(name, pattern) {
	return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

function validationAttributeName(attribute) {
	const direct = attributeName(attribute);
	if (direct !== null) return direct;
	const name = attribute?.name;
	if (name?.type !== 'JSXNamespacedName') return null;
	const namespace = name.namespace?.name;
	const local = name.name?.name;
	return typeof namespace === 'string' && typeof local === 'string'
		? `${namespace}:${local}`
		: null;
}

function isStaticallyPrimitiveTextExpression(node) {
	if (!node || typeof node !== 'object') return false;
	// `compile.js` attaches this only after source-bound TypeScript facts or a
	// lexical proof of the unshadowed global String intrinsic. Consume the same
	// proof here so universal layout derivation cannot disagree with the normal
	// text lowering about whether a lone child is scalar.
	if (node.metadata?.octane_string_child === true) return true;
	if (
		node.type === 'ParenthesizedExpression' ||
		node.type === 'ChainExpression' ||
		node.type === 'TSNonNullExpression' ||
		node.type === 'TSSatisfiesExpression'
	) {
		return isStaticallyPrimitiveTextExpression(node.expression);
	}
	if (node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion') {
		if (
			node.typeAnnotation?.type === 'TSStringKeyword' ||
			node.typeAnnotation?.type === 'TSNumberKeyword' ||
			node.typeAnnotation?.type === 'TSBigIntKeyword'
		) {
			return true;
		}
		return isStaticallyPrimitiveTextExpression(node.expression);
	}
	if (node.type === 'Literal') {
		return (
			typeof node.value === 'string' ||
			typeof node.value === 'number' ||
			typeof node.value === 'bigint'
		);
	}
	if (node.type === 'TemplateLiteral' || node.type === 'UpdateExpression') return true;
	if (node.type === 'UnaryExpression') {
		return (
			node.operator === '+' ||
			node.operator === '-' ||
			node.operator === '~' ||
			node.operator === 'typeof'
		);
	}
	if (node.type === 'BinaryExpression') {
		return ['+', '-', '*', '/', '%', '**', '<<', '>>', '>>>', '&', '|', '^'].includes(
			node.operator,
		);
	}
	if (node.type === 'ConditionalExpression') {
		return (
			isStaticallyPrimitiveTextExpression(node.consequent) &&
			isStaticallyPrimitiveTextExpression(node.alternate)
		);
	}
	if (node.type === 'SequenceExpression') {
		return isStaticallyPrimitiveTextExpression(node.expressions?.at(-1));
	}
	return false;
}

function validateHostTemplates(ast, state, validation, isAuthored) {
	const allowedTags = validation.allowedTags === undefined ? null : new Set(validation.allowedTags);
	const textParents = validation.textParents === undefined ? null : new Set(validation.textParents);
	const textHosts = validation.textHosts === undefined ? null : new Set(validation.textHosts);
	const hostProps = validation.hostProps;
	if (allowedTags === null && textParents === null && textHosts === null && hostProps === undefined)
		return;
	const sharedProps = hostProps?.['*'] ?? [];
	const seen = new WeakSet();
	const visit = (node, nearestHost = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, nearestHost);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (node.type === 'JSXText') {
			if (
				textParents !== null &&
				nearestHost !== null &&
				isAuthored(node) &&
				!isBlankJsxText(node.value ?? '') &&
				!textParents.has(nearestHost)
			) {
				throw universalError(
					'OCTANE_RENDERER_VALIDATION',
					state.filename,
					node,
					`renderer ${JSON.stringify(state.renderer.id)} does not allow authored JSX text under <${nearestHost}>.`,
				);
			}
			return;
		}
		if (node.type === 'JSXExpressionContainer') {
			if (
				textParents !== null &&
				nearestHost !== null &&
				!textParents.has(nearestHost) &&
				isAuthored(node) &&
				isStaticallyPrimitiveTextExpression(node.expression)
			) {
				throw universalError(
					'OCTANE_RENDERER_VALIDATION',
					state.filename,
					node.expression,
					`renderer ${JSON.stringify(state.renderer.id)} does not allow authored primitive text under <${nearestHost}>.`,
				);
			}
			visit(node.expression, nearestHost);
			return;
		}
		if (node.type === 'JSXElement' || node.type === 'Element') {
			const name = jsxName(node);
			const isHost = name !== null && /^[a-z]/.test(name) && !isComponentElement(node);
			// A component owns the eventual placement of its children. Do not carry
			// the caller's nearest host through that semantic boundary; the component
			// body is validated independently at the host site it actually authors.
			const nextHost = isHost ? name : null;
			if (isHost && allowedTags !== null && !allowedTags.has(name) && isAuthored(node)) {
				throw universalError(
					'OCTANE_RENDERER_VALIDATION',
					state.filename,
					node,
					`renderer ${JSON.stringify(state.renderer.id)} does not allow <${name}>.`,
				);
			}
			if (
				isHost &&
				textHosts !== null &&
				textHosts.has(name) &&
				nearestHost !== null &&
				(textParents === null || !textParents.has(nearestHost)) &&
				isAuthored(node)
			) {
				throw universalError(
					'OCTANE_RENDERER_VALIDATION',
					state.filename,
					node,
					`renderer ${JSON.stringify(state.renderer.id)} does not allow <${name}> under <${nearestHost}>.`,
				);
			}
			const attributes = node.openingElement?.attributes ?? node.attributes ?? [];
			if (isHost && hostProps !== undefined && Object.hasOwn(hostProps, name)) {
				const tagProps = hostProps[name];
				for (const attribute of attributes) {
					if (
						attribute.type === 'JSXSpreadAttribute' ||
						attribute.type === 'SpreadAttribute' ||
						!isAuthored(attribute)
					) {
						continue;
					}
					const attributeValue = validationAttributeName(attribute);
					if (
						attributeValue === null ||
						attributeValue === 'key' ||
						attributeValue === 'children' ||
						sharedProps.some((pattern) => hostPropMatches(attributeValue, pattern)) ||
						tagProps.some((pattern) => hostPropMatches(attributeValue, pattern))
					) {
						continue;
					}
					throw universalError(
						'OCTANE_RENDERER_VALIDATION',
						state.filename,
						attribute,
						`renderer ${JSON.stringify(state.renderer.id)} does not allow static attribute ${JSON.stringify(attributeValue)} on <${name}>.`,
					);
				}
			}
			for (const attribute of attributes) {
				if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
					visit(attribute.argument, null);
					continue;
				}
				const attributeHost =
					isHost && validationAttributeName(attribute) === 'children' ? nextHost : null;
				visit(attribute.value, attributeHost);
			}
			visit(node.children ?? [], nextHost);
			return;
		}
		if (node.type === 'JSXFragment' || node.type === 'Fragment') {
			visit(node.children ?? [], nearestHost);
			return;
		}
		forEachRuntimeAstChild(node, (child) => visit(child, nearestHost));
	};
	visit(ast);
}

// A module block is top-level, so it belongs to the renderer that owns the
// file: a region of another renderer's file never selects one.
function validateModuleBlocks(ast, state, validation, isSelected) {
	const forbidden = validation.forbiddenModuleBlocks;
	if (forbidden === undefined) return;
	for (const node of ast.body ?? []) {
		if (node.type !== 'TSModuleDeclaration' || node.declare === true || node.kind !== 'module') {
			continue;
		}
		const kind = node.id?.name ?? node.id?.value;
		if (forbidden.includes(kind) && isSelected(node)) {
			throw universalError(
				'OCTANE_RENDERER_VALIDATION',
				state.filename,
				node,
				`renderer ${JSON.stringify(state.renderer.id)} forbids \`module ${kind}\` blocks.`,
			);
		}
	}
}

function validateRendererSource(ast, state) {
	const validation = state.renderer.validation;
	if (validation === undefined) return;
	const isAuthored = () => true;
	validateModuleBlocks(ast, state, validation, isAuthored);
	const needsLexicalAnalysis =
		(validation.forbiddenImports?.length ?? 0) > 0 ||
		(validation.forbiddenGlobals?.length ?? 0) > 0;
	const lexicalAnalysis = needsLexicalAnalysis ? createLexicalAnalysis(ast) : null;
	validateForbiddenImports(ast, state, validation, isAuthored, lexicalAnalysis);
	validateForbiddenGlobals(ast, state, validation, isAuthored, lexicalAnalysis);
	validateHostTemplates(ast, state, validation, isAuthored);
}

function createSourceRangeContainmentIndex(ranges) {
	const orderedRanges = ranges
		.filter(
			(range) =>
				typeof range?.start === 'number' &&
				typeof range?.end === 'number' &&
				range.end >= range.start,
		)
		.sort((left, right) => left.start - right.start || left.end - right.end);
	const maximumEnds = new Array(orderedRanges.length);
	let maximumEnd = -Infinity;
	for (let index = 0; index < orderedRanges.length; index++) {
		maximumEnd = Math.max(maximumEnd, orderedRanges[index].end);
		maximumEnds[index] = maximumEnd;
	}
	return { maximumEnds, ranges: orderedRanges };
}

function sourceRangeIndexContains(index, node) {
	if (typeof node?.start !== 'number' || typeof node?.end !== 'number') return false;
	let low = 0;
	let high = index.ranges.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (index.ranges[middle].start <= node.start) low = middle + 1;
		else high = middle;
	}
	// Keep each range's original extent. Merging adjacent ranges would select a
	// parent that spans them even though neither authored range contains it.
	return low > 0 && index.maximumEnds[low - 1] >= node.end;
}

function validateRendererSourceRanges(ast, state, ranges, exclusions = []) {
	const validation = state.renderer.validation;
	if (validation === undefined) return;
	const selected = createSourceRangeContainmentIndex(ranges);
	const excluded =
		exclusions.length === 0 ? undefined : createSourceRangeContainmentIndex(exclusions);
	const staticModuleSources = new WeakSet();
	for (const statement of ast.body ?? []) {
		const source =
			statement.type === 'TSImportEqualsDeclaration'
				? statement.moduleReference?.expression
				: statement.source;
		if (source && typeof source === 'object') staticModuleSources.add(source);
	}
	const isSelected = (node) =>
		sourceRangeIndexContains(selected, node) &&
		(excluded === undefined || !sourceRangeIndexContains(excluded, node));
	const isAuthored = (node) => isSelected(node) && !staticModuleSources.has(node);
	validateModuleBlocks(ast, state, validation, isSelected);
	const needsLexicalAnalysis =
		(validation.forbiddenImports?.length ?? 0) > 0 ||
		(validation.forbiddenGlobals?.length ?? 0) > 0;
	const lexicalAnalysis = needsLexicalAnalysis ? createLexicalAnalysis(ast) : null;
	if (lexicalAnalysis !== null) {
		const referencedStaticSources = referencedImportSources(
			ast,
			lexicalAnalysis,
			isAuthored,
			(node) => isThreadNodeActive(state, node),
		);
		state.validationImportReferences = importSourceRanges(referencedStaticSources);
		validateForbiddenImports(
			ast,
			state,
			validation,
			isAuthored,
			lexicalAnalysis,
			referencedStaticSources,
		);
		validateForbiddenGlobals(ast, state, validation, isAuthored, lexicalAnalysis);
	}
	validateHostTemplates(ast, state, validation, isAuthored);
}

function collectAuthoredHookSites(fn, state) {
	const sites = [];
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (
			node !== fn &&
			(node.type === 'FunctionDeclaration' ||
				node.type === 'FunctionExpression' ||
				node.type === 'ArrowFunctionExpression')
		) {
			return;
		}
		if (node.type === 'CallExpression') {
			let name = null;
			if (node.callee?.type === 'Identifier') {
				name = state.runtimeImports.get(node.callee.name) ?? node.callee.name;
			} else if (
				node.callee?.type === 'MemberExpression' &&
				!node.callee.computed &&
				node.callee.property?.type === 'Identifier'
			) {
				name = node.callee.property.name;
			}
			if (name === 'use' || name === 'useContext' || /^use[A-Z]/.test(name ?? '')) {
				const loc = node.loc?.start;
				sites.push({
					name,
					line: loc?.line ?? 0,
					column: loc?.column ?? 0,
				});
			}
		}
		for (const [key, child] of Object.entries(node)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'metadata') continue;
			visit(child);
		}
	};
	visit(fn.body);
	return sites;
}

/**
 * Runtime capabilities an authored Lynx module can ask of its background core.
 *
 * This is deliberately a source inventory, not an eligibility decision. A
 * binding may be passed through a custom hook or component before it is called,
 * so looking only for direct calls would silently miss the exact indirection a
 * graph-level selector has to fail closed over. Named barrel exports remain
 * exact requirements, while namespace exports, dynamic imports, and CommonJS
 * loads stay opaque so a later selector cannot silently accept them. Conversely,
 * an import with no live reference is absent: importing an optional API must not
 * force fallback after lexical analysis has proved that binding unused.
 *
 * Resolve through the compiler's lexical analysis rather than matching names.
 * A nested parameter may shadow an imported hook, and an aliased import must
 * still report the public API it names. The first active authored reference is
 * enough to diagnose each requirement; component-local call sites remain in
 * the component hook ledger below.
 */
function collectAuthoredRuntimeRequirements(ast, state) {
	const empty = Object.freeze([]);
	let potentialModuleAccess = state.runtimeImports.size > 0;
	if (!potentialModuleAccess) {
		const seenCandidates = new WeakSet();
		const findCandidate = (node) => {
			if (potentialModuleAccess || !node || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				for (const child of node) findCandidate(child);
				return;
			}
			if (seenCandidates.has(node)) return;
			seenCandidates.add(node);
			if (!isThreadNodeActive(state, node)) return;
			potentialModuleAccess =
				node.source?.value === 'octane' ||
				node.moduleReference?.expression?.value === 'octane' ||
				(node.type === 'CallExpression' && node.arguments?.[0]?.value === 'octane');
			if (!potentialModuleAccess) forEachRuntimeAstChild(node, findCandidate);
		};
		findCandidate(ast);
	}
	if (!potentialModuleAccess) {
		return Object.freeze({
			runtimeUses: empty,
			runtimeExports: empty,
			opaqueRuntimeAccesses: empty,
		});
	}
	const lexicalAnalysis = createLexicalAnalysis(ast);
	const uses = new Map();
	const exports = new Map();
	const opaque = new Map();
	const record = (collection, name, node) => {
		if (collection.has(name)) return;
		const loc = node?.loc?.start;
		collection.set(
			name,
			Object.freeze({
				name,
				line: loc?.line ?? 0,
				column: loc?.column ?? 0,
			}),
		);
	};
	const sorted = (collection) =>
		Object.freeze(
			[...collection.values()].sort((left, right) =>
				left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
			),
		);
	const typeOnlyExport = (statement, specifier) => {
		const statementPrefix = state.source.slice(statement.start ?? 0, statement.source?.start ?? 0);
		if (/^\s*export\s+type\b/.test(statementPrefix)) return true;
		const specifierPrefix = state.source.slice(specifier.start ?? 0, specifier.local?.start ?? 0);
		return /^\s*type\b/.test(specifierPrefix);
	};
	const seen = new WeakSet();
	const visit = (node, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, key);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (!isThreadNodeActive(state, node)) return;
		if (
			node.type === 'TSImportEqualsDeclaration' &&
			node.moduleReference?.expression?.value === 'octane'
		) {
			record(opaque, 'import-equals', node);
		} else if (node.source?.value === 'octane') {
			if (node.type === 'ExportNamedDeclaration') {
				for (const specifier of node.specifiers ?? []) {
					if (specifier.type === 'ExportNamespaceSpecifier') {
						record(opaque, 'namespace-export', specifier);
					} else if (!typeOnlyExport(node, specifier)) {
						const imported = specifier.local?.name ?? specifier.local?.value;
						if (typeof imported === 'string') record(exports, imported, specifier.local);
						else record(opaque, 'unknown-export', specifier);
					}
				}
			} else if (node.type === 'ExportAllDeclaration') {
				record(opaque, node.exported == null ? 'export-all' : 'namespace-export', node);
			} else if (node.type === 'ImportExpression') {
				record(opaque, 'dynamic-import', node);
			}
		}
		if (node.type === 'CallExpression') {
			const scope = lexicalAnalysis.nodeScopes.get(node) ?? lexicalAnalysis.rootScope;
			if (lexicalAnalysis.commonJsSource(node, scope)?.value === 'octane') {
				record(opaque, 'commonjs-require', node);
			}
		}
		if (
			(node.type === 'Identifier' && isIdentifierReference(node, parent, key, lexicalAnalysis)) ||
			isJsxBindingReference(node, parent, key)
		) {
			const scope = lexicalAnalysis.nodeScopes.get(node) ?? lexicalAnalysis.rootScope;
			const binding = lexicalAnalysis.resolveBinding(scope, node.name);
			const imported = state.runtimeImports.get(node.name);
			if (
				binding?.importSource?.value === 'octane' &&
				typeof imported === 'string' &&
				!uses.has(imported)
			) {
				record(uses, imported, node);
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	};
	visit(ast);
	return Object.freeze({
		runtimeUses: sorted(uses),
		runtimeExports: sorted(exports),
		opaqueRuntimeAccesses: sorted(opaque),
	});
}

/**
 * Static facts a later application-graph pass needs to judge Block-core scope.
 *
 * The report intentionally has no `complete` or `eligible` bit. Resident
 * programs, component ownership, lifecycle delivery, refs/worklets, and the
 * Block core's supported API matrix are independent proofs. Treating this
 * module-local inventory as their conjunction would turn an unknown into a
 * silent semantic downgrade.
 */
function lynxBlockSemanticRequirements(ast, state) {
	if (state.universalRuntime?.runtime !== 'lynx') return undefined;
	const runtime = collectAuthoredRuntimeRequirements(ast, state);
	return Object.freeze({
		version: 1,
		...runtime,
		components: Object.freeze(
			state.components.map((component) =>
				Object.freeze({
					name: component.name,
					exportKind: component.exportKind ?? null,
					line: component.line,
					column: component.column,
					hooks: Object.freeze(component.hooks.map((hook) => Object.freeze({ ...hook }))),
				}),
			),
		),
	});
}

function sourcePosition(node) {
	const loc = node?.loc?.start;
	return { line: loc?.line ?? 0, column: loc?.column ?? 0 };
}

function meaningfulTemplateNode(node) {
	return node?.type !== 'JSXText' || normalizeJsxText(node.value ?? '') !== '';
}

function keyedRangeRowRequirement(row, components, state) {
	if (row === null) return Object.freeze({ kind: 'unknown', name: null });
	if (row.type !== 'JSXElement' && row.type !== 'Element') {
		return Object.freeze({ kind: 'unknown', name: null });
	}
	const name = jsxName(row);
	if (name === null) return Object.freeze({ kind: 'dynamic-component', name: null });
	if (!isComponentElement(row)) return Object.freeze({ kind: 'inline-host', name });
	const component = components.get(name) ?? memoWrappedLocalComponent(row, components, state);
	if (component === undefined) return Object.freeze({ kind: 'external-component', name });
	return Object.freeze({
		kind: 'local-component',
		name,
		hooks: Object.freeze(component.hooks.map((hook) => Object.freeze({ ...hook }))),
	});
}

/**
 * The local component behind a row authored as `const Row = memo(Local)`.
 *
 * `memo` renders the wrapped component's own body, so the wrapper row carries
 * that component's hook inventory. Every hop must still be an immutable
 * module-root binding; anything else stays an external row.
 */
function memoWrappedLocalComponent(row, components, state) {
	const trusted = state.immutableLocalComponents;
	let name = immutableLocalComponentName(row, state);
	const visited = new Set();
	while (name !== null && !visited.has(name)) {
		visited.add(name);
		const component = components.get(name);
		if (component !== undefined) return component;
		const target = trusted.memoTargets.get(name);
		name = target !== undefined && trusted.names.has(target) ? target : null;
	}
	return undefined;
}

function keyedRangeRowNode(node) {
	const body = (node.body?.body ?? []).filter(meaningfulTemplateNode);
	return body.length === 1 ? body[0] : null;
}

function immutableLocalComponentName(node, state) {
	const componentName = node.openingElement?.name ?? node.name;
	const trusted = state.immutableLocalComponents;
	if (componentName?.type !== 'JSXIdentifier' || !trusted.names.has(componentName.name)) {
		return null;
	}
	const componentBinding = trusted.lexical.resolveBinding(
		trusted.lexical.nodeScopes.get(componentName) ?? trusted.lexical.rootScope,
		componentName.name,
	);
	return componentBinding?.scope === trusted.lexical.rootScope ? componentName.name : null;
}

function componentHoleLeaf(node, state) {
	const value = unwrapFirstScreenExpression(node);
	if (
		(value?.type === 'JSXElement' || value?.type === 'Element') &&
		isComponentElement(value) &&
		immutableLocalComponentName(value, state) !== null
	) {
		return { kind: 'component', node: value };
	}
	if (
		(value?.type === 'Literal' && (value.value === null || typeof value.value === 'boolean')) ||
		(value?.type === 'UnaryExpression' && value.operator === 'void')
	) {
		return { kind: 'empty', node: value };
	}
	return null;
}

/** A host child expression whose complete value set is local components or empty. */
function componentHoleProof(node, state) {
	const value = unwrapFirstScreenExpression(node);
	const leaf = componentHoleLeaf(value, state);
	if (leaf?.kind === 'component') return { kind: 'component', value: leaf };
	if (value?.type !== 'ConditionalExpression') return null;
	const consequent = componentHoleLeaf(value.consequent, state);
	const alternate = componentHoleLeaf(value.alternate, state);
	if (
		consequent === null ||
		alternate === null ||
		(consequent.kind !== 'component' && alternate.kind !== 'component')
	) {
		return null;
	}
	return { kind: 'conditional', node: value, consequent, alternate };
}

function importedRuntimeCall(node, imported, state) {
	const callee = node?.type === 'CallExpression' ? node.callee : null;
	if (callee?.type !== 'Identifier' || state.runtimeImports.get(callee.name) !== imported) {
		return false;
	}
	const lexical = state.immutableLocalComponents.lexical;
	const binding = lexical.resolveBinding(
		lexical.nodeScopes.get(callee) ?? lexical.rootScope,
		callee.name,
	);
	return binding?.scope === lexical.rootScope;
}

function portalHoleLeaf(node, state) {
	const value = unwrapFirstScreenExpression(node);
	if (importedRuntimeCall(value, 'createPortal', state)) return 'portal';
	if (
		(value?.type === 'Literal' && (value.value === null || typeof value.value === 'boolean')) ||
		(value?.type === 'UnaryExpression' && value.operator === 'void')
	) {
		return 'empty';
	}
	return null;
}

/** A host child expression whose complete value set is a portal or empty. */
function portalHoleProof(node, state) {
	const value = unwrapFirstScreenExpression(node);
	const leaf = portalHoleLeaf(value, state);
	if (leaf === 'portal') return true;
	if (value?.type !== 'ConditionalExpression') return false;
	const consequent = portalHoleLeaf(value.consequent, state);
	const alternate = portalHoleLeaf(value.alternate, state);
	return (
		consequent !== null && alternate !== null && (consequent === 'portal' || alternate === 'portal')
	);
}

function blockTemplateFeature(node, rangeRowNodes, state) {
	if (node.type === 'JSXActivityExpression') {
		return Object.freeze({ kind: 'activity', name: null, ...sourcePosition(node) });
	}
	if (node.type === 'JSXFragment' || node.type === 'Fragment') {
		return Object.freeze({ kind: 'fragment', name: null, ...sourcePosition(node) });
	}
	if (node.type === 'JSXIfExpression') {
		return Object.freeze({ kind: 'if', name: null, ...sourcePosition(node) });
	}
	if (node.type === 'JSXSwitchExpression') {
		return Object.freeze({ kind: 'switch', name: null, ...sourcePosition(node) });
	}
	if (node.type === 'JSXTryExpression') {
		return Object.freeze({ kind: 'try', name: null, ...sourcePosition(node) });
	}
	if (node.type !== 'JSXElement' && node.type !== 'Element') return null;
	const name = jsxName(node);
	if (name === 'Activity') {
		return Object.freeze({ kind: 'activity', name: null, ...sourcePosition(node) });
	}
	if (name === 'list' || name === 'list-item') {
		return Object.freeze({ kind: 'native-list', name, ...sourcePosition(node) });
	}
	if (
		isComponentElement(node) &&
		!rangeRowNodes.has(node) &&
		contextProviderExpressionAst(node, state) === null
	) {
		return Object.freeze({
			kind: immutableLocalComponentName(node, state) === null ? 'component' : 'local-component',
			name,
			...sourcePosition(node),
		});
	}
	return null;
}

function blockInlineRenderPropFeatures(node, state) {
	if (
		(node.type !== 'JSXElement' && node.type !== 'Element') ||
		!isComponentElement(node) ||
		contextProviderExpressionAst(node, state) !== null
	) {
		return null;
	}
	const features = [];
	for (const attribute of node.openingElement?.attributes ?? node.attributes ?? []) {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') continue;
		const expression = unwrapFirstScreenExpression(attribute.value?.expression);
		if (
			(expression?.type !== 'ArrowFunctionExpression' &&
				expression?.type !== 'FunctionExpression') ||
			(!isTemplateNode(expression.body) && !hasOwnTemplateReturn(expression))
		) {
			continue;
		}
		features.push(
			Object.freeze({
				kind: 'inline-render-prop',
				name: attributeName(attribute),
				...sourcePosition(attribute),
			}),
		);
	}
	return features.length === 0 ? null : features;
}

function blockProgramRootEventFeatures(state) {
	const features = [];
	for (const plan of state.plans) {
		if (plan.root.kind !== 'host') continue;
		// A resident first-screen program may bind its own root event, but a Block
		// program's root is the node its parent inserts and deliberately refuses
		// that binding. Read the finished plan so this fact follows the compiler's
		// actual root after text folding and directive lowering, not JSX ancestry.
		const bindings = plan.root.bindings ?? [];
		if (!bindings.some(([name]) => LYNX_EVENT_PROP.test(name))) continue;
		const attributes = plan.origin?.openingElement?.attributes ?? plan.origin?.attributes ?? [];
		for (const attribute of attributes) {
			if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') continue;
			const name = hostAttributeName(attribute, state);
			if (
				name === null ||
				!LYNX_EVENT_PROP.test(name) ||
				!bindings.some(([binding]) => binding === name)
			) {
				continue;
			}
			features.push(
				Object.freeze({ kind: 'program-root-event', name, ...sourcePosition(attribute) }),
			);
		}
	}
	return features;
}

/**
 * Independent Block feature facts that runtime-use names cannot express.
 *
 * This deliberately carries no eligibility bit. Preserving every authored site
 * lets the application-graph selector apply its versioned support matrix without
 * reparsing source or learning from a runtime refusal.
 */
function lynxBlockFeatureRequirements(ast, state) {
	if (state.universalRuntime?.runtime !== 'lynx') return undefined;
	const components = new Map(state.components.map((component) => [component.name, component]));
	const mainThreadProps = [];
	const templateFeatures = [];
	const keyedRanges = [];
	const rangeAncestors = [];
	const rangeRowNodes = new WeakSet();
	const seen = new WeakSet();
	const visit = (node, parent = null, parentKey = null, parentIndex = -1) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (let index = 0; index < node.length; index++) {
				visit(node[index], parent, parentKey, index);
			}
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (!isThreadNodeActive(state, node)) return;
		if (
			node.type === 'JSXExpressionContainer' &&
			parentKey === 'children' &&
			node.expression?.type !== 'JSXEmptyExpression' &&
			!isStaticallyPrimitiveTextExpression(node.expression)
		) {
			const portalHole = portalHoleProof(node.expression, state);
			const componentHole = portalHole ? null : componentHoleProof(node.expression, state);
			templateFeatures.push(
				Object.freeze({
					kind: portalHole
						? 'portal'
						: componentHole === null
							? 'renderable-hole'
							: 'component-hole',
					name: null,
					...sourcePosition(node),
				}),
			);
		}
		if (node.type === 'JSXAttribute' || node.type === 'Attribute') {
			const name = hostAttributeName(node, state);
			if (name?.startsWith('main-thread:')) {
				mainThreadProps.push(Object.freeze({ name, ...sourcePosition(node.name ?? node) }));
			}
		}
		let range = null;
		if (node.type === 'JSXForExpression') {
			const rowNode = keyedRangeRowNode(node);
			if (rowNode !== null && typeof rowNode === 'object') rangeRowNodes.add(rowNode);
			const siblings = parentKey === 'children' ? (parent?.children ?? []) : [];
			const lastChild =
				parentIndex >= 0 &&
				siblings.slice(parentIndex + 1).every((child) => !meaningfulTemplateNode(child));
			range = {
				...sourcePosition(node),
				empty: node.empty != null,
				nested: false,
				lastChild,
				row: keyedRangeRowRequirement(rowNode, components, state),
			};
			const parentRange = rangeAncestors[rangeAncestors.length - 1];
			if (parentRange !== undefined) parentRange.nested = true;
			keyedRanges.push(range);
			rangeAncestors.push(range);
		}
		const templateFeature = blockTemplateFeature(node, rangeRowNodes, state);
		if (templateFeature !== null) templateFeatures.push(templateFeature);
		const inlineRenderProps = blockInlineRenderPropFeatures(node, state);
		if (inlineRenderProps !== null) templateFeatures.push(...inlineRenderProps);
		if ((node.type === 'JSXElement' || node.type === 'Element') && !isComponentElement(node)) {
			for (const attribute of node.openingElement?.attributes ?? node.attributes ?? []) {
				if (
					attribute.type !== 'JSXSpreadAttribute' &&
					attribute.type !== 'SpreadAttribute' &&
					hostAttributeName(attribute, state) === 'ref'
				) {
					templateFeatures.push(
						Object.freeze({
							kind: 'host-ref',
							name: jsxName(node),
							...sourcePosition(attribute),
						}),
					);
				}
			}
		}
		for (const [key, child] of Object.entries(node)) {
			if (AST_SKIP_KEYS.has(key)) continue;
			visit(child, node, key);
		}
		if (range !== null) rangeAncestors.pop();
	};
	visit(ast);
	templateFeatures.push(...blockProgramRootEventFeatures(state));
	mainThreadProps.sort(
		(left, right) =>
			left.line - right.line || left.column - right.column || left.name.localeCompare(right.name),
	);
	keyedRanges.sort((left, right) => left.line - right.line || left.column - right.column);
	templateFeatures.sort(
		(left, right) =>
			left.line - right.line ||
			left.column - right.column ||
			left.kind.localeCompare(right.kind) ||
			String(left.name).localeCompare(String(right.name)),
	);
	return Object.freeze({
		version: 2,
		threadFunctions: Object.freeze(
			(state.threadFunctionRequirements ?? []).map((site) =>
				Object.freeze({
					kind: site.kind,
					id: site.id,
					line: site.line,
					column: site.column,
					captures: Object.freeze([...site.captures]),
				}),
			),
		),
		mainThreadProps: Object.freeze(mainThreadProps),
		templateFeatures: Object.freeze(templateFeatures),
		keyedRanges: Object.freeze(keyedRanges.map((range) => Object.freeze(range))),
	});
}

function jsxName(node) {
	const name = node?.openingElement?.name ?? node?.name;
	return name?.type === 'JSXIdentifier' ? name.name : null;
}

function attributeName(attribute) {
	return attribute?.name?.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function hostAttributeName(attribute, state) {
	const direct = attributeName(attribute);
	if (direct !== null) return direct;
	const name = attribute?.name;
	if (
		!rendererHasCapability(state, THREAD_FUNCTION_CAPABILITY) ||
		name?.type !== 'JSXNamespacedName' ||
		name.namespace?.name !== 'main-thread' ||
		typeof name.name?.name !== 'string'
	) {
		return null;
	}
	return `main-thread:${name.name.name}`;
}

function canonicalHostAttributeName(name, canonicalizeHostClass) {
	return canonicalizeHostClass && name === 'className' ? 'class' : name;
}

function isComponentElement(node) {
	const name = node?.openingElement?.name ?? node?.name;
	if (name?.type === 'JSXMemberExpression' || name?.type === 'MemberExpression') return true;
	if (name?.type === 'JSXExpressionContainer') return true;
	const value = name?.name;
	return typeof value === 'string' && !/^[a-z]/.test(value) && !value.includes('-');
}

function collectComponentNames(ast) {
	const names = new Set();
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if ((node.type === 'JSXElement' || node.type === 'Element') && isComponentElement(node)) {
			const name = node.openingElement?.name ?? node.name;
			if (name?.type === 'JSXIdentifier' || name?.type === 'Identifier') names.add(name.name);
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'metadata') continue;
			visit(value);
		}
	};
	visit(ast);
	return names;
}

/** Same-module function components whose binding cannot change after setup. */
function collectImmutableLocalComponents(ast) {
	const names = new Set();
	const memoImports = new Set();
	/** `const Wrapper = memo(Wrapped)` bindings, as wrapper name -> wrapped name. */
	const memoTargets = new Map();
	for (const statement of ast.body ?? []) {
		if (statement.type === 'ImportDeclaration' && statement.source?.value === 'octane') {
			for (const specifier of statement.specifiers ?? []) {
				if (
					specifier.type === 'ImportSpecifier' &&
					(specifier.imported?.name ?? specifier.imported?.value) === 'memo' &&
					specifier.local?.type === 'Identifier'
				) {
					memoImports.add(specifier.local.name);
				}
			}
		}
		const declaration =
			statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
				? statement.declaration
				: statement;
		if (declaration?.type === 'FunctionDeclaration' && declaration.id?.type === 'Identifier') {
			names.add(declaration.id.name);
			continue;
		}
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const binding of declaration.declarations ?? []) {
			if (
				binding.id?.type === 'Identifier' &&
				(binding.init?.type === 'ArrowFunctionExpression' ||
					binding.init?.type === 'FunctionExpression')
			) {
				names.add(binding.id.name);
			}
		}
	}
	// A const wrapper produced by the real Octane `memo` import is as immutable
	// as the local component it wraps. Resolve this after collecting the whole
	// module so declaration order does not matter; iterate to admit nested memo
	// wrappers without admitting arbitrary calls or imported live components.
	let added = true;
	while (added) {
		added = false;
		for (const statement of ast.body ?? []) {
			const declaration =
				statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
			for (const binding of declaration.declarations ?? []) {
				const call = binding.init;
				const wrapped = call?.arguments?.[0];
				if (
					binding.id?.type === 'Identifier' &&
					call?.type === 'CallExpression' &&
					call.optional !== true &&
					call.callee?.type === 'Identifier' &&
					memoImports.has(call.callee.name) &&
					wrapped?.type === 'Identifier' &&
					names.has(wrapped.name) &&
					!names.has(binding.id.name)
				) {
					names.add(binding.id.name);
					memoTargets.set(binding.id.name, wrapped.name);
					added = true;
				}
			}
		}
	}
	const lexical = createLexicalAnalysis(ast);
	const invalidate = (target) => {
		if (!target || typeof target !== 'object') return;
		if (target.type === 'Identifier') {
			const binding = lexical.resolveBinding(
				lexical.nodeScopes.get(target) ?? lexical.rootScope,
				target.name,
			);
			if (binding?.scope === lexical.rootScope) names.delete(target.name);
			return;
		}
		if (target.type === 'RestElement') {
			invalidate(target.argument);
			return;
		}
		if (target.type === 'AssignmentPattern') {
			invalidate(target.left);
			return;
		}
		if (target.type === 'ArrayPattern') {
			for (const element of target.elements ?? []) invalidate(element);
			return;
		}
		if (target.type === 'ObjectPattern') {
			for (const property of target.properties ?? [])
				invalidate(property.argument ?? property.value);
		}
	};
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (node.type === 'AssignmentExpression') invalidate(node.left);
		else if (node.type === 'UpdateExpression') invalidate(node.argument);
		forEachRuntimeAstChild(node, visit);
	};
	visit(ast);
	return { names, memoTargets, lexical };
}

function collectExplicitThreeHostIntrinsics(ast, renderer) {
	if (renderer.id !== 'three' || renderer.module !== '@octanejs/three/renderer') return null;
	const aliases = new Set();
	for (const statement of ast.body ?? []) {
		if (
			statement.type !== 'ImportDeclaration' ||
			statement.importKind === 'type' ||
			statement.source?.value !== '@octanejs/three'
		) {
			continue;
		}
		for (const specifier of statement.specifiers ?? []) {
			if (
				specifier.type === 'ImportSpecifier' &&
				specifier.importKind !== 'type' &&
				(specifier.imported?.name ?? specifier.imported?.value) === 'extend' &&
				typeof specifier.local?.name === 'string'
			) {
				aliases.add(specifier.local.name);
			}
		}
	}
	if (aliases.size === 0) return null;
	const intrinsics = new Map();
	for (const statement of ast.body ?? []) {
		if (statement.type !== 'ExpressionStatement') continue;
		const call = statement.expression;
		if (
			call?.type !== 'CallExpression' ||
			call.optional === true ||
			call.callee?.type !== 'Identifier' ||
			!aliases.has(call.callee.name) ||
			call.arguments?.length !== 1 ||
			call.arguments[0]?.type !== 'ObjectExpression' ||
			typeof statement.end !== 'number'
		) {
			continue;
		}
		for (const property of call.arguments[0].properties ?? []) {
			if (property.type !== 'Property' || property.kind !== 'init' || property.method === true) {
				continue;
			}
			const key =
				property.key?.type === 'Identifier' && property.computed !== true
					? property.key.name
					: property.key?.type === 'Literal' && typeof property.key.value === 'string'
						? property.key.value
						: null;
			if (key !== null && THREE_BUILTIN_CONSTRUCTORS.has(key) && !intrinsics.has(key)) {
				intrinsics.set(key, statement.end);
			}
		}
	}
	return intrinsics.size === 0 ? null : intrinsics;
}

function collectOwnerFreeThreeHostComponents(ast, state, development) {
	if (
		development ||
		state.hmr ||
		state.profile ||
		state.renderer.id !== 'three' ||
		state.renderer.module !== '@octanejs/three/renderer'
	) {
		return null;
	}

	const constructors = new Set();
	for (const statement of ast.body ?? []) {
		if (
			statement.type !== 'ImportDeclaration' ||
			statement.importKind === 'type' ||
			statement.source?.value !== '@octanejs/three'
		) {
			continue;
		}
		for (const specifier of statement.specifiers ?? []) {
			if (
				specifier.type === 'ImportSpecifier' &&
				specifier.importKind !== 'type' &&
				(specifier.imported?.name ?? specifier.imported?.value) === 'extend' &&
				typeof specifier.local?.name === 'string'
			) {
				constructors.add(specifier.local.name);
			}
		}
	}
	if (constructors.size === 0) return null;

	const names = new Set();
	for (const statement of ast.body ?? []) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const binding of declaration.declarations ?? []) {
			const call = binding.init;
			if (
				binding.id?.type === 'Identifier' &&
				call?.type === 'CallExpression' &&
				call.optional !== true &&
				call.callee?.type === 'Identifier' &&
				constructors.has(call.callee.name) &&
				call.arguments?.length === 1 &&
				call.arguments[0]?.type !== 'SpreadElement'
			) {
				names.add(binding.id.name);
			}
		}
	}
	return names.size === 0 ? null : { names, lexical: createLexicalAnalysis(ast) };
}

function addPatternNames(pattern, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') {
		names.add(pattern.name);
		return;
	}
	if (pattern.type === 'RestElement') {
		addPatternNames(pattern.argument, names);
		return;
	}
	if (pattern.type === 'AssignmentPattern') {
		addPatternNames(pattern.left, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements ?? []) addPatternNames(element, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties ?? []) {
			addPatternNames(property.argument ?? property.value, names);
		}
	}
}

function collectEntryCaptures(expression, excluded) {
	const lexicalAnalysis = createLexicalAnalysis(expression);
	const { nodeScopes, resolveBinding, rootScope } = lexicalAnalysis;
	const found = new Map();
	const visit = (node, parent = null, key = null) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, key);
			return;
		}
		if (node.type === 'Identifier' && isIdentifierReference(node, parent, key, lexicalAnalysis)) {
			if (
				resolveBinding(nodeScopes.get(node) ?? rootScope, node.name) === null &&
				!excluded.has(node.name)
			) {
				const entry = found.get(node.name) ?? { offset: Infinity, nodes: [] };
				entry.offset = Math.min(entry.offset, node.start ?? Infinity);
				entry.nodes.push(node);
				found.set(node.name, entry);
			}
			return;
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	};
	visit(expression);
	return [...found]
		.sort((left, right) => left[1].offset - right[1].offset)
		.map(([source, entry]) => ({ source, nodes: entry.nodes }));
}

function collectIdentifierNodes(root, names) {
	const output = new Map([...names].map((name) => [name, []]));
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (node.type === 'Identifier' && output.has(node.name)) output.get(node.name).push(node);
		for (const [key, child] of Object.entries(node)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'metadata') continue;
			visit(child);
		}
	};
	visit(root);
	return output;
}

function normalizeJsxText(value) {
	const lines = String(value).split(/\r\n|\n|\r/);
	let lastNonEmptyLine = 0;
	for (let index = 0; index < lines.length; index++) {
		if (/[^ \t]/.test(lines[index])) lastNonEmptyLine = index;
	}
	let output = '';
	for (let index = 0; index < lines.length; index++) {
		let text = lines[index].replace(/\t/g, ' ');
		if (index !== 0) text = text.replace(/^ +/, '');
		if (index !== lines.length - 1) text = text.replace(/ +$/, '');
		if (text === '') continue;
		output += index === lastNonEmptyLine ? text : `${text} `;
	}
	return output;
}

// Whitespace-only JSX text: removed when it holds a line break, otherwise a
// same-line space that only a host able to parent text renders.
function isBlankJsxText(value) {
	return /^[ \t\r\n]*$/.test(String(value));
}

// Where the nearest host may parent text, a same-line space between siblings is
// text like any other. Elsewhere it stays out of the plan, so renderers that
// reject text or limit its parents still accept `<mesh /> <mesh />`.
function keepsBlankJsxText(state) {
	if (state.renderer.text !== 'host') return false;
	const textParents = state.renderer.validation?.textParents;
	if (textParents === undefined) return true;
	return state.textParent != null && textParents.includes(state.textParent);
}

function allocName(state, preferred) {
	let name = preferred;
	while (state.source.includes(name) || state.names.has(name)) name += '$';
	state.names.add(name);
	return name;
}

function rendererHasCapability(state, capability) {
	return Array.isArray(state.renderer.capabilities)
		? state.renderer.capabilities.includes(capability)
		: false;
}

const TEXT_CHILD_PROP_CAPABILITY = 'text-child-prop';
const TEXT_CONTENT_PROP = 'text';

// #242 Cause A. Some renderers give a text element the same content twice over:
// once as a `text` prop it accepts directly, and once as a child carrier element
// that holds nothing but that string. Where the compiler already knows the
// string, the carrier is a second element painted, addressed, retained and torn
// down to say what the parent could have said itself.
//
// A renderer opts in with the capability, which is the semantic claim that the
// prop and the child render identically, and names the hosts it holds for by
// listing `text` among their accepted props. Both are load-bearing: the
// capability alone would not say *which* elements have the prop, and `hostProps`
// alone would not say that setting it is equivalent to painting a child.
function hostAbsorbsTextChild(type, state) {
	if (!rendererHasCapability(state, TEXT_CHILD_PROP_CAPABILITY)) return false;
	const hostProps = state.renderer.validation?.hostProps;
	return Array.isArray(hostProps?.[type]) && hostProps[type].includes(TEXT_CONTENT_PROP);
}

// Whether a host's lone compiled child is a dynamic hole proved scalar by the
// author or the shared compiler analysis, which is the one dynamic child a
// text-absorbing host can hold.
//
// Asked of the authored JSX rather than the plan node, because casts live only
// in the source and compiler proofs are attached to that source expression:
// `compile.js` strips every TS-only wrapper before printing, so by the time an
// expression reaches codegen the cast is gone. The compiled child is still
// checked — a hole that folded to static text or to a nested plan is not this —
// so the two views have to agree before anything is folded.
function isScalarTextChildSite(node, compiled) {
	if (compiled.kind !== 'slot') return false;
	const authored = (node.children ?? []).filter(
		(child) => child.type !== 'JSXText' || normalizeJsxText(child.value ?? '') !== '',
	);
	if (authored.length !== 1) return false;
	const only = authored[0];
	return (
		only.type === 'JSXExpressionContainer' &&
		only.expression != null &&
		only.expression.type !== 'JSXEmptyExpression' &&
		isStaticallyPrimitiveTextExpression(only.expression)
	);
}

// This proof deliberately covers data expressions, not arbitrary authored calls.
// Property reads can still reach getters or proxies, so the universal runtime
// lazily claims the keyed item owner if one invokes a hook or renderer region.
function isOwnerFreeForExpression(node) {
	if (!node || typeof node !== 'object') return false;
	if (node.type === 'Literal' || node.type === 'Identifier') return true;
	if (node.type === 'ArrayExpression') {
		return (node.elements ?? []).every(
			(element) =>
				element !== null && element.type !== 'SpreadElement' && isOwnerFreeForExpression(element),
		);
	}
	if (node.type === 'MemberExpression') {
		return (
			isOwnerFreeForExpression(node.object) &&
			(!node.computed || isOwnerFreeForExpression(node.property))
		);
	}
	if (
		node.type === 'ParenthesizedExpression' ||
		node.type === 'ChainExpression' ||
		node.type === 'TSAsExpression' ||
		node.type === 'TSNonNullExpression' ||
		node.type === 'TypeCastExpression'
	) {
		return isOwnerFreeForExpression(node.expression);
	}
	return false;
}

function isOwnerFreeForAttribute(attribute) {
	if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') return false;
	const name = attributeName(attribute);
	if (
		name === null ||
		name === 'key' ||
		name === 'ref' ||
		name === 'children' ||
		name === 'attach' ||
		name === 'onUpdate' ||
		name.startsWith('on')
	) {
		return false;
	}
	const value = attribute.value;
	if (value === null || value?.type === 'Literal') return true;
	return (
		value?.type === 'JSXExpressionContainer' &&
		value.expression?.type !== 'JSXEmptyExpression' &&
		isOwnerFreeForExpression(value.expression)
	);
}

// A missing `key` clause synthesizes a positional key, which cannot observe
// item ownership — treat it as owner-free like any pure key expression.
function isOwnerFreeForKey(node) {
	return node.key == null || isOwnerFreeForExpression(node.key);
}

function ownerFreeForLeaf(node) {
	if (node.empty != null) return null;
	if (!isOwnerFreeForExpression(node.right) || !isOwnerFreeForKey(node)) return null;
	const body = (node.body?.body ?? []).filter(
		(statement) => statement.type !== 'JSXText' || !isBlankJsxText(statement.value ?? ''),
	);
	if (body.length !== 1) return null;
	const leaf = body[0];
	if (leaf.type !== 'JSXElement' && leaf.type !== 'Element') return null;
	if (
		(leaf.children ?? []).some(
			(child) => child.type !== 'JSXText' || !isBlankJsxText(child.value ?? ''),
		)
	) {
		return null;
	}
	const attributes = leaf.openingElement?.attributes ?? leaf.attributes ?? [];
	return attributes.every(isOwnerFreeForAttribute) ? leaf : null;
}

function ownerFreeForHost(node) {
	const host = ownerFreeForLeaf(node);
	if (host === null || isComponentElement(host) || jsxName(host) === 'Activity') return null;
	const type = jsxName(host);
	return type !== null && /^[a-z]/.test(type) ? host : null;
}

function ownerFreeForThreeHostComponent(node, state) {
	const trusted = state.ownerFreeThreeHostComponents;
	if (trusted == null) return null;
	const component = ownerFreeForLeaf(node);
	if (component === null || !isComponentElement(component)) return null;
	const attributes = component.openingElement?.attributes ?? component.attributes ?? [];
	const attributesSeen = new Set();
	for (const attribute of attributes) {
		const attributeKey = attributeName(attribute);
		if (attributeKey === '__proto__' || attributesSeen.has(attributeKey)) return null;
		attributesSeen.add(attributeKey);
	}
	const name = component.openingElement?.name ?? component.name;
	if (name?.type !== 'JSXIdentifier' || !trusted.names.has(name.name)) return null;
	const binding = trusted.lexical.resolveBinding(
		trusted.lexical.nodeScopes.get(name) ?? trusted.lexical.rootScope,
		name.name,
	);
	return binding?.scope === trusted.lexical.rootScope ? component : null;
}

function isTemplateProgramForExpression(node) {
	if (isOwnerFreeForExpression(node)) return true;
	if (!node || typeof node !== 'object') return false;
	if (node.type === 'TemplateLiteral') {
		return (node.expressions ?? []).every(isTemplateProgramForExpression);
	}
	if (node.type === 'ConditionalExpression') {
		return (
			isTemplateProgramForExpression(node.test) &&
			isTemplateProgramForExpression(node.consequent) &&
			isTemplateProgramForExpression(node.alternate)
		);
	}
	if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
		return isTemplateProgramForExpression(node.left) && isTemplateProgramForExpression(node.right);
	}
	if (node.type === 'UnaryExpression') return isTemplateProgramForExpression(node.argument);
	if (
		node.type === 'ParenthesizedExpression' ||
		node.type === 'ChainExpression' ||
		node.type === 'TSAsExpression' ||
		node.type === 'TSNonNullExpression' ||
		node.type === 'TypeCastExpression'
	) {
		return isTemplateProgramForExpression(node.expression);
	}
	return false;
}

function isTemplateProgramForHost(node, state) {
	if (
		(node.type !== 'JSXElement' && node.type !== 'Element') ||
		isComponentElement(node) ||
		jsxName(node) === 'Activity'
	) {
		return false;
	}
	const type = jsxName(node);
	if (type === null || !/^[a-z]/.test(type) || type === 'list' || type === 'list-item') {
		return false;
	}
	for (const attribute of node.openingElement?.attributes ?? node.attributes ?? []) {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
			return false;
		}
		// A `main-thread:` prop is a namespaced name, which `attributeName` cannot
		// read, so resolving it here is what lets one be considered at all.
		const name = hostAttributeName(attribute, state);
		if (
			name === null ||
			name === 'key' ||
			name === 'ref' ||
			name === 'children' ||
			name === 'hidden' ||
			name === 'attach' ||
			name === 'onUpdate'
		) {
			return false;
		}
		const value = attribute.value;
		if (name.startsWith('main-thread:')) {
			// A worklet and a ref cell are both produced by the setup body and never
			// written as a literal, so a main-thread prop belongs in a program exactly
			// when it arrives as a per-instance binding. A literal one is refused,
			// which is the same answer the program derivation gives a static one.
			if (
				value?.type !== 'JSXExpressionContainer' ||
				value.expression?.type === 'JSXEmptyExpression' ||
				!isTemplateProgramForExpression(value.expression)
			) {
				return false;
			}
			continue;
		}
		if (value === null || value?.type === 'Literal') continue;
		if (value?.type !== 'JSXExpressionContainer') return false;
		const expression = value.expression;
		if (expression?.type === 'JSXEmptyExpression') return false;
		const event = /^(?:bind|catch|capture-bind|capture-catch|global-bind)/.test(name);
		if (
			event &&
			(expression.type === 'ArrowFunctionExpression' || expression.type === 'FunctionExpression')
		) {
			continue;
		}
		if (!isTemplateProgramForExpression(expression)) return false;
	}
	for (const child of node.children ?? []) {
		if (child.type === 'JSXText') continue;
		if (child.type === 'JSXExpressionContainer') {
			if (!isTemplateProgramForExpression(child.expression)) return false;
			continue;
		}
		if (!isTemplateProgramForHost(child, state)) return false;
	}
	return true;
}

function templateProgramForHost(node, state) {
	if (
		node.empty != null ||
		!rendererHasCapability(state, 'template-program-mount') ||
		!isOwnerFreeForExpression(node.right) ||
		!isOwnerFreeForKey(node)
	) {
		return false;
	}
	const body = (node.body?.body ?? []).filter(
		(statement) => statement.type !== 'JSXText' || !isBlankJsxText(statement.value ?? ''),
	);
	return body.length === 1 && isTemplateProgramForHost(body[0], state);
}

function templateProgramForComponent(node, state) {
	if (
		(!rendererHasCapability(state, 'template-program-mount') &&
			!rendererHasCapability(state, COMPONENT_SCOPE_FOR_CAPABILITY)) ||
		!isOwnerFreeForExpression(node.right) ||
		!isOwnerFreeForKey(node)
	) {
		return null;
	}
	const body = (node.body?.body ?? []).filter(
		(statement) => statement.type !== 'JSXText' || !isBlankJsxText(statement.value ?? ''),
	);
	if (body.length !== 1) return null;
	const component = body[0];
	if (
		(component.type !== 'JSXElement' && component.type !== 'Element') ||
		!isComponentElement(component) ||
		(component.openingElement?.name ?? component.name)?.type !== 'JSXIdentifier' ||
		(component.children ?? []).some(
			(child) => child.type !== 'JSXText' || !isBlankJsxText(child.value ?? ''),
		)
	) {
		return null;
	}
	const names = new Set();
	for (const attribute of component.openingElement?.attributes ?? component.attributes ?? []) {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
			return null;
		}
		const name = attributeName(attribute);
		if (
			name === null ||
			name === 'key' ||
			name === 'ref' ||
			name === 'children' ||
			name === '__proto__' ||
			names.has(name)
		) {
			return null;
		}
		names.add(name);
		const value = attribute.value;
		if (value === null || value?.type === 'Literal') continue;
		if (
			value?.type !== 'JSXExpressionContainer' ||
			value.expression?.type === 'JSXEmptyExpression' ||
			!isTemplateProgramForExpression(value.expression)
		) {
			return null;
		}
	}
	return component;
}

/**
 * Prove that one parent value reaches a component row only through one strict
 * equality or inequality predicate comparing it with that row's key.
 *
 * This is the universal/Lynx counterpart of compile.js's
 * `keyedSelectionDepIndex`. It is intentionally narrower: the row must already
 * satisfy `templateProgramForComponent`, the key is one direct item property,
 * Pure template, conditional, logical, binary, and unary operators may wrap the
 * predicate, while every other outer capture must be passed as a bare prop
 * value. Property reads on an outer object could hide a getter or a mutation
 * behind stable identity, so they fail closed. The proof also records whether
 * the component props omit the loop index, allowing shifted survivors to keep
 * their row descriptors. The full range path remains the fallback.
 */
function keyedSelectionForComponent(node, component, state, itemBinding, indexBinding) {
	if (!state.sparseKeyedSelection || itemBinding.type !== 'Identifier') return null;
	const componentName = component.openingElement?.name ?? component.name;
	const trusted = state.immutableLocalComponents;
	if (componentName?.type !== 'JSXIdentifier' || !trusted.names.has(componentName.name)) {
		return null;
	}
	const componentBinding = trusted.lexical.resolveBinding(
		trusted.lexical.nodeScopes.get(componentName) ?? trusted.lexical.rootScope,
		componentName.name,
	);
	if (componentBinding?.scope !== trusted.lexical.rootScope) return null;
	const key = unwrapFirstScreenExpression(node.key);
	if (
		key?.type !== 'MemberExpression' ||
		key.computed === true ||
		key.optional === true ||
		key.object?.type !== 'Identifier' ||
		key.object.name !== itemBinding.name ||
		key.property?.type !== 'Identifier'
	) {
		return null;
	}
	const keyProperty = key.property.name;
	const isItemKey = (value) => {
		const expression = unwrapFirstScreenExpression(value);
		return (
			expression?.type === 'MemberExpression' &&
			expression.computed !== true &&
			expression.optional !== true &&
			expression.object?.type === 'Identifier' &&
			expression.object.name === itemBinding.name &&
			expression.property?.type === 'Identifier' &&
			expression.property.name === keyProperty
		);
	};
	const selectionCandidates = (value) => {
		const candidates = [];
		const visit = (candidate) => {
			const expression = unwrapFirstScreenExpression(candidate);
			if (!expression || typeof expression !== 'object') return;
			if (
				expression.type === 'BinaryExpression' &&
				(expression.operator === '===' || expression.operator === '!==')
			) {
				const left = unwrapFirstScreenExpression(expression.left);
				const right = unwrapFirstScreenExpression(expression.right);
				const selected = isItemKey(left) ? right : isItemKey(right) ? left : null;
				if (selected?.type === 'Identifier') candidates.push(selected);
				return;
			}
			if (expression.type === 'TemplateLiteral') {
				for (const child of expression.expressions ?? []) visit(child);
				return;
			}
			if (expression.type === 'ConditionalExpression') {
				visit(expression.test);
				visit(expression.consequent);
				visit(expression.alternate);
				return;
			}
			if (expression.type === 'BinaryExpression' || expression.type === 'LogicalExpression') {
				visit(expression.left);
				visit(expression.right);
				return;
			}
			if (expression.type === 'UnaryExpression') visit(expression.argument);
		};
		visit(value);
		return candidates;
	};

	let selected = null;
	for (const attribute of component.openingElement?.attributes ?? component.attributes ?? []) {
		const value = attribute.value;
		if (value?.type !== 'JSXExpressionContainer') continue;
		const expression = unwrapFirstScreenExpression(value.expression);
		const candidates = selectionCandidates(expression);
		const candidate = candidates.length === 1 ? candidates[0] : null;
		if (
			candidate?.type !== 'Identifier' ||
			candidate.name === itemBinding.name ||
			candidate.name === indexBinding?.name ||
			selected !== null
		) {
			continue;
		}
		selected = candidate;
	}
	if (selected === null) return null;

	const excluded = new Set([itemBinding.name]);
	if (componentName?.type === 'JSXIdentifier') excluded.add(componentName.name);
	const allCaptures = collectEntryCaptures(component, excluded);
	const indexIndependent =
		indexBinding?.type !== 'Identifier' ||
		!allCaptures.some((capture) => capture.source === indexBinding.name);
	const captures =
		indexBinding?.type === 'Identifier'
			? allCaptures.filter((capture) => capture.source !== indexBinding.name)
			: allCaptures;
	const selectedCapture = captures.find((capture) => capture.source === selected.name);
	if (
		selectedCapture === undefined ||
		selectedCapture.nodes.length !== 1 ||
		selectedCapture.nodes[0] !== selected
	) {
		return null;
	}

	const directPropExpressions = new Set();
	let itemProp = null;
	for (const attribute of component.openingElement?.attributes ?? component.attributes ?? []) {
		if (attribute.value?.type === 'JSXExpressionContainer') {
			const expression = unwrapFirstScreenExpression(attribute.value.expression);
			directPropExpressions.add(expression);
			if (expression?.type === 'Identifier' && expression.name === itemBinding.name) {
				itemProp ??= attributeName(attribute);
			}
		}
	}
	if (itemProp === null) return null;
	const deps = [];
	for (const capture of captures) {
		if (capture.source === selected.name) continue;
		if (
			capture.nodes.length === 0 ||
			capture.nodes.some((reference) => !directPropExpressions.has(reference))
		) {
			return null;
		}
		deps.push(capture.nodes[0]);
	}
	return { selected, deps, itemProp, indexIndependent, keyProp: keyProperty };
}

/**
 * Prove that a component row can be reconstructed from its committed descriptor
 * without evaluating the @for key or body again.
 *
 * This is deliberately stricter than component-scope lowering: every dynamic
 * prop must be one direct identifier. The item and index are stable while the
 * iterable identity is stable; every other identifier becomes an identity dep.
 * Calls, member reads, and compound expressions stay on the ordinary path so a
 * getter or authored side effect is never skipped.
 */
function stableComponentRowsForComponent(component, state, itemBinding, indexBinding) {
	if (!state.sparseKeyedSelection || itemBinding.type !== 'Identifier') return null;
	const componentName = component.openingElement?.name ?? component.name;
	const trusted = state.immutableLocalComponents;
	if (componentName?.type !== 'JSXIdentifier' || !trusted.names.has(componentName.name)) {
		return null;
	}
	const componentBinding = trusted.lexical.resolveBinding(
		trusted.lexical.nodeScopes.get(componentName) ?? trusted.lexical.rootScope,
		componentName.name,
	);
	if (componentBinding?.scope !== trusted.lexical.rootScope) return null;

	const directExpressions = new Set();
	for (const attribute of component.openingElement?.attributes ?? component.attributes ?? []) {
		const value = attribute.value;
		if (value === null || value?.type === 'Literal') continue;
		if (value?.type !== 'JSXExpressionContainer') return null;
		const expression = unwrapFirstScreenExpression(value.expression);
		if (expression?.type !== 'Identifier') return null;
		directExpressions.add(expression);
	}
	const excluded = new Set([itemBinding.name, componentName.name]);
	if (indexBinding?.type === 'Identifier') excluded.add(indexBinding.name);
	const deps = [];
	for (const capture of collectEntryCaptures(component, excluded)) {
		if (
			capture.nodes.length === 0 ||
			capture.nodes.some(
				(reference) => reference.type !== 'Identifier' || !directExpressions.has(reference),
			)
		) {
			return null;
		}
		deps.push(capture.nodes[0]);
	}
	return deps;
}

function allocPlan(state, root, origin = null) {
	const name = allocName(
		state,
		state.planPrefix
			? `${state.planPrefix}Plan${state.plans.length}`
			: `__octaneUniversalPlan${state.plans.length}`,
	);
	state.plans.push({ name, root, origin });
	return name;
}

function functionName(node) {
	return node?.id?.name ?? null;
}

function singleFunctionDeclarator(node, state) {
	if (node?.type !== 'VariableDeclaration' || node.declarations?.length !== 1) return null;
	const declaration = node.declarations[0];
	if (declaration.id?.type !== 'Identifier') return null;
	if (
		declaration.init?.type === 'ArrowFunctionExpression' ||
		declaration.init?.type === 'FunctionExpression'
	) {
		return { fn: declaration.init, name: declaration.id.name, binding: declaration.id };
	}
	const call = declaration.init;
	if (
		call?.type !== 'CallExpression' ||
		call.callee?.type !== 'Identifier' ||
		(state.runtimeImports.get(call.callee.name) ?? call.callee.name) !== 'memo'
	) {
		return null;
	}
	const fn = call.arguments?.[0];
	if (fn?.type !== 'ArrowFunctionExpression' && fn?.type !== 'FunctionExpression') return null;
	return {
		fn,
		name: declaration.id.name,
		binding: declaration.id,
		wrapper: {
			callee: call.callee,
			arguments: call.arguments.slice(1),
		},
	};
}

function componentShape(node, state) {
	if (node.type === 'FunctionDeclaration') {
		if (state.threadFunctionNodes?.has(node)) return null;
		return { fn: node, name: functionName(node), binding: node.id, exportKind: null };
	}
	const variable = singleFunctionDeclarator(node, state);
	if (variable !== null) {
		if (state.threadFunctionNodes?.has(variable.fn)) return null;
		return { ...variable, exportKind: null };
	}
	if (node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'FunctionDeclaration') {
		if (state.threadFunctionNodes?.has(node.declaration)) return null;
		return {
			fn: node.declaration,
			name: functionName(node.declaration),
			binding: node.declaration.id,
			exportKind: 'named',
		};
	}
	if (node.type === 'ExportNamedDeclaration') {
		const exportedVariable = singleFunctionDeclarator(node.declaration, state);
		if (exportedVariable !== null) {
			if (state.threadFunctionNodes?.has(exportedVariable.fn)) return null;
			return { ...exportedVariable, exportKind: 'named' };
		}
	}
	if (
		node.type === 'ExportDefaultDeclaration' &&
		node.declaration?.type === 'FunctionDeclaration'
	) {
		if (state.threadFunctionNodes?.has(node.declaration)) return null;
		return {
			fn: node.declaration,
			name: functionName(node.declaration),
			binding: node.declaration.id,
			exportKind: 'default',
		};
	}
	if (
		node.type === 'ExportDefaultDeclaration' &&
		(node.declaration?.type === 'ArrowFunctionExpression' ||
			node.declaration?.type === 'FunctionExpression')
	) {
		if (state.threadFunctionNodes?.has(node.declaration)) return null;
		return {
			fn: node.declaration,
			name: node.declaration.id?.name ?? null,
			exportKind: 'default',
		};
	}
	return null;
}

// `export default (function Name() @{…})` binds `Name` only inside the
// component, so the rest of the module may bind or read `Name` on its own.
// Reports whether it does: a module-scope binding of `Name`, or a read of
// `Name` outside `component` that no scope binds, which a module binding of
// `Name` would capture. Type-only declarations bind nothing at runtime.
function moduleClaimsName(ast, name, component) {
	const analysis = createLexicalAnalysis(ast);
	const { nodeScopes, rootScope, isBound } = analysis;
	if (rootScope.bindings.has(name)) return true;
	let claimed = false;
	const visit = (node, parent = null, key = null) => {
		if (claimed || node === component || !node || typeof node !== 'object') return;
		const reads =
			node.name === name &&
			(node.type === 'Identifier'
				? isIdentifierReference(node, parent, key, analysis)
				: node.type === 'JSXIdentifier' &&
					(((parent?.type === 'JSXOpeningElement' || parent?.type === 'JSXClosingElement') &&
						key === 'name' &&
						isComponentElement(parent)) ||
						(parent?.type === 'JSXMemberExpression' && key === 'object')));
		if (reads && !isBound(nodeScopes.get(node) ?? rootScope, name)) {
			claimed = true;
			return;
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	};
	visit(ast);
	return claimed;
}

function hasOwnTemplateReturn(fn) {
	let found = false;
	const seen = new WeakSet();
	const returnContainsTemplate = (node) => {
		let contains = false;
		const visited = new WeakSet();
		const visitReturn = (value) => {
			if (contains || !value || typeof value !== 'object') return;
			if (Array.isArray(value)) {
				for (const child of value) visitReturn(child);
				return;
			}
			if (visited.has(value)) return;
			visited.add(value);
			if (isTemplateNode(value)) {
				contains = true;
				return;
			}
			if (
				value.type === 'FunctionDeclaration' ||
				value.type === 'FunctionExpression' ||
				value.type === 'ArrowFunctionExpression'
			) {
				return;
			}
			for (const [key, child] of Object.entries(value)) {
				if (key === 'loc' || key === 'start' || key === 'end' || key === 'metadata') continue;
				visitReturn(child);
			}
		};
		visitReturn(node);
		return contains;
	};
	const visit = (node, nested = false) => {
		if (found || !node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, nested);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		if (
			node !== fn &&
			(node.type === 'FunctionDeclaration' ||
				node.type === 'FunctionExpression' ||
				node.type === 'ArrowFunctionExpression')
		) {
			return;
		}
		if (node.type === 'ReturnStatement' && node.argument && returnContainsTemplate(node.argument)) {
			found = true;
			return;
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'metadata') continue;
			visit(value, nested);
		}
	};
	visit(fn.body);
	return found;
}

function componentRender(fn, state, force = false) {
	// Functions that are never invoked as components stay ordinary functions,
	// so an async/generator helper only fails once it is actually compiled as
	// one (the `@{ … }` form, a JSX-shaped return, or component usage).
	const component =
		fn.body?.type === 'JSXCodeBlock' ||
		(fn.body?.type !== 'BlockStatement'
			? force || isTemplateNode(fn.body)
			: force || hasOwnTemplateReturn(fn) || state.componentNames.has(functionName(fn)));
	if (!component) return null;
	if (fn.async || fn.generator) {
		throw universalError(
			'OCTANE_COMPONENT_FUNCTION_KIND',
			state.filename,
			fn,
			'async/generator component functions are not supported yet.',
		);
	}
	if (fn.body?.type === 'JSXCodeBlock') {
		return {
			setup: fn.body.body ?? [],
			render: fn.body.render,
		};
	}
	if (fn.body?.type !== 'BlockStatement') {
		return { setup: [], render: isTemplateNode(fn.body) ? fn.body : null, expression: fn.body };
	}
	return { setup: fn.body.body ?? [], render: null };
}

function jsxNameExpressionAst(node, state) {
	const name = node?.openingElement?.name ?? node?.name;
	if (name?.type === 'JSXIdentifier' || name?.type === 'Identifier') {
		return generatedIdentifier(name.name, name);
	}
	if (name?.type === 'JSXMemberExpression' || name?.type === 'MemberExpression') {
		return inheritGeneratedOrigin(
			b.member(
				jsxNameExpressionAst({ name: name.object }, state),
				name.property?.name ?? name.property?.value,
			),
			name,
		);
	}
	if (name?.type === 'JSXExpressionContainer') {
		assertNoResidualTemplate(name.expression, state, 'a dynamic component name');
		return rewriteSourceAst(name.expression, state);
	}
	throw universalError(
		'OCTANE_UNIVERSAL_UNSUPPORTED',
		state.filename,
		node,
		'unsupported JSX tag name.',
	);
}

function contextProviderExpressionAst(node, state) {
	const attributes = node?.openingElement?.attributes ?? node?.attributes ?? [];
	// The generic component descriptor already owns key reconciliation, including
	// keys supplied by a spread. Keep those providers on that shared path.
	if (
		attributes.some(
			(attribute) =>
				attribute.type === 'JSXSpreadAttribute' ||
				attribute.type === 'SpreadAttribute' ||
				attributeName(attribute) === 'key',
		)
	)
		return null;
	const name = node?.openingElement?.name ?? node?.name;
	if (state.contextSourceFacts.kindOf(name) === 'context') {
		return jsxNameExpressionAst(node, state);
	}
	return null;
}

const DIRTY_EXPRESSION_WRAPPERS = new Set([
	'TSAsExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'ParenthesizedExpression',
	'ChainExpression',
]);

function dirtyPureExpression(node) {
	if (!node || typeof node !== 'object') return false;
	if (node.type === 'Literal' || node.type === 'Identifier') return true;
	if (DIRTY_EXPRESSION_WRAPPERS.has(node.type)) return dirtyPureExpression(node.expression);
	if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
		// Creating a closure is pure. Its body runs later, but its captures still
		// participate in dependency grouping through collectEntryCaptures.
		return true;
	}
	if (node.type === 'TemplateLiteral') {
		return (node.expressions ?? []).every(dirtyPureExpression);
	}
	if (node.type === 'UnaryExpression') return dirtyPureExpression(node.argument);
	if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
		return dirtyPureExpression(node.left) && dirtyPureExpression(node.right);
	}
	if (node.type === 'ConditionalExpression') {
		return (
			dirtyPureExpression(node.test) &&
			dirtyPureExpression(node.consequent) &&
			dirtyPureExpression(node.alternate)
		);
	}
	if (node.type === 'SequenceExpression') {
		return (node.expressions ?? []).every(dirtyPureExpression);
	}
	if (node.type === 'ArrayExpression') {
		return (node.elements ?? []).every(
			(element) =>
				element === null || (element.type !== 'SpreadElement' && dirtyPureExpression(element)),
		);
	}
	if (node.type === 'ObjectExpression') {
		return (node.properties ?? []).every((property) => {
			if (property.type !== 'Property' || property.kind !== 'init' || property.method === true) {
				return false;
			}
			return (
				(!property.computed || dirtyPureExpression(property.key)) &&
				dirtyPureExpression(property.value)
			);
		});
	}
	return false;
}

function dirtyExpressionReferences(expression) {
	return collectEntryCaptures(expression, new Set()).map((capture) => capture.source);
}

function typeOnlySetupStatement(statement) {
	return (
		statement.type === 'TSInterfaceDeclaration' ||
		statement.type === 'TSTypeAliasDeclaration' ||
		statement.type === 'TSDeclareFunction' ||
		statement.declare === true
	);
}

/**
 * Prove the setup slice a dirty computation may replay without the component.
 * Calls, member reads, mutable declarations, control flow, and non-state hooks
 * all decline. The proof is intentionally smaller than JavaScript purity.
 */
function dirtyComponentCandidate(render, hooks, state) {
	if (
		render.render === null ||
		state.hmr ||
		state.profile ||
		!rendererHasCapability(state, 'compiler-program-ir')
	) {
		return null;
	}
	const sources = [];
	const derived = [];
	const replacements = [];
	// Names read by hook arguments the runtime retains and calls after render.
	const retainedRefs = [];
	// Every name the setup has bound so far. A linked source is re-read by each
	// component render, so one that reads these would drift under replay.
	const setupBindings = new Set();
	for (const statement of render.setup ?? []) {
		if (typeOnlySetupStatement(statement)) continue;
		if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') {
			return null;
		}
		for (const declaration of statement.declarations ?? []) {
			const value = unwrapFirstScreenExpression(declaration.init);
			const hookName =
				value?.type === 'CallExpression' && value.callee?.type === 'Identifier'
					? state.runtimeImports.get(value.callee.name)
					: null;
			if (hookName === 'useState' || hookName === 'useLinkedState' || hookName === 'useReducer') {
				const pattern = declaration.id;
				const elements = pattern?.type === 'ArrayPattern' ? (pattern.elements ?? []) : [];
				if (
					pattern?.type !== 'ArrayPattern' ||
					elements[0]?.type !== 'Identifier' ||
					elements.slice(3).some((element) => element !== null) ||
					elements.some((element) => element?.type === 'RestElement') ||
					(elements[2] !== null && elements[2] !== undefined && elements[2].type !== 'Identifier')
				) {
					return null;
				}
				if (
					hookName === 'useLinkedState' &&
					(value.arguments ?? []).some((argument) =>
						dirtyExpressionReferences(argument).some((name) => setupBindings.has(name)),
					)
				) {
					return null;
				}
				for (const element of elements) {
					if (element?.type === 'Identifier') setupBindings.add(element.name);
				}
				const getter =
					elements[2]?.name ??
					allocName(state, `${state.planPrefix || '__octane'}Get${sources.length}`);
				if (elements[2] == null) {
					const nextElements = [
						elements[0],
						elements[1] ?? null,
						generatedIdentifier(getter, pattern),
					];
					replacements.push([
						pattern,
						inheritGeneratedOrigin({ ...pattern, elements: nextElements }, pattern),
					]);
				}
				sources.push({ value: elements[0].name, getter, hook: hookName, origin: declaration });
				if (hookName === 'useReducer') {
					// Dispatch reduces with the reducer retained from the last component
					// render. The initial argument and init function run only at mount.
					const reducer = value.arguments?.[0];
					if (reducer != null) retainedRefs.push(...dirtyExpressionReferences(reducer));
				}
				continue;
			}
			if (
				declaration.id?.type !== 'Identifier' ||
				declaration.init == null ||
				!dirtyPureExpression(declaration.init)
			) {
				return null;
			}
			setupBindings.add(declaration.id.name);
			derived.push({
				name: declaration.id.name,
				statement:
					statement.declarations.length === 1
						? statement
						: inheritGeneratedOrigin({ ...statement, declarations: [declaration] }, statement),
				refs: dirtyExpressionReferences(declaration.init),
				deps: null,
			});
		}
	}
	if (
		sources.length === 0 ||
		hooks.length !== sources.length ||
		hooks.some((hook, index) => hook.name !== sources[index].hook)
	) {
		return null;
	}

	const allDerivedNames = new Set(derived.map((entry) => entry.name));
	const bindingDeps = new Map();
	for (let index = 0; index < sources.length; index++) {
		bindingDeps.set(sources[index].value, new Set([index]));
	}
	for (const entry of derived) {
		if (bindingDeps.has(entry.name)) return null;
		const deps = new Set();
		for (const ref of entry.refs) {
			if (allDerivedNames.has(ref) && !bindingDeps.has(ref)) return null;
			for (const dep of bindingDeps.get(ref) ?? []) deps.add(dep);
		}
		entry.deps = deps;
		bindingDeps.set(entry.name, deps);
	}
	// Replay does not rerun setup, so a retained closure that reads a replayed
	// binding would keep that binding's value from the last component render.
	// Checked after every binding is known: a reducer may read its own state or a
	// later declaration, since it runs only after render completes.
	if (retainedRefs.some((ref) => bindingDeps.get(ref)?.size > 0)) return null;
	return { sources, derived, bindingDeps, replacements };
}

function dirtyComputationArrayAst(candidate, values, root, state, origin) {
	if (candidate === null || !lynxBlockCompilerProgramEligible(state, root, origin)) return null;
	const structuralSlots = new Set(
		deriveLynxProgramIROnce(state, root).ranges.map((range) => range.slot),
	);
	const groups = new Map();
	for (let slot = 0; slot < values.length; slot++) {
		const expression = values[slot];
		const refs = dirtyExpressionReferences(expression);
		const deps = new Set();
		for (const ref of refs) {
			for (const dep of candidate.bindingDeps.get(ref) ?? []) deps.add(dep);
		}
		if (deps.size === 0) continue;
		const kind = structuralSlots.has(slot) ? 'structural' : 'scalar';
		const replayable = kind === 'scalar' || state.dirtyStructuralReplayExpressions.has(expression);
		if (kind === 'scalar' && !dirtyPureExpression(expression)) return null;
		const ordered = [...deps].sort((left, right) => left - right);
		const key = `${kind}:${replayable ? 'replay' : 'owner'}:${ordered.join(',')}`;
		const group = groups.get(key) ?? {
			kind,
			replayable,
			deps: ordered,
			slots: [],
			values: replayable ? [] : null,
			refs: replayable ? [] : null,
		};
		group.slots.push(slot);
		if (replayable) {
			group.values.push(expression);
			group.refs.push(...refs);
		}
		groups.set(key, group);
	}
	if (groups.size === 0) return null;
	const derivedByName = new Map(candidate.derived.map((entry) => [entry.name, entry]));
	const descriptors = [];
	for (const group of groups.values()) {
		let run = null;
		if (group.replayable) {
			const required = new Set();
			const visit = (name) => {
				const entry = derivedByName.get(name);
				if (entry === undefined || required.has(name)) return;
				required.add(name);
				for (const ref of entry.refs) visit(ref);
			};
			for (const ref of group.refs) visit(ref);
			const body = [];
			for (const dep of group.deps) {
				const source = candidate.sources[dep];
				body.push(
					generatedConst(
						source.value,
						generatedCall(generatedIdentifier(source.getter, source.origin), [], source.origin),
						source.origin,
					),
				);
			}
			for (const entry of candidate.derived) {
				if (required.has(entry.name))
					body.push(clone_ast_node(rewriteSourceAst(entry.statement, state)));
			}
			body.push(
				inheritGeneratedOrigin(
					b.return(b.array(group.values.map((value) => clone_ast_node(value)))),
					origin,
				),
			);
			run = b.prop(
				'init',
				b.literal('run', '"run"'),
				generatedArrow([], inheritGeneratedOrigin(b.block(body), origin), origin),
			);
		}
		descriptors.push(
			inheritGeneratedOrigin(
				b.object([
					b.prop('init', b.literal('kind', '"kind"'), jsonValueToAst(group.kind, origin)),
					b.prop(
						'init',
						b.literal('purity', '"purity"'),
						jsonValueToAst(
							group.kind === 'scalar' ? 'pure' : group.replayable ? 'descriptor-pure' : 'unknown',
							origin,
						),
					),
					b.prop(
						'init',
						b.literal('escape', '"escape"'),
						b.literal('component-render', '"component-render"'),
					),
					b.prop(
						'init',
						b.literal('sources', '"sources"'),
						b.array(
							group.deps.map((dep) => generatedIdentifier(candidate.sources[dep].getter, origin)),
						),
					),
					b.prop(
						'init',
						b.literal('slots', '"slots"'),
						b.array(group.slots.map((slot) => b.literal(slot))),
					),
					...(run === null ? [] : [run]),
				]),
				origin,
			),
		);
	}
	state.astNodeReplacements ??= new WeakMap();
	for (const [pattern, replacement] of candidate.replacements) {
		state.astNodeReplacements.set(pattern, replacement);
	}
	return inheritGeneratedOrigin(b.array(descriptors), origin);
}

function compileRenderableExpressionAst(node, state, dirtyCandidate = null) {
	const provider = compileContextProviderValueAst(node, state, dirtyCandidate);
	if (provider !== null) return provider;
	if (
		(node.type === 'JSXElement' || node.type === 'Element') &&
		isComponentElement(node) &&
		jsxName(node) !== 'Activity'
	) {
		return compileComponentValueAst(node, state);
	}
	const context = { values: [] };
	const nodes = compileChildAst(node, context, state);
	const root =
		nodes.length === 1 ? nodes[0] : withPlanOrigin({ kind: 'range', children: nodes }, node);
	const plan = allocPlan(state, root, node);
	const computations = dirtyComputationArrayAst(dirtyCandidate, context.values, root, state, node);
	const args = [
		generatedIdentifier(plan, node),
		inheritGeneratedOrigin(b.array(context.values), node),
	];
	if (computations !== null) args.push(computations);
	return generatedCall(universalValueHelperForPlan(state, root), args, node);
}

function rewriteSourceAst(node, state) {
	if (!node || typeof node !== 'object') return node;
	const visit = (value) => {
		if (!value || typeof value !== 'object') return value;
		if (Array.isArray(value)) {
			let output = null;
			for (let index = 0; index < value.length; index++) {
				const prefixes = state.astNodePrefixes?.get(value[index]) ?? [];
				if (prefixes.length > 0 && output === null) output = value.slice(0, index);
				if (output !== null) {
					for (const prefix of prefixes) {
						const mappedPrefix = visit(prefix);
						if (mappedPrefix !== null) output.push(mappedPrefix);
					}
				}
				const mapped = visit(value[index]);
				if (output === null && mapped !== value[index]) output = value.slice(0, index);
				if (output !== null && mapped !== null) output.push(mapped);
			}
			return output ?? value;
		}
		const replacement = state.astNodeReplacements?.get(value);
		if (replacement !== undefined) return replacement;
		// A template node in expression position — nested or the root itself
		// (JSX as a component prop, a sole expression child, a renderable hole) —
		// is a value and needs renderable lowering. Passing the root through
		// leaves raw JSX for DOM codegen, which emits descriptor-runtime helpers
		// the universal module does not export.
		if (isTemplateNode(value)) {
			return compileRenderableExpressionAst(value, state);
		}
		// Any statement list, including an ordinary function's body outside a
		// component (a factory, a registration or test callback), declares
		// components the way component setup does.
		if (value.type === 'BlockStatement') {
			const body = rewriteSetupStatementsAst(value.body, state);
			return body.length === value.body.length && body.every((node, i) => node === value.body[i])
				? value
				: { ...value, body };
		}
		let output = null;
		for (const [key, child] of Object.entries(value)) {
			if (AST_SKIP_KEYS.has(key)) continue;
			const mapped = visit(child);
			if (mapped !== child) {
				if (output === null) output = { ...value };
				output[key] = mapped;
			}
		}
		return output ?? value;
	};
	return visit(node);
}

function dynamicExpressionAst(node, state) {
	return rewriteSourceAst(node, state);
}

function firstScreenEventValueAst(expression, state) {
	const value = unwrapFirstScreenExpression(expression);
	if (state.provenFirstScreenEventExpressions?.has(value)) {
		return generatedIdentifier(firstScreenEventHelper(state), expression);
	}
	if (value?.type === 'ArrowFunctionExpression' || value?.type === 'FunctionExpression') {
		return generatedIdentifier(firstScreenEventHelper(state), expression);
	}
	if (
		(value?.type === 'Literal' && value.value === null) ||
		(value?.type === 'Identifier' && value.name === 'undefined') ||
		(value?.type === 'UnaryExpression' && value.operator === 'void')
	) {
		return dynamicExpressionAst(expression, state);
	}
	if (value?.type === 'ConditionalExpression') {
		return inheritGeneratedOrigin(
			b.conditional(
				dynamicExpressionAst(value.test, state),
				firstScreenEventValueAst(value.consequent, state),
				firstScreenEventValueAst(value.alternate, state),
			),
			expression,
		);
	}
	return inheritGeneratedOrigin(
		b.conditional(
			b.binary('==', dynamicExpressionAst(expression, state), b.literal(null, 'null')),
			b.id('undefined'),
			b.id(firstScreenEventHelper(state)),
		),
		expression,
	);
}

function mainThreadHostValueAst(name, expression, state) {
	if (!isMainThreadRenderOnly(state)) return dynamicExpressionAst(expression, state);
	if (name === 'ref') return inheritGeneratedOrigin(b.id('undefined'), expression);
	return isFirstScreenEvent(name, state)
		? firstScreenEventValueAst(expression, state)
		: dynamicExpressionAst(expression, state);
}

function compilePropsAst(
	attributes,
	childrenExpression,
	state,
	origin,
	canonicalizeHostClass = false,
	host = false,
) {
	const entries = [];
	for (const attribute of attributes) {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
			entries.push(
				inheritGeneratedOrigin(
					b.array([
						b.literal('spread', '"spread"'),
						dynamicExpressionAst(attribute.argument, state),
					]),
					attribute,
				),
			);
			continue;
		}
		const rawName = host ? hostAttributeName(attribute, state) : attributeName(attribute);
		const name = canonicalHostAttributeName(rawName, canonicalizeHostClass);
		if (name === null) {
			throw universalError(
				'OCTANE_UNIVERSAL_UNSUPPORTED',
				state.filename,
				attribute,
				'namespaced JSX attributes are unsupported.',
			);
		}
		const value = attribute.value;
		let expression;
		if (value == null) expression = b.literal(true);
		else if (value.type === 'Literal') expression = b.literal(value.value);
		else if (
			value.type === 'JSXExpressionContainer' &&
			value.expression &&
			value.expression.type !== 'JSXEmptyExpression'
		) {
			expression = mainThreadHostValueAst(name, value.expression, state);
		} else if (value.type === 'JSXExpressionContainer') {
			continue;
		} else {
			throw universalError(
				'OCTANE_UNIVERSAL_UNSUPPORTED',
				state.filename,
				attribute,
				`unsupported value for JSX attribute ${name}.`,
			);
		}
		entries.push(
			inheritGeneratedOrigin(
				b.array([b.literal('set', '"set"'), b.literal(name, JSON.stringify(name)), expression]),
				attribute,
			),
		);
	}
	const args = [inheritGeneratedOrigin(b.array(entries), origin)];
	if (childrenExpression === null) {
		if (canonicalizeHostClass) args.push(inheritGeneratedOrigin(b.id('undefined'), origin));
	} else {
		args.push(childrenExpression);
	}
	if (canonicalizeHostClass) args.push(inheritGeneratedOrigin(b.literal(true), origin));
	return generatedCall(referenceHelper(state, 'props'), args, origin);
}

function compilePlainPropsObjectAst(attributes, state, origin) {
	const entries = [];
	for (const attribute of attributes) {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
			entries.push(
				inheritGeneratedOrigin(
					b.spread(dynamicExpressionAst(attribute.argument, state)),
					attribute,
				),
			);
			continue;
		}
		const name = attributeName(attribute);
		if (name === null) continue;
		const value = attribute.value;
		let expression;
		if (value == null) expression = b.literal(true);
		else if (value.type === 'Literal') expression = b.literal(value.value);
		else if (
			value.type === 'JSXExpressionContainer' &&
			value.expression &&
			value.expression.type !== 'JSXEmptyExpression'
		) {
			expression = dynamicExpressionAst(value.expression, state);
		} else {
			continue;
		}
		entries.push(
			inheritGeneratedOrigin(
				b.prop('init', b.literal(name, JSON.stringify(name)), expression),
				attribute,
			),
		);
	}
	return inheritGeneratedOrigin(b.object(entries), origin);
}

/**
 * Lower a `class={[…]}` array literal to its clsx-composed string when every
 * element is statically a string or falsy.
 *
 * The runtime composes class arrays clsx-style, so `['row', on && 'danger']`
 * is only ever observed as `'row'` or `'row danger'` — but as a slot value the
 * array is rebuilt on every render, and on a transported root each rebuild is
 * re-encoded, making the hottest per-row prop a fresh allocation per render.
 * Emitting the string-building expression instead makes the slot value a
 * primitive: identity-comparable, allocation-free, and byte-identical in the
 * background and main-thread programs (so first-screen adoption still sees
 * the same tree). An all-literal array folds further, into a static plan prop
 * with no slot at all. Anything not statically string-or-falsy (spreads,
 * nested arrays, objects, expressions with non-literal truthy arms) keeps the
 * authored array slot and the runtime's general composition.
 *
 * Returns `{ staticValue }` for a fully static class, `{ expression }` for a
 * string-building lowering, or `null` to keep the authored value.
 */
function loweredHostClassAst(expression, state) {
	if (expression.type !== 'ArrayExpression') return null;
	const elements = expression.elements ?? [];
	if (elements.length === 0) return { staticValue: '' };
	/** @type {({ static: string } | { test: any, value: string })[]} */
	const parts = [];
	for (const element of elements) {
		if (element == null || element.type === 'SpreadElement') return null;
		if (element.type === 'Literal' && typeof element.value === 'string') {
			if (element.value !== '') parts.push({ static: element.value });
			continue;
		}
		if (
			element.type === 'LogicalExpression' &&
			element.operator === '&&' &&
			element.right.type === 'Literal' &&
			typeof element.right.value === 'string' &&
			element.right.value !== ''
		) {
			parts.push({ test: element.left, value: element.right.value });
			continue;
		}
		return null;
	}
	// The first part must be a literal so every later piece can join with an
	// unconditional leading space.
	if (parts.length !== 0 && parts[0].static === undefined) return null;
	let composed = null;
	let pendingStatic = '';
	const flushStatic = () => {
		if (pendingStatic === '') return;
		const literal = b.literal(pendingStatic, JSON.stringify(pendingStatic));
		composed = composed === null ? literal : b.binary('+', composed, literal);
		pendingStatic = '';
	};
	for (const part of parts) {
		if (part.static !== undefined) {
			pendingStatic += pendingStatic === '' && composed === null ? part.static : ` ${part.static}`;
			continue;
		}
		flushStatic();
		const spaced = ` ${part.value}`;
		composed = b.binary(
			'+',
			composed,
			inheritGeneratedOrigin(
				b.conditional(
					dynamicExpressionAst(part.test, state),
					b.literal(spaced, JSON.stringify(spaced)),
					b.literal('', '""'),
				),
				part.test,
			),
		);
	}
	if (composed === null) return { staticValue: pendingStatic };
	flushStatic();
	return { expression: inheritGeneratedOrigin(composed, expression) };
}

function compileAttributeAst(attribute, context, state, canonicalizeHostClass) {
	if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			attribute,
			'host spreads require the ordered universal prop program.',
		);
	}
	const name = canonicalHostAttributeName(
		hostAttributeName(attribute, state),
		canonicalizeHostClass,
	);
	if (name === null) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			attribute,
			'namespaced host attributes are unsupported.',
		);
	}
	if (name === 'key') return null;
	const value = attribute.value;
	if (value == null) return { name, staticValue: true };
	if (value.type === 'Literal') return { name, staticValue: value.value };
	if (value.type === 'JSXExpressionContainer') {
		if (!value.expression || value.expression.type === 'JSXEmptyExpression') return null;
		if (name === 'class') {
			const lowered = loweredHostClassAst(value.expression, state);
			if (lowered !== null) {
				if (lowered.expression === undefined) return { name, staticValue: lowered.staticValue };
				const slot = context.values.length;
				context.values.push(lowered.expression);
				return { name, slot };
			}
		}
		if (value.expression.type === 'Literal' && isStaticPropLiteral(value.expression.value)) {
			return { name, staticValue: value.expression.value };
		}
		const slot = context.values.length;
		context.values.push(mainThreadHostValueAst(name, value.expression, state));
		return { name, slot };
	}
	throw universalError(
		'OCTANE_UNIVERSAL_UNSUPPORTED',
		state.filename,
		attribute,
		`unsupported value for host attribute ${name}.`,
	);
}

/**
 * Literal values that can ride the frozen plan instead of a per-render slot.
 * `null` stays a slot: it is a legal "no handler" value for event props, whose
 * erasure in main-thread first-screen programs happens at the slot site.
 */
function isStaticPropLiteral(value) {
	return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function addDynamicAst(context, expression) {
	const slot = context.values.length;
	context.values.push(expression);
	return withPlanOrigin({ kind: 'slot', slot }, expression);
}

function registerThreeHostIntrinsic(type, node, state) {
	if (
		state.renderer.id !== 'three' ||
		state.renderer.module !== '@octanejs/three/renderer' ||
		type === 'primitive'
	) {
		return;
	}
	let constructor = `${type[0].toUpperCase()}${type.slice(1)}`;
	if (!THREE_BUILTIN_CONSTRUCTORS.has(constructor) && /^three[A-Z]/.test(type)) {
		constructor = type.slice('three'.length);
	}
	if (!THREE_BUILTIN_CONSTRUCTORS.has(constructor)) return;
	const explicitlyRegistered = state.explicitThreeHostIntrinsics?.get(constructor);
	if (
		explicitlyRegistered !== undefined &&
		typeof node.start === 'number' &&
		explicitlyRegistered < node.start
	) {
		return;
	}
	const intrinsics = (state.threeHostIntrinsics ??= new Map());
	if (intrinsics.has(constructor)) return;
	const prefix = state.planPrefix ?? '__octaneThree';
	intrinsics.set(constructor, {
		local: allocName(state, `${prefix}${constructor}`),
		origin: node,
	});
	state.helpers.threeRegisterIntrinsic ??= allocName(state, `${prefix}RegisterIntrinsic`);
}

function compileHostElementAst(node, context, state) {
	if (
		rendererHasCapability(state, 'scoped-styles') &&
		node.openingElement?.name?.name === 'style'
	) {
		throw universalStyleError(node, state);
	}

	const type = jsxName(node);
	if (type === 'Activity') return compileActivityElementAst(node, context, state);
	if (isComponentElement(node)) return compileComponentElementAst(node, context, state);
	if (type === null) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			node,
			'member-expression and namespaced host tags are unsupported.',
		);
	}
	if (!/^[a-z]/.test(type)) return compileComponentElementAst(node, context, state);
	registerThreeHostIntrinsic(type, node, state);
	const attributes = node.openingElement?.attributes ?? node.attributes ?? [];
	if (isMainThreadRenderOnly(state)) {
		const spread = attributes.find(
			(attribute) =>
				attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute',
		);
		if (spread !== undefined) {
			throw universalError(
				'OCTANE_UNIVERSAL_UNSUPPORTED',
				state.filename,
				spread,
				'main-thread render-only host spreads are unsupported because first-screen event and ref props must be statically named for callback erasure; expand the spread into explicit host props.',
			);
		}
	}
	const canonicalizeHostClass = rendererHasCapability(state, 'class-name-alias');
	const readAttributeName = (attribute) => hostAttributeName(attribute, state);
	const needsOrderedProps =
		attributes.some(
			(attribute) =>
				attribute.type === 'JSXSpreadAttribute' ||
				attribute.type === 'SpreadAttribute' ||
				readAttributeName(attribute) === 'key' ||
				readAttributeName(attribute) === 'children',
		) ||
		new Set(
			attributes
				.map(readAttributeName)
				.map((name) => canonicalHostAttributeName(name, canonicalizeHostClass))
				.filter(Boolean),
		).size !== attributes.filter((attribute) => readAttributeName(attribute) !== null).length;
	const props = {};
	const bindings = [];
	let propsSlot = null;
	if (needsOrderedProps) {
		propsSlot = context.values.length;
		context.values.push(
			compilePropsAst(attributes, null, state, node, canonicalizeHostClass, true),
		);
	} else {
		for (const attribute of attributes) {
			const compiled = compileAttributeAst(attribute, context, state, canonicalizeHostClass);
			if (compiled === null) continue;
			if ('slot' in compiled) bindings.push([compiled.name, compiled.slot]);
			else props[compiled.name] = compiled.staticValue;
		}
	}
	const outerTextParent = state.textParent;
	state.textParent = type;
	let children;
	try {
		children = compileChildrenAst(node.children ?? [], context, state);
	} finally {
		state.textParent = outerTextParent;
	}
	// Fold a lone text child onto the host, so the carrier element is never
	// painted. Deliberately narrow, and each condition earns its place: exactly
	// one child, because a carrier beside a sibling is not the only thing the
	// parent renders; a child whose content this host can hold, which is either a
	// string the compiler already has or a hole the author proved scalar; and no
	// existing writer of `text` on this host, since `propsSlot` builds an
	// unordered bag at runtime that the compiler cannot prove lacks the key.
	// Refuse rather than race it.
	const absorbsSomeTextChild =
		children.length === 1 &&
		propsSlot === null &&
		!Object.hasOwn(props, TEXT_CONTENT_PROP) &&
		!bindings.some(([name]) => name === TEXT_CONTENT_PROP) &&
		hostAbsorbsTextChild(type, state);
	// `kind: 'text'` is authored JSX text and string literals: the value is in
	// hand, so it rides the frozen plan as a static prop (#242 Cause A).
	const absorbsTextChild = absorbsSomeTextChild && children[0].kind === 'text';
	if (absorbsTextChild) props[TEXT_CONTENT_PROP] = children[0].value;
	// #242 Cause B / #246 B2. A dynamic hole the author proved scalar folds too,
	// as a *binding* rather than a static prop: the value is not known here, but
	// its shape is, and that is all the fold needs. `{expr as string}` is the
	// authored form `docs/differences-from-react.md` already requires for dynamic
	// text, so the proof is in the source and this stops erasing it.
	//
	// The slot survives the fold at its own index — `addDynamicAst` already
	// pushed the expression into `context.values` — so nothing renumbers and the
	// only change to the slot table is that this slot is now written by a prop
	// rather than instantiated as a range.
	//
	// The cast is an assertion, not a proof, and a lying one must not paint a
	// wrong tree. It cannot: `text` on a `text` host takes the carrier's
	// semantics in all three appliers — `attributeValue` in `host-props.ts`, the
	// dense route in `host-driver.ts`, and the compiled create in
	// `emit-main-thread-program.ts` each render a non-string as empty rather than
	// coercing it — which is exactly what the carrier this replaces did.
	const absorbsScalarTextChild =
		absorbsSomeTextChild && !absorbsTextChild && isScalarTextChildSite(node, children[0]);
	if (absorbsScalarTextChild) bindings.push([TEXT_CONTENT_PROP, children[0].slot]);
	const emitted = absorbsTextChild || absorbsScalarTextChild ? [] : children;
	return withPlanOrigin(
		{
			kind: 'host',
			type,
			...(Object.keys(props).length === 0 ? null : { props }),
			...(bindings.length === 0 ? null : { bindings }),
			...(propsSlot === null ? null : { propsSlot }),
			...(emitted.length === 0 ? null : { children: emitted }),
		},
		node,
	);
}

function compileActivityElementAst(node, context, state) {
	if (!rendererHasCapability(state, 'visibility')) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			node,
			'Activity requires an explicit renderer visibility capability.',
		);
	}
	const attributes = node.openingElement?.attributes ?? node.attributes ?? [];
	let mode = null;
	for (const attribute of attributes) {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
			throw universalError(
				'OCTANE_ACTIVITY_MODE',
				state.filename,
				attribute,
				'Activity props must declare mode explicitly; spreads are unsupported.',
			);
		}
		const name = attributeName(attribute);
		if (name !== 'mode') {
			throw universalError(
				'OCTANE_UNIVERSAL_UNSUPPORTED',
				state.filename,
				attribute,
				`Activity does not support the ${JSON.stringify(name)} prop in universal content.`,
			);
		}
		if (mode !== null) {
			throw universalError(
				'OCTANE_ACTIVITY_MODE',
				state.filename,
				attribute,
				'Activity mode may be declared only once.',
			);
		}
		const value = attribute.value;
		if (value?.type === 'Literal') {
			if (value.value !== 'visible' && value.value !== 'hidden') {
				throw universalError(
					'OCTANE_ACTIVITY_MODE',
					state.filename,
					attribute,
					'Activity mode must be either "visible" or "hidden".',
				);
			}
			mode = inheritGeneratedOrigin(b.literal(value.value), value);
		} else if (
			value?.type === 'JSXExpressionContainer' &&
			value.expression &&
			value.expression.type !== 'JSXEmptyExpression'
		) {
			mode = dynamicExpressionAst(value.expression, state);
		} else {
			throw universalError(
				'OCTANE_ACTIVITY_MODE',
				state.filename,
				attribute,
				'Activity mode must be "visible", "hidden", or an expression producing one.',
			);
		}
	}
	if (mode === null) {
		throw universalError(
			'OCTANE_ACTIVITY_MODE',
			state.filename,
			node,
			'Activity requires an explicit mode prop.',
		);
	}
	const body = compileBlockValueAst(node.children ?? [], state, [], node);
	return addDynamicAst(
		context,
		generatedCall(referenceHelper(state, 'activity'), [mode, body], node),
	);
}

/**
 * Whether a provider's props read a binding the dirty candidate can replay.
 *
 * Provider props are evaluated by the component render, never by a dirty
 * computation. A state-only replay of the provider's children would therefore
 * re-render them against the previous context value.
 */
function providerPropsReadDirtyBinding(attributes, dirtyCandidate) {
	for (const attribute of attributes) {
		const expression =
			attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute'
				? attribute.argument
				: attribute.value?.type === 'JSXExpressionContainer'
					? attribute.value.expression
					: null;
		if (expression == null || expression.type === 'JSXEmptyExpression') continue;
		for (const reference of dirtyExpressionReferences(expression)) {
			if (dirtyCandidate.bindingDeps.has(reference)) return true;
		}
	}
	return false;
}

function compileContextProviderValueAst(node, state, dirtyCandidate = null) {
	const providerContext = contextProviderExpressionAst(node, state);
	if (providerContext === null) return null;
	const attributes = node.openingElement?.attributes ?? node.attributes ?? [];
	if (dirtyCandidate !== null && providerPropsReadDirtyBinding(attributes, dirtyCandidate)) {
		// Keep the subtree on the component path so the new value is provided.
		dirtyCandidate = null;
	}
	const childNodes = node.children ?? [];
	const meaningfulChildren = childNodes.filter(
		(child) => child.type !== 'JSXText' || normalizeJsxText(child.value) !== '',
	);
	let childrenExpression = null;
	if (
		meaningfulChildren.length === 1 &&
		meaningfulChildren[0].type === 'JSXExpressionContainer' &&
		meaningfulChildren[0].expression?.type !== 'JSXEmptyExpression'
	) {
		childrenExpression = dynamicExpressionAst(meaningfulChildren[0].expression, state);
	} else if (meaningfulChildren.length === 1 && isComponentElement(meaningfulChildren[0])) {
		childrenExpression = compileRenderableExpressionAst(
			meaningfulChildren[0],
			state,
			dirtyCandidate,
		);
	} else if (meaningfulChildren.length > 0) {
		const body = compileBlockValueAst(childNodes, state, [], node, true, dirtyCandidate);
		childrenExpression = generatedCall(
			referenceHelper(state, 'children'),
			[b.literal(state.renderer.id), body],
			node,
		);
	}
	const propsObject = compilePlainPropsObjectAst(attributes, state, node);
	const propsName = generatedIdentifier('__octaneContextProps', node);
	const selectedChildren =
		childrenExpression ?? inheritGeneratedOrigin(b.member(propsName, 'children'), node);
	const callback = generatedArrow(
		[propsName],
		generatedCall(
			referenceHelper(state, 'context'),
			[
				providerContext,
				inheritGeneratedOrigin(b.member(generatedIdentifier(propsName.name, node), 'value'), node),
				selectedChildren,
			],
			node,
		),
		node,
	);
	return generatedCall(callback, [propsObject], node);
}

function compileComponentValueAst(node, state) {
	const component = jsxNameExpressionAst(node, state);
	const childNodes = node.children ?? [];
	const meaningfulChildren = childNodes.filter(
		(child) => child.type !== 'JSXText' || normalizeJsxText(child.value) !== '',
	);
	let childrenExpression = null;
	if (
		meaningfulChildren.length === 1 &&
		meaningfulChildren[0].type === 'JSXExpressionContainer' &&
		meaningfulChildren[0].expression?.type !== 'JSXEmptyExpression'
	) {
		// A sole expression child has React value semantics: pass the value itself.
		// This is required for function-as-child APIs and scalar consumers. Nested
		// JSX inside the expression is still lowered by dynamicExpressionAst.
		childrenExpression = dynamicExpressionAst(meaningfulChildren[0].expression, state);
	} else if (meaningfulChildren.length === 1 && isComponentElement(meaningfulChildren[0])) {
		childrenExpression = compileRenderableExpressionAst(meaningfulChildren[0], state);
	} else if (meaningfulChildren.length > 0) {
		const body = compileBlockValueAst(childNodes, state, [], node);
		childrenExpression = generatedCall(
			referenceHelper(state, 'children'),
			[b.literal(state.renderer.id), body],
			node,
		);
	}
	const attributes = node.openingElement?.attributes ?? node.attributes ?? [];
	const props = compilePropsAst(attributes, childrenExpression, state, node);
	return generatedCall(
		referenceHelper(state, 'nestedComponent'),
		[b.literal(state.renderer.id), component, props],
		node,
	);
}

function compileComponentElementAst(node, context, state) {
	const provider = compileContextProviderValueAst(node, state);
	if (provider !== null) return addDynamicAst(context, provider);
	return addDynamicAst(context, compileComponentValueAst(node, state));
}

function rewriteSetupStatementsAst(statements, state) {
	const hoisted = [];
	const body = [];
	for (const original of statements ?? []) {
		let prefixes = state.astNodePrefixes?.get(original) ?? [];
		for (const statement of splitDeclarators(original, state)) {
			const component = nestedFunctionComponentAst(statement, state);
			const nodes = component ?? rewriteSetupStatementAst(statement, state);
			(component === null ? body : hoisted).push(...prefixes, ...nodes);
			prefixes = [];
		}
	}
	return [...hoisted, ...body];
}

// `const A = () => <a />, b = 1` declares each binding on its own, so a
// component declarator lowers exactly like a single one. Other statements
// keep their identity for node-keyed replacements.
function splitDeclarators(node, state) {
	const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
	if (declaration?.type !== 'VariableDeclaration' || declaration.declarations.length < 2) {
		return [node];
	}
	const singles = declaration.declarations.map((declarator) => {
		const single = { ...declaration, declarations: [declarator] };
		return node === declaration ? single : { ...node, declaration: single };
	});
	// Same decision the module loop makes for a single declarator, so thread
	// functions and non-component functions keep the original statement.
	return singles.some((single) => {
		const shape = componentShape(single, state);
		return (
			shape !== null &&
			componentRender(shape.fn, state, forcesComponent(shape.name, shape.exportKind, state)) !==
				null
		);
	})
		? singles
		: [node];
}

const LOOP_STATEMENT_TYPES = new Set([
	'ForStatement',
	'ForOfStatement',
	'ForInStatement',
	'WhileStatement',
	'DoWhileStatement',
]);

/**
 * Lower the exits a directive arm's setup owns (see arm-exits.js). The arm is
 * the closure compileBlockValueAst returns, so `return;` and `return null;`
 * already end it with an empty renderable, and a `continue;` that no inner
 * loop owns becomes `return;`. A value return and a `break` that targets the
 * directive throw the DOM compiler's diagnostics. Nested functions own their
 * jumps, and templates and directives compile their own arms. The walk only
 * reads the authored AST. rewriteSourceAst swaps the replacement in.
 * A writer without an arm closure can reject exits via onExit.
 */
export function lowerArmExitsAst(setup, state, onExit) {
	const visit = (node, loop, breakable) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, loop, breakable);
			return;
		}
		const type = node.type;
		if (
			type === 'FunctionDeclaration' ||
			type === 'FunctionExpression' ||
			type === 'ArrowFunctionExpression' ||
			type === 'StaticBlock' ||
			isTemplateNode(node)
		) {
			return;
		}
		const jump = armJump(node, loop, breakable);
		if (jump === 'value')
			throw universalError(
				'OCTANE_ARM_VALUE_RETURN',
				state.filename,
				node,
				ARM_VALUE_RETURN_MESSAGE,
			);
		if (jump === 'break')
			throw universalError('OCTANE_ARM_BREAK', state.filename, node, ARM_BREAK_MESSAGE);
		if (jump === 'exit') {
			if (onExit) return onExit(node);
			if (type === 'ContinueStatement') {
				state.astNodeReplacements ??= new WeakMap();
				state.astNodeReplacements.set(node, inheritGeneratedOrigin(b.return(), node));
			}
			return;
		}
		const innerLoop = loop || LOOP_STATEMENT_TYPES.has(type);
		const innerBreakable = breakable || innerLoop || type === 'SwitchStatement';
		for (const key in node) {
			if (!AST_SKIP_KEYS.has(key)) visit(node[key], innerLoop, innerBreakable);
		}
	};
	visit(setup, false, false);
}

function compileBlockValueAst(
	statements,
	state,
	params = [],
	origin = null,
	arm = true,
	dirtyCandidate = null,
) {
	const context = { values: [] };
	const templates = [];
	const setup = [];
	for (const statement of statements ?? []) {
		// Inside a BlockStatement the parser wraps JSX-producing nodes like
		// `@{ … }` in an ExpressionStatement; unwrap it for the template/setup
		// partition while keeping the statement for setup output.
		const inner = statement.type === 'ExpressionStatement' ? statement.expression : statement;
		if (
			inner.type === 'JSXElement' ||
			inner.type === 'Element' ||
			inner.type === 'JSXFragment' ||
			inner.type === 'Fragment' ||
			inner.type === 'JSXText' ||
			inner.type === 'JSXExpressionContainer' ||
			inner.type === 'JSXForExpression' ||
			inner.type === 'JSXIfExpression' ||
			inner.type === 'JSXSwitchExpression' ||
			inner.type === 'JSXTryExpression' ||
			inner.type === 'JSXCodeBlock'
		) {
			templates.push(...compileChildAst(inner, context, state));
		} else {
			setup.push(statement);
		}
	}
	if (arm) lowerArmExitsAst(setup, state);
	const root =
		templates.length === 1
			? templates[0]
			: withPlanOrigin({ kind: 'range', children: templates }, origin ?? statements?.[0]);
	const plan = allocPlan(state, root, origin ?? statements?.[0]);
	const args = [
		generatedIdentifier(plan, origin ?? statements?.[0]),
		inheritGeneratedOrigin(b.array(context.values), origin ?? statements?.[0]),
	];
	const computations = dirtyComputationArrayAst(
		dirtyCandidate,
		context.values,
		root,
		state,
		origin ?? statements?.[0],
	);
	if (computations !== null) args.push(computations);
	const value = generatedCall(
		universalValueHelperForPlan(state, root),
		args,
		origin ?? statements?.[0],
	);
	const block = inheritGeneratedOrigin(
		b.block([...rewriteSetupStatementsAst(setup, state), b.return(value)]),
		origin ?? statements?.[0],
	);
	return generatedArrow(params, block, origin ?? statements?.[0]);
}

function nestedFunctionComponentAst(statement, state) {
	if (statement?.type !== 'FunctionDeclaration' || state.threadFunctionNodes?.has(statement)) {
		return null;
	}
	const name = functionName(statement);
	if (
		statement.body?.type !== 'JSXCodeBlock' &&
		!hasOwnTemplateReturn(statement) &&
		!state.componentNames.has(name)
	) {
		return null;
	}
	return emitComponentAst({ fn: statement, name, exportKind: null }, state);
}

function rewriteSetupStatementAst(statement, state) {
	const variable = singleFunctionDeclarator(statement, state);
	if (variable !== null) {
		const component = emitComponentAst({ ...variable, exportKind: null }, state);
		if (component !== null) return component;
	}
	const rewritten = rewriteSourceAst(statement, state);
	return rewritten === null ? [] : [rewritten];
}

function compileOwnerFreeForHostAst(host, state, itemBinding, indexBinding) {
	const context = { values: [] };
	const plan = allocPlan(state, compileHostElementAst(host, context, state), host);
	return {
		plan: generatedIdentifier(plan, host),
		render: generatedArrow(
			[itemBinding, indexBinding],
			inheritGeneratedOrigin(b.array(context.values), host),
			host,
		),
	};
}

function compileOwnerFreeThreeHostComponentAst(component, state, itemBinding, indexBinding) {
	const attributes = component.openingElement?.attributes ?? component.attributes ?? [];
	const names = [];
	const values = [];
	for (const attribute of attributes) {
		const name = attributeName(attribute);
		const value = attribute.value;
		const expression =
			value === null
				? inheritGeneratedOrigin(b.literal(true), attribute)
				: value.type === 'Literal'
					? inheritGeneratedOrigin(b.literal(value.value), value)
					: mainThreadHostValueAst(name, value.expression, state);
		names.push(name);
		values.push(expression);
	}
	state.helpers.hostComponentLeafPlan ??= allocName(
		state,
		'__octaneUniversalHostComponentLeafPlan',
	);
	const helper = referenceHelper(state, 'hostComponentLeafPlan');
	const signature = JSON.stringify(names);
	return {
		plan: generatedCall(
			helper,
			[b.literal(state.renderer.id), jsxNameExpressionAst(component, state), b.literal(signature)],
			component,
		),
		render: generatedArrow(
			[itemBinding, indexBinding],
			inheritGeneratedOrigin(b.array(values), component),
			component,
		),
		signature: inheritGeneratedOrigin(b.literal(signature), component),
	};
}

function compileTemplateProgramForComponentAst(component, state, itemBinding, indexBinding) {
	const attributes = component.openingElement?.attributes ?? component.attributes ?? [];
	const props = generatedCall(
		referenceHelper(state, 'props'),
		[
			compilePlainPropsObjectAst(attributes, state, component),
			inheritGeneratedOrigin(b.unary('void', b.literal(0)), component),
			b.literal(false),
			b.literal(true),
		],
		component,
	);
	const descriptor = generatedCall(
		referenceHelper(state, 'nestedComponent'),
		[b.literal(state.renderer.id), jsxNameExpressionAst(component, state), props],
		component,
	);
	return generatedArrow([itemBinding, indexBinding], descriptor, component);
}

const isKeyAttribute = (attribute) => attributeName(attribute) === 'key';

// The template partition of compileBlockValueAst: everything else is setup.
function isForOutputStatement(statement) {
	const inner = statement.type === 'ExpressionStatement' ? statement.expression : statement;
	return (
		isTemplateNode(inner) || inner.type === 'JSXExpressionContainer' || inner.type === 'JSXText'
	);
}

// The React-style row key: a valued `key` attribute on the first element of an
// @for body. It takes precedence over a header key, as on the DOM target. The
// runtime reads row keys before the body runs, so the key can read the item,
// the index and names outside the loop, but nothing the body declares: the
// generated key function would throw a ReferenceError or silently read an
// outer binding of the same name.
function forRowKeyAttribute(node, state) {
	const statements = node.body?.body ?? [];
	const element = statements.find(
		(statement) => statement.type === 'JSXElement' || statement.type === 'Element',
	);
	const attribute = (element?.openingElement?.attributes ?? element?.attributes ?? []).find(
		isKeyAttribute,
	);
	// A valueless `<view key>` or a comment-only `key={}` carries no expression
	// and falls through to the header key or the positional key.
	if (attribute?.value == null) return null;
	const expression =
		attribute.value.type === 'JSXExpressionContainer'
			? attribute.value.expression
			: attribute.value;
	if (expression == null || expression.type === 'JSXEmptyExpression') return null;
	const setup = statements.filter((statement) => !isForOutputStatement(statement));
	if (setup.length === 0) return expression;
	// Analyze the row's setup with the key placed after it, as the body sees it.
	// Only row declarations are in scope, so a key identifier that resolves to
	// the row block, or to the row function a `var` hoists into, reads one. A
	// binding the key declares itself, such as a callback parameter, resolves to
	// a scope of its own.
	const probe = b.stmt(expression);
	const analysis = createLexicalAnalysis(b.block([...setup, probe]));
	const rowScope = analysis.nodeScopes.get(probe);
	const visit = (child, parent, key) => {
		// Array holes such as `[, row.id]` arrive as null elements.
		if (child === null) return;
		if (child.type === 'Identifier' && isIdentifierReference(child, parent, key, analysis)) {
			const binding = analysis.resolveBinding(
				analysis.nodeScopes.get(child) ?? rowScope,
				child.name,
			);
			if (binding?.scope === rowScope || binding?.scope === analysis.rootScope) {
				throw universalError(
					'OCTANE_FOR_KEY_BODY_BINDING',
					state.filename,
					attribute,
					`the \`key\` attribute on this \`@for\` row reads \`${child.name}\`, which is ` +
						'declared inside the loop body. Row keys are computed before the body runs, so ' +
						'they can only read the item, its `index` binding, and names from outside the ' +
						'loop. Derive the key from the item in the loop header instead: ' +
						'`@for (const item of items; key …)`.',
				);
			}
		}
		forEachRuntimeAstChild(child, (grandchild, childKey) => visit(grandchild, child, childKey));
	};
	visit(expression, probe, 'expression');
	return expression;
}

// A `key` on the only output root of an @for body names the row, never a
// separate element, so the root cannot change identity inside a row that shares
// it. Left on the root it only repeats the row key while costing the row its
// static plan props (a host key rides the ordered prop program) and every
// owner-free and template-program row lowering. Remove it so the row compiles
// exactly as the header spelling does; returns null when there is none. Keyed
// elements below the root keep their own boundaries.
function forRowTemplateBody(node) {
	const statements = node.body?.body ?? [];
	let root = null;
	for (const statement of statements) {
		if (
			!isForOutputStatement(statement) ||
			(statement.type === 'JSXText' && isBlankJsxText(statement.value ?? ''))
		) {
			continue;
		}
		if (root !== null) return null;
		root = statement;
	}
	if (root?.type !== 'JSXElement' && root?.type !== 'Element') return null;
	const attributes = root.openingElement?.attributes ?? root.attributes ?? [];
	const kept = attributes.filter((attribute) => !isKeyAttribute(attribute));
	if (kept.length === attributes.length) return null;
	const unkeyed = root.openingElement
		? {
				...root,
				...(root.attributes === undefined ? null : { attributes: kept }),
				openingElement: { ...root.openingElement, attributes: kept },
			}
		: { ...root, attributes: kept };
	return statements.map((statement) => (statement === root ? unkeyed : statement));
}

const FOR_MEMO_TEMPLATE_NODES = new Set([
	'JSXElement',
	'Element',
	'JSXFragment',
	'JSXOpeningElement',
	'JSXClosingElement',
	'JSXOpeningFragment',
	'JSXClosingFragment',
	'JSXAttribute',
	'JSXIdentifier',
	'JSXNamespacedName',
	'JSXText',
	'JSXExpressionContainer',
	'JSXEmptyExpression',
	'JSXIfExpression',
	'JSXForExpression',
	'JSXSwitchExpression',
	'SwitchCase',
	'BlockStatement',
	'VariableDeclaration',
	'VariableDeclarator',
]);

function moduleMutableBindings(state) {
	if (state.moduleMutableBindings !== undefined) return state.moduleMutableBindings;
	const names = new Set();
	for (let statement of state.ast.body ?? []) {
		if (statement.type === 'ExportNamedDeclaration') statement = statement.declaration;
		if (statement?.type === 'VariableDeclaration' && statement.kind !== 'const') {
			for (const declaration of statement.declarations ?? [])
				addPatternNames(declaration.id, names);
		}
	}
	return (state.moduleMutableBindings = names);
}

// A row survivor may reuse its committed output when its item identity (and its
// index, if the body reads one) and every value the body closes over are
// unchanged — the universal counterpart of the DOM compiler's DEP-PURE @for.
// Returns the closed-over names, or null when the body can observe anything
// else during render: hooks, components, refs, code blocks, boundaries, calls
// other than conversion globals, writes, or mutable module and global reads.
// Event handlers and other nested functions run after render, so only their
// captures count.
function forItemMemo(node, state) {
	// Renderer-region lowering compiles a synthetic module with no authored AST.
	if (state.hmr || state.dev || state.profile || !state.ast || node.empty != null) return null;
	const lexical = createLexicalAnalysis(state.ast);
	const { nodeScopes, resolveBinding, rootScope } = lexical;
	const itemScope = nodeScopes.get(node.body);
	if (itemScope === undefined) return null;
	const mutable = moduleMutableBindings(state);
	const deps = new Set();
	let readsIndex = false;
	let safe = true;
	const visit = (n, parent, key, deferred) => {
		if (!safe || !n || typeof n !== 'object') return;
		if (Array.isArray(n)) {
			for (const child of n) visit(child, parent, key, deferred);
			return;
		}
		const type = n.type;
		if (type === 'ArrowFunctionExpression' || type === 'FunctionExpression') {
			forEachRuntimeAstChild(n, (child, childKey) => visit(child, n, childKey, true));
			return;
		}
		if (type === 'Identifier') {
			if (!isIdentifierReference(n, parent, key, lexical)) return;
			const binding = resolveBinding(nodeScopes.get(n) ?? rootScope, n.name);
			if (binding === null) {
				if (
					!deferred &&
					!IMMUTABLE_AMBIENT_GLOBALS.has(n.name) &&
					n.name !== state.helpers.normalizeClass &&
					n.name !== state.helpers.scopedClass
				) {
					safe = false;
				}
			} else if (scopeContains(binding.scope, itemScope)) {
				if (node.index?.name === n.name && binding.scope === itemScope) readsIndex = true;
			} else if (binding.scope !== rootScope || binding.importSource !== null) {
				deps.add(n.name);
			} else if (mutable.has(n.name)) {
				safe = false;
			}
			return;
		}
		if (!deferred) {
			if (type?.startsWith('JSX') || type === 'Element' || FOR_MEMO_TEMPLATE_NODES.has(type)) {
				if (!FOR_MEMO_TEMPLATE_NODES.has(type)) return void (safe = false);
				if ((type === 'JSXElement' || type === 'Element') && isComponentElement(n)) {
					return void (safe = false);
				}
				if (type === 'JSXElement' || type === 'Element') {
					const name = jsxName(n);
					if (name === 'Activity' || name === 'style') return void (safe = false);
				}
				if (type === 'JSXAttribute') {
					// Attachments, lifecycles, visibility and main-thread props run or
					// re-arm per render; a skipped row would change when they fire.
					const name = attributeName(n);
					if (
						name === 'ref' ||
						name === 'attach' ||
						name === 'onUpdate' ||
						name === 'hidden' ||
						name?.startsWith('main-thread:')
					) {
						return void (safe = false);
					}
				}
			} else if (
				type === 'CallExpression' ||
				type === 'OptionalCallExpression' ||
				type === 'NewExpression'
			) {
				const callee = n.callee;
				// Scoped styles wrap a dynamic class in the pure normalizeClass helper, or
				// in a signals module the pure scopedClass helper.
				if (
					type === 'NewExpression' ||
					callee?.type !== 'Identifier' ||
					(!SETUP_PURE_GLOBAL_CALLEES.has(callee.name) &&
						callee.name !== state.helpers.normalizeClass &&
						callee.name !== state.helpers.scopedClass) ||
					resolveBinding(nodeScopes.get(callee) ?? rootScope, callee.name) !== null
				) {
					return void (safe = false);
				}
			} else if (
				type === 'TaggedTemplateExpression' ||
				type === 'AssignmentExpression' ||
				type === 'UpdateExpression' ||
				type === 'AwaitExpression' ||
				type === 'YieldExpression' ||
				type === 'ThisExpression' ||
				type === 'Super' ||
				type === 'MetaProperty' ||
				type === 'ImportExpression' ||
				type === 'ClassExpression' ||
				type === 'SpreadElement' ||
				type === 'JSXSpreadAttribute' ||
				type === 'SpreadAttribute' ||
				(type === 'UnaryExpression' && n.operator === 'delete') ||
				(type?.endsWith('Statement') && type !== 'BlockStatement') ||
				type?.endsWith('Declaration')
			) {
				if (type !== 'VariableDeclaration') return void (safe = false);
			}
		}
		forEachRuntimeAstChild(n, (child, childKey) => visit(child, n, childKey, deferred));
	};
	// A destructured header's defaults and computed keys run per row too.
	visit(node.left, node, 'left', false);
	visit(node.key, node, 'key', false);
	visit(node.body, node, 'body', false);
	return safe ? { deps: [...deps].sort(), index: readsIndex } : null;
}

function compileForAst(authored, context, state) {
	if (authored.await) {
		throw universalError(
			DIAGNOSTIC_CODES.TARGET_FOR_AWAIT_UNSUPPORTED,
			state.filename,
			authored,
			'await @for requires the async-collection capability.',
		);
	}
	const declaration = authored.left?.declarations?.[0];
	if (!declaration?.id) {
		throw universalError(
			'OCTANE_FOR_ITEM_BINDING',
			state.filename,
			authored,
			'universal @for requires one item binding.',
		);
	}
	const attributeKey = forRowKeyAttribute(authored, state);
	const rowBody = forRowTemplateBody(authored);
	const node =
		attributeKey === null && rowBody === null
			? authored
			: {
					...authored,
					key: attributeKey ?? authored.key,
					body: rowBody === null ? authored.body : { ...authored.body, body: rowBody },
				};
	const itemBinding = declaration.id;
	const indexBinding =
		node.index ?? generatedIdentifier(allocName(state, '__octaneUniversalIndex'), node);
	let renderItemBinding = itemBinding;
	let keyItemBinding = itemBinding;
	let prepareItem = null;
	if (itemBinding.type !== 'Identifier') {
		if (node.key) {
			// Loop bindings initialize before an authored key expression. Prepare
			// one row so the key and body read the same extracted values.
			const names = new Set();
			addPatternNames(itemBinding, names);
			const preparedPattern = () =>
				inheritGeneratedOrigin(
					b.array_pattern([...names].map((name) => generatedIdentifier(name, itemBinding))),
					itemBinding,
				);
			renderItemBinding = preparedPattern();
			if (collectEntryCaptures(node.key, new Set()).some(({ source }) => names.has(source))) {
				keyItemBinding = preparedPattern();
			} else {
				keyItemBinding = generatedIdentifier(allocName(state, '__octaneUniversalRawItem'), node);
			}
			const rawItemBinding = generatedIdentifier(
				allocName(state, '__octaneUniversalRawItem'),
				node,
			);
			const preparedItemBinding = generatedIdentifier(
				allocName(state, '__octaneUniversalPreparedItem'),
				node,
			);
			const prepareBody = b.block([
				inheritGeneratedOrigin(
					b[authored.left.kind](rewriteSourceAst(itemBinding, state), rawItemBinding),
					authored,
				),
				...[...names].map((name, index) =>
					inheritGeneratedOrigin(
						b.stmt(
							b.assignment(
								'=',
								b.member(preparedItemBinding, b.literal(index), true),
								generatedIdentifier(name, itemBinding),
							),
						),
						itemBinding,
					),
				),
				inheritGeneratedOrigin(b.return(preparedItemBinding), authored),
			]);
			prepareItem = generatedArrow(
				[rawItemBinding, indexBinding, preparedItemBinding],
				prepareBody,
				node,
			);
		} else {
			// A synthesized positional key needs no destructured binding.
			keyItemBinding = generatedIdentifier(allocName(state, '__octaneUniversalRawItem'), node);
		}
	}
	assertNoResidualTemplate(node.right, state, '@for source');
	if (node.key) assertNoResidualTemplate(node.key, state, '@for key');
	// Rows of a signals module can carry handles, which bind their host; compact
	// leaf lists keep raw values only.
	const host = !state.hmr && !state.signalModule ? ownerFreeForHost(node) : null;
	const component = host === null ? ownerFreeForThreeHostComponent(node, state) : null;
	const templateComponent =
		host === null && component === null && !state.hmr
			? templateProgramForComponent(node, state)
			: null;
	const keyedSelection =
		templateComponent === null
			? null
			: keyedSelectionForComponent(node, templateComponent, state, itemBinding, indexBinding);
	const componentRows =
		templateComponent === null
			? null
			: stableComponentRowsForComponent(templateComponent, state, itemBinding, indexBinding);
	const compactHost =
		host === null ? null : compileOwnerFreeForHostAst(host, state, renderItemBinding, indexBinding);
	const compactComponent =
		component === null
			? null
			: compileOwnerFreeThreeHostComponentAst(component, state, renderItemBinding, indexBinding);
	let templateRowFacts = null;
	const args = [
		rewriteSourceAst(node.right, state),
		// The universal runtime reconciles ranges by key only — there is no
		// unkeyed path — so a missing `key` clause synthesizes a positional key.
		// Item state (hooks, component owners, uncontrolled leaf state) then
		// follows the slot rather than the item across reorders; `key item.id`
		// remains the way to keep state attached to a moving item.
		node.key
			? generatedArrow([keyItemBinding, indexBinding], rewriteSourceAst(node.key, state), node.key)
			: generatedArrow(
					[keyItemBinding, indexBinding],
					generatedIdentifier(indexBinding.name, node),
					node,
				),
		compactHost?.render ??
			compactComponent?.render ??
			(templateComponent === null
				? null
				: compileTemplateProgramForComponentAst(
						templateComponent,
						state,
						renderItemBinding,
						indexBinding,
					)) ??
			compileBlockValueAst(
				node.body?.body ?? [],
				state,
				[renderItemBinding, indexBinding],
				node.body ?? node,
			),
	];
	if (host !== null) {
		args.push(
			b.literal(null, 'null'),
			b.literal(true),
			b.literal(true),
			inheritGeneratedOrigin(b.unary('void', b.literal(0)), host),
			compactHost.plan,
		);
	} else if (component !== null) {
		args.push(
			b.literal(null, 'null'),
			b.literal(true),
			b.literal(true),
			jsxNameExpressionAst(component, state),
			compactComponent.plan,
			compactComponent.signature,
		);
	} else if (templateComponent !== null) {
		args.push(
			node.empty
				? compileBlockValueAst(node.empty.body ?? [], state, [], node.empty)
				: b.literal(null, 'null'),
			b.literal(false),
			b.literal(false),
			inheritGeneratedOrigin(b.unary('void', b.literal(0)), templateComponent),
			inheritGeneratedOrigin(b.unary('void', b.literal(0)), templateComponent),
			inheritGeneratedOrigin(b.unary('void', b.literal(0)), templateComponent),
			b.literal(true),
		);
		// Compiler-proven row facts for the Lynx template-component path. They
		// sit after upstream's prepare/memo arguments (positions 10-12), so
		// they are appended once those are placed below.
		templateRowFacts = [
			keyedSelection === null
				? inheritGeneratedOrigin(b.unary('void', b.literal(0)), templateComponent)
				: inheritGeneratedOrigin(
						b.array([
							dynamicExpressionAst(keyedSelection.selected, state),
							b.array(
								keyedSelection.deps.map((dependency) => dynamicExpressionAst(dependency, state)),
							),
							b.literal(keyedSelection.itemProp),
							b.literal(keyedSelection.indexIndependent),
							b.literal(keyedSelection.keyProp),
						]),
						templateComponent,
					),
			...(componentRows === null
				? []
				: [
						inheritGeneratedOrigin(
							b.array(componentRows.map((dependency) => dynamicExpressionAst(dependency, state))),
							templateComponent,
						),
					]),
		];
		if (keyedSelection === null && componentRows === null) templateRowFacts = null;
	} else if (!state.hmr && templateProgramForHost(node, state)) {
		args.push(b.literal(null, 'null'), b.literal(false), b.literal(false), b.literal(true));
	} else if (node.empty) {
		args.push(compileBlockValueAst(node.empty?.body ?? [], state, [], node.empty));
	}
	// A prepared (destructured, keyed) row is a fresh array each render, so its
	// identity can never match.
	const memo = args.length === 3 && prepareItem === null ? forItemMemo(authored, state) : null;
	if (prepareItem !== null || memo !== null) {
		while (args.length < 10) {
			args.push(inheritGeneratedOrigin(b.unary('void', b.literal(0)), node));
		}
		args.push(prepareItem ?? inheritGeneratedOrigin(b.unary('void', b.literal(0)), node));
	}
	if (memo !== null) {
		args.push(
			inheritGeneratedOrigin(
				b.array(memo.deps.map((name) => generatedIdentifier(name, node))),
				node,
			),
			b.literal(memo.index),
		);
	}
	if (templateRowFacts !== null) {
		while (args.length < 13) {
			args.push(inheritGeneratedOrigin(b.unary('void', b.literal(0)), node));
		}
		args.push(...templateRowFacts);
	}
	const range = generatedCall(referenceHelper(state, 'for'), args, node);
	// Recreating this descriptor does not enumerate the iterable or execute a
	// row body. The Block runtime may therefore project a state-only update into
	// this range without re-entering the owning component; all structural work
	// still goes through the ordinary keyed range implementation.
	if (dirtyPureExpression(node.right)) state.dirtyStructuralReplayExpressions.add(range);
	return addDynamicAst(context, range);
}

function compileIfAst(node, context, state) {
	assertNoResidualTemplate(node.test, state, '@if condition');
	const consequent = compileBlockValueAst(
		node.consequent?.body ?? [node.consequent],
		state,
		[],
		node.consequent ?? node,
	);
	let alternate = null;
	if (node.alternate) {
		// An `@else if` arm arrives as an IfStatement alternate rather than a
		// JSXIfExpression. Both share test/consequent/alternate and must recurse
		// through compileIfValueAst so the chained universalIf call becomes the
		// else thunk's return value — routing an IfStatement through
		// compileBlockValueAst instead would emit its branch values as setup
		// statements and return an empty range.
		alternate =
			node.alternate.type === 'JSXIfExpression' || node.alternate.type === 'IfStatement'
				? generatedArrow([], compileIfValueAst(node.alternate, state), node.alternate)
				: compileBlockValueAst(node.alternate?.body ?? [node.alternate], state, [], node.alternate);
	}
	const args = [rewriteSourceAst(node.test, state), consequent];
	if (alternate !== null) args.push(alternate);
	const branch = generatedCall(referenceHelper(state, 'if'), args, node);
	// Descriptor construction evaluates only the condition. Branch bodies stay
	// behind thunks and continue through the ordinary structural range renderer,
	// so a state-only pure condition can be replayed without entering its owner.
	if (dirtyPureExpression(node.test)) state.dirtyStructuralReplayExpressions.add(branch);
	return addDynamicAst(context, branch);
}

function compileIfValueAst(node, state) {
	const context = { values: [] };
	const slot = compileIfAst(node, context, state);
	return context.values[slot.slot];
}

function compileSwitchAst(node, context, state) {
	assertNoResidualTemplate(node.discriminant, state, '@switch discriminant');
	const cases = [];
	let fallback = null;
	for (const item of node.cases ?? []) {
		const thunk = compileBlockValueAst(item.consequent ?? [], state, [], item);
		if (item.test == null) fallback = thunk;
		else {
			assertNoResidualTemplate(item.test, state, '@case expression');
			cases.push(
				inheritGeneratedOrigin(b.array([rewriteSourceAst(item.test, state), thunk]), item),
			);
		}
	}
	const args = [
		rewriteSourceAst(node.discriminant, state),
		inheritGeneratedOrigin(b.array(cases), node),
	];
	if (fallback !== null) args.push(fallback);
	const branch = generatedCall(referenceHelper(state, 'switch'), args, node);
	// The discriminant and case values are the only eager user expressions in a
	// switch descriptor. Keep opaque calls/getters on the owner-render path.
	if (
		dirtyPureExpression(node.discriminant) &&
		(node.cases ?? []).every((item) => item.test == null || dirtyPureExpression(item.test))
	) {
		state.dirtyStructuralReplayExpressions.add(branch);
	}
	return addDynamicAst(context, branch);
}

function compileTryAst(node, context, state) {
	const body = compileBlockValueAst(node.block?.body ?? [], state, [], node.block ?? node);
	const pending = node.pending
		? compileBlockValueAst(node.pending.body ?? [], state, [], node.pending)
		: inheritGeneratedOrigin(b.literal(null, 'null'), node);
	const caught = node.handler
		? compileBlockValueAst(
				node.handler.body?.body ?? [],
				state,
				[node.handler.param, node.handler.resetParam].filter(Boolean),
				node.handler,
			)
		: inheritGeneratedOrigin(b.literal(null, 'null'), node);
	return addDynamicAst(
		context,
		generatedCall(referenceHelper(state, 'try'), [body, pending, caught], node),
	);
}

function compileChildAst(node, context, state) {
	if (node == null) return [];
	if (node.type === 'JSXText') {
		const value = normalizeJsxText(node.value);
		if (value === '' || state.renderer.text === 'ignore') return [];
		if (isBlankJsxText(value) && !keepsBlankJsxText(state)) return [];
		if (state.renderer.text !== 'host') {
			throw universalError(
				'OCTANE_RENDERER_VALIDATION',
				state.filename,
				node,
				`renderer ${JSON.stringify(state.renderer.id)} rejects authored text children.`,
			);
		}
		return [withPlanOrigin({ kind: 'text', value }, node)];
	}
	if (node.type === 'JSXExpressionContainer') {
		if (!node.expression || node.expression.type === 'JSXEmptyExpression') return [];
		// `{() => @{ … }}` is the explicit scoped child — it lowers to the same
		// scoped block as bare `@{ … }`, keeping the arrow's parameters.
		if (
			node.expression.type === 'ArrowFunctionExpression' &&
			node.expression.body?.type === 'JSXCodeBlock'
		) {
			return compileCodeBlockAst(node.expression.body, node.expression.params, context, state);
		}
		// A string-literal child is authored text with braces around it: fold it
		// into the plan like JSXText, so the constant stops riding every render's
		// slot array. Renderers without host text keep the renderable-hole slot.
		if (
			node.expression.type === 'Literal' &&
			typeof node.expression.value === 'string' &&
			state.renderer.text === 'host'
		) {
			return [withPlanOrigin({ kind: 'text', value: node.expression.value }, node)];
		}
		const componentHole = componentHoleProof(node.expression, state);
		if (componentHole?.kind === 'component') {
			return [addDynamicAst(context, compileComponentValueAst(componentHole.value.node, state))];
		}
		if (componentHole?.kind === 'conditional') {
			assertNoResidualTemplate(componentHole.node.test, state, 'a component-hole condition');
			const compileLeaf = (leaf) =>
				leaf.kind === 'component'
					? compileComponentValueAst(leaf.node, state)
					: dynamicExpressionAst(leaf.node, state);
			return [
				addDynamicAst(
					context,
					generatedCall(
						referenceHelper(state, 'if'),
						[
							dynamicExpressionAst(componentHole.node.test, state),
							generatedArrow(
								[],
								compileLeaf(componentHole.consequent),
								componentHole.consequent.node,
							),
							generatedArrow(
								[],
								compileLeaf(componentHole.alternate),
								componentHole.alternate.node,
							),
						],
						componentHole.node,
					),
				),
			];
		}
		return [addDynamicAst(context, dynamicExpressionAst(node.expression, state))];
	}
	if (node.type === 'JSXElement' || node.type === 'Element') {
		return [compileHostElementAst(node, context, state)];
	}
	if (node.type === 'JSXFragment' || node.type === 'Fragment') {
		return [
			withPlanOrigin(
				{ kind: 'range', children: compileChildrenAst(node.children ?? [], context, state) },
				node,
			),
		];
	}
	if (node.type === 'JSXForExpression') return [compileForAst(node, context, state)];
	if (node.type === 'JSXIfExpression') return [compileIfAst(node, context, state)];
	if (node.type === 'JSXSwitchExpression') return [compileSwitchAst(node, context, state)];
	if (node.type === 'JSXTryExpression') return [compileTryAst(node, context, state)];
	if (node.type === 'JSXCodeBlock') return compileCodeBlockAst(node, [], context, state);
	if (node.type === 'JSXStyleElement') {
		throw universalStyleError(node, state);
	}
	if (node.type === 'JSXActivityExpression') {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			node,
			'unsupported Activity expression shape.',
		);
	}
	throw universalError(
		'OCTANE_UNIVERSAL_UNSUPPORTED',
		state.filename,
		node,
		`unsupported template node ${node.type}.`,
	);
}

function compileChildrenAst(children, context, state) {
	const output = [];
	for (const child of children) output.push(...compileChildAst(child, context, state));
	return output;
}

// `@{ … }` at child position: an empty block contributes nothing, a
// render-only block merges into the parent template, and a setup-bearing or
// code-only block lowers to a scoped dynamic child whose thunk runs its
// statements inside a persistent child owner — the universal counterpart of
// the DOM childSlot lowering for JSXCodeBlock. The explicit `{() => @{ … }}`
// spelling always keeps its scope: its parameters bind inside the thunk.
function compileCodeBlockAst(block, params, context, state) {
	const body = block.body ?? [];
	const render = block.render ?? null;
	if (body.length === 0 && params.length === 0) {
		return render === null ? [] : compileChildAst(render, context, state);
	}
	return [
		addDynamicAst(
			context,
			generatedCall(
				referenceHelper(state, 'block'),
				[
					// A child block is a sub-template rather than a directive arm, so, as on
					// the DOM, its setup is not an arm whose exits get lowered.
					compileBlockValueAst(
						[...body, ...(render === null ? [] : [render])],
						state,
						params,
						block,
						false,
					),
				],
				block,
			),
		),
	];
}

function extractEntryParallelUsesAst(expression, state) {
	const useAliases = new Set(
		[...state.runtimeImports].filter(([, imported]) => imported === 'use').map(([local]) => local),
	);
	if (useAliases.size === 0) return [];
	const calls = [];
	const seen = new WeakSet();
	const visit = (node) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (
			node !== expression &&
			(node.type === 'FunctionDeclaration' ||
				node.type === 'FunctionExpression' ||
				node.type === 'ArrowFunctionExpression')
		) {
			return;
		}
		if (
			node.type === 'JSXIfExpression' ||
			node.type === 'JSXSwitchExpression' ||
			node.type === 'JSXForExpression' ||
			node.type === 'JSXTryExpression' ||
			node.type === 'ConditionalExpression' ||
			(node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||'))
		) {
			return;
		}
		if (
			node.type === 'CallExpression' &&
			node.callee?.type === 'Identifier' &&
			useAliases.has(node.callee.name)
		) {
			calls.push(node);
			return;
		}
		for (const [key, child] of Object.entries(node)) {
			if (!AST_SKIP_KEYS.has(key)) visit(child);
		}
	};
	visit(expression);
	calls.sort((left, right) => left.start - right.start);
	state.astNodeReplacements ??= new WeakMap();
	return calls.map((call, index) => {
		const name = allocName(state, `${state.planPrefix}EntryUse${index}`);
		const value = dynamicExpressionAst(call, state);
		state.astNodeReplacements.set(call, generatedIdentifier(name, call));
		return generatedConst(name, value, call);
	});
}

// A binding rendered as a component, a default export, or a capitalized named
// export is a component whatever its body returns.
function forcesComponent(name, exportKind, state) {
	return (
		state.componentNames.has(name) ||
		exportKind === 'default' ||
		(exportKind === 'named' && /^[A-Z]/.test(name ?? ''))
	);
}

function emitComponentAst(shape, state) {
	const { fn, exportKind } = shape;
	const render = componentRender(
		fn,
		state,
		forcesComponent(shape.name ?? fn.id?.name, exportKind, state),
	);
	if (render === null) return null;
	let name = shape.name ?? fn.id?.name;
	if (!name) name = allocName(state, '__octaneUniversalDefault');
	// The component's module binding. When the module claims a named default
	// function expression's name, the binding takes a fresh one. The function
	// keeps its own name, which its body's self-references and the component
	// metadata resolve through.
	const binding =
		exportKind === 'default' &&
		fn.type === 'FunctionExpression' &&
		fn.id != null &&
		moduleClaimsName(state.ast, name, fn)
			? allocName(state, name)
			: name;
	const loc = fn.loc?.start;
	const hooks = collectAuthoredHookSites(fn, state);
	state.components.push({
		name,
		exportKind,
		line: loc?.line ?? 0,
		column: loc?.column ?? 0,
		hooks,
	});
	for (const parameter of fn.params ?? []) {
		assertNoResidualTemplate(parameter, state, 'component parameters');
	}
	const dirtyCandidate = dirtyComponentCandidate(render, hooks, state);
	const compiledRender =
		render.render === null
			? null
			: compileRenderableExpressionAst(render.render, state, dirtyCandidate);
	const setup = rewriteSetupStatementsAst(render.setup, state);
	const body = [...setup];
	if (compiledRender !== null) {
		body.push(inheritGeneratedOrigin(b.return(compiledRender), render.render));
	} else if (render.expression !== undefined) {
		body.push(
			inheritGeneratedOrigin(
				b.return(rewriteSourceAst(render.expression, state)),
				render.expression,
			),
		);
	}
	const componentFunction = inheritGeneratedOrigin(
		Object.assign(
			b.function(
				generatedIdentifier(name, fn),
				(fn.params ?? []).map((param) => rewriteSourceAst(param, state)),
				b.block(body),
				false,
				fn.typeParameters,
			),
			fn.returnType === undefined ? null : { returnType: fn.returnType },
		),
		fn,
	);
	let wrapped = generatedCall(
		referenceHelper(state, 'component'),
		[
			b.literal(state.renderer.id),
			componentFunction,
			jsonValueToAst({ module: state.renderer.module, hookScope: hooks.length !== 0 }, fn),
		],
		fn,
	);
	if (shape.wrapper) {
		wrapped = generatedCall(
			rewriteSourceAst(shape.wrapper.callee, state),
			[wrapped, ...shape.wrapper.arguments.map((argument) => rewriteSourceAst(argument, state))],
			fn,
		);
	}
	if (state.hmr && exportKind !== null) {
		wrapped = generatedCall(
			referenceHelper(state, 'hmr'),
			[b.literal(state.renderer.id), wrapped],
			fn,
		);
		state.hmrComponents.push({ name: binding, exportKind, origin: fn });
	}
	if (state.profile) {
		const metadata = {
			id: `${state.profileFilename || state.filename || '<anon>'}#${name}@${loc?.line ?? 0}:${loc?.column ?? 0}`,
			name,
			file: state.profileFilename || state.filename || '<anon>',
			line: loc?.line ?? 0,
			column: loc?.column ?? 0,
			kind: 'component',
		};
		wrapped = generatedCall(state.helpers.profile, [wrapped, jsonValueToAst(metadata, fn)], fn);
	}
	const declaration = generatedConst(
		binding,
		wrapped,
		fn,
		state.hmr && exportKind !== null ? 'let' : 'const',
	);
	if (exportKind === 'named') {
		return [inheritGeneratedOrigin(b.export(declaration), fn)];
	}
	if (exportKind === 'default') {
		return [
			declaration,
			inheritGeneratedOrigin(
				state.hmr
					? b.export(null, [b.export_specifier(binding, 'default')])
					: b.export_default(generatedIdentifier(binding, fn)),
				fn,
			),
		];
	}
	return [declaration];
}

export const UNIVERSAL_COMPILER_RUNTIME_IMPORTS = new Set([
	...UNIVERSAL_RUNTIME_IMPORTS,
	'__useLinkedStateWithGetter',
	'__useReducerWithGetter',
	'__useStateWithGetter',
	'hookSlots',
	'useBatch',
	'warmChild',
	'warmMemo',
	'markWarm',
	'withSlot',
]);

export const UNIVERSAL_THREAD_RUNTIME_IMPORTS = new Set([
	'attachThreadFunction',
	'bindThreadFunction',
	'invokeThreadFunction',
	'registerThreadFunction',
	'runOnBackground',
	'runOnMainThread',
	'unregisterThreadFunction',
	'useMainThreadRef',
]);

function threadHelperImportPairs(state) {
	return [
		['registerThreadFunction', state.helpers.registerThreadFunction],
		['unregisterThreadFunction', state.helpers.unregisterThreadFunction],
		['bindThreadFunction', state.helpers.bindThreadFunction],
		['attachThreadFunction', state.helpers.attachThreadFunction],
		['invokeThreadFunction', state.helpers.invokeThreadFunction],
	].filter(([, local]) => local !== undefined);
}
function hasLynxCompilerProgramRefs(state) {
	if (!rendererHasCapability(state, 'compiler-program-ir')) return false;
	return state.plans.some((plan) => {
		if (!lynxBlockCompilerProgramEligible(state, plan.root)) return false;
		return deriveLynxProgramIROnce(state, plan.root)?.refs !== undefined;
	});
}

// Every helper the universal compiler can import from `renderer.module`, as
// [export name, `state.helpers` key]. A module imports a helper only once its
// output references it: standalone renderer runtimes such as the Lynx main
// thread export just the helpers their renderer can emit, and bundlers reject
// an import of a missing export even when nothing calls it.
export const UNIVERSAL_RENDERER_HELPER_IMPORTS = Object.freeze([
	['registerUniversalStyles', 'styles'],
	['normalizeClass', 'normalizeClass'],
	['universalScopedClass', 'scopedClass'],
	['defineUniversalComponent', 'component'],
	['universalPlan', 'plan'],
	['universalValue', 'value'],
	['universalComponent', 'nestedComponent'],
	['universalHostComponentLeafPlan', 'hostComponentLeafPlan'],
	['registerThreeIntrinsic', 'threeRegisterIntrinsic'],
	['universalProps', 'props'],
	['universalIf', 'if'],
	['universalSwitch', 'switch'],
	['universalFor', 'for'],
	['universalTry', 'try'],
	['universalChildren', 'children'],
	['universalContext', 'context'],
	['universalActivity', 'activity'],
	['universalBlock', 'block'],
	['firstScreenEvent', 'firstScreenEvent'],
	['hmrUniversalComponent', 'hmr'],
	['UNIVERSAL_HMR', 'hmrSymbol'],
	['enableUniversalNativeReads', 'nativeReads'],
]);

// Helpers only a compiler-program-ir renderer (Lynx) exports. Kept out of
// UNIVERSAL_RENDERER_HELPER_IMPORTS because their import names alias the
// universal plan helpers when the renderer's own program helpers take those keys.
const LYNX_RENDERER_HELPER_IMPORTS = Object.freeze([
	['universalPlan', 'fallbackPlan'],
	['universalValue', 'fallbackValue'],
	['enableLynxCompilerProgramRefs', 'compilerProgramRefs'],
]);
const LYNX_COMPILER_PROGRAM_HELPER_NAMES = Object.freeze({
	plan: 'lynxProgram',
	value: 'lynxProgramValue',
});

// Call only after every statement of the output has been built.
function universalHelperImportAsts(state, extraPairs = [], origin = null) {
	// lynxCompilerProgramRefFeatureAsts emits its call after these imports.
	if (hasLynxCompilerProgramRefs(state)) state.usedHelpers.add('compilerProgramRefs');
	const threadPairs = threadHelperImportPairs(state);
	const threadModule = state.renderer.threadFunctionsModule ?? state.renderer.module;
	const compilerPrograms = rendererHasCapability(state, 'compiler-program-ir');
	const pairs = [];
	for (const [imported, key] of UNIVERSAL_RENDERER_HELPER_IMPORTS) {
		if (!state.usedHelpers.has(key)) continue;
		// A compiler-program-ir renderer (Lynx) names its primary plan helpers
		// after its own program ABI; the universal ones remain the fallback.
		pairs.push([
			compilerPrograms ? (LYNX_COMPILER_PROGRAM_HELPER_NAMES[key] ?? imported) : imported,
			state.helpers[key],
		]);
	}
	for (const [imported, key] of LYNX_RENDERER_HELPER_IMPORTS) {
		if (state.usedHelpers.has(key)) pairs.push([imported, state.helpers[key]]);
	}
	pairs.push(...extraPairs);
	if (threadModule === state.renderer.module) pairs.push(...threadPairs);
	const imports =
		pairs.length === 0
			? []
			: [inheritGeneratedOrigin(b.imports(pairs, state.renderer.module), origin)];
	if (threadPairs.length !== 0 && threadModule !== state.renderer.module) {
		imports.push(inheritGeneratedOrigin(b.imports(threadPairs, threadModule), origin));
	}
	return imports;
}

function lynxCompilerProgramRefFeatureAsts(state, origin = null) {
	if (!hasLynxCompilerProgramRefs(state)) return [];
	return [
		inheritGeneratedOrigin(
			b.stmt(generatedCall(referenceHelper(state, 'compilerProgramRefs'), [], origin)),
			origin,
		),
	];
}

function threeHostIntrinsicStatementsAst(state, origin = null) {
	if (state.threeHostIntrinsics === undefined) return { imports: [], registrations: [] };
	const entries = [...state.threeHostIntrinsics];
	const imports = [
		inheritGeneratedOrigin(
			b.imports(
				entries.map(([constructor, { local }]) => [constructor, local]),
				'three',
			),
			origin,
		),
	];
	const registrations = entries.map(([constructor, entry]) =>
		inheritGeneratedOrigin(
			b.stmt(
				generatedCall(
					referenceHelper(state, 'threeRegisterIntrinsic'),
					[
						b.literal(constructor, JSON.stringify(constructor)),
						generatedIdentifier(entry.local, entry.origin),
					],
					entry.origin,
				),
			),
			entry.origin,
		),
	);
	return { imports, registrations };
}

function universalProfileImportAst(state, origin = null) {
	return state.profile
		? inheritGeneratedOrigin(
				b.imports([['__profileComponent', state.helpers.profile]], 'octane/profiling'),
				origin,
			)
		: null;
}

// Event props are recognized by name shape on both threads; keep this in sync
// with the main-thread renderer's EVENT_PROP (packages/lynx/src/main-renderer.ts).
const LYNX_EVENT_PROP = /^(?:capture-bind|capture-catch|global-bind|bind|catch)[A-Za-z]+$/;

/**
 * A plan is lowered to a create function only when every node is compile-time
 * host structure: host/text/slot nodes, no props program (`propsSlot`), no
 * component/if/switch/range nodes, and no prop that the record path would
 * filter (`key`/`children`) or classify by value (a static prop with an
 * event-shaped name). Authored host refs are extracted into resource IR and
 * omitted from the physical wire; only a static non-null ref is ineligible. Anything else keeps the interpreted plan encoding, so
 * mixed modules stay correct while the hot host templates go straight-line.
 */
function lynxTemplateEligible(node) {
	if (node.kind === 'text') return true;
	if (node.kind === 'slot') return true;
	if (node.kind !== 'host') return false;
	if (node.propsSlot !== undefined) return false;
	for (const name of Object.keys(node.props || {})) {
		if (name === 'ref') {
			if (node.props[name] !== null && node.props[name] !== undefined) return false;
			continue;
		}
		if (name === 'key' || name === 'children') return false;
		if (LYNX_EVENT_PROP.test(name)) return false;
	}
	for (const binding of node.bindings || []) {
		if (binding[0] === 'key' || binding[0] === 'children') return false;
	}
	return (node.children || []).every(lynxTemplateEligible);
}

/**
 * A slot kind selects which operation may write the slot, so a scalar hole and
 * a range site must not share one. `c` is content the writer sets in place; `r`
 * is a range site whose members are instantiated and removed, which is every
 * directive and component hole. Conflating them leaves the dispatch from
 * operation to slot undecidable (see the closure analysis on #61).
 */
function lynxTemplateSlotKinds(node, kinds) {
	if (node.kind === 'text') {
		if (node.slot !== undefined) kinds[node.slot] = 'c';
		return kinds;
	}
	if (node.kind === 'slot') {
		kinds[node.slot] = 'r';
		return kinds;
	}
	for (const binding of node.bindings || []) {
		kinds[binding[1]] = LYNX_EVENT_PROP.test(binding[0]) ? `e:${binding[0]}` : `p:${binding[0]}`;
	}
	for (const child of node.children || []) lynxTemplateSlotKinds(child, kinds);
	return kinds;
}

function lynxValueSlotAst(slot, origin) {
	return inheritGeneratedOrigin(b.member(b.id('values'), b.literal(slot), true), origin);
}

function lynxEnvCallAst(method, args, origin) {
	return inheritGeneratedOrigin(b.stmt(b.call(b.member(b.id('env'), method), ...args)), origin);
}

function lynxTemplateCreateStatementsAst(node, parentName, statements, naming, origin, depth) {
	if (node.kind === 'text') {
		if (node.slot === undefined) {
			const value = node.value ?? '';
			statements.push(
				lynxEnvCallAst('t', [b.id(parentName), b.literal(value, JSON.stringify(value))], origin),
			);
		} else {
			statements.push(
				lynxEnvCallAst('s', [b.id(parentName), lynxValueSlotAst(node.slot, origin)], origin),
			);
		}
		return;
	}
	if (node.kind === 'slot') {
		statements.push(
			lynxEnvCallAst('s', [b.id(parentName), lynxValueSlotAst(node.slot, origin)], origin),
		);
		return;
	}
	// Locals are named by depth, not by a per-node counter. A host's binding is
	// live only from its own creation until the `env.a` that appends it, and
	// that window nests exactly with tree depth, so siblings can share a name.
	// Unique names would make every repeated subtree differ from the last by the
	// bytes of its identifier, which is what LZ77 matches on: the raw output is
	// slightly smaller than the interpreted encoding either way, but with unique
	// names the gzipped output grows without bound in node count.
	const name = `n${depth}`;
	const create = b.call(
		b.member(b.id('env'), 'h'),
		b.literal(node.type, JSON.stringify(node.type)),
	);
	statements.push(
		inheritGeneratedOrigin(
			naming.declared.has(depth)
				? b.stmt(b.assignment('=', b.id(name), create))
				: b.let(name, create),
			origin,
		),
	);
	naming.declared.add(depth);
	for (const [propName, value] of Object.entries(node.props || {})) {
		statements.push(
			lynxEnvCallAst(
				'p',
				[b.id(name), b.literal(propName, JSON.stringify(propName)), jsonValueToAst(value, origin)],
				origin,
			),
		);
	}
	for (const binding of node.bindings || []) {
		const method = LYNX_EVENT_PROP.test(binding[0]) ? 'e' : 'p';
		statements.push(
			lynxEnvCallAst(
				method,
				[
					b.id(name),
					b.literal(binding[0], JSON.stringify(binding[0])),
					lynxValueSlotAst(binding[1], origin),
				],
				origin,
			),
		);
	}
	for (const child of node.children || []) {
		lynxTemplateCreateStatementsAst(child, name, statements, naming, origin, depth + 1);
	}
	if (parentName !== null) {
		statements.push(lynxEnvCallAst('a', [b.id(parentName), b.id(name)], origin));
	}
	if (parentName === null) naming.rootName = name;
}

/** A plan's slot-kind table as an array literal, unwritten slots included as `null`. */
function lynxSlotKindsAst(root) {
	const kinds = lynxTemplateSlotKinds(root, []);
	return b.array(
		Array.from(kinds, (kind) =>
			kind === undefined ? b.literal(null, 'null') : b.literal(kind, JSON.stringify(kind)),
		),
	);
}

function lynxTemplateObjectAst(root, origin) {
	const statements = [];
	const naming = { declared: new Set(), rootName: null };
	lynxTemplateCreateStatementsAst(root, null, statements, naming, origin, 0);
	statements.push(inheritGeneratedOrigin(b.return(b.id(naming.rootName)), origin));
	const createAst = b.arrow([b.id('env'), b.id('values')], b.block(statements));
	return inheritGeneratedOrigin(
		b.object([
			b.prop('init', b.literal('kind', '"kind"'), b.literal('template', '"template"')),
			b.prop('init', b.literal('slots', '"slots"'), lynxSlotKindsAst(root)),
			b.prop('init', b.literal('create', '"create"'), createAst),
		]),
		origin,
	);
}

/**
 * Re-parse a backend's generated source as one expression, with the positions of
 * the string it came from removed.
 *
 * A backend hands this compiler JavaScript source rather than an AST, because a
 * string is the only interface between two packages that does not make one of
 * them depend on the other's parser. The compiler owns the AST, so the compiler
 * is what parses it.
 *
 * Clearing the positions is not cosmetic. `parseModule` records offsets into the
 * synthetic string, while this module's source map is keyed to the authored
 * file, so a surviving `loc` would aim a debugger at whatever happens to sit at
 * that offset of the `.tsrx`. Cleared, the subtree is in the state everything the
 * builders make is in, and `inheritGeneratedOrigin` then attributes the whole
 * emission to the template it was derived from.
 */
function generatedExpressionFromSource(source, filename, origin) {
	// The whole parse must be one expression statement — checking only body[0]
	// would let source shaped like `fn); (sideEffect` embed its first expression
	// and silently drop everything after it, a truncated create function instead
	// of the build error this guard exists to raise.
	const parsed = parseModule(`(${source});`, filename).body;
	const statement = parsed[0];
	if (parsed.length !== 1 || statement?.type !== 'ExpressionStatement') {
		throw new TypeError(
			'Octane main-thread program backend returned source that is not a single expression.',
		);
	}
	const seen = new WeakSet();
	const clearPositions = (value) => {
		if (!value || typeof value !== 'object' || seen.has(value)) return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) clearPositions(item);
			return;
		}
		if (typeof value.type === 'string') {
			value.loc = null;
			delete value.start;
			delete value.end;
			delete value.range;
		}
		for (const [key, child] of Object.entries(value)) {
			if (key !== 'loc') clearPositions(child);
		}
	};
	clearPositions(statement.expression);
	return inheritGeneratedOrigin(statement.expression, origin);
}

/**
 * One plan lowered to the compiled create function a main-thread chunk carries,
 * or `null` when this compile is not the one that carries it (issue #163).
 *
 * The first screen this aims at is straight-line compiled code in the main-thread
 * script driving the host directly: no commands, no description, no interpreter
 * walking a plan per node. The code that does the driving cannot be written here.
 * It encodes the renderer's dense applier semantics down to which prop shadows
 * which and when a class coerces from a number, and that applier lives in the
 * renderer's own package. `packages/octane` must not import it, and a second copy
 * of it here would be a copy that can disagree — which would not be a build
 * error but a first screen painted by one implementation and updated by another.
 * So the renderer hands this compiler a backend, and this function is the join.
 *
 * Two gates beyond the caller's eligibility check, and the second is the one that
 * matters. `universalRuntime.thread` must be `main-thread`, even though only the
 * main-thread layer is ever given a backend: #163 keeps the background chunk and
 * the universal bundle byte-identical across the switch, and that claim should
 * not rest on every caller passing the option to exactly one layer. And the
 * derivation must return a program; `null` is the ordinary answer for a plan this
 * renderer cannot describe as one, and those plans stay on the interpreted
 * encoding rather than failing the build.
 *
 * A refusal is the other kind of answer and is deliberately not caught here. The
 * backend refuses a plan it *can* describe but would paint differently from the
 * command path, naming the prop or node it could not emit. That is a build error,
 * because the alternative is shipping a first screen that differs from the one
 * the rest of the pipeline agrees on.
 */
/**
 * Where each keyed range sits in a program's own pre-order.
 *
 * A consumer numbering a first screen walks hosts and ranges in the order the
 * interpreted plan would have produced, and a range's members are numbered
 * between the range and whatever follows it. The program's node list is already
 * that pre-order minus the ranges, so the one thing a consumer cannot recover
 * from it is where the ranges were — the program dropped them, which is what
 * makes them ranges.
 *
 * Answering it here rather than at run time is the same trade the whole emission
 * makes: the walk happens once per program at build time instead of once per
 * mount, and the chunk carries `ranges.length` small integers instead of the
 * parent table a consumer would need to redo the walk. `universalTemplate-
 * ProgramWithoutRanges` records the next static sibling, so ranges are emitted
 * immediately before that child's subtree or after all children at the tail.
 */
function lynxProgramRangeOrder(wire, ranges) {
	const children = wire.nodes.map(() => []);
	for (let index = 1; index < wire.nodes.length; index++) {
		children[wire.nodes[index].parent].push(index);
	}
	const pending = new Map();
	for (const range of ranges) {
		const list = pending.get(range.node);
		if (list === undefined) pending.set(range.node, [range]);
		else list.push(range);
	}
	const order = new Map();
	let next = 0;
	const visit = (index) => {
		next++;
		const rangesAtNode = pending.get(index) ?? [];
		for (const child of children[index]) {
			for (const range of rangesAtNode) {
				if (range.before === child) order.set(range, next++);
			}
			visit(child);
		}
		for (const range of rangesAtNode) {
			if (range.before === null) order.set(range, next++);
		}
	};
	if (wire.nodes.length !== 0) visit(0);
	// A range whose node the walk never reached would silently lose its position
	// and be numbered as if it did not exist, which is a first screen the two
	// arms disagree about rather than a build that failed.
	for (const range of ranges) {
		if (!order.has(range)) {
			throw new Error(
				`Octane main-thread program declares a keyed range at slot ${range.slot} on node ` +
					`${range.node}, which is not in the program's node tree.`,
			);
		}
	}
	return order;
}

/**
 * Canonical bytes for a derived wire program, so two compiles hash the same
 * thing (issue #246 §6.1).
 *
 * `JSON.stringify` is not canonical — it preserves insertion order — and the
 * two compiles build these objects through the same code, so their key order
 * agrees today. Sorting is what keeps that from being a property of the current
 * implementation: a refactor that reorders a spread must not silently change a
 * digest, because a changed digest is a failed build and a failing build for a
 * reason no one can name is worse than the drift it was guarding.
 */
function canonicalDigestSource(value) {
	if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null) ?? 'null';
	if (Array.isArray(value)) return `[${value.map(canonicalDigestSource).join(',')}]`;
	const keys = Object.keys(value).sort();
	const parts = [];
	for (const key of keys) {
		if (value[key] === undefined) continue;
		parts.push(`${JSON.stringify(key)}:${canonicalDigestSource(value[key])}`);
	}
	return `{${parts.join(',')}}`;
}

/**
 * FNV-1a over the canonical bytes, as 16 lowercase hex digits.
 *
 * Hand-rolled rather than `node:crypto` because this module has no node imports
 * and gains nothing by acquiring one: these digests are build-time identity
 * and equality witnesses, not security primitives.
 * What it has to be is deterministic across machines and package managers,
 * which a fixed integer recurrence over a canonical string is and a hash of an
 * object's iteration order is not.
 */
function lynxCanonicalDigest(source) {
	let high = 0x811c9dc5;
	let low = 0x9dc5811c;
	for (let index = 0; index < source.length; index++) {
		const code = source.charCodeAt(index);
		high = (high ^ code) >>> 0;
		low = (low ^ ((code << 7) | (code >>> 9))) >>> 0;
		high = Math.imul(high, 0x01000193) >>> 0;
		low = Math.imul(low, 0x85ebca6b) >>> 0;
	}
	return `${high.toString(16).padStart(8, '0')}${low.toString(16).padStart(8, '0')}`;
}

function programDigest(derived) {
	let source = canonicalDigestSource(derived.wire);
	if (derived.ranges.length !== 0) {
		const order = lynxProgramRangeOrder(derived.wire, derived.ranges);
		// A structural hole is absent from the wire by definition, so the address
		// has to cover the topology that tells a compact receiver where its members
		// belong. Preserve every range-free digest byte-for-byte; only ranged
		// programs append this second surface in range ABI order, with each entry
		// carrying its canonical physical pre-order address.
		source += `\0${canonicalDigestSource(
			derived.ranges.map((range) => ({
				slot: range.slot,
				node: range.node,
				before: range.before,
				id: order.get(range),
			})),
		)}`;
	}
	// Ref values stay background-local, but their resident-node and slot topology
	// is a cross-realm ABI and must invalidate an address that was built without it.
	if (derived.refs !== undefined && derived.refs.length !== 0) {
		source += '\0' + canonicalDigestSource(derived.refs);
	}
	if (derived.resident !== undefined) source += '\0' + canonicalDigestSource(derived.resident);
	return lynxCanonicalDigest(source);
}

/**
 * The cross-realm name of one plan, or `null` when this build does not address
 * programs or this plan is not one.
 *
 * Called from *both* compiles of a module, and that is the whole point. The
 * address is positional, so it is only safe if the two compiles agree about
 * which plans are programs and in what order — and the way to make them agree is
 * to ask the same question, of the same plan root, through the same derivation,
 * rather than to have each infer it from its own emission.
 *
 * The normal background target emits an ordinary host plan and consumes this
 * derivation only as an addressing oracle. The explicit Block program target
 * serializes the same derived wire and maps instead. In both cases, its
 * `null` is exactly the main thread's "no program here", so the two threads
 * agree by construction
 * instead of by a rule each implements separately.
 *
 * The digest covers the derived wire, structural range topology, and host-ref
 * resource topology. Derivation by execution is what makes that complete rather
 * than hopeful: the emission reads nothing outside the surface the derivation
 * produced, so hashing that surface hashes everything the emission depends on.
 */
// The derivation is a full lowering of the plan tree and a pure oracle, and an
// addressing build asks for the same root twice in one pass — once for the
// address digest, once for the emission. One derivation per root per compile.
const LYNX_PROGRAM_IR_VERSION = 1;

function deriveLynxProgramIROnce(state, root) {
	const cache = (state.derivedLynxProgramIRs ??= new Map());
	if (cache.has(root)) return cache.get(root);
	const backend = state.mainThreadProgramBackend;
	const deriveIR = backend.deriveLynxProgramIR;
	const hasSharedIR = typeof deriveIR === 'function';
	if (!hasSharedIR && deriveIR !== undefined) {
		throw new TypeError(
			'Octane Lynx compiler backend deriveLynxProgramIR must be a function when provided.',
		);
	}
	const derived = hasSharedIR
		? (backend.deriveLynxProgramIR(root) ?? null)
		: (backend.deriveLynxMainThreadProgram(root) ?? null);
	if (hasSharedIR && derived !== null && derived.version !== LYNX_PROGRAM_IR_VERSION) {
		throw new Error(
			`Octane Lynx compiler expected program IR version ${LYNX_PROGRAM_IR_VERSION}, ` +
				`but the configured backend derived version ${String(derived.version)}.`,
		);
	}
	cache.set(root, derived);
	return derived;
}

/**
 * Whether the command path can instantiate exactly the resident wire.
 *
 * A compiled create can leave an unproved child hole as a range and decide at
 * runtime whether that hole paints text. The background template makes the
 * same runtime decision by lowering that text into its descriptor. Those are
 * equivalent create paths, but they are not the same fixed wire: the resident
 * program omits the range while the background descriptor gains a text node
 * and value slot, so that range is not addressable. A structural range stays an
 * open child hole on both paths; a backend can explicitly report that narrower
 * case as addressable, with its range topology included in the digest.
 */
function addressableMainThreadProgram(derived) {
	return derived !== null && (derived.ranges.length === 0 || derived.addressable === true);
}

function assertLynxBlockCompilerProgramState(state, origin = null) {
	if (
		state.universalRuntime?.runtime !== 'lynx' ||
		state.universalRuntime.thread !== 'background'
	) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			origin,
			'the compiler-program-ir capability is only valid for a Lynx background runtime.',
		);
	}
	if (state.mainThreadProgramBackend === undefined || state.programModuleId === undefined) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			origin,
			'a Block background program requires a paired main-thread backend and module address.',
		);
	}
}

function lynxBlockCompilerProgramEligible(state, root, origin = null) {
	assertLynxBlockCompilerProgramState(state, origin);
	return (
		lynxTemplateEligible(root) &&
		root.kind === 'host' &&
		addressableMainThreadProgram(deriveLynxProgramIROnce(state, root))
	);
}

function universalValueHelperForPlan(state, root) {
	return rendererHasCapability(state, 'compiler-program-ir') &&
		!lynxBlockCompilerProgramEligible(state, root)
		? referenceHelper(state, 'fallbackValue')
		: referenceHelper(state, 'value');
}

function universalProgramAddressAst(state, plan, index, origin) {
	const backend = state.mainThreadProgramBackend;
	if (backend === undefined || state.programModuleId === undefined) return null;
	if (!lynxTemplateEligible(plan.root) || plan.root.kind !== 'host') return null;
	const derived = deriveLynxProgramIROnce(state, plan.root);
	if (!addressableMainThreadProgram(derived)) return null;
	const address = { module: state.programModuleId, index, digest: programDigest(derived) };
	// Reported as well as emitted. The digest in the chunk is what a reader can
	// check; this is what lets the *build* check it, by comparing what the two
	// layers said about the same module before either chunk is written.
	(state.programAddresses ??= []).push(address);
	return jsonValueToAst(address, origin);
}

/**
 * Collect one SDK Template Definition and emit only its fixed runtime identity.
 *
 * The compiled tree stays out of JavaScript and reaches Lynx through the
 * template encoder metadata. The runtime descriptor carries only the stable
 * key and positional arities needed to verify that the main-thread store and
 * the independently compiled background program still consume the shared IR in
 * the same order.
 */
function lynxElementTemplateObjectAst(state, derived, origin) {
	const backend = state.mainThreadProgramBackend;
	if (backend?.elementTemplate !== true || state.universalRuntime?.thread !== 'main-thread') {
		return null;
	}
	if (typeof backend.deriveLynxElementTemplateProgram !== 'function') {
		throw new TypeError(
			'Octane Lynx Element Template backend deriveLynxElementTemplateProgram must be a function.',
		);
	}
	const lowered = backend.deriveLynxElementTemplateProgram(derived);
	if (lowered === null) return null;
	const valueAndEventSlots = derived.values.length + derived.events.length;
	const hasVisibility = lowered?.visibilitySlot !== undefined;
	if (
		lowered === undefined ||
		typeof lowered !== 'object' ||
		lowered.template === null ||
		typeof lowered.template !== 'object' ||
		!Number.isSafeInteger(lowered.attributeSlots) ||
		lowered.attributeSlots !== valueAndEventSlots + (hasVisibility ? 1 : 0) ||
		!Number.isSafeInteger(lowered.childSlots) ||
		lowered.childSlots !== derived.ranges.length ||
		(hasVisibility && lowered.visibilitySlot !== lowered.attributeSlots - 1)
	) {
		throw new TypeError('Octane Lynx Element Template backend returned an invalid program.');
	}
	// Lynx reserves the `_et_<12 hex>` identity envelope for content-addressed
	// user Template Definitions. Keep the native identifier in that envelope;
	// the full resident-program digest remains on the independent program address.
	const templateId = `_et_${lynxCanonicalDigest(canonicalDigestSource(lowered.template)).slice(0, 12)}`;
	const record = Object.freeze({
		templateId,
		compiledTemplate: lowered.template,
		sourceFile: state.filename,
	});
	const templates = (state.lynxElementTemplates ??= new Map());
	const existing = templates.get(templateId);
	if (
		existing !== undefined &&
		JSON.stringify(existing.compiledTemplate) !== JSON.stringify(record.compiledTemplate)
	) {
		throw new Error(`Octane Lynx Element Template id collision for ${templateId}.`);
	}
	templates.set(templateId, existing ?? record);
	state.lynxElementTemplateLowered = (state.lynxElementTemplateLowered ?? 0) + 1;
	if (hasVisibility) {
		state.lynxElementTemplateVisibilitySlots = (state.lynxElementTemplateVisibilitySlots ?? 0) + 1;
	}
	return jsonValueToAst(
		{
			templateId,
			attributeSlots: lowered.attributeSlots,
			childSlots: lowered.childSlots,
			...(hasVisibility ? { visibilitySlot: lowered.visibilitySlot } : null),
		},
		origin,
	);
}

function lynxMainThreadProgramObjectAst(state, plan, origin) {
	const backend = state.mainThreadProgramBackend;
	if (backend === undefined) return null;
	if (state.universalRuntime?.thread !== 'main-thread') return null;
	const derived = deriveLynxProgramIROnce(state, plan.root);
	if (derived === null) return null;
	const compactFlatKeyed = backend.compactFlatKeyed === true;
	if (
		compactFlatKeyed &&
		(!addressableMainThreadProgram(derived) ||
			derived.refs !== undefined ||
			derived.wire.nodes.some(
				(node) =>
					node.type === 'list' ||
					node.type === 'list-item' ||
					node.bindings?.some((binding) => binding.name.startsWith('main-thread:')),
			))
	) {
		throw new TypeError(
			'Octane flat-keyed Lynx backend received a program requiring resident wire metadata.',
		);
	}
	// Not `plan.name`: the module already binds that, and the emission's name
	// becomes a named function expression whose binding would shadow it.
	const name = allocName(state, `${plan.name}Create`);
	// The derivation's own range sites, handed straight back: a hole holding a
	// string is a `#text` either way, and the create function is where the value
	// is known, so the emission compiles the test rather than sending the node
	// over the command path (issue #163 C5). It reports which sites it took,
	// because only it knows — a hole under a `view` is the ordinary keyed list at
	// every value and keeps its parameter without compiling anything.
	const emission = backend.emitLynxMainThreadProgram(derived.wire, {
		name,
		residentNodes: derived.resident,
		ranges: derived.ranges,
		slotUpdates: true,
		structuralRuns: true,
	});
	// The create function takes its values, listeners and range sites
	// positionally, so the maps below are the only thing that says which plan
	// slot each position reads. A count that disagrees with them is a miscompile
	// that would surface as a first screen painted from shifted arguments, so it
	// fails the build here instead.
	if (
		emission.valueCount !== derived.values.length ||
		emission.eventCount !== derived.events.length ||
		emission.rangeCount !== derived.ranges.length ||
		emission.paintsText.length !== derived.ranges.length
	) {
		throw new Error(
			`Octane main-thread program ${name} takes ${emission.valueCount} value, ` +
				`${emission.eventCount} listener and ${emission.rangeCount} range parameters, ` +
				`but its derivation declares ${derived.values.length} values, ` +
				`${derived.events.length} events and ${derived.ranges.length} ranges.`,
		);
	}
	const rangeOrder = lynxProgramRangeOrder(derived.wire, derived.ranges);
	const elementTemplate = lynxElementTemplateObjectAst(state, derived, origin);
	return inheritGeneratedOrigin(
		b.object([
			b.prop('init', b.literal('kind', '"kind"'), b.literal('program', '"program"')),
			b.prop('init', b.literal('version', '"version"'), b.literal(LYNX_PROGRAM_IR_VERSION)),
			// The keyed slot map is the contract #163 keeps, so the compiled object
			// carries the same one the interpreted object does. It is per program and
			// fixed size — the update path's dispatch table, not a per-node
			// description anything walks to paint.
			b.prop('init', b.literal('slots', '"slots"'), lynxSlotKindsAst(plan.root)),
			// How many hosts the create function makes. A consumer that claims the
			// program's first-screen IDs needs the count, and the count alone: the
			// nodes come back from `bind` in this order, so nothing walks anything to
			// pair them up.
			b.prop('init', b.literal('nodes', '"nodes"'), b.literal(derived.wire.nodes.length)),
			...(derived.resident === undefined
				? []
				: [
						b.prop(
							'init',
							b.literal('resident', '"resident"'),
							jsonValueToAst(derived.resident, origin),
						),
					]),
			// Still reduced to plan-slot indices. A value site also carries the node
			// and prop name it was derived from, and neither has a reader until #163's
			// C4 applies updates through them — the chunk whose size is the point does
			// not carry data nothing reads.
			b.prop(
				'init',
				b.literal('values', '"values"'),
				jsonValueToAst(
					derived.values.map((value) => value.slot),
					origin,
				),
			),
			// An event site carries all four. `slot` says which plan slot holds the
			// handler and orders the positional `e0..eM`; `node`, `type` and
			// `priority` are what a first screen announces to the background so it can
			// route a tap — the driver's event type rather than the authored prop
			// name, at the priority the driver classified it.
			b.prop(
				'init',
				b.literal('events', '"events"'),
				jsonValueToAst(
					derived.events.map((event) => ({
						slot: event.slot,
						node: event.node,
						type: event.type,
						priority: event.priority,
					})),
					origin,
				),
			),
			// All four are load-bearing: `slot` is the plan slot the keyed range
			// occupies, `node` the emitted node its members are appended into, `id`
			// where the range sits in the program's own pre-order — the one thing the
			// node list cannot say, because the program dropped it — and `paintsText`
			// whether the create function above compiles this hole when its value
			// turns out to be a string. The last one is copied from the emission
			// rather than re-derived here: it is a fact about that source, and a
			// consumer reading it wrong would either lose the text or paint it twice.
			b.prop(
				'init',
				b.literal('ranges', '"ranges"'),
				jsonValueToAst(
					derived.ranges.map((range, index) => ({
						slot: range.slot,
						node: range.node,
						before: range.before,
						id: rangeOrder.get(range),
						paintsText: emission.paintsText[index] === true,
					})),
					origin,
				),
			),
			...(derived.refs === undefined
				? []
				: [
						b.prop(
							'init',
							b.literal('refs', '"refs"'),
							jsonValueToAst(
								derived.refs.map((ref) => ref.node),
								origin,
							),
						),
					]),
			...(compactFlatKeyed
				? [
						b.prop(
							'init',
							b.literal('wireValueKinds', '"wireValueKinds"'),
							b.literal(
								derived.values
									.map((value) => {
										if (value.name === 'class' || value.name === 'className') return 'c';
										if (value.name === 'id') return 'i';
										return derived.wire.nodes[value.node]?.type === 'text' && value.name === 'text'
											? 't'
											: 'v';
									})
									.join(''),
							),
						),
					]
				: []),
			...(elementTemplate === null
				? []
				: [b.prop('init', b.literal('elementTemplate', '"elementTemplate"'), elementTemplate)]),
			// The descriptor the background would otherwise have sent with every
			// mount, resident here instead (issue #246 E1).
			//
			// The compiled create above paints the first screen; a `mount-program-run`
			// arriving later over the command path re-enters the ordinary descriptor
			// applier, so that applier still needs a descriptor to walk. Carrying one
			// copy in this chunk is what lets the wire carry a name: the walk and the
			// protocol validation both memoize on program identity, so a resident
			// program is walked once for the chunk's life where a deserialized one
			// misses both memos on every mount.
			//
			// Emitted only for an addressing build. Without one no command can name
			// this program, so the field would be bytes in the main-thread chunk that
			// nothing ever reads.
			...(compactFlatKeyed ||
			state.programModuleId === undefined ||
			!addressableMainThreadProgram(derived)
				? []
				: [b.prop('init', b.literal('wire', '"wire"'), jsonValueToAst(derived.wire, origin))]),
			// `bind`, not `create`: the emission takes the host once per program and
			// returns the per-instance create. A distinct `kind` above means a consumer
			// that only knows the interpreted ABI fails loudly rather than calling this
			// one with `(env, values)`.
			b.prop(
				'init',
				b.literal('bind', '"bind"'),
				generatedExpressionFromSource(emission.source, state.filename, origin),
			),
		]),
		origin,
	);
}

function lynxBackgroundProgramObjectAst(state, plan, index, origin) {
	assertLynxBlockCompilerProgramState(state, origin);
	const derived = deriveLynxProgramIROnce(state, plan.root);
	if (!addressableMainThreadProgram(derived)) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			origin,
			'a Block background program requires addressable shared Lynx IR; this plan needs the Universal core.',
		);
	}
	const address = universalProgramAddressAst(state, plan, index, origin);
	if (address === null) {
		throw universalError(
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			state.filename,
			origin,
			'a Block background program could not allocate its paired program address.',
		);
	}
	return inheritGeneratedOrigin(
		b.object([
			b.prop('init', b.literal('version', '"version"'), b.literal(LYNX_PROGRAM_IR_VERSION)),
			b.prop('init', b.literal('address', '"address"'), address),
			b.prop('init', b.literal('wire', '"wire"'), jsonValueToAst(derived.wire, origin)),
			b.prop('init', b.literal('values', '"values"'), jsonValueToAst(derived.values, origin)),
			b.prop('init', b.literal('events', '"events"'), jsonValueToAst(derived.events, origin)),
			b.prop('init', b.literal('ranges', '"ranges"'), jsonValueToAst(derived.ranges, origin)),
			...(derived.refs === undefined
				? []
				: [b.prop('init', b.literal('refs', '"refs"'), jsonValueToAst(derived.refs, origin))]),
		]),
		origin,
	);
}

function universalPlanDeclarationsAst(state, origin = null) {
	const compilerPrograms = rendererHasCapability(state, 'compiler-program-ir');
	return state.plans.map((plan, index) => {
		const planOrigin = plan.origin ?? origin;
		if (compilerPrograms && lynxBlockCompilerProgramEligible(state, plan.root, planOrigin)) {
			return generatedConst(
				plan.name,
				generatedCall(
					referenceHelper(state, 'plan'),
					[
						b.literal(state.renderer.id),
						lynxBackgroundProgramObjectAst(state, plan, index, planOrigin),
					],
					planOrigin,
				),
				planOrigin,
			);
		}
		const rootAst =
			state.lynxTemplates && lynxTemplateEligible(plan.root) && plan.root.kind === 'host'
				? (lynxMainThreadProgramObjectAst(state, plan, planOrigin) ??
					lynxTemplateObjectAst(plan.root, planOrigin))
				: jsonValueToAst(plan.root, planOrigin);
		// The third argument, and nothing else, is what an addressing build adds to
		// the background chunk. #163's byte-identity gate for that chunk is
		// retired by exactly this and replaced by the narrower one #246 §5 named:
		// the background compile changes by the addressing and by nothing else.
		const addressAst = universalProgramAddressAst(state, plan, index, planOrigin);
		return generatedConst(
			plan.name,
			generatedCall(
				compilerPrograms ? referenceHelper(state, 'fallbackPlan') : referenceHelper(state, 'plan'),
				addressAst === null
					? [b.literal(state.renderer.id), rootAst]
					: [b.literal(state.renderer.id), rootAst, addressAst],
				planOrigin,
			),
			planOrigin,
		);
	});
}

function importMetaExpression(origin) {
	return inheritGeneratedOrigin(
		{
			type: 'MetaProperty',
			meta: b.id('import'),
			property: b.id('meta'),
			metadata: { path: [] },
		},
		origin,
	);
}

function importMetaMember(name, origin) {
	return inheritGeneratedOrigin(b.member(importMetaExpression(origin), name), origin);
}

function memberPath(root, names, origin) {
	let expression = root;
	for (const name of names) expression = b.member(expression, name);
	return inheritGeneratedOrigin(expression, origin);
}

function hmrComponentStore(root, origin) {
	return memberPath(root, ['data', '__octaneUniversalComponents'], origin);
}

function hmrDisposalStatements(state, origin) {
	const statements = (state.threadFunctionDisposals ?? []).map((site) =>
		inheritGeneratedOrigin(
			b.stmt(
				generatedCall(
					state.helpers.unregisterThreadFunction,
					[b.literal(site.kind), b.literal(site.id)],
					origin,
				),
			),
			origin,
		),
	);
	if (state.styleDisposal) {
		statements.unshift(inheritGeneratedOrigin(b.stmt(b.call(state.styleDisposal)), origin));
	}
	return statements;
}

function hmrHandoffStatements(state, hot, origin) {
	const output = [];
	for (const component of state.hmrComponents) {
		const componentOrigin = component.origin ?? origin;
		const exportName = component.exportKind === 'default' ? 'default' : component.name;
		const existing = b.member(hmrComponentStore(hot, componentOrigin), exportName);
		// Webpack/rspack leave `hot.data` undefined until a previous instance of
		// the module has disposed, so first evaluation must guard the bag itself.
		const test = b.logical(
			'&&',
			b.logical(
				'&&',
				memberPath(hot, ['data'], componentOrigin),
				hmrComponentStore(hot, componentOrigin),
			),
			// Newly added exports can share names with Object.prototype properties.
			b.logical(
				'&&',
				b.call(
					b.member(b.member(b.object([]), 'hasOwnProperty'), 'call'),
					hmrComponentStore(hot, componentOrigin),
					b.literal(exportName),
				),
				existing,
			),
		);
		const update = b.stmt(
			b.call(
				b.member(b.member(existing, b.id(referenceHelper(state, 'hmrSymbol')), true), 'update'),
				b.id(component.name),
			),
		);
		const assign = b.stmt(b.assignment('=', b.id(component.name), existing));
		output.push(inheritGeneratedOrigin(b.if(test, b.block([update, assign])), componentOrigin));
	}
	return output;
}

function hmrComponentObject(state, existing, origin) {
	return inheritGeneratedOrigin(
		b.object([
			b.spread(existing),
			...state.hmrComponents.map((component) => {
				const exportName = component.exportKind === 'default' ? 'default' : component.name;
				// Export lowering can expand __proto__ shorthand into a prototype setter.
				// A computed key keeps the retained wrapper an own data property.
				const computed = exportName === '__proto__';
				return b.prop(
					'init',
					computed ? b.literal(exportName) : b.id(exportName),
					b.id(component.name),
					computed,
					!computed && component.exportKind !== 'default',
				);
			}),
		]),
		origin,
	);
}

function buildUniversalHmrBlocksAst(state, origin) {
	const disposals = hmrDisposalStatements(state, origin);
	if (state.hmrComponents.length === 0 && disposals.length === 0) {
		return { prelude: [], tail: [] };
	}
	// Rspack only lowers the webpackHot root reliably. Vite's self-accept call
	// must stay a direct import.meta.hot.accept(...) for its static analysis.
	// The module owner and each renderer region allocate from separate name sets,
	// so the names a region declares here carry its reserved prefix.
	const webpack = state.hmrDialect === 'webpack';
	const hotName = webpack ? allocName(state, `${state.planPrefix ?? '__octane'}WebpackHot`) : null;
	const hot =
		hotName === null ? importMetaMember('hot', origin) : generatedIdentifier(hotName, origin);
	const prelude =
		hotName === null
			? []
			: [generatedConst(hotName, importMetaMember('webpackHot', origin), origin)];
	const tail = [];
	const data = generatedIdentifier('data', origin);
	const store = inheritGeneratedOrigin(b.member(data, '__octaneUniversalComponents'), origin);
	const save = b.stmt(b.assignment('=', store, hmrComponentObject(state, store, origin)));
	const ready =
		webpack && state.hmrComponents.length > 0 && disposals.length > 0
			? allocName(state, `${state.planPrefix ?? '__octaneUniversal'}HmrComponentsReady`)
			: null;
	if (ready !== null) prelude.push(generatedConst(ready, b.literal(false), origin, 'let'));
	if (disposals.length > 0) {
		// Register thread cleanup before any registration can throw. A failed
		// webpack evaluation must not read component bindings still in their TDZ.
		const disposalBody = [
			...(ready === null ? [] : [b.if(b.id(ready), b.block([save]))]),
			...disposals,
		];
		const disposeWith = (body, method = 'dispose') =>
			b.stmt(b.call(b.member(hot, method), b.arrow([data], body)));
		// Vite runs only the last dispose handler a module registers, but the owner
		// and each renderer region own thread functions or styles. Each unit queues its
		// cleanup on the persistent data and registers the same draining handler,
		// so whichever registers last cleans up every unit.
		const queue = (root) => b.member(root, '__octaneThreadDisposals');
		const dispose = generatedIdentifier('dispose', origin);
		const drain = () =>
			b.block([
				b.for_of(
					b.const(dispose, null),
					b.call(b.member(queue(data), 'splice'), b.literal(0)),
					b.stmt(b.call(dispose)),
				),
			]);
		prelude.push(
			inheritGeneratedOrigin(
				webpack
					? b.if(hot, b.block([disposeWith(b.block(disposalBody))]))
					: b.if(
							b.logical('&&', hot, b.member(hot, 'data')),
							b.block([
								b.stmt(
									b.call(
										b.member(
											b.assignment('??=', queue(b.member(hot, 'data')), b.array([])),
											'push',
										),
										b.arrow([], b.block(disposals)),
									),
								),
								disposeWith(drain()),
								...(state.styleDisposal
									? [b.if(b.member(hot, 'prune'), disposeWith(drain(), 'prune'))]
									: []),
							]),
						),
				origin,
			),
		);
	}
	if (state.hmrComponents.length > 0) {
		// Each evaluation must keep exporting the wrapper that owns mounted roots.
		// Updating a fresh wrapper from its own accept callback loses those owners
		// on the second edit. Hand off once while evaluating the replacement.
		const handoff = hmrHandoffStatements(state, hot, origin);
		if (webpack) {
			handoff.push(
				ready === null
					? b.stmt(b.call(b.member(hot, 'dispose'), b.arrow([data], b.block([save]))))
					: b.stmt(b.assignment('=', b.id(ready), b.literal(true))),
			);
		} else {
			// Vite keeps hot.data across evaluations but has only one dispose handler
			// per module. Persist now so DOM and sibling regions cannot replace thread
			// cleanup or each other's retained component tables.
			const currentStore = hmrComponentStore(hot, origin);
			// Without persistent data, the accept callback falls back to invalidation.
			handoff.push(
				b.if(
					b.member(hot, 'data'),
					b.stmt(b.assignment('=', currentStore, hmrComponentObject(state, currentStore, origin))),
				),
			);
		}
		// The DOM compile that prints every module accepts once for all of its
		// renderers, comparing these components beside the module's other exports.
		tail.push(inheritGeneratedOrigin(b.if(hot, b.block(handoff)), origin));
	}
	return { prelude, tail };
}

/**
 * Lower an already parsed renderer-owned region without printing or reparsing
 * generated source. Authored region/component nodes retain their locations;
 * generated scaffolding inherits the nearest authored origin.
 */
export function lowerUniversalRendererRegionAst(
	regionExpression,
	filename,
	ownerRenderer,
	renderer,
	index,
	options = {},
) {
	if (
		!renderer ||
		typeof renderer.id !== 'string' ||
		typeof renderer.module !== 'string' ||
		renderer.target !== 'universal'
	) {
		throw new TypeError('A renderer-owned universal region requires a universal renderer.');
	}
	const universalRuntime = normalizeUniversalRuntime(options.universalRuntime);
	const prefix = `__octaneRendererRegion${index}`;
	const origin = regionExpression;
	const runtimeImports = options.runtimeImports ?? [];
	const runtimeImportAst =
		runtimeImports.length === 0
			? null
			: inheritGeneratedOrigin(
					b.imports(
						runtimeImports.map(({ imported, local }) => [imported, local]),
						'octane',
					),
					origin,
				);
	const analysisEntryName = `${prefix}Source`;
	const analysisEntry = generatedConst(analysisEntryName, regionExpression, origin);
	let componentStatements = options.components ?? [];
	let analysisAst = {
		type: 'Program',
		sourceType: 'module',
		body: [
			...(runtimeImportAst === null ? [] : [runtimeImportAst]),
			...componentStatements,
			analysisEntry,
		],
		start: origin?.start,
		end: origin?.end,
		loc: origin?.loc,
		metadata: { path: [] },
	};
	const hmrDialect = options.hmr === true ? 'vite' : options.hmr || false;
	const state = {
		source: options.authoredSource ?? '',
		filename,
		renderer,
		universalRuntime,
		names: new Set(),
		plans: [],
		components: [],
		hmr: hmrDialect !== false,
		hmrDialect,
		hmrComponents: [],
		profile: options.profile === true,
		sparseKeyedSelection:
			options.autoMemo !== false &&
			options.dev !== true &&
			hmrDialect === false &&
			options.profile !== true,
		profileFilename: options.profileFilename,
		helpers: {},
		dirtyStructuralReplayExpressions: new WeakSet(),
		usedHelpers: new Set(),
		componentNames: null,
		contextSourceFacts: null,
		runtimeImports: new Map(),
		planPrefix: prefix,
		validationImportReferences: [],
		mainThreadProgramBackend: options.mainThreadProgramBackend,
		programModuleId: options.programModuleId,
	};
	validateRegionStyleCaptures(analysisAst, options.authoredAst, state);
	analysisAst = scopeUniversalStyles(analysisAst, state);
	state.componentNames = collectComponentNames(analysisAst);
	state.contextSourceFacts = createContextSourceFacts(analysisAst);
	componentStatements = analysisAst.body.slice(runtimeImportAst === null ? 0 : 1, -1);
	regionExpression = analysisAst.body.at(-1).declarations[0].init;
	state.explicitThreeHostIntrinsics = collectExplicitThreeHostIntrinsics(
		options.authoredAst ?? analysisAst,
		renderer,
	);
	state.immutableLocalComponents = collectImmutableLocalComponents(analysisAst);
	state.helpers.component = allocName(state, `${prefix}Define`);
	state.helpers.plan = allocName(state, `${prefix}Plan`);
	state.helpers.value = allocName(state, `${prefix}Value`);
	if (rendererHasCapability(state, 'compiler-program-ir')) {
		state.helpers.fallbackPlan = allocName(state, `${prefix}FallbackPlan`);
		state.helpers.fallbackValue = allocName(state, `${prefix}FallbackValue`);
		state.helpers.compilerProgramRefs = allocName(state, `${prefix}CompilerProgramRefs`);
	}
	state.helpers.nestedComponent = allocName(state, `${prefix}Component`);
	state.helpers.props = allocName(state, `${prefix}Props`);
	state.helpers.if = allocName(state, `${prefix}If`);
	state.helpers.switch = allocName(state, `${prefix}Switch`);
	state.helpers.for = allocName(state, `${prefix}For`);
	state.helpers.try = allocName(state, `${prefix}Try`);
	state.helpers.children = allocName(state, `${prefix}Children`);
	state.helpers.context = allocName(state, `${prefix}Context`);
	state.helpers.activity = allocName(state, `${prefix}Activity`);
	state.helpers.block = allocName(state, `${prefix}Block`);
	const generatedRuntimeAliases = Object.freeze(
		Object.fromEntries(
			[
				'__useStateWithGetter',
				'__useLinkedStateWithGetter',
				'__useReducerWithGetter',
				'useMemo',
				'useBatch',
				'warmMemo',
				'warmChild',
				'markWarm',
				'withSlot',
				'hookSlots',
			].map((imported) => [
				imported,
				allocName(
					state,
					`${prefix}${imported
						.replace(/^__/, '')
						.replace(/(^|_)([a-z])/g, (_match, _separator, letter) => letter.toUpperCase())}`,
				),
			]),
		),
	);
	if (state.hmr) {
		state.helpers.hmr = allocName(state, `${prefix}Hmr`);
		state.helpers.hmrSymbol = allocName(state, `${prefix}HmrSymbol`);
	}
	if (state.profile) state.helpers.profile = allocName(state, `${prefix}Profile`);

	const specializationBindings = new Set();
	const entryExcluded = new Set(runtimeImports.map(({ local }) => local));
	for (const region of options.deferredRendererRegions ?? []) entryExcluded.add(region.token);
	for (const statement of componentStatements) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
				? statement.declaration
				: statement;
		if (declaration?.id?.name) {
			entryExcluded.add(declaration.id.name);
			specializationBindings.add(declaration.id.name);
		}
		if (declaration?.type === 'VariableDeclaration') {
			for (const item of declaration.declarations ?? []) {
				addPatternNames(item.id, entryExcluded);
				addPatternNames(item.id, specializationBindings);
			}
		}
	}
	const entryCaptureCandidates = collectEntryCaptures(regionExpression, entryExcluded)
		.filter((capture) => !UNIVERSAL_REALM_GLOBALS.has(capture.source))
		.map((capture) => ({ ...capture, local: capture.source }));
	state.threadExternalCaptures = new Set(entryCaptureCandidates.map((capture) => capture.source));
	validateRuntimeImports(analysisAst, state);
	prepareThreadFunctionAstReplacements(analysisAst, state);
	const entryCaptures = entryCaptureCandidates.filter((capture) =>
		capture.nodes.some((node) => isThreadNodeActive(state, node)),
	);
	if (renderer.validation !== undefined && options.authoredAst && options.validationRanges) {
		validateRendererSourceRanges(
			options.authoredAst,
			state,
			options.validationRanges,
			options.validationExclusions,
		);
	} else if (renderer.validation !== undefined) {
		validateRendererSource(analysisAst, state);
	}
	prepareMainThreadRenderOnlyAstReplacements(analysisAst, state);

	const emittedComponents = [];
	for (const statement of componentStatements) {
		emittedComponents.push(...(state.astNodePrefixes?.get(statement) ?? []));
		const shape = componentShape(statement, state);
		const component = shape === null ? null : emitComponentAst(shape, state);
		if (component === null) {
			assertNoResidualTemplate(statement, state, 'a renderer specialization helper');
			const rewritten = rewriteSourceAst(statement, state);
			if (rewritten !== null) emittedComponents.push(rewritten);
		} else {
			emittedComponents.push(...component);
		}
	}
	state.astNodeReplacements ??= new WeakMap();
	for (const capture of entryCaptures) {
		for (const node of capture.nodes) {
			state.astNodeReplacements.set(node, generatedIdentifier(capture.local, node));
		}
	}
	const deferredRendererNodes = collectIdentifierNodes(
		regionExpression,
		new Set((options.deferredRendererRegions ?? []).map((region) => region.token)),
	);
	for (const [regionIndex, region] of (options.deferredRendererRegions ?? []).entries()) {
		const local = allocName(state, `${prefix}RendererRegionRender${regionIndex}`);
		const descriptor = generatedCall(
			region.helper,
			[
				b.literal(region.ownerRenderer.id),
				b.literal(region.childRenderer.id),
				b.id(region.body),
				b.object([b.prop('init', b.id('render'), b.id(local))]),
			],
			origin,
		);
		for (const node of deferredRendererNodes.get(region.token) ?? []) {
			state.astNodeReplacements.set(node, descriptor);
		}
		entryCaptures.push({ local, nodes: [], source: region.renderToken });
	}
	const entryUseSetup = extractEntryParallelUsesAst(regionExpression, state);
	const loweredExpression = isTemplateNode(regionExpression)
		? compileRenderableExpressionAst(regionExpression, state)
		: rewriteSourceAst(regionExpression, state);
	const regionHelper = allocName(state, `${prefix}Descriptor`);
	const componentName = allocName(state, `${prefix}Body`);
	const entryProps = generatedIdentifier(allocName(state, `${prefix}EntryProps`), origin);
	const componentBody = [];
	if (entryCaptures.length > 0) {
		componentBody.push(
			inheritGeneratedOrigin(
				b.const(
					b.array_pattern(
						entryCaptures.map((capture) => generatedIdentifier(capture.local, origin)),
					),
					b.member(entryProps, 'captures'),
				),
				origin,
			),
		);
	}
	componentBody.push(...entryUseSetup, inheritGeneratedOrigin(b.return(loweredExpression), origin));
	const componentFunction = inheritGeneratedOrigin(
		b.function(generatedIdentifier(componentName, origin), [entryProps], b.block(componentBody)),
		origin,
	);
	const hooks = collectAuthoredHookSites({ body: regionExpression }, state);
	let componentValue = generatedCall(
		referenceHelper(state, 'component'),
		[
			b.literal(renderer.id),
			componentFunction,
			jsonValueToAst({ module: renderer.module, hookScope: hooks.length !== 0 }, origin),
		],
		origin,
	);
	state.components.push({
		name: componentName,
		exportKind: 'named',
		line: origin?.loc?.start?.line ?? 0,
		column: origin?.loc?.start?.column ?? 0,
		hooks,
	});
	if (state.hmr) {
		componentValue = generatedCall(
			referenceHelper(state, 'hmr'),
			[b.literal(renderer.id), componentValue],
			origin,
		);
		state.hmrComponents.push({ name: componentName, exportKind: 'named', origin });
	}
	if (state.profile) {
		const loc = origin?.loc?.start;
		componentValue = generatedCall(
			state.helpers.profile,
			[
				componentValue,
				jsonValueToAst(
					{
						id: `${state.profileFilename || filename || '<anon>'}#${componentName}@${
							loc?.line ?? 0
						}:${loc?.column ?? 0}`,
						name: componentName,
						file: state.profileFilename || filename || '<anon>',
						line: loc?.line ?? 0,
						column: loc?.column ?? 0,
						kind: 'component',
					},
					origin,
				),
			],
			origin,
		);
	}
	const componentDeclaration = inheritGeneratedOrigin(
		b.export(generatedConst(componentName, componentValue, origin, state.hmr ? 'let' : 'const')),
		origin,
	);
	specializationBindings.add(componentName);
	const styleStatements = universalStyleStatementsAst(state, origin);
	const hmrBlocks = buildUniversalHmrBlocksAst(state, origin);
	const profileImport = universalProfileImportAst(state, origin);
	const threeHostIntrinsics = threeHostIntrinsicStatementsAst(state, origin);
	const planDeclarations = universalPlanDeclarationsAst(state, origin);
	const helperImportPairs = [
		['rendererRegion', regionHelper],
		...runtimeImports.map(({ imported, local }) => [imported, local]),
		...Object.entries(generatedRuntimeAliases),
	];
	const descriptor = generatedCall(
		regionHelper,
		[
			b.literal(ownerRenderer.id ?? ownerRenderer),
			b.literal(renderer.id),
			b.id(componentName),
			b.object([
				b.prop(
					'init',
					b.id('captures'),
					b.array(entryCaptures.map((capture) => generatedIdentifier(capture.source, origin))),
				),
			]),
		],
		origin,
	);
	return Object.freeze({
		metadata: Object.freeze({
			componentHelper: state.helpers.component,
			componentValueHelper: state.helpers.nestedComponent,
			propsHelper: state.helpers.props,
			regionHelpers: Object.freeze({
				children: state.helpers.children,
				if: state.helpers.if,
				switch: state.helpers.switch,
				for: state.helpers.for,
				try: state.helpers.try,
				context: state.helpers.context,
				activity: state.helpers.activity,
				block: state.helpers.block,
			}),
			components: Object.freeze(state.components),
			hmrComponents: Object.freeze(state.hmrComponents),
			styles: state.styles ?? [],
			bindings: Object.freeze([...specializationBindings]),
			generatedRuntimeAliases,
			renderer,
			runtimeAliases: Object.freeze(runtimeImports.map(({ local }) => local)),
			runtimeImports: Object.freeze(runtimeImports),
			...(universalRuntime === undefined ? null : { universalRuntime }),
		}),
		statements: Object.freeze([
			...universalHelperImportAsts(state, helperImportPairs, origin),
			...lynxCompilerProgramRefFeatureAsts(state, origin),
			...threeHostIntrinsics.imports,
			...(profileImport === null ? [] : [profileImport]),
			...styleStatements,
			...hmrBlocks.prelude,
			...threeHostIntrinsics.registrations,
			...planDeclarations,
			...(state.threadFunctionRegistrationsAst ?? []),
			...emittedComponents,
			componentDeclaration,
			...hmrBlocks.tail,
		]),
		expression: descriptor,
		validationImportReferences: Object.freeze(state.validationImportReferences),
	});
}

/**
 * @param {string} source
 * @param {string} filename
 * @param {{ id: string, module: string, target: 'universal'|'lynx', text?: 'host'|'ignore'|'reject', capabilities?: readonly string[], firstScreenEvents?: readonly string[] }} renderer
 * @param {(ast: import('@tsrx/core/types').AST.Program, metadata: any) => { code: string, map: any }} compileClient
 * @param {Record<string, any>} [options]
 * @param {import('@tsrx/core/types').AST.Program | null} [parsedAst]
 */
export function compileUniversal(
	source,
	filename,
	renderer,
	compileClient,
	options = {},
	parsedAst = null,
) {
	if (
		!renderer ||
		typeof renderer.id !== 'string' ||
		typeof renderer.module !== 'string' ||
		(renderer.target !== 'universal' && renderer.target !== 'lynx')
	) {
		throw new TypeError('Octane universal compiler requires a resolved universal renderer.');
	}
	const universalRuntime = normalizeUniversalRuntime(options.universalRuntime);
	let ast = parsedAst ?? adoptTemplateShape(parseModule(source, filename));
	const hmrDialect = options.hmr === true ? 'vite' : options.hmr || false;
	const state = {
		source,
		filename,
		renderer,
		universalRuntime,
		names: new Set(),
		plans: [],
		components: [],
		hmr: hmrDialect !== false,
		hmrDialect,
		hmrComponents: [],
		profile: options.profile === true,
		sparseKeyedSelection:
			options.autoMemo !== false &&
			options.dev !== true &&
			hmrDialect === false &&
			options.profile !== true,
		dev: options.dev === true,
		profileFilename: options.profileFilename,
		helpers: {},
		dirtyStructuralReplayExpressions: new WeakSet(),
		usedHelpers: new Set(),
		componentNames: null,
		contextSourceFacts: null,
		runtimeImports: new Map(),
		ast,
		signalModule: importsSignalModule(ast),
		// The `lynx` target keeps the universal front-end and descriptor ABI but
		// lowers eligible host-only plans into straight-line create functions
		// (docs/lynx-specialized-target-l0.md §3.2); ineligible plans fall back
		// to the interpreted plan encoding unchanged.
		lynxTemplates: renderer.target === 'lynx',
		// The renderer's own main-thread backend, supplied by whoever configured
		// the build rather than imported here — see lynxMainThreadProgramObjectAst.
		// Absent, every plan lowers exactly as it did before it existed, which is
		// what makes #163's byte-identity claim checkable rather than asserted.
		mainThreadProgramBackend: options.mainThreadProgramBackend,
		// The module's cross-realm name, supplied by whoever configured the build.
		// Absent, no plan gets an address and every mount keeps its descriptor —
		// which is what an isolated single-layer graph gets, because a
		// configuration that cannot cross-check its two compiles at build time
		// does not get a fast path whose safety is the cross-check (#246 §6.3).
		programModuleId: options.programModuleId,
	};
	ast = scopeUniversalStyles(ast, state);
	state.ast = ast;
	state.componentNames = collectComponentNames(ast);
	state.contextSourceFacts = createContextSourceFacts(ast);
	state.explicitThreeHostIntrinsics = collectExplicitThreeHostIntrinsics(ast, renderer);
	state.immutableLocalComponents = collectImmutableLocalComponents(ast);
	state.ownerFreeThreeHostComponents = collectOwnerFreeThreeHostComponents(
		ast,
		state,
		options.dev === true,
	);
	state.helpers.component = allocName(state, '__octaneDefineUniversalComponent');
	state.helpers.plan = allocName(state, '__octaneUniversalPlan');
	state.helpers.value = allocName(state, '__octaneUniversalValue');
	if (rendererHasCapability(state, 'compiler-program-ir')) {
		state.helpers.fallbackPlan = allocName(state, '__octaneUniversalFallbackPlan');
		state.helpers.fallbackValue = allocName(state, '__octaneUniversalFallbackValue');
		state.helpers.compilerProgramRefs = allocName(state, '__octaneCompilerProgramRefs');
	}
	state.helpers.nestedComponent = allocName(state, '__octaneUniversalComponent');
	state.helpers.props = allocName(state, '__octaneUniversalProps');
	state.helpers.if = allocName(state, '__octaneUniversalIf');
	state.helpers.switch = allocName(state, '__octaneUniversalSwitch');
	state.helpers.for = allocName(state, '__octaneUniversalFor');
	state.helpers.try = allocName(state, '__octaneUniversalTry');
	state.helpers.children = allocName(state, '__octaneUniversalChildren');
	state.helpers.context = allocName(state, '__octaneUniversalContext');
	state.helpers.activity = allocName(state, '__octaneUniversalActivity');
	state.helpers.block = allocName(state, '__octaneUniversalBlock');
	if (state.hmr) {
		state.helpers.hmr = allocName(state, '__octaneUniversalHmr');
		state.helpers.hmrSymbol = allocName(state, '__octaneUniversalHmrSymbol');
	}
	if (state.profile) state.helpers.profile = allocName(state, '__octaneProfileComponent');
	validateRuntimeImports(ast, state);
	// Native reads follow the authored imports, before signal hooks are routed.
	const authoredNativeReads = nativeReadOptions(ast, {}).nativeReads;
	ast = routeUniversalSignalImports(ast, renderer);
	state.ast = ast;
	prepareThreadFunctionAstReplacements(ast, state);
	if (renderer.validation !== undefined) {
		if (options.__universalValidationAst && options.__universalValidationRanges) {
			validateRendererSourceRanges(
				options.__universalValidationAst,
				state,
				options.__universalValidationRanges,
				options.__universalValidationExclusions,
			);
		} else if (options.__universalValidationAst) {
			validateRendererSource(options.__universalValidationAst, state);
		} else {
			validateRendererSource(ast, state);
		}
	}
	prepareMainThreadRenderOnlyAstReplacements(ast, state);

	const emitted = [];
	for (const node of ast.body ?? []) {
		emitted.push(...(state.astNodePrefixes?.get(node) ?? []));
		for (const statement of splitDeclarators(node, state)) {
			const shape = componentShape(statement, state);
			const component = shape === null ? null : emitComponentAst(shape, state);
			if (component !== null) {
				emitted.push(...component);
				continue;
			}
			// Module values and callbacks lower their JSX as renderable values;
			// nothing may reach DOM codegen.
			const rewritten = rewriteSourceAst(statement, state);
			assertNoResidualTemplate(rewritten, state, 'a module declaration');
			if (rewritten !== null) emitted.push(rewritten);
		}
	}

	const moduleOrigin = ast.body?.[0] ?? ast;
	const styleStatements = universalStyleStatementsAst(state, moduleOrigin);
	const hmrBlocks = buildUniversalHmrBlocksAst(state, moduleOrigin);
	const metadata = {
		componentHelper: state.helpers.component,
		componentValueHelper: state.helpers.nestedComponent,
		propsHelper: state.helpers.props,
		regionHelpers: {
			children: state.helpers.children,
			if: state.helpers.if,
			switch: state.helpers.switch,
			for: state.helpers.for,
			try: state.helpers.try,
			context: state.helpers.context,
			activity: state.helpers.activity,
			block: state.helpers.block,
		},
		components: state.components,
		hmrComponents: state.hmrComponents,
		styles: state.styles ?? [],
	};
	const profileImport = universalProfileImportAst(state, moduleOrigin);
	const threeHostIntrinsics = threeHostIntrinsicStatementsAst(state, moduleOrigin);
	const planDeclarations = universalPlanDeclarationsAst(state, moduleOrigin);
	// A runtime signals import opts the module into native reads, as on the DOM
	// target: the root then collects the signals each component render reads.
	const nativeReads = authoredNativeReads
		? [
				inheritGeneratedOrigin(
					b.stmt(
						generatedCall(
							((state.helpers.nativeReads = allocName(state, '__octaneEnableNativeReads')),
							referenceHelper(state, 'nativeReads')),
							[b.literal(1)],
							moduleOrigin,
						),
					),
					moduleOrigin,
				),
			]
		: [];
	const program = {
		...ast,
		body: [
			...universalHelperImportAsts(state, [], moduleOrigin),
			...lynxCompilerProgramRefFeatureAsts(state, moduleOrigin),
			...nativeReads,
			...threeHostIntrinsics.imports,
			...(profileImport === null ? [] : [profileImport]),
			...styleStatements,
			...hmrBlocks.prelude,
			...threeHostIntrinsics.registrations,
			...planDeclarations,
			...(state.threadFunctionRegistrationsAst ?? []),
			...emitted,
			...hmrBlocks.tail,
		],
	};
	const result = compileClient(program, metadata);
	const blockRequirements = lynxBlockSemanticRequirements(ast, state);
	const blockFeatureRequirements = lynxBlockFeatureRequirements(ast, state);
	return {
		...result,
		...(universalRuntime === undefined ? null : { universalRuntime }),
		...(blockRequirements === undefined
			? null
			: { lynxBlockSemanticRequirements: blockRequirements }),
		...(blockFeatureRequirements === undefined
			? null
			: { lynxBlockFeatureRequirements: blockFeatureRequirements }),
		...(state.programAddresses === undefined ? null : { programAddresses: state.programAddresses }),
		...(state.mainThreadProgramBackend?.elementTemplate !== true ||
		state.universalRuntime?.thread !== 'main-thread'
			? null
			: {
					lynxElementTemplates: Object.freeze([...(state.lynxElementTemplates?.values() ?? [])]),
					lynxElementTemplateCoverage: Object.freeze({
						total: state.plans.length,
						lowered: state.lynxElementTemplateLowered ?? 0,
						visibilitySlots: state.lynxElementTemplateVisibilitySlots ?? 0,
					}),
				}),
		// A graph-level selector cannot infer complete resident-program coverage
		// from the addresses alone: an empty list means either "no plans" or "every
		// plan declined". Preserve both sides of that proof whenever addressing was
		// actually requested, so a bundler can fail closed without reparsing source.
		...(state.programModuleId === undefined || state.mainThreadProgramBackend === undefined
			? null
			: {
					mainThreadProgramCoverage: Object.freeze({
						total: state.plans.length,
						addressed: state.programAddresses?.length ?? 0,
					}),
				}),
	};
}
