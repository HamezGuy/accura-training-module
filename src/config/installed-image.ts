/** The running training image identity, for the liveness route (PLAN-26 R-02 / L-13 / IQ-036).
 * Mirrors the native API's reader (libreclinicaapi src/config/installed-image.ts, ec7d8044): only the ECS agent's
 * own v4 per-container metadata is read, and only the immutable manifest digest is ever exposed. */
export interface InstalledImage {
  read(): Promise<string | undefined>;
}

const digest = /^sha256:[0-9a-f]{64}$/;
// Limit the caller to the agent's own v4 per-container resource. Never query credentials or sibling tasks.
const localMetadata = /^http:\/\/169\.254\.170\.2\/v4\/[a-fA-F0-9-]{32,128}\/?$/;
const trainingImage = /^(?:[^/\s]+\/)?accuratrials\/training(?::[A-Za-z0-9_.-]+)?(?:@(sha256:[0-9a-f]{64}))?$/;
const maxBytes = 128 * 1024;

async function readMetadata(response: Response): Promise<Record<string, unknown> | undefined> {
  if (response.status !== 200 || !response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return undefined;
      chunks.push(Buffer.from(value));
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } finally {
    await reader.cancel();
  }
}

/** AWS ECS v4 ImageID is the immutable manifest digest the running container was pulled from. */
export class EcsInstalledTrainingImage implements InstalledImage {
  private digest?: string;
  private inFlight?: Promise<string | undefined>;
  private retryAt = 0;

  constructor(
    private readonly endpoint: () => string | undefined,
    private readonly request: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async read(): Promise<string | undefined> {
    if (this.digest || this.now() < this.retryAt) return this.digest;
    const endpoint = this.endpoint();
    if (!endpoint || !localMetadata.test(endpoint)) return undefined;
    if (!this.inFlight) this.inFlight = this.observe(endpoint).then(found => {
      this.digest = found;
      if (!found) this.retryAt = this.now() + 10_000;
      return found;
    }).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async observe(endpoint: string): Promise<string | undefined> {
    try {
      const response = await this.request(endpoint, {redirect: 'error', signal: AbortSignal.timeout(750)});
      const data = await readMetadata(response);
      if (!data || data.Name !== 'training' || data.Type !== 'NORMAL' || data.KnownStatus !== 'RUNNING'
        || data.DesiredStatus !== 'RUNNING' || typeof data.Image !== 'string' || typeof data.ImageID !== 'string'
        || !digest.test(data.ImageID)) return undefined;
      const image = trainingImage.exec(data.Image);
      if (!image || (image[1] && image[1] !== data.ImageID)) return undefined;
      return data.ImageID;
    } catch {
      return undefined;
    }
  }
}
