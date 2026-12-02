import { randomUUID } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/environment';
import { queryOne, type TransactionClient } from '../config/database';
import { trainingEvidenceHash } from './audit.service';
import { authorizeTrainingTargets, type TrainingAuthorityContext } from './training-authority.service';
import { programPolicy, programScope, type ProgramScope } from './training-program';
import type { AssessmentReceipt } from './training-assessment-evidence';
import type { TrainingCourse, TrainingRecord } from '../types/training.types';

export function generateCertificateNumber(courseCode: string, userId: number): string {
  const timestamp = Date.now().toString(36).toUpperCase();
  const uniqueSuffix = uuidv4().substring(0, 6).toUpperCase();
  return `AT-CERT-${courseCode.toUpperCase()}-${userId}-${timestamp}-${uniqueSuffix}`;
}

export function calculateExpirationDate(validityDays?: number | null): Date {
  const days = validityDays ?? config.training.certificateValidityDays;
  const expiration = new Date();
  expiration.setDate(expiration.getDate() + days);
  return expiration;
}

export function isCertificateExpired(expirationDate: string | Date | null): boolean {
  if (!expirationDate) return false;
  const expDate = typeof expirationDate === 'string' ? new Date(expirationDate) : expirationDate;
  return expDate < new Date();
}

/**
 * PLAN-26 T-14. A pass issues a certificate document in the same transaction as its assessment: a durable identity
 * (certificateId) beside the human certificate number, the issuing installation, the learner's installation-local ID,
 * the exact course revision and the sealed assessment receipt it rests on. The document is append-only and hashed;
 * its number is its verification reference (GET /api/training/certificates/:number). It carries no name and no
 * answers. Status is never stored: it is read from the live record when the certificate is verified.
 */
export interface TrainingCertificateDocument {
  schemaVersion: 'training-certificate/1';
  certificateId: string;
  certificateNumber: string;
  issuer: ProgramScope;
  learnerId: number;
  course: { courseId: number; courseCode: string; courseName: string; courseVersion: string; contentRevision: number };
  assessment: { receiptId: string; receiptHash: string; cycleId: string; attemptNumber: number; score: number; passingScore: number };
  issuedAt: string;
  expiresAt: string | null;
}
export type TrainingCertificateStatus = 'valid' | 'expired' | 'superseded';
/** Fresh numbers drawn before an issue is refused (each draw is checked against every certificate and record). */
export const CERTIFICATE_ISSUE_ATTEMPTS = 5;

/** Retain the certificate of a passing, sealed receipt. False when its number is already held by another certificate
 * or by a legacy record; the caller draws a fresh number, reseals and tries again. */
export async function issueCertificate(client: TransactionClient, input: { receipt: AssessmentReceipt; course: TrainingCourse; issuedAt: string }): Promise<boolean> {
  const { receipt, course } = input;
  const number = receipt.result.certificateNumber;
  if (!receipt.result.passed || typeof number !== 'string') throw new Error('Only a passing assessment issues a certificate');
  // The issuer is this installation's bound program identity (bindProgramDatabase, at every startup). A database whose
  // migrations ran without that binding (a test or tool run) uses the configured policy: the identity startup binds,
  // and startup refuses a configured policy that differs from a stored binding.
  const binding = await client.queryOne<{ identity: ProgramScope }>('SELECT identity FROM acc_training_program_binding WHERE singleton=true');
  const document: TrainingCertificateDocument = {
    schemaVersion: 'training-certificate/1', certificateId: randomUUID(), certificateNumber: number,
    issuer: programScope(binding?.identity ?? programPolicy()),
    learnerId: receipt.actorUserId,
    course: { courseId: receipt.courseId, courseCode: course.courseCode, courseName: course.courseName, courseVersion: receipt.courseVersion, contentRevision: receipt.contentRevision },
    assessment: { receiptId: receipt.id, receiptHash: receipt.hash, cycleId: receipt.cycleId, attemptNumber: receipt.attemptNumber,
      score: receipt.result.score, passingScore: course.passingScore },
    issuedAt: input.issuedAt, expiresAt: receipt.result.expirationDate ?? null,
  };
  const { rows } = await client.query<{ id: string }>(`INSERT INTO acc_training_certificates
    (id,certificate_number,record_id,user_id,course_id,assessment_receipt_id,document,document_hash,issued_at)
    SELECT $1::uuid,$2::varchar,$3::integer,$4::integer,$5::integer,$6::uuid,$7::jsonb,$8::text,$9::timestamptz
    WHERE NOT EXISTS(SELECT 1 FROM acc_training_records WHERE certificate_number=$2::varchar)
    ON CONFLICT (certificate_number) DO NOTHING RETURNING id`,
    [document.certificateId, number, receipt.recordId, receipt.actorUserId, receipt.courseId, receipt.id, JSON.stringify(document),
      trainingEvidenceHash(document), input.issuedAt]);
  return rows.length === 1;
}

