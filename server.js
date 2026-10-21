// Pipeline Board — a local dashboard of the latest GitLab pipeline per environment for a set of repositories.
// Rows = repositories (from the groups/projects listed in Settings); columns = DEV (or main when no DEV job is set) +
// one column per environment tag prefix from Settings (a tag "<env>-<version>", e.g. "prod-1.4.2", lands in column "prod").
// DEV is whichever pipeline last ran the DEV deploy job (Settings, default deploy_dev), from any branch, MR or main:
// when main, release and feature branches all deploy to the one DEV server, the ref name alone cannot say what DEV is
// running, and a separate main column would only repeat one of DEV's deploys. Earlier DEV deploys ride along as history.
// Each cell carries its jobs (e.g. build -> package -> deploy).
// Everything site-specific (GitLab URL, repos, environments) lives in the user's config file, not in this code.
// The GitLab token stays on this machine: the page can set or replace it, but never reads it back.
//
// Runs as `node server.js` (add --open to open the browser), or as the single-file app built by build.js.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const PORT = 8090;
const CONFIG_FILE = path.join(os.homedir(), '.pipeline-board', 'config.json');
const CACHE_MS = 10000;
const RECENT_MS = 30 * 60 * 1000; // finished pipelines younger than this are offered to the page for notifications
const PER_PROJECT = 50; // the window scanned every sweep; columns missing from it are looked up directly (see fallback)
const FALLBACK_MS = 5 * 60 * 1000;
const ISSUE_MS = 60 * 1000; // issues move slower than pipelines, so they are fetched at most once a minute
const HISTORY = 10; // DEV deploys kept per repo: the one running now plus earlier ones, shown in the cell's drawer
const ACTIVE = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'manual', 'scheduled'];
const TAG = /^([a-z]+-[a-z]+)-(\d[\w.]*)$/i;

/* ---------- Config ---------- */

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 }); // owner-only on macOS/Linux
}
const sources = () => readConfig().sources ?? [];
// Groups/projects whose open issues are listed on My work (often not a repo on the board). Labels differ per project,
// so each carries its own: statuses (workflow-status labels, in order), doneFrom (the first status where your part is
// done: its due date no longer counts as late) and myLabels (labels that mean "yours" without being the assignee).
const issueSources = () => (readConfig().issueSources ?? [])
  .map((s) => ({ name: '', statuses: [], doneFrom: '', myLabels: [], ...s, key: `${s.kind}:${s.id}` }));
const pins = () => readConfig().pins ?? []; // "projectId:iid" of issues you track by hand
const hidden = () => readConfig().hidden ?? [];
const gitlabUrl = () => (readConfig().gitlab || '').replace(/\/+$/, '');
const envs = () => readConfig().envs ?? [];
const devJob = () => readConfig().devJob ?? 'deploy_dev';
// One env column gets a copy button that turns its version into the name handed on, e.g. {repo}-{version}.
const copy = () => ({ env: readConfig().copyEnv ?? '', format: readConfig().copyFormat || '{repo}-{version}' });
const columns = () => [devJob() ? 'DEV' : 'main', ...envs()];
const noGitlab = () => Object.assign(new Error('Set your GitLab address in Settings first.'), { code: 'NO_GITLAB' });

// Token lookup: the one saved from the Settings dialog wins; GITLAB_TOKEN is the fallback for people who already have it.
function token() {
  const saved = readConfig().token;
  if (saved) return { value: saved, source: 'saved' };
  if (process.platform === 'win32') {
    // Fresh registry read: a long-running host keeps a stale env snapshot after the variable is changed.
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'GITLAB_TOKEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const m = out.match(/GITLAB_TOKEN\s+REG_\w+\s+(\S+)/);
      if (m) return { value: m[1], source: 'env' };
    } catch {}
  }
  return process.env.GITLAB_TOKEN ? { value: process.env.GITLAB_TOKEN, source: 'env' } : { value: null, source: null };
}

// "*" is the only wildcard; a pattern matches the repo name or its full path, case-insensitively.
const wildcard = (pattern) => new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
const isHidden = (p) => hidden().some((h) => { const re = wildcard(h); return re.test(p.path) || re.test(p.path_with_namespace); });

/* ---------- GitLab ---------- */

