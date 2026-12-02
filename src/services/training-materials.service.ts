import {randomUUID} from 'node:crypto';
import {query,queryOne,transaction,TransactionClient} from '../config/database';
import {logAudit,trainingEvidenceHash as hash,AuditAction} from './audit.service';
import {observeMaterialSource,inspectImpactSource,resolveObligationScope,resolveSignature,TrainingAuthorityContext} from './training-authority.service';
import {bindingFor,bindingStatus,bindSignatureReceipt,checkSignedDecision,materialApprovalSubject,readSignatureReceipt,signatureAuditDetails,signatureBindings} from './training-signatures.service';
import {escapeHtml as escape} from './html-escape';
import {TrainingCourse,TrainingMaterial,TrainingMaterialDraftRequest,TrainingMaterialSource,TrainingObligationScope,TrainingObligation} from '../types/training.types';

import type {TrainingAuthoringRequest} from '@accura-trial/shared-types/training-governance';
import {FileSourceRightsStore,authorizeSources,type SourceRightsStore,type TrainingAuthoringEvidence} from './training-source-rights';
import {programPolicy,programScope,problem} from './training-program';

const database={query,queryOne};
export const authoringRights=new FileSourceRightsStore(()=>process.env.TRAINING_AUTHORIZED_SOURCE_CATALOG);
import {unreviewedRegulatedSeed} from './training-seed-review';
async function currentRights(value:TrainingMaterialDraftRequest,store:SourceRightsStore=authoringRights){
 const e=value.provenance;if(!e)return;
 const scope=programScope(programPolicy());
 if(hash(scope)!==hash(e.scope))throw problem(403,'TRAINING_RIGHTS_UNAVAILABLE','Published source belongs to another program');
 const rights=authorizeSources(await store.load(scope,value.source),scope,{source:value.source,locale:e.locale,objective:e.objective},e,'learn');
 const attribution=(s:typeof rights[number])=>[s.fileId,s.sha256,s.provider,s.version,s.locale,s.license,s.attribution,s.accessibility];
 if(hash(rights.map(attribution))!==hash(e.sources.map(attribution)))throw problem(409,'TRAINING_RIGHTS_UNAVAILABLE','Source attribution or version requires new review');
}
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const id=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0&&Number(v)<=2147483647;
function fail(message:string,statusCode=409):never{throw Object.assign(new Error(message),{statusCode});}
function exact(v:unknown,keys:string[]):asserts v is Record<string,any>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!keys.includes(k)))fail('Unexpected material fields',400);}
function text(v:unknown,max:number,empty=false):asserts v is string{if(typeof v!=='string'||(!empty&&!v.trim())||v.length>max)fail(`Supply ${empty?'0':'1'}–${max} characters`,400);}
/** Text is retained verbatim. Escaping, never HTML interpretation, preserves the
 * authored words and units in the existing HTML learner without executable markup. */
export const materialLessonHtml=(lesson:TrainingMaterial['lessons'][number])=>`<p>${escape(lesson.text).replace(/\r\n|\r|\n/g,'<br>')}</p>`+
 (lesson.citations.length?`<ul>${lesson.citations.map(c=>`<li>Source ${escape(c.fileId)} · ${escape(c.locator)} (author-declared locator)</li>`).join('')}</ul>`:'');
/** Reader of training-material-draft/1, frozen as released (PLAN-26 T-10): it re-validates every retained /1 draft, so
 * a change to it would change what old evidence means. New fields or tighter rules go in a new draft version with its
 * own reader in MATERIAL_DRAFT_READERS; this one is never edited. */
