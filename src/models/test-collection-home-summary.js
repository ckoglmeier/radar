import assert from 'node:assert/strict';
import {mkdtempSync,rmSync}from'node:fs';import{join}from'node:path';import{tmpdir}from'node:os';
import{withTenant,query,closeDb}from'../db/index.js';import{runMigrations}from'../db/migrate.js';import * as c from './collection.js';
const root=mkdtempSync(join(tmpdir(),'radar-collection-summary-'));
try{await withTenant(`file:${join(root,'db')}`,async()=>{
 await runMigrations({seedLegacyTheses:false});assert.equal(await c.collectionHomeSummary('2026'),null);
 const room=await c.ensureCollectionRoom();
 const stages=['owned','loaned','considering','sold'];
 for(let i=0;i<16;i++){
  const cells={name:`Synthetic ${i}`,stage:stages[i%4],archivedAt:i>7?'2026-02-01':null,notes:'searchable',purchase:{totalPaidCents:i%3===0?null:i*100,purchaseDate:i%5===0?null:i%2?'2025-02-01':'2026-02-01'},valuations:i%3?[{id:'old',basis:'market',amountCents:1,asOf:'2025-01-01'},{id:'new',supersedes:'old',basis:'market',lowCents:100,highCents:200,asOf:'2026-01-01'}]:[],history:[{private:'retained detail'}],analysis:{runs:[{id:'saved'}]},decisions:[{d:1}],loanHistory:[{l:1}],appliedOps:['op']};
  await query('INSERT INTO room_holdings(room_id,cells) VALUES($1,$2::jsonb)',[room.id,JSON.stringify(cells)]);
 }
 for(const year of ['2025','2026']){
  const items=await c.listCollectionItems({view:'all',archived:false});const value=await c.collectionValueSummary(),budget=await c.getCollectionBudget(year);const count=stage=>items.filter(i=>i.stage===stage).length;
  assert.deepEqual(await c.collectionHomeSummary(year),{held:count('owned')+count('loaned'),loaned:count('loaned'),considering:count('considering'),value,year,spentCents:budget.spentCents,budgetCents:budget.budgetCents});
 }
 const full=await c.listCollectionItems({archived:'any'}),compact=await c.listCollectionItems({archived:'any',compact:true});
 assert.deepEqual(compact,full.map(item=>{const{history,decisions,loanHistory,analysis,appliedOps,...rest}=item;return rest;}));
 assert.ok((await c.getCollectionItem(full[0].id)).history.length,'detail history preserved');
 await query("UPDATE room_holdings SET cells=jsonb_set(cells,'{stage}','\"considering\"'::jsonb)");
 assert.equal((await c.collectionHomeSummary('2026')).held,0,'next read fresh');
});console.log('collection summary: empty, dates/missing values/archived/sold/superseded ranges exact parity, compact list, full detail, next-read freshness passed');}finally{await closeDb();rmSync(root,{recursive:true,force:true});}
