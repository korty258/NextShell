// Recheck returned evidence without VMware access. Report inherited IP files separately.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import plan from './plan.cjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

export function evaluate(report,cycle,recovery,raw) {
  const errors=[],warnings=[];
  const later=cycle===undefined;
  const after=(later?recovery:cycle)?.after;
  if (!report.finished || report.failure || report.teardownFailed) errors.push('incomplete guest run');
  if (later) {
    if (recovery?.type!=='post-interruption' || recovery.originalCycleAvailable!==false ||
        !raw || recovery.resultSha256!==hash(raw) ||
        !(Date.parse(recovery.reviewedAt)>=Date.parse(report.ended)) ||
        !['matchingProcesses','vmLocks','toolLocks'].every(key=>recovery[key]===0))
      errors.push('invalid post-interruption check');
  } else if (cycle?.complete!==true) errors.push('incomplete host cycle');
  if (after?.runningCount!==0 || after.targetRunning!==false || after.owned!==false)
    errors.push('VM shutdown not verified');
  if (!report.cleanup || !['noInstalledCopy','noSession','noNewTrust','fixtureStopped','appStopped','noIPDB']
    .every(key=>report.cleanup[key]===true)) errors.push('cleanup incomplete');
  if (!equal(report.inputs,plan.releases)) errors.push('input digest mismatch');
  if (!report.preflight || report.preflight.registered || report.preflight.binary || report.preflight.uninstaller ||
      report.preflight.links.some(Boolean) || Object.keys(report.preflight.db).length) errors.push('installation present at preflight');
  if (!equal(report.tests.map(t=>t.id),plan.steps.map(s=>s[0]))) errors.push('incorrect operation sequence');
  if (!equal(report.saved.map(s=>s.name).sort(),plan.steps.filter(s=>s[1]).map(s=>s[0]+'.png').sort()))
    errors.push('incorrect screenshot set');
  const rows=[];
  for(const [index,[id,asset,mode]] of plan.steps.entries()) {
    const step=report.tests[index];
    if (!step?.state || step.id!==id) { errors.push(id+': missing result');continue; }
    const state=step.state;
    const installed=Boolean(asset);
    const require=(ok,what)=>{if(!ok)errors.push(id+': '+what)};
    require(step.exit===0 && step.asset===asset,'exit code or package');
    require(state.registered===installed,'uninstall registration');
    require(equal(state.links,[installed,installed]),'shortcuts');
    if (index>0) require(state.vaultPresent && state.deviceKeyPresent,'profile files missing');
    const hasBoth=equal(state.db,plan.resources);
    const residue=['full-to-lite','uninstall-converted-lite'].includes(id) && hasBoth;
    if(residue) warnings.push(id+': both previously bundled IP databases remain');
    else if(asset?.endsWith('full')) require(hasBoth,'full databases missing or different');
    else require(equal(state.db,{}),'unexpected database files');
    if(installed) {
      require(state.version==='0.1.'+asset[1] && state.product==='NextShell' && state.locationMatches &&
        state.uninstallerMatches && /^[a-f0-9]{64}$/.test(state.uninstaller),'install metadata');
      require(state.binary===plan.binaries[asset],'installed program differs');
      require(!step.uiFailure && step.rendered && step.closed && step.pid>0 && step.marker,'app/session/exit');
      require(report.saved.some(s=>s.name===id+'.png'),'missing screenshot');
      if(mode==='connect') require(step.authenticated===true,'saved login');
      if(mode==='remove') require(step.markerRemoved===true,'temporary session still present');
      if(asset.startsWith('12')) {
        const [cn='',world='']=step.lookup??[];
        require(hasBoth ? /ip2region/i.test(cn) && /mmdb/i.test(world) && !/失败|未配置|无法/.test(cn+world) :
          cn.includes('未配置国内离线库') && world.includes('未配置国外/全球离线库'),'offline lookup');
      }
    } else require(state.binary===null && state.uninstaller===null && state.version===null,'installed files remain');
    rows.push({id,version:state.version,exit:step.exit,databases:Object.keys(state.db).length,
      logon:step.authenticated??null,result:errors.some(s=>s.startsWith(id+':'))?'FAIL':residue?'RESIDUE':'PASS'});
  }
  return {shutdownEvidence:later?'post-interruption':'original-cycle',rows,errors,warnings};
}

export function review(folder) {
  const read=name=>readFileSync(path.join(folder,name));
  const raw=read('result.json');
  const report=JSON.parse(raw);
  let cycle,recovery;
  try { cycle=JSON.parse(read('cycle.json')); }
  catch(e) {
    if(e.code!=='ENOENT') throw e;
    recovery=JSON.parse(read('recovery.json'));
  }
  const result=evaluate(report,cycle,recovery,raw);
  if(report.resumed) {
    if(report.resumed.exit!==0 || !equal(report.resumed.state,report.preflight))
      result.errors.push('resume cleanup mismatch');
    if(recovery) {
      const prior=JSON.parse(read('initial-result.json'));
      if(prior.failure?.stage!=='old-lite' || prior.tests.length!==1 ||
          !equal(prior.tests[0].state,report.resumed.previous) || !equal(prior.preflight,report.preflight))
        result.errors.push('prior installation mismatch');
    }
  }
  for(const {name,sha256} of report.saved) {
    if(!/^[a-z-]+\.png$/.test(name) || hash(read(name))!==sha256)
      result.errors.push('unexpected screenshot or digest');
  }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const result=review(process.argv[2]);
  console.log(JSON.stringify(result,null,2));
  if(result.errors.length) process.exitCode=1;
}