function validateMaterialDraftV1(value:unknown):asserts value is TrainingMaterialDraftRequest{
 exact(value,['schemaVersion','idempotencyKey','courseId','expectedContentRevision','expectedDraftId','source','reason','material','provenance']);
 if(value.schemaVersion!=='training-material-draft/1'||!uuid(value.idempotencyKey)||value.courseId!==null&&!id(value.courseId)
  ||!Number.isSafeInteger(value.expectedContentRevision)||value.expectedContentRevision<0||value.expectedDraftId!==null&&!uuid(value.expectedDraftId))fail('Exact draft identity and expected heads are required',400);
 text(value.reason,2000);exact(value.source,['scope','armIds','originals','sourceHash']);
 exact(value.source.scope,['studyId','siteId']);if(!id(value.source.scope.studyId)||value.source.scope.siteId!==undefined&&!id(value.source.scope.siteId))fail('Exact material scope required',400);
 if(!Array.isArray(value.source.armIds)||value.source.armIds.length>100||value.source.armIds.some((v:unknown)=>!id(v))||new Set(value.source.armIds).size!==value.source.armIds.length
  ||typeof value.source.sourceHash!=='string'||!/^[a-f0-9]{64}$/.test(value.source.sourceHash)||!Array.isArray(value.source.originals)||!value.source.originals.length||value.source.originals.length>16)fail('Current material source and 1–16 originals required',400);
 const files=new Set<string>();for(const pin of value.source.originals){exact(pin,['kind','fileId','sha256']);if(!uuid(pin.fileId)||files.has(pin.fileId)||!['protocol','product','duty','amendment','staff'].includes(pin.kind)||typeof pin.sha256!=='string'||!/^[a-f0-9]{64}$/.test(pin.sha256))fail('Invalid original custody pin',400);files.add(pin.fileId);}
 const m=value.material;exact(m,['courseCode','courseName','description','version','passingScore','durationMinutes','validityPeriodDays','active','intendedUse','lessons','questions']);
 text(m.courseCode,50);text(m.courseName,255);text(m.description,10000,true);text(m.version,20);
 if(!Number.isInteger(m.passingScore)||m.passingScore<1||m.passingScore>100||m.durationMinutes!==null&&(!id(m.durationMinutes)||m.durationMinutes>100000)
  ||!id(m.validityPeriodDays)||m.validityPeriodDays>36500||typeof m.active!=='boolean'||!['synthetic_qualification','operator_authored'].includes(m.intendedUse))fail('Invalid material settings',400);
 if(!Array.isArray(m.lessons)||!m.lessons.length||m.lessons.length>100||!Array.isArray(m.questions)||!m.questions.length||m.questions.length>100)fail('Supply 1–100 lessons and assessed questions',400);
 for(const lesson of m.lessons){exact(lesson,['title','text','citations']);text(lesson.title,255);text(lesson.text,20000);if(!Array.isArray(lesson.citations)||!lesson.citations.length||lesson.citations.length>16)fail('Each lesson requires declared source locators',400);
  for(const citation of lesson.citations){exact(citation,['fileId','locator']);if(!files.has(citation.fileId))fail('Citation is outside retained originals',400);text(citation.locator,1000);}}
 for(const q of m.questions){exact(q,['questionText','questionType','options','explanation']);text(q.questionText,5000);text(q.explanation,5000,true);
  if(!['multiple_choice','true_false','multi_select'].includes(q.questionType)||!Array.isArray(q.options)||q.options.length<2||q.options.length>12||q.questionType==='true_false'&&q.options.length!==2)fail('Unsupported question or answer count',400);
  for(const o of q.options){exact(o,['text','isCorrect']);text(o.text,2000);if(typeof o.isCorrect!=='boolean')fail('Exact answer key required',400);}
  const count=q.options.filter((o:any)=>o.isCorrect).length;if(count<1||q.questionType!=='multi_select'&&count!==1||new Set(q.options.map((o:any)=>o.text.trim())).size!==q.options.length)fail('Invalid or ambiguous answer key',400);
 }
 if(value.provenance!==undefined){const e=value.provenance;
  exact(e,['schemaVersion','provider','model','templateVersion','requestHash','outputHash','scope','locale','objective','sources','correctedFrom']);
  if(e.correctedFrom){exact(e.correctedFrom,['draftId','requestHash','outputHash']);
   if(!uuid(e.correctedFrom.draftId)||![e.correctedFrom.requestHash,e.correctedFrom.outputHash].every(v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)))fail('Invalid correction lineage',409);}
  if(e.schemaVersion!=='training-authoring-evidence/1'||typeof e.requestHash!=='string'||!/^[0-9a-f]{64}$/.test(e.requestHash)
   ||e.outputHash!==hash(m)||!Array.isArray(e.sources)||e.sources.length!==files.size||e.sources.some((s:TrainingAuthoringEvidence['sources'][number])=>!files.has(s.fileId)))fail('Invalid assisted draft provenance',409);
 }
 if(Buffer.byteLength(JSON.stringify(value),'utf8')>600000)fail('Material exceeds the supported complete draft size',413);
}
/** Released material-draft readers by the schemaVersion each draft was written with. */
const MATERIAL_DRAFT_READERS:Readonly<Record<string,(value:unknown)=>void>>=Object.freeze({'training-material-draft/1':validateMaterialDraftV1});
/** The only version a new draft may be written with. */
export const CURRENT_MATERIAL_DRAFT='training-material-draft/1';
/** A new or reproposed draft: exactly the current version and its rules. */
export function validateMaterialDraft(value:unknown):asserts value is TrainingMaterialDraftRequest{
 if(!value||typeof value!=='object'||(value as {schemaVersion?:unknown}).schemaVersion!==CURRENT_MATERIAL_DRAFT)fail('Exact draft identity and expected heads are required',400);
 MATERIAL_DRAFT_READERS[CURRENT_MATERIAL_DRAFT]!(value);
}
/** A retained draft is read with the reader of the version it was written with, never today's rules. An unknown version,
 * or a draft its own version refuses, is an explicit integrity failure. */
