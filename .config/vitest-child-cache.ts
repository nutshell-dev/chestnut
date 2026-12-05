import { inject } from 'vitest';

// Node has already started this worker without our owned native cache. These
// environment values are only for Node processes subsequently started by tests.
const cache = inject('chestnutChildCompileCache');
if (cache.directory === undefined) delete process.env.NODE_COMPILE_CACHE;
else process.env.NODE_COMPILE_CACHE = cache.directory;
if (cache.disabled === undefined) delete process.env.NODE_DISABLE_COMPILE_CACHE;
else process.env.NODE_DISABLE_COMPILE_CACHE = cache.disabled;
