#!/usr/bin/env node
// CAL-7 collection script (plan: docs/calibration/PLAN-CAL-7-A11Y-SEO-RULES.md in the MergeDelta repo).
//
//   node scripts/cal7.mjs run --phase smoke            run the 19 smoke scans, then stop
//   node scripts/cal7.mjs run --phase measured [--limit N]   run measured cells in schedule order
//   node scripts/cal7.mjs status                       print progress from the state file
//
// One cell at a time, one push at a time: each push waits for its scan AND its publish to finish
// before the next. Resumable: progress lives in .cal7-state/state.json, keyed by cell id and
// push, with each step's commit SHA and run ids. A restart skips completed steps and never
// pushes a completed step again. Evidence for every attempt (valid or not) goes to
// .cal7-state/evidence/<cell>/<attempt>/.
//
// This script only collects. It judges nothing experimental: detection, attribution, false
// alarms and fix verification are judged from the exported results, after collection. It
// classifies only infrastructure failures (a run that didn't complete or publish), which the
// plan allows to be replaced, at most twice per cell.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = 'KarthickAthlet/mergedelta-cal-quality';
const ID = ['-c', 'user.name=KarthickAthlet', '-c', 'user.email=15209477+KarthickAthlet@users.noreply.github.com'];
const STATE_DIR = '.cal7-state';
const STATE = join(STATE_DIR, 'state.json');
const MAX_REPLACEMENTS = 2;
const SCAN_TIMEOUT_MS = 30 * 60_000;
const PUBLISH_TIMEOUT_MS = 15 * 60_000;

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, ...opts }).trim();
const git = (...a) => sh('git', a);
const gitId = (...a) => sh('git', [...ID, ...a]);
const gh = (...a) => sh('gh', a);
const ghJson = (...a) => JSON.parse(gh('api', ...a));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const log = (m) => console.log(`[${now()}] ${m}`);

const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { cells: {} });
const save = (s) => { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(STATE, JSON.stringify(s, null, 1) + '\n'); };
const schedule = JSON.parse(readFileSync('scripts/schedule.json', 'utf8'));

/** The change each push makes, on top of the branch, as a commit. */
function applyPush(cell, push) {
  const s = cell.scenario;
  if (s === 'C') { writeFileSync('CONTROL.md', `CAL-7 control ${cell.id}, attempt marker ${now()}\n`); return 'CAL-7 control: README-only change'; }
  if (push === 1) { copyFileSync(join('fixtures', cell.rule, 'form.html'), 'src/form.html'); return `CAL-7 ${cell.rule}: plant the regression on /form.html`; }
  if (s === 'RF') { git('checkout', 'origin/main', '--', 'src/form.html'); return `CAL-7 ${cell.rule}: restore /form.html (fix)`; }
  if (s === 'X1') { git('rm', '-q', 'src/form.html'); return `CAL-7 ${cell.rule}: delete /form.html (404)`; }
  if (s === 'X2') { copyFileSync(join('fixtures', 'build-fail', 'build.mjs'), 'build.mjs'); return `CAL-7 ${cell.rule}: make the build fail`; }
  throw new Error(`no push ${push} for ${s}`);
}

/** Waits for the MergeDelta scan run of `sha`, then for the publish run triggered by it. */
async function waitForRuns(sha) {
  const start = Date.now();
  let scan = null;
  while (Date.now() - start < SCAN_TIMEOUT_MS) {
    const runs = ghJson(`repos/${REPO}/actions/runs?head_sha=${sha}&event=pull_request`).workflow_runs.filter((r) => r.name === 'MergeDelta scan');
    scan = runs.sort((a, b) => b.id - a.id)[0] ?? null;
    if (scan !== null && scan.status === 'completed') break;
    await sleep(20_000);
  }
  if (scan === null || scan.status !== 'completed') return { scan, publish: null, infra: 'scan run did not complete in time' };
  if (scan.conclusion !== 'success') return { scan, publish: null, infra: `scan run concluded ${scan.conclusion}` };
  // The publish run is a workflow_run on the default branch, so its head_sha is main's, not the
  // PR's: it's the first publish run created after this scan finished (one cell runs at a time).
  // Its success is confirmed by the MergeDelta check run it posts on the PR's head commit.
  const pubStart = Date.now();
  let publish = null, check = null;
  while (Date.now() - pubStart < PUBLISH_TIMEOUT_MS) {
    const runs = ghJson(`repos/${REPO}/actions/runs?event=workflow_run&per_page=30`).workflow_runs
      .filter((r) => r.name === 'MergeDelta publish' && Date.parse(r.created_at) >= Date.parse(scan.updated_at) - 5_000);
    publish = runs.sort((a, b) => a.id - b.id)[0] ?? null;
    check = ghJson(`repos/${REPO}/commits/${sha}/check-runs`).check_runs.find((c) => c.name === 'MergeDelta') ?? null;
    if (publish !== null && publish.status === 'completed' && (publish.conclusion !== 'success' || check?.status === 'completed')) break;
    await sleep(15_000);
  }
  if (publish === null || publish.status !== 'completed') return { scan, publish, check, infra: 'publish run did not complete in time' };
  if (publish.conclusion !== 'success') return { scan, publish, check, infra: `publish run concluded ${publish.conclusion}` };
  if (check?.status !== 'completed') return { scan, publish, check, infra: 'no MergeDelta check run on the head commit' };
  return { scan, publish, check, infra: null };
}

