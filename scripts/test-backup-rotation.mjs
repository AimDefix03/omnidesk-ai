import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("ops/rotate-backups.mjs");
const root = await realpath(await mkdtemp(join(tmpdir(), "omnidesk-rotation-")));
const now = Date.now();

function name(daysAgo, suffix) {
  const date = new Date(now - daysAgo * 86400000);
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `backup-${stamp}-${suffix}.dump`;
}

function run(dir, ...args) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, BACKUP_DIR: dir },
  });
}

try {
  const dir = join(root, "archives");
  await mkdir(dir, { mode: 0o700 });
  const old = name(31, "ABCDEFGH");
  const recent = name(2, "IJKLMNOP");
  const invalidDate = "backup-20260230T000000Z-QRSTUVWX.dump";
  for (const file of [old, recent, invalidDate, "notes.txt"]) {
    await writeFile(join(dir, file), "synthetic", { mode: 0o600 });
  }
  await symlink(join(dir, old), join(dir, name(40, "SYMLINK")));

  const preview = run(dir);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout), {
    mode: "preview", retentionDays: 30, validArchiveCount: 2,
    expiredArchiveCount: 1, deletedArchiveCount: 0, newestPreserved: false,
  });
  assert.equal((await readdir(dir)).length, 5);

  const executed = run(dir, "--execute");
  assert.equal(executed.status, 0, executed.stderr);
  assert.equal(JSON.parse(executed.stdout).deletedArchiveCount, 1);
  assert.deepEqual((await readdir(dir)).sort(), [invalidDate, recent, "notes.txt", name(40, "SYMLINK")].sort());

  const allOld = join(root, "all-old");
  await mkdir(allOld, { mode: 0o700 });
  const older = name(50, "AAAAAAAA");
  const newest = name(40, "BBBBBBBB");
  await writeFile(join(allOld, older), "synthetic", { mode: 0o600 });
  await writeFile(join(allOld, newest), "synthetic", { mode: 0o600 });
  const preserved = run(allOld, "--execute");
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.equal(JSON.parse(preserved.stdout).newestPreserved, true);
  assert.deepEqual(await readdir(allOld), [newest]);

  assert.equal(run("relative", "--execute").status, 78);
  assert.equal(run(dir, "--unexpected").status, 78);
  await chmod(allOld, 0o755);
  assert.equal(run(allOld, "--execute").status, 78);
  await symlink(dir, join(root, "linked"));
  assert.equal(run(join(root, "linked"), "--execute").status, 78);
  console.log("Backup rotation passed: preview, expiry, newest preserved, unknown files and unsafe directories");
} finally {
  await rm(root, { recursive: true, force: true });
}
