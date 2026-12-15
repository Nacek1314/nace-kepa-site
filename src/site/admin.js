// nacekepa.work admin dashboard.
// Edits src/data/projects.json, src/data/news.json and the files under public/models/ and public/news/
// by committing straight to GitHub
// (Git Data API) with a fine-grained token that lives only in this browser. GitHub Pages rebuilds on push.
import { mount as mountViewer, loadObject, FORMATS, THREE } from './viewer.js';
import { flatten, simplify, encode } from './nkm.js';

const OWNER = 'Nacek1314';
const REPO = 'nace-kepa-site';
const BRANCH = 'main';
const DATA_PATH = 'src/data/projects.json';
const NEWS_PATH = 'src/data/news.json';
const SETTINGS_PATH = 'src/data/settings.json'; // pricing, print parameters, promotion, gift cards, FAQ, links (Settings tab, 2026-11-02)
const PUBLIC_DIR = 'public/';
const MAX_MODEL = 50 * 1024 * 1024;
const MAX_PHOTO_EDGE = 2000;
const CATEGORIES = ['CAD', 'Mechanical', 'IoT', 'Embedded'];
const DRAWINGS = Object.keys(window.NK_DRAWINGS || {});
const VAULT_KEY = 'nk-admin-vault';      // GitHub token, AES-GCM encrypted with your admin PIN
const LOCK_AFTER_MS = 15 * 60 * 1000;     // lock the dashboard after 15 minutes without activity
const PREVIEW_TRIANGLES = 150000;         // published 3D previews are simplified to at most this
for (const k of ['nk-admin-token']) { try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch {} } // old plain-text storage

const root = document.getElementById('admin');
const S = {
  token: null, user: null,
  headSha: null, dataSha: null,
  projects: [], savedJson: '',
  news: [], savedNews: '[]\n', newsSha: null, selNews: null,
  settings: null, savedSettings: '', settingsSha: null,
  tab: 'overview', // the dashboard opens on the Overview tab (2026-11-02)
  sel: null, query: '',
  uploads: new Map(),   // repoPath -> File|Blob
  deletes: new Set(),   // repoPath of committed files to remove
  busy: '', error: '', notice: '',
  deploy: null,         // { sha, status, conclusion, url }
  confirmDelete: false,
};
let viewer = null;

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const slugify = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project';
const fmtMB = (n) => n < 1048576 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
const sitePath = (repoPath) => repoPath.replace(/^public\//, '');
const repoPath = (site) => PUBLIC_DIR + String(site).replace(/^\/+/, '');
const isNews = () => S.tab === 'news';
const isTodo = () => S.tab === 'todo';
const cur = () => isNews() ? (S.news.find((n) => n.slug === S.selNews) || null) : (S.projects.find((p) => p.slug === S.sel) || null);
const projectsChanged = () => JSON.stringify(S.projects, null, 2) + '\n' !== S.savedJson;
const newsChanged = () => JSON.stringify(S.news, null, 2) + '\n' !== S.savedNews;
const settingsChanged = () => !!S.settings && JSON.stringify(S.settings, null, 2) + '\n' !== S.savedSettings;
const dirty = () => projectsChanged() || newsChanged() || settingsChanged() || S.uploads.size > 0 || S.deletes.size > 0;
const changeCount = () => S.uploads.size + S.deletes.size + (projectsChanged() ? 1 : 0) + (newsChanged() ? 1 : 0) + (settingsChanged() ? 1 : 0);
const today = () => new Date().toISOString().slice(0, 10);
const sortNews = (list) => list.slice().sort((x, y) => (y.pinned ? 1 : 0) - (x.pinned ? 1 : 0) || String(y.date).localeCompare(String(x.date)));

// ---------- token vault (PBKDF2 → AES-GCM; the PIN never leaves the browser) ----------
const enc = new TextEncoder();
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function pinKey(pin, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function sealToken(tok, pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pinKey(pin, salt), enc.encode(tok)));
  try { localStorage.setItem(VAULT_KEY, JSON.stringify({ v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct), user: S.user })); } catch {}
}
async function openVault(pin) {
  const v = vault();
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv) }, await pinKey(pin, unb64(v.salt)), unb64(v.ct));
  return new TextDecoder().decode(pt);
}
function vault() { try { return JSON.parse(localStorage.getItem(VAULT_KEY) || 'null'); } catch { return null; } }
function clearToken() { try { localStorage.removeItem(VAULT_KEY); } catch {} }

// ---------- auto-lock ----------
let lastActive = Date.now();
['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => window.addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true }));
setInterval(() => {
  if (S.user && !S.locked && !S.busy && Date.now() - lastActive > LOCK_AFTER_MS) lock('Locked after 15 minutes without activity.');
}, 15000);
document.addEventListener('visibilitychange', () => { if (document.hidden) lastActive = Math.min(lastActive, Date.now()); });
function lock(msg) {
  S.token = null; S.locked = true; S.error = ''; S.notice = msg || '';
  render();
}

async function gh(path, opts = {}) {
  const r = await fetch('https://api.github.com' + path, {
    ...opts,
    cache: 'no-store',
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: 'Bearer ' + S.token,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!r.ok) {
    let msg = '';
    try { msg = (await r.json()).message || ''; } catch {}
    const e = new Error(msg || 'HTTP ' + r.status);
    e.status = r.status;
    throw e;
  }
  return r.status === 204 ? null : r.json();
}
const repo = (p) => `/repos/${OWNER}/${REPO}${p}`;

function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function fileToB64(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(file);
  });
}

// Every photo is re-drawn: resized to at most 2000 px, stripped of camera metadata (GPS etc.) and
// watermarked with the NK mark + nacekepa.work. Only this copy is published; the original stays on your device.
async function preparePhoto(file) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) throw new Error(`“${file.name}” isn’t a JPG, PNG or WebP photo.`);
  const img = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!img) throw new Error(`“${file.name}” couldn’t be opened as an image.`);
  const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  watermark(ctx, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
  if (!blob) throw new Error(`“${file.name}” couldn’t be converted.`);
  return new File([blob], 'photo.jpg', { type: 'image/jpeg' });
}