/** The scan log lines the plan names as evidence; the whole log is kept too (GitHub expires it). */
function collectEvidence(dir, runId) {
  let full = '';
  try { full = sh('gh', ['run', 'view', String(runId), '-R', REPO, '--log'], { maxBuffer: 256 << 20 }); } catch (e) { full = `log unavailable: ${e.message}`; }
  writeFileSync(join(dir, 'scan.log.txt'), full);
  const lines = full.split('\n').map((l) => l.replace(/^.*?Z /, '')).filter((l) => /returned HTTP|failed to load|local-build|CAL-7 (planted build failure|build:)|exit code|Scanner release/.test(l));
  writeFileSync(join(dir, 'evidence.txt'), lines.join('\n') + '\n');
  return lines;
}

/** R→X2: build the merge-base the scan recorded, independently, and keep the proof. */
function verifyBaseBuild(dir, lines) {
  const m = lines.map((l) => /local-build: base ([0-9a-f]{7,40}) on /.exec(l)).find(Boolean);
  const shown = m?.[1] ?? null;
  if (shown === null) return { ok: false, reason: 'no base SHA in the scan log' };
  const full = git('rev-parse', shown);
  const work = mkdtempSync(join(tmpdir(), 'cal7-base-'));
  try {
    sh('git', ['worktree', 'add', '--detach', '-q', work, full]);
    let exit = 0, out = '';
    try { out = sh('node', ['build.mjs'], { cwd: work }); } catch (e) { exit = e.status ?? 1; out = String(e.stdout ?? '') + String(e.stderr ?? ''); }
    const sums = {};
    if (exit === 0) for (const f of readdirSync(join(work, 'dist')).sort()) sums[f] = createHash('sha256').update(readFileSync(join(work, 'dist', f))).digest('hex');
    const proof = { mergeBase: full, exit, output: out, dist: sums };
    writeFileSync(join(dir, 'base-build.json'), JSON.stringify(proof, null, 1) + '\n');
    return { ok: exit === 0, proof };
  } finally {
    sh('git', ['worktree', 'remove', '--force', work]);
  }
}

