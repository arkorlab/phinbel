import { Duplex } from 'node:stream';

import { NodeSSH } from 'node-ssh';
import { Client, Server, utils } from 'ssh2';
import SftpClient from 'ssh2-sftp-client';
import streams from 'ssh2-streams';

// Two connected, in-memory duplex streams. No port, DNS or external server.
class Socket extends Duplex {
  _read() {}
  _write(data, _encoding, done) {
    this.peer.push(Buffer.from(data));
    done();
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  setTimeout() {
    return this;
  }
}

export default {
  async fetch() {
    const left = new Socket();
    const right = new Socket();
    left.peer = right;
    right.peer = left;
    const hostKey = utils.generateKeyPairSync('ed25519').private;
    const publicKey = utils.parseKey(hostKey).getPublicSSH();
    const client = new Client();
    try {
      await new Promise((ready, reject) => {
        const server = new Server({ hostKeys: [hostKey] }, (connection) => {
          connection.on('error', reject);
          connection.on('authentication', (request) => {
            if (request.method === 'none') request.accept();
            else request.reject();
          });
        });
        server.on('error', reject);
        server.injectSocket(right);
        client.on('error', reject).once('ready', ready);
        client.connect({
          sock: left,
          username: 'fixture',
          readyTimeout: 5000,
          hostVerifier: (key) => key.equals(publicKey),
        });
      });
      const ftp = new SftpClient();
      return Response.json([
        ftp.version,
        typeof ftp.client.connect,
        new NodeSSH().isConnected(),
        typeof streams.SFTPStream,
        utils.sftp.stringToFlags('r'),
      ]);
    } finally {
      client.end();
      left.destroy();
      right.destroy();
    }
  },
};
