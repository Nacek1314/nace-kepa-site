// Accessibility audit for nacekepa.work (daily maintenance run, 2026-12-13). No dependencies beyond Playwright.
// Per view, 1280 + 390 px, light + dark, EN + SL: controls without an accessible name, form fields without a label,
// images without alt, duplicate ids, aria-labelledby / aria-describedby / for pointing at nothing, heading levels that
// skip, text contrast under 4.5:1 (3:1 for large text) and positive tabindex.
// Run from the repo root with `npx astro preview` running:  NODE_PATH=$(npm root -g) node scripts/checks/a11y.cjs
const { chromium } = require('playwright');
const REPO = process.env.REPO || process.cwd();
const B = process.env.BASE || 'http://localhost:4321';
const projects = require(REPO + '/src/data/projects.json').filter(p => !p.hidden);
const news = require(REPO + '/src/data/news.json').filter(n => !n.hidden);
const withModel = projects.find(p => p.model) || projects[0];
const paths = (process.env.PATHS ? process.env.PATHS.split(',') : ['', '#services', '#work', '#p-' + projects[0].slug, '#p-' + withModel.slug, '#news', '#n-' + news[0].slug, '#skills', '#about', '#order', '#s-3d-printing', '#profile', '#mine', '#studio', '#gift', '#glossary', '#explain', '#story', '#compare']);
(async () => {
  const br = await chromium.launch();
  const out = {};
  const add = (k, where) => { (out[k] = out[k] || []).push(where); };
  for (const w of [1280, 390]) for (const scheme of ['light', 'dark']) for (const lp of ['/', '/sl/']) {
    const ctx = await br.newContext({ viewport: { width: w, height: w === 390 ? 844 : 800 }, colorScheme: scheme });
    const page = await ctx.newPage();
    for (const p of paths.map(x => lp + x).concat(lp === '/' ? ['/admin/', '/nope-404'] : [])) {
      await page.goto('about:blank'); await page.goto(B + p, { waitUntil: 'load' }); await page.waitForTimeout(400);
      const r = await page.evaluate(() => {
        const res = [];
        const vis = el => { if (el.closest('[hidden],[aria-hidden="true"],[inert]')) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility !== 'visible') return false; const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
        const idText = ids => (ids || '').split(/\s+/).map(i => { const e = document.getElementById(i); return e ? e.textContent : ''; }).join(' ').trim();
        const name = el => (el.getAttribute('aria-label') || idText(el.getAttribute('aria-labelledby')) || el.textContent.trim() || el.getAttribute('title') || [...el.querySelectorAll('img[alt]')].map(i => i.alt).join(' ') || [...el.querySelectorAll('svg title')].map(i => i.textContent).join(' ') || '').trim();
        const tagOf = el => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
        document.querySelectorAll('a[href],button,[role=button],[role=tab],[role=link],summary').forEach(el => { if (vis(el) && !name(el)) res.push(['NONAME', tagOf(el)]); });
        document.querySelectorAll('input:not([type=hidden]),select,textarea').forEach(el => { if (!vis(el)) return; const lab = el.getAttribute('aria-label') || idText(el.getAttribute('aria-labelledby')) || (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]') ? 'x' : '') || (el.closest('label') ? 'x' : '') || el.getAttribute('title'); if (!lab) res.push(['NOLABEL', tagOf(el)]); });
        document.querySelectorAll('img').forEach(el => { if (!el.hasAttribute('alt')) res.push(['NOALT', tagOf(el)]); });
        document.querySelectorAll('svg[role=img]').forEach(el => { if (!name(el)) res.push(['SVGNONAME', tagOf(el)]); });
        const ids = {}; document.querySelectorAll('[id]').forEach(el => { ids[el.id] = (ids[el.id] || 0) + 1; }); Object.keys(ids).forEach(i => { if (ids[i] > 1) res.push(['DUPID', i]); });
        ['aria-labelledby', 'aria-describedby', 'aria-controls', 'for'].forEach(a => document.querySelectorAll('[' + a + ']').forEach(el => { if (a === 'for' && el.tagName !== 'LABEL') return; el.getAttribute(a).split(/\s+/).filter(Boolean).forEach(i => { if (!document.getElementById(i) && vis(el)) res.push(['BADREF', a + '=' + i + ' on ' + tagOf(el)]); }); }));
        let last = 0; document.querySelectorAll('#app h1,#app h2,#app h3,#app h4,#app h5,#app h6, main h1, main h2, main h3, main h4').forEach(h => { if (!vis(h)) return; const l = +h.tagName[1]; if (last && l > last + 1) res.push(['HSKIP', 'h' + last + '→h' + l + ' ' + h.textContent.trim().slice(0, 40)]); last = l; });
        document.querySelectorAll('[tabindex]').forEach(el => { if (+el.getAttribute('tabindex') > 0) res.push(['TABINDEX', tagOf(el)]); });
        // contrast
        const parse = c => { const m = /rgba?\(([^)]+)\)/.exec(c); if (!m) return null; const p = m[1].split(/[,\s\/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
        const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
        const over = (a, b) => { const al = a[3]; return [a[0] * al + b[0] * (1 - al), a[1] * al + b[1] * (1 - al), a[2] * al + b[2] * (1 - al), 1]; };
        const bgOf = el => { const stack = []; for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.backgroundImage && cs.backgroundImage !== 'none' && !/gradient\(.*transparent/.test(cs.backgroundImage) && /url\(/.test(cs.backgroundImage)) return null; const c = parse(cs.backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] === 1) break; } } let base = [255, 255, 255, 1]; const html = parse(getComputedStyle(document.documentElement).backgroundColor), body = parse(getComputedStyle(document.body).backgroundColor); if (!stack.length || stack[stack.length - 1][3] < 1) { if (body && body[3] > 0) base = over(body, base); else if (html && html[3] > 0) base = over(html, base); } for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base); return base; };
        const seen = new Set();
        const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = tw.nextNode(); n; n = tw.nextNode()) {
          if (!n.nodeValue.trim()) continue; const el = n.parentElement; if (!el || seen.has(el) || !vis(el) || el.closest('svg,canvas,.vh,script,style,[disabled],[aria-disabled="true"]')) continue; seen.add(el);
          const cs = getComputedStyle(el); if (+cs.opacity === 0) continue; let op = 1; for (let e = el; e; e = e.parentElement) op *= +getComputedStyle(e).opacity; 
          if (op < 0.5) continue; /* still fading in (Story scenes before they are scrolled to) */ const fg0 = parse(cs.color), bg = bgOf(el); if (!fg0 || !bg) continue; fg0[3] *= op; const fg = over(fg0, bg);
          const L1 = lum(fg), L2 = lum(bg), cr = (Math.max(L1, L2) + .05) / (Math.min(L1, L2) + .05);
          const size = parseFloat(cs.fontSize), big = size >= 24 || (size >= 18.66 && +cs.fontWeight >= 700);
          if (cr < (big ? 3 : 4.5) - .02) res.push(['CONTRAST', tagOf(el) + ' ' + cr.toFixed(2) + ' "' + n.nodeValue.trim().slice(0, 24) + '"']);
        }
        return res;
      });
      r.forEach(x => add(x[0] + ' :: ' + x[1], `${w} ${scheme} ${p}`));
    }
    await ctx.close();
  }
  await br.close();
  const keys = Object.keys(out).sort();
  console.log(keys.length + ' distinct findings');
  keys.forEach(k => console.log(k + '  ×' + out[k].length + '  e.g. ' + out[k].slice(0, 2).join(' | ')));
})();