async function runCell(state, cell) {
  const rec = (state.cells[cell.id] ??= { cell, attempts: [] });
  if (rec.done) return;
  while (true) {
    let att = rec.attempts.at(-1);
    if (att === undefined || att.status === 'infra-failed') {
      const replaced = rec.attempts.filter((a) => a.status === 'infra-failed').length;
      if (replaced > MAX_REPLACEMENTS) { rec.done = true; rec.result = 'missing (infrastructure failures after two replacements)'; save(state); log(`${cell.id}: missing`); return; }
      att = { n: rec.attempts.length + 1, status: 'open', branch: `cal7/${cell.rule}/${cell.id}-a${rec.attempts.length + 1}`, pushes: [] };
      rec.attempts.push(att); save(state);
    }
    const nPushes = cell.scenario === 'C' ? 1 : 2;
    git('fetch', '-q', 'origin', 'main');
    for (let p = att.pushes.length + 1; p <= nPushes; p++) {
      // resume-safe: the branch is rebuilt from the recorded pushes, never re-pushed
      if (p === 1) { git('checkout', '-q', '-B', att.branch, 'origin/main'); }
      else { git('checkout', '-q', '-B', att.branch, att.pushes[p - 2].sha); }
      const msg = applyPush(cell, p);
      git('add', '-A');
      gitId('commit', '-q', '-m', msg);
      const sha = git('rev-parse', 'HEAD');
      // a push that the remote rejects (a crash after pushing but before saving) stops the run
      // for a person to look at; it is never forced
      git('push', '-q', ...(p === 1 ? ['-u'] : []), 'origin', att.branch);
      const step = { push: p, sha, pushedAt: now() };
      att.pushes.push(step); save(state);
      if (p === 1 && att.pr === undefined) {
        const pr = ghJson(`repos/${REPO}/pulls`, '-f', `title=CAL-7 ${cell.id} (attempt ${att.n})`, '-f', `head=${att.branch}`, '-f', 'base=main',
          '-f', `body=CAL-7 calibration ${cell.phase} cell \`${cell.id}\`: scenario ${cell.scenario}, rule \`${cell.rule}\`, attempt ${att.n}. Generated by scripts/cal7.mjs. Not to be merged.`);
        att.pr = pr.number; save(state);
        log(`${cell.id}: PR #${pr.number}`);
      }
      log(`${cell.id} a${att.n} push ${p}: ${sha.slice(0, 7)}; waiting for scan and publish`);
      const runs = await waitForRuns(sha);
      const dir = join(STATE_DIR, 'evidence', cell.id, `a${att.n}`, `push${p}`);
      mkdirSync(dir, { recursive: true });
      Object.assign(step, { scanRun: runs.scan?.id ?? null, scanAttempt: runs.scan?.run_attempt ?? null, scanConclusion: runs.scan?.conclusion ?? null,
        publishRun: runs.publish?.id ?? null, publishConclusion: runs.publish?.conclusion ?? null,
        check: runs.check ? { conclusion: runs.check.conclusion, title: runs.check.output?.title ?? null } : null, finishedAt: now(),
        wallMs: runs.scan ? Date.parse(runs.scan.updated_at) - Date.parse(runs.scan.run_started_at ?? runs.scan.created_at) : null });
      if (runs.scan?.id) step.evidence = collectEvidence(dir, runs.scan.id);
      if (cell.scenario === 'X2' && p === 2) step.baseBuild = verifyBaseBuild(dir, step.evidence ?? []);
      if (runs.infra !== null) {
        att.status = 'infra-failed'; att.infra = runs.infra; save(state);
        log(`${cell.id} a${att.n}: infrastructure failure (${runs.infra}); replacing`);
        try { gh('api', '-X', 'PATCH', `repos/${REPO}/pulls/${att.pr}`, '-f', 'state=closed'); } catch { /* already closed */ }
        break;
      }
      save(state);
    }
    if (att.status === 'infra-failed') continue;
    att.status = 'collected';
    try { gh('api', '-X', 'PATCH', `repos/${REPO}/pulls/${att.pr}`, '-f', 'state=closed'); } catch { /* already closed */ }
    rec.done = true; rec.result = 'collected'; save(state);
    log(`${cell.id}: collected`);
    return;
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const state = load();
  if (cmd === 'status') {
    for (const phase of ['smoke', 'measured']) {
      const cells = schedule[phase];
      const done = cells.filter((c) => state.cells[c.id]?.done).length;
      console.log(`${phase}: ${done}/${cells.length} cells done`);
    }
    return;
  }
  if (cmd !== 'run') throw new Error('usage: cal7.mjs run --phase smoke|measured [--limit N] | status');
  const phase = rest[rest.indexOf('--phase') + 1];
  const limit = rest.includes('--limit') ? Number(rest[rest.indexOf('--limit') + 1]) : Infinity;
  if (!['smoke', 'measured'].includes(phase)) throw new Error('--phase smoke|measured');
  if (phase === 'measured' && !existsSync(join(STATE_DIR, 'SMOKE_APPROVED'))) throw new Error('measured collection needs .cal7-state/SMOKE_APPROVED (written only after the smoke report is reviewed and approved)');
  if (git('status', '--porcelain') !== '') throw new Error('working tree not clean');
  let ran = 0;
  for (const cell of schedule[phase]) {
    if (state.cells[cell.id]?.done) continue;
    if (ran >= limit) break;
    await runCell(state, cell);
    ran++;
  }
  git('checkout', '-q', 'main');
  log(`${phase}: stopped after ${ran} cell(s)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