const gitlab = (tok) => async (p) => {
  const base = gitlabUrl();
  if (!base) throw noGitlab();
  let r;
  try {
    r = await fetch(`${base}/api/v4${p}`, { headers: { 'PRIVATE-TOKEN': tok }, signal: AbortSignal.timeout(20000) });
  } catch {
    throw Object.assign(new Error(`Cannot reach ${base}. Check your network or VPN.`), { code: 'OFFLINE' });
  }
  if (r.status === 401) throw Object.assign(new Error('GitLab rejected the token (expired or revoked). Update it in Settings.'), { code: 'TOKEN_REJECTED' });
  if (!r.ok) throw Object.assign(new Error(`GitLab ${r.status} on ${p.split('?')[0]}`), { status: r.status });
  return r.json();
};

// Checks a token the way the board will use it, and says exactly what is missing.
// read_api (or api) is required: every board call is a read. /user is needed only for "My pipelines" notifications.
async function checkToken(tok) {
  const base = gitlabUrl();
  if (!base) return { ok: false, error: 'Set your GitLab address first.' };
  const call = (p) => fetch(`${base}/api/v4${p}`, { headers: { 'PRIVATE-TOKEN': tok }, signal: AbortSignal.timeout(10000) });
  let res;
  try {
    res = await call('/personal_access_tokens/self');
  } catch {
    return { ok: false, error: `Cannot reach ${base}. Check your network or VPN.` };
  }
  if (res.status === 401) return { ok: false, error: 'GitLab rejected this token: it is wrong, expired or revoked.' };
  const self = res.ok ? await res.json().catch(() => null) : null; // non-personal tokens, or a proxy returning non-JSON, may not answer this endpoint
  const scopes = self?.scopes ?? [];
  if (self && !self.active) return { ok: false, error: 'This token is no longer active.' };
  if (self && !scopes.some((s) => s === 'read_api' || s === 'api')) {
    return { ok: false, error: 'This token is missing a required permission.', missing: ['read_api'], scopes };
  }
  const warnings = [];
  const user = await call('/user').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!user) warnings.push('Cannot read your user profile, so "My pipelines" notifications will not work. Add the read_user scope.');
  const days = self?.expires_at ? Math.ceil((Date.parse(self.expires_at) - Date.now()) / 86400000) : null;
  if (days !== null && days <= 14) warnings.push(`This token expires in ${days} day${days === 1 ? '' : 's'} (${self.expires_at}).`);
  return {
    ok: true, warnings, scopes, expires_at: self?.expires_at ?? null, name: self?.name ?? null,
    user: user ? { username: user.username, name: user.name } : null,
  };
}

// Accepts "group/sub", "group/sub/repo" or any GitLab URL under them, and works out whether it is a group or a project.
async function resolveSource(input, tok) {
  let p = String(input || '').trim();
  if (p.startsWith('http')) {
    try { p = new URL(p).pathname; } catch { return { error: 'That URL is not valid.' }; }
  }
  p = p.split('/-/')[0].replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  if (!/^[\w.-]+(\/[\w.-]+)*$/.test(p)) return { error: 'Enter a group or project path such as my-group/sub-group.' };
  const get = gitlab(tok);
  try {
    const g = await get(`/groups/${encodeURIComponent(p)}?with_projects=false`);
    return { kind: 'group', path: g.full_path, id: g.id };
  } catch (e) {
    if (e.code) return { error: e.message };
  }
  try {
    const pr = await get(`/projects/${encodeURIComponent(p)}`);
    return { kind: 'project', path: pr.path_with_namespace, id: pr.id };
  } catch (e) {
    return { error: e.code ? e.message : `No group or project "${p}" that this token can see.` };
  }
}

// "main" -> main column; "<env>-<version>" (version starts with a digit) -> that env's column.
function column(ref, envList = envs()) {
  if (ref === 'main') return ['main', null];
  const env = envList.find((e) => ref.toLowerCase().startsWith(`${e.toLowerCase()}-`) && /^\d/.test(ref.slice(e.length + 1)));
  return env ? [env, ref.slice(env.length + 1)] : null;
}

// Jobs of a finished pipeline never change, so they are reused until the pipeline's updated_at moves (e.g. a retry).
let jobsCache = new Map();

