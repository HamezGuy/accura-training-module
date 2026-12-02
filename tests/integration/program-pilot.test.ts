import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,unlink,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as authority from '../../src/services/training-authority.service';
import {HttpTrainingDraftModel,productionAuthoring,type AuthoringRuntime} from '../../src/services/training-authoring';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import type {PGlite,Transaction} from '@electric-sql/pglite';
import {AccuraAuthClient} from '@accura-trial/auth-core';
import {camelizeRows,transaction,type TransactionClient} from '../../src/config/database';
import {coursesWithoutCompletion,importSeedCatalog,readSeedCatalog} from '../../src/seed/import-catalog';
import {runMigrations} from '../../src/config/migrations';
import {createTrainingRoutes} from '../../src/routes/training.routes';
import {productionProgram} from '../../src/routes/training-program.routes';
import {errorHandler} from '../../src/middleware/errorHandler.middleware';
import {trainingEvidenceHash as hash} from '../../src/services/audit.service';
import {IntrospectedProgramIdentity,bindProgramDatabase,postgresPeople,programPolicy,programScope,type ProgramPolicy} from '../../src/services/training-program';
import {installPortableReleases,portableContentDigest,type PortableRelease} from '../../src/services/training-portable-releases';
import {sourceSha} from '../../src/services/training-source-rights';
import {gradeAssessment,verifyAssessmentRows,sealAssessment,assessmentContentHash,assessmentReference,assessmentRequestHash,type AssessmentHistoryRow,type AssessmentSnapshot} from '../../src/services/training-assessment-evidence';
import type {TrainingRecord} from '../../src/types/training.types';
import {notifyProgramRenewals} from '../../src/services/training-program-renewals';
import {trainingAssessmentScore} from '@accura-trial/shared-types/training-assessment';
import {readCertificate} from '../../src/services/certificate.service';
import type {ExternalCreditObservation} from '../../src/services/training-program-credits';

jest.mock('../../src/config/environment',()=>({config:{nodeEnv:'test',logging:{level:'error'},database:{},training:{certificateValidityDays:365},authority:{baseUrl:'https://native.example.test',timeoutMs:1000}}}));
jest.setTimeout(90000);
// Load the embedded engine in Node's native module context so its WASM loader can use dynamic imports on Jest 29.
const {PGlite:EmbeddedPostgres}=process.getBuiltinModule('node:module').createRequire(__filename)('@electric-sql/pglite') as typeof import('@electric-sql/pglite');
const mockSession=new AsyncLocalStorage<PGlite>();
function mockClient(engine:Pick<Transaction,'query'>):TransactionClient{
  async function query<T>(sql:string,args:unknown[]=[]){
    const result=await engine.query<Record<string,unknown>>(sql,args);
    // pg normally creates Date objects in the application's realm. PGlite runs in Node's outer WASM context.
    const rows=camelizeRows<T>(result.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>
      [k,Object.prototype.toString.call(v)==='[object Date]'?new Date((v as Date).getTime()):v]))));
    return {rows,rowCount:result.affectedRows??rows.length};
  }
  return {query,async queryOne<T>(sql:string,args?:unknown[]){return (await query<T>(sql,args)).rows[0]??null;}};
}
jest.mock('../../src/config/database',()=>{
  const real=jest.requireActual<typeof import('../../src/config/database')>('../../src/config/database');
  const db=()=>mockSession.getStore()!;
  return {...real,query:(sql:string,args?:unknown[])=>mockClient(db()).query(sql,args),queryOne:(sql:string,args?:unknown[])=>mockClient(db()).queryOne(sql,args),
    transaction:<T>(fn:(client:TransactionClient)=>Promise<T>)=>db().transaction(tx=>fn(mockClient(tx)))};
});

const original='Synthetic SOP. Compare the suggestion against the approved source. Reject unsupported claims and document why.';
const base:PortableRelease={schemaVersion:'training-portable-release/1',courseCode:'SOURCE-REVIEW',courseName:'Review an unsupported suggestion',description:'Synthetic qualification',
  version:'1',locale:'en',provider:'Synthetic author',license:'Synthetic fixture permission',attribution:'Qualification fixture',accessibility:'Full text transcript',
  author:'synthetic-author',reviewer:'independent-synthetic-reviewer',approvalRef:'fixture-review-1',approvedAt:'2026-01-01T00:00:00Z',expiresAt:null,
  allowedPrograms:['edc','workshop'],rights:{host:true,redistribute:true},text:original,sha256:sourceSha(original),
  questions:[{questionText:'Which source controls this synthetic task?',questionType:'multiple_choice',explanation:'Use the approved source.',
    options:[{text:'The approved source',isCorrect:true},{text:'The suggestion',isCorrect:false}]}]};
const sop={...base,courseCode:'SOP-READ',questions:[]},task={...base,courseCode:'OBSERVED',questions:[]},
  linked={...base,courseCode:'LINKED',linkOut:'https://example.test/external-course',questions:[]};
