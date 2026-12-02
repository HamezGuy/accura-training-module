import {randomUUID} from 'node:crypto';
import {isTrainingProgramPrincipal} from '@accura-trial/shared-types/training-governance';
import {transaction, type TransactionClient} from '../config/database';
import {trainingEvidenceHash} from './audit.service';
import {boundedProgramJson} from './training-program-http';

export interface ProgramScope {programId:string; tenantId:string; hostId:string; issuer:string}
export interface ProgramCourse {
  courseCode:string; contentRevision:number; version:string; roles:string[]; duties:string[];
  prerequisites:string[]; contentHash:string;releaseHash?:string;passingScore?:number;validityPeriodDays?:number;renewalNoticeDays?:number;locale?:string;
  completionKind?:'quiz'|'acknowledgement'|'observed_practical'|'external'; assessorRoles?:string[];rubric?:Array<{id:string;label:string}>;
}
export interface ProgramPolicy extends ProgramScope {
  policyVersion:string; supersedes?:string;mode:'edc'|'introspection'; audience?:string; introspectionUrl?:string;membersUrl?:string;
  roles:string[]; courses:ProgramCourse[];
  externalCredits?:{issuer:string;endpoint:string;maxObservationAgeSeconds:number;reviewerRoles:string[];equivalents:Array<{externalCourse:string;externalVersion:string;courseCode:string}>};
}
export interface ProgramPrincipal extends ProgramScope {
  schemaVersion:'training-program-principal/1'; subject:string; personId:string; learnerId:number;
  role:string; policyVersion:string; observedAt:string;
}
export interface ProgramIdentity {subject:string; role:string}
export interface ProgramIdentityProvider {observe(token:string,signal?:AbortSignal):Promise<ProgramIdentity>}
export interface ProgramPersonStore {resolve(policy:ProgramPolicy,subject:string,nativeId?:number):Promise<{personId:string;learnerId:number}>}

export const problem=(statusCode:number, code:string, message:string):Error=>Object.assign(new Error(message),{statusCode,code});
export const isId=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0&&Number(v)<=2147483647;
export const isText=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&v.trim()===v&&
  Array.from(v).every(ch=>ch.charCodeAt(0)>=32&&ch.charCodeAt(0)!==127);