function readRetainedDraft(value:unknown):asserts value is TrainingMaterialDraftRequest{
 const version=(value as {schemaVersion?:unknown}|null)?.schemaVersion;
 const reader=typeof version==='string'&&Object.prototype.hasOwnProperty.call(MATERIAL_DRAFT_READERS,version)?MATERIAL_DRAFT_READERS[version]:undefined;
 if(!reader)fail('Retained material draft has an unknown or unsupported version');
 try{reader(value);}catch{fail('Retained material draft fails the rules of its own version');}
}
export interface Draft {id:string;courseId:number;createdBy:number;request:TrainingMaterialDraftRequest;requestHash:string;authorAuthorityHash:string;status:string;revision:number;reviewedBy:number|null;reviewAuthorityHash:string|null;reviewReason:string|null;reviewedAt:string|null}
interface Publication {id:string;courseId:number;draftId:string;contentRevision:number;runtimeHash:string;runtimeSnapshot:unknown;receipt:any}
async function manager(authority:TrainingAuthorityContext,scope:{studyId:number;siteId?:number}){await inspectImpactSource(authority,scope,[]);}
function checkDraft(row:Draft){readRetainedDraft(row.request);if(row.requestHash!==hash(row.request))fail('Retained material draft integrity failed');return row;}
async function draftById(client:Pick<TransactionClient,'queryOne'>,draftId:string):Promise<Draft>{if(!uuid(draftId))fail('Invalid material draft identity',400);const row=await client.queryOne<Draft>('SELECT * FROM acc_training_material_drafts WHERE id=$1',[draftId]);if(!row)fail('Material draft not found',404);return checkDraft(row);}
async function checkPublication(client:Pick<TransactionClient,'queryOne'>,pub:Publication,live=false){const draft=await draftById(client,pub.draftId),r=pub.receipt;
 if(live)await currentRights(draft.request);
 if(!r||r.schemaVersion!=='training-material-publication/1'||draft.status!=='published'||draft.createdBy===draft.reviewedBy||r.courseVersion!==draft.request.material.version||r.clinicalAdequacyClaimed!==false
  ||hash(pub.runtimeSnapshot)!==pub.runtimeHash||r.runtimeHash!==pub.runtimeHash||r.publicationId!==pub.id||r.courseId!==pub.courseId||draft.courseId!==pub.courseId||r.draftId!==draft.id||r.requestHash!==draft.requestHash
  ||r.contentRevision!==pub.contentRevision||hash(r.source)!==hash(draft.request.source)||r.authorUserId!==draft.createdBy||r.reviewerUserId!==draft.reviewedBy||r.reviewReason!==draft.reviewReason
  ||r.reviewSignature!==undefined&&r.reviewSignature!==null&&(typeof r.reviewSignature!=='object'||!Number.isSafeInteger(r.reviewSignature.signatureId)||r.reviewSignature.signatureId<1||!/^[a-f0-9]{64}$/.test(r.reviewSignature.subjectHash)))fail('Retained material publication integrity failed');return pub;}
/** Validate historic as well as current publications through the same custody
 * rules; inspection is not allowed to trust a stored hash column alone. */
