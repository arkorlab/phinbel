import { Miniflare } from 'miniflare';

export const config = {
  name: 'example',
  compatibilityDate: '2025-10-01',
  compatibilityFlags: ['nodejs_compat'],
};
export async function request(
  contents,
  compatibilityFlags = config.compatibilityFlags,
  compatibilityDate = config.compatibilityDate,
  modules = {},
) {
  const [result] = await requests(contents, compatibilityFlags, compatibilityDate, modules, 1);
  return result;
}

export async function requests(
  contents,
  compatibilityFlags,
  compatibilityDate,
  modules = {},
  count = 2,
  parallel = false,
) {
  const worker = new Miniflare({
    workers: [
      {
        config: {
          ...config,
          compatibilityFlags,
          compatibilityDate,
          manifest: {
            mainModule: 'index.js',
            modules: { ...modules, 'index.js': { type: 'esm', contents } },
          },
        },
      },
    ],
  });
  try {
    async function dispatch(i) {
      const address = 'https://example.test/' + (parallel ? i : '');
      const response = await worker.dispatchFetch(address);
      return { status: response.status, body: await response.text() };
    }
    if (parallel) return await Promise.all(Array.from({ length: count }, (_, i) => dispatch(i)));
    const results = [];
    for (let i = 0; i < count; i++) results.push(await dispatch(i));
    return results;
  } finally {
    await worker.dispose();
  }
}
