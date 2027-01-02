# 🌙 nightq

**A markdown work-queue CLI with a timestamped stream log and stall detection.**

[![CI](https://github.com/souta-lab/nightq/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/souta-lab/nightq/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun-black?logo=bun)](https://bun.sh)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#-design)

`nightq` manages a work queue as **plain markdown files**: no database, no server, no lock-in. The queue is a file a human can read and edit by hand; the CLI just keeps its format honest, appends a timestamped log of everything that happens, and can tell you when work has **stalled**: items are marked as in-progress, but nothing has been updated for a while.

It was built for long-running, semi-autonomous work sessions (overnight coding runs, batch jobs with a human watcher), where "the worker went quiet an hour ago" is the failure mode you actually need to catch.

## 📑 Table of Contents

- [Why](#-why)
- [Install](#-install)
- [Quick start](#-quick-start)
- [Commands](#-commands)
- [The watch command](#-the-watch-command)
- [File format](#-file-format)
- [Design](#-design)
- [Development](#-development)
- [Changelog](#-changelog)
- [License](#-license)

## 🤔 Why

- **The queue is the state.** Everything lives in two markdown files. If the worker dies, the next one reads the files and continues. Nothing is held in a process's memory.
- **The log is the proof.** Every mutation appends a `- [HH:MM] ...` line to the stream log, so a watcher can reconstruct the night minute by minute.
- **Stalls are detectable.** `nightq watch` exits non-zero when items are `DOING` but neither the queue nor the log has been updated within a threshold, which is exactly the signal a cron job or heartbeat needs.

## 📦 Install

Requires [Bun](https://bun.sh). There are no dependencies to install.

```bash
git clone https://github.com/souta-lab/nightq.git
cd nightq
bun run src/cli.ts --help
```

Optionally alias it:

```bash
alias nightq="bun run $PWD/src/cli.ts"
```

## 🚀 Quick start

```console
$ nightq init
Created QUEUE.md
Created stream-log.md

$ nightq add "Write the release notes" --note "Draft lives in docs/draft.md"
Added #1: Write the release notes

$ nightq add "Fix the flaky parser test"
Added #2: Fix the flaky parser test

$ nightq claim 1
Item 1 claimed: Write the release notes

$ nightq watch
OK: 1 item(s) in DOING, no update for 0m

$ nightq done 1 --note "Published as v0.1.0"
Item 1 done: Write the release notes

$ nightq block 2 "Waiting on CI quota"
Item 2 blocked: Fix the flaky parser test

$ nightq list
1. [DONE] Write the release notes
2. [BLOCKED] Fix the flaky parser test
— 0 todo, 0 doing, 1 done, 1 blocked
```

The resulting `QUEUE.md`:

```markdown
# Queue

The single work list. A watcher monitors this file; workers take items top-down.
One item = one deliverable. States: TODO / DOING / DONE / BLOCKED (with a reason note).

## Items

1. [DONE] Write the release notes
   - Draft lives in docs/draft.md
   - Published as v0.1.0
2. [BLOCKED] Fix the flaky parser test
   - BLOCKED: Waiting on CI quota
```

And `stream-log.md`:

```markdown
# Stream Log

- [23:41] Queue initialized
- [23:41] Item 1 added: Write the release notes
- [23:41] Item 2 added: Fix the flaky parser test
- [23:41] Item 1 claimed: Write the release notes
- [23:41] Item 1 done: Write the release notes
- [23:41] Item 2 blocked: Fix the flaky parser test — Waiting on CI quota
```

## 🛠 Commands

| Command | Description |
| --- | --- |
| `nightq init` | Create `QUEUE.md` and `stream-log.md` if missing (never overwrites) |
| `nightq add "<title>" [--note <text>] [--json]` | Append a `TODO` item; `--json` prints machine-readable JSON |
| `nightq list [--state <state>] [--json]` | Print items and a state summary; `--state` filters by state, `--json` prints machine-readable JSON |
| `nightq search <query...> [--state <state>] [--json]` | Search item titles and notes (case-insensitive); `--state` filters by state, `--json` prints machine-readable JSON |
| `nightq claim <n> [--json]` | Mark item *n* as `DOING`; `--json` prints machine-readable JSON |
| `nightq done <n> [--note <text>] [--json]` | Mark item *n* as `DONE`, optionally adding a note; `--json` prints machine-readable JSON |
| `nightq reopen <n> [--note <text>] [--json]` | Reopen a `DONE` or `BLOCKED` item back to `TODO` (clears the `BLOCKED:` reason note) |
| `nightq block <n> <reason...> [--json]` | Mark item *n* as `BLOCKED` with a reason note; `--json` prints machine-readable JSON |
| `nightq log "<message>"` | Append a timestamped entry to the stream log |
| `nightq watch [--stall <dur>] [--json]` | Stall detection (see below) |
| `nightq stats [--json]` | State counts plus the oldest `TODO`/`DOING` stall candidates by last log activity, and a stream-log activity summary (total entries, per-verb counts, last entry); `--json` prints machine-readable JSON |

Global flags `--queue <path>` and `--log <path>` can appear anywhere and override the default file locations, so one directory can host several queues.

## ⏱ The watch command

```console
$ nightq watch --stall 20m
STALLED: 1 item(s) in DOING, no update for 40m
$ echo $?
1
```

`watch` considers the queue "updated" at the **newer** of:

- the queue file's modification time, and
- the latest `- [HH:MM]` timestamp in today's stream log.

If at least one item is `DOING` and the last update is older than the threshold, it prints `STALLED` and exits `1`. In every other situation (including "nothing is DOING") it prints `OK` and exits `0`. Durations accept `20m`, `90s`, `1h`, or a bare number of seconds. Drop it into a cron job or a heartbeat loop and alert on the exit code; that's the whole integration.

For consumers that need the details rather than just the exit code, `nightq watch --json` prints a single JSON object on stdout (the exit code is unchanged):

```console
$ nightq watch --stall 20m --json
{"stalled":true,"status":"STALLED","doingCount":1,"stallThresholdMs":1200000,"ageMs":2400000,"ageMinutes":40,"lastUpdate":"2026-06-15T03:00:00.000Z","checkedAt":"2026-06-15T03:40:00.000Z","queue":"QUEUE.md","log":"stream-log.md"}
```

Fields: `stalled` (boolean), `status` (`STALLED` or `OK`), `doingCount`, `stallThresholdMs`, `ageMs` and `ageMinutes` (age of the last update), `lastUpdate` and `checkedAt` (ISO 8601 timestamps), and the `queue` / `log` paths that were checked.

Log timestamps are interpreted in one configured time zone (`NIGHTQ_TZ`, default `Asia/Tokyo`), and a log timestamp more than 5 minutes in the future is treated as a wrong-clock writer and ignored, so it cannot mask a real stall.

## 📄 File format

Items are numbered lines; notes are indented sub-bullets; a block reason is a note prefixed with `BLOCKED: `.

```markdown
N. [STATE] title
   - a note
   - BLOCKED: the reason, for BLOCKED items
```

`STATE` is one of `TODO` / `DOING` / `DONE` / `BLOCKED`. Parsing is tolerant: headings, prose and blank lines anywhere in the file are preserved verbatim on rewrite. **Item numbers are stable identities, not positions**: they are preserved exactly as written (gaps and out-of-order sections are fine), prose elsewhere in the file can safely refer to items by number, and a new item gets `max + 1`. Text after the state inside the brackets (e.g. `33. [DONE（merged, deploy pending）] ...`) is kept as an annotation suffix and survives state changes. Notes indented with anything other than the canonical three spaces are preserved as prose, untouched. Log timestamps are stamped and read in the `NIGHTQ_TZ` zone (default `Asia/Tokyo`). You can edit the queue in your editor mid-run; the CLI will not fight you.

## 🧩 Design

- **Zero dependencies.** Only Bun/Node built-ins. `bun test` runs the full suite (46 tests).
- **Files over processes.** All state is in the two markdown files; every command is a short-lived process that reads, mutates, and writes.
- **Library first.** `src/queue.ts` holds the parsing, state transitions and stall logic; `src/cli.ts` is a thin entry point, so the behavior is unit-testable without spawning the CLI.

## 🔧 Development

```bash
bun test          # run the test suite
bun run src/cli.ts --help
```

## 📝 Changelog

### Unreleased

### v0.4.0: `--state` filtering and `--json` parity for item commands

- **Machine-readable `--json` for `add`.** `nightq add "<title>" [--note <text>] [--json]` now prints the same single JSON object as the other item commands (`number`, `state`, `title`, `notes`, `queue`) instead of the human line, completing the `--json` parity set for every command that creates or changes an item. Human output is unchanged without the flag.
- **Machine-readable `--json` for the state-changing commands.** `nightq claim <n> [--json]`, `nightq done <n> [--note <text>] [--json]`, and `nightq block <n> <reason...> [--json]` now print the same single JSON object as `reopen` (`number`, `state`, `title`, `notes`, `queue`) instead of the human line, so every command that changes an item's state can be consumed programmatically. Human output is unchanged without the flag.
- **`list` gains a `--state` filter.** `nightq list [--state <state>] [--json]` now filters items by `TODO`/`DOING`/`DONE`/`BLOCKED`, at parity with `search --state`. The JSON output also carries the active filter in a `state` field (`null` when unfiltered); `counts` still describes the whole queue.

### v0.3.0: search, stats, reopen, and `--json` everywhere

- **New `search` subcommand.** `nightq search <query...> [--state <state>] [--json]` searches item titles and notes (case-insensitive), with an optional state filter and machine-readable output (#5).
- **New `stats` subcommand.** `nightq stats [--json]` reports state counts plus the oldest `TODO`/`DOING` stall candidates by last log activity (#6).
- **`stats` now summarizes the stream log.** Alongside state counts and stall candidates, `nightq stats` reports the log's total entry count, per-verb counts (added / claimed / done / blocked / reopened / other), and the last entry, in both the human output and `--json` (`logActivity`) (#8).
- **New `reopen` subcommand.** `nightq reopen <n> [--note <text>] [--json]` returns a `DONE` or `BLOCKED` item to `TODO`, clearing the `BLOCKED:` reason note (#7).
- **Machine-readable `--json` for `list` and `watch`.** `nightq list --json` (#4) and `nightq watch --json` (#3) print a single JSON object on stdout for consumers that need structured data; exit codes are unchanged.

### v0.2.0: dogfooded on a real night queue

Found by running nightq against the live queue it was built for (64 items, mixed sections, prose completion records):

- **Item numbers are now stable identities.** v0.1 renumbered items positionally on every rewrite; on a file whose numbers are referenced from prose and logs (and which has gaps and out-of-order sections) a no-op load/save rewrote 90 lines and shifted every reference. Numbers are preserved verbatim, commands address items by their literal number, duplicates are rejected, and new items get `max + 1`.
- **Decorated state brackets parse.** A state annotation such as `[DONE（merged, deploy pending）]` made the item invisible to v0.1. The suffix is now parsed, preserved on rewrite, and kept across state changes.
- **One clock for the log.** v0.1 stamped and parsed log times in the machine's local zone while the real log mixes writers; timestamps are now handled in `NIGHTQ_TZ` (default `Asia/Tokyo`), and log timestamps more than 5 minutes in the future are ignored by `watch` instead of masking stalls.
- **Auto-log lines truncate long titles** (120 chars) so paragraph-length item titles no longer flood the stream log.

### v0.1.0

- Initial release: init / add / list / claim / done / block / log / watch over two markdown files.

## 📜 License

[MIT](./LICENSE)
