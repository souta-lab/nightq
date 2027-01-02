import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addItem, appendLog, checkWatch, computeStats, loadQueue, parseDuration, parseLogTime, parseQueue, QUEUE_TEMPLATE, renderQueue, runCli, reopenItem, saveQueue, setState } from '../src/queue.ts';

let dir: string, queue: string, log: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nightq-test-'));
  queue = join(dir, 'QUEUE.md'); log = join(dir, 'stream-log.md');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const silent = (_text: string) => {};
async function cli(...args: string[]) { return runCli(['--queue', queue, ...args, '--log', log], silent); }

test('add, claim, and done persist transitions and append logs', async () => {
  await cli('add', 'Ship release');
  expect((await loadQueue(queue)).items[0]?.state).toBe('TODO');
  expect(await readFile(queue, 'utf8')).toContain('1. [TODO] Ship release');
  await cli('claim', '1');
  expect((await loadQueue(queue)).items[0]?.state).toBe('DOING');
  await cli('done', '1', '--note', 'Released');
  expect((await loadQueue(queue)).items[0]?.state).toBe('DONE');
  expect((await loadQueue(queue)).items[0]?.notes).toEqual(['Released']);
  expect((await readFile(log, 'utf8')).match(/^- \[/gm)).toHaveLength(3);
});
test('add note directly beneath item', async () => {
  await cli('add', 'Draft', '--note', 'See docs/draft.md');
  expect(await readFile(queue, 'utf8')).toContain('1. [TODO] Draft\n   - See docs/draft.md\n');
});
test('blocking replaces reason while preserving other notes', async () => {
  await cli('add', 'Deploy', '--note', 'Keep this');
  await cli('block', '1', 'Waiting', 'for access');
  expect((await loadQueue(queue)).items[0]).toMatchObject({ state: 'BLOCKED', notes: ['Keep this', 'BLOCKED: Waiting for access'] });
  await cli('block', '1', 'Approval needed');
  expect((await loadQueue(queue)).items[0]?.notes).toEqual(['Keep this', 'BLOCKED: Approval needed']);
  expect(await readFile(log, 'utf8')).toContain('Item 1 blocked: Deploy — Approval needed');
});
test('claiming DONE and invalid ranges fail', async () => {
  const doc = parseQueue('1. [DONE] Finished\n');
  expect(() => setState(doc, 1, 'DOING')).toThrow('DONE');
  for (const n of [0, 2, -1, NaN, 1.5]) expect(() => setState(doc, n, 'DONE')).toThrow('out of range');
});

describe('watch', () => {
  const now = new Date(2026, 5, 15, 12, 0, 0);
  async function fixture(state: string, logMinutes: number, fresh = false) {
    await writeFile(queue, `# Queue\n\n1. [${state}] Work\n`);
    const timestamp = new Date(now.getTime() - logMinutes * 60_000);
    await appendLog(log, 'Progress', timestamp);
    const mtime = fresh ? now : new Date(now.getTime() - 60 * 60_000);
    await utimes(queue, mtime, mtime);
    return checkWatch(queue, log, 20 * 60_000, now);
  }
  test('old queue and log stall DOING', async () => {
    const result = await fixture('DOING', 30);
    expect(result.stalled).toBe(true);
    expect(result.doingCount).toBe(1);
    expect(result.ageMs).toBe(30 * 60_000);
  });
  test('recent log prevents stall', async () => { expect((await fixture('DOING', 5)).stalled).toBe(false); });
  test('no DOING always OK', async () => { expect((await fixture('TODO', 30)).stalled).toBe(false); });
  test('fresh queue mtime prevents stall', async () => { expect((await fixture('DOING', 30, true)).stalled).toBe(false); });
  test('latest log timestamp wins regardless of line order', async () => {
    await fixture('DOING', 5);
    await appendLog(log, 'Older entry', new Date(now.getTime() - 50 * 60_000));
    expect((await checkWatch(queue, log, 20 * 60_000, now)).ageMs).toBe(5 * 60_000);
  });
  test('threshold is strictly greater', async () => { expect((await fixture('DOING', 20)).stalled).toBe(false); });
  test('far-future log timestamps do not mask a stall', async () => {
    await writeFile(queue, '# Queue\n\n1. [DOING] Work\n');
    // `now` is 21:00 in Asia/Tokyo: [20:00] is 60 minutes ago, [23:59] is ~3h in the future (wrong-clock writer)
    await writeFile(log, '# Stream Log\n\n- [20:00] Old progress\n- [23:59] Wrong-clock entry\n');
    const old = new Date(now.getTime() - 3 * 60 * 60_000);
    await utimes(queue, old, old);
    const result = await checkWatch(queue, log, 20 * 60_000, now);
    expect(result.stalled).toBe(true);
    expect(result.ageMs).toBe(60 * 60_000);
  });
  test('missing files fail', async () => { await expect(checkWatch(queue, log, 100, now)).rejects.toThrow(); });
  async function cliCapture(...args: string[]) {
    const out: string[] = [];
    const code = await runCli(['--queue', queue, ...args, '--log', log], text => out.push(text));
    return { code, out };
  }
  test('watch --json prints machine-readable stall result and keeps exit code', async () => {
    await writeFile(queue, '# Queue\n\n1. [DOING] Work\n');
    await appendLog(log, 'Progress', new Date(Date.now() - 40 * 60_000));
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(queue, old, old);
    const { code, out } = await cliCapture('watch', '--stall', '20m', '--json');
    expect(code).toBe(1);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toMatchObject({ stalled: true, status: 'STALLED', doingCount: 1, stallThresholdMs: 1_200_000, queue, log });
    expect(parsed.ageMs).toBeGreaterThan(20 * 60_000);
    expect(typeof parsed.ageMinutes).toBe('number');
    expect(typeof parsed.lastUpdate).toBe('string');
    expect(Number.isNaN(Date.parse(parsed.lastUpdate))).toBe(false);
    expect(typeof parsed.checkedAt).toBe('string');
  });
  test('watch --json reports OK with exit 0 when nothing is DOING', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Work\n');
    await appendLog(log, 'Progress', new Date());
    const { code, out } = await cliCapture('watch', '--json');
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ stalled: false, status: 'OK', doingCount: 0 });
  });
  test('watch rejects unknown extra arguments alongside --json', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Work\n');
    await appendLog(log, 'Progress', new Date());
    await expect(cliCapture('watch', '--json', 'bogus')).rejects.toThrow('Unexpected watch arguments');
  });
  test('list --json prints items and state counts as machine-readable JSON', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] One\n   - Note A\n2. [DOING] Two\n3. [DONE] Three\n4. [BLOCKED] Four\n');
    const { code, out } = await cliCapture('list', '--json');
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toMatchObject({ counts: { TODO: 1, DOING: 1, DONE: 1, BLOCKED: 1 }, queue });
    expect(parsed.items).toHaveLength(4);
    expect(parsed.items[0]).toEqual({ number: 1, state: 'TODO', stateSuffix: '', title: 'One', notes: ['Note A'] });
    expect(parsed.items[3]).toMatchObject({ number: 4, state: 'BLOCKED', title: 'Four' });
  });
  test('list rejects unknown extra arguments alongside --json', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Work\n');
    await expect(cliCapture('list', '--json', 'bogus')).rejects.toThrow('Unexpected list arguments');
  });
  test('list without --json keeps the human-readable output unchanged', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] One\n2. [DOING] Two\n');
    const { code, out } = await cliCapture('list');
    expect(code).toBe(0);
    expect(out).toEqual(['1. [TODO] One', '2. [DOING] Two', '— 1 todo, 1 doing, 0 done, 0 blocked']);
  });
  test('list --state filters items in human output', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] One\n2. [DOING] Two\n3. [DOING] Three\n4. [DONE] Four\n');
    const { code, out } = await cliCapture('list', '--state', 'DOING');
    expect(code).toBe(0);
    expect(out).toEqual(['2. [DOING] Two', '3. [DOING] Three', '— 2 item(s) in DOING']);
  });
  test('list --state with --json filters items, keeps queue-wide counts, and reports the filter', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] One\n   - Note A\n2. [DOING] Two\n3. [DONE] Three\n4. [BLOCKED] Four\n');
    const { code, out } = await cliCapture('list', '--state', 'TODO', '--json');
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toMatchObject({ counts: { TODO: 1, DOING: 1, DONE: 1, BLOCKED: 1 }, state: 'TODO', queue });
    expect(parsed.items).toEqual([{ number: 1, state: 'TODO', stateSuffix: '', title: 'One', notes: ['Note A'] }]);
  });
  test('list --json without --state reports state as null', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] One\n');
    const { code, out } = await cliCapture('list', '--json');
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ state: null });
  });
  test('list rejects an invalid state and unknown extra arguments alongside --state', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Work\n');
    await expect(cliCapture('list', '--state', 'BOGUS')).rejects.toThrow('Invalid state: BOGUS');
    await expect(cliCapture('list', '--state', 'TODO', 'bogus')).rejects.toThrow('Unexpected list arguments');
  });
  test('search matches titles and notes case-insensitively', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Fix Login Bug\n   - unrelated note\n2. [DOING] Other work\n   - mentions LOGIN here\n3. [DONE] Nothing relevant\n');
    const { code, out } = await cliCapture('search', 'login');
    expect(code).toBe(0);
    expect(out).toEqual(['1. [TODO] Fix Login Bug', '2. [DOING] Other work', '— 2 match(es) for "login"']);
  });
  test('search --state filters matches and --json prints machine-readable results', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Fix Login Bug\n2. [DOING] Login page\n3. [DONE] Login cleanup\n');
    const { code, out } = await cliCapture('search', 'login', '--state', 'DOING', '--json');
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toMatchObject({ query: 'login', state: 'DOING', count: 1, queue });
    expect(parsed.items).toEqual([{ number: 2, state: 'DOING', stateSuffix: '', title: 'Login page', notes: [] }]);
  });
  test('search joins multi-word queries and reports zero matches', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Fix login bug\n2. [TODO] Fix logout bug\n');
    const { code, out } = await cliCapture('search', 'login', 'bug');
    expect(code).toBe(0);
    expect(out).toEqual(['1. [TODO] Fix login bug', '— 1 match(es) for "login bug"']);
    const none = await cliCapture('search', 'nonexistent');
    expect(none.out).toEqual(['— 0 match(es) for "nonexistent"']);
  });
  test('search rejects a missing query and an invalid state', async () => {
    await writeFile(queue, '# Queue\n\n1. [TODO] Work\n');
    await expect(cliCapture('search')).rejects.toThrow('Usage: search');
    await expect(cliCapture('search', 'work', '--state', 'BOGUS')).rejects.toThrow('Invalid state: BOGUS');
  });
});

