import type {TransactionClient} from '../config/database';
import {verifyRecordAssessment} from './training-assessment-evidence';
import type {TrainingRecord} from '../types/training.types';
import {retainedRelease} from './training-portable-releases';
import {transaction} from '../config/database';
import {trainingEvidenceHash} from './audit.service';
import {isId, problem, requireActivePolicy,type ProgramCourse, type ProgramPolicy, type ProgramPrincipal} from './training-program';

export interface CourseIdentity {id:number; courseCode:string; courseName:string; version:string; contentRevision:number; active:boolean; materialScope?:unknown;
  portableReleaseHash?:string|null;passingScore?:number;validityPeriodDays?:number}
export interface ProgramCurriculum {
  read(policy:ProgramPolicy,principal:ProgramPrincipal):Promise<unknown>;
  requireCourse(tx:TransactionClient,policy:ProgramPolicy,principal:ProgramPrincipal,courseId:number,kind?:'quiz'|'view'):Promise<void>;
}

// Excludes database-assigned IDs so two isolated installations can import and attest identical lesson bytes.
export async function programContentHash(tx:TransactionClient,c:CourseIdentity){
  const slides=(await tx.query('SELECT title,content,slide_type,order_index,media_url,interactive_config FROM acc_training_slides WHERE course_id=$1 ORDER BY order_index,id',[c.id])).rows;
  const questions=(await tx.query('SELECT question_text,question_type,options,explanation,order_index FROM acc_training_questions WHERE course_id=$1 AND active=true ORDER BY order_index,id',[c.id])).rows;
  return trainingEvidenceHash({contract:'training-portable-content/1',courseCode:c.courseCode,version:c.version,slides,questions});
}

