import type { packageAssets } from './package-assets.js';

export function templates(code: string, entry: string, assets: ReturnType<typeof packageAssets>) {
  const root = '/bundle/node_modules/swagger-typescript-api/';
  const cjs = entry.endsWith('.cjs');
  const fs = cjs ? 'node_fs' : 'fs';
  const read = 'return ' + fs + '.readFileSync(path, { encoding: "utf8" });';
  const exists = 'return !!path && ' + fs + '.existsSync(path);';
  if (
    !code.includes(read) ||
    !code.includes(exists) ||
    !code.includes('const baseTemplatesPath = ') ||
    code.includes('const phinbelTemplates=')
  )
    return code;

  const directories = ['base', 'base/http-clients', 'default', 'modular'].map(
    (dir) => 'templates/' + dir,
  );
  const files = directories.flatMap((dir) => assets.files(dir, /\.(?:ejs|eta)$/));
  if (!files.includes('templates/default/api.ejs')) return code;
  const entries = files.map((file) => JSON.stringify(root + file) + ':' + assets.text(file));
  const map = 'const phinbelTemplates={' + entries.join(',') + '};\n';
  const source = cjs
    ? code.replaceAll(
        'require("url").pathToFileURL(__filename).href',
        JSON.stringify('file://' + root + entry),
      )
    : code.replaceAll(
        'fileURLToPath(import.meta.url)',
        'fileURLToPath(' + JSON.stringify('file://' + root + entry) + ')',
      );
  return (
    source
      .replace(
        'getFileContent = (path) => {',
        'getFileContent = (path) => {\n    if(Object.hasOwn(phinbelTemplates,path))return phinbelTemplates[path];',
      )
      .replace(
        exists,
        'return !!path && (Object.hasOwn(phinbelTemplates,path) || ' + fs + '.existsSync(path));',
      )
      .replace(
        'pathIsDir = (path) => {',
        () =>
          'pathIsDir = (path) => {\n    if(' +
          JSON.stringify(directories.map((dir) => root + dir)) +
          '.includes(path))return true;',
      )
      .replace(
        'readDir = (path) => {',
        'readDir = (path) => {\n    const names=Object.keys(phinbelTemplates).filter(k=>k.startsWith(path+"/")).map(k=>k.slice(path.length+1).split("/")[0]); if(names.length)return [...new Set(names)];',
      ) +
    '\n' +
    map
  );
}