describe('stats', () => {
  const now = new Date(2026, 5, 15, 12, 0, 0);
  async function fixture() {
    await writeFile(queue, '# Queue\n\n1. [TODO] Old todo\n2. [TODO] New todo\n3. [DOING] Stuck work\n4. [DONE] Finished\n5. [BLOCKED] Waiting\n');
    await appendLog(log, 'Item 1 added: Old todo', new Date(now.getTime() - 60 * 60_000));
    await appendLog(log, 'Item 2 added: New todo', new Date(now.getTime() - 10 * 60_000));
    await appendLog(log, 'Item 3 claimed: Stuck work', new Date(now.getTime() - 90 * 60_000));
    const old = new Date(now.getTime() - 10 * 60_000);
    await utimes(queue, old, old);
  }
  test('counts by state and picks oldest TODO/DOING by last log activity', async () => {
    await fixture();
    const stats = await computeStats(queue, log, now);
    expect(stats.counts).toEqual({ TODO: 2, DOING: 1, DONE: 1, BLOCKED: 1 });
    expect(stats.total).toBe(5);
    expect(stats.oldestTodo).toMatchObject({ number: 1, title: 'Old todo' });
    expect(stats.oldestTodo?.ageMs).toBe(60 * 60_000);
    expect(stats.oldestDoing).toMatchObject({ number: 3, title: 'Stuck work' });
    expect(stats.oldestDoing?.ageMs).toBe(90 * 60_000);
  });
  test('items without log mentions fall back to queue mtime', async () => {
    await writeFile(queue, '# Queue\n\n7. [TODO] Silent\n');
    await writeFile(log, '# Stream Log\n');
    const old = new Date(now.getTime() - 45 * 60_000);
    await utimes(queue, old, old);
    const stats = await computeStats(queue, log, now);
    expect(stats.oldestTodo).toMatchObject({ number: 7 });
    expect(stats.oldestTodo?.ageMs).toBe(45 * 60_000);
    expect(stats.oldestDoing).toBeNull();
  });
  test('missing log file is tolerated', async () => {
    await writeFile(queue, '# Queue\n\n1. [DOING] Work\n');
    const stats = await computeStats(queue, log, now);
    expect(stats.oldestDoing).toMatchObject({ number: 1 });
  });
  async function cliCapture(...args: string[]) {
    const out: string[] = [];
    const code = await runCli(['--queue', queue, ...args, '--log', log], text => out.push(text));
    return { code, out };
  }
  test('stats --json prints counts and candidates as machine-readable JSON', async () => {
    await fixture();
    const { code, out } = await cliCapture('stats', '--json');
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toMatchObject({ counts: { TODO: 2, DOING: 1, DONE: 1, BLOCKED: 1 }, total: 5, queue, log });
    expect(parsed.oldestTodo).toMatchObject({ number: 1, title: 'Old todo', state: 'TODO' });
    expect(parsed.oldestDoing).toMatchObject({ number: 3, title: 'Stuck work', state: 'DOING' });
    expect(typeof parsed.oldestTodo.ageMinutes).toBe('number');
    expect(typeof parsed.checkedAt).toBe('string');
  });
  test('stats human output lists counts and oldest candidates', async () => {
    await fixture();
    const { code, out } = await cliCapture('stats');
    expect(code).toBe(0);
    expect(out[0]).toBe('Total: 5 item(s)');
    expect(out[1]).toBe('TODO: 2, DOING: 1, DONE: 1, BLOCKED: 1');
    expect(out[2]).toContain('Oldest TODO: #1 Old todo');
    expect(out[3]).toContain('Oldest DOING: #3 Stuck work');
  });
  test('stats aggregates stream-log activity by verb with the last entry', async () => {
    await fixture();
    await appendLog(log, 'Queue initialized', new Date(now.getTime() - 5 * 60_000));
    const stats = await computeStats(queue, log, now);
    expect(stats.logActivity.entries).toBe(4);
    expect(stats.logActivity.byVerb).toEqual({ added: 2, claimed: 1, done: 0, blocked: 0, reopened: 0, other: 1 });
    expect(stats.logActivity.lastEntry?.message).toBe('Queue initialized');
    const { code, out } = await cliCapture('stats', '--json');
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!).logActivity.entries).toBe(4);
    const human = await cliCapture('stats');
    expect(human.out[4]).toBe('Log: 4 entries (added 2, claimed 1, done 0, blocked 0, reopened 0, other 1)');
    expect(human.out[5]).toContain('Last log entry: [');
    expect(human.out[5]).toContain('Queue initialized');
  });
  test('stats log activity is empty when the log file is missing', async () => {
    await writeFile(queue, '# Queue\n\n1. [DOING] Work\n');
    const stats = await computeStats(queue, log, now);
    expect(stats.logActivity).toEqual({ entries: 0, byVerb: { added: 0, claimed: 0, done: 0, blocked: 0, reopened: 0, other: 0 }, lastEntry: null });
  });
  test('stats rejects unknown extra arguments alongside --json', async () => {
    await fixture();
    await expect(cliCapture('stats', '--json', 'bogus')).rejects.toThrow('Unexpected stats arguments');
  });
});

