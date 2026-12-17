// Offline tests for the CAL-7 collector: a fake GitHub, interruptions at every stage, unrelated
// publish runs, missing evidence, failed-build SHA extraction and the measured-collection gate.
// Run: node --test scripts/cal7.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCell, parseMergeBase, parseTrigger, approvalProblems, smokeDigest, fixtureProblems, fixtureIdentity, NeedsPerson } from './cal7-lib.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const MAIN = 'm'.repeat(40);
const MB = 'b'.repeat(40);
let seq = 0;
const hex = () => (++seq).toString(16).padStart(40, '0');

/** A fake GitHub + clone. `scan` decides each scan's outcome; `extraPublishes` adds unrelated runs. */
function world(opts = {}) {
  const w = { t: 0, remote: {}, commits: new Set(), prs: [], scans: {}, publishes: [], checks: {}, logs: {}, pushes: {}, saved: null, calls: 0, main: MAIN };
  // evidence goes to real files under a temporary directory, as the CLI writes it
  w.evidenceDir = mkdtempSync(join(tmpdir(), 'cal7-evidence-'));
  w.evidencePath = (cellId, n, push, name) => join(w.evidenceDir, cellId, `a${n}`, `push${push}`, name);
  w.readEvidence = (cellId, n, push, name) => { const p = w.evidencePath(cellId, n, push, name); return existsSync(p) ? readFileSync(p, 'utf8') : null; };
  const scanOutcome = opts.scan ?? (() => 'success');
  const mergeBaseLine = opts.mergeBaseLine ?? true;
  w.io = {
    now: () => w.t, iso: () => new Date(Date.UTC(2026, 11, 18) + w.t).toISOString(),
    sleep: async (ms) => { w.t += ms; },
    save: (s) => { w.saved = JSON.parse(JSON.stringify(s)); },
    mainSha: () => w.main,
    remoteBranchSha: (b) => w.remote[b] ?? null,
    hasCommit: (sha) => w.commits.has(sha),
    push: (branch, sha) => {
      w.remote[branch] = sha; w.pushes[branch] = (w.pushes[branch] ?? 0) + 1;
      // GitHub reacts: a scan run for the PR head, then (if it succeeds) a publish + check
      const id = 1000 + Object.keys(w.scans).length;
      const conclusion = scanOutcome(sha, branch);
      const failedBuild = branch.includes('X2') && (w.pushes[branch] === 2);
      w.scans[sha] = { id, attempt: 1, status: 'completed', conclusion, started: w.io.iso(), finished: w.io.iso() };
      w.logs[id] = [
        mergeBaseLine ? `2026-12-18T00:00:00.0Z local-build: strict merge-base mode (merge-base ${MB}).` : '2026-12-18T00:00:00.0Z starting',
        failedBuild ? '2026-12-18T00:00:01.0Z CAL-7 planted build failure' : `2026-12-18T00:00:01.0Z local-build: base ${MB.slice(0, 7)} on http://127.0.0.1:1, head on http://127.0.0.1:2.`,
        opts.status404 ? '2026-12-18T00:00:02.0Z route http://127.0.0.1:2/form.html returned HTTP 404; not scanned' : '',
      ].join('\n');
      if (opts.emptyLog?.(sha)) w.logs[id] = '';
      for (const u of opts.extraPublishes ?? []) w.publishes.push({ id: 5000 + w.publishes.length, status: 'completed', conclusion: 'success', log: u });
      if (conclusion === 'success' && !opts.noPublish) {
        const pid = 9000 + w.publishes.length;
        w.publishes.push({ id: pid, status: 'completed', conclusion: opts.publishConclusion ?? 'success', log: `CAL-7 trigger run=${id} sha=${sha} event=pull_request\nMergeDelta publish: published` });
        if ((opts.publishConclusion ?? 'success') === 'success') w.checks[sha] = { status: 'completed', conclusion: 'neutral', title: 'MergeDelta' };
      }
    },
    commitChange: (branch, parent) => { const sha = hex(); w.commits.add(sha); return sha; },
    findPr: (branch) => w.prs.find((p) => p.branch === branch && p.open)?.n ?? null,
    openPr: (branch) => { const n = w.prs.length + 1; w.prs.push({ n, branch, open: true }); return n; },
    prHeadSha: (n) => w.remote[w.prs[n - 1].branch],
    closePr: (n) => { w.prs[n - 1].open = false; },
    scanRunFor: (sha) => w.scans[sha] ?? null,
    publishRunsSince: () => w.publishes.map(({ id, status, conclusion }) => ({ id, status, conclusion })),
    runLog: (id) => w.logs[id] ?? w.publishes.find((p) => p.id === id)?.log ?? '',
    checkFor: (sha) => w.checks[sha] ?? null,
    writeEvidence: (cellId, n, push, name, body) => { const p = w.evidencePath(cellId, n, push, name); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); },
    buildAt: (sha) => opts.baseBuildFails ? { mergeBase: sha, exit: 1, output: 'boom', dist: {} } : { mergeBase: sha, exit: 0, output: 'ok', dist: { 'form.html': 'x' } },
  };
  return w;
}

