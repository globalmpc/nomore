import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const HEADING = "## nomore rules";

// Writes `target`, the file withLock resolved and locked, so a symlinked CLAUDE.md is written at its real file and
// never at a file the link was pointed to later. The temp file has a random name and is created exclusively, so
// nothing planted next to the target can redirect the write. An existing file keeps its exact permissions; a new
// one gets `newMode` narrowed by the umask; `forceMode` always applies (the adoption log is owner-only).
const writeAtomic = async (target: string, text: string, opts: { newMode?: number; forceMode?: number } = {}) => {
  await mkdir(dirname(target), { recursive: true });
  const existing = await stat(target).then((st) => st.mode & 0o777, () => undefined);
  const mode = opts.forceMode ?? existing ?? opts.newMode ?? 0o666;
  const tmp = join(dirname(target), `.${basename(target)}.nomore-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, text, { mode, flag: "wx" });
    if (opts.forceMode !== undefined || existing !== undefined) await chmod(tmp, mode); // the umask may have narrowed it
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {}); // the first error is the one to report
    throw e;
  }
};

// Two nomore runs that read the same file before either writes would each drop the other's rule (issue #9). One
// lock per real file (symlinks resolved, so aliases share it) covers the whole read, change and rename, and `work`
// gets that resolved file to read and write. The lock is created exclusively and holds a random token; nomore
// removes only the lock it created (same file, same token), so a lock left by a killed run, or made by another run,
// is reported with its path instead of being guessed stale. The lock coordinates nomore runs; it is not a security
// boundary against other programs that can write to the same directory (see SECURITY.md).
export const LOCK_WAIT_MS = 10_000;

type Errno = NodeJS.ErrnoException;
type OwnLock = { dev: number; ino: number; token: string | null };

// The file a write to `path` lands in. A missing file is created in its real directory. A symlink to a file that
// does not exist is refused: writing would replace the link with a file. Any other error is reported.
async function resolveTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e) {
    if ((e as Errno).code !== "ENOENT") throw e;
  }
  const link = await lstat(path).catch((e: Errno) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (link?.isSymbolicLink()) throw new Error(`${path} is a symlink to a file that does not exist; create that file first`);
  const dir = await realpath(dirname(path)).catch((e: Errno) => {
    if (e.code === "ENOENT") return dirname(path);
    throw e;
  });
  return join(dir, basename(path));
}

// Creates the lock exclusively. If anything after the create fails, the lock just created is removed (or, if it
// can't be identified, named in a warning) before the error is passed on.
async function createLock(lock: string, token: string): Promise<OwnLock> {
  const handle = await open(lock, "wx", 0o600);
  let own: OwnLock | undefined;
  // Some file systems (FAT) give an empty file a placeholder inode number and the real one once data is written,
  // so the lock is identified again after its token is in it.
  const identify = async (): Promise<OwnLock> => {
    const { dev, ino } = await handle.stat();
    return { dev, ino, token: null };
  };
  try {
    own = await identify();
    // The umask can narrow the mode to write-only, and then the release check could not read the token back.
    // A volume that cannot store modes (FAT on Linux) refuses the change, and its files are readable anyway.
    await handle.chmod(0o600).catch((e: Errno) => {
      if (!["EPERM", "ENOTSUP", "EINVAL"].includes(e.code ?? "")) throw e;
    });
    await handle.writeFile(token);
    own = await identify();
    await handle.close();
    return { ...own, token };
  } catch (e) {
    if (own) own = await identify().catch(() => own); // the token may be partly written
    await handle.close().catch(() => {}); // already closed is fine
    if (own) await releaseOrWarn(lock, own);
    else warnLockLeft(lock, e);
    throw e;
  }
}

export async function withLock<T>(path: string, work: (target: string) => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const deadline = Date.now() + waitMs;
  let contended: string | undefined; // the lock that stopped the last try
  // Checked before every retry and again right before the work, so a run that waited never starts to write late.
  const checkDeadline = () => {
    if (contended !== undefined && Date.now() >= deadline) {
      throw new Error(`another nomore run is writing it (lock file ${contended}; delete it if no nomore is running)`);
    }
  };
  for (;;) {
    checkDeadline();
    const target = await resolveTarget(path);
    await mkdir(dirname(target), { recursive: true });
    const lock = join(dirname(target), `.${basename(target)}.nomore.lock`);
    let own: OwnLock;
    try {
      own = await createLock(lock, randomUUID());
    } catch (e) {
      if ((e as Errno).code !== "EEXIST") throw e;
      contended = lock;
      await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    try {
      // A symlink pointed elsewhere while this run waited: this lock guards the old file, so take the new one's.
      if ((await resolveTarget(path)) === target) {
        checkDeadline();
        return await work(target);
      }
    } finally {
      await releaseOrWarn(lock, own);
    }
    if (Date.now() >= deadline) throw new Error(`${path} kept changing while nomore waited to write it`);
  }
}

// Whether `lock` is the one this run created: lstat and a bounded no-follow read of the token, so a symlink put in
// its place is never followed and nothing large is ever read.
async function isOwnLock(lock: string, own: OwnLock): Promise<boolean> {
  const st = await lstat(lock).catch((e: Errno) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (!st?.isFile() || st.dev !== own.dev || st.ino !== own.ino) return false;
  if (own.token === null) return true;
  const handle = await open(lock, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.toString("utf8", 0, bytesRead) === own.token;
  } finally {
    await handle.close();
  }
}

// nomore never removes a lock it did not create, so between this check and the delete the lock can only change if
// someone deletes it by hand while a run holds it, which is unsupported (SECURITY.md).
async function releaseOrWarn(lock: string, own: OwnLock): Promise<void> {
  try {
    if (await isOwnLock(lock, own)) await rm(lock);
  } catch (e) {
    warnLockLeft(lock, e);
  }
}

const warnLockLeft = (lock: string, e: unknown) =>
  process.emitWarning(`nomore could not remove its lock file ${lock} (${(e as Error).message}); delete it if no nomore is running`);

const readOrEmpty = (path: string) =>
  readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return "";
    throw e;
  });

// Splits the rules into those to add and those already written as a bullet anywhere in the file.
function planRules(text: string, rules: string[]) {
  const lines = text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const present = new Set(lines.map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()));
  const added: string[] = [];
  const skipped: string[] = [];
  for (const rule of rules.map((r) => r.trim()).filter(Boolean)) {
    if (present.has(rule)) skipped.push(rule);
    else present.add(rule), added.push(rule);
  }
  return { lines, added, skipped };
}

// The result when there is nothing to write, else null. It needs no lock and creates nothing, so rules already there
// are also reported for a file or folder the user can't write to.
async function nothingToAdd(target: string, rules: string[]): Promise<{ added: string[]; skipped: string[] } | null> {
  const { added, skipped } = planRules(await readOrEmpty(target), rules);
  return added.length === 0 ? { added, skipped } : null;
}

// Spec › Machine-supported decision: chosen rules go at the end of the "## nomore rules" section; a rule already
// written as a bullet anywhere in the file is skipped; existing content and line endings are kept; atomic write.
export const applyRules = async (target: string, rules: string[], waitMs?: number) =>
  (await nothingToAdd(target, rules)) ?? withLock(target, (resolved) => applyRulesUnlocked(resolved, rules), waitMs);

async function applyRulesUnlocked(target: string, rules: string[]): Promise<{ added: string[]; skipped: string[] }> {
  const old = await readOrEmpty(target); // read again: another run may have written it before this one got the lock
  const eol = old.includes("\r\n") ? "\r\n" : "\n";
  const { lines, added, skipped } = planRules(old, rules);
  if (added.length === 0) return { added, skipped };

  const bullets = added.map((r) => `- ${r}`);
  const h = lines.findIndex((l) => l.trim() === HEADING);
  if (h < 0) {
    while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
    lines.push(...(lines.length > 0 ? [""] : []), HEADING, "", ...bullets);
  } else {
    const next = lines.findIndex((l, i) => i > h && /^#{1,6}\s/.test(l));
    let at = next < 0 ? lines.length : next;
    while (at > h + 1 && lines[at - 1].trim() === "") at--;
    lines.splice(at, 0, ...(at === h + 1 ? ["", ...bullets] : bullets));
  }
  await writeAtomic(target, lines.join(eol) + eol);
  return { added, skipped };
}

type Adoption = { groupId: string; text: string; target: string };

// Locks and reads the adoption log, then runs `work` with a function that adds entries to it.
async function withAdoptionLog<T>(configDir: string, work: (record: (entries: Adoption[], nowIso: string) => Promise<void>) => Promise<T>, waitMs?: number): Promise<T> {
  const file = join(configDir, "nomore", "adopted.json");
  return withLock(file, async (resolved) => {
    const raw = await readOrEmpty(resolved);
    let log: unknown[] = [];
    if (raw !== "") {
      try {
        log = JSON.parse(raw);
        if (!Array.isArray(log)) throw new Error("not a JSON array");
      } catch (e) {
        throw new Error(`${file} can't be read (${(e as Error).message}); fix or remove it`);
      }
    }
    return work(async (entries, nowIso) => {
      if (entries.length === 0) return;
      log.push(...entries.map((entry) => ({ ...entry, adoptedAt: nowIso })));
      await writeAtomic(resolved, JSON.stringify(log, null, 2) + "\n", { forceMode: 0o600 });
    });
  }, waitMs);
}