test('round trip preserves prose, blank lines, and literal numbers', () => {
  const original = '# Queue\n\nIntro\n9. [TODO] One\n   - Note\n\nBetween\n42. [DOING] Two\n\nFooter\n';
  const doc = parseQueue(original);
  expect(renderQueue(doc)).toBe(original);
  addItem(doc, 'Three');
  expect(renderQueue(doc)).toContain('42. [DOING] Two\n43. [TODO] Three\n\nFooter');
});
test('decorated state bracket parses, round-trips, and keeps its suffix on state change', () => {
  const line = '33. [DONE（マージ+push）／デプロイ BLOCKED（VM に Cloudflare 認証なし）] QUEST 2ブランチのマージ＋push＋本番デプロイ';
  const doc = parseQueue(line + '\n');
  expect(doc.items).toHaveLength(1);
  expect(doc.items[0]).toMatchObject({ number: 33, state: 'DONE' });
  expect(renderQueue(doc)).toBe(line + '\n');
  setState(doc, 33, 'BLOCKED', 'test reason');
  expect(renderQueue(doc)).toContain('33. [BLOCKED（マージ+push）／デプロイ BLOCKED（VM に Cloudflare 認証なし）] QUEST');
});
test('items are addressed by literal number across gaps and out-of-order sections', () => {
  const doc = parseQueue('40. [TODO] Forty\n9. [TODO] Nine\n42. [DONE] Forty-two\n');
  setState(doc, 9, 'DOING');
  expect(doc.items.find(i => i.number === 9)?.state).toBe('DOING');
  expect(doc.items.find(i => i.number === 40)?.state).toBe('TODO');
  expect(() => setState(doc, 41, 'DONE')).toThrow('out of range');
  const added = addItem(doc, 'Next');
  expect(added.number).toBe(43);
  expect(renderQueue(doc)).toContain('42. [DONE] Forty-two\n43. [TODO] Next');
});
test('duplicate literal numbers are ambiguous and rejected', () => {
  const doc = parseQueue('1. [TODO] A\n1. [TODO] B\n');
  expect(() => setState(doc, 1, 'DONE')).toThrow('duplicate');
});
test('auto log truncates very long titles', async () => {
  const title = 'Long '.repeat(50).trim();
  await cli('add', title);
  await cli('done', '1');
  const line = (await readFile(log, 'utf8')).split('\n').find(l => l.includes('Item 1 done'))!;
  expect(line).toContain('…');
  expect(line.length).toBeLessThan(180);
});
test('orphan notes and unterminated text round trip', () => {
  const text = '# Heading\n   - orphan\n1. [TODO] Work\n\n   - separated\nTail';
  expect(renderQueue(parseQueue(text))).toBe(text);
});
test('parse durations and reject invalid values', () => {
  for (const [input, expected] of [['20m', 1_200_000], ['90s', 90_000], ['1h', 3_600_000], ['45', 45_000]] as const) expect(parseDuration(input)).toBe(expected);
  for (const value of ['', '-1', '20x', 'Infinity', '1m junk']) expect(() => parseDuration(value)).toThrow();
});
test('log formatting uses the configured zone (default Asia/Tokyo) and inserts missing newline', async () => {
  await writeFile(log, '# Stream Log');
  await appendLog(log, 'Hello', new Date(Date.UTC(2026, 0, 31, 15, 3)));
  expect(await readFile(log, 'utf8')).toBe('# Stream Log\n- [00:03] Hello\n');
  expect(parseLogTime('- [25:00] invalid')).toBeNull();
});
test('init creates templates and never overwrites', async () => {
  await cli('init');
  expect(await readFile(queue, 'utf8')).toBe(QUEUE_TEMPLATE);
  await writeFile(queue, 'Custom text');
  await cli('init');
  expect(await readFile(queue, 'utf8')).toBe('Custom text');
});
test('missing queue fails for list but log can create its file', async () => {
  await expect(cli('list')).rejects.toThrow();
  await cli('log', 'Hello', 'world');
  expect(await readFile(log, 'utf8')).toContain('Hello world');
});
test('library save/load retains notes', async () => {
  const doc = parseQueue(QUEUE_TEMPLATE);
  addItem(doc, 'Work', 'A note');
  await saveQueue(queue, doc);
  expect((await loadQueue(queue)).items[0]?.notes).toEqual(['A note']);
});

