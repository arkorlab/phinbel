import core = require('./core.js');

interface LoaderContext {
  resourcePath: string;
  getOptions(): core.Options;
  addDependency(file: string): void;
  addMissingDependency(file: string): void;
}

// webpack and Rspack both run this before parsing a module's dependency graph.
function loader(this: LoaderContext, contents: string) {
  const files = new Set<string>();
  const missing = new Set<string>();
  const resolver = core.createResolver(this.getOptions());
  const result = resolver.transform(this.resourcePath, contents, {
    fileDependencies: files,
    missingDependencies: missing,
  });
  for (const file of files) this.addDependency(file);
  for (const file of missing) this.addMissingDependency(file);
  return result ?? contents;
}

export = loader;