// A busy day of feature-branch/MR pipelines can push main or the last tag out of the scanned window. Such a column has
// had no new pipeline since (a new one would be inside the window), so its direct lookup is safe to cache for a while.
const fallbackCache = new Map();
async function fallback(get, projectId, col) {
  const key = `${projectId}:${col}`;
  const hit = fallbackCache.get(key);
  if (hit && Date.now() - hit.at < FALLBACK_MS) return hit.pl;
  try {
    let ref = col;
    if (col !== 'main') {
      const tags = await get(`/projects/${projectId}/repository/tags?order_by=version&sort=desc&search=%5E${col}-&per_page=1`);
      ref = tags[0]?.name;
    }
    const pl = ref ? (await get(`/projects/${projectId}/pipelines?ref=${encodeURIComponent(ref)}&per_page=1`))[0] ?? null : null;
    fallbackCache.set(key, { at: Date.now(), pl });
    return pl;
  } catch {
    return null; // not cached: try again next sweep
  }
}

// "refs/merge-requests/3/head" -> "my-branch (MR !3)", so an MR pipeline names the branch it deployed.
// An MR never changes its source branch, so each one is looked up once; a failed lookup is retried next sweep.
const mrBranch = new Map();
async function refLabel(get, projectId, ref) {
  const m = ref.match(/^refs\/merge-requests\/(\d+)\/head$/);
  if (!m) return ref;
  const key = `${projectId}:${m[1]}`;
  if (!mrBranch.has(key)) {
    mrBranch.set(key, get(`/projects/${projectId}/merge_requests/${m[1]}`).then((mr) => mr.source_branch, () => { mrBranch.delete(key); return null; }));
  }
  const branch = await mrBranch.get(key);
  return branch ? `${branch} (MR !${m[1]})` : `MR !${m[1]}`;
}

// The branch a pipeline's code came from. A tag pipeline (the env columns) has no branch of its own, so it is the branch
// whose pipeline built the same commit, else a branch that contains it. Cached per commit; a failure retries next sweep.
const isTag = (ref) => ref !== 'main' && (TAG.test(ref) || !!column(ref));
const tagBranch = new Map();
async function branchOf(get, projectId, ref, sha) {
  if (ref.startsWith('refs/merge-requests/')) {
    const label = await refLabel(get, projectId, ref);
    return label.startsWith('MR !') ? null : label.replace(/ \(MR !\d+\)$/, '');
  }
  if (!isTag(ref)) return ref;
  const key = `${projectId}:${sha}`;
  if (!tagBranch.has(key)) {
    tagBranch.set(key, (async () => {
      const pl = (await get(`/projects/${projectId}/pipelines?sha=${sha}&per_page=20`)).find((p) => !isTag(p.ref));
      if (pl) return branchOf(get, projectId, pl.ref, sha);
      const refs = await get(`/projects/${projectId}/repository/commits/${sha}/refs?type=branch&per_page=100`);
      return (refs.find((r) => r.name !== 'main') ?? refs[0])?.name ?? null; // ponytail: main also holds every merged commit, so a named branch is the likelier source
    })().catch(() => { tagBranch.delete(key); return null; }));
  }
  return tagBranch.get(key);
}

// All repositories from the configured sources, minus hidden ones. A source that fails is reported, not fatal.
async function listProjects(get) {
  const warnings = [];
  const byId = new Map();
  await Promise.all(sources().map(async (s) => {
    try {
      if (s.kind === 'project') {
        const p = await get(`/projects/${s.id}`);
        if (!p.archived) byId.set(p.id, p);
        return;
      }
      for (let page = 1; page <= 20; page++) { // 20 × 100 repos per group is plenty
        const batch = await get(`/groups/${s.id}/projects?include_subgroups=true&archived=false&simple=true&per_page=100&page=${page}`);
        batch.forEach((p) => byId.set(p.id, p));
        if (batch.length < 100) break;
      }
    } catch (e) {
      if (e.code === 'TOKEN_REJECTED' || e.code === 'OFFLINE') throw e;
      warnings.push(`Cannot read ${s.kind} ${s.path} (${e.status === 404 ? 'not found or no access' : e.message}).`);
    }
  }));
  const projects = [...byId.values()].filter((p) => !isHidden(p));
  // Same repo name in two groups: show the full path for those, so the rows stay distinguishable.
  const count = new Map();
  projects.forEach((p) => count.set(p.path, (count.get(p.path) || 0) + 1));
  projects.forEach((p) => { p.label = count.get(p.path) > 1 ? p.path_with_namespace : p.path; });
  return { projects, warnings };
}

