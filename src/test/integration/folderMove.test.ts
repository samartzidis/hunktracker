import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import assert from 'assert';
import {
  getWorkspaceRoot, gitGetBaseline, gitListTracked,
  sleep, waitForCondition, enableHunktracker, disableHunktracker,
  writeFileExternally, cleanWorkspace, getStateManager, getFileWatcher,
  relPath,
} from './helpers';

// A folder moved or copied in from outside can be reported by the watcher as the folder alone, with
// no event for the files inside it. These tests make the file events go missing on purpose (the
// watcher is suppressed while the disk changes) and then hand the handlers the folder event only.

suite('hunktracker folder move integration', function () {
  this.timeout(30000);

  setup(async function () {
    await cleanWorkspace();
  });

  teardown(async function () {
    try { await disableHunktracker(); } catch { /* ignore */ }
    await cleanWorkspace();
  });

  /** Run `change` with the watcher deaf, and let the events it raised arrive (and be dropped). */
  async function withoutEvents(change: () => void): Promise<void> {
    const fw = getFileWatcher();
    fw.suppressAll();
    try {
      change();
      await sleep(1500);
    } finally {
      fw.resumeAll();
    }
  }

  test('a created folder reported alone puts its files into review as new', async () => {
    const root = getWorkspaceRoot();
    await enableHunktracker();
    const sm = getStateManager();
    const fw = getFileWatcher();

    const dir = path.join(root, 'fm-created');
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'sub', 'b.txt');
    await withoutEvents(() => {
      writeFileExternally(a, 'a\n');
      writeFileExternally(b, 'b\n');
    });
    assert.ok(!sm.getFile(a) && !sm.getFile(b), 'the file events were dropped');

    await fw.onDiskCreate(vscode.Uri.file(dir));

    for (const fp of [a, b]) {
      const st = sm.getFile(fp);
      assert.strictEqual(st?.status, 'reviewing', `${relPath(root, fp)} should be reviewing`);
      assert.strictEqual(st?.baseline, null, `${relPath(root, fp)} should be new`);
    }
  });

  test('a deleted folder reported alone shows its unchanged files as deleted', async () => {
    const root = getWorkspaceRoot();
    const dir = path.join(root, 'fm-deleted');
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'sub', 'b.txt');
    writeFileExternally(a, 'a\n');
    writeFileExternally(b, 'b\n');
    await enableHunktracker();
    await waitForCondition(() => gitGetBaseline(root, relPath(root, b)) !== undefined, 5000);
    const sm = getStateManager();
    const fw = getFileWatcher();
    assert.ok(!sm.getFile(a) && !sm.getFile(b), 'unchanged files are not pending');

    await withoutEvents(() => fs.rmSync(dir, { recursive: true, force: true }));

    await fw.onDiskDelete(vscode.Uri.file(dir));

    assert.deepStrictEqual(sm.getFile(a), { status: 'reviewing', baseline: 'a\n' });
    assert.deepStrictEqual(sm.getFile(b), { status: 'reviewing', baseline: 'b\n' });
  });

  test('a folder moved from outside shows deleted files at the old path and new files at the new one', async () => {
    const root = getWorkspaceRoot();
    const oldDir = path.join(root, 'fm-bt');
    const newParent = path.join(root, 'fm-src');
    const newDir = path.join(newParent, 'bt');
    writeFileExternally(path.join(oldDir, 'bt.cpp'), 'int main() {}\n');
    writeFileExternally(path.join(oldDir, 'bt.h'), '#pragma once\n');
    await enableHunktracker();
    await waitForCondition(() => gitListTracked(root).includes('fm-bt/bt.h'), 5000);
    const sm = getStateManager();
    const fw = getFileWatcher();

    await withoutEvents(() => {
      fs.mkdirSync(newParent, { recursive: true });
      fs.renameSync(oldDir, newDir);
    });

    await fw.onDiskDelete(vscode.Uri.file(oldDir));
    await fw.onDiskCreate(vscode.Uri.file(newParent));

    for (const name of ['bt.cpp', 'bt.h']) {
      assert.strictEqual(sm.getFile(path.join(oldDir, name))?.status, 'reviewing', `old ${name} should be pending as deleted`);
      assert.notStrictEqual(sm.getFile(path.join(oldDir, name))?.baseline, null);
      assert.deepStrictEqual(sm.getFile(path.join(newDir, name))?.baseline, null, `new ${name} should be pending as new`);
    }
  });

  test('a folder deleted in VS Code drops the baselines of its unchanged files', async () => {
    const root = getWorkspaceRoot();
    const dir = path.join(root, 'fm-userdel');
    writeFileExternally(path.join(dir, 'a.txt'), 'a\n');
    writeFileExternally(path.join(dir, 'sub', 'b.txt'), 'b\n');
    await enableHunktracker();
    await waitForCondition(() => gitListTracked(root).includes('fm-userdel/sub/b.txt'), 5000);

    const edit = new vscode.WorkspaceEdit();
    edit.deleteFile(vscode.Uri.file(dir), { recursive: true });
    assert.ok(await vscode.workspace.applyEdit(edit), 'delete applied');

    await waitForCondition(() => !gitListTracked(root).some(p => p.startsWith('fm-userdel/')), 5000);
    const sm = getStateManager();
    assert.ok(!sm.getFile(path.join(dir, 'a.txt')), 'no pending deletion for a user delete');
  });

  test('startup sync keeps a pending deletion and its baseline', async () => {
    const root = getWorkspaceRoot();
    const filePath = path.join(root, 'fm-gone.txt');
    writeFileExternally(filePath, 'gone\n');
    writeFileExternally(path.join(root, 'fm-keep.txt'), 'keep\n');
    await enableHunktracker();
    await waitForCondition(() => gitGetBaseline(root, 'fm-gone.txt') !== undefined, 5000);
    const sm = getStateManager();

    fs.unlinkSync(filePath);
    await waitForCondition(() => sm.getFile(filePath)?.status === 'reviewing', 5000);

    // The same sync runs at startup
    const fw = getFileWatcher();
    await sm.syncIgnoreState((fp: string, isDir?: boolean) => fw.shouldIgnore(fp, isDir));

    assert.deepStrictEqual(sm.getFile(filePath), { status: 'reviewing', baseline: 'gone\n' });
    assert.strictEqual(gitGetBaseline(root, 'fm-gone.txt'), 'gone\n', 'the baseline is kept');
  });
});
