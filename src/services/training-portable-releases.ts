import {open} from 'node:fs/promises';
import type {TransactionClient} from '../config/database';
import type {TrainingMaterial} from '../types/training.types';
import {trainingEvidenceHash as hash} from './audit.service';
import {isText,problem,type ProgramCourse,type ProgramPolicy} from './training-program';
import {sourceSha} from './training-source-rights';
import {escapeHtml} from './html-escape';

export interface PortableRelease {
  schemaVersion:'training-portable-release/1';courseCode:string;courseName:string;description:string;version:string;locale:string;
  provider:string;license:string;attribution:string;accessibility:string;author:string;reviewer:string;approvalRef:string;
  approvedAt:string;expiresAt:string|null;allowedPrograms:string[];rights:{host:boolean;redistribute:boolean};
  text:string;sha256:string;linkOut?:string;questions:TrainingMaterial['questions'];
}
export interface PortableReleaseStore {read():Promise<PortableRelease[]>}
export const filePortableReleases:PortableReleaseStore={
  async read(){
    const path=process.env.TRAINING_PORTABLE_CATALOG;if(!path)throw Error('Approved portable release catalog required');
    const f=await open(path,'r');
    try{
      const stat=await f.stat();if(!stat.isFile()||stat.size>4194304)throw Error('Invalid portable catalog size');
      const bytes=Buffer.alloc(stat.size+1);let offset=0;
      while(offset<bytes.length){const r=await f.read(bytes,offset,bytes.length-offset,null);if(!r.bytesRead)break;offset+=r.bytesRead;}
      if(offset!==stat.size)throw Error('Portable catalog changed during read');
      const releases=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
      if(!Array.isArray(releases)||releases.length>500)throw Error('Invalid portable catalog');return releases;
    }finally{await f.close();}
  },
};
export function validRelease(r:PortableRelease,p:ProgramPolicy,pin:ProgramCourse,now=Date.now()){
  if(!r||r.schemaVersion!=='training-portable-release/1'||hash(r)!==pin.releaseHash||r.courseCode!==pin.courseCode||r.version!==pin.version||r.locale!==pin.locale||
    ![r.courseName,r.provider,r.license,r.attribution,r.accessibility,r.author,r.reviewer,r.approvalRef].every(v=>isText(v,255))||
    r.author===r.reviewer||!isText(r.description,2000)||!isText(r.approvedAt,40)||!Number.isFinite(Date.parse(r.approvedAt))||Date.parse(r.approvedAt)>now||
    r.expiresAt!==null&&(!isText(r.expiresAt,40)||!Number.isFinite(Date.parse(r.expiresAt))||Date.parse(r.expiresAt)<=now)||
    !Array.isArray(r.allowedPrograms)||!r.allowedPrograms.includes(p.programId)||r.rights?.host!==true||r.rights.redistribute!==true||
    typeof r.text!=='string'||!r.text.trim()||Buffer.byteLength(r.text)>120000||sourceSha(r.text)!==r.sha256||
    !Array.isArray(r.questions)||r.questions.length>100||(pin.completionKind??'quiz')==='quiz'&&!r.questions.length)throw Error('Unapproved or expired portable training release');
  if(r.linkOut){const url=new URL(r.linkOut);if(url.protocol!=='https:'||url.username||url.password)throw Error('Invalid external course link');}
  for(const q of r.questions){
    if(!q||!isText(q.questionText,5000)||!isText(q.explanation,5000)||!['true_false','multiple_choice','multi_select'].includes(q.questionType)
      ||!Array.isArray(q.options)||q.options.length<2||q.options.length>12||q.questionType==='true_false'&&q.options.length!==2
      ||q.options.some(o=>!o||!isText(o.text,2000)||typeof o.isCorrect!=='boolean')||new Set(q.options.map(o=>o.text)).size!==q.options.length||
      !q.options.some(o=>o.isCorrect)||q.questionType!=='multi_select'&&q.options.filter(o=>o.isCorrect).length!==1)throw Error('Invalid assessed portable release');
  }
}
export function portableContents(r:PortableRelease){
  const content='<p>'+escapeHtml(r.text).replace(/\r\n|\r|\n/g,'<br>')+'</p><p>'+escapeHtml(r.attribution)+' · '+escapeHtml(r.license)+' · '+escapeHtml(r.accessibility)+'</p>';
  return {slides:[{title:r.courseName,content,slideType:'text',orderIndex:0,mediaUrl:null,interactiveConfig:null}],
    questions:r.questions.map((q,i)=>({...q,orderIndex:i}))};
}
export function portableContentDigest(r:PortableRelease){
  return hash({contract:'training-portable-content/1',courseCode:r.courseCode,version:r.version,...portableContents(r)});
}
export async function installPortableReleases(tx:TransactionClient,p:ProgramPolicy,store:PortableReleaseStore=filePortableReleases){
  const selected=p.courses.filter(c=>c.releaseHash);if(!selected.length)return;
  const catalog=await store.read();
  for(const pin of selected){
    const matches=catalog.filter(r=>hash(r)===pin.releaseHash);if(matches.length!==1)throw Error('Exact approved portable release missing');
    const r=matches[0];validRelease(r,p,pin);if(portableContentDigest(r)!==pin.contentHash)throw Error('Portable curriculum content digest mismatch');
    let course=await tx.queryOne<{id:number;portableReleaseHash:string;contentRevision:number;passingScore:number;validityPeriodDays:number}>(
      'SELECT id,portable_release_hash,content_revision,passing_score,validity_period_days FROM acc_training_courses WHERE course_code=$1 FOR UPDATE',[r.courseCode]);
    if(course&&!course.portableReleaseHash)throw Error('Existing course code requires explicit catalog reconciliation');
    if(course&&course.portableReleaseHash===pin.releaseHash&&course.passingScore===pin.passingScore&&course.validityPeriodDays===pin.validityPeriodDays){
      if(course.contentRevision!==pin.contentRevision)throw Error('Portable course revision mismatch');continue;
    }
    if(!course)course=await tx.queryOne('INSERT INTO acc_training_courses(course_code,course_name,description,version,passing_score,validity_period_days,active,portable_release_hash) VALUES($1,$2,$3,$4,$5,$6,true,$7) RETURNING id',[r.courseCode,r.courseName,r.description,r.version,pin.passingScore,pin.validityPeriodDays,pin.releaseHash]);
    else await tx.query('UPDATE acc_training_courses SET course_name=$2,description=$3,version=$4,passing_score=$5,validity_period_days=$6,portable_release_hash=$7 WHERE id=$1',[course.id,r.courseName,r.description,r.version,pin.passingScore,pin.validityPeriodDays,pin.releaseHash]);
    if(!course)throw Error('Portable course unavailable');
    await tx.query('DELETE FROM acc_training_slides WHERE course_id=$1',[course.id]);
    await tx.query('DELETE FROM acc_training_questions WHERE course_id=$1',[course.id]);
    const {slides,questions}=portableContents(r);
    for(const slide of slides)await tx.query('INSERT INTO acc_training_slides(course_id,title,content,slide_type,order_index) VALUES($1,$2,$3,$4,$5)',[course.id,slide.title,slide.content,slide.slideType,slide.orderIndex]);
    for(const q of questions)await tx.query('INSERT INTO acc_training_questions(course_id,question_text,question_type,options,explanation,order_index) VALUES($1,$2,$3,$4::jsonb,$5,$6)',[course.id,q.questionText,q.questionType,JSON.stringify(q.options),q.explanation,q.orderIndex]);
    const head=await tx.queryOne<{contentRevision:number}>('SELECT content_revision FROM acc_training_courses WHERE id=$1',[course.id]);
    if(head?.contentRevision!==pin.contentRevision)throw Error('Provisioned revision differs from approved curriculum');
    await tx.query('INSERT INTO acc_training_portable_releases(hash,course_id,release) VALUES($1,$2,$3::jsonb) ON CONFLICT(hash) DO NOTHING',[pin.releaseHash,course.id,JSON.stringify(r)]);
  }
}
export async function retainedRelease(tx:Pick<TransactionClient,'queryOne'>,p:ProgramPolicy,pin:ProgramCourse,courseId:number){
  const row=await tx.queryOne<{release:PortableRelease}>('SELECT release FROM acc_training_portable_releases WHERE hash=$1 AND course_id=$2',[pin.releaseHash,courseId]);
  try{if(!row)throw Error();validRelease(row.release,p,pin);}catch{throw problem(409,'TRAINING_RELEASE_UNAVAILABLE','The approved content release is unavailable');}
  return row.release;
}
