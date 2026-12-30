import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import assert from 'assert';
import {
  getWorkspaceRoot, gitListTracked, sleep, waitForCondition, enableHunktracker, disableHunktracker,
  writeFileExternally, cleanWorkspace, getStateManager, getReviewPanel,
} from './helpers';
import { discardAllQuestion } from '../../commands';

const FOCUS = 'hunktrackerToolbar.focus';
const HIDE = 'hunktrackerToolbar.removeView';

/** Baselines for `changed`, enable, then change those and create `created`, and wait until all are pending. */
async function makePending(changed: string[], created: string[]): Promise<{ changed: string[]; created: string[] }> {
  const root = getWorkspaceRoot();
  const changedPaths = changed.map(n => path.join(root, n));
  const createdPaths = created.map(n => path.join(root, n));
  for (const f of changedPaths) writeFileExternally(f, 'one\ntwo\n');
  await enableHunktracker();
  await waitForCondition(() => {
    const tracked = gitListTracked(root);
    return changed.every(n => tracked.includes(n));
  }, 8000);
  for (const f of changedPaths) writeFileExternally(f, 'one\nTWO\n');
  for (const f of createdPaths) writeFileExternally(f, 'new\n');
  const all = [...changedPaths, ...createdPaths];
  await waitForCondition(() => all.every(f => getStateManager().isReviewing(f)), 8000);
  await sleep(1000); // late duplicate watcher events
  return { changed: changedPaths, created: createdPaths };
}

suite('hunktracker auto-reveal at startup', function () {
  this.timeout(30000);

  const realExecute = vscode.commands.executeCommand;
  let calls: { command: string; args: unknown[] }[] = [];

  const commandsRun = (): string[] => calls.map(c => c.command);

  async function setAutoReveal(value: boolean | undefined): Promise<void> {
    await vscode.workspace.getConfiguration('hunktracker').update('autoRevealPanel', value, vscode.ConfigurationTarget.Global);
    await sleep(200); // the change listener refreshes the panel
  }

  setup(async function () {
    await cleanWorkspace();
    // Record the show/hide commands instead of running them; everything else goes through
    (vscode.commands as any).executeCommand = (command: string, ...args: unknown[]) => {
      if (command === FOCUS || command === HIDE) {
        calls.push({ command, args });
        return Promise.resolve();
      }
      return (realExecute as any).call(vscode.commands, command, ...args);
    };
  });

  teardown(async function () {
    (vscode.commands as any).executeCommand = realExecute;
    getReviewPanel().setLoading(false);
    await setAutoReveal(undefined);
    try { await disableHunktracker(); } catch { /* ignore */ }
    await cleanWorkspace();
  });

  /** The panel's part of activation: nothing seen yet, refreshes ignored during the sync, then the first list. */
  function simulateStartup(): void {
    const panel = getReviewPanel();
    panel.knownPending = undefined;
    calls = [];
    panel.setLoading(true);
    panel.refresh();
    assert.deepStrictEqual(commandsRun(), [], 'nothing happens before the startup sync is done');
    assert.strictEqual(panel.knownPending, undefined, 'a refresh during the sync does not count as the first list');
    panel.setLoading(false);
    panel.refresh();
  }

  test('pending files at startup reveal the panel once, without taking focus', async () => {
    await setAutoReveal(true);
    await makePending(['reveal-a.txt'], ['reveal-b.txt']);

    simulateStartup();
    assert.deepStrictEqual(calls, [{ command: FOCUS, args: [{ preserveFocus: true }] }]);

    getReviewPanel().refresh();
    assert.strictEqual(calls.length, 1, 'the same list does not reveal again');
  });

  test('nothing pending at startup neither reveals nor hides', async () => {
    await setAutoReveal(true);
    await makePending([], []);

    simulateStartup();
    assert.deepStrictEqual(commandsRun(), []);
  });

  test('setting off: pending files at startup do not reveal; turning it on does', async () => {
    await setAutoReveal(false);
    await makePending(['reveal-c.txt'], []);

    simulateStartup();
    assert.deepStrictEqual(commandsRun(), []);

    await setAutoReveal(true);
    await waitForCondition(() => calls.length > 0, 5000);
    assert.deepStrictEqual(commandsRun(), [FOCUS]);
  });

  test('disabled: does not reveal', async () => {
    await setAutoReveal(true);
    simulateStartup();
    assert.deepStrictEqual(commandsRun(), []);
  });

  test('a new change after startup still reveals, and clearing the list still hides', async () => {
    await setAutoReveal(true);
    await makePending([], []);
    simulateStartup();
    assert.deepStrictEqual(commandsRun(), []);

    const file = path.join(getWorkspaceRoot(), 'reveal-d.txt');
    writeFileExternally(file, 'new\n');
    await waitForCondition(() => calls.length > 0, 8000);
    assert.deepStrictEqual(calls[0], { command: FOCUS, args: [{ preserveFocus: true }] });

    await sleep(1000);
    calls = [];
    getStateManager().removeFile(file);
    getReviewPanel().refresh();
    assert.deepStrictEqual(commandsRun(), [HIDE]);
  });
});

