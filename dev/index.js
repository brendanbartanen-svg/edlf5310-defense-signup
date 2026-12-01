// Lets `TZ=America/New_York node --test dev/` work: Node 24 resolves the
// directory argument as a module, so this file loads both test files.
'use strict';
require('./test_core.js');
require('./test_api.js');