interface RetainedCertificate { id: string; certificateNumber: string; recordId: number; userId: number; courseId: number;
  assessmentReceiptId: string; document: TrainingCertificateDocument; documentHash: string }
const refuse = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };

/** Verify a certificate by its number: the retained document and its hash, the sealed receipt it names, and its present
 * status from the live record. The learner reads their own; anyone else needs current read authority over the learner,
 * observed before the read and rechecked after it. */
export async function readCertificate(authority: TrainingAuthorityContext, certificateNumber: string, now = Date.now()) {
  if (typeof certificateNumber !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(certificateNumber)) refuse(400, 'An exact certificate number is required');
  const certificate = await queryOne<RetainedCertificate>('SELECT * FROM acc_training_certificates WHERE certificate_number=$1', [certificateNumber]);
  if (!certificate) return refuse(404, 'No certificate document is retained for this number');
  const own = certificate.userId === authority.actorUserId;
  const admission = own ? undefined : await authorizeTrainingTargets(authority, 'records:read', [certificate.userId]);
  if (admission && !admission.decisions[0]?.allowed) refuse(404, 'No certificate document is retained for this number');
  const document = certificate.document;
  const receipt = await queryOne<{ assessment: AssessmentReceipt }>(
    "SELECT assessment FROM acc_training_record_history WHERE event_kind='quiz_attempt' AND record_id=$1 AND assessment->>'id'=$2", [certificate.recordId, certificate.assessmentReceiptId]);
  if (trainingEvidenceHash(document) !== certificate.documentHash || document.schemaVersion !== 'training-certificate/1' || document.certificateId !== certificate.id
    || document.certificateNumber !== certificate.certificateNumber || document.learnerId !== certificate.userId || document.course.courseId !== certificate.courseId
    || document.assessment.receiptId !== certificate.assessmentReceiptId || !receipt || receipt.assessment.hash !== document.assessment.receiptHash
    || receipt.assessment.result.certificateNumber !== certificate.certificateNumber || receipt.assessment.result.passed !== true) {
    refuse(409, 'Retained certificate integrity failed');
  }
  const record = await queryOne<Pick<TrainingRecord, 'status' | 'certificateNumber' | 'expirationDate'>>(
    'SELECT status,certificate_number,expiration_date FROM acc_training_records WHERE id=$1 AND user_id=$2', [certificate.recordId, certificate.userId]);
  const current = record?.certificateNumber === certificate.certificateNumber;
  const lapsed = document.expiresAt !== null && Date.parse(document.expiresAt) <= now;
  const status: TrainingCertificateStatus = !current ? 'superseded' : record!.status === 'expired' || lapsed ? 'expired' : record!.status === 'completed' ? 'valid' : 'superseded';
  if (admission) {
    const checked = await authorizeTrainingTargets(authority, 'records:read', [certificate.userId], { scopeFingerprint: admission.scopeFingerprint });
    if (!checked.decisions[0]?.allowed) refuse(403, 'Training access changed during the request');
  }
  return { schemaVersion: 'training-certificate-verification/1', document, documentHash: certificate.documentHash, status, observedAt: new Date(now).toISOString() };
}
