// Offline tests for the CAL-7 collector: a fake GitHub, interruptions at every stage, unrelated
// publish runs, missing evidence, failed-build SHA extraction and the measured-collection gate.
// Run: node --test scripts/cal7.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCell, parseMergeBase, parseTrigger, approvalProblems, smokeDigest, NeedsPerson } from './cal7-lib.mjs';

const MAIN = 'm'.repeat(40);
const MB = 'b'.repeat(40);
let seq = 0;
const hex = () => (++seq).toString(16).padStart(40, '0');

/** A fake GitHub + clone. `scan` decides each scan's outcome; `extraPublishes` adds unrelated runs. */
function world(opts = {}) {
  const w = { t: 0, remote: {}, commits: new Set(), prs: [], scans: {}, publishes: [], checks: {}, logs: {}, pushes: {}, saved: null, calls: 0 };
  const scanOutcome = opts.scan ?? (() => 'success');
  const mergeBaseLine = opts.mergeBaseLine ?? true;
  w.io = {
    now: () => w.t, iso: () => new Date(Date.UTC(2026, 11, 18) + w.t).toISOString(),
    sleep: async (ms) => { w.t += ms; },
    save: (s) => { w.saved = JSON.parse(JSON.stringify(s)); },
    mainSha: () => MAIN,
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
    findPr: (branch) => w.prs.find((p) => p.branch === branch)?.n ?? null,
    openPr: (branch) => { const n = w.prs.length + 1; w.prs.push({ n, branch, open: true }); return n; },
    prHeadSha: (n) => w.remote[w.prs[n - 1].branch],
    closePr: (n) => { w.prs[n - 1].open = false; },
    scanRunFor: (sha) => w.scans[sha] ?? null,
    publishRunsSince: () => w.publishes.map(({ id, status, conclusion }) => ({ id, status, conclusion })),
    runLog: (id) => w.logs[id] ?? w.publishes.find((p) => p.id === id)?.log ?? '',
    checkFor: (sha) => w.checks[sha] ?? null,
    writeEvidence: () => undefined,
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

test('measured collection is refused until every smoke cell is collected and the approval matches', async () => {
  const schedule = { smokeScans: 3, smoke: [cells.C, cells.RF] };
  const files = { checksums: 'c', schedule: 's', scanWorkflow: `uses: mergedelta/action/scan@${'a'.repeat(40)} # v1.7.1`, publishWorkflow: 'p' };
  const state = { cells: {} };
  assert.ok(approvalProblems(files, state, schedule, null).some((p) => /not collected/.test(p)), 'nothing collected');

  for (const cell of schedule.smoke) { const w = world(); await runCell(w.io, state, cell); }
  assert.deepEqual(approvalProblems(files, state, schedule, null), ['no approval file']);

  const approval = { ...smokeDigest(files, state, schedule), approvedBy: 'Karthick' };
  assert.deepEqual(approvalProblems(files, state, schedule, approval), []);

  assert.ok(approvalProblems({ ...files, checksums: 'changed' }, state, schedule, approval).some((p) => /fixture/.test(p)), 'a changed fixture voids the approval');
  assert.ok(approvalProblems({ ...files, scanWorkflow: files.scanWorkflow.replace('a', 'b') }, state, schedule, approval).some((p) => /release|workflows/.test(p)));
  assert.ok(approvalProblems(files, state, schedule, { ...approval, approvedBy: '' }).some((p) => /approver/.test(p)));

  const broken = JSON.parse(JSON.stringify(state));
  delete broken.cells[cells.RF.id].attempts.at(-1).pushes[1].publishRun;
  assert.ok(approvalProblems(files, broken, schedule, approval).some((p) => /evidence incomplete/.test(p)));
});