const uniqueText=(x:unknown,limit:number)=>Array.isArray(x)&&x.length<=limit&&x.every(i=>isText(i,80))&&new Set(x).size===x.length;
const slug=(v:unknown)=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(v);
const digest=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export function programPolicy(raw=process.env.TRAINING_PROGRAM_POLICY):ProgramPolicy {
  if(raw===undefined)return {mode:'edc',programId:'edc',tenantId:'edc',hostId:'edc',issuer:'accura-edc',
    policyVersion:'native/1',courses:[],roles:[]};
  const p=JSON.parse(raw) as ProgramPolicy;
  if(!p||!['edc','introspection'].includes(p.mode)||![p.programId,p.tenantId,p.hostId].every(slug)||!isText(p.issuer,400)
    ||!isText(p.policyVersion,80)||!uniqueText(p.roles,100)||!Array.isArray(p.courses)||p.courses.length>500)throw Error('Invalid training program configuration');
  if(p.mode==='introspection'){
    if(!p.roles.length||!isText(p.audience,255)||!p.introspectionUrl)throw Error('Missing external program identity settings');
    for(const endpoint of [p.introspectionUrl,...p.membersUrl?[p.membersUrl]:[]]){
      const url=new URL(endpoint);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw Error('A fixed HTTPS program authority endpoint is required');
    }
  }
  const seen=new Set<string>();
  for(const c of p.courses){
    if(!c||!isText(c.courseCode,50)||seen.has(c.courseCode)||!isId(c.contentRevision)||!isText(c.version,20)
      ||!uniqueText(c.roles,100)||!c.roles.length||!c.roles.every(r=>p.roles.includes(r))||!uniqueText(c.duties,100)
      ||!uniqueText(c.prerequisites,100)||!digest(c.contentHash))throw Error('Invalid pinned program curriculum');
    if(p.mode==='introspection'&&!digest(c.releaseHash)||c.releaseHash!==undefined&&(!digest(c.releaseHash)||!isId(c.passingScore)||c.passingScore!>100||
      !isId(c.validityPeriodDays)||c.validityPeriodDays!>36500||!isText(c.locale,80)))throw Error('A portable course requires an approved release, locale, passing score and renewal interval');
    if(c.renewalNoticeDays!==undefined&&(!isId(c.renewalNoticeDays)||!c.validityPeriodDays||c.renewalNoticeDays>c.validityPeriodDays))throw Error('Invalid renewal notice interval');
    if(c.completionKind&&!['quiz','acknowledgement','observed_practical','external'].includes(c.completionKind))throw Error('Unsupported completion kind');
    if(c.completionKind==='observed_practical'&&(!uniqueText(c.assessorRoles,30)||!c.assessorRoles?.length||!c.assessorRoles.every(r=>p.roles.includes(r))
      ||!Array.isArray(c.rubric)||!c.rubric.length||c.rubric.length>40||c.rubric.some(r=>!r||!slug(r.id)||!isText(r.label,400))||new Set(c.rubric.map(r=>r.id)).size!==c.rubric.length))throw Error('A practical course requires independent assessors and rubric criteria');
    seen.add(c.courseCode);
  }
  const complete=new Set<string>();
  const visit=(code:string,path:Set<string>)=>{
    if(complete.has(code))return;
    if(path.has(code))throw Error('Cyclic curriculum prerequisite');
    const item=p.courses.find(c=>c.courseCode===code);
    if(!item)throw Error('Unknown curriculum prerequisite');
    path.add(code); for(const pre of item.prerequisites)visit(pre,path);path.delete(code);complete.add(code);
  };
  p.courses.forEach(c=>visit(c.courseCode,new Set()));
  const credit=p.externalCredits;
  if(credit){
    const endpoint=new URL(credit.endpoint);
    if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.hash||endpoint.search||!isText(credit.issuer,400)
      ||!isId(credit.maxObservationAgeSeconds)||!uniqueText(credit.reviewerRoles,30)||!credit.reviewerRoles.length||!credit.reviewerRoles.every(r=>p.roles.includes(r))
      ||!Array.isArray(credit.equivalents)||credit.equivalents.length>500
      ||credit.equivalents.some(v=>!v||!isText(v.externalCourse,100)||!isText(v.externalVersion,80)||!seen.has(v.courseCode)))throw Error('Invalid external-credit policy');
  }
  return p;
}

