import { root } from '@octanejs/lynx';

import { CrossModule } from './CrossModule.tsrx';

void root.render(CrossModule, { items: ['a', 'b'] });
