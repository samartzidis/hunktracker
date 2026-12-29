import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ignoreLib: ((options?: { ignoreCase?: boolean }) => import('ignore').Ignore) & typeof import('ignore') = require('ignore');
type Ignore = import('ignore').Ignore;
import { StateManager, collectWorkspaceFiles } from './stateManager';
import { mapLimit } from './concurrency';
import { computeHunks } from './diffEngine';
import { log } from './log';
import { normalizePath } from './pathNormalize';
import { isInsideDotGit } from './ignorePatterns';
import { untrackableReason, describeUntrackable, looksBinaryText, type UntrackableReason } from './fileLimits';

/** Files of a newly appeared folder handled at once (each is read whole). */
const FOLDER_FILE_CONCURRENCY = 8;

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

// Transform gitignore rules from a sub-directory so they work in a single
// root-level matcher. Adds the directory's relative path as prefix, handling
// anchored (/), unanchored (any-depth), negation (!) and comment lines.
function prefixGitignoreRules(content: string, prefix: string): string {
  return content.split('\n').map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;

    const neg = trimmed.startsWith('!');
    let pattern = neg ? trimmed.slice(1) : trimmed;

    if (pattern.startsWith('/')) {
      // Anchored to directory: /dist → prefix/dist
      pattern = prefix + pattern;
    } else if (!pattern.includes('/') || (pattern.endsWith('/') && !pattern.slice(0, -1).includes('/'))) {
      // No internal slash (or only trailing slash): matches any depth
      // *.tmp → prefix/**/*.tmp, build/ → prefix/**/build/
      pattern = prefix + '/**/' + pattern;
    } else {
      // Has internal slash: relative to directory: foo/bar → prefix/foo/bar
      pattern = prefix + '/' + pattern;
    }

    return (neg ? '!' : '') + pattern;
  }).join('\n');
}

/** How long to wait after the last edit before comparing and refreshing. */
const EDIT_REFRESH_DELAY_MS = 100;

export class FileWatcher {
  private disposables: vscode.Disposable[] = [];
  private selfEditFiles: Set<string> = new Set();
  // Files being deleted by the user via VSCode (explorer / applyEdit)
  private pendingUserDeletes: Set<string> = new Set();
  // Old paths of in-progress user renames — suppress onDiskDelete without extra git ops
  private pendingRenameOldPaths: Set<string> = new Set();
  // Files under review whose text was edited since the last refresh, by path, and the timer that handles them
  private editedDocs: Map<string, vscode.TextDocument> = new Map();
  private editTimer: NodeJS.Timeout | undefined;
  private onStateChanged: () => void;
  private onIgnoreRulesChanged: (() => void) | undefined;
  // Compiled ignore instance from workspace .gitignore
  private gitignoreMatcher: Ignore = ignoreLib();
  // When true, all file-system events are suppressed (used during branch switch)
  private _suppressed: boolean = false;
  // Bumped by every suppressAll(). A handler that was already awaiting a read when a suppression
  // began (git writes the working tree before it updates .git/HEAD, so file events can be in flight
  // when a branch switch is detected) holds pre-switch data and must drop its result, even if the
  // suppression has been lifted again by the time it resumes.
  private suppressEpoch: number = 0;

  constructor(
    private stateManager: StateManager,
    onStateChanged: () => void,
    onIgnoreRulesChanged?: () => void
  ) {
    this.onStateChanged = onStateChanged;
    this.onIgnoreRulesChanged = onIgnoreRulesChanged;
  }

