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

const PORT = +process.env.PORT || 8090; // PORT lets a second copy run beside the installed app while testing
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
// Groups/projects on the Pipelines page. Each is its own tab, because teams tag differently (team-sit / partner-uat in one,
// staging / prod in another): a tab may set its own env columns, DEV job and copy column, else it uses the defaults below.
const sources = () => (readConfig().sources ?? []).map((s) => ({ name: '', ...s, key: `${s.kind}:${s.id}` }));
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
// A tab's effective settings: its own where set (an empty env list or job means "use the default"), else the defaults.
function tabOf(src) {
  const envList = src.envs?.length ? src.envs : envs(), dev = src.devJob || devJob();
  return { envs: envList, devJob: dev, columns: [dev ? 'DEV' : 'main', ...envList],
    copy: { env: src.copyEnv || copy().env, format: src.copyFormat || copy().format } };
}
// The DEV deploy job: one name, or several separated by commas (teams name it differently). A parallel:matrix job counts
// too: GitLab names each matrix entry "deploy_dev: [$HOST, user]".
const isDevJob = (names, job) => names.split(',').some((n) => (n = n.trim()) && (job === n || job.startsWith(`${n}: [`)));
const allEnvs = () => [...new Set([...envs(), ...sources().flatMap((s) => s.envs ?? [])])];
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

// Reads by default; a write (method + body) is only ever sent for a click on the My work page.
// raw: hand back the Response itself (after the same error checks) when the caller needs headers or bytes.
const gitlab = (tok) => async (p, { method = 'GET', body, raw = false } = {}) => {
  const base = gitlabUrl();
  if (!base) throw noGitlab();
  let r;
  try {
    r = await fetch(`${base}/api/v4${p}`, {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000),
      headers: { 'PRIVATE-TOKEN': tok, ...(body && { 'Content-Type': 'application/json' }) },
    });
  } catch {
    throw Object.assign(new Error(`Cannot reach ${base}. Check your network or VPN.`), { code: 'OFFLINE' });
  }
  if (r.status === 401) throw Object.assign(new Error('GitLab rejected the token (expired or revoked). Update it in Settings.'), { code: 'TOKEN_REJECTED' });
  if (r.status === 403 && method !== 'GET') throw Object.assign(new Error('GitLab refused: the token needs the api scope (or you lack permission on this project).'), { status: 403 });
  if (!r.ok) throw Object.assign(new Error(`GitLab ${r.status} on ${p.split('?')[0]}`), { status: r.status });
  if (raw) return r;
  return r.status === 204 ? null : r.json(); // e.g. "mark all To-Dos done" answers with no body
};

// Checks a token the way the board will use it, and says exactly what is missing.
// read_api (or api) is required: every board call is a read. /user is needed only for "My pipelines" notifications.
// api is optional: it unlocks moving status, editing labels and commenting on My work; without it those stay hidden.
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
  if (self && !scopes.includes('api')) warnings.push('Read-only: add the api scope to move status, edit labels and comment from My work.');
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

// The repo's default branch (main, master, develop...) -> main column; "<env>-<version>" (version starts with a digit) -> that env's column. Some teams put a short repo
// name first ("auth-preprod-1.0.37" = env preprod), so the env may also follow other segments. The longest matching env wins,
// so "qa-sit-0.1.15" lands in qa-sit when both sit and qa-sit are columns. Envs are validated as [a-z0-9_-], so no escaping.
function column(ref, envList = envs(), main = 'main') {
  if (ref === main) return ['main', null];
  const lower = ref.toLowerCase();
  const env = envList.filter((e) => new RegExp(`(^|-)${e.toLowerCase()}-\\d`).test(lower)).sort((a, b) => b.length - a.length)[0];
  return env ? [env, ref.slice(lower.lastIndexOf(`${env.toLowerCase()}-`) + env.length + 1)] : null;
}

// Each repo's default branch, from the repo list (refreshed every sweep); 'main' until it is known.
const mainBranch = new Map();
const mainOf = (projectId) => mainBranch.get(projectId) || 'main';

// Jobs of a finished pipeline never change, so they are reused until the pipeline's updated_at moves (e.g. a retry).
let jobsCache = new Map();

// A busy day of feature-branch/MR pipelines can push main or the last tag out of the scanned window. Such a column has
// had no new pipeline since (a new one would be inside the window), so its direct lookup is safe to cache for a while.
const fallbackCache = new Map();
async function fallback(get, projectId, col, envList) {
  const key = `${projectId}:${col}`;
  const hit = fallbackCache.get(key);
  if (hit && Date.now() - hit.at < FALLBACK_MS) return hit.pl;
  try {
    let ref = mainOf(projectId);
    if (col !== 'main') {
      const tags = await get(`/projects/${projectId}/repository/tags?order_by=version&sort=desc&search=${encodeURIComponent(`${col}-`)}&per_page=20`);
      ref = tags.find((t) => column(t.name, envList)?.[0] === col)?.name; // "sit-" also finds qa-sit tags: keep this column's own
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
const isTag = (ref) => ref !== 'main' && (TAG.test(ref) || !!column(ref, allEnvs()));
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
      return (refs.find((r) => r.name !== mainOf(projectId)) ?? refs[0])?.name ?? null; // ponytail: the default branch also holds every merged commit, so a named branch is the likelier source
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
      for (let page = 1; ; page++) { // 20 × 100 repos per group is plenty; past that, say so rather than drop repos silently
        const batch = await get(`/groups/${s.id}/projects?include_subgroups=true&archived=false&simple=true&per_page=100&page=${page}`);
        batch.forEach((p) => byId.set(p.id, p));
        if (batch.length < 100) break;
        if (page === 20) { warnings.push(`Group ${s.path} has over 2 000 repos: only the first 2 000 are shown.`); break; }
      }
    } catch (e) {
      if (e.code === 'TOKEN_REJECTED' || e.code === 'OFFLINE') throw e;
      warnings.push(`Cannot read ${s.kind} ${s.path} (${e.status === 404 ? 'not found or no access' : e.message}).`);
    }
  }));
  byId.forEach((p) => mainBranch.set(p.id, p.default_branch));
  const projects = [...byId.values()].filter((p) => !isHidden(p));
  // Each repo sits in one tab: the source that lists it by itself, else the deepest group holding it.
  const srcs = sources();
  projects.forEach((p) => {
    p.src = (srcs.find((x) => x.kind === 'project' && x.id === p.id) ??
      srcs.filter((x) => x.kind === 'group' && p.path_with_namespace.toLowerCase().startsWith(`${x.path.toLowerCase()}/`))
        .sort((a, b) => b.path.length - a.path.length)[0])?.key;
  });
  // Same repo name in two groups: show the full path for those, so the rows stay distinguishable.
  const count = new Map();
  projects.forEach((p) => count.set(p.path, (count.get(p.path) || 0) + 1));
  projects.forEach((p) => { p.label = count.get(p.path) > 1 ? p.path_with_namespace : p.path; });
  return { projects, warnings };
}

