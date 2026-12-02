import { Response } from 'express';
import { isRecordedTrainingQuizResult, isStartedTrainingRecord, type SubmitQuizRequest } from '@accura-trial/shared-types/training-assessment';
import { AuthRequest } from '../middleware/auth.middleware';
import * as trainingService from '../services/training.service';
import { logAudit } from '../services/audit.service';
import { transaction } from '../config/database';
import { exactPositiveId } from '../middleware/validation.middleware';
import { mapRecordToDto } from '../services/training-record-dto';
import {
  TrainingCourse,
  TrainingRecord,
  TrainingComplianceStatus,
  TrainingComplianceCheck,
  TrainingQuizQuestion,
  TrainingEffortInput,
} from '../types/training.types';

/** T-4 effort input of a training decision: the work start the EDC proxy forwards as X-Work-Started-At (the effort
 * service applies the EDC rule to it) and the actor's current platform role from the authenticated identity. */
function effortInput(req: AuthRequest): TrainingEffortInput {
  return { workStartedAt: req.get('x-work-started-at'), actorRole: req.user!.role };
}

// ============================================================================
// Course Endpoints
// ============================================================================

export async function getCourses(req: AuthRequest, res: Response): Promise<void> {
  const activeOnly = req.query['activeOnly'] !== 'false';
  const role = req.query['role'] as string | undefined;

  const courses = await trainingService.getCourses({ activeOnly, role },req.trainingAuthority!);

  const dto: TrainingCourse[] = courses.map(mapCourseToDto);

  res.json({ success: true, data: dto });
}

export async function getCourseById(req: AuthRequest, res: Response): Promise<void> {
  const courseId = parseInt(req.params['id'], 10);
  const includeQuestions = req.query['includeQuestions'] === 'true';

  const course = await trainingService.getCourseById(courseId, includeQuestions,undefined,req.trainingAuthority!);

  if (!course) {
    res.status(404).json({ success: false, message: 'Course not found' });
    return;
  }

  const dto: TrainingCourse = mapCourseToDto(course);
  res.json({ success: true, data: dto });
}

export async function createCourse(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const course = await transaction(async (client) => {
    const created = await trainingService.createCourse(req.body, userId, client);
    await logAudit({
      userId,
      action: 'course_created',
      courseId: created.id,
      details: { courseCode: created.courseCode, courseName: created.courseName },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    }, client);
    return created;
  });

  const dto: TrainingCourse = mapCourseToDto(course);
  res.status(201).json({ success: true, data: dto });
}

export async function updateCourse(req: AuthRequest, res: Response): Promise<void> {
  const courseId = parseInt(req.params['id'], 10);
  const userId = req.user!.userId;

  const course = await transaction(async (client) => {
    const updated = await trainingService.updateCourse(courseId, req.body, client);
    if (updated) await logAudit({
      userId,
      action: 'course_updated',
      courseId: updated.id,
      details: { changes: req.body },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    }, client);
    return updated;
  });

  if (!course) {
    res.status(404).json({ success: false, message: 'Course not found' });
    return;
  }

  const dto: TrainingCourse = mapCourseToDto(course);
  res.json({ success: true, data: dto });
}

export async function addQuestions(req: AuthRequest, res: Response): Promise<void> {
  const courseId = parseInt(req.params['id'], 10);
  const userId = req.user!.userId;

  const questions = await transaction(async (client) => {
    const existing = await trainingService.getCourseById(courseId, false, client);
    if (!existing) return null;
    const added = await trainingService.addQuestions(courseId, req.body.questions, client);
    await logAudit({
      userId,
      action: 'questions_added',
      courseId,
      details: { count: added.length },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    }, client);
    return added;
  });
  if (!questions) {
    res.status(404).json({ success: false, message: 'Course not found' });
    return;
  }

  const dto: TrainingQuizQuestion[] = questions.map(mapQuestionToDto);
  res.status(201).json({ success: true, data: dto });
}

// ============================================================================
// Training Record Endpoints
// ============================================================================

/** PLAN-26 T-13: `limit` (1 to 500; the service defaults it to 200) and the opaque `after` cursor of the previous page;
 * anything else is refused. Every paged answer carries `page.next`: null once the read is complete, otherwise the cursor. */