// Open issues of every issue source, each tagged with its source (`src`) and why it is yours (`why`, empty = not
// yours): assigned to you, carrying one of that source's "my labels", an @mention still pending in your GitLab To-Do
// list, or pinned here. Also fetched: the 100 latest updated (Everyone) and the unassigned ones (No owner), so nothing
// slips between people. Never throws (the board must not fail over issues): a source that fails becomes a warning.
let issueCache = { at: 0, data: null };
async function openIssues(get) {
  const srcs = issueSources();
  if (!srcs.length) return { list: null, warnings: [] };
  if (Date.now() - issueCache.at < ISSUE_MS) return issueCache.data;
  const warnings = [];
  const raw = new Map(); // "projectId:iid" -> GitLab issue
  const add = (list) => list.forEach((i) => raw.set(`${i.project_id}:${i.iid}`, i));
  const q = 'state=opened&order_by=updated_at&with_labels_details=true&per_page=100';
  // The source an issue (or To-Do) belongs to, by project path; the most specific source wins when a group holds a listed project.
  const srcOf = (projectPath) => srcs.filter((s) => `${projectPath.toLowerCase()}/`.startsWith(`${s.path.toLowerCase()}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];

  const mentioned = new Set((await get('/todos?type=Issue&state=pending&per_page=100').catch(() => []))
    .filter((t) => ['mentioned', 'directly_addressed'].includes(t.action_name) && t.target?.state === 'opened' &&
      srcOf(t.project?.path_with_namespace ?? ''))
    .map((t) => `${t.project.id}:${t.target.iid}`));

  // Lists that must be complete are paged; 10 × 100 open issues per filter is plenty.
  const every = async (p) => { const out = []; for (let n = 1; n <= 10; n++) { const b = await get(`${p}&page=${n}`); out.push(...b); if (b.length < 100) break; } return out; };
  await Promise.all(srcs.map(async (s) => {
    const base = `/${s.kind}s/${s.id}/issues?${q}`;
    try {
      (await Promise.all([
        get(base),
        every(`${base}&assignee_id=None`),
        ...(me ? [every(`${base}&assignee_username=${encodeURIComponent(me.username)}`)] : []),
        ...s.myLabels.map((l) => every(`${base}&labels=${encodeURIComponent(l)}`)),
      ])).forEach(add);
    } catch (e) {
      warnings.push(`Cannot read issues of ${s.kind} ${s.path} (${e.status === 404 ? 'not found or no access' : e.message}).`);
    }
  }));
  // Pinned or mentioned issues outside those lists are fetched by number. A closed pin simply drops out of the list.
  const missing = new Map();
  for (const k of [...pins(), ...mentioned]) {
    const [pid, iid] = k.split(':');
    if (!raw.has(k)) missing.set(pid, [...(missing.get(pid) ?? []), iid]);
  }
  await Promise.all([...missing].map(([pid, iids]) =>
    get(`/projects/${pid}/issues?${q}&${iids.map((n) => `iids[]=${n}`).join('&')}`).then(add, () => {})));

  const pinned = new Set(pins());
  const list = [...raw].flatMap(([key, i]) => {
    const ref = i.references?.full ?? `#${i.iid}`;
    const s = srcOf(ref.split('#')[0]);
    if (!s) return []; // e.g. a pin left over from a source since removed
    const mine = s.myLabels.map((l) => l.toLowerCase());
    return [{
      key, src: s.key, iid: i.iid, ref, title: i.title, web_url: i.web_url, updated_at: i.updated_at,
      labels: i.labels.map((l) => ({ name: l.name, color: l.color, text: l.text_color })),
      assignees: i.assignees.map((a) => a.name), unassigned: !i.assignees.length,
      milestone: i.milestone?.title ?? null, msDue: i.milestone?.due_date ?? null, due: i.due_date ?? null,
      why: [
        ...(i.assignees.some((a) => a.username === me?.username) ? ['assigned'] : []),
        ...i.labels.filter((l) => mine.includes(l.name.toLowerCase())).map((l) => l.name),
        ...(mentioned.has(key) ? ['mentioned'] : []),
        ...(pinned.has(key) ? ['pinned'] : []),
      ],
    }];
  });
  const data = { list: list.sort((a, b) => b.updated_at.localeCompare(a.updated_at)), warnings };
  issueCache = { at: Date.now(), data };
  return data;
}

