import { readFile, writeFile, appendFile, stat, open } from 'node:fs/promises';

export type State = 'TODO' | 'DOING' | 'DONE' | 'BLOCKED';
export interface QueueItem { number: number; state: State; stateSuffix: string; title: string; notes: string[] }
export type QueuePart = { kind: 'text'; text: string } | { kind: 'item'; item: QueueItem };
export interface QueueDoc { items: QueueItem[]; parts: QueuePart[]; trailingNewline: boolean }
export const QUEUE_TEMPLATE = '# Queue\n\nThe single work list. A watcher monitors this file; workers take items top-down.\nOne item = one deliverable. States: TODO / DOING / DONE / BLOCKED (with a reason note).\n\n## Items\n\n';
export const LOG_TEMPLATE = '# Stream Log\n\n';

export function parseQueue(text: string): QueueDoc {
  const doc: QueueDoc = { items: [], parts: [], trailingNewline: text.endsWith('\n') };
  const lines = text.split('\n');
  if (doc.trailingNewline || text === '') lines.pop();
  let preceding: QueueItem | undefined;
  for (const line of lines) {
    const match = /^(\d+)\. \[(TODO|DOING|DONE|BLOCKED)([^\]]*)\] (.*)$/.exec(line);
    const note = /^   - (.*)$/.exec(line);
    if (match) {
      preceding = { number: Number(match[1]), state: match[2] as State, stateSuffix: match[3]!, title: match[4]!, notes: [] };
      doc.items.push(preceding);
      doc.parts.push({ kind: 'item', item: preceding });
    } else if (note && preceding) preceding.notes.push(note[1]!);
    else { doc.parts.push({ kind: 'text', text: line }); preceding = undefined; }
  }
  return doc;
}

export function renderQueue(doc: QueueDoc): string {
  return doc.parts.flatMap(part => {
    if (part.kind === 'text') return [part.text];
    const item = part.item;
    return [`${item.number}. [${item.state}${item.stateSuffix}] ${item.title}`, ...item.notes.map(note => `   - ${note}`)];
  }).join('\n') + (doc.trailingNewline ? '\n' : '');
}

