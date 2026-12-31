import { join } from 'node:path';
import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('portable node executes a local module graph and reports stdout, stderr and exit status', (t) =>
  checkWorker(
    t,
    `import fs from 'node:fs';
 import {spawnSync} from 'cross-spawn';
 import which from 'which';
 import {execa} from 'execa';`,
    `const node=await which('node');
 assert.equal(node,which.sync('node'));
 assert.deepEqual(await which('node',{all:true}),[node]);
 assert.equal(node,'phinbel:/bin/node');
 assert.equal((await execa(node,['--version'])).stdout,process.version);
 fs.writeFileSync('/tmp/message.cjs',"module.exports = require('node:process').env.MESSAGE.toUpperCase()");
 fs.writeFileSync('/tmp/local.js',"console.log(require('./message.cjs'),process.argv[2],process.cwd());console.error('diagnostic');process.exitCode=7;");
 const result=spawnSync(node,['local.js','one two'],{cwd:'/tmp',env:{MESSAGE:'example'},encoding:'utf8'});
 assert.equal(result.stdout,'EXAMPLE one two /tmp\\n');
 assert.equal(result.stderr,'diagnostic\\n');
 assert.equal(result.status,7);
 assert.equal(process.env.MESSAGE,undefined);
 assert.equal(spawnSync(node,['-c','/tmp/local.js']).status,0);
 assert.equal(spawnSync(node,['-e','process.exit(5)']).status,5);
 assert.equal(spawnSync(node,['-p','20+22']).stdout.toString(),'42\\n');
 assert.equal(spawnSync(node,['-'],{input:'console.log(123)'}).stdout.toString(),'123\\n');
 assert.equal(spawnSync('no-such-program').error.code,'ENOENT');
 assert.equal(spawnSync(node,['--not-a-node-flag']).status,1);
 assert.equal(spawnSync(node,['-e','setTimeout(()=>{},10)']).status,1);
 assert.equal(spawnSync(node,['-e','require("node:timers").setImmediate(()=>{})']).status,1);
 await assert.rejects(execa('no-such-program'));
 await assert.rejects(execa(node,['-e','throw new Error("failure")']),/failure/);`,
  ));

test('npm lifecycle scripts retain the requested working directory and separate environments', (t) =>
  checkWorker(
    t,
    `import fs from 'node:fs';
 import run from '@npmcli/run-script';`,
    `const path=fs.mkdtempSync('/tmp/scripts-');
 const sample="node -e 'console.log(process.env.npm_lifecycle_event,process.env.INPUT,process.cwd(),process.argv[1])'";
 const execute=(input)=>run({
   event:'sample', path, pkg:{name:'example',version:'1.0.0',scripts:{sample}},
   env:{INPUT:input},args:['extra argument'],stdio:'pipe',banner:false
 });
 const results=await Promise.all([execute('first'),execute('second')]);
 assert.deepEqual(results.map(r=>String(r.stdout).trim()), ['first','second'].map(value=>'sample '+value+' '+path+' extra argument'));
 assert.equal(process.env.npm_lifecycle_event,undefined);
 assert.equal(process.env.INPUT,undefined);`,
  ));

test('local spawn wrappers preserve literal arguments and reject shell syntax', (t) =>
  checkWorker(
    t,
    `import nano from 'nano-spawn';
 import {x} from 'tinyexec';
 import shell from 'shelljs';
 import cmd from 'node-cmd';
 import {getExecOutput} from '@actions/exec';
 import { $ } from 'zx';`,
    `const input='one two; three';
 const script=['-e','console.log(process.argv[1])',input];
 assert.equal((await nano('node',script)).stdout,input);
 assert.equal((await x('node',script)).stdout.trim(),input);
 assert.equal((await getExecOutput('node',script,{silent:true})).stdout.trim(),input);
 assert.equal(shell.exec("node -p '6 * 7'",{silent:true,fatal:true}).stdout.trim(),'42');
 const result=await cmd.runPromise('node -p "5 + 6"');
 assert.equal(result.stdout.trim(),'11');
 assert.ok(cmd.runSync('node --version && echo ignored').err);
 assert.ok(cmd.runSync('node -p $(unknown)').err);
 const answer=await $({quiet:true})\`node -p \${'6 * 9'}\`;
 assert.equal(answer.stdout.trim(),'54');`,
  ));

test('shelljs-live with its own ShellJS peer uses the same in-process implementation', (t) =>
  checkWorker(
    t,
    "import live from 'shelljs-live';",
    `assert.equal(live(['node','-e','process.exitCode=7'],{silent:true,fatal:false}),7);`,
    undefined,
    {},
    join(import.meta.dirname, 'fixtures/shell'),
  ));