async function build() {
  if (!gitlabUrl()) throw noGitlab();
  const tok = token().value;
  if (!tok) throw Object.assign(new Error('No GitLab token yet. Add one in Settings.'), { code: 'NO_TOKEN' });
  const get = gitlab(tok);
  const cols = columns(), envList = envs(), dev = devJob();

  const nextJobs = new Map();
  const sweep = new Map(); // one fetch per pipeline per sweep, however many columns ask for it
  const jobsOf = (projectId, pl) => {
    if (!sweep.has(pl.id)) {
      const hit = jobsCache.get(pl.id);
      const fresh = hit && hit.updated_at === pl.updated_at && !ACTIVE.includes(pl.status);
      sweep.set(pl.id, (fresh ? Promise.resolve(hit.jobs) : get(`/projects/${projectId}/pipelines/${pl.id}/jobs?per_page=100`)
        .then((js) => js.sort((a, b) => a.id - b.id).map((j) => ({
          stage: j.stage, name: j.name, status: j.status, duration: j.duration, web_url: j.web_url, user: j.user?.name, username: j.user?.username,
        })))
        .catch(() => []))
        .then((jobs) => { nextJobs.set(pl.id, { updated_at: pl.updated_at, jobs }); return jobs; }));
    }
    return sweep.get(pl.id);
  };
  const cell = (pl, jobs, extra) =>
    ({ ...extra, id: pl.id, status: pl.status, sha: pl.sha.slice(0, 8), ref: pl.ref, updated_at: pl.updated_at, web_url: pl.web_url,
       user: jobs[0]?.user, username: jobs[0]?.username, jobs });
  const withJobs = async (projectId, pl, extra) =>
    cell(pl, await jobsOf(projectId, pl), { ...extra, branch: await branchOf(get, projectId, pl.ref, pl.sha) });
  const labelled = async (projectId, pl, extra) => withJobs(projectId, pl, { ...extra, version: await refLabel(get, projectId, pl.ref) });

  const { projects, warnings } = await listProjects(get);
  me ??= await get('/user').then((u) => ({ username: u.username, name: u.name })).catch(() => null);
  const issues = openIssues(get);
  const running = [];
  const finished = [];

  const rows = await Promise.all(projects.map(async (p) => {
    const row = { name: p.label, path: p.path_with_namespace, url: p.web_url, cells: {} };
    // Open MRs for the badge under the repo name; a failure only hides the badge, never the row.
    const mrs = get(`/projects/${p.id}/merge_requests?state=opened&order_by=updated_at&per_page=50`)
      .then((ms) => ms.map((m) => ({ iid: m.iid, title: m.title, web_url: m.web_url, author: m.author?.name,
        source_branch: m.source_branch, target_branch: m.target_branch, updated_at: m.updated_at, conflicts: m.has_conflicts })))
      .catch(() => null);
    let pipelines;
    try {
      pipelines = await get(`/projects/${p.id}/pipelines?per_page=${PER_PROJECT}`);
    } catch (e) {
      row.error = e.message;
      return row;
    }
    const picks = {};
    for (const pl of pipelines) { // newest first, so the first hit per column wins
      if (ACTIVE.includes(pl.status)) running.push(labelled(p.id, pl, { project: p.label, created_at: pl.created_at }));
      else if (Date.now() - Date.parse(pl.updated_at) < RECENT_MS) finished.push(labelled(p.id, pl, { project: p.label }));
      const col = column(pl.ref, envList);
      if (col && !picks[col[0]]) picks[col[0]] = withJobs(p.id, pl, { version: col[1] });
    }
    for (const c of cols) {
      if (c === 'DEV' || picks[c]) continue;
      const pl = await fallback(get, p.id, c);
      if (pl) picks[c] = withJobs(p.id, pl, { version: column(pl.ref, envList)?.[1] ?? null });
    }
    for (const [c, pick] of Object.entries(picks)) row.cells[c] = await pick;
    // DEV: walk branch/MR/main pipelines newest-first, keeping those that ran the DEV deploy job (manual = never
    // triggered, so it doesn't count). The first is what DEV runs now; the rest are its history. Jobs are fetched a batch
    // at a time and finished pipelines' jobs are cached, so after the first sweep this costs about one request per project.
    if (dev) {
      const candidates = pipelines.filter((pl) => !TAG.test(pl.ref) && !envList.includes(column(pl.ref, envList)?.[0])); // release tags don't deploy DEV
      const deploys = [];
      for (let i = 0; deploys.length < HISTORY && i < candidates.length; i += HISTORY) {
        const batch = candidates.slice(i, i + HISTORY);
        const jobs = await Promise.all(batch.map((pl) => jobsOf(p.id, pl)));
        batch.forEach((pl, k) => { if (jobs[k].some((j) => j.name === dev && j.status !== 'manual')) deploys.push(pl); });
      }
      const [now, ...history] = await Promise.all(deploys.slice(0, HISTORY).map((pl) => labelled(p.id, pl)));
      if (now) row.cells.DEV = { ...now, history };
      // A repo whose pipelines deploy under another job name still shows its latest main pipeline rather than nothing.
      else {
        const main = row.cells.main ?? await fallback(get, p.id, 'main').then((pl) => pl && withJobs(p.id, pl, {}));
        if (main) row.cells.DEV = { ...main, version: 'main' };
      }
      delete row.cells.main;
    }
    row.mrs = await mrs;
    return row;
  }));

  jobsCache = nextJobs;
  const iss = await issues;
  return {
    at: new Date().toISOString(),
    columns: cols,
    copy: copy(),
    sources: sources().map((s) => s.path),
    warnings: [...warnings, ...iss.warnings],
    issues: iss.list,
    issueSources: issueSources(),
    gitlab: gitlabUrl(),
    rows: rows.filter((r) => r.error || Object.keys(r.cells).length).sort((a, b) => a.name.localeCompare(b.name)),
    running: (await Promise.all(running)).sort((a, b) => b.created_at.localeCompare(a.created_at)),
    finished: await Promise.all(finished),
    me,
  };
}
let me = null; // the token owner, so the page can tell "my pipelines" apart