describe('reopen', () => {
  test('reopen DONE returns to TODO with optional note and logs', async () => {
    await cli('add', 'Ship release');
    await cli('done', '1');
    await cli('reopen', '1', '--note', 'Regression found');
    const item = (await loadQueue(queue)).items[0]!;
    expect(item.state).toBe('TODO');
    expect(item.notes).toEqual(['Regression found']);
    expect(await readFile(log, 'utf8')).toContain('Item 1 reopened: Ship release');
  });
  test('reopen BLOCKED clears the BLOCKED reason but keeps other notes', async () => {
    await cli('add', 'Deploy', '--note', 'Keep this');
    await cli('block', '1', 'Waiting for access');
    await cli('reopen', '1');
    const item = (await loadQueue(queue)).items[0]!;
    expect(item.state).toBe('TODO');
    expect(item.notes).toEqual(['Keep this']);
  });
  test('reopen rejects TODO and DOING items', async () => {
    await cli('add', 'Fresh');
    await expect(cli('reopen', '1')).rejects.toThrow('Item 1 is TODO and cannot be reopened');
    await cli('claim', '1');
    await expect(cli('reopen', '1')).rejects.toThrow('Item 1 is DOING and cannot be reopened');
  });
  test('reopen --json prints machine-readable result', async () => {
    await cli('add', 'Json task');
    await cli('done', '1');
    const out: string[] = [];
    const code = await runCli(['--queue', queue, 'reopen', '1', '--json', '--log', log], (t) => out.push(t));
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ number: 1, state: 'TODO', title: 'Json task' });
  });
  test('reopenItem rejects out-of-range numbers', () => {
    const doc = parseQueue('1. [DONE] Finished\n');
    expect(() => reopenItem(doc, 2)).toThrow('Item 2 is out of range');
  });
});

