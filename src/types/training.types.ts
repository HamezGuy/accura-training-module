import type {
  ClinicalTrainingDuty, TrainingCourse as SharedTrainingCourse, TrainingQuizOption, TrainingRecord as SharedTrainingRecord,
} from '@accura-trial/shared-types';
import type {
  TrainingDutyPolicyProfile, TrainingImpactSource, TrainingMaterialSource, TrainingSignatureContext, TrainingSignatureDecision,
  TrainingSignatureReceipt, TrainingSignatureSubject,
} from '@accura-trial/shared-types/training-governance';

export type { TrainingComplianceStatus, TrainingQuizQuestion, TrainingQuizResult } from '@accura-trial/shared-types';
export type { SubmitQuizRequest, TrainingQuizAnswer, TrainingQuizSubmission } from '@accura-trial/shared-types/training-assessment';
export type {
  TrainingDutyPolicyProfile, TrainingImpactReviewSignatureSubject, TrainingImpactSource, TrainingInspectionEvidence, TrainingInspectionManifest,
  TrainingInspectionSegment, TrainingInspectionSegmentDescriptor, TrainingMaterialSignatureSubject, TrainingMaterialSource,
  TrainingRecordSignatureDecision, TrainingRecordSignatureSubject, TrainingSignatureConfirmation, TrainingSignatureContext,
  TrainingSignatureDecision, TrainingSignatureReceipt, TrainingSignatureReference, TrainingSignatureSubject,
} from '@accura-trial/shared-types/training-governance';

/** The shared course with the scope and publication state only this service keeps. */
export interface TrainingCourse extends SharedTrainingCourse {
  materialScope?: {studyId:number;siteId?:number} | null;
  portableReleaseHash?:string|null;
  materialDraftId?: string | null;
  materialPublicationId?: string | null;
  /** Request-local result; never a stored authorization flag. */
  materialReady?: boolean;
}

export interface CreateCourseRequest {
  courseCode: string;
  courseName: string;
  description?: string;
  version: string;
  durationMinutes?: number;
  passingScore: number;
  requiredForRoles: string[];
  regulatoryReference?: string;
  validityPeriodDays?: number;
}

export interface UpdateCourseRequest {
  courseName?: string;
  description?: string;
  version?: string;
  durationMinutes?: number;
  passingScore?: number;
  requiredForRoles?: string[];
  regulatoryReference?: string;
  active?: boolean;
  validityPeriodDays?: number;
}

export interface CreateQuestionRequest {
  questionText: string;
  questionType: 'multiple_choice' | 'true_false' | 'multi_select';
  options: TrainingQuizOption[];
  explanation?: string;
  orderIndex: number;
}

/** The shared record with what never leaves this service. */
export interface TrainingRecord extends SharedTrainingRecord {
  /** Internal evidence only; controllers must never expose stored quiz answers. */
  contentSnapshot?: unknown;
  /** Request-local integrity classification; never a persisted authorization grant. */
  assessmentEvidenceVerified?: boolean;
}

export interface TrainingComplianceCheck {
  userId: number;
  applicability: 'applicable'|'not_applicable';
  isCompliant: boolean;
  missingCount: number;
  expiredCount: number;
}

/** Native study/site/group IDs, never labels supplied as authorization evidence. */
export interface TrainingObligationScope { studyId: number; siteId?: number; armId?: number }
export interface TrainingObligationRequest {
  userId: number; courseId: number; contentRevision: number; role: string;
  scope: TrainingObligationScope; dueAt: string; reason: string;
}
export interface TrainingObligation {
  id: number; userId: number; courseId: number; courseVersion: string; contentRevision: number;
  role: string; scope: TrainingObligationScope; dueAt: string; reason: string;
  revision: number; status: 'assigned' | 'withdrawn'; assignedBy: number; createdAt: string; updatedAt: string;
  scopeObservation: unknown;
}
export interface TrainingObligationView extends TrainingObligation {
  courseName: string; currentContentRevision: number;
  readiness: 'withdrawn' | 'scope_changed' | 'scope_unavailable' | 'course_inactive' | 'retraining_required' | 'pending' | 'in_progress' | 'awaiting_verification' | 'complete';
  overdue: boolean; recordId: number | null; certificateNumber: string | null;
  completedLate: boolean; verifiedLate: boolean;
  completedAt: string | null; verifiedAt: string | null; verifiedBy: number | null;
}

export interface TrainingDutyReadinessRequest {
  /** /2 carries exactly a training-duty-policy/2 and is answered with training-duty-readiness/2. */
  schemaVersion: 'training-duty-readiness-request/1' | 'training-duty-readiness-request/2';
  nonce: string;
  policy: TrainingDutyPolicyProfile;
  /** Omitted only when evaluating the complete activation census. */
  actorUserId?: number;
  duty?: ClinicalTrainingDuty;
  armIds?: number[];
}

