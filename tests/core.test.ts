/**
 * pi-rewind — Core unit tests
 *
 * Tests git operations on a disposable temp repo. No pi dependency needed.
 *
 * Run: npx tsx tests/core.test.ts
 */

import { mkdtemp, rm, writeFile, mkdir, readFile, stat } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  buildRestorePreview,
  git,
  isGitRepo,
  getRepoRoot,
  createCheckpoint,
  restoreCheckpoint,
  loadCheckpointFromRef,
  listCheckpointRefs,
  loadAllCheckpoints,
  deleteCheckpoint,
  pruneCheckpoints,
  pruneOldSessions,
  resolveOldSessionMaxAgeMs,
  DEFAULT_OLD_SESSION_MAX_AGE_MS,
  OLD_SESSION_MAX_AGE_ENV,
  findClosestCheckpoint,
  shouldIgnoreForSnapshot,
  sanitizeForRef,
  isSafeId,
  MUTATING_TOOLS,
  type CreateCheckpointOpts,
  type CheckpointData,
} from "../src/core.js";
import { performRestore } from "../src/commands.js";
import { createInitialState } from "../src/state.js";

// ============================================================================
// Test harness
// ============================================================================

let passed = 0;
let failed = 0;
const errors: string[] = [];

function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(`Assertion failed: ${msg}`);
}

function assertEqual<T>(actual: T, expected: T, msg: string): void {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`  ✗ ${name}: ${msg}`);
    console.log(`  ✗ ${name}: ${msg}`);
  }
}

// ============================================================================
// Repo setup helpers
// ============================================================================

async function createTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-rewind-test-"));
  await git("init", dir);
  await git('config user.email "test@test.com"', dir);
  await git('config user.name "Test"', dir);

  // Initial commit so HEAD exists
  await writeFile(join(dir, "README.md"), "# Test\n");
  await git("add .", dir);
  await git('commit -m "initial"', dir);

  return dir;
}

