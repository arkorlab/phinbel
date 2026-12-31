// The CJS subpath is missing its own types condition in the 1.33.1 release.
declare module '@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs' {
  export * from '@duckdb/duckdb-wasm/blocking';
}
