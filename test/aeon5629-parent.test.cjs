'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const makeTempDir = require('./temp-dir.cjs');
const { HiveManager } = require('./load-ts.cjs')('src/main/hive.ts');

async function fixture(t) {
  const home = makeTempDir(path.join(os.tmpdir(), 'md-5514-'));
  const h = new HiveManager(() => home);
  t.after(() => h.flushGit());
  h.ensureHive();
  await h.flushGit();
  const root = h.root();
  const git = (...args) => cp.execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const file = path.join(root, 'memory.md');
  fs.writeFileSync(path.join(root, 'another'), 'staged');
  git('add', 'another');
  const staged = git('rev-parse', ':another');
  const clean = () => {
    assert.equal(git('diff', '--cached', '--name-only'), 'another');
    assert.equal(git('rev-parse', ':another'), staged);
    assert.deepEqual(fs.readdirSync(path.join(root, '.git')).filter(n => /^index\.lock|^md-hive-index-/.test(n)), []);
  };
  return { h, root, file, git, clean };
}

for (const boundary of ['add','update-ref','post-commit','post-commit-empty']) test('competing commit at '+boundary+' survives with exact prior staging',async t=>{
  const {h,root,file,git,clean}=await fixture(t);
  const late=boundary.startsWith('post-commit');
  const empty=boundary.endsWith('-empty');
  if (empty) git('restore','--staged','another');
  let base=git('rev-parse','HEAD');
  fs.writeFileSync(file,'app');
  const real=h.git.bind(h);
  let peer;
  t.mock.method(h,'git',async(args,...rest)=>{
    if (!peer && (late ? args[0]==='hook' && args[3]==='post-commit' : args[0]===boundary)) {
      if (late) base=git('rev-parse','HEAD');
      const env={...process.env,GIT_INDEX_FILE:path.join(root,'.git','peer-index')};
      const other=(...a)=>cp.execFileSync('git',['-c','user.name=peer','-c','user.email=test@peer',...a],{cwd:root,env,encoding:'utf8'}).trim();
      other('read-tree',base);
      fs.writeFileSync(path.join(root,'peer-file'),'peer');
      other('add','peer-file');
      peer=other('commit-tree',other('write-tree'),'-p',base,'-m','peer');
      other('update-ref','HEAD',peer,base);
    }
    return real(args,...rest);
  });
  h.commit('app',[file],{exact:true});
  await h.flushGit();
  assert.ok(peer);
  if (late) {
    assert.equal(git('rev-parse','HEAD'),peer);
    assert.equal(git('show','HEAD:memory.md'),'app');
  } else {
    assert.equal(git('rev-parse','HEAD^'),peer);
    assert.equal(git('diff','--name-only',peer,'HEAD'),'memory.md');
  }
  assert.equal(git('show','HEAD:peer-file'),'peer');
  if (empty) assert.equal(git('diff','--cached','--name-status'),'');
  else clean();
});
test('lock budget, every failure and carry into next save',async t=>{
  const {h,root,file,git,clean}=await fixture(t);
  const lock=path.join(root,'.git/index.lock');
  fs.writeFileSync(lock,'peer');
  fs.writeFileSync(file,'deferred');
  let waited=0;
  h.commitBackoff=async ms=>{waited+=ms};
  for(let n=1;n<=2;n++){
    h.commit('blocked',[file]);await h.flushGit();
    assert.equal(waited,n*20000);
    assert.equal(fs.readFileSync(lock,'utf8'),'peer');
    const errors=h.logTail().filter(e=>e.kind==='hive-commit-failed');
    assert.equal(errors.length,n);assert.ok(errors.at(-1).paths.includes('memory.md'));
  }
  fs.unlinkSync(lock);
  h.commit('next',[]);await h.flushGit();
  assert.equal(git('show','HEAD:memory.md'),'deferred');clean();
});

for (const next of ['routine','other seat']) test('guarded exact retry stays separate before '+next,async t=>{
  const {h,root,git,clean}=await fixture(t);
  const paths=['a','b'].map(id=>{
    const dir=path.join(root,'agents',id);
    fs.mkdirSync(dir,{recursive:true});
    const file=path.join(dir,'identity.md');
    fs.writeFileSync(file,id);
    return file;
  });
  const hook=path.join(root,'.git/hooks/pre-commit');
  fs.writeFileSync(hook,`#!/bin/sh
names=$(git diff --cached --name-only)
case "$names" in
  agents/a/identity.md|agents/b/identity.md) test -f .git/strip || exit 0 ;;
esac
git reset -q HEAD -- agents/a/identity.md agents/b/identity.md
`,{mode:0o755});
  const lock=path.join(root,'.git/index.lock');
  fs.writeFileSync(lock,'peer');
  h.commitBackoff=async()=>{};
  h.commit('seat a',[paths[0]],{exact:true});await h.flushGit();
  fs.unlinkSync(lock);
  fs.writeFileSync(path.join(root,'.git/strip'),'');
  h.commit('first routine',[]);await h.flushGit();
  assert.equal(git('ls-tree','HEAD','--','agents/a/identity.md'),'');
  fs.unlinkSync(path.join(root,'.git/strip'));
  if(next==='routine') h.commit('routine',[]);
  else h.commit('seat b',[paths[1]],{exact:true});
  await h.flushGit();
  assert.equal(git('show','HEAD:agents/a/identity.md'),'a');
  assert.equal(git('log','-1','--format=%s','--','agents/a/identity.md'),'seat a');
  if(next!=='routine') assert.equal(git('show','HEAD:agents/b/identity.md'),'b');
  clean();
});

