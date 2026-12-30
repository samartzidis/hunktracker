import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Check for updates and install them, on request only. The extension cannot be on the
 * Marketplace (it uses a proposed API), so VS Code never updates it by itself: this reads
 * the project's latest GitHub release and installs the .vsix attached to it.
 * No `vscode` import, so all of it runs in the unit tests; the panel passes in the install step.
 */

export const RELEASES_URL = 'https://github.com/samartzidis/hunktracker/releases';
const LATEST_RELEASE_API = 'https://api.github.com/repos/samartzidis/hunktracker/releases/latest';

/** The package is ~0.2 MB; anything near this is not one of ours. */
const MAX_VSIX_BYTES = 20 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export interface Release {
  version: string;
  vsixUrl: string;
  /** Lower-case hex. */
  sha256: string;
}

export type UpdateStatus =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'upToDate' }
  | { kind: 'available'; version: string }
  | { kind: 'installing'; version: string }
  | { kind: 'installed'; version: string }
  | { kind: 'error'; message: string };

/** An error whose message is written for the user. */
class UpdateError extends Error {}

function parseVersion(version: string): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

/** Is `candidate` a higher x.y.z than `current`? False when either is not a plain x.y.z version. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** Reads GitHub's "latest release" answer. Throws when it does not hold a package we can verify. */
export function parseRelease(json: unknown): Release {
  const release = json as { tag_name?: unknown; assets?: unknown } | null;
  const tag = typeof release?.tag_name === 'string' ? release.tag_name : '';
  if (!parseVersion(tag)) throw new UpdateError('The latest release has no usable version number.');
  const version = tag.replace(/^v/, '');

  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset = assets.find(a => a?.name === `hunktracker-${version}.vsix`);
  const vsixUrl = asset?.browser_download_url;
  if (typeof vsixUrl !== 'string' || !vsixUrl.startsWith(`${RELEASES_URL}/download/`)) {
    throw new UpdateError(`Release ${version} has no package to install.`);
  }
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(typeof asset.digest === 'string' ? asset.digest : '');
  if (!digest) throw new UpdateError(`Release ${version} has no checksum, so it cannot be verified.`);
  return { version, vsixUrl, sha256: digest[1].toLowerCase() };
}

export interface UpdaterDeps {
  currentVersion: string;
  /** Installs the package at this path; must not resolve before VS Code is done with the file. */
  install: (vsixPath: string) => Promise<void>;
  onChange: (status: UpdateStatus) => void;
  log: (message: string) => void;
  fetch?: typeof fetch;
}

export class Updater {
  private _status: UpdateStatus = { kind: 'idle' };
  private release: Release | undefined;

  constructor(private deps: UpdaterDeps) {}

  get status(): UpdateStatus { return this._status; }

  /** Asks GitHub for the latest release. Ignored while busy, or when an update waits for a reload. */
  async check(): Promise<void> {
    if (this.busy || this._status.kind === 'installed') return;
    this.release = undefined;
    this.set({ kind: 'checking' });
    try {
      const response = await this.request(LATEST_RELEASE_API, CHECK_TIMEOUT_MS);
      const release = parseRelease(await response.json());
      this.deps.log(`update check: running ${this.deps.currentVersion}, latest release ${release.version}`);
      if (isNewerVersion(release.version, this.deps.currentVersion)) {
        this.release = release;
        this.set({ kind: 'available', version: release.version });
      } else {
        this.set({ kind: 'upToDate' });
      }
    } catch (err) {
      this.fail('Could not check for updates', err);
    }
  }

  /** Downloads, verifies and installs the release found by the last check. */
  async install(): Promise<void> {
    const release = this.release;
    if (!release || this._status.kind !== 'available') return;
    this.set({ kind: 'installing', version: release.version });
    let dir: string | undefined;
    try {
      const response = await this.request(release.vsixUrl, DOWNLOAD_TIMEOUT_MS);
      if (Number(response.headers.get('content-length')) > MAX_VSIX_BYTES) {
        throw new UpdateError('The downloaded package is too large.');
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== release.sha256) {
        throw new UpdateError('The downloaded package does not match its checksum.');
      }
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hunktracker-update-'));
      const vsixPath = path.join(dir, `hunktracker-${release.version}.vsix`);
      await fs.promises.writeFile(vsixPath, bytes);
      await this.deps.install(vsixPath);
      this.deps.log(`update: installed ${release.version}, reload needed`);
      this.set({ kind: 'installed', version: release.version });
    } catch (err) {
      this.fail(`Could not install version ${release.version}`, err);
    } finally {
      if (dir) {
        await fs.promises.rm(dir, { recursive: true, force: true })
          .catch(err => this.deps.log(`update: removing the temporary download failed: ${err}`));
      }
    }
  }

  private get busy(): boolean {
    return this._status.kind === 'checking' || this._status.kind === 'installing';
  }

  private set(status: UpdateStatus): void {
    this._status = status;
    this.deps.onChange(status);
  }

  private async request(url: string, timeoutMs: number): Promise<Response> {
    // Looked up per call: VS Code replaces the global fetch with one that honours its proxy settings
    const response = await (this.deps.fetch ?? fetch)(url, {
      headers: { 'User-Agent': 'hunktracker' }, // GitHub refuses requests without one
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return response;
    if (response.status === 403 || response.status === 429) {
      throw new UpdateError('GitHub is limiting requests from this network. Try again in an hour.');
    }
    throw new UpdateError(`GitHub answered with error ${response.status}.`);
  }

  private fail(what: string, err: unknown): void {
    const cause = (err as { cause?: unknown } | undefined)?.cause;
    this.deps.log(`update: ${what}: ${err}${cause ? ` (${cause})` : ''}`);
    const name = (err as Error | undefined)?.name;
    let reason: string;
    if (err instanceof UpdateError) reason = err.message;
    else if (name === 'TimeoutError' || name === 'AbortError') reason = 'GitHub took too long to answer.';
    else if (err instanceof TypeError) reason = 'GitHub could not be reached.'; // how fetch reports network errors
    else reason = err instanceof Error ? err.message : String(err);
    this.set({ kind: 'error', message: `${what}. ${reason}` });
  }
}
