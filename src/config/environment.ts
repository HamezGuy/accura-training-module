import dotenv from 'dotenv';

dotenv.config();

export interface EnvironmentConfig {
  port: number;
  nodeEnv: string;
  database: {
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
    ssl: boolean;
    url?: string;
    /** Server-side deadlines sent with every pooled connection (PLAN-26 T-08). Startup migrations lift both locally. */
    statementTimeoutMs: number;
    idleInTransactionTimeoutMs: number;
  };
  authority: {
    baseUrl: string;
    timeoutMs: number;
    /** The bound on one authority call made while a database transaction is open: queue wait and reply together. */
    transactionTimeoutMs: number;
  };
  /** In-flight native authority calls per budget (PLAN-26 T-07): clinical duty readiness and everything else. */
  authorityBudgets: {
    readiness: number;
    general: number;
  };
  cors: {
    origin: string;
  };
  logging: {
    level: string;
  };
  training: {
    certificateValidityDays: number;
    expirationCheckCron: string;
  };
}

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

/** Default certificate validity when a course sets none (PLAN-26 T-14). Unset keeps 365; anything but a whole
 * number of days from 1 to 36500 refuses startup instead of issuing certificates with NaN or partial expiry. */
function certificateValidityDays(): number {
  const raw = process.env['CERTIFICATE_VALIDITY_DAYS'];
  if (raw === undefined || raw === '') return 365;
  if (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > 36500) throw new Error('CERTIFICATE_VALIDITY_DAYS must be a whole number of days from 1 to 36500.');
  return Number(raw);
}

/** A whole number of milliseconds within the bounds; unset or empty keeps the default, anything else refuses startup. */
function milliseconds(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[1-9]\d{0,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${name} must be a whole number of milliseconds from ${min} to ${max}.`);
  return Number(raw);
}

/** PLAN-26 T-08. A statement may run 30 s and a transaction may sit idle between statements 30 s before PostgreSQL
 * ends the session, so a hung remote call or leaked transaction cannot hold row locks or a pooled connection for
 * longer. An authority call made inside a transaction is bounded at 5 s; the idle limit must leave room for it. */
function databaseDeadlines(transactionTimeoutMs: number): Pick<EnvironmentConfig['database'], 'statementTimeoutMs' | 'idleInTransactionTimeoutMs'> {
  const statementTimeoutMs = milliseconds('DATABASE_STATEMENT_TIMEOUT_MS', 30000, 1000, 600000);
  const idleInTransactionTimeoutMs = milliseconds('DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS', 30000, 1000, 600000);
  if (idleInTransactionTimeoutMs <= transactionTimeoutMs) {
    throw new Error('DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS must exceed ACCURA_API_TRANSACTION_TIMEOUT_MS.');
  }
  return { statementTimeoutMs, idleInTransactionTimeoutMs };
}

function transactionTimeout(timeoutMs: number): number {
  return milliseconds('ACCURA_API_TRANSACTION_TIMEOUT_MS', Math.min(5000, timeoutMs), 1, timeoutMs);
}

/** Each budget holds 4 calls in flight unless sized from a measured load test; 1 to 64. Beyond it calls queue briefly. */
function authorityBudget(name: string): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return 4;
  if (!/^[1-9]\d?$/.test(raw) || Number(raw) > 64) throw new Error(`${name} must be an integer from 1 to 64.`);
  return Number(raw);
}

function authorityConfig(): EnvironmentConfig['authority'] {
  if(process.env.TRAINING_PROGRAM_POLICY&&JSON.parse(process.env.TRAINING_PROGRAM_POLICY).mode==='introspection')return {baseUrl:'',timeoutMs:10000,transactionTimeoutMs:transactionTimeout(10000)};
  const value = requireEnv('ACCURA_API_URL');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('ACCURA_API_URL must be an explicit HTTP(S) authority root URL.'); }
  if (!/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value) || !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || value.includes('@') || value.includes('?') || value.includes('#')
    || url.pathname !== '/') {
    throw new Error('ACCURA_API_URL must be an HTTP(S) root URL without credentials, query or fragment.');
  }
  const timeout = process.env['ACCURA_API_TIMEOUT_MS'] ?? '10000';
  const timeoutMs = Number(timeout);
  if (!/^\d+$/.test(timeout) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
    throw new Error('ACCURA_API_TIMEOUT_MS must be an integer from 1 to 30000 milliseconds.');
  }
  return { baseUrl: url.origin, timeoutMs, transactionTimeoutMs: transactionTimeout(timeoutMs) };
}

const authority = authorityConfig();

export const config: EnvironmentConfig = {
  port: parseInt(process.env['PORT'] || '3002', 10),
  nodeEnv: process.env['NODE_ENV'] || 'development',
  database: {
    host: process.env['DATABASE_HOST'] || 'localhost',
    port: parseInt(process.env['DATABASE_PORT'] || '5432', 10),
    name: process.env['DATABASE_NAME'] || 'libreclinica',
    user: process.env['DATABASE_USER'] || 'postgres',
    password: process.env['DATABASE_PASSWORD'] || 'postgres',
    ssl: process.env['DATABASE_SSL'] === 'true',
    url: process.env['DATABASE_URL'],
    ...databaseDeadlines(authority.transactionTimeoutMs),
  },
  authority,
  authorityBudgets: {
    readiness: authorityBudget('TRAINING_AUTHORITY_READINESS_CONCURRENCY'),
    general: authorityBudget('TRAINING_AUTHORITY_GENERAL_CONCURRENCY'),
  },
  cors: {
    origin: process.env['CORS_ORIGIN'] || 'http://localhost:4200',
  },
  logging: {
    level: process.env['LOG_LEVEL'] || 'info',
  },
  training: {
    certificateValidityDays: certificateValidityDays(),
    expirationCheckCron: process.env['EXPIRATION_CHECK_CRON'] || '0 2 * * *',
  },
};
