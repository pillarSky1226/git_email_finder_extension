const $ = (id) => document.getElementById(id);

/* Emails on these domains are saved automatically (Gmail + Outlook/Microsoft webmail). */
const WEBMAIL = /@(gmail\.com|googlemail\.com|outlook\.[a-z.]+|hotmail\.[a-z.]+|live\.[a-z.]+|msn\.com)$/i;
const CONCURRENCY = 3;   // profiles scanned at the same time
const API = 'https://api.github.com';

const RESERVED = new Set([
  'settings','notifications','explore','marketplace','pulls','issues','topics','trending',
  'sponsors','orgs','login','new','features','about','search','codespaces','collections',
  'events','apps','enterprise','pricing','security','join','organizations','sessions',
  'signup','readme','customer-stories','solutions','resources','github-copilot'
]);

let profiles = new Map();        // lowercase username -> profile state
let saved = [];
let selectedSaved = new Set();   // lowercase emails ticked in the saved list
let token = '';
let rate = null;                 // { limit, remaining, reset }
let running = false;
let cancel = false;

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  kids.forEach((k) => e.append(k));
  return e;
}

const headers = (t) => {
  const h = { Accept: 'application/vnd.github+json' };
  if (t) h.Authorization = 'Bearer ' + t;
  return h;
};

/* ---------- GitHub token ---------- */
const maskToken = (t) => (t.length > 8 ? t.slice(0, 4) + '…' + t.slice(-4) : '••••');

function tokenMsg(msg, isError = false) {
  $('tokenMsg').textContent = msg;
  $('tokenMsg').className = 'muted' + (isError ? ' error' : '');
}

function updateTokenUi() {
  $('tokenInfo').textContent = token
    ? `Current token: ${maskToken(token)}`
    : 'No token set (limit: 60 requests/hour).';
  $('saveToken').textContent = token ? 'Update token' : 'Save token';
  $('removeToken').disabled = !token;
  $('token').placeholder = token ? 'Paste a new token to replace the current one' : 'ghp_… or github_pat_…';
  updateApiLine();
}

function updateApiLine() {
  const parts = [token ? 'Token: ' + maskToken(token) : 'No token'];
  if (rate) parts.push(`requests left: ${rate.remaining}/${rate.limit}`);
  $('api').textContent = parts.join(' • ');
  $('api').className = 'muted';
}

// /rate_limit does not count against the limit.
async function checkToken(t) {
  const r = await fetch(API + '/rate_limit', { headers: headers(t) });
  if (r.status === 401) return { ok: false };
  if (!r.ok) throw new Error('GitHub API error ' + r.status);
  const c = (await r.json()).resources.core;
  return { ok: true, limit: c.limit, remaining: c.remaining, reset: c.reset };
}

async function fetchRate() {
  try {
    const res = await checkToken(token);
    if (!res.ok) {
      $('api').textContent = 'Saved token is invalid or expired – update it under "GitHub token".';
      $('api').className = 'muted error';
      return;
    }
    rate = { limit: res.limit, remaining: res.remaining, reset: res.reset };
    updateApiLine();
  } catch { /* offline – ignore */ }
}

$('saveToken').addEventListener('click', async () => {
  const t = $('token').value.trim();
  if (!t) { tokenMsg('Paste a token first.', true); return; }
  tokenMsg('Checking token…');
  try {
    const res = await checkToken(t);
    if (!res.ok) { tokenMsg('GitHub rejected this token – not saved.', true); return; }
    token = t;
    await chrome.storage.local.set({ token });
    $('token').value = '';
    rate = { limit: res.limit, remaining: res.remaining, reset: res.reset };
    updateTokenUi();
    tokenMsg(`Token saved – limit is ${res.limit} requests/hour.`);
  } catch (e) {
    tokenMsg('Could not check the token: ' + e.message, true);
  }
});

$('removeToken').addEventListener('click', async () => {
  token = '';
  await chrome.storage.local.remove('token');
  rate = null;
  updateTokenUi();
  tokenMsg('Token removed.');
  fetchRate();
});

/* ---------- open tabs -> github usernames ---------- */
function usernameFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'github.com') return null;
    const seg = u.pathname.split('/').filter(Boolean)[0];
    if (!seg || RESERVED.has(seg.toLowerCase())) return null;
    return seg;
  } catch { return null; }
}

function addProfile(key, user) {
  const name = el('input', { placeholder: 'Name to save (default: GitHub name)' });
  const status = el('div', { className: 'muted' });
  const results = el('div');
  const extras = el('div', { className: 'muted' });
  const card = el('section', {},
    el('div', { className: 'label', textContent: 'github.com/' + user }),
    el('label', {}, 'Profile name (saved to the file)', name),
    status, results, extras);
  $('profiles').append(card);
  profiles.set(key, { user, key, data: null, found: new Map(), state: 'idle',
    ui: { card, name, status, results, extras } });
}

