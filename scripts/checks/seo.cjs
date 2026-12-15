// Search-result text check for nacekepa.work (Search-result text package, 2026-12-13). Reads the built pages in dist/ —
// run after `npx astro build`:  node scripts/checks/seo.cjs
// Every indexable page must have: a title of 10–65 characters, a description of 50–165 characters that does not end
// mid-word, a canonical address, hreflang en / sl / x-default, valid JSON-LD, its language set, a title and a description
// no other page of the same language uses, and a place in the sitemap. Redirect stubs, /admin/ and 404 are skipped.
// Sitemap package (2026-12-14): the hreflang pair must be real and mutual (the en / sl addresses are built pages that name
// the same pair, x-default = en), the page's sitemap entry must carry the same three alternates, and a <lastmod> may stand
// only on news pages and must be a past date (never the build time).
const fs = require('fs'), path = require('path');
const D = path.join(process.env.REPO || process.cwd(), 'dist');
const files = []; (function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith('.html')) files.push(p); } })(D);
const un = (s) => s.replace(/&amp;/g, '&').replace(/&#38;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const sitemap = fs.readdirSync(D).filter((f) => /^sitemap-\d+\.xml$/.test(f)).map((f) => fs.readFileSync(path.join(D, f), 'utf8')).join('');
const problems = [], seenT = {}, seenD = {}; let n = 0;
const alts = (x) => { const o = {}; for (const m of x.matchAll(/<(?:link|xhtml:link) rel="alternate" hreflang="([^"]+)" href="([^"]+)"/g)) o[m[1]] = un(m[2]); return o; };
const pageAlts = {}; // canonical address -> its hreflang set
for (const f of files) { const h = fs.readFileSync(f, 'utf8'); if (/noindex|http-equiv="refresh"/i.test(h.slice(0, 4000))) continue; pageAlts['https://nacekepa.work/' + path.relative(D, f).replace(/\\/g, '/').replace(/index\.html$/, '')] = alts(h.slice(0, h.indexOf('</head>'))); }
const entries = {}; for (const m of sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)) entries[un((/<loc>([^<]*)<\/loc>/.exec(m[1]) || [])[1] || '')] = m[1];
const todayIso = new Date().toISOString().slice(0, 10);
for (const f of files) {
  const h = fs.readFileSync(f, 'utf8'), rel = '/' + path.relative(D, f).replace(/\\/g, '/').replace(/index\.html$/, '');
  const g = (re) => un((re.exec(h) || [])[1] || '');
  if (/<meta name="robots" content="[^"]*noindex/.test(h) || /http-equiv="refresh"/i.test(h)) continue;
  n++;
  const bad = (m) => problems.push(rel + ' :: ' + m);
  const title = g(/<title>([^<]*)<\/title>/), desc = g(/<meta name="description" content="([^"]*)"/), canon = g(/<link rel="canonical" href="([^"]*)"/), lang = g(/<html[^>]*lang="([^"]*)"/);
  if (title.length < 10 || title.length > 65) bad('title ' + title.length + ' chars: ' + title);
  if (desc.length < 50 || desc.length > 165) bad('description ' + desc.length + ' chars: ' + desc);
  if (desc && !/[.!?…)]$/.test(desc)) bad('description does not end a sentence: …' + desc.slice(-30));
  if (g(/<meta property="og:title" content="([^"]*)"/) !== title) bad('og:title differs from <title>');
  if (g(/<meta property="og:description" content="([^"]*)"/) !== desc) bad('og:description differs from the description');
  if (canon !== 'https://nacekepa.work' + rel) bad('canonical ' + canon);
  if (lang !== (rel.startsWith('/sl/') ? 'sl' : 'en')) bad('lang ' + lang);
  for (const l of ['en', 'sl', 'x-default']) if (!new RegExp('<link rel="alternate" hreflang="' + l + '" href="https://nacekepa\\.work/[^"]*"').test(h)) bad('no hreflang ' + l);
  for (const m of h.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) { try { JSON.parse(m[1]); } catch (e) { bad('invalid JSON-LD'); } }
  if (!/<meta property="og:image" content="https:\/\/nacekepa\.work\/[^"]+"/.test(h)) bad('no og:image');
  if (sitemap.indexOf('<loc>' + canon + '</loc>') < 0) bad('not in the sitemap');
  const pa = pageAlts[canon] || {}, self = lang === 'sl' ? pa.sl : pa.en, other = lang === 'sl' ? pa.en : pa.sl;
  if (self !== canon) bad('hreflang ' + lang + ' is not the page itself: ' + self);
  if (pa['x-default'] !== pa.en) bad('x-default is not the English page');
  if (!pageAlts[other]) bad('hreflang pair is not a built page: ' + other);
  else if (JSON.stringify(pageAlts[other]) !== JSON.stringify(pa)) bad('hreflang pair is not mutual with ' + other);
  const ent = entries[canon];
  if (ent) {
    const sa = alts(ent);
    for (const l of ['en', 'sl', 'x-default']) if (sa[l] !== pa[l]) bad('sitemap alternate ' + l + ' = ' + sa[l] + ', page says ' + pa[l]);
    const lm = (/<lastmod>([^<]*)<\/lastmod>/.exec(ent) || [])[1];
    if (lm && !/\/news\//.test(rel)) bad('sitemap lastmod on a page without a real date: ' + lm);
    if (lm && lm.slice(0, 10) > todayIso) bad('sitemap lastmod in the future: ' + lm);
    if (!lm && /\/news\//.test(rel)) bad('news page without a sitemap lastmod');
  }
  const kt = lang + '|' + title, kd = lang + '|' + desc;
  if (seenT[kt]) bad('same title as ' + seenT[kt]); else seenT[kt] = rel;
  if (seenD[kd]) bad('same description as ' + seenD[kd]); else seenD[kd] = rel;
}
// News feed package (2026-12-15): the two Atom feeds. Each must be well-formed enough to read (one <feed>, balanced entries),
// name itself (self link), link to the built news page of its own language and to the other feed, carry one entry per
// published post with a unique id, a link to the built post page of its language and of the other language, and dates
// that are not in the future; the feed <updated> is its newest entry. A page lists its own language's feed first.
for (const [file, fl] of [['news.xml', 'en'], ['news-sl.xml', 'sl']]) {
  const bad = (m) => problems.push('/' + file + ' :: ' + m), ol = fl === 'sl' ? 'en' : 'sl';
  let x = ''; try { x = fs.readFileSync(path.join(D, file), 'utf8'); } catch (e) { bad('missing'); continue; }
  const built = (u) => !!pageAlts[u];
  const link = (src, type, hl) => un((new RegExp('<link rel="alternate" type="' + type + '" hreflang="' + hl + '" href="([^"]*)"').exec(src) || [])[1] || '');
  if (!x.startsWith('<?xml') || (x.match(/<feed[ >]/g) || []).length !== 1 || !/<\/feed>\s*$/.test(x)) bad('not one well-formed <feed>');
  if (!new RegExp('<feed [^>]*xml:lang="' + fl + '"').test(x)) bad('xml:lang is not ' + fl);
  const head = x.split('<entry>')[0], ents = x.split('<entry>').slice(1);
  if ((x.match(/<\/entry>/g) || []).length !== ents.length) bad('unbalanced <entry>');
  if (head.indexOf('<link rel="self" type="application/atom+xml" href="https://nacekepa.work/' + file + '"/>') < 0) bad('no self link');
  if (!built(link(head, 'text/html', fl))) bad('home link is not a built page: ' + link(head, 'text/html', fl));
  if (link(head, 'application/atom\\+xml', ol) !== 'https://nacekepa.work/' + (ol === 'sl' ? 'news-sl.xml' : 'news.xml')) bad('no link to the ' + ol + ' feed');
  const posts = Object.keys(pageAlts).filter((u) => new RegExp('^https://nacekepa\\.work/' + (fl === 'sl' ? 'sl/' : '') + 'news/[^/]+/$').test(u));
  if (posts.length !== ents.length) bad(ents.length + ' entries, ' + posts.length + ' built post pages');
  const ids = {}; let newest = '';
  ents.forEach((e) => {
    const id = (/<id>([^<]*)<\/id>/.exec(e) || [])[1] || '', up = (/<updated>([^<]*)<\/updated>/.exec(e) || [])[1] || '';
    if (!id || ids[id]) bad('missing or repeated id: ' + id); ids[id] = 1;
    if (!/<title>[^<]+<\/title>/.test(e) || !/<summary>[^<]+<\/summary>/.test(e)) bad(id + ': no title or summary');
    if (!built(link(e, 'text/html', fl))) bad(id + ': link is not a built page: ' + link(e, 'text/html', fl));
    if (!built(link(e, 'text/html', ol))) bad(id + ': ' + ol + ' link is not a built page');
    if (!/^\d{4}-\d\d-\d\dT/.test(up) || up.slice(0, 10) > todayIso) bad(id + ': updated ' + up);
    if (up > newest) newest = up;
  });
  if (ents.length && (/<updated>([^<]*)<\/updated>/.exec(head) || [])[1] !== newest) bad('feed <updated> is not its newest entry');
}
for (const f of files) { // the page's own language feed first
  const h = fs.readFileSync(f, 'utf8'), hd = h.slice(0, h.indexOf('</head>')); if (/noindex|http-equiv="refresh"/i.test(hd.slice(0, 4000))) continue;
  const fd = [...hd.matchAll(/<link rel="alternate" type="application\/atom\+xml"[^>]*href="([^"]*)"/g)].map((m) => m[1]), sl = /<html[^>]*lang="sl"/.test(h);
  if (fd.length !== 2 || fd[0] !== (sl ? '/news-sl.xml' : '/news.xml')) problems.push('/' + path.relative(D, f).replace(/\\/g, '/') + ' :: feed links ' + fd.join(', '));
}
console.log(n + ' pages checked, ' + problems.length + ' problems'); problems.forEach((p) => console.log(p));
process.exit(problems.length ? 1 : 0);
