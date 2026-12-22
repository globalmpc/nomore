import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isNegated } from "./detect.js";
import { isNotAPath, readIfPresent } from "./fs.js";
import { idf, similarity } from "./group.js";
import { normalize, tokens } from "./normalize.js";
import { Suggestion, type Group } from "./types.js";

const RULE_MATCH = 0.3; // spec › Rule check

// Bullet or sentence lines of the rules files; headings, blanks and missing files are skipped. A line "@path"
// imports another file in its place (Claude Code's CLAUDE.md imports: relative to the file, or ~/), once each.
// AGENTS.md has no imports (Codex), so callers pass imports: false and an "@x" line stays plain text.
export async function readRuleLines(paths: string[], { imports = true }: { imports?: boolean } = {}): Promise<string[]> {
  const seen = new Set<string>();
  const read = async (path: string, imported = false): Promise<string[]> => {
    if (seen.has(path)) return [];
    seen.add(path);
    const text = (await readIfPresent(path, readFile(path, "utf8")).catch((e: NodeJS.ErrnoException) => {
      // An "@word" line can be a mention rather than an import, so "not a readable path" skips it. Any other error
      // means a real file could not be read and stops the run, so a rule is never reported as new by mistake.
      if (imported && isNotAPath(e)) return undefined;
      throw e;
    })) ?? "";
    const out: string[] = [];
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      const imp = imports ? line.match(/^@(\S+)$/) : null;
      if (imp) out.push(...(await read(imp[1].startsWith("~/") ? join(homedir(), imp[1].slice(2)) : resolve(dirname(path), imp[1]), true)));
      else if (line !== "" && !line.startsWith("#")) out.push(line.replace(/^([-*]|\d+\.)\s+/, ""));
    }
    return out;
  };
  const lines: string[] = [];
  for (const p of paths) lines.push(...(await read(resolve(p))));
  return lines;
}

const template = (text: string) => {
  const t = text.trim().replace(/^(no|nope)[,.!]*\s+|^don'?t do that[,.!]*\s+/i, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
};

export function toSuggestions(groups: Group[], ruleLines: string[]): Suggestion[] {
  const ruleToks = ruleLines.map((l) => tokens(normalize(l)));
  const repToks = groups.map((g) => tokens(g.representative.norm));
  const w = idf([...ruleToks, ...repToks]);
  return groups.map((g, gi) => {
    let best = -1, bestSim = 0;
    const negated = isNegated(g.representative.text);
    ruleToks.forEach((rt, ri) => {
      if (isNegated(ruleLines[ri]) !== negated) return; // "Use npm" doesn't cover "don't use npm"
      const s = similarity(repToks[gi], rt, w);
      if (s > bestSim) [best, bestSim] = [ri, s];
    });
    const ignored = best >= 0 && bestSim >= RULE_MATCH;
    return Suggestion.parse({
      id: g.id,
      text: template(g.representative.text),
      status: ignored ? "ignored" : "new",
      ...(ignored ? { matchedRule: ruleLines[best] } : {}),
      count: g.count,
      sessions: g.sessions,
      projects: g.projects,
      days: g.days,
      score: g.score,
      lastSeen: g.lastSeen,
      examples: [...new Set(g.members.map((m) => m.text.trim()))].slice(0, 3),
      signals: g.signals,
    });
  });
}
