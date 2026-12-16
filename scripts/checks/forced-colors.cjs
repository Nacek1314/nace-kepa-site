// Windows high contrast (forced colours) check for nacekepa.work (Windows high contrast package, 2026-12-16).
// In forced-colours mode the browser repaints text, borders and backgrounds with the system colours, but leaves the SVG
// drawings alone. This check opens the views with drawings in forced colours — system light and dark, each with the Sheet
// settings › Colours choice on "as the device", "Light" and "Dark" — and fails when a visible drawing line or drawing text has
// less than 3:1 contrast against the forced page background, or when a status tag has lost its mark.
// (A line in exactly the page colour is skipped: the grid and knock-out strokes are meant to vanish.)
//
// Run from the repo root after `npx astro build` with `npx astro preview` running:
//   NODE_PATH=$(npm root -g) node scripts/checks/forced-colors.cjs
const { chromium } = require('playwright');
const REPO = process.env.REPO || process.cwd();
const B = process.env.BASE || 'http://localhost:4321';
const projects = require(REPO + '/src/data/projects.json').filter(p => !p.hidden);
const paths = ['/', '/#work', '/#p-' + projects[0].slug, '/#services?tool=fit&l=600&w=300&h=200', '/#services?tool=sections&l=600&w=300&h=200', '/sl/#order', '/#about', '/nope-404'];
(async () => {
  const br = await chromium.launch();
  const problems = []; let looked = 0;
  for (const scheme of ['light', 'dark']) for (const theme of ['auto', 'light', 'dark']) {
    const ctx = await br.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme, forcedColors: 'active' });
    await ctx.addInitScript(t => { try { if (t !== 'auto') localStorage.setItem('nk-view', JSON.stringify({ theme: t })); } catch (e) {} }, theme);
    const page = await ctx.newPage();
    for (const p of paths) {
      await page.goto('about:blank');
      await page.goto(B + p, { waitUntil: 'load' }).catch(() => {});
      await page.waitForTimeout(450);
      const r = await page.evaluate(() => {
        const cv = document.createElement('canvas').getContext('2d');
        const rgb = c => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = '#000'; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); const d = cv.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
        const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
        const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
        const bg = rgb(getComputedStyle(document.body).backgroundColor);
        const out = []; let n = 0;
        document.querySelectorAll('#app svg, main svg, .nk-sheet__art svg').forEach(svg => {
          if (!svg.getBoundingClientRect().width || svg.closest('[hidden]')) return;
          svg.querySelectorAll('line, path, rect, circle, polyline, polygon, ellipse, text').forEach(el => {
            const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) return;
            const paint = el.tagName === 'text' ? cs.fill : cs.stroke; if (!paint || paint === 'none') return;
            const c = rgb(paint); if (c[3] < .5) return;
            n++; const k = ratio(c, bg);
            if (k <= 1.02) return; // exactly the page colour: the blueprint grid and knock-out strokes (--grid / --paper map to Canvas) are meant to vanish
            if (k < 3 && out.length < 3) out.push((el.getAttribute('class') || el.tagName) + ' ' + paint + ' ' + k.toFixed(2) + ':1');
          });
        });
        document.querySelectorAll('.nk-tag').forEach(tag => {
          if (!tag.getBoundingClientRect().width) return;
          const b = getComputedStyle(tag, '::before'); const mark = rgb(b.backgroundColor), edge = rgb(b.borderTopColor);
          n++; if (ratio(mark, bg) < 3 && !(parseFloat(b.borderTopWidth) > 0 && ratio(edge, bg) >= 3)) out.push('tag mark invisible: ' + tag.textContent.trim().slice(0, 30));
        });
        return { n, out };
      });
      looked += r.n;
      r.out.forEach(o => problems.push(`system ${scheme} · sheet ${theme} · ${p} :: ${o}`));
    }
    await ctx.close();
  }
  await br.close();
  console.log(looked + ' drawing lines / texts / tag marks checked, ' + problems.length + ' problems');
  problems.slice(0, 40).forEach(p => console.log(p));
  process.exit(problems.length ? 1 : 0);
})();
