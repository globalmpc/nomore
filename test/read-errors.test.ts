import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listRollouts } from "../src/codex.js";
import { runPipeline } from "../src/pipeline.js";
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
    { agent: "claude", file: "imported.md" },
    { agent: "codex", file: "AGENTS.md" },
    { agent: "codex", file: "AGENTS.override.md" },
  ] as const)("rejects a directory in place of $file", async ({ agent, file }) => {
    mkdirSync(sessionRoot(home, agent));
    if (file === "imported.md") writeFileSync(join(home, "CLAUDE.md"), "@missing.md\n@imported.md\n");
    if (file === "AGENTS.override.md") writeFileSync(join(home, "AGENTS.md"), "A synthetic fallback rule.\n");
    const path = join(home, file);
    mkdirSync(path);

    const report = () => runPipeline({ configDir: home, days: 30, nowMs: Date.now(), agent });
    await expect(report()).rejects.toMatchObject({ code: "EISDIR", path });
    if (file === "imported.md" || file === "AGENTS.override.md") expectFailure(run(agent), path, "it is a folder");

    rmSync(path, { recursive: true });
    await expect(report()).resolves.toMatchObject({ scannedSessions: 0 });
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("permission errors", () => {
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
});