export async function validateInspectionMaterial(client:Pick<TransactionClient,'queryOne'>,drafts:Draft[],publications:Publication[],events:Array<{draftId:string;revision:number;snapshot:Draft}>){
 for(const draft of drafts){checkDraft(draft);const history=events.filter(e=>e.draftId===draft.id).sort((a,b)=>a.revision-b.revision);
  if(history.length!==draft.revision||history.some((e,i)=>e.revision!==i+1||e.snapshot.revision!==e.revision||e.snapshot.id!==draft.id||e.snapshot.requestHash!==draft.requestHash))fail('Material history is incomplete or inconsistent');
  const last=history.at(-1)!.snapshot;if(last.status!==draft.status||last.reviewedBy!==draft.reviewedBy||last.reviewReason!==draft.reviewReason||last.reviewAuthorityHash!==draft.reviewAuthorityHash)fail('Material head differs from its retained history');
  if((draft.status==='published')!==publications.some(p=>p.draftId===draft.id))fail('Material publication closure is incomplete');
 }
 for(const event of events){const snapshot=checkDraft(event.snapshot),draft=drafts.find(row=>row.id===snapshot.id);if(!draft||draft.requestHash!==snapshot.requestHash)fail('Material history integrity failed');}
 for(const publication of publications)await checkPublication(client,publication);
}
async function event(client:TransactionClient,row:Draft,actor:number,action:AuditAction){await client.query('INSERT INTO acc_training_material_events(draft_id,revision,actor_user_id,action,snapshot) VALUES($1,$2,$3,$4,$5::jsonb)',[row.id,row.revision,actor,action,JSON.stringify(row)]);await logAudit({userId:actor,courseId:row.courseId,action,details:{draftId:row.id,revision:row.revision,requestHash:row.requestHash}},client);}
async function locked(client:TransactionClient,draftId:string){const prior=await draftById(client,draftId);const course=await client.queryOne<TrainingCourse>('SELECT * FROM acc_training_courses WHERE id=$1 FOR UPDATE',[prior.courseId]);if(!course)fail('Course custody missing');const row=await client.queryOne<Draft>('SELECT * FROM acc_training_material_drafts WHERE id=$1 FOR UPDATE',[draftId]);if(!row)fail('Draft custody missing');return {course,row:checkDraft(row)};}
export async function getMaterialDraft(authority:TrainingAuthorityContext,draftId:string){const row=await draftById(database,draftId);await manager(authority,row.request.source.scope);
 const history=(await query('SELECT revision,actor_user_id,action,snapshot,created_at FROM acc_training_material_events WHERE draft_id=$1 ORDER BY revision',[draftId])).rows;
 let sourceCurrent=true;try{await observeMaterialSource(authority,row.request.source);}catch(e){if([401,403].includes((e as any).statusCode))throw e;sourceCurrent=false;}
 const course=await queryOne<TrainingCourse>('SELECT * FROM acc_training_courses WHERE id=$1',[row.courseId]);
 for(const entry of history as Array<{snapshot:Draft}>){const snapshot=checkDraft(entry.snapshot);if(snapshot.id!==row.id||snapshot.requestHash!==row.requestHash)fail('Material history integrity failed');}
 const publication=await queryOne<Publication>('SELECT * FROM acc_training_material_publications WHERE draft_id=$1',[draftId]);if(publication)await checkPublication(database,publication);
 return {...row,history,sourceCurrent,currentDraftId:course?.materialDraftId??null,currentContentRevision:course?.contentRevision??null,publication:publication?.receipt??null};
}
export async function listMaterialDrafts(authority:TrainingAuthorityContext,scope:{studyId:number;siteId?:number}){await manager(authority,scope);const rows=(await query<Draft>('SELECT d.* FROM acc_training_material_drafts d JOIN acc_training_courses c ON c.id=d.course_id WHERE c.material_scope=$1::jsonb ORDER BY d.created_at DESC,d.id LIMIT 501',[JSON.stringify(scope)])).rows;if(rows.length>500)fail('Material history exceeds the complete supported list size',413);return rows.map(checkDraft);}
async function retainDraft(authority:TrainingAuthorityContext,key:string,matching:(prior:Draft)=>boolean,prepare:()=>Promise<TrainingMaterialDraftRequest>){
 return transaction(async client=>{await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`training-material:${authority.actorUserId}:${key.toLowerCase()}`]);
  const prior=await client.queryOne<Draft>('SELECT * FROM acc_training_material_drafts WHERE created_by=$1 AND idempotency_key=$2',[authority.actorUserId,key]);
  if(prior){checkDraft(prior);if(!matching(prior))fail('This key names different material');await manager(authority,prior.request.source.scope);return prior;}
  const value={...await prepare()};validateMaterialDraft(value);
  const observed=await observeMaterialSource(authority,value.source);let course:TrainingCourse|null;
  if(value.courseId===null){if(value.expectedContentRevision!==0||value.expectedDraftId!==null)fail('A new course has no previous head',400);
   course=await client.queryOne<TrainingCourse>(`INSERT INTO acc_training_courses(course_code,course_name,version,passing_score,required_for_roles,active,created_by,material_scope)
    VALUES($1,$2,$3,$4,'[]'::jsonb,false,$5,$6::jsonb) RETURNING *`,[value.material.courseCode,value.material.courseName,value.material.version,value.material.passingScore,authority.actorUserId,JSON.stringify(value.source.scope)]);
  }else{course=await client.queryOne<TrainingCourse>('SELECT * FROM acc_training_courses WHERE id=$1 FOR UPDATE',[value.courseId]);
   if(!course?.materialScope||hash(course.materialScope)!==hash(value.source.scope))fail('Select a governed course in this exact scope');
   if(course.contentRevision!==value.expectedContentRevision||course.materialDraftId!==value.expectedDraftId)fail('Course or draft head changed; reload before authoring');
   if(course.courseCode!==value.material.courseCode)fail('Course code is immutable; author a separate course',400);
   if(course.materialDraftId&&!value.provenance){
     const prior=await draftById(client,course.materialDraftId),provenance=prior.request.provenance;
     if(provenance){
       if(hash(prior.request.source)!==hash(value.source))fail('Correct the assisted release against its retained sources or author a new governed course');
       value.provenance={...provenance,outputHash:hash(value.material),correctedFrom:{draftId:prior.id,requestHash:prior.requestHash,outputHash:provenance.outputHash}};
       await currentRights(value);
     }
   }
  }
  validateMaterialDraft(value);const requestHash=hash(value);
  if(!course)fail('Course could not be retained');await observeMaterialSource(authority,value.source,{authorityHash:observed.authorityHash});
  const row=await client.queryOne<Draft>(`INSERT INTO acc_training_material_drafts(id,course_id,created_by,idempotency_key,request,request_hash,author_authority_hash,status)
   VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,'draft') RETURNING *`,[randomUUID(),course.id,authority.actorUserId,value.idempotencyKey,JSON.stringify(value),requestHash,observed.authorityHash]);
  await client.query('UPDATE acc_training_courses SET material_draft_id=$2 WHERE id=$1',[course.id,row!.id]);await event(client,row!,authority.actorUserId,'training_material_drafted');return row!;
 });
}
export async function proposeMaterialDraft(authority:TrainingAuthorityContext,value:unknown){
 validateMaterialDraft(value);if(value.provenance!==undefined)fail('Authoring provenance is recorded by the service',400);
 return retainDraft(authority,value.idempotencyKey,prior=>{
  if(!prior.request.provenance?.correctedFrom)return prior.requestHash===hash(value);
  const {provenance:_from,...manual}=prior.request;return hash(manual)===hash(value);
 },async()=>value);
}
export async function retainAssistedMaterial(authority:TrainingAuthorityContext,input:TrainingAuthoringRequest,generate:()=>Promise<TrainingMaterialDraftRequest>){
 return retainDraft(authority,input.idempotencyKey,prior=>!prior.request.provenance?.correctedFrom&&prior.request.provenance?.requestHash===hash(input),generate);
}
/** An accepted review with an EDC signature receipt also binds the reviewer's Part 11 approval of the exact draft in
 * the same transaction; without one it is the existing authenticated review. A rejection cannot be signed here. */
