import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { FileState } from './types';
import { HunktrackerGit } from './hunktrackerGit';
import { log } from './log';
import { normalizePath } from './pathNormalize';
import { mapLimit } from './concurrency';
import { mergeIgnorePatterns } from './ignorePatterns';
import { isOverSizeLimit, isFileBinary, looksBinaryText } from './fileLimits';
import { ProgressReporter, type ProgressInfo } from './progress';

/**
 * Every file under `dir` that `shouldIgnore` lets through (ignored folders are not entered).
 * `onCount` gets the number of files found so far after each folder, for progress display.
 */
export async function collectWorkspaceFiles(
  dir: string,
  shouldIgnore: ((filePath: string, isDirectory?: boolean) => boolean) | undefined,
  onCount?: (found: number) => void
): Promise<string[]> {
  const results: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = normalizePath(path.join(current, entry.name));
      const isDir = entry.isDirectory();
      if (shouldIgnore?.(full, isDir)) continue;
      if (isDir) await walk(full);
      else if (entry.isFile()) results.push(full);
    }
    onCount?.(results.length);
  };
  await walk(dir);
  return results;
}

/** Files compared with their baseline text at once (each holds its baseline and disk text in memory). */
const DISK_READ_CONCURRENCY = 32;
/** Files whose beginning is read at once to tell binary files apart. */
const BINARY_CHECK_CONCURRENCY = 32;

// .git is excluded by the file watcher itself (see isInsideDotGit); a new project starts with no patterns
const DEFAULT_IGNORE_PATTERNS: string[] = [];

/** Format a list of absolute paths for logging: show relative paths, max 20. */
function logFileList(files: string[], rootPath: string | undefined): string {
  const rel = files.map(fp => rootPath ? path.relative(rootPath, fp) : fp);
  const shown = rel.slice(0, 20);
  const suffix = rel.length > 20 ? ` … and ${rel.length - 20} more` : '';
  return shown.join(', ') + suffix;
}

export class StateManager {
  // In-memory cache — rebuilt from git on load(), updated synchronously on mutations
  private state: Map<string, FileState> = new Map();
  private hunktrackerDir: string | undefined;
  private workspaceRoot: string | undefined;
  private _enabled: boolean = false;
  private _ignorePatterns: string[] = [...DEFAULT_IGNORE_PATTERNS];
  private _globalIgnorePatterns: string[] = [];
  private _respectGitignore: boolean = true;
  private _clearOnBranchSwitch: boolean = false;
  private _useDiffEditor: boolean = false;
  private _showInlineDecorations: boolean = true;
  private _git: HunktrackerGit | undefined;

  // Serial queue: git ops run one at a time; flush() awaits the tail
  private gitQueue: Promise<void> = Promise.resolve();

  // Pending removal of the git repo after a Disable (waits for gitQueue to drain first)
  private teardown: Promise<void> = Promise.resolve();

  // Optional callback invoked when a git failure causes an in-memory rollback
  // (e.g. exitReviewing snapshot fails and reviewing state is restored).
  // Set by the extension to trigger UI refresh after unexpected state restoration.
  onRollback: (() => void) | undefined;

  /** Receives short progress texts while a long scan or snapshot runs (set by the extension). */
  onProgress: ((text: string) => void) | undefined;
  private readonly reporter = new ProgressReporter(text => this.onProgress?.(text));
  private report(info: ProgressInfo): void { this.reporter.report(info); }
  /** Call when a new long run starts, so its first progress report is shown. */
  resetProgress(): void { this.reporter.reset(); }
  private readonly savingProgress = (done: number, total: number): void => this.report({ phase: 'saving', done, total });

  /**
   * @param dataDir Per-workspace directory for settings.json and the private baseline repo
   *                (the extension's `context.storageUri`, outside the project). Undefined when
   *                the window has no folder or no storage, in which case nothing is tracked.
   */
  constructor(dataDir?: string) {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (workspaceFolders && workspaceFolders.length > 0 && dataDir) {
      this.workspaceRoot = workspaceFolders[0].uri.fsPath;
      this.hunktrackerDir = dataDir;
    }
  }

