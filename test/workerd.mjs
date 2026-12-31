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
    const response = await worker.dispatchFetch('https://example.test/');
    return { status: response.status, body: await response.text() };
  } finally {
    await worker.dispose();
  }
}