export const programScope=(p:ProgramScope):ProgramScope=>({programId:p.programId,tenantId:p.tenantId,hostId:p.hostId,issuer:p.issuer});
export const scopeDigest=(p:ProgramScope)=>trainingEvidenceHash(programScope(p));
export async function bindProgramDatabase(tx:TransactionClient,p:ProgramPolicy){
  const identity={...programScope(p),mode:p.mode};
  const head=await tx.queryOne<{identity:typeof identity}>('SELECT identity FROM acc_training_program_binding WHERE singleton=true FOR UPDATE');
  if(head&&trainingEvidenceHash(head.identity)!==trainingEvidenceHash(identity))throw Error('Training database belongs to a different program');
  if(!head){
    if(p.mode!=='edc'){
      const existing=await tx.queryOne<{used:boolean}>('SELECT EXISTS(SELECT 1 FROM acc_training_courses UNION ALL SELECT 1 FROM acc_training_records UNION ALL SELECT 1 FROM acc_training_audit_log) AS used');
      if(existing?.used!==false)throw Error('Existing training data requires an EDC namespace reconciliation');
    }
    await tx.query('INSERT INTO acc_training_program_binding(singleton,identity) VALUES(true,$1::jsonb)',[JSON.stringify(identity)]);
  }
  const current=await tx.queryOne<{version:string}>('SELECT version FROM acc_training_active_policy WHERE singleton=true FOR UPDATE');
  const previous=await tx.queryOne<{version:string}>('SELECT version FROM acc_training_program_policies WHERE version=$1',[p.policyVersion]);
  if(current&&current.version!==p.policyVersion&&(current.version!==p.supersedes||previous))throw Error('Policy activation requires a new version naming the current policy');
  await tx.query('INSERT INTO acc_training_program_policies(version,policy) VALUES($1,$2::jsonb) ON CONFLICT(version) DO NOTHING',[p.policyVersion,JSON.stringify(p)]);
  const stored=await tx.queryOne<{policy:ProgramPolicy}>('SELECT policy FROM acc_training_program_policies WHERE version=$1',[p.policyVersion]);
  if(!stored||trainingEvidenceHash(stored.policy)!==trainingEvidenceHash(p))throw Error('Changed training policy requires a new version');
  await tx.query('INSERT INTO acc_training_active_policy(singleton,version) VALUES(true,$1) ON CONFLICT(singleton) DO UPDATE SET version=excluded.version WHERE acc_training_active_policy.version<>excluded.version',[p.policyVersion]);
  // Preserve original users/records and keep every ID in its established EDC namespace.
  if(p.mode==='edc')await tx.query(`INSERT INTO acc_training_program_people(subject,learner_id,person_id)
    SELECT uid::text,uid,$1||':'||uid::text FROM acc_training_native_identity_reconciliation WHERE disposition='unmapped' AND uid>0
    ON CONFLICT(subject) DO NOTHING`,[scopeDigest(p)]);
}
export async function requireActivePolicy(tx:TransactionClient,p:ProgramPolicy){
  const current=await tx.queryOne<{version:string}>('SELECT version FROM acc_training_active_policy WHERE singleton=true FOR SHARE');
  if(current?.version!==p.policyVersion)throw problem(409,'TRAINING_PROGRAM_CHANGED','Program policy changed. Reopen training on the current host.');
}
/** PLAN-26 N-02, the learner-surrogate allocation rule (contracts/training-program-principal-v1.schema.json).
 * `learnerId` is an installation-local surrogate, never a cross-host identity. An installation is bound to exactly one
 * program, tenant, host and issuer (acc_training_program_binding), so within it the external subject alone names a
 * person, and acc_training_program_people maps that subject to one surrogate, uniquely, for good.
 *  - mode `edc`: the native EDC allocates it. The surrogate is the EDC user ID the native authority verified, the
 *    subject is its decimal text and personId is `<binding digest>:<id>`; this service never draws one for an EDC host.
 *  - mode `introspection` (any other host): this installation allocates it from its own sequence on the first verified
 *    request of a subject; personId is a random UUID. The host's own identifiers are never used as surrogates.
 * A retry, or concurrent first requests of one subject, reuse the one mapping (advisory lock, ON CONFLICT). Two
 * installations may hand out the same integer: each surrogate is only meaningful with its installation's binding,
 * and every record, grant and receipt is read inside one installation, so equal integers never merge people. */