test('partial hook success keeps the exact group until both blobs land',async t=>{
  const {h,root,git,clean}=await fixture(t);
  const dir=path.join(root,'agents','seat');
  fs.mkdirSync(dir,{recursive:true});
  // A fresh hive ignores agent memory by default. Both paths must be
  // trackable for this hook to remove one half of a staged pair.
  fs.writeFileSync(path.join(dir,'.gitignore'),'!memory.md\n');
  const files=['identity.md','memory.md'].map(name=>path.join(dir,name));
  for(const file of files) fs.writeFileSync(file,'first');
  const hook=path.join(root,'.git/hooks/pre-commit');
  fs.writeFileSync(hook,'#!/bin/sh\ngit reset -q HEAD -- agents/seat/memory.md\n',{mode:0o755});
  h.commit('pair',files,{exact:true});await h.flushGit();
  assert.equal(git('show','HEAD:agents/seat/identity.md'),'first');
  assert.equal(git('ls-tree','HEAD','--','agents/seat/memory.md'),'');
  assert.ok(h.logTail().some(e=>e.kind==='hive-commit-failed' && e.stage==='verification'));
  fs.unlinkSync(hook);
  fs.writeFileSync(files[1],'latest');
  h.commit('routine',[]);await h.flushGit();
  assert.equal(git('show','HEAD:agents/seat/memory.md'),'latest');
  fs.writeFileSync(files[1],'unrequested');
  h.commit('later',[]);await h.flushGit();
  assert.equal(git('show','HEAD:agents/seat/memory.md'),'latest');
  clean();
});

test('ignored exact group retires only after successful ignore checks',async t=>{
  const {h,root,git,clean}=await fixture(t);
  const dir=path.join(root,'agents','hidden');
  fs.mkdirSync(dir,{recursive:true});
  const files=['identity.md','memory.md'].map(name=>path.join(dir,name));
  for(const f of files)fs.writeFileSync(f,'private');
  const lock=path.join(root,'.git/index.lock');
  fs.writeFileSync(lock,'peer');
  h.commitBackoff=async()=>{};
  h.commit('blocked',files,{exact:true});await h.flushGit();
  fs.unlinkSync(lock);
  fs.writeFileSync(path.join(dir,'.gitignore'),'identity.md\nmemory.md\n');
  const real=h.git.bind(h);
  const probe=t.mock.method(h,'git',async(args,...rest)=>args[0]==='check-ignore'
    ? {ok:false,out:'',err:'cannot read rules'}:real(args,...rest));
  h.commit('probe error',[]);await h.flushGit();
  assert.equal(h.deferredPaths.size,1);
  probe.mock.restore();
  const failures=()=>h.logTail().filter(e=>e.kind==='hive-commit-failed').length;
  const count=failures();
  for(let i=0;i<3;i++){h.commit('routine',[]);await h.flushGit();clean()}
  assert.equal(failures(),count);
  assert.equal(h.deferredPaths.size,0);
  assert.equal(git('ls-tree','HEAD','--','agents/hidden'),'');
});

for(const exact of [false,true]) test('guard removals stop retrying '+(exact?'exact':'routine')+' changes',async t=>{
  const {h,root,git,clean}=await fixture(t);
  const file=path.join(root,'registry.json');
  const initial=git('ls-tree','HEAD','--','registry.json');
  fs.writeFileSync(file,'{}\n ');
  fs.writeFileSync(path.join(root,'.git/hooks/pre-commit'),
    '#!/bin/sh\ngit reset -q HEAD -- registry.json\ngit diff --cached --quiet HEAD -- && exit 1\nexit 0\n',{mode:0o755});
  h.commit('reject',[file],{exact});await h.flushGit();
  const failures=()=>h.logTail().filter(e=>e.kind==='hive-commit-failed').length;
  const count=failures();
  for(let i=0;i<6;i++){
    h.appendLog({kind:'message'});
    h.commit('routine',[]);await h.flushGit();clean();
    if(!exact)assert.equal(failures(),count);
  }
  assert.equal(h.deferredPaths.size,0);
  assert.ok(failures()<=count+2);
  assert.equal(git('ls-tree','HEAD','--','registry.json'),initial);
});

test('lock failures do not spend the exact group refusal allowance',async t=>{
  const {h,root,git,clean}=await fixture(t);
  const dir=path.join(root,'agents','retry');
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'identity.md');
  fs.writeFileSync(file,'first');
  const hook=path.join(root,'.git/hooks/pre-commit');
  fs.writeFileSync(hook,'#!/bin/sh\ngit reset -q HEAD -- agents/retry/identity.md\n',{mode:0o755});
  h.commit('exact',[file],{exact:true});await h.flushGit();
  const lock=path.join(root,'.git/index.lock');
  fs.writeFileSync(lock,'peer');
  h.commitBackoff=async()=>{};
  for(let i=0;i<3;i++){h.commit('blocked',[]);await h.flushGit()}
  assert.equal(fs.readFileSync(lock,'utf8'),'peer');
  fs.unlinkSync(lock);
  h.commit('second refusal',[]);await h.flushGit();
  assert.equal(h.deferredPaths.size,1);
  fs.unlinkSync(hook);
  fs.writeFileSync(file,'latest');
  h.commit('recovered',[]);await h.flushGit();
  assert.equal(git('show','HEAD:agents/retry/identity.md'),'latest');
  assert.equal(h.deferredPaths.size,0);clean();
});
