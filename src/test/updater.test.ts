import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isNewerVersion, parseRelease, Updater, type UpdateStatus } from '../updater';

const VSIX = Buffer.from('pretend package');
const SHA = crypto.createHash('sha256').update(VSIX).digest('hex');

function releaseJson(version = '1.5.0', asset: Record<string, unknown> = {}) {
  return {
    tag_name: `v${version}`,
    assets: [
      { name: 'other.txt', browser_download_url: 'https://example.com/other.txt' },
      {
        name: `hunktracker-${version}.vsix`,
        browser_download_url: `https://github.com/samartzidis/hunktracker/releases/download/v${version}/hunktracker-${version}.vsix`,
        digest: `sha256:${SHA}`,
        ...asset,
      },
    ],
  };
}

describe('isNewerVersion', () => {
  it('compares numerically, part by part', () => {
    assert.equal(isNewerVersion('1.4.10', '1.4.9'), true);
    assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
    assert.equal(isNewerVersion('v1.5.0', '1.4.9'), true);
  });

  it('is false for the same or an older version', () => {
    assert.equal(isNewerVersion('1.4.4', '1.4.4'), false);
    assert.equal(isNewerVersion('1.4.4', '1.4.5'), false); // a local build ahead of the latest release
  });

  it('is false for anything that is not x.y.z', () => {
    assert.equal(isNewerVersion('2.0.0-beta', '1.0.0'), false);
    assert.equal(isNewerVersion('2.0.0', ''), false);
  });
});

describe('parseRelease', () => {
  it('picks the package that belongs to the release', () => {
    const release = parseRelease(releaseJson('1.5.0'));
    assert.equal(release.version, '1.5.0');
    assert.equal(release.sha256, SHA);
    assert.match(release.vsixUrl, /hunktracker-1\.5\.0\.vsix$/);
  });

  it('refuses a release it cannot install or verify', () => {
    assert.throws(() => parseRelease(null), /version number/);
    assert.throws(() => parseRelease({ tag_name: 'nightly', assets: [] }), /version number/);
    assert.throws(() => parseRelease({ tag_name: 'v1.5.0' }), /no package/);
    assert.throws(() => parseRelease(releaseJson('1.5.0', { digest: null })), /no checksum/);
  });

  it('refuses a download from outside the project', () => {
    assert.throws(() => parseRelease(releaseJson('1.5.0', { browser_download_url: 'https://example.com/x.vsix' })), /no package/);
  });
});

describe('Updater', () => {
  /** `answers`: what each request gets, in order. An Error is thrown, as fetch does when offline. */
  function setup(answers: (Response | Error)[], install?: (p: string) => Promise<void>) {
    const seen: UpdateStatus[] = [];
    const urls: string[] = [];
    const installed: { path: string; bytes: Buffer }[] = [];
    const updater = new Updater({
      currentVersion: '1.4.5',
      install: install ?? (async p => { installed.push({ path: p, bytes: fs.readFileSync(p) }); }),
      onChange: s => seen.push(s),
      log: () => {},
      fetch: (async (url: string) => {
        urls.push(url);
        const answer = answers.shift();
        if (!answer) throw new Error('unexpected request');
        if (answer instanceof Error) throw answer;
        return answer;
      }) as unknown as typeof fetch,
    });
    return { updater, seen, urls, installed, kinds: () => seen.map(s => s.kind) };
  }
  const json = (body: unknown) => new Response(JSON.stringify(body));

  it('makes no request until asked', () => {
    const { updater, urls } = setup([]);
    assert.equal(updater.status.kind, 'idle');
    assert.deepEqual(urls, []);
  });

  it('says up to date when the latest release is older than the running version', async () => {
    const { updater, kinds } = setup([json(releaseJson('1.4.4'))]);
    await updater.check();
    assert.deepEqual(kinds(), ['checking', 'upToDate']);
    await updater.install(); // nothing to install
    assert.deepEqual(kinds(), ['checking', 'upToDate']);
  });

  it('installs the verified package and removes the download', async () => {
    const { updater, kinds, installed } = setup([json(releaseJson()), new Response(VSIX)]);
    await updater.check();
    assert.deepEqual(updater.status, { kind: 'available', version: '1.5.0' });
    await updater.install();
    assert.deepEqual(kinds(), ['checking', 'available', 'installing', 'installed']);
    assert.equal(installed.length, 1);
    assert.deepEqual(installed[0].bytes, VSIX);
    assert.equal(path.basename(installed[0].path), 'hunktracker-1.5.0.vsix');
    assert.equal(fs.existsSync(path.dirname(installed[0].path)), false);
    await updater.check(); // waits for a reload: no further request
    assert.equal(updater.status.kind, 'installed');
  });

  it('does not install a package that fails its checksum', async () => {
    const { updater, installed } = setup([json(releaseJson()), new Response('tampered')]);
    await updater.check();
    await updater.install();
    assert.match((updater.status as { message: string }).message, /does not match its checksum/);
    assert.equal(installed.length, 0);
  });

  it('reports a failed install, removes the download and can check again', async () => {
    let used = '';
    const { updater } = setup(
      [json(releaseJson()), new Response(VSIX), json(releaseJson())],
      async p => { used = p; throw new Error('not compatible with this VS Code'); }
    );
    await updater.check();
    await updater.install();
    assert.match((updater.status as { message: string }).message, /version 1\.5\.0\. not compatible/);
    assert.equal(fs.existsSync(path.dirname(used)), false);
    await updater.check();
    assert.equal(updater.status.kind, 'available');
  });

  it('explains network, limit and server errors', async () => {
    const message = async (answer: Response | Error) => {
      const { updater } = setup([answer]);
      await updater.check();
      return (updater.status as { message: string }).message;
    };
    assert.match(await message(new TypeError('fetch failed')), /could not be reached/);
    assert.match(await message(new DOMException('late', 'TimeoutError')), /too long/);
    assert.match(await message(new Response('', { status: 403 })), /limiting requests/);
    assert.match(await message(new Response('', { status: 500 })), /error 500/);
  });

  it('ignores a second click while busy', async () => {
    const { updater, urls } = setup([json(releaseJson()), new Response(VSIX)]);
    await Promise.all([updater.check(), updater.check()]);
    await Promise.all([updater.install(), updater.install()]);
    assert.equal(urls.length, 2);
    assert.equal(updater.status.kind, 'installed');
  });
});
