import type { LynxTransportProtocolVersion } from './host-protocol-types.js';
import { LYNX_RENDERER_ID } from './renderer-id.js';

/**
 * Runtime transport identity shared without loading the general protocol graph.
 *
 * Equal to `UNIVERSAL_TRANSPORT_PROTOCOL_VERSION`: the general path and the
 * Block path share one handshake revision, pinned by
 * `tests/host-protocol-types.test.ts`.
 */
export const LYNX_TRANSPORT_PROTOCOL_VERSION: LynxTransportProtocolVersion = 1;

export const LYNX_TRANSPORT_RENDERER: typeof LYNX_RENDERER_ID = LYNX_RENDERER_ID;