// Every open tab shares one cached snapshot, so GitLab sees at most one sweep per CACHE_MS.
// gen moves whenever the token or the repo list changes, so a sweep started before that is never cached or shown.
let cache = { at: 0, data: null };
let inflight = null;
let gen = 0;
function board() {
  if (Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.data);
  if (inflight) return inflight;
  const g = gen;
  const p = build()
    .then((data) => (g === gen ? (cache = { at: Date.now(), data }).data : board())) // settings changed: start over
    .finally(() => { if (inflight === p) inflight = null; });
  return (inflight = p);
}
function resetData({ token: tokenChanged = false } = {}) {
  gen++;
  cache = { at: 0, data: null };
  issueCache = { at: 0, data: null };
  inflight = null;
  if (tokenChanged) { jobsCache = new Map(); fallbackCache.clear(); mrBranch.clear(); me = null; }
}

/* ---------- HTTP ---------- */

const send = (res, status, body) =>
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 20000) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); } });
  });
}
// Only this page may change settings: any other site the user has open could otherwise POST to localhost
// (CSRF), or reach it under its own hostname (DNS rebinding). Both are refused here.
const LOCAL_HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
function fromThisPage(req) {
  const origin = req.headers.origin;
  return (!origin || LOCAL_HOSTS.some((h) => origin === `http://${h}`)) && (req.headers['content-type'] || '').startsWith('application/json');
}
// The page is embedded by the single-file build; plain `node server.js` reads it from disk so edits show on reload.
const pageHtml = () => globalThis.__BOARD_HTML__ ?? fs.readFileSync(path.join(__dirname, 'index.html'));

async function settingsView() {
  const t = token();
  const check = t.value ? await checkToken(t.value) : null;
  return {
    source: t.source, hint: t.value ? `…${t.value.slice(-4)}` : null, check,
    gitlab: gitlabUrl(), envs: envs(), devJob: devJob(), copy: copy(), sources: sources(), issueSources: issueSources(), hidden: hidden(),
  };
}

