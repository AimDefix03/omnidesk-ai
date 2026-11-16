import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { join, isAbsolute, resolve } from "node:path";

const days = 30;
const retentionMs = days * 24 * 60 * 60 * 1000;
const execute = process.argv.length === 3 && process.argv[2] === "--execute";

function fail(message) {
  console.error(`Backup rotation preflight failed: ${message}`);
  process.exitCode = 78;
}

function archiveTime(name) {
  const match = /^backup-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[A-Za-z0-9]{8}\.dump$/.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const time = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
  const stamp = new Date(time).toISOString().replace(/[-:]/g, "").replace(/\.000/, "");
  return stamp === `${year}${month}${day}T${hour}${minute}${second}Z` ? time : null;
}

if (process.argv.length > 3 || (process.argv.length === 3 && !execute)) {
  fail("use no argument for preview or --execute to delete expired archives");
} else {
  const dir = process.env.BACKUP_DIR;
  if (!dir || !isAbsolute(dir)) {
    fail("BACKUP_DIR must be an absolute directory");
  } else {
    try {
      const directory = await lstat(dir);
      if (!directory.isDirectory() || (await realpath(dir)) !== resolve(dir)) {
        throw new Error("BACKUP_DIR must be a real directory without symlink components");
      }
      if ((directory.mode & 0o777) !== 0o700 || directory.uid !== process.getuid()) {
        throw new Error("BACKUP_DIR must have mode 0700 and belong to the current user");
      }

      const archives = [];
      for (const name of await readdir(dir)) {
        const time = archiveTime(name);
        if (time === null) continue;
        const path = join(dir, name);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) continue;
        archives.push({ path, time, ino: stat.ino, dev: stat.dev });
      }

      archives.sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));
      const cutoff = Date.now() - retentionMs;
      const expired = archives.slice(1).filter((archive) => archive.time < cutoff);
      if (execute) {
        for (const archive of expired) {
          const stat = await lstat(archive.path);
          if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.ino !== archive.ino || stat.dev !== archive.dev) {
            throw new Error("archive changed during rotation");
          }
          await unlink(archive.path);
        }
      }
      console.log(JSON.stringify({ mode: execute ? "execute" : "preview", retentionDays: days, validArchiveCount: archives.length, expiredArchiveCount: expired.length, deletedArchiveCount: execute ? expired.length : 0, newestPreserved: archives.length > 0 && archives[0].time < cutoff }));
    } catch (error) {
      fail(error.message);
    }
  }
}
