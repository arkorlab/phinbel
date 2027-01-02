// Public properties of the shipped CommonJS fallbacks and source packages.
// Core calls this only after matching the installed version and a built-in
// rule. Never inspect a user's module by executing it during a build.
export function commonJSNames(source: string, version: string, entry: string) {
  switch (source) {
    case 'fast-crc32c':
    case '@chainsafe/fast-crc32c':
    case '@owncoral/fast-crc32c':
      return ['calculate'];
    case 'crc-native':
    case 'crc-universal':
      return ['crc32'];
    case 'bufferutil':
    case '@audc/bufferutil':
      if (version.startsWith('1.')) return ['BufferUtil'];
      if (version.startsWith('2.')) return ['mask', 'unmask', 'merge'];
      return ['mask', 'unmask'];
    case 'utf-8-validate':
      if (version === '2.0.0') return ['Validation'];
      break;

    // File transformations can be in a dependency of the public entry.
    // Check the exact root, too. An alias may select another file.
    case 'safer-buffer':
      if (entry === 'safer.js') return ['Buffer', 'INSPECT_MAX_BYTES', 'constants', 'kMaxLength'];
      break;
    case 'crypto-random-string':
      if (entry === 'index.js' && ['3.3.0', '3.3.1'].includes(version)) return ['async'];
      break;
    case 'ssh2-streams':
      if (entry === 'index.js') return ['SFTPStream', 'SSH2Stream', 'constants', 'utils'];
      break;
    case 'ssh2':
      if (entry === 'lib/index.js' && !version.startsWith('0.'))
        return [
          'AgentProtocol',
          'BaseAgent',
          'Client',
          'CygwinAgent',
          'HTTPAgent',
          'HTTPSAgent',
          'OpenSSHAgent',
          'PageantAgent',
          'Server',
          'createAgent',
          'utils',
        ];
      if (entry === 'lib/client.js' && /^0\.[4-8]\./.test(version)) {
        const names = ['Client', 'Server', 'utils'];
        if (!/^0\.4\.[0-8]$/.test(version)) names.push('SFTP_OPEN_MODE', 'SFTP_STATUS_CODE');
        if (/^0\.8\.[5-9]$/.test(version)) names.push('HTTPAgent', 'HTTPSAgent');
        return names;
      }
      break;
    case 'node-liblzma':
      // The 0.x and 1.x wrappers use callbacks. The Promise helpers
      // xzAsync and unxzAsync belong to the ESM entries starting in 2.x.
      if (
        (version.startsWith('0.') && entry === 'lib/XzStream.js') ||
        (version.startsWith('1.') && entry === 'lib/lzma.js')
      )
        return [
          'Unxz',
          'Xz',
          'check',
          'createUnxz',
          'createXz',
          'filter',
          'flag',
          'hasThreads',
          'messages',
          'mode',
          'preset',
          'unxz',
          'unxzSync',
          'xz',
          'xzSync',
        ];
  }
}