export const postgresPeople:ProgramPersonStore={
  resolve:(p,subject,nativeId)=>transaction(async tx=>{
    if(p.mode==='edc'?nativeId===undefined||!isId(nativeId)||subject!==String(nativeId):nativeId!==undefined)
      throw problem(409,'TRAINING_IDENTITY_CONFLICT','The learner surrogate is allocated by the native EDC for an EDC host and by this installation otherwise');
    await requireActivePolicy(tx,p);
    const scope=await tx.queryOne<{identity:ProgramScope}>('SELECT identity FROM acc_training_program_binding WHERE singleton=true');
    if(!scope||scopeDigest(scope.identity)!==scopeDigest(p))throw problem(503,'TRAINING_PROGRAM_UNAVAILABLE','Program identity binding unavailable');
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['training-person:'+subject]);
    const mapped=await tx.queryOne<{personId:string;learnerId:number}>('SELECT person_id,learner_id FROM acc_training_program_people WHERE subject=$1',[subject]);
    if(mapped){
      if(!isId(mapped.learnerId)||nativeId!==undefined&&(mapped.learnerId!==nativeId||mapped.personId!==scopeDigest(p)+':'+nativeId))throw problem(409,'TRAINING_IDENTITY_CONFLICT','Identity requires reconciliation');
      return mapped;
    }
    const values:[string,string]=[subject,nativeId===undefined?randomUUID():scopeDigest(p)+':'+nativeId];
    if(nativeId===undefined)await tx.query('INSERT INTO acc_training_program_people(subject,person_id) VALUES($1,$2) ON CONFLICT(subject) DO NOTHING',values);
    else await tx.query('INSERT INTO acc_training_program_people(subject,person_id,learner_id) VALUES($1,$2,$3) ON CONFLICT(subject) DO NOTHING',[...values,nativeId]);
    const row=await tx.queryOne<{personId:string;learnerId:number}>('SELECT person_id,learner_id FROM acc_training_program_people WHERE subject=$1',[subject]);
    if(!row||!isId(row.learnerId)||nativeId!==undefined&&row.learnerId!==nativeId)throw problem(409,'TRAINING_IDENTITY_CONFLICT','Identity requires reconciliation');
    return row;
  }),
};

/** An operator-configured introspection service verifies account status and all scope claims on each call. */
export class IntrospectedProgramIdentity implements ProgramIdentityProvider {
  constructor(private policy:ProgramPolicy,private credential:()=>string|undefined,private request:typeof fetch=(...a)=>fetch(...a)){}
  async observe(token:string,signal?:AbortSignal):Promise<ProgramIdentity>{
    const p=this.policy,key=this.credential();
    if(!key||!p.introspectionUrl)throw problem(503,'TRAINING_IDENTITY_UNAVAILABLE','Program identity is unavailable');
    const abort=AbortSignal.timeout(10000);
    let data:Record<string,unknown>;
    try{
      const response=await this.request(p.introspectionUrl,{method:'POST',redirect:'error',
        signal:signal?AbortSignal.any([signal,abort]):abort,headers:{Authorization:'Basic '+key,'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({token,token_type_hint:'access_token'})});
      data=await boundedProgramJson(response,65536) as Record<string,unknown>;
      if(!data||typeof data!=='object')throw Error();
    }catch{throw problem(503,'TRAINING_IDENTITY_UNAVAILABLE','Program identity is unavailable');}
    if(data.active!==true||data.iss!==p.issuer||!(data.aud===p.audience||Array.isArray(data.aud)&&data.aud.includes(p.audience))
      ||data.tenant!==p.tenantId||data.host!==p.hostId||data.program!==p.programId||!Number.isSafeInteger(data.exp)
      ||Number(data.exp)*1000<=Date.now()||!isText(data.sub,255)||!isText(data.role,80)||!p.roles.includes(data.role))
      throw problem(403,'TRAINING_PROGRAM_REFUSED','Program identity or role is unavailable');
    return {subject:data.sub,role:data.role};
  }
}
export async function principalOf(policy:ProgramPolicy,identity:ProgramIdentity,people:ProgramPersonStore,nativeId?:number):Promise<ProgramPrincipal>{
  const person=await people.resolve(policy,identity.subject,nativeId);
  const result={...programScope(policy),schemaVersion:'training-program-principal/1' as const,...person,...identity,
    policyVersion:policy.policyVersion,observedAt:new Date().toISOString()};
  if(!isTrainingProgramPrincipal(result))throw problem(503,'TRAINING_IDENTITY_UNAVAILABLE','Invalid program identity');
  return result;
}