export async function reviewMaterialDraft(authority:TrainingAuthorityContext,draftId:string,input:unknown){exact(input,['expectedRevision','requestHash','accepted','reason','signatureReceipt']);if(!id(input.expectedRevision)||typeof input.accepted!=='boolean')fail('Exact review disposition required',400);text(input.reason,2000);
 if(input.signatureReceipt!==undefined&&input.accepted!==true)fail('Only an accepted review can carry a material approval signature',400);
 const receipt=input.signatureReceipt===undefined?undefined:readSignatureReceipt(input.signatureReceipt);
 return transaction(async client=>{const {course,row}=await locked(client,draftId);await manager(authority,row.request.source.scope);
  if(row.createdBy===authority.actorUserId)fail('A different authorized reviewer must review the material',403);
  // An uncertain signed review is reconciled by repeating the same receipt: it replays, never reviews again.
  if(receipt&&row.status==='reviewed'&&row.reviewedBy===authority.actorUserId&&row.revision===input.expectedRevision+1&&row.requestHash===input.requestHash){
   const prior=bindingFor(await signatureBindings(client,{recordIds:[],draftIds:[row.id]}),'material-approval',{draftId:row.id});
   if(prior&&prior.signatureId===receipt.signatureId&&prior.subjectHash===receipt.subjectHash)return {...row,replayed:true,signature:{signatureId:prior.signatureId,subjectHash:prior.subjectHash,signedAt:prior.signedAt}};}
  if(course.materialDraftId!==row.id||row.revision!==input.expectedRevision||row.requestHash!==input.requestHash||row.status!=='draft')fail('The exact current unreviewed draft is required');
  const signed=receipt?await approvalSubject(client,authority,row,course.materialDraftId):undefined;
  if(receipt&&signed)checkSignedDecision(receipt,'material-approval',authority.actorUserId,signed.subjectHash);
  if(input.accepted)await currentRights(row.request);
  const observed=input.accepted?await observeMaterialSource(authority,row.request.source):null;
  const updated=await client.queryOne<Draft>(`UPDATE acc_training_material_drafts SET status=$2,revision=revision+1,reviewed_by=$3,review_authority_hash=$4,review_reason=$5,reviewed_at=NOW() WHERE id=$1 RETURNING *`,[draftId,input.accepted?'reviewed':'rejected',authority.actorUserId,observed?.authorityHash??null,input.reason]);
  if(observed)await observeMaterialSource(authority,row.request.source,{authorityHash:observed.authorityHash});await event(client,updated!,authority.actorUserId,input.accepted?'training_material_reviewed':'training_material_rejected');
  if(!receipt||!signed)return updated!;
  const bound=await bindSignatureReceipt(client,receipt,await resolveSignature(authority,receipt,signed.subject),{decision:'material-approval',...signed,signerUserId:authority.actorUserId,draftId:row.id});
  if(!bound.replayed)await logAudit({userId:authority.actorUserId,courseId:row.courseId,action:'training_signature_bound',details:{draftId:row.id,...signatureAuditDetails(bound.binding)}},client);
  return {...updated!,replayed:bound.replayed,signature:{signatureId:bound.binding.signatureId,subjectHash:bound.binding.subjectHash,signedAt:bound.binding.signedAt}};
 });
}
/** The revision a review was made against: the draft head before its review event. */
async function reviewedRevision(client:Pick<TransactionClient,'queryOne'>,row:Draft){
 if(row.status==='draft')return row.revision;
 const reviewed=await client.queryOne<{revision:number}>("SELECT revision FROM acc_training_material_events WHERE draft_id=$1 AND action='training_material_reviewed'",[row.id]);
 if(!reviewed||!id(reviewed.revision-1))fail('Retained material review history is incomplete');return reviewed.revision-1;
}
/** The material-approval subject this person may sign: the current unreviewed head, for a reviewer about to accept
 * it, or an accepted draft, for its recorded reviewer. An author never approves their own material. */
