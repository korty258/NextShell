import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {evaluate} from './review.mjs';
import plan from './plan.cjs';

function sample(){
  const empty={registered:false,binary:null,uninstaller:null,links:[false,false],version:null,db:{}};
  const profile={vaultPresent:true,deviceKeyPresent:true};
  const tests=plan.steps.map(([id,asset,mode])=>{
    if(!asset)return {id,exit:0,state:{...empty,...profile}};
    const full=asset.endsWith('full');
    return {id,asset,exit:0,pid:123,closed:true,rendered:true,marker:true,
      markerRemoved:mode==='remove',authenticated:mode==='connect',
      state:{registered:true,product:'NextShell',version:'0.1.'+asset[1],links:[true,true],...profile,
        binary:plan.binaries[asset],uninstaller:'a'.repeat(64),locationMatches:true,uninstallerMatches:true,
        db:full?{...plan.resources}:{}},
      lookup:full?['ip2region','MMDB']:['未配置国内离线库','未配置国外/全球离线库']};
  });
  const saved=tests.filter(t=>t.asset).map(t=>({name:t.id+'.png'}));
  return [{preflight:empty,inputs:{...plan.releases},finished:true,tests,saved,cleanup:{
    noInstalledCopy:true,noSession:true,noNewTrust:true,fixtureStopped:true,appStopped:true,noIPDB:true
  }},{complete:true,after:{runningCount:0,targetRunning:false,owned:false}}];
}

test('clean synthetic cycle passes all operations',()=>{
  const result=evaluate(...sample());
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.warnings,[]);
  assert.equal(result.rows.length,16);
});
test('a later VM observation must match the returned file, time and idle state',()=>{
  const [report,cycle]=sample();
  report.ended='2026-12-26T13:44:17Z';
  const raw=Buffer.from(JSON.stringify(report));
  const recovery={type:'post-interruption',originalCycleAvailable:false,
    resultSha256:createHash('sha256').update(raw).digest('hex'),
    reviewedAt:'2026-12-27T03:54:00Z',after:cycle.after,matchingProcesses:0,vmLocks:0,toolLocks:0};
  const result=evaluate(report,undefined,recovery,raw);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.shutdownEvidence,'post-interruption');
  for(const change of [{reviewedAt:'2026-12-26T13:40:00Z'},{resultSha256:'0'.repeat(64)},
    {toolLocks:1},{matchingProcesses:1},{vmLocks:1},{after:{...cycle.after,owned:true}},
    {originalCycleAvailable:true},{after:null}]){
    assert.ok(evaluate(report,undefined,{...recovery,...change},raw).errors.length);
  }
  assert.ok(evaluate(report,{...cycle,complete:false},recovery,raw).errors.length);
  assert.ok(evaluate({...report,finished:false},undefined,recovery,raw).errors.length);
});
test('only inherited dual databases are classified as residue',()=>{
  const [report,cycle]=sample();
  const step=report.tests.find(t=>t.id==='full-to-lite');
  step.state.db={...plan.resources};
  step.lookup=['IP2REGION','MMDB'];
  const result=evaluate(report,cycle);
  assert.equal(result.warnings.length,1);
  assert.deepEqual(result.errors,[]);
  delete step.state.db['ip2region.xdb'];
  assert.ok(evaluate(report,cycle).errors.length);
});
test('reject missing app, profile loss, authentication failure and skipped cleanup even when exit codes are zero',()=>{
  for(const mutate of [
    r=>r.tests[0].state.binary=null, r=>r.tests[1].authenticated=false,
    r=>r.tests[2].state.deviceKeyPresent=false, r=>r.tests[2].state.links[0]=true,
    r=>r.tests[3].lookup=[], r=>r.saved.pop(), r=>r.tests.pop(),
    r=>r.cleanup.noSession=false, (_,c)=>c.after.targetRunning=true,
  ]){
    const args=sample();
    mutate(...args);
    assert.ok(evaluate(...args).errors.length>0);
  }
});
