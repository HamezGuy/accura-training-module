/** Isolated deployment metadata and append-only program credits, without rewriting native course or assessment history. */
const immutable=['acc_training_program_binding','acc_training_program_policies','acc_training_program_people','acc_training_program_credits','acc_training_program_feed','acc_training_portable_releases','acc_training_learning_events','acc_training_program_notices'];
export const programMigrations=[
  'ALTER TABLE acc_training_courses ADD COLUMN IF NOT EXISTS portable_release_hash TEXT',
  `CREATE TABLE IF NOT EXISTS acc_training_portable_releases (hash TEXT PRIMARY KEY,course_id INTEGER NOT NULL REFERENCES acc_training_courses(id),
    release JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,

  `CREATE TABLE IF NOT EXISTS acc_training_program_policies (version TEXT PRIMARY KEY,policy JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS acc_training_active_policy(singleton BOOLEAN PRIMARY KEY CHECK(singleton),version TEXT NOT NULL REFERENCES acc_training_program_policies(version))`,
  `CREATE TABLE IF NOT EXISTS acc_training_program_binding (
    singleton BOOLEAN PRIMARY KEY CHECK(singleton), identity JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS acc_training_program_people (
    learner_id SERIAL PRIMARY KEY, person_id TEXT NOT NULL UNIQUE, subject TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE OR REPLACE VIEW acc_training_native_identity_reconciliation AS SELECT identities.uid,people.learner_id,people.person_id,
    CASE WHEN identities.uid<=0 THEN 'invalid_native_id' WHEN people.learner_id IS NULL THEN 'unmapped' WHEN people.learner_id<>identities.uid THEN 'identity_conflict' ELSE 'mapped' END AS disposition
    FROM (SELECT user_id AS uid FROM acc_training_records UNION SELECT verified_by FROM acc_training_records UNION SELECT created_by FROM acc_training_courses
      UNION SELECT user_id FROM acc_training_record_history UNION SELECT user_id FROM acc_training_obligations UNION SELECT assigned_by FROM acc_training_obligations
      UNION SELECT user_id FROM acc_training_audit_log UNION SELECT actor_user_id FROM acc_training_obligation_events
      UNION SELECT actor_user_id FROM acc_training_material_events UNION SELECT actor_user_id FROM acc_training_impact_events
      UNION SELECT created_by FROM acc_training_material_drafts UNION SELECT reviewed_by FROM acc_training_material_drafts
      UNION SELECT created_by FROM acc_training_impact_plans UNION SELECT reviewed_by FROM acc_training_impact_plans
      UNION SELECT signer_user_id FROM acc_training_decision_signatures UNION SELECT actor_user_id FROM acc_training_effort_intervals
      UNION SELECT learner_user_id FROM acc_training_effort_intervals UNION SELECT actor_user_id FROM acc_training_inspection_captures) identities
    LEFT JOIN acc_training_program_people people ON people.subject=identities.uid::text WHERE identities.uid IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS acc_training_learning_events (id BIGSERIAL PRIMARY KEY,learner_id INTEGER NOT NULL REFERENCES acc_training_program_people(learner_id),
    course_id INTEGER NOT NULL REFERENCES acc_training_courses(id),actor_id INTEGER NOT NULL REFERENCES acc_training_program_people(learner_id),
    request_key UUID NOT NULL,request_hash TEXT NOT NULL,kind TEXT NOT NULL,content_revision INTEGER NOT NULL,policy_version TEXT NOT NULL,
    evidence JSONB NOT NULL,expires_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(actor_id,request_key))`,
  `CREATE TABLE IF NOT EXISTS acc_training_program_credits (
    source TEXT NOT NULL,external_id TEXT NOT NULL,sequence BIGINT NOT NULL CHECK(sequence>0), learner_id INTEGER NOT NULL REFERENCES acc_training_program_people(learner_id),
    course_code TEXT NOT NULL,course_version TEXT NOT NULL,content_revision INTEGER NOT NULL,policy_version TEXT NOT NULL,disposition TEXT NOT NULL CHECK(disposition IN ('accepted','revoked')),
    expires_at TIMESTAMPTZ,observed_at TIMESTAMPTZ NOT NULL,reviewer_id INTEGER NOT NULL REFERENCES acc_training_program_people(learner_id),
    evidence JSONB NOT NULL,evidence_hash TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(source,external_id,sequence))`,
  `CREATE TABLE IF NOT EXISTS acc_training_program_feed (
    sequence BIGSERIAL PRIMARY KEY,learner_id INTEGER NOT NULL,kind TEXT NOT NULL,payload JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS acc_training_program_notices(policy_version TEXT NOT NULL,source_key TEXT NOT NULL,kind TEXT NOT NULL,expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(policy_version,source_key,kind,expires_at))`,
  'CREATE INDEX IF NOT EXISTS acc_training_program_feed_learner ON acc_training_program_feed(learner_id,sequence)',
  `CREATE OR REPLACE FUNCTION acc_training_record_feed() RETURNS trigger LANGUAGE plpgsql AS '
    BEGIN
      IF NEW.event_kind=''quiz_attempt'' AND NEW.assessment->''result''->>''passed''=''true'' THEN
        PERFORM pg_advisory_xact_lock(1734439534,2);
        INSERT INTO acc_training_program_feed(learner_id,kind,payload) VALUES(NEW.user_id,''assessment_completed'',
          jsonb_build_object(''recordId'',NEW.record_id,''courseId'',NEW.course_id,''courseVersion'',NEW.assessment->>''courseVersion'',
          ''contentRevision'',NEW.assessment->''contentRevision'',''receiptHash'',NEW.assessment->>''hash'',''expirationDate'',NEW.assessment->''result''->''expirationDate''));
      END IF;
      RETURN NEW;
    END;'`,
  'DROP TRIGGER IF EXISTS acc_training_record_feed_insert ON acc_training_record_history',
  'CREATE TRIGGER acc_training_record_feed_insert AFTER INSERT ON acc_training_record_history FOR EACH ROW EXECUTE FUNCTION acc_training_record_feed()',
  `CREATE OR REPLACE FUNCTION acc_training_expiration_feed() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status='completed' AND NEW.status='expired' THEN
        PERFORM pg_advisory_xact_lock(1734439534,2);
        INSERT INTO acc_training_program_feed(learner_id,kind,payload) VALUES(NEW.user_id,'assessment_expired',
          jsonb_build_object('recordId',NEW.id,'courseId',NEW.course_id,'contentRevision',NEW.content_revision,'expirationDate',NEW.expiration_date));
      END IF;
      RETURN NEW;
    END; $$`,
  'DROP TRIGGER IF EXISTS acc_training_expiration_feed_update ON acc_training_records',
  'CREATE TRIGGER acc_training_expiration_feed_update AFTER UPDATE ON acc_training_records FOR EACH ROW EXECUTE FUNCTION acc_training_expiration_feed()',
  ...immutable.flatMap(table=>[
    `DROP TRIGGER IF EXISTS ${table}_guard ON ${table}`,
    `CREATE TRIGGER ${table}_guard BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION acc_training_immutable_history()`,
    `DROP TRIGGER IF EXISTS ${table}_truncate_guard ON ${table}`,
    `CREATE TRIGGER ${table}_truncate_guard BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION acc_training_immutable_history()`,
    `ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${table}_guard`,
    `ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${table}_truncate_guard`,
  ]),
];