async function approvalSubject(client:Pick<TransactionClient,'queryOne'>,authority:TrainingAuthorityContext,row:Draft,currentDraftId:string|null){
 if(row.createdBy===authority.actorUserId)fail('A different authorized reviewer must approve the material',403);
 if(row.status==='rejected')fail('A rejected material draft cannot be approved');
 if(row.status==='draft'&&currentDraftId!==row.id)fail('Only the current material draft can be reviewed');
 if(row.status!=='draft'&&row.reviewedBy!==authority.actorUserId)fail('Only the recorded reviewer can sign this material approval',403);
 const subject=materialApprovalSubject({draftId:row.id,draftRevision:await reviewedRevision(client,row),requestHash:row.requestHash,courseId:row.courseId,
  authorUserId:row.createdBy,sourceHash:row.request.source.sourceHash,context:row.request.source.scope});
 return {subject,subjectHash:hash(subject)};
}
/** GET /signature-subject for material approval: the exact subject, and whether it is already bound. */
export async function readMaterialSignatureSubject(authority:TrainingAuthorityContext,draftId:string){
 const prior=await draftById(database,draftId);await manager(authority,prior.request.source.scope);
 const read=await transaction(async client=>{await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const row=await draftById(client,prior.id),course=await client.queryOne<TrainingCourse>('SELECT * FROM acc_training_courses WHERE id=$1',[row.courseId]);
  const signed=await approvalSubject(client,authority,row,course?.materialDraftId??null);
  return {...signed,binding:bindingStatus(bindingFor(await signatureBindings(client,{recordIds:[],draftIds:[row.id]}),'material-approval',{draftId:row.id}))};
 });
 await manager(authority,prior.request.source.scope);return read;
}
/** POST /material-drafts/:id/approval-signature: the recorded reviewer signs a review already accepted, before or
 * after publication. Binding only: the review and any publication are never rewritten. */
export async function signMaterialApproval(authority:TrainingAuthorityContext,draftId:string,input:unknown){exact(input,['signatureReceipt']);const receipt=readSignatureReceipt(input.signatureReceipt);
 return transaction(async client=>{const prior=await draftById(client,draftId);
  const row=await client.queryOne<Draft>('SELECT * FROM acc_training_material_drafts WHERE id=$1 FOR UPDATE',[prior.id]);if(!row)fail('Draft custody missing');checkDraft(row);
  await manager(authority,row.request.source.scope);
  if(!['reviewed','published'].includes(row.status))fail('Only an accepted material review can be signed');
  const signed=await approvalSubject(client,authority,row,null);checkSignedDecision(receipt,'material-approval',authority.actorUserId,signed.subjectHash);
  const bound=await bindSignatureReceipt(client,receipt,await resolveSignature(authority,receipt,signed.subject),{decision:'material-approval',...signed,signerUserId:authority.actorUserId,draftId:row.id});
  if(!bound.replayed)await logAudit({userId:authority.actorUserId,courseId:row.courseId,action:'training_signature_bound',details:{draftId:row.id,...signatureAuditDetails(bound.binding)}},client);
  await manager(authority,row.request.source.scope);
  return {draftId:row.id,signed:true,replayed:bound.replayed,signature:{signatureId:bound.binding.signatureId,subjectHash:bound.binding.subjectHash,signedAt:bound.binding.signedAt}};
 });
}
/** Whole live projection, including disabled questions, is retained and hashed.
 * Database edits and seeding cannot silently turn unreviewed bytes into a publication. */
export async function materialRuntimeSnapshot(client:Pick<TransactionClient,'query'>,course:TrainingCourse){return {
 course:{id:course.id,courseCode:course.courseCode,courseName:course.courseName,description:course.description,version:course.version,contentRevision:course.contentRevision,durationMinutes:course.durationMinutes,passingScore:course.passingScore,requiredForRoles:course.requiredForRoles,regulatoryReference:course.regulatoryReference,active:course.active,validityPeriodDays:course.validityPeriodDays,materialScope:course.materialScope},
 slides:(await client.query('SELECT id,title,content,slide_type,order_index,media_url,interactive_config FROM acc_training_slides WHERE course_id=$1 ORDER BY order_index,id',[course.id])).rows,
 questions:(await client.query('SELECT id,question_text,question_type,options,explanation,order_index,active FROM acc_training_questions WHERE course_id=$1 ORDER BY order_index,id',[course.id])).rows};}
