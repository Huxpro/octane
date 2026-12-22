/**
 * Human-readable build warning for an automatic Lynx path fallback.
 *
 * Selection itself lives in `program-coverage.js` and records machine reasons
 * in main-thread asset info. This module only renders those already-computed
 * reasons; it never participates in the decision.
 */

import { existsSync } from 'node:fs';

const PREFIX = '@octanejs/rspeedy-plugin:';

/**
 * Print a module relative to the project when it is inside it.
 *
 * A compiler module id is root-relative with a leading slash for a file inside
 * the project and absolute for one outside it; graph-level reasons carry an
 * absolute resource. The two spellings overlap, so prefer the root-relative
 * reading when it names an existing file, and otherwise keep an id that names
 * an existing absolute file. This runs only while rendering a warning.
 */
function modulePath(module, root) {
	const normalizedRoot =
		typeof root === 'string' ? root.replaceAll('\\', '/').replace(/\/$/, '') : '';
	if (normalizedRoot !== '' && module.startsWith(`${normalizedRoot}/`)) {
		return module.slice(normalizedRoot.length + 1);
	}
	const relative = module.replace(/^\//, '');
	if (normalizedRoot !== '' && existsSync(`${normalizedRoot}/${relative}`)) return relative;
	return existsSync(module) ? module : relative;
}

function location(cause, root) {
	if (typeof cause.module !== 'string') return null;
	const path = modulePath(cause.module, root);
	if (!Number.isSafeInteger(cause.line)) return path;
	// Compiler source sites carry a 1-based line and a 0-based column.
	return Number.isSafeInteger(cause.column)
		? `${path}:${cause.line}:${cause.column + 1}`
		: `${path}:${cause.line}`;
}

function named(name, fallback) {
	return typeof name === 'string' && name.length !== 0 ? name : fallback;
}

const TEMPLATE_FEATURES = {
	component: (cause) =>
		`<${named(cause.name, 'Component')} /> renders a component imported from another module, or a dynamic component`,
	fragment: () => 'a fragment <>…</> in a template',
	'renderable-hole': () =>
		'a non-text {expr} hole (elements, arrays, or conditional JSX); cast plain text as {expr as string}',
	'program-root-event': (cause) =>
		`an event handler${typeof cause.name === 'string' ? ` (${cause.name})` : ''} on a component's root element`,
};

const KEYED_ROWS = {
	'external-component': (cause) =>
		`@for row component <${named(cause.row, 'Row')} /> is imported from another module`,
	'dynamic-component': () => '@for row renders a dynamic component',
	unknown: () =>
		'@for row body is not a single host element or component (for example it starts with @if or holds several nodes)',
};

const DESCRIPTIONS = {
	'unsupported-template-feature': (cause) =>
		(TEMPLATE_FEATURES[cause.kind] ?? (() => `template feature "${cause.kind}"`))(cause),
	'unsupported-keyed-range-row': (cause) =>
		(KEYED_ROWS[cause.kind] ?? (() => `@for row of kind "${cause.kind}"`))(cause),
	'keyed-range-empty-branch': () => '@for with an @empty branch',
	'keyed-range-nested': () => 'a nested @for',
	'keyed-range-not-last-child': () => '@for that is not the last child of its parent',
	'unsupported-runtime-use': (cause) => `\`${cause.name}\` from octane`,
	'unsupported-runtime-export': (cause) => `re-export of \`${cause.name}\` from octane`,
	'opaque-runtime-access': (cause) =>
		`opaque access to the octane runtime (${named(cause.name, 'namespace or dynamic import')})`,
	'partial-program-coverage': (cause) =>
		`${cause.total - cause.addressed} of ${cause.total} templates could not be compiled to resident programs (on \`view\`/\`text\`, any host prop besides \`class\`, \`id\`, events, and \`main-thread:ref\`, such as \`style\`, \`data-*\`, or \`lynx-test-tag\`; or a host \`key\`, \`children\` prop, string event handler, or static string ref)`,
	'compiled-program-unsupported-main-thread-prop': (cause) =>
		`main-thread attribute \`${named(cause.name, 'main-thread:*')}\``,
	'compiled-program-unsupported-template-feature': (cause) =>
		cause.kind === 'portal' ? 'createPortal(...)' : `template feature "${cause.kind}"`,
	'explicit-root-requires-general-application': () => 'explicit root `createLynxRoot`',
	'opaque-root-import-requires-general-application': () =>
		'an import of the Lynx root that cannot be proven free of `createLynxRoot`',
	'program-addressing-disabled': () => 'the `programAddressing: false` plugin option',
	'background-root-unavailable': () => 'the @octanejs/lynx background root is not in the graph',
	'no-paired-programs': () => 'no compiled .tsrx template reached both threads',
};

function detail(value) {
	return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function fallbackDescription({ code, module, line, column, thread, ...rest }) {
	const entries = Object.entries(rest);
	return entries.length === 0
		? code
		: `${code} (${entries.map(([key, value]) => `${key}: ${detail(value)}`).join(', ')})`;
}

/** One `- where  what [code]` line per cause. */
export function formatLynxFallbackCause(cause, root) {
	const describe = DESCRIPTIONS[cause.code];
	const what = describe === undefined ? fallbackDescription(cause) : describe(cause);
	const where = location(cause, root);
	const code = describe === undefined ? '' : ` [${cause.code}]`;
	return where === null ? `${what}${code}` : `${where}  ${what}${code}`;
}

/**
 * Render the fallback, or return null when nothing fell back.
 *
 * `core` is `'fallback'` when automatic core selection chose Universal, and
 * `application` is `'fallback'` when a Block-core build kept the general
 * application instead of the compiled-program one. Each entry lists the
 * leaf causes that made it ineligible; `causes` lists graph-wide ones.
 *
 * @param {{
 *   core: 'fallback' | 'selected',
 *   application: 'fallback' | 'selected',
 *   entries: ReadonlyArray<{ name: string, causes: ReadonlyArray<Record<string, unknown> & { code: string }> }>,
 *   causes: ReadonlyArray<Record<string, unknown> & { code: string }>,
 *   root?: string,
 *   environment?: string,
 * }} options
 * @returns {string | null}
 */
export function formatLynxSelectionFallbackWarning({
	core,
	application,
	entries,
	causes,
	root,
	environment,
}) {
	if (core !== 'fallback' && application !== 'fallback') return null;
	// A multi-environment build (`lynx` and `web`) runs one compilation per
	// environment and each one decides its own path, so name the environment or
	// the two warnings read as an accidental duplicate.
	const build = environment
		? `this production build (environment "${environment}")`
		: 'this production build';
	const headline =
		core === 'fallback'
			? 'fell back to the Universal core and the general Lynx application instead of the dedicated Block path.'
			: 'uses the Block core but fell back to the general Lynx application instead of the compiled-program application.';
	const lines = [`${PREFIX} ${build} ${headline}`];
	for (const cause of causes) lines.push(`  - ${formatLynxFallbackCause(cause, root)}`);
	for (const entry of entries) {
		if (entry.causes.length === 0) continue;
		lines.push(`  entry "${entry.name}":`);
		for (const cause of entry.causes) {
			lines.push(`    - ${formatLynxFallbackCause(cause, root)}`);
		}
	}
	const ineligible = entries.filter((entry) => entry.causes.length !== 0).length;
	if (ineligible !== 0 && ineligible < entries.length) {
		lines.push(
			'  The path is chosen once per build, so one ineligible entry moves every entry off the dedicated path.',
		);
	}
	lines.push(
		core === 'fallback'
			? "  The app still works; it ships the larger Universal runtime. Pass `core: 'universal'` to pluginOctane() to choose it explicitly and silence this warning."
			: '  The app still works; it ships the general application runtime.',
	);
	return lines.join('\n');
}
