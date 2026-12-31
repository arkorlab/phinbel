import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  createDuckDB,
  NODE_RUNTIME,
  VoidLogger,
} from '@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs';

// library_version() is synchronous and can be called before opening a
// database. Obtain its value from the same engine during the Phinbel build.
const mainModule = fileURLToPath(import.meta.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'));
const bundle = { mainModule, mainWorker: '' };
const db = await createDuckDB({ mvp: bundle, eh: bundle }, new VoidLogger(), NODE_RUNTIME);
await db.instantiate();
await writeFile(
  new URL('../dist/adapters/portable/duckdb-version.cjs', import.meta.url),
  'module.exports = ' + JSON.stringify(db.getVersion()) + ';\n',
);
