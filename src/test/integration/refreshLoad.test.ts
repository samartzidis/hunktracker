import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import assert from 'assert';
import {
  getWorkspaceRoot, gitListTracked, sleep, waitForCondition, enableHunktracker, disableHunktracker,
  writeFileExternally, cleanWorkspace, getStateManager, getReviewPanel, getFileWatcher,
} from './helpers';

// Editing must not make the panel do needless work: comparing every pending file on every edit event
// froze the extension host, which delayed the edits of every other extension.
suite('hunktracker refresh load', function () {
  this.timeout(30000);

  const outsideDir = path.join(os.tmpdir(), 'hunktracker-it-outside');
  let refreshes = 0;

  setup(async function () {
    await cleanWorkspace();
  });

  teardown(async function () {
    delete getReviewPanel().refresh; // back to the prototype's method
    try { await disableHunktracker(); } catch { /* ignore */ }
    await cleanWorkspace();
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  /** Put `names` into review with one changed line each, then start counting panel refreshes. */
  async function reviewFiles(...names: string[]): Promise<string[]> {
    const root = getWorkspaceRoot();
    const files = names.map(n => path.join(root, n));
    for (const f of files) writeFileExternally(f, 'one\ntwo\nthree\n');
    await enableHunktracker();
    await waitForCondition(() => {
      const tracked = gitListTracked(root);
      return names.every(n => tracked.includes(n));
    }, 8000);
    for (const f of files) writeFileExternally(f, 'one\nTWO\nthree\n');
    await waitForCondition(() => files.every(f => getStateManager().isReviewing(f)), 8000);
    await sleep(1000); // late duplicate watcher events
    return files;
  }

  function countRefreshes(): void {
    const panel = getReviewPanel();
    const original = Object.getPrototypeOf(panel).refresh;
    refreshes = 0;
    panel.refresh = function () { refreshes++; return original.call(this); };
  }

  async function append(doc: vscode.TextDocument, text: string): Promise<void> {
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(doc.lineCount, 0), text);
    assert.ok(await vscode.workspace.applyEdit(edit), 'edit applied');
  }

  test('editing a file that is not under review does not refresh the panel', async () => {
    await reviewFiles('load-a.txt');
    const outside = path.join(outsideDir, 'notes.md');
    writeFileExternally(outside, 'notes\n');
    const doc = await vscode.workspace.openTextDocument(outside);
    countRefreshes();

    await append(doc, 'more\n');
    await sleep(500);
    assert.strictEqual(refreshes, 0);
    await doc.save();
  });

  test('a burst of edits to a file under review causes one refresh, with the final text', async () => {
    const [file] = await reviewFiles('load-b.txt', 'load-c.txt');
    const doc = await vscode.workspace.openTextDocument(file);
    countRefreshes();

    for (let i = 0; i < 10; i++) await append(doc, `line ${i}\n`);
    await waitForCondition(() => refreshes > 0, 5000, 20);
    await sleep(500);
    assert.strictEqual(refreshes, 1);

    const row = getReviewPanel().buildPanelState().files.find((f: any) => f.filePath === file);
    assert.strictEqual(row.addedLines, 11, '1 changed line and 10 appended lines');
    await doc.save();
  });

  test('only the changed file is compared again', async () => {
    const [edited, other] = await reviewFiles('load-f.txt', 'load-g.txt');
    const panel = getReviewPanel();
    panel.buildPanelState();
    const before = { edited: panel.compared.get(edited).hunks, other: panel.compared.get(other).hunks };

    const doc = await vscode.workspace.openTextDocument(edited);
    await append(doc, 'x\n');
    panel.buildPanelState();
    assert.strictEqual(panel.compared.get(other).hunks, before.other, 'the untouched file is not compared again');
    assert.notStrictEqual(panel.compared.get(edited).hunks, before.edited, 'the edited file is');

    // A new baseline (as after accepting a hunk) also counts as a change
    getStateManager().setFile(other, { status: 'reviewing', baseline: 'one\nother\nthree\n' });
    panel.buildPanelState();
    assert.notStrictEqual(panel.compared.get(other).hunks, before.other);

    getStateManager().exitReviewing(other);
    panel.buildPanelState();
    assert.ok(!panel.compared.has(other), 'a file that left review is forgotten');
    await doc.save();
  });

  test('an event without a text change does not refresh the panel', async () => {
    const [file] = await reviewFiles('load-d.txt');
    const doc = await vscode.workspace.openTextDocument(file);
    await append(doc, 'x\n');
    await sleep(500);
    let emptyEvents = 0;
    const listener = vscode.workspace.onDidChangeTextDocument(e => {
      if (e.document === doc && e.contentChanges.length === 0) emptyEvents++;
    });
    // The save also writes the file; keep that disk event out so only the "saved" event is left
    const fw = getFileWatcher();
    countRefreshes();
    fw.onDiskChange = async () => { /* ignored in this test */ };
    try {
      await doc.save();
      await sleep(700);
    } finally {
      delete fw.onDiskChange;
      listener.dispose();
    }
    assert.ok(emptyEvents > 0, 'saving raised an event without a text change');
    assert.strictEqual(refreshes, 0);
  });

  test('undoing the change by hand takes the file out of review', async () => {
    const [file] = await reviewFiles('load-e.txt');
    const doc = await vscode.workspace.openTextDocument(file);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(1, 0, 1, 3), 'two');
    assert.ok(await vscode.workspace.applyEdit(edit), 'edit applied');
    await waitForCondition(() => !getStateManager().isReviewing(file), 5000);
    await doc.save();
  });
});
