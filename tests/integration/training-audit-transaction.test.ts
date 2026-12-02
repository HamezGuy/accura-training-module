import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createJwtService } from '@accura-trial/auth-core';
import { isRecordedTrainingQuizResult, isStartedTrainingRecord, isTrainingAssessmentFailure } from '@accura-trial/shared-types/training-assessment';
import trainingRoutes from '../../src/routes/training.routes';
import { errorHandler } from '../../src/middleware/errorHandler.middleware';
import { expireOverdueRecords } from '../../src/services/training.service';

const mockPoolQuery = jest.fn();
const mockClientQuery = jest.fn();
const mockRelease = jest.fn();
const mockConnect = jest.fn();
jest.mock('pg', () => ({ Pool: jest.fn(() => ({
  query: (...args: unknown[]) => mockPoolQuery(...args),
  connect: () => mockConnect(), on: jest.fn(),
})) }));
jest.mock('../../src/config/environment', () => ({ config: {
  database: { host: 'unused.invalid', port: 1, name: 'offline-only', user: 'offline', password: '', ssl: false },
  authority: { baseUrl: 'http://authority.invalid', timeoutMs: 100 }, training: { certificateValidityDays: 365 },
} }));
jest.mock('../../src/config/logger', () => ({ logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));

const course = { id: 3, course_code: 'OWNED-AUDIT', course_name: 'Audit fixture', version: '1', content_revision:1, active: true,
  passing_score: 80, required_for_roles: ['admin'], validity_period_days: 365 };
const record = { id: 12, user_id: 2, course_id: 3, status: 'completed',course_version:'1',content_revision:1,expiration_date:null };
const question = { id: 7, course_id: 3, question_text: 'Fixture?', question_type: 'true_false',
  options: [{ text: 'yes', isCorrect: true }, { text: 'no', isCorrect: false }], order_index: 0 };
const cycleId='11111111-1111-4111-8111-111111111111',requestId='22222222-2222-4222-8222-222222222222';
const rows = (...values: Record<string, unknown>[]) => ({ rows: values, rowCount: values.length });
const cases = [
  { name: 'course create', method: 'post', route: '/courses', action: 'course_created',
    body: { courseCode: 'OWNED-AUDIT', courseName: 'Audit fixture', version: '1', passingScore: 80, requiredForRoles: ['admin'] }, responses: [rows(course)] },
  { name: 'course update', method: 'put', route: '/courses/3', action: 'course_updated',
    body: { courseName: 'Updated fixture' }, responses: [rows(course),rows(course)] },
  { name: 'add questions', method: 'post', route: '/courses/3/questions', action: 'questions_added',
    body: { questions: [{ questionText: 'Fixture?', questionType: 'true_false', options: question.options, orderIndex: 0 }] }, responses: [rows(course), rows(course), rows(question)] },
  { name: 'start training', method: 'post', route: '/start/3', action: 'training_started',
    // The first course read is the unlocked observation made before the start transaction opens (PLAN-26 T-08).
    body: {}, responses: [rows(course), rows(course), rows(), rows(), rows(), rows(question), rows({ ...record, user_id: 1, status: 'in_progress',
      started_at:new Date('2026-01-01T00:00:00Z'), assessment_cycle_id:cycleId, assessment_receipt:null, attempts:0,
      completed_at:null, score:null, certificate_number:null, verified_by:null, verified_at:null, notes:null }),rows()] },
  { name: 'passing quiz', method: 'post', route: '/submit-quiz/3', action: 'quiz_passed',
    body: { recordId:12,cycleId,requestId,contentRevision:1, answers: [{ questionId: 7, selectedOptions: [0] }] }, responses: [] },
  { name: 'failed quiz', method: 'post', route: '/submit-quiz/3', action: 'quiz_failed',
    body: { recordId:12,cycleId,requestId,contentRevision:1, answers: [{ questionId: 7, selectedOptions: [1] }] }, responses: [] },
  { name: 'verify training', method: 'post', route: '/verify/12', action: 'training_verified',
    body: { notes: 'Owned test verification' }, responses: [rows({ user_id: 2,course_id:3 }),rows(course), rows(record), rows(),rows()] },
] as const;

describe('training mutation and audit share the real database transaction boundary', () => {
  const app = express(); app.use(express.json()); app.use('/api/training', trainingRoutes); app.use(errorHandler);
  const token = jwt.sign({ userId: 1, username: 'owned-test', role: 'admin', email: 'owned@example.invalid', type: 'access' }, 'training-audit-offline-test', { algorithm: 'HS256', issuer: 'libreclinica-api', audience: 'libreclinica-client', expiresIn: '1h' });
  let responses: Array<{ rows: Record<string, unknown>[]; rowCount: number }>;
  let active: boolean, stagedWrites: number, committedWrites: number, stagedAudits: unknown[][], committedAudits: unknown[][];
  let auditAttempts: number, failAuditAt: number, businessAttempts: number, failBusinessAt: number;
  let failure: Error, rollbackFailure: Error | null;
  let quizMode = false;
  let quizCourse = course;
  let quizRecord: Record<string, unknown> | undefined;
  let quizHistory: Record<string, unknown>[];
  const camel=(value:any)=>Object.fromEntries(Object.entries(value).map(([key,item])=>[key.replace(/_([a-z])/g,(_,c)=>c.toUpperCase()),item]));

  beforeEach(() => {
    quizMode=false;quizCourse=course;quizRecord=undefined;quizHistory=[];jest.clearAllMocks(); responses = []; active = false; stagedWrites = 0; committedWrites = 0;
    const verifier = createJwtService({ secret: 'training-audit-offline-test' });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const bearer = new Headers(options?.headers).get('Authorization')!.slice('Bearer '.length);
      const verified = verifier.verifyAccessToken(bearer);
      if (verified && String(url).endsWith('/api/training-authority/resolve')) {
        const input = JSON.parse(String(options?.body));
        return new Response(JSON.stringify({ success: true, data: { schemaVersion: 'training-authority/1',
          actorUserId: 1, op: input.op, action: input.action, observedAt: '2026-10-07T00:00:00.000Z',
          scopeFingerprint: `sha256:${'a'.repeat(64)}`, consistency: 'current-page-observations-not-atomic', complete: true,
          userIds: input.userIds, decisions: input.userIds.map((userId: number) => ({ userId, allowed: true })) } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify(verified ? { success: true, data: {
        userId: 1, username: 'owned-test', email: '', role: 'admin', userType: 'user', studyIds: [], organizationIds: [],
      } } : { success: false }), { status: verified ? 200 : 401 });
    });
    stagedAudits = []; committedAudits = []; auditAttempts = 0; failAuditAt = 0; businessAttempts = 0; failBusinessAt = 0;
    failure = new Error('Injected audit storage refusal'); rollbackFailure = null;
    mockRelease.mockImplementation((destroy?: boolean) => { if (destroy) active = false; });
    mockConnect.mockResolvedValue({ query: mockClientQuery, release: mockRelease });
    // PLAN-26 T-08: plain reads may run on the pool before a write transaction opens (authority is observed between
    // them); every mutation and every row lock must still use the transaction connection.
    mockPoolQuery.mockImplementation((sql: string, params?: unknown[]) => {
      if (!plainRead(sql)) throw new Error('Mutation escaped its transaction connection');
      return answer(sql, params, true);
    });
    mockClientQuery.mockImplementation((sql: string, params?: unknown[]) => answer(sql, params, false));
    const answer = async (sql: string, params: unknown[] | undefined, pooled: boolean) => {
      if (sql === 'BEGIN') { expect(active).toBe(false); active = true; stagedWrites = committedWrites; stagedAudits = [...committedAudits]; return rows(); }
      if (sql === 'COMMIT') { expect(active).toBe(true); committedWrites = stagedWrites; committedAudits = [...stagedAudits]; active = false; return rows(); }
      if (sql === 'ROLLBACK') {
        expect(active).toBe(true);
        if (rollbackFailure) throw rollbackFailure;
        stagedWrites = 0; stagedAudits = []; active = false; return rows();
      }
      if (!pooled) expect(active).toBe(true);
      if (sql.includes('INSERT INTO acc_training_audit_log')) {
        if (++auditAttempts === failAuditAt) throw failure;
        stagedAudits.push(params!); return rows();
      }
      if (/^\s*(INSERT|UPDATE)\b/.test(sql)) {
        if (++businessAttempts === failBusinessAt) throw new Error('Injected second question refusal');
        stagedWrites++;
      }
      if(quizMode){
        if(sql.startsWith('SELECT * FROM acc_training_courses'))return rows(quizCourse);
        if(sql.startsWith('SELECT * FROM acc_training_obligations')||sql.startsWith('SELECT * FROM acc_training_slides'))return rows();
        if(sql.startsWith('SELECT * FROM acc_training_questions'))return rows(question);
        if(sql.startsWith('SELECT pg_advisory_xact_lock'))return rows();
        if(sql.startsWith('INSERT INTO acc_training_certificates'))return rows({id:params![0]});
        if(sql.startsWith('SELECT identity FROM acc_training_program_binding'))return rows({identity:{programId:'edc',tenantId:'edc',hostId:'edc',issuer:'accura-edc',mode:'edc'}});
        if(sql.startsWith('SELECT * FROM acc_training_records'))return quizRecord ? rows(quizRecord) : rows();
        if(sql.startsWith('SELECT * FROM acc_training_record_history'))return rows(...quizHistory);
        if (sql.startsWith('INSERT INTO acc_training_records')) {
          const [userId, courseId, version, revision, snapshot, cycle] = params!;
          quizRecord = { id: 12, user_id: userId, course_id: courseId, course_version: version, content_revision: revision,
            content_snapshot: JSON.parse(String(snapshot)), assessment_cycle_id: cycle, started_at: new Date(),
            status: 'in_progress', attempts: 0, completed_at: null, score: null, certificate_number: null,
            expiration_date: null, verified_by: null, verified_at: null, notes: null, assessment_receipt: null };
          return rows(quizRecord);
        }
        if (sql.startsWith('UPDATE acc_training_records') && quizRecord) {
          const [,status,score,completed,certificate,expiry,receipt] = params!;
          Object.assign(quizRecord,{status,score,attempts:Number(quizRecord.attempts)+1,completed_at:completed,
            certificate_number:certificate,expiration_date:expiry,assessment_receipt:JSON.parse(String(receipt))});
          return rows(quizRecord);
        }
        if (sql.startsWith('INSERT INTO acc_training_record_history')) {
          const [recordId,userId,courseId,snapshot,cycle,key,hash,assessment] = params!;
          quizHistory.push({record_id:recordId,user_id:userId,course_id:courseId,record_snapshot:JSON.parse(String(snapshot)),
            event_kind:assessment ? 'quiz_attempt' : 'cycle_started',assessment_cycle_id:cycle,
            ...(assessment ? {request_key:key,request_hash:hash,assessment:JSON.parse(String(assessment))} : {})});
          return rows();
        }
      }
      const response = responses.shift();
      if (!response) throw new Error(`Unexpected query: ${sql}`);
      return response;
    };
  });
  const plainRead = (sql: string) => /^\s*SELECT\b/i.test(sql) && !/\bFOR\s+(UPDATE|SHARE)\b/i.test(sql);

  async function send(spec: typeof cases[number], body: unknown = spec.body) {
    quizMode=spec.route==='/submit-quiz/3';
    if(quizMode){quizRecord={...record,user_id:1,status:'in_progress',started_at:'2026-01-01T00:00:00.000Z',attempts:0,score:null,completed_at:null,certificate_number:null,
      assessment_cycle_id:cycleId,assessment_receipt:null,content_snapshot:{course:camel(course),slides:[],questions:[camel(question)]}};
      quizHistory=[{record_id:12,user_id:1,course_id:3,event_kind:'cycle_started',assessment_cycle_id:cycleId,record_snapshot:structuredClone(camel(quizRecord))}];}

    return request(app)[spec.method](`/api/training${spec.route}`).set('Authorization', `Bearer ${token}`).send(body as object);
  }
  afterEach(() => jest.restoreAllMocks());
  test('the installed quiz contract survives start, refusal, scoring and exact retry on the public routes', async () => {
    quizMode = true;
    quizCourse = { ...course, content_revision: 8 };
    const post = (path: string, body: object) => request(app).post(`/api/training/${path}`).set('Authorization', `Bearer ${token}`).send(body);
    // PLAN-26 L-04: the raw body meets the strict contract; a revision string or an unknown field is refused, not coerced.
    expect((await post('start/3', { contentRevision: '8' })).status).toBe(400);
    expect((await post('start/3', { contentRevision: 8, reason: 'host hint' })).status).toBe(400);
    const start = await post('start/3', { contentRevision: 8 });
    expect(start.status).toBe(200);
    const started: unknown = start.body.data;
    if (!isStartedTrainingRecord(started)) throw new Error('Start response differs from the installed contract');
    expect(started).not.toHaveProperty('contentSnapshot');
    const body = { recordId: started.id, cycleId: started.assessmentCycleId, requestId,
      contentRevision: started.contentRevision, answers: [{questionId: 7, selectedOptions: [0]}] };
    const attempts = () => quizHistory.filter(row => row.event_kind === 'quiz_attempt');
    const stale = await post('submit-quiz/3', {...body, contentRevision: 7});
    expect(stale.status).toBe(409);
    expect(isTrainingAssessmentFailure(stale.body)).toBe(true);
    expect(attempts()).toHaveLength(0);
    expect(committedAudits.map(entry => entry[1])).toEqual(['training_started']);
    // Unknown hints supplied by a host are refused, never stripped into an accepted submission.
    expect((await post('submit-quiz/3', {...body, score: 0})).status).toBe(400);
    expect((await post('submit-quiz/3', {...body, answers: [{...body.answers[0], isCorrect: false}]})).status).toBe(400);
    expect(attempts()).toHaveLength(0);
    const scored = await post('submit-quiz/3', body);
    expect(scored.status).toBe(200);
    const result: unknown = scored.body.data;
    if (!isRecordedTrainingQuizResult(result)) throw new Error('Scored response differs from the installed contract');
    expect(result).toMatchObject({passed:true, score:100, replayed:false, evidenceStatus:'recorded_assessment',
      receipt:{cycleId:started.assessmentCycleId, attemptNumber:1}});
    const changed = await post('submit-quiz/3', {...body, answers: [{questionId: 7, selectedOptions: [1]}]});
    expect(changed.status).toBe(409);
    expect(isTrainingAssessmentFailure(changed.body)).toBe(true);
    quizCourse = { ...quizCourse, content_revision: 9 };
    const retried = await post('submit-quiz/3', body);
    expect(retried.status).toBe(200);
    expect(isRecordedTrainingQuizResult(retried.body.data)).toBe(true);
    expect(retried.body.data).toEqual({...result, replayed:true, evidenceStatus:'historical_assessment'});
    expect(attempts()).toHaveLength(1);
    expect(committedAudits.map(entry => entry[1])).toEqual(['training_started','quiz_passed']);
    expect(quizRecord?.attempts).toBe(1);
  });
  function assertTransaction(outcome: 'COMMIT' | 'ROLLBACK') {
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockPoolQuery.mock.calls.every(([sql]) => plainRead(sql))).toBe(true);
    expect(mockClientQuery.mock.calls.filter(([sql]) => ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)).map(([sql]) => sql)).toEqual(['BEGIN', outcome]);
    expect(active).toBe(false);
  }

  test.each(cases)('$name cannot return success or commit state when its audit insert fails', async spec => {
    responses = [...spec.responses]; failAuditAt = 1;
    const response = await send(spec);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ success: false, message: 'Internal server error' });
    expect(businessAttempts).toBeGreaterThan(0);
    expect(auditAttempts).toBe(1);
    expect(committedWrites).toBe(0); expect(committedAudits).toEqual([]);
    assertTransaction('ROLLBACK');
  });

  test.each(cases)('$name commits its actor-bound audit with the state before responding', async spec => {
    responses = [...spec.responses];
    const response = await send(spec);
    expect(response.status).toBeLessThan(300); expect(response.body.success).toBe(true);
    expect(committedWrites).toBeGreaterThan(0);
    expect(committedAudits).toHaveLength(1);
    expect(committedAudits[0]!.slice(0, 2)).toEqual([1, spec.action]);
    expect(responses).toEqual([]);
    assertTransaction('COMMIT');
  });

  test('an incomplete start returned by storage rolls back before creating a success audit', async () => {
    const start = cases[3];
    responses = [...start.responses];
    responses[6] = rows({ ...start.responses[6].rows[0], assessment_cycle_id: null });
    const response = await send(start);
    expect(response.status).toBe(500);
    expect(committedWrites).toBe(0);
    expect(auditAttempts).toBe(0);
    assertTransaction('ROLLBACK');
  });

  test('a second question failure rolls back the first question and creates no success audit', async () => {
    const spec = cases[2]; responses = [rows(course), rows(course), rows(question)]; failBusinessAt = 2;
    const response = await send(spec, { questions: [...spec.body.questions, ...spec.body.questions] });
    expect(response.status).toBe(500); expect(committedWrites).toBe(0); expect(auditAttempts).toBe(0);
    expect(businessAttempts).toBe(2);
    assertTransaction('ROLLBACK');
  });

  test('missing course update returns the existing 404 contract and creates no mutation audit', async () => {
    responses = [rows()]; const response = await send(cases[1]);
    expect(response.status).toBe(404); expect(auditAttempts).toBe(0); assertTransaction('COMMIT');
  });

  test('expiry audits each affected user as a system event in the same transaction', async () => {
    responses = [rows({ id: 12, user_id: 2, course_id: 3, expiration_date: '2020-01-01' },
      { id: 13, user_id: 4, course_id: 3, expiration_date: '2020-01-02' })];
    expect(await expireOverdueRecords()).toBe(2);
    expect(committedAudits.map(a => [a[0], a[1], a[2], JSON.parse(a[4] as string).actor, JSON.parse(a[4] as string).affectedUserId]))
      .toEqual([[null, 'training_expired', 12, 'scheduled-expiration', 2], [null, 'training_expired', 13, 'scheduled-expiration', 4]]);
    assertTransaction('COMMIT');
  });

  test('any expiry audit refusal rolls back the whole update and previously written expiry audits', async () => {
    responses = [rows({ id: 12, user_id: 2, course_id: 3 }, { id: 13, user_id: 4, course_id: 3 })]; failAuditAt = 2;
    await expect(expireOverdueRecords()).rejects.toBe(failure);
    expect(committedWrites).toBe(0); expect(committedAudits).toEqual([]);
    assertTransaction('ROLLBACK');
  });

  test.each([false, true])('rollback failure retains the primary error and discards the unusable client (frozen error: %s)', async frozen => {
    responses = [rows({ id: 12, user_id: 2, course_id: 3 })]; failAuditAt = 1;
    if (frozen) Object.freeze(failure);
    rollbackFailure = new Error('Injected rollback connection failure');
    const error = await expireOverdueRecords().then(() => null, e => e);
    expect(frozen ? error.cause : error).toBe(failure);
    expect(error.rollbackError).toBe(rollbackFailure);
    expect(error.message).toBe(failure.message);
    expect(mockRelease).toHaveBeenCalledWith(true);
    expect(committedWrites).toBe(0); expect(committedAudits).toEqual([]);
    assertTransaction('ROLLBACK');
  });
});
