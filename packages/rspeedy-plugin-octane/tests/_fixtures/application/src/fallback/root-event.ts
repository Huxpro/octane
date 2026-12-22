import { root } from '@octanejs/lynx';

import { RootEvent } from './RootEvent.tsrx';

void root.render(RootEvent, { label: 'ready' });