/** Wraps io so the Nth outside call throws, simulating the process dying there. */
function crashing(io, at) {
  let n = 0;
  const wrapped = {};
  for (const [k, f] of Object.entries(io)) wrapped[k] = (...a) => { if (++n === at) throw new Error(`CRASH at call ${at} (${k})`); return f(...a); };
  return wrapped;
}

const cells = {
  C: { id: 'smoke-C-1', phase: 'smoke', scenario: 'C', rule: 'control', n: 1 },
  RF: { id: 'smoke-RF-image-alt', phase: 'smoke', scenario: 'RF', rule: 'image-alt', n: 1 },
  X1: { id: 'smoke-X1-image-alt', phase: 'smoke', scenario: 'X1', rule: 'image-alt', n: 1 },
  X2: { id: 'smoke-X2-image-alt', phase: 'smoke', scenario: 'X2', rule: 'image-alt', n: 1 },
};

function assertCollected(w, state, cell) {
  const rec = state.cells[cell.id];
  assert.equal(rec.result, 'collected');
  const att = rec.attempts.at(-1);
  const n = cell.scenario === 'C' ? 1 : 2;
  assert.equal(att.pushes.length, n);
  for (const s of att.pushes) {
    assert.equal(s.stage, 'done');
    assert.ok(s.scanRun && s.publishRun && s.logSha256, `push ${s.push} has its runs and evidence`);
    assert.match(w.runLog(s.publishRun) ?? w.io.runLog(s.publishRun), new RegExp(`run=${s.scanRun} sha=${s.sha}`));
  }
  assert.equal(w.pushes[att.branch], n, 'each push went to GitHub exactly once');
  assert.equal(w.prs.filter((p) => p.branch === att.branch).length, 1, 'exactly one PR');
}

test('happy path: control, fix, 404 and failed build are collected with their evidence', async () => {
  for (const cell of Object.values(cells)) {
    const w = world(); w.runLog = w.io.runLog;
    const state = { cells: {} };
    assert.equal(await runCell(w.io, state, cell), 'collected');
    assertCollected(w, state, cell);
    if (cell.scenario === 'X2') assert.deepEqual(state.cells[cell.id].attempts[0].pushes[1].baseBuild.mergeBase, MB);
  }
});

test('an interruption at ANY outside call resumes to the same result, never re-pushing or skipping', async () => {
  for (const cell of Object.values(cells)) {
    // count the calls of an uninterrupted run, then crash at each one in turn
    const probe = world(); let total = 0;
    const counting = Object.fromEntries(Object.entries(probe.io).map(([k, f]) => [k, (...a) => { total++; return f(...a); }]));
    await runCell(counting, { cells: {} }, cell);
    assert.ok(total > 15, `${cell.id}: ${total} outside calls to interrupt`);
    console.log(`# ${cell.id}: interrupted at each of ${total} outside calls`);
    for (let at = 1; at <= total; at++) {
      const w = world(); w.runLog = w.io.runLog;
      let state = { cells: {} };
      await assert.rejects(runCell(crashing(w.io, at), state, cell), /CRASH/);
      // a fresh process: only what was saved survives
      state = w.saved ?? { cells: {} };
      assert.equal(await runCell(w.io, state, cell), 'collected', `crash at call ${at}`);
      assertCollected(w, state, cell);
      assert.ok(state.cells[cell.id].attempts.length === 1, `crash at call ${at}: no attempt was wasted`);
    }
  }
});

