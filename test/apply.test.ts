import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { adoptRules, applyRules, recordAdoption, withLock } from "../src/apply.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "nomore-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const read = (f: string) => readFileSync(f, "utf8");

describe("applyRules", () => {
  it("creates the file and heading, and never adds a rule twice", async () => {
    const f = join(tmp(), "CLAUDE.md");
    expect(await applyRules(f, ["Use pnpm"])).toEqual({ added: ["Use pnpm"], skipped: [] });
    expect(await applyRules(f, ["Use pnpm"])).toEqual({ added: [], skipped: ["Use pnpm"] });
    expect(read(f)).toBe("## nomore rules\n\n- Use pnpm\n");
  });

  it("keeps existing content byte for byte, even without a final newline", async () => {
    const f = join(tmp(), "CLAUDE.md");
    writeFileSync(f, "# Mine\n- old");
    await applyRules(f, ["Use pnpm"]);
    expect(read(f)).toBe("# Mine\n- old\n\n## nomore rules\n\n- Use pnpm\n");
  });

  it("adds to the end of an existing nomore section, before the next section", async () => {
    const f = join(tmp(), "CLAUDE.md");
    writeFileSync(f, "## nomore rules\n\n- A\n\n## Other\n- x\n");
    await applyRules(f, ["B"]);
    expect(read(f)).toBe("## nomore rules\n\n- A\n- B\n\n## Other\n- x\n");
  });

  it("skips a rule already written anywhere in the file, and keeps Windows line endings", async () => {
    const f = join(tmp(), "CLAUDE.md");
    writeFileSync(f, "# Mine\r\n- Use pnpm\r\n");
    expect(await applyRules(f, ["Use pnpm", "Ask before pushing"])).toEqual({ added: ["Ask before pushing"], skipped: ["Use pnpm"] });
    expect(read(f)).toBe("# Mine\r\n- Use pnpm\r\n\r\n## nomore rules\r\n\r\n- Ask before pushing\r\n");
  });
});

describe("recordAdoption", () => {
  it("appends one entry per adopted rule", async () => {
    const dir = tmp();
    await recordAdoption(dir, { groupId: "g1", text: "Use pnpm", target: "/t/CLAUDE.md" }, "2026-10-23T00:00:00Z");
    await recordAdoption(dir, { groupId: "g2", text: "Ask first", target: "/t/CLAUDE.md" }, "2026-10-23T00:00:01Z");
    const log = JSON.parse(read(join(dir, "nomore", "adopted.json")));
    expect(log).toEqual([
      { groupId: "g1", text: "Use pnpm", target: "/t/CLAUDE.md", adoptedAt: "2026-10-23T00:00:00Z" },
      { groupId: "g2", text: "Ask first", target: "/t/CLAUDE.md", adoptedAt: "2026-10-23T00:00:01Z" },
    ]);
  });
});

describe("cli --apply", () => {
  // A temporary copy of the fixture config folder, so the test writes its CLAUDE.md, not the repo's.
  const run = (args: string[], input: string, config = tmp()) => {
    cpSync("test/fixtures/projects", join(config, "projects"), { recursive: true });
    const res = spawnSync(process.execPath, [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), "src/cli.ts", ...args], {
      encoding: "utf8",
      input,
      env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    });
    return { res, config };
  };
  const first = () => {
    const { res } = run(["--json"], "");
    return JSON.parse(res.stdout).suggestions[0].text as string;
  };

  it("adds the rules you choose and records them", () => {
    const { res, config } = run(["--apply"], "y\nq\n");
    expect(res.status).toBe(0);
    expect(read(join(config, "CLAUDE.md"))).toBe(`## nomore rules\n\n- ${first()}\n`);
    expect(JSON.parse(read(join(config, "nomore", "adopted.json")))).toHaveLength(1);
    expect(res.stdout).toContain("1 rule added");
  });

  it("lets you type your own wording", () => {
    const { config } = run(["--apply"], "e\nAlways use pnpm, never npm\nq\n");
    expect(read(join(config, "CLAUDE.md"))).toBe("## nomore rules\n\n- Always use pnpm, never npm\n");
  });

  it("writes nothing when you quit or skip everything", () => {
    const { res, config } = run(["--apply"], "n\nq\n");
    expect(res.status).toBe(0);
    expect(existsSync(join(config, "CLAUDE.md"))).toBe(false);
    expect(res.stdout).toContain("No rules added");
  });

  it("adds nothing and exits 1 while another run holds the adoption log", () => {
    const config = tmp();
    mkdirSync(join(config, "nomore"));
    writeFileSync(join(config, "nomore", ".adopted.json.nomore.lock"), "other run");
    const { res } = run(["--apply"], "y\nq\n", config);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("the adoption log isn't available");
    expect(res.stderr).toContain("No rules were added.");
    expect(existsSync(join(config, "CLAUDE.md"))).toBe(false);
  }, 30_000); // the run waits its full 10 seconds

  it("can't be combined with --json or --card", () => {
    expect(run(["--apply", "--json"], "").res.status).not.toBe(0);
  });
});

