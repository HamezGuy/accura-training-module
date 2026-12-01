import {query,type TransactionClient,transaction} from '../config/database';
import {trainingEvidenceHash} from './audit.service';
import {isText,problem,requireActivePolicy,type ProgramPolicy,type ProgramPrincipal} from './training-program';
import {boundedProgramJson} from './training-program-http';

export interface ExternalCreditObservation {
  schemaVersion:'training-external-credit-observation/1'; issuer:string; externalId:string; sequence:number;
  programId:string;tenantId:string;hostId:string;subject:string; course:string; version:string;
  disposition:'accepted'|'revoked'; achievedAt:string; expiresAt:string|null; observedAt:string;
}
export interface ExternalCreditSource {read(policy:ProgramPolicy,externalId:string):Promise<ExternalCreditObservation>}
const instant=(x:unknown):x is string=>typeof x==='string'&&/T.*(?:Z|[+-]\d\d:\d\d)$/.test(x)&&Number.isFinite(Date.parse(x));
export class HttpExternalCreditSource implements ExternalCreditSource {
  constructor(private credential:()=>string|undefined,private fetcher:typeof fetch=(...args)=>fetch(...args)){}
  async read(p:ProgramPolicy,id:string):Promise<ExternalCreditObservation>{
    const access=this.credential(),issuer=p.externalCredits;
    if(!issuer||!access)throw problem(503,'TRAINING_CREDIT_UNAVAILABLE','External credit is unavailable');
    try{
      const response=await this.fetcher(issuer.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
        headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},body:JSON.stringify({externalId:id,programId:p.programId,tenantId:p.tenantId,hostId:p.hostId})});
      return await boundedProgramJson(response,65536) as ExternalCreditObservation;
    }catch{throw problem(503,'TRAINING_CREDIT_UNAVAILABLE','External credit is unavailable');}
  }
}
export async function appendProgramEvent(tx:TransactionClient,learnerId:number,kind:string,payload:unknown){
  // Take the lock before allocating the sequence. A client advancing a cursor cannot miss a later commit with an earlier number.
  await tx.query('SELECT pg_advisory_xact_lock(1734439534, 2)');
  await tx.query('INSERT INTO acc_training_program_feed(learner_id,kind,payload) VALUES($1,$2,$3::jsonb)',[learnerId,kind,JSON.stringify(payload)]);
}
export async function observeCredit(p:ProgramPolicy,reviewer:ProgramPrincipal,v:unknown,source:ExternalCreditSource,recheck:()=>Promise<void>,now=Date.now()){
  const policy=p.externalCredits, input=v as {externalId?:string;courseCode?:string;reason?:string};
  if(!policy||!policy.reviewerRoles.includes(reviewer.role))throw problem(403,'TRAINING_CREDIT_REFUSED','Credit reviewer required');
  if(!input||Object.keys(input).some(k=>!['externalId','courseCode','reason'].includes(k))||!isText(input.externalId,200)||!isText(input.courseCode,50)||!isText(input.reason,2000))
    throw problem(400,'TRAINING_CREDIT_INVALID','An external credit, local course and review reason are required');
  const observed=await source.read(p,input.externalId);
  if(!observed||observed.schemaVersion!=='training-external-credit-observation/1'||observed.externalId!==input.externalId||observed.issuer!==policy.issuer||
    observed.programId!==p.programId||observed.tenantId!==p.tenantId||observed.hostId!==p.hostId||!isText(observed.subject,255)||
    !Number.isSafeInteger(observed.sequence)||observed.sequence<1||!['accepted','revoked'].includes(observed.disposition)||!instant(observed.achievedAt)||
    !instant(observed.observedAt)||Date.parse(observed.achievedAt)>Date.parse(observed.observedAt)||Date.parse(observed.observedAt)>now||
    now-Date.parse(observed.observedAt)>policy.maxObservationAgeSeconds*1000||
    observed.expiresAt!==null&&(!instant(observed.expiresAt)||Date.parse(observed.expiresAt)<=Date.parse(observed.achievedAt)))
    throw problem(409,'TRAINING_CREDIT_UNVERIFIED','Credit identity, chronology or scope cannot be verified');
  const pin=p.courses.find(c=>c.courseCode===input.courseCode);
  if(!pin||!policy.equivalents.some(e=>e.courseCode===pin.courseCode&&e.externalCourse===observed.course&&e.externalVersion===observed.version))
    throw problem(409,'TRAINING_EQUIVALENCE_REQUIRED','There is no approved equivalence for this release');
  await recheck();
  return transaction(async tx=>{
    await requireActivePolicy(tx,p);
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([policy.issuer,input.externalId])]);
    const person=await tx.queryOne<{learnerId:number}>('SELECT learner_id FROM acc_training_program_people WHERE subject=$1',[observed.subject]);
    if(!person||person.learnerId===reviewer.learnerId)throw problem(409,'TRAINING_CREDIT_IDENTITY','An independently reviewed mapped learner is required');
    const prior=await tx.queryOne<{sequence:string;evidenceHash:string;learnerId:number;courseCode:string}>(`SELECT sequence,evidence_hash,learner_id,course_code FROM acc_training_program_credits
      WHERE source=$1 AND external_id=$2 ORDER BY sequence DESC LIMIT 1`,[policy.issuer,input.externalId]);
    // Provider observation time may change between reads. Compare the actual issued decision.
    const {observedAt,...issued}=observed;
    const evidenceHash=trainingEvidenceHash({issued,courseCode:pin.courseCode,contentRevision:pin.contentRevision,policy:p.policyVersion,reviewer:reviewer.personId,reason:input.reason});
    const limits=[...(observed.expiresAt?[Date.parse(observed.expiresAt)]:[]),...(pin.validityPeriodDays?[Date.parse(observed.achievedAt)+pin.validityPeriodDays*86400000]:[])];
    const expiresAt=limits.length?new Date(Math.min(...limits)).toISOString():null;
    if(prior&&(prior.learnerId!==person.learnerId||prior.courseCode!==pin.courseCode||Number(prior.sequence)>observed.sequence))
      throw problem(409,'TRAINING_CREDIT_CONFLICT','External credit conflicts with retained custody');
    if(prior&&Number(prior.sequence)===observed.sequence){
      if(prior.evidenceHash!==evidenceHash)throw problem(409,'TRAINING_CREDIT_CONFLICT','External credit revision changed');
      return {disposition:observed.disposition,evidenceHash,replayed:true};
    }
    await tx.query(`INSERT INTO acc_training_program_credits(source,external_id,sequence,learner_id,course_code,course_version,content_revision,policy_version,
      disposition,expires_at,observed_at,reviewer_id,evidence,evidence_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14)`,
      [policy.issuer,input.externalId,observed.sequence,person.learnerId,pin.courseCode,pin.version,pin.contentRevision,p.policyVersion,observed.disposition,
        expiresAt,observedAt,reviewer.learnerId,JSON.stringify({issued,reason:input.reason}),evidenceHash]);
    await appendProgramEvent(tx,person.learnerId,'external_credit_'+observed.disposition,{courseCode:pin.courseCode,contentRevision:pin.contentRevision,evidenceHash,expiresAt,policyVersion:p.policyVersion});
    await recheck();
    return {disposition:observed.disposition,evidenceHash,replayed:false};
  });
}
export async function statusFeed(p:ProgramPrincipal,after:unknown){
  if(after!==undefined&&(typeof after!=='string'||!/^\d{1,19}$/.test(after)||BigInt(after)>9223372036854775807n))throw problem(400,'TRAINING_FEED_CURSOR','Invalid status cursor');
  const cursor=after??'0';
  const rows=(await query<{sequence:string;kind:string;payload:unknown;createdAt:Date}>(`SELECT sequence::text,kind,payload,created_at FROM acc_training_program_feed
    WHERE learner_id=$1 AND sequence>$2::bigint ORDER BY acc_training_program_feed.sequence LIMIT 101`,[p.learnerId,cursor])).rows;
  const items=rows.slice(0,100);
  return {schemaVersion:'training-program-feed/1',programId:p.programId,personId:p.personId,items,next:items.at(-1)?.sequence??cursor,hasMore:rows.length>items.length};
}
