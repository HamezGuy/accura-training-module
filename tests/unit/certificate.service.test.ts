import {
  generateCertificateNumber,
  calculateExpirationDate,
  isCertificateExpired,
  issueCertificate,
  readCertificate,
} from '../../src/services/certificate.service';
import { trainingEvidenceHash } from '../../src/services/audit.service';

// Mock environment config
jest.mock('../../src/config/environment', () => ({
  config: {
    training: { certificateValidityDays: 365 },
  },
}));
const mockQueryOne = jest.fn(), mockTargets = jest.fn();
jest.mock('../../src/config/database', () => ({ queryOne: (...args: unknown[]) => mockQueryOne(...args) }));
jest.mock('../../src/services/training-authority.service', () => ({ authorizeTrainingTargets: (...args: unknown[]) => mockTargets(...args) }));

describe('CertificateService', () => {
  describe('generateCertificateNumber', () => {
    it('should generate a unique certificate number', () => {
      const cert1 = generateCertificateNumber('GCP-101', 1);
      const cert2 = generateCertificateNumber('GCP-101', 1);

      expect(cert1).not.toEqual(cert2);
    });

    it('should include course code and user ID in format', () => {
      const cert = generateCertificateNumber('CFR11-101', 42);

      expect(cert).toMatch(/^AT-CERT-CFR11-101-42-/);
    });

    it('should produce uppercase output', () => {
      const cert = generateCertificateNumber('hipaa-101', 5);

      expect(cert).toMatch(/^AT-CERT-HIPAA-101-5-[A-Z0-9]+-[A-Z0-9]+$/);
    });
  });

  describe('calculateExpirationDate', () => {
    it('should default to 365 days when no validity period provided', () => {
      const now = new Date();
      const expiration = calculateExpirationDate(null);

      const diffDays = Math.round(
        (expiration.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
      );
      expect(diffDays).toBeGreaterThanOrEqual(364);
      expect(diffDays).toBeLessThanOrEqual(366);
    });

    it('should use provided validity days', () => {
      const now = new Date();
      const expiration = calculateExpirationDate(30);

      const diffDays = Math.round(
        (expiration.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
      );
      expect(diffDays).toBeGreaterThanOrEqual(29);
      expect(diffDays).toBeLessThanOrEqual(31);
    });
  });

  describe('isCertificateExpired', () => {
    it('should return false when no expiration date', () => {
      expect(isCertificateExpired(null)).toBe(false);
    });

    it('should return false for future date', () => {
      const futureDate = new Date();
      futureDate.setDate(futureDate.getDate() + 30);
      expect(isCertificateExpired(futureDate.toISOString())).toBe(false);
    });

    it('should return true for past date', () => {
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 1);
      expect(isCertificateExpired(pastDate.toISOString())).toBe(true);
    });

    it('should accept Date objects', () => {
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 1);
      expect(isCertificateExpired(pastDate)).toBe(true);
    });
  });
});