export const recordAdoption = (configDir: string, entry: Adoption, nowIso: string): Promise<void> =>
  withAdoptionLog(configDir, (record) => record([entry], nowIso));

// Adds the chosen rules and logs each one added. The log is locked and read before any rule is written: a rule added
// without its log entry is not logged later, because the next run finds it already present. Every run takes the log's
// lock first and the rule file's second, so two runs can't wait on each other. `logError` is set only when the rules
// were added and then writing the log failed.
export async function adoptRules(
  target: string,
  configDir: string,
  chosen: { groupId: string; text: string }[],
  nowIso: string,
  waitMs?: number,
): Promise<{ added: string[]; skipped: string[]; logError?: Error }> {
  const unchanged = await nothingToAdd(target, chosen.map((c) => c.text));
  if (unchanged) return unchanged;
  let logReady = false;
  try {
    return await withAdoptionLog(configDir, async (record) => {
      logReady = true;
      const result = await applyRules(target, chosen.map((c) => c.text), waitMs);
      const adopted = chosen
        .map((c) => ({ ...c, text: c.text.trim(), target }))
        .filter((c, i, all) => result.added.includes(c.text) && all.findIndex((o) => o.text === c.text) === i);
      try {
        await record(adopted, nowIso);
      } catch (e) {
        return { ...result, logError: e as Error };
      }
      return result;
    }, waitMs);
  } catch (e) {
    if (logReady) throw e;
    throw new Error(`the adoption log isn't available: ${(e as Error).message}`, { cause: e });
  }
}
