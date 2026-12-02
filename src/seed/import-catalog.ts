import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getRoleByName, ROLES } from '@accura-trial/auth-core';
import { pool, transaction, type TransactionClient } from '../config/database';
import { trainingEvidenceHash } from '../services/audit.service';

/**
 * PLAN-26 T-16. The supported seed is a reviewed course catalog (seed/course-catalog.json, training-seed-catalog/1)
 * imported in one transaction under the startup lock, compiled into the image (`npm run seed` runs
 * dist/seed/import-catalog.js, no ts-node). It only adds missing catalog courses, and adds them inactive: a seed
 * course offers nothing until reviewed content gives it a completion mode and an operator activates it. It never
 * updates or deletes a course, slide, question or record, so published history is preserved, running it twice
 * changes nothing, and an interrupted run rolls back with the prior state intact. The old slide, quiz and exercise
 * files under seed/ are quarantined: no supported path loads them.
 */
export interface SeedCourse {
  courseCode: string; courseName: string; description: string; version: string; durationMinutes: number | null;
  passingScore: number; requiredForRoles: string[]; regulatoryReference: string | null;
  /** Null keeps the service default (CERTIFICATE_VALIDITY_DAYS) when a certificate is issued. */
  validityPeriodDays: number | null;
}
export interface SeedCatalog { schemaVersion: 'training-seed-catalog/1'; courses: SeedCourse[] }
export interface SeedImport { catalogHash: string; created: string[]; retained: string[] }

const exactKeys = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === keys.length
  && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const whole = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

export function validateSeedCatalog(value: unknown): asserts value is SeedCatalog {
  const refuse = (message: string): never => { throw new Error(`Invalid seed catalog: ${message}`); };
  if (!exactKeys(value, ['schemaVersion', 'courses']) || value.schemaVersion !== 'training-seed-catalog/1' || !Array.isArray(value.courses)
    || !value.courses.length || value.courses.length > 500) refuse('expected training-seed-catalog/1 with 1 to 500 courses');
  const codes = new Set<string>();
  for (const course of (value as unknown as SeedCatalog).courses) {
    if (!exactKeys(course, ['courseCode', 'courseName', 'description', 'version', 'durationMinutes', 'passingScore', 'requiredForRoles',
      'regulatoryReference', 'validityPeriodDays'])) refuse('unexpected or missing course fields');
    if (!text(course.courseCode, 50) || !/^[A-Z0-9][A-Z0-9-]*$/.test(course.courseCode) || codes.has(course.courseCode)) refuse('course codes must be distinct');
    codes.add(course.courseCode);
    if (!text(course.courseName, 255) || !text(course.description, 10000) || !text(course.version, 20)
      || course.durationMinutes !== null && !whole(course.durationMinutes, 1, 100000) || !whole(course.passingScore, 1, 100)
      || course.validityPeriodDays !== null && !whole(course.validityPeriodDays, 1, 36500) || course.regulatoryReference !== null && !text(course.regulatoryReference, 255)
      || !Array.isArray(course.requiredForRoles) || !course.requiredForRoles.length
      || course.requiredForRoles.some(role => typeof role !== 'string' || (role !== 'manager' && getRoleByName(role).id === ROLES.INVALID.id))) {
      refuse(`course ${course.courseCode} has invalid settings or roles`);
    }
  }
}

export function readSeedCatalog(path = join(__dirname, '..', '..', 'seed', 'course-catalog.json')): SeedCatalog {
  const catalog: unknown = JSON.parse(readFileSync(path, 'utf8'));
  validateSeedCatalog(catalog);
  return catalog;
}

/** Add every missing catalog course, inactive, in the caller's transaction after taking the startup lock. */
export async function importSeedCatalog(client: TransactionClient, catalog: SeedCatalog): Promise<SeedImport> {
  validateSeedCatalog(catalog);
  await client.query('SELECT pg_advisory_xact_lock(1734439534, 1)');
  const created: string[] = [], retained: string[] = [];
  for (const course of catalog.courses) {
    const row = await client.queryOne<{ courseCode: string }>(`INSERT INTO acc_training_courses
      (course_code,course_name,description,version,duration_minutes,passing_score,required_for_roles,regulatory_reference,validity_period_days,active)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,false) ON CONFLICT (course_code) DO NOTHING RETURNING course_code`,
    [course.courseCode, course.courseName, course.description, course.version, course.durationMinutes, course.passingScore,
      JSON.stringify(course.requiredForRoles), course.regulatoryReference, course.validityPeriodDays]);
    (row ? created : retained).push(course.courseCode);
  }
  return { catalogHash: trainingEvidenceHash(catalog), created, retained };
}

/** Active courses a learner cannot complete: no active question, and no approved portable release whose program
 * curriculum defines another completion kind. Read-only. */
export async function coursesWithoutCompletion(client: Pick<TransactionClient, 'query'>): Promise<string[]> {
  const { rows } = await client.query<{ courseCode: string }>(`SELECT c.course_code FROM acc_training_courses c
    WHERE c.active AND c.portable_release_hash IS NULL
      AND NOT EXISTS(SELECT 1 FROM acc_training_questions q WHERE q.course_id=c.id AND q.active)
    ORDER BY c.course_code`);
  return rows.map(row => row.courseCode);
}

/** `npm run seed` imports the catalog; `npm run seed -- --check` only reports active courses without a completion mode
 * and exits 1 when there is one. The service must have started once on this database (its migrations create the tables). */
export async function main(args = process.argv.slice(2)): Promise<number> {
  if (args.some(arg => arg !== '--check')) { console.error('Usage: import-catalog [--check]'); return 2; }
  try {
    const ready = await transaction(client => client.queryOne<{ relation: string | null }>("SELECT to_regclass('acc_training_courses')::text AS relation"));
    if (!ready?.relation) { console.error('Training tables are missing: start the training service once on this database first.'); return 2; }
    if (!args.includes('--check')) {
      const result = await transaction(client => importSeedCatalog(client, readSeedCatalog()));
      console.log(`Seed catalog sha256:${result.catalogHash}: ${result.created.length} course(s) added inactive, ${result.retained.length} already present and unchanged.`);
      if (result.created.length) console.log(`Added: ${result.created.join(', ')}`);
    }
    const missing = await transaction(client => coursesWithoutCompletion(client));
    if (missing.length) console.error(`Active course(s) without a completion mode: ${missing.join(', ')}`);
    else console.log('Every active course has a completion mode.');
    return args.includes('--check') && missing.length ? 1 : 0;
  } catch (error) {
    console.error(`Seed import failed and changed nothing: ${error instanceof Error ? error.message : 'unknown failure'}`);
    return 1;
  } finally {
    await pool.end();
  }
}

if (require.main === module) void main().then(code => { process.exitCode = code; });
