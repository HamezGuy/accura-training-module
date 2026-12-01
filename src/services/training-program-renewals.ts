import {transaction} from '../config/database';
import {appendProgramEvent} from './training-program-credits';
import {requireActivePolicy,type ProgramPolicy} from './training-program';

/** Emit notices on the existing expiration schedule. A committed cursor observes each source/expiry once. */
export async function notifyProgramRenewals(p:ProgramPolicy){
  const pins=p.courses.filter(c=>c.renewalNoticeDays);if(!pins.length)return;
  await transaction(async tx=>{
    await requireActivePolicy(tx,p);
    for(const pin of pins){
      const notices=await tx.query<{learnerId:number;kind:string;expiresAt:Date;sourceKey:string}>(`WITH latest_credit AS (
        SELECT DISTINCT ON(source,external_id) * FROM acc_training_program_credits WHERE course_code=$1 ORDER BY source,external_id,sequence DESC
      ), latest_learning AS (
        SELECT DISTINCT ON(e.learner_id,e.course_id) e.* FROM acc_training_learning_events e JOIN acc_training_courses c ON c.id=e.course_id
        WHERE c.course_code=$1 AND e.kind IN ('acknowledged','competence_recorded','competence_remediation') AND e.policy_version=$2 AND e.content_revision=$3 ORDER BY e.learner_id,e.course_id,e.id DESC
      ), earned AS (
        SELECT learner_id,'credit:'||evidence_hash AS source_key,expires_at FROM latest_credit WHERE disposition='accepted' AND policy_version=$2 AND content_revision=$3
        UNION ALL SELECT learner_id,'learning:'||id,expires_at FROM latest_learning WHERE kind IN ('acknowledged','competence_recorded')
        UNION ALL SELECT r.user_id,'assessment:'||r.assessment_cycle_id,r.expiration_date FROM acc_training_records r JOIN acc_training_courses c ON c.id=r.course_id
          WHERE c.course_code=$1 AND r.status IN ('expired','completed') AND r.assessment_receipt IS NOT NULL AND r.content_revision=$3
      ), due AS (
        SELECT *,CASE WHEN expires_at<=now() THEN 'renewal_expired' ELSE 'renewal_due' END AS kind FROM earned WHERE expires_at<=now()+$4::integer*interval '1 day'
      ), inserted AS (
        INSERT INTO acc_training_program_notices(policy_version,source_key,kind,expires_at)
        SELECT $2,source_key,kind,expires_at FROM due ORDER BY source_key ON CONFLICT DO NOTHING RETURNING source_key,kind,expires_at
      ) SELECT d.learner_id,d.source_key,d.kind,d.expires_at FROM due d JOIN inserted i USING(source_key,kind,expires_at) ORDER BY d.source_key`,
        [pin.courseCode,p.policyVersion,pin.contentRevision,pin.renewalNoticeDays]);
      for(const notice of notices.rows)await appendProgramEvent(tx,notice.learnerId,notice.kind,{courseCode:pin.courseCode,version:pin.version,
        contentRevision:pin.contentRevision,policyVersion:p.policyVersion,expiresAt:notice.expiresAt,source:notice.sourceKey});
    }
  });
}