// Open issues of every issue source, each tagged with its source (`src`) and why it is yours (`why`, empty = not
// yours): assigned to you, carrying one of that source's "my labels", an @mention still pending in your GitLab To-Do
// list, or pinned here. Also fetched: every open issue (Everyone) and the unassigned ones (No owner), so nothing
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

  const mentioned = new Set((await pendingTodos(get))
    .filter((t) => t.key && ['mentioned', 'directly_addressed'].includes(t.action) && t.state === 'opened' && srcOf(t.project))
    .map((t) => t.key));

  // Lists that must be complete are paged; 10 × 100 open issues per filter is plenty, and hitting it is reported, never silent.
  const every = async (p) => {
    const out = [];
    for (let n = 1; ; n++) {
      const b = await get(`${p}&page=${n}`);
      out.push(...b);
      if (b.length < 100) return out;
      if (n === 10) { warnings.push(`Over 1 000 open issues in ${p.split('/issues?')[0]}: only the 1 000 latest updated are listed.`); return out; }
    }
  };
  await Promise.all(srcs.map(async (s) => {
    const base = `/${s.kind}s/${s.id}/issues?${q}`;
    try {
      (await Promise.all([
        every(base), // all open issues: one page (100 latest) hid older ones still in TODO etc.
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
      key, src: s.key, iid: i.iid, ref, title: i.title, web_url: i.web_url, updated_at: i.updated_at, created_at: i.created_at,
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
  // ponytail: linked MRs only for your issues (one call each, cached MR_MS), not Everyone — the drawer fetches any issue's on open.
  await Promise.all(list.filter((i) => i.why.length).map(async (i) => { i.mrs = await linkedMrs(get, i.key); }));
  const data = { list: list.sort((a, b) => b.updated_at.localeCompare(a.updated_at)), warnings };
  issueCache = { at: Date.now(), data };
  return data;
}

// The inbox is GitLab's own To-Do list: GitLab already records "assigned you", "@mentioned you", "review requested",
// "your pipeline failed", "MR can't be merged"..., so nothing is diffed here, and marking one done in either place clears
// both. Fetched at the issues' cadence; tabs and openIssues() share one request. A failure keeps the last list.
let todoCache = { at: 0, p: null };
function pendingTodos(get) {
  if (!todoCache.p || Date.now() - todoCache.at >= ISSUE_MS) {
    const last = todoCache.p;
    todoCache = { at: Date.now(), p: get('/todos?state=pending&per_page=100').then((ts) => ts.map((t) => ({
      id: t.id, action: t.action_name, type: t.target_type, author: t.author?.name ?? '', at: t.created_at,
      title: t.target?.title ?? '', url: t.target_url, project: t.project?.path_with_namespace ?? '', state: t.target?.state ?? null,
      ref: t.target?.references?.full ?? t.target?.reference ?? '', body: String(t.body ?? '').slice(0, 300),
      key: t.target_type === 'Issue' && t.project && t.target?.iid ? `${t.project.id}:${t.target.iid}` : null, // opens the issue drawer
    })), () => last ?? []) };
  }
  return todoCache.p;
}

// MRs linked to an issue ("Closes #12", "Related to #12", or the issue's own "Create merge request"), with every commit
// that may reach DEV: the MR head (branch/MR pipeline) and its merge or squash commit (main pipeline). The page matches
// those against the DEV column to say whether the work is on DEV now. A failure keeps the last answer.
const MR_MS = 5 * 60 * 1000;
const mrCache = new Map(); // issue key -> { at, mrs }
async function linkedMrs(get, key, fresh = false) {
  const hit = mrCache.get(key);
  if (hit && !fresh && Date.now() - hit.at < MR_MS) return hit.mrs;
  const [pid, iid] = key.split(':');
  try {
    const mrs = (await get(`/projects/${pid}/issues/${iid}/related_merge_requests?per_page=20`)).map((m) => ({
      iid: m.iid, title: m.title, web_url: m.web_url, state: m.state, path: (m.references?.full ?? '').split('!')[0],
      source_branch: m.source_branch, target_branch: m.target_branch, merged_at: m.merged_at,
      shas: [m.sha, m.merge_commit_sha, m.squash_commit_sha].filter(Boolean).map((s) => s.slice(0, 8)),
    }));
    mrCache.set(key, { at: Date.now(), mrs });
    return mrs;
  } catch {
    return hit?.mrs ?? [];
  }
}

// GraphQL, for what REST lacks: a comment's HTML as GitLab renders it (code blocks, tables, @mentions, #refs).
async function gql(tok, query, variables) {
  let r;
  try {
    r = await fetch(`${gitlabUrl()}/api/graphql`, { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'PRIVATE-TOKEN': tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  } catch {
    throw Object.assign(new Error(`Cannot reach ${gitlabUrl()}. Check your network or VPN.`), { code: 'OFFLINE' });
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(j.errors?.[0]?.message ?? `GitLab ${r.status} on GraphQL`);
  return j.data;
}

// What the issue drawer shows: the last 50 threads (a lone comment is a thread of one; replies stay under the comment
// they answer, as in GitLab), people's comments only, oldest first, as GitLab's HTML — the page sanitises it again
// before showing it — and freshly fetched linked MRs. A thread's id is the hex the REST reply endpoint takes.
async function issueDetail(tok, key) {
  const [pid, iid] = key.split(':');
  const [d, mrs] = await Promise.all([
    gql(tok, `query($p: [ID!], $i: String!) { projects(ids: $p) { nodes { issue(iid: $i) {
      discussions(last: 50) { nodes { id notes { nodes { id system bodyHtml createdAt author { name } } } } } } } } }`,
      { p: [`gid://gitlab/Project/${pid}`], i: iid }),
    linkedMrs(gitlab(tok), key, true),
  ]);
  const threads = d.projects.nodes[0]?.issue?.discussions.nodes ?? [];
  return {
    mrs,
    threads: threads.map((t) => ({
      id: t.id.split('/').pop(),
      notes: t.notes.nodes.filter((n) => !n.system).map((n) => ({ id: n.id, author: n.author?.name ?? '', html: n.bodyHtml, created_at: n.createdAt })),
    })).filter((t) => t.notes.length),
  };
}

// An issue's label history, for "sort by when it entered this status": GitLab keeps it only per issue, so the page asks
// for it only for the status groups sorted that way. Any label change bumps updated_at, so that is the cache key.
const labelCache = new Map(); // key -> { u, events: [{ label, add, at }] }
async function labelEvents(get, key, u) {
  const hit = labelCache.get(key);
  if (hit && hit.u === u) return hit.events;
  const [pid, iid] = key.split(':');
  const events = (await get(`/projects/${pid}/issues/${iid}/resource_label_events?per_page=100`))
    .filter((e) => e.label).map((e) => ({ label: e.label.name, add: e.action === 'add', at: e.created_at }));
  labelCache.set(key, { u, events }); // ponytail: unbounded, one small entry per issue looked at; fine for one user
  return events;
}

// The CI runners the configured groups/projects can use — shared runners serve the whole GitLab, so this is the company
// fleet as far as a non-admin can see it. GitLab says whether each one is busy, but not with what: a runner's own job list
// is admin-only, so the page fills that in from running jobs in the watched repos. Details (tags, version) change rarely.
const RUNNER_MS = 10 * 60 * 1000;
const runnerInfo = new Map(); // runner id -> { at, info }
async function runners(get) {
  const byId = new Map();
  await Promise.all(sources().map((s) => get(`/${s.kind}s/${s.id}/runners?per_page=100`)
    .then((rs) => rs.forEach((r) => byId.set(r.id, r)), () => {}))); // no access to a source's runners: it just adds none
  return Promise.all([...byId.values()].map(async (r) => {
    let hit = runnerInfo.get(r.id);
    if (!hit || Date.now() - hit.at > RUNNER_MS) {
      const d = await get(`/runners/${r.id}`).catch(() => null);
      hit = { at: Date.now(), info: d && { tags: d.tag_list ?? [], untagged: d.run_untagged, version: d.version, platform: d.platform, arch: d.architecture, contacted_at: d.contacted_at } };
      if (d) runnerInfo.set(r.id, hit);
    }
    return { id: r.id, name: r.description || r.name || `#${r.id}`, shared: r.is_shared, type: r.runner_type, status: r.status,
      busy: r.job_execution_status === 'active', paused: r.paused, ...(hit.info ?? { tags: [] }) };
  }));
}

/* ---------- Wiki: the team's product vaults (one GitLab repo of markdown notes per product, all in one group) ---------- */
// Read-only and on demand: nothing here runs in the sweep. A vault is read only once the user ticked it, and only when
// the Wiki page asks. The page may name a vault and a path, but only files listed in the tree of a ticked vault of the
// configured group are ever fetched, by numeric project id and blob sha — never a path the page made up.
const WIKI_MAX = 30; // ticked vaults; bounds every fan-out over them
const HOUR = 3600000, VAULT_MS = 10 * 60 * 1000, SEARCH_MS = 60000;
const BLOB_CACHE = 64 * 1024 * 1024;
const NOTE_MAX = 1024 * 1024, IMAGE_MAX = 10 * 1024 * 1024;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const NOTE_EXT = /\.(md|markdown|txt)$/i;
const wikiCfg = () => ({ group: null, vaults: [], ...readConfig().wiki });
const wikiView = () => { const w = wikiCfg(); return { group: w.group, vaults: w.vaults }; };
let wikiList = { at: 0, p: null, gid: null };
let vaultHeads = new Map(), vaultTrees = new Map(), blobs = new Map(), searches = new Map();
let blobBytes = 0;
function resetWiki() {
  wikiList = { at: 0, p: null, gid: null };
  vaultHeads = new Map(); vaultTrees = new Map(); blobs = new Map(); searches = new Map(); blobBytes = 0;
  issueHits = new Map();
}
// A failed lookup must not stay cached: the next ask tries again.
const keep = (map, key, entry) => { map.set(key, entry); entry.p.catch(() => { if (map.get(key) === entry) map.delete(key); }); return entry.p; };
const wikiErr = (status, message) => Object.assign(new Error(message), { http: status });

// The wiki group's projects (default branch, web URL, last activity) — for the picker and every vault call. 1 h.
function wikiProjects(get, fresh = false) {
  const g = wikiCfg().group;
  if (!g) return Promise.reject(wikiErr(400, 'Set the wiki group in Settings first.'));
  if (!fresh && wikiList.p && wikiList.gid === g.id && Date.now() - wikiList.at < HOUR) return wikiList.p;
  const p = (async () => {
    const all = [];
    for (let page = 1; page <= 10; page++) { // 1 000 vaults is plenty
      const batch = await get(`/groups/${g.id}/projects?include_subgroups=true&archived=false&simple=true&per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all.map((x) => ({ id: x.id, path: x.path_with_namespace, name: x.path, branch: x.default_branch ?? null, web_url: x.web_url, activity: x.last_activity_at }));
  })();
  wikiList = { at: Date.now(), p, gid: g.id };
  p.catch(() => { if (wikiList.p === p) wikiList = { at: 0, p: null, gid: null }; });
  return p;
}
// A ticked vault with its project info. Anything else is refused: this is what keeps the proxy inside the wiki group.
async function vault(get, id) {
  if (!wikiCfg().vaults.some((v) => v.id === id)) throw wikiErr(403, 'That vault is not ticked in Settings.');
  const info = (await wikiProjects(get)).find((x) => x.id === id);
  if (!info) throw wikiErr(404, 'That vault is no longer in the wiki group: untick it in ⚙.');
  return info;
}
// The default branch's head commit, checked at most every 10 min; the tree is fetched again only when it moved.
function vaultHead(get, v) {
  const hit = vaultHeads.get(v.id);
  if (hit && Date.now() - hit.at < VAULT_MS) return hit.p;
  return keep(vaultHeads, v.id, { at: Date.now(), p: v.branch
    ? get(`/projects/${v.id}/repository/branches/${encodeURIComponent(v.branch)}`).then((b) => b.commit.id)
    : Promise.resolve(null) }); // empty repo
}
// Every file and folder of the vault at its head. Keyset pages pinned to the head sha, so the pages agree with each other.
async function vaultTree(get, v) {
  const sha = await vaultHead(get, v);
  if (!sha) return { head: null, entries: [], truncated: false };
  const hit = vaultTrees.get(v.id);
  if (hit?.sha === sha) return hit.p;
  return keep(vaultTrees, v.id, { sha, p: (async () => {
    const base = `/projects/${v.id}/repository/tree?recursive=true&per_page=100&pagination=keyset&ref=${sha}`;
    const entries = [];
    let next = '', truncated = false;
    for (let page = 0; ; page++) {
      if (page === 30) { truncated = true; break; } // ponytail: 3 000 entries; a bigger vault shows a note instead
      const r = await get(base + next, { raw: true });
      for (const e of await r.json()) if (e.type === 'blob' || e.type === 'tree') entries.push({ p: e.path, t: e.type, sha: e.id });
      // Only the token is taken from GitLab's next link; the URL is rebuilt here, so no other host is ever followed.
      const tok = (r.headers.get('link') ?? '').split(',').find((l) => /rel="next"/.test(l))?.match(/[?&]page_token=([\w%=.-]+)/)?.[1];
      if (!tok) break;
      next = `&page_token=${tok}`;
    }
    return { head: sha, entries, truncated };
  })() });
}
// The one check every file route goes through: p must be a blob listed in that ticked vault's tree.
async function vaultFile(get, id, p) {
  if (typeof p !== 'string' || !p || p.length > 400 || /[\0\\]/.test(p) || p.startsWith('/') || p.split('/').some((s) => !s || s === '.' || s === '..')) {
    throw wikiErr(400, 'Not a path in this vault.');
  }
  const v = await vault(get, id);
  const e = (await vaultTree(get, v)).entries.find((x) => x.p === p && x.t === 'blob');
  if (!e || !/^[0-9a-f]{40,64}$/.test(e.sha)) throw wikiErr(404, 'That file is not in the vault (any more).');
  return { v, e };
}
// File content by blob sha: a sha never changes, so it is cached until the 64 MB budget pushes it out (oldest read first).
async function vaultBlob(get, id, sha, max) {
  const hit = blobs.get(sha);
  if (hit) { blobs.delete(sha); blobs.set(sha, hit); return hit; } // most recently read goes last
  const r = await get(`/projects/${id}/repository/blobs/${sha}/raw`, { raw: true });
  if (+r.headers.get('content-length') > max) { r.body?.cancel(); throw wikiErr(413, 'Too large to show here: open it in GitLab.'); }
  const buf = Buffer.from(await r.arrayBuffer()); // ponytail: no Content-Length means read, then check
  if (buf.length > max) throw wikiErr(413, 'Too large to show here: open it in GitLab.');
  blobs.set(sha, buf);
  blobBytes += buf.length;
  for (const [k, b] of blobs) { if (blobBytes <= BLOB_CACHE) break; blobs.delete(k); blobBytes -= b.length; }
  return buf;
}
// GitLab's blob search in one vault. It answers at most 100 lines, so a full page is reported as capped.
function vaultSearch(get, v, q) {
  const key = `${v.id}\n${q}`, hit = searches.get(key);
  if (hit && Date.now() - hit.at < SEARCH_MS) return hit.p;
  return keep(searches, key, { at: Date.now(), p: (async () => {
    const r = await get(`/projects/${v.id}/search?scope=blobs&search=${encodeURIComponent(q)}${v.branch ? `&ref=${encodeURIComponent(v.branch)}` : ''}&per_page=100`, { raw: true });
    const rows = await r.json();
    return { capped: rows.length >= 100 || +r.headers.get('x-total') >= 100,
      hits: rows.filter((h) => !/(^|\/)\./.test(h.path)).map((h) => ({ path: h.path, startline: h.startline, data: h.data })) };
  })() });
}

// Which vault belongs to a Pipelines / My work tab: its own setting (a ticked id, or 0 = none), else a guess by name —
// a tab my-group/orders goes with orders-vault. Only ticked vaults count.
const vaultKey = (n) => n.toLowerCase().replace(/_/g, '-').replace(/[- ]?vaul[a-z]?$/, '');
function guessVault(path) {
  const vs = wikiCfg().vaults;
  for (const seg of path.toLowerCase().replace(/_/g, '-').split('/').reverse()) {
    const v = vs.find((x) => vaultKey(x.name) === seg);
    if (v) return v.id;
  }
  return null;
}
function vaultOf(src) {
  const guess = guessVault(src.path ?? '');
  const own = src.vault === 0 ? 0 : wikiCfg().vaults.some((v) => v.id === src.vault) ? src.vault : null;
  return { vault: own, wikiGuess: guess, wikiVault: own === 0 ? null : own ?? guess };
}
// A tab's ⚙ sends '' (auto), 0 (none) or a ticked vault id.
function vaultSetting(body) {
  if (body.vault === undefined || body.vault === null || body.vault === '') return {};
  const id = Number(body.vault);
  if (id === 0) return { vault: 0 };
  if (!wikiCfg().vaults.some((v) => v.id === id)) return { error: 'Tick that vault in Settings → Wiki first.' };
  return { vault: id };
}
// The notes of one vault that point at an issue. GitLab's blob search answers at most 100 lines, so a broad search
// (every tracker_url, or the bare iid) would silently lose notes; two narrow searches stay far below that, and only
// lines holding the issue's full URL count (another group's project with the same name, or #10110, do not).
const NOTES_MS = 10 * 60 * 1000;
let issueHits = new Map();
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function issueNotes(get, v, project, iid, byName) {
  const key = `${v.id}\n${project}\n${iid}\n${byName ? 1 : 0}`, hit = issueHits.get(key);
  if (hit && Date.now() - hit.at < NOTES_MS) return hit.p;
  return keep(issueHits, key, { at: Date.now(), p: (async () => {
    const seg = project.split('/').pop();
    const exact = new RegExp(`/${reEsc(project)}/-/(?:work_items|issues)/${iid}(?!\\d)`, 'i');
    const found = new Map();
    for (const kind of ['work_items', 'issues']) {
      for (const h of (await vaultSearch(get, v, `${seg}/-/${kind}/${iid}`)).hits) if (exact.test(h.data)) found.set(h.path, 'tracker');
    }
    // Older issue files lack the header, but vault files are named after the iid: a weaker signal, asked for only in the
    // tab's own vault or a vault that already had a real hit.
    if (byName || found.size) {
      const named = new RegExp(`^(\\d{8}_)?${iid}[-_]`);
      for (const e of (await vaultTree(get, v)).entries) {
        if (e.t === 'blob' && /\.md$/i.test(e.p) && !/(^|\/)\./.test(e.p) && named.test(e.p.split('/').pop()) && !found.has(e.p)) found.set(e.p, 'name');
      }
    }
    const rank = (p) => (p.startsWith('01_raw/') ? 0 : p.startsWith('02_analysis/') ? 1 : 2);
    return [...found].map(([path, by]) => ({ path, by })).sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
  })() });
}

async function build() {
  if (!gitlabUrl()) throw noGitlab();
  const tok = token().value;
  if (!tok) throw Object.assign(new Error('No GitLab token yet. Add one in Settings.'), { code: 'NO_TOKEN' });
  const get = gitlab(tok);

  const nextJobs = new Map();
  const names = new Map(); // project id -> row name, for the failure log
  const sweep = new Map(); // one fetch per pipeline per sweep, however many columns ask for it
  const jobsOf = (projectId, pl) => {
    if (!sweep.has(pl.id)) {
      const hit = jobsCache.get(pl.id);
      const fresh = hit && hit.updated_at === pl.updated_at && !ACTIVE.includes(pl.status);
      sweep.set(pl.id, (fresh ? Promise.resolve(hit.jobs) : get(`/projects/${projectId}/pipelines/${pl.id}/jobs?per_page=100`)
        .then((js) => { js.forEach((j) => noteFailure(names.get(projectId), pl, j)); return js; }) // cached jobs were noted when fetched
        .then((js) => js.sort((a, b) => a.id - b.id).map((j) => ({
          stage: j.stage, name: j.name, status: j.status, duration: j.duration, web_url: j.web_url, user: j.user?.name, username: j.user?.username,
          id: j.id, runner: j.runner?.id ?? null, started_at: j.started_at, created_at: j.created_at, tags: j.tag_list ?? [],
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
  projects.forEach((p) => names.set(p.id, p.label));
  me ??= await get('/user').then((u) => ({ username: u.username, name: u.name })).catch(() => null);
  // Unknown scopes (a non-personal token) still offer the buttons: GitLab answers a refused write with a clear error.
  canWrite ??= await get('/personal_access_tokens/self').then((s) => s.scopes.includes('api'), () => true);
  const issues = openIssues(get);
  const todos = pendingTodos(get);
  const runnerList = runners(get);
  const running = [];
  const finished = [];

  const rows = await Promise.all(projects.map(async (p) => {
    const row = { id: p.id, src: p.src, name: p.label, path: p.path_with_namespace, url: p.web_url, cells: {} };
    const { columns: cols, envs: envList, devJob: dev } = tabOf(sources().find((x) => x.key === p.src) ?? {});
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
      const col = column(pl.ref, envList, mainOf(p.id));
      if (col && !picks[col[0]]) picks[col[0]] = withJobs(p.id, pl, { version: col[1] });
    }
    for (const c of cols) {
      if (c === 'DEV' || picks[c]) continue;
      const pl = await fallback(get, p.id, c, envList);
      if (pl) picks[c] = withJobs(p.id, pl, { version: column(pl.ref, envList, mainOf(p.id))?.[1] ?? null });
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
        batch.forEach((pl, k) => { if (jobs[k].some((j) => isDevJob(dev, j.name) && j.status !== 'manual')) deploys.push(pl); });
      }
      const [now, ...history] = await Promise.all(deploys.slice(0, HISTORY).map((pl) => labelled(p.id, pl)));
      if (now) row.cells.DEV = { ...now, history };
      // A repo whose pipelines deploy under another job name still shows its default branch's latest pipeline rather than nothing.
      else {
        const main = row.cells.main ?? await fallback(get, p.id, 'main', envList).then((pl) => pl && withJobs(p.id, pl, {}));
        if (main) row.cells.DEV = { ...main, version: mainOf(p.id) };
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
    tabs: sources().map((s) => ({ key: s.key, kind: s.kind, id: s.id, path: s.path, name: s.name, own: { envs: s.envs ?? [], devJob: s.devJob ?? '', copyEnv: s.copyEnv ?? '', copyFormat: s.copyFormat ?? '' }, ...tabOf(s) })),
    defaults: { envs: envs(), devJob: devJob(), copy: copy() },
    warnings: [...warnings, ...iss.warnings],
    issues: iss.list,
    issueSources: issueSources(),
    gitlab: gitlabUrl(),
    rows: rows.filter((r) => r.error || Object.keys(r.cells).length).sort((a, b) => a.name.localeCompare(b.name)),
    running: (await Promise.all(running)).sort((a, b) => b.created_at.localeCompare(a.created_at)),
    finished: await Promise.all(finished),
    me,
    canWrite,
    runners: await runnerList,
    todos: await todos,
    failures: recentFailures(),
  };
}
let me = null; // the token owner, so the page can tell "my pipelines" apart
let canWrite = null; // the token has the api scope: My work can move status, edit labels and comment

// Every open tab shares one cached snapshot, so GitLab sees at most one sweep per CACHE_MS.
// A sweep takes seconds (a minute when nothing is cached), so the page is never made to wait for one: it gets the last
// snapshot at once (its "updated" time says how old) while a fresh sweep runs behind it. Only an empty cache waits.
// gen moves whenever the token or the repo list changes, so a sweep started before that is never cached or shown.
let cache = { at: 0, data: null };
let inflight = null;
let gen = 0;
let sweepError = null; // the last background sweep's failure, shown with the snapshot it could not replace
function sweep() {
  const g = gen;
  const p = build()
    .then((data) => {
      if (g !== gen) return board(); // settings changed: start over
      cache = { at: Date.now(), data };
      sweepError = null;
      saveSnapshot();
      saveFailures();
      return data;
    }, (e) => { if (g === gen) sweepError = { message: e.message, code: e.code }; throw e; })
    .finally(() => { if (inflight === p) inflight = null; });
  return (inflight = p);
}
function board() {
  if (Date.now() - cache.at >= CACHE_MS && !inflight) sweep().catch(() => {}); // a failure is kept in sweepError
  return cache.data ? Promise.resolve({ ...cache.data, sweepError }) : inflight;
}
function resetData({ token: tokenChanged = false } = {}) {
  gen++;
  cache = { at: 0, data: null };
  issueCache = { at: 0, data: null };
  todoCache = { at: 0, p: null };
  inflight = null;
  sweepError = null;
  if (tokenChanged) {
    jobsCache = new Map(); fallbackCache.clear(); mrBranch.clear(); mrCache.clear(); runnerInfo.clear(); me = canWrite = null;
    fs.rm(SNAPSHOT_FILE, { force: true }, () => {}); // another account's issues must not show at the next start
    failures.clear(); fs.rm(FAIL_FILE, { force: true }, () => {});
    resetWiki(); // another account may not see the same vaults
  }
}

// Failed jobs seen in the watched repos, kept a week on disk so the Runners page can say which runner failed, why
// (GitLab's failure_reason: runner_system_failure points at the runner, script_failure at the code) and when.
// Only jobs a runner picked up count, and allow_failure jobs don't. A runner's own job list is admin-only, so jobs from
// repos outside the board are not seen — same limit as "what is it running".
const FAIL_FILE = path.join(path.dirname(CONFIG_FILE), 'failures.json');
const TODO_FILE = path.join(path.dirname(CONFIG_FILE), 'todos.json');
const readTodos = () => { try { return JSON.parse(fs.readFileSync(TODO_FILE, 'utf8')); } catch { return []; } }; // none yet
function writeTodos(list) {
  fs.mkdirSync(path.dirname(TODO_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(TODO_FILE, JSON.stringify(list, null, 1), { mode: 0o600 }); // sync: two quick edits can't interleave
}
const FAIL_KEEP = 7 * 86400000;
let failures = new Map(); // job id -> failure
let failDirty = false;
try { failures = new Map(JSON.parse(fs.readFileSync(FAIL_FILE, 'utf8')).map((f) => [f.id, f])); } catch {} // none yet
function noteFailure(project, pl, j) {
  if (j.status !== 'failed' || j.allow_failure || !j.runner || failures.has(j.id)) return;
  failures.set(j.id, {
    id: j.id, at: j.finished_at ?? pl.updated_at, runner: j.runner.id, runnerName: j.runner.description || `#${j.runner.id}`,
    project: project ?? '', job: j.name, stage: j.stage, reason: j.failure_reason || 'unknown_failure', user: j.user?.name ?? '',
    ref: pl.ref.replace(/^refs\/merge-requests\/(\d+)\/head$/, 'MR !$1'), url: j.web_url,
  });
  failDirty = true;
}
// Newest first, last 7 days, at most 500 — also what is kept on disk.
function recentFailures() {
  const cut = new Date(Date.now() - FAIL_KEEP).toISOString();
  return [...failures.values()].filter((f) => f.at >= cut).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 500);
}
function saveFailures() {
  if (!failDirty) return;
  failDirty = false;
  const keep = recentFailures();
  failures = new Map(keep.map((f) => [f.id, f]));
  fs.promises.writeFile(FAIL_FILE, JSON.stringify(keep), { mode: 0o600 }).catch(() => {});
}

// The last snapshot and the finished pipelines' jobs, kept on disk so a restart shows the board at once and its first
// sweep reuses the jobs instead of fetching them all again (that is what makes a cold sweep take a minute).
// Written at most once a minute, owner-only like the config.
const SNAPSHOT_FILE = path.join(path.dirname(CONFIG_FILE), 'snapshot.json');
let savedAt = 0;
function saveSnapshot() {
  if (Date.now() - savedAt < 60000) return;
  savedAt = Date.now();
  fs.promises.writeFile(SNAPSHOT_FILE, JSON.stringify({ data: cache.data, jobs: [...jobsCache] }), { mode: 0o600 }).catch(() => {});
}
try {
  const s = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  cache = { at: 0, data: s.data }; // at 0: shown at once, replaced by the first sweep
  jobsCache = new Map(s.jobs);
} catch {} // no snapshot yet (first run) or unreadable: start empty

/* ---------- HTTP ---------- */

// Env columns, DEV job and copy column as sent by Settings (the defaults) or a tab's ⚙ (its own) — checked the same way.
function tabSettings(body, fallbackEnvs = []) {
  const envList = [...new Set((Array.isArray(body.envs) ? body.envs : []).map((e) => String(e).trim()).filter(Boolean))];
  if (envList.length > 12 || envList.some((e) => !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i.test(e) || e === 'main' || e === 'DEV')) {
    return { error: 'Environments are tag prefixes like staging, prod or team-uat (letters, digits, - or _).' };
  }
  const job = String(body.devJob ?? '').trim();
  if (job && !/^[\w .:/,-]{1,300}$/.test(job)) return { error: 'That is not a valid job name (several: separate them with commas).' };
  const copyEnv = String(body.copyEnv ?? '').trim(), copyFormat = String(body.copyFormat ?? '').trim();
  if (copyEnv && ![...envList, ...(envList.length ? [] : fallbackEnvs)].includes(copyEnv)) return { error: `Copy column "${copyEnv}" is not one of the environment columns.` };
  if (copyFormat.length > 200) return { error: 'The copy format is too long.' };
  return { envs: envList, devJob: job, copyEnv, copyFormat };
}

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
    wiki: wikiView(),
  };
}

// Wiki routes answer GitLab's own refusals plainly: a vault the token can't read any more is a 404 for the page.
async function wikiRoute(res, fn) {
  try {
    const tok = token().value;
    if (!tok) throw wikiErr(400, 'Add a token first.');
    await fn(gitlab(tok));
  } catch (e) {
    if (e.http) return send(res, e.http, { error: e.message });
    if (e.status === 403 || e.status === 404) return send(res, 404, { error: 'This vault can\'t be read with your token any more: untick it in ⚙.' });
    send(res, 502, { error: e.message, code: e.code });
  }
}
const wikiQuery = (req) => { const u = new URL(req.url, 'http://x').searchParams; return { v: Number(u.get('v')), p: u.get('p'), q: u.get('q') }; };

// The same group/project list backs two settings: repos on the board ("sources") and where issues come from.
const listKey = (body) => (body.list === 'issues' ? 'issueSources' : 'sources');
const routes = {
  'GET /api/board': async (req, res) => {
    // wiki is config only (no GitLab call), added here rather than in build() so a change shows without a new sweep
    // Each tab's vault is read from the config here too, so ticking a vault or changing a tab's vault shows at once.
    try {
      const d = await board();
      const pipe = new Map(sources().map((s) => [s.key, s])), iss = new Map(issueSources().map((s) => [s.key, s]));
      send(res, 200, { ...d, wiki: wikiView(),
        tabs: d.tabs?.map((t) => ({ ...t, ...vaultOf(pipe.get(t.key) ?? t) })),
        issueSources: d.issueSources?.map((s) => ({ ...s, ...vaultOf(iss.get(s.key) ?? s) })) });
    } catch (e) { send(res, 502, { error: e.message, code: e.code, wiki: wikiView() }); }
  },
  /* Wiki: the group holding the product vaults, which vaults to show, and their files (read-only) */
  'PUT /api/wiki/group': async (req, res, body) => {
    const input = String(body.path ?? '').trim();
    const before = wikiCfg();
    if (!input) {
      writeConfig({ ...readConfig(), wiki: { group: null, vaults: [] } });
      resetWiki();
      return send(res, 200, { ok: true, wiki: wikiView() });
    }
    const tok = token().value;
    if (!tok) return send(res, 400, { error: 'Add a token first.' });
    const s = await resolveSource(input, tok);
    if (s.error) return send(res, 400, s);
    if (s.kind !== 'group') return send(res, 400, { error: 'Enter the group that holds the vault repos, not one repo.' });
    const same = before.group?.id === s.id;
    writeConfig({ ...readConfig(), wiki: { group: { id: s.id, path: s.path }, vaults: same ? before.vaults : [] } });
    resetWiki();
    send(res, 200, { ok: true, wiki: wikiView() });
  },
  'GET /api/wiki/projects': (req, res) => wikiRoute(res, async (get) => {
    const projects = await wikiProjects(get);
    send(res, 200, { group: wikiCfg().group, ticked: wikiCfg().vaults.map((v) => v.id), max: WIKI_MAX, projects });
  }),
  'PUT /api/wiki/vaults': (req, res, body) => wikiRoute(res, async (get) => {
    const ids = [...new Set(Array.isArray(body.ids) ? body.ids : [])];
    if (ids.length > WIKI_MAX) throw wikiErr(400, `Tick at most ${WIKI_MAX} vaults.`);
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) throw wikiErr(400, 'Not a vault.');
    let list = await wikiProjects(get);
    if (ids.some((id) => !list.some((x) => x.id === id))) list = await wikiProjects(get, true); // a vault created since
    const picked = ids.map((id) => list.find((x) => x.id === id));
    if (picked.some((x) => !x)) throw wikiErr(400, 'Only repos of the wiki group can be ticked.');
    writeConfig({ ...readConfig(), wiki: { ...wikiCfg(), vaults: picked.map((x) => ({ id: x.id, path: x.path, name: x.name })) } });
    send(res, 200, { ok: true, wiki: wikiView() });
  }),
  'GET /api/wiki/tree': (req, res) => wikiRoute(res, async (get) => {
    const v = await vault(get, wikiQuery(req).v);
    send(res, 200, { ...await vaultTree(get, v), branch: v.branch, web_url: v.web_url });
  }),
  'GET /api/wiki/file': (req, res) => wikiRoute(res, async (get) => {
    const { v, p } = wikiQuery(req);
    if (!NOTE_EXT.test(p ?? '')) throw wikiErr(415, 'Only notes open here: open other files in GitLab.');
    const { e } = await vaultFile(get, v, p);
    send(res, 200, { path: e.p, sha: e.sha, text: (await vaultBlob(get, v, e.sha, NOTE_MAX)).toString('utf8') });
  }),
  // Images inside notes. The type comes from our own list, never from GitLab, and the response can't run anything:
  // an HTML or SVG served from this origin could otherwise script the page that holds the user's GitLab rights.
  'GET /api/wiki/raw': (req, res) => wikiRoute(res, async (get) => {
    const { v, p } = wikiQuery(req);
    const type = IMAGE_TYPES[(p ?? '').split('.').pop().toLowerCase()];
    if (!type) throw wikiErr(415, 'Only images are served here.');
    const { e } = await vaultFile(get, v, p);
    const buf = await vaultBlob(get, v, e.sha, IMAGE_MAX);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=600' }).end(buf);
  }),
  // One vault per call: the page runs a small pool over the ticked vaults (the tab's own vault first) and shows answers
  // as they come. ref only becomes a search term inside a ticked vault; it never picks a project or a path to read.
  'GET /api/wiki/for-issue': (req, res) => wikiRoute(res, async (get) => {
    const u = new URL(req.url, 'http://x').searchParams;
    const m = (u.get('ref') ?? '').match(/^([\w.-]+(?:\/[\w.-]+)*)#(\d+)$/);
    if (!m || m[1].split('/').some((seg) => /^\.+$/.test(seg))) throw wikiErr(400, 'Not an issue reference.');
    const v = await vault(get, Number(u.get('v')));
    send(res, 200, { vault: v.id, notes: await issueNotes(get, v, m[1], m[2], u.get('names') === '1') });
  }),
  'GET /api/wiki/search': (req, res) => wikiRoute(res, async (get) => {
    const { v, q } = wikiQuery(req);
    const term = String(q ?? '').trim();
    if (term.length < 2 || term.length > 100) throw wikiErr(400, 'Search for 2 to 100 characters.');
    send(res, 200, await vaultSearch(get, await vault(get, v), term));
  }),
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
  // Point an entry at another group/project (the repo moved) and keep its tab settings: name, columns, DEV job, copy, vault.
  'PUT /api/sources': async (req, res, body) => {
    const tok = token().value;
    if (!tok) return send(res, 400, { error: 'Add a token first.' });
    const s = await resolveSource(body.path, tok);
    if (s.error) return send(res, 400, s);
    const key = listKey(body);
    const list = readConfig()[key] ?? [];
    const at = list.findIndex((x) => x.kind === body.kind && x.id === body.id);
    if (at < 0) return send(res, 404, { error: 'That entry is no longer on the list.' });
    if (list.some((x, i) => i !== at && x.kind === s.kind && x.id === s.id)) return send(res, 400, { error: `${s.path} is already on the list.` });
    list[at] = { ...list[at], ...s };
    writeConfig({ ...readConfig(), [key]: list });
    resetData();
    send(res, 200, { ok: true, changed: s, sources: list });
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
    const t = tabSettings(body);
    if (t.error) return send(res, 400, t);
    const { envs: envList, devJob: job, copyEnv, copyFormat } = t;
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
    const vs = vaultSetting(body);
    if (vs.error) return send(res, 400, vs);
    list[i] = { ...list[i], name, statuses, doneFrom, myLabels, vault: vs.vault }; // vault undefined = auto (dropped on save)
    writeConfig({ ...cfg, issueSources: list });
    resetData();
    send(res, 200, { ok: true });
  },
  // A Pipelines tab's own name, env columns, DEV job and copy column (the ⚙ on that tab); empty fields use the defaults.
  'PUT /api/pipe-source': async (req, res, body) => {
    const name = String(body.name ?? '').trim();
    if (name.length > 40) return send(res, 400, { error: 'Keep the name under 40 characters.' });
    const t = tabSettings(body, envs());
    if (t.error) return send(res, 400, t);
    const cfg = readConfig();
    const list = cfg.sources ?? [];
    const i = list.findIndex((s) => s.kind === body.kind && s.id === body.id);
    if (i < 0) return send(res, 404, { error: 'That group is no longer in Settings.' });
    const vs = vaultSetting(body);
    if (vs.error) return send(res, 400, vs);
    list[i] = { ...list[i], name, ...t, vault: vs.vault }; // vault undefined = auto (dropped on save)
    writeConfig({ ...cfg, sources: list });
    resetData();
    send(res, 200, { ok: true });
  },
  // Tag prefixes the repos of a tab actually use ("std-sit-1.4.2" -> std-sit), most used first, to pick env columns from.
  'GET /api/tag-prefixes': async (req, res) => {
    const key = new URL(req.url, 'http://x').searchParams.get('src');
    const tok = token().value;
    const ids = (cache.data?.rows ?? []).filter((r) => r.src === key).map((r) => r.id).slice(0, 20); // ponytail: 20 repos is a fair sample
    if (!tok || !ids.length) return send(res, 400, { error: 'Wait for the board to load this tab first.' });
    const count = new Map();
    await Promise.all(ids.map((id) => gitlab(tok)(`/projects/${id}/repository/tags?order_by=updated&per_page=100`).then((tags) =>
      // Both the whole prefix and its last segment: "auth-preprod-1.0.37" offers auth-preprod and preprod, the env shared across repos.
      new Set(tags.flatMap((t) => { const p = t.name.match(/^([a-z][\w-]*?)-v?\d[\w.]*$/i)?.[1]?.toLowerCase(); return p ? [p, p.split('-').pop()] : []; }))
        .forEach((p) => count.set(p, (count.get(p) ?? 0) + 1)), () => {})));
    send(res, 200, { prefixes: [...count].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, 20).map(([prefix, repos]) => ({ prefix, repos })) });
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
  // The issue drawer: comments + linked MRs, and the writes it offers (need the api scope). A write marks the issue
  // list stale so the next refresh shows GitLab's own answer instead of the page's optimistic one.
  'GET /api/issue': async (req, res) => {
    const key = new URL(req.url, 'http://x').searchParams.get('key') ?? '';
    const tok = token().value;
    if (!/^\d+:\d+$/.test(key) || !tok) return send(res, 400, { error: 'Not an issue key.' });
    try { send(res, 200, await issueDetail(tok, key)); } catch (e) { send(res, 502, { error: e.message }); }
  },
  'GET /api/issue/label-events': async (req, res) => {
    const u = new URL(req.url, 'http://x').searchParams, key = u.get('key') ?? '', tok = token().value;
    if (!/^\d+:\d+$/.test(key) || !tok) return send(res, 400, { error: 'Not an issue key.' });
    try { send(res, 200, { events: await labelEvents(gitlab(tok), key, u.get('u') ?? '') }); } catch (e) { send(res, 502, { error: e.message }); }
  },
  // Your own to-dos (work that came by chat, not as an issue). Local only, in a file next to the config; never sent to
  // GitLab and kept when the token or sources change. One item per write: { todo } adds or replaces it, { remove: id } drops it.
  'GET /api/todos': async (req, res) => send(res, 200, { todos: readTodos() }),
  'PUT /api/todos': async (req, res, body) => {
    const t = body.todo, list = readTodos();
    if (body.remove != null) {
      writeTodos(list.filter((x) => x.id !== String(body.remove)));
      return send(res, 200, { ok: true });
    }
    const ok = t && typeof t.id === 'string' && /^[\w-]{1,40}$/.test(t.id) && typeof t.text === 'string' && t.text.trim() && t.text.length <= 1000 &&
      (t.due == null || /^\d{4}-\d{2}-\d{2}$/.test(t.due)) && (t.done == null || !Number.isNaN(Date.parse(t.done)));
    if (!ok) return send(res, 400, { error: 'Write the to-do first (up to 1,000 characters).' });
    const item = { id: t.id, text: t.text.trim(), due: t.due ?? null, done: t.done ?? null, at: list.find((x) => x.id === t.id)?.at ?? new Date().toISOString() };
    const at = list.findIndex((x) => x.id === t.id);
    if (at < 0 && list.length >= 1000) return send(res, 400, { error: 'Over 1,000 to-dos: delete some done ones first.' });
    at < 0 ? list.push(item) : (list[at] = item);
    writeTodos(list);
    send(res, 200, { ok: true, todo: item });
  },
  'PUT /api/issue/labels': async (req, res, body) => {
    const key = String(body.key ?? '');
    const names = (v) => (Array.isArray(v) ? v : []).map((s) => String(s).trim()).filter(Boolean);
    const add = names(body.add), remove = names(body.remove);
    if (!/^\d+:\d+$/.test(key) || !add.length && !remove.length) return send(res, 400, { error: 'Nothing to change.' });
    if ([...add, ...remove].length > 40 || [...add, ...remove].some((s) => s.length > 80 || s.includes(','))) return send(res, 400, { error: 'Not a valid label.' });
    const [pid, iid] = key.split(':');
    try {
      const i = await gitlab(token().value)(`/projects/${pid}/issues/${iid}`, { method: 'PUT', body: { add_labels: add.join(','), remove_labels: remove.join(',') } });
      resetData(); // the next refresh waits for GitLab's own answer instead of showing the old snapshot
      send(res, 200, { ok: true, labels: i.labels });
    } catch (e) { send(res, 502, { error: e.message }); }
  },
  'POST /api/issue/note': async (req, res, body) => {
    const key = String(body.key ?? ''), text = String(body.body ?? '').trim();
    if (!/^\d+:\d+$/.test(key) || !text || text.length > 10000) return send(res, 400, { error: 'Write a comment first (up to 10,000 characters).' });
    const thread = body.discussion == null ? '' : String(body.discussion);
    if (thread && !/^[0-9a-f]{40}$/.test(thread)) return send(res, 400, { error: 'Not a comment thread.' });
    const [pid, iid] = key.split(':');
    try {
      // A reply goes into the thread; GitLab turns a lone comment into a thread on its first reply.
      const n = await gitlab(token().value)(`/projects/${pid}/issues/${iid}/${thread ? `discussions/${thread}/notes` : 'notes'}`, { method: 'POST', body: { body: text } });
      resetData(); // the next refresh waits for GitLab's own answer instead of showing the old snapshot
      send(res, 200, { ok: true, id: n.id }); // the page reloads the comments to get GitLab's rendered HTML
    } catch (e) { send(res, 502, { error: e.message }); }
  },
  // The comment box's Preview: GitLab renders the markdown itself (with the issue's project for #refs and @mentions), so
  // it looks exactly like the posted comment. The page sanitises the HTML like any comment.
  'POST /api/markdown': async (req, res, body) => {
    const text = String(body.text ?? ''), project = String(body.project ?? '');
    if (text.length > 10000 || !/^[\w.-]+(\/[\w.-]+)+$/.test(project)) return send(res, 400, { error: 'Nothing to preview.' });
    try {
      const r = await gitlab(token().value)('/markdown', { method: 'POST', body: { text, gfm: true, project } });
      send(res, 200, { html: r.html });
    } catch (e) { send(res, 502, { error: e.message }); }
  },
  // Inbox: mark one To-Do (or all of them) done in GitLab — needs the api scope. The page hides the item at once; the
  // next sweep fetches the To-Do list again instead of waiting out its minute.
  'POST /api/todo/done': async (req, res, body) => {
    const id = Number(body.id);
    if (!body.all && !(Number.isInteger(id) && id > 0)) return send(res, 400, { error: 'Not a To-Do.' });
    try {
      await gitlab(token().value)(body.all ? '/todos/mark_as_done' : `/todos/${id}/mark_as_done`, { method: 'POST', body: {} });
      todoCache = { at: 0, p: null };
      send(res, 200, { ok: true });
    } catch (e) { send(res, 502, { error: e.message }); }
  },
  'POST /api/quit': async (req, res) => { send(res, 200, { ok: true }); setTimeout(() => process.exit(0), 100); },
};

const server = http.createServer(async (req, res) => {
  if (!LOCAL_HOSTS.includes(req.headers.host)) return send(res, 403, { error: 'Forbidden host' });
  const url = req.url.split('?')[0];
  if (['/', '/issues', '/runners', '/wiki'].includes(url) && req.method === 'GET') { // one page; the path picks Pipelines, My work, Runners or Wiki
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
// Opens the board as a normal tab in the default browser (was a separate Chrome/Edge --app window).
function openBrowser() {
  const url = `http://localhost:${PORT}`;
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', `start "" ${url}`]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: true }).unref();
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
