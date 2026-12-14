// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { readFileSync } from 'node:fs';

// Landing pages (2026-11-01): every published project has a real page at /portfolio/<slug>/ and /sl/portfolio/<slug>/, every
// published news post at /news/<slug>/ and /sl/news/<slug>/ (src/pages/portfolio/[slug].astro, src/pages/news/[slug].astro
// and the /sl/ twins). They go into the sitemap; the old-slug redirects below now point at them.
const data = (f) => JSON.parse(readFileSync(new URL('./src/data/' + f, import.meta.url), 'utf8'));
// Service sheets (2026-11-26): /services/<id>/ (+ /sl/) — the ids come from SERVICES in src/site/content.js.
const serviceIds = new Function(readFileSync(new URL('./src/site/content.js', import.meta.url), 'utf8') + '\nreturn SERVICES;')().map((s) => s.id).filter((id) => /^[a-z0-9-]+$/.test(id));
// Section pages (2026-11-25): /services/, /portfolio/, /skills/, /about/ (+ /sl/) are real pages too (see SECTIONS in Site.astro).
const landingPaths = new Set(['/news/', '/sl/news/', '/services/', '/sl/services/', '/portfolio/', '/sl/portfolio/', '/skills/', '/sl/skills/', '/about/', '/sl/about/', '/glossary/', '/sl/glossary/', '/story/', '/sl/story/'].concat(
  ...serviceIds.map((id) => ['/services/' + id + '/', '/sl/services/' + id + '/']), // Service sheets (2026-11-26)
  ...data('projects.json').filter((p) => !p.hidden).map((p) => ['/portfolio/' + p.slug + '/', '/sl/portfolio/' + p.slug + '/']),
  ...data('news.json').filter((n) => !n.hidden && !n.draft && !(n.date && n.date > new Date().toISOString().slice(0, 10))).map((n) => ['/news/' + n.slug + '/', '/sl/news/' + n.slug + '/'])));

