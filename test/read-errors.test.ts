import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listRollouts } from "../src/codex.js";
import { runPipeline } from "../src/pipeline.js";
import { readRuleLines } from "../src/rules.js";
import { listSessionFiles } from "../src/sessions.js";

type Agent = "claude" | "codex";
const agents = ["claude", "codex"] as const;
const sessionRoot = (config: string, agent: Agent) => join(config, agent === "claude" ? "projects" : "sessions");
const list = (config: string, agent: Agent) => (agent === "claude" ? listSessionFiles : listRollouts)(config, { sinceMs: 0 });

describe("input read failures", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "nomore-read-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const run = (agent: Agent, config = home) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--agent", agent, "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, CODEX_HOME: config },
    });

  const expectFailure = (result: ReturnType<typeof run>, path: string, reason: string) => {
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("nomore: Couldn't read " + path + ": " + reason + "\n");
  };

  it.each(agents)("rejects a regular file in place of the %s session root", async (agent) => {
    const path = sessionRoot(home, agent);
    writeFileSync(path, "synthetic input");
    await expect(list(home, agent)).rejects.toMatchObject({ code: "ENOTDIR", path });
  });

  it.each([
    { agent: "claude", file: "CLAUDE.md" },
    { agent: "codex", file: "AGENTS.md" },
    { agent: "codex", file: "AGENTS.override.md" },
  ] as const)("rejects a directory in place of $file", async ({ agent, file }) => {
    mkdirSync(sessionRoot(home, agent));
    if (file === "AGENTS.override.md") writeFileSync(join(home, "AGENTS.md"), "A synthetic fallback rule.\n");
    const path = join(home, file);
    mkdirSync(path);

    const report = () => runPipeline({ configDir: home, days: 30, nowMs: Date.now(), agent });
    await expect(report()).rejects.toMatchObject({ code: "EISDIR", path });
    if (file === "AGENTS.override.md") expectFailure(run(agent), path, "it is a folder");

    rmSync(path, { recursive: true });
    await expect(report()).resolves.toMatchObject({ scannedSessions: 0 });
  });

  // "@word" can be a mention, so an import line that is not a readable file path is skipped, not fatal: a folder,
  // a path through a file, a name too long for the file system, or a symlink loop.
  it("skips an import line that is not a readable file path", async () => {
    mkdirSync(sessionRoot(home, "claude"));
    mkdirSync(join(home, "docs"));
    writeFileSync(join(home, "notes"), "A synthetic note.\n");
    const lines = ["@missing.md", "@docs", "@notes/child", `@${"a".repeat(300)}`];
    if (process.platform !== "win32") {
      symlinkSync("loop", join(home, "loop"));
      lines.push("@loop");
    }
    writeFileSync(join(home, "CLAUDE.md"), [...lines, "- A synthetic rule.", ""].join("\n"));

    await expect(readRuleLines([join(home, "CLAUDE.md")])).resolves.toEqual(["A synthetic rule."]);
    const result = run("claude");
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("permission errors", () => {
    it("rejects an imported rules file that exists but cannot be read", async () => {
      mkdirSync(sessionRoot(home, "claude"));
      const path = join(home, "imported.md");
      writeFileSync(join(home, "CLAUDE.md"), "@imported.md\n");
      writeFileSync(path, "- A synthetic rule.\n");
      chmodSync(path, 0o000);
      try {
        expectFailure(run("claude"), path, "permission denied");
      } finally {
        chmodSync(path, 0o600);
      }
    });

    it.each(agents)("rejects an unreadable %s session root or child", async (agent) => {
      const root = sessionRoot(home, agent);
      const child = join(root, "fixture");
      mkdirSync(child, { recursive: true });

      for (const path of [root, child]) {
        chmodSync(path, 0o000);
        try {
          await expect(list(home, agent)).rejects.toMatchObject({ code: "EACCES", path });
        } finally {
          chmodSync(path, 0o700);
        }
      }

      await expect(list(home, agent)).resolves.toEqual([]);
    });

    it.each(agents)("does not mistake an inaccessible %s session root for a missing one", (agent) => {
      const config = join(home, "locked");
      const root = sessionRoot(config, agent);
      mkdirSync(root, { recursive: true });
      chmodSync(config, 0o000);
      try {
        expectFailure(run(agent, config), root, "permission denied");
      } finally {
        chmodSync(config, 0o700);
      }
    });
  });

  it.skipIf(process.platform === "win32")("still discovers symlinked Claude projects alongside unrelated files", async () => {
    const root = sessionRoot(home, "claude");
    const project = join(home, "synthetic-project");
    mkdirSync(root);
    mkdirSync(project);
    writeFileSync(join(root, ".DS_Store"), "synthetic input");
    writeFileSync(join(project, "fixture.jsonl"), "");
    symlinkSync(project, join(root, "linked-project"), "dir");

    await expect(list(home, "claude")).resolves.toEqual([join(root, "linked-project", "fixture.jsonl")]);
  });

  it.skipIf(process.platform === "win32")("skips broken project links: a loop, a path through a file, a missing target", async () => {
    const root = sessionRoot(home, "claude");
    const project = join(home, "synthetic-project");
    mkdirSync(root);
    mkdirSync(project);
    writeFileSync(join(home, "plain-file"), "synthetic input");
    writeFileSync(join(project, "fixture.jsonl"), "");
    symlinkSync(project, join(root, "linked-project"), "dir");
    symlinkSync("loop", join(root, "loop"));
    symlinkSync(join(home, "plain-file", "child"), join(root, "through-a-file"));
    symlinkSync(join(home, "missing"), join(root, "missing-target"));

    await expect(list(home, "claude")).resolves.toEqual([join(root, "linked-project", "fixture.jsonl")]);
    const result = run("claude");
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });
});