function readPage(req: AuthRequest): trainingService.ReadPage {
  const query = req.query as Record<string, unknown>;
  if (Object.keys(query).some(key => !['limit', 'after'].includes(key))) throw Object.assign(new Error('Only limit and after page parameters are accepted'), { statusCode: 400 });
  const limit = exactPositiveId(query['limit'], 'page size');
  const after = query['after'];
  if (after !== undefined && (typeof after !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(after))) throw Object.assign(new Error('Invalid page cursor'), { statusCode: 400 });
  return { ...(limit === undefined ? {} : { limit }), ...(after === undefined ? {} : { after: after as string }) };
}
const pageOf = (read: { limit: number; next: string | null }) => ({ limit: read.limit, next: read.next, complete: read.next === null });

export async function getMyRecords(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const records = await trainingService.getMyRecords(userId, readPage(req));

  const dto: TrainingRecord[] = records.rows.map(mapRecordToDto);
  res.json({ success: true, data: dto, page: pageOf(records) });
}

export async function getUserRecords(req: AuthRequest, res: Response): Promise<void> {
  const userId = exactPositiveId(req.params['userId'], 'user ID')!;
  const records = await trainingService.getUserRecords(userId, req.trainingAuthority!, readPage(req));

  const dto: TrainingRecord[] = records.rows.map(mapRecordToDto);
  res.json({ success: true, data: dto, page: pageOf(records) });
}

export async function startTraining(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const courseId = exactPositiveId(req.params['courseId'], 'course ID')!;

  const revision: number | undefined = req.body?.contentRevision;
  // A governed course's native material observation is made before the start transaction opens (PLAN-26 T-08).
  const observed = await trainingService.observeTrainingStart(courseId, req.trainingAuthority!);
  const record = await transaction(async (client) => {
    const started = await trainingService.startTraining(userId, courseId, client, revision, req.trainingAuthority!, observed);
    // pg returns Date instances. Validate the learner's JSON projection before
    // committing the start and its audit row.
    const dto: unknown = JSON.parse(JSON.stringify(mapRecordToDto(started)));
    if (!isStartedTrainingRecord(dto) || dto.userId !== userId || dto.courseId !== courseId
      || (revision !== undefined && dto.contentRevision !== revision)) throw new Error('Invalid started assessment record');
    await logAudit({
      userId,
      action: 'training_started',
      recordId: started.id,
      courseId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    }, client);
    return dto;
  });

  res.json({ success: true, data: record });
}

export async function submitQuiz(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const courseId = exactPositiveId(req.params['courseId'], 'course ID')!;
  const body: SubmitQuizRequest = req.body;

  // The service observes native authority first and then opens its own short write transaction (PLAN-26 T-08); it
  // checks the result against the installed contract before that transaction commits. The HTTP boundary checks again.
  const result = await trainingService.submitQuiz(userId, courseId, body.answers, undefined, body.contentRevision, req.trainingAuthority!,
    { recordId: body.recordId, cycleId: body.cycleId, requestId: body.requestId },
    { ipAddress: req.ip, userAgent: req.headers['user-agent'] }, effortInput(req));
  if (!isRecordedTrainingQuizResult(result, body.cycleId)) throw new Error('Training assessment returned an invalid result for this cycle');

  res.json({ success: true, data: result });
}

export async function verifyTraining(req: AuthRequest, res: Response): Promise<void> {
  const recordId = exactPositiveId(req.params['recordId'], 'training record ID')!;
  const { notes, signatureReceipt } = req.body;

  // The service observes the verifier's authority first, then writes the verification audit (and a signature
  // binding's) in its own transaction (PLAN-26 T-08).
  const result = await trainingService.verifyTraining(recordId, req.trainingAuthority!, notes, undefined,
    { signatureReceipt, auditContext: { ipAddress: req.ip, userAgent: req.headers['user-agent'] }, effort: effortInput(req) });

  res.json({ success: true, data: result });
}

// ============================================================================
// Part 11 Signature Endpoints
// ============================================================================