// The same group/project list backs two settings: repos on the board ("sources") and where issues come from.
const listKey = (body) => (body.list === 'issues' ? 'issueSources' : 'sources');
const routes = {
  'GET /api/board': async (req, res) => {
    try { send(res, 200, await board()); } catch (e) { send(res, 502, { error: e.message, code: e.code }); }
  },
  'GET /api/settings': async (req, res) => send(res, 200, await settingsView()),
  'POST /api/settings': async (req, res, body) => {
    const tok = String(body.token || '').trim();
    if (!/^[\w.-]{20,}$/.test(tok)) return send(res, 400, { ok: false, error: 'That does not look like a GitLab token.' });
    const check = await checkToken(tok);
    if (!check.ok) return send(res, 400, check); // nothing saved: the old token keeps working
    writeConfig({ ...readConfig(), token: tok });
    resetData({ token: true });
    send(res, 200, { ...check, hint: `…${tok.slice(-4)}`, source: 'saved' });
  },
  'DELETE /api/settings': async (req, res) => {
    const { token: _drop, ...rest } = readConfig();
    writeConfig(rest);
    resetData({ token: true });
    send(res, 200, { ok: true });
  },
  'POST /api/sources': async (req, res, body) => {
    const tok = token().value;
    if (!tok) return send(res, 400, { error: 'Add a token first.' });
    const s = await resolveSource(body.path, tok);
    if (s.error) return send(res, 400, s);
    const key = listKey(body);
    const list = readConfig()[key] ?? [];
    if (list.some((x) => x.kind === s.kind && x.id === s.id)) return send(res, 400, { error: `${s.path} is already on the list.` });
    writeConfig({ ...readConfig(), [key]: [...list, s] });
    resetData();
    send(res, 200, { ok: true, added: s, sources: [...list, s] });
  },
  'DELETE /api/sources': async (req, res, body) => {
    const key = listKey(body);
    const list = (readConfig()[key] ?? []).filter((x) => !(x.kind === body.kind && x.id === body.id));
    writeConfig({ ...readConfig(), [key]: list });
    resetData();
    send(res, 200, { ok: true, sources: list });
  },
  'PUT /api/hidden': async (req, res, body) => {
    const list = [...new Set((Array.isArray(body.hidden) ? body.hidden : []).map((h) => String(h).trim()).filter(Boolean))];
    if (list.length > 200 || list.some((h) => h.length > 200 || !/^[\w.*/-]+$/.test(h))) {
      return send(res, 400, { error: 'Use repo names or paths, with * as a wildcard (e.g. *legacy*).' });
    }
    writeConfig({ ...readConfig(), hidden: list });
    resetData();
    send(res, 200, { ok: true, hidden: list });
  },
  'PUT /api/general': async (req, res, body) => {
    let gitlabValue;
    try {
      const u = new URL(String(body.gitlab || '').trim());
      if (!/^https?:$/.test(u.protocol)) throw new Error();
      gitlabValue = u.origin + u.pathname.replace(/\/+$/, '');
    } catch {
      return send(res, 400, { error: 'GitLab address must be a URL like https://gitlab.example.com' });
    }
    const envList = [...new Set((Array.isArray(body.envs) ? body.envs : []).map((e) => String(e).trim()).filter(Boolean))];
    if (envList.length > 12 || envList.some((e) => !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i.test(e) || e === 'main' || e === 'DEV')) {
      return send(res, 400, { error: 'Environments are tag prefixes like staging, prod or team-uat (letters, digits, - or _).' });
    }
    const job = String(body.devJob ?? '').trim();
    if (job && !/^[\w .:/-]{1,100}$/.test(job)) return send(res, 400, { error: 'That is not a valid job name.' });
    const copyEnv = String(body.copyEnv ?? '').trim(), copyFormat = String(body.copyFormat ?? '').trim();
    if (copyEnv && !envList.includes(copyEnv)) return send(res, 400, { error: `Copy column "${copyEnv}" is not one of the environment columns.` });
    if (copyFormat.length > 200) return send(res, 400, { error: 'The copy format is too long.' });
    const before = readConfig();
    writeConfig({ ...before, gitlab: gitlabValue, envs: envList, devJob: job, copyEnv, copyFormat });
    resetData({ token: before.gitlab !== gitlabValue });
    send(res, 200, { ok: true, gitlab: gitlabValue, envs: envList, devJob: job, copy: copy() });
  },
  // One issue source's own settings (the ⚙ on its My work tab).
  'PUT /api/issue-source': async (req, res, body) => {
    const labels = (v, max) => [...new Set((Array.isArray(v) ? v : []).map((s) => String(s).trim()).filter(Boolean))].slice(0, max);
    const statuses = labels(body.statuses, 30), myLabels = labels(body.myLabels, 10);
    const doneFrom = String(body.doneFrom ?? '').trim();
    const name = String(body.name ?? '').trim(); // shown on its tab instead of the last path segment
    if (name.length > 40) return send(res, 400, { error: 'Keep the name under 40 characters.' });
    if ([...statuses, ...myLabels, doneFrom].some((s) => s.length > 80)) return send(res, 400, { error: 'A label name is too long.' });
    if (doneFrom && !statuses.some((s) => s.toLowerCase() === doneFrom.toLowerCase())) return send(res, 400, { error: `"${doneFrom}" is not one of the status labels.` });
    const cfg = readConfig();
    const list = cfg.issueSources ?? [];
    const i = list.findIndex((s) => s.kind === body.kind && s.id === body.id);
    if (i < 0) return send(res, 404, { error: 'That issue source is no longer in Settings.' });
    list[i] = { ...list[i], name, statuses, doneFrom, myLabels };
    writeConfig({ ...cfg, issueSources: list });
    resetData();
    send(res, 200, { ok: true });
  },
  // The issue boards of a source with their label columns in order — a ready-made workflow to fill the status labels from.
  'GET /api/boards': async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const s = issueSources().find((x) => x.key === u.searchParams.get('src'));
    const tok = token().value;
    if (!s || !tok) return send(res, 400, { error: 'Unknown issue source.' });
    try {
      const boards = await gitlab(tok)(`/${s.kind}s/${s.id}/boards?per_page=100`);
      send(res, 200, { boards: boards.map((b) => ({ name: b.name, labels: (b.lists ?? []).sort((a, c) => a.position - c.position).map((l) => l.label?.name).filter(Boolean) }))
        .filter((b) => b.labels.length) });
    } catch (e) {
      send(res, 502, { error: e.message });
    }
  },
  'PUT /api/pins': async (req, res, body) => {
    const key = String(body.key ?? '');
    if (!/^\d+:\d+$/.test(key)) return send(res, 400, { error: 'Not an issue key.' });
    const rest = pins().filter((k) => k !== key);
    writeConfig({ ...readConfig(), pins: body.on ? [...rest, key] : rest });
    resetData();
    send(res, 200, { ok: true });
  },
  'POST /api/quit': async (req, res) => { send(res, 200, { ok: true }); setTimeout(() => process.exit(0), 100); },
};