function watermark(ctx, w, h) {
  const u = Math.max(w, h) / 100; // 1% of the long edge
  // 1. A faint diagonal repeat across the whole photo, so a crop can't remove it.
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.rotate(-Math.PI / 7);
  ctx.font = `600 ${Math.round(u * 2.2)}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.fillStyle = 'rgba(255,255,255,0.13)';
  ctx.strokeStyle = 'rgba(0,0,0,0.07)';
  ctx.lineWidth = Math.max(1, u * 0.08);
  const step = u * 22, span = Math.hypot(w, h);
  for (let y = -span; y < span; y += u * 9) {
    for (let x = -span + ((y / (u * 9)) % 2) * step / 2; x < span; x += step) {
      ctx.strokeText('NACEKEPA.WORK', x, y);
      ctx.fillText('NACEKEPA.WORK', x, y);
    }
  }
  ctx.restore();
  // 2. A solid corner mark: the NK monogram + wordmark on a paper plate.
  const s = Math.round(u * 5.2), pad = Math.round(u * 1.6), text = 'nacekepa.work';
  ctx.font = `800 ${Math.round(s * 0.5)}px "Schibsted Grotesk", Arial, sans-serif`;
  const tw = ctx.measureText(text).width;
  const bw = s + u * 1.2 + tw + u * 2.4, bh = s + u * 1.6;
  const bx = w - bw - pad, by = h - bh - pad;
  ctx.fillStyle = 'rgba(250,251,248,0.92)';
  ctx.fillRect(bx, by, bw, bh);
  const mx = bx + u * 0.8, my = by + u * 0.8, k = s / 64;
  ctx.save(); ctx.translate(mx, my); ctx.scale(k, k);
  ctx.fillStyle = '#fafbf8'; ctx.fillRect(3, 3, 58, 58);
  ctx.strokeStyle = '#1a1c1e'; ctx.lineWidth = 3.5; ctx.strokeRect(3, 3, 58, 58);
  ctx.lineWidth = 5; ctx.lineJoin = 'miter'; ctx.lineCap = 'butt';
  ctx.beginPath(); ctx.moveTo(14, 48); ctx.lineTo(14, 16); ctx.lineTo(30, 48); ctx.lineTo(30, 16);
  ctx.moveTo(38, 16); ctx.lineTo(38, 48); ctx.moveTo(38, 32); ctx.lineTo(52, 16); ctx.moveTo(38, 32); ctx.lineTo(52, 48); ctx.stroke();
  ctx.fillStyle = '#b52b16'; ctx.fillRect(53, 40, 6, 6);
  ctx.restore();
  ctx.fillStyle = '#1a1c1e';
  ctx.textBaseline = 'middle';
  ctx.fillText('nacekepa', mx + s + u * 1.2, by + bh / 2);
  const w1 = ctx.measureText('nacekepa').width;
  ctx.fillStyle = '#b52b16';
  ctx.fillText('.work', mx + s + u * 1.2 + w1, by + bh / 2);
}

// Turn an uploaded CAD export into the published preview: one simplified, quantised, scrambled NKM mesh.
async function makePreview(file, ext) {
  const obj = await loadObject(await file.arrayBuffer(), ext);
  if (ext === 'stl' || ext === '3mf') obj.rotation.x = -Math.PI / 2; // CAD is Z-up; store Y-up
  const holder = new THREE.Group();
  holder.add(obj);
  const soup = flatten(holder);
  if (!soup.length) throw new Error(`“${file.name}” contains no surfaces.`);
  const out = simplify(soup, PREVIEW_TRIANGLES);
  const blob = encode(out);
  return { file: new File([blob], 'model.nkm', { type: 'application/octet-stream' }), original: out.original, triangles: out.indices.length / 3 };
}

function blankProject() {
  let base = 'new-project', slug = base, n = 2;
  while (S.projects.some((p) => p.slug === slug)) slug = base + '-' + n++;
  return {
    slug, _new: true,
    title: { en: '', sl: '' }, year: new Date().getFullYear(), category: 'CAD',
    description: { en: '', sl: '' }, details: { en: '', sl: '' }, materials: '',
    drawing: '', featured: false, hidden: false, model: null, photos: [],
  };
}

function blankNews() {
  let base = 'news-' + today(), slug = base, n = 2;
  while (S.news.some((p) => p.slug === slug)) slug = base + '-' + n++;
  return { slug, _new: true, date: today(), title: { en: '', sl: '' }, summary: { en: '', sl: '' }, body: { en: '', sl: '' }, photos: [], pinned: false, hidden: false };
}

function stageDelete(site) {
  const rp = repoPath(site);
  if (S.uploads.has(rp)) S.uploads.delete(rp); // uploaded in this session, never committed
  else S.deletes.add(rp);
}

function previewUrl(site) {
  const rp = repoPath(site);
  const f = S.uploads.get(rp);
  if (f) {
    f._url ||= URL.createObjectURL(f);
    return f._url;
  }
  return '/' + site.split('/').map(encodeURIComponent).join('/');
}

// ---------- data ----------
async function signIn(tok, pin) {
  S.token = tok.trim();
  S.busy = 'Checking access…'; S.error = ''; render();
  try {
    const [user, r] = await Promise.all([gh('/user'), gh(repo(''))]);
    if (!r.permissions || !r.permissions.push) throw new Error(`This token can read ${OWNER}/${REPO} but not write to it. Give it “Contents: Read and write”.`);
    S.user = user.login;
    if (pin) await sealToken(S.token, pin);
    S.locked = false;
    if (S.projects.length && S.headSha) { S.busy = ''; render(); } else await load();
  } catch (e) {
    S.token = null;
    S.busy = '';
    if (e.status === 401) clearToken();
    S.error = e.status === 401 ? 'GitHub rejected this token. Check it was copied whole and hasn’t expired.'
      : e.status === 404 ? `This token can’t see ${OWNER}/${REPO}. Under “Repository access”, select that repository.`
      : e.message;
    render();
  }
}

async function getNews(ref) {
  try { return await gh(repo(`/contents/${NEWS_PATH}?ref=${ref}`)); }
  catch (e) { if (e.status === 404) return null; throw e; }
}
async function getSettings(ref) {
  try { return await gh(repo(`/contents/${SETTINGS_PATH}?ref=${ref}`)); }
  catch (e) { if (e.status === 404) return null; throw e; }
}

async function load() {
  S.busy = 'Loading projects and news…'; render();
  const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
  const [file, news, sf] = await Promise.all([gh(repo(`/contents/${DATA_PATH}?ref=${ref.object.sha}`)), getNews(ref.object.sha), getSettings(ref.object.sha)]);
  S.headSha = ref.object.sha;
  S.dataSha = file.sha;
  S.newsSha = news ? news.sha : null;
  S.settingsSha = sf ? sf.sha : null;
  S.settings = stNormal(sf ? JSON.parse(b64ToUtf8(sf.content)) : {});
  S.savedSettings = sf ? JSON.stringify(S.settings, null, 2) + '\n' : '';
  S.projects = JSON.parse(b64ToUtf8(file.content));
  S.savedJson = JSON.stringify(S.projects, null, 2) + '\n';
  S.news = news ? JSON.parse(b64ToUtf8(news.content)) : [];
  S.savedNews = JSON.stringify(S.news, null, 2) + '\n';
  if (!S.news.some((n) => n.slug === S.selNews)) S.selNews = sortNews(S.news)[0]?.slug || null;
  S.uploads.clear(); S.deletes.clear();
  if (!S.projects.some((p) => p.slug === S.sel)) S.sel = S.projects[0]?.slug || null;
  S.busy = ''; S.error = '';
  render();
}

function validate() {
  const slugs = new Set();
  for (const p of S.projects) {
    if (!p.title.en.trim()) return `“${p.slug}” needs an English title.`;
    if (!/^[a-z0-9-]+$/.test(p.slug)) return `“${p.slug}” has an invalid URL name. Use lowercase letters, numbers and dashes.`;
    if (slugs.has(p.slug)) return `Two projects use the URL name “${p.slug}”.`;
    slugs.add(p.slug);
    if (!CATEGORIES.includes(p.category)) return `“${p.title.en}” has an unknown category.`;
    if (!(+p.year >= 1990 && +p.year <= 2100)) return `“${p.title.en}” needs a year like 2026.`;
  }
  const ns = new Set();
  for (const n of S.news) {
    if (!n.title.en.trim()) return `A news post (${n.date}) needs an English title.`;
    if (!/^[a-z0-9-]+$/.test(n.slug)) return `News “${n.title.en}” has an invalid URL name.`;
    if (ns.has(n.slug)) return `Two news posts use the URL name “${n.slug}”.`;
    ns.add(n.slug);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(n.date)) return `News “${n.title.en}” needs a date.`;
  }
  return '';
}

async function publish() {
  const problem = validate();
  if (problem) { S.error = problem; render(); return; }
  S.error = ''; S.notice = '';
  try {
    S.busy = 'Checking for changes made elsewhere…'; render();
    const ref = await gh(repo(`/git/ref/heads/${BRANCH}`));
    const head = ref.object.sha;
    if (head !== S.headSha) {
      const [f, nf, sf2] = await Promise.all([gh(repo(`/contents/${DATA_PATH}?ref=${head}`)), getNews(head), getSettings(head)]);
      if (f.sha !== S.dataSha || (nf ? nf.sha : null) !== S.newsSha || (sf2 ? sf2.sha : null) !== S.settingsSha) throw new Error('Projects, news or settings were changed somewhere else since you opened the dashboard. Copy anything you need, then press “Reload”.');
    }
    const base = await gh(repo(`/git/commits/${head}`));
    const clean = S.projects.map(({ _new, _slugTouched, ...p }) => (p.model ? { ...p, model: { file: p.model.file, format: p.model.format, size: p.model.size, triangles: p.model.triangles } } : p));
    const json = JSON.stringify(clean, null, 2) + '\n';
    const cleanNews = sortNews(S.news).map(({ _new, _slugTouched, ...n }) => n);
    const newsJson = JSON.stringify(cleanNews, null, 2) + '\n';
    const tree = [];
    if (projectsChanged()) tree.push({ path: DATA_PATH, mode: '100644', type: 'blob', content: json });
    if (newsChanged()) tree.push({ path: NEWS_PATH, mode: '100644', type: 'blob', content: newsJson });
    const settingsJson = S.settings ? JSON.stringify(stClean(S.settings), null, 2) + '\n' : '';
    if (settingsChanged()) tree.push({ path: SETTINGS_PATH, mode: '100644', type: 'blob', content: settingsJson });

    let i = 0;
    for (const [path, file] of S.uploads) {
      i++;
      S.busy = `Uploading ${i}/${S.uploads.size}: ${path.split('/').pop()} (${fmtMB(file.size)})…`; render();
      const blob = await gh(repo('/git/blobs'), { method: 'POST', body: JSON.stringify({ content: await fileToB64(file), encoding: 'base64' }) });
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    for (const path of S.deletes) tree.push({ path, mode: '100644', type: 'blob', sha: null });

    S.busy = 'Committing…'; render();
    const t = await gh(repo('/git/trees'), { method: 'POST', body: JSON.stringify({ base_tree: base.tree.sha, tree }) });
    const summary = summarize();
    const commit = await gh(repo('/git/commits'), { method: 'POST', body: JSON.stringify({ message: `admin: ${summary}\n\nPublished from the nacekepa.work dashboard.`, tree: t.sha, parents: [head] }) });
    await gh(repo(`/git/refs/heads/${BRANCH}`), { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });

    S.projects = clean;
    S.savedJson = json;
    S.news = cleanNews;
    S.savedNews = newsJson;
    S.headSha = commit.sha;
    if (S.settings) { S.settings = stNormal(stClean(S.settings)); S.savedSettings = JSON.stringify(S.settings, null, 2) + '\n'; }
    const [df, nf, sf3] = await Promise.all([gh(repo(`/contents/${DATA_PATH}?ref=${commit.sha}`)), getNews(commit.sha), getSettings(commit.sha)]);
    S.dataSha = df.sha;
    S.newsSha = nf ? nf.sha : null;
    S.settingsSha = sf3 ? sf3.sha : null;
    S.uploads.forEach((f) => f._url && URL.revokeObjectURL(f._url));
    S.uploads.clear(); S.deletes.clear();
    S.busy = '';
    S.notice = 'Published. The site is rebuilding.';
    S.deploy = { sha: commit.sha, status: 'queued' };
    render();
    watchDeploy(commit.sha);
  } catch (e) {
    S.busy = '';
    S.error = e.status === 403
      ? 'Your GitHub token can read the repository but isn’t allowed to save to it. On GitHub open Settings → Developer settings → Fine-grained tokens → your token → Edit, set Repository permissions → Contents to “Read and write”, press Update, then press Publish again (nothing is lost).'
      : e.status === 409 || e.status === 422 ? 'GitHub refused the commit (' + e.message + '). Press “Reload” and try again.' : e.message;
    render();
  }
}

function summarize() {
  const before = JSON.parse(S.savedJson || '[]');
  const bs = new Set(before.map((p) => p.slug));
  const as = new Set(S.projects.map((p) => p.slug));
  const added = S.projects.filter((p) => !bs.has(p.slug)).map((p) => p.title.en || p.slug);
  const removed = before.filter((p) => !as.has(p.slug)).map((p) => p.title.en || p.slug);
  const parts = [];
  if (added.length) parts.push('add ' + added.join(', '));
  if (removed.length) parts.push('remove ' + removed.join(', '));
  if (!added.length && !removed.length && arOrderChanged()) parts.push('reorder projects');
  const before2 = JSON.parse(S.savedNews || '[]');
  const nb = new Set(before2.map((n) => n.slug));
  const addedNews = S.news.filter((n) => !nb.has(n.slug)).map((n) => n.title.en || n.slug);
  if (addedNews.length) parts.push('news: ' + addedNews.join(', '));
  else if (newsChanged()) parts.push('update news');
  if (settingsChanged()) parts.push('settings');
  const models = [...S.uploads.keys()].filter((p) => p.endsWith('.nkm')).length;
  const photos = S.uploads.size - models;
  if (models) parts.push(models + ' model' + (models > 1 ? 's' : ''));
  if (photos) parts.push(photos + ' photo' + (photos > 1 ? 's' : ''));
  if (!parts.length) parts.push(projectsChanged() ? 'update projects' : 'update');
  return parts.join('; ').slice(0, 120);
}

async function watchDeploy(sha) {
  for (let n = 0; n < 60 && S.deploy && S.deploy.sha === sha; n++) {
    await new Promise((r) => setTimeout(r, n === 0 ? 4000 : 6000));
    try {
      const r = await gh(repo(`/actions/runs?head_sha=${sha}&per_page=1`));
      const run = r.workflow_runs && r.workflow_runs[0];
      if (run) {
        S.deploy = { sha, status: run.status, conclusion: run.conclusion, url: run.html_url };
        render();
        if (run.status === 'completed') return;
      }
    } catch (e) {
      if (e.status === 403 || e.status === 404) { S.deploy = { sha, status: 'unknown' }; render(); return; }
    }
  }
}


// ---------- Settings tab (2026-11-02): src/data/settings.json — prices, print parameters, promotion, gift cards, FAQ, links ----------
// The site reads this file at build time (window.NK_SETTINGS): the price list and quote estimate on #services, the promo
// banner, the gift cards page, the FAQ and the Part studio's time / material / price estimate. Empty numbers hide the
// matching feature on the site. Self-contained: remove SETTINGS_PATH, the settings fields in S, settingsChanged(), the
// getSettings() calls in load() / publish(), stNormal() … stAct(), the Settings tab button, the isSet() lines in
// listView() / editorView() and the data-set* lines in the input / change / click handlers, plus the .st-* rules in admin.css.
const isSet = () => S.tab === 'settings';
const ST_SECTIONS = [['pricing', 'Prices'], ['printing', 'Print parameters'], ['services', 'Services'], ['promo', 'Promotion'], ['gift', 'Gift cards'], ['faq', 'FAQ'], ['links', 'Links']];
const ST_SVC = [['cad', 'S-01 · 3D design & CAD'], ['print', 'S-02 · 3D printing & prototyping'], ['iot', 'S-03 · Embedded systems & IoT'], ['build', 'S-04 · Full custom builds']]; // = SERVICES[].key in content.js
const ST_MAT_KEYS = ['pla', 'petg', 'tpu', 'abs', 'asa', 'pa', 'pacf', 'pc']; // = MP_MATS ids in app.js (the order form's material list)
function stNormal(o) { // fills in every branch the form shows, so inputs always have something to bind to
  o = o && typeof o === 'object' ? o : {};
  const txt = (v) => ({ en: (v && v.en) || '', sl: (v && v.sl) || '' });
  const pr = o.pricing || {}, pp = pr.print || {};
  o.pricing = { currency: 'EUR', vatNote: txt(pr.vatNote), hourly: Object.assign({ cad: '', iot: '', build: '', post: '' }, pr.hourly || {}), minHours: pr.minHours ?? '', buildNote: txt(pr.buildNote),
    print: { machineHour: pp.machineHour ?? '', setup: pp.setup ?? '', minPart: pp.minPart ?? '', minOrder: pp.minOrder ?? '', rushPct: pp.rushPct ?? '', materials: Array.isArray(pp.materials) ? pp.materials.map((m) => ({ key: m.key || '', name: m.name || '', perGram: m.perGram ?? '', density: m.density ?? '' })) : [] } };
  const pt = o.printing || {};
  o.printing = { layer: pt.layer ?? '', infill: pt.infill ?? '', walls: pt.walls ?? '', lineWidth: pt.lineWidth ?? '', rateCm3h: pt.rateCm3h ?? '' };
  const pm = o.promo || {};
  o.promo = { title: txt(pm.title), text: txt(pm.text), pct: pm.pct ?? '', scope: pm.scope || 'first', until: pm.until || '', code: pm.code || '' };
  const g = o.gift || {};
  o.gift = { amounts: Array.isArray(g.amounts) ? g.amounts : [], min: g.min ?? '', validMonths: g.validMonths ?? '', note: txt(g.note) };
  o.faq = Array.isArray(o.faq) ? o.faq.map((f) => ({ q: txt(f.q), a: txt(f.a) })) : [];
  o.links = { gbp: (o.links && o.links.gbp) || '' };
  const lines = (v) => (Array.isArray(v) ? v.join('\n') : typeof v === 'string' ? v : '');
  const sv = o.services && typeof o.services === 'object' ? o.services : {};
  o.services = {}; ST_SVC.forEach(([k]) => { const x = sv[k] || {}; o.services[k] = { time: txt(x.time), need: { en: lines(x.need && x.need.en), sl: lines(x.need && x.need.sl) }, get: { en: lines(x.get && x.get.en), sl: lines(x.get && x.get.sl) } }; });
  return o;
}
function stClean(o) { // what gets written: numbers as numbers, empty strings dropped, empty rows dropped
  const num = (v) => { const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) ? n : undefined; };
  const txt = (v) => (v.en || v.sl ? { en: v.en, sl: v.sl } : undefined);
  const pr = o.pricing, pp = pr.print;
  const out = {
    pricing: { currency: 'EUR', vatNote: txt(pr.vatNote), hourly: { cad: num(pr.hourly.cad), iot: num(pr.hourly.iot), build: num(pr.hourly.build), post: num(pr.hourly.post) }, minHours: num(pr.minHours), buildNote: txt(pr.buildNote),
      print: { machineHour: num(pp.machineHour), setup: num(pp.setup), minPart: num(pp.minPart), minOrder: num(pp.minOrder), rushPct: num(pp.rushPct),
        materials: pp.materials.filter((m) => m.name.trim() && num(m.perGram) > 0).map((m) => ({ key: m.key || m.name.toLowerCase().replace(/[^a-z0-9]+/g, ''), name: m.name.trim(), perGram: num(m.perGram), density: num(m.density) })) } },
    printing: { layer: num(o.printing.layer), infill: num(o.printing.infill), walls: num(o.printing.walls), lineWidth: num(o.printing.lineWidth), rateCm3h: num(o.printing.rateCm3h) },
    promo: { title: txt(o.promo.title), text: txt(o.promo.text), pct: num(o.promo.pct), scope: o.promo.scope, until: o.promo.until || undefined, code: o.promo.code || undefined },
    gift: { amounts: o.gift.amounts.map(num).filter((n) => n > 0), min: num(o.gift.min), validMonths: num(o.gift.validMonths), note: txt(o.gift.note) },
    faq: o.faq.filter((f) => f.q.en.trim() || f.q.sl.trim()).map((f) => ({ q: { en: f.q.en.trim(), sl: f.q.sl.trim() }, a: { en: f.a.en.trim(), sl: f.a.sl.trim() } })),
    links: { gbp: o.links.gbp.trim() },
    services: {}
  };
  const list = (v) => { const a = String(v || '').split('\n').map((l) => l.trim()).filter(Boolean); return a.length ? a : undefined; };
  ST_SVC.forEach(([k]) => { const x = o.services[k]; const e = { time: txt(x.time), need: list(x.need.en) || list(x.need.sl) ? { en: list(x.need.en), sl: list(x.need.sl) } : undefined, get: list(x.get.en) || list(x.get.sl) ? { en: list(x.get.en), sl: list(x.get.sl) } : undefined }; if (e.time || e.need || e.get) out.services[k] = e; });
  if (!Object.keys(out.services).length) delete out.services;
  return JSON.parse(JSON.stringify(out)); // drops the undefined keys
}
function stGet(path) { return path.split('.').reduce((a, k) => (a == null ? a : a[k]), S.settings); }
function stSetVal(path, v) { const ks = path.split('.'), last = ks.pop(); const o = ks.reduce((a, k) => (a[k] ??= /^\d+$/.test(k) ? [] : {}), S.settings); o[last] = v; }
function stNum(path, label, hint, attrs = 'step="any" min="0"') { return fld('set-' + path.replace(/\./g, '-'), label, `<input class="nk-input" id="set-${path.replace(/\./g, '-')}" data-set="${path}" data-set-t="num" type="number" inputmode="decimal" ${attrs} value="${esc(stGet(path) ?? '')}">`, hint); }
function stTxt(path, label, hint, attrs = '') { return fld('set-' + path.replace(/\./g, '-'), label, `<input class="nk-input" id="set-${path.replace(/\./g, '-')}" data-set="${path}" ${attrs} value="${esc(stGet(path) ?? '')}">`, hint); }
function stArea(path, label, hint) { return fld('set-' + path.replace(/\./g, '-'), label, `<textarea class="nk-input" id="set-${path.replace(/\./g, '-')}" data-set="${path}" rows="2">${esc(stGet(path) ?? '')}</textarea>`, hint, true); }
function stListView() {
  return `<div class="ad-list">${tabsView()}
    <p class="ad-small st-intro">Numbers and texts the site reads at build time. Empty = that feature stays hidden on the site. Press <b>Publish</b> when done.</p>
    <ol class="ad-items st-nav">${ST_SECTIONS.map(([id, label]) => `<li class="ad-item"><a class="ad-item__main st-nav__a" href="#st-${id}"><span class="ad-item__t">${label}</span><span class="ad-item__m">${stSummary(id)}</span></a></li>`).join('')}</ol>
  </div>`;
}
function stSummary(id) {
  const o = S.settings; if (!o) return '';
  if (id === 'pricing') { const h = o.pricing.hourly; const n = ['cad', 'iot', 'build'].filter((k) => +h[k] > 0).length; return `${n} hourly rate${n === 1 ? '' : 's'} · ${o.pricing.print.materials.filter((m) => +m.perGram > 0).length} materials`; }
  if (id === 'printing') return +o.printing.rateCm3h > 0 ? `${o.printing.layer || '?'} mm · ${o.printing.infill || '?'} % · ${o.printing.rateCm3h} cm³/h` : 'not set — no time estimate';
  if (id === 'promo') return +o.promo.pct > 0 && (o.promo.title.en || o.promo.title.sl) ? `−${o.promo.pct} %${o.promo.until ? ' until ' + o.promo.until : ''}` : 'none';
  if (id === 'gift') return o.gift.amounts.length ? o.gift.amounts.join(' / ') + ' €' : 'off';
  if (id === 'faq') return o.faq.length ? `${o.faq.length} question${o.faq.length === 1 ? '' : 's'}` : 'none';
  if (id === 'links') return o.links.gbp ? 'Google Business Profile set' : 'no links';
  if (id === 'services') { const n = ST_SVC.filter(([k]) => { const x = o.services[k]; return x.time.en || x.time.sl || x.need.en || x.need.sl || x.get.en || x.get.sl; }).length; return n ? `${n} of 4 overridden` : 'site defaults'; }
  return '';
}
function stMatRow(m, i) {
  const b = `pricing.print.materials.${i}.`;
  return `<tr><td><select class="nk-input" data-set="${b}key" aria-label="Order-form material">${ST_MAT_KEYS.map((k) => `<option value="${k}"${m.key === k ? ' selected' : ''}>${k.toUpperCase()}</option>`).join('')}</select></td>
    <td><input class="nk-input" data-set="${b}name" value="${esc(m.name)}" aria-label="Material name"></td>
    <td><input class="nk-input" data-set="${b}perGram" data-set-t="num" type="number" step="0.001" min="0" value="${esc(m.perGram)}" aria-label="Price per gram"></td>
    <td><input class="nk-input" data-set="${b}density" data-set-t="num" type="number" step="0.01" min="0" value="${esc(m.density)}" aria-label="Density g/cm³"></td>
    <td><button type="button" class="tb-copy" data-set-act="mat-rm" data-set-i="${i}" aria-label="Remove ${esc(m.name || 'material')}">Remove</button></td></tr>`;
}
function stFaqRow(f, i) {
  const b = `faq.${i}.`;
  return `<li class="st-faq"><div class="form">
    ${fld(`set-faq-${i}-q-en`, `Question ${i + 1} · EN`, `<input class="nk-input" id="set-faq-${i}-q-en" data-set="${b}q.en" value="${esc(f.q.en)}">`)}
    ${fld(`set-faq-${i}-q-sl`, 'Vprašanje · SL', `<input class="nk-input" id="set-faq-${i}-q-sl" data-set="${b}q.sl" value="${esc(f.q.sl)}">`)}
    ${fld(`set-faq-${i}-a-en`, 'Answer · EN', `<textarea class="nk-input" id="set-faq-${i}-a-en" data-set="${b}a.en" rows="3">${esc(f.a.en)}</textarea>`)}
    ${fld(`set-faq-${i}-a-sl`, 'Odgovor · SL', `<textarea class="nk-input" id="set-faq-${i}-a-sl" data-set="${b}a.sl" rows="3">${esc(f.a.sl)}</textarea>`)}
    </div><p class="st-faq__act"><button type="button" class="tb-copy" data-set-act="faq-up" data-set-i="${i}" ${i === 0 ? 'disabled' : ''}>↑ Up</button><button type="button" class="tb-copy" data-set-act="faq-down" data-set-i="${i}" ${i === S.settings.faq.length - 1 ? 'disabled' : ''}>↓ Down</button><button type="button" class="tb-copy" data-set-act="faq-rm" data-set-i="${i}">Remove</button></p></li>`;
}
function stView() {
  const o = S.settings;
  if (!o) return `<div class="ad-empty"><p class="lead">Settings not loaded.</p></div>`;
  return `<div class="ad-editor st">
    <div class="ad-editor__head"><div><p class="nk-label">Settings · src/data/settings.json</p><h2 class="sub">Prices, parameters, promotion, gift cards, FAQ</h2></div></div>
    <fieldset class="ad-sec" id="st-pricing"><legend class="nk-label">Prices · price list + quote estimate (#services?tool=prices / quote)</legend>
      <div class="form form-3">
        ${stNum('pricing.hourly.cad', 'CAD / design · € per hour')}${stNum('pricing.hourly.iot', 'Embedded / firmware · € per hour')}${stNum('pricing.hourly.build', 'Full custom builds · € per hour')}
        ${stNum('pricing.hourly.post', 'Post-processing · € per hour')}${stNum('pricing.minHours', 'Minimum hours per job', 'e.g. 1')}${stNum('pricing.print.machineHour', 'Printer machine time · € per hour')}
        ${stNum('pricing.print.setup', 'File preparation · € per order')}${stNum('pricing.print.minPart', 'Minimum · € per printed part')}${stNum('pricing.print.minOrder', 'Minimum · € per order')}
        ${stNum('pricing.print.rushPct', 'Rush surcharge · % (within 48 h)')}
      </div>
      <div class="form">${stArea('pricing.vatNote.en', 'VAT / quote note · EN')}${stArea('pricing.vatNote.sl', 'Opomba o DDV / ponudbi · SL')}${stTxt('pricing.buildNote.en', 'Full builds note · EN', 'e.g. "Parts and materials at cost."')}${stTxt('pricing.buildNote.sl', 'Opomba za celotne izdelke · SL')}</div>
      <p class="nk-label st-sub">Printing materials · € per gram (density only for the weight estimate in the Part studio)</p>
      <table class="st-table"><thead><tr><th>Order form</th><th>Name</th><th>€ / g</th><th>g/cm³</th><th><span class="vh">Remove</span></th></tr></thead><tbody>${o.pricing.print.materials.map(stMatRow).join('')}</tbody></table>
      <p><button type="button" class="nk-btn nk-btn--sm" data-set-act="mat-add">+ Material</button></p>
    </fieldset>
    <fieldset class="ad-sec" id="st-printing"><legend class="nk-label">Print parameters · time and material estimate in the Part studio (#studio)</legend>
      <div class="form form-3">${stNum('printing.layer', 'Layer height · mm')}${stNum('printing.infill', 'Infill · %')}${stNum('printing.walls', 'Wall loops')}${stNum('printing.lineWidth', 'Line width · mm', 'Nozzle line width, e.g. 0.4 — walls × line width = wall thickness in the estimate.')}${stNum('printing.rateCm3h', 'Deposition rate · cm³ per hour', 'What the X2D lays down per hour on average; an empty value hides the time estimate.')}</div>
    </fieldset>
    <fieldset class="ad-sec" id="st-services"><legend class="nk-label">Services · turnaround and the two lists on #services (empty = the text built into the site)</legend>
      ${ST_SVC.map(([k, label]) => `<p class="nk-label st-sub">${label}</p><div class="form">${stTxt(`services.${k}.time.en`, 'Turnaround · EN', k === 'iot' ? 'e.g. "1–3 weeks"; empty = "Quote on request"' : 'e.g. "2–5 days"')}${stTxt(`services.${k}.time.sl`, 'Rok · SL')}${stArea(`services.${k}.need.en`, 'What I need from you · EN', 'One item per line.')}${stArea(`services.${k}.need.sl`, 'Kaj potrebujem · SL')}${stArea(`services.${k}.get.en`, 'What you get · EN', 'One item per line.')}${stArea(`services.${k}.get.sl`, 'Kaj dobite · SL')}</div>`).join('')}
    </fieldset>
    <fieldset class="ad-sec" id="st-promo"><legend class="nk-label">Promotion · banner on the home page, price list, quote estimate and the brief</legend>
      <div class="form">${stTxt('promo.title.en', 'Title · EN')}${stTxt('promo.title.sl', 'Naslov · SL')}${stArea('promo.text.en', 'Text · EN')}${stArea('promo.text.sl', 'Besedilo · SL')}
        ${stNum('promo.pct', 'Discount · %', 'Empty or 0 = no promotion', 'step="1" min="0" max="100"')}
        ${fld('set-promo-scope', 'Applies to', `<select class="nk-input" id="set-promo-scope" data-set="promo.scope">${[['first', 'First order (any service)'], ['print', '3D printing only'], ['cadprint', '3D design + 3D printing (comes off those rows, no first-order tick)'], ['all', 'Every order']].map(([v, l]) => `<option value="${v}"${o.promo.scope === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`)}
        ${stTxt('promo.until', 'Last day', 'The banner disappears after this date.', 'type="date"')}${stTxt('promo.code', 'Code (optional)', 'Shown in the banner, e.g. FIRST15')}</div>
    </fieldset>
    <fieldset class="ad-sec" id="st-gift"><legend class="nk-label">Gift cards · #gift (requests arrive by e-mail like a brief; no payments on the site)</legend>
      <div class="form form-3">${fld('set-gift-amounts', 'Quick amounts · €', `<input class="nk-input" id="set-gift-amounts" data-set="gift.amounts" data-set-t="list" value="${esc(o.gift.amounts.join(', '))}">`, 'Comma-separated, e.g. 30, 50, 100. Empty = gift cards off.')}${stNum('gift.min', 'Minimum custom amount · €')}${stNum('gift.validMonths', 'Valid for · months')}</div>
      <div class="form">${stArea('gift.note.en', 'How it works · EN')}${stArea('gift.note.sl', 'Kako deluje · SL')}</div>
    </fieldset>
    <fieldset class="ad-sec" id="st-faq"><legend class="nk-label">FAQ · shown on #services and sent to search engines as FAQPage</legend>
      ${o.faq.length ? `<ol class="st-faqs">${o.faq.map(stFaqRow).join('')}</ol>` : '<p class="ad-small">No questions yet. Good ones: turnaround, file formats, materials, minimum order, how to pay, where you deliver.</p>'}
      <p><button type="button" class="nk-btn nk-btn--sm" data-set-act="faq-add">+ Question</button></p>
    </fieldset>
    <fieldset class="ad-sec" id="st-links"><legend class="nk-label">Links</legend>
      <div class="form">${stTxt('links.gbp', 'Google Business Profile URL', 'Shown on #about and #contact and in the structured data (sameAs) once set.', 'type="url" placeholder="https://g.page/…"')}</div>
    </fieldset>
  </div>`;
}
function stInput(el) {
  const path = el.dataset.set, kind = el.dataset.setT;
  let v = el.value;
  if (kind === 'num') v = v === '' ? '' : v;
  else if (kind === 'list') v = v.split(/[,; ]+/).filter(Boolean);
  stSetVal(path, v);
  S.notice = '';
  const nav = root.querySelector('.st-nav'); if (nav) nav.outerHTML = stListView().match(/<ol class="ad-items st-nav">[\s\S]*<\/ol>/)[0];
  updatePublish();
}
function stAct(b) {
  const o = S.settings, act = b.dataset.setAct, i = +b.dataset.setI;
  if (act === 'mat-add') o.pricing.print.materials.push({ key: 'pla', name: '', perGram: '', density: '' });
  if (act === 'mat-rm') o.pricing.print.materials.splice(i, 1);
  if (act === 'faq-add') o.faq.push({ q: { en: '', sl: '' }, a: { en: '', sl: '' } });
  if (act === 'faq-rm') o.faq.splice(i, 1);
  if (act === 'faq-up' && i > 0) [o.faq[i - 1], o.faq[i]] = [o.faq[i], o.faq[i - 1]];
  if (act === 'faq-down' && i < o.faq.length - 1) [o.faq[i + 1], o.faq[i]] = [o.faq[i], o.faq[i + 1]];
  S.notice = ''; render();
  if (act === 'faq-add') document.getElementById(`set-faq-${o.faq.length - 1}-q-en`)?.focus();
  if (act === 'mat-add') root.querySelector('.st-table tbody tr:last-child input')?.focus();
}


// ---------- Overview tab (2026-11-02, big update part 4): content health, what the site shows, SEO per page ----------
// Read-only summary built from what is loaded (projects, news, settings, unpublished edits included): counts and gaps
// (jumping to the To do filters), the public features that depend on settings (price list, estimate, promotion, gift
// cards, FAQ, Google link), and one row per page (home pages + every landing page) with its description length, SL text,
// link-preview image and "Open ↗" / "Copy link". Self-contained: remove ovView() … ovCopy(), the Overview tab button,
// the isOv() lines in listView() / editorView() and the data-ov-* lines in the click handler, plus .ov-* in admin.css.
const isOv = () => S.tab === 'overview';
const SITE_URL = 'https://nacekepa.work';
function ovLanding(kind, slug, sl) { return SITE_URL + (sl ? '/sl' : '') + (kind === 'n' ? '/news/' : '/portfolio/') + slug + '/'; }
function ovCard(kind, slug, sl) { return SITE_URL + '/og' + (sl ? '/sl' : '') + (kind === 'n' ? '/news/' : '/portfolio/') + slug + '.png'; } // the drawn link-preview card (SEO package, 2026-11-02; src/og/card.ts)
function ovStat(label, n, total, filter, warn) {
  const pct = total ? Math.round(n / total * 100) : 0;
  return `<li class="ov-stat${warn && n < total ? ' is-warn' : ''}"><span class="ov-stat__n">${n}<small> / ${total}</small></span><span class="ov-stat__l">${label}</span><i class="ov-stat__bar" style="--w:${pct}%"></i>${filter && n < total ? `<button type="button" class="td-miss" data-ov-todo="${filter}">${total - n} missing →</button>` : ''}</li>`;
}
function ovListView() {
  return `<div class="ad-list">${tabsView()}
    <p class="ad-small st-intro">What the site has, what it shows and how each page looks to search engines — including your unpublished edits.</p>
    <ol class="ad-items st-nav">${[['content', 'Content health'], ['features', 'What the site shows'], ['pages', 'Pages & search']].map(([id, label]) => `<li class="ad-item"><a class="ad-item__main st-nav__a" href="#ov-${id}"><span class="ad-item__t">${label}</span></a></li>`).join('')}</ol>
  </div>`;
}
function ovView() {
  const P = S.projects, N = S.news, o = S.settings;
  const shown = P.filter((p) => !p.hidden), posts = N.filter((n) => !n.hidden);
  const has = (f) => P.filter(f).length;
  const content = `<ul class="ov-stats">
    ${ovStat('Projects published', shown.length, P.length)}
    ${ovStat('With photos', has((p) => p.photos.length), P.length, 'photo', true)}
    ${ovStat('With a 3D model', has((p) => p.model), P.length, 'model', true)}
    ${ovStat('With materials', has((p) => !blank(p.materials)), P.length, 'mat', true)}
    ${ovStat('With details (EN)', has((p) => !blank(p.details?.en)), P.length, 'x-en', true)}
    ${ovStat('Slovenian description', has((p) => !blank(p.description?.sl)), P.length, 'sl', true)}
    ${ovStat('Featured on the home page', has((p) => p.featured && !p.hidden), 4)}
    ${ovStat('News posts published', posts.length, N.length)}
    ${ovStat('Posts with a photo', N.filter((n) => n.photos.length).length, N.length, 'news', true)}
  </ul>`;
  const pr = o && o.pricing, promoOn = o && +o.promo.pct > 0 && (o.promo.title.en || o.promo.title.sl) && (!o.promo.until || o.promo.until >= new Date().toISOString().slice(0, 10));
  const feat = (ok, label, detail, go) => `<li class="ov-feat"><span class="nk-tag${ok ? ' nk-tag--ok' : ''}">${ok ? 'on' : 'off'}</span><b>${label}</b><span>${detail}</span>${go ? `<a href="${go}" target="_blank" rel="noopener">open ↗</a>` : ''}</li>`;
  const features = `<ul class="ov-feats">
    ${feat(pr && (+pr.hourly.cad > 0 || +pr.print.machineHour > 0), 'Price list + quote estimate', pr ? `${['cad', 'iot', 'build'].filter((k) => +pr.hourly[k] > 0).length} hourly rates · ${pr.print.materials.filter((m) => +m.perGram > 0).length} materials` : 'no settings', '/#services?tool=prices')}
    ${feat(o && +o.printing.rateCm3h > 0, 'Studio time / material estimate', o && +o.printing.rateCm3h > 0 ? `${o.printing.rateCm3h} cm³/h · ${o.printing.infill} % infill · ${o.printing.walls} walls` : 'deposition rate not set', '/#studio')}
    ${feat(promoOn, 'Promotion', promoOn ? `−${o.promo.pct} %${o.promo.until ? ' until ' + o.promo.until : ''}` : 'none running', '/')}
    ${feat(o && o.gift.amounts.length, 'Gift cards', o && o.gift.amounts.length ? o.gift.amounts.join(' / ') + ' € + custom' : 'off', '/#gift')}
    ${feat(o && o.faq.length, 'FAQ', o ? `${o.faq.length} question${o.faq.length === 1 ? '' : 's'}` : '', '/#services')}
    ${feat(o && o.links.gbp, 'Google Business Profile', o && o.links.gbp ? o.links.gbp : 'no link', o && o.links.gbp ? o.links.gbp : '')}
  </ul><p class="ad-small">Everything here is edited in the <button type="button" class="pl-link" data-tab="settings">Settings</button> tab.</p>`;
  const descLen = (t) => (t || '').trim().length;
  const row = (kind, x) => {
    const title = kind === 'n' ? x.title : x.title, desc = kind === 'n' ? x.summary : x.description;
    const en = descLen(desc?.en), sl = descLen(desc?.sl);
    const checks = [[en >= 50 && en <= 160, en ? `EN ${en} ch` : 'no EN description'], [sl > 0, sl ? `SL ${sl} ch` : 'no SL text'], [true, x.photos.length ? 'photo preview' : 'drawn preview card']];
    return `<tr class="${x.hidden ? 'is-hidden' : ''}"><td><b>${esc(title.en || x.slug)}</b><br><span class="ov-url">${esc(ovLanding(kind, x.slug).replace('https://', ''))}</span>${x.hidden ? '<br><span class="nk-label">hidden · no page</span>' : ''}${x._new ? '<br><span class="nk-label">not published yet</span>' : ''}</td>
      <td>${checks.map(([ok, l]) => `<span class="ov-chk${ok ? ' is-ok' : ''}">${ok ? '✓' : '·'} ${esc(l)}</span>`).join('<br>')}</td>
      <td class="ov-act">${x.hidden || x._new ? '' : `<a class="tb-copy" href="${esc(ovLanding(kind, x.slug))}" target="_blank" rel="noopener">EN ↗</a> <a class="tb-copy" href="${esc(ovLanding(kind, x.slug, true))}" target="_blank" rel="noopener">SL ↗</a> <button type="button" class="tb-copy" data-ov-copy="${esc(ovLanding(kind, x.slug))}">Copy link</button> <button type="button" class="tb-copy" data-ov-qr="${esc(ovLanding(kind, x.slug))}" data-ov-qr-name="${esc(x.slug)}" title="Download the QR code of this page (SVG)">QR ↓</button>${x.photos.length ? '' : ` <a class="tb-copy" href="${esc(ovCard(kind, x.slug))}" target="_blank" rel="noopener">Card ↗</a>`}`}</td></tr>`;
  };
  const pages = `<p class="ad-small">Each published project and post has its own page (title, description, link preview, structured data). A good description is 50–160 characters in both languages. The link preview is the first photo, or — without photos — a card drawn from the sheet (title, drawing, category, year, materials) at build time; open it with “Card ↗”. Sitemap: ${2 + shown.length * 2 + posts.length * 2} addresses.</p>
    <table class="ov-table"><thead><tr><th>Page</th><th>Search / preview</th><th><span class="vh">Open and copy links</span></th></tr></thead><tbody>
      <tr><td><b>Home</b><br><span class="ov-url">nacekepa.work/ · /sl/</span></td><td><span class="ov-chk is-ok">✓ studio description, services, FAQ, projects, posts</span></td><td class="ov-act"><a class="tb-copy" href="/" target="_blank" rel="noopener">EN ↗</a> <a class="tb-copy" href="/sl/" target="_blank" rel="noopener">SL ↗</a> <button type="button" class="tb-copy" data-ov-qr="https://nacekepa.work/" data-ov-qr-name="nacekepa-work" title="Download the QR code of the home page (SVG)">QR ↓</button></td></tr>
      ${sortNews(N).map((n) => row('n', n)).join('')}${P.map((p) => row('p', p)).join('')}</tbody></table>
    <p class="ov-msg" id="ov-msg" role="status" aria-live="polite"></p>`;
  return `<div class="ad-editor ov">
    <div class="ad-editor__head"><div><p class="nk-label">Overview · ${P.length} projects · ${N.length} posts</p><h2 class="sub">How the site is doing</h2></div></div>
    <fieldset class="ad-sec" id="ov-content"><legend class="nk-label">Content health</legend>${content}</fieldset>
    <fieldset class="ad-sec" id="ov-jobs"><legend class="nk-label">Jobs</legend>${jcOverview()}</fieldset>
    <fieldset class="ad-sec" id="ov-backup"><legend class="nk-label">Backup</legend>${bkOverview()}</fieldset>
    <fieldset class="ad-sec" id="ov-features"><legend class="nk-label">What the site shows (from Settings)</legend>${features}</fieldset>
    <fieldset class="ad-sec" id="ov-pages"><legend class="nk-label">Pages & search</legend>${pages}</fieldset>
    <fieldset class="ad-sec" id="ov-qr"><legend class="nk-label">QR codes</legend>${ovQr()}</fieldset>
  </div>`;
}
// QR package (2026-11-03): window.NK_QR (src/site/qr.js, inlined in admin.astro) draws the codes the site shows — here for
// download as SVG (black on white, scales to any size: stickers on delivered parts, business cards, a printed price list).
// "QR ↓" on every page row + the home page; the contact card is the same vCard the site offers on /#contact.
// To remove: ovQrOn() … ovQrDl(), the data-ov-qr buttons, the handler line and the qr import in admin.astro.
function ovQrOn() { return !!(window.NK_QR && window.NK_QR.svg); }
function ovVcard() { return window.NK_QR.vcard({ first: 'Nace', last: 'Kepa', org: 'Nace Kepa · Engineering Studio', email: 'kepanace@gmail.com', urls: [SITE_URL, 'https://www.linkedin.com/in/nace-kepa-82735038a'], city: 'Škofja Loka', country: 'Slovenia' }); }
function ovQr() {
  if (!ovQrOn()) return '<p class="ad-small">QR codes are not available (qr.js missing).</p>';
  const tile = (svg, label, note, btns) => `<li class="ov-qr">${svg}<div><b>${label}</b><span class="ad-small">${note}</span><span class="ov-qr__act">${btns}</span></div></li>`;
  return `<p class="ad-small">The same codes the site prints on sheets, tools and the contact card. SVG, black on white — put one on a sticker for delivered parts, or a business card; “QR ↓” in the table above saves the code of any page.</p>
  <ul class="ov-qrs">
    ${tile(window.NK_QR.svg(SITE_URL + '/', { px: 96, label: 'QR code: nacekepa.work' }), 'Home page', 'nacekepa.work/ (opens in English; visitors switch with EN / SL)', `<button type="button" class="tb-copy" data-ov-qr="${SITE_URL}/" data-ov-qr-name="nacekepa-work">EN ↓</button> <button type="button" class="tb-copy" data-ov-qr="${SITE_URL}/sl/" data-ov-qr-name="nacekepa-work-sl">SL ↓</button>`)}
    ${tile(window.NK_QR.svg(ovVcard(), { px: 96, ecl: 'L', label: 'QR code: contact card' }), 'Contact card (vCard)', 'name, e-mail, nacekepa.work, LinkedIn, Škofja Loka — scanning adds you to the phone’s contacts', `<button type="button" class="tb-copy" data-ov-qr="vcard" data-ov-qr-name="nace-kepa-contact">QR ↓</button> <button type="button" class="tb-copy" data-ov-vcf>.vcf ↓</button>`)}
  </ul>`;
}
function ovQrDl(b) {
  const m = document.getElementById('ov-msg');
  try {
    let text, name, type;
    if (b.dataset.ovVcf != null) { text = ovVcard(); name = 'nace-kepa.vcf'; type = 'text/vcard;charset=utf-8'; }
    else { text = window.NK_QR.file(b.dataset.ovQr === 'vcard' ? ovVcard() : b.dataset.ovQr, b.dataset.ovQr === 'vcard' ? { ecl: 'L' } : {}); name = 'qr-' + (b.dataset.ovQrName || 'page') + '.svg'; type = 'image/svg+xml;charset=utf-8'; }
    const url = URL.createObjectURL(new Blob([text], { type })), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    if (m) m.textContent = 'Saved ' + name;
  } catch (e) { if (m) m.textContent = 'Could not save the file: ' + e.message; }
}
async function ovCopy(url) {
  const m = document.getElementById('ov-msg');
  try { await navigator.clipboard.writeText(url); if (m) m.textContent = 'Copied: ' + url; } catch { if (m) m.textContent = 'Copy failed — ' + url; }
}


// ---------- Blog package in the admin (2026-11-02, big update part 5): post templates, article toolbar, scheduling ----------
// Templates give a new post a skeleton in EN + SL — headings and bracketed prompts to replace, never facts. The toolbar
// inserts a link, a list, a numbered list or the landing-page link of a project at the cursor of the article field.
// A post dated after today is "scheduled": kept out of the site, the feed and the sitemap until a build on or after that
// day (the daily maintenance run builds every day). Self-contained: remove NT_TEMPLATES … ntInsert(), the template row in
// newsListView(), ntBar() in the news editor, the scheduled label and the data-nt-* lines in the click handler.
const NT_TEMPLATES = [
  { id: 'machine', label: 'New machine or tool', en: { t: 'New in the workshop: [machine]', s: '[What it is] now runs next to the [other machine], so [what it changes for your parts].', b: 'The [machine] is now set up in the workshop. Here is what it changes for your parts:\n\n- [Capability 1]\n- [Capability 2]\n- [Capability 3]\n\n[Which jobs it suits best.] Start a project and I will suggest the right process.' },
    sl: { t: 'Novo v delavnici: [stroj]', s: '[Kaj je] zdaj deluje ob [drugem stroju], zato [kaj to spremeni za vaše dele].', b: '[Stroj] je zdaj postavljen v delavnici. Kaj to spremeni za vaše dele:\n\n- [Zmožnost 1]\n- [Zmožnost 2]\n- [Zmožnost 3]\n\n[Katerim nalogam najbolj ustreza.] Začnite projekt in predlagam pravi postopek.' } },
  { id: 'project', label: 'Finished project', en: { t: '[Project name]: [one-line result]', s: '[Who needed what] — [what was delivered], in [time].', b: 'The brief\n\n[What the client needed and the constraints.]\n\nThe build\n\n1. [Step one — CAD, electronics, printing …]\n2. [Step two]\n3. [Step three]\n\nThe result\n\n[What works now, materials and numbers you can stand behind.] The full sheet: https://nacekepa.work/portfolio/[slug]/' },
    sl: { t: '[Ime projekta]: [rezultat v enem stavku]', s: '[Kdo je potreboval kaj] — [kaj je bilo narejeno], v [času].', b: 'Naloga\n\n[Kaj je stranka potrebovala in omejitve.]\n\nIzdelava\n\n1. [Korak ena — CAD, elektronika, tisk …]\n2. [Korak dva]\n3. [Korak tri]\n\nRezultat\n\n[Kaj zdaj deluje, materiali in številke, za katerimi stojite.] Celoten list: https://nacekepa.work/sl/portfolio/[slug]/' } },
  { id: 'material', label: 'Material in practice', en: { t: '[Material] in practice: [what it is good for]', s: 'Where [material] earns its place — and where it does not.', b: 'When to pick it\n\n- [Use case 1]\n- [Use case 2]\n\nWhat to watch\n\n- [Limitation 1]\n- [Limitation 2]\n\n[A part printed in it, with the setting that mattered.] Not sure which material your part needs? Try the material picker: https://nacekepa.work/#services?tool=material' },
    sl: { t: '[Material] v praksi: [za kaj je dober]', s: 'Kje si [material] zasluži mesto — in kje ne.', b: 'Kdaj ga izbrati\n\n- [Primer uporabe 1]\n- [Primer uporabe 2]\n\nNa kaj paziti\n\n- [Omejitev 1]\n- [Omejitev 2]\n\n[Del, natisnjen iz njega, z nastavitvijo, ki je bila pomembna.] Ne veste, kateri material potrebuje vaš del? Preizkusite izbiro materiala: https://nacekepa.work/sl/#services?tool=material' } },
];
function ntNew(tplId) {
  const nn = blankNews(), tpl = NT_TEMPLATES.find((t) => t.id === tplId);
  if (tpl) { nn.title = { en: tpl.en.t, sl: tpl.sl.t }; nn.summary = { en: tpl.en.s, sl: tpl.sl.s }; nn.body = { en: tpl.en.b, sl: tpl.sl.b }; nn.hidden = true; nn.slug = slugify(tpl.label) + '-' + today(); }
  S.news.unshift(nn); S.selNews = nn.slug; S.query = ''; render(); document.getElementById('n-t-en')?.focus();
}
function ntBar(field) {
  const sl = field.endsWith('-sl');
  return `<div class="nt-bar" role="toolbar" aria-label="Insert into the ${sl ? 'Slovenian' : 'English'} article">
    <button type="button" class="tb-copy" data-nt-ins="link" data-nt-f="${field}">Link</button>
    <button type="button" class="tb-copy" data-nt-ins="list" data-nt-f="${field}">• List</button>
    <button type="button" class="tb-copy" data-nt-ins="olist" data-nt-f="${field}">1. List</button>
    <select class="nk-input nt-proj" data-nt-proj="${field}" aria-label="Insert a project's page link"><option value="">+ Project link…</option>${S.projects.filter((p) => !p.hidden).map((p) => `<option value="${esc(p.slug)}">${esc(p.title.en || p.slug)}</option>`).join('')}</select>
  </div>`;
}
function ntInsert(field, kind, slug) {
  const el = document.getElementById(field); if (!el) return;
  const sl = field.endsWith('-sl'), v = el.value, a = el.selectionStart ?? v.length, b = el.selectionEnd ?? a, sel = v.slice(a, b);
  const nl = a === 0 || v[a - 1] === '\n' ? '' : '\n';
  let ins = '';
  if (kind === 'link') ins = sel && /^https?:\/\//.test(sel) ? sel : 'https://';
  else if (kind === 'list') ins = nl + (sel ? sel.split('\n').map((l) => '- ' + l).join('\n') : '- ');
  else if (kind === 'olist') ins = nl + (sel ? sel.split('\n').map((l, i) => (i + 1) + '. ' + l).join('\n') : '1. ');
  else if (kind === 'proj' && slug) ins = 'https://nacekepa.work/' + (sl ? 'sl/' : '') + 'portfolio/' + slug + '/';
  if (!ins) return;
  el.value = v.slice(0, a) + ins + v.slice(b);
  const pos = a + ins.length; el.focus(); el.setSelectionRange(pos, pos);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

// ---------- views ----------
function logo() {
  return '<svg class="nk-mark" viewBox="0 0 64 64" aria-hidden="true"><rect class="nk-mark__frame" x="3" y="3" width="58" height="58"/><path class="nk-mark__ln" d="M14 48 V16 L30 48 V16"/><path class="nk-mark__ln" d="M38 16 V48 M38 32 L52 16 M38 32 L52 48"/><rect class="nk-mark__dot" x="53" y="40" width="6" height="6"/></svg>';
}

function loginView() {
  return `<main class="ad-login">
    <a class="wordmark" href="/">${logo()}<span class="wm-text">nacekepa<span>.work</span></span></a>
    <p class="nk-label">Admin · Sheet NK-ADM</p>
    <h1 class="page-title">Dashboard</h1>
    <p class="lead">Add projects, 3D models, photos and news. Changes are saved to your GitHub repository and the site updates about a minute later.</p>
    <form class="ad-card" id="login" novalidate>
      <div class="nk-field">
        <label class="nk-field__label" for="tok">GitHub access token</label>
        <input class="nk-input" id="tok" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" required>
        <span class="nk-field__hint">A fine-grained token for ${OWNER}/${REPO} only, with <b>Contents: Read and write</b> (add <b>Actions: Read-only</b> to see deploy status).
          <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Create one on GitHub ↗</a></span>
      </div>
      <div class="nk-field">
        <label class="nk-field__label" for="pin">Admin PIN for this device</label>
        <input class="nk-input" id="pin" type="password" inputmode="text" autocomplete="new-password" minlength="6" placeholder="At least 6 characters">
        <span class="nk-field__hint">Encrypts the token on this device. Next time you only type the PIN. Leave empty to not remember the token at all.</span>
      </div>
      ${S.error ? `<p class="err" role="alert">${esc(S.error)}</p>` : ''}
      ${S.busy ? `<p class="nk-label" role="status">${esc(S.busy)}</p>` : ''}
      <button class="nk-btn nk-btn--primary" type="submit" ${S.busy ? 'disabled' : ''}>Sign in<span class="nk-btn__arrow" aria-hidden="true">→</span></button>
      <p class="ad-small">The token is sent only to GitHub. With a PIN it is kept encrypted on this device; the dashboard locks itself after 15 minutes without activity.</p>
    </form>
  </main>`;
}

function unlockView() {
  const v = vault();
  return `<main class="ad-login">
    <a class="wordmark" href="/">${logo()}<span class="wm-text">nacekepa<span>.work</span></span></a>
    <p class="nk-label">Admin · Locked</p>
    <h1 class="page-title">Unlock</h1>
    ${S.notice ? `<p class="lead">${esc(S.notice)}</p>` : ''}
    <form class="ad-card" id="unlock" novalidate>
      <div class="nk-field">
        <label class="nk-field__label" for="pin">Admin PIN${v && v.user ? ' · ' + esc(v.user) : ''}</label>
        <input class="nk-input" id="pin" type="password" autocomplete="current-password" autofocus>
      </div>
      ${S.error ? `<p class="err" role="alert">${esc(S.error)}</p>` : ''}
      ${S.busy ? `<p class="nk-label" role="status">${esc(S.busy)}</p>` : ''}
      <button class="nk-btn nk-btn--primary" type="submit" ${S.busy ? 'disabled' : ''}>Unlock<span class="nk-btn__arrow" aria-hidden="true">→</span></button>
      <button class="nk-btn nk-btn--sm nk-btn--ghost" type="button" data-act="forget">Use a different token</button>
      ${S.projects.length && dirty() ? '<p class="ad-small">Your unpublished changes are still here and come back after unlocking.</p>' : ''}
    </form>
  </main>`;
}

function deployPill() {
  const d = S.deploy;
  if (!d) return '';
  if (d.status === 'unknown') return '<span class="nk-tag">Rebuilding · status hidden</span>';
  if (d.status !== 'completed') return `<span class="nk-tag nk-tag--rev ad-pulse">Rebuilding site…</span>`;
  if (d.conclusion === 'success') return '<span class="nk-tag nk-tag--ok">Live on nacekepa.work</span>';
  return `<a class="nk-tag nk-tag--rev" href="${esc(d.url)}" target="_blank" rel="noopener">Build failed ↗</a>`;
}

const TAB_NAMES = { overview: 'Overview', projects: 'Projects', news: 'News', todo: 'To do', arrange: 'Arrange', translate: 'EN ⇄ SL', table: 'Table', settings: 'Settings', quote: 'Quote', jobs: 'Jobs', backup: 'Backup' };
function tabsView() { // one real tab list (2026-11-11): ids keep the focus across re-renders, the selected tab is the only tab stop, ← → Home End move between tabs
  const tab = (id, label, count) => `<button type="button" role="tab" id="ad-tab-${id}" data-tab="${id}" aria-selected="${S.tab === id}" tabindex="${S.tab === id ? 0 : -1}" aria-controls="ad-editor">${label}${count != null ? ` <span>${count}</span>` : ''}</button>`;
  return `<div class="ad-tabs" role="tablist" aria-label="Dashboard tabs">
    ${tab('overview', 'Overview')}
    ${tab('projects', 'Projects', S.projects.length)}
    ${tab('news', 'News', S.news.length)}
    ${tab('todo', 'To do', todoItems().length)}
    ${tab('arrange', 'Arrange')}
    ${tab('translate', 'EN ⇄ SL', trCount())}
    ${tab('table', 'Table', S.projects.length)}
    ${tab('settings', 'Settings')}
    ${tab('quote', 'Quote')}
    ${tab('jobs', 'Jobs', jbOpen().length || null)}
    ${tab('backup', 'Backup', bkFlag())}
  </div>`;
}
function tabKey(e) { // arrow keys on the tab list (admin accessibility package 2026-11-11)
  const t = e.target.closest('.ad-tabs [role="tab"]'); if (!t || e.altKey || e.ctrlKey || e.metaKey) return false;
  const tabs = [...root.querySelectorAll('.ad-tabs [role="tab"]')], i = tabs.indexOf(t);
  const to = { ArrowLeft: i - 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (to == null) return false;
  e.preventDefault();
  const n = tabs[(to + tabs.length) % tabs.length];
  S.tab = n.dataset.tab; S.query = ''; S.confirmDelete = false; render();
  document.getElementById(n.id)?.focus();
  return true;
}

function newsListView() {
  const q = S.query.toLowerCase();
  const items = sortNews(S.news).filter((n) => !q || (n.title.en + ' ' + n.title.sl).toLowerCase().includes(q));
  return `<div class="ad-list">
    ${tabsView()}
    <div class="ad-list__top">
      <input class="nk-input" id="q" type="search" placeholder="Search ${S.news.length} posts" value="${esc(S.query)}" aria-label="Search news">
      <button class="nk-btn nk-btn--sm" type="button" data-act="new">+ New</button>
    </div>
    <p class="nt-tpl"><span class="nk-label">Start from a template</span>${NT_TEMPLATES.map((t) => `<button type="button" class="tb-copy" data-nt-new="${t.id}">${t.label}</button>`).join('')}</p>
    <ol class="ad-items">${items.length ? items.map((n) => `
      <li class="ad-item${n.slug === S.selNews ? ' is-sel' : ''}${n.hidden ? ' is-hidden' : ''}">
        <button type="button" class="ad-item__main" data-sel="${esc(n.slug)}">
          <span class="ad-item__t">${esc(n.title.en || 'Untitled')}</span>
          <span class="ad-item__m">${esc(n.date)}${n.pinned ? ' · ★ pinned' : ''}${n.photos.length ? ` · ${n.photos.length} ph` : ''}${n.hidden ? ' · draft' : n.date > today() ? ' · scheduled' : ''}${pfBadge('n', n)}</span>
        </button>
      </li>`).join('') : '<li class="ad-item"><span class="ad-item__main"><span class="ad-item__m">No posts yet. Press “+ New”.</span></span></li>'}
    </ol>
  </div>`;
}

function listView() {
  if (isOv()) return ovListView();
  if (isSet()) return stListView();
  if (isQt()) return qtListView(); // Quote tab (2026-11-04)
  if (isJb()) return jbListView(); // Jobs tab (2026-11-11)
  if (isBk()) return bkListView(); // Backup tab (2026-12-15)
  if (isTodo()) return todoListView();
  if (isArr()) return arListView();
  if (isTr()) return trListView();
  if (isTb()) return tbListView();
  if (isNews()) return newsListView();
  const q = S.query.toLowerCase();
  const items = S.projects.map((p, i) => ({ p, i })).filter(({ p }) => !q || (p.title.en + ' ' + p.title.sl + ' ' + p.category).toLowerCase().includes(q));
  return `<div class="ad-list">
    ${tabsView()}
    <div class="ad-list__top">
      <input class="nk-input" id="q" type="search" placeholder="Search ${S.projects.length} projects" value="${esc(S.query)}" aria-label="Search projects">
      <button class="nk-btn nk-btn--sm" type="button" data-act="new">+ New</button>
    </div>
    <ol class="ad-items">${items.map(({ p, i }) => `
      <li class="ad-item${p.slug === S.sel ? ' is-sel' : ''}${p.hidden ? ' is-hidden' : ''}">
        <button type="button" class="ad-item__main" data-sel="${esc(p.slug)}">
          <span class="ad-item__t">${esc(p.title.en || 'Untitled')}</span>
          <span class="ad-item__m">${esc(p.category)} · ${esc(p.year)}${p.model ? ' · <b>3D</b>' : ''}${p.photos.length ? ` · ${p.photos.length} ph` : ''}${p.featured ? ' · ★' : ''}${p.hidden ? ' · hidden' : ''}${pfBadge('p', p)}</span>
        </button>
        <span class="ad-item__ord">
          <button type="button" data-up="${i}" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" data-down="${i}" aria-label="Move down" ${i === S.projects.length - 1 ? 'disabled' : ''}>↓</button>
        </span>
      </li>`).join('')}
    </ol>
  </div>`;
}

function fld(id, label, control, hint, full) {
  return `<div class="nk-field${full ? ' full' : ''}"><label class="nk-field__label" for="${id}">${label}</label>${control}${hint ? `<span class="nk-field__hint">${hint}</span>` : ''}</div>`;
}
function inp(id, val, attrs = '') { return `<input class="nk-input" id="${id}" data-k="${id}" value="${esc(val)}" ${attrs}>`; }
function area(id, val, rows = 3) { return `<textarea class="nk-input" id="${id}" data-k="${id}" rows="${rows}">${esc(val)}</textarea>`; }

function photosSection(p) {
  return `<fieldset class="ad-sec"><legend class="nk-label">Photos</legend>
      <div class="ad-photos">
        ${p.photos.map((ph, i) => `<figure class="ad-photo">
          <img src="${esc(previewUrl(ph))}" alt="">
          <figcaption>${i === 0 ? '<span class="nk-tag nk-tag--ok">Cover</span>' : `<button type="button" data-cover="${i}">Make cover</button>`}<button type="button" data-rm-photo="${i}" aria-label="Remove photo">Remove</button></figcaption>
        </figure>`).join('')}
        <label class="ad-photo ad-drop" for="photo-in"><span class="sub">+ Photos</span><span class="nk-field__hint">Watermarked, resized to ${MAX_PHOTO_EDGE} px, location data removed</span></label>
        <input type="file" id="photo-in" accept="image/jpeg,image/png,image/webp" multiple hidden>
      </div>
    </fieldset>`;
}

// ---------- To do checklist (what the site still needs: photos, 3D models, Slovenian text …) ----------
// Read-only view over S.projects / S.news (including unpublished edits). Remove: this block, the "To do" tab
// in tabsView(), the isTodo() lines in listView()/editorView(), the two data-todo-* lines in the click
// handler, isTodo and the .td-* rules at the end of admin.css.
const blank = (v) => !String(v ?? '').trim();
const TODO_CHECKS = [
  { id: 'photo', label: 'Photos', kind: 'p', field: 'photo-in', test: (p) => !p.photos.length },
  { id: 'model', label: '3D model', kind: 'p', field: 'model-in', test: (p) => !p.model },
  { id: 'd-en', label: 'Description EN', kind: 'p', field: 'd-en', test: (p) => blank(p.description?.en) },
  { id: 'x-en', label: 'Details EN', kind: 'p', field: 'x-en', test: (p) => blank(p.details?.en) },
  { id: 'mat', label: 'Materials', kind: 'p', field: 'mat', test: (p) => blank(p.materials) },
  { id: 't-sl', label: 'Title SL', kind: 'p', field: 't-sl', test: (p) => blank(p.title?.sl), sl: true },
  { id: 'd-sl', label: 'Description SL', kind: 'p', field: 'd-sl', test: (p) => blank(p.description?.sl), sl: true },
  { id: 'x-sl', label: 'Details SL', kind: 'p', field: 'x-sl', test: (p) => !blank(p.details?.en) && blank(p.details?.sl), sl: true },
  { id: 'n-photo', label: 'Photos', kind: 'n', field: 'photo-in', test: (n) => !n.photos.length },
  { id: 'n-t-sl', label: 'Headline SL', kind: 'n', field: 'n-t-sl', test: (n) => blank(n.title?.sl), sl: true },
  { id: 'n-s-sl', label: 'Summary SL', kind: 'n', field: 'n-s-sl', test: (n) => blank(n.summary?.sl), sl: true },
  { id: 'n-b-en', label: 'Article EN', kind: 'n', field: 'n-b-en', test: (n) => blank(n.body?.en) },
  { id: 'n-b-sl', label: 'Article SL', kind: 'n', field: 'n-b-sl', test: (n) => !blank(n.body?.en) && blank(n.body?.sl), sl: true },
];
const TODO_FILTERS = [['all', 'Everything'], ['sl', 'Slovenian text'], ['photo', 'Photos'], ['model', '3D models'], ['x-en', 'Project details'], ['mat', 'Materials'], ['news', 'News posts']];
function todoMatch(c, f) {
  return f === 'all' || (f === 'sl' && c.sl) || (f === 'news' && c.kind === 'n') || (f === 'photo' && (c.id === 'photo' || c.id === 'n-photo')) || c.id === f;
}
function todoItems(f = 'all') {
  const out = [];
  const add = (kind, list) => list.forEach((x) => TODO_CHECKS.forEach((c) => { if (c.kind === kind && todoMatch(c, f) && c.test(x)) out.push({ kind, x, c }); }));
  add('p', S.projects);
  add('n', sortNews(S.news));
  return out;
}
function todoListView() {
  const f = S.todoF || 'all';
  const total = S.projects.length + S.news.length;
  const done = S.projects.filter((p) => !TODO_CHECKS.some((c) => c.kind === 'p' && c.test(p))).length + S.news.filter((n) => !TODO_CHECKS.some((c) => c.kind === 'n' && c.test(n))).length;
  return `<div class="ad-list">
    ${tabsView()}
    <p class="ad-small td-sum"><b>${done} / ${total}</b> projects and posts have everything.</p>
    <ol class="ad-items" aria-label="Show">${TODO_FILTERS.map(([id, label]) => `
      <li class="ad-item${id === f ? ' is-sel' : ''}">
        <button type="button" class="ad-item__main" data-todo-f="${id}" aria-pressed="${id === f}">
          <span class="ad-item__t">${label}</span>
          <span class="ad-item__m">${todoItems(id).length} missing</span>
        </button>
      </li>`).join('')}
    </ol>
  </div>`;
}
function todoView() {
  const f = S.todoF || 'all';
  const rows = new Map();
  todoItems(f).forEach((it) => {
    const key = it.kind + '|' + it.x.slug;
    if (!rows.has(key)) rows.set(key, { kind: it.kind, x: it.x, cs: [] });
    rows.get(key).cs.push(it.c);
  });
  const label = TODO_FILTERS.find(([id]) => id === f)?.[1] || '';
  const row = ({ kind, x, cs }) => `<li class="td-row">
      <div class="td-row__h">
        <span class="nk-label">${kind === 'n' ? 'News · ' + esc(x.date) : esc(x.category) + ' · ' + esc(x.year)}${x.hidden ? (kind === 'n' ? ' · draft' : ' · hidden') : ''}${x._new ? ' · new' : ''}</span>
        <button type="button" class="td-row__t" data-todo-go="${kind}|${esc(x.slug)}|">${esc(x.title.en || 'Untitled')}</button>
      </div>
      <div class="td-row__miss">${cs.map((c) => `<button type="button" class="td-miss" data-todo-go="${kind}|${esc(x.slug)}|${c.field}" aria-label="Add ${esc(c.label)} to ${esc(x.title.en || x.slug)}">+ ${esc(c.label)}</button>`).join('')}</div>
    </li>`;
  return `<div class="ad-editor">
    <div class="ad-editor__head"><div><p class="nk-label">To do · ${esc(label)}</p><h2 class="sub">What the site still needs</h2></div></div>
    <p class="ad-small">Projects and news posts with something missing, in site order. Click an item to open it with that field ready.
      Slovenian details/article are only listed when the English one exists. Includes your unpublished edits.</p>
    ${rows.size ? `<ol class="td-list">${[...rows.values()].map(row).join('')}</ol>`
      : `<div class="ad-empty"><span class="nk-tag nk-tag--ok">Complete</span><p class="lead">Nothing missing here.</p></div>`}
  </div>`;
}
function todoGo(spec) {
  const [kind, slug, field] = spec.split('|');
  S.tab = kind === 'n' ? 'news' : 'projects';
  if (kind === 'n') S.selNews = slug; else S.sel = slug;
  S.query = ''; S.confirmDelete = false;
  render();
  const el = field && document.getElementById(field);
  const target = !el ? null : el.hidden ? (document.querySelector(`label[for="${field}"]`) || el.closest('fieldset')) : el;
  if (target) {
    target.scrollIntoView({ block: 'center' });
    if (!el.hidden) el.focus({ preventScroll: true });
    else { const fs = target.closest('fieldset') || target; fs.classList.add('td-flash'); setTimeout(() => fs.classList.remove('td-flash'), 1600); target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); }
  }
}


// ---------- Publishing safety package (2026-11-03) ----------
// Before a publish, pfItems() looks only at what changed since the last save (new or edited projects and posts, settings)
// and lists what a visitor would notice: missing Slovenian text, an empty or over-long English description, duplicate
// titles, hidden / scheduled / draft items, "featured but hidden", more than four featured. Nothing blocks the publish
// (validate() still does the hard checks) — pfView() shows the list under the header with a jump to the field, Ctrl+S /
// Cmd+S publishes from anywhere, and every row in the Projects / News lists carries its "N to do" count from the To do
// checks. Remove: this block, pfView() in dashView(), the Ctrl+S lines in the keydown handler, the pfBadge() calls in
// listView() / newsListView() and the "Publishing safety" rules at the end of admin.css.
const PF = { open: null }; // null = open when there is a warning
function pfSaved(kind) { try { return JSON.parse((kind === 'n' ? S.savedNews : S.savedJson) || '[]'); } catch { return []; } }
function pfChanged(kind) { // [{ x, was }] — items that differ from the saved file
  const saved = new Map(pfSaved(kind).map((x) => [x.slug, x]));
  return (kind === 'n' ? S.news : S.projects).map((x) => ({ x, was: saved.get(x.slug) || null }))
    .filter(({ x, was }) => !was || JSON.stringify(stripFlags(x)) !== JSON.stringify(was));
}
function stripFlags(x) { const { _new, _slugTouched, ...rest } = x; return rest; }
function pfItems() {
  const out = [], add = (level, kind, x, text, field) => out.push({ level, kind, x, text, field });
  const titles = (list, skip) => list.filter((y) => y !== skip).map((y) => [String(y.title?.en || '').trim().toLowerCase(), String(y.title?.sl || '').trim().toLowerCase()]);
  const dupe = (x, list) => { const en = String(x.title?.en || '').trim().toLowerCase(), sl = String(x.title?.sl || '').trim().toLowerCase(); return titles(list, x).some(([e, l]) => (en && e === en) || (sl && l === sl)); };
  pfChanged('p').forEach(({ x, was }) => {
    const name = x.title.en || x.slug, what = was ? 'edited' : 'new';
    if (blank(x.description?.en)) add('warn', 'p', x, `${name}: no English description — the search snippet, the card and the preview image will be empty.`, 'd-en');
    else if (String(x.description.en).trim().length > 160) add('info', 'p', x, `${name}: the English description is ${String(x.description.en).trim().length} characters — search engines cut it at about 160.`, 'd-en');
    if (blank(x.title?.sl)) add('warn', 'p', x, `${name}: no Slovenian title — /sl/ shows the English one.`, 't-sl');
    if (blank(x.description?.sl)) add('warn', 'p', x, `${name}: no Slovenian description.`, 'd-sl');
    if (!blank(x.details?.en) && blank(x.details?.sl)) add('info', 'p', x, `${name}: details are English only.`, 'x-sl');
    if (dupe(x, S.projects)) add('warn', 'p', x, `${name}: another project has the same title.`, 't-en');
    if (x.featured && x.hidden) add('warn', 'p', x, `${name}: featured but hidden — it will not show on the home page.`, 'feat');
    else if (x.hidden) add('info', 'p', x, `${name} (${what}): hidden — not on the site, no page, not in the sitemap.`, 'hid');
    if (!was && !x.photos.length && !x.model) add('info', 'p', x, `${name}: new sheet without photos or a 3D model — the site shows the category drawing.`, 'photo-in');
  });
  const feat = S.projects.filter((q) => q.featured && !q.hidden).length;
  if (feat > 4 && pfChanged('p').some(({ x, was }) => x.featured && (!was || !was.featured))) add('info', 'p', null, `${feat} projects are featured — the home page shows the first four in sheet order (Arrange tab).`, '');
  pfChanged('n').forEach(({ x, was }) => {
    const name = x.title.en || x.slug;
    if (blank(x.summary?.en)) add('warn', 'n', x, `${name}: no English summary — the card on #news and the search snippet will be empty.`, 'n-s-en');
    if (blank(x.body?.en)) add('warn', 'n', x, `${name}: no English article.`, 'n-b-en');
    if (blank(x.title?.sl)) add('warn', 'n', x, `${name}: no Slovenian headline.`, 'n-t-sl');
    if (blank(x.summary?.sl)) add('warn', 'n', x, `${name}: no Slovenian summary.`, 'n-s-sl');
    if (!blank(x.body?.en) && blank(x.body?.sl)) add('info', 'n', x, `${name}: the article is English only.`, 'n-b-sl');
    if (dupe(x, S.news)) add('warn', 'n', x, `${name}: another post has the same headline.`, 'n-t-en');
    if (x.hidden) add('info', 'n', x, `${name}: draft — stays off the site and out of the feed.`, 'n-hid');
    else if (x.date > today()) add('info', 'n', x, `${name}: scheduled — goes live with the first site build on ${x.date}.`, 'n-date');
    if (!was && !x.photos.length) add('info', 'n', x, `${name}: no photo — the link preview is a drawn card.`, 'photo-in');
  });
  if (settingsChanged()) add('info', 's', null, 'Settings changed — the price list, estimate, promotion, gift cards, FAQ or links on the site follow this publish.', '');
  return out;
}
function pfView() {
  if (!S.user || !changeCount()) return '';
  const items = pfItems(), warns = items.filter((i) => i.level === 'warn').length;
  const open = PF.open == null ? warns > 0 : PF.open;
  const sum = items.length ? `${warns ? `${warns} warning${warns === 1 ? '' : 's'}` : ''}${warns && items.length - warns ? ' · ' : ''}${items.length - warns ? `${items.length - warns} note${items.length - warns === 1 ? '' : 's'}` : ''}` : 'nothing to flag';
  return `<details class="pf${warns ? ' pf--warn' : ''}" id="pf"${open ? ' open' : ''}><summary><span class="nk-label">Before you publish</span><b>${sum}</b><span class="pf__hint">Ctrl+S publishes · nothing here blocks the publish</span></summary>
    ${items.length ? `<ul class="pf__list">${items.map((i) => `<li class="pf__item is-${i.level}"><span class="pf__dot" aria-hidden="true"></span><span>${esc(i.text)}</span>${i.x ? `<button type="button" class="td-miss" data-todo-go="${i.kind}|${esc(i.x.slug)}|${i.field}">open →</button>` : ''}</li>`).join('')}</ul>` : '<p class="ad-small pf__ok">The changed sheets have both languages, a description and no duplicate titles.</p>'}
  </details>`;
}
function pfRefresh() { // re-draw the panel in place (edits do not re-render the whole dashboard)
  const old = document.getElementById('pf'), html = S.user ? pfView() : '';
  if (old) { if (html) { PF.open = old.open; old.outerHTML = html; } else old.remove(); }
  else if (html) { const bar = root.querySelector('.ad-main'); if (bar) bar.insertAdjacentHTML('beforebegin', html); }
}
function pfBadge(kind, x) { const n = TODO_CHECKS.filter((c) => c.kind === kind && c.test(x)).length; return n ? ` · <span class="pf-badge" title="Open To do for the list">${n} to do</span>` : ''; }
function pfKey(e) { // Ctrl+S / Cmd+S = publish
  if (!(e.ctrlKey || e.metaKey) || e.altKey || String(e.key).toLowerCase() !== 's') return false;
  e.preventDefault();
  if (!S.user) return true;
  if (S.busy) return true;
  if (!changeCount()) { S.notice = 'Nothing to publish — no changes since the last save.'; S.error = ''; render(); return true; }
  publish();
  return true;
}

// ---------- Translate (tab "EN ⇄ SL": every English/Slovenian text pair side by side, with checks) ----------
// Lists the title/description/details of each project and the headline/summary/article of each news post, English
// on the left (read-only), Slovenian on the right (editable, same as the field in the editor). Checks each pair: missing
// SL, SL identical to EN, numbers that differ (256 vs 265), very different length, different number of list items or
// paragraphs. "Copy for translation" copies the open texts as blocks ("### p:slug:field" + English) for a translator;
// "Paste translations" fills them back in. Only changes S.projects / S.news in memory; nothing is saved until Publish.
// Remove: this block, the "EN ⇄ SL" tab in tabsView(), the isTr() lines in listView()/editorView(), the data-tr lines
// in the click and input handlers and the "Translate" rules at the end of admin.css.
const isTr = () => S.tab === 'translate';
const TR = { f: 'check', kind: 'all', msg: '', paste: false };
const TR_FIELDS = [
  { kind: 'p', f: 'title', label: 'Title', rows: 1, field: 't-sl' },
  { kind: 'p', f: 'description', label: 'One-line description', rows: 2, field: 'd-sl' },
  { kind: 'p', f: 'details', label: 'Details', rows: 5, field: 'x-sl' },
  { kind: 'n', f: 'title', label: 'Headline', rows: 1, field: 'n-t-sl' },
  { kind: 'n', f: 'summary', label: 'Summary', rows: 3, field: 'n-s-sl' },
  { kind: 'n', f: 'body', label: 'Article', rows: 10, field: 'n-b-sl' },
];
const TR_VIEWS = [['check', 'Needs a look'], ['miss', 'Missing Slovenian'], ['all', 'All texts']];
const TR_KINDS = [['all', 'Projects + news'], ['p', 'Projects'], ['n', 'News']];
// Numbers as written (1,5 = 1.5), ignoring "3D"/"2D"; returned sorted so the order of the sentence doesn't matter.
function trNums(s) { return (String(s).match(/\d+(?:[.,]\d+)?(?![\d]*\s?[dD]\b)/g) || []).map((n) => n.replace(',', '.')).sort(); }
const trListN = (s) => String(s).split('\n').filter((l) => /^\s*(-|\d+[.)])\s+/.test(l)).length;
const trParaN = (s) => String(s).split(/\n{2,}/).filter((b) => b.trim()).length;
function trChecks(en, sl) {
  en = String(en || ''); sl = String(sl || '');
  const out = [], E = en.trim(), L = sl.trim();
  if (!E && !L) return out;
  if (!E) { out.push({ id: 'only', t: 'Only Slovenian — no English text' }); return out; }
  if (!L) { out.push({ id: 'miss', t: 'Slovenian missing — English is shown on /sl/' }); return out; }
  if (E === L && E.split(/\s+/).length > 2) out.push({ id: 'same', t: 'Same as English' });
  const a = trNums(E), b = trNums(L);
  if (a.join('|') !== b.join('|')) {
    const left = (x, y) => { const r = y.slice(); return x.filter((n) => { const i = r.indexOf(n); if (i < 0) return true; r.splice(i, 1); return false; }); };
    const onlyE = left(a, b), onlyL = left(b, a);
    out.push({ id: 'num', t: 'Numbers differ' + (onlyE.length ? ' · EN only: ' + onlyE.join(', ') : '') + (onlyL.length ? ' · SL only: ' + onlyL.join(', ') : '') });
  }
  if (E.length >= 40) {
    const r = L.length / E.length;
    if (r < 0.5) out.push({ id: 'len', t: `Much shorter than English (${Math.round(r * 100)} %)` });
    else if (r > 2) out.push({ id: 'len', t: `Much longer than English (${Math.round(r * 100)} %)` });
  }
  const la = trListN(E), lb = trListN(L);
  if (la !== lb) out.push({ id: 'list', t: `List items: EN ${la} · SL ${lb}` });
  const pa = trParaN(E), pb = trParaN(L);
  if (pa !== pb && la === lb) out.push({ id: 'para', t: `Paragraphs: EN ${pa} · SL ${pb}` });
  return out;
}
function trItems() { // every non-empty pair, in site order
  const out = [];
  const add = (kind, list) => list.forEach((x) => TR_FIELDS.filter((d) => d.kind === kind).forEach((d) => {
    const v = x[d.f] || {}, en = v.en || '', sl = v.sl || '';
    if (!String(en).trim() && !String(sl).trim()) return;
    out.push({ kind, x, d, key: `${kind}:${x.slug}:${d.f}`, en, sl, cs: trChecks(en, sl) });
  }));
  add('p', S.projects);
  add('n', sortNews(S.news));
  return out;
}
function trShown(items) {
  return items.filter((it) => (TR.kind === 'all' || it.kind === TR.kind) &&
    (TR.f === 'all' || (TR.f === 'miss' ? it.cs.some((c) => c.id === 'miss') : it.cs.length)));
}
const trCount = () => trItems().filter((it) => it.cs.length).length;
function trListView() {
  const items = trItems(), done = items.filter((it) => it.sl.trim()).length;
  const n = (f, k) => items.filter((it) => (k === 'all' || it.kind === k) && (f === 'all' || (f === 'miss' ? it.cs.some((c) => c.id === 'miss') : it.cs.length))).length;
  const pct = items.length ? Math.round(done / items.length * 100) : 100;
  return `<div class="ad-list">
    ${tabsView()}
    <div class="td-sum tr-sum"><p class="ad-small"><b>${done} / ${items.length}</b> texts have Slovenian · ${items.filter((it) => it.cs.length).length} to look at</p>
      <div class="tr-meter" role="img" aria-label="${pct} % translated"><span style="width:${pct}%"></span></div></div>
    <div class="ad-items tr-filters">
      <p class="nk-label tr-fl">Show</p>
      ${TR_VIEWS.map(([id, label]) => `<div class="ad-item${id === TR.f ? ' is-sel' : ''}"><button type="button" class="ad-item__main" data-tr-f="${id}" aria-pressed="${id === TR.f}"><span class="ad-item__t">${label}</span><span class="ad-item__m">${n(id, TR.kind)} text${n(id, TR.kind) === 1 ? "" : "s"}</span></button></div>`).join('')}
      <p class="nk-label tr-fl">In</p>
      ${TR_KINDS.map(([id, label]) => `<div class="ad-item${id === TR.kind ? ' is-sel' : ''}"><button type="button" class="ad-item__main" data-tr-k="${id}" aria-pressed="${id === TR.kind}"><span class="ad-item__t">${label}</span><span class="ad-item__m">${n(TR.f, id)} text${n(TR.f, id) === 1 ? "" : "s"}</span></button></div>`).join('')}
    </div>
  </div>`;
}
function trChips(cs) {
  return cs.length ? cs.map((c) => `<span class="tr-chip tr-chip--${c.id}">${esc(c.t)}</span>`).join('') : '<span class="tr-chip tr-chip--ok">OK</span>';
}
function trRow(it) {
  const id = 'tr-' + it.key.replace(/[^a-z0-9]+/gi, '-');
  const name = it.x.title?.en || it.x.slug;
  return `<li class="tr-row${it.cs.length ? ' is-flag' : ''}" data-tr-row="${esc(it.key)}">
    <div class="tr-row__h">
      <span class="nk-label">${it.kind === 'n' ? 'News · ' + esc(it.x.date) : esc(it.x.category) + ' · ' + esc(it.x.year)} · ${esc(it.d.label)}</span>
      <button type="button" class="td-row__t" data-todo-go="${it.kind}|${esc(it.x.slug)}|${it.d.field}" title="Open in the editor">${esc(name)}</button>
    </div>
    <div class="tr-pair">
      <div class="tr-col"><span class="tr-lang" id="${id}-en-l">EN</span><div class="tr-en" aria-labelledby="${id}-en-l">${esc(it.en) || '<em>—</em>'}</div></div>
      <div class="tr-col"><label class="tr-lang" for="${id}">SL <span class="vh">${esc(it.d.label)} · ${esc(name)}</span></label>
        <textarea class="nk-input tr-sl" id="${id}" data-tr="${esc(it.key)}" rows="${Math.max(it.d.rows, Math.min(14, Math.ceil(String(it.en).length / 70) + String(it.en).split('\n').length - 1))}" lang="sl" spellcheck="true">${esc(it.sl)}</textarea></div>
    </div>
    <div class="tr-chips" id="${id}-c" aria-live="polite">${trChips(it.cs)}</div>
  </li>`;
}
function trView() {
  const items = trShown(trItems());
  const open = trItems().filter((it) => !it.sl.trim() && it.en.trim());
  return `<div class="ad-editor">
    <div class="ad-editor__head"><div><p class="nk-label">EN ⇄ SL · ${esc(TR_VIEWS.find(([i]) => i === TR.f)[1])} · ${esc(TR_KINDS.find(([i]) => i === TR.kind)[1])}</p><h2 class="sub">Translation workspace</h2></div>
      <div class="tr-tools">
        <button type="button" class="nk-btn nk-btn--sm" data-tr-next ${items.some((it) => it.cs.length) ? '' : 'disabled'}>Next to check ↓</button>
        <button type="button" class="nk-btn nk-btn--sm" data-tr-copy ${open.length ? '' : 'disabled'}>Copy ${open.length} for translation</button>
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tr-paste aria-expanded="${TR.paste}">Paste translations</button>
      </div></div>
    <p class="ad-small">English on the left, Slovenian on the right — type in the right column, it is the same field as in the editor. The checks
      look for missing text, Slovenian identical to English, numbers that differ, very different length and a different number of list items or
      paragraphs. Nothing is saved until you press Publish.</p>
    <p class="ad-small tr-msg" role="status" aria-live="polite">${esc(TR.msg)}</p>
    ${TR.paste ? `<div class="ad-sec tr-paste">
      <label class="nk-label" for="tr-in">Paste translations</label>
      <p class="ad-small">Paste the text you got back. Each block starts with its “### p:slug:field” line, exactly as copied; the text under it becomes the Slovenian version.</p>
      <textarea class="nk-input" id="tr-in" rows="8" lang="sl" spellcheck="false"></textarea>
      <div class="tr-tools"><button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-tr-apply>Fill in</button><button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tr-paste>Cancel</button></div>
    </div>` : ''}
    ${items.length ? `<ol class="tr-list">${items.map(trRow).join('')}</ol>`
      : `<div class="ad-empty"><span class="nk-tag nk-tag--ok">Complete</span><p class="lead">${TR.f === 'all' ? 'No texts here yet.' : 'Every text here has a Slovenian version that passes the checks.'}</p></div>`}
  </div>`;
}
function trFind(key) {
  const [kind, slug, f] = key.split(':');
  const x = (kind === 'n' ? S.news : S.projects).find((y) => y.slug === slug);
  return x && TR_FIELDS.some((d) => d.kind === kind && d.f === f) ? { x, f } : null;
}
function trInput(el) {
  const r = trFind(el.dataset.tr); if (!r) return;
  (r.x[r.f] ||= { en: '', sl: '' }).sl = el.value;
  const v = r.x[r.f], cs = trChecks(v.en, v.sl);
  const box = document.getElementById(el.id + '-c'); if (box) box.innerHTML = trChips(cs);
  el.closest('.tr-row')?.classList.toggle('is-flag', cs.length > 0);
  const list = root.querySelector('.ad-list'); if (list) list.outerHTML = trListView();
  const tab = root.querySelector('[data-tab="translate"] span'); if (tab) tab.textContent = trCount();
  const open = trItems().filter((it) => !it.sl.trim() && it.en.trim()).length, cp = root.querySelector('[data-tr-copy]');
  if (cp) { cp.textContent = `Copy ${open} for translation`; cp.disabled = !open; }
  const nx = root.querySelector('[data-tr-next]'); if (nx) nx.disabled = !root.querySelector('.tr-row.is-flag');
  S.notice = '';
  updatePublish();
}
function trNext() {
  const all = [...root.querySelectorAll('.tr-row.is-flag .tr-sl')];
  if (!all.length) { TR.msg = 'Nothing left to check here.'; root.querySelector('.tr-msg').textContent = TR.msg; return; }
  const curI = all.indexOf(document.activeElement);
  const el = all[(curI + 1) % all.length];
  el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true });
}
async function trCopy() {
  const open = trItems().filter((it) => !it.sl.trim() && it.en.trim());
  const text = 'Translate each block into Slovenian. Keep every “###” line unchanged, keep numbers, units, names and the “- ” list lines.\n\n' +
    open.map((it) => `### ${it.key}\n${String(it.en).trim()}`).join('\n\n') + '\n';
  try { await navigator.clipboard.writeText(text); TR.msg = `Copied ${open.length} English text${open.length === 1 ? '' : 's'}. Paste the translation back with “Paste translations”.`; }
  catch { TR.msg = 'Could not copy to the clipboard in this browser.'; }
  root.querySelector('.tr-msg').textContent = TR.msg;
}
function trApply() {
  const src = document.getElementById('tr-in')?.value || '';
  const blocks = src.split(/^###[ \t]*/m).slice(1);
  let filled = 0, replaced = 0; const bad = [];
  blocks.forEach((b) => {
    const nl = b.indexOf('\n'), key = (nl < 0 ? b : b.slice(0, nl)).trim(), text = nl < 0 ? '' : b.slice(nl + 1).replace(/\s+$/, '').replace(/^\n+/, '');
    const r = trFind(key);
    if (!r || !text) { bad.push(key || '(empty)'); return; }
    const v = (r.x[r.f] ||= { en: '', sl: '' });
    if (String(v.sl || '').trim() && v.sl !== text) replaced++;
    v.sl = text; filled++;
  });
  TR.msg = !blocks.length ? 'No “### p:slug:field” lines found — paste the text exactly as it came back.'
    : `Filled in ${filled} text${filled === 1 ? '' : 's'}${replaced ? ` (${replaced} replaced an existing Slovenian text)` : ''}${bad.length ? ` · not used: ${bad.slice(0, 4).join(', ')}${bad.length > 4 ? '…' : ''}` : ''}. Check them below, then Publish.`;
  if (filled) { TR.paste = false; TR.f = 'all'; }
  render();
  document.querySelector(filled ? '.tr-msg' : '#tr-in')?.focus?.();
}
function trAct(b) {
  if (b.dataset.trF != null) { TR.f = b.dataset.trF; TR.msg = ''; render(); document.querySelector(`[data-tr-f="${TR.f}"]`)?.focus(); return; }
  if (b.dataset.trK != null) { TR.kind = b.dataset.trK; TR.msg = ''; render(); document.querySelector(`[data-tr-k="${TR.kind}"]`)?.focus(); return; }
  if (b.dataset.trNext != null) { trNext(); return; }
  if (b.dataset.trCopy != null) { trCopy(); return; }
  if (b.dataset.trPaste != null) { TR.paste = !TR.paste; TR.msg = ''; render(); (TR.paste ? document.getElementById('tr-in') : document.querySelector('[data-tr-paste]'))?.focus(); return; }
  if (b.dataset.trApply != null) { trApply(); }
}

// ---------- Arrange (tab "Arrange": the order of the projects as one board, with the home page and sheet numbers) ----------
// Drag a project by its ⠿ handle (mouse or touch), or focus the handle and use ↑ ↓ / PgUp PgDn / Home End, or type a
// position. Shows what the site derives from the order: the sheet numbers (NK-YY-NN, counted over visible projects, as
// sheetNo() in app.js) and the home page (hero + the first four ★ featured, as featured() in app.js). Only reorders
// S.projects and toggles ★; nothing is saved until Publish. Remove: this block, the "Arrange" tab in tabsView(), the
// isArr() lines in listView()/editorView(), the data-ar line in the click handler, the data-ar-pos line in the change
// handler and the "Arrange" rules at the end of admin.css.
const isArr = () => S.tab === 'arrange';
const AR = { undo: [], drag: null };
const AR_SORTS = [['year', 'Newest first'], ['feat', 'Featured first'], ['cat', 'By category'], ['pub', 'Published order']];
const arVisible = (list) => list.filter((p) => !p.hidden);
function arSheet(list, p) { // same rule as sheetNo() in app.js
  const v = arVisible(list), i = v.indexOf(p);
  return i < 0 ? '' : 'NK-' + String(p.year).slice(2) + '-' + String(i + 1).padStart(2, '0');
}
function arHome(list) { // same rule as featured() in app.js
  const v = arVisible(list), f = v.filter((p) => p.featured);
  return (f.length ? f : v).slice(0, 4);
}
function arSaved() { try { return JSON.parse(S.savedJson || '[]'); } catch { return []; } }
function arWas() { // slug -> published sheet number
  const saved = arSaved(), m = new Map();
  saved.forEach((p) => m.set(p.slug, arSheet(saved, p)));
  return m;
}
function arOrderChanged() {
  const a = arSaved().map((p) => p.slug).join('|');
  return a !== S.projects.filter((p) => !p._new).map((p) => p.slug).join('|');
}
let arLive = null;
function arSay(msg) {
  if (!arLive) { arLive = document.createElement('p'); arLive.className = 'ar-live'; arLive.setAttribute('aria-live', 'polite'); document.body.appendChild(arLive); }
  arLive.textContent = ''; setTimeout(() => { arLive.textContent = msg; }, 30);
}
function arPush() { AR.undo.push(S.projects.map((p) => p.slug)); if (AR.undo.length > 50) AR.undo.shift(); }
function arApply(slugs) {
  const by = new Map(S.projects.map((p) => [p.slug, p]));
  const out = slugs.map((s) => by.get(s)).filter(Boolean);
  S.projects.forEach((p) => { if (!out.includes(p)) out.unshift(p); }); // anything added since keeps its place on top
  S.projects = out;
}
function arMove(from, to) {
  const n = S.projects.length;
  to = Math.max(0, Math.min(n - 1, to));
  if (from === to || from < 0) return false;
  arPush();
  const [p] = S.projects.splice(from, 1);
  S.projects.splice(to, 0, p);
  const no = arSheet(S.projects, p);
  arSay(`${p.title.en || p.slug}: position ${to + 1} of ${n}${no ? ', sheet ' + no : ''}.`);
  return true;
}
function arFocus(id) {
  const el = document.getElementById(id);
  if (el) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest' }); }
}
function arSort(kind) {
  arPush();
  const idx = new Map(S.projects.map((p, i) => [p, i]));
  const stable = (cmp) => S.projects.slice().sort((a, b) => cmp(a, b) || idx.get(a) - idx.get(b));
  if (kind === 'year') S.projects = stable((a, b) => (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0));
  if (kind === 'feat') S.projects = stable((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0));
  if (kind === 'cat') S.projects = stable((a, b) => { const x = CATEGORIES.indexOf(a.category), y = CATEGORIES.indexOf(b.category); return (x < 0 ? 99 : x) - (y < 0 ? 99 : y); });
  if (kind === 'pub') arApply(arSaved().map((p) => p.slug));
  arSay(`Sorted: ${AR_SORTS.find(([k]) => k === kind)[1].toLowerCase()}.`);
}
function arThumb(p) {
  if (p.photos && p.photos.length) return `<img src="${esc(previewUrl(p.photos[0]))}" alt="">`;
  const d = p.drawing || { CAD: 'cad', Mechanical: 'mech', IoT: 'iot', Embedded: 'embedded' }[p.category] || 'cad';
  return (window.NK_DRAWINGS || {})[d] || (window.NK_DRAWINGS || {}).cad || '';
}
function arListView() {
  const home = arHome(S.projects), feat = arVisible(S.projects).filter((p) => p.featured);
  const was = arWas(), moved = S.projects.filter((p) => !p.hidden && was.get(p.slug) && was.get(p.slug) !== arSheet(S.projects, p)).length;
  return `<div class="ad-list">
    ${tabsView()}
    <div class="ar-side">
      <section class="ar-box" aria-labelledby="ar-home-h">
        <p class="nk-label" id="ar-home-h">Home page · after publishing</p>
        ${home.length ? `<ol class="ar-home">${home.map((p, i) => `<li><span class="nk-label">${i === 0 ? '1 · hero' : i + 1}</span><span class="ar-home__t">${esc(p.title.en || 'Untitled')}</span><span class="nk-label">${esc(arSheet(S.projects, p))}</span></li>`).join('')}</ol>`
          : '<p class="ad-small">No visible projects.</p>'}
        <p class="ad-small">${feat.length ? `${feat.length} ★ featured — the first four in this order are on the home page.` : 'Nothing is ★ featured, so the home page shows the first four projects.'}</p>
      </section>
      <section class="ar-box" aria-labelledby="ar-sort-h">
        <p class="nk-label" id="ar-sort-h">Sort all</p>
        <div class="ar-tools">${AR_SORTS.map(([k, l]) => `<button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-ar="sort:${k}">${l}</button>`).join('')}</div>
        <button type="button" class="nk-btn nk-btn--sm" data-ar="undo" ${AR.undo.length ? '' : 'disabled'}>↶ Undo${AR.undo.length ? ` (${AR.undo.length})` : ''}</button>
      </section>
      <p class="ad-small ar-sum">${arOrderChanged() ? `<b>Order changed.</b> ${moved ? `${moved} sheet number${moved > 1 ? 's' : ''} will change.` : 'Sheet numbers stay the same.'} Press Publish to put it on the site.` : 'Same order as on the site.'}</p>
    </div>
  </div>`;
}
function arView() {
  const n = S.projects.length, home = arHome(S.projects), was = arWas();
  const card = (p, i) => {
    const no = arSheet(S.projects, p), old = was.get(p.slug), h = home.indexOf(p);
    const t = esc(p.title.en || 'Untitled');
    const flags = [
      h === 0 ? '<span class="nk-tag nk-tag--ok">Home · hero</span>' : h > 0 ? `<span class="nk-tag nk-tag--ok">Home · ${h + 1}</span>` : '',
      p.featured && !p.hidden && h < 0 ? '<span class="nk-tag" title="Only the first four featured projects are on the home page">★ not on home</span>' : '',
      p.hidden ? '<span class="nk-tag">Hidden · no sheet</span>' : '',
      p._new ? '<span class="nk-tag nk-tag--rev">New</span>' : '',
    ].join('');
    return `<li class="ar-card${p.hidden ? ' is-hidden' : ''}" data-slug="${esc(p.slug)}">
      <button type="button" class="ar-handle" id="ar-h-${esc(p.slug)}" data-ar-h="${i}" aria-describedby="ar-help"
        aria-label="Move ${t}, position ${i + 1} of ${n}">⠿</button>
      <span class="ar-pos nk-label">${String(i + 1).padStart(2, '0')}</span>
      <span class="nk-sheet__art ar-thumb" aria-hidden="true">${arThumb(p)}</span>
      <span class="ar-main">
        <span class="ar-no nk-label">${no ? esc(no) : '—'}${old && no && old !== no ? ` <s>${esc(old)}</s>` : ''}</span>
        <button type="button" class="ar-t" data-ar="open:${esc(p.slug)}" title="Open in the editor">${t}</button>
        <span class="ar-sl">${esc(p.title.sl || '— no Slovenian title')}</span>
        <span class="ar-m nk-label">${esc(p.category)} · ${esc(p.year)}${p.photos.length ? ' · photo' : ''}${p.model ? ' · 3D' : ''}</span>
        ${flags ? `<span class="ar-flags">${flags}</span>` : ''}
      </span>
      <span class="ar-ctl">
        <button type="button" class="ar-star" id="ar-f-${esc(p.slug)}" data-ar="feat:${esc(p.slug)}" aria-pressed="${!!p.featured}" title="Featured on the home page">${p.featured ? '★' : '☆'}<span class="ar-vh"> Featured: ${t}</span></button>
        <button type="button" class="ar-btn" id="ar-t-${esc(p.slug)}" data-ar="top:${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move ${t} to the top">⤒</button>
        <button type="button" class="ar-btn" id="ar-b-${esc(p.slug)}" data-ar="bottom:${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="Move ${t} to the bottom">⤓</button>
        <input class="nk-input ar-in" id="ar-p-${esc(p.slug)}" data-ar-pos="${i}" type="number" inputmode="numeric" min="1" max="${n}" value="${i + 1}" aria-label="Position of ${t} (1 to ${n})">
      </span>
    </li>`;
  };
  return `<div class="ad-editor">
    <div class="ad-editor__head"><div><p class="nk-label">Arrange · ${n} projects</p><h2 class="sub">Order on the site</h2></div></div>
    <p class="ad-small" id="ar-help">Drag a project by its ⠿ handle, or focus the handle and use ↑ ↓ (PgUp / PgDn = 5 places, Home / End = top / bottom),
      or type a position. This order is the order on #work, it sets the sheet numbers (NK-YY-NN, crossed out = the number on the site now)
      and which ★ featured projects reach the home page. Project links use the URL name, so they keep working. Nothing changes on the site until you press Publish.</p>
    <ol class="ar-board" aria-label="Projects in site order">${S.projects.map(card).join('')}</ol>
  </div>`;
}
function arAct(b) {
  const [cmd, arg] = b.dataset.ar.split(/:(.*)/s);
  if (cmd === 'sort') { arSort(arg); render(); return; }
  if (cmd === 'undo') { const prev = AR.undo.pop(); if (prev) { arApply(prev); arSay('Undone.'); } render(); if (!AR.undo.length) arFocus('ar-h-' + (S.projects[0]?.slug || '')); return; }
  if (cmd === 'open') { S.tab = 'projects'; S.sel = arg; S.query = ''; render(); document.getElementById('t-en')?.focus(); return; }
  if (cmd === 'feat') {
    const p = S.projects.find((x) => x.slug === arg);
    if (p) { p.featured = !p.featured; arSay(`${p.title.en || p.slug}: ${p.featured ? 'featured' : 'not featured'}.`); render(); }
    return;
  }
  const i = +arg, p = S.projects[i];
  if ((cmd === 'top' || cmd === 'bottom') && p && arMove(i, cmd === 'top' ? 0 : S.projects.length - 1)) { render(); arFocus('ar-h-' + p.slug); }
}
function arPos(input) {
  if (input.dataset.done) return; // Enter already handled it (the change event follows when the field is replaced)
  input.dataset.done = '1';
  const i = +input.dataset.arPos, p = S.projects[i], to = parseInt(input.value, 10) - 1;
  if (!p) return;
  if (Number.isFinite(to) && arMove(i, to)) { render(); arFocus('ar-p-' + p.slug); document.getElementById('ar-p-' + p.slug)?.select(); }
  else { input.value = i + 1; delete input.dataset.done; }
}
document.addEventListener('keydown', (e) => { pfKey(e); }); // Publishing safety package (2026-11-03): Ctrl+S / Cmd+S anywhere
root.addEventListener('toggle', (e) => { if (e.target && e.target.id === 'pf') PF.open = e.target.open; }, true); // remember whether the list is folded
root.addEventListener('keydown', (e) => {
  if (tabKey(e)) return; // admin accessibility package (2026-11-11)
  if (isTb() && tbKey(e)) return;
  if (!isArr()) return;
  if (e.target.dataset.arPos != null && e.key === 'Enter') { e.preventDefault(); arPos(e.target); return; }
  const h = e.target.closest('[data-ar-h]');
  if (!h || e.altKey || e.ctrlKey || e.metaKey) return;
  const i = +h.dataset.arH, n = S.projects.length;
  const to = { ArrowUp: i - 1, ArrowDown: i + 1, PageUp: i - 5, PageDown: i + 5, Home: 0, End: n - 1 }[e.key];
  if (to == null) return;
  e.preventDefault();
  const p = S.projects[i];
  if (arMove(i, to)) { render(); arFocus('ar-h-' + p.slug); }
});
root.addEventListener('pointerdown', (e) => {
  const h = isArr() && e.target.closest('[data-ar-h]');
  if (!h || e.button > 0) return;
  e.preventDefault();
  const li = h.closest('.ar-card');
  try { h.setPointerCapture(e.pointerId); } catch {}
  AR.drag = { li, h, ol: li.parentElement, id: e.pointerId, y: e.clientY, moved: false, from: +h.dataset.arH, timer: 0 };
  li.classList.add('is-drag');
});
function arDragTo(y) {
  const d = AR.drag, li = d.li;
  let before = null;
  for (const s of d.ol.children) {
    if (s === li) continue;
    const r = s.getBoundingClientRect();
    if (y < r.top + r.height / 2) { before = s; break; }
  }
  if (li.nextElementSibling !== before) { d.ol.insertBefore(li, before); try { d.h.setPointerCapture(d.id); } catch {} } // moving the node drops the capture
}
window.addEventListener('pointermove', (e) => {
  const d = AR.drag;
  if (!d || e.pointerId !== d.id) return;
  if (!d.moved && Math.abs(e.clientY - d.y) < 4) return;
  d.moved = true; d.y = e.clientY;
  arDragTo(e.clientY);
  clearInterval(d.timer);
  const edge = 64, v = e.clientY < edge ? -14 : e.clientY > window.innerHeight - edge ? 14 : 0;
  if (v) d.timer = setInterval(() => { window.scrollBy(0, v); if (AR.drag) arDragTo(AR.drag.y); }, 16);
});
function arDrop(e) {
  const d = AR.drag;
  if (!d || e.pointerId !== d.id) return;
  clearInterval(d.timer);
  AR.drag = null;
  d.li.classList.remove('is-drag');
  const to = [...d.ol.children].indexOf(d.li), p = S.projects[d.from];
  if (e.type === 'pointercancel' || !d.moved || !p) { render(); return; }
  arMove(d.from, to);
  render(); arFocus('ar-h-' + p.slug);
}
window.addEventListener('pointerup', arDrop);
window.addEventListener('pointercancel', arDrop);

// ---------- Table (tab "Table": every project as one row of a spreadsheet, with bulk edit and Excel copy/paste) ----------
// Category, year, materials, ★ featured and hidden of all projects in one grid, in site order. Edit a cell directly
// (Enter / Shift+Enter = next / previous row, ↑ ↓ in the materials column), tick rows and change them together, or copy the
// table to Excel and paste it back (rows are matched by URL name; an empty cell changes nothing). Cells that differ from the
// site are marked; ↶ Undo reverts the last bulk change or paste. Only changes S.projects in memory; nothing is saved until
// Publish. Added 2026-10-29. Remove: this block, the "Table" tab in tabsView(), the isTb() lines in listView()/editorView(),
// the data-tb lines in the click, input, change and keydown handlers and the "Table" rules at the end of admin.css.
const isTb = () => S.tab === 'table';
const TB = { f: 'all', sel: new Set(), undo: [], msg: '', paste: false, last: null, bulk: { cat: '', year: '', mat: '', matMode: 'set' } };
const TB_COLS = [['category', 'Category'], ['year', 'Year'], ['materials', 'Materials'], ['featured', 'Featured'], ['hidden', 'Hidden']];
const TB_YES = /^(yes|y|da|true|1|x|★)$/i, TB_NO = /^(no|n|ne|false|0|-|☆)$/i;
function tbSavedMap() { const m = new Map(); arSaved().forEach((p) => m.set(p.slug, p)); return m; }
const tbVal = (p, f) => f === 'featured' || f === 'hidden' ? !!p[f] : f === 'year' ? String(p.year ?? '') : String(p[f] ?? '');
function tbChanged(p, f, saved) { const o = saved.get(p.slug); return o ? tbVal(o, f) !== tbVal(p, f) : !!p._new; }
function tbSet(p, f, v, saved) { // keeps projects.json clean: a false flag the file never had is removed again, not written
  if (f === 'featured' || f === 'hidden') { const o = saved.get(p.slug); if (v) p[f] = true; else if (o && !(f in o)) delete p[f]; else p[f] = false; }
  else if (f === 'year') p.year = /^\d+$/.test(String(v).trim()) ? parseInt(v, 10) : v;
  else p[f] = v;
}
const TB_VIEWS = [['all', 'All projects', () => true], ['nomat', 'Materials empty', (p) => !String(p.materials || '').trim()],
  ['feat', '★ Featured', (p) => !!p.featured], ['hid', 'Hidden', (p) => !!p.hidden], ['chg', 'Changed, not published', (p, s) => TB_COLS.some(([f]) => tbChanged(p, f, s))]]
  .concat(CATEGORIES.map((c) => ['c:' + c, c, (p) => p.category === c]));
function tbShown() { const s = tbSavedMap(), v = TB_VIEWS.find(([k]) => k === TB.f) || TB_VIEWS[0]; return S.projects.filter((p) => v[2](p, s)); }
function tbSummary() {
  const s = tbSavedMap(); let vals = 0, rows = 0;
  S.projects.forEach((p) => { const n = TB_COLS.filter(([f]) => tbChanged(p, f, s)).length; vals += n; if (n) rows++; });
  return { vals, rows };
}
function tbListView() {
  const s = tbSavedMap(), sum = tbSummary(), noMat = S.projects.filter((p) => !String(p.materials || '').trim()).length;
  const item = ([id, label, fn]) => { const n = S.projects.filter((p) => fn(p, s)).length;
    return `<div class="ad-item${id === TB.f ? ' is-sel' : ''}"><button type="button" class="ad-item__main" data-tb-f="${esc(id)}" aria-pressed="${id === TB.f}"><span class="ad-item__t">${esc(label)}</span><span class="ad-item__m">${n} project${n === 1 ? '' : 's'}</span></button></div>`; };
  return `<div class="ad-list">
    ${tabsView()}
    <div class="td-sum tb-sum"><p class="ad-small" id="tb-sum"><b>${S.projects.length}</b> projects · <b>${noMat}</b> without materials${sum.vals ? ` · <b>${sum.vals}</b> value${sum.vals === 1 ? '' : 's'} changed in ${sum.rows} project${sum.rows === 1 ? '' : 's'}` : ''}</p></div>
    <div class="ad-items tr-filters">
      <p class="nk-label tr-fl">Show</p>${TB_VIEWS.slice(0, 5).map(item).join('')}
      <p class="nk-label tr-fl">Category</p>${TB_VIEWS.slice(5).map(item).join('')}
    </div>
  </div>`;
}
function tbCell(p, f, s, i) {
  const id = `tb-${f}-${p.slug}`, chg = tbChanged(p, f, s), o = s.get(p.slug), t = esc(p.title.en || p.slug);
  const was = chg && o ? ` title="On the site: ${esc(f === 'featured' || f === 'hidden' ? (o[f] ? 'yes' : 'no') : tbVal(o, f) || '(empty)')}"` : '';
  const a = `id="${id}" data-tb="${esc(p.slug)}|${f}" data-tb-r="${i}"`;
  let c;
  if (f === 'category') c = `<select class="nk-input tb-in" ${a} aria-label="Category · ${t}">${CATEGORIES.concat(CATEGORIES.includes(p.category) ? [] : [p.category]).map((x) => `<option${x === p.category ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select>`;
  else if (f === 'year') c = `<input class="nk-input tb-in tb-in--year" ${a} type="number" inputmode="numeric" min="1990" max="2100" value="${esc(p.year)}" aria-label="Year · ${t}"${+p.year >= 1990 && +p.year <= 2100 ? '' : ' aria-invalid="true"'}>`;
  else if (f === 'materials') c = `<input class="nk-input tb-in tb-in--mat" ${a} value="${esc(p.materials || '')}" placeholder="—" aria-label="Materials · ${t}" autocomplete="off">`;
  else c = `<input type="checkbox" class="tb-chk" ${a} ${p[f] ? 'checked' : ''} aria-label="${f === 'featured' ? 'Featured on home page' : 'Hidden from the site'} · ${t}">`;
  return `<td class="tb-c tb-c--${f}${chg ? ' is-chg' : ''}"${was}>${c}</td>`;
}
function tbRow(p, i, s, nos) {
  const t = esc(p.title.en || 'Untitled'), on = TB.sel.has(p.slug);
  return `<tr class="${on ? 'is-on' : ''}${p.hidden ? ' is-hidden' : ''}" data-tb-row="${esc(p.slug)}">
    <td class="tb-c tb-c--sel"><input type="checkbox" class="tb-chk" id="tb-s-${esc(p.slug)}" data-tb-sel="${esc(p.slug)}" ${on ? 'checked' : ''} aria-label="Select ${t}"></td>
    <th scope="row" class="tb-c tb-c--name"><span class="nk-label">${esc(nos.get(p) || '—')}</span><button type="button" class="ar-t" data-tb-open="${esc(p.slug)}" title="Open in the editor">${t}</button></th>
    ${TB_COLS.map(([f]) => tbCell(p, f, s, i)).join('')}
  </tr>`;
}
function tbView() {
  const rows = tbShown(), s = tbSavedMap(), nos = new Map(S.projects.map((p) => [p, arSheet(S.projects, p)]));
  const nSel = rows.filter((p) => TB.sel.has(p.slug)).length, all = rows.length && nSel === rows.length, b = TB.bulk, dis = nSel ? '' : 'disabled';
  const label = (TB_VIEWS.find(([k]) => k === TB.f) || TB_VIEWS[0])[1];
  return `<div class="ad-editor">
    <div class="ad-editor__head"><div><p class="nk-label">Table · ${esc(label)} · ${rows.length} of ${S.projects.length}</p><h2 class="sub">All projects at once</h2></div>
      <div class="tr-tools">
        <button type="button" class="nk-btn nk-btn--sm" data-tb-copy ${rows.length ? '' : 'disabled'}>Copy ${rows.length} for Excel</button>
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tb-paste aria-expanded="${TB.paste}">Paste from Excel</button>
        <button type="button" class="nk-btn nk-btn--sm" data-tb-undo ${TB.undo.length ? '' : 'disabled'}>↶ Undo${TB.undo.length ? ` (${TB.undo.length})` : ''}</button>
      </div></div>
    <p class="ad-small">Type straight into the cells — Enter / Shift+Enter moves down / up the column. Tick rows (Shift+click ticks a range) to change them
      together below. A red mark means the cell differs from the site (hover it to see the published value). Nothing changes on the site until you press Publish.</p>
    <p class="ad-small tr-msg" id="tb-msg" role="status" aria-live="polite">${esc(TB.msg)}</p>
    ${TB.paste ? `<div class="ad-sec tr-paste">
      <label class="nk-label" for="tb-in">Paste from Excel</label>
      <p class="ad-small">Paste rows copied from Excel or Google Sheets, with the header row. The “URL name” column finds the project; Category, Year,
        Materials, Featured (yes / no) and Hidden (yes / no) are filled in. Other columns and empty cells change nothing.</p>
      <textarea class="nk-input" id="tb-in" rows="8" spellcheck="false"></textarea>
      <div class="tr-tools"><button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-tb-apply>Fill in</button><button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tb-paste>Cancel</button></div>
    </div>` : ''}
    <fieldset class="ad-sec tb-bulk" ${dis}><legend class="nk-label">Change ${nSel ? `the ${nSel} ticked project${nSel === 1 ? '' : 's'}` : 'ticked projects · tick rows first'}</legend>
      <div class="tb-bulk__row">
        <label class="tb-b"><span class="nk-label">Category</span><select class="nk-input" id="tb-b-cat" data-tb-b="cat"><option value="">—</option>${CATEGORIES.map((c) => `<option${c === b.cat ? ' selected' : ''}>${c}</option>`).join('')}</select></label>
        <button type="button" class="nk-btn nk-btn--sm" data-tb-do="cat">Set</button>
        <label class="tb-b"><span class="nk-label">Year</span><input class="nk-input tb-in--year" id="tb-b-year" data-tb-b="year" type="number" inputmode="numeric" min="1990" max="2100" value="${esc(b.year)}"></label>
        <button type="button" class="nk-btn nk-btn--sm" data-tb-do="year">Set</button>
      </div>
      <div class="tb-bulk__row">
        <label class="tb-b tb-b--mat"><span class="nk-label">Materials</span><input class="nk-input" id="tb-b-mat" data-tb-b="mat" value="${esc(b.mat)}" placeholder="PETG · 0.2 mm" autocomplete="off"></label>
        <span class="tb-seg" role="group" aria-label="How to use the materials text"><button type="button" data-tb-mode="set" aria-pressed="${b.matMode === 'set'}">Replace</button><button type="button" data-tb-mode="add" aria-pressed="${b.matMode === 'add'}">Add to the end</button></span>
        <button type="button" class="nk-btn nk-btn--sm" data-tb-do="mat">Set</button>
      </div>
      <div class="tb-bulk__row">
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tb-do="feat1">★ Feature</button>
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tb-do="feat0">☆ Unfeature</button>
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tb-do="hid1">Hide</button>
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-tb-do="hid0">Show</button>
        <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost tb-none" data-tb-none>Untick all</button>
      </div>
    </fieldset>
    ${rows.length ? `<div class="tb-wrap"><table class="tb-tab">
      <caption class="ar-vh">Projects in site order: ${esc(label)}</caption>
      <thead><tr><th scope="col" class="tb-c tb-c--sel"><input type="checkbox" class="tb-chk" id="tb-s-all" data-tb-all ${all ? 'checked' : ''} aria-label="Select all ${rows.length} shown"></th>
        <th scope="col" class="tb-c tb-c--name">Sheet · title</th>${TB_COLS.map(([f, l]) => `<th scope="col" class="tb-c tb-c--${f}">${l}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((p, i) => tbRow(p, i, s, nos)).join('')}</tbody></table></div>`
      : `<div class="ad-empty"><span class="nk-tag nk-tag--ok">Nothing here</span><p class="lead">No project matches “${esc(label)}”.</p></div>`}
  </div>`;
}
function tbSay(msg) { TB.msg = msg; const m = document.getElementById('tb-msg'); if (m) m.textContent = msg; }
function tbRefresh() { // after a cell edit: the marks, the summary and the counts, without moving the focus
  const s = tbSavedMap();
  root.querySelectorAll('[data-tb]').forEach((el) => {
    const [slug, f] = el.dataset.tb.split('|'), p = S.projects.find((x) => x.slug === slug); if (!p) return;
    const td = el.closest('td'), chg = tbChanged(p, f, s), o = s.get(slug);
    td.classList.toggle('is-chg', chg);
    if (chg && o) td.title = 'On the site: ' + (f === 'featured' || f === 'hidden' ? (o[f] ? 'yes' : 'no') : tbVal(o, f) || '(empty)'); else td.removeAttribute('title');
    if (f === 'hidden') el.closest('tr').classList.toggle('is-hidden', !!p.hidden);
  });
  const list = root.querySelector('.ad-list'); if (list) list.outerHTML = tbListView();
  S.notice = ''; updatePublish();
}
function tbInput(el) {
  const [slug, f] = el.dataset.tb.split('|'), p = S.projects.find((x) => x.slug === slug); if (!p) return;
  tbSet(p, f, el.type === 'checkbox' ? el.checked : el.value, tbSavedMap());
  if (f === 'year') el.setAttribute('aria-invalid', String(!(+p.year >= 1990 && +p.year <= 2100)));
  tbRefresh();
}
function tbPush() { TB.undo.push(S.projects.map((p) => ({ p, v: Object.fromEntries(TB_COLS.map(([f]) => [f, [f in p, p[f]]])) }))); if (TB.undo.length > 30) TB.undo.shift(); }
function tbUndo() {
  const snap = TB.undo.pop(); if (!snap) return;
  snap.forEach(({ p, v }) => Object.entries(v).forEach(([f, [had, val]]) => { if (had) p[f] = val; else delete p[f]; }));
  tbSay('Undone.'); render(); (document.querySelector('[data-tb-undo]:not([disabled])') || document.querySelector('[data-tb-copy]'))?.focus();
}
function tbBulk(kind) {
  const ps = tbShown().filter((p) => TB.sel.has(p.slug)), b = TB.bulk, s = tbSavedMap();
  if (!ps.length) { tbSay('Tick one or more rows first.'); return; }
  let f, v;
  if (kind === 'cat') { if (!CATEGORIES.includes(b.cat)) { tbSay('Pick a category first.'); document.getElementById('tb-b-cat')?.focus(); return; } f = 'category'; v = b.cat; }
  else if (kind === 'year') { if (!(+b.year >= 1990 && +b.year <= 2100)) { tbSay('Type a year like 2026 first.'); document.getElementById('tb-b-year')?.focus(); return; } f = 'year'; v = b.year; }
  else if (kind === 'mat') { if (b.matMode === 'add' && !b.mat.trim()) { tbSay('Type the materials text first.'); document.getElementById('tb-b-mat')?.focus(); return; } f = 'materials'; }
  else { f = kind.startsWith('feat') ? 'featured' : 'hidden'; v = kind.endsWith('1'); }
  tbPush();
  let n = 0;
  ps.forEach((p) => {
    const before = tbVal(p, f);
    const val = f !== 'materials' ? v : b.matMode === 'add' && String(p.materials || '').trim() ? String(p.materials).trim() + ' · ' + b.mat.trim() : b.mat.trim();
    tbSet(p, f, val, s); if (tbVal(p, f) !== before) n++;
  });
  if (!n) TB.undo.pop();
  const what = { category: 'Category', year: 'Year', materials: 'Materials', featured: 'Featured', hidden: 'Hidden' }[f];
  TB.msg = n ? `${what} changed in ${n} of ${ps.length} ticked project${ps.length === 1 ? '' : 's'}. ↶ Undo puts it back.` : `${what}: the ${ps.length} ticked project${ps.length === 1 ? ' already has' : 's already have'} that value.`;
  render();
}
function tbTsv(v) { return String(v ?? '').replace(/[\t\r\n]+/g, ' '); }
async function tbCopy() {
  const rows = tbShown(), nos = new Map(S.projects.map((p) => [p, arSheet(S.projects, p)]));
  const text = ['URL name\tSheet\tTitle\tCategory\tYear\tMaterials\tFeatured\tHidden']
    .concat(rows.map((p) => [p.slug, nos.get(p) || '', p.title.en, p.category, p.year, p.materials || '', p.featured ? 'yes' : 'no', p.hidden ? 'yes' : 'no'].map(tbTsv).join('\t'))).join('\n') + '\n';
  try { await navigator.clipboard.writeText(text); tbSay(`Copied ${rows.length} row${rows.length === 1 ? '' : 's'} with a header. Paste into Excel, edit, copy the rows back and use “Paste from Excel”.`); }
  catch { tbSay('Could not copy to the clipboard in this browser.'); }
}
function tbApply() {
  const src = (document.getElementById('tb-in')?.value || '').replace(/\r/g, '');
  const lines = src.split('\n').filter((l) => l.trim());
  const sep = lines[0] && lines[0].includes('\t') ? '\t' : lines[0] && lines[0].includes(';') ? ';' : ',';
  const head = (lines[0] || '').split(sep).map((h) => h.trim().toLowerCase());
  const col = (re) => head.findIndex((h) => re.test(h));
  const ci = { slug: col(/^(url name|url|slug)$/), category: col(/^(category|kategorija)$/), year: col(/^(year|leto)$/), materials: col(/^(materials?|materiali?)$/), featured: col(/^(featured|★)$/), hidden: col(/^(hidden|skrito)$/) };
  if (ci.slug < 0) { tbSay('The first line must be the header row with a “URL name” column — copy the table with “Copy for Excel” first.'); document.getElementById('tb-in')?.focus(); return; }
  const s = tbSavedMap(), bad = []; let vals = 0; const touched = new Set();
  tbPush();
  lines.slice(1).forEach((l, k) => {
    const c = l.split(sep), row = k + 2, slug = (c[ci.slug] || '').trim(), p = S.projects.find((x) => x.slug === slug);
    if (!p) { bad.push(`row ${row}: no project “${slug || '(empty)'}”`); return; }
    const put = (f, v) => { const before = tbVal(p, f); tbSet(p, f, v, s); if (tbVal(p, f) !== before) { vals++; touched.add(slug); } };
    const get = (f) => ci[f] >= 0 ? String(c[ci[f]] ?? '').trim() : '';
    const cat = get('category'), yr = get('year'), mat = get('materials'), fe = get('featured'), hi = get('hidden');
    if (cat) { const m = CATEGORIES.find((x) => x.toLowerCase() === cat.toLowerCase()); if (m) put('category', m); else bad.push(`row ${row}: category “${cat}”`); }
    if (yr) { if (/^\d{4}$/.test(yr) && +yr >= 1990 && +yr <= 2100) put('year', yr); else bad.push(`row ${row}: year “${yr}”`); }
    if (mat) put('materials', mat);
    [['featured', fe], ['hidden', hi]].forEach(([f, v]) => { if (!v) return; if (TB_YES.test(v)) put(f, true); else if (TB_NO.test(v)) put(f, false); else bad.push(`row ${row}: ${f} “${v}”`); });
  });
  if (!vals) TB.undo.pop();
  TB.msg = `${vals ? `Filled in ${vals} value${vals === 1 ? '' : 's'} in ${touched.size} project${touched.size === 1 ? '' : 's'}.` : 'Nothing to change — the pasted values are the same as here.'}${bad.length ? ` Not used: ${bad.slice(0, 4).join('; ')}${bad.length > 4 ? ` and ${bad.length - 4} more` : ''}.` : ''}${vals ? ' Check the red marks, then Publish.' : ''}`;
  if (vals) { TB.paste = false; if (TB.f !== 'all') TB.f = 'chg'; }
  render(); (vals ? document.querySelector('[data-tb-undo]') : document.getElementById('tb-in'))?.focus();
}
function tbSelect(el, shift) {
  const slug = el.dataset.tbSel, rows = tbShown(), i = rows.findIndex((p) => p.slug === slug);
  if (shift && TB.last != null) { const j = rows.findIndex((p) => p.slug === TB.last); if (j >= 0) rows.slice(Math.min(i, j), Math.max(i, j) + 1).forEach((p) => (el.checked ? TB.sel.add(p.slug) : TB.sel.delete(p.slug))); }
  if (el.checked) TB.sel.add(slug); else TB.sel.delete(slug);
  TB.last = slug; render();
}
function tbAct(b, e) {
  if (b.dataset.tbF != null) { TB.f = b.dataset.tbF; TB.msg = ''; render(); document.querySelector(`[data-tb-f="${CSS.escape(TB.f)}"]`)?.focus(); return; }
  if (b.dataset.tbOpen != null) { S.tab = 'projects'; S.sel = b.dataset.tbOpen; S.query = ''; render(); document.getElementById('t-en')?.focus(); return; }
  if (b.dataset.tbCopy != null) { tbCopy(); return; }
  if (b.dataset.tbPaste != null) { TB.paste = !TB.paste; TB.msg = ''; render(); (TB.paste ? document.getElementById('tb-in') : document.querySelector('[data-tb-paste]'))?.focus(); return; }
  if (b.dataset.tbApply != null) { tbApply(); return; }
  if (b.dataset.tbUndo != null) { tbUndo(); return; }
  if (b.dataset.tbMode != null) { TB.bulk.matMode = b.dataset.tbMode; render(); document.querySelector(`[data-tb-mode="${TB.bulk.matMode}"]`)?.focus(); return; }
  if (b.dataset.tbDo != null) { const k = b.dataset.tbDo; tbBulk(k); document.querySelector(`[data-tb-do="${k}"]`)?.focus(); return; }
  if (b.dataset.tbNone != null) { TB.sel.clear(); TB.last = null; TB.msg = ''; render(); document.getElementById('tb-s-all')?.focus(); }
}
function tbKey(e) { // Enter / Shift+Enter (and ↑ ↓ in the materials column) move along the column, like a spreadsheet
  const el = e.target, k = el.dataset && el.dataset.tb;
  if (el.dataset && el.dataset.tbB != null && e.key === 'Enter') { e.preventDefault(); document.querySelector(`[data-tb-do="${el.dataset.tbB}"]`)?.click(); return true; }
  if (!k) return false;
  const f = k.split('|')[1], down = e.key === 'Enter' ? !e.shiftKey : e.key === 'ArrowDown' ? true : e.key === 'ArrowUp' ? false : null;
  if (down == null || (e.key !== 'Enter' && f !== 'materials') || e.altKey || e.ctrlKey || e.metaKey) return false;
  const cells = [...root.querySelectorAll(`[data-tb$="|${f}"]`)], i = cells.indexOf(el), nx = cells[i + (down ? 1 : -1)];
  e.preventDefault();
  if (nx) { nx.focus(); nx.select?.(); }
  return true;
}

// ---------- LinkedIn post (news editor: ready-to-paste text for a news post, EN or SL) ----------
// Read-only: builds text from the post's own headline, summary and article; changes nothing in news.json.
// Remove: this block, the liSection(n) call in newsEditorView(), the data-li-* lines in the click/change
// handlers, the liRefresh call in the input handler and the "LinkedIn post" rules at the end of admin.css.
const LI = { lang: 'en', full: false, msg: '' };
function liText(n) {
  const sl = LI.lang === 'sl';
  const pick = (o) => (sl && o.sl.trim()) ? o.sl.trim() : o.en.trim();
  const body = pick(n.body).replace(/^- /gm, '• ');
  const link = 'https://nacekepa.work/' + (sl ? 'sl/' : '') + 'news/' + n.slug + '/'; // the post's landing page (2026-11-01): LinkedIn shows its title + photo
  return [pick(n.title), pick(n.summary), LI.full ? body : '', (sl ? 'Več: ' : 'Read more: ') + link].filter(Boolean).join('\n\n');
}
function liMissing(n) {
  if (LI.lang !== 'sl') return [];
  return [['title', 'headline'], ['summary', 'summary'], ['body', 'article']].filter(([k]) => LI.full || k !== 'body').filter(([k]) => n[k].en.trim() && !n[k].sl.trim()).map(([, l]) => l);
}
function liNote(n) {
  const miss = liMissing(n);
  const parts = [];
  if (miss.length) parts.push(`No Slovenian ${miss.join(', ')} yet — English is used there.`);
  if (n._new || n.hidden) parts.push('The link works once the post is published and not a draft.');
  return parts.join(' ');
}
function liSection(n) {
  const t = liText(n);
  return `<fieldset class="ad-sec li"><legend class="nk-label">LinkedIn post</legend>
    <div class="li-bar">
      <div class="li-lang" role="group" aria-label="Post language">
        <button type="button" data-li-lang="en" aria-pressed="${LI.lang === 'en'}">EN</button><button type="button" data-li-lang="sl" aria-pressed="${LI.lang === 'sl'}">SL</button>
      </div>
      <label class="ad-check"><input type="checkbox" data-li-full ${LI.full ? 'checked' : ''}> Include the full article</label>
    </div>
    <label class="nk-field__label" for="li-text">Text to paste · <span id="li-count">${t.length}</span> characters</label>
    <textarea class="nk-input li-text" id="li-text" rows="${LI.full ? 12 : 6}" readonly>${esc(t)}</textarea>
    <p class="nk-field__hint li-note" id="li-note">${esc(liNote(n))}</p>
    <div class="li-bar"><button type="button" class="nk-btn nk-btn--sm" data-li-copy>Copy post</button><span class="li-msg" id="li-msg" role="status">${esc(LI.msg)}</span></div>
  </fieldset>`;
}
function liRefresh() {
  const n = isNews() && cur(), ta = document.getElementById('li-text');
  if (!n || !ta) return;
  const t = liText(n);
  ta.value = t;
  document.getElementById('li-count').textContent = t.length;
  document.getElementById('li-note').textContent = liNote(n);
  const m = document.getElementById('li-msg'); if (m) m.textContent = LI.msg = '';
}
async function liCopy() {
  const ta = document.getElementById('li-text'), m = document.getElementById('li-msg');
  if (!ta) return;
  let ok = false;
  try { await navigator.clipboard.writeText(ta.value); ok = true; } catch {
    try { ta.focus(); ta.select(); ok = document.execCommand('copy'); } catch {}
  }
  LI.msg = ok ? 'Copied — paste it into a new LinkedIn post.' : 'Couldn’t copy. Select the text and press Ctrl+C.';
  if (m) m.textContent = LI.msg;
  if (!ok) { ta.focus(); ta.select(); }
}

// ---------- Site preview (news editor: how the post will look on nacekepa.work, EN or SL, before publishing) ----------
// Read-only: renders the post's own fields with the site's styles (news card + post page); changes nothing in news.json.
// Remove: this block, the pvSection(n) call in newsEditorView(), the data-pv-lang line in the click handler, the
// pvRefresh call in the input handler and the "Site preview" rules at the end of admin.css.
const PV = { lang: 'en' };
const PV_T = { en: { read: 'Read', pinned: 'Pinned' }, sl: { read: 'Preberi', pinned: 'Pripeto' } }; // same words as content.js
function pvPick(o, miss, label) {
  const en = String(o?.en ?? ''), sl = String(o?.sl ?? '');
  if (PV.lang !== 'sl' || sl.trim()) return { v: PV.lang === 'sl' ? sl : en, fb: false };
  if (en.trim()) miss.push(label);
  return { v: en, fb: !!en.trim() };
}
function pvWrap(h, fb, tag = 'span') { return fb ? `<${tag} class="pv-fb" title="English text — no Slovenian yet">${h}</${tag}>` : h; }
const PV_LINK = /(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'"])|([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
function pvInline(s) { // = rdInline() in app.js: links shown underlined, not clickable in the preview
  return String(s).split(PV_LINK).map((part, i) => i % 3 === 0 ? esc(part) : part ? `<u>${esc(i % 3 === 1 ? part.replace(/^https?:\/\//, '') : part)}</u>` : '').join('');
}
function pvRich(s) { // same rules as richText() in app.js: blank line = paragraph, "- " lines = list, "1. " = numbered list, links
  return String(s || '').split(/\n{2,}/).filter((b) => b.trim()).map((block) => {
    const lines = block.split('\n');
    if (lines.every((l) => /^\s*-\s+/.test(l))) return '<ul>' + lines.map((l) => `<li>${pvInline(l.replace(/^\s*-\s+/, ''))}</li>`).join('') + '</ul>';
    if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) return '<ol>' + lines.map((l) => `<li>${pvInline(l.replace(/^\s*\d+[.)]\s+/, ''))}</li>`).join('') + '</ol>';
    return '<p>' + lines.map(pvInline).join('<br>') + '</p>';
  }).join('');
}
function pvDate(d) {
  try { const x = new Date(d + 'T12:00:00'); if (isNaN(x)) return d || '—'; return x.toLocaleDateString(PV.lang === 'sl' ? 'sl-SI' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return d || '—'; }
}
function pvInner(n) {
  const miss = [], tx = PV_T[PV.lang];
  const ti = pvPick(n.title, miss, 'headline'), su = pvPick(n.summary, miss, 'summary'), bo = pvPick(n.body, miss, 'article');
  const title = pvWrap(esc(ti.v.trim() || 'Untitled'), ti.fb), sum = pvWrap(esc(su.v), su.fb);
  const date = (n.pinned ? `<b>${esc(tx.pinned)} · </b>` : '') + esc(pvDate(n.date));
  const cover = n.photos.length ? `<img src="${esc(previewUrl(n.photos[0]))}" alt="">` : '';
  const notes = [];
  if (miss.length) notes.push(`No Slovenian ${miss.join(', ')} yet — the SL page shows the English text (dashed).`);
  if (!bo.v.trim()) notes.push('The article is empty — the post page shows only the headline and summary.');
  if (n.hidden) notes.push('Draft — visitors won’t see this post until you untick “Draft” and publish.');
  else if (n._new || dirty()) notes.push('Not live yet — press Publish to put these changes on the site.');
  return `<p class="nk-field__hint pv-note">${esc(notes.join(' '))}</p>
    <p class="nk-label">News list · home page</p>
    <div class="news-card pv-card">${cover ? `<span class="news-card__img">${cover}</span>` : `<span class="news-card__img news-card__img--none" aria-hidden="true">${logo()}</span>`}
      <span class="news-card__body"><span class="nk-label">${date}</span><span class="news-card__title">${title}</span><span class="news-card__sum">${sum}</span><span class="news-card__more">${esc(tx.read)} →</span></span></div>
    <p class="nk-label">Post page · #n-${esc(n.slug)}</p>
    <article class="pv-page post">
      <p class="nk-label">${date}</p><h3 class="pv-title">${title}</h3>${su.v.trim() ? `<p class="lead">${sum}</p>` : ''}
      <div class="post-grid">${cover ? `<div class="nk-sheet__art project-art post-cover">${cover.replace('alt=""', 'class="sheet-photo" alt=""')}</div>` : ''}
        <div class="post-body">${bo.v.trim() ? pvWrap(pvRich(bo.v), bo.fb, 'div') : '<p class="pv-empty">—</p>'}</div></div>
    </article>`;
}
function pvSection(n) {
  return `<fieldset class="ad-sec pv"><legend class="nk-label">Preview on the site</legend>
    <div class="li-bar">
      <div class="li-lang" role="group" aria-label="Preview language">
        <button type="button" data-pv-lang="en" aria-pressed="${PV.lang === 'en'}">EN</button><button type="button" data-pv-lang="sl" aria-pressed="${PV.lang === 'sl'}">SL</button>
      </div>
      <span class="nk-field__hint">Updates while you type. Photos are shown as uploaded.</span>
    </div>
    <div class="pv-box" id="pv-box">${pvInner(n)}</div>
  </fieldset>`;
}
function pvRefresh() {
  const n = isNews() && cur(), box = document.getElementById('pv-box');
  if (n && box) box.innerHTML = pvInner(n);
}

// ---------- Sheet preview (project editor, box under Photos): the project as visitors will see it ----------
// Read-only: renders the project's own fields with the site's styles — the #work card between its neighbours, the
// project page and where it shows up (home, sheet number) — in EN or SL, at desktop or phone width. Changes nothing.
// Remove: this block, the spSection(p) call in editorView(), the data-sp-* line in the click handler, the spRefresh()
// call in the input handler and the "Sheet preview" rules at the end of admin.css.
const SP = { lang: 'en', w: 'desk' };
const SP_T = { // same words as content.js
  en: { cat: 'Category', year: 'Year', mat: 'Materials', model: '3D model', inter: 'Interactive preview', all: 'All work', cta: 'Start a project', ask: 'Ask about this project', photos: 'Photos' },
  sl: { cat: 'Področje', year: 'Leto', mat: 'Materiali', model: '3D model', inter: 'Interaktivni predogled', all: 'Vsi projekti', cta: 'Začni projekt', ask: 'Vprašajte o projektu', photos: 'Fotografije' },
};
const SP_CATS = { CAD: { en: 'CAD', sl: 'CAD', d: 'cad' }, Mechanical: { en: 'Mechanical', sl: 'Strojno', d: 'mech' }, IoT: { en: 'IoT', sl: 'IoT', d: 'iot' }, Embedded: { en: 'Embedded', sl: 'Vgrajeno', d: 'embedded' } }; // = CATS in content.js
function spPick(o, miss, label) {
  const en = String(o?.en ?? ''), sl = String(o?.sl ?? '');
  if (SP.lang !== 'sl' || sl.trim()) return { v: SP.lang === 'sl' ? sl : en, fb: false };
  if (en.trim() && miss) miss.push(label);
  return { v: en, fb: !!en.trim() };
}
function spWrap(h, fb, tag = 'span') { return fb ? `<${tag} class="pv-fb" title="English text — no Slovenian yet">${h}</${tag}>` : h; }
function spCat(p) { const c = SP_CATS[p.category]; return c ? c[SP.lang] : p.category || ''; }
function spArt(p) {
  if (p.photos?.length) return `<img class="sheet-photo" src="${esc(previewUrl(p.photos[0]))}" alt="">`;
  const d = p.drawing || SP_CATS[p.category]?.d || 'cad', D = window.NK_DRAWINGS || {};
  return D[d] || D.cad || '';
}
function spCard(p, miss, isCur) { // = sheet() in app.js
  const ti = spPick(p.title, isCur ? miss : null, 'title'), de = spPick(p.description, isCur ? miss : null, 'description');
  const no = arSheet(S.projects, p) || '—';
  return `<div class="nk-sheet sp-card${isCur ? ' is-cur' : ''}"${isCur ? ' aria-current="true"' : ''}><div class="nk-sheet__head"><span class="nk-label">${esc(no)}</span><span class="nk-label">${p.model ? '<b class="has3d">3D · </b>' : ''}${esc(spCat(p))} · ${esc(p.year)}</span></div>
    <div class="nk-sheet__art">${spArt(p)}</div><div class="nk-sheet__foot"><h3 class="nk-sheet__title">${spWrap(esc(ti.v.trim() || 'Untitled'), ti.fb)}</h3><p class="nk-sheet__desc">${spWrap(esc(de.v), de.fb)}</p></div></div>`;
}
function spPage(p, miss) { // = projectView() in app.js (3D viewer and buttons shown as placeholders)
  const tx = SP_T[SP.lang], no = arSheet(S.projects, p) || '—';
  const ti = spPick(p.title), de = spPick(p.description), dx = spPick(p.details || {}, miss, 'details');
  const rows = [[tx.cat, spCat(p)], [tx.year, String(p.year ?? '')]];
  if (p.materials) rows.push([tx.mat, p.materials]);
  if (p.model) rows.push([tx.model, tx.inter]);
  const stage = p.model ? `<div class="nk-sheet__art project-art sp-3d"><span class="nk-label">${esc(tx.model)} · ${esc(tx.inter)}</span>${spArt({ ...p, photos: [] })}</div>` : `<div class="nk-sheet__art project-art">${spArt(p)}</div>`;
  const det = dx.v.trim() ? spWrap(dx.v.split(/\n{2,}/).filter((x) => x.trim()).map((x) => `<p>${esc(x)}</p>`).join(''), dx.fb, 'div') : '';
  const ph = p.photos || [];
  return `<article class="pv-page sp-page">
    <p class="nk-label">← ${esc(tx.all)}</p>
    <div><p class="nk-label">${esc(no)} · ${esc(spCat(p))} · ${esc(p.year)}</p><h3 class="pv-title">${spWrap(esc(ti.v.trim() || 'Untitled'), ti.fb)}</h3></div>
    ${de.v.trim() ? `<p class="lead">${spWrap(esc(de.v), de.fb)}</p>` : ''}
    <div class="project-grid sp-grid2"><div class="project-stage">${stage}</div>
      <div class="project-side"><dl class="nk-specs">${rows.map((r) => `<div><dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd></div>`).join('')}</dl>
        ${det ? `<div class="project-details">${det}</div>` : ''}
        <div class="cta-row"><span class="nk-btn nk-btn--primary">${esc(tx.cta)}<span class="nk-btn__arrow" aria-hidden="true">→</span></span><span class="nk-btn">${esc(tx.ask)}</span></div></div></div>
    ${ph.length > 1 ? `<div class="gallery"><p class="nk-label">${esc(tx.photos)} · ${ph.length}</p><div class="sp-photos">${ph.map((f) => `<img src="${esc(previewUrl(f))}" alt="">`).join('')}</div></div>` : ''}
  </article>`;
}
function spInner(p) {
  const miss = [], v = arVisible(S.projects), i = v.indexOf(p);
  const row = i < 0 ? [p] : [v[i - 1], p, v[i + 1]].filter(Boolean);
  const cards = row.map((q) => spCard(q, miss, q === p)).join('');
  const page = spPage(p, miss);
  const notes = [], where = [];
  const no = arSheet(S.projects, p), was = arWas().get(p.slug);
  if (p.hidden) notes.push('Hidden — this sheet is not on the site and gets no sheet number until you untick “Hidden”.');
  else {
    where.push(`<li><b>${esc(no)}</b> · position ${i + 1} of ${v.length} on #work${was && was !== no ? ` (now ${esc(was)} — changes when you publish)` : ''}</li>`);
    const home = arHome(S.projects), h = home.indexOf(p);
    where.push(`<li>${h === 0 ? 'Home page · large sheet at the top' : h > 0 ? `Home page · card ${h + 1} of ${home.length} in “Selected work”` : p.featured ? 'Featured, but not on the home page (only the first four featured sheets are shown)' : 'Not on the home page (tick “Featured” to put it there)'}</li>`);
  }
  if (miss.length) notes.push(`No Slovenian ${[...new Set(miss)].join(', ')} yet — the SL page shows the English text (dashed).`);
  const d = String(spPick(p.description).v || '').trim();
  if (!d) notes.push('No one-line description — the card and the page show only the title.');
  else {
    const others = v.filter((q) => q !== p).map((q) => String(spPick(q.description).v || '').trim().length).filter(Boolean);
    const max = others.length ? Math.max(...others) : 0;
    if (max && d.length > max) notes.push(`The ${SP.lang === 'sl' ? 'Slovenian' : 'English'} one-line description is ${d.length} characters — longer than on any other sheet (up to ${max}), so this card will be taller than its neighbours.`);
  }
  if (!p.photos?.length) notes.push('No photo yet — the card and the page show the line drawing.');
  if (!p.hidden && (p._new || dirty())) notes.push('Not live yet — press Publish to put these changes on the site.');
  return `${notes.length ? `<ul class="nk-field__hint sp-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
    ${where.length ? `<ul class="sp-where">${where.join('')}</ul>` : ''}
    <p class="nk-label">#work · ${row.length > 1 ? 'between its neighbours' : 'card'}</p>
    <div class="sp-cards sp-n${row.length}">${cards}</div>
    <p class="nk-label">Project page · #p-${esc(p.slug)}</p>
    ${page}`;
}
function spSection(p) {
  return `<fieldset class="ad-sec pv sp"><legend class="nk-label">Preview on the site</legend>
    <div class="li-bar">
      <div class="li-lang" role="group" aria-label="Preview language">
        <button type="button" data-sp-lang="en" aria-pressed="${SP.lang === 'en'}">EN</button><button type="button" data-sp-lang="sl" aria-pressed="${SP.lang === 'sl'}">SL</button>
      </div>
      <div class="li-lang" role="group" aria-label="Preview width">
        <button type="button" data-sp-w="desk" aria-pressed="${SP.w === 'desk'}">Desktop</button><button type="button" data-sp-w="phone" aria-pressed="${SP.w === 'phone'}">Phone</button>
      </div>
      <span class="nk-field__hint">Updates while you type. Photos are shown as uploaded.</span>
    </div>
    <div class="pv-box sp-box${SP.w === 'phone' ? ' sp-phone' : ''}" id="sp-box">${spInner(p)}</div>
  </fieldset>`;
}
function spRefresh() {
  const p = !isNews() && !isTodo() && !isArr() && !isTr() && cur(), box = document.getElementById('sp-box');
  if (p && box) box.innerHTML = spInner(p);
}

function newsEditorView() {
  const n = cur();
  if (!n) return `<div class="ad-empty"><p class="lead">No news post selected.</p><button class="nk-btn" data-act="new" type="button">+ New post</button></div>`;
  const committed = !n._new;
  return `<div class="ad-editor">
    <div class="ad-editor__head">
      <div><p class="nk-label">${committed ? 'News · ' + esc(n.date) : 'New post · not published yet'}${n.date > today() ? ' · <b>scheduled</b> — goes live with the first site build on ' + esc(n.date) : ''}</p><h2 class="sub">${esc(n.title.en || 'Untitled')}</h2></div>
      ${committed && !n.hidden ? `<a class="nk-btn nk-btn--sm nk-btn--ghost" href="/news/${esc(n.slug)}/" target="_blank" rel="noopener">Open page ↗</a>` : ''}
    </div>
    <fieldset class="ad-sec"><legend class="nk-label">Post</legend><div class="form">
      ${fld('n-t-en', 'Headline · English', inp('n-t-en', n.title.en, 'required'))}
      ${fld('n-t-sl', 'Headline · Slovenian', inp('n-t-sl', n.title.sl))}
      ${fld('n-s-en', 'Summary · EN', area('n-s-en', n.summary.en, 2), 'One or two sentences, shown in lists and on the home page.')}
      ${fld('n-s-sl', 'Summary · SL', area('n-s-sl', n.summary.sl, 2))}
      ${fld('n-b-en', 'Article · EN', ntBar('n-b-en') + area('n-b-en', n.body.en, 9), 'Blank line = new paragraph. “- ” = list, “1. ” = numbered list; https:// links and e-mails become links.')}
      ${fld('n-b-sl', 'Article · SL', ntBar('n-b-sl') + area('n-b-sl', n.body.sl, 9))}
    </div></fieldset>
    <fieldset class="ad-sec"><legend class="nk-label">Settings</legend><div class="form form-3">
      ${fld('n-date', 'Date', inp('n-date', n.date, 'type="date"'), 'A future date schedules the post: it appears with the first site build on that day.')}
      ${fld('n-slug', 'URL name', inp('n-slug', n.slug, committed ? 'readonly' : ''), committed ? 'nacekepa.work/news/' + esc(n.slug) + '/' : 'Lowercase, numbers, dashes.')}
      <div class="nk-field"><span class="nk-field__label">Visibility</span>
        <label class="ad-check"><input type="checkbox" data-k="n-pin" ${n.pinned ? 'checked' : ''}> Pinned to the top</label>
        <label class="ad-check"><input type="checkbox" id="n-hid" data-k="n-hid" ${n.hidden ? 'checked' : ''}> Draft (not on the site)</label>
      </div>
    </div></fieldset>
    ${photosSection(n)}
    ${pvSection(n)}
    ${liSection(n)}
    <div class="ad-danger">
      ${S.confirmDelete ? `<span>Delete “${esc(n.title.en || n.slug)}” and its photos?</span><button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-act="del-yes">Delete</button><button type="button" class="nk-btn nk-btn--sm" data-act="del-no">Keep</button>`
        : `<button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-act="del">Delete post</button>`}
    </div>
  </div>`;
}

function editorView() {
  if (isOv()) return ovView();
  if (isSet()) return stView();
  if (isQt()) return qtView(); // Quote tab (2026-11-04)
  if (isJb()) return jbView(); // Jobs tab (2026-11-11)
  if (isBk()) return bkView(); // Backup tab (2026-12-15)
  if (isTodo()) return todoView();
  if (isArr()) return arView();
  if (isTr()) return trView();
  if (isTb()) return tbView();
  if (isNews()) return newsEditorView();
  const p = cur();
  if (!p) return `<div class="ad-empty"><p class="lead">No project selected.</p><button class="nk-btn" data-act="new" type="button">+ New project</button></div>`;
  const committed = !p._new;
  const m = p.model;
  return `<div class="ad-editor">
    <div class="ad-editor__head">
      <div><p class="nk-label">${committed ? 'Project · ' + esc(p.slug) : 'New project · not published yet'}</p><h2 class="sub">${esc(p.title.en || 'Untitled')}</h2></div>
      ${committed ? `<a class="nk-btn nk-btn--sm nk-btn--ghost" href="/portfolio/${esc(p.slug)}/" target="_blank" rel="noopener">Open page ↗</a>` : ''}
    </div>

    <fieldset class="ad-sec"><legend class="nk-label">Text</legend><div class="form">
      ${fld('t-en', 'Title · English', inp('t-en', p.title.en, 'required'))}
      ${fld('t-sl', 'Title · Slovenian', inp('t-sl', p.title.sl))}
      ${fld('d-en', 'One-line description · EN', area('d-en', p.description.en, 2))}
      ${fld('d-sl', 'One-line description · SL', area('d-sl', p.description.sl, 2))}
      ${fld('x-en', 'Details · EN', area('x-en', p.details?.en || '', 5), 'Shown on the project page. Blank line = new paragraph.')}
      ${fld('x-sl', 'Details · SL', area('x-sl', p.details?.sl || '', 5))}
    </div></fieldset>

    <fieldset class="ad-sec"><legend class="nk-label">Sheet</legend><div class="form form-3">
      ${fld('cat', 'Category', `<select class="nk-input" id="cat" data-k="cat">${CATEGORIES.map((c) => `<option${c === p.category ? ' selected' : ''}>${c}</option>`).join('')}</select>`)}
      ${fld('year', 'Year', inp('year', p.year, 'type="number" min="1990" max="2100"'))}
      ${fld('mat', 'Materials', inp('mat', p.materials || '', 'placeholder="PETG · 0.2 mm · 3 perimeters"'))}
      ${fld('slug', 'URL name', inp('slug', p.slug, committed ? 'readonly' : ''), committed ? 'nacekepa.work/portfolio/' + esc(p.slug) + '/ · fixed after publishing' : 'Lowercase, numbers, dashes.')}
      ${fld('drw', 'Drawing (when no photo)', `<select class="nk-input" id="drw" data-k="drw"><option value="">By category</option>${DRAWINGS.map((d) => `<option${d === p.drawing ? ' selected' : ''}>${d}</option>`).join('')}</select>`)}
      <div class="nk-field"><span class="nk-field__label">Visibility</span>
        <label class="ad-check"><input type="checkbox" id="feat" data-k="feat" ${p.featured ? 'checked' : ''}> Featured on home page</label>
        <label class="ad-check"><input type="checkbox" id="hid" data-k="hid" ${p.hidden ? 'checked' : ''}> Hidden from the site</label>
      </div>
    </div></fieldset>

    <fieldset class="ad-sec"><legend class="nk-label">3D model</legend>
      <div class="ad-model">
        <div class="nk-viewer" id="ad-viewer">${m ? '<div class="nk-viewer__msg" id="ad-viewer-msg">Loading model…</div>' : `<label class="ad-drop" for="model-in"><span class="sub">Add a 3D model</span><span class="nk-field__hint">${FORMATS.map((f) => f.toUpperCase()).join(' · ')} · up to ${MAX_MODEL / 1048576} MB</span></label>`}</div>
        <div class="ad-model__side">
          ${m ? `<dl class="nk-specs"><div><dt>Source</dt><dd>${esc(m.source || m.file.split('/').pop())}${S.uploads.has(repoPath(m.file)) ? ' · <b class="has3d">unpublished</b>' : ''}</dd></div><div><dt>Published</dt><dd>Protected preview${m.triangles ? ' · ' + m.triangles.toLocaleString() + ' tri' : ''}</dd></div><div><dt>Size</dt><dd>${m.size ? fmtMB(m.size) : '—'}</dd></div><div><dt>Shape</dt><dd id="ad-viewer-info">—</dd></div></dl>` : ''}
          <label class="nk-btn nk-btn--sm" for="model-in">${m ? 'Replace model' : 'Choose file'}</label>
          <input type="file" id="model-in" accept="${FORMATS.map((f) => '.' + f).join(',')}" hidden>
          ${m ? `<button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-act="rm-model">Remove model</button>` : ''}
          <p class="ad-small"><b>Protected:</b> only a simplified preview (max ${PREVIEW_TRIANGLES.toLocaleString()} triangles, scrambled .nkm) is published. Your original STL/3MF never leaves this computer and visitors can't download a model.</p>
        </div>
      </div>
    </fieldset>

    ${photosSection(p)}
    ${spSection(p)}

    <div class="ad-danger">
      ${S.confirmDelete ? `<span>Delete “${esc(p.title.en || p.slug)}” and its files?</span><button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-act="del-yes">Delete</button><button type="button" class="nk-btn nk-btn--sm" data-act="del-no">Keep</button>`
        : `<button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-act="del">Delete project</button>`}
    </div>
  </div>`;
}

function dashView() {
  const n = changeCount();
  // Admin accessibility package (2026-11-11): skip link → the editor, <header> + <main> landmarks, an h1, tabs with roving focus.
  return `<div class="ad-shell">
    <a class="skip ad-skip" href="#ad-editor" data-act="skip">Skip to the ${TAB_NAMES[S.tab] || S.tab} tab</a>
    <header class="ad-top">
      <a class="wordmark" href="/" target="_blank" rel="noopener">${logo()}<span class="wm-text">nacekepa<span>.work</span></span></a>
      <h1 class="nk-label ad-h1">Admin · ${esc(S.user)}</h1>
      <span class="ad-top__status">${deployPill()}</span>
      <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-act="reload" ${S.busy ? 'disabled' : ''}>Reload</button>
      ${vault() ? '<button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-act="lock">Lock</button>' : ''}
      <button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-act="logout" title="Signs out and erases the saved token on this device">Sign out</button>
      <button type="button" class="nk-btn nk-btn--primary" data-act="publish" title="Ctrl+S" ${!n || S.busy ? 'disabled' : ''}>Publish${n ? ` ${n} change${n > 1 ? 's' : ''}` : ''}<span class="nk-btn__arrow" aria-hidden="true">→</span></button>
    </header>
    ${S.busy ? `<p class="ad-bar" role="status"><span class="nk-label">${esc(S.busy)}</span></p>` : ''}
    ${S.error ? `<p class="ad-bar err" role="alert">${esc(S.error)}</p>` : ''}
    ${S.notice && !S.busy && !S.error ? `<p class="ad-bar ok" role="status">${esc(S.notice)}</p>` : ''}
    ${pfView()}
    <main class="ad-main">${listView()}<div class="ad-editor-wrap" id="ad-editor" tabindex="-1" role="tabpanel" aria-labelledby="ad-tab-${esc(S.tab)}">${editorView()}</div></main>
  </div>`;
}

function render() {
  if (viewer) { viewer.dispose(); viewer = null; }
  const focus = document.activeElement && document.activeElement.id;
  const caret = focus && document.activeElement.selectionStart;
  root.innerHTML = S.locked || (!S.user && vault() && !S.forceLogin) ? unlockView() : S.user ? dashView() : loginView();
  if (focus) {
    const el = document.getElementById(focus);
    if (el) { el.focus(); try { if (caret != null) el.setSelectionRange(caret, caret); } catch {} }
  }
  const p = cur();
  if (S.user && !S.locked && S.tab === 'projects' && p && p.model) {
    const box = document.getElementById('ad-viewer');
    const rp = repoPath(p.model.file);
    const local = S.uploads.get(rp);
    mountViewer(box, local ? { file: local, format: p.model.format, still: true } : { url: previewUrl(p.model.file), format: p.model.format, still: true })
      .then((v) => {
        if (!document.body.contains(box)) { v.dispose(); return; }
        viewer = v;
        document.getElementById('ad-viewer-msg')?.remove();
        const s = v.info.size, info = document.getElementById('ad-viewer-info');
        if (info) info.textContent = `${s.x.toFixed(1)} × ${s.z.toFixed(1)} × ${s.y.toFixed(1)} mm`;
      })
      .catch(() => {
        const msg = document.getElementById('ad-viewer-msg');
        if (msg) msg.textContent = local ? 'This file could not be read as a 3D model.' : 'Not on the live site yet — publish first, or the file is missing.';
      });
  }
}

// ---------- events ----------
root.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'login') {
    const tok = document.getElementById('tok').value;
    if (!tok.trim()) { S.error = 'Paste your GitHub token first.'; render(); return; }
    const pin = document.getElementById('pin').value;
    if (pin && pin.length < 6) { S.error = 'Use a PIN of at least 6 characters, or leave it empty.'; render(); return; }
    S.forceLogin = false;
    signIn(tok, pin);
  }
  if (e.target.id === 'unlock') {
    const pin = document.getElementById('pin').value;
    S.busy = 'Unlocking…'; S.error = ''; render();
    openVault(pin).then((tok) => { S.busy = ''; S.notice = ''; return signIn(tok, null); }, () => {
      S.busy = '';
      S.fails = (S.fails || 0) + 1;
      if (S.fails >= 5) { clearToken(); S.locked = false; S.user = null; S.forceLogin = true; S.error = 'Too many wrong PINs. The saved token was erased; sign in with your GitHub token again.'; }
      else S.error = `Wrong PIN (${5 - S.fails} tries left before the saved token is erased).`;
      render();
    });
  }
});

root.addEventListener('input', (e) => {
  const k = e.target.dataset.k, p = cur();
  if (e.target.id === 'q') { S.query = e.target.value; render(); return; }
  if (e.target.dataset.set != null && e.target.tagName !== 'SELECT') { stInput(e.target); return; }
  if (e.target.dataset.qt != null || e.target.dataset.qtL != null) { qtInput(e.target); return; } // Quote tab (2026-11-04)
  if (e.target.dataset.jb != null || e.target.dataset.jbSvc != null || e.target.dataset.jbStep != null || e.target.dataset.jbBrief != null) { jbInput(e.target); return; } // Jobs tab (2026-11-11)
  if (e.target.dataset.qb != null) { QB.text = e.target.value; QB.msg = ''; root.querySelectorAll('[data-qb-act]').forEach((b) => { b.disabled = !QB.text.trim(); }); return; } // Quote from a brief (2026-11-09)
  if (e.target.dataset.tr != null) { trInput(e.target); return; }
  if (e.target.dataset.tb != null && e.target.type !== 'checkbox') { tbInput(e.target); return; }
  if (e.target.dataset.tbB != null) { TB.bulk[e.target.dataset.tbB] = e.target.value; return; }
  if (!k || !p) return;
  const v = e.target.value;
  if (isNews()) {
    if (k === 'n-t-en') { p.title.en = v; if (p._new && !p._slugTouched) { p.slug = slugify(v) || p.slug; S.selNews = p.slug; } }
    else if (k === 'n-t-sl') p.title.sl = v;
    else if (k === 'n-s-en') p.summary.en = v;
    else if (k === 'n-s-sl') p.summary.sl = v;
    else if (k === 'n-b-en') p.body.en = v;
    else if (k === 'n-b-sl') p.body.sl = v;
    else if (k === 'n-date') { p.date = v; S.notice = ''; render(); return; } // the "scheduled" label and the list follow the date (blog package, 2026-11-02)
    else if (k === 'n-slug' && p._new) { p.slug = slugify(v); p._slugTouched = true; S.selNews = p.slug; }
    else return;
    S.notice = '';
    const head = root.querySelector('.ad-editor__head .sub');
    if (head && k === 'n-t-en') head.textContent = p.title.en || 'Untitled';
    const list = root.querySelector('.ad-list');
    if (list && (k === 'n-t-en' || k === 'n-date')) list.outerHTML = listView();
    liRefresh();
    pvRefresh();
    updatePublish();
    return;
  }
  if (k === 't-en') { p.title.en = v; if (p._new && !p._slugTouched) p.slug = slugify(v) || p.slug, S.sel = p.slug; }
  else if (k === 't-sl') p.title.sl = v;
  else if (k === 'd-en') p.description.en = v;
  else if (k === 'd-sl') p.description.sl = v;
  else if (k === 'x-en') (p.details ||= { en: '', sl: '' }).en = v;
  else if (k === 'x-sl') (p.details ||= { en: '', sl: '' }).sl = v;
  else if (k === 'year') p.year = parseInt(v, 10) || v;
  else if (k === 'mat') p.materials = v;
  else if (k === 'slug' && p._new) { p.slug = slugify(v); p._slugTouched = true; S.sel = p.slug; }
  else return;
  S.notice = '';
  // Re-render only the parts that show these values, so typing never loses focus.
  const head = root.querySelector('.ad-editor__head .sub');
  if (head && k === 't-en') head.textContent = p.title.en || 'Untitled';
  const list = root.querySelector('.ad-list');
  if (list && (k === 't-en' || k === 'year')) list.outerHTML = listView();
  updatePublish();
  spRefresh();
});

root.addEventListener('change', async (e) => {
  const k = e.target.dataset.k, p = cur();
  if (e.target.dataset.bkFile != null) { bkPick(e.target); return; } // Backup tab (2026-12-15)
  if (e.target.dataset.set != null && e.target.tagName === 'SELECT') { stInput(e.target); return; }
  if (e.target.dataset.ntProj != null) { const f = e.target.dataset.ntProj, v = e.target.value; e.target.value = ''; if (v) ntInsert(f, 'proj', v); return; }
  if (e.target.dataset.arPos != null) { arPos(e.target); return; }
  if (e.target.dataset.tb != null) { if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') tbInput(e.target); return; }
  if (e.target.dataset.tbB != null) { TB.bulk[e.target.dataset.tbB] = e.target.value; return; }
  if (e.target.dataset.tbAll != null) { tbShown().forEach((x) => (e.target.checked ? TB.sel.add(x.slug) : TB.sel.delete(x.slug))); TB.last = null; render(); return; }
  if (e.target.dataset.liFull != null) { LI.full = e.target.checked; LI.msg = ''; render(); document.querySelector('[data-li-full]')?.focus(); return; }
  if (e.target.id === 'model-in' && p) {
    const f = e.target.files[0];
    if (!f) return;
    const ext = f.name.split('.').pop().toLowerCase();
    if (!FORMATS.includes(ext)) { S.error = `Use ${FORMATS.join(', ').toUpperCase()} — “${f.name}” isn’t a supported 3D format.`; render(); return; }
    if (f.size > MAX_MODEL) { S.error = `“${f.name}” is ${fmtMB(f.size)}. Keep models under ${MAX_MODEL / 1048576} MB (export a coarser mesh).`; render(); return; }
    S.busy = `Making a protected preview of ${f.name}…`; S.error = ''; render();
    try {
      const prev = await makePreview(f, ext);
      if (p.model) stageDelete(p.model.file);
      const site = `models/${p.slug}/${p.slug}-${Date.now().toString(36)}.nkm`;
      S.uploads.set(repoPath(site), prev.file);
      p.model = { file: site, format: 'nkm', size: prev.file.size, triangles: prev.triangles, source: f.name };
      S.notice = prev.original > prev.triangles
        ? `Preview made: ${prev.triangles.toLocaleString()} of ${prev.original.toLocaleString()} triangles. Your original file is not uploaded.`
        : `Preview made (${prev.triangles.toLocaleString()} triangles). Your original file is not uploaded.`;
    } catch (err) {
      S.error = `“${f.name}” couldn’t be read as a 3D model (${err.message}).`;
    }
    S.busy = ''; render(); return;
  }
  if (e.target.id === 'photo-in' && p) {
    const files = [...e.target.files];
    S.busy = 'Preparing photos…'; render();
    for (const f of files) {
      let ready;
      try { ready = await preparePhoto(f); } catch (err) { S.error = err.message; continue; }
      const ext = (ready.name.split('.').pop() || 'jpg').toLowerCase();
      const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
      const site = isNews() ? `news/${p.slug}/${name}` : `models/${p.slug}/photos/${name}`;
      S.uploads.set(repoPath(site), ready);
      p.photos.push(site);
    }
    S.busy = ''; render(); return;
  }
  if (!k || !p) return;
  if (k === 'n-pin') { p.pinned = e.target.checked; render(); return; }
  if (k === 'n-hid') { p.hidden = e.target.checked; render(); return; }
  if (k === 'cat') p.category = e.target.value;
  else if (k === 'drw') p.drawing = e.target.value;
  else if (k === 'feat') p.featured = e.target.checked;
  else if (k === 'hid') p.hidden = e.target.checked;
  else return;
  render();
});

root.addEventListener('click', (e) => {
  if (e.target.dataset && e.target.dataset.tbSel != null) { tbSelect(e.target, e.shiftKey); return; }
  if (e.target.closest && e.target.closest('a.ad-skip')) { e.preventDefault(); const ed = document.getElementById('ad-editor'); if (ed) { ed.focus({ preventScroll: true }); ed.scrollIntoView({ block: 'start' }); } return; } // admin accessibility package (2026-11-11)
  const b = e.target.closest('button');
  if (!b) return;
  const p = cur();
  const act = b.dataset.act;
  if (b.dataset.tab) { S.tab = b.dataset.tab; S.query = ''; S.confirmDelete = false; render(); return; }
  if (b.dataset.jcAct) { jcAct(b); return; } // Jobs calendar (2026-11-20)
  if (b.dataset.jbAct) { jbAct(b); return; } // Jobs tab (2026-11-11)
  if (b.dataset.bkAct) { bkAct(b); return; } // Backup tab (2026-12-15)
  if (b.dataset.todoF != null) { S.todoF = b.dataset.todoF; render(); return; }
  if (b.dataset.setAct) { stAct(b); return; }
  if (b.dataset.qtAct) { qtAct(b); return; } // Quote tab (2026-11-04)
  if (b.dataset.qbAct) { qbAct(b); return; } // Quote from a brief (2026-11-09)
  if (b.dataset.ntNew) { ntNew(b.dataset.ntNew); return; }
  if (b.dataset.ntIns) { ntInsert(b.dataset.ntF, b.dataset.ntIns); return; }
  if (b.dataset.ovTodo != null) { S.tab = 'todo'; S.todoF = b.dataset.ovTodo; render(); return; }
  if (b.dataset.ovCopy != null) { ovCopy(b.dataset.ovCopy); return; }
  if (b.dataset.ovQr != null || b.dataset.ovVcf != null) { ovQrDl(b); return; } // QR package (2026-11-03)
  if (b.dataset.todoGo != null) { todoGo(b.dataset.todoGo); return; }
  if (b.dataset.ar != null) { arAct(b); return; }
  if (isTr() && Object.keys(b.dataset).some((k) => /^tr[A-Z]/.test(k))) { trAct(b); return; }
  if (isTb() && Object.keys(b.dataset).some((k) => /^tb[A-Z]/.test(k))) { tbAct(b, e); return; }
  if (b.dataset.liLang != null) { LI.lang = b.dataset.liLang; LI.msg = ''; render(); document.querySelector(`[data-li-lang="${LI.lang}"]`)?.focus(); return; }
  if (b.dataset.liCopy != null) { liCopy(); return; }
  if (b.dataset.spLang != null || b.dataset.spW != null) { if (b.dataset.spLang) SP.lang = b.dataset.spLang; else SP.w = b.dataset.spW; render(); document.querySelector(b.dataset.spLang ? `[data-sp-lang="${SP.lang}"]` : `[data-sp-w="${SP.w}"]`)?.focus(); return; }
  if (b.dataset.pvLang != null) { PV.lang = b.dataset.pvLang; render(); document.querySelector(`[data-pv-lang="${PV.lang}"]`)?.focus(); return; }
  if (b.dataset.sel != null) { if (isNews()) S.selNews = b.dataset.sel; else S.sel = b.dataset.sel; S.confirmDelete = false; render(); return; }
  if (b.dataset.up != null || b.dataset.down != null) {
    const i = +(b.dataset.up ?? b.dataset.down), j = b.dataset.up != null ? i - 1 : i + 1;
    [S.projects[i], S.projects[j]] = [S.projects[j], S.projects[i]];
    render(); return;
  }
  if (b.dataset.rmPhoto != null && p) { const [ph] = p.photos.splice(+b.dataset.rmPhoto, 1); stageDelete(ph); render(); return; }
  if (b.dataset.cover != null && p) { const [ph] = p.photos.splice(+b.dataset.cover, 1); p.photos.unshift(ph); render(); return; }
  if (act === 'new' && isNews()) { const nn = blankNews(); S.news.unshift(nn); S.selNews = nn.slug; S.query = ''; render(); document.getElementById('n-t-en')?.focus(); return; }
  if (act === 'new') { const np = blankProject(); S.projects.unshift(np); S.sel = np.slug; S.query = ''; render(); document.getElementById('t-en')?.focus(); return; }
  if (act === 'rm-model' && p && p.model) { stageDelete(p.model.file); p.model = null; render(); return; }
  if (act === 'del') { S.confirmDelete = true; render(); return; }
  if (act === 'del-no') { S.confirmDelete = false; render(); return; }
  if (act === 'del-yes' && p && isNews()) {
    p.photos.forEach(stageDelete);
    S.news = S.news.filter((x) => x !== p);
    S.selNews = sortNews(S.news)[0]?.slug || null;
    S.confirmDelete = false; render(); return;
  }
  if (act === 'del-yes' && p) {
    if (p.model) stageDelete(p.model.file);
    p.photos.forEach(stageDelete);
    S.projects = S.projects.filter((x) => x !== p);
    S.sel = S.projects[0]?.slug || null;
    S.confirmDelete = false; render(); return;
  }
  if (act === 'publish') { publish(); return; }
  if (act === 'reload') {
    if (dirty() && !b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Discard changes?'; return; }
    S.notice = ''; load().catch((err) => { S.busy = ''; S.error = err.message; render(); }); return;
  }
  if (act === 'logout') { clearToken(); Object.assign(S, { token: null, user: null, locked: false, forceLogin: true, projects: [], headSha: null, error: '', notice: '' }); S.uploads.clear(); S.deletes.clear(); render(); }
  if (act === 'lock') { lock('Locked.'); }
  if (act === 'forget') { clearToken(); Object.assign(S, { locked: false, user: null, forceLogin: true, error: '', notice: '' }); render(); }
});

function updatePublish() {
  pfRefresh(); // Publishing safety package (2026-11-03): the "Before you publish" list follows every edit
  const btn = root.querySelector('[data-act="publish"]');
  if (!btn) return;
  const n = changeCount();
  btn.disabled = !n || !!S.busy;
  btn.firstChild.nodeValue = 'Publish' + (n ? ` ${n} change${n > 1 ? 's' : ''}` : '');
}

window.addEventListener('beforeunload', (e) => { if (S.user && dirty()) { e.preventDefault(); e.returnValue = ''; } });

// ---------- Quote tab (2026-11-04): quote composer NK-O — a written quote from the published price list ----------
// Nace gets a brief by e-mail or Telegram and answers it with a quote. This tab builds that quote from the prices in
// Settings (hourly rates, printing per gram / machine hour, file preparation, minimums, rush surcharge, the running
// promotion): lines of hours, printed parts or custom amounts → totals with the same rules as the public estimate on
// #services?tool=quote → an A4 quote sheet NK-O in the drawing-sheet look (EN or SL) that prints / saves as PDF, copies
// as text for an e-mail, or opens in the mail app addressed to the client. Quotes are kept in this browser only
// (localStorage "nk-admin-quotes", newest first, QT_MAX) and never in the repository or on the site. Self-contained:
// remove QT_KEY … qtAct(), the "Quote" tab button in tabsView(), the isQt() lines in listView() / editorView(), the
// data-qt lines in the input / change / click handlers and the .qt-* rules (+ the qt-print block) in admin.css.
const QT_KEY = 'nk-admin-quotes', QT_MAX = 30;
const isQt = () => S.tab === 'quote';
const QT_SVC = { cad: { en: '3D design & CAD', sl: '3D modeliranje in CAD' }, iot: { en: 'Embedded systems & IoT', sl: 'Vgrajeni sistemi in IoT' }, build: { en: 'Full custom builds', sl: 'Celoten izdelek po meri' }, post: { en: 'Post-processing', sl: 'Dodelava' } }; // = SERVICES[].title in content.js
const QT_T = {
  en: { title: 'QUOTE', label: 'Quote · NK-O', no: 'Quote no.', date: 'Date', valid: 'Valid until', client: 'Client', ref: 'Reference', item: 'Item', qty: 'Qty', unit: 'Unit', amount: 'Amount', subtotal: 'Subtotal', rush: 'Rush surcharge on printed parts', disc: 'Discount', total: 'Total · excl. VAT', setup: 'File preparation', print: '3D printing', h: 'h', g: 'g', notes: 'Notes', prepared: 'Prepared by', studio: 'Nace Kepa · Engineering Studio', loc: 'Škofja Loka, Slovenia', sheet: 'Sheet', minPart: 'Printed parts are charged at least the minimum per part.', minOrder: 'The minimum order amount applies.', minHours: 'Hourly work is charged for at least {n} h.', subject: 'Quote {no} — Nace Kepa' },
  sl: { title: 'PONUDBA', label: 'Ponudba · NK-O', no: 'Št. ponudbe', date: 'Datum', valid: 'Velja do', client: 'Naročnik', ref: 'Sklic', item: 'Postavka', qty: 'Kol.', unit: 'Enota', amount: 'Znesek', subtotal: 'Vmesni seštevek', rush: 'Doplačilo za hitro izvedbo tiskanih delov', disc: 'Popust', total: 'Skupaj · brez DDV', setup: 'Priprava datotek', print: '3D tisk', h: 'h', g: 'g', notes: 'Opombe', prepared: 'Pripravil', studio: 'Nace Kepa · Inženirski studio', loc: 'Škofja Loka, Slovenija', sheet: 'List', minPart: 'Tiskani deli se obračunajo najmanj po najnižjem znesku na del.', minOrder: 'Upošteva se najnižji znesek naročila.', minHours: 'Urno delo se obračuna za najmanj {n} h.', subject: 'Ponudba {no} — Nace Kepa' }
};
const QT = { q: null, saved: [], msg: '', confirm: null };
function qtBlank() { return { no: '', date: today(), valid: '', lang: 'sl', client: '', email: '', ref: '', lines: [], setup: true, rush: false, promo: false, promoPct: '', note: '' }; }
function qtLoad() { // saved quotes from this browser; the draft being edited is kept in memory only
  if (QT.q) return;
  try { const a = JSON.parse(localStorage.getItem(QT_KEY) || '[]'); QT.saved = Array.isArray(a) ? a.filter((x) => x && x.q && x.q.no) : []; } catch { QT.saved = []; }
  QT.q = qtBlank(); QT.q.no = qtNextNo(QT.q.date);
}
function qtStore() { try { localStorage.setItem(QT_KEY, JSON.stringify(QT.saved.slice(0, QT_MAX))); return true; } catch { return false; } }
function qtNextNo(date) { // NK-O-YYMMDD-NN, NN = one more than the quotes already saved for that day
  const d = String(date || today()).replace(/-/g, '').slice(2), pre = 'NK-O-' + d + '-';
  let n = 0; QT.saved.forEach((s) => { const m = new RegExp('^' + pre + '(\\d+)$').exec(s.q.no); if (m) n = Math.max(n, +m[1]); });
  return pre + String(n + 1).padStart(2, '0');
}
function qtNum(v) { const n = parseFloat(String(v ?? '').replace(',', '.')); return isFinite(n) && n > 0 ? n : 0; }
function qtMoney(n, l) { const s = (Math.round(n * 100) / 100).toFixed(2); return (l === 'sl' ? s.replace('.', ',') : s) + ' €'; }
function qtDate(d, l) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? (l === 'sl' ? `${+m[3]}. ${+m[2]}. ${m[1]}` : `${m[3]}/${m[2]}/${m[1]}`) : (d || '—'); }
function qtMats() { return S.settings ? S.settings.pricing.print.materials.filter((m) => m.name && +m.perGram > 0) : []; }
function qtMat(key) { const ms = qtMats(); return ms.find((m) => m.key === key) || ms[0] || null; }
function qtPromo() { // the promotion as the site shows it: pct > 0 and not past its last day
  const p = S.settings && S.settings.promo; if (!p || !(+p.pct > 0)) return null;
  if (p.until && p.until < today()) return null;
  return { pct: +p.pct, scope: p.scope, title: p.title.en || p.title.sl };
}
function qtCalc(q) { // same rules as qcCalc() on the site: minimum hours, minimum per printed part, setup once, rush, minimum order, promotion
  const P = S.settings ? S.settings.pricing : null, l = q.lang, x = QT_T[l], rows = [], notes = [];
  if (!P) return { rows, notes, sub: 0, rush: 0, disc: 0, total: 0 };
  let sub = 0, printSub = 0, anyPrint = false, minH = false; // printSub: what the rush surcharge applies to (printed parts only, like qcCalc() on the site)
  q.lines.forEach((ln) => {
    if (ln.t === 'hours') {
      let h = qtNum(ln.h); const rate = +P.hourly[ln.svc] || 0; if (!h || !rate) return;
      if (+P.minHours > 0 && h < +P.minHours) { h = +P.minHours; minH = true; }
      const a = h * rate; rows.push({ d: QT_SVC[ln.svc][l] + (ln.desc ? ' — ' + ln.desc : ''), qty: h + ' ' + x.h, unit: qtMoney(rate, l) + '/' + x.h, a }); sub += a;
    } else if (ln.t === 'print') {
      const m = qtMat(ln.mat), g = qtNum(ln.g), h = qtNum(ln.h), qty = Math.max(1, Math.round(qtNum(ln.qty) || 1)); if (!g && !h) return;
      let part = g * (m ? +m.perGram : 0) + h * (+P.print.machineHour || 0);
      if (+P.print.minPart > 0 && part < +P.print.minPart) { part = +P.print.minPart; notes.push(x.minPart); }
      const a = part * qty; anyPrint = true; printSub += a;
      rows.push({ d: x.print + (ln.desc ? ' — ' + ln.desc : '') + ' · ' + (m ? m.name : '') + (g ? ' · ' + g + ' ' + x.g : '') + (h ? ' · ' + h + ' ' + x.h : ''), qty: String(qty), unit: qtMoney(part, l), a }); sub += a;
    } else if (ln.t === 'custom') {
      const u = qtNum(ln.amt), qty = Math.max(1, Math.round(qtNum(ln.qty) || 1)); if (!u || !ln.desc.trim()) return;
      const a = u * qty; rows.push({ d: ln.desc.trim(), qty: String(qty), unit: qtMoney(u, l), a }); sub += a;
    }
  });
  if (minH) notes.push(x.minHours.replace('{n}', P.minHours));
  if (anyPrint && q.setup && +P.print.setup > 0) { rows.push({ d: x.setup, qty: '1', unit: qtMoney(+P.print.setup, l), a: +P.print.setup }); sub += +P.print.setup; }
  let rush = 0; if (q.rush && +P.print.rushPct > 0 && anyPrint) rush = Math.round(printSub * +P.print.rushPct) / 100; // fixed 2026-11-09: was the whole subtotal
  let total = sub + rush;
  if (+P.print.minOrder > 0 && rows.length && total < +P.print.minOrder) { total = +P.print.minOrder; notes.push(x.minOrder); }
  const pct = q.promo ? (qtNum(q.promoPct) || (qtPromo() ? qtPromo().pct : 0)) : 0;
  const disc = pct ? Math.round(total * pct) / 100 : 0;
  return { rows, notes, sub, rush, rushPct: +P.print.rushPct || 0, disc, pct, total: Math.round((total - disc) * 100) / 100, minTotal: total };
}
function qtSheet(q, c) { // the A4 quote sheet NK-O (also what prints)
  const l = q.lang, x = QT_T[l], P = S.settings ? S.settings.pricing : null, note = P ? (P.vatNote[l] || P.vatNote.en || P.vatNote.sl) : '', bn = P && q.lines.some((ln) => ln.t === 'hours' && ln.svc === 'build') ? (P.buildNote[l] || P.buildNote.en) : '';
  const cell = (k, v, cls) => `<div class="nk-tb__cell${cls ? ' nk-tb__cell--' + cls : ''}"><span class="nk-tb__k">${esc(k)}</span><span class="nk-tb__v">${v}</span></div>`;
  return `<article class="qt-sheet" id="qt-sheet" aria-label="${esc(x.label)}">
    <header class="qt-head"><span class="tb-brand">${logo()}<span>${esc(x.studio)}</span></span><span class="qt-head__r"><span class="nk-label">${esc(x.label)}</span><strong class="qt-title">${esc(x.title)}</strong></span></header>
    <div class="nk-tb qt-tb" style="--tb-cols:4">
      ${cell(x.no, esc(q.no || '—'))}${cell(x.date, esc(qtDate(q.date, l)))}${cell(x.valid, esc(q.valid ? qtDate(q.valid, l) : '—'))}${cell(x.sheet, 'NK-O · 1 / 1')}
      ${cell(x.client, esc(q.client || '—') + (q.email ? '<br>' + esc(q.email) : ''), 'wide')}${cell(x.ref, esc(q.ref || '—'), 'wide')}
    </div>
    <table class="qt-table"><thead><tr><th>${esc(x.item)}</th><th class="qt-n">${esc(x.qty)}</th><th class="qt-n">${esc(x.unit)}</th><th class="qt-n">${esc(x.amount)}</th></tr></thead>
      <tbody>${c.rows.length ? c.rows.map((r) => `<tr><td>${esc(r.d)}</td><td class="qt-n">${esc(r.qty)}</td><td class="qt-n">${esc(r.unit)}</td><td class="qt-n">${esc(qtMoney(r.a, l))}</td></tr>`).join('') : `<tr><td colspan="4" class="qt-empty">—</td></tr>`}</tbody>
      <tfoot>${c.rush ? `<tr><td colspan="3">${esc(x.subtotal)}</td><td class="qt-n">${esc(qtMoney(c.sub, l))}</td></tr><tr><td colspan="3">${esc(x.rush)} · +${c.rushPct} %</td><td class="qt-n">${esc(qtMoney(c.rush, l))}</td></tr>` : ''}
        ${c.disc ? `${c.rush ? '' : `<tr><td colspan="3">${esc(x.subtotal)}</td><td class="qt-n">${esc(qtMoney(c.minTotal, l))}</td></tr>`}<tr><td colspan="3">${esc(x.disc)} · −${c.pct} %</td><td class="qt-n">−${esc(qtMoney(c.disc, l))}</td></tr>` : ''}
        <tr class="qt-total"><td colspan="3">${esc(x.total)}</td><td class="qt-n">${esc(qtMoney(c.total, l))}</td></tr></tfoot></table>
    ${c.notes.length || q.note.trim() || bn ? `<p class="nk-label">${esc(x.notes)}</p><ul class="qt-notes">${[...new Set(c.notes)].map((n) => `<li>${esc(n)}</li>`).join('')}${bn ? `<li>${esc(bn)}</li>` : ''}${q.note.trim() ? q.note.trim().split('\n').map((n) => `<li>${esc(n)}</li>`).join('') : ''}</ul>` : ''}
    ${note ? `<p class="qt-vat">${esc(note)}</p>` : ''}
    <footer class="qt-foot"><span>${esc(x.prepared)}: N. Kepa · ${esc(x.loc)}</span><span>nacekepa.work · kepanace@gmail.com</span></footer>
  </article>`;
}
function qtText(q, c) { // the quote as plain text for an e-mail
  const l = q.lang, x = QT_T[l], P = S.settings ? S.settings.pricing : null, out = [x.title + ' ' + q.no + ' — ' + x.studio, x.date + ': ' + qtDate(q.date, l) + (q.valid ? ' · ' + x.valid + ': ' + qtDate(q.valid, l) : ''), x.client + ': ' + (q.client || '—') + (q.email ? ' · ' + q.email : ''), q.ref ? x.ref + ': ' + q.ref : '', ''];
  c.rows.forEach((r) => out.push('- ' + r.d + ' · ' + r.qty + ' × ' + r.unit + ' = ' + qtMoney(r.a, l)));
  if (c.rush) out.push('', x.subtotal + ': ' + qtMoney(c.sub, l), x.rush + ' +' + c.rushPct + ' %: ' + qtMoney(c.rush, l));
  if (c.disc) out.push(x.disc + ' −' + c.pct + ' %: −' + qtMoney(c.disc, l));
  out.push('', x.total + ': ' + qtMoney(c.total, l));
  const notes = [...new Set(c.notes)]; if (P && q.lines.some((ln) => ln.t === 'hours' && ln.svc === 'build') && (P.buildNote[l] || P.buildNote.en)) notes.push(P.buildNote[l] || P.buildNote.en);
  if (q.note.trim()) notes.push(...q.note.trim().split('\n'));
  if (notes.length) out.push('', x.notes + ':', ...notes.map((n) => '- ' + n));
  if (P && (P.vatNote[l] || P.vatNote.en)) out.push('', P.vatNote[l] || P.vatNote.en);
  out.push('', 'N. Kepa · ' + x.loc + ' · nacekepa.work · kepanace@gmail.com');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function qtLineRow(ln, i) {
  const id = (f) => `qt-l-${i}-${f}`, inp = (f, label, attrs) => `<input class="nk-input" id="${id(f)}" data-qt-l="${i}" data-qt-f="${f}" aria-label="${label}" ${attrs} value="${esc(ln[f] ?? '')}">`;
  let body;
  if (ln.t === 'hours') body = `<select class="nk-input" id="${id('svc')}" data-qt-l="${i}" data-qt-f="svc" aria-label="Service">${Object.keys(QT_SVC).map((k) => `<option value="${k}"${ln.svc === k ? ' selected' : ''}>${QT_SVC[k].en}${S.settings && +S.settings.pricing.hourly[k] > 0 ? ` · ${S.settings.pricing.hourly[k]} €/h` : ' · no rate'}</option>`).join('')}</select>${inp('h', 'Hours', 'type="number" inputmode="decimal" min="0" step="0.25" placeholder="h"')}${inp('desc', 'Description (optional)', 'placeholder="what the hours cover (optional)"')}`;
  else if (ln.t === 'print') body = `<select class="nk-input" id="${id('mat')}" data-qt-l="${i}" data-qt-f="mat" aria-label="Material">${qtMats().map((m) => `<option value="${esc(m.key)}"${ln.mat === m.key ? ' selected' : ''}>${esc(m.name)} · ${m.perGram} €/g</option>`).join('') || '<option value="">no materials in Settings</option>'}</select>${inp('g', 'Weight in grams', 'type="number" inputmode="decimal" min="0" step="1" placeholder="g"')}${inp('h', 'Machine hours', 'type="number" inputmode="decimal" min="0" step="0.25" placeholder="h"')}${inp('qty', 'Copies', 'type="number" inputmode="numeric" min="1" step="1" placeholder="×"')}${inp('desc', 'Part name (optional)', 'placeholder="part name (optional)"')}`;
  else body = `${inp('desc', 'Description', 'placeholder="e.g. parts and materials at cost"')}${inp('amt', 'Unit price in €', 'type="number" inputmode="decimal" min="0" step="0.01" placeholder="€"')}${inp('qty', 'Quantity', 'type="number" inputmode="numeric" min="1" step="1" placeholder="×"')}`;
  return `<li class="qt-line qt-line--${ln.t}"><span class="nk-label qt-line__k">${ln.t === 'hours' ? 'Hours' : ln.t === 'print' ? 'Printed part' : 'Custom'}</span>${body}<button type="button" class="tb-copy" data-qt-act="rm" data-qt-i="${i}" aria-label="Remove line ${i + 1}">Remove</button></li>`;
}
function qtListView() {
  qtLoad();
  return `<div class="ad-list">${tabsView()}
    <p class="ad-small st-intro">A written quote from the prices in Settings. Quotes stay in this browser — nothing goes to the repository or the site.</p>
    <ol class="ad-items">${QT.saved.length ? QT.saved.map((s, i) => `<li class="ad-item${QT.q && QT.q.no === s.q.no ? ' is-sel' : ''}"><button type="button" class="ad-item__main" data-qt-act="load" data-qt-i="${i}"><span class="ad-item__t">${esc(s.q.no)} · ${esc(s.q.client || '—')}</span><span class="ad-item__m">${esc(s.q.date)} · ${esc(qtMoney(s.total, s.q.lang))} · ${s.q.lang.toUpperCase()}</span></button></li>`).join('') : '<li class="ad-item"><span class="ad-item__main"><span class="ad-item__m">No saved quotes yet. Fill the form and press “Save in this browser”.</span></span></li>'}</ol>
  </div>`;
}
function qtView() {
  qtLoad();
  const q = QT.q, c = qtCalc(q), P = S.settings ? S.settings.pricing : null, pm = qtPromo();
  const projects = S.projects.map((p, i) => `<option value="${esc(`NK-${String(p.year).slice(2)}-${String(i + 1).padStart(2, '0')} · ${p.title.en || p.slug}`)}"></option>`).join('');
  const mail = q.email ? `mailto:${encodeURIComponent(q.email)}?subject=${encodeURIComponent(QT_T[q.lang].subject.replace('{no}', q.no))}&body=${encodeURIComponent(qtText(q, c))}` : '';
  return `<div class="ad-editor qt">
    <div class="ad-editor__head"><div><p class="nk-label">Quote · NK-O</p><h2 class="sub">Quote composer</h2></div><div class="qt-headact"><button type="button" class="nk-btn nk-btn--sm" data-qt-act="new">+ New quote</button></div></div>
    ${!P || !(+P.hourly.cad > 0 || +P.hourly.iot > 0 || +P.hourly.build > 0 || +P.print.machineHour > 0 || qtMats().length) ? '<p class="ad-bar err" role="alert">No prices in Settings yet — fill in Settings › Prices first; custom lines still work.</p>' : ''}
    ${qbBox()}
    <fieldset class="ad-sec qt-form"><legend class="nk-label">Quote</legend><div class="form form-3">
      ${fld('qt-no', 'Quote no.', `<input class="nk-input" id="qt-no" data-qt="no" value="${esc(q.no)}">`)}
      ${fld('qt-date', 'Date', `<input class="nk-input" id="qt-date" data-qt="date" type="date" value="${esc(q.date)}">`)}
      ${fld('qt-valid', 'Valid until', `<input class="nk-input" id="qt-valid" data-qt="valid" type="date" value="${esc(q.valid)}">`, 'Optional')}
      ${fld('qt-client', 'Client', `<input class="nk-input" id="qt-client" data-qt="client" autocomplete="off" value="${esc(q.client)}">`)}
      ${fld('qt-email', 'Client e-mail', `<input class="nk-input" id="qt-email" data-qt="email" type="email" autocomplete="off" spellcheck="false" value="${esc(q.email)}">`, 'Optional — enables “Open in e-mail”')}
      ${fld('qt-lang', 'Language of the quote', `<select class="nk-input" id="qt-lang" data-qt="lang"><option value="sl"${q.lang === 'sl' ? ' selected' : ''}>Slovenščina</option><option value="en"${q.lang === 'en' ? ' selected' : ''}>English</option></select>`)}
      ${fld('qt-ref', 'Reference', `<input class="nk-input" id="qt-ref" data-qt="ref" list="qt-refs" autocomplete="off" value="${esc(q.ref)}"><datalist id="qt-refs">${projects}</datalist>`, 'The client’s brief, part or a sheet number — pick a project sheet from the list or type')}
    </div></fieldset>
    <fieldset class="ad-sec qt-form"><legend class="nk-label">Lines</legend>
      ${q.lines.length ? `<ol class="qt-lines">${q.lines.map(qtLineRow).join('')}</ol>` : '<p class="ad-small">No lines yet. Add hours of a service, a printed part or a custom amount.</p>'}
      <p class="qt-add"><button type="button" class="nk-btn nk-btn--sm" data-qt-act="add-hours">+ Hours</button><button type="button" class="nk-btn nk-btn--sm" data-qt-act="add-print">+ Printed part</button><button type="button" class="nk-btn nk-btn--sm" data-qt-act="add-custom">+ Custom line</button></p>
      <div class="qt-opts">
        ${P && +P.print.setup > 0 ? `<label class="ad-check"><input type="checkbox" id="qt-setup" data-qt="setup"${q.setup ? ' checked' : ''}> File preparation ${P.print.setup} € once per order with printed parts</label>` : ''}
        ${P && +P.print.rushPct > 0 ? `<label class="ad-check"><input type="checkbox" id="qt-rush" data-qt="rush"${q.rush ? ' checked' : ''}> Rush +${P.print.rushPct} % on printed parts</label>` : ''}
        <label class="ad-check"><input type="checkbox" id="qt-promo" data-qt="promo"${q.promo ? ' checked' : ''}> Discount${pm ? ` — promotion “${esc(pm.title)}” −${pm.pct} % is running` : ''}</label>
        ${q.promo ? fld('qt-promoPct', 'Discount · %', `<input class="nk-input" id="qt-promoPct" data-qt="promoPct" type="number" inputmode="decimal" min="0" max="100" step="1" placeholder="${pm ? pm.pct : ''}" value="${esc(q.promoPct)}">`, pm ? `Empty = the promotion’s ${pm.pct} %` : 'No promotion is running — type the percentage') : ''}
      </div>
      <div class="form">${fld('qt-note', 'Notes on the quote', `<textarea class="nk-input" id="qt-note" data-qt="note" rows="2">${esc(q.note)}</textarea>`, 'One note per line — delivery, what is included, how to accept. The VAT note from Settings is added automatically.', true)}</div>
    </fieldset>
    <div class="qt-act cta-row">
      <button type="button" class="nk-btn nk-btn--primary" data-qt-act="print"${c.rows.length ? '' : ' disabled'}>Print / save as PDF</button>
      <button type="button" class="nk-btn" data-qt-act="copy"${c.rows.length ? '' : ' disabled'}>Copy as text</button>
      ${mail && c.rows.length ? `<a class="nk-btn" href="${esc(mail)}" id="qt-mail">Open in e-mail</a>` : ''}
      <button type="button" class="nk-btn" data-qt-act="save"${c.rows.length ? '' : ' disabled'}>Save in this browser</button>
      <button type="button" class="nk-btn" data-jb-act="from-quote"${c.rows.length ? '' : ' disabled'} title="A job on the Jobs board with this client, the services and the printed parts">Start a job</button>
      ${QT.saved.some((s) => s.q.no === q.no) ? (QT.confirm === q.no ? `<span class="qt-confirm">Delete ${esc(q.no)}?<button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-qt-act="del-yes">Delete</button><button type="button" class="nk-btn nk-btn--sm" data-qt-act="del-no">Keep</button></span>` : `<button type="button" class="nk-btn nk-btn--ghost" data-qt-act="del">Delete saved</button>`) : ''}
      <span class="copy-msg" id="qt-msg" role="status" aria-live="polite">${esc(QT.msg)}</span>
    </div>
    ${qtSheet(q, c)}
  </div>`;
}
function qtInput(el) {
  const q = QT.q; if (!q) return;
  if (el.dataset.qtL != null) { const ln = q.lines[+el.dataset.qtL]; if (ln) ln[el.dataset.qtF] = el.value; }
  else if (el.type === 'checkbox') q[el.dataset.qt] = el.checked;
  else q[el.dataset.qt] = el.value;
  QT.msg = ''; QT.confirm = null;
  if (el.type === 'checkbox' || el.tagName === 'SELECT') { render(); return; }
  const sheet = document.getElementById('qt-sheet'); if (sheet) sheet.outerHTML = qtSheet(q, qtCalc(q)); // keep the caret: only the sheet is redrawn while typing
  const mail = document.getElementById('qt-mail'), act = root.querySelector('.qt-act'); if (act && ((q.email && !mail) || (!q.email && mail))) render();
  root.querySelectorAll('.qt-act [data-qt-act]').forEach((b) => { if (!/^del/.test(b.dataset.qtAct) && b.dataset.qtAct !== 'new') b.disabled = !qtCalc(q).rows.length; });
}
function qtPrint() {
  const de = document.documentElement; de.classList.add('qt-print');
  const off = () => { de.classList.remove('qt-print'); window.removeEventListener('afterprint', off); };
  window.addEventListener('afterprint', off); setTimeout(off, 60000);
  try { window.print(); } catch { off(); }
}
function qtAct(b) {
  const q = QT.q, act = b.dataset.qtAct, i = +b.dataset.qtI;
  QT.msg = '';
  if (act === 'add-hours') q.lines.push({ t: 'hours', svc: 'cad', h: '', desc: '' });
  if (act === 'add-print') q.lines.push({ t: 'print', mat: (qtMats()[0] || {}).key || '', g: '', h: '', qty: '1', desc: '' });
  if (act === 'add-custom') q.lines.push({ t: 'custom', desc: '', amt: '', qty: '1' });
  if (act === 'rm') q.lines.splice(i, 1);
  if (act === 'new') { QT.q = qtBlank(); QT.q.no = qtNextNo(QT.q.date); QT.confirm = null; }
  if (act === 'load' && QT.saved[i]) { QT.q = JSON.parse(JSON.stringify(QT.saved[i].q)); QT.confirm = null; }
  if (act === 'save') { const c = qtCalc(q), rec = { q: JSON.parse(JSON.stringify(q)), total: c.total, at: new Date().toISOString() }; const j = QT.saved.findIndex((s) => s.q.no === q.no); if (j >= 0) QT.saved[j] = rec; else QT.saved.unshift(rec); const out = QT.saved.slice(QT_MAX).map((s) => s.q.no); /* 2026-12-15: the quote that falls off the end is named, not dropped silently */ QT.saved = QT.saved.slice(0, QT_MAX); QT.msg = qtStore() ? (j >= 0 ? 'Updated.' : 'Saved in this browser.') + (out.length ? ' This browser keeps ' + QT_MAX + ' quotes — the oldest (' + out.join(', ') + ') was dropped. A file from the Backup tab keeps them all.' : '') : 'Could not save — storage is blocked in this browser.'; }
  if (act === 'del') QT.confirm = q.no;
  if (act === 'del-no') QT.confirm = null;
  if (act === 'del-yes') { QT.saved = QT.saved.filter((s) => s.q.no !== q.no); qtStore(); QT.confirm = null; QT.msg = 'Deleted.'; }
  if (act === 'copy') { const txt = qtText(q, qtCalc(q)); const done = () => { QT.msg = 'Copied.'; render(); }; const fail = () => { QT.msg = 'Copy failed — select the sheet and copy it by hand.'; render(); }; try { navigator.clipboard.writeText(txt).then(done, fail); } catch { fail(); } return; }
  if (act === 'print') { qtPrint(); return; }
  render();
  if (/^add-/.test(act)) root.querySelector('.qt-lines li:last-child input, .qt-lines li:last-child select')?.focus();
  if (act === 'new') document.getElementById('qt-client')?.focus();
  if (act === 'rm') root.querySelector('[data-qt-act="add-hours"]')?.focus();
}

// ---------- Quote from a brief (2026-11-09): paste the enquiry, get the quote pre-filled ----------
// A brief arrives by e-mail or Telegram as the text the order form builds (briefText() in app.js: "Services: …",
// "What should it do? …", "Quantity: …", "Deadline: …", "Material: …", "Your name: …", "Your email: …" — or the Slovenian
// labels — plus the hand-off lines of the tools: "Parts list:" items, a "Part studio:" spec, an "Estimate:" breakdown).
// qbParse() reads those labels in both languages, qbFill() turns them into a new quote: language of the quote, client,
// e-mail, reference (the first plain sentence of the brief), one Hours line per service (hours left for Nace), one Printed
// part line per parts-list item / studio sheet / estimate row (material matched to Settings, weight and machine hours taken
// when the brief carries them, copies from the quantity), rush and promotion when the estimate says so, and the requested
// deadline as a note. Nothing is priced that the brief does not state — empty fields are listed in the message so Nace
// fills them. Self-contained: remove QB … qbAct(), the qbBox() call in qtView(), the data-qb lines in the input / click
// handlers and the .qb-* rules in admin.css.
const QB = { text: '', msg: '', open: true };
const QB_L = { // the brief's labels per language (= T.<lang> in content.js); "?" labels carry the answer on the same line
  en: { services: 'Services', what: 'What should it do?', qty: 'Quantity', deadline: 'Deadline', files: 'Do you have files?', mat: 'Material', name: 'Your name', email: 'Your email', phone: 'Phone', reply: 'How should I reply?', note: 'Anything else?', parts: 'Parts list', studio: 'Part studio', est: 'Estimate', ref: ['Reference projects', 'Similar to', 'Compared sheets'], promo: 'with the promotion', time: 'Print time', part: 'Part', postp: 'Post-processing', setup: 'File preparation', dl: 'Requested deadline' },
  sl: { services: 'Storitve', what: 'Kaj naj izdelek počne?', qty: 'Količina', deadline: 'Rok', files: 'Imate datoteke?', mat: 'Material', name: 'Ime', email: 'E-pošta', phone: 'Telefon', reply: 'Kako naj odgovorim?', note: 'Še kaj?', parts: 'Kosovnica', studio: 'Studio dela', est: 'Ocena', ref: ['Referenčni projekti', 'Podobno kot', 'Primerjani listi'], promo: 'z akcijo', time: 'Čas tiska', part: 'Del', postp: 'Obdelava po tisku', setup: 'Priprava datoteke', dl: 'Želeni rok' }
};
const QB_SVC = { cad: ['3D design & CAD', '3D modeliranje in CAD'], print: ['3D printing & prototyping', '3D tisk in prototipi'], iot: ['Embedded systems & IoT', 'Vgrajeni sistemi in IoT'], build: ['Full custom builds', 'Celoten izdelek po meri'], post: ['Post-processing', 'Obdelava po tisku'] }; // = SERVICES[].title + pc.post in content.js
function qbNum(s) { // "3,5" / "1.234" (sl) and "3.5" / "1,234" (en) → number; a lone separator before exactly 3 digits groups thousands
  let v = String(s ?? '').trim(); if (!v) return 0;
  if (/[.,]\d{3}$/.test(v) && !/[.,].*[.,]/.test(v)) v = v.replace(/[.,]/, '');
  else if (/,/.test(v) && /\./.test(v)) v = v.lastIndexOf(',') > v.lastIndexOf('.') ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  else v = v.replace(',', '.');
  const n = parseFloat(v); return isFinite(n) && n > 0 ? n : 0;
}
function qbMatKey(s) { // the Settings material named in a piece of brief text ("PETG", "ABS / ASA" → abs, "Nylon / PA-CF" → pacf, "TPU / flexible" → tpu)
  const ms = qtMats().slice().sort((a, b) => b.name.length - a.name.length), up = ' ' + String(s || '').toUpperCase() + ' ';
  for (const m of ms) if (up.indexOf(' ' + m.name.toUpperCase() + ' ') >= 0) return m.key;
  for (const m of ms) { const w = m.name.toUpperCase().split(/[\s/]+/)[0]; if (w.length >= 2 && new RegExp('(^|[^A-Z0-9-])' + w.replace(/[-]/g, '\\-') + '(?![A-Z0-9])').test(up)) return m.key; }
  return '';
}
function qbItems(rest, lines, i) { // the items of a tool line: inline "a; b; c." or the indented "– a" lines that follow
  const out = []; let j = i;
  if (rest.trim()) out.push(...rest.replace(/\.$/, '').split('; '));
  while (j + 1 < lines.length && /^\s*[–-]\s+/.test(lines[j + 1])) { j++; out.push(lines[j].replace(/^\s*[–-]\s+/, '').trim()); }
  return { items: out.map((s) => s.trim()).filter(Boolean), next: j };
}
function qbParse(raw) {
  const text = String(raw || '').replace(/\r/g, ''), lines = text.split('\n').map((l) => l.replace(/\s+$/, ''));
  const lang = /(^|\n)\s*(Ime|E-pošta|Storitve):/.test(text) ? 'sl' : 'en', L = QB_L[lang], o = { lang, services: [], what: [], parts: [], studio: null, est: null, ref: '', promo: false, rush: false, qty: 0, deadline: '', mat: '', client: '', email: '', phone: '', found: [], post: 0 };
  const labelRe = (lab) => new RegExp('^\\s*' + lab.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (/\?$/.test(lab) ? '\\s*' : ':\\s*') + '(.*)$');
  const KEYS = ['services', 'what', 'qty', 'deadline', 'files', 'mat', 'name', 'email', 'phone', 'reply', 'note'];
  const svcKey = (s) => Object.keys(QB_SVC).find((k) => QB_SVC[k].some((t) => s.toLowerCase().indexOf(t.toLowerCase()) >= 0));
  let inWhat = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]; if (!l.trim()) { if (inWhat && o.what.length) inWhat = false; continue; }
    let k = null, rest = '';
    for (const key of KEYS) { const m = labelRe(L[key]).exec(l); if (m) { k = key; rest = m[1]; break; } }
    if (k === 'what') { inWhat = true; if (rest.trim()) o.what.push(rest.trim()); continue; }
    if (k && k !== 'mat') inWhat = false; // "Material:" is also a row inside a Part studio spec — handled below while inWhat
    if (inWhat && !k) {
      const tool = (lab) => { const m = new RegExp('^\\s*(?:(.*?[.!?])\\s+)?' + lab + ':\\s*(.*)$').exec(l); if (m && m[1]) o.what.push(m[1]); return m ? m[2] : null; }; // a sentence typed before the tool line stays in the brief
      let r;
      if ((r = tool(L.parts)) != null) { const it = qbItems(r, lines, i); i = it.next; it.items.forEach((s) => { const m = /^\d+\.\s*(?:(.+?) — )?([\d.,]+) × ([\d.,]+) × ([\d.,]+) mm(.*)$/.exec(s); if (!m) return; const tail = m[5] || '', q = /· × (\d+)/.exec(tail), g = /≈ ([\d.,]+) g/.exec(tail), h = /≈ ([\d.,]+) h/.exec(tail), mat = tail.split(' · ').map((x) => x.trim()).filter(Boolean)[0]; const qty = q ? +q[1] : 1; o.parts.push({ name: (m[1] || '').trim(), size: `${m[2]} × ${m[3]} × ${m[4]} mm`, qty, mat: qbMatKey(mat && !/^×/.test(mat) ? mat : ''), g: g ? qbNum(g[1]) : 0, h: h ? qbNum(h[1]) / qty : 0 }); }); o.found.push('parts'); continue; }
      if ((r = tool(L.studio)) != null) { const it = qbItems(r, lines, i); i = it.next; const st = { name: '', qty: 1, mat: '', g: 0, h: 0 }; it.items.forEach((s) => { let m; if ((m = new RegExp('^' + L.part + ': (.*)$').exec(s))) st.name = m[1]; else if ((m = new RegExp('^' + L.qty + ': (\\d+)$').exec(s))) st.qty = +m[1]; else if ((m = /^[^:]+: ≈ ([\d.,]+) g (.+)$/.exec(s))) { st.g = qbNum(m[1]); st.mat = qbMatKey(m[2]); } else if ((m = new RegExp('^' + L.time + ': ≈ ([\\d.,]+) h').exec(s))) st.h = qbNum(m[1]); else if ((m = new RegExp('^' + L.mat + ': (.*)$').exec(s)) && !st.mat) st.mat = qbMatKey(m[1]); }); o.studio = st; o.found.push('studio'); continue; }
      if ((r = tool(L.est)) != null) { const it = qbItems(r, lines, i); i = it.next; const est = { hours: [], print: null, post: 0 }; if ((r + ' ' + it.items.join(' ')).indexOf(L.promo) >= 0) o.promo = true; it.items.map((s) => s.replace(/ → .*$/, '')).forEach((s) => { const k2 = svcKey(s), h = /([\d.,]+) h/.exec(s); if (k2 === 'print') { const g = /([\d.,]+) g/.exec(s), q = /× (\d+)/.exec(s), ru = /\+(\d+) %/.exec(s); est.print = { mat: qbMatKey(s.split('·')[1] || ''), g: g ? qbNum(g[1]) : 0, h: h ? qbNum(h[1]) : 0, qty: q ? +q[1] : 1 }; if (ru) o.rush = true; } else if (k2 === 'post' && h) est.post = qbNum(h[1]); else if (k2 && h) est.hours.push({ svc: k2, h: qbNum(h[1]) }); }); o.est = est; o.found.push('est'); continue; }
      const refLab = L.ref.find((lab) => l.trim().indexOf(lab + ':') === 0); if (refLab) { o.ref = o.ref || l.trim().slice(refLab.length + 1).split(';')[0].trim(); continue; }
      o.what.push(l.trim()); continue;
    }
    if (!k) { const em = !o.email && /^\s*Contact:\s*(\S+@\S+)/.exec(l); if (em) o.email = em[1]; continue; }
    const v = rest.trim();
    if (k === 'services') { v.split(/,\s*/).forEach((s) => { const key = svcKey(s); if (key && key !== 'post' && o.services.indexOf(key) < 0) o.services.push(key); }); }
    else if (k === 'qty') o.qty = Math.round(qbNum(v));
    else if (k === 'deadline') o.deadline = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
    else if (k === 'mat') o.mat = qbMatKey(v);
    else if (k === 'name') o.client = v;
    else if (k === 'email') { const em = /\S+@\S+/.exec(v); o.email = em ? em[0] : ''; }
    else if (k === 'phone') o.phone = v;
    if (k && o.found.indexOf(k) < 0 && v) o.found.push(k);
  }
  if (!o.ref) { const plain = o.what.find((w) => !/^[^:]{2,40}:/.test(w) && w.length > 3); if (plain) o.ref = plain.length > 80 ? plain.slice(0, 77).replace(/\s+\S*$/, '') + '…' : plain; }
  if (!o.ref) { const code = /\[(NK-[A-Z0-9]{4,8})\]/.exec(text); if (code) o.ref = code[1]; }
  return o;
}
function qbFill() {
  const o = qbParse(QB.text), q = qtBlank(), todo = [], got = [];
  if (!o.found.length && !o.email && !o.what.length) { QB.msg = 'Nothing recognised — paste the whole brief (the text of the e-mail or Telegram message).'; render(); return; }
  q.lang = o.lang; q.no = qtNextNo(q.date); q.client = o.client; q.email = o.email; q.ref = o.ref; q.rush = o.rush; q.promo = o.promo;
  if (o.client) got.push(o.client); if (o.email) got.push(o.email); got.push(o.lang === 'sl' ? 'quote in Slovenian' : 'quote in English');
  const hours = {}; (o.est ? o.est.hours : []).forEach((h) => { hours[h.svc] = h.h; });
  o.services.filter((s) => s !== 'print').forEach((s) => { q.lines.push({ t: 'hours', svc: s, h: hours[s] ? String(hours[s]) : '', desc: '' }); if (!hours[s]) todo.push('hours for ' + QT_SVC[s].en); });
  if (o.est && o.est.post) q.lines.push({ t: 'hours', svc: 'post', h: String(o.est.post), desc: '' });
  const partLine = (p, src) => { q.lines.push({ t: 'print', mat: p.mat || o.mat || (qtMats()[0] || {}).key || '', g: p.g ? String(Math.round(p.g)) : '', h: p.h ? String(Math.round(p.h * 100) / 100) : '', qty: String(Math.max(1, p.qty || 1)), desc: p.name || (p.size || '') }); if (!p.g && !p.h) todo.push('weight and print time for ' + (p.name || p.size || 'the printed part')); else if (!p.mat && !o.mat) todo.push('material for ' + (p.name || p.size || 'the printed part')); };
  if (o.parts.length) { o.parts.forEach((p) => partLine(p)); got.push(o.parts.length + (o.parts.length === 1 ? ' part from the parts list' : ' parts from the parts list')); }
  else if (o.studio) { partLine(o.studio); got.push('the Part studio sheet'); }
  else if (o.est && o.est.print) { partLine(o.est.print); got.push('the printed part of the estimate'); }
  else if (o.services.indexOf('print') >= 0) { partLine({ name: '', qty: o.qty || 1, mat: o.mat, g: 0, h: 0 }); }
  if (o.services.length) got.push(o.services.length + (o.services.length === 1 ? ' service' : ' services'));
  if (o.rush) got.push('rush'); if (o.promo) got.push('promotion');
  if (o.deadline) { q.note = QB_L[o.lang].dl + ': ' + qtDate(o.deadline, o.lang); got.push('deadline as a note'); }
  if (!o.client) todo.push('the client'); if (!q.lines.length) todo.push('the lines (no service recognised)');
  QT.q = q; QT.confirm = null; QT.msg = '';
  QB.msg = 'New quote filled from the brief — ' + got.join(' · ') + '.' + (todo.length ? ' Still to fill: ' + todo.join('; ') + '.' : ' Check the lines and print.');
  QB.open = false;
  render();
  const first = root.querySelector('.qt-lines input[value=""]:not([type="number"]), .qt-lines input[type="number"][value=""]') || document.getElementById('qt-client');
  if (first) first.focus();
}
function qbBox() {
  return `<details class="ad-sec qb"${QB.open ? ' open' : ''} id="qb"><summary class="nk-label qb-sum">From a brief</summary>
    <p class="ad-small">Paste the enquiry as it arrived (the e-mail or the Telegram message, EN or SL). The quote below is filled with the client, the services, the printed parts and what the brief already says about weight, print time, material and deadline — the rest stays empty for you.</p>
    ${fld('qb-text', 'The brief', `<textarea class="nk-input qb-text" id="qb-text" data-qb="text" rows="6" spellcheck="false" placeholder="Services: 3D printing & prototyping&#10;What should it do? …&#10;Quantity: 4&#10;Your name: …">${esc(QB.text)}</textarea>`, 'Only read in this browser — nothing is sent anywhere.', true)}
    <p class="qt-add"><button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-qb-act="fill"${QB.text.trim() ? '' : ' disabled'}>Fill the quote from the brief</button><button type="button" class="nk-btn nk-btn--sm" data-qb-act="clear"${QB.text.trim() ? '' : ' disabled'}>Clear</button></p>
  </details>${QB.msg ? `<p class="ad-bar qb-msg" role="status" aria-live="polite">${esc(QB.msg)}</p>` : ''}`;
}
function qbAct(b) {
  if (b.dataset.qbAct === 'fill') { qbFill(); return; }
  if (b.dataset.qbAct === 'clear') { QB.text = ''; QB.msg = ''; QB.open = true; render(); document.getElementById('qb-text')?.focus(); }
}

// ---------- Jobs tab (2026-11-11): job board + job card NK-J ----------
// What happens to an enquiry after the quote? Until now nothing in the admin kept track: the brief sat in the mailbox, the
// quote in the Quote tab, the deadline in Nace's head. The Jobs tab is a small board of every job — Enquiry → Quoted → In
// progress → Delivered (or declined) — with the due date, the client, the services, a checklist of the workshop steps (the
// eight process steps the home page lists, filtered by the job's services, plus post-processing) and the parts, and an A4
// **job card NK-J** (traveller) in the drawing-sheet look that prints alone and goes next to the printer. A job starts
// blank ("+ New job"), from the pasted brief ("From a brief": client, e-mail, phone, reference, tracking code, deadline,
// services and the parts list are read by qbParse() of the Quote tab) or from the quote on screen ("Start a job" in the
// Quote tab: client, reference, language, services, printed parts and the total). Jobs are kept in this browser only
// (localStorage "nk-admin-jobs", JB_MAX) and never in the repository or on the site — like the quotes. Self-contained:
// remove JB_KEY … jbAct(), the 'jobs' entries in TAB_NAMES / tabsView(), the isJb() lines in listView() / editorView(),
// the data-jb lines in the input / click handlers, the "Start a job" button in qtView() and the .jb-* rules in admin.css.
const JB_KEY = 'nk-admin-jobs', JB_MAX = 60;
const isJb = () => S.tab === 'jobs';
const JB_STATUS = [['open', 'Enquiry'], ['quoted', 'Quoted'], ['progress', 'In progress'], ['done', 'Delivered'], ['declined', 'Declined']];
const JB_SVC = [['cad', '3D design & CAD'], ['print', '3D printing & prototyping'], ['iot', 'Embedded systems & IoT'], ['build', 'Full custom build'], ['post', 'Post-processing']]; // = the services on #services
const JB_STEPS = [['brief', 'Brief', ''], ['cad', 'CAD', 'cad'], ['sim', 'Sim & calc', 'cad'], ['slice', 'Slice & print', 'print'], ['fw', 'Firmware', 'iot'], ['asm', 'Assembly', 'build'], ['post', 'Post-processing', 'post'], ['test', 'Test', 'build'], ['deliver', 'Deliver', '']]; // = the process steps on the home page (+ post-processing); '' = every job
const JB = { list: null, sel: null, msg: '', confirm: null, brief: '', briefMsg: '', briefOpen: false, drop: '' };
function jbNormal(j) { return Object.assign({ no: '', client: '', email: '', phone: '', ref: '', code: '', lang: 'sl', status: 'open', due: '', services: [], steps: {}, parts: '', notes: '', quote: '', total: '', created: today(), log: [] }, j); }
function jbLoad() { if (JB.list) return; try { const a = JSON.parse(localStorage.getItem(JB_KEY) || '[]'); JB.list = Array.isArray(a) ? a.filter((j) => j && j.no).map(jbNormal) : []; } catch { JB.list = []; } }
function jbStore() { try { localStorage.setItem(JB_KEY, JSON.stringify(JB.list.slice(0, JB_MAX))); return true; } catch { return false; } }
function jbClosed(j) { return j.status === 'done' || j.status === 'declined'; }
function jbOpen() { jbLoad(); return JB.list.filter((j) => !jbClosed(j)); }
function jbCur() { jbLoad(); return JB.list.find((j) => j.no === JB.sel) || null; }
function jbNextNo(date) { // NK-J-YYMMDD-NN, NN = one more than the jobs already started that day
  const d = String(date || today()).replace(/-/g, '').slice(2), pre = 'NK-J-' + d + '-';
  let n = 0; JB.list.forEach((j) => { const m = new RegExp('^' + pre + '(\\d+)$').exec(j.no); if (m) n = Math.max(n, +m[1]); });
  return pre + String(n + 1).padStart(2, '0');
}
function jbStatusName(s) { return (JB_STATUS.find(([k]) => k === s) || JB_STATUS[0])[1]; }
function jbSteps(j) { return JB_STEPS.filter(([, , svc]) => !svc || j.services.indexOf(svc) >= 0); }
function jbDays(due) { if (!/^\d{4}-\d{2}-\d{2}$/.test(due || '')) return null; return Math.round((new Date(due + 'T00:00:00') - new Date(today() + 'T00:00:00')) / 864e5); }
function jbDue(j, long) { // the due date as the board shows it: overdue / due today / due in N days (open jobs only)
  const d = jbDays(j.due); if (d == null) return { t: long ? 'No due date' : 'no date', cls: '' };
  if (jbClosed(j)) return { t: qtDate(j.due, 'en'), cls: '' };
  if (d < 0) return { t: (long ? 'Overdue by ' : '') + (-d) + (-d === 1 ? ' day' : ' days') + (long ? '' : ' late'), cls: 'is-late' };
  if (d === 0) return { t: 'Due today', cls: 'is-soon' };
  if (d <= 7) return { t: 'Due in ' + d + (d === 1 ? ' day' : ' days'), cls: 'is-soon' };
  return { t: (long ? 'Due ' : '') + qtDate(j.due, 'en'), cls: '' };
}
function jbSort(a, b) { // open jobs first, by due date (no date last), then closed jobs, newest first
  const ac = jbClosed(a), bc = jbClosed(b); if (ac !== bc) return ac ? 1 : -1;
  if (ac) return (b.created || '').localeCompare(a.created || '') || b.no.localeCompare(a.no);
  if (!!a.due !== !!b.due) return a.due ? -1 : 1;
  return (a.due || '').localeCompare(b.due || '') || (a.created || '').localeCompare(b.created || '') || a.no.localeCompare(b.no);
}
function jbNew(seed) {
  jbLoad();
  const j = jbNormal(Object.assign({ no: jbNextNo(today()), created: today() }, seed || {}));
  j.log = [{ at: today(), s: j.status }];
  JB.list.unshift(j); JB.drop = '';
  while (JB.list.length > JB_MAX) { // 2026-12-15: over the limit a closed job goes first (never an open one while a closed one exists), and it is named on the board
    let k = -1; for (let i = JB.list.length - 1; i > 0; i--) if (jbClosed(JB.list[i])) { k = i; break; }
    if (k < 0) k = JB.list.length - 1;
    JB.drop += (JB.drop ? ', ' : '') + JB.list[k].no; JB.list.splice(k, 1);
  }
  jbStore();
  JB.sel = j.no; JB.msg = ''; JB.confirm = null;
  return j;
}
function jbFromQuote() { // "Start a job" in the Quote tab: the quote on screen → a job in "Quoted"
  jbLoad(); const q = QT.q; if (!q) return;
  const old = q.no && JB.list.find((j) => j.quote === q.no);
  if (old) { JB.sel = old.no; JB.msg = 'This quote already has job ' + old.no + '.'; S.tab = 'jobs'; render(); document.getElementById('jb-client')?.focus(); return; }
  const c = qtCalc(q), services = [];
  q.lines.forEach((ln) => { const s = ln.t === 'hours' ? ln.svc : ln.t === 'print' ? 'print' : ''; if (s && services.indexOf(s) < 0) services.push(s); });
  const parts = q.lines.filter((ln) => ln.t === 'print').map((ln) => { const m = qtMat(ln.mat); return (ln.desc.trim() || 'Printed part') + ' × ' + Math.max(1, Math.round(qtNum(ln.qty) || 1)) + (m ? ' · ' + m.name : '') + (qtNum(ln.g) ? ' · ' + qtNum(ln.g) + ' g' : '') + (qtNum(ln.h) ? ' · ' + qtNum(ln.h) + ' h' : ''); }).join('\n');
  const dl = /(?:Requested deadline|Želeni rok): (.+)$/m.exec(q.note || ''), due = dl ? jbIso(dl[1]) : '';
  const j = jbNew({ client: q.client, email: q.email, ref: q.ref, lang: q.lang, status: 'quoted', services, parts, quote: q.no, total: c.rows.length ? qtMoney(c.total, q.lang) : '', due, notes: q.note.replace(/(?:Requested deadline|Želeni rok): .+\n?/, '').trim() });
  JB.msg = 'Job ' + j.no + ' started from quote ' + q.no + '.';
  S.tab = 'jobs'; render(); document.getElementById('jb-due')?.focus();
}
function jbIso(d) { const m = /^(\d{1,2})[./ ]+(\d{1,2})[./ ]+(\d{4})/.exec(String(d).trim()); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; } // "27/11/2026" / "27. 11. 2026" → 2026-11-27
function jbFromBrief() { // "From a brief": the pasted enquiry → a job in "Enquiry" (qbParse() of the Quote tab reads it)
  const o = qbParse(JB.brief);
  if (!o.found.length && !o.email && !o.what.length) { JB.briefMsg = 'Nothing recognised — paste the whole brief (the text of the e-mail or Telegram message).'; render(); return; }
  const code = /\[(NK-[A-Z0-9]{4,8})\]/.exec(JB.brief);
  const parts = o.parts.map((p) => { const m = p.mat ? qtMat(p.mat) : null; return (p.name || 'Part') + ' · ' + p.size + ' × ' + p.qty + (m ? ' · ' + m.name : '') + (p.g ? ' · ≈ ' + Math.round(p.g) + ' g' : ''); }).join('\n');
  const j = jbNew({ client: o.client, email: o.email, phone: o.phone || '', ref: o.ref, code: code ? code[1] : '', lang: o.lang, due: o.deadline, services: o.services.slice(), parts, notes: o.what.filter((w) => w !== o.ref).join('\n') });
  JB.brief = ''; JB.briefMsg = ''; JB.briefOpen = false;
  const got = [j.client, j.email, j.phone, j.code, o.deadline ? 'due ' + qtDate(o.deadline, 'en') : '', o.services.length ? o.services.length + (o.services.length === 1 ? ' service' : ' services') : '', o.parts.length ? o.parts.length + (o.parts.length === 1 ? ' part' : ' parts') : ''].filter(Boolean);
  JB.msg = 'Job ' + j.no + ' started from the brief — ' + got.join(' · ') + '.' + (j.client ? '' : ' Fill in the client.') + (j.due ? '' : ' Set a due date.');
  render(); document.getElementById(j.client ? 'jb-due' : 'jb-client')?.focus();
}
function jbSummary() {
  const open = jbOpen(), late = open.filter((j) => jbDays(j.due) != null && jbDays(j.due) < 0).length, week = open.filter((j) => { const d = jbDays(j.due); return d != null && d >= 0 && d <= 7; }).length, prog = open.filter((j) => j.status === 'progress').length;
  if (!JB.list.length) return 'No jobs yet.';
  return `${open.length} open${prog ? ` · ${prog} in progress` : ''}${late ? ` · <b class="is-late">${late} overdue</b>` : ''}${week ? ` · ${week} due within a week` : ''} · ${JB.list.length - open.length} delivered or declined`;
}
function jbCard(j) {
  const d = jbDue(j), st = jbSteps(j), done = st.filter(([k]) => j.steps[k]).length;
  return `<button type="button" class="jb-card${j.no === JB.sel ? ' is-sel' : ''}" data-jb-act="sel" data-jb-no="${esc(j.no)}" aria-pressed="${j.no === JB.sel}">
    <span class="jb-card__no">${esc(j.no)}${j.status === 'declined' ? ' · declined' : ''}</span>
    <span class="jb-card__t">${esc(j.client || 'No client yet')}</span>${j.ref ? `<span class="jb-card__r">${esc(j.ref)}</span>` : ''}
    <span class="jb-card__m"><span class="${d.cls}">${esc(d.t)}</span>${st.length ? ` · ${done}/${st.length} steps` : ''}${j.total ? ` · ${esc(j.total)}` : ''}</span></button>`;
}
function jbBoard() {
  return `<div class="jb-board">${JB_STATUS.slice(0, 4).map(([s, name]) => { const items = JB.list.filter((j) => j.status === s || (s === 'done' && j.status === 'declined')).sort(jbSort); return `<section class="jb-col" aria-label="${name} · ${items.length}"><h3 class="nk-label jb-col__h">${name} <span>${items.length}</span></h3>${items.length ? items.map(jbCard).join('') : '<p class="jb-empty">—</p>'}</section>`; }).join('')}</div>`;
}
function jbEditor(j) {
  const st = jbSteps(j), quotes = QT.saved.map((s) => `<option value="${esc(s.q.no)}">${esc(s.q.client || '')} · ${esc(qtMoney(s.total, 'en'))}</option>`).join('');
  const f = (k, label, attrs, hint) => fld('jb-' + k, label, `<input class="nk-input" id="jb-${k}" data-jb="${k}" autocomplete="off" ${attrs || ''} value="${esc(j[k])}">`, hint);
  return `<fieldset class="ad-sec jb-form" id="jb-form"><legend class="nk-label">Job ${esc(j.no)} · ${esc(jbStatusName(j.status))}</legend>
    <div class="form form-3">
      ${f('client', 'Client')}${f('email', 'E-mail', 'type="email" spellcheck="false"')}${f('phone', 'Phone', 'type="tel"')}
      ${f('ref', 'Reference', '', 'The part, the brief’s first sentence or a sheet number')}${f('code', 'Tracking code', 'spellcheck="false" placeholder="NK-…"', 'The [NK-…] code of the brief, if it came through the order form')}
      ${fld('jb-lang', 'Client’s language', `<select class="nk-input" id="jb-lang" data-jb="lang"><option value="sl"${j.lang === 'sl' ? ' selected' : ''}>Slovenščina</option><option value="en"${j.lang === 'en' ? ' selected' : ''}>English</option></select>`)}
      ${fld('jb-due', 'Due date', `<input class="nk-input" id="jb-due" data-jb="due" type="date" value="${esc(j.due)}">`, jbDue(j, true).t)}
      ${fld('jb-status', 'Status', `<select class="nk-input" id="jb-status" data-jb="status">${JB_STATUS.map(([k, n]) => `<option value="${k}"${j.status === k ? ' selected' : ''}>${n}</option>`).join('')}</select>`)}
      ${fld('jb-quote', 'Quote no.', `<input class="nk-input" id="jb-quote" data-jb="quote" list="jb-quotes" autocomplete="off" spellcheck="false" value="${esc(j.quote)}"><datalist id="jb-quotes">${quotes}</datalist>`, 'A quote saved in the Quote tab')}
      ${f('total', 'Agreed total', 'placeholder="€"', 'As quoted or agreed — nothing is calculated here')}
    </div>
    <p class="nk-label jb-k">Services</p>
    <div class="jb-checks">${JB_SVC.map(([k, n]) => `<label class="ad-check"><input type="checkbox" data-jb-svc="${k}"${j.services.indexOf(k) >= 0 ? ' checked' : ''}> ${n}</label>`).join('')}</div>
    <p class="nk-label jb-k">Steps <span class="jb-k__n">${st.filter(([k]) => j.steps[k]).length} / ${st.length}</span></p>
    <ol class="jb-steps">${st.map(([k, n]) => `<li><label class="ad-check"><input type="checkbox" data-jb-step="${k}"${j.steps[k] ? ' checked' : ''}> <span${j.steps[k] ? ' class="is-done"' : ''}>${n}</span></label></li>`).join('')}</ol>
    <div class="form">
      ${fld('jb-parts', 'Parts', `<textarea class="nk-input" id="jb-parts" data-jb="parts" rows="3" spellcheck="false">${esc(j.parts)}</textarea>`, 'One line per part — from the brief’s parts list or the quote’s printed parts')}
      ${fld('jb-notes', 'Notes', `<textarea class="nk-input" id="jb-notes" data-jb="notes" rows="3">${esc(j.notes)}</textarea>`, 'What the client wrote, what was agreed, what to remember')}
    </div>
    <div class="cta-row jb-act">
      <button type="button" class="nk-btn nk-btn--primary" data-jb-act="print">Print the job card</button>
      <button type="button" class="nk-btn" data-jb-act="copy">Copy as text</button>
      <button type="button" class="nk-btn" data-jc-act="mail">E-mail the client</button>
      ${j.quote && QT.saved.some((s) => s.q.no === j.quote) ? `<button type="button" class="nk-btn" data-jb-act="quote">Open quote ${esc(j.quote)}</button>` : ''}
      ${j.status !== 'done' ? '<button type="button" class="nk-btn" data-jb-act="done">Mark delivered</button>' : ''}
      ${JB.confirm === j.no ? `<span class="qt-confirm">Delete ${esc(j.no)}?<button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-jb-act="del-yes">Delete</button><button type="button" class="nk-btn nk-btn--sm" data-jb-act="del-no">Keep</button></span>` : '<button type="button" class="nk-btn nk-btn--ghost" data-jb-act="del">Delete</button>'}
      <span class="copy-msg" id="jb-msg" role="status" aria-live="polite">${esc(JB.msg)}</span>
    </div>
  </fieldset>`;
}
function jbSheet(j) { // the A4 job card NK-J (the traveller that goes next to the printer; also what prints)
  const st = jbSteps(j), d = jbDue(j, true);
  const cell = (k, v, cls) => `<div class="nk-tb__cell${cls ? ' nk-tb__cell--' + cls : ''}"><span class="nk-tb__k">${esc(k)}</span><span class="nk-tb__v">${v}</span></div>`;
  const lines = (t) => String(t || '').trim() ? `<ul class="qt-notes">${String(t).trim().split('\n').filter((l) => l.trim()).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : '<p class="jb-none">—</p>';
  return `<article class="qt-sheet jb-sheet" id="jb-sheet" aria-label="Job card NK-J">
    <header class="qt-head"><span class="tb-brand">${logo()}<span>Nace Kepa · Engineering studio</span></span><span class="qt-head__r"><span class="nk-label">Job card · NK-J</span><strong class="qt-title">JOB CARD</strong></span></header>
    <div class="nk-tb qt-tb" style="--tb-cols:4">
      ${cell('Job no.', esc(j.no))}${cell('Started', esc(qtDate(j.created, 'en')))}${cell('Due', `<span class="${d.cls}">${esc(j.due ? qtDate(j.due, 'en') : '—')}</span>`)}${cell('Status', esc(jbStatusName(j.status)))}
      ${cell('Client', esc(j.client || '—') + (j.email ? '<br>' + esc(j.email) : '') + (j.phone ? '<br>' + esc(j.phone) : '') + ' · ' + (j.lang === 'sl' ? 'SL' : 'EN'), 'wide')}${cell('Reference', esc(j.ref || '—') + (j.code ? '<br>' + esc(j.code) : '') + (j.quote ? '<br>' + esc(j.quote) + (j.total ? ' · ' + esc(j.total) : '') : ''), 'wide')}
    </div>
    <p class="nk-label">Services</p><p class="jb-svcs">${j.services.length ? j.services.map((k) => esc((JB_SVC.find(([s]) => s === k) || [k, k])[1])).join(' · ') : '—'}</p>
    <p class="nk-label">Steps</p>
    <table class="qt-table jb-table"><thead><tr><th class="jb-box"><span class="vh">Done</span></th><th>Step</th><th class="qt-n">Date · initials</th></tr></thead>
      <tbody>${st.map(([k, n], i) => `<tr><td class="jb-box" aria-label="${j.steps[k] ? 'done' : 'open'}">${j.steps[k] ? '☑' : '☐'}</td><td>${String(i + 1).padStart(2, '0')} · ${esc(n)}</td><td class="qt-n jb-fill"></td></tr>`).join('')}</tbody></table>
    <p class="nk-label">Parts</p>${lines(j.parts)}
    <p class="nk-label">Notes</p>${lines(j.notes)}
    ${j.log.length ? `<p class="nk-label">Log</p><p class="jb-log">${j.log.map((l) => esc(qtDate(l.at, 'en') + ' · ' + jbStatusName(l.s))).join(' → ')}</p>` : ''}
    <footer class="qt-foot"><span>N. Kepa · Škofja Loka</span><span>nacekepa.work · kepanace@gmail.com</span></footer>
  </article>`;
}
function jbText(j) {
  const st = jbSteps(j), out = ['JOB CARD ' + j.no + ' — Nace Kepa', 'Started: ' + qtDate(j.created, 'en') + ' · Due: ' + (j.due ? qtDate(j.due, 'en') : '—') + ' · Status: ' + jbStatusName(j.status), 'Client: ' + (j.client || '—') + (j.email ? ' · ' + j.email : '') + (j.phone ? ' · ' + j.phone : '') + ' · ' + (j.lang === 'sl' ? 'SL' : 'EN')];
  if (j.ref || j.code || j.quote) out.push('Reference: ' + [j.ref, j.code, j.quote ? j.quote + (j.total ? ' · ' + j.total : '') : ''].filter(Boolean).join(' · '));
  out.push('Services: ' + (j.services.length ? j.services.map((k) => (JB_SVC.find(([s]) => s === k) || [k, k])[1]).join(', ') : '—'), '', 'Steps:', ...st.map(([k, n]) => (j.steps[k] ? '[x] ' : '[ ] ') + n));
  if (j.parts.trim()) out.push('', 'Parts:', ...j.parts.trim().split('\n').map((l) => '- ' + l));
  if (j.notes.trim()) out.push('', 'Notes:', ...j.notes.trim().split('\n').map((l) => '- ' + l));
  return out.join('\n');
}
function jbBriefBox() {
  return `<details class="ad-sec qb jb-brief"${JB.briefOpen ? ' open' : ''} id="jb-brief"><summary class="nk-label qb-sum">From a brief</summary>
    <p class="ad-small">Paste the enquiry as it arrived (the e-mail or the Telegram message, EN or SL). A new job is started with the client, e-mail, phone, reference, tracking code, deadline, services and the parts list the brief carries. Nothing leaves this browser.</p>
    ${fld('jb-brief-text', 'The brief', `<textarea class="nk-input qb-text" id="jb-brief-text" data-jb-brief rows="5" spellcheck="false" placeholder="Services: 3D printing & prototyping&#10;What should it do? …&#10;Deadline: 2026-12-01&#10;Your name: …">${esc(JB.brief)}</textarea>`)}
    <p class="qt-add"><button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-jb-act="brief"${JB.brief.trim() ? '' : ' disabled'}>Start a job from the brief</button></p>
  </details>${JB.briefMsg ? `<p class="ad-bar qb-msg" role="status" aria-live="polite">${esc(JB.briefMsg)}</p>` : ''}`;
}
function jbListView() {
  jbLoad(); const list = JB.list.slice().sort(jbSort);
  return `<div class="ad-list">${tabsView()}
    <p class="ad-small st-intro">Enquiries, quotes and work in progress on one board, each with a printable job card. Jobs stay in this browser — nothing goes to the repository or the site.</p>
    <ol class="ad-items">${list.length ? list.map((j) => { const d = jbDue(j); return `<li class="ad-item${j.no === JB.sel ? ' is-sel' : ''}${jbClosed(j) ? ' is-hidden' : ''}"><button type="button" class="ad-item__main" data-jb-act="sel" data-jb-no="${esc(j.no)}"><span class="ad-item__t">${esc(j.client || 'No client yet')}${j.ref ? ' · ' + esc(j.ref) : ''}</span><span class="ad-item__m">${esc(j.no)} · ${esc(jbStatusName(j.status))} · <span class="${d.cls}">${esc(d.t)}</span></span></button></li>`; }).join('') : '<li class="ad-item"><span class="ad-item__main"><span class="ad-item__m">No jobs yet. Press “+ New job”, paste a brief, or start one from a quote.</span></span></li>'}</ol>
  </div>`;
}
function jbView() {
  jbLoad(); qtLoad(); const j = jbCur();
  return `<div class="ad-editor jb">
    <div class="ad-editor__head"><div><p class="nk-label">Jobs · NK-J</p><h2 class="sub">Job board</h2></div><div class="qt-headact"><button type="button" class="nk-btn nk-btn--sm" data-jb-act="new">+ New job</button></div></div>
    <p class="ad-small jb-sum" id="jb-sum">${jbSummary()}</p>
    ${JB.drop ? `<p class="ad-small bk-warn" role="status">This browser keeps ${JB_MAX} jobs — ${esc(JB.drop)} was dropped to make room. A file from the <button type="button" class="pl-link" data-tab="backup">Backup</button> tab keeps them all.</p>` : ''}
    ${jbBriefBox()}
    ${jbBoard()}
    ${jcBox()}
    ${j ? jbEditor(j) + jbSheet(j) : `<p class="ad-small">${JB.list.length ? 'Pick a job on the board to edit it or print its job card.' : 'Start the first job: “+ New job”, paste a brief above, or press “Start a job” under a quote in the Quote tab.'}</p>`}
  </div>`;
}
function jbInput(el) { // every change is saved at once (the board has no "save" — like a notebook)
  if (el.dataset.jbBrief != null) { JB.brief = el.value; JB.briefMsg = ''; root.querySelectorAll('[data-jb-act="brief"]').forEach((b) => { b.disabled = !JB.brief.trim(); }); return; }
  const j = jbCur(); if (!j) return;
  let redraw = false;
  if (el.dataset.jbSvc) { const k = el.dataset.jbSvc, i = j.services.indexOf(k); if (el.checked && i < 0) j.services.push(k); if (!el.checked && i >= 0) j.services.splice(i, 1); redraw = true; }
  else if (el.dataset.jbStep) { if (el.checked) j.steps[el.dataset.jbStep] = today(); else delete j.steps[el.dataset.jbStep]; redraw = true; }
  else if (el.dataset.jb === 'status') { if (j.status !== el.value) { j.status = el.value; j.log.push({ at: today(), s: j.status }); } redraw = true; }
  else if (el.dataset.jb) { j[el.dataset.jb] = el.value; if (el.dataset.jb === 'due') { jcShow(el.value); JC.undo = null; JC.msg = ''; } redraw = el.tagName === 'SELECT' || el.type === 'date'; }
  JB.msg = jbStore() ? 'Saved.' : 'Could not save — is storage blocked?'; JB.confirm = null;
  if (redraw) { render(); return; }
  const sheet = document.getElementById('jb-sheet'); if (sheet) sheet.outerHTML = jbSheet(j); // keep the caret while typing: only the sheet, the board and the list are redrawn
  const board = root.querySelector('.jb-board'); if (board) board.outerHTML = jbBoard();
  const list = root.querySelector('.ad-list'); if (list) list.outerHTML = jbListView();
  const sum = document.getElementById('jb-sum'); if (sum) sum.innerHTML = jbSummary();
  const cal = document.getElementById('jc'); if (cal) cal.outerHTML = jcBox(); // Jobs calendar (2026-11-20)
  const msg = document.getElementById('jb-msg'); if (msg) msg.textContent = JB.msg;
}
function jbAct(b) {
  jbLoad(); const act = b.dataset.jbAct, j = jbCur();
  JB.msg = '';
  if (act === 'sel') { JB.sel = b.dataset.jbNo; JB.confirm = null; JC.move = false; jcShow(jbCur()?.due); render(); document.getElementById('jb-form')?.scrollIntoView({ block: 'start' }); document.getElementById('jb-client')?.focus({ preventScroll: true }); return; }
  if (act === 'new') { const n = jbNew({}); JB.msg = 'Job ' + n.no + ' started.'; render(); document.getElementById('jb-client')?.focus(); return; }
  if (act === 'from-quote') { jbFromQuote(); return; }
  if (act === 'brief') { jbFromBrief(); return; }
  if (!j) return;
  if (act === 'done') { j.status = 'done'; j.log.push({ at: today(), s: 'done' }); if (!j.steps.deliver) j.steps.deliver = today(); jbStore(); JB.msg = 'Delivered.'; render(); document.getElementById('jb-status')?.focus(); return; }
  if (act === 'del') { JB.confirm = j.no; render(); root.querySelector('[data-jb-act="del-yes"]')?.focus(); return; }
  if (act === 'del-no') { JB.confirm = null; render(); root.querySelector('[data-jb-act="del"]')?.focus(); return; }
  if (act === 'del-yes') { JB.list = JB.list.filter((x) => x.no !== j.no); jbStore(); JB.confirm = null; JB.sel = null; JB.msg = 'Deleted.'; render(); root.querySelector('[data-jb-act="new"]')?.focus(); return; }
  if (act === 'quote') { const i = QT.saved.findIndex((s) => s.q.no === j.quote); if (i >= 0) { QT.q = JSON.parse(JSON.stringify(QT.saved[i].q)); QT.confirm = null; S.tab = 'quote'; render(); document.getElementById('qt-client')?.focus(); } return; }
  if (act === 'copy') { const txt = jbText(j); const done = () => { JB.msg = 'Copied.'; render(); }; const fail = () => { JB.msg = 'Copy failed — select the card and copy it by hand.'; render(); }; try { navigator.clipboard.writeText(txt).then(done, fail); } catch { fail(); } return; }
  if (act === 'print') { qtPrint(); return; } // the job card has the .qt-sheet class, so the quote's print mode prints it alone
}

// ---------- Jobs calendar NK-K (2026-11-20) ----------
// The due dates of the Jobs board on a month sheet, under the board in the Jobs tab: one row per week (ISO week number,
// Monday first), every job on the day it is due as a chip that selects it (overdue in redline, due within a week bold,
// delivered / declined struck through), today framed, "← / Today / →" to change the month, open jobs without a due date
// listed underneath, an agenda list of the month for phones. "Move … to another day" lets a click on a day set the
// selected job's due date (with Undo). "Add due dates to my calendar (.ics)" saves every open job's due date as an
// all-day event (made in the browser; no client e-mail or phone inside). "E-mail the client" in the job editor opens a
// mailto: with the reference and the tracking code. The Overview tab gets a "Jobs" box (summary + the next due dates).
// Reads JB.list only — nothing new is stored, nothing leaves the browser. Self-contained: remove JC … jcOverview(), the
// jcBox() call in jbView(), the jcShow() / #jc lines in jbInput() / jbAct(), the data-jc-act line in the click handler,
// the "mail" / "move" buttons in jbEditor(), the ov-jobs fieldset in ovView() and the .jc-* rules in admin.css.
const JC = { ym: '', msg: '', undo: null, move: false };
const JC_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const JC_DAYS = [['Mon', 'Monday'], ['Tue', 'Tuesday'], ['Wed', 'Wednesday'], ['Thu', 'Thursday'], ['Fri', 'Friday'], ['Sat', 'Saturday'], ['Sun', 'Sunday']];
const jcIsDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(new Date(s + 'T00:00:00Z'));
function jcYm() { return /^\d{4}-(0[1-9]|1[0-2])$/.test(JC.ym) ? JC.ym : today().slice(0, 7); }
function jcShow(day) { if (jcIsDay(day)) JC.ym = day.slice(0, 7); } // the calendar follows the job that is picked or re-dated
function jcStep(n) { const [y, m] = jcYm().split('-').map(Number); JC.ym = new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); }
function jcName(ym) { const [y, m] = ym.split('-').map(Number); return JC_MONTHS[m - 1] + ' ' + y; }
function jcWeek(day) { // ISO 8601 week number (the week with the year's first Thursday is week 1)
  const t = new Date(day + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - (t.getUTCDay() + 6) % 7 + 3);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((t - first) / 864e5 - 3 + (first.getUTCDay() + 6) % 7) / 7);
}
function jcWeeks(ym) { // the weeks (Monday … Sunday, as ISO days) that hold a day of the month
  const [y, m] = ym.split('-').map(Number), d = new Date(Date.UTC(y, m - 1, 1)), last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10), rows = [];
  d.setUTCDate(1 - (d.getUTCDay() + 6) % 7);
  while (d.toISOString().slice(0, 10) <= last) { const row = []; for (let i = 0; i < 7; i++) { row.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); } rows.push(row); }
  return rows;
}
function jcOn(day) { return JB.list.filter((j) => j.due === day).sort(jbSort); }
function jcChip(j) {
  const d = jbDue(j, true), cls = jbClosed(j) ? 'is-closed' : d.cls;
  return `<button type="button" class="jc-chip${cls ? ' ' + cls : ''}${j.no === JB.sel ? ' is-sel' : ''}" data-jb-act="sel" data-jb-no="${esc(j.no)}" aria-pressed="${j.no === JB.sel}" title="${esc(j.no + ' · ' + jbStatusName(j.status))}"><span class="jc-chip__n">${esc(j.no.replace(/^NK-J-\d{6}-/, ''))}</span><span class="jc-chip__t">${esc(j.client || j.ref || 'No client yet')}</span><span class="vh"> · ${esc(j.no)} · ${esc(jbStatusName(j.status))} · ${esc(d.t)}</span></button>`;
}
function jcBox() {
  jbLoad();
  const ym = jcYm(), now = today(), sel = jbCur(), movable = sel && !jbClosed(sel), move = JC.move && movable;
  const inMonth = JB.list.filter((j) => jcIsDay(j.due) && j.due.slice(0, 7) === ym).sort((a, b) => a.due.localeCompare(b.due) || jbSort(a, b));
  const open = inMonth.filter((j) => !jbClosed(j)).length, undated = jbOpen().filter((j) => !jcIsDay(j.due)).sort(jbSort);
  const cell = (day) => {
    const jobs = jcOn(day), out = day.slice(0, 7) !== ym;
    return `<td class="jc-day${out ? ' is-out' : ''}${day === now ? ' is-today' : ''}${day < now ? ' is-past' : ''}${(new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7 > 4 ? ' is-we' : ''}"${day === now ? ' aria-current="date"' : ''}><time class="jc-d" datetime="${day}">${+day.slice(8)}${day === now ? '<span class="vh"> · today</span>' : ''}</time>${jobs.map(jcChip).join('')}${move && sel.due !== day ? `<button type="button" class="jc-set" data-jc-act="due" data-jc-day="${day}"><span aria-hidden="true">+</span><span class="vh">Set the due date of ${esc(sel.no)} to ${esc(qtDate(day, 'en'))}</span></button>` : ''}</td>`;
  };
  return `<section class="ad-sec jc" id="jc" aria-labelledby="jc-h">
    <div class="jc-head"><div><p class="nk-label">Calendar · NK-K</p><h3 class="jc-title" id="jc-h">${jcName(ym)}</h3></div>
      <div class="jc-nav"><button type="button" class="nk-btn nk-btn--sm" data-jc-act="prev" aria-label="Previous month, ${jcName(new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5) - 2, 1)).toISOString().slice(0, 7))}">←</button><button type="button" class="nk-btn nk-btn--sm" data-jc-act="today"${ym === now.slice(0, 7) ? ' disabled' : ''}>Today</button><button type="button" class="nk-btn nk-btn--sm" data-jc-act="next" aria-label="Next month, ${jcName(new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 1)).toISOString().slice(0, 7))}">→</button></div></div>
    <p class="ad-small jc-sum" id="jc-sum">${inMonth.length ? `${inMonth.length} ${inMonth.length === 1 ? 'job is' : 'jobs are'} due in ${jcName(ym)}${open !== inMonth.length ? ` · ${open} still open` : ''}` : `No job is due in ${jcName(ym)}`}.${move ? ` <b>Pick the new due day for ${esc(sel.no)} — press “+” on a day.</b>` : ''}</p>
    <table class="jc-grid${move ? ' is-move' : ''}"><caption class="vh">Jobs by due date, ${jcName(ym)}</caption>
      <thead><tr><th scope="col" class="jc-wk"><abbr title="ISO week">Wk</abbr></th>${JC_DAYS.map(([s, l]) => `<th scope="col"><abbr title="${l}">${s}</abbr></th>`).join('')}</tr></thead>
      <tbody>${jcWeeks(ym).map((row) => `<tr><th scope="row" class="jc-wk"><span class="vh">Week </span>${jcWeek(row[0])}</th>${row.map(cell).join('')}</tr>`).join('')}</tbody></table>
    ${inMonth.length ? `<ol class="jc-agenda" aria-label="Due in ${jcName(ym)}">${inMonth.map((j) => { const d = jbDue(j, true); return `<li><button type="button" class="jc-row${j.no === JB.sel ? ' is-sel' : ''}" data-jb-act="sel" data-jb-no="${esc(j.no)}"><span class="jc-row__d">${esc(qtDate(j.due, 'en').slice(0, 5))}</span><span class="jc-row__t">${esc(j.client || 'No client yet')}${j.ref ? ' · ' + esc(j.ref) : ''}</span><span class="jc-row__m">${esc(j.no)} · ${esc(jbStatusName(j.status))} · <span class="${jbClosed(j) ? '' : d.cls}">${esc(d.t)}</span></span></button></li>`; }).join('')}</ol>` : ''}
    ${undated.length ? `<p class="jc-undated"><span class="nk-label">No due date · ${undated.length}</span>${undated.map(jcChip).join('')}</p>` : ''}
    <div class="cta-row jc-act">
      ${movable ? `<button type="button" class="nk-btn nk-btn--sm" data-jc-act="move" aria-pressed="${move}">${move ? 'Stop moving' : `Move ${esc(sel.no)} to another day`}</button>` : ''}
      <button type="button" class="nk-btn nk-btn--sm" data-jc-act="ics"${jbOpen().some((j) => jcIsDay(j.due)) ? '' : ' disabled'}>Add due dates to my calendar (.ics)</button>
      ${JC.undo ? '<button type="button" class="nk-btn nk-btn--sm nk-btn--ghost" data-jc-act="undo">Undo</button>' : ''}
      <span class="copy-msg" id="jc-msg" role="status" aria-live="polite">${esc(JC.msg)}</span>
    </div>
    <p class="ad-small">Jobs sit on the day they are due; the number is the last part of the job number. Overdue jobs are red, jobs due within a week bold, delivered and declined ones struck through. The .ics file holds the open jobs only — job number, client, reference, status and steps, no e-mail or phone.</p>
  </section>`;
}
function jcIcs() { // every open job with a due date as an all-day event (RFC 5545: CRLF, lines folded at 75 octets, text escaped)
  const jobs = jbOpen().filter((j) => jcIsDay(j.due)).sort(jbSort);
  const txt = (s) => String(s).replace(/\\/g, '\\\\').replace(/([,;])/g, '\\$1').replace(/\r?\n/g, '\\n');
  const day = (d) => d.replace(/-/g, ''), next = (d) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return day(t.toISOString().slice(0, 10)); };
  const te = new TextEncoder();
  const fold = (l) => { let out = '', n = 0; for (const ch of l) { const b = te.encode(ch).length; if (n + b > 73) { out += '\r\n '; n = 1; } out += ch; n += b; } return out; };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//nacekepa.work//Jobs NK-J//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Nace Kepa · jobs due'];
  jobs.forEach((j) => {
    const st = jbSteps(j), done = st.filter(([k]) => j.steps[k]).length;
    lines.push('BEGIN:VEVENT', 'UID:' + j.no.toLowerCase() + '@nacekepa.work', 'DTSTAMP:' + stamp, 'DTSTART;VALUE=DATE:' + day(j.due), 'DTEND;VALUE=DATE:' + next(j.due),
      'SUMMARY:' + txt('Due: ' + (j.client || 'No client yet') + (j.ref ? ' — ' + j.ref : '') + ' (' + j.no + ')'),
      'DESCRIPTION:' + txt([j.no + ' · ' + jbStatusName(j.status), st.length ? 'Steps: ' + done + ' / ' + st.length : '', j.code ? 'Tracking code: ' + j.code : '', j.quote ? 'Quote: ' + j.quote : ''].filter(Boolean).join('\n')),
      'TRANSP:TRANSPARENT', 'END:VEVENT');
  });
  lines.push('END:VCALENDAR');
  return { n: jobs.length, text: lines.map(fold).join('\r\n') + '\r\n' };
}
function jcMail(j) { // "E-mail the client": reference + tracking code in the subject, a greeting in the client's language
  const sl = j.lang === 'sl', subject = (j.code ? '[' + j.code + '] ' : '') + (j.ref || (sl ? 'Vaš projekt' : 'Your project'));
  return 'mailto:' + encodeURIComponent(j.email.trim()).replace(/%40/g, '@') + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent((sl ? 'Pozdravljeni' : 'Hello') + ',\n\n');
}
function jcAct(b) {
  jbLoad(); const act = b.dataset.jcAct, j = jbCur();
  const again = (sel) => { render(); (root.querySelector(sel) || document.getElementById('jc-h'))?.focus(); };
  if (act !== 'undo') JC.msg = '';
  if (act === 'prev' || act === 'next') { jcStep(act === 'prev' ? -1 : 1); again(`[data-jc-act="${act}"]`); return; }
  if (act === 'today') { JC.ym = ''; again('[data-jc-act="prev"]'); return; }
  if (act === 'move') { JC.move = !JC.move; again('[data-jc-act="move"]'); return; }
  if (act === 'due') {
    const day = b.dataset.jcDay; if (!j || jbClosed(j) || !jcIsDay(day)) return;
    JC.undo = { no: j.no, due: j.due }; const was = j.due; j.due = day; JC.move = false;
    JC.msg = jbStore() ? `${j.no} is now due ${qtDate(day, 'en')}${was ? ` (was ${qtDate(was, 'en')})` : ''}.` : 'Could not save — is storage blocked?';
    jcShow(day); again('[data-jc-act="undo"]'); return;
  }
  if (act === 'undo') {
    const u = JC.undo, x = u && JB.list.find((k) => k.no === u.no); JC.undo = null;
    if (x) { x.due = u.due; jbStore(); jcShow(u.due); JC.msg = `${x.no} is back ${u.due ? 'on ' + qtDate(u.due, 'en') : 'without a due date'}.`; }
    again('[data-jc-act="ics"]'); return;
  }
  if (act === 'ics') {
    const f = jcIcs(), name = 'nk-jobs-due-' + today() + '.ics';
    try {
      const url = URL.createObjectURL(new Blob([f.text], { type: 'text/calendar;charset=utf-8' })), a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
      JC.msg = `Saved ${name} · ${f.n} ${f.n === 1 ? 'job' : 'jobs'}. Open it to add the dates to your calendar.`;
    } catch (e) { JC.msg = 'Could not save the file: ' + e.message; }
    const m = document.getElementById('jc-msg'); if (m) m.textContent = JC.msg; return;
  }
  if (act === 'mail') {
    if (!j) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(j.email.trim())) { JB.msg = 'Add the client’s e-mail first.'; render(); document.getElementById('jb-email')?.focus(); return; }
    location.href = jcMail(j); return;
  }
}
function jcOverview() { // the "Jobs" box on the Overview tab
  jbLoad();
  const next = jbOpen().filter((j) => jcIsDay(j.due)).sort(jbSort).slice(0, 3);
  return `<p class="ad-small jb-sum">${jbSummary()}</p>
    ${next.length ? `<ul class="ov-feats jc-next">${next.map((j) => { const d = jbDue(j, true); return `<li class="ov-feat"><span class="nk-tag${d.cls === 'is-late' ? '' : ' nk-tag--ok'}">${d.cls === 'is-late' ? 'late' : 'due'}</span><b>${esc(j.client || 'No client yet')}${j.ref ? ' · ' + esc(j.ref) : ''}</b><span>${esc(j.no)} · ${esc(jbStatusName(j.status))} · <span class="${d.cls}">${esc(d.t)}</span>${d.cls ? ' · ' + esc(qtDate(j.due, 'en')) : ''}</span></li>`; }).join('')}</ul>` : ''}
    <p class="ad-small">Jobs and their calendar are in the <button type="button" class="pl-link" data-tab="jobs">Jobs</button> tab. They stay in this browser.</p>`;
}

// ---------- Backup tab (2026-12-15): the quotes and jobs of this browser in one file ----------
// The quotes (Quote tab) and the jobs (Jobs tab) are the only things the dashboard keeps that are NOT in the repository:
// they live in this browser's storage. Clearing the browser data, another browser or another computer — and they are
// gone or out of reach. This tab (a) shows what is stored here and how full the two lists are (QT_MAX / JB_MAX),
// (b) saves everything as one JSON file "nk-admin-backup-YYYY-MM-DD.json" and remembers when (localStorage
// "nk-admin-backup": date + a fingerprint of the data, so "changed since the last backup" is a fact, not a timer),
// (c) reads such a file back: every quote and job in it is compared with this browser (new / the same / different),
// then "Add what is missing", "Add + take the file's version" or "Replace everything" — with one-step Undo.
// The file is read as data only: plain JSON, size limit, known shape, field lengths capped, prototype keys dropped,
// and everything is escaped when shown. Nothing is sent anywhere; the GitHub token is never part of a backup.
// Self-contained: remove BK_KEY … bkOverview(), the 'backup' entries in TAB_NAMES / tabsView(), the isBk() lines in
// listView() / editorView(), the data-bk lines in the change / click handlers, the "ov-backup" fieldset in ovView(),
// the two "Backup tab" hints (qtAct() save message, JB.drop note in jbView()) and the .bk-* rules in admin.css.
const BK_KEY = 'nk-admin-backup', BK_KIND = 'nk-admin-backup', BK_BYTES = 2 * 1024 * 1024;
const isBk = () => S.tab === 'backup';
const BK = { msg: '', err: '', file: null, undo: null, confirm: false };
function bkData() { qtLoad(); jbLoad(); return { quotes: QT.saved, jobs: JB.list }; }
function bkSig(d) { // fingerprint of the stored data (FNV-1a over its JSON) — tells "changed since the last backup"
  const t = JSON.stringify([d.quotes, d.jobs]); let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16) + '-' + t.length;
}
function bkMeta() { try { const m = JSON.parse(localStorage.getItem(BK_KEY) || 'null'); return m && typeof m.at === 'string' && typeof m.sig === 'string' ? m : null; } catch { return null; } }
function bkAgo(iso) { const d = Math.floor((Date.now() - new Date(iso).getTime()) / 864e5); return isNaN(d) ? '' : d <= 0 ? 'today' : d === 1 ? 'yesterday' : d + ' days ago'; }
function bkStatus() { // empty | never | changed | ok
  const d = bkData(), m = bkMeta(), n = d.quotes.length + d.jobs.length;
  if (!n && !m) return { k: 'empty', t: 'Nothing to back up yet — no quotes or jobs are stored in this browser.' };
  if (!m) return { k: 'never', t: `${bkCount(d)} stored in this browser only, and never saved to a file.` };
  const when = `${m.at.slice(0, 10)} (${bkAgo(m.at)})`;
  if (m.sig !== bkSig(d)) return { k: 'changed', t: `Quotes or jobs changed since the last backup of ${when}.` };
  return { k: 'ok', t: `Everything is in the backup of ${when}.` };
}
function bkCount(d) { return `${d.quotes.length} quote${d.quotes.length === 1 ? '' : 's'} and ${d.jobs.length} job${d.jobs.length === 1 ? '' : 's'}`; }
function bkFlag() { const k = bkStatus().k; return k === 'never' || k === 'changed' ? '<abbr title="Not in a backup file yet">!</abbr>' : null; }
function bkText() { const d = bkData(); return JSON.stringify({ kind: BK_KIND, v: 1, site: 'nacekepa.work', made: new Date().toISOString(), counts: { quotes: d.quotes.length, jobs: d.jobs.length }, quotes: d.quotes, jobs: d.jobs }, null, 1) + '\n'; }
function bkDownload() {
  const d = bkData(), name = 'nk-admin-backup-' + today() + '.json';
  try {
    const url = URL.createObjectURL(new Blob([bkText()], { type: 'application/json;charset=utf-8' })), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    try { localStorage.setItem(BK_KEY, JSON.stringify({ at: new Date().toISOString(), sig: bkSig(d), quotes: d.quotes.length, jobs: d.jobs.length })); } catch {}
    BK.msg = `Saved ${name} — ${bkCount(d)}. Keep it somewhere outside this browser (a cloud folder, a USB stick).`; BK.err = '';
  } catch { BK.err = 'Could not save the file in this browser.'; BK.msg = ''; }
}
// --- reading a backup file: data only ---
function bkClean(v, depth) { // plain JSON values only; long strings cut, prototype keys dropped, depth and list length limited
  if (v == null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (typeof v === 'string') return v.slice(0, 20000);
  if (depth > 6 || typeof v !== 'object') return null;
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => bkClean(x, depth + 1));
  const o = {};
  Object.keys(v).slice(0, 80).forEach((k) => { if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') o[k.slice(0, 60)] = bkClean(v[k], depth + 1); });
  return o;
}
const bkNo = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$/.test(s);
function bkQuote(x) { // a saved quote as qtAct() 'save' writes it: { q: {...}, total, at }
  x = bkClean(x, 0);
  if (!x || typeof x !== 'object' || Array.isArray(x) || !x.q || typeof x.q !== 'object' || Array.isArray(x.q) || !bkNo(x.q.no)) return null;
  const q = Object.assign(qtBlank(), x.q);
  ['no', 'date', 'valid', 'lang', 'client', 'email', 'ref', 'promoPct', 'note'].forEach((k) => { q[k] = q[k] == null ? '' : String(q[k]); });
  q.lang = q.lang === 'en' ? 'en' : 'sl'; q.setup = !!q.setup; q.rush = !!q.rush; q.promo = !!q.promo;
  q.lines = (Array.isArray(q.lines) ? q.lines : []).filter((l) => l && typeof l === 'object' && !Array.isArray(l) && ['hours', 'print', 'custom'].indexOf(l.t) >= 0)
    .map((l) => { const o = { t: l.t }; ['svc', 'mat', 'h', 'g', 'qty', 'desc', 'amt'].forEach((k) => { if (l[k] != null) o[k] = String(l[k]); }); if (o.desc == null) o.desc = ''; return o; });
  return { q, total: typeof x.total === 'number' ? x.total : 0, at: typeof x.at === 'string' ? x.at : '' };
}
function bkJob(x) { // a job as jbNormal() shapes it
  x = bkClean(x, 0);
  if (!x || typeof x !== 'object' || Array.isArray(x) || !bkNo(x.no)) return null;
  const j = jbNormal(x);
  ['no', 'client', 'email', 'phone', 'ref', 'code', 'due', 'parts', 'notes', 'quote', 'total', 'created'].forEach((k) => { j[k] = j[k] == null ? '' : String(j[k]); });
  j.lang = j.lang === 'en' ? 'en' : 'sl';
  if (!JB_STATUS.some(([k]) => k === j.status)) j.status = 'open';
  if (!/^\d{4}-\d\d-\d\d$/.test(j.due)) j.due = '';
  j.services = (Array.isArray(j.services) ? j.services : []).filter((k) => JB_SVC.some(([id]) => id === k));
  const st = {}; if (j.steps && typeof j.steps === 'object' && !Array.isArray(j.steps)) JB_STEPS.forEach(([k]) => { if (j.steps[k]) st[k] = j.steps[k] === true ? true : String(j.steps[k]); }); j.steps = st;
  j.log = (Array.isArray(j.log) ? j.log : []).filter((l) => l && typeof l === 'object').map((l) => ({ at: String(l.at || ''), s: String(l.s || '') }));
  return j;
}
function bkParse(text, name) { // → { name, made, quotes, jobs, skipped } or throws a sentence for Nace
  let o; try { o = JSON.parse(text); } catch { throw new Error('This file is not a backup — it cannot be read as JSON.'); }
  if (!o || typeof o !== 'object' || o.kind !== BK_KIND) throw new Error('This file is not a backup made by this dashboard.');
  if (o.v !== 1) throw new Error('This backup was made by a newer version of the dashboard and cannot be read here.');
  if (!Array.isArray(o.quotes) || !Array.isArray(o.jobs)) throw new Error('This backup is damaged — the quotes or jobs list is missing.');
  const seen = {}, uniq = (list, key) => list.filter((x) => { const k = key(x); if (seen[k]) return false; seen[k] = 1; return true; });
  const quotes = uniq(o.quotes.map(bkQuote).filter(Boolean), (x) => 'q' + x.q.no), jobs = uniq(o.jobs.map(bkJob).filter(Boolean), (x) => 'j' + x.no);
  return { name: String(name || 'backup').slice(0, 80), made: typeof o.made === 'string' && !isNaN(new Date(o.made)) ? o.made : '', quotes, jobs, skipped: o.quotes.length + o.jobs.length - quotes.length - jobs.length };
}
function bkPick(input) {
  const f = input.files && input.files[0]; BK.file = null; BK.msg = ''; BK.err = ''; BK.confirm = false;
  const show = () => { render(); document.getElementById(BK.file ? 'bk-found' : 'bk-file')?.focus(); };
  if (!f) { show(); return; }
  if (f.size > BK_BYTES) { BK.err = 'This file is too large to be a backup (over 2 MB).'; show(); return; }
  const r = new FileReader();
  r.onload = () => { try { BK.file = bkParse(String(r.result), f.name); } catch (err) { BK.err = err.message; } show(); };
  r.onerror = () => { BK.err = 'The file could not be read.'; show(); };
  r.readAsText(f);
}
function bkDiff() { // each quote / job of the file against this browser
  const d = bkData(), f = BK.file, same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const row = (kind, no, title, sub, here, item) => ({ kind, no, title, sub, item, st: !here ? 'new' : same(here, item) ? 'same' : 'diff' });
  const rows = f.quotes.map((x) => row('Quote', x.q.no, x.q.client || 'No client', [x.q.date, x.q.ref].filter(Boolean).join(' · '), d.quotes.find((s) => s.q.no === x.q.no), x))
    .concat(f.jobs.map((j) => row('Job', j.no, j.client || 'No client yet', [jbStatusName(j.status), j.due ? 'due ' + j.due : '', j.ref].filter(Boolean).join(' · '), d.jobs.find((s) => s.no === j.no), j)));
  const n = (st) => rows.filter((r) => r.st === st).length;
  const only = d.quotes.filter((s) => !f.quotes.some((x) => x.q.no === s.q.no)).length + d.jobs.filter((s) => !f.jobs.some((x) => x.no === s.no)).length;
  return { rows, add: n('new'), same: n('same'), diff: n('diff'), only };
}
function bkApply(mode) { // 'add' | 'take' | 'replace'
  const d = bkData(), f = BK.file, before = { quotes: JSON.parse(JSON.stringify(d.quotes)), jobs: JSON.parse(JSON.stringify(d.jobs)) };
  const copy = (x) => JSON.parse(JSON.stringify(x));
  let quotes, jobs, left = 0;
  if (mode === 'replace') { quotes = f.quotes.map(copy); jobs = f.jobs.map(copy); }
  else {
    quotes = d.quotes.slice(); jobs = d.jobs.slice();
    f.quotes.forEach((x) => { const i = quotes.findIndex((s) => s.q.no === x.q.no); if (i < 0) quotes.push(copy(x)); else if (mode === 'take') quotes[i] = copy(x); });
    f.jobs.forEach((x) => { const i = jobs.findIndex((s) => s.no === x.no); if (i < 0) jobs.push(copy(x)); else if (mode === 'take') jobs[i] = copy(x); });
    quotes.sort((a, b) => String(b.q.date).localeCompare(String(a.q.date)) || String(b.q.no).localeCompare(String(a.q.no))); // newest first, as the Quote tab lists them
  }
  left = Math.max(0, quotes.length - QT_MAX) + Math.max(0, jobs.length - JB_MAX);
  QT.saved = quotes.slice(0, QT_MAX); JB.list = jobs.slice(0, JB_MAX);
  if (!qtStore() || !jbStore()) { QT.saved = before.quotes; JB.list = before.jobs; qtStore(); jbStore(); BK.err = 'Could not write to this browser’s storage — nothing was changed.'; BK.msg = ''; return; }
  if (JB.sel && !JB.list.some((j) => j.no === JB.sel)) JB.sel = null;
  BK.undo = before; BK.file = null; BK.confirm = false; BK.err = '';
  BK.msg = (mode === 'replace' ? 'Replaced with the file: ' : 'Restored: this browser now holds ') + bkCount({ quotes: QT.saved, jobs: JB.list }) + '.' + (left ? ` ${left} did not fit (this browser keeps ${QT_MAX} quotes and ${JB_MAX} jobs) — they are still in the file.` : '');
}
function bkAct(b) {
  const act = b.dataset.bkAct, focus = (sel) => root.querySelector(sel)?.focus();
  if (act === 'save') { bkDownload(); render(); focus('[data-bk-act="save"]'); return; }
  if (act === 'cancel') { BK.file = null; BK.confirm = false; BK.msg = ''; BK.err = ''; render(); focus('#bk-file'); return; }
  if (act === 'undo' && BK.undo) { QT.saved = BK.undo.quotes; JB.list = BK.undo.jobs; qtStore(); jbStore(); BK.undo = null; BK.msg = 'Undone — the quotes and jobs are as they were before the restore.'; render(); focus('#bk-file'); return; }
  if (!BK.file) return;
  if (act === 'replace') { BK.confirm = true; render(); focus('[data-bk-act="replace-yes"]'); return; }
  if (act === 'replace-no') { BK.confirm = false; render(); focus('[data-bk-act="replace"]'); return; }
  if (act === 'add' || act === 'take' || act === 'replace-yes') { bkApply(act === 'replace-yes' ? 'replace' : act); render(); focus(BK.undo ? '[data-bk-act="undo"]' : '#bk-file'); }
}
function bkFound() { // the file on screen: what it holds against this browser, and the three ways to use it
  const f = BK.file, x = bkDiff(), tag = { new: ['nk-tag--ok', 'new'], same: ['', 'same'], diff: ['nk-tag--rev', 'differs'] };
  const any = f.quotes.length + f.jobs.length;
  return `<div class="bk-found" id="bk-found" tabindex="-1" role="group" aria-label="The backup file">
    <p class="bk-line"><b>${esc(f.name)}</b>${f.made ? ` · made ${esc(f.made.slice(0, 10))} (${esc(bkAgo(f.made))})` : ''} · ${bkCount(f)}${f.skipped ? ` · ${f.skipped} unreadable entr${f.skipped === 1 ? 'y' : 'ies'} skipped` : ''}</p>
    ${any ? `<p class="ad-small">${x.add} not in this browser · ${x.diff} different here · ${x.same} the same${x.only ? ` · ${x.only} here that the file does not have` : ''}</p>
    <table class="ov-table bk-table"><thead><tr><th>Entry</th><th>Client</th><th>In this browser</th></tr></thead><tbody>
      ${x.rows.map((r) => `<tr><td><span class="nk-label">${r.kind}</span><br><b>${esc(r.no)}</b></td><td>${esc(r.title)}${r.sub ? `<br><span class="ov-url">${esc(r.sub)}</span>` : ''}</td><td><span class="nk-tag ${tag[r.st][0]}">${tag[r.st][1]}</span></td></tr>`).join('')}
    </tbody></table>` : '<p class="ad-small">The file holds no quotes and no jobs.</p>'}
    <div class="bk-actions">
      <button type="button" class="nk-btn nk-btn--primary" data-bk-act="add"${x.add ? '' : ' disabled'} title="Nothing in this browser is changed or removed">Add what is missing (${x.add})</button>
      <button type="button" class="nk-btn" data-bk-act="take"${x.diff ? '' : ' disabled'} title="Also overwrites the entries that differ with the file’s version">Add + take the file’s version (${x.add + x.diff})</button>
      ${BK.confirm ? `<span class="qt-confirm">Replace everything here with the file${x.only ? ` — ${x.only} entr${x.only === 1 ? 'y' : 'ies'} only this browser has will go` : ''}?<button type="button" class="nk-btn nk-btn--sm nk-btn--primary" data-bk-act="replace-yes">Replace</button><button type="button" class="nk-btn nk-btn--sm" data-bk-act="replace-no">Keep</button></span>`
        : `<button type="button" class="nk-btn" data-bk-act="replace"${any ? '' : ' disabled'}>Replace everything…</button>`}
      <button type="button" class="nk-btn" data-bk-act="cancel">Close the file</button>
    </div>
  </div>`;
}
function bkListView() {
  const d = bkData(), s = bkStatus();
  return `<div class="ad-list">${tabsView()}
    <p class="ad-small st-intro">Quotes and jobs are kept in this browser only. Save them to a file now and then, and read the file back on another computer or after the browser data was cleared.</p>
    <ol class="ad-items st-nav">
      <li class="ad-item"><a class="ad-item__main st-nav__a" href="#bk-here"><span class="ad-item__t">In this browser</span><span class="ad-item__m">${d.quotes.length} / ${QT_MAX} quotes · ${d.jobs.length} / ${JB_MAX} jobs</span></a></li>
      <li class="ad-item"><a class="ad-item__main st-nav__a" href="#bk-save"><span class="ad-item__t">Save a backup</span><span class="ad-item__m">${{ empty: 'nothing to save yet', never: 'never saved', changed: 'changes not saved', ok: 'up to date' }[s.k]}</span></a></li>
      <li class="ad-item"><a class="ad-item__main st-nav__a" href="#bk-restore"><span class="ad-item__t">Restore from a file</span></a></li>
    </ol>
  </div>`;
}
function bkView() {
  const d = bkData(), s = bkStatus(), m = bkMeta();
  const full = (n, max, what, goes) => n >= max ? `<p class="ad-small bk-warn">The ${what} list is full (${n} / ${max}): the next new ${what} drops ${goes} from this browser. Save a backup first.</p>` : n >= max - 5 ? `<p class="ad-small bk-warn">${max - n} free place${max - n === 1 ? '' : 's'} left for ${what}s (${n} / ${max}).</p>` : '';
  return `<div class="ad-editor bk">
    <div class="ad-editor__head"><div><p class="nk-label">Backup · quotes + jobs</p><h2 class="sub">Quotes and jobs in one file</h2></div></div>
    <fieldset class="ad-sec" id="bk-here"><legend class="nk-label">In this browser</legend>
      <ul class="ov-stats">${ovStat('Saved quotes', d.quotes.length, QT_MAX)}${ovStat('Jobs', d.jobs.length, JB_MAX)}${ovStat('Open jobs', jbOpen().length, d.jobs.length)}</ul>
      ${full(d.quotes.length, QT_MAX, 'quote', 'the oldest one')}${full(d.jobs.length, JB_MAX, 'job', 'a delivered or declined one (the oldest, if none is closed)')}
      <p class="ad-small">Projects, news and settings are not part of the backup — they are in the GitHub repository with their whole history. The GitHub token is never written to a backup.</p>
    </fieldset>
    <fieldset class="ad-sec" id="bk-save"><legend class="nk-label">Save a backup</legend>
      <p class="bk-line"><span class="nk-tag${s.k === 'ok' ? ' nk-tag--ok' : s.k === 'empty' ? '' : ' nk-tag--rev'}">${{ empty: 'empty', never: 'never saved', changed: 'changed', ok: 'saved' }[s.k]}</span> ${esc(s.t)}</p>
      ${m ? `<p class="ad-small">Last backup file: ${esc(m.at.slice(0, 10))} · ${bkCount({ quotes: { length: +m.quotes || 0 }, jobs: { length: +m.jobs || 0 } })}.</p>` : ''}
      <div class="bk-actions"><button type="button" class="nk-btn nk-btn--primary" data-bk-act="save"${d.quotes.length + d.jobs.length ? '' : ' disabled'}>Download the backup file</button></div>
    </fieldset>
    <fieldset class="ad-sec" id="bk-restore"><legend class="nk-label">Restore from a file</legend>
      <p class="ad-small">Pick a file saved here earlier (nk-admin-backup-….json). Nothing changes until you choose what to do with it.</p>
      <p class="bk-pick"><label class="nk-label" for="bk-file">Backup file</label><input class="nk-input" type="file" id="bk-file" data-bk-file accept=".json,application/json"></p>
      ${BK.file ? bkFound() : ''}
      ${BK.undo ? `<p class="bk-line"><button type="button" class="nk-btn nk-btn--sm" data-bk-act="undo">Undo the restore</button> <span class="ad-small">Brings back the ${bkCount(BK.undo)} this browser had before (until you leave the dashboard).</span></p>` : ''}
    </fieldset>
    <p class="copy-msg bk-msg${BK.err ? ' is-err' : ''}" id="bk-msg" role="status" aria-live="polite">${esc(BK.err || BK.msg)}</p>
  </div>`;
}
function bkOverview() { // the "Backup" box on the Overview tab
  const s = bkStatus();
  return `<p class="bk-line"><span class="nk-tag${s.k === 'ok' ? ' nk-tag--ok' : s.k === 'empty' ? '' : ' nk-tag--rev'}">${{ empty: 'empty', never: 'never saved', changed: 'changed', ok: 'saved' }[s.k]}</span> ${esc(s.t)}</p>
    <p class="ad-small">Quotes and jobs stay in this browser — the <button type="button" class="pl-link" data-tab="backup">Backup</button> tab saves them to a file and reads one back.</p>`;
}

// ---------- start ----------
render();
