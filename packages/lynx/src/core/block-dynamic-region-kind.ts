/**
 * Plan #423 R-b — the compile-time kinds of a Block dynamic region.
 *
 * A renderable hole (`{children}`, `{cond && <A />}`, `{rows.map(...)}`) is
 * one plan node whatever it holds. The Universal reconciler answers "what is
 * this value" on every render and diffs any renderable against any other. The
 * Block core deliberately does not: the compiler decides once, per site, which
 * of three shapes the hole may take, and records it on the program range
 * (`LynxCompilerProgramRange.region`). The runtime then dispatches on that kind
 * and refuses a value outside it instead of inferring a structure from the
 * first value it happened to see.
 *
 * - `element`: empty (`null`, `undefined`, a boolean) or one element — an
 *   inline compiled template or a component. The hole owns at most one range
 *   member; its identity is the template (or component) plus the authored key.
 * - `text`: everything `element` accepts, plus a string, number, or bigint,
 *   which mounts the runtime's single resident text program. Text and element
 *   members are different identities, so switching between them remounts.
 *   Text is only valid where Lynx accepts raw text: directly under `<text>`.
 * - `keyed`: an array (or empty) of keyed elements sharing one template. It is
 *   the keyed range with the array as its source, so the LIS reconciler, row
 *   retention, scopes, and moves are exactly the ones `@for` uses.
 *
 * Data only: both the background and the main-thread graph import this module.
 */

export type LynxBlockRegionKind = 'element' | 'text' | 'keyed';

export function isLynxBlockRegionKind(value: unknown): value is LynxBlockRegionKind {
	return value === 'element' || value === 'text' || value === 'keyed';
}

/**
 * The one runtime-owned resident program: a single raw-text host whose only
 * binding is its content. Its address is outside every compiled module path
 * (those are package-relative files), so it cannot collide with a positional
 * compiler address.
 */
export const LYNX_BLOCK_TEXT_PROGRAM_MODULE = 'octane:lynx/block-text';
export const LYNX_BLOCK_TEXT_PROGRAM_DIGEST = 'octane-lynx-block-text-v1';