const server = http.createServer(async (req, res) => {
  if (!LOCAL_HOSTS.includes(req.headers.host)) return send(res, 403, { error: 'Forbidden host' });
  const url = req.url.split('?')[0];
  if ((url === '/' || url === '/issues') && req.method === 'GET') { // one page; it shows Pipelines or My work by path
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(pageHtml());
  }
  const route = routes[`${req.method} ${url}`];
  if (!route) return res.writeHead(404).end();
  let body = {};
  if (req.method !== 'GET') {
    if (!fromThisPage(req)) return send(res, 403, { error: 'Settings can only be changed from the board page.' });
    try { body = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }); }
  }
  try { await route(req, res, body); } catch (e) { send(res, 500, { error: e.message }); }
});

const openFlag = globalThis.__BOARD_OPEN__ || process.argv.includes('--open');
function openBrowser() {
  const url = `http://localhost:${PORT}`;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // Already running (e.g. the app was opened twice): just bring the board up in the browser.
    console.log(`Pipeline Board is already running on http://localhost:${PORT}`);
    if (openFlag) openBrowser();
    setTimeout(() => process.exit(0), 300);
  } else {
    throw e;
  }
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Pipeline Board on http://localhost:${PORT} — keep this running; quit from Settings or close this window.`);
  if (openFlag) openBrowser();
});