async function cleanupRepo(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

function makeOpts(root: string, overrides: Partial<CreateCheckpointOpts> = {}): CreateCheckpointOpts {
  return {
    root,
    id: `test-${Date.now()}`,
    sessionId: "test-session",
    trigger: "turn",
    turnIndex: 0,
    ...overrides,
  };
}

// ============================================================================
// Tests
// ============================================================================

async function runTests() {
  console.log("\n🧪 pi-rewind core tests\n");

  // ------ Utilities ------

  console.log("Utilities:");

  await test("isSafeId accepts valid IDs", async () => {
    assert(isSafeId("abc-123_def"), "should accept alphanumeric + dash + underscore");
    assert(!isSafeId("abc def"), "should reject spaces");
    assert(!isSafeId("abc/def"), "should reject slashes");
    assert(!isSafeId(""), "should reject empty");
  });

  await test("sanitizeForRef cleans special characters", async () => {
    assertEqual(sanitizeForRef("abc:def/ghi"), "abc_def_ghi", "colons and slashes");
    assertEqual(sanitizeForRef("hello-world_123"), "hello-world_123", "safe chars untouched");
  });

  await test("shouldIgnoreForSnapshot filters known dirs", async () => {
    assert(shouldIgnoreForSnapshot("node_modules/foo.js"), "node_modules");
    assert(shouldIgnoreForSnapshot("src/.venv/bin/python"), ".venv");
    assert(shouldIgnoreForSnapshot("dist/index.js"), "dist");
    assert(!shouldIgnoreForSnapshot("src/index.ts"), "src should pass");
    assert(!shouldIgnoreForSnapshot("lib/utils.ts"), "lib should pass");
  });

  await test("MUTATING_TOOLS has expected tools", async () => {
    assert(MUTATING_TOOLS.has("write"), "write");
    assert(MUTATING_TOOLS.has("edit"), "edit");
    assert(MUTATING_TOOLS.has("bash"), "bash");
    assert(!MUTATING_TOOLS.has("read"), "read should not be mutating");
  });

  // ------ Git helpers ------

  console.log("\nGit helpers:");

  let repo = "";

  await test("isGitRepo returns true for git repo", async () => {
    repo = await createTempRepo();
    assertEqual(await isGitRepo(repo), true, "temp repo");
  });

  await test("isGitRepo returns false for non-repo", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "not-a-repo-"));
    try {
      assertEqual(await isGitRepo(tmp), false, "plain dir");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  await test("isGitRepo returns false for a bare repository", async () => {
    const bare = await mkdtemp(join(tmpdir(), "pi-rewind-bare-"));
    try {
      await git("init --bare", bare);
      assertEqual(await isGitRepo(bare), false, "bare repo has no worktree");
    } finally {
      await cleanupRepo(bare);
    }
  });

  await test("isGitRepo returns false from inside the Git metadata directory", async () => {
    assertEqual(await isGitRepo(join(repo, ".git")), false, "metadata is outside the worktree");
  });

  await test("isGitRepo returns true for a linked worktree", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pi-rewind-linked-"));
    const linked = join(tmp, "linked");
    try {
      await git(`worktree add --detach "${linked}"`, repo);
      assertEqual(await isGitRepo(linked), true, "linked worktree");
    } finally {
      await git(`worktree remove "${linked}"`, repo).catch(() => {});
      await cleanupRepo(tmp);
    }
  });

  await test("getRepoRoot returns correct path", async () => {
    const root = await getRepoRoot(repo);
    // Resolve symlinks for macOS /private/tmp
    const { realpathSync } = await import("fs");
    assertEqual(realpathSync(root), realpathSync(repo), "root matches");
  });

  // ------ Checkpoint CRUD ------

  console.log("\nCheckpoint CRUD:");

  await test("createCheckpoint returns valid data", async () => {
    const cp = await createCheckpoint(makeOpts(repo, { id: "cp-1", turnIndex: 0 }));
    assertEqual(cp.id, "cp-1", "id");
    assertEqual(cp.sessionId, "test-session", "sessionId");
    assertEqual(cp.trigger, "turn", "trigger");
    assertEqual(cp.turnIndex, 0, "turnIndex");
    assert(cp.headSha.length === 40, "headSha is 40 chars");
    assert(cp.worktreeTreeSha.length === 40, "worktreeTreeSha is 40 chars");
    assert(cp.timestamp > 0, "timestamp > 0");
  });

  await test("loadCheckpointFromRef roundtrips", async () => {
    const loaded = await loadCheckpointFromRef(repo, "cp-1");
    assert(loaded !== null, "loaded should not be null");
    assertEqual(loaded!.id, "cp-1", "id");
    assertEqual(loaded!.sessionId, "test-session", "sessionId");
    assertEqual(loaded!.trigger, "turn", "trigger");
  });

  await test("listCheckpointRefs lists created refs", async () => {
    await createCheckpoint(makeOpts(repo, { id: "cp-2", turnIndex: 1 }));
    const refs = await listCheckpointRefs(repo);
    assert(refs.includes("cp-1"), "cp-1 in list");
    assert(refs.includes("cp-2"), "cp-2 in list");
  });

  await test("loadAllCheckpoints filters by session", async () => {
    await createCheckpoint(makeOpts(repo, { id: "cp-other", sessionId: "other-session" }));
    const all = await loadAllCheckpoints(repo);
    assert(all.length >= 3, "has at least 3 checkpoints");

    const filtered = await loadAllCheckpoints(repo, "test-session");
    assert(filtered.every((cp) => cp.sessionId === "test-session"), "all match session");
    assert(!filtered.some((cp) => cp.id === "cp-other"), "other session excluded");
  });

  await test("deleteCheckpoint removes ref", async () => {
    await deleteCheckpoint(repo, "cp-other");
    const refs = await listCheckpointRefs(repo);
    assert(!refs.includes("cp-other"), "cp-other deleted");
  });

  // ------ Snapshot & Restore ------

  console.log("\nSnapshot & Restore:");

  await test("restore reverts file changes", async () => {
    // Create a checkpoint with file "a.txt"
    await writeFile(join(repo, "a.txt"), "version 1");
    await git("add a.txt", repo);
    const cp = await createCheckpoint(makeOpts(repo, { id: "cp-restore", turnIndex: 5 }));

    // Modify the file
    await writeFile(join(repo, "a.txt"), "version 2");
    const before = await readFile(join(repo, "a.txt"), "utf-8");
    assertEqual(before, "version 2", "file modified");

    // Restore
    await restoreCheckpoint(repo, cp);
    const after = await readFile(join(repo, "a.txt"), "utf-8");
    assertEqual(after, "version 1", "file restored");
  });

  await test("restore preserves pre-existing untracked files", async () => {
    // Create untracked file, then checkpoint
    await writeFile(join(repo, "preexisting.txt"), "keep me");
    const cp = await createCheckpoint(makeOpts(repo, { id: "cp-safe", turnIndex: 6 }));

    // Add a new untracked file
    await writeFile(join(repo, "new-file.txt"), "delete me");

    // Restore should keep preexisting.txt but remove new-file.txt
    await restoreCheckpoint(repo, cp);

    const exists = await stat(join(repo, "preexisting.txt")).then(() => true).catch(() => false);
    assert(exists, "preexisting file preserved");

    const newExists = await stat(join(repo, "new-file.txt")).then(() => true).catch(() => false);
    assert(!newExists, "new file removed");
  });

  await test("restore preserves the current branch HEAD", async () => {
    const headRepo = await createTempRepo();
    try {
      const cp = await createCheckpoint(makeOpts(headRepo, { id: "cp-before-later-commit" }));

      await writeFile(join(headRepo, "later.txt"), "later commit\n");
      await git("add later.txt", headRepo);
      await git('commit -m "later"', headRepo);
      const headBeforeRestore = await git("rev-parse HEAD", headRepo);

      await restoreCheckpoint(headRepo, cp);

      assertEqual(await git("rev-parse HEAD", headRepo), headBeforeRestore, "HEAD is unchanged");
      const laterExists = await stat(join(headRepo, "later.txt")).then(() => true).catch(() => false);
      assert(!laterExists, "worktree still rewinds files introduced by the later commit");
    } finally {
      await cleanupRepo(headRepo);
    }
  });

  await test("restore recreates staged and unstaged state exactly", async () => {
    const stagedRepo = await createTempRepo();
    try {
      await writeFile(join(stagedRepo, "README.md"), "staged version\n");
      await git("add README.md", stagedRepo);
      await writeFile(join(stagedRepo, "README.md"), "worktree version\n");
      const cp = await createCheckpoint(makeOpts(stagedRepo, { id: "cp-staged-state" }));

      await writeFile(join(stagedRepo, "README.md"), "different version\n");
      await git("add README.md", stagedRepo);
      await restoreCheckpoint(stagedRepo, cp);

      assertEqual(
        await readFile(join(stagedRepo, "README.md"), "utf-8"),
        "worktree version\n",
        "worktree content",
      );
      assertEqual(await git("show :README.md", stagedRepo), "staged version", "index content");
      assertEqual(await git("diff --name-only", stagedRepo), "README.md", "unstaged change restored");
      assertEqual(
        await git("diff --cached --name-only", stagedRepo),
        "README.md",
        "staged change restored",
      );
    } finally {
      await cleanupRepo(stagedRepo);
    }
  });

  await test("restore preview compares the exact current snapshot", async () => {
    const previewRepo = await createTempRepo();
    try {
      const target = await createCheckpoint(makeOpts(previewRepo, { id: "cp-preview-target" }));
      await writeFile(join(previewRepo, "README.md"), "current worktree\n");
      await writeFile(join(previewRepo, "new-untracked.txt"), "new file\n");
      const current = await createCheckpoint(makeOpts(previewRepo, { id: "cp-preview-current" }));

      const preview = await buildRestorePreview(previewRepo, target, current);
      assert(preview.worktreeDiff.includes("README.md"), "preview includes current tracked changes");
      assert(
        preview.untrackedFilesToRemove.includes("new-untracked.txt"),
        "preview lists a new untracked file that restore will remove",
      );
    } finally {
      await cleanupRepo(previewRepo);
    }
  });

  await test("restore protects large files omitted from the safety checkpoint", async () => {
    const largeRepo = await createTempRepo();
    try {
      const target = await createCheckpoint(makeOpts(largeRepo, { id: "cp-before-large" }));
      const largePath = join(largeRepo, "large.bin");
      await writeFile(largePath, Buffer.alloc(10 * 1024 * 1024 + 1, 1));
      const current = await createCheckpoint(makeOpts(largeRepo, { id: "cp-with-large" }));
      assert(current.skippedLargeFiles?.includes("large.bin") === true, "large file was skipped");

      await restoreCheckpoint(largeRepo, target, current);

      assertEqual((await stat(largePath)).size, 10 * 1024 * 1024 + 1, "large file remains intact");
    } finally {
      await cleanupRepo(largeRepo);
    }
  });

  await test("restore never deletes ignored directories", async () => {
    const ignoredRepo = await createTempRepo();
    try {
      const target = await createCheckpoint(makeOpts(ignoredRepo, { id: "cp-before-ignored" }));
      const ignoredPath = join(ignoredRepo, "node_modules", "local-package", "index.js");
      await mkdir(join(ignoredRepo, "node_modules", "local-package"), { recursive: true });
      await writeFile(ignoredPath, "keep me\n");

      await restoreCheckpoint(ignoredRepo, target);

      assertEqual(await readFile(ignoredPath, "utf-8"), "keep me\n", "ignored file remains intact");
    } finally {
      await cleanupRepo(ignoredRepo);
    }
  });

  await test("performRestore previews, restores, and keeps a working undo snapshot", async () => {
    const flowRepo = await createTempRepo();
    try {
      const target = await createCheckpoint(makeOpts(flowRepo, { id: "cp-flow-target" }));
      const headBeforeRestore = await git("rev-parse HEAD", flowRepo);
      await writeFile(join(flowRepo, "README.md"), "changed by agent\n");
      await writeFile(join(flowRepo, "new-output.txt"), "recoverable output\n");

      const state = createInitialState();
      state.gitAvailable = true;
      state.repoRoot = flowRepo;
      state.sessionId = "flow-session";
      let confirmationMessage = "";

      const restored = await performRestore(
        state,
        {
          ui: {
            notify: () => {},
            confirm: async (_title, message) => {
              confirmationMessage = message;
              return true;
            },
          },
        },
        target,
        "files",
      );

      assertEqual(restored, true, "restore succeeds");
      assert(confirmationMessage.includes("README.md"), "preview includes tracked changes");
      assert(confirmationMessage.includes("new-output.txt"), "preview includes removed files");
      assertEqual(await git("rev-parse HEAD", flowRepo), headBeforeRestore, "HEAD remains unchanged");
      assertEqual(await readFile(join(flowRepo, "README.md"), "utf-8"), "# Test\n", "target restored");
      const outputExists = await stat(join(flowRepo, "new-output.txt"))
        .then(() => true)
        .catch(() => false);
      assert(!outputExists, "new output is removed by the confirmed restore");
      assertEqual(state.redoStack.length, 1, "undo snapshot is retained");

      await restoreCheckpoint(flowRepo, state.redoStack[0]);
      assertEqual(
        await readFile(join(flowRepo, "README.md"), "utf-8"),
        "changed by agent\n",
        "undo snapshot restores tracked content",
      );
      assertEqual(
        await readFile(join(flowRepo, "new-output.txt"), "utf-8"),
        "recoverable output\n",
        "undo snapshot restores removed untracked content",
      );
    } finally {
      await cleanupRepo(flowRepo);
    }
  });

  await test("restore aborts when the safety checkpoint cannot be created", async () => {
    const state = createInitialState();
    state.gitAvailable = true;
    state.repoRoot = repo;
    state.sessionId = "fail-closed-session";
    let restoreCalls = 0;
    const notifications: string[] = [];

    const restored = await performRestore(
      state,
      {
        ui: {
          notify: (message) => notifications.push(message),
          confirm: async () => true,
        },
      },
      { id: "target" } as CheckpointData,
      "files",
      {
        createCheckpoint: async () => { throw new Error("disk full"); },
        buildRestorePreview: async () => ({
          worktreeDiff: "",
          indexDiff: "",
          untrackedFilesToRemove: [],
        }),
        restoreCheckpoint: async () => { restoreCalls++; },
        deleteCheckpoint: async () => {},
      },
    );

    assertEqual(restored, false, "restore reports failure");
    assertEqual(restoreCalls, 0, "target restore was not attempted");
    assert(
      notifications.some((message) => message.includes("safety checkpoint failed")),
      "user is told why restore was cancelled",
    );
  });

  await test("restore requires confirmation for the exact preview", async () => {
    const state = createInitialState();
    state.gitAvailable = true;
    state.repoRoot = repo;
    state.sessionId = "confirm-session";
    const beforeCp = { id: "before-confirm" } as CheckpointData;
    let restoreCalls = 0;
    let deletedId = "";
    let confirmationTitle = "";
    let confirmationMessage = "";

    const restored = await performRestore(
      state,
      {
        ui: {
          notify: () => {},
          confirm: async (title, message) => {
            confirmationTitle = title;
            confirmationMessage = message;
            return false;
          },
        },
      },
      { id: "target" } as CheckpointData,
      "files",
      {
        createCheckpoint: async () => beforeCp,
        buildRestorePreview: async () => ({
          worktreeDiff: " README.md | 2 +-",
          indexDiff: "",
          untrackedFilesToRemove: ["new file.txt"],
        }),
        restoreCheckpoint: async () => { restoreCalls++; },
        deleteCheckpoint: async (_root, id) => { deletedId = id; },
      },
    );

    assertEqual(restored, false, "cancelled restore reports failure");
    assertEqual(restoreCalls, 0, "restore was not attempted without confirmation");
    assertEqual(deletedId, beforeCp.id, "unused safety checkpoint ref was deleted");
    assertEqual(confirmationTitle, "Proceed with file restore?", "confirmation title");
    assert(confirmationMessage.includes("README.md"), "confirmation includes the worktree diff");
    assert(confirmationMessage.includes("new file.txt"), "confirmation includes removed files");
    assertEqual(state.redoStack.length, 0, "cancelled restore does not add undo history");
  });

  await test("checkpoint commits stay unsigned when signing is enabled", async () => {
    const dir = await createTempRepo();
    try {
      await git("config commit.gpgSign true", dir);
      await git("config gpg.program missing-test-signer", dir);
      const cp = await createCheckpoint(makeOpts(dir));
      const commit = await git(`cat-file commit refs/pi-checkpoints/${cp.id}`, dir);
      assert(!commit.includes("\ngpgsig "), "no signature");
      assertEqual(await git("config commit.gpgSign", dir), "true", "user setting unchanged");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("snapshot respects gitignore, including staged exceptions and deletions", async () => {
    const dir = await createTempRepo();
    try {
      await mkdir(join(dir, ".tmp.driveupload"));
      await writeFile(join(dir, ".gitignore"), ".tmp.driveupload/\n");
      await writeFile(join(dir, ".tmp.driveupload", "private"), "ignored");
      await writeFile(join(dir, ".tmp.driveupload", "tracked"), "tracked");
      await git("add -f .tmp.driveupload/tracked", dir);
      await git("rm README.md", dir);
      const cp = await createCheckpoint(makeOpts(dir));
      const paths = await git(`ls-tree -r --name-only ${cp.worktreeTreeSha}`, dir);
      assertEqual(paths, ".gitignore\n.tmp.driveupload/tracked", "only expected files captured");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("preview shows the restore direction, not differences from HEAD", async () => {
    const dir = await createTempRepo();
    try {
      await writeFile(join(dir, "README.md"), "keep this unstaged edit\n");
      const target = await createCheckpoint(makeOpts(dir));
      await writeFile(join(dir, "later.txt"), "new\n");
      const current = await createCheckpoint(makeOpts(dir));
      const preview = await buildRestorePreview(dir, target, current);
      assert(!preview.worktreeDiff.includes("README.md"), "unchanged edits omitted");
      assert(preview.worktreeDiff.includes("1 deletion"), "rewind removes the new file");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("edits during confirmation cancel restore and keep the undo stack intact", async () => {
    const dir = await createTempRepo();
    try {
      const target = await createCheckpoint(makeOpts(dir));
      await writeFile(join(dir, "README.md"), "before preview");
      const state = { ...createInitialState(), repoRoot: dir, sessionId: "race" };
      const restored = await performRestore(state, { ui: {
        notify: () => {},
        confirm: async () => {
          await writeFile(join(dir, "README.md"), "edited while confirming");
          await writeFile(join(dir, "new.txt"), "not in preview");
          return true;
        },
      } }, target, "files");
      assertEqual(restored, false, "stale preview refused");
      assertEqual(state.redoStack.length, 0, "undo history unchanged");
      assertEqual(await readFile(join(dir, "README.md"), "utf8"), "edited while confirming", "edit kept");
      assertEqual(await readFile(join(dir, "new.txt"), "utf8"), "not in preview", "new file kept");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("restore refuses to overwrite an ignored file at a checkpoint path", async () => {
    const dir = await createTempRepo();
    try {
      await writeFile(join(dir, "local.txt"), "old");
      const target = await createCheckpoint(makeOpts(dir));
      await writeFile(join(dir, ".gitignore"), "local.txt\n");
      await writeFile(join(dir, "local.txt"), "not backed up");
      const refused = await restoreCheckpoint(dir, target).then(() => false, () => true);
      assert(refused, "unsafe restore refused");
      assertEqual(await readFile(join(dir, "local.txt"), "utf8"), "not backed up", "ignored file preserved");
      assertEqual(await readFile(join(dir, ".gitignore"), "utf8"), "local.txt\n", "no partial change");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("undo walks multiple rewinds and does not consume a cancelled step", async () => {
    const dir = await createTempRepo();
    try {
      const path = join(dir, "README.md");
      const first = await createCheckpoint(makeOpts(dir));
      await writeFile(path, "second");
      const second = await createCheckpoint(makeOpts(dir));
      await writeFile(path, "third");

      const state = { ...createInitialState(), repoRoot: dir, sessionId: "undo" };
      const ctx = { ui: { notify: () => {}, confirm: async () => true } };
      assert(await performRestore(state, ctx, second, "files"), "rewind to second");
      assert(await performRestore(state, ctx, first, "files"), "rewind to first");
      const undo = () => performRestore(state, ctx, state.redoStack[state.redoStack.length - 1], "undo");
      ctx.ui.confirm = async () => false;
      assert(!await undo(), "cancelled");
      assertEqual(state.redoStack.length, 2, "both entries retained");
      ctx.ui.confirm = async () => true;
      assert(await undo(), "first undo");
      assertEqual(await readFile(path, "utf8"), "second", "second restored");
      assert(await undo(), "second undo");
      assertEqual(await readFile(path, "utf8"), "third", "third restored");
      assertEqual(state.redoStack.length, 0, "undo complete");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("literal pathspecs keep unrelated skipped files out of snapshot and cleanup", async () => {
    const dir = await createTempRepo();
    try {
      const target = await createCheckpoint(makeOpts(dir));
      const literal = "[ab].txt";
      await writeFile(join(dir, literal), "literal");
      await writeFile(join(dir, "a.txt"), Buffer.alloc(10 * 1024 * 1024 + 1));
      const current = await createCheckpoint(makeOpts(dir));
      const paths = await git(`ls-tree -r --name-only ${current.worktreeTreeSha}`, dir);
      assert(paths.includes(literal) && !paths.includes("a.txt"), "only the literal path was added");
      await restoreCheckpoint(dir, target, current);
      assertEqual((await stat(join(dir, "a.txt"))).size, 10 * 1024 * 1024 + 1, "skipped file intact");
      assert(!await stat(join(dir, literal)).catch(() => undefined), "literal path cleaned");
    } finally {
      await cleanupRepo(dir);
    }
  });

  await test("snapshot ignores node_modules", async () => {
    await mkdir(join(repo, "node_modules"), { recursive: true });
    await writeFile(join(repo, "node_modules", "pkg.js"), "module");
    const cp = await createCheckpoint(makeOpts(repo, { id: "cp-ignore" }));
    // node_modules content should not appear in preexistingUntrackedFiles
    const hasNM = cp.preexistingUntrackedFiles?.some((f) => f.includes("node_modules"));
    assert(!hasNM, "node_modules excluded from preexisting list");
  });

  // ------ Tool checkpoints ------

  console.log("\nTool checkpoints:");

  await test("createCheckpoint with tool trigger stores toolName", async () => {
    const cp = await createCheckpoint(makeOpts(repo, {
      id: "cp-tool-write",
      trigger: "tool",
      toolName: "write",
    }));
    assertEqual(cp.trigger, "tool", "trigger");
    assertEqual(cp.toolName, "write", "toolName");

    const loaded = await loadCheckpointFromRef(repo, "cp-tool-write");
    assertEqual(loaded!.trigger, "tool", "loaded trigger");
    assertEqual(loaded!.toolName, "write", "loaded toolName");
  });

  // ------ Pruning ------

  console.log("\nPruning:");

  await test("pruneCheckpoints removes oldest", async () => {
    // Create 5 checkpoints in a new session
    for (let i = 0; i < 5; i++) {
      await createCheckpoint(makeOpts(repo, {
        id: `prune-${i}`,
        sessionId: "prune-session",
        turnIndex: i,
      }));
    }

    const pruned = await pruneCheckpoints(repo, "prune-session", 3);
    assertEqual(pruned, 2, "pruned 2");

    const remaining = await loadAllCheckpoints(repo, "prune-session");
    assertEqual(remaining.length, 3, "3 remaining");
  });

  await test("pruneOldSessions keeps recent sessions across worktrees and prunes stale ones", async () => {
    const pruneRepo = await createTempRepo();
    const linkedTmp = await mkdtemp(join(tmpdir(), "pi-rewind-prune-linked-"));
    const linked = join(linkedTmp, "linked");
    try {
      await git(`worktree add --detach "${linked}"`, pruneRepo);
      const currentSid = "22222222-2222-4222-8222-222222222222";
      const liveSid = "11111111-1111-4111-8111-111111111111";
      const staleSid = "33333333-3333-4333-8333-333333333333";
      const now = Date.now();
      const liveRef = `resume-${liveSid}-${now - 1000}`;
      const staleRef = `turn-${staleSid}-1-${now - 25 * 60 * 60 * 1000}`;
      const currentRef = `resume-${currentSid}-${now - 25 * 60 * 60 * 1000}`;

      await git(`update-ref refs/pi-checkpoints/${liveRef} HEAD`, linked);
      await git(`update-ref refs/pi-checkpoints/${staleRef} HEAD`, pruneRepo);
      await git(`update-ref refs/pi-checkpoints/${currentRef} HEAD`, pruneRepo);

      const pruned = await pruneOldSessions(pruneRepo, currentSid, 0, DEFAULT_OLD_SESSION_MAX_AGE_MS);
      assertEqual(pruned, 1, "pruned stale session");
      const remaining = await listCheckpointRefs(pruneRepo);
      assert(remaining.includes(liveRef), "recent session in linked worktree kept");
      assert(remaining.includes(currentRef), "current session kept");
      assert(!remaining.includes(staleRef), "stale session pruned");
      const linkedRemaining = await listCheckpointRefs(linked);
      assert(linkedRemaining.includes(liveRef), "recent session visible from linked worktree");
    } finally {
      await git(`worktree remove "${linked}"`, pruneRepo).catch(() => {});
      await cleanupRepo(linkedTmp);
      await cleanupRepo(pruneRepo);
    }
  });

  await test("pruneOldSessions sorts refs by trailing timestamp", async () => {
    const pruneRepo = await createTempRepo();
    try {
      const currentSid = "22222222-2222-4222-8222-222222222222";
      const oldSid = "55555555-5555-4555-8555-555555555555";
      const base = Date.now() - 10 * 60 * 60 * 1000;
      const oldest = `resume-${oldSid}-${base}`;
      const olderTurn = `turn-${oldSid}-9-${base + 1000}`;
      const newerTurn = `turn-${oldSid}-10-${base + 2000}`;
      const newest = `before-restore-${oldSid}-${base + 3000}`;

      for (const ref of [oldest, olderTurn, newerTurn, newest]) {
        await git(`update-ref refs/pi-checkpoints/${ref} HEAD`, pruneRepo);
      }

      const pruned = await pruneOldSessions(pruneRepo, currentSid, 2, 0);
      assertEqual(pruned, 2, "pruned two oldest refs");
      const remaining = await listCheckpointRefs(pruneRepo);
      assert(!remaining.includes(oldest), "oldest resume ref pruned");
      assert(!remaining.includes(olderTurn), "older turn 9 ref pruned");
      assert(remaining.includes(newerTurn), "newer turn 10 ref kept");
      assert(remaining.includes(newest), "newest before-restore ref kept");
    } finally {
      await cleanupRepo(pruneRepo);
    }
  });

  await test("pruneOldSessions honors the configured max age", async () => {
    const pruneRepo = await createTempRepo();
    try {
      const currentSid = "22222222-2222-4222-8222-222222222222";
      const oldSid = "66666666-6666-4666-8666-666666666666";
      const ref = `turn-${oldSid}-1-${Date.now() - 60_000}`;
      await git(`update-ref refs/pi-checkpoints/${ref} HEAD`, pruneRepo);

      const pruned = await pruneOldSessions(pruneRepo, currentSid, 0, 30_000);
      assertEqual(pruned, 1, "pruned beyond custom age");
      assert(!(await listCheckpointRefs(pruneRepo)).includes(ref), "ref removed");
    } finally {
      await cleanupRepo(pruneRepo);
    }
  });

  await test("pruneOldSessions reads PI_REWIND_OLD_SESSION_MAX_AGE_MS", async () => {
    const pruneRepo = await createTempRepo();
    const previous = process.env[OLD_SESSION_MAX_AGE_ENV];
    try {
      const currentSid = "22222222-2222-4222-8222-222222222222";
      const oldSid = "77777777-7777-4777-8777-777777777777";
      const ref = `resume-${oldSid}-${Date.now() - 1000}`;
      await git(`update-ref refs/pi-checkpoints/${ref} HEAD`, pruneRepo);

      process.env[OLD_SESSION_MAX_AGE_ENV] = "0";
      const pruned = await pruneOldSessions(pruneRepo, currentSid);
      assertEqual(pruned, 1, "env override prunes recent session");
    } finally {
      if (previous === undefined) delete process.env[OLD_SESSION_MAX_AGE_ENV];
      else process.env[OLD_SESSION_MAX_AGE_ENV] = previous;
      await cleanupRepo(pruneRepo);
    }
  });

  await test("resolveOldSessionMaxAgeMs validates the environment override", async () => {
    assertEqual(resolveOldSessionMaxAgeMs({}), DEFAULT_OLD_SESSION_MAX_AGE_MS, "default");
    assertEqual(resolveOldSessionMaxAgeMs({ [OLD_SESSION_MAX_AGE_ENV]: "60000" }), 60000, "env override");
    assertEqual(resolveOldSessionMaxAgeMs({ [OLD_SESSION_MAX_AGE_ENV]: "0" }), 0, "zero allowed");
    assertEqual(
      resolveOldSessionMaxAgeMs({ [OLD_SESSION_MAX_AGE_ENV]: "nope" }),
      DEFAULT_OLD_SESSION_MAX_AGE_MS,
      "invalid falls back",
    );
    assertEqual(
      resolveOldSessionMaxAgeMs({ [OLD_SESSION_MAX_AGE_ENV]: "-1" }),
      DEFAULT_OLD_SESSION_MAX_AGE_MS,
      "negative falls back",
    );
  });

  // ------ findClosestCheckpoint ------

  console.log("\nfindClosestCheckpoint:");

  await test("finds checkpoint before target", async () => {
    const cps: CheckpointData[] = [
      { id: "a", timestamp: 100 } as CheckpointData,
      { id: "b", timestamp: 200 } as CheckpointData,
      { id: "c", timestamp: 300 } as CheckpointData,
    ];
    const result = findClosestCheckpoint(cps, 250);
    assertEqual(result?.id, "b", "b is closest before 250");
  });

  await test("returns undefined for empty array", async () => {
    const result = findClosestCheckpoint([], 100);
    assertEqual(result, undefined, "empty");
  });

  // ------ Branch safety ------

  await test("restore blocks cross-branch restore", async () => {
    const branchRepo = await createTempRepo();
    try {
      // Create checkpoint on main
      const cp = await createCheckpoint({
        root: branchRepo,
        id: `branch-test-${Date.now()}`,
        sessionId: "branch-test",
        trigger: "tool",
        turnIndex: 0,
        description: "on main",
      });

      // Create and switch to feature branch
      await git("checkout -b feature", branchRepo);
      await writeFile(join(branchRepo, "feature.txt"), "feature content");
      await git("add .", branchRepo);
      await git('commit -m "feature commit"', branchRepo);

      // Try to restore main checkpoint while on feature — should throw
      let threw = false;
      try {
        await restoreCheckpoint(branchRepo, cp);
      } catch (e: any) {
        threw = true;
        assert(e.message.includes("Branch mismatch"), `expected branch mismatch error, got: ${e.message}`);
      }
      assert(threw, "should have thrown on cross-branch restore");
    } finally {
      await rm(branchRepo, { recursive: true, force: true }).catch(() => {});
    }
  });

  // ------ Cleanup ------

  await cleanupRepo(repo);

  // ------ Summary ------

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (errors.length > 0) {
    console.log("Failures:");
    errors.forEach((e) => console.log(e));
  }
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