function singleLine(value: string, label: string): void {
  if (!value.trim() || /[\r\n]/.test(value)) throw new Error(`${label} must be nonempty and on one line`);
}
export function addItem(doc: QueueDoc, title: string, note?: string): QueueItem {
  singleLine(title, 'Title');
  if (note !== undefined) singleLine(note, 'Note');
  const number = doc.items.reduce((max, item) => Math.max(max, item.number), 0) + 1;
  const item: QueueItem = { number, state: 'TODO', stateSuffix: '', title, notes: note === undefined ? [] : [note] };
  let position = doc.parts.length;
  for (let i = doc.parts.length - 1; i >= 0; i--) {
    if (doc.parts[i]!.kind === 'item') { position = i + 1; break; }
  }
  doc.parts.splice(position, 0, { kind: 'item', item });
  doc.items.push(item);
  doc.trailingNewline = true;
  return item;
}
export function setState(doc: QueueDoc, n: number, state: State, note?: string): QueueItem {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Item ${n} is out of range`);
  const matches = doc.items.filter(item => item.number === n);
  if (matches.length === 0) throw new Error(`Item ${n} is out of range`);
  if (matches.length > 1) throw new Error(`Item ${n} is ambiguous: duplicate numbers in queue`);
  const item = matches[0]!;
  if (state === 'DOING' && item.state === 'DONE') throw new Error(`Item ${n} is DONE and cannot be claimed`);
  if (note !== undefined) singleLine(note, state === 'BLOCKED' ? 'Reason' : 'Note');
  if (state === 'BLOCKED' && note === undefined) throw new Error('A block reason is required');
  item.state = state;
  if (state === 'BLOCKED') {
    const index = item.notes.findIndex(value => value.startsWith('BLOCKED: '));
    item.notes = item.notes.filter(value => !value.startsWith('BLOCKED: '));
    item.notes.splice(index < 0 ? item.notes.length : index, 0, `BLOCKED: ${note}`);
  } else if (note !== undefined) item.notes.push(note);
  return item;
}
export function reopenItem(doc: QueueDoc, n: number, note?: string): QueueItem {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Item ${n} is out of range`);
  const matches = doc.items.filter(item => item.number === n);
  if (matches.length === 0) throw new Error(`Item ${n} is out of range`);
  if (matches.length > 1) throw new Error(`Item ${n} is ambiguous: duplicate numbers in queue`);
  const item = matches[0]!;
  if (item.state !== 'DONE' && item.state !== 'BLOCKED') throw new Error(`Item ${n} is ${item.state} and cannot be reopened`);
  if (note !== undefined) singleLine(note, 'Note');
  item.state = 'TODO';
  item.notes = item.notes.filter(value => !value.startsWith('BLOCKED: '));
  if (note !== undefined) item.notes.push(note);
  return item;
}
export function searchItems(doc: QueueDoc, query: string, state?: State): QueueItem[] {
  singleLine(query, 'Query');
  const needle = query.toLowerCase();
  return doc.items.filter(item =>
    (state === undefined || item.state === state) &&
    (item.title.toLowerCase().includes(needle) || item.notes.some(note => note.toLowerCase().includes(needle))));
}
export async function loadQueue(path: string): Promise<QueueDoc> { return parseQueue(await readFile(path, 'utf8')); }
export async function saveQueue(path: string, doc: QueueDoc): Promise<void> { await writeFile(path, renderQueue(doc)); }
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
async function createFile(path: string, text: string): Promise<boolean> {
  try {
    const file = await open(path, 'wx');
    try { await file.writeFile(text); } finally { await file.close(); }
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
}
export function timeZone(): string { return process.env.NIGHTQ_TZ || 'Asia/Tokyo'; }
const formatters = new Map<string, Intl.DateTimeFormat>();
function zoneFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = formatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(tz, formatter);
  }
  return formatter;
}
function zoneParts(date: Date, tz: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts: Record<string, number> = {};
  for (const part of zoneFormatter(tz).formatToParts(date)) if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute!, second: parts.second! };
}
function time(now: Date): string {
  const parts = zoneParts(now, timeZone());
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}
function instantAtZoneTime(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const parts = zoneParts(new Date(guess), tz);
    guess += target - Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  }
  return new Date(guess);
}
export async function appendLog(logPath: string, message: string, now = new Date()): Promise<void> {
  singleLine(message, 'Message');
  await createFile(logPath, LOG_TEMPLATE);
  const existing = await readFile(logPath, 'utf8');
  await appendFile(logPath, `${existing.length && !existing.endsWith('\n') ? '\n' : ''}- [${time(now)}] ${message}\n`);
}
export function parseLogTime(line: string, now = new Date()): Date | null {
  const match = /^- \[(\d{2}):(\d{2})\] /.exec(line);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  const tz = timeZone();
  const today = zoneParts(now, tz);
  return instantAtZoneTime(today.year, today.month, today.day, Number(match[1]), Number(match[2]), tz);
}
export function parseDuration(s: string): number {
  const match = /^(\d+(?:\.\d+)?)([smh]?)$/.exec(s);
  if (!match) throw new Error(`Invalid duration: ${s}`);
  const duration = Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000, '': 1000 }[match[2]!]!);
  if (!Number.isFinite(duration)) throw new Error(`Invalid duration: ${s}`);
  return duration;
}
export async function checkWatch(queuePath: string, logPath: string, stallMs: number, now = new Date()): Promise<{ stalled: boolean; doingCount: number; lastUpdate: Date | null; ageMs: number | null }> {
  const [doc, info, log] = await Promise.all([loadQueue(queuePath), stat(queuePath), readFile(logPath, 'utf8')]);
  let lastUpdate = info.mtime;
  for (const line of log.split('\n')) {
    const timestamp = parseLogTime(line, now);
    // A timestamp more than 5 minutes in the future is a wrong-clock writer; it must not mask a stall.
    if (timestamp && timestamp.getTime() <= now.getTime() + 5 * 60_000 && timestamp > lastUpdate) lastUpdate = timestamp;
  }
  const doingCount = doc.items.filter(item => item.state === 'DOING').length;
  const ageMs = now.getTime() - lastUpdate.getTime();
  return { stalled: doingCount > 0 && ageMs > stallMs, doingCount, lastUpdate, ageMs };
}

export interface StallCandidate { number: number; title: string; state: State; lastActivity: Date | null; ageMs: number | null }
export interface LogActivity { entries: number; byVerb: { added: number; claimed: number; done: number; blocked: number; reopened: number; other: number }; lastEntry: { time: string; message: string } | null }
export interface QueueStats { counts: Record<State, number>; total: number; oldestTodo: StallCandidate | null; oldestDoing: StallCandidate | null; logActivity: LogActivity }