describe('add --json', () => {
  async function cliCapture(...args: string[]) {
    const out: string[] = [];
    const code = await runCli(['--queue', queue, ...args, '--log', log], text => out.push(text));
    return { code, out };
  }
  test('add --json prints the reopen-shaped result and persists TODO', async () => {
    const { code, out } = await cliCapture('add', 'Json add', '--json');
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({ number: 1, state: 'TODO', title: 'Json add', notes: [], queue });
    expect((await loadQueue(queue)).items[0]?.state).toBe('TODO');
    expect(await readFile(log, 'utf8')).toContain('Item 1 added: Json add');
  });
  test('add --json includes the --note in notes, wherever the flag appears', async () => {
    const { code, out } = await cliCapture('add', 'Json noted', '--json', '--note', 'First note');
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toEqual({ number: 1, state: 'TODO', title: 'Json noted', notes: ['First note'], queue });
  });
  test('add without --json keeps the human-readable output', async () => {
    const { code, out } = await cliCapture('add', 'Human add');
    expect(code).toBe(0);
    expect(out).toEqual(['Added #1: Human add']);
  });
  test('add --json rejects extra arguments', async () => {
    await expect(cliCapture('add', 'One', 'Two', '--json')).rejects.toThrow('Usage: add "<title>" [--note <text>] [--json]');
  });
});