describe.skipIf(process.platform === "win32")("file permissions", () => {
  it("keeps a private CLAUDE.md private and creates the adoption log owner-only", async () => {
    const { chmodSync, statSync } = await import("node:fs");
    const dir = tmp();
    const f = join(dir, "CLAUDE.md");
    writeFileSync(f, "# Mine\n");
    chmodSync(f, 0o600);
    await applyRules(f, ["Use pnpm"]);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    await recordAdoption(dir, { groupId: "g", text: "Use pnpm", target: f }, "2026-10-24T00:00:00Z");
    expect(statSync(join(dir, "nomore", "adopted.json")).mode & 0o777).toBe(0o600);
  });
});

describe.skipIf(process.platform === "win32")("review round 2: symlinks, log mode, sub-headings", () => {
  it("doesn't follow a symlink planted at a predictable temp path", async () => {
    const { symlinkSync } = await import("node:fs");
    const dir = tmp();
    const f = join(dir, "CLAUDE.md");
    const victim = join(dir, "victim.txt");
    writeFileSync(f, "# Mine\n");
    writeFileSync(victim, "keep me");
    symlinkSync(victim, `${f}.nomore-${process.pid}.tmp`);
    await applyRules(f, ["Use pnpm"]);
    expect(read(victim)).toBe("keep me");
    expect(read(f)).toContain("- Use pnpm");
  });

  it("updates the file a CLAUDE.md symlink points to and keeps the link", async () => {
    const { symlinkSync, lstatSync } = await import("node:fs");
    const dir = tmp();
    const shared = join(dir, "shared.md");
    const link = join(dir, "CLAUDE.md");
    writeFileSync(shared, "# Shared\n");
    symlinkSync(shared, link);
    await applyRules(link, ["Use pnpm"]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(shared)).toContain("- Use pnpm");
  });

  it("makes an existing adoption log owner-only", async () => {
    const { chmodSync, mkdirSync, statSync } = await import("node:fs");
    const dir = tmp();
    mkdirSync(join(dir, "nomore"));
    writeFileSync(join(dir, "nomore", "adopted.json"), "[]\n");
    chmodSync(join(dir, "nomore", "adopted.json"), 0o644);
    await recordAdoption(dir, { groupId: "g", text: "Use pnpm", target: "/t" }, "2026-10-24T00:00:00Z");
    expect(statSync(join(dir, "nomore", "adopted.json")).mode & 0o777).toBe(0o600);
  });
});

describe("applyRules: any heading level ends the section", () => {
  it("inserts before a ### subsection", async () => {
    const f = join(tmp(), "CLAUDE.md");
    writeFileSync(f, "## nomore rules\n\n- A\n\n### Sub\n- x\n");
    await applyRules(f, ["B"]);
    expect(read(f)).toBe("## nomore rules\n\n- A\n- B\n\n### Sub\n- x\n");
  });
});

