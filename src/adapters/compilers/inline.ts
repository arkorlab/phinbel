import * as css from '@css-inline/css-inline-wasm';

// The native API is synchronous. The version-matched source transform
// provides the same initializer using the Worker module import.
(css as typeof css & { phinbelInit(): void }).phinbelInit();
export {
  CssInliner,
  inline,
  inlineAsync,
  inlineFragment,
  inlineFragmentAsync,
  inlineMany,
  inlineManyFragments,
  version,
} from '@css-inline/css-inline-wasm';