export function parseLogActivity(logText: string): LogActivity {
  const byVerb: LogActivity['byVerb'] = { added: 0, claimed: 0, done: 0, blocked: 0, reopened: 0, other: 0 };
  let entries = 0;
  let lastEntry: LogActivity['lastEntry'] = null;
  for (const line of logText.split('\n')) {
    const entry = /^- \[(\d{2}:\d{2})\] (.*)$/.exec(line);
    if (!entry) continue;
    entries++;
    lastEntry = { time: entry[1]!, message: entry[2]! };
    const verb = /^Item \d+ (added|claimed|done|blocked|reopened):/.exec(entry[2]!);
    if (verb) byVerb[verb[1] as keyof typeof byVerb]++;
    else byVerb.other++;
  }
  return { entries, byVerb, lastEntry };
}

export async function computeStats(queuePath: string, logPath: string, now = new Date()): Promise<QueueStats> {
  const [doc, info] = await Promise.all([loadQueue(queuePath), stat(queuePath)]);
  let logText = '';
  try { logText = await readFile(logPath, 'utf8'); } catch (error) { if (!isMissing(error)) throw error; }
  const activity = new Map<number, Date>();
  for (const line of logText.split('\n')) {
    const mention = /Item (\d+) /.exec(line);
    if (!mention) continue;
    const timestamp = parseLogTime(line, now);
    // Same wrong-clock guard as checkWatch: a far-future timestamp must not mask a stall.
    if (!timestamp || timestamp.getTime() > now.getTime() + 5 * 60_000) continue;
    const n = Number(mention[1]);
    const previous = activity.get(n);
    if (!previous || timestamp > previous) activity.set(n, timestamp);
  }
  const counts: Record<State, number> = { TODO: 0, DOING: 0, DONE: 0, BLOCKED: 0 };
  for (const item of doc.items) counts[item.state]++;
  const candidate = (state: State): StallCandidate | null => {
    let best: StallCandidate | null = null;
    for (const item of doc.items) {
      if (item.state !== state) continue;
      const lastActivity = activity.get(item.number) ?? info.mtime;
      const current: StallCandidate = { number: item.number, title: item.title, state: item.state, lastActivity, ageMs: Math.max(0, now.getTime() - lastActivity.getTime()) };
      if (!best || lastActivity < best.lastActivity! || (lastActivity.getTime() === best.lastActivity!.getTime() && item.number < best.number)) best = current;
    }
    return best;
  };
  return { counts, total: doc.items.length, oldestTodo: candidate('TODO'), oldestDoing: candidate('DOING'), logActivity: parseLogActivity(logText) };
}

export const HELP = `Usage: nightq [--queue <path>] [--log <path>] <command>
Commands:
  init                          Create missing queue and log files
  add "<title>" [--note <text>] [--json]  Add a TODO item; --json prints machine-readable JSON
  list [--state <state>] [--json]  List items and state counts; --state filters by TODO/DOING/DONE/BLOCKED; --json prints machine-readable JSON
  search <query...> [--state <state>] [--json]  Search titles and notes (case-insensitive); --state filters by TODO/DOING/DONE/BLOCKED
  claim <n> [--json]            Set an item to DOING; --json prints machine-readable JSON
  done <n> [--note <text>] [--json]  Complete an item; --json prints machine-readable JSON
  reopen <n> [--note <text>] [--json]  Reopen a DONE or BLOCKED item back to TODO (clears the BLOCKED reason); --json prints machine-readable JSON
  block <n> <reason...> [--json]  Block an item with a reason; --json prints machine-readable JSON
  log <message...>              Append a stream log entry
  watch [--stall <dur>] [--json]  Check for stalled work (default 20m); --json prints machine-readable JSON
  stats [--json]                State counts, oldest TODO/DOING stall candidates, and stream-log activity; --json prints machine-readable JSON
  help, --help                  Show help
Global flags --queue and --log may appear anywhere (defaults: QUEUE.md, stream-log.md).
Durations: 20m, 90s, 1h, or seconds such as 45.`;

