#!/usr/bin/env node
// CAL-7 collection script (plan: docs/calibration/PLAN-CAL-7-A11Y-SEO-RULES.md in the MergeDelta repo).
//
//   node scripts/cal7.mjs run --phase smoke                 the 19 smoke scans, then stop
//   node scripts/cal7.mjs digest                            what a smoke approval must name
//   node scripts/cal7.mjs run --phase measured [--limit N]  measured cells, in schedule order
//   node scripts/cal7.mjs status
//
// The logic, and the stages it persists, are in cal7-lib.mjs; this file is the real I/O.
// Measured collection is refused until .cal7-state/smoke-approval.json names the current
// fixture, schedule, workflows, release and smoke records (see `digest`), all ten smoke cells
// are collected with their evidence, and an approver is named.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { runCell, approvalProblems, smokeDigest, fixtureProblems, fixtureIdentity, NeedsPerson } from './cal7-lib.mjs';

const REPO = 'KarthickAthlet/mergedelta-cal-quality';
const ID = ['-c', 'user.name=KarthickAthlet', '-c', 'user.email=15209477+KarthickAthlet@users.noreply.github.com'];
const STATE_DIR = '.cal7-state';
const STATE = join(STATE_DIR, 'state.json');
const APPROVAL = join(STATE_DIR, 'smoke-approval.json');

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20, ...opts }).trim();
const git = (...a) => sh('git', a);
const api = (...a) => JSON.parse(sh('gh', ['api', ...a]));
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

const io = {
  now: () => Date.now(),
  iso: () => new Date().toISOString(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  save: (s) => { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(STATE + '.tmp', JSON.stringify(s, null, 1) + '\n'); renameSync(STATE + '.tmp', STATE); },
  // an explicit refspec: a clone may have no default fetch refspec (e.g. one cloned while empty)
  mainSha: () => { git('fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main'); return git('rev-parse', 'refs/remotes/origin/main'); },
  remoteBranchSha: (branch) => { const out = git('ls-remote', 'origin', `refs/heads/${branch}`); return out === '' ? null : out.split(/\s+/)[0]; },
  hasCommit: (sha) => { try { git('cat-file', '-e', `${sha}^{commit}`); return true; } catch { return false; } },
  push: (branch, sha) => git('push', '-q', 'origin', `${sha}:refs/heads/${branch}`),
  commitChange: (branch, parent, change) => {
    git('checkout', '-q', '-B', branch, parent);
    for (const [to, from] of Object.entries(change.copy ?? {})) writeFileSync(to, readFileSync(from));
    for (const [to, body] of Object.entries(change.write ?? {})) writeFileSync(to, body);
    for (const f of change.fromMain ?? []) git('checkout', 'refs/remotes/origin/main', '--', f);
    for (const f of change.remove ?? []) git('rm', '-q', f);
    git('add', '-A');
    sh('git', [...ID, 'commit', '-q', '-m', change.message]);
    return git('rev-parse', 'HEAD');
  },
  // open PRs only: a PR this attempt opened before an interruption is still open (the script
  // closes PRs only when an attempt ends); a closed PR from an aborted run never matches
  findPr: (branch) => api(`repos/${REPO}/pulls?state=open&head=KarthickAthlet:${branch}`)[0]?.number ?? null,
  openPr: (branch, title, body) => api(`repos/${REPO}/pulls`, '-f', `title=${title}`, '-f', `head=${branch}`, '-f', 'base=main', '-f', `body=${body}`).number,
  prHeadSha: (n) => api(`repos/${REPO}/pulls/${n}`).head.sha,
  closePr: (n) => { try { sh('gh', ['api', '-X', 'PATCH', `repos/${REPO}/pulls/${n}`, '-f', 'state=closed']); } catch { /* already closed */ } },
  scanRunFor: (sha) => {
    const r = api(`repos/${REPO}/actions/runs?head_sha=${sha}&event=pull_request`).workflow_runs.filter((w) => w.name === 'MergeDelta scan').sort((a, b) => b.id - a.id)[0];
    return r ? { id: r.id, attempt: r.run_attempt, status: r.status, conclusion: r.conclusion, started: r.run_started_at ?? r.created_at, finished: r.updated_at } : null;
  },
  publishRunsSince: (iso) => api(`repos/${REPO}/actions/runs?event=workflow_run&per_page=50`).workflow_runs
    .filter((w) => w.name === 'MergeDelta publish' && Date.parse(w.created_at) >= Date.parse(iso) - 60_000)
    .map((w) => ({ id: w.id, status: w.status, conclusion: w.conclusion })),
  runLog: (id) => { try { return sh('gh', ['run', 'view', String(id), '-R', REPO, '--log']); } catch { return ''; } },
  checkFor: (sha) => {
    const c = api(`repos/${REPO}/commits/${sha}/check-runs`).check_runs.find((x) => x.name === 'MergeDelta' && x.app?.slug === 'mergedelta');
    return c ? { status: c.status, conclusion: c.conclusion, title: c.output?.title ?? null } : null;
  },
  writeEvidence: (cellId, n, push, name, body) => { const p = join(STATE_DIR, 'evidence', cellId, `a${n}`, `push${push}`, name); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); },
  buildAt: (sha) => {
    const work = mkdtempSync(join(tmpdir(), 'cal7-base-'));
    git('worktree', 'add', '--detach', '-q', work, sha);
    try {
      let exit = 0, output = '';
      try { output = sh('node', ['build.mjs'], { cwd: work }); } catch (e) { exit = e.status ?? 1; output = `${e.stdout ?? ''}${e.stderr ?? ''}`; }
      const dist = {};
      if (exit === 0) for (const f of readdirSync(join(work, 'dist')).sort()) dist[f] = createHash('sha256').update(readFileSync(join(work, 'dist', f))).digest('hex');
      return { mergeBase: sha, exit, output, dist };
    } finally { git('worktree', 'remove', '--force', work); }
  },
};

