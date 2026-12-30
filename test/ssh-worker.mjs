import { generateKeyPairSync } from 'node:crypto';
import { Duplex } from 'node:stream';

import { NodeSSH } from 'node-ssh';
import { Server, utils } from 'ssh2';
import SftpClient from 'ssh2-sftp-client';
import streams from 'ssh2-streams';

// Two connected, in-memory duplex streams. No port, DNS or external server.
class Socket extends Duplex {
  _read() {}
  _write(data, _encoding, done) {
    // Copy before returning and deliver on the next turn, as a socket would.
    // A synchronous push can re-enter the peer mid-packet.
    const chunk = Buffer.from(data);
    queueMicrotask(() => {
      this.peer.push(chunk);
      done();
    });
  }
}

export default {
  async fetch() {
    // ssh2 1.x can fail to parse its own generated OpenSSH fixture.
    // Give both peers the same freshly generated PEM host key instead.
    const { privateKey: hostKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const parsed = utils.parseKey(hostKey);
    if (parsed instanceof Error) throw parsed;
    const publicKey = parsed.getPublicSSH();
    const server = new Server(
      { hostKeys: [hostKey], algorithms: { compress: ['zlib', 'zlib@openssh.com'] } },
      (connection) => {
        connection.on('authentication', (request) => {
          if (request.method === 'none') request.accept();
          else request.reject();
        });
        connection.on('session', (accept) => {
          accept().on('sftp', (acceptSftp) => {
            const sftp = acceptSftp();
            sftp.on('REALPATH', (id, path) => {
              const filename = '/fixture/' + path;
              sftp.name(id, [{ filename, longname: filename, attrs: {} }]);
            });
          });
        });
      },
    );

    const sockets = [];
    function options(compress) {
      const left = new Socket();
      const right = new Socket();
      left.peer = right;
      right.peer = left;
      sockets.push(left, right);
      server.injectSocket(right);
      return {
        sock: left,
        algorithms: { compress: [compress] },
        username: 'fixture',
        readyTimeout: 5000,
        hostVerifier: (key) => key.equals(publicKey),
      };
    }

    const ftp = new SftpClient();
    const ssh = new NodeSSH();
    try {
      await ftp.connect(options('zlib'));
      // Exercise packets after authentication, when ssh2 refreshes its keepalive timer.
      const path = await ftp.realPath('sample.txt');
      await ssh.connect(options('zlib@openssh.com'));
      const channel = await ssh.requestSFTP();
      channel.end();
      return Response.json([
        ftp.version,
        path,
        ssh.isConnected(),
        typeof streams.SFTPStream,
        utils.sftp.stringToFlags('r'),
      ]);
    } finally {
      ssh.dispose();
      const closed = ftp.end();
      for (const socket of sockets) socket.destroy();
      await closed;
    }
  },
};