test('the bug Codex reproduced: a recorded push with no PR, scan or publish is never "collected"', async () => {
  const w = world({ noPublish: true }); w.runLog = w.io.runLog;
  const state = { cells: {} };
  // stop the process right after the commit is recorded, before it reaches GitHub
  const io = { ...w.io, remoteBranchSha: () => { throw new Error('CRASH before the push'); } };
  await assert.rejects(runCell(io, state, cells.C), /CRASH/);
  const saved = w.saved;
  assert.equal(saved.cells[cells.C.id].attempts[0].pushes[0].stage, 'committed');
  assert.notEqual(saved.cells[cells.C.id].result, 'collected');
  // resuming with GitHub still never publishing: the cell can't be collected without evidence
  const after = await runCell(w.io, saved, cells.C);
  assert.equal(after, 'missing');
  for (const a of saved.cells[cells.C.id].attempts) assert.ok(a.pushes.every((s) => s.stage !== 'done'));
});

test('unrelated publish runs are never matched; only the one naming this scan run and SHA', async () => {
  const unrelated = [
    'CAL-7 trigger run=1 sha=' + 'f'.repeat(40) + ' event=pull_request',
    'no trigger line at all',
    'CAL-7 trigger run=1000 sha=' + 'e'.repeat(40) + ' event=pull_request', // right run id, wrong SHA
  ];
  const w = world({ extraPublishes: unrelated }); w.runLog = w.io.runLog;
  const state = { cells: {} };
  assert.equal(await runCell(w.io, state, cells.C), 'collected');
  const s = state.cells[cells.C.id].attempts[0].pushes[0];
  assert.ok(s.publishRun >= 9000, 'the matched publish is the real one');
});

test('no matching publish: an infrastructure failure, replaced at most twice, then "missing"', async () => {
  const w = world({ noPublish: true, extraPublishes: ['CAL-7 trigger run=1 sha=' + 'f'.repeat(40) + ' event=pull_request'] });
  const state = { cells: {} };
  assert.equal(await runCell(w.io, state, cells.C), 'missing');
  const atts = state.cells[cells.C.id].attempts;
  assert.equal(atts.length, 3);
  for (const a of atts) assert.match(a.infra, /no publish run/);
  assert.ok(w.prs.every((p) => !p.open), 'every failed attempt\'s PR is closed');
});

test('missing scan log: infrastructure failure, then a clean replacement collects', async () => {
  let first = true;
  const w = world({ emptyLog: () => { const r = first; first = false; return r; } }); w.runLog = w.io.runLog;
  const state = { cells: {} };
  assert.equal(await runCell(w.io, state, cells.C), 'collected');
  assert.equal(state.cells[cells.C.id].attempts[0].infra, 'scan log unavailable');
});

test('a failed scan run is infrastructure, never collected', async () => {
  const w = world({ scan: () => 'failure' });
  const state = { cells: {} };
  assert.equal(await runCell(w.io, state, cells.C), 'missing');
});

test('failed-build proof: the merge-base comes from the strict-mode line, and is built independently', async () => {
  assert.equal(parseMergeBase(`x\nlocal-build: strict merge-base mode (merge-base ${MB}).\ny`), MB);
  assert.equal(parseMergeBase(`local-build: base ${MB.slice(0, 7)} on http://a, head on http://b.`), null, 'the post-build line is not used');
  assert.equal(parseMergeBase('local-build: strict merge-base mode (merge-base unresolved).'), null);

  const noLine = world({ mergeBaseLine: false });
  await assert.rejects(runCell(noLine.io, { cells: {} }, cells.X2), NeedsPerson);

  const badBase = world({ baseBuildFails: true });
  await assert.rejects(runCell(badBase.io, { cells: {} }, cells.X2), /independent build of merge-base/);
});

test('trigger parsing is exact', () => {
  assert.deepEqual(parseTrigger(`CAL-7 trigger run=42 sha=${MB} event=pull_request`), { run: 42, sha: MB, event: 'pull_request' });
  assert.equal(parseTrigger('CAL-7 trigger run= sha= event='), null);
});