describe('claim/done/block --json', () => {
  async function cliCapture(...args: string[]) {
    const out: string[] = [];
    const code = await runCli(['--queue', queue, ...args, '--log', log], text => out.push(text));
    return { code, out };
  }
  test('claim --json prints the reopen-shaped result and persists DOING', async () => {
    await cli('add', 'Json claim');
    const { code, out } = await cliCapture('claim', '1', '--json');
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({ number: 1, state: 'DOING', title: 'Json claim', notes: [], queue });
    expect((await loadQueue(queue)).items[0]?.state).toBe('DOING');
    expect(await readFile(log, 'utf8')).toContain('Item 1 claimed: Json claim');
  });
  test('done --json prints the result including the --note', async () => {
    await cli('add', 'Json done');
    await cli('claim', '1');
    const { code, out } = await cliCapture('done', '1', '--note', 'Released', '--json');
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toEqual({ number: 1, state: 'DONE', title: 'Json done', notes: ['Released'], queue });
  });
  test('block --json prints the result with the BLOCKED reason note, wherever the flag appears', async () => {
    await cli('add', 'Json block');
    const { code, out } = await cliCapture('block', '1', 'Waiting', 'for access', '--json');
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toEqual({ number: 1, state: 'BLOCKED', title: 'Json block', notes: ['BLOCKED: Waiting for access'], queue });
    expect(await readFile(log, 'utf8')).toContain('Item 1 blocked: Json block — Waiting for access');
    await cli('add', 'Json block two');
    const second = await cliCapture('block', '2', '--json', 'Flag first');
    expect(JSON.parse(second.out[0]!)).toMatchObject({ number: 2, state: 'BLOCKED', notes: ['BLOCKED: Flag first'] });
  });
  test('claim without --json keeps the human-readable output', async () => {
    await cli('add', 'Human claim');
    const { code, out } = await cliCapture('claim', '1');
    expect(code).toBe(0);
    expect(out).toEqual(['Item 1 claimed: Human claim']);
  });
  test('claim --json rejects unknown extra arguments', async () => {
    await cli('add', 'Strict claim');
    await expect(cliCapture('claim', '1', '--json', 'bogus')).rejects.toThrow('Unexpected claim arguments');
  });
});