export async function attestTraining(req: AuthRequest, res: Response): Promise<void> {
  const recordId = exactPositiveId(req.params['recordId'], 'training record ID')!;
  const result = await trainingService.attestTraining(recordId, req.trainingAuthority!, req.body.signatureReceipt,
    { ipAddress: req.ip, userAgent: req.headers['user-agent'] }, effortInput(req));
  res.json({ success: true, data: result });
}

export async function signTrainingVerification(req: AuthRequest, res: Response): Promise<void> {
  const recordId = exactPositiveId(req.params['recordId'], 'training record ID')!;
  const result = await trainingService.signTrainingVerification(recordId, req.trainingAuthority!, req.body.signatureReceipt,
    { ipAddress: req.ip, userAgent: req.headers['user-agent'] });
  res.json({ success: true, data: result });
}

/** Completion subjects of GET /signature-subject; the route dispatches material approval to the material service. */
export async function getRecordSignatureSubject(req: AuthRequest, res: Response): Promise<void> {
  const kind = req.query['kind'];
  if ((kind !== 'completion-attestation' && kind !== 'verification')
    || Object.keys(req.query).some(key => !['kind', 'recordId', 'studyId', 'siteId'].includes(key))) {
    throw Object.assign(new Error('Exact signature kind, record and study or site context required'), { statusCode: 400 });
  }
  const recordId = exactPositiveId(req.query['recordId'], 'training record ID'), studyId = exactPositiveId(req.query['studyId'], 'study ID');
  const siteId = exactPositiveId(req.query['siteId'], 'site ID');
  if (!recordId || !studyId) throw Object.assign(new Error('Exact signature kind, record and study or site context required'), { statusCode: 400 });
  const subject = await trainingService.readRecordSignatureSubject(req.trainingAuthority!,
    { kind, recordId, context: { studyId, ...(siteId === undefined ? {} : { siteId }) } });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: subject });
}

// ============================================================================
// Course Content Endpoint
// ============================================================================

export async function getCourseContent(req: AuthRequest, res: Response): Promise<void> {
  const courseId = parseInt(req.params['id'], 10);

  const content = await trainingService.getCourseContent(courseId,undefined,req.trainingAuthority!);

  if (!content) {
    res.status(404).json({ success: false, message: 'Course not found' });
    return;
  }

  res.json({
    success: true,
    data: {
      course: mapCourseToDto(content.course),
      slides: content.slides.map((s) => ({
        id: s.id,
        courseId: s.courseId,
        title: s.title,
        content: s.content,
        slideType: s.slideType,
        orderIndex: s.orderIndex,
        mediaUrl: s.mediaUrl,
        interactiveConfig: s.interactiveConfig,
      })),
      questions: content.questions,
    },
  });
}

// ============================================================================
// Compliance Endpoints
// ============================================================================

export async function getComplianceStatus(req: AuthRequest, res: Response): Promise<void> {
  const userId = exactPositiveId(req.query['userId'], 'user ID');
  const studyId = exactPositiveId(req.query['studyId'], 'study ID');

  const statuses = await trainingService.getComplianceStatus(req.trainingAuthority!, { userId, studyId });

  const dto: TrainingComplianceStatus[] = statuses.map((s) => ({
    userId: s.userId,
    username: s.username,
    userFullName: s.userFullName,
    role: s.role,
    totalRequired: s.totalRequired,
    completed: s.completed,
    expired: s.expired,
    pending: s.pending,
    applicability:s.applicability,
    compliancePercentage: s.compliancePercentage,
    isCompliant: s.isCompliant,
    missingCourses: s.missingCourses,
    totalObligations: s.totalObligations,
    completedObligations: s.completedObligations,
    overdueObligations: s.overdueObligations,
  }));

  res.json({ success: true, data: dto });
}

export async function getExpiringTraining(req: AuthRequest, res: Response): Promise<void> {
  const days = exactPositiveId(req.query['days'], 'number of days') ?? 30;
  const records = await trainingService.getExpiringTraining(req.trainingAuthority!, days);

  const dto: TrainingRecord[] = records.map(mapRecordToDto);
  res.json({ success: true, data: dto });
}

