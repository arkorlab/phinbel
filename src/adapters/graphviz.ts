import { writeFileSync } from 'node:fs';

import { instance, type RenderOptions } from '@viz-js/viz';

interface Graph {
  use: string;
  gvPath: string;
  to_dot(): string;
}
type Options = {
  type: string;
  use?: string;
  path?: string;
  G?: RenderOptions['graphAttributes'];
  N?: RenderOptions['nodeAttributes'];
  E?: RenderOptions['edgeAttributes'];
};

// Keep the package's graph builder, attribute handling and DOT serializer.
// A fresh Graphviz instance prevents errors or attributes crossing requests.
export function render(
  this: Graph,
  type: string | Options,
  destination?: string | ((data: Buffer) => void),
  failure?: (status: number, output: string, error: string) => void,
) {
  const options = typeof type === 'string' ? { type } : type;
  if (options.use != null) this.use = options.use;
  if (options.path != null) this.gvPath = options.path;
  const path = this.gvPath;
  const engine = this.use;
  const dot = this.to_dot();
  return instance()
    .then((viz) => {
      if (path) throw new Error('External graphviz paths require an executable');
      const text = viz.renderString(dot, {
        engine,
        format: options.type,
        graphAttributes: options.G,
        nodeAttributes: options.N,
        edgeAttributes: options.E,
      });
      const bytes = Buffer.from(text);
      if (typeof destination === 'string') writeFileSync(destination, bytes);
      return bytes;
    })
    .then(
      (bytes) => {
        if (typeof destination === 'function') destination(bytes);
      },
      (error) => {
        if (!failure) throw error;
        failure(1, '', String(error));
      },
    );
}