const files = () => ({
  fixtureProblems: fixtureProblems('.'),
  identity: fixtureIdentity('.'),
  head: git('rev-parse', 'HEAD'),
  main: io.mainSha(),
  checksums: readFileSync('fixtures/CHECKSUMS.sha256', 'utf8'),
  schedule: readFileSync('scripts/schedule.json', 'utf8'),
  scanWorkflow: readFileSync('.github/workflows/mergedelta-scan.yml', 'utf8'),
  publishWorkflow: readFileSync('.github/workflows/mergedelta-publish.yml', 'utf8'),
});

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const schedule = JSON.parse(readFileSync('scripts/schedule.json', 'utf8'));
  const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { cells: {} };
  if (cmd === 'status') {
    for (const phase of ['smoke', 'measured']) console.log(`${phase}: ${schedule[phase].filter((c) => state.cells[c.id]?.done).length}/${schedule[phase].length} cells done`);
    return;
  }
  if (cmd === 'digest') { console.log(JSON.stringify(smokeDigest(files(), state, schedule), null, 1)); return; }
  if (cmd !== 'run') throw new Error('usage: cal7.mjs run --phase smoke|measured [--limit N] | digest | status');
  const phase = rest[rest.indexOf('--phase') + 1];
  const limit = rest.includes('--limit') ? Number(rest[rest.indexOf('--limit') + 1]) : Infinity;
  if (!['smoke', 'measured'].includes(phase)) throw new Error('--phase smoke|measured');
  // every run: a clean checkout of exactly main, whose files match the frozen manifest
  if (git('status', '--porcelain') !== '') throw new Error('working tree not clean');
  const f = files();
  if (f.head !== f.main) throw new Error(`this checkout is at ${f.head}, not main ${f.main}; check out main first`);
  if (f.fixtureProblems.length > 0) throw new Error(`fixture doesn't match its manifest:\n- ${f.fixtureProblems.join('\n- ')}`);
  if (state.baseline !== undefined && f.main !== state.baseline) throw new Error(`main moved from the collection baseline ${state.baseline} to ${f.main}`);
  if (phase === 'measured') {
    const approval = existsSync(APPROVAL) ? JSON.parse(readFileSync(APPROVAL, 'utf8')) : null;
    const readEvidence = (cellId, n, push, name) => { const p = join(STATE_DIR, 'evidence', cellId, `a${n}`, `push${push}`, name); return existsSync(p) ? readFileSync(p, 'utf8') : null; };
    const problems = approvalProblems(f, state, schedule, approval, readEvidence);
    if (problems.length > 0) throw new Error(`measured collection refused:\n- ${problems.join('\n- ')}`);
  }
  let ran = 0;
  try {
    for (const cell of schedule[phase]) {
      if (state.cells[cell.id]?.done) continue;
      if (ran >= limit) break;
      log(`${cell.id}: start`);
      log(`${cell.id}: ${await runCell(io, state, cell)}`);
      ran++;
    }
  } catch (e) {
    if (e instanceof NeedsPerson) { log(`STOPPED for a person: ${e.message}`); process.exitCode = 2; }
    else throw e;
  } finally {
    git('checkout', '-q', 'main');
  }
  log(`${phase}: ${ran} cell(s) this run`);
}

main().catch((e) => { console.error(e); process.exit(1); });