export async function publishedMaterial(client:Pick<TransactionClient,'query'|'queryOne'>,course:TrainingCourse):Promise<Publication|null>{if(!course.materialScope)return null;
 const pub=course.materialPublicationId?await client.queryOne<Publication>('SELECT * FROM acc_training_material_publications WHERE id=$1 AND course_id=$2',[course.materialPublicationId,course.id]):null;
 if(!pub||pub.contentRevision!==course.contentRevision||pub.runtimeHash!==hash(await materialRuntimeSnapshot(client,course)))fail('The exact reviewed course publication is unavailable; ask the training manager to reassess it');return checkPublication(client,pub,true);
}
export async function publishMaterialDraft(authority:TrainingAuthorityContext,draftId:string,input:unknown){exact(input,['expectedRevision','requestHash']);if(!id(input.expectedRevision))fail('Exact reviewed revision required',400);
 return transaction(async client=>{const {course,row}=await locked(client,draftId);await manager(authority,row.request.source.scope);
  if(row.createdBy!==authority.actorUserId)fail('Only the current author can publish this reviewed draft',403);
  if(row.status==='published'&&row.revision===input.expectedRevision+1&&row.requestHash===input.requestHash){const prior=await client.queryOne<Publication>('SELECT * FROM acc_training_material_publications WHERE draft_id=$1',[row.id]);if(!prior)fail('Publication custody missing');await checkPublication(client,prior);return {draft:row,publication:prior.receipt,replay:true};}
  if(course.materialDraftId!==row.id||row.status!=='reviewed'||row.revision!==input.expectedRevision||row.requestHash!==input.requestHash||!row.reviewedBy||!row.reviewAuthorityHash)fail('Publish the exact current independently reviewed draft');
  if(row.request.courseId!==null&&course.contentRevision!==row.request.expectedContentRevision)fail('Live course changed after drafting');
  // A Part 11 approval bound before publication is named in the receipt; one signed later is read from its binding.
  const approval=bindingFor(await signatureBindings(client,{recordIds:[],draftIds:[row.id]}),'material-approval',{draftId:row.id});
  if(approval&&approval.signerUserId!==row.reviewedBy)fail('Retained material approval signature does not name the reviewer');
  const opts={authorityHash:row.authorAuthorityHash,reviewer:{userId:row.reviewedBy,authorityHash:row.reviewAuthorityHash}};
  await observeMaterialSource(authority,row.request.source,opts);await currentRights(row.request);const m=row.request.material;
  const provenance=row.request.provenance;
  const credit=provenance?'<p>'+escape(provenance.objective)+'</p><ul>'+provenance.sources.map(s=>'<li>'+escape(s.attribution)+' · '+escape(s.license)+' · '+escape(s.accessibility)+'</li>').join('')+'</ul>':'';
  await client.query('DELETE FROM acc_training_slides WHERE course_id=$1',[course.id]);await client.query('DELETE FROM acc_training_questions WHERE course_id=$1',[course.id]);
  for(const [i,l] of m.lessons.entries())await client.query("INSERT INTO acc_training_slides(course_id,title,content,slide_type,order_index) VALUES($1,$2,$3,'text',$4)",[course.id,l.title,materialLessonHtml(l)+credit,i]);
  for(const [i,q] of m.questions.entries())await client.query('INSERT INTO acc_training_questions(course_id,question_text,question_type,options,explanation,order_index) VALUES($1,$2,$3,$4::jsonb,$5,$6)',[course.id,q.questionText,q.questionType,JSON.stringify(q.options),q.explanation,i]);
  const current=await client.queryOne<TrainingCourse>(`UPDATE acc_training_courses SET course_name=$2,description=$3,version=$4,passing_score=$5,duration_minutes=$6,
   validity_period_days=$7,active=$8,required_for_roles='[]'::jsonb,regulatory_reference=NULL,updated_at=NOW() WHERE id=$1 RETURNING *`,[course.id,m.courseName,m.description,m.version,m.passingScore,m.durationMinutes,m.validityPeriodDays,m.active]);
  const runtime=await materialRuntimeSnapshot(client,current!),publicationId=randomUUID();
  const receipt={schemaVersion:'training-material-publication/1',publicationId,courseId:course.id,draftId:row.id,requestHash:row.requestHash,contentRevision:current!.contentRevision,courseVersion:m.version,runtimeHash:hash(runtime),source:row.request.source,authorUserId:row.createdBy,reviewerUserId:row.reviewedBy,reviewReason:row.reviewReason,reviewedAt:row.reviewedAt,publishedAt:new Date().toISOString(),clinicalAdequacyClaimed:false,
   reviewSignature:approval?{signatureId:approval.signatureId,subjectHash:approval.subjectHash}:null};
  await client.query('INSERT INTO acc_training_material_publications(id,course_id,draft_id,content_revision,runtime_hash,runtime_snapshot,receipt) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)',[publicationId,course.id,row.id,current!.contentRevision,receipt.runtimeHash,JSON.stringify(runtime),JSON.stringify(receipt)]);
  await client.query('UPDATE acc_training_courses SET material_publication_id=$2 WHERE id=$1',[course.id,publicationId]);
  await observeMaterialSource(authority,row.request.source,opts);await currentRights(row.request);
  const updated=await client.queryOne<Draft>("UPDATE acc_training_material_drafts SET status='published',revision=revision+1 WHERE id=$1 RETURNING *",[row.id]);await event(client,updated!,authority.actorUserId,'training_material_published');return {draft:updated!,publication:receipt,replay:false};
 });
}
function applies(source:TrainingMaterialSource,scope:TrainingObligationScope){return source.scope.studyId===scope.studyId&&(source.scope.siteId===undefined||source.scope.siteId===scope.siteId)&&(!source.armIds.length||scope.armId!==undefined&&source.armIds.includes(scope.armId));}
export async function observePublication(authority:TrainingAuthorityContext,pub:Publication,learner:{userId:number;scope:TrainingObligationScope}){
 const source=pub.receipt.source as TrainingMaterialSource;if(!applies(source,learner.scope))fail('Material does not apply to the assigned training scope');return observeMaterialSource(authority,source,{learner});
}
/** Callers must supply real authenticated context for governed material; legacy
 * generic courses keep their existing behavior and gain no invented approval. */