  register(context: vscode.ExtensionContext): void {
    this.loadGitignore();

    const gitignoreWatcher = vscode.workspace.createFileSystemWatcher('**/.gitignore');
    gitignoreWatcher.onDidChange(() => { this.loadGitignore(); this.onIgnoreRulesChanged?.(); });
    gitignoreWatcher.onDidCreate(() => { this.loadGitignore(); this.onIgnoreRulesChanged?.(); });
    gitignoreWatcher.onDidDelete(() => { this.loadGitignore(); this.onIgnoreRulesChanged?.(); });
    this.disposables.push(gitignoreWatcher);

    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    watcher.onDidChange(uri => this.onDiskChange(uri));
    watcher.onDidDelete(uri => this.onDiskDelete(uri));
    watcher.onDidCreate(uri => this.onDiskCreate(uri));
    this.disposables.push(watcher);

    // onWillDeleteFiles fires for user-initiated deletes (explorer, applyEdit),
    // but NOT for external tool deletes — use this to distinguish the two.
    // onDidDeleteFiles may fire before FileSystemWatcher.onDidDelete, so we use
    // a short timeout as fallback cleanup instead of removing immediately.
    this.disposables.push(
      vscode.workspace.onWillDeleteFiles(e => {
        for (const uri of e.files) {
          this.pendingUserDeletes.add(normalizePath(uri.fsPath));
        }
      }),
      vscode.workspace.onDidDeleteFiles(e => {
        setTimeout(() => {
          for (const uri of e.files) {
            this.pendingUserDeletes.delete(normalizePath(uri.fsPath));
          }
        }, 500);
      }),
      // onWillRenameFiles fires BEFORE the actual rename. Record paths so
      // the subsequent onDiskDelete/onDiskCreate events are suppressed, and
      // migrate state+git. UI refresh is deferred to onDidRenameFiles because
      // the new file doesn't exist on disk yet when onWill fires.
      vscode.workspace.onWillRenameFiles(e => {
        for (const { oldUri, newUri } of e.files) {
          const oldPath = normalizePath(oldUri.fsPath);
          const newPath = normalizePath(newUri.fsPath);
          if (!this.stateManager.enabled) continue;
          log(`rename: ${path.basename(oldPath)} → ${path.basename(newPath)}`);
          this.pendingRenameOldPaths.add(oldPath);
          this.selfEditFiles.add(newPath);
          this.stateManager.renameFile(oldPath, newPath);
        }
      }),
      vscode.workspace.onDidRenameFiles(e => {
        let needsRefresh = false;
        for (const { oldUri, newUri } of e.files) {
          this.pendingRenameOldPaths.delete(normalizePath(oldUri.fsPath));
          this.selfEditFiles.delete(normalizePath(newUri.fsPath));
          if (this.stateManager.getFile(normalizePath(newUri.fsPath))) {
            needsRefresh = true;
          }
        }
        if (needsRefresh) this.onStateChanged();
      }),
    );

    const docChange = vscode.workspace.onDidChangeTextDocument(e => {
      this.onDocumentChange(e);
    });
    this.disposables.push(docChange);

    context.subscriptions.push(...this.disposables);
  }

  private loadGitignore(): void {
    const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.gitignoreMatcher = ignoreLib();
    if (!rootPath) return;

    // Load global gitignore (core.excludesfile or default ~/.config/git/ignore)
    try {
      const { execFileSync } = require('child_process');
      const globalPath = (execFileSync('git', ['config', '--global', 'core.excludesfile'], {
        encoding: 'utf-8',
        timeout: 3000,
      }) as string).trim();
      if (globalPath) {
        const resolved = globalPath.startsWith('~')
          ? path.join(require('os').homedir(), globalPath.slice(1))
          : globalPath;
        try {
          this.gitignoreMatcher.add(fs.readFileSync(resolved, 'utf-8'));
        } catch { /* file may not exist */ }
      }
    } catch {
      // No core.excludesfile configured — try default location
      try {
        const defaultPath = path.join(require('os').homedir(), '.config', 'git', 'ignore');
        this.gitignoreMatcher.add(fs.readFileSync(defaultPath, 'utf-8'));
      } catch { /* no global gitignore */ }
    }

    // Collect all .gitignore files recursively from workspace root.
    // Root .gitignore rules are added directly; sub-directory rules get a
    // relative-path prefix so the single matcher instance handles scoping.
    this.collectGitignores(rootPath, rootPath);
  }