  // ── accessors ─────────────────────────────────────────────────────────────

  get enabled(): boolean { return this._enabled; }
  /** This project's own exclude patterns (settings.json). */
  get ignorePatterns(): string[] { return this._ignorePatterns; }
  /** Exclude patterns that apply to every project (user setting, kept in sync by the extension). */
  get globalIgnorePatterns(): string[] { return this._globalIgnorePatterns; }
  set globalIgnorePatterns(patterns: string[]) { this._globalIgnorePatterns = patterns; }
  /** What file filtering actually uses: global patterns, then the project's. */
  get effectiveIgnorePatterns(): string[] { return mergeIgnorePatterns(this._globalIgnorePatterns, this._ignorePatterns); }
  get respectGitignore(): boolean { return this._respectGitignore; }
  get clearOnBranchSwitch(): boolean { return this._clearOnBranchSwitch; }
  get useDiffEditor(): boolean { return this._useDiffEditor; }
  get showInlineDecorations(): boolean { return this._showInlineDecorations; }
  get dir(): string | undefined { return this.hunktrackerDir; }
  get git(): HunktrackerGit | undefined { return this._git; }

  /**
   * Walk workspace and collect files that exist on disk but are not tracked in git.
   * These are externally created new files that should be shown with null baseline.
   * Files over the size limit and binary files are left out: they are never tracked. A binary file
   * never gets a baseline, so its beginning is read again on every run of this walk.
   */
  private async collectUntrackedFiles(
    trackedSet: Set<string>,
    shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean
  ): Promise<string[]> {
    if (!this.workspaceRoot) return [];
    const root = this.workspaceRoot;
    const collect = async (dir: string): Promise<string[]> => {
      let results: string[] = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return results;
      }
      for (const entry of entries) {
        const full = normalizePath(path.join(dir, entry.name));
        const isDir = entry.isDirectory();
        if (shouldIgnore?.(full, isDir)) continue;
        if (isDir) {
          const nested = await collect(full);
          if (nested.length) results.push(...nested);
        } else if (entry.isFile() && !trackedSet.has(full)) {
          try {
            await fs.promises.access(full, fs.constants.R_OK);
            // Files over the size limit are not tracked, so they must not show up as new files either
            if (isOverSizeLimit((await fs.promises.stat(full)).size)) continue;
            results.push(full);
          } catch {
            // Skip unreadable files (e.g. permission errors) to avoid
            // downstream failures when reading content as UTF-8
            continue;
          }
        }
      }
      return results;
    };
    const candidates = await collect(root);
    const binary = await mapLimit(candidates, BINARY_CHECK_CONCURRENCY, fp => isFileBinary(fp));
    const skipped = binary.filter(Boolean).length;
    if (skipped > 0) log(`${skipped} binary file(s) without a baseline: not tracked`);
    return candidates.filter((_, i) => !binary[i]);
  }

  // ── init / load ───────────────────────────────────────────────────────────

  private ensureGit(): HunktrackerGit | undefined {
    if (!this.hunktrackerDir || !this.workspaceRoot) return undefined;
    if (!this._git) {
      this._git = new HunktrackerGit(this.hunktrackerDir, this.workspaceRoot, log);
    }
    return this._git;
  }

  /**
   * Load persistent state from settings.json + git repo.
   * Must be called once at activation. Async because reading baselines
   * from git requires exec calls.
   */
  async load(shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this.ensureGit();
    if (!g) return;

    // enabled state is determined by whether the hunktracker git dir exists on disk
    const gitDir = path.join(this.hunktrackerDir!, 'git');
    if (!fs.existsSync(gitDir)) return;

    this._enabled = true;
    const settings = g.loadSettings();
    this._ignorePatterns = settings.ignorePatterns;
    this._respectGitignore = settings.respectGitignore;
    this._clearOnBranchSwitch = settings.clearOnBranchSwitch;
    this._useDiffEditor = settings.useDiffEditor;
    this._showInlineDecorations = settings.showInlineDecorations;

    // Initialize git (idempotent) then restore in-memory state from the baselines
    await g.initGit();
    await this.recoverDamagedStore(g, shouldIgnore);
    const tracked = await g.listTrackedFiles();
    const ignored: string[] = [];
    const candidates: string[] = [];
    for (const filePath of tracked) {
      if (shouldIgnore?.(filePath)) ignored.push(filePath);
      else candidates.push(filePath);
    }
    const { reviewing, idle, skippedNoBaseline } = await this.classifyTracked(g, candidates);
    if (skippedNoBaseline.length > 0) {
      log(`load: skipped ${skippedNoBaseline.length} file(s) with no baseline in index: ${logFileList(skippedNoBaseline, this.workspaceRoot)}`);
    }
    if (reviewing.length > 0) {
      log(`load: ${reviewing.length} file(s) have diffs: ${logFileList(reviewing, this.workspaceRoot)}`);
    }
    if (idle.length > 0) {
      log(`load: ${idle.length} file(s) unchanged, baseline preserved`);
    }
    // Clean up stale ignored entries from the git repo
    if (ignored.length > 0) {
      log(`load: removing ${ignored.length} ignored file(s) from git: ${logFileList(ignored, this.workspaceRoot)}`);
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(ignored)).catch(err => { log(`git queue error: ${err}`); });
    }

    // Detect files on disk not tracked in git — these are externally created new files
    const trackedSet = new Set(tracked);
    const untrackedFiles = await this.collectUntrackedFiles(trackedSet, shouldIgnore);
    if (untrackedFiles.length > 0) {
      log(`load: ${untrackedFiles.length} untracked new file(s): ${logFileList(untrackedFiles, this.workspaceRoot)}`);
      for (const fp of untrackedFiles) {
        this.state.set(fp, { status: 'reviewing', baseline: null });
      }
    }
  }

  /**
   * If the baseline index could not be read, it was moved aside: take fresh baselines of the whole
   * workspace (as Enable does), so the files do not all show up as new. Pending changes from before the
   * damage are lost, which is acceptable for what is only a review aid.
   */
  private async recoverDamagedStore(
    g: HunktrackerGit,
    shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean
  ): Promise<void> {
    if (!this.workspaceRoot || !(await g.repairIfDamaged())) return;
    const files = await collectWorkspaceFiles(this.workspaceRoot, shouldIgnore, found => this.report({ phase: 'scanning', done: found }));
    log(`baseline index was damaged: taking fresh baselines of ${files.length} file(s)`);
    this.gitQueue = this.gitQueue.then(() => g.snapshotFiles(files, this.savingProgress)).catch(err => { log(`git queue error: ${err}`); });
    await this.gitQueue;
  }

  /**
   * Put every tracked file into the right state by comparing the disk with its baseline: files
   * with pending changes (and deleted files) become `reviewing` in `this.state`.
   *
   * Cheap for big workspaces: the disk files are hashed and compared with the stored ids
   * (`scanAgainstDisk`), so baseline text is fetched only for files that differ or are gone, and
   * only a few at a time. Reading every baseline into memory stalls a machine on a repository with
   * tens of thousands of files.
   */
  private async classifyTracked(
    g: HunktrackerGit,
    files: string[]
  ): Promise<{ reviewing: string[]; idle: string[]; skippedNoBaseline: string[] }> {
    const reviewing: string[] = [];
    const idle: string[] = [];
    const scan = await g.scanAgainstDisk(files, (done, total) => this.report({ phase: 'comparing', done, total }));
    const skippedNoBaseline = [...scan.noBaseline];
    // Files over the size limit and binary files are not tracked: a baseline taken while a file was
    // smaller (or text, or before binary files were left out) is dropped
    if (scan.tooLarge.length > 0) {
      log(`${scan.tooLarge.length} file(s) grew over the size limit, no longer tracked: ${logFileList(scan.tooLarge, this.workspaceRoot)}`);
    }
    if (scan.binary.length > 0) {
      log(`${scan.binary.length} binary file(s), no longer tracked: ${logFileList(scan.binary, this.workspaceRoot)}`);
    }
    const untrackable = [...scan.tooLarge, ...scan.binary];
    if (untrackable.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(untrackable)).catch(err => { log(`git queue error: ${err}`); });
    }
    idle.push(...scan.unchanged, ...scan.unreadable);

    const deleted = new Set(scan.deleted);
    const needContent = [...scan.deleted, ...scan.differing];
    // A binary baseline stored before binary files were left out (a deleted file cannot be told
    // apart by its disk content, so the baseline itself is checked): dropped, not reviewed
    const binaryBaselines: string[] = [];
    let checked = 0;
    if (needContent.length > 0) this.report({ phase: 'checking', done: 0, total: needContent.length });
    await mapLimit(needContent, DISK_READ_CONCURRENCY, async filePath => {
      try {
        const baseline = await g.getBaseline(filePath);
        if (baseline === undefined) {
          skippedNoBaseline.push(filePath);
          return;
        }
        if (looksBinaryText(baseline)) {
          binaryBaselines.push(filePath);
          return;
        }
        // Different bytes are not always different text (a file with invalid UTF-8 decodes to the
        // same string as its lossy baseline), so compare the decoded text as before. A single
        // readFile avoids a TOCTOU race (existsSync + readFile).
        let diskContent: string | undefined;
        let fileDeleted = deleted.has(filePath);
        if (!fileDeleted) {
          try {
            diskContent = await fs.promises.readFile(filePath, 'utf-8');
          } catch (err: any) {
            if (err?.code === 'ENOENT') fileDeleted = true;
            // other errors (e.g. permissions) → diskContent stays undefined, treat as idle
          }
        }
        if (fileDeleted || (diskContent !== undefined && diskContent !== baseline)) {
          this.state.set(filePath, { status: 'reviewing', baseline });
          reviewing.push(filePath);
        } else {
          idle.push(filePath);
        }
      } finally {
        this.report({ phase: 'checking', done: ++checked, total: needContent.length });
      }
    });
    if (binaryBaselines.length > 0) {
      log(`${binaryBaselines.length} binary baseline(s), no longer tracked: ${logFileList(binaryBaselines, this.workspaceRoot)}`);
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(binaryBaselines)).catch(err => { log(`git queue error: ${err}`); });
    }
    return { reviewing, idle, skippedNoBaseline };
  }

  /**
   * Rebuild in-memory state from git baselines, comparing with the current state.
   * Logs a diff report showing what changed.
   */
  async rebuildState(shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this._enabled) {
      log('rebuildState: not enabled or no git, skip');
      return;
    }

    log('rebuildState: begin');

    // Wait for pending git operations to complete before reading
    await this.gitQueue;

    // Snapshot old state for comparison
    const oldState = new Map<string, FileState>();
    for (const [fp, fs] of this.state) {
      oldState.set(fp, { ...fs });
    }

    // Rebuild: clear and reload from git (same logic as load, but parallelized)
    this.state.clear();
    await g.initGit();
    await this.recoverDamagedStore(g, shouldIgnore);
    const tracked = await g.listTrackedFiles();
    const filtered = tracked.filter(fp => !shouldIgnore?.(fp));
    await this.classifyTracked(g, filtered);

    // Detect files on disk not tracked in git — these are externally created new files
    const trackedSet = new Set(tracked);
    const untrackedFiles = await this.collectUntrackedFiles(trackedSet, shouldIgnore);
    for (const fp of untrackedFiles) {
      this.state.set(fp, { status: 'reviewing', baseline: null });
    }

    // Compare old vs new state
    const added: string[] = [];
    const removed: string[] = [];
    const baselineChanged: string[] = [];
    const statusChanged: string[] = [];

    const rootPath = this.workspaceRoot;
    const rel = (fp: string) => rootPath ? path.relative(rootPath, fp) : fp;

    for (const [fp, newFs] of this.state) {
      const oldFs = oldState.get(fp);
      if (!oldFs) {
        added.push(rel(fp));
      } else {
        if (oldFs.baseline !== newFs.baseline) baselineChanged.push(rel(fp));
        if (oldFs.status !== newFs.status) statusChanged.push(rel(fp));
      }
    }
    for (const fp of oldState.keys()) {
      if (!this.state.has(fp)) removed.push(rel(fp));
    }

    if (added.length === 0 && removed.length === 0 && baselineChanged.length === 0 && statusChanged.length === 0) {
      log('rebuildState: no differences found — memory state matches git');
    } else {
      log(`rebuildState: differences found:`);
      if (added.length > 0) log(`  added (found in git or on disk but was missing from memory): ${added.join(', ')}`);
      if (removed.length > 0) log(`  removed (in memory but not in git/disk): ${removed.join(', ')}`);
      if (baselineChanged.length > 0) log(`  baseline changed: ${baselineChanged.join(', ')}`);
      if (statusChanged.length > 0) log(`  status changed: ${statusChanged.join(', ')}`);
    }

    log(`rebuildState: done — ${this.state.size} file(s) in reviewing state`);
  }

  // ── file state ────────────────────────────────────────────────────────────

  getFile(filePath: string): FileState | undefined {
    return this.state.get(normalizePath(filePath));
  }

  setFile(filePath: string, state: FileState, skipSnapshot?: boolean): void {
    filePath = normalizePath(filePath);
    // Clone old state so callers mutating the FileState object don't corrupt the rollback snapshot
    const oldState = this.state.has(filePath) ? { ...this.state.get(filePath)! } : undefined;
    this.state.set(filePath, state);
    if (!skipSnapshot && this._git && state.baseline !== null) {
      const g = this._git;
      const baseline = state.baseline;
      this.gitQueue = this.gitQueue.then(() => g.snapshot(filePath, baseline)).catch(err => {
        log(`git queue error (setFile rollback): ${err}`);
        // Only rollback if this exact state object is still current (no newer operation has updated it)
        if (this.state.get(filePath) === state) {
          if (oldState) { this.state.set(filePath, oldState); } else { this.state.delete(filePath); }
          this.onRollback?.();
        }
      });
    }
  }

  removeFile(filePath: string): void {
    filePath = normalizePath(filePath);
    // Clone old state so the rollback has an independent snapshot
    const oldState = this.state.has(filePath) ? { ...this.state.get(filePath)! } : undefined;
    this.state.delete(filePath);
    // Skip git removal only when we know the file had a null baseline (never stored in git).
    // If oldState is undefined (idle file, not in map) or has a real baseline, queue the removal.
    if (this._git && !(oldState !== undefined && oldState.baseline === null)) {
      const g = this._git;
      this.gitQueue = this.gitQueue.then(() => g.removeFile(filePath)).catch(err => {
        log(`git queue error (removeFile rollback): ${err}`);
        // Only rollback if no newer operation has re-added the entry
        if (!this.state.has(filePath) && oldState) {
          this.state.set(filePath, { ...oldState });
          this.onRollback?.();
        }
      });
    }
  }

  renameFile(oldFilePath: string, newFilePath: string): void {
    oldFilePath = normalizePath(oldFilePath);
    newFilePath = normalizePath(newFilePath);

    // Handle both single-file and directory renames in in-memory state.
    // For a directory rename, migrate all entries under the old prefix.
    const oldPrefix = oldFilePath + path.sep;
    let hasDirChildren = false;
    const fileState = this.state.get(oldFilePath);
    if (fileState) {
      // Exact match — single file rename
      this.state.delete(oldFilePath);
      this.state.set(newFilePath, fileState);
    }
    // Also check for directory children (entries whose path starts with oldFilePath + sep)
    for (const [fp, childState] of [...this.state.entries()]) {
      if (fp.startsWith(oldPrefix)) {
        this.state.delete(fp);
        const newFp = newFilePath + fp.slice(oldFilePath.length);
        this.state.set(newFp, childState);
        hasDirChildren = true;
      }
    }

    // Skip git rename only when we know it was a single file with null baseline (never stored in git).
    // For directories or idle files (not in map), always queue — git may have baselines.
    const skipGit = fileState && fileState.baseline === null && !hasDirChildren;
    if (this._git && !skipGit) {
      const g = this._git;
      this.gitQueue = this.gitQueue.then(() => g.renameFile(oldFilePath, newFilePath)).catch(err => {
        // Do not rollback in-memory path mapping: the file has already been renamed on disk,
        // so reverting to oldFilePath would desync state/UI from the filesystem.
        log(`git queue error (renameFile): ${err}`);
      });
    }
  }

  /**
   * Snapshot a file's content as baseline via the git queue (serialized).
   * Use this instead of calling git.snapshot() directly to avoid concurrent git ops.
   */
  snapshotFile(filePath: string, content: string): void {
    if (this._git) {
      const g = this._git;
      this.gitQueue = this.gitQueue.then(() => g.snapshot(filePath, content)).catch(err => { log(`git queue error: ${err}`); });
    }
  }

  getAllFiles(): ReadonlyMap<string, FileState> {
    return this.state;
  }

  isReviewing(filePath: string): boolean {
    return this.state.get(normalizePath(filePath))?.status === 'reviewing';
  }

  /**
   * Exit reviewing state without removing the file from git.
   * If newBaseline is provided as a non-null string, update the baseline in git (e.g. after accept).
   * If omitted or explicitly null, do not snapshot or update the git baseline; the existing baseline
   * is assumed to already be correct (e.g. hunks resolved to 0, or discard).
   */
  exitReviewing(filePath: string, newBaseline?: string | null): void {
    filePath = normalizePath(filePath);
    const oldState = this.state.has(filePath) ? { ...this.state.get(filePath)! } : undefined;
    this.state.delete(filePath);
    if (newBaseline !== undefined && newBaseline !== null) {
      if (this._git) {
        const g = this._git;
        const baseline = newBaseline;
        this.gitQueue = this.gitQueue.then(() => g.snapshot(filePath, baseline)).catch(err => {
          log(`git queue error (exitReviewing rollback): ${err}`);
          // Restore reviewing state so the user can retry rather than silently getting a stale baseline
          if (!this.state.has(filePath) && oldState) {
            this.state.set(filePath, { ...oldState });
            this.onRollback?.();
            void vscode.window.showErrorMessage(
              `Failed to update review baseline for ${path.basename(filePath)}. The file has been kept in reviewing so you can retry.`
            );
          }
        });
      }
    }
  }


  // ── settings ──────────────────────────────────────────────────────────────

  async setEnabled(value: boolean): Promise<void> {
    this._enabled = value;
    if (value) {
      // A Disable may still be draining the git queue before it removes the repo; creating
      // the repo now would race with that removal.
      await this.teardown;
      if (!this._enabled) return; // disabled again while waiting
      const g = this.ensureGit();
      if (!g) return;
      await g.initGit();
      const merged = g.mergeDefaultSettings(this.currentSettings());
      this._ignorePatterns = merged.ignorePatterns;
      this._respectGitignore = merged.respectGitignore;
      this._clearOnBranchSwitch = merged.clearOnBranchSwitch;
      this._useDiffEditor = merged.useDiffEditor;
      this._showInlineDecorations = merged.showInlineDecorations;
    } else {
      this.state.clear();
      const g = this._git;
      this._git = undefined;
      if (g) {
        // Queued git commands may still be running against the repo. Let them finish before
        // deleting it: removing the directory under a running git fails with lock/EPERM
        // errors on Windows. All queue entries swallow their errors, so this never rejects.
        this.teardown = this.gitQueue.then(() => g.destroyGit()).catch(err => { log(`teardown error: ${err}`); });
        await this.teardown;
      }
    }
  }

  /**
   * Snapshot all current workspace files into hunktracker git as baselines.
   * Only snapshots files that don't already have a baseline recorded.
   * Should be called once after enable.
   */
  async snapshotWorkspace(shouldIgnore: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this.workspaceRoot) return;

    const collect = (dir: string) => collectWorkspaceFiles(dir, shouldIgnore, found => this.report({ phase: 'scanning', done: found }));

    const filePaths = await collect(this.workspaceRoot);
    log(`snapshotWorkspace: ${filePaths.length} file(s)`);
    if (filePaths.length > 0) {
      // Go through the queue: a direct call races syncIgnoreState's queued snapshot
      // (same index), and the loser fails with "index.lock: File exists", leaving no baselines.
      // git reads and hashes the files itself (a few processes in total); unreadable ones are skipped.
      this.gitQueue = this.gitQueue.then(() => g.snapshotFiles(filePaths, this.savingProgress)).catch(err => { log(`git queue error: ${err}`); });
    }
    await this.gitQueue;
  }

  private currentSettings() {
    return { ignorePatterns: this._ignorePatterns, respectGitignore: this._respectGitignore, clearOnBranchSwitch: this._clearOnBranchSwitch, useDiffEditor: this._useDiffEditor, showInlineDecorations: this._showInlineDecorations };
  }

  setIgnorePatterns(patterns: string[]): void {
    this._ignorePatterns = patterns;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), ignorePatterns: patterns });
    }
  }

  setRespectGitignore(value: boolean): void {
    this._respectGitignore = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), respectGitignore: value });
    }
  }

  setClearOnBranchSwitch(value: boolean): void {
    this._clearOnBranchSwitch = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), clearOnBranchSwitch: value });
    }
  }

  setUseDiffEditor(value: boolean): void {
    log(`settings: useDiffEditor=${value}`);
    this._useDiffEditor = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), useDiffEditor: value });
    }
  }

  setShowInlineDecorations(value: boolean): void {
    log(`settings: showInlineDecorations=${value}`);
    this._showInlineDecorations = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), showInlineDecorations: value });
    }
  }

  /**
   * Reload all settings from settings.json (called when settings.json is modified externally).
   * Returns the new ignorePatterns if enabled, null if not enabled or no git.
   */
  reloadIgnorePatterns(): string[] | null {
    if (!this._enabled || !this._git) return null;
    const settings = this._git.loadSettings();
    this._ignorePatterns = settings.ignorePatterns;
    this._respectGitignore = settings.respectGitignore;
    this._clearOnBranchSwitch = settings.clearOnBranchSwitch;
    this._useDiffEditor = settings.useDiffEditor;
    this._showInlineDecorations = settings.showInlineDecorations;
    return this._ignorePatterns;
  }

  /**
   * Sync tracked files with current ignore rules.
   * - Removes baselines for files that are now ignored.
   * - Snapshots files newly allowed by current rules but not yet tracked.
   * Called after ignorePatterns / respectGitignore / .gitignore changes.
   */
  async syncIgnoreState(shouldIgnore: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this.workspaceRoot) return;

    const collect = (dir: string) => collectWorkspaceFiles(dir, shouldIgnore, found => this.report({ phase: 'scanning', done: found }));

    // Let queued baseline writes land before deciding what is untracked. Files snapshotted by an
    // earlier operation (Enable) are only listed once that write is done; without this wait they
    // would be queued for a second snapshot, and the disk is read only when that job runs, so
    // edits made in the meantime would be adopted as the baseline instead of showing as hunks.
    await this.gitQueue;

    const [allowedFiles, trackedFiles] = await Promise.all([
      collect(this.workspaceRoot),
      g.listTrackedFiles(),
    ]);

    // Remove tracked files that are now ignored (from git and from in-memory state). Ask the rules,
    // not the disk walk: a tracked file missing from disk was deleted, not excluded, and stays
    // pending as a deletion (load() put it there).
    const toRemove = trackedFiles.filter(fp => shouldIgnore(fp));
    const toRemoveSet = new Set(toRemove);
    // Also remove in-memory state entries that are ignored but have no git baseline (e.g. new files in reviewing)
    for (const fp of [...this.state.keys()]) {
      if (shouldIgnore(fp) && !toRemoveSet.has(fp)) {
        this.state.delete(fp);
      }
    }
    if (toRemove.length > 0) {
      log(`syncIgnoreState: removing ${toRemove.length} file(s): ${logFileList(toRemove, this.workspaceRoot)}`);
    }
    for (const fp of toRemove) {
      this.state.delete(fp);
    }
    if (toRemove.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(toRemove)).catch(err => { log(`git queue error: ${err}`); });
    }

    // Add newly allowed files not yet tracked (check both the baselines and in-memory state
    // to avoid re-adding files whose baseline is still being written).
    //
    // These files are silently snapshotted with their current content as baseline,
    // rather than treated as "new" (baseline='') which would produce hunks. This is
    // intentional to avoid flooding the user with false positives when:
    // - ignore rules changed and previously-ignored files are now un-ignored
    // - a large number of files become visible at once
    // Genuine new files created while hunktracker is running are caught by
    // FileWatcher.onDidCreate, not this path. This is intentionally consistent
    // with the onDiskChange fallback which also silently adopts content.
    const trackedSet = new Set(trackedFiles);
    for (const fp of this.state.keys()) trackedSet.add(fp);
    const toAdd = allowedFiles.filter(fp => !trackedSet.has(fp));
    if (toAdd.length > 0) {
      log(`syncIgnoreState: adding ${toAdd.length} file(s): ${logFileList(toAdd, this.workspaceRoot)}`);
    }
    if (toAdd.length > 0) {
      // Decide again when the job actually runs. The queue runs one job at a time, so by then an
      // earlier job (Enable's snapshot of the same files) has finished and they are listed.
      // Judging only from the list read above would snapshot those files a second time, and the
      // disk is read when the job runs: edits made since would be adopted as the baseline.
      this.gitQueue = this.gitQueue.then(async () => {
        const nowTracked = new Set(await g.listTrackedFiles());
        const stillMissing = toAdd.filter(fp => !nowTracked.has(fp) && !this.state.has(fp));
        if (stillMissing.length > 0) await g.snapshotFiles(stillMissing, this.savingProgress);
      }).catch(err => { log(`git queue error: ${err}`); });
    }

    // Wait for all queued git operations to complete
    await this.gitQueue;
  }

  /**
   * Called on branch switch when clearOnBranchSwitch is enabled.
   * Clears all reviewing state, re-snapshots every tracked file to the current
   * disk content, and removes baselines for files that no longer exist.
   * This must be called while FileWatcher events are suppressed so that
   * git-checkout-induced file changes don't race with the clear.
   */
  async clearHunksOnBranchSwitch(shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this.workspaceRoot) return;

    const reviewingCount = Array.from(this.state.values()).filter(s => s.status === 'reviewing').length;
    log(`clearHunksOnBranchSwitch: clearing ${reviewingCount} reviewing file(s), re-syncing all baselines`);

    // Clear all in-memory state — fresh start
    this.state.clear();

    // Collect all current workspace files (respecting ignore rules)
    const collect = (dir: string) => collectWorkspaceFiles(dir, shouldIgnore, found => this.report({ phase: 'scanning', done: found }));

    const [diskFiles, trackedFiles] = await Promise.all([
      collect(this.workspaceRoot),
      g.listTrackedFiles(),
    ]);

    // Snapshot all disk files as new baselines (git reads and hashes them itself)
    const diskSet = new Set(diskFiles);

    // Remove baselines for files that no longer exist on disk
    const toRemove = trackedFiles.filter(fp => !diskSet.has(fp));

    if (toRemove.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(toRemove)).catch(err => { log(`git queue error: ${err}`); });
    }
    if (diskFiles.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.snapshotFiles(diskFiles, this.savingProgress)).catch(err => { log(`git queue error: ${err}`); });
    }

    // Wait for all git ops to complete before returning
    await this.gitQueue;
  }

  /**
   * Reset extension to disabled state (called when hunktrackerDir is deleted externally).
   */
  resetToDisabled(): void {
    this._enabled = false;
    this._ignorePatterns = [...DEFAULT_IGNORE_PATTERNS];
    this._respectGitignore = true;
    this._clearOnBranchSwitch = false;
    this._useDiffEditor = false;
    this._showInlineDecorations = true;
    this.state.clear();
    this._git = undefined;
    // Do not replace gitQueue with a fresh promise: git commands already running would keep
    // going while new ones start on the new chain, so two writers could hit index.lock.
    // Later operations simply queue behind whatever is still in flight.
  }

  /** Wait for all pending git operations to complete. Call on deactivate. */
  async flush(): Promise<void> {
    await this.gitQueue;
  }

  /** Cancel any pending saves (no-op now, kept for API compatibility). */
  cancelPendingSave(): void {}
}
