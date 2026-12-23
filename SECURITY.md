# Security

## What nomore reads

- Claude Code transcripts: `<config>/projects/*/*.jsonl`, where `<config>` is `$CLAUDE_CONFIG_DIR` or `~/.claude`.
- `CLAUDE.md` files: `<config>/CLAUDE.md`, and `<project>/CLAUDE.md` with `--project`.

## What nomore writes

- Nothing, unless you run `--apply` and answer yes (or edit) for a rule. Then only:
  - the chosen `CLAUDE.md` (`<project>/CLAUDE.md` with `--project`, else `<config>/CLAUDE.md`), atomically, never
    removing or changing existing lines;
  - `<config>/nomore/adopted.json`, a log of the rules you adopted. It is locked and read first: if that fails, no
    rule is added, so a rule is not added without its log entry unless writing the log itself then fails (which is
    reported with exit code 1);
  - while writing either file, a lock file `.<name>.nomore.lock` beside it, holding a random token and removed
    when the write ends, so two runs never drop each other's rules. nomore removes only a lock that holds its own
    token, and never follows or reads through a lock that was replaced.
- A `CLAUDE.md` that is a symlink to a file that does not exist is refused with an error, so the link is never
  replaced by a file.

The lock only coordinates nomore runs. It is not a defence against another program that can write to the same
directory: such a program can already change `CLAUDE.md` itself. Deleting a lock file by hand while nomore is
writing is unsupported; delete one only when no nomore is running, as the error message says.

## Network

None. nomore makes no network requests. Transcript text is shown only in your terminal; `--card` output has no quotes
or file paths.

## Reporting a problem

Please open a GitHub issue, or for anything sensitive, contact the maintainers privately before posting details.