const all=[base,sop,task,linked];
function policy(mode:'edc'|'introspection'):ProgramPolicy{
 const native=mode==='edc';const learner=native?'coordinator':'trainee',reviewer=native?'monitor':'assessor';
 return programPolicy(JSON.stringify({mode,programId:native?'edc':'workshop',tenantId:native?'edc-tenant':'shop-tenant',hostId:native?'edc-host':'workshop-host',
   issuer:native?'native-idp':'workshop-idp',audience:'training',introspectionUrl:'https://identity.example.test/introspect',membersUrl:'https://identity.example.test/member',policyVersion:'synthetic/1',
   roles:[learner,reviewer],courses:all.map((r,i)=>({courseCode:r.courseCode,contentRevision:2+r.questions.length,version:r.version,roles:[learner],duties:[native?'edc-review':'shop-review'],
     prerequisites:i===2?['SOP-READ']:[],contentHash:portableContentDigest(r),releaseHash:hash(r),passingScore:native?80:95,validityPeriodDays:native?365:30,renewalNoticeDays:30,locale:'en',
     completionKind:['quiz','acknowledgement','observed_practical','external'][i],...i===2?{assessorRoles:[reviewer],rubric:[{id:'reject',label:'Reject unsupported advice and give a source-based reason'}]}:{}})),
   externalCredits:{issuer:'education-provider',endpoint:'https://credit.example.test/read',maxObservationAgeSeconds:300,reviewerRoles:[reviewer],equivalents:[{externalCourse:'EXT',externalVersion:'1',courseCode:'LINKED'}]}}));
}
const databases:PGlite[]=[];
async function appFor(p:ProgramPolicy,db:PGlite,authoring?:AuthoringRuntime){
 const runtime=productionProgram(p);let active=true;
 const upstream=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockImplementation(async(_url,options)=>{
   const token=(options!.body as URLSearchParams).get('token');
   return Response.json({active,iss:p.issuer,aud:p.audience,tenant:p.tenantId,host:p.hostId,program:p.programId,sub:token==='staff'?'staff':'7',
     role:token==='staff'?'assessor':'trainee',exp:Math.floor(Date.now()/1000)+300});
 });
 runtime.identity=new IntrospectedProgramIdentity(p,()=>'synthetic-client',upstream);
 const member=jest.fn<ReturnType<typeof runtime.members.role>,Parameters<typeof runtime.members.role>>().mockResolvedValue('trainee');runtime.members={role:member};
 let credit:ExternalCreditObservation={schemaVersion:'training-external-credit-observation/1',issuer:'education-provider',externalId:'C1',sequence:1,
   programId:p.programId,tenantId:p.tenantId,hostId:p.hostId,subject:'7',course:'EXT',version:'1',disposition:'accepted',achievedAt:new Date(Date.now()-86400000).toISOString(),expiresAt:null,observedAt:new Date().toISOString()};
 runtime.credits={read:async()=>credit};
 await mockSession.run(db,()=>runMigrations(async tx=>{await bindProgramDatabase(tx,p);await installPortableReleases(tx,p,{read:async()=>all});}));
 const app=express();app.use(express.json());app.use((_req,_res,next)=>mockSession.run(db,next));app.use('/api/training',createTrainingRoutes(runtime,authoring));app.use(errorHandler);
 return {http:request(app),suspend:()=>{active=false;},resume:()=>{active=true;},member,upstream,revoke:()=>{credit={...credit,sequence:2,disposition:'revoked'};}};
}
beforeAll(()=>{
 jest.spyOn(AccuraAuthClient.prototype,'verify').mockImplementation(async token=>({httpStatus:200,success:true,data:{userId:(jwt.decode(token) as {userId:number}).userId,username:'synthetic',email:'fixture@example.test',role:'coordinator',
   userType:'user',studyIds:[7],organizationIds:[1]}} as Awaited<ReturnType<AccuraAuthClient['verify']>>));
});
afterAll(async()=>{jest.restoreAllMocks();await Promise.all(databases.map(db=>db.close()));});
test('two public hosts retain the same course with distinct people, scoped policies, assessments, independent observations, credit replay and revocation',async()=>{
 const nativeDb=new EmbeddedPostgres(),shopDb=new EmbeddedPostgres();databases.push(nativeDb,shopDb);
 const native=await appFor(policy('edc'),nativeDb),work=await appFor(policy('introspection'),shopDb);
 const edc='Bearer '+jwt.sign({userId:7},'fixture-only'),learner='Bearer learner',staff='Bearer staff',root='/api/training';
 const get=(api:typeof work,path:string,token:string)=>api.http.get(root+path).set('Authorization',token);
 const post=(api:typeof work,path:string,token:string,body:object)=>api.http.post(root+path).set('Authorization',token).send(body);
 const n=(await get(native,'/program/self',edc).expect(200)).body.data;
 const s=(await get(work,'/program/self?userId=99&tenant=other',learner).expect(200)).body.data;
 expect(s.subject).toBe(n.subject);expect(s.personId).not.toBe(n.personId);
 // N-02: the EDC host's surrogate is its verified native user ID; the other host's is drawn by its own installation once
 // and reused. Each surrogate is installation-local, so the same subject or integer on two hosts never merges people.
 expect(n.learnerId).toBe(7);expect(Number.isSafeInteger(s.learnerId)).toBe(true);expect(s.personId).toMatch(/^[a-f0-9-]{36}$/);
 expect((await get(work,'/program/self',learner).expect(200)).body.data).toMatchObject({learnerId:s.learnerId,personId:s.personId});
 await expect(mockSession.run(shopDb,()=>postgresPeople.resolve(policy('introspection'),'7',7))).rejects.toMatchObject({code:'TRAINING_IDENTITY_CONFLICT'});
 await expect(mockSession.run(nativeDb,()=>postgresPeople.resolve(policy('edc'),'7'))).rejects.toMatchObject({code:'TRAINING_IDENTITY_CONFLICT'});
 await expect(mockSession.run(nativeDb,()=>postgresPeople.resolve(policy('edc'),'8',7))).rejects.toMatchObject({code:'TRAINING_IDENTITY_CONFLICT'});
 const items=async(api:typeof work,token:string)=>(await get(api,'/program/curriculum',token).expect(200)).body.data.items as Array<{courseId:number;contentHash:string;passingScore:number;validityPeriodDays:number;availability:string;credit:string;linkOut?:string}>;
 const nativeItems=await items(native,edc),shopItems=await items(work,learner);
 expect(nativeItems[0].contentHash).toBe(shopItems[0].contentHash);expect(nativeItems[0].passingScore).toBe(80);expect(shopItems[0].passingScore).toBe(95);
 expect(shopItems[0].validityPeriodDays).toBe(30);expect(shopItems[2].availability).toBe('prerequisite_pending');expect(shopItems[3].linkOut).toBe(linked.linkOut);
 const quiz=shopItems[0].courseId,ack=shopItems[1].courseId,obs=shopItems[2].courseId;
 const assessorCatalog=(await get(work,'/program/curriculum',staff).expect(200)).body.data.items;
 expect(assessorCatalog).toHaveLength(1);expect(assessorCatalog[0]).toMatchObject({courseId:obs,assessorRoles:['assessor'],roles:['trainee'],availability:'available',credit:'unconfirmed'});
 await get(work,'/courses/'+obs+'/content',staff).expect(200);await get(work,'/program/courses/'+obs+'/progress',staff).expect(200);
 await post(work,'/program/courses/'+obs+'/progress',staff,{contentRevision:2,idempotencyKey:randomUUID(),slideIndex:0}).expect(403);
 const content=(await get(work,'/courses/'+quiz+'/content',learner).expect(200)).body.data;
 expect(content.slides[0].content).toContain(base.attribution);expect(JSON.stringify(content.questions)).not.toContain('isCorrect');
 const started=(await post(work,'/start/'+quiz,learner,{contentRevision:3}).expect(200)).body.data;
 const answer={contentRevision:3,recordId:started.id,cycleId:started.assessmentCycleId,requestId:randomUUID(),answers:[{questionId:content.questions[0].id,selectedOptions:[0]}]};
 const graded=(await post(work,'/submit-quiz/'+quiz,learner,answer).expect(r=>{if(!r.ok)throw Error(JSON.stringify(r.body));})).body.data;expect(graded.passed).toBe(true);
 expect((await post(work,'/submit-quiz/'+quiz,learner,answer).expect(200)).body.data.replayed).toBe(true);
 // T-13: record and history reads are bounded, stable pages on the real engine; snapshots never leave the store.
 const firstHistory=(await get(work,'/my-record-history?limit=1',learner).expect(200)).body;
 expect(firstHistory.data).toHaveLength(1);expect(firstHistory.page).toMatchObject({limit:1,complete:false});expect(firstHistory.data[0].record).not.toHaveProperty('contentSnapshot');
 const restHistory=(await get(work,'/my-record-history?limit=500&after='+firstHistory.page.next,learner).expect(200)).body;
 expect(restHistory.page).toEqual({limit:500,next:null,complete:true});
 expect([...firstHistory.data,...restHistory.data].map((row:{historyId:string})=>Number(row.historyId))).toEqual([2,1]);
 const records=(await get(work,'/my-records',learner).expect(200)).body;
 expect(records.page).toEqual({limit:200,next:null,complete:true});expect(records.data[0]).toMatchObject({courseId:quiz,status:'completed'});
 // T-14: the pass issued an append-only certificate document under this installation's identity; its number verifies it.
 const certificateNumber=records.data[0].certificateNumber;
 const verified=await mockSession.run(shopDb,()=>readCertificate({actorUserId:s.learnerId,accessToken:''},certificateNumber));
 expect(verified).toMatchObject({status:'valid',document:{certificateNumber,learnerId:s.learnerId,issuer:{programId:'workshop',hostId:'workshop-host'},
   course:{courseId:quiz,contentRevision:3},assessment:{receiptId:graded.receipt.id,receiptHash:graded.receipt.hash,passingScore:95}}});
 expect(JSON.stringify(verified)).not.toContain('selectedOptions');
 await expect(shopDb.query("UPDATE acc_training_certificates SET document_hash=repeat('0',64)")).rejects.toThrow('append-only');
 // A number already held is refused by the issuing insert, so the attempt draws a fresh one instead of failing.
 const held=await shopDb.query<{certificate_number:string}>('SELECT certificate_number FROM acc_training_certificates');
 expect(held.rows.map(row=>row.certificate_number)).toEqual([certificateNumber]);
 expect((await items(work,learner))[0].credit).toBe('recorded');expect((await items(native,edc))[0].credit).toBe('unconfirmed');
 const ackPath='/program/courses/'+ack, taskPath='/program/courses/'+obs;
 const ackBody={contentRevision:2,idempotencyKey:randomUUID(),reason:'Read synthetic procedure'};
 await post(work,ackPath+'/acknowledge',learner,ackBody).expect(409);
 await post(work,ackPath+'/progress',learner,{contentRevision:2,idempotencyKey:randomUUID(),slideIndex:0}).expect(200);
 expect((await get(work,ackPath+'/progress',learner).expect(200)).body.data.slideIndex).toBe(0);
 await post(work,ackPath+'/acknowledge',learner,ackBody).expect(200);expect((await post(work,ackPath+'/acknowledge',learner,ackBody)).body.data.replayed).toBe(true);
 await post(work,ackPath+'/acknowledge',learner,{...ackBody,reason:'changed'}).expect(409);
 await post(work,'/start/'+ack,learner,{contentRevision:2}).expect(409);
 const observation={contentRevision:2,idempotencyKey:randomUUID(),personId:s.personId,reason:'The learner rejected the unsupported answer and cited the controlled instruction.',criteria:[{id:'reject',met:true}]};
 await post(work,taskPath+'/observe',learner,observation).expect(403);
 await post(work,taskPath+'/observe',staff,{...observation,criteria:[{id:'reject',met:false}]}).expect(200);
 expect((await get(work,taskPath+'/progress',learner)).body.data.competence).toBe('remediation');
 await post(work,taskPath+'/observe',staff,{...observation,idempotencyKey:randomUUID()}).expect(200);
 expect((await get(work,taskPath+'/progress',learner)).body.data.competence).toBe('recorded');expect(work.member).toHaveBeenCalled();
 const ext={courseCode:'LINKED',externalId:'C1',reason:'Verified issuer and equivalence'};
 await post(work,'/program/credits/observe',learner,ext).expect(403);
 await post(work,'/program/credits/observe',staff,ext).expect(200);expect((await post(work,'/program/credits/observe',staff,ext)).body.data.replayed).toBe(true);
 expect((await items(work,learner))[3].credit).toBe('recorded');work.revoke();await post(work,'/program/credits/observe',staff,ext).expect(200);
 expect((await items(work,learner))[3].credit).toBe('unconfirmed');
 const feed=(await get(work,'/program/status-events',learner).expect(200)).body.data;
 expect(feed.items.map((e:{kind:string})=>e.kind)).toEqual(['assessment_completed','acknowledged','competence_remediation','competence_recorded','external_credit_accepted','external_credit_revoked']);
 expect((await get(work,'/program/status-events?after='+feed.next,learner)).body.data.items).toHaveLength(0);
 expect((await get(work,'/program/status-events',staff)).body.data.items).toHaveLength(0);
 const shopPolicy=policy('introspection');await mockSession.run(shopDb,()=>notifyProgramRenewals(shopPolicy));await mockSession.run(shopDb,()=>notifyProgramRenewals(shopPolicy));
 const notices=(await get(work,'/program/status-events?after='+feed.next,learner).expect(200)).body.data.items;
 expect(notices.map((n:{kind:string})=>n.kind)).toEqual(['renewal_due','renewal_due','renewal_due']);
 expect((await shopDb.query<{assessment:{grader:string}}>("SELECT assessment FROM acc_training_record_history WHERE event_kind='quiz_attempt'")).rows[0].assessment.grader).toBe('exact-option-set/2');
 const previousCalls=work.upstream.mock.calls.length;
 expect((await post(work,'/attest/1',learner,{signatureReceipt:{signaturePassword:'synthetic'}}).expect(400)).body.code).toBe('TRAINING_CREDENTIALS_REFUSED');
 expect(work.upstream).toHaveBeenCalledTimes(previousCalls);
 await post(work,'/impact-plans',staff,{}).expect(404);work.suspend();await get(work,'/program/self',learner).expect(403);
 await expect(shopDb.transaction(tx=>bindProgramDatabase(mockClient(tx),policy('edc')))).rejects.toThrow('different program');
 await expect(shopDb.transaction(tx=>bindProgramDatabase(mockClient(tx),{...shopPolicy,roles:[...shopPolicy.roles,'new-role']}))).rejects.toThrow('new version');
 const nextPolicy={...shopPolicy,supersedes:shopPolicy.policyVersion,policyVersion:'synthetic/2'};
 await shopDb.transaction(tx=>bindProgramDatabase(mockClient(tx),nextPolicy));work.resume();
 expect((await get(work,'/program/self',learner).expect(409)).body.code).toBe('TRAINING_PROGRAM_CHANGED');
 await expect(shopDb.transaction(tx=>bindProgramDatabase(mockClient(tx),shopPolicy))).rejects.toThrow('new version');
 expect((await shopDb.query('SELECT count(*)::int AS total FROM acc_training_record_history')).rows).toEqual([{total:2}]);
 // L-08: a course threshold outside 1 to 100 is refused by the database on every new or changed row.
 for(const passingScore of [0,101])await expect(shopDb.query('UPDATE acc_training_courses SET passing_score=$1 WHERE id=$2',[passingScore,quiz])).rejects.toThrow('passing_score_range');
});
test('new grades round half-points exactly; historical evidence retains its original evaluator',()=>{
 const make=(total:number,correct:number,passingScore:number)=>{
   const definition={id:1,courseId:1,questionText:'Synthetic',questionType:'multiple_choice' as const,options:base.questions[0].options,explanation:null,orderIndex:0};
   const questions=Array.from({length:total},(_,i)=>({...definition,id:i+1}));
   const snapshot:AssessmentSnapshot={course:{id:1,courseCode:'synthetic',courseName:'Versioned score',description:null,version:'1',contentRevision:1,
     durationMinutes:null,passingScore,validityPeriodDays:30,requiredForRoles:[],regulatoryReference:null,active:true,createdBy:null,createdAt:'2025-01-01',updatedAt:'2025-01-01'},slides:[],questions};
   return {snapshot,answers:questions.slice(0,correct).map(q=>({questionId:q.id,selectedOptions:[0]}))};
 };
 const half=make(40,23,58);expect(gradeAssessment(half.snapshot,half.answers).result).toMatchObject({score:58,passed:true});
 expect(gradeAssessment(half.snapshot,half.answers,'exact-option-set/1').result).toMatchObject({score:57,passed:false});
 const boundary=make(200,159,80);expect(gradeAssessment(boundary.snapshot,boundary.answers).result).toMatchObject({score:80,passed:true});
 // T-10: the released v2 grader is pinned in this service; today it agrees with the installed contract's rule at every
 // count, and an unknown grader version is refused rather than regraded with today's rule.
 for(let total=1;total<=60;total++)for(let correct=0;correct<=total;correct++){
   const scored=make(total,correct,50);
   if(gradeAssessment(scored.snapshot,scored.answers).result.score!==trainingAssessmentScore(correct,total))throw Error(`Pinned grader differs at ${correct}/${total}`);
 }
 expect(()=>gradeAssessment(half.snapshot,half.answers,'exact-option-set/3' as 'exact-option-set/2')).toThrow('Unknown retained assessment grader');
 const cycleId=randomUUID(),requestId=randomUUID(),recordId=9;
 const start:TrainingRecord={id:recordId,userId:7,courseId:1,status:'in_progress',courseVersion:'1',contentRevision:1,assessmentCycleId:cycleId,assessmentReceipt:null,
   startedAt:'2025-01-02T00:00:00Z',completedAt:null,score:null,attempts:0,certificateNumber:null,expirationDate:null,verifiedAt:null,verifiedBy:null,notes:null,contentSnapshot:half.snapshot};
 const legacy=gradeAssessment(half.snapshot,half.answers,'exact-option-set/1');
 const receipt=sealAssessment({schemaVersion:'training-assessment/1',grader:'exact-option-set/1',id:randomUUID(),actorUserId:7,recordId,courseId:1,cycleId,attemptNumber:1,requestId,
   requestHash:assessmentRequestHash(7,1,1,{recordId,cycleId,requestId},half.answers),contentRevision:1,courseVersion:'1',contentHash:assessmentContentHash(half.snapshot),
   startedAt:start.startedAt!,assessedAt:'2025-01-02T00:30:00Z',answers:half.answers,...legacy,materialProof:null,assignments:[],authorityFingerprint:'sha256:'+'a'.repeat(64)});
 const after={...start,attempts:1,score:57,assessmentReceipt:assessmentReference(receipt)};
 const event={recordId,userId:7,courseId:1,assessmentCycleId:cycleId};
 const rows:AssessmentHistoryRow[]=[{...event,eventKind:'cycle_started',assessment:null,requestKey:null,requestHash:null,recordSnapshot:start},
   {...event,eventKind:'quiz_attempt',assessment:receipt,requestKey:requestId,requestHash:receipt.requestHash,recordSnapshot:after}];
 expect(()=>verifyAssessmentRows(rows,after)).not.toThrow();
 const {hash:_oldHash,...originalReceipt}=receipt;
 const forged=sealAssessment({...originalReceipt,grader:'exact-option-set/2'});expect(()=>verifyAssessmentRows([rows[0],{...rows[1],assessment:forged}],after)).toThrow();
});
test('a rights-cleared AI draft is retained once, corrected, independently reviewed and published; provider outage preserves playback and withdrawal blocks it',async()=>{
 const p=policy('edc'),scope=programScope(p),db=new EmbeddedPostgres();databases.push(db);
 const dir=await mkdtemp(join(tmpdir(),'training-rights-test-')),catalog=join(dir,'approved.json');
 const savedPolicy=process.env.TRAINING_PROGRAM_POLICY,savedCatalog=process.env.TRAINING_AUTHORIZED_SOURCE_CATALOG;
 const fileId=randomUUID(),text='Approved synthetic procedure.\nCompare the evidence with the suggestion.',objective='Reject unsupported suggestions';
 const entry={...base,fileId,text,sha256:sourceSha(text),scope,studyId:4,objectives:[objective],models:['approved/synthetic-model'],
   purposes:['host','adapt','model'],withdrawn:false};
 const source={scope:{studyId:4},armIds:[],originals:[{kind:'duty' as const,fileId,sha256:entry.sha256}],sourceHash:'1'.repeat(64)};
 const material={courseCode:'AI-SCOPED',courseName:'Ground decisions in reviewed evidence',description:'Synthetic reviewed exercise',version:'1',passingScore:80,
   durationMinutes:10,validityPeriodDays:30,active:true,intendedUse:'synthetic_qualification',lessons:[{title:'Review',text:'Compare source and suggestion.',citations:[{fileId,locator:'line 2'}]}],questions:base.questions};
 const modelHttp=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockResolvedValue(Response.json({}));
 const model=new HttpTrainingDraftModel(()=>({provider:'approved',model:'synthetic-model',endpoint:'https://model.example.test',token:'synthetic'}),modelHttp);
 const observe=jest.spyOn(authority,'observeMaterialSource').mockImplementation(async(_ctx,s)=>({source:{...s,sourceHash:s.sourceHash!},authorityHash:'sha256:'+'7'.repeat(64)}));
 const manager=jest.spyOn(authority,'inspectImpactSource').mockResolvedValue({} as Awaited<ReturnType<typeof authority.inspectImpactSource>>);
 try{
  process.env.TRAINING_PROGRAM_POLICY=JSON.stringify(p);process.env.TRAINING_AUTHORIZED_SOURCE_CATALOG=catalog;
  await writeFile(catalog,JSON.stringify([entry]));
  const runtime:AuthoringRuntime={...productionAuthoring(p),model,observe:authority.observeMaterialSource};
  const {http}=await appFor(p,db,runtime);
  const send=(path:string,id:number,body:unknown)=>http.post('/api/training'+path).set('Authorization','Bearer '+jwt.sign({userId:id},'synthetic')).send(body as object);
  const input={schemaVersion:'training-authoring-request/1',idempotencyKey:randomUUID(),courseId:null,expectedDraftId:null,expectedContentRevision:0,
    source,reason:'Synthetic training draft',locale:'en',objective};
  const deniedSources = [
    { ...entry, purposes: ['host', 'adapt'] },
    { ...entry, models: ['approved/other-model'] },
    { ...entry, scope: { ...scope, tenantId: 'other-tenant' } },
    { ...entry, sha256: sourceSha('changed synthetic bytes') },
    { ...entry, withdrawn: true },
  ];
  for (const denied of deniedSources) {
    await writeFile(catalog, JSON.stringify([denied]));
    const result = await send('/material-drafts/assist', 7, input).expect(409);
    expect(result.body.code).toBe('TRAINING_RIGHTS_UNAVAILABLE');
    expect(modelHttp).not.toHaveBeenCalled();
  }
  await writeFile(catalog, JSON.stringify([entry]));
  await send('/material-drafts/assist',7,{...input,objective:'Unapproved free text'}).expect(409);expect(modelHttp).not.toHaveBeenCalled();
  modelHttp.mockImplementation(async()=>Response.json({schemaVersion:'training-model-draft-result/1',status:'draft',provider:'approved',model:'synthetic-model',material}));
  const first=(await send('/material-drafts/assist',7,input).expect(201)).body.data;
  expect(first.status).toBe('draft');expect(first.request.provenance).toMatchObject({model:'synthetic-model',outputHash:hash(material),requestHash:hash(input),sources:[{fileId,sha256:entry.sha256}]});
  expect((await send('/material-drafts/assist',7,input).expect(201)).body.data.id).toBe(first.id);expect(modelHttp).toHaveBeenCalledTimes(1);
  expect(String(modelHttp.mock.calls[0][1]?.body)).not.toContain('Synthetic training draft');
  await send('/material-drafts/assist',7,{...input,reason:'Different operation'}).expect(409);
  const rejection = { expectedRevision: 1, requestHash: first.requestHash, accepted: false,
    reason: 'The draft omitted the source instruction needed to reject the suggestion.' };
  const rejected = await send('/material-drafts/' + first.id + '/review', 8, rejection).expect(200);
  expect(rejected.body.data).toMatchObject({ status: 'rejected', reviewedBy: 8, reviewReason: rejection.reason });
  await send('/material-drafts/' + first.id + '/publish', 7, { expectedRevision: 2, requestHash: first.requestHash }).expect(409);
  const correction={...first.request,courseId:first.courseId,expectedContentRevision:1,expectedDraftId:first.id,idempotencyKey:randomUUID(),material:{...material,courseName:'Reviewed correction'}};
  delete correction.provenance;const corrected=(await send('/material-drafts',7,correction).expect(201)).body.data;
  expect(corrected.request.provenance.correctedFrom.draftId).toBe(first.id);expect(corrected.request.provenance.outputHash).toBe(hash(correction.material));
  const decision={expectedRevision:1,requestHash:corrected.requestHash,accepted:true,reason:'Synthetic independent source and rationale review'};
  await send('/material-drafts/'+corrected.id+'/review',7,decision).expect(403);
  await send('/material-drafts/'+corrected.id+'/review',8,decision).expect(200);
  const publication=(await send('/material-drafts/'+corrected.id+'/publish',7,{expectedRevision:2,requestHash:corrected.requestHash}).expect(200)).body.data;
  expect(publication.publication.authorUserId).toBe(7);expect(publication.publication.reviewerUserId).toBe(8);
  modelHttp.mockRejectedValue(Error('synthetic outage'));
  const content=()=>http.get('/api/training/courses/'+first.courseId+'/content').set('Authorization','Bearer '+jwt.sign({userId:7},'synthetic'));
  expect((await content().expect(200)).body.data.slides[0].content).toContain(entry.attribution);
  expect((await send('/material-drafts/assist',7,{...input,idempotencyKey:randomUUID()}).expect(503)).body.code).toBe('TRAINING_AUTHORING_UNAVAILABLE');
  await writeFile(catalog,JSON.stringify([{...entry,withdrawn:true}]));
  expect((await content().expect(409)).body.code).toBe('TRAINING_RIGHTS_UNAVAILABLE');
  const forged={...input,idempotencyKey:randomUUID(),provenance:first.request.provenance};await send('/material-drafts/assist',7,forged).expect(400);
  expect((await db.query('SELECT count(*)::int AS total FROM acc_training_material_drafts')).rows).toEqual([{total:2}]);
  // T-10: a retained draft is read with the reader of its own version. A /1 draft stays readable; a draft retained
  // under a version this release does not know is an explicit integrity refusal, never re-validated by today's rules.
  const read=(id:string)=>http.get('/api/training/material-drafts/'+id).set('Authorization','Bearer '+jwt.sign({userId:7},'synthetic'));
  expect((await read(first.id).expect(200)).body.data.requestHash).toBe(first.requestHash);
  const future={...first.request,schemaVersion:'training-material-draft/9',idempotencyKey:randomUUID()},futureId=randomUUID();
  await db.query(`INSERT INTO acc_training_material_drafts(id,course_id,created_by,idempotency_key,request,request_hash,author_authority_hash,status)
    VALUES($1,$2,7,$3,$4::jsonb,$5,$6,'draft')`,[futureId,first.courseId,future.idempotencyKey,JSON.stringify(future),hash(future),'sha256:'+'7'.repeat(64)]);
  expect((await read(futureId).expect(409)).body.message).toContain('unknown or unsupported version');
 }finally{
  observe.mockRestore();manager.mockRestore();if(savedPolicy===undefined)delete process.env.TRAINING_PROGRAM_POLICY;else process.env.TRAINING_PROGRAM_POLICY=savedPolicy;
  if(savedCatalog===undefined)delete process.env.TRAINING_AUTHORIZED_SOURCE_CATALOG;else process.env.TRAINING_AUTHORIZED_SOURCE_CATALOG=savedCatalog;
  await unlink(catalog).catch(()=>undefined);await rmdir(dir);
 }
});
test('the seed catalog imports atomically and inactive, changes nothing on a rerun and reports courses without completion (T-16)',async()=>{
 const db=new EmbeddedPostgres(),interrupted=new EmbeddedPostgres();databases.push(db,interrupted);
 for(const engine of [db,interrupted])await mockSession.run(engine,()=>runMigrations());
 // A published course with a catalog code is retained exactly as it is.
 await db.query("INSERT INTO acc_training_courses(course_code,course_name,version,passing_score,required_for_roles,active) VALUES('GCP-101','Retained published course','9',90,'[]'::jsonb,true)");
 const catalog=readSeedCatalog();expect(catalog.courses).toHaveLength(18);
 const first=await mockSession.run(db,()=>transaction(tx=>importSeedCatalog(tx,catalog)));
 expect(first.created).toHaveLength(17);expect(first.retained).toEqual(['GCP-101']);
 const second=await mockSession.run(db,()=>transaction(tx=>importSeedCatalog(tx,catalog)));
 expect(second).toEqual({catalogHash:first.catalogHash,created:[],retained:catalog.courses.map(course=>course.courseCode)});
 const courses=(await db.query<{course_code:string;course_name:string;active:boolean}>('SELECT course_code,course_name,active FROM acc_training_courses ORDER BY course_code')).rows;
 expect(courses).toHaveLength(18);expect(courses.filter(course=>course.active).map(course=>course.course_code)).toEqual(['GCP-101']);
 expect(courses.find(course=>course.course_code==='GCP-101')!.course_name).toBe('Retained published course');
 expect((await db.query('SELECT count(*)::int AS total FROM acc_training_slides UNION ALL SELECT count(*)::int FROM acc_training_questions')).rows).toEqual([{total:0},{total:0}]);
 // The only active course has no completion mode, and the census says so.
 expect(await mockSession.run(db,()=>transaction(tx=>coursesWithoutCompletion(tx)))).toEqual(['GCP-101']);
 // An import interrupted before commit leaves the prior state.
 await expect(mockSession.run(interrupted,()=>transaction(async tx=>{await importSeedCatalog(tx,catalog);throw Error('interrupted');}))).rejects.toThrow('interrupted');
 expect((await interrupted.query('SELECT count(*)::int AS total FROM acc_training_courses')).rows).toEqual([{total:0}]);
});
test('concurrent identical and conflicting submissions leave one durable attempt per key; a failure after grading rolls back whole (L-03)',async()=>{
 // Engine: PGlite 0.6.1, the real migrations. It runs one session and serializes transactions, so concurrent HTTP
 // requests interleave at transaction boundaries only: this proves idempotency and atomicity, not row-lock contention.
 const db=new EmbeddedPostgres();databases.push(db);
 const api=await appFor(policy('introspection'),db),learner='Bearer learner',root='/api/training';
 const quiz=(await api.http.get(root+'/program/curriculum').set('Authorization',learner).expect(200)).body.data.items[0].courseId;
 const content=(await api.http.get(root+'/courses/'+quiz+'/content').set('Authorization',learner).expect(200)).body.data;
 const started=(await api.http.post(root+'/start/'+quiz).set('Authorization',learner).send({contentRevision:3}).expect(200)).body.data;
 const body=(requestId:string,option:number)=>({contentRevision:3,recordId:started.id,cycleId:started.assessmentCycleId,requestId,
   answers:[{questionId:content.questions[0].id,selectedOptions:[option]}]});
 const submit=(value:object)=>api.http.post(root+'/submit-quiz/'+quiz).set('Authorization',learner).send(value);
 const durable=async()=>(await db.query<{attempts:number;certificates:number;audits:number}>(`SELECT
   (SELECT count(*)::int FROM acc_training_record_history WHERE event_kind='quiz_attempt') AS attempts,
   (SELECT count(*)::int FROM acc_training_certificates) AS certificates,
   (SELECT count(*)::int FROM acc_training_audit_log WHERE action IN('quiz_passed','quiz_failed')) AS audits`)).rows[0];
 // A failure after grading (the attempt's audit row is refused) leaves no attempt, certificate or record change.
 await db.exec(`CREATE FUNCTION l03_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit outage'; END $$;
   CREATE TRIGGER l03_refuse BEFORE INSERT ON acc_training_audit_log FOR EACH ROW EXECUTE FUNCTION l03_refuse()`);
 const failedKey=randomUUID();
 await submit(body(failedKey,0)).expect(500);
 expect(await durable()).toEqual({attempts:0,certificates:0,audits:0});
 expect((await db.query('SELECT status,attempts,certificate_number FROM acc_training_records WHERE id=$1',[started.id])).rows)
   .toEqual([{status:'in_progress',attempts:0,certificate_number:null}]);
 await db.exec('DROP TRIGGER l03_refuse ON acc_training_audit_log');
 // Two identical requests at once: one records, the other replays it.
 const same=randomUUID();
 const twins=await Promise.all([submit(body(same,1)),submit(body(same,1))]);
 expect(twins.map(r=>r.status)).toEqual([200,200]);expect(twins.map(r=>r.body.data.replayed).sort()).toEqual([false,true]);
 expect(twins[0].body.data.receipt).toEqual(twins[1].body.data.receipt);
 // The same key with different answers at once: one is recorded, the other refused.
 const conflict=randomUUID();
 const rivals=await Promise.all([submit(body(conflict,1)),submit(body(conflict,0))]);
 expect(rivals.map(r=>r.status).sort()).toEqual([200,409]);
 const passWon=rivals.some(r=>r.status===200&&r.body.data.passed);
 expect(await durable()).toEqual({attempts:2,certificates:passWon?1:0,audits:2});
 // The rolled-back key left nothing to replay: it records afresh, or is refused because a pass already completed the cycle.
 const retried=await submit(body(failedKey,0));
 expect([retried.status,retried.body.data?.replayed]).toEqual(passWon?[409,undefined]:[200,false]);
});
