import { root } from '@octanejs/lynx';

import { MainThreadProp } from './MainThreadProp.tsrx';

void root.render(MainThreadProp, { label: 'ready' });