  /**
   * Recursively collect .gitignore files starting from `dir`.
   * Skips directories already ignored by the current matcher state.
   */
  private collectGitignores(dir: string, rootPath: string): void {
    const gitignorePath = path.join(dir, '.gitignore');
    try {
      const content = fs.readFileSync(gitignorePath, 'utf-8');
      if (dir === rootPath) {
        this.gitignoreMatcher.add(content);
      } else {
        const prefix = path.relative(rootPath, dir).replace(/\\/g, '/');
        this.gitignoreMatcher.add(prefixGitignoreRules(content, prefix));
      }
    } catch { /* no .gitignore in this directory */ }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { return; }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootPath, full).replace(/\\/g, '/');
      // Skip directories already ignored — no need to descend
      if (this.gitignoreMatcher.ignores(rel + '/')) continue;
      this.collectGitignores(full, rootPath);
    }
  }

  /** Suppress all file-system event handling (used during branch switch). */
  suppressAll(): void {
    this._suppressed = true;
    this.suppressEpoch++;
  }

  /** True if events are suppressed now, or were suppressed at any point since `epoch` was read. */
  private suppressedSince(epoch: number): boolean {
    return this._suppressed || epoch !== this.suppressEpoch;
  }

  /** Resume file-system event handling after branch switch completes. */
  resumeAll(): void {
    this._suppressed = false;
  }

  markSelfEdit(filePath: string): void {
    this.selfEditFiles.add(normalizePath(filePath));
  }

  clearSelfEdit(filePath: string): void {
    this.selfEditFiles.delete(normalizePath(filePath));
  }

  private warnedOutsideRoot = false;

  /** In a multi-root workspace, say once that folders other than the first are not tracked. */
  private logOutsideRoot(filePath: string): void {
    if (this.warnedOutsideRoot) return;
    if ((vscode.workspace.workspaceFolders?.length ?? 0) < 2) return;
    this.warnedOutsideRoot = true;
    log(`ignoring ${filePath}: outside the first workspace folder; only the first folder is tracked`);
  }

  private userMatcher: { key: string; matcher: Ignore } | undefined;

  /** The matcher for the user's exclude patterns, rebuilt only when the patterns change. */
  private userMatcherFor(patterns: string[]): Ignore {
    const key = patterns.join('\n');
    if (!this.userMatcher || this.userMatcher.key !== key) {
      this.userMatcher = { key, matcher: ignoreLib().add(patterns) };
    }
    return this.userMatcher.matcher;
  }

  shouldIgnore(filePath: string, isDirectory?: boolean): boolean {
    if (!filePath) return false;

    const hunktrackerDir = this.stateManager.dir;
    if (hunktrackerDir && filePath.startsWith(hunktrackerDir + path.sep)) return true;
    if (hunktrackerDir && filePath === hunktrackerDir) return true;

    const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!rootPath) return false;

    // Data used to live in <root>/.vscode/hunktracker/ before it moved to extension storage.
    // A leftover folder there holds a whole git repo; never track it.
    const legacyDir = path.join(rootPath, '.vscode', 'hunktracker');
    if (filePath === legacyDir || filePath.startsWith(legacyDir + path.sep)) return true;

    // Only the first workspace folder is tracked (baselines live in one repo
    // rooted there), so anything outside it is out of scope.
    const fromRoot = path.relative(rootPath, filePath);
    if (fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot)) {
      this.logOutsideRoot(filePath);
      return true;
    }

    // Called for every file and folder of a workspace walk, so keep it cheap: `fromRoot` is
    // already the path relative to the first folder (no vscode API call per entry).
    let relPath = fromRoot.replace(/\\/g, '/');
    if (!relPath || relPath === '.') return false;
    if (relPath.startsWith('..')) return false;

    // The `ignore` library requires a trailing slash to match directory-only
    // patterns (e.g. `.vscode-test/`). Without it, `ignores('.vscode-test')`
    // returns false even though the pattern is meant to ignore that directory.
    if (isDirectory) relPath += '/';

    if (isInsideDotGit(relPath)) return true;

    if (this.userMatcherFor(this.stateManager.effectiveIgnorePatterns).ignores(relPath)) return true;

    if (this.stateManager.respectGitignore && this.gitignoreMatcher.ignores(relPath)) return true;

    return false;
  }

  /**
   * A file over the size limit or a binary file is not tracked. If it was (it grew past the limit or
   * became binary), drop its pending changes and its baseline, so neither the panel nor a later startup
   * scan works on it.
   */
  private forgetUntrackableFile(filePath: string, reason: UntrackableReason): void {
    const hadState = this.stateManager.getFile(filePath) !== undefined;
    this.stateManager.removeFile(filePath);
    if (hadState) {
      log(`${path.basename(filePath)}: ${describeUntrackable(reason)}, no longer tracked`);
      this.onStateChanged();
    }
  }

  private async onDiskCreate(uri: vscode.Uri): Promise<void> {
    const filePath = normalizePath(uri.fsPath);
    if (this._suppressed) return;
    const epoch = this.suppressEpoch;
    if (!this.stateManager.enabled) return;
    if (this.shouldIgnore(filePath)) return;
    if (this.selfEditFiles.has(filePath)) return;
    if (await isDirectory(filePath)) {
      await this.onDirectoryCreate(filePath, epoch);
      return;
    }
    await this.onFileCreate(filePath, epoch);
  }

  /**
   * A folder appeared. When a whole folder is moved or copied in from outside, the watcher may
   * report only the folder and not the files inside it (seen on Windows for a moved folder), so each
   * file is handled here as created. When the files are reported as well, the second handling of a
   * file finds it already pending and only recomputes its hunks.
   */
  private async onDirectoryCreate(dirPath: string, epoch: number): Promise<void> {
    const basename = path.basename(dirPath);
    if (this.shouldIgnore(dirPath, true)) return;
    const files = await collectWorkspaceFiles(dirPath, (p, isDir) => this.shouldIgnore(p, isDir));
    if (this.suppressedSince(epoch)) { log(`onDiskCreate(${basename}): suppressed while reading, drop`); return; }
    if (files.length === 0) return;
    log(`onDiskCreate(${basename}): folder with ${files.length} file(s), handling each as created`);
    await mapLimit(files, FOLDER_FILE_CONCURRENCY, async fp => {
      if (this.suppressedSince(epoch) || !this.stateManager.enabled) return;
      if (this.selfEditFiles.has(fp)) return;
      await this.onFileCreate(fp, epoch);
    });
  }

  private async onFileCreate(filePath: string, epoch: number): Promise<void> {
    const basename = path.basename(filePath);
    // Over the size limit or binary: not tracked, so never read whole (and forgotten if it was tracked)
    const untrackable = await untrackableReason(filePath);
    if (untrackable) { this.forgetUntrackableFile(filePath, untrackable); return; }

    const fileState = this.stateManager.getFile(filePath);
    log(`onDiskCreate(${basename}): fileState=${fileState ? `{status:${fileState.status}, baseline.len:${fileState.baseline?.length ?? 'null'}}` : 'undefined'}`);
    if (fileState?.status === 'reviewing') {
      // File was deleted (showing deletion hunk) but now re-created — recompute
      let diskContent: string;
      try {
        diskContent = await fs.promises.readFile(filePath, 'utf-8');
      } catch {
        log(`onDiskCreate(${basename}): read failed while reviewing, skip`);
        return;
      }
      if (this.suppressedSince(epoch)) return;
      log(`onDiskCreate(${basename}): reviewing, recompute hunks (baseline.len=${fileState.baseline?.length ?? 'null'}, disk.len=${diskContent.length})`);
      this.recomputeHunks(filePath, fileState.baseline, diskContent);
      return;
    }
    if (fileState) { log(`onDiskCreate(${basename}): has fileState but not reviewing, skip`); return; }

    const git = this.stateManager.git;
    if (!git) { log(`onDiskCreate(${basename}): no git, skip`); return; }

    let diskContent: string;
    try {
      diskContent = await fs.promises.readFile(filePath, 'utf-8');
    } catch {
      log(`onDiskCreate(${basename}): read failed, skip`);
      return;
    }

    const gitBaseline = await git.getBaseline(filePath);
    if (this.suppressedSince(epoch)) { log(`onDiskCreate(${basename}): suppressed while reading, drop`); return; }
    log(`onDiskCreate(${basename}): gitBaseline=${gitBaseline !== undefined ? `'${gitBaseline.length} chars'` : 'undefined'}`);
    if (gitBaseline !== undefined) {
      // Hunktracker already has a baseline — treat as a change
      log(`onDiskCreate(${basename}): has baseline, enterReviewing as change`);
      this.enterReviewing(filePath, gitBaseline, diskContent);
      return;
    }

    // Check if this was a manual create in VSCode (editor buffer matches disk)
    const openDoc = vscode.workspace.textDocuments.find(d => normalizePath(d.uri.fsPath) === filePath);
    const bufferMatch = openDoc ? openDoc.getText() === diskContent : false;
    log(`onDiskCreate(${basename}): openDoc=${!!openDoc}, bufferMatch=${bufferMatch}`);
    if (openDoc && bufferMatch) {
      // User created/saved this file in VSCode — snapshot as baseline, no hunk
      log(`onDiskCreate(${basename}): buffer matches disk, snapshot as baseline`);
      this.stateManager.snapshotFile(filePath, diskContent);
      return;
    }

    // External tool created this file — show as new file hunk (null = file didn't exist before)
    log(`onDiskCreate(${basename}): external create, enterReviewing as NEW`);
    this.enterReviewing(filePath, null, diskContent);
  }

  private async onDiskDelete(uri: vscode.Uri): Promise<void> {
    if (this._suppressed) return;
    const epoch = this.suppressEpoch;
    if (!this.stateManager.enabled) return;
    const filePath = normalizePath(uri.fsPath);
    const basename = path.basename(filePath);
    if (this.shouldIgnore(filePath)) return;
    if (this.selfEditFiles.has(filePath)) return;

    const fileState = this.stateManager.getFile(filePath);
    const git = this.stateManager.git;

    if (this.pendingRenameOldPaths.has(filePath)) {
      // User-initiated rename — renameFile already migrated state+git, nothing to do
      this.pendingRenameOldPaths.delete(filePath);
      log(`onDiskDelete(${basename}): rename old path, skip`);
      return;
    }

    if (this.pendingUserDeletes.has(filePath)) {
      // User-initiated delete (explorer / VSCode API) — treat as manual, remove baseline.
      // Always go through stateManager.removeFile so git ops are serialized via gitQueue.
      this.pendingUserDeletes.delete(filePath);
      log(`onDiskDelete(${basename}): user delete, removeFile`);
      this.stateManager.removeFile(filePath);
      // Also clean up child files when a directory is deleted via VSCode
      const dirPrefix = filePath + path.sep;
      let needsRefresh = !!fileState;
      for (const [childPath] of this.stateManager.getAllFiles()) {
        if (childPath.startsWith(dirPrefix)) {
          this.stateManager.removeFile(childPath);
          needsRefresh = true;
        }
      }
      if (needsRefresh) {
        this.onStateChanged();
      }
      return;
    }

    // External tool deleted the file
    if (!git) { log(`onDiskDelete(${basename}): no git, skip`); return; }

    // If file was new (null baseline), just clean up — nothing to show, nothing in git
    if (fileState?.baseline === null) {
      log(`onDiskDelete(${basename}): new file (null baseline) deleted, removing fileState`);
      this.stateManager.exitReviewing(filePath);
      this.onStateChanged();
      return;
    }

    const gitBaseline = fileState?.baseline ?? await git.getBaseline(filePath);
    if (this.suppressedSince(epoch)) { log(`onDiskDelete(${basename}): suppressed while reading, drop`); return; }
    log(`onDiskDelete(${basename}): external delete, gitBaseline=${gitBaseline !== undefined ? `'${gitBaseline.length} chars'` : 'undefined'}`);
    if (gitBaseline === undefined) {
      // Not tracked at all — nothing to show
      if (fileState) {
        log(`onDiskDelete(${basename}): no baseline, removing fileState`);
        this.stateManager.removeFile(filePath);
        this.onStateChanged();
      }

      // When a directory is externally deleted (or moved away), VSCode's FileSystemWatcher only
      // fires onDidDelete for the directory itself, not for individual files inside it. Its files
      // with a baseline that were not pending (unchanged, so not in the state) are found in the
      // store; without this a moved folder would keep its baselines at the old paths unseen.
      const trackedChildren = await git.listTrackedUnder(filePath);
      if (this.suppressedSince(epoch)) { log(`onDiskDelete(${basename}): suppressed while reading, drop`); return; }

      // Clean up any child state entries whose paths start with this directory prefix
      // so they don't remain as stale ghosts in the panel.
      const dirPrefix = filePath + path.sep;
      const allFiles = this.stateManager.getAllFiles();
      let childrenCleaned = 0;
      for (const [childPath, childState] of allFiles) {
        if (!childPath.startsWith(dirPrefix)) continue;
        if (childState.baseline === null) {
          // New file (no git baseline) — just remove from state
          this.stateManager.exitReviewing(childPath);
        } else {
          // Has baseline — show deletion diff
          this.enterReviewing(childPath, childState.baseline, '');
        }
        childrenCleaned++;
      }
      if (childrenCleaned > 0) {
        log(`onDiskDelete(${basename}): cleaned ${childrenCleaned} child file(s) from deleted directory`);
        this.onStateChanged();
      }
      await this.showDeletedChildren(basename, trackedChildren, epoch);
      return;
    }
    // A binary baseline (stored before binary files were left out): the file is not tracked
    if (looksBinaryText(gitBaseline)) { this.forgetUntrackableFile(filePath, 'binary'); return; }
    // gitBaseline is '' (empty file) or has content — show deletion diff.
    // Pass '' as current content since file no longer exists on disk.
    // enterReviewing will detect isDeleted via !fs.existsSync.
    this.enterReviewing(filePath, gitBaseline, '');
  }

  /**
   * Show the files of a deleted folder that have a baseline but were not pending as deleted files.
   * Files that are back on disk (the folder was restored) or got a state meanwhile are left alone.
   */
  private async showDeletedChildren(dirName: string, trackedChildren: string[], epoch: number): Promise<void> {
    const git = this.stateManager.git;
    const gone = trackedChildren.filter(fp => !this.stateManager.getFile(fp) && !fs.existsSync(fp));
    if (!git || gone.length === 0) return;
    const baselines = await git.getBaselines(gone);
    if (this.suppressedSince(epoch)) { log(`onDiskDelete(${dirName}): suppressed while reading, drop`); return; }
    const binary: string[] = [];
    let shown = 0;
    for (const fp of gone) {
      const baseline = baselines.get(fp);
      if (baseline === undefined || this.stateManager.getFile(fp) || fs.existsSync(fp)) continue;
      // A binary baseline (stored before binary files were left out): not tracked, drop it
      if (looksBinaryText(baseline)) { binary.push(fp); continue; }
      this.stateManager.setFile(fp, { status: 'reviewing', baseline });
      shown++;
    }
    for (const fp of binary) this.stateManager.removeFile(fp);
    if (binary.length > 0) log(`onDiskDelete(${dirName}): ${binary.length} binary baseline(s) in deleted directory, no longer tracked`);
    if (shown > 0) {
      log(`onDiskDelete(${dirName}): ${shown} file(s) with a baseline deleted with the directory, reviewing as deleted`);
      this.onStateChanged();
    }
  }

  private async onDiskChange(uri: vscode.Uri): Promise<void> {
    const filePath = normalizePath(uri.fsPath);
    if (this._suppressed) return;
    const epoch = this.suppressEpoch;
    if (!this.stateManager.enabled) return;

    if (this.shouldIgnore(filePath)) return;
    if (this.selfEditFiles.has(filePath)) return;
    // Over the size limit or binary: not tracked, so never read whole (and forgotten if it was tracked)
    const untrackable = await untrackableReason(filePath);
    if (untrackable) { this.forgetUntrackableFile(filePath, untrackable); return; }

    let diskContent: string;
    try {
      diskContent = await fs.promises.readFile(filePath, 'utf-8');
    } catch {
      return;
    }
    if (this.suppressedSince(epoch)) { log(`onDiskChange(${path.basename(filePath)}): suppressed while reading, drop`); return; }

    const fileState = this.stateManager.getFile(filePath);

    if (fileState?.status === 'reviewing') {
      // Already has diff — recompute against known baseline
      this.recomputeHunks(filePath, fileState.baseline, diskContent);
      return;
    }

    const git = this.stateManager.git;
    if (!git) return;

    // Check if this was a manual save in VSCode (editor buffer matches disk)
    const openDoc = vscode.workspace.textDocuments.find(d => normalizePath(d.uri.fsPath) === filePath);
    if (openDoc && openDoc.getText() === diskContent) {
      // User saved in VSCode — accept into baseline, no hunk
      log(`onDiskChange(${path.basename(filePath)}): editor buffer matches disk, treating as a save and updating the baseline (no hunk)`);
      this.stateManager.snapshotFile(filePath, diskContent);
      return;
    }

    // External change — compare against hunktracker baseline
    const gitBaseline = await git.getBaseline(filePath);
    if (this.suppressedSince(epoch)) { log(`onDiskChange(${path.basename(filePath)}): suppressed while reading, drop`); return; }

    // Writing a new file produces a create and a change event, handled concurrently. If onDiskCreate
    // put the file into review while we awaited the baseline, "no baseline" no longer means "adopt
    // the content": that would write a baseline for a file that is still pending as NEW, and the
    // next rebuild would then drop it from review.
    const current = this.stateManager.getFile(filePath);
    if (current?.status === 'reviewing') {
      log(`onDiskChange(${path.basename(filePath)}): entered review while reading, recompute instead of adopting`);
      this.recomputeHunks(filePath, current.baseline, diskContent);
      return;
    }

    if (gitBaseline === undefined) {
      log(`onDiskChange(${path.basename(filePath)}): no baseline, adopting current content as the baseline (no hunk)`);
      // No baseline in git — silently adopt current content as baseline rather than
      // treating as a new file. This avoids false "new file" hunks in cases like:
      // - ignore rules just changed (file newly un-ignored, not actually new)
      // - syncIgnoreState hasn't finished its git queue yet
      // - first enable where snapshotWorkspace is still in progress
      // Genuine new files created while hunktracker is running are caught by onDidCreate,
      // not this path. This is intentionally consistent with syncIgnoreState's toAdd
      // behavior which also silently snapshots.
      this.stateManager.snapshotFile(filePath, diskContent);
      return;
    }
    this.enterReviewing(filePath, gitBaseline, diskContent);
  }

  /**
   * The only handler for text edits. It runs on every keystroke in any file, so it must stay cheap:
   * comparing here would block the extension host, and with it every other extension.
   */
  private onDocumentChange(e: vscode.TextDocumentChangeEvent): void {
    if (e.contentChanges.length === 0) return; // only the unsaved/saved marker changed
    if (this._suppressed) return;
    if (!this.stateManager.enabled) return;
    if (e.document.uri.scheme !== 'file') return;
    const filePath = normalizePath(e.document.uri.fsPath);

    if (!this.stateManager.isReviewing(filePath)) return;
    if (this.selfEditFiles.has(filePath)) return;
    if (this.shouldIgnore(filePath)) return;

    // Wait for a short pause, so a burst of edits (in one file or many) causes one refresh
    this.editedDocs.set(filePath, e.document);
    clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => this.handleEditedDocs(), EDIT_REFRESH_DELAY_MS);
  }

  private handleEditedDocs(): void {
    const edited = [...this.editedDocs];
    this.editedDocs.clear();
    let changed = false;
    for (const [filePath, doc] of edited) {
      const fileState = this.stateManager.getFile(filePath);
      if (fileState?.status !== 'reviewing') continue;
      this.exitIfNoHunks(filePath, fileState.baseline, doc.getText());
      changed = true;
    }
    if (changed) this.onStateChanged();
  }

  private enterReviewing(filePath: string, baseline: string | null, current: string): void {
    const hunks = computeHunks(baseline, current);
    const isNew = baseline === null;
    const isDeleted = !fs.existsSync(filePath) && baseline !== null;
    // Allow 0-hunk entry for new files (null baseline) and deleted files (file gone, nothing to diff)
    if (hunks.length === 0 && !isNew && !isDeleted) return;
    const tag = isNew ? ' (new)' : isDeleted ? ' (deleted)' : '';
    log(`reviewing: ${path.basename(filePath)}${tag}`);
    this.stateManager.setFile(filePath, { status: 'reviewing', baseline });
    this.onStateChanged();
  }

  private recomputeHunks(filePath: string, baseline: string | null, current: string): void {
    this.exitIfNoHunks(filePath, baseline, current);
    this.onStateChanged();
  }

  private exitIfNoHunks(filePath: string, baseline: string | null, current: string): void {
    if (computeHunks(baseline, current).length > 0) return;
    // A new file (null baseline) that is empty stays in review, so the user can still accept/discard it
    if (baseline === null && current === '') return;
    this.stateManager.exitReviewing(filePath);
  }

  dispose(): void {
    clearTimeout(this.editTimer);
    this.editedDocs.clear();
    this.pendingUserDeletes.clear();
    this.pendingRenameOldPaths.clear();
    this.disposables.forEach(d => d.dispose());
  }
}