suite('hunktracker discard all confirmation', function () {
  this.timeout(30000);

  const realWarning = vscode.window.showWarningMessage;
  let asked: unknown[][] = [];

  /** Replace the dialog: `answer` runs while it is "open" and returns the chosen button (undefined = Cancel or Esc). */
  function answerWith(answer: () => string | undefined | Promise<string | undefined>): void {
    asked = [];
    (vscode.window as any).showWarningMessage = async (...args: unknown[]) => {
      asked.push(args);
      return answer();
    };
  }

  setup(async function () {
    await cleanWorkspace();
  });

  teardown(async function () {
    (vscode.window as any).showWarningMessage = realWarning;
    try { await disableHunktracker(); } catch { /* ignore */ }
    await cleanWorkspace();
  });

  /** What the Discard button of the whole list sends. */
  const pressDiscardAll = () => getReviewPanel().handleMessage({ command: 'discardAll' });

  test('cancelling changes nothing', async () => {
    const { changed, created } = await makePending(['cancel-a.txt', 'cancel-b.txt'], ['cancel-new.txt']);
    answerWith(() => undefined);

    await pressDiscardAll();

    assert.deepStrictEqual(asked, [[
      'Discard changes in 3 files? 2 will be restored to their previous content and 1 new file will be deleted.',
      { modal: true },
      'Discard',
    ]]);
    for (const f of changed) assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'one\nTWO\n');
    for (const f of created) assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'new\n');
    for (const f of [...changed, ...created]) assert.ok(getStateManager().isReviewing(f), `${f} is still pending`);
  });

  test('confirming discards everything', async () => {
    const { changed, created } = await makePending(['confirm-a.txt', 'confirm-b.txt'], ['confirm-new.txt']);
    answerWith(() => 'Discard');

    await pressDiscardAll();

    assert.strictEqual(asked.length, 1);
    for (const f of changed) assert.strictEqual(fs.readFileSync(f, 'utf-8'), 'one\ntwo\n');
    for (const f of created) assert.ok(!fs.existsSync(f), `${f} is deleted`);
    assert.strictEqual(getStateManager().getAllFiles().size, 0);
  });

  test('a file that arrives while the dialog is open is kept', async () => {
    const { created } = await makePending([], ['late-new.txt']);
    const late = path.join(getWorkspaceRoot(), 'late-arrival.txt');
    answerWith(async () => {
      writeFileExternally(late, 'late\n');
      await waitForCondition(() => getStateManager().isReviewing(late), 8000);
      return 'Discard';
    });

    await pressDiscardAll();

    assert.ok(!fs.existsSync(created[0]), 'the file in the question is deleted');
    assert.strictEqual(fs.readFileSync(late, 'utf-8'), 'late\n');
    assert.ok(getStateManager().isReviewing(late), 'the late file is still pending');
  });

  test('discarding a single file does not ask', async () => {
    const { changed } = await makePending(['single-a.txt'], []);
    answerWith(() => undefined);

    await getReviewPanel().handleMessage({ command: 'discardFile', filePath: changed[0] });

    assert.deepStrictEqual(asked, []);
    assert.strictEqual(fs.readFileSync(changed[0], 'utf-8'), 'one\ntwo\n');
  });

  test('the question gives both numbers and leaves out a part that is zero', () => {
    const files = (restored: number, created: number) => [
      ...Array.from({ length: restored }, () => ({ status: 'reviewing' as const, baseline: '' })), // '' = was an empty file, not new
      ...Array.from({ length: created }, () => ({ status: 'reviewing' as const, baseline: null })),
    ];
    assert.strictEqual(discardAllQuestion(files(1608, 1026)),
      'Discard changes in 2,634 files? 1,608 will be restored to their previous content and 1,026 new files will be deleted.');
    assert.strictEqual(discardAllQuestion(files(1, 0)),
      'Discard changes in 1 file? 1 will be restored to its previous content.');
    assert.strictEqual(discardAllQuestion(files(0, 2)),
      'Discard changes in 2 files? 2 new files will be deleted.');
  });
});