describe('certificate documents (PLAN-26 T-14)', () => {
  const number = 'AT-CERT-GCP-101-8-TEST-ABC123', receiptId = '11111111-1111-4111-8111-111111111111';
  const receipt: any = { id: receiptId, hash: 'a'.repeat(64), actorUserId: 8, recordId: 20, courseId: 3, cycleId: '22222222-2222-4222-8222-222222222222',
    attemptNumber: 1, courseVersion: '1', contentRevision: 4, result: { passed: true, score: 100, totalQuestions: 1, correctAnswers: 1, certificateNumber: number, expirationDate: '2099-01-01T00:00:00.000Z' } };
  const identity = { programId: 'edc', tenantId: 'edc', hostId: 'edc', issuer: 'accura-edc', mode: 'edc' };
  const course: any = { courseCode: 'GCP-101', courseName: 'GCP', passingScore: 80 };
  async function issued() {
    const client = { queryOne: jest.fn().mockResolvedValue({ identity }), query: jest.fn().mockResolvedValue({ rows: [{ id: 'x' }] }) };
    expect(await issueCertificate(client, { receipt, course, issuedAt: '2026-12-02T00:00:00.000Z' })).toBe(true);
    const [sql, values] = client.query.mock.calls[0];
    expect(sql).toContain('ON CONFLICT (certificate_number) DO NOTHING');
    expect(sql).toContain('NOT EXISTS(SELECT 1 FROM acc_training_records WHERE certificate_number');
    const document = JSON.parse(values[6]);
    expect(document).toMatchObject({ schemaVersion: 'training-certificate/1', certificateNumber: number, learnerId: 8, issuer: { programId: 'edc', issuer: 'accura-edc' },
      course: { courseId: 3, courseVersion: '1', contentRevision: 4 }, assessment: { receiptId, receiptHash: receipt.hash, passingScore: 80 } });
    expect(document.issuer).not.toHaveProperty('mode');
    expect(values[7]).toBe(trainingEvidenceHash(document));
    return { id: document.certificateId, certificateNumber: number, recordId: 20, userId: 8, courseId: 3, assessmentReceiptId: receiptId, document, documentHash: values[7] };
  }
  function retained(certificate: any, record: any = { status: 'completed', certificateNumber: number, expirationDate: '2099-01-01' }) {
    mockQueryOne.mockReset();
    mockQueryOne.mockResolvedValueOnce(certificate).mockResolvedValueOnce({ assessment: receipt }).mockResolvedValueOnce(record);
  }
  beforeEach(() => {
    mockTargets.mockReset();
    mockTargets.mockImplementation(async (_c: unknown, _a: unknown, ids: number[]) => ({ scopeFingerprint: 'scope', decisions: ids.map(userId => ({ userId, allowed: true })) }));
  });

  it('names the configured program as issuer when migrations ran without the startup binding', async () => {
    const client = { queryOne: jest.fn().mockResolvedValue(null), query: jest.fn().mockResolvedValue({ rows: [{ id: 'x' }] }) };
    expect(await issueCertificate(client, { receipt, course, issuedAt: '2026-12-02T00:00:00.000Z' })).toBe(true);
    expect(JSON.parse(client.query.mock.calls[0][1][6]).issuer).toEqual({ programId: 'edc', tenantId: 'edc', hostId: 'edc', issuer: 'accura-edc' });
  });
  it('reports a held number so the issuer draws a fresh one', async () => {
    const client = { queryOne: jest.fn().mockResolvedValue({ identity }), query: jest.fn().mockResolvedValue({ rows: [] }) };
    expect(await issueCertificate(client, { receipt, course, issuedAt: '2026-12-02T00:00:00.000Z' })).toBe(false);
  });
  it('verifies its own retained document and reports present status from the live record', async () => {
    const certificate = await issued();
    retained(certificate);
    expect(await readCertificate({ actorUserId: 8, accessToken: 't' }, number)).toMatchObject({ status: 'valid', documentHash: certificate.documentHash });
    expect(mockTargets).not.toHaveBeenCalled();
    retained(certificate, { status: 'in_progress', certificateNumber: null, expirationDate: null });
    expect((await readCertificate({ actorUserId: 8, accessToken: 't' }, number)).status).toBe('superseded');
    retained(certificate, { status: 'expired', certificateNumber: number, expirationDate: '2020-01-01' });
    expect((await readCertificate({ actorUserId: 8, accessToken: 't' }, number)).status).toBe('expired');
  });
  it('refuses a tampered document and needs current read authority for another reader', async () => {
    const certificate = await issued();
    retained({ ...certificate, document: { ...certificate.document, learnerId: 9 } });
    await expect(readCertificate({ actorUserId: 8, accessToken: 't' }, number)).rejects.toMatchObject({ statusCode: 409 });
    retained(certificate);
    expect((await readCertificate({ actorUserId: 2, accessToken: 't' }, number)).status).toBe('valid');
    expect(mockTargets.mock.calls.map(call => call[2])).toEqual([[8], [8]]);
    retained(certificate);
    mockTargets.mockResolvedValueOnce({ scopeFingerprint: 'scope', decisions: [{ userId: 8, allowed: false }] });
    await expect(readCertificate({ actorUserId: 2, accessToken: 't' }, number)).rejects.toMatchObject({ statusCode: 404 });
    await expect(readCertificate({ actorUserId: 2, accessToken: 't' }, 'AT CERT')).rejects.toMatchObject({ statusCode: 400 });
  });
});