test('a remote branch at an unexpected commit stops for a person; nothing is forced', async () => {
  const w = world(); w.runLog = w.io.runLog;
  const state = { cells: {} };
  await assert.rejects(runCell(crashing(w.io, 3), state, cells.C), /CRASH/);
  const branch = w.saved.cells[cells.C.id].attempts[0].branch;
  w.remote[branch] = 'c'.repeat(40);
  await assert.rejects(runCell(w.io, w.saved, cells.C), NeedsPerson);
  assert.equal(w.remote[branch], 'c'.repeat(40));
});

/** A real copy of this fixture (src, fixtures, configs, workflows, schedule) in a temporary directory. */
function fixtureCopy() {
  const d = mkdtempSync(join(tmpdir(), 'cal7-fixture-'));
  for (const p of ['src', 'fixtures', 'scripts', '.github', 'build.mjs', 'perf.config.json']) cpSync(join(REPO_ROOT, p), join(d, p), { recursive: true });
  return d;
}

test('fixture: every file in the manifest is recomputed; a changed file with an unchanged manifest is caught', () => {
  const d = fixtureCopy();
  try {
    assert.deepEqual(fixtureProblems(d), []);
    const before = fixtureIdentity(d);
    // Codex's reproduction: edit src/form.html, leave CHECKSUMS.sha256 as it was
    writeFileSync(join(d, 'src/form.html'), readFileSync(join(d, 'src/form.html'), 'utf8').replace('Join the library', 'Join us'));
    assert.deepEqual(fixtureProblems(d), ["src/form.html doesn't match fixtures/CHECKSUMS.sha256"]);
    assert.notEqual(fixtureIdentity(d), before, 'the identity covers the files, not only the manifest');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('fixture: perf.config.json, a plant, a missing file and the workflows all change or fail the identity', () => {
  const d = fixtureCopy();
  try {
    const base = fixtureIdentity(d);
    writeFileSync(join(d, 'perf.config.json'), readFileSync(join(d, 'perf.config.json'), 'utf8').replace('"runs": 3', '"runs": 1'));
    assert.ok(fixtureProblems(d).includes("perf.config.json doesn't match fixtures/CHECKSUMS.sha256"));
    assert.notEqual(fixtureIdentity(d), base);
    cpSync(join(REPO_ROOT, 'perf.config.json'), join(d, 'perf.config.json'));
    assert.equal(fixtureIdentity(d), base, 'restoring the file restores the identity');

    rmSync(join(d, 'fixtures/target-size/form.html'));
    assert.ok(fixtureProblems(d).includes('fixtures/target-size/form.html missing'));
    cpSync(join(REPO_ROOT, 'fixtures/target-size/form.html'), join(d, 'fixtures/target-size/form.html'));

    // the workflows aren't in the manifest, but they are in the identity
    writeFileSync(join(d, '.github/workflows/mergedelta-publish.yml'), readFileSync(join(d, '.github/workflows/mergedelta-publish.yml'), 'utf8') + '# edited\n');
    assert.notEqual(fixtureIdentity(d), base);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

/** Collects the given smoke cells and returns what the approval gate needs. */
async function collectedSmoke(cellsToRun) {
  const w = world(); w.runLog = w.io.runLog;
  const state = { cells: {} };
  for (const cell of cellsToRun) await runCell(w.io, state, cell);
  const files = { fixtureProblems: [], identity: 'id', head: MAIN, main: MAIN, checksums: 'c', schedule: 's', scanWorkflow: `uses: mergedelta/action/scan@${'a'.repeat(40)} # v1.7.1`, publishWorkflow: 'p' };
  return { w, state, files };
}

test('measured collection is refused until every smoke cell is collected and the approval matches', async () => {
  const schedule = { smokeScans: 5, smoke: [cells.C, cells.RF, cells.X2] };
  const empty = approvalProblems({ fixtureProblems: [], head: MAIN, main: MAIN }, { cells: {} }, schedule, null, () => null);
  assert.ok(empty.some((p) => /not collected/.test(p)) && empty.includes('no collection baseline recorded'));

  const { w, state, files } = await collectedSmoke(schedule.smoke);
  assert.equal(state.baseline, MAIN, 'the smoke run recorded its main commit');
  assert.deepEqual(approvalProblems(files, state, schedule, null, w.readEvidence), ['no approval file']);
  const approval = { ...smokeDigest(files, state, schedule), approvedBy: 'Karthick' };
  assert.equal(approval.fixtureCommit, MAIN);
  assert.deepEqual(approvalProblems(files, state, schedule, approval, w.readEvidence), []);

  assert.ok(approvalProblems({ ...files, identity: 'changed' }, state, schedule, approval, w.readEvidence).some((p) => /fixtureIdentity/.test(p)), 'a changed fixture voids the approval');
  assert.ok(approvalProblems({ ...files, fixtureProblems: ['src/form.html doesn\'t match'] }, state, schedule, approval, w.readEvidence).length > 0);
  assert.ok(approvalProblems({ ...files, scanWorkflow: files.scanWorkflow.replace('a', 'b') }, state, schedule, approval, w.readEvidence).some((p) => /release|workflows/.test(p)));
  assert.ok(approvalProblems({ ...files, main: 'f'.repeat(40) }, state, schedule, approval, w.readEvidence).some((p) => /not the smoke baseline/.test(p)), 'a moved main voids it');
  assert.ok(approvalProblems({ ...files, head: 'f'.repeat(40) }, state, schedule, approval, w.readEvidence).some((p) => /this checkout/.test(p)));
  assert.ok(approvalProblems(files, state, schedule, { ...approval, approvedBy: '' }, w.readEvidence).some((p) => /approver/.test(p)));

  const broken = JSON.parse(JSON.stringify(state));
  delete broken.cells[cells.RF.id].attempts.at(-1).pushes[1].publishRun;
  assert.ok(approvalProblems(files, broken, schedule, approval, w.readEvidence).some((p) => /evidence incomplete/.test(p)));
});

test('saved evidence is re-read from disk: an edited or deleted log or base-build proof fails the gate', async () => {
  const schedule = { smokeScans: 5, smoke: [cells.C, cells.RF, cells.X2] };
  const { w, state, files } = await collectedSmoke(schedule.smoke);
  const approval = { ...smokeDigest(files, state, schedule), approvedBy: 'Karthick' };
  const gate = () => approvalProblems(files, state, schedule, approval, w.readEvidence);
  assert.deepEqual(gate(), []);

  const log = w.evidencePath(cells.RF.id, 1, 2, 'scan.log.txt');
  const original = readFileSync(log, 'utf8');
  writeFileSync(log, original + 'tampered\n');
  assert.deepEqual(gate(), ['smoke cell smoke-RF-image-alt push 2: saved scan log changed']);
  rmSync(log);
  assert.deepEqual(gate(), ['smoke cell smoke-RF-image-alt push 2: saved scan log missing']);
  writeFileSync(log, original);
  assert.deepEqual(gate(), []);

  const proof = w.evidencePath(cells.X2.id, 1, 2, 'base-build.json');
  const p = readFileSync(proof, 'utf8');
  writeFileSync(proof, p.replace('"exit": 0', '"exit": 0 '));
  assert.deepEqual(gate(), ['smoke cell smoke-X2-image-alt: saved base-build proof changed']);
  rmSync(proof);
  assert.deepEqual(gate(), ['smoke cell smoke-X2-image-alt: saved base-build proof missing']);
});

test('collection is bound to one main commit: a moved main stops the next cell for a person', async () => {
  const w = world(); w.runLog = w.io.runLog;
  const state = { cells: {} };
  assert.equal(await runCell(w.io, state, cells.C), 'collected');
  assert.equal(state.baseline, MAIN);
  w.main = 'd'.repeat(40);
  await assert.rejects(runCell(w.io, state, cells.RF), /main moved from the collection baseline/);
  assert.equal(state.cells[cells.RF.id].attempts[0].pushes.length, 0, 'nothing was committed on the moved main');
});

test('a closed PR left on the same branch name by an aborted run is never taken as this attempt\'s PR', async () => {
  const w = world(); w.runLog = w.io.runLog;
  // an earlier, aborted run: PR #1 on the branch this attempt will use, closed
  w.prs.push({ n: 1, branch: 'cal7/control/smoke-C-1-a1', open: false });
  const state = { cells: {} };
  assert.equal(await runCell(w.io, state, cells.C), 'collected');
  assert.equal(state.cells[cells.C.id].attempts[0].pr, 2, 'a new PR was opened');
});