describe("concurrent runs (issue #9)", () => {
  const bullets = (text: string) => text.split("\n").filter((l) => l.startsWith("- "));

  it("keeps every rule when several runs write the same file at once", async () => {
    const f = join(tmp(), "CLAUDE.md");
    writeFileSync(f, "# Project\n");
    await Promise.all(["Rule A", "Rule B", "Rule C", "Rule D", "Rule E"].map((r) => applyRules(f, [r])));
    expect(bullets(read(f)).sort()).toEqual(["- Rule A", "- Rule B", "- Rule C", "- Rule D", "- Rule E"]);
  });

  it("adds a rule once when two runs adopt the same rule at once", async () => {
    const f = join(tmp(), "CLAUDE.md");
    const results = await Promise.all([applyRules(f, ["Same rule"]), applyRules(f, ["Same rule"])]);
    expect(bullets(read(f))).toEqual(["- Same rule"]);
    expect(results.map((r) => r.added.length).sort()).toEqual([0, 1]);
  });

  it.skipIf(process.platform === "win32")("shares one lock between a symlink and the file it points to", async () => {
    const d = tmp();
    const real = join(d, "real.md");
    const link = join(d, "CLAUDE.md");
    writeFileSync(real, "");
    symlinkSync(real, link);
    await Promise.all([applyRules(link, ["Rule A"]), applyRules(real, ["Rule B"])]);
    expect(bullets(read(real)).sort()).toEqual(["- Rule A", "- Rule B"]);
  });

  it("removes its lock after a failed write", async () => {
    const d = tmp();
    const locks = () => readdirSync(d).filter((f) => f.includes(".nomore"));
    await expect(withLock(join(d, "CLAUDE.md"), async () => {
      expect(locks()).toEqual([".CLAUDE.md.nomore.lock"]);
      throw new Error("disk full");
    })).rejects.toThrow("disk full");
    expect(locks()).toEqual([]);
  });

  it("waits for a lock it did not create, then names it instead of deleting it", async () => {
    const d = realpathSync(tmp()); // the lock is named after the real path (/var is /private/var on macOS)
    const f = join(d, "CLAUDE.md");
    const lock = join(d, ".CLAUDE.md.nomore.lock");
    writeFileSync(f, "# Project\n");
    writeFileSync(lock, "");
    await expect(applyRules(f, ["Rule A"], 100)).rejects.toThrow(`another nomore run is writing it (lock file ${lock}`);
    expect(existsSync(lock)).toBe(true);
    expect(read(f)).toBe("# Project\n");
  });

  it.skipIf(process.platform === "win32")("follows a symlink pointed elsewhere while it waited, and takes that file's lock", async () => {
    const d = realpathSync(tmp());
    const [a, b, link] = [join(d, "a.md"), join(d, "b.md"), join(d, "CLAUDE.md")];
    writeFileSync(a, "");
    writeFileSync(b, "");
    symlinkSync(a, link);
    const lockA = join(d, ".a.md.nomore.lock");
    const lockB = join(d, ".b.md.nomore.lock");
    writeFileSync(lockA, "other run");
    const run = applyRules(link, ["Rule A"], 1500); // room for a slow runner before the link moves
    await new Promise((r) => setTimeout(r, 100)); // the run now waits on a.md's lock
    writeFileSync(lockB, "other run"); // held before the link moves, so the run can only find b.md locked
    symlinkSync(b, join(d, "next"));
    renameSync(join(d, "next"), link);
    rmSync(lockA);
    await expect(run).rejects.toThrow(`lock file ${lockB}`);
    expect(read(b)).toBe("");
    expect(read(a)).toBe("");
  });

  it("leaves a lock another run made after its own was removed", async () => {
    const d = tmp();
    const f = join(d, "CLAUDE.md");
    const result = await withLock(f, async (target) => {
      const lock = join(dirname(target), ".CLAUDE.md.nomore.lock");
      rmSync(lock);
      writeFileSync(lock, "other run");
      return "done";
    });
    expect(result).toBe("done");
    expect(read(join(realpathSync(d), ".CLAUDE.md.nomore.lock"))).toBe("other run");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports a lock it could not remove as a warning, not as a failed write", async () => {
    const d = tmp();
    const f = join(d, "CLAUDE.md");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const result = await withLock(f, async (target) => {
        chmodSync(dirname(target), 0o500); // the lock can no longer be removed from its directory
        return "done";
      });
      expect(result).toBe("done");
      expect(String(warn.mock.calls[0]?.[0])).toContain(".CLAUDE.md.nomore.lock");
    } finally {
      chmodSync(d, 0o700);
      warn.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("leaves a lock replaced by a symlink alone, even one leading to the original lock", async () => {
    const d = realpathSync(tmp());
    const lock = join(d, ".CLAUDE.md.nomore.lock");
    const moved = join(d, "moved");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      // Read through the link, the inode and the token are both this run's own, so only not following it keeps the link.
      expect(await withLock(join(d, "CLAUDE.md"), async () => (renameSync(lock, moved), symlinkSync(moved, lock), "done"))).toBe("done");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(lstatSync(lock).isSymbolicLink()).toBe(true);
    expect(existsSync(moved)).toBe(true);
  });

  // withLock reads the clock once at the start, and again only when a lock stopped it.
  const untilWaiting = async (clock: { mock: { calls: unknown[] } }) => {
    while (clock.mock.calls.length < 2) await new Promise((r) => setTimeout(r, 5));
  };

  it("does not write after its deadline, even if the lock is free again when it wakes up", async () => {
    const d = realpathSync(tmp());
    const f = join(d, "CLAUDE.md");
    const lock = join(d, ".CLAUDE.md.nomore.lock");
    writeFileSync(lock, "other run");
    const start = Date.now();
    const late = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const failed = expect(applyRules(f, ["Rule A"], 60_000)).rejects.toThrow(`lock file ${lock}`);
      await untilWaiting(late);
      late.mockReturnValue(start + 120_000); // as if the process had been suspended
      rmSync(lock);
      await failed;
    } finally {
      late.mockRestore();
    }
    expect(existsSync(f)).toBe(false);
  });

  it("does not write when its deadline passes between taking the lock and the write", async () => {
    const d = realpathSync(tmp());
    const lock = join(d, ".CLAUDE.md.nomore.lock");
    writeFileSync(lock, "other run");
    const start = Date.now();
    // On time until this run holds the lock itself, late from then on.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (existsSync(lock) && read(lock) !== "other run" ? start + 120_000 : start));
    const work = vi.fn(async () => "written");
    try {
      const failed = expect(withLock(join(d, "CLAUDE.md"), work, 60_000)).rejects.toThrow(`lock file ${lock}`);
      await untilWaiting(clock);
      rmSync(lock);
      await failed;
    } finally {
      clock.mockRestore();
    }
    expect(work).not.toHaveBeenCalled();
    expect(existsSync(lock)).toBe(false);
  });

  it("logs a rule once when two suggestions are edited to the same text", async () => {
    const d = realpathSync(tmp());
    const f = join(d, "CLAUDE.md");
    await adoptRules(f, d, [{ groupId: "g1", text: "Rule A" }, { groupId: "g2", text: " Rule A " }], "2026-01-01T00:00:00Z");
    expect(bullets(read(f))).toEqual(["- Rule A"]);
    expect(JSON.parse(read(join(d, "nomore", "adopted.json")))).toEqual([{ groupId: "g1", text: "Rule A", target: f, adoptedAt: "2026-01-01T00:00:00Z" }]);
  });

  it("adds no rule while another run holds the adoption log, then adds and logs every rule", async () => {
    const d = realpathSync(tmp());
    const f = join(d, "CLAUDE.md");
    const lock = join(d, "nomore", ".adopted.json.nomore.lock");
    const chosen = [{ groupId: "g1", text: "Rule A" }, { groupId: "g2", text: " Rule B " }];
    mkdirSync(join(d, "nomore"));
    writeFileSync(lock, "other run");
    await expect(adoptRules(f, d, chosen, "2026-01-01T00:00:00Z", 60)).rejects.toThrow(`the adoption log isn't available: another nomore run is writing it (lock file ${lock}`);
    expect(existsSync(f)).toBe(false);
    rmSync(lock);
    await adoptRules(f, d, chosen, "2026-01-01T00:00:00Z", 60);
    expect(bullets(read(f))).toEqual(["- Rule A", "- Rule B"]);
    expect(JSON.parse(read(join(d, "nomore", "adopted.json"))).map((e: { text: string }) => e.text)).toEqual(["Rule A", "Rule B"]);
  });

  it("creates nothing when every rule is already there", async () => {
    const d = realpathSync(tmp());
    const f = join(d, "CLAUDE.md");
    writeFileSync(f, "- Rule A\n");
    writeFileSync(join(d, ".CLAUDE.md.nomore.lock"), "other run"); // not waited for: there is nothing to write
    const chosen = [{ groupId: "g1", text: "Rule A" }];
    expect(await adoptRules(f, d, chosen, "2026-01-01T00:00:00Z", 60)).toEqual({ added: [], skipped: ["Rule A"] });
    expect(await applyRules(f, ["Rule A"], 60)).toEqual({ added: [], skipped: ["Rule A"] });
    expect(readdirSync(d).sort()).toEqual([".CLAUDE.md.nomore.lock", "CLAUDE.md"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("skips rules already there in folders it can't write to", async () => {
    const d = realpathSync(tmp());
    const f = join(d, "CLAUDE.md");
    writeFileSync(f, "- Rule A\n");
    chmodSync(d, 0o555);
    try {
      expect(await adoptRules(f, d, [{ groupId: "g1", text: "Rule A" }], "2026-01-01T00:00:00Z")).toEqual({ added: [], skipped: ["Rule A"] });
      await expect(adoptRules(f, d, [{ groupId: "g2", text: "Rule B" }], "2026-01-01T00:00:00Z")).rejects.toThrow("EACCES");
    } finally {
      chmodSync(d, 0o755);
    }
  });

  it("reports a log write that fails after the rules were added", async () => {
    const d = realpathSync(tmp());
    const f = join(d, "CLAUDE.md");
    const unwritable = { toJSON: () => { throw new Error("no space left"); } } as unknown as string; // fails only while the log is written
    const result = await adoptRules(f, d, [{ groupId: unwritable, text: "Rule A" }], "2026-01-01T00:00:00Z");
    expect(result).toMatchObject({ added: ["Rule A"], logError: { message: "no space left" } });
    expect(bullets(read(f))).toEqual(["- Rule A"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("removes its lock under a umask that leaves the owner no read access", async () => {
    const d = tmp();
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const previous = process.umask(0o477); // 0o600 would become write-only 0o200
    try {
      expect(await withLock(join(d, "CLAUDE.md"), async () => "done")).toBe("done");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      process.umask(previous);
      warn.mockRestore();
    }
    expect(readdirSync(realpathSync(d)).filter((f) => f.includes(".nomore"))).toEqual([]);
  });

  it("leaves a lock rewritten in place by another run, even with the same inode", async () => {
    const d = tmp();
    const result = await withLock(join(d, "CLAUDE.md"), async (target) => {
      writeFileSync(join(dirname(target), ".CLAUDE.md.nomore.lock"), "other run"); // same inode, other token
      return "done";
    });
    expect(result).toBe("done");
    expect(read(join(realpathSync(d), ".CLAUDE.md.nomore.lock"))).toBe("other run");
  });

  it("removes its lock where an empty file reports a placeholder inode until data is written", async () => {
    const d = tmp();
    const probe = await open(join(d, "probe"), "w");
    const fileHandle = Object.getPrototypeOf(probe);
    const real = (await probe.stat()) as Stats;
    await probe.close();
    const placeholder = vi.spyOn(fileHandle, "stat").mockResolvedValueOnce({ ...real, ino: Number.MAX_SAFE_INTEGER });
    try {
      expect(await withLock(join(d, "CLAUDE.md"), async () => "done")).toBe("done");
    } finally {
      placeholder.mockRestore();
    }
    expect(readdirSync(realpathSync(d)).filter((f) => f.includes(".nomore"))).toEqual([]);
  });

  it("removes the lock it created when writing its token fails", async () => {
    const d = tmp();
    const probe = await open(join(d, "probe"), "w");
    const fileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const failing = vi.spyOn(fileHandle, "writeFile").mockRejectedValueOnce(Object.assign(new Error("no space left"), { code: "ENOSPC" }));
    try {
      await expect(applyRules(join(d, "CLAUDE.md"), ["Rule A"])).rejects.toMatchObject({ code: "ENOSPC" });
    } finally {
      failing.mockRestore();
    }
    expect(existsSync(join(realpathSync(d), ".CLAUDE.md.nomore.lock"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a symlink to a file that does not exist, and writes nothing", async () => {
    const d = tmp();
    for (const dir of ["project", "shared", join("shared", "subdir")]) mkdirSync(join(d, dir));
    writeFileSync(join(d, "project", "rules.md"), "unrelated\n");
    symlinkSync(join(d, "shared", "subdir"), join(d, "project", "alias"));
    const link = join(d, "project", "CLAUDE.md");
    symlinkSync("alias/../rules.md", link); // the system reads this as shared/rules.md, which does not exist
    await expect(applyRules(link, ["Rule A"])).rejects.toThrow("is a symlink to a file that does not exist");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(join(d, "project", "rules.md"))).toBe("unrelated\n");
    expect(existsSync(join(d, "shared", "rules.md"))).toBe(false);
    expect(readdirSync(join(d, "project")).filter((f) => f.includes(".nomore"))).toEqual([]);
  });

  it("records every adoption when several runs log at once", async () => {
    const d = tmp();
    await Promise.all([1, 2, 3, 4, 5].map((n) => recordAdoption(d, { groupId: `g${n}`, text: `Rule ${n}`, target: "CLAUDE.md" }, "2026-01-01T00:00:00.000Z")));
    const log = JSON.parse(readFileSync(join(d, "nomore", "adopted.json"), "utf8"));
    expect(log.map((e: { groupId: string }) => e.groupId).sort()).toEqual(["g1", "g2", "g3", "g4", "g5"]);
  });
});