export type TrainingImpactAction =
  | {kind:'assign';request:TrainingObligationRequest}
  | {kind:'revise';obligationId:number;expectedRevision:number;request:TrainingObligationRequest}
  | {kind:'withdraw';obligationId:number;expectedRevision:number;reason:string};
export interface TrainingImpactPlanRequest {
  schemaVersion:'training-impact-plan/1';
  idempotencyKey:string;
  scope:{studyId:number;siteId?:number};
  source:TrainingImpactSource;
  reason:string;
  actions:TrainingImpactAction[];
}

/** Text lessons and assessed questions use the existing learner runtime. Citation
 * locators are author declarations; custody checks do not validate medical meaning. */
export interface TrainingMaterial {
  courseCode:string;courseName:string;description:string;version:string;passingScore:number;
  durationMinutes:number|null;validityPeriodDays:number;active:boolean;
  intendedUse:'synthetic_qualification'|'operator_authored';
  lessons:Array<{title:string;text:string;citations:Array<{fileId:string;locator:string}>}>;
  questions:Array<{questionText:string;questionType:'multiple_choice'|'true_false'|'multi_select';options:Array<{text:string;isCorrect:boolean}>;explanation:string}>;
}
export interface TrainingMaterialDraftRequest {
  schemaVersion:'training-material-draft/1';idempotencyKey:string;courseId:number|null;
  expectedContentRevision:number;expectedDraftId:string|null;source:TrainingMaterialSource;reason:string;material:TrainingMaterial;
  provenance?:import('../services/training-source-rights').TrainingAuthoringEvidence;
}

/** An append-only acc_training_decision_signatures row; signatureId is the EDC's own signature id. */
export interface TrainingSignatureBinding {
  id: number; signatureId: number; decision: TrainingSignatureDecision; requestKey: string; signerUserId: number; signedAt: string;
  context: TrainingSignatureContext; subject: TrainingSignatureSubject; subjectHash: string; receipt: TrainingSignatureReceipt;
  edcObservationHash: string; recordId: number | null; assessmentCycleId: string | null; draftId: string | null; impactPlanId: string | null; createdAt: string;
}

/** Training effort intervals (T-4, src/services/training-effort.service.ts): one per graded quiz attempt, completion
 * attestation and verification, recorded only while TRAINING_EFFORT_LEDGER_ENABLED=true. */
export type TrainingEffortKind = 'learning' | 'attestation' | 'verification';
export type TrainingEffortStartBasis = 'client-work-start' | 'server-cycle-start' | 'edc-signed-effort' | 'not-supplied';
/** What a decision route passes to the service: the X-Work-Started-At the EDC proxy forwarded (unchecked here; the
 * effort service applies the EDC rule) and the actor's current platform role from the authenticated identity. */
export interface TrainingEffortInput { workStartedAt?: string; actorRole?: string }
/** One of the learner's assigned obligations for the course at capture; it attributes the interval to its study,
 * site, arm and role. */
export interface TrainingEffortServed { obligationId: number; revision: number; role: string; scope: TrainingObligationScope }
/** One Arm-type group of the root in the EDC's resolve-due op `arms` census, exactly as the EDC answers it. */
export interface TrainingEffortArm {
  armId: number; classId: number; disclosureLevel: 'regimen' | 'cohort' | 'treatment-assignment' | null;
  groupStatus: number | null; lifecycleState: string | null; onboardedAt: string | null; onboardEventId: number | null;
}
export interface TrainingEffortHours {
  level: 'platform' | 'arm'; armId: number | null; role: string | null; roleBasis: 'obligation-role' | 'actor-platform-role';
  kind: TrainingEffortKind; hours: number; intervals: number; unknownIntervals: number; actors: number; disclosure: 'platform' | 'regimen-or-cohort';
}
export interface TrainingEffortLeadTime {
  status: 'measured' | 'open' | 'incomplete' | 'withheld'; days: number | null; startedAt: string | null; trainedAt: string | null;
  obligations: { assigned: number; complete: number } | null; learners: number | null; sites: number | null;
  trainedBeforeOnboarding: boolean | null; reason: string | null;
}
/** TrainingEffortSourceV1@1.0.0 (contracts/training-effort-source-v1.schema.json): hours by role and regimen or cohort
 * arm, and each arm's lead time from its EDC onboard event to fully trained staff, for one root study. */
export interface TrainingEffortSource {
  schemaVersion: 'TrainingEffortSourceV1@1.0.0'; scope: { studyId: number }; asOf: string; dataClass: 'synthetic' | 'not-stated';
  definitions: Record<'learning' | 'attestation' | 'verification' | 'startBasis' | 'roleBasis' | 'hours' | 'leadTime' | 'disclosure', string>;
  hours: TrainingEffortHours[];
  arms: Array<{ armId: number; disclosureLevel: TrainingEffortArm['disclosureLevel']; onboardedAt: string | null; onboardEventId: number | null; leadTime: TrainingEffortLeadTime }>;
  counts: { intervals: number; throughIntervalId: number | null }; limitations: string[]; sourceHash: string;
}