async function syncTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://github.com/*' });
  const users = new Map();
  for (const t of tabs) {
    const u = usernameFromUrl(t.url);
    if (u && !users.has(u.toLowerCase())) users.set(u.toLowerCase(), u);
  }
  for (const [k, u] of users) if (!profiles.has(k)) addProfile(k, u);
  for (const [k, p] of profiles) {
    if (!users.has(k) && p.state !== 'running') { p.ui.card.remove(); profiles.delete(k); }
  }
  updateControls();
  updateSelectBar();
}

let syncTimer;
function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(syncTabs, 250); }
chrome.tabs.onUpdated.addListener((id, info) => { if (info.url || info.status === 'complete') scheduleSync(); });
chrome.tabs.onRemoved.addListener(scheduleSync);
chrome.tabs.onCreated.addListener(scheduleSync);

const visibleProfiles = () => [...profiles.values()].filter((p) => !p.hidden);

function updateControls() {
  const n = visibleProfiles().length;
  const cleared = profiles.size - n;
  $('current').textContent = n
    ? `${n} GitHub profile${n > 1 ? 's' : ''} open`
    : cleared ? 'Results cleared – open new GitHub profile pages…' : 'Open GitHub profile pages…';
  $('start').disabled = !running && n === 0;
}

/* ---------- GitHub API ---------- */
async function gh(path) {
  const r = await fetch(API + path, { headers: headers(token) });
  const lim = r.headers.get('x-ratelimit-limit');
  if (lim) {
    rate = { limit: +lim, remaining: +r.headers.get('x-ratelimit-remaining'), reset: +r.headers.get('x-ratelimit-reset') };
    updateApiLine();
  }
  if (r.status === 401) throw new Error('BAD_TOKEN');
  if ((r.status === 403 || r.status === 429) && r.headers.get('x-ratelimit-remaining') === '0') {
    throw new Error('RATE_LIMIT');
  }
  if (r.status === 404) return null;
  if (r.status === 409) return [];        // empty repository
  if (!r.ok) throw new Error('GitHub API error ' + r.status);
  return r.json();
}

function isRealEmail(email) {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e)) return false;
  if (e.includes('noreply')) return false;
  if (/\.(local|localdomain|lan|home|internal)$/.test(e)) return false;
  if (e.endsWith('@localhost')) return false;
  return true;
}

const isSaved = (key) => saved.some((s) => s.email.toLowerCase() === key);
const isAddable = (key, f) => !f.added && !isSaved(key);

/* ---------- search ---------- */
function setCardStatus(p, msg, isError = false) {
  p.ui.status.textContent = msg;
  p.ui.status.className = 'muted' + (isError ? ' error' : '');
}

function setStatus(msg, isError = false) {
  $('status').textContent = msg;
  $('status').className = 'muted' + (isError ? ' error' : '');
}

function addFound(p, email, source) {
  if (!isRealEmail(email)) return;
  const key = email.trim().toLowerCase();
  let f = p.found.get(key);
  if (!f) {
    f = { email: email.trim(), sources: new Set(), added: false, selected: false };
    p.found.set(key, f);
    // Gmail / Outlook: add automatically, unless that email is already saved.
    if (WEBMAIL.test(key) && !isSaved(key)) { f.added = true; saveEntry(p, f.email); }
  }
  f.sources.add(source);
  renderFound(p);
}