export async function runCli(argv: string[], print: (text: string) => void = console.log): Promise<number> {
  let queue = 'QUEUE.md', log = 'stream-log.md';
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--queue' || arg === '--log') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a path`);
      if (arg === '--queue') queue = value; else log = value;
    } else args.push(arg);
  }
  if (!args.length || args.includes('--help') || args[0] === 'help') { print(HELP); return 0; }
  const command = args.shift()!;
  function option(flag: string): string | undefined {
    const index = args.indexOf(flag);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    args.splice(index, 2); return value;
  }
  if (command === 'init') {
    if (args.length) throw new Error('init takes no arguments');
    if (await createFile(queue, QUEUE_TEMPLATE)) print(`Created ${queue}`);
    if (await createFile(log, `${LOG_TEMPLATE}- [${time(new Date())}] Queue initialized\n`)) print(`Created ${log}`);
    return 0;
  }
  if (command === 'log') { await appendLog(log, args.join(' ')); return 0; }
  if (command === 'watch') {
    const stall = parseDuration(option('--stall') ?? '20m');
    let json = false;
    const jsonIndex = args.indexOf('--json');
    if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
    if (args.length) throw new Error('Unexpected watch arguments');
    const result = await checkWatch(queue, log, stall);
    if (json) {
      print(JSON.stringify({
        stalled: result.stalled,
        status: result.stalled ? 'STALLED' : 'OK',
        doingCount: result.doingCount,
        stallThresholdMs: stall,
        ageMs: result.ageMs,
        ageMinutes: result.ageMs === null ? null : Math.floor(Math.max(0, result.ageMs) / 60_000),
        lastUpdate: result.lastUpdate === null ? null : result.lastUpdate.toISOString(),
        checkedAt: new Date().toISOString(),
        queue,
        log,
      }));
    } else {
      const age = result.ageMs === null ? 'unknown' : `${Math.floor(Math.max(0, result.ageMs) / 60_000)}m`;
      print(`${result.stalled ? 'STALLED' : 'OK'}: ${result.doingCount} item(s) in DOING, no update for ${age}`);
    }
    return result.stalled ? 1 : 0;
  }
  if (command === 'stats') {
    let json = false;
    const jsonIndex = args.indexOf('--json');
    if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
    if (args.length) throw new Error('Unexpected stats arguments');
    const stats = await computeStats(queue, log);
    const candidateJson = (c: StallCandidate | null) => c === null ? null : {
      number: c.number, title: c.title, state: c.state,
      lastActivity: c.lastActivity === null ? null : c.lastActivity.toISOString(),
      ageMs: c.ageMs,
      ageMinutes: c.ageMs === null ? null : Math.floor(c.ageMs / 60_000),
    };
    if (json) {
      print(JSON.stringify({ counts: stats.counts, total: stats.total, oldestTodo: candidateJson(stats.oldestTodo), oldestDoing: candidateJson(stats.oldestDoing), logActivity: stats.logActivity, checkedAt: new Date().toISOString(), queue, log }));
    } else {
      const describe = (label: string, c: StallCandidate | null) => c === null
        ? `Oldest ${label}: none`
        : `Oldest ${label}: #${c.number} ${c.title} (last activity ${c.ageMs === null ? 'unknown' : `${Math.floor(c.ageMs / 60_000)}m ago`})`;
      const v = stats.logActivity.byVerb;
      print(`Total: ${stats.total} item(s)`);
      print(`TODO: ${stats.counts.TODO}, DOING: ${stats.counts.DOING}, DONE: ${stats.counts.DONE}, BLOCKED: ${stats.counts.BLOCKED}`);
      print(describe('TODO', stats.oldestTodo));
      print(describe('DOING', stats.oldestDoing));
      print(`Log: ${stats.logActivity.entries} entries (added ${v.added}, claimed ${v.claimed}, done ${v.done}, blocked ${v.blocked}, reopened ${v.reopened}, other ${v.other})`);
      print(stats.logActivity.lastEntry === null ? 'Last log entry: none' : `Last log entry: [${stats.logActivity.lastEntry.time}] ${stats.logActivity.lastEntry.message}`);
    }
    return 0;
  }
  if (!['add', 'list', 'search', 'claim', 'done', 'block', 'reopen'].includes(command)) throw new Error(`Unknown command: ${command}`);
  const note = command === 'add' || command === 'done' || command === 'reopen' ? option('--note') : undefined;
  let doc: QueueDoc;
  try { doc = await loadQueue(queue); }
  catch (error) { if (command === 'add' && isMissing(error)) doc = parseQueue(QUEUE_TEMPLATE); else throw error; }
  if (command === 'list') {
    const stateRaw = option('--state');
    let state: State | undefined;
    if (stateRaw !== undefined) {
      if (!['TODO', 'DOING', 'DONE', 'BLOCKED'].includes(stateRaw)) throw new Error(`Invalid state: ${stateRaw}`);
      state = stateRaw as State;
    }
    let json = false;
    const jsonIndex = args.indexOf('--json');
    if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
    if (args.length) throw new Error('Unexpected list arguments');
    const count = (s: State) => doc.items.filter(item => item.state === s).length;
    const visible = state === undefined ? doc.items : doc.items.filter(item => item.state === state);
    if (json) {
      print(JSON.stringify({
        items: visible.map(item => ({ number: item.number, state: item.state, stateSuffix: item.stateSuffix, title: item.title, notes: item.notes })),
        counts: { TODO: count('TODO'), DOING: count('DOING'), DONE: count('DONE'), BLOCKED: count('BLOCKED') },
        state: state ?? null,
        queue,
      }));
    } else {
      for (const item of visible) print(`${item.number}. [${item.state}${item.stateSuffix}] ${item.title}`);
      if (state === undefined) print(`— ${count('TODO')} todo, ${count('DOING')} doing, ${count('DONE')} done, ${count('BLOCKED')} blocked`);
      else print(`— ${visible.length} item(s) in ${state}`);
    }
    return 0;
  }
  if (command === 'search') {
    const stateRaw = option('--state');
    let state: State | undefined;
    if (stateRaw !== undefined) {
      if (!['TODO', 'DOING', 'DONE', 'BLOCKED'].includes(stateRaw)) throw new Error(`Invalid state: ${stateRaw}`);
      state = stateRaw as State;
    }
    let json = false;
    const jsonIndex = args.indexOf('--json');
    if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
    if (!args.length) throw new Error('Usage: search <query...> [--state <state>] [--json]');
    const query = args.join(' ');
    const matches = searchItems(doc, query, state);
    const serialize = (item: QueueItem) => ({ number: item.number, state: item.state, stateSuffix: item.stateSuffix, title: item.title, notes: item.notes });
    if (json) {
      print(JSON.stringify({ query, state: state ?? null, items: matches.map(serialize), count: matches.length, queue }));
    } else {
      for (const item of matches) print(`${item.number}. [${item.state}${item.stateSuffix}] ${item.title}`);
      print(`— ${matches.length} match(es) for "${query}"${state ? ` in ${state}` : ''}`);
    }
    return 0;
  }
  let item: QueueItem;
  let json = false;
  if (command === 'add') {
    const jsonIndex = args.indexOf('--json');
    if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
    if (args.length !== 1) throw new Error('Usage: add "<title>" [--note <text>] [--json]');
    item = addItem(doc, args[0]!, note);
  } else {
    const raw = args.shift() ?? '';
    if (!/^[1-9]\d*$/.test(raw)) throw new Error('Item number must be a positive integer');
    if (command === 'reopen') {
      let json = false;
      const jsonIndex = args.indexOf('--json');
      if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
      if (args.length) throw new Error('Unexpected reopen arguments');
      item = reopenItem(doc, Number(raw), note);
      await saveQueue(queue, doc);
      const logTitleR = item.title.length > 120 ? `${item.title.slice(0, 120)}…` : item.title;
      await appendLog(log, `Item ${item.number} reopened: ${logTitleR}`);
      if (json) print(JSON.stringify({ number: item.number, state: item.state, title: item.title, notes: item.notes, queue }));
      else print(`Item ${item.number} reopened: ${item.title}`);
      return 0;
    }
    const jsonIndex = args.indexOf('--json');
    if (jsonIndex >= 0) { json = true; args.splice(jsonIndex, 1); }
    if (command !== 'block' && args.length) throw new Error(`Unexpected ${command} arguments`);
    item = setState(doc, Number(raw), command === 'claim' ? 'DOING' : command === 'done' ? 'DONE' : 'BLOCKED', command === 'block' ? args.join(' ') : note);
  }
  await saveQueue(queue, doc);
  const verb = command === 'add' ? 'added' : command === 'claim' ? 'claimed' : command === 'done' ? 'done' : 'blocked';
  const logTitle = item.title.length > 120 ? `${item.title.slice(0, 120)}…` : item.title;
  await appendLog(log, `Item ${item.number} ${verb}: ${logTitle}${command === 'block' ? ` — ${args.join(' ')}` : ''}`);
  if (json) print(JSON.stringify({ number: item.number, state: item.state, title: item.title, notes: item.notes, queue }));
  else print(command === 'add' ? `Added #${item.number}: ${item.title}` : `Item ${item.number} ${verb}: ${item.title}`);
  return 0;
}