export async function assertMaterialUse(authority:TrainingAuthorityContext|undefined,client:Pick<TransactionClient,'query'|'queryOne'>,course:TrainingCourse,learner?:{userId:number;scope:TrainingObligationScope}){
 if(unreviewedRegulatedSeed(course))throw problem(409,'TRAINING_SOURCE_REVIEW_REQUIRED','This seed release requires independent source review before training');
 if(course.portableReleaseHash){
   const check=authority?.portableAccess??authority?.programLearner?.requireCourse;
   if(!check)fail('An active program curriculum is required for this content',403);
   await check(client,course.id,'view');
 }
 if(!course.materialScope)return;if(!authority)fail('Authenticated material scope is required',403);const pub=(await publishedMaterial(client,course))!;

 const source=pub.receipt.source as TrainingMaterialSource;
 if(learner){const observed=await observePublication(authority,pub,learner);course.materialReady=true;return hash({publicationId:pub.id,observed,learner});}
 const assigned=(await client.query<TrainingObligation>("SELECT * FROM acc_training_obligations WHERE user_id=$1 AND course_id=$2 AND status='assigned' ORDER BY id",[authority.actorUserId,course.id])).rows;
 for(const row of assigned){if(!applies(source,row.scope))continue;const current=await resolveObligationScope(authority,'obligations:read',row.userId,row.scope);if(current.eligible&&current.roles.includes(row.role)){const observed=await observeMaterialSource(authority,source,{learner:{userId:row.userId,scope:row.scope}});course.materialReady=true;return hash({publicationId:pub.id,observed,obligationId:row.id,revision:row.revision,role:row.role});}}
 // Exact managers can inspect the published learner view; author answer keys
 // are available only from the separately authorized draft endpoint.
 const observed=await observeMaterialSource(authority,source);course.materialReady=true;return hash({publicationId:pub.id,observed});
}
/** One course-list request shares `seen` across its courses (PLAN-26 T-13): the actor's assigned obligations are read
 * once, and each distinct learner scope and manager scope is observed at the native authority once, not once per course. */
export type VisibilityObservations=Map<string,Promise<unknown>>;
function observeOnce<T>(seen:VisibilityObservations,key:string,read:()=>Promise<T>):Promise<T>{if(!seen.has(key))seen.set(key,read());return seen.get(key) as Promise<T>;}
export async function materialCourseVisible(authority:TrainingAuthorityContext|undefined,course:TrainingCourse,seen:VisibilityObservations=new Map()){
 if(course.portableReleaseHash||unreviewedRegulatedSeed(course)){if(!authority)return false;try{await assertMaterialUse(authority,database,course);return true;}
  catch(e){if([403,409].includes((e as {statusCode?:number}).statusCode??0))return false;throw e;}}
 if(!course.materialScope)return true;if(!authority)return false;
 const assigned=await observeOnce(seen,'own',async()=>(await query<TrainingObligation>('SELECT * FROM acc_training_obligations WHERE user_id=$1 AND status=$2 ORDER BY id',[authority.actorUserId,'assigned'])).rows);
 for(const row of assigned.filter(obligation=>obligation.courseId===course.id)){try{const scope=await observeOnce(seen,'scope:'+hash({userId:row.userId,scope:row.scope}),()=>resolveObligationScope(authority,'obligations:read',row.userId,row.scope));if(scope.eligible&&scope.roles.includes(row.role))return true;}catch(e){if(![403,409].includes((e as any).statusCode))throw e;}}
 try{await observeOnce(seen,'manager:'+hash(course.materialScope),()=>manager(authority,course.materialScope!));return true;}catch(e){if((e as any).statusCode===403)return false;throw e;}}