async function scan(p) {
  const user = p.user;
  p.found = new Map();
  p.hidden = false;
  p.state = 'running';
  p.ui.results.replaceChildren();
  try {
    setCardStatus(p, 'Loading profile…');
    const d = await gh(`/users/${encodeURIComponent(user)}`);
    if (!d) throw new Error('Profile not found');
    p.data = d;
    if (d.type !== 'User') { p.state = 'done'; setCardStatus(p, 'Not a user profile (organization) – skipped.'); return; }
    if (!p.ui.name.value) p.ui.name.value = d.name || '';
    renderExtras(p);
    if (d.email) addFound(p, d.email, 'public profile');

    setCardStatus(p, 'Loading repositories…');
    const repos = (await gh(`/users/${encodeURIComponent(user)}/repos?per_page=100&sort=pushed&type=owner`)) || [];
    repos.sort((a, b) => a.fork - b.fork);
    const all = $('all').checked;
    const list = all ? repos : repos.slice(0, 30);

    for (let i = 0; i < list.length; i++) {
      if (cancel) break;
      if (!all && p.found.size > 0) break;
      const r = list[i];
      setCardStatus(p, `Scanning ${i + 1}/${list.length}: ${r.name}`);
      const commits = await gh(
        `/repos/${encodeURIComponent(user)}/${encodeURIComponent(r.name)}/commits?author=${encodeURIComponent(user)}&per_page=30`
      );
      const me = user.toLowerCase();
      for (const c of commits || []) {
        if (c.author && c.author.login && c.author.login.toLowerCase() === me) addFound(p, c.commit.author.email, r.name);
        if (c.committer && c.committer.login && c.committer.login.toLowerCase() === me) addFound(p, c.commit.committer.email, r.name);
      }
    }
    setCardStatus(p, cancel ? 'Stopped.' : p.found.size ? `Done – ${p.found.size} email(s) found.` : 'Done – no public email found.');
    p.state = 'done';
  } catch (e) {
    p.state = 'error';
    if (e.message === 'RATE_LIMIT') {
      cancel = true;
      setCardStatus(p, 'GitHub rate limit reached.', true);
      if (token) {
        const t = rate && rate.reset ? new Date(rate.reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'later';
        setStatus(`Rate limit reached. It resets at ${t}.`, true);
      } else {
        setStatus('Rate limit reached. Add a GitHub token (see "GitHub token" below) to raise the limit to 5000/hour.', true);
        $('settings').open = true;
      }
    } else if (e.message === 'BAD_TOKEN') {
      cancel = true;
      setCardStatus(p, 'GitHub rejected the token.', true);
      setStatus('The saved GitHub token is invalid or expired. Update or remove it under "GitHub token".', true);
      $('settings').open = true;
    } else {
      setCardStatus(p, e.message, true);
    }
  }
}

async function runAll() {
  running = true; cancel = false;
  $('start').textContent = 'Stop';
  $('clearResults').disabled = true;
  setStatus('Scanning…');
  const queue = visibleProfiles();
  const worker = async () => { while (queue.length && !cancel) await scan(queue.shift()); };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  const total = visibleProfiles().reduce((n, p) => n + p.found.size, 0);
  if (!$('status').classList.contains('error')) {
    setStatus(cancel ? 'Stopped.' : `Finished – ${total} email(s) found, ${saved.length} saved in total.`);
  }
  running = false;
  $('start').textContent = 'Start';
  $('clearResults').disabled = false;
  await syncTabs();
}

/* ---------- found emails: rendering + selection ---------- */
function renderFound(p) {
  const box = p.ui.results;
  box.replaceChildren();
  if (p.hidden) { updateSelectBar(); return; }   // results cleared from view
  for (const [key, f] of p.found) {
    const addable = isAddable(key, f);
    if (!addable) f.selected = false;

    let lead;
    if (addable) {
      lead = el('input', { type: 'checkbox', checked: !!f.selected });
      lead.addEventListener('change', () => { f.selected = lead.checked; updateSelectBar(); });
    } else {
      lead = el('span', { className: 'spacer' });
    }

    let btn;
    if (f.added) btn = el('button', { className: 'btn-done', textContent: 'Added', disabled: true });
    else if (isSaved(key)) btn = el('button', { className: 'btn-red', textContent: 'Repeated', disabled: true });
    else btn = el('button', { textContent: 'Add', onclick: () => { f.added = true; f.selected = false; saveEntry(p, f.email); } });

    const info = el('div', { className: 'info' }, f.email,
      el('small', { textContent: 'from: ' + [...f.sources].slice(0, 3).join(', ') }));
    box.append(el('div', { className: 'item' }, lead, info, btn));
  }
  updateSelectBar();
}

function refreshAllFound() { for (const p of profiles.values()) renderFound(p); updateSelectBar(); }

function updateSelectBar() {
  let addable = 0, sel = 0;
  for (const p of profiles.values()) {
    if (p.hidden) continue;
    for (const [k, f] of p.found) if (isAddable(k, f)) { addable++; if (f.selected) sel++; }
  }
  $('selectBar').hidden = addable === 0;
  $('selAll').checked = addable > 0 && sel === addable;
  $('selAll').indeterminate = sel > 0 && sel < addable;
  $('addSel').textContent = `Add selected (${sel})`;
  $('addSel').disabled = sel === 0;
}

$('selAll').addEventListener('change', () => {
  const on = $('selAll').checked;
  for (const p of profiles.values()) {
    if (p.hidden) continue;
    for (const [k, f] of p.found) if (isAddable(k, f)) f.selected = on;
  }
  refreshAllFound();
});

$('addSel').addEventListener('click', () => {
  let n = 0;
  for (const p of profiles.values()) {
    if (p.hidden) continue;
    for (const [k, f] of p.found) {
      if (f.selected && isAddable(k, f)) { f.added = true; f.selected = false; saveEntry(p, f.email, true); n++; }
    }
  }
  persist();
  setStatus(`${n} email(s) added to the saved list.`);
});

function renderExtras(p) {
  const d = p.data, parts = [];
  if (d.blog) parts.push('Website: ' + d.blog);
  if (d.twitter_username) parts.push('X/Twitter: @' + d.twitter_username);
  if (d.company) parts.push('Company: ' + d.company);
  if (d.location) parts.push('Location: ' + d.location);
  p.ui.extras.textContent = parts.join('  •  ');
}

/* ---------- saved list ---------- */
function renderSaved() {
  $('count').textContent = saved.length;
  const existing = new Set(saved.map((s) => s.email.toLowerCase()));
  selectedSaved = new Set([...selectedSaved].filter((k) => existing.has(k)));

  const box = $('saved');
  box.replaceChildren();
  saved.forEach((s, i) => {
    const key = s.email.toLowerCase();
    const cb = el('input', { type: 'checkbox', checked: selectedSaved.has(key) });
    cb.addEventListener('change', () => {
      if (cb.checked) selectedSaved.add(key); else selectedSaved.delete(key);
      updateSavedControls();
    });
    const nameInput = el('input', { value: s.name });
    nameInput.addEventListener('change', () => {
      s.name = nameInput.value.trim() || s.name;
      chrome.storage.local.set({ saved });
    });
    const info = el('div', { className: 'info' }, nameInput, el('small', { textContent: s.email }));
    const del = el('button', { className: 'secondary', textContent: '✕', onclick: () => removeSaved(i) });
    box.append(el('div', { className: 'item' }, cb, info, del));
  });
  updateSavedControls();
}

function updateSavedControls() {
  const n = selectedSaved.size;
  $('savedAll').checked = saved.length > 0 && n === saved.length;
  $('savedAll').indeterminate = n > 0 && n < saved.length;
  $('download').textContent = n ? `Download selected (${n}) .xls` : `Download all (${saved.length}) .xls`;
}

$('savedAll').addEventListener('change', () => {
  selectedSaved = $('savedAll').checked ? new Set(saved.map((s) => s.email.toLowerCase())) : new Set();
  renderSaved();
});

function persist() {
  chrome.storage.local.set({ saved });
  renderSaved();
  refreshAllFound();
}

function saveEntry(p, email, silent = false) {
  const d = p.data;
  saved.push({
    name: p.ui.name.value.trim() || (d && d.name) || p.user,
    email,
    url: 'https://github.com/' + p.user,
    website: (d && d.blog) || '',
    twitter: d && d.twitter_username ? 'https://x.com/' + d.twitter_username : ''
  });
  if (!silent) persist();
}

function removeSaved(i) { saved.splice(i, 1); persist(); }

/* ---------- .xls export ---------- */
function cell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = "'" + s;   // avoid spreadsheet formula injection
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function downloadXls() {
  const list = selectedSaved.size ? saved.filter((s) => selectedSaved.has(s.email.toLowerCase())) : saved;
  if (!list.length) { setStatus('Nothing saved yet.', true); return; }
  const head = ['Name', 'Email', 'GitHub URL', 'Website', 'X/Twitter'];
  const rows = list.map((s) => [s.name, s.email, s.url, s.website, s.twitter]);
  const table = '<table border="1"><tr>' + head.map((h) => `<th>${h}</th>`).join('') + '</tr>' +
    rows.map((r) => '<tr>' + r.map((c) => `<td>${cell(c)}</td>`).join('') + '</tr>').join('') + '</table>';
  const html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" ' +
    'xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">' +
    '<head><meta charset="UTF-8"></head><body>' + table + '</body></html>';
  const blob = new Blob(['\ufeff', html], { type: 'application/vnd.ms-excel' });
  const a = el('a', { href: URL.createObjectURL(blob), download: 'github-contacts.xls' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- init ---------- */
$('start').addEventListener('click', () => { if (running) cancel = true; else if (visibleProfiles().length) runAll(); });
$('download').addEventListener('click', downloadXls);
/* Clear removes the profile cards and their results from the screen. The saved list and the
   token are kept, so duplicate detection ("Repeated") keeps working. Cleared profiles are not
   scanned again and do not come back unless their tab is closed and opened again. */
$('clearResults').addEventListener('click', () => {
  if (running) return;
  for (const p of profiles.values()) {
    p.hidden = true;
    p.ui.card.hidden = true;
    p.ui.results.replaceChildren();
    p.ui.extras.textContent = '';
    setCardStatus(p, '');
  }
  updateControls();
  updateSelectBar();
  setStatus('Search results cleared. Saved list is kept.');
});
$('clear').addEventListener('click', () => {
  if (saved.length && confirm('Remove all saved contacts?')) { saved = []; selectedSaved = new Set(); persist(); }
});

(async () => {
  const data = await chrome.storage.local.get(['saved', 'token']);
  saved = data.saved || [];
  token = data.token || '';
  renderSaved();
  updateTokenUi();
  fetchRate();
  syncTabs();
})();
