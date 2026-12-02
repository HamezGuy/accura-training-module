import { transaction, type TransactionClient } from './database';
import {programMigrations} from './program-migrations';
import { logger } from './logger';

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS acc_training_courses (
    id SERIAL PRIMARY KEY,
    course_code VARCHAR(50) UNIQUE NOT NULL,
    course_name VARCHAR(255) NOT NULL,
    description TEXT,
    version VARCHAR(20) NOT NULL DEFAULT '1.0',
    duration_minutes INTEGER,
    passing_score INTEGER NOT NULL DEFAULT 80,
    required_for_roles JSONB NOT NULL DEFAULT '[]'::jsonb,
    regulatory_reference VARCHAR(255),
    active BOOLEAN NOT NULL DEFAULT true,
    validity_period_days INTEGER DEFAULT 365,
    created_by INTEGER,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS acc_training_questions (
    id SERIAL PRIMARY KEY,
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id) ON DELETE CASCADE,
    question_text TEXT NOT NULL,
    question_type VARCHAR(20) NOT NULL CHECK (question_type IN ('multiple_choice', 'true_false', 'multi_select')),
    options JSONB NOT NULL DEFAULT '[]'::jsonb,
    explanation TEXT,
    order_index INTEGER NOT NULL DEFAULT 0,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS acc_training_records (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started', 'in_progress', 'completed', 'expired')),
    started_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    score INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    certificate_number VARCHAR(100) UNIQUE,
    expiration_date TIMESTAMP WITH TIME ZONE,
    verified_by INTEGER,
    verified_at TIMESTAMP WITH TIME ZONE,
    notes TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    UNIQUE(user_id, course_id)
  )`,

  `CREATE TABLE IF NOT EXISTS acc_training_audit_log (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    action VARCHAR(50) NOT NULL,
    record_id INTEGER,
    course_id INTEGER,
    details JSONB DEFAULT '{}'::jsonb,
    ip_address VARCHAR(45),
    user_agent TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_training_records_user_id ON acc_training_records(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_training_records_course_id ON acc_training_records(course_id)`,
  `CREATE INDEX IF NOT EXISTS idx_training_records_status ON acc_training_records(status)`,
  `CREATE INDEX IF NOT EXISTS idx_training_records_expiration ON acc_training_records(expiration_date) WHERE status = 'completed'`,
  `CREATE INDEX IF NOT EXISTS idx_training_audit_user_id ON acc_training_audit_log(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_training_audit_action ON acc_training_audit_log(action)`,
  `CREATE INDEX IF NOT EXISTS idx_training_audit_created_at ON acc_training_audit_log(created_at)`,
  // A scheduled expiration has no human actor. Keep the affected user in the
  // event details and prohibit anonymous interactive events, including missing
  // JSON fields (SQL CHECK must not accept an unknown/null predicate).
  `DO $$ BEGIN
    ALTER TABLE acc_training_audit_log ALTER COLUMN user_id DROP NOT NULL;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = 'acc_training_audit_log'::regclass AND conname = 'acc_training_audit_actor_required') THEN
      ALTER TABLE acc_training_audit_log ADD CONSTRAINT acc_training_audit_actor_required CHECK (
        user_id IS NOT NULL OR (
          action = 'training_expired'
          AND COALESCE(details @> '{"actor":"scheduled-expiration"}'::jsonb, false)
          AND COALESCE(jsonb_typeof(details -> 'affectedUserId') = 'number', false)
        )
      );
    END IF;
  END; $$`,
  `CREATE INDEX IF NOT EXISTS idx_training_questions_course_id ON acc_training_questions(course_id)`,

  `CREATE TABLE IF NOT EXISTS acc_training_slides (
    id SERIAL PRIMARY KEY,
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    slide_type VARCHAR(20) NOT NULL DEFAULT 'text' CHECK (slide_type IN ('text', 'image', 'video', 'interactive', 'knowledge-check')),
    order_index INTEGER NOT NULL DEFAULT 0,
    media_url TEXT,
    interactive_config JSONB,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_training_slides_course_id ON acc_training_slides(course_id)`,
  `CREATE INDEX IF NOT EXISTS idx_training_slides_order ON acc_training_slides(course_id, order_index)`,

  `ALTER TABLE acc_training_slides DROP CONSTRAINT IF EXISTS acc_training_slides_slide_type_check`,
  `ALTER TABLE acc_training_slides ADD CONSTRAINT acc_training_slides_slide_type_check CHECK (slide_type IN ('text', 'image', 'video', 'interactive', 'knowledge-check'))`,

  // Legacy completions deliberately remain unbound (NULL). Assigning today's
  // revision to historical records would manufacture evidence of what was seen.
  `ALTER TABLE acc_training_courses ADD COLUMN IF NOT EXISTS content_revision INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE acc_training_records ADD COLUMN IF NOT EXISTS course_version VARCHAR(20)`,
  `ALTER TABLE acc_training_records ADD COLUMN IF NOT EXISTS content_revision INTEGER`,
  `ALTER TABLE acc_training_records ADD COLUMN IF NOT EXISTS content_snapshot JSONB`,
  `CREATE TABLE IF NOT EXISTS acc_training_record_history (
    history_id BIGSERIAL PRIMARY KEY,
    record_id INTEGER NOT NULL REFERENCES acc_training_records(id),
    user_id INTEGER NOT NULL,
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id),
    record_snapshot JSONB NOT NULL,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_training_history_user ON acc_training_record_history(user_id, archived_at)`,
  // Forward-only assessment receipts reuse the immutable record-history store.
  // Old restart snapshots and completed records remain honestly summary-only.
  `ALTER TABLE acc_training_records ADD COLUMN IF NOT EXISTS assessment_cycle_id UUID`,
  `ALTER TABLE acc_training_records ADD COLUMN IF NOT EXISTS assessment_receipt JSONB`,
  `ALTER TABLE acc_training_record_history ADD COLUMN IF NOT EXISTS event_kind TEXT NOT NULL DEFAULT 'restart'`,
  `ALTER TABLE acc_training_record_history ADD COLUMN IF NOT EXISTS assessment_cycle_id UUID`,
  `ALTER TABLE acc_training_record_history ADD COLUMN IF NOT EXISTS request_key UUID`,
  `ALTER TABLE acc_training_record_history ADD COLUMN IF NOT EXISTS request_hash TEXT`,
  `ALTER TABLE acc_training_record_history ADD COLUMN IF NOT EXISTS assessment JSONB`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_assessment_request ON acc_training_record_history
   (user_id,record_id,assessment_cycle_id,request_key) WHERE event_kind='quiz_attempt'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_assessment_receipt ON acc_training_record_history
   ((assessment->>'id')) WHERE event_kind='quiz_attempt'`,
  `DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='acc_training_record_history'::regclass AND conname='acc_training_assessment_shape') THEN
   ALTER TABLE acc_training_record_history ADD CONSTRAINT acc_training_assessment_shape CHECK
    (event_kind='restart' AND assessment IS NULL AND assessment_cycle_id IS NULL AND request_key IS NULL AND request_hash IS NULL
     OR event_kind='cycle_started' AND assessment IS NULL AND assessment_cycle_id IS NOT NULL AND request_key IS NULL AND request_hash IS NULL
     OR event_kind='quiz_attempt' AND assessment IS NOT NULL AND assessment_cycle_id IS NOT NULL AND request_key IS NOT NULL AND request_hash IS NOT NULL AND request_hash ~ '^[a-f0-9]{64}$');
   END IF; END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_assessment_cycle ON acc_training_record_history
   (record_id,assessment_cycle_id) WHERE event_kind='cycle_started'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_assessment_attempt ON acc_training_record_history
   (record_id,assessment_cycle_id,(assessment->>'attemptNumber')) WHERE event_kind='quiz_attempt'`,

  `CREATE OR REPLACE FUNCTION acc_training_course_revision() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
    IF ROW(NEW.course_name, NEW.description, NEW.version, NEW.passing_score, NEW.regulatory_reference, NEW.validity_period_days)
       IS DISTINCT FROM ROW(OLD.course_name, OLD.description, OLD.version, OLD.passing_score, OLD.regulatory_reference, OLD.validity_period_days) THEN
      NEW.content_revision := OLD.content_revision + 1;
    END IF;
    RETURN NEW;
   END; $$`,
  `DROP TRIGGER IF EXISTS acc_training_course_revision_trigger ON acc_training_courses`,
  `CREATE TRIGGER acc_training_course_revision_trigger BEFORE UPDATE ON acc_training_courses
   FOR EACH ROW EXECUTE FUNCTION acc_training_course_revision()`,
  `CREATE OR REPLACE FUNCTION acc_training_material_revision() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
    IF TG_OP <> 'INSERT' THEN
      UPDATE acc_training_courses SET content_revision = content_revision + 1, updated_at = NOW() WHERE id = OLD.course_id;
    END IF;
    IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.course_id IS DISTINCT FROM OLD.course_id) THEN
      UPDATE acc_training_courses SET content_revision = content_revision + 1, updated_at = NOW() WHERE id = NEW.course_id;
    END IF;
    RETURN NULL;
   END; $$`,
  `DROP TRIGGER IF EXISTS acc_training_question_revision_trigger ON acc_training_questions`,
  `CREATE TRIGGER acc_training_question_revision_trigger AFTER INSERT OR UPDATE OR DELETE ON acc_training_questions
   FOR EACH ROW EXECUTE FUNCTION acc_training_material_revision()`,
  `DROP TRIGGER IF EXISTS acc_training_slide_revision_trigger ON acc_training_slides`,
  `CREATE TRIGGER acc_training_slide_revision_trigger AFTER INSERT OR UPDATE OR DELETE ON acc_training_slides
   FOR EACH ROW EXECUTE FUNCTION acc_training_material_revision()`,
  `CREATE TABLE IF NOT EXISTS acc_training_obligations (
    id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL CHECK(user_id>0),
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id), course_version VARCHAR(20) NOT NULL,
    content_revision INTEGER NOT NULL CHECK(content_revision>0), role TEXT NOT NULL,
    scope JSONB NOT NULL, scope_observation JSONB NOT NULL, due_at TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
    status TEXT NOT NULL DEFAULT 'assigned' CHECK(status IN ('assigned','withdrawn')),
    assigned_by INTEGER NOT NULL CHECK(assigned_by>0), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_obligation_scope ON acc_training_obligations
    (user_id,course_id,scope,role) WHERE status='assigned'`,
  `CREATE TABLE IF NOT EXISTS acc_training_obligation_events (
    id BIGSERIAL PRIMARY KEY, obligation_id INTEGER NOT NULL REFERENCES acc_training_obligations(id),
    revision INTEGER NOT NULL, actor_user_id INTEGER NOT NULL, action TEXT NOT NULL,
    snapshot JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(obligation_id,revision))`,
  `CREATE OR REPLACE FUNCTION acc_training_immutable_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Training history is append-only'; END; $$`,
  `DROP TRIGGER IF EXISTS acc_training_obligation_history_guard ON acc_training_obligation_events`,
  `CREATE TRIGGER acc_training_obligation_history_guard BEFORE UPDATE OR DELETE ON acc_training_obligation_events
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_record_history_guard ON acc_training_record_history`,
  `CREATE TRIGGER acc_training_record_history_guard BEFORE UPDATE OR DELETE ON acc_training_record_history
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_record_history_truncate_guard ON acc_training_record_history`,
  `CREATE TRIGGER acc_training_record_history_truncate_guard BEFORE TRUNCATE ON acc_training_record_history
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `CREATE TABLE IF NOT EXISTS acc_training_impact_plans (
    id UUID PRIMARY KEY, idempotency_key UUID NOT NULL, created_by INTEGER NOT NULL CHECK(created_by>0),
    plan JSONB NOT NULL, plan_hash TEXT NOT NULL, source_observation JSONB NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('proposed','reviewed','applied','cancelled','rejected')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), reviewed_by INTEGER, reviewed_at TIMESTAMPTZ,
    review_reason TEXT, review_authority JSONB, cancellation_reason TEXT, application JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(created_by,idempotency_key), CHECK(reviewed_by IS NULL OR reviewed_by<>created_by))`,
  `ALTER TABLE acc_training_impact_plans ADD COLUMN IF NOT EXISTS cancellation_reason TEXT`,
  `CREATE OR REPLACE FUNCTION acc_training_impact_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Training impact source is retained'; END IF;
      IF ROW(NEW.id,NEW.idempotency_key,NEW.created_by,NEW.plan,NEW.plan_hash,NEW.source_observation,NEW.created_at)
         IS DISTINCT FROM ROW(OLD.id,OLD.idempotency_key,OLD.created_by,OLD.plan,OLD.plan_hash,OLD.source_observation,OLD.created_at)
      THEN RAISE EXCEPTION 'Training impact source is immutable'; END IF;
      RETURN NEW;
    END; $$`,
  `DROP TRIGGER IF EXISTS acc_training_impact_source_guard ON acc_training_impact_plans`,
  `CREATE TRIGGER acc_training_impact_source_guard BEFORE UPDATE OR DELETE ON acc_training_impact_plans
    FOR EACH ROW EXECUTE FUNCTION acc_training_impact_source_guard()`,
  `CREATE TABLE IF NOT EXISTS acc_training_impact_events (
    id BIGSERIAL PRIMARY KEY, plan_id UUID NOT NULL REFERENCES acc_training_impact_plans(id),
    revision INTEGER NOT NULL, actor_user_id INTEGER NOT NULL, action TEXT NOT NULL,
    snapshot JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(plan_id,revision))`,
  `DROP TRIGGER IF EXISTS acc_training_impact_history_guard ON acc_training_impact_events`,
  `CREATE TRIGGER acc_training_impact_history_guard BEFORE UPDATE OR DELETE ON acc_training_impact_events
   FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `ALTER TABLE acc_training_courses ADD COLUMN IF NOT EXISTS material_scope JSONB`,
  `ALTER TABLE acc_training_courses ADD COLUMN IF NOT EXISTS material_draft_id UUID`,
  `ALTER TABLE acc_training_courses ADD COLUMN IF NOT EXISTS material_publication_id UUID`,
  `CREATE TABLE IF NOT EXISTS acc_training_material_drafts (
   id UUID PRIMARY KEY,course_id INTEGER NOT NULL REFERENCES acc_training_courses(id),created_by INTEGER NOT NULL,
   idempotency_key UUID NOT NULL,request JSONB NOT NULL,request_hash TEXT NOT NULL,author_authority_hash TEXT NOT NULL,
   status TEXT NOT NULL CHECK(status IN('draft','reviewed','rejected','published')),revision INTEGER NOT NULL DEFAULT 1,
   reviewed_by INTEGER,review_authority_hash TEXT,review_reason TEXT,reviewed_at TIMESTAMPTZ,
   created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),UNIQUE(created_by,idempotency_key))`,
  `CREATE OR REPLACE FUNCTION acc_training_material_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
   IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Training material drafts are retained'; END IF;
   IF ROW(NEW.id,NEW.course_id,NEW.created_by,NEW.idempotency_key,NEW.request,NEW.request_hash,NEW.author_authority_hash,NEW.created_at)
   IS DISTINCT FROM ROW(OLD.id,OLD.course_id,OLD.created_by,OLD.idempotency_key,OLD.request,OLD.request_hash,OLD.author_authority_hash,OLD.created_at)
   THEN RAISE EXCEPTION 'Training material source is immutable'; END IF;RETURN NEW;END; $$`,
  `DROP TRIGGER IF EXISTS acc_training_material_draft_guard ON acc_training_material_drafts`,
  `CREATE TRIGGER acc_training_material_draft_guard BEFORE UPDATE OR DELETE ON acc_training_material_drafts FOR EACH ROW EXECUTE FUNCTION acc_training_material_draft_guard()`,
  `CREATE TABLE IF NOT EXISTS acc_training_material_publications (
   id UUID PRIMARY KEY,course_id INTEGER NOT NULL REFERENCES acc_training_courses(id),draft_id UUID NOT NULL UNIQUE REFERENCES acc_training_material_drafts(id),
   content_revision INTEGER NOT NULL,runtime_hash TEXT NOT NULL,runtime_snapshot JSONB NOT NULL,receipt JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `DROP TRIGGER IF EXISTS acc_training_material_publication_guard ON acc_training_material_publications`,
  `CREATE TRIGGER acc_training_material_publication_guard BEFORE UPDATE OR DELETE ON acc_training_material_publications FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `CREATE TABLE IF NOT EXISTS acc_training_material_events (
   id BIGSERIAL PRIMARY KEY,draft_id UUID NOT NULL REFERENCES acc_training_material_drafts(id),revision INTEGER NOT NULL,actor_user_id INTEGER NOT NULL,
   action TEXT NOT NULL,snapshot JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),UNIQUE(draft_id,revision))`,
  `DROP TRIGGER IF EXISTS acc_training_material_event_guard ON acc_training_material_events`,
  `CREATE TRIGGER acc_training_material_event_guard BEFORE UPDATE OR DELETE ON acc_training_material_events FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  // The audit log is append-only like the training history: the service only
  // inserts it, some transitions (scheduled expiry) are recorded nowhere else,
  // and an inspection copy hashes its rows only when it is captured.
  `DROP TRIGGER IF EXISTS acc_training_audit_log_guard ON acc_training_audit_log`,
  `CREATE TRIGGER acc_training_audit_log_guard BEFORE UPDATE OR DELETE ON acc_training_audit_log
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  // A row guard never sees TRUNCATE, including a TRUNCATE ... CASCADE that
  // reaches a history table through a foreign key; a statement guard does.
  `DROP TRIGGER IF EXISTS acc_training_audit_log_truncate_guard ON acc_training_audit_log`,
  `CREATE TRIGGER acc_training_audit_log_truncate_guard BEFORE TRUNCATE ON acc_training_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_obligation_events_truncate_guard ON acc_training_obligation_events`,
  `CREATE TRIGGER acc_training_obligation_events_truncate_guard BEFORE TRUNCATE ON acc_training_obligation_events
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_impact_events_truncate_guard ON acc_training_impact_events`,
  `CREATE TRIGGER acc_training_impact_events_truncate_guard BEFORE TRUNCATE ON acc_training_impact_events
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_material_publications_truncate_guard ON acc_training_material_publications`,
  `CREATE TRIGGER acc_training_material_publications_truncate_guard BEFORE TRUNCATE ON acc_training_material_publications
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_material_events_truncate_guard ON acc_training_material_events`,
  `CREATE TRIGGER acc_training_material_events_truncate_guard BEFORE TRUNCATE ON acc_training_material_events
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  // session_replication_role = replica silences every trigger left in the
  // default (origin) state. Each CREATE above re-creates its guard in that
  // state at every startup, so these follow the last CREATE of every guard.
  `ALTER TABLE acc_training_obligation_events ENABLE ALWAYS TRIGGER acc_training_obligation_history_guard`,
  `ALTER TABLE acc_training_record_history ENABLE ALWAYS TRIGGER acc_training_record_history_guard`,
  `ALTER TABLE acc_training_record_history ENABLE ALWAYS TRIGGER acc_training_record_history_truncate_guard`,
  `ALTER TABLE acc_training_impact_plans ENABLE ALWAYS TRIGGER acc_training_impact_source_guard`,
  `ALTER TABLE acc_training_impact_events ENABLE ALWAYS TRIGGER acc_training_impact_history_guard`,
  `ALTER TABLE acc_training_material_drafts ENABLE ALWAYS TRIGGER acc_training_material_draft_guard`,
  `ALTER TABLE acc_training_material_publications ENABLE ALWAYS TRIGGER acc_training_material_publication_guard`,
  `ALTER TABLE acc_training_material_events ENABLE ALWAYS TRIGGER acc_training_material_event_guard`,
  `ALTER TABLE acc_training_audit_log ENABLE ALWAYS TRIGGER acc_training_audit_log_guard`,
  `ALTER TABLE acc_training_audit_log ENABLE ALWAYS TRIGGER acc_training_audit_log_truncate_guard`,
  `ALTER TABLE acc_training_obligation_events ENABLE ALWAYS TRIGGER acc_training_obligation_events_truncate_guard`,
  `ALTER TABLE acc_training_impact_events ENABLE ALWAYS TRIGGER acc_training_impact_events_truncate_guard`,
  `ALTER TABLE acc_training_material_publications ENABLE ALWAYS TRIGGER acc_training_material_publications_truncate_guard`,
  `ALTER TABLE acc_training_material_events ENABLE ALWAYS TRIGGER acc_training_material_events_truncate_guard`,
  // Part 11 signatures on training decisions (T-3). A person signs in the EDC,
  // which keeps the signature and its hash-chained audit; this append-only
  // binding records which decision the EDC-confirmed signature belongs to.
  // Matrix approval is reserved for the curriculum matrix (T-1) and no row
  // shape admits it yet.
  `CREATE TABLE IF NOT EXISTS acc_training_decision_signatures (
    id BIGSERIAL PRIMARY KEY, edc_signature_id BIGINT NOT NULL UNIQUE CHECK(edc_signature_id>0),
    decision TEXT NOT NULL CHECK(decision IN ('completion-attestation','verification','material-approval','matrix-approval')),
    request_key UUID NOT NULL, signer_user_id INTEGER NOT NULL CHECK(signer_user_id>0), signed_at TIMESTAMPTZ NOT NULL,
    context JSONB NOT NULL CHECK(jsonb_typeof(context)='object'), subject JSONB NOT NULL CHECK(jsonb_typeof(subject)='object'),
    subject_hash TEXT NOT NULL CHECK(subject_hash ~ '^[a-f0-9]{64}$'), receipt JSONB NOT NULL CHECK(jsonb_typeof(receipt)='object'),
    edc_observation_hash TEXT NOT NULL, record_id INTEGER REFERENCES acc_training_records(id), assessment_cycle_id UUID,
    draft_id UUID REFERENCES acc_training_material_drafts(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT acc_training_signature_shape CHECK(
      decision IN ('completion-attestation','verification') AND record_id IS NOT NULL AND assessment_cycle_id IS NOT NULL AND draft_id IS NULL
      OR decision='material-approval' AND draft_id IS NOT NULL AND record_id IS NULL AND assessment_cycle_id IS NULL))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_signature_record ON acc_training_decision_signatures
    (decision,record_id,assessment_cycle_id) WHERE decision IN ('completion-attestation','verification')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_signature_draft ON acc_training_decision_signatures
    (draft_id) WHERE decision='material-approval'`,
  `DROP TRIGGER IF EXISTS acc_training_decision_signatures_guard ON acc_training_decision_signatures`,
  `CREATE TRIGGER acc_training_decision_signatures_guard BEFORE UPDATE OR DELETE ON acc_training_decision_signatures
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_decision_signatures_truncate_guard ON acc_training_decision_signatures`,
  `CREATE TRIGGER acc_training_decision_signatures_truncate_guard BEFORE TRUNCATE ON acc_training_decision_signatures
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `ALTER TABLE acc_training_decision_signatures ENABLE ALWAYS TRIGGER acc_training_decision_signatures_guard`,
  `ALTER TABLE acc_training_decision_signatures ENABLE ALWAYS TRIGGER acc_training_decision_signatures_truncate_guard`,
  // Training effort intervals (T-4). With TRAINING_EFFORT_LEDGER_ENABLED=true each graded attempt, completion
  // attestation and verification writes one row in its decision's own transaction (src/services/training-effort.service.ts);
  // otherwise nothing writes here. The start rule is the EDC effort ledger's: a stated start at most 12 hours before
  // the end. served is the learner's assigned obligations for the course at capture, which attribute the interval to
  // studies, sites, arms and roles. A request key is unique only per kind, actor, record and cycle (quiz keys are
  // unique per learner, record and cycle; EDC signature keys per signer), so one reused client key never fails a
  // decision; an EDC effort request is counted once.
  `CREATE TABLE IF NOT EXISTS acc_training_effort_intervals (
    id BIGSERIAL PRIMARY KEY, request_key UUID NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('learning','attestation','verification')),
    actor_user_id INTEGER NOT NULL CHECK(actor_user_id>0), actor_role TEXT,
    learner_user_id INTEGER NOT NULL CHECK(learner_user_id>0),
    record_id INTEGER NOT NULL REFERENCES acc_training_records(id), course_id INTEGER NOT NULL REFERENCES acc_training_courses(id),
    assessment_cycle_id UUID, served JSONB NOT NULL CHECK(jsonb_typeof(served)='array'),
    work_started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ NOT NULL,
    start_basis TEXT NOT NULL CHECK(start_basis IN ('client-work-start','server-cycle-start','edc-signed-effort','not-supplied')),
    edc_effort_request_id UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT acc_training_effort_start CHECK((start_basis='not-supplied')=(work_started_at IS NULL)),
    CONSTRAINT acc_training_effort_window CHECK(work_started_at IS NULL OR (work_started_at<=ended_at AND work_started_at>=ended_at-interval '12 hours')),
    CONSTRAINT acc_training_effort_edc CHECK((edc_effort_request_id IS NULL OR kind<>'learning') AND (start_basis<>'edc-signed-effort' OR edc_effort_request_id IS NOT NULL)
      AND (start_basis<>'server-cycle-start' OR kind='learning')),
    CONSTRAINT acc_training_effort_actor CHECK((kind='verification')=(actor_user_id<>learner_user_id) AND (kind='verification' OR actor_role IS NULL)))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_effort_request ON acc_training_effort_intervals
    (kind,actor_user_id,record_id,(COALESCE(assessment_cycle_id::text,'')),request_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_effort_edc_request ON acc_training_effort_intervals
    (edc_effort_request_id) WHERE edc_effort_request_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_training_effort_served ON acc_training_effort_intervals USING gin (served jsonb_path_ops)`,
  `DROP TRIGGER IF EXISTS acc_training_effort_intervals_guard ON acc_training_effort_intervals`,
  `CREATE TRIGGER acc_training_effort_intervals_guard BEFORE UPDATE OR DELETE ON acc_training_effort_intervals
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_effort_intervals_truncate_guard ON acc_training_effort_intervals`,
  `CREATE TRIGGER acc_training_effort_intervals_truncate_guard BEFORE TRUNCATE ON acc_training_effort_intervals
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `ALTER TABLE acc_training_effort_intervals ENABLE ALWAYS TRIGGER acc_training_effort_intervals_guard`,
  `ALTER TABLE acc_training_effort_intervals ENABLE ALWAYS TRIGGER acc_training_effort_intervals_truncate_guard`,
  // Part 11 signed impact plan reviews (FX-TRN-01). An accepted review may carry the reviewer's EDC-confirmed
  // signature over the exact plan; its binding names the plan. Both CHECKs are replaced once, when they do not yet
  // name impact-review, so a later startup neither rescans nor relocks the table; existing rows already satisfy them.
  `ALTER TABLE acc_training_decision_signatures ADD COLUMN IF NOT EXISTS impact_plan_id UUID REFERENCES acc_training_impact_plans(id)`,
  `DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='acc_training_decision_signatures'::regclass
      AND conname='acc_training_decision_signatures_decision_check' AND pg_get_constraintdef(oid) LIKE '%impact-review%') THEN
      ALTER TABLE acc_training_decision_signatures DROP CONSTRAINT IF EXISTS acc_training_decision_signatures_decision_check;
      ALTER TABLE acc_training_decision_signatures ADD CONSTRAINT acc_training_decision_signatures_decision_check
        CHECK(decision IN ('completion-attestation','verification','material-approval','matrix-approval','impact-review'));
    END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='acc_training_decision_signatures'::regclass
      AND conname='acc_training_signature_shape' AND pg_get_constraintdef(oid) LIKE '%impact-review%') THEN
      ALTER TABLE acc_training_decision_signatures DROP CONSTRAINT IF EXISTS acc_training_signature_shape;
      ALTER TABLE acc_training_decision_signatures ADD CONSTRAINT acc_training_signature_shape CHECK(
        decision IN ('completion-attestation','verification') AND record_id IS NOT NULL AND assessment_cycle_id IS NOT NULL AND draft_id IS NULL AND impact_plan_id IS NULL
        OR decision='material-approval' AND draft_id IS NOT NULL AND record_id IS NULL AND assessment_cycle_id IS NULL AND impact_plan_id IS NULL
        OR decision='impact-review' AND impact_plan_id IS NOT NULL AND record_id IS NULL AND assessment_cycle_id IS NULL AND draft_id IS NULL);
    END IF;
  END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_training_signature_impact ON acc_training_decision_signatures
    (impact_plan_id) WHERE decision='impact-review'`,
  // Segmented inspection evidence (FX-TRN-04, training-inspection-evidence/2; nothing writes here unless
  // TRAINING_INSPECTION_SEGMENTS_ENABLED=true). One append-only row per capture: its actor, the SHA-256 of its nonce,
  // the captured native scope, the segment census and the primary keys of each segment's rows, never the rows. A
  // segment is re-read from the current rows and refused when its hash changed, so no copy of privileged rows is kept.
  `CREATE TABLE IF NOT EXISTS acc_training_inspection_captures (
    capture_id UUID PRIMARY KEY, actor_user_id INTEGER NOT NULL CHECK(actor_user_id>0),
    nonce_sha256 TEXT NOT NULL CHECK(nonce_sha256 ~ '^[a-f0-9]{64}$'), native_study_id INTEGER NOT NULL CHECK(native_study_id>0),
    scope_fingerprint TEXT NOT NULL, study_ids JSONB NOT NULL CHECK(jsonb_typeof(study_ids)='array'), scopes JSONB NOT NULL CHECK(jsonb_typeof(scopes)='array'),
    segments JSONB NOT NULL CHECK(jsonb_typeof(segments)='array'), segment_keys JSONB NOT NULL CHECK(jsonb_typeof(segment_keys)='array'),
    manifest_hash TEXT NOT NULL CHECK(manifest_hash ~ '^[a-f0-9]{64}$'), evidence_hash TEXT NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),
    captured_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT acc_training_inspection_capture_census CHECK(jsonb_array_length(segments)=jsonb_array_length(segment_keys)))`,
  `DROP TRIGGER IF EXISTS acc_training_inspection_captures_guard ON acc_training_inspection_captures`,
  `CREATE TRIGGER acc_training_inspection_captures_guard BEFORE UPDATE OR DELETE ON acc_training_inspection_captures
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_inspection_captures_truncate_guard ON acc_training_inspection_captures`,
  `CREATE TRIGGER acc_training_inspection_captures_truncate_guard BEFORE TRUNCATE ON acc_training_inspection_captures
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `ALTER TABLE acc_training_inspection_captures ENABLE ALWAYS TRIGGER acc_training_inspection_captures_guard`,
  `ALTER TABLE acc_training_inspection_captures ENABLE ALWAYS TRIGGER acc_training_inspection_captures_truncate_guard`,
  // PLAN-26 T-14: one append-only certificate document per passing receipt, with its own durable identity. The number
  // is unique here and, by the issuing insert, never one a legacy record already holds.
  `CREATE TABLE IF NOT EXISTS acc_training_certificates (
    id UUID PRIMARY KEY, certificate_number VARCHAR(100) NOT NULL UNIQUE,
    record_id INTEGER NOT NULL REFERENCES acc_training_records(id), user_id INTEGER NOT NULL CHECK(user_id>0),
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id), assessment_receipt_id UUID NOT NULL UNIQUE,
    document JSONB NOT NULL, document_hash TEXT NOT NULL CHECK(document_hash ~ '^[a-f0-9]{64}$'),
    issued_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE INDEX IF NOT EXISTS idx_training_certificates_record ON acc_training_certificates(record_id)`,
  `DROP TRIGGER IF EXISTS acc_training_certificates_guard ON acc_training_certificates`,
  `CREATE TRIGGER acc_training_certificates_guard BEFORE UPDATE OR DELETE ON acc_training_certificates
    FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
  `DROP TRIGGER IF EXISTS acc_training_certificates_truncate_guard ON acc_training_certificates`,
  `CREATE TRIGGER acc_training_certificates_truncate_guard BEFORE TRUNCATE ON acc_training_certificates
    FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
  `ALTER TABLE acc_training_certificates ENABLE ALWAYS TRIGGER acc_training_certificates_guard`,
  `ALTER TABLE acc_training_certificates ENABLE ALWAYS TRIGGER acc_training_certificates_truncate_guard`,
  // PLAN-26 L-08: a course threshold is a whole percentage from 1 to 100, the only range the grader and the shared
  // contract accept. NOT VALID checks every new or changed row without refusing startup over a legacy row; validate
  // it once an inventory shows none is out of range.
  `DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='acc_training_courses'::regclass AND conname='acc_training_courses_passing_score_range') THEN
   ALTER TABLE acc_training_courses ADD CONSTRAINT acc_training_courses_passing_score_range CHECK (passing_score BETWEEN 1 AND 100) NOT VALID;
   END IF; END $$`,
  ...programMigrations,
];

/** The ordered startup statements, read-only, for offline guard checks. */
export const TRAINING_MIGRATION_STATEMENTS: readonly string[] = Object.freeze([...MIGRATIONS]);

export async function runMigrations(bindProgram?: (client:TransactionClient)=>Promise<void>): Promise<void> {
  logger.info('Running training module migrations...');
  // Serialize startup instances and keep trigger replacement invisible until
  // commit. A running peer can never write through a DROP/CREATE gap.
  await transaction(async client => {
    // The pool's statement and idle-in-transaction deadlines (PLAN-26 T-08) bound request work. Waiting for a peer's
    // startup lock, a long index build or a large reconciliation must not trip them, so this transaction alone lifts
    // them; SET LOCAL ends with it and the connection returns to the pool with its deadlines intact.
    await client.query('SET LOCAL statement_timeout = 0');
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    await client.query("SELECT pg_advisory_xact_lock(1734439534, 1)");
    for (const sql of MIGRATIONS) await client.query(sql);
    if(bindProgram)await bindProgram(client);
  });
  logger.info('Training module migrations complete');
}