// Sitemap package (2026-12-14): every sitemap entry names its language pair — the English page, the Slovenian page and
// x-default (= English), the same three addresses the page's own <link rel="alternate" hreflang> carry — so a search engine
// learns the EN ⇄ SL pairs from the sitemap alone. <lastmod> is given only where the repo knows a real date: a news post
// (its date) and the news index (the newest post). It used to be the build time on all pages, which changes on every
// deploy and says nothing about the page. To remove: put `lastmod: new Date()` back in place of `serialize: sitemapEntry`.
const newsDates = Object.fromEntries(data('news.json').filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n.date || '')).map((n) => [n.slug, n.date]));
const today = new Date().toISOString().slice(0, 10);
const newestPost = Object.values(newsDates).filter((d) => d <= today).sort().pop() || '';
/** @param {import('@astrojs/sitemap').SitemapItem} item */
const sitemapEntry = (item) => {
  const origin = 'https://nacekepa.work', en = new URL(item.url).pathname.replace(/^\/sl\//, '/');
  item.links = [{ lang: 'en', url: origin + en }, { lang: 'sl', url: origin + '/sl' + en }, { lang: 'x-default', url: origin + en }];
  const post = /^\/news\/([^/]+)\/$/.exec(en), date = post ? newsDates[post[1]] : en === '/news/' ? newestPost : '';
  if (date) item.lastmod = date; else delete item.lastmod;
  return item;
};

// Deployed at https://nacekepa.work/ via GitHub Pages with a custom domain (public/CNAME).
// The site is one page (src/pages/index.astro) with in-page sections; old URLs redirect into it
// (old /portfolio/<old-slug> addresses go to the project's landing page /portfolio/<new-slug>/).
export default defineConfig({
  site: 'https://nacekepa.work',
  trailingSlash: 'ignore',
  integrations: [sitemap({ filter: (page) => { const path = new URL(page).pathname; return path === '/' || path === '/sl/' || landingPaths.has(path); }, serialize: sitemapEntry })], // home pages + landing pages only (no redirect pages, no /admin); lastmod = build date (SEO package 2026-10-20); /sl/ is the Slovenian page (2026-10-21)
  // Never inline built scripts into the HTML: the Content-Security-Policy only trusts files from this site.
  vite: { build: { assetsInlineLimit: 0 } },
  redirects: {
    "/order": "/#order",
    "/sl/order": "/#sl-order",
    "/portfolio/backpack-buckle": "/portfolio/engineered-backpack-buckle/",
    "/sl/portfolio/backpack-buckle": "/sl/portfolio/engineered-backpack-buckle/",
    "/portfolio/bike-light-bracket": "/portfolio/replacement-bike-light-bracket/",
    "/sl/portfolio/bike-light-bracket": "/sl/portfolio/replacement-bike-light-bracket/",
    "/portfolio/blind-cord-cleat": "/portfolio/childproof-blind-cord-cleat/",
    "/sl/portfolio/blind-cord-cleat": "/sl/portfolio/childproof-blind-cord-cleat/",
    "/portfolio/cable-clip": "/portfolio/snap-on-desk-cable-clip/",
    "/sl/portfolio/cable-clip": "/sl/portfolio/snap-on-desk-cable-clip/",
    "/portfolio/charger-strain-relief": "/portfolio/laptop-charger-strain-relief/",
    "/sl/portfolio/charger-strain-relief": "/sl/portfolio/laptop-charger-strain-relief/",
    "/portfolio/cocktail-dispenser": "/portfolio/automated-cocktail-dispenser/",
    "/sl/portfolio/cocktail-dispenser": "/sl/portfolio/automated-cocktail-dispenser/",
    "/portfolio/door-sensor-bot": "/portfolio/door-open-telegram-bot/",
    "/sl/portfolio/door-sensor-bot": "/sl/portfolio/door-open-telegram-bot/",
    "/portfolio/door-stopper-wedge": "/portfolio/adjustable-door-wedge/",
    "/sl/portfolio/door-stopper-wedge": "/sl/portfolio/adjustable-door-wedge/",
    "/portfolio/drawer-divider": "/portfolio/modular-drawer-divider-system/",
    "/sl/portfolio/drawer-divider": "/sl/portfolio/modular-drawer-divider-system/",
    "/portfolio/drill-bit-rack": "/portfolio/magnetic-back-drill-bit-rack/",
    "/sl/portfolio/drill-bit-rack": "/sl/portfolio/magnetic-back-drill-bit-rack/",
    "/portfolio/fridge-thermometer": "/portfolio/wi-fi-fridge-thermometer/",
    "/sl/portfolio/fridge-thermometer": "/sl/portfolio/wi-fi-fridge-thermometer/",
    "/portfolio/headphone-hook": "/portfolio/under-desk-headphone-hook/",
    "/sl/portfolio/headphone-hook": "/sl/portfolio/under-desk-headphone-hook/",
    "/portfolio/heatset-wall-anchor": "/portfolio/heat-set-insert-wall-anchor/",
    "/sl/portfolio/heatset-wall-anchor": "/sl/portfolio/heat-set-insert-wall-anchor/",
    "/portfolio/hose-adapter": "/portfolio/garden-hose-universal-adapter/",
    "/sl/portfolio/hose-adapter": "/sl/portfolio/garden-hose-universal-adapter/",
    "/portfolio/laptop-riser": "/portfolio/ergonomic-laptop-riser/",
    "/sl/portfolio/laptop-riser": "/sl/portfolio/ergonomic-laptop-riser/",
    "/portfolio/magnetic-cable-holder": "/portfolio/magnetic-desk-cable-holder/",
    "/sl/portfolio/magnetic-cable-holder": "/sl/portfolio/magnetic-desk-cable-holder/",
    "/portfolio/phone-wall-dock": "/portfolio/bedside-phone-wall-dock/",
    "/sl/portfolio/phone-wall-dock": "/sl/portfolio/bedside-phone-wall-dock/",
    "/portfolio/scooter-grip-tpu": "/portfolio/tpu-scooter-handlebar-grip/",
    "/sl/portfolio/scooter-grip-tpu": "/sl/portfolio/tpu-scooter-handlebar-grip/",
    "/portfolio/screwdriver-rack": "/portfolio/wall-mount-screwdriver-rack/",
    "/sl/portfolio/screwdriver-rack": "/sl/portfolio/wall-mount-screwdriver-rack/",
    "/portfolio/shelf-bracket": "/portfolio/reinforced-shelf-bracket/",
    "/sl/portfolio/shelf-bracket": "/sl/portfolio/reinforced-shelf-bracket/",
    "/portfolio/smart-pet-feeder": "/portfolio/scheduled-pet-feeder/",
    "/sl/portfolio/smart-pet-feeder": "/sl/portfolio/scheduled-pet-feeder/",
    "/portfolio/tablet-stand": "/portfolio/adjustable-tablet-stand/",
    "/sl/portfolio/tablet-stand": "/sl/portfolio/adjustable-tablet-stand/",
    "/portfolio/tripod-qr-plate": "/portfolio/arca-swiss-quick-release-plate/",
    "/sl/portfolio/tripod-qr-plate": "/sl/portfolio/arca-swiss-quick-release-plate/",
    "/portfolio/vacuum-hose-adapter": "/portfolio/universal-vacuum-hose-adapter/",
    "/sl/portfolio/vacuum-hose-adapter": "/sl/portfolio/universal-vacuum-hose-adapter/",
    "/portfolio/washing-machine-knob": "/portfolio/replacement-washing-machine-knob/",
    "/sl/portfolio/washing-machine-knob": "/sl/portfolio/replacement-washing-machine-knob/",
    "/portfolio/whistle-440hz": "/portfolio/440-hz-precision-whistle/",
    "/sl/portfolio/whistle-440hz": "/sl/portfolio/440-hz-precision-whistle/"
  }
});
