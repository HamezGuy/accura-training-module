import {transaction,type TransactionClient} from '../config/database';
import {trainingEvidenceHash as hash} from './audit.service';
import {appendProgramEvent} from './training-program-credits';
import {isId,isText,problem,type ProgramCourse,type ProgramPolicy,type ProgramPrincipal} from './training-program';
import type {ProgramCurriculum} from './training-program-curriculum';
import type {TrainingAuthorityContext} from './training-authority.service';
import {readTrainingDirectory} from './training-authority.service';
import {boundedProgramJson} from './training-program-http';

type Kind='progress'|'acknowledge'|'observe';
export interface ProgramMemberReader {role(policy:ProgramPolicy,subject:string,learnerId:number,authority:TrainingAuthorityContext):Promise<string>}
export class HostMemberReader implements ProgramMemberReader {
 constructor(private credential:()=>string|undefined,private fetcher:typeof fetch=(...a)=>fetch(...a)){}
 async role(p:ProgramPolicy,subject:string,id:number,authority:TrainingAuthorityContext){
   if(p.mode==='edc'){
     const d=await readTrainingDirectory(authority,{userId:id});
     if(d.users.length===1&&d.users[0].userId===id&&subject===String(id))return d.users[0].role;
     throw problem(403,'TRAINING_MEMBER_REFUSED','The learner is outside the assessor’s scope');
   }
   const key=this.credential();if(!p.membersUrl||!key)throw problem(503,'TRAINING_MEMBER_UNAVAILABLE','Host membership verification is unavailable');
   let member:Record<string,unknown>;
   try{
     const result=await this.fetcher(p.membersUrl,{method:'POST',redirect:'error',signal:authority.signal?AbortSignal.any([authority.signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000),
       headers:{Authorization:'Basic '+key,'Content-Type':'application/json'},body:JSON.stringify({subject,programId:p.programId,tenantId:p.tenantId,hostId:p.hostId})});
     member=await boundedProgramJson(result,65536) as Record<string,unknown>;
   }catch{throw problem(503,'TRAINING_MEMBER_UNAVAILABLE','Host membership verification is unavailable');}
   if(!member||member.active!==true||member.iss!==p.issuer||member.aud!==p.audience||member.sub!==subject||member.tenant!==p.tenantId||member.host!==p.hostId||
      member.program!==p.programId||!isText(member.role,80)||!p.roles.includes(member.role)||!Number.isSafeInteger(member.exp)||Number(member.exp)*1000<=Date.now())
      throw problem(403,'TRAINING_MEMBER_REFUSED','The learner is outside the assessor’s scope');
   return member.role;
 }
}
function invalid():never{throw problem(400,'TRAINING_LEARNING_INVALID','Invalid learning evidence for this release');}
const selectPin=async(tx:TransactionClient,p:ProgramPolicy,courseId:number)=>{
  const course=await tx.queryOne<{courseCode:string;contentRevision:number}>('SELECT course_code,content_revision FROM acc_training_courses WHERE id=$1 FOR SHARE',[courseId]);
  const pin=p.courses.find(c=>c.courseCode===course?.courseCode);
  if(!course||!pin||course.contentRevision!==pin.contentRevision)throw problem(409,'TRAINING_COURSE_PENDING','The selected curriculum changed');
  return pin;
};
interface LearningEvent {kind:string;evidence:{slideIndex?:number};expiresAt:string|null}
async function history(tx:TransactionClient,p:ProgramPolicy,id:number,learnerId:number,rev:number){
  return (await tx.query<LearningEvent>(`SELECT DISTINCT ON (category) kind,evidence,expires_at FROM
    (SELECT id,kind,evidence,expires_at,CASE WHEN kind LIKE 'competence_%' THEN 'competence' ELSE kind END AS category FROM acc_training_learning_events
    WHERE course_id=$1 AND learner_id=$2 AND content_revision=$3 AND policy_version=$4) events ORDER BY category,id DESC`,[id,learnerId,rev,p.policyVersion])).rows;
}
export async function readProgress(p:ProgramPolicy,person:ProgramPrincipal,id:number,curriculum:ProgramCurriculum){
  return transaction(async tx=>{
    const pin=await selectPin(tx,p,id);await curriculum.requireCourse(tx,p,person,id,'view');
    const rows=await history(tx,p,id,person.learnerId,pin.contentRevision);
    const current=(e:LearningEvent)=>e.expiresAt===null||Date.parse(e.expiresAt)>Date.now();
    const competence=rows.find(e=>e.kind.startsWith('competence_')&&current(e));
    return {courseId:id,contentRevision:pin.contentRevision,slideIndex:rows.find(e=>e.kind==='progress')?.evidence.slideIndex??null,
      acknowledged:rows.some(e=>e.kind==='acknowledged'&&current(e)),competence:competence?.kind==='competence_recorded'?'recorded':competence?'remediation':'pending'};
  });
}
const uuid=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
function parseInput(kind:Kind,body:unknown){
  if(!body||typeof body!=='object'||Array.isArray(body))invalid();
  const i=body as Record<string,unknown>,allowed=['idempotencyKey','contentRevision',...(kind==='progress'?['slideIndex']:kind==='acknowledge'?['reason']:['reason','personId','criteria'])];
  if(Object.keys(i).some(k=>!allowed.includes(k))||typeof i.idempotencyKey!=='string'||!uuid.test(i.idempotencyKey)||!isId(i.contentRevision))invalid();
  if(kind==='progress'&&(!Number.isSafeInteger(i.slideIndex)||Number(i.slideIndex)<0)||kind!=='progress'&&!isText(i.reason,2000))invalid();
  if(kind==='observe'&&(!isText(i.personId,255)||!Array.isArray(i.criteria)||!i.criteria.length||i.criteria.length>40||
    i.criteria.some(v=>!v||Object.keys(v).some(k=>!['id','met'].includes(k))||!isText(v.id,80)||typeof v.met!=='boolean')))invalid();
  return {key:i.idempotencyKey.toLowerCase(),rev:i.contentRevision,slideIndex:i.slideIndex as number,reason:i.reason as string,
    personId:i.personId as string,criteria:i.criteria as Array<{id:string;met:boolean}>};
}
export async function recordLearning(p:ProgramPolicy,actor:ProgramPrincipal,id:number,kind:Kind,input:unknown,curriculum:ProgramCurriculum,
  members:ProgramMemberReader,authority:TrainingAuthorityContext){
  const v=parseInput(kind,input);
  return transaction(async tx=>{
    const pin:ProgramCourse=await selectPin(tx,p,id);
    if(pin.contentRevision!==v.rev)throw problem(409,'TRAINING_COURSE_PENDING','The learning revision changed');
    let learner=actor;
    if(kind==='observe'){
      if(pin.completionKind!=='observed_practical'||!pin.assessorRoles?.includes(actor.role)||v.personId===actor.personId)throw problem(403,'TRAINING_ASSESSOR_REQUIRED','An independent authorized assessor is required');
      const other=await tx.queryOne<{subject:string;learnerId:number}>('SELECT subject,learner_id FROM acc_training_program_people WHERE person_id=$1',[v.personId]);
      if(!other||other.learnerId===actor.learnerId)throw problem(403,'TRAINING_MEMBER_REFUSED','The learner is unavailable');
      const role=await members.role(p,other.subject,other.learnerId,authority);
      learner={...actor,...other,personId:v.personId,role};
      const criteria=new Set(v.criteria.map(c=>c.id));
      if(!pin.rubric||criteria.size!==v.criteria.length||pin.rubric.length!==criteria.size||pin.rubric.some(c=>!criteria.has(c.id)))invalid();
    }
    await curriculum.requireCourse(tx,p,learner,id);
    const requestHash=hash({actor:actor.personId,learner:learner.personId,id,kind,input,policy:p.policyVersion});
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['learning-key:'+actor.learnerId+':'+v.key]);
    const existing=await tx.queryOne<{requestHash:string}>('SELECT request_hash FROM acc_training_learning_events WHERE actor_id=$1 AND request_key=$2',[actor.learnerId,v.key]);
    if(existing){if(existing.requestHash!==requestHash)throw problem(409,'TRAINING_LEARNING_CONFLICT','The key already identifies different evidence');return {recorded:true,replayed:true};}
    await tx.query('SELECT pg_advisory_xact_lock($1::integer,$2::integer)',[learner.learnerId,id]);
    let outcome:string=kind;
    if(kind==='progress'){
      const count=await tx.queryOne<{total:number}>('SELECT count(*)::integer AS total FROM acc_training_slides WHERE course_id=$1',[id]);
      if(!count||v.slideIndex>=count.total)invalid();
    }else if(kind==='acknowledge'){
      if(pin.completionKind!=='acknowledgement')invalid();
      const read=(await history(tx,p,id,learner.learnerId,v.rev)).some(e=>e.kind==='progress');
      if(!read)throw problem(409,'TRAINING_PROGRESS_REQUIRED','Open the controlled lesson before acknowledgement');
      outcome='acknowledged';
    }else outcome=v.criteria.every(c=>c.met)?'competence_recorded':'competence_remediation';
    const evidence=kind==='progress'?{slideIndex:v.slideIndex}:kind==='observe'?{reason:v.reason,criteria:v.criteria,rubric:pin.rubric,assessor:actor.personId}:{reason:v.reason};
    if(authority.programLearner)await authority.programLearner.recheck();
    else if(kind==='observe'&&await members.role(p,actor.subject,actor.learnerId,authority)!==actor.role)throw problem(403,'TRAINING_MEMBER_CHANGED','Assessor authority changed');
    if(kind==='observe'&&await members.role(p,learner.subject,learner.learnerId,authority)!==learner.role)throw problem(409,'TRAINING_MEMBER_CHANGED','The learner’s current role changed');
    const stored=await tx.queryOne<{expiresAt:Date|null}>(`INSERT INTO acc_training_learning_events(learner_id,course_id,actor_id,request_key,request_hash,kind,content_revision,policy_version,evidence,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,CASE WHEN $10::integer IS NULL THEN NULL ELSE now()+$10::integer*interval '1 day' END) RETURNING expires_at`,
      [learner.learnerId,id,actor.learnerId,v.key,requestHash,outcome,v.rev,p.policyVersion,JSON.stringify(evidence),kind==='progress'?null:pin.validityPeriodDays??null]);
    if(!stored)throw Error('Learning event could not be retained');
    if(kind!=='progress')await appendProgramEvent(tx,learner.learnerId,outcome,{courseId:id,contentRevision:v.rev,policyVersion:p.policyVersion,evidenceHash:requestHash,expiresAt:stored.expiresAt});
    return {recorded:true,replayed:false};
  });
}
