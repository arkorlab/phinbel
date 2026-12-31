import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('Git adapters agree on repositories, commits, changed files, ranges and revision IDs', async (t) => {
  await checkWorker(
    t,
    `
   import fs from 'node:fs';
   import {Repository} from '@napi-rs/simple-git';
   import rev from 'git-rev-sync';
   import {simpleGit} from 'simple-git';
   import {getRawCommits,getRawCommitsStream} from 'git-raw-commits';
   import gitlog from 'gitlog';
   import {version} from 'isomorphic-git';
 `,
    `
   const dir='/tmp/project';
   const repo=Repository.init(dir);
   assert.equal(repo.isEmpty(),true);
   assert.throws(()=>repo.head(),/reference/);
   assert.equal(repo.workdir(),dir+'/');
   const cli=simpleGit(dir);
   const actual=await cli.version();
   assert.equal(actual.toString(),version());
   assert.equal(actual.agent,'isomorphic-git');
   await cli.addConfig('user.name','Local Editor');
   await cli.addConfig('user.email','dev@example.invalid');
   fs.writeFileSync(dir+'/data.txt','start');
   await cli.add('data.txt');
   const first=await cli.commit('First change');
   assert.equal(first.root,true);
   assert.equal(repo.isEmpty(),false);
   assert.equal(first.commit,repo.head().target());
   assert.equal(rev.branch(dir),'master');
   assert.equal(rev.long(dir),first.commit);
   fs.writeFileSync(dir+'/data.txt','updated');
   fs.writeFileSync(dir+'/item.txt','another');
   await cli.add(['data.txt','item.txt']);
   const second=await cli.commit('New files');
   assert.equal(rev.short(dir,8),second.commit.slice(0,8));
   assert.equal(await cli.revparse('HEAD'),second.commit);
   assert.equal((await cli.status()).isClean(),true);
   assert.equal((await cli.log()).latest.message,'New files');
   const history=await gitlog({repo:dir,fields:['subject','hash','authorName']});
   assert.deepEqual(history.map(c=>c.subject),['New files','First change']);
   assert.equal(history[0].authorName,'Local Editor');
   assert.deepEqual(history[0].files,['data.txt','item.txt']);
   assert.deepEqual(history[0].status,['M','A']);
   const messages=[];
   for await(const msg of getRawCommits({cwd:dir,format:'%s',from:first.commit}))messages.push(msg.trim());
   assert.deepEqual(messages,['New files']);
   const hashes=[];
   for await(const item of getRawCommitsStream({cwd:dir,format:'%H',path:'item.txt'}))hashes.push(item.toString().trim());
   assert.deepEqual(hashes,[second.commit]);
   const fromChild=Repository.discover(dir+'/.git/objects');
   assert.equal(fromChild.head().target(),second.commit);
   assert.equal(Repository.init(dir).head().target(),second.commit);
   repo.free();
   assert.throws(()=>repo.path(),/disposed/);
   await assert.rejects(cli.raw(['clone','invalid']),/Unsupported local Git/);
 `,
  );
});

test('Git init supports local and bare layouts, handles missing repositories and rejects host operations', async (t) => {
  await checkWorker(
    t,
    `
   import fs from 'node:fs';
   import {Repository} from '@napi-rs/simple-git';
   import {simpleGit} from 'simple-git';
   import rev from 'git-rev-sync';
 `,
    `
   const bare=Repository.initBare('/tmp/bare');
   assert.equal(bare.workdir(),null);
   assert.ok(fs.existsSync('/tmp/bare/refs/heads'));
   const dir='/tmp/new';
   fs.mkdirSync(dir);
   assert.throws(()=>new Repository(dir),/Invalid/);
   const cli=simpleGit(dir);
   await cli.init();
   assert.ok(fs.existsSync(dir+'/.git/config'));
   assert.equal(rev.branch(dir),'master');
   assert.throws(()=>rev.date(),/Git executable/);
 `,
  );
});
