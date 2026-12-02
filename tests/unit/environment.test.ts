jest.mock('dotenv', () => ({ config: jest.fn() }));

describe('explicit trusted authentication authority configuration', () => {
  const keys = ['ACCURA_API_URL', 'ACCURA_API_TIMEOUT_MS', 'ACCURA_API_TRANSACTION_TIMEOUT_MS', 'DATABASE_STATEMENT_TIMEOUT_MS',
    'DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS', 'TRAINING_AUTHORITY_READINESS_CONCURRENCY', 'TRAINING_AUTHORITY_GENERAL_CONCURRENCY', 'JWT_SECRET', 'NODE_ENV'] as const;
  let original: Partial<Record<typeof keys[number], string>>;
  beforeEach(() => {
    original = {};
    for (const key of keys) { original[key] = process.env[key]; delete process.env[key]; }
    jest.resetModules();
  });
  afterEach(() => {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
  });
  function load() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- re-reads the environment after each per-test change
    return require('../../src/config/environment').config as import('../../src/config/environment').EnvironmentConfig;
  }
  test.each(['development', 'test', 'production'])('refuses a missing authority in %s without a signing secret', environment => {
    process.env['NODE_ENV'] = environment;
    expect(load).toThrow('Missing required environment variable: ACCURA_API_URL');
  });
  test.each(['http://api:3000', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000', 'https://native.example.invalid/'])('accepts an explicit root %s without a signing secret', root => {
    process.env['ACCURA_API_URL'] = root;
    const config = load();
    expect(config.authority).toEqual({ baseUrl: new URL(root).origin, timeoutMs: 10000, transactionTimeoutMs: 5000 });
    expect(config).not.toHaveProperty('jwt');
  });
  test.each(['not-a-url', 'ftp://native.invalid', 'http://user:private-marker@native.invalid',
    'http://native.invalid/path', 'http://native.invalid?private-marker', 'http://native.invalid#private-marker',
    'http://native.invalid?', 'http://native.invalid#', ' http://native.invalid', 'http://native.invalid ',
    'http:/native.invalid', 'http://native.invalid/child/..', 'http://nat\nive.invalid', 'http://native.invalid\\']) (
    'refuses unsafe authority %s without repeating its value', root => {
      process.env['ACCURA_API_URL'] = root;
      let failure: unknown;
      try { load(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('ACCURA_API_URL');
      expect((failure as Error).message).not.toContain(root);
      expect((failure as Error).message).not.toContain('private-marker');
    });
  test.each(['', '0', '-1', '1.5', '30001', 'Infinity', '1e3', ' 1000', '9007199254740992'])(
    'refuses an invalid timeout %s', timeout => {
      process.env['ACCURA_API_URL'] = 'http://localhost:3000';
      process.env['ACCURA_API_TIMEOUT_MS'] = timeout;
      expect(load).toThrow('ACCURA_API_TIMEOUT_MS must be an integer from 1 to 30000 milliseconds.');
    });
  test.each(['1', '30000'])('accepts bounded integer timeout %s', timeout => {
    process.env['ACCURA_API_URL'] = 'http://localhost:3000';
    process.env['ACCURA_API_TIMEOUT_MS'] = timeout;
    expect(load().authority.timeoutMs).toBe(Number(timeout));
  });
  test('bounds statements, idle transactions and in-transaction authority calls by default (PLAN-26 T-08)', () => {
    process.env['ACCURA_API_URL'] = 'http://localhost:3000';
    const config = load();
    expect([config.database.statementTimeoutMs, config.database.idleInTransactionTimeoutMs, config.authority.transactionTimeoutMs]).toEqual([30000, 30000, 5000]);
    process.env['ACCURA_API_TIMEOUT_MS'] = '2000';
    jest.resetModules();
    expect(load().authority.transactionTimeoutMs).toBe(2000);
  });
  test('sizes the readiness and general authority budgets separately (PLAN-26 T-07)', () => {
    process.env['ACCURA_API_URL'] = 'http://localhost:3000';
    expect(load().authorityBudgets).toEqual({ readiness: 4, general: 4 });
    process.env['TRAINING_AUTHORITY_READINESS_CONCURRENCY'] = '12';
    jest.resetModules();
    expect(load().authorityBudgets).toEqual({ readiness: 12, general: 4 });
    for (const invalid of ['0', '65', '2.5', 'many']) {
      process.env['TRAINING_AUTHORITY_GENERAL_CONCURRENCY'] = invalid;
      jest.resetModules();
      expect(load).toThrow('TRAINING_AUTHORITY_GENERAL_CONCURRENCY must be an integer from 1 to 64.');
    }
  });
  test.each([['DATABASE_STATEMENT_TIMEOUT_MS', '0'], ['DATABASE_STATEMENT_TIMEOUT_MS', '600001'], ['DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS', '1.5'],
    ['DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS', '5000'], ['ACCURA_API_TRANSACTION_TIMEOUT_MS', '10001'], ['ACCURA_API_TRANSACTION_TIMEOUT_MS', 'soon']])(
    'refuses an invalid or inconsistent deadline %s=%s', (key, value) => {
      process.env['ACCURA_API_URL'] = 'http://localhost:3000';
      process.env[key] = value;
      expect(load).toThrow(/DATABASE_(STATEMENT|IDLE_IN_TRANSACTION)_TIMEOUT_MS|ACCURA_API_TRANSACTION_TIMEOUT_MS/);
    });
});