async function earned(tx:TransactionClient,policy:ProgramPolicy,person:ProgramPrincipal,course:ProgramCourse){
  if((course.completionKind??'quiz')==='quiz'){
    const record=await tx.queryOne<TrainingRecord>(`SELECT r.* FROM acc_training_records r JOIN acc_training_courses c ON c.id=r.course_id
      WHERE r.user_id=$1 AND c.course_code=$2 AND c.active AND c.content_revision=$3 AND c.version=$4 AND r.content_revision=$3 AND r.course_version=$4
      AND r.status='completed' AND r.assessment_receipt IS NOT NULL AND r.assessment_cycle_id IS NOT NULL AND (r.expiration_date IS NULL OR r.expiration_date>now())`,
      [person.learnerId,course.courseCode,course.contentRevision,course.version]);
    if(record){await verifyRecordAssessment(tx,record);if(record.assessmentEvidenceVerified===true)return true;}
  }
  const row=await tx.queryOne<{earned:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM (SELECT e.kind,e.expires_at FROM acc_training_learning_events e JOIN acc_training_courses c ON c.id=e.course_id WHERE e.learner_id=$1
      AND c.course_code=$2 AND e.content_revision=$3 AND c.version=$4 AND e.policy_version=$5 AND e.kind IN ('acknowledged','competence_recorded','competence_remediation') ORDER BY e.id DESC LIMIT 1) local
      WHERE kind IN ('acknowledged','competence_recorded') AND (expires_at IS NULL OR expires_at>now())
    UNION ALL
    SELECT 1 FROM (SELECT DISTINCT ON (source,external_id) disposition,expires_at,content_revision,course_version,policy_version FROM acc_training_program_credits
      WHERE learner_id=$1 AND course_code=$2
      ORDER BY source,external_id,sequence DESC) external
      WHERE disposition='accepted' AND content_revision=$3 AND course_version=$4 AND policy_version=$5 AND (expires_at IS NULL OR expires_at>now())) AS earned`,
    [person.learnerId,course.courseCode,course.contentRevision,course.version,policy.policyVersion]);
  return row?.earned===true;
}
async function courseAvailability(tx:TransactionClient,policy:ProgramPolicy,person:ProgramPrincipal,pin:ProgramCourse,course:CourseIdentity,cache:Map<string,string>=new Map()):Promise<string>{
  const known=cache.get(pin.courseCode);if(known)return known;
  function result(state:string){cache.set(pin.courseCode,state);return state;}
  if(!course.active||course.version!==pin.version||course.contentRevision!==pin.contentRevision||await programContentHash(tx,course)!==pin.contentHash)return result('release_changed');
  if(policy.mode==='introspection'&&course.materialScope)return 'native_scope_required';
  if(pin.releaseHash){
    if(course.portableReleaseHash!==pin.releaseHash||course.passingScore!==pin.passingScore||course.validityPeriodDays!==pin.validityPeriodDays)return 'release_changed';
    try{await retainedRelease(tx,policy,pin,course.id);}catch(e){if((e as {code?:string}).code==='TRAINING_RELEASE_UNAVAILABLE')return 'release_changed';throw e;}
  }
  for(const code of pin.prerequisites){
    const required=policy.courses.find(c=>c.courseCode===code);
    if(!required)return 'prerequisite_pending';
    const prereq=await tx.queryOne<CourseIdentity>('SELECT * FROM acc_training_courses WHERE course_code=$1',[required.courseCode]);
    if(!prereq||await courseAvailability(tx,policy,person,required,prereq,cache)!=='available'||!await earned(tx,policy,person,required))return result('prerequisite_pending');
  }
  return result('available');
}
export const postgresCurriculum:ProgramCurriculum={
  read:(policy,person)=>transaction(async tx=>{
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const items=[],cache=new Map<string,string>();
    for(const pin of policy.courses){
      const learner=pin.roles.includes(person.role);
      const assessor=pin.completionKind==='observed_practical'&&pin.assessorRoles?.includes(person.role)===true;
      if(!learner&&!assessor)continue;
      const c=await tx.queryOne<CourseIdentity>('SELECT * FROM acc_training_courses WHERE course_code=$1',[pin.courseCode]);
      const availability=c?await courseAvailability(tx,policy,person,assessor?{...pin,prerequisites:[]}:pin,c,assessor?new Map():cache):'release_missing';
      const release=availability==='available'&&c&&pin.releaseHash?await retainedRelease(tx,policy,pin,c.id):null;
      const {releaseHash:_releaseHash,assessorRoles:_assessors,...publicPin}=pin;
      items.push({...publicPin,...assessor?{assessorRoles:[person.role]}:{},courseId:c?.id??null,courseName:c?.courseName??null,availability,
        ...(release?{attribution:release.attribution,...release.linkOut?{linkOut:release.linkOut}:{}}:{}),
        credit:learner&&availability==='available'&&await earned(tx,policy,person,pin)?'recorded':'unconfirmed'});
    }
    return {schemaVersion:'training-program-curriculum/1',programId:policy.programId,policyVersion:policy.policyVersion,
      configured:policy.courses.length>0,personId:person.personId,observedAt:new Date().toISOString(),items};
  }),
  async requireCourse(tx,policy,person,courseId,kind){
    if(!isId(courseId))throw problem(400,'TRAINING_INVALID_COURSE','Invalid course ID');
    await requireActivePolicy(tx,policy);
    const course=await tx.queryOne<CourseIdentity>('SELECT * FROM acc_training_courses WHERE id=$1 FOR SHARE',[courseId]);
    const pin=policy.courses.find(c=>c.courseCode===course?.courseCode);
    const assessor=kind==='view'&&pin?.completionKind==='observed_practical'&&pin.assessorRoles?.includes(person.role);
    if(!course||!pin||!assessor&&!pin.roles.includes(person.role))throw problem(403,'TRAINING_COURSE_REFUSED','Course is outside this curriculum');
    if(kind==='quiz'&&(pin.completionKind??'quiz')!==kind)throw problem(409,'TRAINING_COMPLETION_KIND','This course uses a different completion method');
    if(await courseAvailability(tx,policy,person,assessor?{...pin,prerequisites:[]}:pin,course)!=='available')throw problem(409,'TRAINING_COURSE_PENDING','Pinned course or prerequisite is unavailable');
  },
};
