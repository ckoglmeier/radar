import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTenant,query,closeDb,withAtomicWrite } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { withReportReadScope,memoReportRead } from './read-scope.js';
import { directReturnRegister } from './portfolio.js';
import { metricQuery } from '../metrics/registry.js';
import { performanceWindows } from './performance.js';
import { scopedReportRead,READ_SCOPE_MAX_ENTRIES } from '../db/read-scope.js';
const root=mkdtempSync(join(tmpdir(),'radar-report-scope-'));const a=`file:${join(root,'a')}`,b=`file:${join(root,'b')}`;
try {
  for(const [url,value]of [[a,20000],[b,90000]])await withTenant(url,async()=>{await runMigrations({seedLegacyTheses:false});await query("INSERT INTO investments(company_name,status,asset_class,invest_date,invested,net_value,unrealized_value,realized_value) VALUES('Synthetic Scope','Live','direct','2024-01-01',10000,$1,$1,0)",[value]);});
  await withTenant(a,async()=>{
    const load=()=>Promise.all([directReturnRegister(),metricQuery({metric:'tvpi'}),metricQuery({metric:'tvpi',groupBy:['vintage']}),performanceWindows()]);
    const plain=await load();assert.deepEqual(await withReportReadScope(load),plain,'exact adapter/coverage/window parity');
    await withReportReadScope(async()=>{
      const [x,y]=await Promise.all([directReturnRegister(),directReturnRegister()]);x.coverage.tvpi.position_count=999;assert.notEqual(y.coverage.tvpi.position_count,999,'consumer mutation isolated');
      const old=await directReturnRegister({asOf:'2023-01-01'});assert.notEqual(old.current_total_value,y.current_total_value,'as-of arguments isolated');
      assert.equal((await withTenant(b,()=>directReturnRegister())).current_total_value,90000,'nested tenant isolation');
      assert.equal((await directReturnRegister()).current_total_value,20000);
      await query('UPDATE investments SET net_value=30000,unrealized_value=30000');
      assert.equal((await directReturnRegister()).current_total_value,30000,'write invalidates current scope');
      await withAtomicWrite(async()=>{await query('UPDATE investments SET net_value=40000,unrealized_value=40000');assert.equal((await directReturnRegister()).current_total_value,40000);});
      assert.equal((await directReturnRegister()).current_total_value,40000);
    });
    await query('UPDATE investments SET net_value=50000,unrealized_value=50000');
    assert.equal((await withReportReadScope(()=>directReturnRegister())).current_total_value,50000,'next request fresh');
    let calls=0;
    await withReportReadScope(async()=>{await assert.rejects(memoReportRead('reject',[],async()=>{calls++;throw Error('fixture');}));await memoReportRead('reject',[],async()=>{calls++;return 1;});});assert.equal(calls,2,'failed promise not cached');
  });
  const identity={};let calls=0;
  await withReportReadScope(async()=>{
    await Promise.all(Array.from({length:10},()=>scopedReportRead(identity,'parallel',[],async()=>{calls++;return {a:1};})));assert.equal(calls,1);
    for(let i=0;i<READ_SCOPE_MAX_ENTRIES+5;i++)await scopedReportRead(identity,'entry',[i],async()=>i);
    let bypass=0;await scopedReportRead(identity,'overflow',[],async()=>++bypass);await scopedReportRead(identity,'overflow',[],async()=>++bypass);assert.equal(bypass,2,'bounded entry count');
  });
  await withReportReadScope(async()=>{let n=0;for(let i=0;i<2;i++)await scopedReportRead(identity,'large',[],async()=>{n++;return 'x'.repeat(9*1024*1024);});assert.equal(n,2,'oversized results bypass retained cache');});
  console.log('report read scope: exact financial parity, parallel dedupe, mutation/as-of/tenant isolation, write invalidation, transaction bypass, next-request freshness, failure retry and size/count bounds passed');
}finally{await closeDb();rmSync(root,{recursive:true,force:true});}
