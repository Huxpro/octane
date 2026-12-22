import { UNIVERSAL_TRANSPORT_PROTOCOL_VERSION } from 'octane/universal/native';
import { describe, expect, it } from 'vitest';
import { LYNX_TRANSPORT_PROTOCOL_VERSION } from '../src/core/transport-identity.js';

describe('Lynx host protocol vocabulary', () => {
	it('shares one transport protocol revision with the general path', () => {
		// The Block root stamps and checks identities with the Lynx constant; the
		// general transport (`core/transport.ts`) still uses the universal one.
		// Both ends of one page must agree on the value, not merely the type.
		expect(LYNX_TRANSPORT_PROTOCOL_VERSION).toBe(UNIVERSAL_TRANSPORT_PROTOCOL_VERSION);
	});
});