export async function checkCompliance(req: AuthRequest, res: Response): Promise<void> {
  const userId = exactPositiveId(req.params['userId'], 'user ID')!;
  const result = await trainingService.checkUserCompliance(userId, req.trainingAuthority!);

  const dto: TrainingComplianceCheck = {
    userId: result.userId,
    applicability:result.applicability,
    isCompliant: result.isCompliant,
    missingCount: result.missingCount,
    expiredCount: result.expiredCount,
  };

  res.json({ success: true, data: dto });
}

// ============================================================================
// DTO Mappers
// ============================================================================

function mapCourseToDto(course: TrainingCourse): TrainingCourse {
  return {
    id: course.id,
    courseCode: course.courseCode,
    courseName: course.courseName,
    description: course.description,
    version: course.version,
    contentRevision: course.contentRevision,
    durationMinutes: course.durationMinutes,
    passingScore: course.passingScore,
    requiredForRoles: course.requiredForRoles,
    regulatoryReference: course.regulatoryReference,
    active: course.active,
    validityPeriodDays: course.validityPeriodDays,
    createdBy: course.createdBy,
    createdAt: course.createdAt,
    updatedAt: course.updatedAt,
    materialScope:course.materialScope??null,
    materialPublicationId:course.materialPublicationId??null,
    ...(course.questions ? { questions: course.questions.map(mapQuestionToDto) } : {}),
  };
}

function mapQuestionToDto(q: TrainingQuizQuestion): TrainingQuizQuestion {
  return {
    id: q.id,
    courseId: q.courseId,
    questionText: q.questionText,
    questionType: q.questionType,
    options: q.options,
    explanation: q.explanation,
    orderIndex: q.orderIndex,
  };
}

export async function getMyRecordHistory(req: AuthRequest, res: Response): Promise<void> {
  const history = await trainingService.getMyRecordHistory(req.user!.userId, readPage(req));
  res.json({success: true, data: history.rows.map(row => ({...row, record: mapRecordToDto(row.record)})), page: pageOf(history)});
}

// ============================================================================
// Learning Paths
// ============================================================================

const LEARNING_PATHS = [
  { id: 'coordinator-path', name: 'Site Coordinator Path', description: 'Essential training for CRCs — data entry, patient management, queries, and e-signatures.', targetRole: 'coordinator', courseCodes: ['LOGIN-NAV','DATA-ENTRY','PATIENT-MGMT','QUERY-MGMT','E-SIGN'], totalMinutes: 115 },
  { id: 'monitor-path', name: 'Clinical Monitor Path', description: 'Training for CRAs — SDV, query management, data locks, and reporting.', targetRole: 'monitor', courseCodes: ['LOGIN-NAV','SDV','QUERY-MGMT','DATA-LOCKS','REPORTS'], totalMinutes: 115 },
  { id: 'data-manager-path', name: 'Data Manager Path', description: 'Comprehensive training — form design, validation, workflows, locks, and exports.', targetRole: 'data_manager', courseCodes: ['LOGIN-NAV','FORM-CREATE','VAL-RULES','WORKFLOW','DATA-LOCKS','DATA-EXPORT','QUERY-MGMT'], totalMinutes: 200 },
  { id: 'investigator-path', name: 'Principal Investigator Path', description: 'Training for PIs — data entry, patients, randomization, and e-signatures.', targetRole: 'investigator', courseCodes: ['LOGIN-NAV','DATA-ENTRY','PATIENT-MGMT','RANDOMIZE','E-SIGN'], totalMinutes: 115 },
  { id: 'admin-path', name: 'System Administrator Path', description: 'Complete system training covering all features plus compliance.', targetRole: 'admin', courseCodes: ['LOGIN-NAV','USER-MGMT','STUDY-MGMT','FORM-CREATE','DATA-ENTRY','PATIENT-MGMT','VAL-RULES','QUERY-MGMT','DATA-LOCKS','E-SIGN','SDV','WORKFLOW','DATA-EXPORT','REPORTS','RANDOMIZE','GCP-101','CFR11-101','HIPAA-101'], totalMinutes: 420 },
];

export async function getLearningPaths(_req: AuthRequest, res: Response): Promise<void> {
  res.json({ success: true, data: LEARNING_PATHS });
}
