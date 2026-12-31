declare module '@ffmpeg/core' {
  export default function initialize(options: object): Promise<unknown>;
}
declare module '@ffmpeg/core/wasm' {
  const compiled: WebAssembly.Module;
  export default compiled;
}
