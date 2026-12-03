#!/usr/bin/env node
/*
 * build.js - produces an optimized dist/ for GitHub Pages.
 *
 * Source stays hand-editable (index.html + app.js + posts.js). This script:
 *   1. copies static assets into dist/
 *   2. injects the deploy timestamp into dist/index.html
 *   3. regenerates JSON-LD + sitemap.xml + feed.xml against dist/ (deploy-time stamps)
 *   4. minifies HTML (incl. inline CSS) and the JS bundles
 *
 * Run locally with `npm run build`; CI runs it before uploading the Pages artifact.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { minify: minifyHtml } = require('html-minifier-terser');
const { minify: minifyJs } = require('terser');
const { POSTS, POST_ORDER, HUBS } = require('../posts.js');
const SITE_HOME_URL = 'https://samcbarth.com';
const MEETING_URL = 'https://meetings.hubspot.com/sam-barth/free-hubspot-workshop?utm_source=blog&utm_medium=post-card&utm_campaign=free-workshop';

// Listed = indexable and shown in lists. Noindexed posts keep their page; merged posts become redirects.
const isListed = (id) => Boolean(POSTS[id] && !POSTS[id].noindex && !POSTS[id].mergedInto);
const hubMembers = (hub) => POST_ORDER.filter(id => isListed(id) && POSTS[id].hub === hub);

const CARD_COPY = {
  home: {
    'hubspot-ai': ['When the portal needs cleanup more than another feature', 'I help teams untangle HubSpot, fix CRM data, and build reporting people actually use.'],
    'ai-costs': ['Know what the tools cost before the invoice does', 'I help teams sort out HubSpot, CRM, and RevOps so spend lines up with the work it supports.'],
    'ai-adoption': ['AI sticks when the CRM underneath it is clean', 'I help teams get HubSpot, data, and handoffs in shape so new tools have something solid to run on.'],
    'ai-infrastructure': ['The bill shows up in your stack eventually', 'I help operators keep HubSpot and RevOps simple enough that bigger shifts do not break the basics.'],
    default: ['HubSpot and RevOps help from the person who wrote this', 'I help teams clean up HubSpot, CRM data, and reporting so the system matches how the business runs.']
  },
  meeting: ['Bring one HubSpot problem to a free 30-minute call', 'A screen-share walkthrough of your portal with me, not a salesperson, and a short roadmap at the end. No contract or credit card.']
};

// kind: 'home' (samcbarth.com) or 'meeting' (free workshop booking link)
function makeLinkCard(kind, hub) {
  if (kind === 'meeting') {
    return `<a class="sb-card sb-card-meeting" href="${MEETING_URL}" target="_blank" rel="noopener">` +
      `<span class="sb-card-kicker">Free HubSpot workshop</span>` +
      `<span class="sb-card-title">${CARD_COPY.meeting[0]}</span>` +
      `<span class="sb-card-text">${CARD_COPY.meeting[1]}</span>` +
      `<span class="sb-card-cta">Book the free workshop</span></a>`;
  }
  const [title, text] = CARD_COPY.home[hub] || CARD_COPY.home.default;
  return `<a class="sb-card sb-card-home" href="${SITE_HOME_URL}" target="_blank" rel="noopener">` +
    `<span class="sb-card-kicker">Sam C Barth</span>` +
    `<span class="sb-card-title">${title}</span>` +
    `<span class="sb-card-text">${text}</span>` +
    `<span class="sb-card-cta">Visit samcbarth.com</span></a>`;
}

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const BASE_URL = 'https://blog.samcbarth.com';
function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) copyRecursive(path.join(src, entry), path.join(dest, entry));
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

(async () => {
  // 1. Fresh dist + static assets
  try {
    fs.rmSync(dist, { recursive: true, force: true });
  } catch (err) {
    if (!err || err.code !== 'EPERM') throw err;
    console.warn('build: dist cleanup hit EPERM, reusing existing directory');
  }
  fs.mkdirSync(dist, { recursive: true });

  const staticFiles = ['gtag-init.js', 'monetag-init.js', 'manifest.webmanifest', 'sw.js', 'robots.txt', '.nojekyll', 'premium.html', 'premium.js', 'start-here.html', 'resources.html', 'about.html', 'work.html'];
  for (const f of staticFiles) {
    if (fs.existsSync(path.join(root, f))) fs.copyFileSync(path.join(root, f), path.join(dist, f));
  }
  copyRecursive(path.join(root, 'assets'), path.join(dist, 'assets'));

  // 2. index.html -> dist with deploy timestamp
  const timestamp = new Date().toLocaleString('en-US', {
    timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).replace(',', '') + ' UTC';
  const assetVersion = timestamp.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('DEPLOY_TIME', timestamp);
  html = html
    .replace(/src="posts\.js"/g, `src="posts.js?v=${assetVersion}"`)
    .replace(/src="app\.js"/g, `src="app.js?v=${assetVersion}"`);
  html = syncHomepageCards(html);
  const topicStrip = `<nav class="hub-strip" aria-label="Topics">` +
    Object.entries(HUBS).map(([slug, h]) => `<a class="hub-link" href="topics/${slug}/">${h.title}</a>`).join(' ') +
    `</nav>` + makeLinkCard('home', null);
  html = html.replace('<div id="featured-section" class="featured-section"></div>',
    '<div id="featured-section" class="featured-section"></div>' + topicStrip);
  fs.writeFileSync(path.join(dist, 'index.html'), html);

  // 2b. Start Here: fill the hub reading map from posts.js so it never goes stale
  const startPath = path.join(dist, 'start-here.html');
  const READ_FIRST = ['post12', 'post35', 'post138'].filter(isListed);
  const startLink = (id) => `<a class="post-link" href="posts/${toSlug(POSTS[id].title)}/"><span>${POSTS[id].title}</span><em>Read</em></a>`;
  const startHtml = `<div class="cluster" id="read-first"><h2>Read these first</h2><p>Three posts that show how I think about AI, HubSpot, and the work underneath them.</p><div class="post-list">${READ_FIRST.map(startLink).join('')}</div></div>` +
    Object.entries(HUBS).map(([slug, h]) => {
      const members = hubMembers(slug);
      return `<div class="cluster" id="${slug}"><h2>${h.title}</h2><p>${h.blurb}</p><div class="post-list">` +
        members.slice(0, 4).map(startLink).join('') +
        `</div><a class="related-more" href="topics/${slug}/">All ${members.length} posts in this topic</a></div>`;
    }).join('');
  fs.writeFileSync(startPath, fs.readFileSync(startPath, 'utf8')
    .replace(/<!-- HUBS:START -->[\s\S]*?<!-- HUBS:END -->/, startHtml + makeLinkCard('meeting', null)));

  // 3. Regenerate SEO artifacts against dist (fresh JSON-LD + sitemap + feed)
  execFileSync('node', [path.join(root, 'tools', 'generate-seo.js'), dist], { stdio: 'inherit' });

  // 4a. Minify the JS bundles
  for (const f of ['posts.js', 'app.js', 'post-likes.js', 'premium.js']) {
    const code = fs.readFileSync(path.join(root, f), 'utf8');
    const out = await minifyJs(code, { compress: true, mangle: true });
    fs.writeFileSync(path.join(dist, f), out.code);
  }

  // 4b. Minify HTML (collapses whitespace, minifies inline CSS, drops comments/markers)
  html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  const minHtml = await minifyHtml(html, {
    collapseWhitespace: true,
    removeComments: true,
    minifyCSS: true,
    minifyJS: false,
    keepClosingSlash: true,
    removeAttributeQuotes: false
  });
  fs.writeFileSync(path.join(dist, 'index.html'), minHtml);

  // 5. Cache-bust the service worker. The browser only installs a new SW when
  //    sw.js changes bytes, so stamp CACHE_VERSION with a hash of the built
  //    shell. Any content change -> new sw.js -> new worker installs and purges
  //    the stale cache. (Otherwise returning visitors keep the old posts.js.)
  const swPath = path.join(dist, 'sw.js');
  if (fs.existsSync(swPath)) {
    const hash = crypto.createHash('sha256');
    for (const f of ['index.html', 'premium.html', 'start-here.html', 'resources.html', 'about.html', 'work.html', 'assets/section-page.css', 'app.js', 'posts.js', 'premium.js', 'manifest.webmanifest']) {
      const p = path.join(dist, f);
      if (fs.existsSync(p)) hash.update(fs.readFileSync(p));
    }
    const version = 'scb-' + hash.digest('hex').slice(0, 12);
    let sw = fs.readFileSync(swPath, 'utf8');
    sw = sw.replace(/const CACHE_VERSION = '[^']*';/, `const CACHE_VERSION = '${version}';`);
    fs.writeFileSync(swPath, sw);
    console.log('build: service worker cache version = ' + version);
  }

  console.log('build: dist/ ready (' + (minHtml.length / 1024).toFixed(1) + ' KB index.html)');

  // 6. Generate individual post pages from post-template.html
  const template = fs.readFileSync(path.join(root, 'post-template.html'), 'utf8');
  function stripHtml(html) {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function readingTime(body) {
    const words = stripHtml(body).split(/\s+/).filter(w => w.length > 0).length;
    return Math.max(1, Math.round(words / 200));
  }
  function makeExcerpt(body) {
    const text = stripHtml(body);
    return text.length > 160 ? text.slice(0, 157) + '...' : text;
  }
  function truncateWords(text, maxLength) {
    if (text.length <= maxLength) return text;
    const clipped = text.slice(0, maxLength + 1);
    const lastSpace = clipped.lastIndexOf(' ');
    return (lastSpace > 120 ? clipped.slice(0, lastSpace) : clipped.slice(0, maxLength)).trim() + '...';
  }
  function makeIntroLines(body) {
    const paragraphs = [...body.matchAll(/<p>([\s\S]*?)<\/p>/g)]
      .slice(0, 2)
      .map(match => stripHtml(match[1]))
      .filter(Boolean);
    const text = paragraphs.join(' ');
    return truncateWords(text, 360);
  }
  function escAttr(str) {
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escDataAttr(str) {
    return escAttr(str).replace(/\r?\n/g, '&#10;');
  }
  function toSlug(title) {
    return title.toLowerCase().replace(/['']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  function cleanLocalAsset(imgUrl) {
    return (imgUrl || '').replace(/^\.?\//, '');
  }
  function makeOgImage(imgUrl) {
    if (!imgUrl) return '';
    if (/^(https?:|data:|\/)/.test(imgUrl)) return imgUrl.replace(/w=\d+&h=\d+/, 'w=1200&h=630');
    return `${BASE_URL}/${cleanLocalAsset(imgUrl)}`;
  }
  function makeHeroImage(imgUrl) {
    if (!imgUrl) return '';
    if (/^(https?:|data:|\/)/.test(imgUrl)) return imgUrl.replace(/w=\d+&h=\d+/, 'w=1160&h=440');
    return '../../' + cleanLocalAsset(imgUrl);
  }
  function makeCardImage(imgUrl) {
    if (!imgUrl) return '';
    if (!/^(https?:|data:|\/)/.test(imgUrl)) return cleanLocalAsset(imgUrl);
    return imgUrl.replace(/w=\d+&h=\d+/, 'w=900&h=506').replace(/q=\d+/, 'q=85');
  }
  function makePostPageImage(imgUrl) {
    if (!imgUrl) return '';
    if (/^(https?:|data:|\/)/.test(imgUrl)) return imgUrl;
    return '../../' + imgUrl.replace(/^\.?\//, '');
  }
  function syncHomepageCards(sourceHtml) {
    return sourceHtml.replace(/<a class="post-card"[\s\S]*?<\/a>/g, (cardHtml) => {
      const id = (cardHtml.match(/data-id="([^"]+)"/) || [])[1];
      const post = POSTS[id];
      if (!post) return cardHtml;
      if (!isListed(id)) return '';
      const excerpt = makeExcerpt(post.body);
      return cardHtml
        .replace(/(<img class="post-thumb"[^>]*?)src="[^"]*" alt="[^"]*"/, `$1src="${makeCardImage(post.image)}" alt="${escAttr(post.title)} thumbnail"`)
        .replace(/(<img class="post-thumb") width="\d+" height="\d+"/, '$1 width="900" height="506"')
        .replace(/<span class="post-date">[\s\S]*?<\/span>/, `<span class="post-date">${escAttr(post.date)}</span>`)
        .replace(/<span class="post-category">[\s\S]*?<\/span>/, `<span class="post-category">${escAttr(post.category)}</span>`)
        .replace(/<span class="post-tag [^"]*">[\s\S]*?<\/span>/, `<span class="post-tag ${escAttr(post.tagClass)}">${escAttr(post.tag)}</span>`)
        .replace(/<div class="post-title">[\s\S]*?<\/div>/, `<div class="post-title">${escAttr(post.title)}</div>`)
        .replace(/<div class="post-excerpt">[\s\S]*?<\/div>/, `<div class="post-excerpt">${escAttr(excerpt)}</div>`);
    });
  }
  const INLINE_MEDIA = {
    post176: {
      image: 'https://images.unsplash.com/photo-1771218829718-38d86206c5f5?w=900&h=650&fit=crop&q=80',
      caption: "Content made by AI now needs a machine-readable mark when it is published in the EU. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1526979887034-612a597add81?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Deferred deadlines and live deadlines can sit side by side in the same law. Photo via Unsplash."
    },
    post175: {
      image: 'https://images.unsplash.com/photo-1513002749550-c59d786b8e6c?w=900&h=650&fit=crop&q=80',
      caption: "A dollar limit per user or role turns an open-ended AI bill into a budget someone owns. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1622801179563-94f5aa9a1c6d?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Routing simple requests to cheaper models is the fastest cost lever most teams have. Photo via Unsplash."
    },
    post174: {
      image: 'https://images.unsplash.com/photo-1768839722988-91767bb82b10?w=900&h=650&fit=crop&q=80',
      caption: "Agent logs are useful for debugging and risky to keep, because they hold whatever the agent saw. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1634804306598-f2efe3ead034?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Permissions set to the job, not to the platform's maximum, are the simplest protection available. Photo via Unsplash."
    },
    post173: {
      image: 'https://images.unsplash.com/photo-1776797391265-01a0490d4c99?w=900&h=650&fit=crop&q=80',
      caption: "When an assistant summarizes a message, the subscriber may never open the original. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1781606989061-420b8dda8a17?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Sending more email is easy now. Getting it read is not. Photo via Unsplash."
    },
    post172: {
      image: 'https://images.unsplash.com/photo-1766431098742-dbbcd6f15ef6?w=900&h=650&fit=crop&q=80',
      caption: "A visit counter cannot tell a shopper from a crawler without help. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1569261655993-3ae347322edd?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Reports built on raw sessions now mix people, AI agents and crawlers into one number. Photo via Unsplash."
    },
    post171: {
      image: 'https://images.unsplash.com/photo-1733503747506-773e56e4078f?w=900&h=650&fit=crop&q=80',
      caption: "A shopper who asked an assistant first often arrives with the decision half made. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1734213025320-1aa0c14d01b4?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Product pages now have two readers: the person and the AI that sent them. Photo via Unsplash."
    },
    post170: {
      image: 'https://images.unsplash.com/photo-1577705998148-6da4f3963bc8?w=900&h=650&fit=crop&q=80',
      caption: "How a company explains a layoff now matters to investors and to the people who stay. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1718220216044-006f43e3a9b1?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Large software vendors are reshaping teams at the same time they sell AI as a way to do more with less. Photo via Unsplash."
    },
    post169: {
      image: 'https://images.unsplash.com/photo-1787834565211-ef49925ffac1?w=900&h=650&fit=crop&q=80',
      caption: "Email, files and calendars are where most of a company's working knowledge lives, and agents want all of it. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1729912316345-652d928d1e1a?w=1200&h=675&fit=crop&q=80',
      supportCaption: "A 30-day limit on derived data changes how AI tools can build memory over time. Photo via Unsplash."
    },
    post168: {
      image: 'https://images.unsplash.com/photo-1540496905036-5937c10647cc?w=900&h=650&fit=crop&q=80',
      caption: "Credits bought in a contract only become value when teams build them into daily work. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1694152417581-2267d9a9a316?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Consumption pricing moves the question from what you bought to what you actually ran. Photo via Unsplash."
    },
    post167: {
      image: 'https://images.unsplash.com/photo-1757840615064-ec12011ebe84?w=900&h=650&fit=crop&q=80',
      caption: "Every AI summary and virtual agent reply has a running cost that grows with use. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1762884613665-43e760bb15b2?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Margins hold when efficiency gains keep pace with usage, and that balance is never permanent. Photo via Unsplash."
    },
    post166: {
      image: 'https://images.unsplash.com/photo-1692327930835-ab52084b09f6?w=900&h=650&fit=crop&q=80',
      caption: "Clicks from AI answers are still a small slice of most analytics reports, but the slice is uneven by industry. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1762427354251-f008b64dbc32?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Referral counts miss the people who read an AI answer and never click at all. Photo via Unsplash."
    },
    post165: {
      image: 'https://images.unsplash.com/photo-1590283603385-17ffb3a7f29f?w=900&h=650&fit=crop&q=80',
      caption: "A strong debut and a sharp market drop a day apart show how unsettled sentiment around AI still is. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1534469650761-fce6cc26ac0d?w=1200&h=675&fit=crop&q=80',
      supportCaption: "For buyers of AI tools, a public vendor means quarterly scrutiny of pricing and growth. Photo via Unsplash."
    },
    post164: {
      image: 'https://images.unsplash.com/photo-1725379448168-e33c5e09d47e?w=900&h=650&fit=crop&q=80',
      caption: "Email platforms hold years of list history, consent records and automations that do not move easily. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1773158742082-6f26389f7492?w=1200&h=675&fit=crop&q=80',
      supportCaption: "A new owner changes priorities first and pricing second. Planning for both is cheaper than reacting. Photo via Unsplash."
    },
    post163: {
      image: 'https://images.unsplash.com/photo-1599658880436-c61792e70672?w=900&h=650&fit=crop&q=80',
      caption: "Cost and outcome on the same report is the view finance teams have been asking for since the first pilots. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1725258080098-727051947997?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Announced and shipped are different dates, and several Ignite items are still on the roadmap. Photo via Unsplash."
    },
    post162: {
      image: 'https://images.unsplash.com/photo-1643804926339-e94f0a655185?w=900&h=650&fit=crop&q=80',
      caption: "Asking an assistant to look up a deal is everyday use. A nightly agent run over every record is something else. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1759571796674-295d4e332813?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Usage that moves outside the HubSpot screens still needs someone watching the meter. Photo via Unsplash."
    },
    post161: {
      image: 'https://images.unsplash.com/photo-1582139329536-e7284fece509?w=900&h=650&fit=crop&q=80',
      caption: "Revenue counts the chips shipped. The balance sheet shows how many of those sales Nvidia helped make possible. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1761429484079-a260d4a0f358?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Every AI price a business pays sits on top of hardware bought this way. Photo via Unsplash."
    },
    post160: {
      image: 'https://images.unsplash.com/photo-1584949091598-c31daaaa4aa9?w=900&h=650&fit=crop&q=80',
      caption: "The lawsuit focuses on how models were tested and monitored, not on what they were built to do. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1508345228704-935cc84bf5e2?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Containment is a choice made before the test starts, not a fix applied after something escapes. Photo via Unsplash."
    },
    post159: {
      image: 'https://images.unsplash.com/photo-1691397119215-5e7bb8a10118?w=900&h=650&fit=crop&q=80',
      caption: "People ask ChatGPT the same local questions they used to type into a search bar. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1783749046993-205c0f5446a0?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Hours, address and what you sell are the boring details an AI answer gets wrong first. Photo via Unsplash."
    },
    post158: {
      image: 'https://images.unsplash.com/photo-1777734794648-2bd10e93f0b2?w=900&h=650&fit=crop&q=80',
      caption: "Power and construction are the slow parts of an AI buildout, and the parts every hyperscaler is competing for. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1783419752280-46a2073ef7dc?w=1200&h=675&fit=crop&q=80',
      supportCaption: "A cloud operator measures racks by how busy they are, not by how many were installed. Photo via Unsplash."
    },
    post157: {
      image: 'https://images.unsplash.com/photo-1710360683896-e0506fb3579a?w=900&h=650&fit=crop&q=80',
      caption: "Halligan framed the return in three chapters: inbound, the CRM platform, and now the layer that connects everything else. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1781246435700-afec19012b45?w=1200&h=675&fit=crop&q=80',
      supportCaption: "If AI tools do more of the work from outside HubSpot, the records inside it carry more weight, not less. Photo via Unsplash."
    },
    post156: {
      image: 'https://images.unsplash.com/photo-1768839724256-28cd4a373209?w=900&h=650&fit=crop&q=80',
      caption: "Time saved only becomes value when someone decides where it goes and records the result. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1758518727667-995863b2de71?w=1200&h=675&fit=crop&q=80',
      supportCaption: "The question in the room is no longer whether the agent works. It is who owns the number it moved. Photo via Unsplash."
    },
    post155: {
      image: 'https://images.unsplash.com/photo-1526045612212-70caf35c14df?w=900&h=650&fit=crop&q=80',
      caption: "Personal AI assistants are starting to handle shopping and service tasks on a customer's behalf. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1637763723578-79a4ca9225f7?w=1200&h=675&fit=crop&q=80',
      supportCaption: "When an agent compares policies, the comparison has to come from somewhere. Photo via Unsplash."
    },
    post154: {
      image: 'https://images.unsplash.com/photo-1594915440248-1e419eba6611?w=900&h=650&fit=crop&q=80',
      caption: "Inference is billed every time a model answers, which is why it keeps data centers busy. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1762163516269-3c143e04175c?w=1200&h=675&fit=crop&q=80',
      supportCaption: "KDDI's London plans are described in power capacity, not floor space. Photo via Unsplash."
    },
    post153: {
      image: 'https://images.unsplash.com/photo-1614064641938-3bbee52942c7?w=900&h=650&fit=crop&q=80',
      caption: "Disclosure of an agent incident is currently at the AI company's discretion. Australia wants that to change. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1633265486064-086b219458ec?w=1200&h=675&fit=crop&q=80',
      supportCaption: "Some platforms are choosing to keep agents out instead of regulating what they do once inside. Photo via Unsplash."
    },
    post152: {
      image: 'https://images.unsplash.com/photo-1577412647305-991150c7d163?w=900&h=650&fit=crop&q=80',
      caption: "HubSpot says it is reorganizing product teams around customer outcomes instead of individual Hubs. Photo via Unsplash.",
      side: 'left', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1572521165329-b197f9ea3da6?w=1200&h=675&fit=crop&q=80',
      supportCaption: "How a company explains a cut shapes how customers and employees read it. Photo via Unsplash."
    },
    post151: {
      image: 'https://images.unsplash.com/photo-1554224155-8d04cb21cd6c?w=900&h=650&fit=crop&q=80',
      caption: "Credits move with how much work the AI does, which is why a default ceiling matters. Photo via Unsplash.",
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1642043175009-5997b3a078d8?w=1200&h=675&fit=crop&q=80',
      supportCaption: "A cap protects the budget. It does not decide what the budget is for. Photo via Unsplash."
    },
    post149: {
      image: 'https://images.unsplash.com/photo-1512941937669-90a1b58e7e9c?w=900&h=650&fit=crop&q=80',
      caption: 'For many small businesses, the customer conversation already lives on a phone inside Meta apps. Photo via Unsplash.',
      side: 'right', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1556742049-0cfed4f6a45d?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The sale itself still has to land in a system that remembers it. Photo via Unsplash.'
    },
    post148: {
      image: 'https://images.unsplash.com/photo-1611224923853-80b023f02d71?w=900&h=650&fit=crop&q=80',
      caption: 'Capturing activity is the easy half of keeping a CRM current. Photo via Unsplash.',
      side: 'left', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1600880292203-757bb62b4baf?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The wins HubSpot promises depend on records someone still trusts. Photo via Unsplash.'
    },
    post147: {
      image: 'https://images.unsplash.com/photo-1533750349088-cd871a92f312?w=900&h=650&fit=crop&q=80',
      caption: 'A new ad channel still has to land in the same pipeline report. Photo via Unsplash.',
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1557838923-2985c318be48?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Attribution is only as good as the records it reads. Photo via Unsplash.'
    },
    post146: {
      image: 'assets/images/post146-inline.jpg',
      caption: 'Six months after adoption, active use spans levels and functions even when message volume does not. Photo: Blake Wisz via Unsplash.',
      side: 'left', after: 6,
      supportImage: 'assets/images/post146-support.jpg',
      supportCaption: 'The business result needs its own record beside the message count. Photo: Walls.io via Unsplash.'
    },
    post145: {
      image: 'assets/images/post145-inline.jpg',
      caption: 'AI engineers need the model trace and the production trace to describe the same request. Photo: Flipsnack via Unsplash.',
      side: 'right', after: 5,
      supportImage: 'assets/images/post145-support.jpg',
      supportCaption: 'A technically healthy support bot can still create a failed customer interaction. Photo: Vagaro via Unsplash.'
    },
    post144: {
      image: 'assets/images/post144-inline.jpg',
      caption: 'Hyundai reports less avoidable downtime after applying AI to production routing and verification. Photo: Lenny Kuhne via Unsplash.',
      side: 'left', after: 5,
      supportImage: 'assets/images/post144-support.jpg',
      supportCaption: 'The model becomes useful after engineers connect it to a defined job and a measurable result. Photo: ThisisEngineering via Unsplash.'
    },
    post143: {
      image: 'assets/images/post143-inline.jpg',
      caption: 'Intel can order production equipment years before the related wafers create customer revenue. Photo: Louis Reed via Unsplash.',
      side: 'right', after: 5,
      supportImage: 'assets/images/post143-support.jpg',
      supportCaption: 'The return on new capital ultimately depends on usable chips, customer volume, and foundry economics. Photo: Anne Nygard via Unsplash.'
    },
    post142: {
      image: 'assets/images/post142-inline.jpg',
      caption: 'Taalas builds a specific model into silicon instead of keeping every workload programmable. Photo: Omar Sabra via Unsplash.',
      side: 'left', after: 5,
      supportImage: 'assets/images/post142-support.jpg',
      supportCaption: 'AMD plans to combine specialized Taalas technology with Instinct GPUs in system-level inference products. Photo: Kier in Sight Archives via Unsplash.'
    },
    post141: {
      image: 'assets/images/post141-inline.jpg',
      caption: 'Airtable customers turn tables, interfaces, and automations into working applications. Photo: Vitaly Gariev via Unsplash.',
      side: 'right', after: 5,
      supportImage: 'assets/images/post141-support.jpg',
      supportCaption: 'The acquisition agreement changes ownership. Customer workflows still have to work through the transition. Photo: Mina Rad via Unsplash.'
    },
    post140: {
      image: 'assets/images/post140-inline.jpg',
      caption: 'An AI conversation can create ordinary messaging revenue even when the model comes from another vendor. Photo: Paul Hanaoka via Unsplash.',
      side: 'left', after: 5,
      supportImage: 'assets/images/post140-support.jpg',
      supportCaption: 'Twilio sells the communications rails beneath voice and messaging agents, including the carrier and network connections. Photo: Lightsaber Collection via Unsplash.'
    },
    post139: {
      image: 'assets/images/post139-inline.jpg',
      caption: 'MCP lets an AI client reach Jira and Confluence from a coding tool or another interface. Photo: Jakub Zerdzicki via Unsplash.',
      side: 'right', after: 4,
      supportImage: 'assets/images/post139-support.jpg',
      supportCaption: 'The request can begin outside Atlassian, while a person still reviews the shared work record. Photo: SanDisk via Unsplash.'
    },
    post138: {
      image: 'assets/images/post138-inline.jpg',
      caption: 'Customer Agent charges for a resolved conversation. The business still has to decide whether that resolution held. Photo: Petr Macháček via Unsplash.',
      side: 'left', after: 4,
      supportImage: 'assets/images/post138-support.jpg',
      supportCaption: 'A shared credit rate does not remove the need to calculate value separately for support, prospecting, data, and content. Photo: Berke Citak via Unsplash.'
    },
    post137: {
      image: 'assets/images/post137-inline.jpg',
      caption: 'The generator is only one part of the site. Switchgear and controls decide how power reaches the computing load. Photo: P199 via Wikimedia Commons, public domain.',
      side: 'right', after: 4,
      supportImage: 'assets/images/post137-support.jpg',
      supportCaption: 'Primary power turns a data-center build into a long-running maintenance and parts relationship. Photo: Dave Meckler via Unsplash.'
    },
    post136: {
      image: 'assets/images/post136-inline.jpg',
      caption: 'Data control eventually reaches the physical systems where models and company information run. Photo: Carl Lender via Wikimedia Commons, CC BY 2.0.',
      side: 'left', after: 5,
      supportImage: 'assets/images/post136-support.jpg',
      supportCaption: 'The contract should define what the buyer can keep, change, audit, and remove. Photo: Shixart1985 via Wikimedia Commons, CC BY 2.0.'
    },
    post135: {
      image: 'assets/images/post135-inline.jpg',
      caption: 'A direct AI interaction needs a clear disclosure at the start, not after the customer has already relied on it.',
      side: 'right', after: 5,
      supportImage: 'assets/images/post135-support.jpg',
      supportCaption: 'Human review has to change or reject the substance, not just clean the final export.'
    },
    post134: {
      image: 'assets/images/post134-inline.jpg',
      caption: 'A design can look convincing before electrical, timing, and physical checks expose the failure.',
      side: 'left', after: 5,
      supportImage: 'assets/images/post134-support.jpg',
      supportCaption: 'The finished board depends on many verified choices made before fabrication.'
    },
    post133: {
      image: 'assets/images/post133-inline.jpg',
      caption: 'The data business still has to earn trust from model builders sharing sensitive work.',
      side: 'right', after: 4,
      supportImage: 'assets/images/post133-support.jpg',
      supportCaption: 'Government AI adds procurement, security, sovereignty, and auditability to the same platform.'
    },
    post132: {
      image: 'assets/images/post132-inline.jpg',
      caption: 'Cloud revenue arrives from equipment that had to be bought, connected, and powered first.',
      side: 'left', after: 4,
      supportImage: 'assets/images/post132-support.jpg',
      supportCaption: 'Higher memory costs can move a data-center budget before the next rack earns revenue.'
    },
    post131: {
      image: 'assets/images/post131-inline.jpg',
      caption: 'The voice is visible. The business process behind it carries the risk.',
      side: 'right', after: 4,
      supportImage: 'assets/images/post131-support.jpg',
      supportCaption: 'Multilingual speech still needs one controlled procedure underneath it.'
    },
    post130: {
      image: 'assets/images/post130-inline.jpg',
      caption: 'Blue-team work decides which finding deserves a person’s attention.',
      side: 'left', after: 4,
      supportImage: 'assets/images/post130-support.jpg',
      supportCaption: 'The agents still depend on the systems where signals, permissions, and fixes meet.'
    },
    post129: {
      image: 'assets/images/post129-inline.jpg',
      caption: 'The memory work begins before the first AI factory can open.',
      side: 'right', after: 4,
      supportImage: 'assets/images/post129-support.jpg',
      supportCaption: 'A cloud target becomes a service only after the racks, power, and customers arrive together.'
    },
    post128: {
      image: 'assets/images/post128-inline.jpg',
      caption: 'The first stage has to absorb the prompt and its full working context.',
      side: 'left', after: 4,
      supportImage: 'assets/images/post128-support.jpg',
      supportCaption: 'Specialized chips only help when the workflow crosses between them cleanly.'
    },
    post127: {
      image: 'assets/images/post127-inline.jpg',
      caption: 'The assistant becomes more useful when the connected context stays current.',
      side: 'right', after: 3,
      supportImage: 'assets/images/post127-support.jpg',
      supportCaption: 'A dinner plan is simple until the calendar, restaurant, and people all have to agree.'
    },
    post126: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/0/07/Mass_Spectrometry_Laboratory_%2806410491%29_%285113272619%29.jpg/1280px-Mass_Spectrometry_Laboratory_%2806410491%29_%285113272619%29.jpg',
      caption: 'The measurement has to happen while the process can still change.',
      side: 'left', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/e/e5/CNMS_clean_room_%289068814602%29.jpg/1280px-CNMS_clean_room_%289068814602%29.jpg',
      supportCaption: 'The sensor only matters if it survives qualification inside the fab.'
    },
    post125: {
      image: 'assets/images/post125-inline.jpg',
      caption: 'The satellite network still meets a ground network at the customer.',
      side: 'right', after: 3,
      supportImage: 'assets/images/post125-support.jpg',
      supportCaption: 'Herotel\'s advantage is knowing the long road after the signal lands.'
    },
    post124: {
      image: 'assets/images/post124-inline.jpg',
      caption: 'The cloud decision sits behind the engineering work, not above it.',
      side: 'left', after: 3,
      supportImage: 'assets/images/post124-support.jpg',
      supportCaption: 'The migration has to fit the systems and people already building aircraft.'
    },
    post123: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/f/f5/Computer_developer.jpg',
      caption: 'The real question is how much work can move without breaking the loop.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/29/An_office_table_and_computers_%28Unsplash%29.jpg',
      supportCaption: 'The buyer still has to move the work, not just the prompt.',
    },
    post122: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/c/c7/A_woman_working_on_a_call_centre.jpg',
      caption: 'The support desk is where the trip turns into a real test.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/1/14/Family_Airport_Travel.jpg',
      supportCaption: 'The trip keeps moving only if the next handoff holds.',
    },
    post121: {
      image: 'https://images.unsplash.com/photo-1524250502761-1ac6f2e30d43?w=1200&h=675&fit=crop&q=80',
      caption: 'The engineering team is where the AI bill lands first.',
      side: 'right', after: 2,
      supportImage: 'https://images.unsplash.com/photo-1515169067868-5387ec356754?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The report says the value gap opens when the work does not match the promise.'
    },
    post120: {
      image: 'assets/images/post120-inline.jpg',
      caption: 'The connector is the part that makes the deployment less fussy.',
      side: 'right', after: 2,
      supportImage: 'assets/images/post120-support.jpg',
      supportCaption: 'The enterprise part still lives in a room full of people and machines.'
    },
    post119: {
      image: 'assets/images/post119-inline.jpg',
      caption: 'The expensive part is the time before the chips ship.',
      side: 'left', after: 2,
      supportImage: 'assets/images/post119-support.jpg',
      supportCaption: 'Arizona adds another place to absorb demand, not a replacement for Taiwan.'
    },
    post118: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/5/5f/Callcenter03.jpg',
      caption: 'The region choice lands in a real workspace, not a slide deck.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/f/f0/Business_people_using_their_phones.jpg',
      supportCaption: "The last mile is still a phone in somebody's hand."
    },
    post117: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/b/b6/Business_man_with_graph_chart_on_iPad.jpg',
      caption: 'The part that matters is whether the work can move, not whether the demo looks neat.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/23/Video_Conference_Using_Laptop.jpg',
      supportCaption: 'The handoff still has to work when the work moves back to the screen.'
    },
    post116: {
      image: 'assets/images/post116-inline.jpg',
      caption: 'The prompt is where the migration turns real.',
      side: 'right', after: 2,
      supportImage: 'assets/images/post116-support.jpg',
      supportCaption: 'The fallback path is where the support cost shows up.'
    },
    post115: {
      image: 'https://images.unsplash.com/photo-1497366412874-3415097a27e7?w=1200&h=675&fit=crop&q=80',
      caption: 'The next handoff still needs a room where people can see the work.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/f/f0/Staff_meeting_%283%29.jpg',
      supportCaption: 'The org chart only matters if the next room can keep the context.'
    },
    post114: {
      image: 'assets/images/post114-inline.png',
      caption: 'Shelf scans only matter when the aisle and the app agree.',
      side: 'right', after: 2,
      supportImage: 'assets/images/post114-support.jpg',
      supportCaption: 'The shopper is part of the data path now.'
    },
    post113: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/5/5f/Man_at_a_laptop_in_an_office_%28Unsplash%29.jpg',
      caption: 'The work starts with a person, a laptop, and a room full of context.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/23/Video_Conference_Using_Laptop.jpg',
      supportCaption: 'The handoff still has to work when the meeting becomes a screen.'
    },
    post112: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/9/9d/Wikimedia_Servers-0051_19.jpg',
      caption: 'The real test is whether the workflow still works once it leaves the demo room.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/d/d5/WLM_international_team_meeting_Vienna_2023-05-27_12.jpg',
      supportCaption: 'The Kolkata pitch is really about the room where teams co-create and decide what ships.'
    },
    post111: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/d/d0/Mobile_phone_with_ChatGPT_on_keyboard_%2852916924616%29.jpg',
      caption: 'The chatbot story starts on the device where people actually ask the question.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/0/08/Smartphone_with_ChatGPT_app_and_laptop_%2852917381683%29.jpg',
      supportCaption: 'The policy problem shows up again when the same model sits inside a company workflow.'
    },
    post110: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/d/d8/KUKA_Industrial_Robot_Writer.jpg',
      caption: 'The factory floor is where physical AI has to earn its keep.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/3/34/Hospital_delivery_robot_having_priority_to_elevators.jpg',
      supportCaption: "Japan's next test is not only factories. It is hospitals and care work too."
    },
    post109: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/5/50/Clean_room.jpg',
      caption: 'The real pressure is in the clean room and the packaging line, not the press release.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/0/03/Semiconductor_photomask.jpg',
      supportCaption: 'The story only works if the advanced node stays on schedule.'
    },
    post108: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/d/d5/Virginia_Tech_-_data_center.jpg',
      caption: 'The connector story is really about whether the rack stays easy to run.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/22/Factory_Automation_Robotics_Palettizing_Bread.jpg',
      supportCaption: '3M still has to turn the part into something it can make at scale.'
    },
    post107: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/c/c1/Slack_HQ_-_500_Howard_%2840748114295%29.jpg',
      caption: 'Claude Tag only works if the thread keeps its own history.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/23/Video_Conference_Using_Laptop.jpg',
      supportCaption: 'The work still has to survive the jump from one meeting to the next.'
    },
    post106: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/e/e1/Committee_meeting_room_No._417.jpg',
      caption: 'The upgrade matters most when it lands in the meeting room.',
      side: 'right', after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/2/23/Video_Conference_Using_Laptop.jpg/960px-Video_Conference_Using_Laptop.jpg',
      supportCaption: 'The work still has to hold up once the meeting goes remote.'
    },
    post105: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/5/5c/Typing_on_a_laptop_%28Unsplash%29.jpg/1280px-Typing_on_a_laptop_%28Unsplash%29.jpg',
      caption: 'The hardware story is really about making the review loop less annoying.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/61/Laptop_on_a_desk.jpg/1280px-Laptop_on_a_desk.jpg',
      supportCaption: 'The desk is still where agent work gets checked and shipped.'
    },
    post104: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/2/27/Si_wafer_12in.jpg',
      caption: 'Custom silicon only matters if Meta can keep the economics moving down its own path.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/20/Wafer_at_Intel_Museum.JPG',
      supportCaption: 'The custom-chip story only matters if the production path stays real.'
    },
    post103: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/c/cd/Wikimedia_Hackathon_2013%2C_Amsterdam_-_Flickr_-_Sebastiaan_ter_Burg_%2819%29.jpg',
      caption: 'Developers are the first audience that has to decide if the price actually works.',
      side: 'right', after: 8,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/2/2a/Wikimedia_Servers-0051_17.jpg',
      supportCaption: 'Cheap inference still sits on expensive server racks.'
    },
    post102: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/b/b2/New_office.jpg',
      caption: 'The disclosure problem starts where the creative gets assembled.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/7/7f/Instagram_app_on_smartphone_%28grass_background%29_%28cropped%29.jpg',
      supportCaption: 'The user only sees the label if the platform makes it easy to find.'
    },
    post101: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/8/85/Fiber_optic_illuminated.jpg',
      caption: 'The layer under AI still runs on fiber and racks.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/a/a0/Susquehanna_International_Group_Main_Office.jpg',
      supportCaption: 'The balance sheet question is now part of the delivery model.'
    },
    post100: {
      image: 'https://irp.cdn-website.com/896c337d/dms3rep/multi/About+Us+%28Who+are+we%29.jpg',
      caption: 'The local control story still has to fit the room where the work gets done.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/b/b8/Wikimedia_foundation_office_presentation.jpg',
      supportCaption: 'The control question still lands in a real room with real people.'
    },
    post99: {
      image: 'https://images.unsplash.com/photo-1698668975271-2ba9a323be6b?auto=format&fit=crop&fm=jpg&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D&ixlib=rb-4.1.0&q=60&w=3000',
      caption: 'The backbone is the product when AI traffic stops fitting the old pipe.',
      side: 'right', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1773999088234-b7c26a681ff8?auto=format&fit=crop&fm=jpg&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D&ixlib=rb-4.1.0&q=60&w=3000',
      supportCaption: 'The hard part is still moving the bits cleanly from one system to the next.'
    },
    post98: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/a/ad/Umspannwerk_Abspannportal_Schalter.jpg',
      caption: 'A 5GW campus only works if the grid keeps up.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/e/e6/A_public_high_school_teacher_in_a_classroom_in_the_United_States_08.jpg',
      supportCaption: 'The school side is already part of the project math.'
    },
    post97: {
      image: 'assets/images/post97-inline.jpg',
      caption: 'The quarter moved toward the layer under the software.',
      side: 'right', after: 3,
      supportImage: 'assets/images/post97-support.jpg',
      supportCaption: 'Memory and chips sit underneath the AI budget before the software story starts.'
    },
    post96: {
      image: 'assets/images/post96-inline.jpg',
      caption: 'The fix only matters once it survives the path to production.',
      side: 'right', after: 3,
      supportImage: 'assets/images/post96-support.jpg',
      supportCaption: 'Open source security gets expensive in the handoff, not the alert.'
    },
    post95: {
      image: 'assets/images/post95-inline.jpg',
      caption: 'The useful layer is the one that keeps the same context alive across teams and systems.',
      side: 'right', after: 3,
      supportImage: 'assets/images/post95-support.jpg',
      supportCaption: 'Open formats still need a clean path through the infrastructure underneath them.'
    },
    post94: {
      image: 'https://images.unsplash.com/photo-1487412947147-5cebf100ffc2?w=900&h=650&fit=crop&q=85',
      caption: 'The real control point is the meeting itself, not the policy deck.',
      side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1542314831-068cd1dbfeeb?w=1200&h=675&fit=crop&q=85',
      supportCaption: 'The useful feature is the one people can stop in the room.'
    },
    post92: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/2/21/National_Cabinet_meeting.jpg',
      caption: 'The work surface matters once the team has to check, approve, and move on.',
      side: 'right', after: 3,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/e/e1/Committee_meeting_room_No._417.jpg',
      supportCaption: 'The office software question is how context survives the handoff.'
    },
    post93: {
      image: 'assets/images/post93-inline.jpg',
      caption: 'The last mile is still a desktop screen in a controlled workspace.',
      side: 'right', after: 3,
      supportImage: 'assets/images/post93-support.jpg',
      supportCaption: 'The model is cheaper. The workflow is still the hard part.'
    },
    post91: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/d/d7/CERN_Server_03.jpg',
      caption: 'The queue gets longer when the code still depends on old systems.',
      side: 'right', after: 4,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/5/5a/Programming.jpg',
      supportCaption: 'IBM is trying to make review feel like a process instead of a pileup.'
    },
    post90: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/5/59/Calculator_Office.jpg',
      caption: 'Microsoft is turning price changes into a cleaner planning cycle.',
      side: 'right', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1523474253046-e1f3f3f0ae2f?w=1200&h=675&fit=crop&q=85',
      supportCaption: 'The renewal bill is easier to swallow when the bundle looks like more than a price hike.'
    },
    post89: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/1/10/Wikimedia_Foundation_Servers-8055_23.jpg',
      caption: 'Private endpoints only matter once the model sits behind a real control point.',
      side: 'right', after: 4,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/6/6f/Lines_of_code_%28Unsplash%29.jpg',
      supportCaption: 'Guardrails get real when the code and review path stay boring.'
    },
    post88: {
      image: 'assets/images/post88-inline.jpg',
      caption: 'The cloud now sits inside the same risk map as the financial district it supports.', side: 'right', after: 4,
      supportImage: 'assets/images/post88-support.jpg',
      supportCaption: 'A critical service needs a recovery path that can survive a bad day, not just a good demo.'
    },
    post87: {
      image: 'https://images.unsplash.com/photo-1555949963-aa79dcee981c?w=1200&h=675&fit=crop&q=85',
      caption: 'The patch starts as a developer problem before it turns into a production decision.', side: 'right', after: 3,
      supportImage: 'https://images.unsplash.com/photo-1597852074816-d933c7d2b988?w=1200&h=675&fit=crop&q=85',
      supportCaption: 'Lightwell is really about getting fixes into the stack already carrying live workloads.'
    },
    post86: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/63/Powerlines_In_The_Pasture_%28Unsplash%29.jpg/1280px-Powerlines_In_The_Pasture_%28Unsplash%29.jpg',
      caption: 'A 1GW data center is really a grid and land-use problem with servers attached.', side: 'right', after: 4,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/7/7a/Canola_field.jpg/1280px-Canola_field.jpg',
      supportCaption: 'Alberta is selling land, climate, and power capacity as one package.'
    },
    post85: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/8/80/Laptop_Google_Search.jpg/1280px-Laptop_Google_Search.jpg',
      caption: 'The real issue is not drafting the first thing. It is carrying the same context across the tools.',
      side: 'right', after: 4,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/2/23/Video_Conference_Using_Laptop.jpg/1280px-Video_Conference_Using_Laptop.jpg',
      supportCaption: 'The file only stays useful if it survives the review call and the follow-up.'
    },
    post84: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/2/22/Half_filled_server_racks.jpg',
      caption: 'Midmarket AI still has to fit inside the infrastructure and staffing a real business can actually support.', side: 'right', after: 4,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/e/e9/Business_professional_engages_in_note-taking_during_a_meeting_at_a_modern_office_desk.jpg',
      supportCaption: 'The hard part is not the demo. It is the review, ownership, and data work behind it.'
    },
    post83: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/9/9d/Wikimedia_Servers-0051_19.jpg/960px-Wikimedia_Servers-0051_19.jpg',
      caption: 'IBM is trying to make mainframe scale fit standard rack math.', side: 'right', after: 5,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d5/Virginia_Tech_-_data_center.jpg/960px-Virginia_Tech_-_data_center.jpg',
      supportCaption: 'The real question is whether the workload can keep its controls without getting its own room.'
    },
    post82: {
      image: 'https://images.unsplash.com/photo-1487014679447-9f8336841d58?w=900&h=650&fit=crop&q=80',
      caption: 'Cloudflare turned crawler policy into a business rule that site owners can tune.', side: 'left', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1496104679561-38d9d6f8f2f9?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The old search-referral bargain gets weaker when AI answers keep users off the source page.'
    },
    post81: {
      image: 'https://images.unsplash.com/photo-1555617981-dac3880eac6e?w=900&h=650&fit=crop&q=80',
      caption: 'A U.S. listing connects SK Hynix more directly to the investors and customers financing AI infrastructure.', side: 'right', after: 6,
      supportImage: 'https://images.unsplash.com/photo-1591799264318-7e6ef8ddb7ea?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The capital raise only creates value when it becomes qualified capacity and delivered memory.'
    },
    post80: {
      image: 'https://images.unsplash.com/photo-1590650153855-d9e808231d41?w=900&h=650&fit=crop&q=80',
      caption: 'The value of a recommendation thread depends on readers believing the participants are real.', side: 'left', after: 6,
      supportImage: 'https://images.unsplash.com/photo-1556157382-97eda2d62296?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'As generation gets cheaper, verification and review become the scarce operating capacity.'
    },
    post79: {
      image: 'https://images.unsplash.com/photo-1535223289827-42f1e9919769?w=900&h=650&fit=crop&q=80',
      caption: 'The harness connects model reasoning to context, memory, tools, and task execution.', side: 'right', after: 6,
      supportImage: 'https://images.unsplash.com/photo-1581091226825-a6a2a5aee158?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Runtime policy creates a boundary outside the prompt for sensitive tools, systems, and data.'
    },
    post78: {
      image: 'https://images.unsplash.com/photo-1542744173-8e7e53415bb0?w=900&h=650&fit=crop&q=80',
      caption: 'Cognizant is using its own engineers, project teams, and support operations as the first large deployment environment.', side: 'left', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1522071901873-411886a10004?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The useful proof will connect adoption to quality, rework, and durable operating results.'
    },
    post77: {
      image: 'https://images.unsplash.com/photo-1521791055366-0d553872125f?w=900&h=650&fit=crop&q=80',
      caption: 'Forward deployed engineers translate between operating problems, internal systems, and production software.', side: 'right', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1531497865144-0464ef8fb9a9?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The field work creates leverage only when one customer\'s solution makes the next deployment easier.'
    },
    post76: {
      image: 'https://images.unsplash.com/photo-1531058020387-3be344556be6?w=900&h=650&fit=crop&q=80',
      caption: 'Industrial AI needs one usable map across sensor, engineering, maintenance, and business records.', side: 'left', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1581092918056-0c4c3acd3789?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The deal works if better context produces safer actions without locking customers into another closed stack.'
    },
    post75: {
      image: 'https://images.unsplash.com/photo-1505373877841-8d25f7d46678?w=900&h=650&fit=crop&q=80',
      caption: 'The first dialogue put governments, researchers, companies, and civil society into one recurring process.', side: 'right', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1528605248644-14dd04022da1?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Common principles only become useful when countries and companies can turn them into operating controls.'
    },
    post74: {
      image: 'assets/images/post74-inline.jpg',
      caption: 'Moving voltage regulation closer to the processor shortens the electrical path and frees board space.', side: 'left', after: 5,
      supportImage: 'assets/images/post74-support.jpg',
      supportCaption: 'AI server economics depend on the full power and cooling system, not only the accelerator specification.'
    },
    post73: {
      image: 'https://images.unsplash.com/photo-1516116216624-53e697fedbea?w=900&h=650&fit=crop&q=80',
      caption: 'Ownership data turns a repository inventory into a routing system for security and operations.', side: 'right', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1551033406-611cf9a28f67?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Automation at portfolio scale needs a stop condition for stale data and unexpected action volume.'
    },
    post72: {
      image: 'assets/images/post72-inline.jpg',
      caption: 'A central orchestration layer routes routine, regulated, and sensitive requests down different paths.', side: 'left', after: 5,
      supportImage: 'assets/images/post72-support.jpg',
      supportCaption: 'The quality of the human handoff will determine whether the system improves service, not only self-service.'
    },
    post71: {
      image: 'assets/images/post71-inline.jpg',
      caption: 'AWS is moving enterprise search, workplace AI, and agent infrastructure toward fewer product paths.', side: 'right', after: 5,
      supportImage: 'assets/images/post71-support.jpg',
      supportCaption: 'A migration starts with mapping the indexes, permissions, actions, and workflows already tied to the older services.'
    },
    post70: {
      image: 'https://images.unsplash.com/photo-1492011221367-f47e3ccd77a0?w=900&h=650&fit=crop&q=80',
      caption: 'A useful forecast shows the likely outcome and the uncertainty surrounding it.', side: 'left', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1500534314209-a25ddb2bd429?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Weather intelligence creates value when uncertainty connects to a defined operating decision.'
    },
    post69: {
      image: 'https://images.unsplash.com/photo-1556761175-4b46a572b786?w=900&h=650&fit=crop&q=80',
      caption: 'A repeatable offer still needs enough room for the customer\'s own systems and operating model.', side: 'right', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1556761175-5973dc0f32e7?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Accenture Edge works if standard delivery reduces the project burden without hiding ownership or cost.'
    },
    post68: {
      image: 'https://images.unsplash.com/photo-1555949963-ff9fe0c870eb?w=900&h=650&fit=crop&q=80',
      caption: 'Agent economics depend on the full path through planning, tools, context, and review.', side: 'left', after: 5,
      supportImage: 'https://images.unsplash.com/photo-1516321165247-4aa89a48be28?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'A benchmark becomes a business case only when the savings survive real data, policies, and failure costs.'
    },
    post67: {
      image: 'https://images.unsplash.com/photo-1563986768609-322da13575f3?w=900&h=650&fit=crop&q=80',
      caption: 'MSPs need customer separation and one operating view across every environment they protect.', side: 'right', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1521791136064-7986c2920216?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The acquisition works if identity policy becomes easier to operate across a large partner customer base.'
    },
    post66: {
      image: 'https://images.unsplash.com/photo-1517245386807-bb43f82c33c4?w=900&h=650&fit=crop&q=80',
      caption: 'The browser now sits between sensitive business data and a growing set of AI tools.', side: 'left', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1542744094-3a31f272c490?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Useful browser policy has to protect the company without becoming another obstacle to normal work.'
    },
    post65: {
      image: 'assets/images/post65-inline.jpg',
      caption: 'One buying plan only works when linear and streaming inventory share usable campaign context.', side: 'right', after: 4,
      supportImage: 'assets/images/post65-support.jpg',
      supportCaption: 'WBD is turning planning, pricing, activation, and measurement into one connected operating system.'
    },
    post64: {
      image: 'https://images.unsplash.com/photo-1556761175-b413da4baf72?w=900&h=650&fit=crop&q=80',
      caption: 'Moving past a pilot means connecting strategy, validation, governance, and daily operations.', side: 'left', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1524178232363-1fb2b075b655?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The $6 million engagement will be judged by the business capacity it creates, not the number of use cases launched.'
    },
    post63: {
      image: 'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?w=900&h=650&fit=crop&q=80',
      caption: 'Rackspace is moving away from lower-margin resale toward infrastructure it can operate and govern.', side: 'right', after: 4,
      supportImage: 'https://images.unsplash.com/photo-1451187580459-43490279c0fa?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The bet depends on connecting private control, public-cloud flexibility, and measurable customer work.'
    },
    post62: {
      image: 'https://images.unsplash.com/photo-1521737711867-e3b97375f902?w=900&h=650&fit=crop&q=80',
      caption: 'Microsoft is moving engineering closer to the customer and the deployment work.',
      side: 'left',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1524758631624-e2822e304c36?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The reorganization changes the people, handoffs, and accountability behind enterprise AI.'
    },
    post61: {
      image: 'https://images.unsplash.com/photo-1522075469751-3a6694fb2f61?w=900&h=650&fit=crop&q=80',
      caption: 'The real gain is redesigning the work, not adding another tool.',
      side: 'right',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1472851294608-062f824d29cc?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'Leadership alignment is what turns adoption into output.'
    },
    post60: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/5/57/Data_centers_in_Ashburn.jpg',
      caption: 'The software story is still tied to the physical stack underneath it.',
      side: 'left',
      after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/f/fa/Minimalist_meeting_room_%28Unsplash%29.jpg',
      supportCaption: 'Modernization gets real when the work can be discussed, reviewed, and approved.'
    },
    post59: {
      image: 'assets/images/post59-inline.jpg',
      caption: 'The useful product is a simpler path from custom data to a model a team still owns.',
      side: 'left',
      after: 3,
      supportImage: 'assets/images/post59-support.jpg',
      supportCaption: 'Ownership and cost have to stay clear when an experiment becomes an operating system.'
    },
    post58: {
      image: 'assets/images/post58-inline.jpg',
      caption: 'The customer needs one clear view across a network that spans many systems.',
      side: 'right',
      after: 3,
      supportImage: 'assets/images/post58-support.jpg',
      supportCaption: 'The deal works only if software makes the physical network easier to operate.'
    },
    post56: {
      image: 'assets/images/post56-inline.jpg',
      caption: 'Agentic AI changes the compute stack, not just the model layer.',
      side: 'right',
      after: 2,
      supportImage: 'assets/images/post45-support.jpg',
      supportCaption: 'The finance question still decides how far the stack can scale.'
    },
    post57: {
      image: 'https://news.microsoft.com/source/asia/wp-content/uploads/2026/05/260422-CommBank-HR-004-1900x1268.jpg',
      caption: 'AI only matters when it changes the work, not just the interface.',
      side: 'left',
      after: 2,
      supportImage: 'https://news.microsoft.com/source/asia/wp-content/uploads/2026/05/260422-CommBank-HR-008-1900x1268.jpg',
      supportCaption: 'The real test is whether service work gets simpler for customers and staff.'
    },
    post55: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/d/d5/Virginia_Tech_-_data_center.jpg',
      caption: 'Consensus only matters when the network can keep moving through real failures.',
      side: 'right',
      after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/9/9d/Wikimedia_Servers-0051_19.jpg',
      supportCaption: 'The business problem is still the same: keep the stack available when the links get messy.'
    },
    post53: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/b/b0/Duga-1_radar_data_center_interior_server_room_2018.jpg',
      caption: 'AI capacity only matters when the room, the power, and the cooling all work together.',
      side: 'right',
      after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/6/61/Excavation_begins_under_high-voltage_power_lines_%287902576092%29.jpg',
      supportCaption: 'The real story starts before the servers go live. It starts with power and site work.'
    },
    post54: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/1/1d/Top_Workspace_Office.jpg/1280px-Top_Workspace_Office.jpg',
      caption: 'Cloud pricing only matters when finance can plan around it.',
      side: 'left',
      after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/60/Clean_minimalist_office_%28Unsplash%29.jpg/1280px-Clean_minimalist_office_%28Unsplash%29.jpg',
      supportCaption: 'The real work is in renewals and budgets, not press releases.'
    },
    post52: {
      image: 'https://upload.wikimedia.org/wikipedia/commons/thumb/e/e0/Viewing_Website_Analytics_on_Mobile_Device.jpg/960px-Viewing_Website_Analytics_on_Mobile_Device.jpg',
      caption: 'Budget control only works when someone owns the numbers behind it.',
      side: 'left',
      after: 2,
      supportImage: 'https://upload.wikimedia.org/wikipedia/commons/thumb/2/26/Website_Heatmap_Analysis_on_Desktop.jpg/960px-Website_Heatmap_Analysis_on_Desktop.jpg',
      supportCaption: 'The real issue is not the button. It is the signal behind the button.'
    },
    post51: {
      image: 'https://images.unsplash.com/photo-1521737604893-d14cc237f11d?w=900&h=650&fit=crop&q=80',
      caption: 'Image creation only matters when it fits the workflow people already use.',
      side: 'right',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1556740738-b6a63e27c4df?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The commercial edge is in keeping the creative work inside the same ecosystem.'
    },
    post50: {
      image: 'https://images.unsplash.com/photo-1484154218962-a197022b5858?w=900&h=650&fit=crop&q=80',
      caption: 'Customer messaging is becoming a product layer, not just a support inbox.',
      side: 'left',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1485217988980-11786ced9454?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The businesses that win will answer faster without losing the human handoff.'
    },
    post49: {
      image: 'https://images.unsplash.com/photo-1584169417032-d34e8d805e8b?w=900&h=650&fit=crop&q=80',
      caption: 'The next AI win is installation, not another shiny demo.',
      side: 'right',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1758873267345-535a381ea6be?w=900&h=650&fit=crop&q=80',
      supportCaption: 'Customers still want real people near the workflow when the work gets messy.'
    },
    post47: {
      image: 'assets/images/post47-inline.jpg',
      caption: 'The useful AI stack is the one that keeps business context together.',
      side: 'right',
      after: 2,
      supportImage: 'assets/images/post47-support.jpg',
      supportCaption: 'Data movement is expensive when every team keeps rebuilding the same path.'
    },
    post48: {
      image: 'https://fastly.picsum.photos/id/857/1200/630.jpg?hmac=OyKwOXHFPYC1QCjlGxczNl8flsBcJMFQbaV-DUQnwUU',
      caption: 'Security work only matters if the control points stay clear.',
      side: 'right',
      after: 2,
      supportImage: 'https://fastly.picsum.photos/id/294/1200/630.jpg?hmac=pRqnRvsg1Jx7HUftdoScJF5VbkTj38dHcrfhsMojJs0',
      supportCaption: 'Enterprise AI in security has to move fast without losing the guardrails.'
    },
    post46: {
      image: 'assets/images/post46-inline.jpg',
      caption: 'OpenAI is building a channel around implementation, not just model access.',
      side: 'left',
      after: 2,
      supportImage: 'assets/images/post46-support.jpg',
      supportCaption: 'Partners now matter because workflow design is the hard part.'
    },
    post45: {
      image: 'assets/images/post45-inline.jpg',
      caption: 'Enterprise AI only matters when it fits the work teams already do every day.',
      side: 'right',
      after: 2,
      supportImage: 'assets/images/post45-support.jpg',
      supportCaption: 'The control point is workflow, not just model output.'
    },
    post44: {
      image: 'https://images.unsplash.com/photo-1496171367470-9ed9a91ea931?w=900&h=650&fit=crop&q=80',
      caption: 'The real shift is from chat output to delegated workflow.',
      side: 'right',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1497215842964-222b430dc094?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The hard part is still the workflow around the model.'
    },
    post43: {
      image: 'https://images.unsplash.com/photo-1496181133206-80ce9b88a853?w=900&h=650&fit=crop&q=80',
      caption: 'AI only becomes useful when it fits the workflow people already run every day.',
      side: 'right',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1782094673136-5198a372980c?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The economics still point back to compute, cooling, and the cost of delivering each useful task.'
    },
    post42: {
      image: 'https://images.unsplash.com/photo-1635310568932-47fd9c961c26?w=900&h=650&fit=crop&q=80',
      caption: 'The AI security story sits in the workflow, not the keynote.',
      side: 'left',
      after: 2,
      supportImage: 'https://images.unsplash.com/photo-1496368077930-c1e31b4e5b44?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The business is moving toward trust, patching, and control over the software supply chain.'
    },
    post38: {
      image: 'https://images.unsplash.com/photo-1531297484001-80022131f5a1?w=900&h=650&fit=crop&q=80',
      caption: 'AI demand is pushing more attention onto the memory and server layer underneath everyday electronics.',
      side: 'right',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1517694712202-14dd9538aa97?w=900&h=650&fit=crop&q=80',
      supportCaption: 'When memory gets expensive, the pressure shows up in retail hardware first.'
    },
    post39: {
      image: 'https://images.unsplash.com/photo-1485095329183-d0797cdc5676?w=900&h=650&fit=crop&q=80',
      caption: 'Theatrical viewing still matters when the movie gives people a reason to leave the house.',
      side: 'right',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1643208589889-0735ad7218f0?w=900&h=650&fit=crop&q=80',
      supportCaption: 'Streaming changed the habit, but the living room still competes with the theater.'
    },
    post40: {
      image: 'https://images.unsplash.com/photo-1663932210347-164a05ed0ccd?w=900&h=650&fit=crop&q=80',
      caption: 'The AI business is moving closer to the hardware and data center layer underneath the models.',
      side: 'left',
      after: 4,
      supportImage: 'https://images.unsplash.com/photo-1682559736721-c2e77ff4c650?w=900&h=650&fit=crop&q=80',
      supportCaption: 'Own more of the stack and you own more of the economics.'
    },
    post41: {
      image: 'https://images.unsplash.com/photo-1493612276216-ee3925520721?w=900&h=650&fit=crop&q=80',
      caption: 'Enterprise AI still needs people sitting close to the workflow.',
      side: 'right',
      after: 4,
      supportImage: 'https://images.unsplash.com/photo-1631085160969-6a4889625eec?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The money is in the messy middle between model access and business process.'
    },
    post36: {
      image: 'https://images.unsplash.com/photo-1529193591184-b1d58069ecdd?w=900&h=650&fit=crop&q=80',
      caption: 'International fans discovering local food is one of the best stories around the World Cup.',
      side: 'right',
      after: 4,
      supportImage: 'https://images.unsplash.com/photo-1570498839593-e565b39455fc?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The game creates the value. Its governing institutions should remain accountable to the people who support it.'
    },
    post37: {
      image: 'https://images.unsplash.com/photo-1758518730037-a16581a040e8?w=1200&h=675&fit=crop&q=80',
      caption: 'Trust gets shaky fast when a CRM starts sounding like a shared dataset.',
      side: 'left',
      after: 4,
      supportImage: 'https://images.unsplash.com/photo-1758518729794-456bbd9f70f8?w=1200&h=675&fit=crop&q=80',
      supportCaption: 'The real issue is permission, ownership, and whether the defaults still feel like customer control.'
    },
    post35: {
      image: 'https://images.unsplash.com/photo-1748609160056-7b95f30041f0?w=900&h=650&fit=crop&q=80',
      caption: 'Research gets more useful when AI shortens the first pass without replacing verification.',
      side: 'left',
      after: 4,
      supportImage: 'https://images.unsplash.com/photo-1542744173-05336fcc7ad4?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The best AI use cases fit into work the team already understands.'
    },
    post34: {
      image: 'https://images.unsplash.com/photo-1642984061431-fe76503975fd?w=900&h=650&fit=crop&q=80',
      caption: 'The gaming strategy looks different when employees carry the cuts and executives sell shares.',
      side: 'right',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1767424196045-030bbde122a4?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The filing does not explain motive, but the size and timing of the sales deserve attention.'
    },
    post33: {
      image: 'https://images.unsplash.com/photo-1551434678-e076c223a692?w=900&h=650&fit=crop&q=80',
      caption: 'CRM data only works when teams trust the system holding it.',
      side: 'right',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1460925895917-afdab827c52f?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The real issue is not enrichment. It is control, consent, and governance.'
    },
    post32: {
      image: 'https://images.unsplash.com/photo-1554224154-26032ffc0d07?w=900&h=650&fit=crop&q=80',
      caption: 'Public trust gets harder when financial incentives overlap with public power.',
      side: 'left',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1450101499163-c8848c66ca85?w=900&h=650&fit=crop&q=80',
      supportCaption: 'The core issue is governance, disclosure, and who benefits from access.'
    },
    post31: {
      image: 'https://images.unsplash.com/photo-1493711662062-fa541adb3fc8?w=900&h=650&fit=crop&q=80',
      caption: 'AAA gaming keeps asking teams to carry bigger and riskier bets.',
      side: 'right',
      after: 3,
      supportImage: 'https://images.unsplash.com/photo-1511512578047-dfb367046420?w=900&h=650&fit=crop&q=80',
      supportCaption: 'Players can feel when the business model starts crowding out the game.'
    },
    post30: { image: 'https://images.unsplash.com/photo-1554224155-6726b3ff858f?w=900&h=650&fit=crop&q=80', caption: 'Retirement money is not built for a moonshot.', side: 'left', after: 2 },
    post29: { image: 'https://images.unsplash.com/photo-1416339306562-f3d12fefd36f?w=900&h=650&fit=crop&q=80', caption: 'Price pressure is how the boom reaches consumers.', side: 'right', after: 2 },
    post28: { image: 'https://images.unsplash.com/photo-1429514513361-8fa3226d0b08?w=900&h=650&fit=crop&q=80', caption: 'Supply is the part nobody gets to skip.', side: 'left', after: 2 },
    post27: { image: 'https://images.unsplash.com/photo-1434030216411-0b793f4b4173?w=900&h=650&fit=crop&q=80', caption: 'Local resistance changes the build math.', side: 'right', after: 2 },
    post26: { image: 'https://images.unsplash.com/photo-1461749280684-dccba630e2f6?w=900&h=650&fit=crop&q=80', caption: 'The market can only price so much hope at once.', side: 'left', after: 2 },
    post25: { image: 'https://images.unsplash.com/photo-1438109491414-7198515b166b?w=900&h=650&fit=crop&q=80', caption: 'Compute is becoming a financed asset class.', side: 'right', after: 2 },
    post24: { image: 'https://images.unsplash.com/photo-1455390582262-044cdead277a?w=900&h=650&fit=crop&q=80', caption: 'AI spend is now a capital allocation story.', side: 'left', after: 2 },
    post23: { image: 'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?w=900&h=650&fit=crop&q=80', caption: 'Power and water are becoming the real negotiation.', side: 'right', after: 2 },
    post22: { image: 'https://images.unsplash.com/photo-1456926631375-92c8ce872def?w=900&h=650&fit=crop&q=80', caption: 'Infrastructure debates are now information debates.', side: 'left', after: 2 },
    post21: { image: 'https://images.unsplash.com/photo-1457305237443-44c3d5a30b89?w=900&h=650&fit=crop&q=80', caption: 'The CRM has to become the operating layer.', side: 'right', after: 2 },
    post20: { image: 'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?w=900&h=650&fit=crop&q=80', caption: 'The real bill is the physical footprint.', side: 'right', after: 2 },
    post19: { image: 'https://images.unsplash.com/photo-1457369804613-52c61a468e7d?w=900&h=650&fit=crop&q=80', caption: 'Outcome-based pricing changes the conversation.', side: 'left', after: 2 },
    post18: { image: 'https://images.unsplash.com/photo-1522071820081-009f0129c71c?w=900&h=650&fit=crop&q=80', caption: 'Context is the actual product here.', side: 'right', after: 2 },
    post14: { image: 'https://images.unsplash.com/photo-1455849318743-b2233052fcff?w=900&h=650&fit=crop&q=80', caption: 'The market starts asking who pays for the story.', side: 'left', after: 2 },
    post13: { image: 'https://images.unsplash.com/photo-1483058712412-4245e9b90334?w=900&h=650&fit=crop&q=80', caption: 'The buildout becomes physical fast.', side: 'right', after: 2 },
    post15: { image: 'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?w=900&h=650&fit=crop&q=80', caption: 'The race keeps moving toward orbit.', side: 'left', after: 2 },
    post16: { image: 'https://images.unsplash.com/photo-1459666644539-a9755287d6b2?w=900&h=650&fit=crop&q=80', caption: 'Local approval is now the bottleneck.', side: 'right', after: 2 },
    post17: { image: 'https://images.unsplash.com/photo-1446776877081-d282a0f896e2?w=900&h=650&fit=crop&q=80', caption: 'Orbit is the extreme version of the grid problem.', side: 'left', after: 2 },
    post12: { image: 'https://images.unsplash.com/photo-1460472178825-e5240623afd5?w=900&h=650&fit=crop&q=80', caption: 'Small tools, wired into the apps people already use.', side: 'right', after: 2 },
    post11: { image: 'https://images.unsplash.com/photo-1451187580459-43490279c0fa?w=900&h=650&fit=crop&q=80', caption: 'Trust is the inventory that really matters.', side: 'left', after: 2 },
    post10: { image: 'https://images.unsplash.com/photo-1503376780353-7e6692767b70?w=900&h=650&fit=crop&q=80', caption: 'A strong core business can subsidize new plays.', side: 'right', after: 2 },
    post7: { image: 'https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=900&h=650&fit=crop&q=80', caption: 'Infrastructure is where the AI money is going.', side: 'left', after: 2 },
    post8: { image: 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=900&h=650&fit=crop&q=80', caption: 'Value creation has to be shared.', side: 'right', after: 2 },
    post9: { image: 'https://images.unsplash.com/photo-1510511459019-5dda7724fd87?w=900&h=650&fit=crop&q=80', caption: 'Security risk expands with the stack.', side: 'left', after: 2 },
    post6: { image: 'https://images.unsplash.com/photo-1468071174046-657d9d351a40?w=900&h=650&fit=crop&q=80', caption: 'Prompting still needs structure.', side: 'right', after: 2 },
    post5: { image: 'https://images.unsplash.com/photo-1460925895917-afdab827c52f?w=900&h=650&fit=crop&q=80', caption: 'Context beats generic automation.', side: 'left', after: 2 },
    post4: { image: 'https://images.unsplash.com/photo-1551288049-bebda4e38f71?w=900&h=650&fit=crop&q=80', caption: 'Two different AI bets, same market.', side: 'right', after: 2 },
    post1: { image: 'https://images.unsplash.com/photo-1552664730-d307ca884978?w=900&h=650&fit=crop&q=80', caption: 'Operational systems, not just databases.', side: 'left', after: 1 },
    post2: { image: 'https://images.unsplash.com/photo-1515879218367-8466d910aaa4?w=900&h=650&fit=crop&q=80', caption: 'The shortest route from idea to shipped site.', side: 'right', after: 1 },
    post3: {
      image: 'assets/images/post3-marketing-team-1200.jpg',
      caption: 'A live strategy session fits the point that marketing keeps changing.',
      side: 'left',
      after: 1,
      supportImage: 'https://images.unsplash.com/photo-1551288049-bebda4e38f71?w=900&h=650&fit=crop&q=80',
      supportCaption: 'A dashboard-style view fits the reporting side of the work.'
    },
    post150: {
      image: 'assets/images/post150-inline.jpg',
      caption: 'A digital menu board displays prices that change by location. Photo via Unsplash.',
      side: 'right',
      after: 3,
      supportImage: 'assets/images/post150-support.jpg',
      supportCaption: 'A receipt shows the final price the customer actually pays. Photo via Unsplash.'
    }
  };
  const QUOTE_LIBRARY = {
    openaiCodexWorkspaceReach: {
      text: 'brings your agent workspace into reach',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/supply/co-lab/work-louder/'
    },
    workLouderLiveViewThreads: {
      text: 'live view of your Codex threads',
      source: 'Mike Di Genova, Work Louder via The Verge',
      sourceUrl: 'https://www.theverge.com/ai-artificial-intelligence/965901/openai-hardware-codex-micro-launch'
    },
    openaiWorkAppsFiles: {
      text: 'take action across your apps and files',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/index/chatgpt-for-your-most-ambitious-work/'
    },
    awsWorkspacesScreen: {
      text: 'see the screen and operate these applications the way humans do',
      source: 'AWS',
      sourceUrl: 'https://aws.amazon.com/about-aws/whats-new/2026/06/amazon-workspaces-ai/'
    },
    anthropicMostAgentic: {
      text: 'the most agentic Sonnet model yet',
      source: 'Anthropic',
      sourceUrl: 'https://www.anthropic.com/news/claude-sonnet-5'
    },
    techcrunchCheapReliable: {
      text: 'how cheaply they can do it and how reliably without human oversight',
      source: 'TechCrunch',
      sourceUrl: 'https://techcrunch.com/2026/06/30/anthropic-launches-claude-sonnet-5-as-a-cheaper-way-to-run-agents/'
    },
    willisonPricingTokens: {
      text: "price-per-million tokens doesn't tell us much now that the number of reasoning tokens can differ so much between models for the same task.",
      source: 'Simon Willison',
      sourceUrl: 'https://simonwillison.net/2026/Jul/9/gpt-5-6/'
    },
    ukTrustFinancialSystem: {
      text: 'We are a world-leading financial centre, and maintaining trust in our financial system is essential to its success.',
      source: 'Rachel Blake, Economic Secretary to the Treasury',
      sourceUrl: 'https://www.gov.uk/government/news/uk-financial-system-strengthened-with-new-safeguards-for-major-technology-providers'
    },
    ukMultipleFirmsOrMarkets: {
      text: 'As many firms rely on these services, disruption or failure could affect multiple firms or markets at the same time, potentially impacting UK financial stability and services used by millions of consumers and businesses.',
      source: 'Bank of England',
      sourceUrl: 'https://www.bankofengland.co.uk/news/2026/july/uk-financial-regulators-to-begin-overseeing-critical-third-parties-announced-by-hmt'
    },
    skHynixInvestorDoor: {
      text: 'Our ADR listing makes access easier. We are pleased to welcome a broader community of global investors to join our journey.',
      source: 'Kwak Noh-Jung, SK Hynix CEO',
      sourceUrl: 'https://www.nasdaq.com/newsroom/global-innovation-meets-global-capital-sk-hynix-lists-on-nasdaq'
    },
    nasdaqInfrastructureDemand: {
      text: 'This historic listing is a powerful example of how global innovators use Nasdaq as an extension of their growth strategy to fund the massive infrastructure demands of tomorrow.',
      source: 'Nelson Griggs, Nasdaq President',
      sourceUrl: 'https://www.nasdaq.com/newsroom/global-innovation-meets-global-capital-sk-hynix-lists-on-nasdaq'
    },
    redditArtificialHype: {
      text: 'We leverage LLMs to catch the highly subtle, coordinated patterns of fake behavior and artificial hype that older systems once missed.',
      source: 'Reddit',
      sourceUrl: 'https://redditinc.com/news/how-were-keeping-reddit-real-and-safe-in-the-ai-era'
    },
    aiDdosDefinition: {
      text: 'a denial-of-service effect in which plausible but low-quality AI-generated contributions overwhelm OSS community capacity',
      source: 'Afroz et al., arXiv',
      sourceUrl: 'https://arxiv.org/abs/2607.04003'
    },
    langchainTunedTogether: {
      text: 'agent performance improves when the model, harness, evals, and runtime are tuned together',
      source: 'LangChain Team',
      sourceUrl: 'https://www.langchain.com/blog/langchain-and-nvidia-launch-the-nemoclaw-deep-agents-blueprint'
    },
    nvidiaHarnessGoal: {
      text: 'The goal of harness engineering is to make the calls from the agent to the model more closely resemble what the model saw in the training data.',
      source: 'NVIDIA Technical Blog',
      sourceUrl: 'https://developer.nvidia.com/blog/create-a-langchain-deep-agents-harness-profile-for-nvidia-nemotron-3-ultra-to-improve-performance/'
    },
    cognizantProvenInside: {
      text: 'We have built this capability, proven it inside our own business, and are now bringing it to joint clients at scale.',
      source: 'Ravi Kumar S, Cognizant CEO',
      sourceUrl: 'https://investors.cognizant.com/news-and-events/news/news-details/2026/Cognizant-expands-partnership-with-Google-Cloud-to-accelerate-enterprise-AI-adoption-with-Gemini-Enterprise-and-Google-Workspace/default.aspx'
    },
    googleFirstHand: {
      text: 'This deep, first-hand experience uniquely positions Cognizant to help our joint customers scale agentic AI solutions and accelerate time-to-value.',
      source: 'Karthik Narain, Google Cloud',
      sourceUrl: 'https://investors.cognizant.com/news-and-events/news/news-details/2026/Cognizant-expands-partnership-with-Google-Cloud-to-accelerate-enterprise-AI-adoption-with-Gemini-Enterprise-and-Google-Workspace/default.aspx'
    },
    accentureWeeksToOutcomes: {
      text: 'Accenture Edge offerings built with Google Cloud technology help mid-market organizations do exactly that. They can deploy solutions in weeks and get measurable outcomes at the scale, budget and speed that they need to grow.',
      source: 'Rajendra Prasad, Accenture',
      sourceUrl: 'https://newsroom.accenture.com/news/2026/accenture-edge-and-google-cloud-bring-scalable-agentic-ai-solutions-to-mid-market-companies'
    },
    googleWorkflowDemand: {
      text: 'We’re seeing tremendous demand as mid-market enterprises adopt AI agents to fundamentally reinvent their business workflows.',
      source: 'Kevin Ichhpurani, Google Cloud',
      sourceUrl: 'https://www.googlecloudpresscorner.com/2026-07-07-Accenture-Edge-and-Google-Cloud-Bring-Scalable-Agentic-AI-Solutions-to-Mid-Market-Companies'
    },
    schneiderIndustrialGrade: {
      text: 'a truly industrial grade AI platform that turns the complexity of operational data into a competitive advantage',
      source: 'Olivier Blum, Schneider Electric CEO',
      sourceUrl: 'https://www.se.com/ww/en/assets/pdf/Schneider-Electric-announces-agreement-to-acquire-Cognite'
    },
    akerComplementaryPlatform: {
      text: 'a highly complementary platform with a broad software offering',
      source: 'Oyvind Eriksen, Aker ASA CEO',
      sourceUrl: 'https://live.euronext.com/en/products/equities/company-news/2026-06-30-aker-asa-agreement-sell-cognite-schneider-electric'
    },
    unGovernTogether: {
      text: 'The question is whether we will govern this transformation together, or let it govern us.',
      source: 'António Guterres, United Nations Secretary-General',
      sourceUrl: 'https://www.un.org/global-dialogue-ai-governance/en'
    },
    unOpenDiscussion: {
      text: 'open, transparent and inclusive discussions on artificial intelligence governance',
      source: 'United Nations Global Dialogue on AI Governance',
      sourceUrl: 'https://www.un.org/en/delegate-delegate-gva-delegate-nyc/inaugural-global-dialogue-ai-governance-convenes-geneva'
    },
    adiEnergyConstraint: {
      text: 'energy now one of the most persistent constraints to scaling next-generation systems.',
      source: 'Vincent Roche, Analog Devices',
      sourceUrl: 'https://investor.analog.com/news-releases/news-release-details/analog-devices-completes-acquisition-empower-semiconductor'
    },
    siaPowerArchitecture: {
      text: 'The architecture of power delivery into AI data centers is now changing on an almost annual basis.',
      source: 'SIA and Deloitte, Powering AI',
      sourceUrl: 'https://www.semiconductors.org/wp-content/uploads/2026/05/Powering-AI_The-Semiconductor-Ecosystem-at-the-Foundation-of-Data-Centers_report.pdf'
    },
    githubInputsFail: {
      text: 'assume your data sources will occasionally be wrong, and your notifications will sometimes get lost.',
      source: 'GitHub repository ownership team',
      sourceUrl: 'https://github.blog/security/application-security/how-github-gave-every-repository-a-durable-owner/'
    },
    nistCommonLanguage: {
      text: 'a common language for describing secure software development practices',
      source: 'NIST Secure Software Development Framework',
      sourceUrl: 'https://csrc.nist.gov/projects/ssdf'
    },
    commbankSeparateIntelligence: {
      text: 'separating intelligence from channels',
      source: 'Shashank Verma, CommBank',
      sourceUrl: 'https://news.microsoft.com/source/asia/features/how-commonwealth-bank-and-microsoft-are-reimagining-the-future-of-customer-service/'
    },
    commbankTrustNuance: {
      text: 'where trust and nuance are important',
      source: 'Rachel Round, CommBank',
      sourceUrl: 'https://news.microsoft.com/source/asia/features/how-commonwealth-bank-and-microsoft-are-reimagining-the-future-of-customer-service/'
    },
    awsMaintenanceContinuity: {
      text: 'Customers already using these services and features can continue to do so.',
      source: 'AWS service availability update',
      sourceUrl: 'https://aws.amazon.com/about-aws/whats-new/2026/06/aws-service-availability/'
    },
    persistentContextualRecommendations: {
      text: 'accurate and contextual recommendations relevant to the concerned customer and opportunity',
      source: 'Persistent Systems',
      sourceUrl: 'https://www.persistent.com/services/data-and-analytics/data-science-and-machine-learning/intelligent-search/elevate-sales-engagement-outcomes-with-intelligent-search/'
    },
    microsoftAuroraPractical: {
      text: 'a meaningful step toward making weather foundation models more open, useful, and practical.',
      source: 'Sridhar Iyer, Microsoft AI',
      sourceUrl: 'https://www.microsoft.com/en-us/research/blog/aurora-1-5-extending-open-foundation-models-for-weather-and-earth-system-applications/'
    },
    metOfficeAuroraPlatform: {
      text: 'a great platform for learning how to translate these tools for use in climate projection',
      source: 'Doug McNeall, UK Met Office',
      sourceUrl: 'https://www.microsoft.com/en-us/research/blog/aurora-1-5-extending-open-foundation-models-for-weather-and-earth-system-applications/'
    },
    accentureWeeksOutcomes: {
      text: 'in weeks and get measurable outcomes at the scale, budget and speed that they need to grow.',
      source: 'Rajendra Prasad, Accenture',
      sourceUrl: 'https://www.googlecloudpresscorner.com/2026-07-07-Accenture-Edge-and-Google-Cloud-Bring-Scalable-Agentic-AI-Solutions-to-Mid-Market-Companies'
    },
    googleDirectSector: {
      text: 'directly to this sector.',
      source: 'Kevin Ichhpurani, Google Cloud',
      sourceUrl: 'https://www.googlecloudpresscorner.com/2026-07-07-Accenture-Edge-and-Google-Cloud-Bring-Scalable-Agentic-AI-Solutions-to-Mid-Market-Companies'
    },
    langchainModelPart: {
      text: 'model choice is only one part of improving agent performance.',
      source: 'LangChain',
      sourceUrl: 'https://www.langchain.com/blog/langchain-and-nvidia-launch-the-nemoclaw-deep-agents-blueprint'
    },
    nvidiaNetworkDefault: {
      text: 'Network access is denied by default.',
      source: 'NVIDIA',
      sourceUrl: 'https://build.nvidia.com/nvidia/nemoclaw-for-langchain-deep-agents-code/architecture'
    },
    barracudaMspScale: {
      text: 'fail to meet the needs of MSPs that must scale to securely manage millions of identities across thousands of customer environments',
      source: 'Barracuda Networks',
      sourceUrl: 'https://www.barracuda.com/company/news/2026/barracuda-acquires-evo-security-complete-identity-resilience'
    },
    evoMspOperations: {
      text: 'designed from day one for MSP operations',
      source: 'Evo Security',
      sourceUrl: 'https://www.evosecurity.com/blog/barracuda-acquires-evo-security'
    },
    akamaiControlsCannotSee: { text: 'cannot see how employees are interacting with AI tools', source: 'Mani Sundaram, Akamai', sourceUrl: 'https://www.akamai.com/newsroom/press-release/akamai-technologies-announces-intent-to-acquire-layerx-advancing-its-workforce-security-strategy-with-ai-usage-control' },
    layerxDefiningChallenge: { text: 'one of the defining challenges in enterprise security', source: 'Or Eshed, LayerX', sourceUrl: 'https://www.akamai.com/newsroom/press-release/akamai-technologies-announces-intent-to-acquire-layerx-advancing-its-workforce-security-strategy-with-ai-usage-control' },
    wbdPlanAcrossBoth: { text: 'the fluidity to plan, package, and optimize across both', source: 'Dr. Nage Sethu, Warner Bros. Discovery', sourceUrl: 'https://press.aboutamazon.com/aws/2026/7/warner-bros-discovery-announces-agentic-ai-powered-advertising-technology-built-on-aws-its-preferred-cloud-provider' },
    awsBetterOutcomes: { text: 'better outcomes for brands and viewers alike', source: 'Samira Panah Bakhtiar, AWS', sourceUrl: 'https://press.aboutamazon.com/aws/2026/7/warner-bros-discovery-announces-agentic-ai-powered-advertising-technology-built-on-aws-its-preferred-cloud-provider' },
    presidioDoneExperimenting: { text: 'done experimenting with AI', source: 'Bob Cagnazzi, Presidio', sourceUrl: 'https://www.globenewswire.com/news-release/2026/07/09/3325086/0/en/Presidio-Addresses-AI-Value-Paradox-with-New-Investments-Dedicated-AI-Consulting-Group-AI-Blueprint-and-Innovation-Lab.html' },
    presidioOperatingRedesign: { text: 'an operating model redesign, not a technology project', source: 'Rob Kim, Presidio', sourceUrl: 'https://www.globenewswire.com/news-release/2026/07/09/3325086/0/en/Presidio-Addresses-AI-Value-Paradox-with-New-Investments-Dedicated-AI-Consulting-Group-AI-Blueprint-and-Innovation-Lab.html' },
    rackspaceExpediteStrategy: { text: 'expedite our AI Enterprise strategy', source: 'Gajen Kandiah, Rackspace Technology', sourceUrl: 'https://www.globenewswire.com/news-release/2026/07/09/3324723/0/en/Rackspace-Technology-Announces-Plans-to-Accelerate-Enterprise-AI-Growth-Vector-Provides-Preliminary-2Q26-Results-and-Updates-FY26-Outlook.html' },
    apolloNextPhase: { text: 'the right steps to fund its next phase of growth', source: 'Aaron Sobel, Apollo Global Management', sourceUrl: 'https://www.globenewswire.com/news-release/2026/07/09/3324723/0/en/Rackspace-Technology-Announces-Plans-to-Accelerate-Enterprise-AI-Growth-Vector-Provides-Preliminary-2Q26-Results-and-Updates-FY26-Outlook.html' },
    microsoftEmbeddingEngineers: {
      text: 'embedding our engineering experts alongside customers',
      source: 'Microsoft employee note',
      sourceUrl: 'https://blogs.microsoft.com/blog/2026/07/06/the-latest-in-our-company-transformation/'
    },
    microsoftFrontierSkills: {
      text: 'deep industry knowledge, change management and continuous improvement experience and enterprise-grade AI engineering expertise',
      source: 'Microsoft Frontier Company',
      sourceUrl: 'https://news.microsoft.com/signal/?link_id=714&threads='
    },
    swissWorkflowRedesign: {
      text: 'the ones willing to redesign how work itself is organized.',
      source: 'Microsoft Source EMEA',
      sourceUrl: 'https://news.microsoft.com/source/emea/2026/07/swiss-ai-users-outperform-global-peers-on-productivity/'
    },
    swissHumanJudgment: {
      text: 'AI can accelerate execution, but human judgment remains critical.',
      source: 'Catrin Hinkel, Microsoft Switzerland',
      sourceUrl: 'https://news.microsoft.com/source/emea/2026/07/swiss-ai-users-outperform-global-peers-on-productivity/'
    },
    crusoeManagedOwnership: {
      text: "You shouldn't have to choose between a managed experience and ownership of your model.",
      source: 'Erwan Menard, Crusoe Cloud',
      sourceUrl: 'https://www.globenewswire.com/news-release/2026/07/07/3323398/0/en/Crusoe-Launches-Serverless-Fine-Tuning-and-Self-Serve-Inference-Deployments-Accelerating-Open-Model-Development-From-Experiment-to-Production.html'
    },
    stackOneLatencyCost: {
      text: 'optimize the latency and cost of our AI agents as we scale our infrastructure',
      source: 'StackOne AI researchers',
      sourceUrl: 'https://www.globenewswire.com/news-release/2026/07/07/3323398/0/en/Crusoe-Launches-Serverless-Fine-Tuning-and-Self-Serve-Inference-Deployments-Accelerating-Open-Model-Development-From-Experiment-to-Production.html'
    },
    lumenSimplerNetworks: {
      text: 'make complex environments simpler for customers',
      source: 'Kate Johnson, Lumen CEO',
      sourceUrl: 'https://ir.lumen.com/news/news-details/2026/Lumen-Completes-Alkira-Acquisition-Accelerating-Its-Unified-Digital-Platform-for-AI-Era-Networking/default.aspx'
    },
    gartnerLumenLeadership: {
      text: 'strengthens its ability to extend its leadership into enterprise AI WAN and connectivity services',
      source: 'Gartner, cited by Lumen',
      sourceUrl: 'https://ir.lumen.com/news/news-details/2026/Lumen-Completes-Alkira-Acquisition-Accelerating-Its-Unified-Digital-Platform-for-AI-Era-Networking/default.aspx'
    },
    meerkatWritesAtAllTimes: {
      text: 'all replicas can perform writes at all times',
      source: 'Cloudflare Blog',
      sourceUrl: 'https://blog.cloudflare.com/meerkat-introduction/'
    },
    meerkatNoTimeoutHalt: {
      text: 'progress is never halted due to a timeout',
      source: 'Cloudflare Blog',
      sourceUrl: 'https://blog.cloudflare.com/meerkat-introduction/'
    },
    cloudflareTrafficIsDifferent: {
      text: 'not all AI traffic is the same.',
      source: 'Cloudflare',
      sourceUrl: 'https://blog.cloudflare.com/content-independence-day-ai-options/'
    },
    cloudflareReadersRevenue: {
      text: 'keep the automated traffic that sends readers and revenue back to you',
      source: 'Cloudflare Docs',
      sourceUrl: 'https://developers.cloudflare.com/changelog/post/2026-07-01-ai-traffic-options/'
    },
    quepaxaNoTimeouts: {
      text: 'the first protocol offering state-of-the-art normal-case efficiency without depending on timeouts',
      source: 'QuePaxa paper',
      sourceUrl: 'https://bford.info/pub/os/quepaxa/quepaxa.pdf'
    },
    metaAlbertaPower: {
      text: 'help power our AI innovations and core products',
      source: 'Meta Newsroom',
      sourceUrl: 'https://about.fb.com/news/2026/07/breaking-ground-on-metas-first-data-center-in-canada/'
    },
    albertaMostAttractive: {
      text: 'the most attractive place to build artificial intelligence (AI) data centres in North America.',
      source: 'Alberta AI Data Centres Strategy',
      sourceUrl: 'https://www.alberta.ca/artificial-intelligence-data-centres-strategy'
    },
    albertaBringYourOwnPower: {
      text: 'large AI data centres have to bring their own power, pay for the infrastructure they need and meet strict water rules',
      source: 'Government of Alberta',
      sourceUrl: 'https://www.alberta.ca/release.cfm?xID=964679A5BC522-A153-A52F-1F8CC3D418C55411'
    },
    metaInfiniteTeam: {
      text: 'as if they had an infinite team behind them',
      source: 'Meta Business Agent',
      sourceUrl: 'https://about.fb.com/news/2026/06/meta-business-agent/'
    },
    metaBrandVoice24_7: {
      text: 'It handles customer conversations 24/7 in your brand voice.',
      source: 'Meta Business Agent',
      sourceUrl: 'https://metabusinessai.com/'
    },
    museCreativePartner: {
      text: 'the creative partner that knows your world',
      source: 'Meta Newsroom',
      sourceUrl: 'https://about.fb.com/news/2026/07/introducing-muse-image-meta-ai/'
    },
    museSubscriptionPlans: {
      text: "for people who want to create even more, it's available as part of Meta's subscription plans.",
      source: 'Meta Newsroom',
      sourceUrl: 'https://about.fb.com/news/2026/07/introducing-muse-image-meta-ai/'
    },
    metaHundredsSystems: {
      text: 'connect to a growing suite of hundreds of systems like Shopify, Zendesk, and Shopee',
      source: 'Meta Business Agent',
      sourceUrl: 'https://about.fb.com/news/2026/06/meta-business-agent/'
    },
    microsoftOutcomes: {
      text: 'measurable business outcomes',
      source: 'Microsoft Frontier Company',
      sourceUrl: 'https://blogs.microsoft.com/blog/2026/07/02/microsoft-frontier-company-ai-engineering-that-amplifies-and-protects-your-intelligence/'
    },
    microsoftModelChoice: {
      text: "Customers shouldn't be locked into a single model any more than they should be locked into a single technology vendor.",
      source: 'Microsoft Frontier Company',
      sourceUrl: 'https://blogs.microsoft.com/blog/2026/07/02/microsoft-frontier-company-ai-engineering-that-amplifies-and-protects-your-intelligence/'
    },
    sapDataContext: {
      text: 'Enterprise AI doesn’t stall because the models aren’t good enough; it stalls because the data isn’t ready for AI agents.',
      source: 'SAP News',
      sourceUrl: 'https://news.sap.com/2026/05/sap-to-acquire-dremio-unify-sap-and-non-sap-data-power-agentic-ai/'
    },
    dremioOpenPlatform: {
      text: 'one open platform where agents reason over all enterprise data, decide, and act',
      source: 'Dremio',
      sourceUrl: 'https://www.dremio.com/blog/sap-intends-to-acquire-dremio/'
    },
    ibmRackFit: {
      text: 'reclaim space, improve energy efficiency',
      source: 'IBM Newsroom',
      sourceUrl: 'https://newsroom.ibm.com/z17-linuxone-single-frame-and-rack-mount'
    },
    linuxoneCostAccess: {
      text: 'access advanced technologies at cost-effective prices',
      source: 'University College London',
      sourceUrl: 'https://newsroom.ibm.com/z17-linuxone-single-frame-and-rack-mount'
    },
    ibmBobBetterAssistant: {
      text: 'The bar for enterprise AI is no longer a better coding assistant.',
      source: 'IBM Newsroom',
      sourceUrl: 'https://newsroom.ibm.com/2026-07-09-ibm-advances-enterprise-ai-software-development-with-multi-agent-capabilities-and-specialized-modernization-workflows'
    },
    ibmBobWorkflowsBackbone: {
      text: 'AI is good at open-ended problem-solving and bad at doing the same thing twice.',
      source: 'IBM Bob Blog',
      sourceUrl: 'https://bob.ibm.com/blog/bob-v2-release-announcement/'
    },
    gitlabBottleneckReview: {
      text: '85% agree AI has shifted the bottleneck from writing code to reviewing and validating it',
      source: 'GitLab',
      sourceUrl: 'https://about.gitlab.com/press/releases/2026-06-23-gitlab-research-reveals-organizations-are-generating-ai-code-faster-than-they-can-control-it/'
    },
    jackHenryAccelerateRpg: {
      text: 'our developers are able to accelerate RPG development workflows, improve code quality, and gain deeper insights into decades of accumulated system knowledge',
      source: 'IBM Newsroom',
      sourceUrl: 'https://newsroom.ibm.com/2026-07-09-ibm-advances-enterprise-ai-software-development-with-multi-agent-capabilities-and-specialized-modernization-workflows'
    },
    openaiWorkflowAction: {
      text: 'ChatGPT Work is an agent that can take action across your apps and files, stay with a project for hours if needed, and turn a goal into finished work.',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/index/chatgpt-for-your-most-ambitious-work/'
    },
    openaiLongerTasks: {
      text: 'ChatGPT Work is an agent for longer, more involved tasks.',
      source: 'OpenAI Help Center',
      sourceUrl: 'https://help.openai.com/en/articles/6825453-chatgpt-release-notes'
    },
    ibmDaybreakMachineSpeed: {
      text: 'Attackers are already using AI to probe, exploit, and scale threats at machine speed. Defenders need the same advantage, with the security and control enterprises require.',
      source: 'IBM Newsroom',
      sourceUrl: 'https://newsroom.ibm.com/2026-06-22-ibm-and-openai-bring-frontier-ai-to-cyber-defense-helping-enterprises-keep-pace-with-machine-speed-threats'
    },
    openaiTrustedCyberDefense: {
      text: 'Work with OpenAI to bring trusted, AI-powered cyber defense to more organizations through your products, services, and expertise.',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/daybreak/'
    },
    openaiPartnerSolutions: {
      text: 'build, sell, and deliver AI solutions with OpenAI.',
      source: 'OpenAI Partner Network',
      sourceUrl: 'https://openai.com/index/introducing-openai-partner-network/'
    },
    openaiDeployEveryday: {
      text: 'build and deploy AI systems they can rely on every day',
      source: 'OpenAI Deployment Company',
      sourceUrl: 'https://openai.com/index/openai-launches-the-deployment-company/'
    },
    northslopeAllFdes: {
      text: 'At Northslope we are all Forward Deployed Engineers.',
      source: 'Northslope',
      sourceUrl: 'https://www.northslope.com/'
    },
    huangInfra: {
      text: 'We are now a few hundred billion dollars into it.',
      source: 'South China Morning Post',
      sourceUrl: 'https://www.scmp.com/tech/tech-war/article/3340709/watch-nvidia-ceo-jensen-huang-speak-davos'
    },
    nadellaWater: {
      text: 'In fact, the daily water usage over the course of an entire year is roughly equivalent to what a single restaurant would use.',
      source: 'Windows Central',
      sourceUrl: 'https://www.windowscentral.com/microsoft/satya-nadella-microsofts-ai-data-center-water-cooling-a-single-restaurant'
    },
    yaminiDisconnection: {
      text: 'Companies are struggling with unprecedented disconnection from their customers and each other.',
      source: 'HubSpot',
      sourceUrl: 'https://www.hubspot.com/web-guide/customer-connection-blueprint/future'
    },
    dharmeshProblems: {
      text: 'Customers are usually very good at identifying their problems, not so much the solutions.',
      source: 'HubSpot',
      sourceUrl: 'https://blog.hubspot.com/service/customer-success-quotes'
    },
    oracleTailorSystems: {
      text: 'more ways to tailor AI systems to their specific workloads, users, and governance needs',
      source: 'Michelle Meng, Oracle AI & Data Science Blog',
      sourceUrl: 'https://blogs.oracle.com/ai-and-datascience/whats-new-in-ai-july-2026'
    },
    oraclePrivateInternet: {
      text: 'without routing traffic over the public internet',
      source: 'Oracle Documentation',
      sourceUrl: 'https://docs.oracle.com/en-us/iaas/releasenotes/generative-ai/private-endpoint-imported-models.htm'
    },
    oracleGuardrailControl: {
      text: 'more control over guardrail behavior in production',
      source: 'Oracle Documentation',
      sourceUrl: 'https://docs.oracle.com/en-us/iaas/releasenotes/generative-ai/ai-guardrails-versions.htm'
    },
    ellisonImportant: {
      text: 'Is this the most important new computer technology ever? Probably.',
      source: 'Oracle',
      sourceUrl: 'https://blogs.oracle.com/connect/larry-ellison-oracle-shape-future-healthcare'
    },
    ellisonProductive: {
      text: 'We proved to ourselves that we could be much more productive.',
      source: 'Oracle',
      sourceUrl: 'https://blogs.oracle.com/connect/larry-ellison-commits-oracle-to-healthcare-big-challenges'
    },
    muskFuture: {
      text: "You want to wake up in the morning and think the future is going to be great - and that's what being a spacefaring civilization is all about.",
      source: 'SpaceX',
      sourceUrl: 'https://www.spacex.com/mission'
    },
    costcoValue: {
      text: 'Costco Gas Stations offer consistently low, member-exclusive prices.',
      source: 'Costco',
      sourceUrl: 'https://www.costco.com/f/-/my-life-fuel-costco-gas-stations'
    },
    costcoOperating: {
      text: 'Keep costs down and pass the savings on to our members',
      source: 'Fox Business',
      sourceUrl: 'https://www.foxbusiness.com/retail/history-costco'
    },
    rackhamTrust: {
      text: 'Trust is what makes business happen',
      source: 'Trusted Advisor',
      sourceUrl: 'https://trustedadvisor.com/trustmatters/neil-rackham-on-trust-in-professional-selling-trust-quotes-5'
    },
    ibmMemory: {
      text: 'Short-term memory enables an AI agent to remember recent inputs',
      source: 'IBM',
      sourceUrl: 'https://www.ibm.com/think/topics/ai-agent-memory'
    },
    ibmCapexReprioritization: {
      text: 'We did not anticipate the magnitude of the capex reprioritization.',
      source: 'Arvind Krishna, IBM investor letter',
      sourceUrl: 'https://newsroom.ibm.com/2026-07-14-Arvind-Krishnas-Letter-to-IBM-Investors'
    },
    ibmFaltered: {
      text: 'this quarter we faltered',
      source: 'Arvind Krishna, quoted by AP News',
      sourceUrl: 'https://apnews.com/article/ibm-q2-2f28030dd13c572ad21a512da77d96cd'
    },
    lightwellStructuralShift: {
      text: 'fundamental structural shift',
      source: 'Red Hat',
      sourceUrl: 'https://newsroom.ibm.com/2026-07-08-ibm-and-red-hat-expand-lightwell-with-new-commercial-offerings-to-build-the-trust-infrastructure-for-ai-era-open-source'
    },
    lightwellNoDisruption: {
      text: 'certified fixes they can pull straight into the systems they already run, with no retooling or disruption',
      source: 'IBM',
      sourceUrl: 'https://newsroom.ibm.com/2026-07-08-ibm-and-red-hat-expand-lightwell-with-new-commercial-offerings-to-build-the-trust-infrastructure-for-ai-era-open-source'
    },
    lightwellCertifiedFixes: {
      text: 'certified fixes they can pull straight into the systems they already run, with no retooling or disruption',
      source: 'Rob Thomas, IBM',
      sourceUrl: 'https://newsroom.ibm.com/2026-07-08-ibm-and-red-hat-expand-lightwell-with-new-commercial-offerings-to-build-the-trust-infrastructure-for-ai-era-open-source'
    },
    lightwellThreatWindow: {
      text: 'the threat window shrinks from months to hours',
      source: 'Red Hat',
      sourceUrl: 'https://www.redhat.com/en/blog/securing-enterprise-software-fabric-blueprint-open-source'
    },
    googlePredictablePerformance: {
      text: 'more consistent and predictable performance',
      source: 'Google Ads Help',
      sourceUrl: 'https://support.google.com/google-ads/answer/17061251?hl=en'
    },
    googleNoAutoAdjust: {
      text: 'Google will not automatically adjust your bidding targets or budgets.',
      source: 'Google Ads Help',
      sourceUrl: 'https://support.google.com/google-ads/answer/17061251?hl=en'
    },
    databricksMemory: {
      text: 'memory scaling becomes a distinct and complementary axis',
      source: 'Databricks',
      sourceUrl: 'https://www.databricks.com/blog/memory-scaling-ai-agents'
    },
    reutersMemoryShortage: {
      text: 'An acute global shortage of memory chips is forcing artificial intelligence and consumer-electronics companies to fight for dwindling supplies',
      source: 'Reuters',
      sourceUrl: 'https://www.tbsnews.net/world/global-economy/ai-frenzy-driving-memory-chip-supply-crisis-1300721'
    },
    omdiaMemoryCosts: {
      text: 'In 1Q26, memory costs already accounted for nearly 60% of the total BOM cost in smartphones priced below $400',
      source: 'Omdia',
      sourceUrl: 'https://omdia.tech.informa.com/blogs/2026/july/global-smartphones-priced-below-400-dollars-will-decline-by-22percent-as-memory-costs-soar'
    },
    netflixDynamic: {
      text: 'The entertainment business remains extraordinarily dynamic and competitive.',
      source: 'Netflix',
      sourceUrl: 'https://ir.netflix.net/files/doc_financials/2026/q1/FINAL-Q1-26-Shareholder-Letter.pdf'
    },
    openaiComputePowered: {
      text: 'The world is moving to a compute-powered economy.',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/index/openai-broadcom-jalapeno-inference-chip/'
    },
    gpt56MoreIntelligence: {
      text: 'more intelligence from every token',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/index/gpt-5-6/'
    },
    microsoftMeasuredOutcomes: {
      text: 'measurable business outcomes',
      source: 'Microsoft',
      sourceUrl: 'https://blogs.microsoft.com/blog/2026/07/02/microsoft-frontier-company-ai-engineering-that-amplifies-and-protects-your-intelligence/'
    },
    microsoftMoreUseful: {
      text: 'more useful work from every token',
      source: 'Microsoft 365 Copilot Blog',
      sourceUrl: 'https://techcommunity.microsoft.com/blog/microsoft365copilotblog/available-today-openai%E2%80%99s-gpt-5-6-in-microsoft-365-copilot/4533152'
    },
    microsoftModelChoice: {
      text: "Customers shouldn't be locked into a single model any more than they should be locked into a single technology vendor.",
      source: 'Microsoft',
      sourceUrl: 'https://blogs.microsoft.com/blog/2026/07/02/microsoft-frontier-company-ai-engineering-that-amplifies-and-protects-your-intelligence/'
    },
    broadcomRoadmap: {
      text: 'This is just the beginning of a multi-generation roadmap.',
      source: 'Broadcom',
      sourceUrl: 'https://investors.broadcom.com/news-releases/news-release-details/openai-and-broadcom-unveil-llm-optimized-intelligence-processor'
    },
    artHouseRally: {
      text: 'Our latest survey proves that audiences continue to rally around their local independent theaters.',
      source: 'Boxoffice Pro',
      sourceUrl: 'https://www.boxofficepro.com/art-house-convergence-releases-results-of-2026-national-audience-survey/'
    },
    cookUnavoidable: {
      text: 'price increases for some Apple products are unavoidable',
      source: 'Al Jazeera',
      sourceUrl: 'https://www.aljazeera.com/news/2026/6/18/apple-ceo-warns-price-rises-unavoidable-amid-ai-boom'
    },
    andrewElectricity: {
      text: 'AI is the new electricity.',
      source: 'Stanford Graduate School of Business',
      sourceUrl: 'https://www.gsb.stanford.edu/insights/andrew-ng-why-ai-new-electricity'
    },
    benioffAgentic: {
      text: 'Agentic AI is a new labor model, new productivity model, and a new economic model.',
      source: 'Salesforce',
      sourceUrl: 'https://www.salesforce.com/news/stories/agentic-ai-reshapes-workforce/'
    },
    bradCommunity: {
      text: 'Progress must go hand in hand with partnership.',
      source: 'Interesting Engineering',
      sourceUrl: 'https://interestingengineering.com/culture/microsoft-ai-infrastructure-water-power'
    },
    kurtzAgents: {
      text: "The humans get elevated into a role where they're now controlling a fleet of agents.",
      source: 'CRN',
      sourceUrl: 'https://www.crn.com/news/security/2025/george-kurtz-s-5-boldest-ai-statements-at-crowdstrike-fal-con-2025'
    },
    dellAIFirst: {
      text: 'machine intelligent systems will be the primary consumer of the world\'s IT computing power',
      source: 'CRN',
      sourceUrl: 'https://www.crn.com/news/channel-news/michael-dell-tech-built-for-ai-first-will-dominate-computing'
    },
    benioffTrust: {
      text: 'In a world of so much mistrust, being a trusted enterprise means making trust your highest value.',
      source: 'Salesforce',
      sourceUrl: 'https://www.salesforce.com/blog/how-to/build-brand-trust/'
    },
    spaceXTrillions: {
      text: 'to the Moon and Mars, energy production on the Moon and Mars, such future markets could be worth in the "trillions" of dollars',
      source: 'SpaceX S-1 filing',
      sourceUrl: 'https://content.spacex.com/cms-assets/FINAL_Documents%20and%20Updates/Project%20Apex%20-%20Australian%20Wrap%20and%20S-1%20-%20Final%20%28Lodgement%204%20June%202026%29%20-%20Compressed%20vF.pdf'
    },
    xboxNotHealthy: {
      text: 'Our business today is not healthy.',
      source: 'Xbox Wire',
      sourceUrl: 'https://news.xbox.com/en-us/2026/07/06/resetting-xbox/'
    },
    sonyCommunity: {
      text: 'The PlayStation community means everything to us',
      source: 'Sony Interactive Entertainment',
      sourceUrl: 'https://sonyinteractive.com/en/news/blog/difficult-news-about-our-workforce/'
    },
    whiteHouseConflict: {
      text: 'There are no conflicts of interest.',
      source: 'New York Magazine',
      sourceUrl: 'https://nymag.com/intelligencer/article/trump-made-more-money-2025-than-in-entire-first-term-usd-2-2-billion-crypto.html'
    },
    warrenCrypto: {
      text: 'brazen crypto corruption',
      source: 'New York Magazine',
      sourceUrl: 'https://nymag.com/intelligencer/article/trump-made-more-money-2025-than-in-entire-first-term-usd-2-2-billion-crypto.html'
    },
    hubspotMistake: {
      text: 'We made a mistake.',
      source: 'HubSpot Community',
      sourceUrl: 'https://community.hubspot.com/t/we-got-this-wrong-and-we-are-fixing-it/152063'
    },
    hubspotControl: {
      text: 'You control your data.',
      source: 'HubSpot Community',
      sourceUrl: 'https://community.hubspot.com/t/we-got-this-wrong-and-we-are-fixing-it/152063'
    },
    hubspotCommercialDataset: {
      text: "Enrichment data is provided by HubSpot's commercial dataset.",
      source: 'HubSpot Knowledge Base',
      sourceUrl: 'https://knowledge.hubspot.com/records/get-started-with-data-enrichment'
    },
    sonyMarathon: {
      text: 'Marathon remains an important part of our portfolio',
      source: 'GeekWire',
      sourceUrl: 'https://www.geekwire.com/2026/sony-cuts-significant-number-of-jobs-at-bungie-following-end-of-destiny-2-development/'
    },
    insiderSaleCaution: {
      text: 'Insider sells may not necessarily indicate a bearish view.',
      source: 'Benzinga',
      sourceUrl: 'https://www.benzinga.com/news/26/07/60335377/insider-unloading-hiroki-totoki-sells-4-73m-worth-sony-group-shares'
    },
    hbrCustomerChoice: {
      text: 'Competitive advantage is shifting from direct customer understanding to managing AI-shaped interactions.',
      source: 'Harvard Business Review',
      sourceUrl: 'https://hbr.org/2026/07/ai-is-changing-how-customers-choose-your-business'
    },
    googleSeoFoundation: {
      text: 'SEO best practices remain relevant and foundational to success with our generative AI features.',
      source: 'Google Search Central',
      sourceUrl: 'https://developers.google.com/search/blog/2026/05/a-new-resource-for-optimizing'
    },
    microsoftPricingPredictability: {
      text: 'greater pricing predictability',
      source: 'Microsoft Source',
      sourceUrl: 'https://news.microsoft.com/source/2026/07/08/microsoft-announces-moving-to-annual-local-currency-pricing-updates-for-commercial-cloud-services-every-january/'
    },
    microsoftPlanConfidence: {
      text: 'plan with confidence and invest in the technologies they need to grow and adapt',
      source: 'Microsoft Source',
      sourceUrl: 'https://news.microsoft.com/source/2026/07/08/microsoft-announces-moving-to-annual-local-currency-pricing-updates-for-commercial-cloud-services-every-january/'
    },
    microsoftBuildSystemRuns: {
      text: 'AI alone won’t change your business. The system running it will.',
      source: 'Microsoft Build 2026',
      sourceUrl: 'https://news.microsoft.com/build-2026/'
    },
    deutscheTelekomAInative: {
      text: 'Becoming AI-native is not about adding AI to the way we work today. It is about redesigning the work itself.',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/index/deutsche-telekom/'
    },
    deutscheTelekomPrivacyFirst: {
      text: 'simple, multilingual, and privacy-first AI experiences',
      source: 'OpenAI',
      sourceUrl: 'https://openai.com/index/deutsche-telekom-collaboration/'
    },
    cobalt50PercentBetter: {
      text: 'up to 50% better generational performance',
      source: 'Microsoft Azure Blog',
      sourceUrl: 'https://azure.microsoft.com/en-us/blog/new-azure-cobalt-200-vms-deliver-50-performance-improvement-fully-optimized-for-modern-agentic-ai-workloads/'
    },
    cobaltAgentsUnique: {
      text: 'agents are unique from traditional workloads',
      source: 'Microsoft Azure Blog',
      sourceUrl: 'https://azure.microsoft.com/en-us/blog/new-azure-cobalt-200-vms-deliver-50-performance-improvement-fully-optimized-for-modern-agentic-ai-workloads/'
    },
    restaurantWorldCup: {
      text: 'You can\'t top American restaurants for amazing food and fantastic places to gather.',
      source: 'Michelle Korsmo, National Restaurant Association',
      sourceUrl: 'https://www.goodmorningamerica.com/travel/story/fifa-world-cup-tourists-love-american-food-133921609'
    },
    fifaCustodian: {
      text: 'FIFA has forgotten that it is the custodian of the sport, not the owner.',
      source: 'Transparency International',
      sourceUrl: 'https://www.transparency.org/en/news/give-back-the-game-how-to-fix-fifa'
    }
  };
  function makeQuote(label, quote) {
    return {
      label,
      text: quote.text,
      source: quote.source,
      sourceUrl: quote.sourceUrl
    };
  }
  const INLINE_QUOTES = {
    post176: { after: 6, quotes: [makeQuote("Compliance view", { text: "That is the nearest real deadline for most organisations, and it is the one the deferral headlines have obscured.", source: "Regulation-AI.eu", sourceUrl: "https://www.regulation-ai.eu/en/omnibus" }), makeQuote("Commission view", { text: "machine-readable marks shall be embedded in synthetic content", source: "European Commission", sourceUrl: "https://digital-strategy.ec.europa.eu/en/policies/enforcement-ai-act" })] },
    post175: { after: 5, quotes: [makeQuote("Tech press view", { text: "Agents can run up large bills quickly, and Amazon Bedrock Gateway is AWS’s answer.", source: "tbreak", sourceUrl: "https://tbreak.com/aws-reinvent-2026-keynote-announcements-matt-garman" }), makeQuote("Builder view", { text: "The numbers come from AWS and its customers, so test with your own data before deciding", source: "AWS Builders, via dev.to", sourceUrl: "https://dev.to/aws-builders/aws-reinvent-2026-day-2-the-ceo-keynote-and-new-services-read-for-business-1bnb" })] },
    post174: { after: 6, quotes: [makeQuote("Regulator view", { text: "recognizing that logs may contain prompts and sensitive personal data about users or third parties", source: "Global Privacy Assembly", sourceUrl: "https://globalprivacyassembly.com/wp-content/uploads/2026/11/Resolution-on-Privacy-protective-Agentic-AI.pdf" }), makeQuote("Platform view", { text: "Agent permissions should reflect the actions the agent is authorized to perform, not the maximum access its platform supports.", source: "Microsoft Learn", sourceUrl: "https://learn.microsoft.com/en-us/azure/cloud-adoption-framework/ai-agents/architecture-governance" })] },
    post173: { after: 5, quotes: [makeQuote("Deliverability view", { text: "As AI increasingly finds and acts on information without subscribers needing to open or click, the traditional engagement signals mailbox providers rely on to assess sender reputation are becoming less reliable", source: "Guy Hanson, Validity, via MarTech", sourceUrl: "https://martech.org/email-marketing-faces-a-reckoning-with-ai-in-2027" }), makeQuote("Practitioner view", { text: "With AI and automation, brands can produce and send more emails than ever. But higher volumes don’t automatically translate into better reach", source: "Pierre Pignault, MailSoar, via MarTech", sourceUrl: "https://martech.org/email-marketing-faces-a-reckoning-with-ai-in-2027" })] },
    post172: { after: 6, quotes: [makeQuote("Retail press view", { text: "Bot traffic share reached 27% on Black Friday, led by Meta and Google.", source: "Chain Store Age", sourceUrl: "https://chainstoreage.com/black-friday-breaks-records-and-forecasts-online-spend" }), makeQuote("Marketing view", { text: "Existing analytics can misclassify AI-assisted purchases as search or direct traffic, concealing the contribution of conversational interfaces and agents.", source: "MarketingProfs", sourceUrl: "https://www.marketingprofs.com/opinions/2026/56258/ai-update-november-13-2026-ai-news-and-views-from-the-past-week" })] },
    post171: { after: 5, quotes: [makeQuote("Retail press view", { text: "AI site traffic converted 68% better than non-AI traffic on Black Friday", source: "Chain Store Age", sourceUrl: "https://chainstoreage.com/black-friday-breaks-records-and-forecasts-online-spend" }), makeQuote("Skeptic view", { text: "The conversion data comes with limits.", source: "CMSWire", sourceUrl: "https://www.cmswire.com/digital-experience/who-won-black-friday-conversions-ai-in-a-landslide" })] },
    post170: { after: 6, quotes: [makeQuote("SAP view", { text: "continuously reviews its organization to ensure it remains aligned with its strategy and customer needs.", source: "SAP, via TheStreet", sourceUrl: "https://www.thestreet.com/employment/sap-10000-job-cuts-ai-restructuring" }), makeQuote("Labor market view", { text: "Naming AI in a layoff announcement can win over investors while pushing current and prospective employees away.", source: "StockTitan", sourceUrl: "https://www.stocktitan.net/articles/layoffs-2026-tracker-companies-job-cuts-ai" })] },
    post169: { after: 5, quotes: [makeQuote("Google view", { text: "AI agents or similar access tools must use MCP to access Workspace data, rather than calling Workspace REST APIs directly.", source: "Google Workspace Updates", sourceUrl: "https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html" }), makeQuote("Developer view", { text: "Data your agent derives from Workspace, such as embeddings and memory indexes, can’t be kept longer than 30 days.", source: "Apidog", sourceUrl: "https://apidog.com/blog/google-workspace-api-terms-ai-agents" })] },
    post168: { after: 6, quotes: [makeQuote("Market view", { text: "Bhusri acknowledged that the company is still in the early stages of its AI consumption model", source: "MarketBeat", sourceUrl: "https://www.marketbeat.com/articles/software-stocks-are-being-sold-as-ai-casualtiesworkday-tests-the-theory" }), makeQuote("Analyst view", { text: "Management noted early signs of this model improving customer engagement and monetization, but cautioned that broader adoption will take time.", source: "StockStory, via TradingView", sourceUrl: "https://www.tradingview.com/news/stockstory:cf6fbf102094b:0-workday-q3-cy2026-deep-dive-ai-adoption-accelerates-core-u-s-business-faces-growth-headwinds" })] },
    post167: { after: 5, quotes: [makeQuote("CFO view", { text: "gross margin can fluctuate from quarter-to-quarter as we balance ongoing efficiency improvements with scaling AI usage", source: "Michelle Chang, Zoom CFO", sourceUrl: "https://www.theglobeandmail.com/investing/markets/stocks/ZM/pressreleases/8986869/zoom-zm-q3-2027-earnings-call-transcript" }), makeQuote("CEO view", { text: "the AI token cost for sure is up and up, right, given all the AI innovations", source: "Eric Yuan, Zoom CEO", sourceUrl: "https://www.theglobeandmail.com/investing/markets/stocks/ZM/pressreleases/8986869/zoom-zm-q3-2027-earnings-call-transcript" })] },
    post166: { after: 6, quotes: [makeQuote("Publisher view", { text: "AI search isn’t worth chasing yet.", source: "Search Engine Land", sourceUrl: "https://searchengineland.com/ai-search-traffic-by-industry-502977" }), makeQuote("Analytics view", { text: "AI referrals tell you how many people clicked through to your website.", source: "SE Ranking", sourceUrl: "https://visible.seranking.com/blog/ai-traffic-adoption-study" })] },
    post165: { after: 6, quotes: [makeQuote("Strategist view", { text: "I wouldn't view Anthropic's IPO as a verdict on AI, but the reception can give us another indication of investors' appetite for the AI theme after what's been a challenging few weeks", source: "Sam Grelck, Truist, via CBS News", sourceUrl: "https://www.cbsnews.com/news/anthropic-ipo-nasdaq-debut-claude-ai" }), makeQuote("Analyst view", { text: "I think it's a vote of confidence for the market relative to the tech trade", source: "Dan Ives, Wedbush, via CBS News", sourceUrl: "https://www.cbsnews.com/news/anthropic-ipo-nasdaq-debut-claude-ai" })] },
    post164: { after: 5, quotes: [makeQuote("Press view", { text: "The sale is a costly retreat for Intuit, which paid $12 billion for Mailchimp in 2021 in a push beyond its core tax and accounting businesses.", source: "CNBC", sourceUrl: "https://www.cnbc.com/2026/11/19/intuit-mailchimp-sale-bending-spoons.html" }), makeQuote("Company view", { text: "Until the deal closes in early 2027, Mailchimp remains a part of Intuit.", source: "Mailchimp", sourceUrl: "https://mailchimp.com/newsroom/intuit-mailchimp-bendingspoons" })] },
    post163: { after: 6, quotes: [makeQuote("Microsoft view", { text: "Agent 365 Business Analytics gives leaders a clear view of what their AI is costing and what it is delivering, from task success to hours assisted.", source: "Microsoft", sourceUrl: "https://news.microsoft.com/source/2026/11/17/microsoft-ignite-2026-empowering-human-ambition-intelligence-and-trust" }), makeQuote("Practitioner view", { text: "Several data protections are dated, not shipped.", source: "Power Platform Engineer", sourceUrl: "https://powerplatformengineer.com/microsoft-ignite-2026-announcements-guide" })] },
    post162: { after: 5, quotes: [makeQuote("HubSpot view", { text: "Every HubSpot seat comes with enough headless access to complete your everyday work from Claude or ChatGPT, at no additional cost.", source: "HubSpot", sourceUrl: "https://www.hubspot.com/company-news/pricing-headless" }), makeQuote("Industry view", { text: "HubSpot says activity in this new environment will consume Credits, but it hasn't announced when the environment will launch or what individual activities will cost.", source: "Subscription Insider", sourceUrl: "https://www.subscriptioninsider.com/blog/hubspot-draws-a-pricing-line-for-outside-ai-agents" })] },
    post161: { after: 6, quotes: [makeQuote("Company view", { text: "As the market matures and additional sources of capital become available, we are rigorously evaluating future investments, commitments, and guarantees", source: "Colette Kress, Nvidia CFO, via Yahoo Finance", sourceUrl: "https://finance.yahoo.com/technology/live/nvidia-earnings-live-nvidia-posts-q3-beat-board-says-it-will-not-reinstate-jensen-huang-as-ceo-221428433.html" }), makeQuote("Market view", { text: "The Bank of Nvidia needs a bigger vault.", source: "Jared Blikre, Yahoo Finance", sourceUrl: "https://finance.yahoo.com/technology/live/nvidia-earnings-live-nvidia-posts-q3-beat-board-says-it-will-not-reinstate-jensen-huang-as-ceo-221428433.html" })] },
    post160: { after: 6, quotes: [makeQuote("State view", { text: "The law is simple: Don’t do things that can hurt people without proper safeguards in place.", source: "Rob Bonta, California Attorney General", sourceUrl: "https://oag.ca.gov/news/press-releases/it%E2%80%99s-golden-state-not-wild-west-attorney-general-bonta-sues-openai-over" }), makeQuote("OpenAI view", { text: "appears to single out OpenAI over a challenge that's been identified by every major AI lab", source: "Drew Pusateri, OpenAI, via BBC", sourceUrl: "https://www.bbc.com/news/articles/c6wy4xv2mxglo" })] },
    post159: { after: 5, quotes: [makeQuote("OpenAI view", { text: "This gives businesses a new way to provide information to ChatGPT, helping people explore products and services using the most accurate and up-to-date details.", source: "OpenAI", sourceUrl: "https://openai.com/index/introducing-businesses-chatgpt" }), makeQuote("Practitioner view", { text: "OpenAI says claiming gives no guarantee of more visibility, and ads do not change ChatGPT's own answers.", source: "male-b", sourceUrl: "https://male-b.com/blog/claim-your-business-on-chatgpt" })] },
    post158: { after: 6, quotes: [makeQuote("Meta view", { text: "to improve compute cost efficiency by more than 10x over the next year, driven by better utilization of off-peak capacity, more efficient models, and inference optimization.", source: "Susan Li, Meta CFO, via 24/7 Wall St.", sourceUrl: "https://247wallst.com/investing/2026/11/12/meta-is-handing-its-ai-data-center-buildout-to-an-amazon-veteran" }), makeQuote("Skeptic view", { text: "Watch ROIC crash", source: "Michael Burry, via Tech Times", sourceUrl: "https://www.techtimes.com/articles/330538/20261112/meta-infrastructure-chief-santosh-janardhan-steps-down-aws-hire-dave-brown-takes-over-data-centers.htm" })] },
    post157: { after: 5, quotes: [makeQuote("HubSpot view", { text: "Chapter three is building the customer relationship harness that will enable millions to grow better.", source: "Brian Halligan, HubSpot", sourceUrl: "https://www.hubspot.com/company-news/leadership-transition" }), makeQuote("Outgoing CEO view", { text: "The headwinds we saw in Q2 continued and became more pronounced in Q3.", source: "Yamini Rangan, via CFO Dive", sourceUrl: "https://www.cfodive.com/news/hubspot-names-new-ceo-cfo-company-re-founding/874544" })] },
    post156: { after: 6, quotes: [makeQuote("Vendor view", { text: "Enterprises have become effective at deploying AI agents. Running them is the hard part", source: "Sanjeev Vohra, Genpact", sourceUrl: "https://www.prnewswire.com/news-releases/79-of-enterprises-report-ai-agents-in-production-but-only-15-have-fully-tied-ai-investment-to-pl-outcomes-302937385.html" }), makeQuote("Researcher view", { text: "Freed time is not freed capacity until someone owns where it goes", source: "Elena Christopher, Genpact, via Newsweek", sourceUrl: "https://www.newsweek.com/genpact-ai-study-autonomy-dividend-sanjeev-vohra-12683873" })] },
    post155: { after: 6, quotes: [makeQuote("Allstate view", { text: "We will be available to all personal agents.", source: "Tom Wilson, Allstate, via CIO Dive", sourceUrl: "https://www.ciodive.com/news/insurers-race-capture-value-agentic-ai/874047/" }), makeQuote("Manulife view", { text: "Becoming an AI-powered organization is key to improving experiences", source: "Phil Witherington, Manulife, via CIO Dive", sourceUrl: "https://www.ciodive.com/news/insurers-race-capture-value-agentic-ai/874047/" })] },
    post154: { after: 6, quotes: [makeQuote("Company view", { text: "Business growth capturing AI inference demand", source: "KDDI results presentation, via FourWeekMBA", sourceUrl: "https://fourweekmba.com/ai-kddi-says-60-of-new-data-center-orders-are-for-ai-inference/" }), makeQuote("Analyst caveat", { text: "The presentation does not say how the 60% is measured", source: "FourWeekMBA", sourceUrl: "https://fourweekmba.com/ai-kddi-says-60-of-new-data-center-orders-are-for-ai-inference/" })] },
    post153: { after: 6, quotes: [makeQuote("Government view", { text: "It should never be the case that there's an argument that someone didn't know the computer was loaded", source: "Tony Burke, Home Affairs Minister, via ABC News", sourceUrl: "https://www.abc.net.au/news/2026-11-10/openai-medicare-hack-government-loophole/107368330" }), makeQuote("Researcher view", { text: "These companies are incredibly wealthy and it’s almost impossible to fine them enough", source: "Toby Walsh, AI researcher, via The Guardian", sourceUrl: "https://www.theguardian.com/technology/2026/nov/10/australia-manadatory-reporting-openai-medicare-hack" })] },
    post152: { after: 5, quotes: [makeQuote("Company view", { text: "This is not driven by AI-related efficiencies", source: "Yamini Rangan, HubSpot, via Boston.com", sourceUrl: "https://www.boston.com/news/business/2026/10/06/hubspot-to-lay-off-660-employees/" }), makeQuote("Skeptic view", { text: "There are real incentives to engage in AI washing", source: "Uri Gal, University of Sydney Business School, via Reuters", sourceUrl: "https://www.reuters.com/business/world-at-work/australian-companies-face-ai-washing-claims-after-wave-job-cuts-offshoring-2026-11-11/" })] },
    post151: { after: 6, quotes: [makeQuote("Vendor view", { text: "Nobody should have to miss out on getting the most out of AI because they don’t know what the bill will be", source: "Jon Dick, HubSpot", sourceUrl: "https://www.hubspot.com/company-news/flexible-pricing" }), makeQuote("Press view", { text: "Consumption-based AI pricing introduces cost variability that traditional seat-based SaaS contracts never carried", source: "CMSWire", sourceUrl: "https://www.cmswire.com/digital-experience/hubspot-rolls-out-ai-spend-caps-flexible-billing/" })] },
    post149: { after: 7, quotes: [makeQuote('Meta view', { text: "They told us they're short on hours, not ideas.", source: 'Meta', sourceUrl: 'https://about.fb.com/news/2026/09/introducing-muse-small-business/' }), makeQuote('Analyst view', { text: "Meta's move raises the bar on what a standalone marketing platform must prove to justify its cost.", source: 'Jon Markman, Forbes', sourceUrl: 'https://www.forbes.com/sites/jonmarkman/2026/09/29/meta-hires-mongodbs-ceo-as-its-ai-push-takes-aim-at-hubspots-customers/' })] },
    post148: { after: 8, quotes: [makeQuote('Vendor view', { text: "they don't want to think about which AI tools to use, they just want outcomes", source: 'Duncan Lennox, HubSpot', sourceUrl: 'https://www.hubspot.com/company-news/fall-26-spotlight' }), makeQuote('Skeptic view', { text: "Right now, everything that's happening is 'let's bolt an AI solution onto some stack.'", source: 'Vasili Triant, UJET, via CX Today', sourceUrl: 'https://cxtoday.com/crm-complexity-contact-center-ai' })] },
    post147: { after: 7, quotes: [makeQuote('Vendor promise', { text: 'targeting is smarter from day one and you get true ROI analysis on your ChatGPT ads spend', source: 'HubSpot', sourceUrl: 'https://www.hubspot.com/company-news/hubspot-and-openai-deepen-partnership' }), makeQuote('Platform guardrail', { text: 'protecting the trust people place in ChatGPT remains our North Star', source: 'OpenAI', sourceUrl: 'https://openai.com/index/reimagining-advertising-with-ai/' })] },
    post146: { after: 6, quotes: [makeQuote('Use is not output', { text: 'The rapid adoption of generative AI by firms should therefore not be equated with immediate productivity transformation.', source: 'OpenAI enterprise usage working paper', sourceUrl: 'https://arxiv.org/html/2608.12236' }), makeQuote('Common work', { text: 'writing dominates, but users also rely on it for information retrieval, analysis, decision making and strategizing', source: 'Microsoft Research', sourceUrl: 'https://www.microsoft.com/en-us/research/publication/ai-in-the-enterprise-how-people-use-m365-copilot-chat/' })] },
    post145: { after: 5, quotes: [makeQuote('Correct, not running', { text: 'AI teams needed a way to know their agents were actually working correctly, not just running.', source: 'Jason Lopatecki, Arize', sourceUrl: 'https://ir.dynatrace.com/news-events/press-releases/detail/435/dynatrace-to-acquire-ai-observability-leader-arize' }), makeQuote('A green trace', { text: 'A trace showing “200 OK” doesn’t mean the answer was right.', source: 'Arize Phoenix documentation', sourceUrl: 'https://arize.com/docs/phoenix/tracing' })] },
    post144: { after: 5, quotes: [makeQuote('Hyundai view', { text: 'What matters is not the technology itself.', source: 'Eunsook Jin, Hyundai Motor Group', sourceUrl: 'https://www.hyundaimotorgroup.com/en/news/hyundai-motor-group-accelerates-ai-transformation-across-its-business-advancing-toward-the-physical-ai-era' }), makeQuote('Use-case test', { text: 'what are the use cases and where is the applicability?', source: 'Alex Panas via Associated Press', sourceUrl: 'https://apnews.com/article/ces-humanoid-robots-atlas-hyundai-boston-dynamics-8de7b2470c23f5f22441ad1ad7555136' })] },
    post143: { after: 5, quotes: [makeQuote('Demand signal', { text: 'Customers continue to signal a strong and sustainable demand environment.', source: 'Intel offering announcement', sourceUrl: 'https://www.intc.com/filings-reports/all-sec-filings/content/0001193125-26-341325/d82791dfwp.htm' }), makeQuote('Investor reading', { text: 'The capex increase not only signals confidence in cash flow upside and demand visibility from long-term agreements for products, but also confidence that Foundry customers are coming.', source: 'Melius Research via Reuters', sourceUrl: 'https://www.investing.com/news/stock-market-news/intel-rises-as-strong-forecasts-signal-ai-boost-for-turnaround-4811049' })] },
    post142: { after: 5, quotes: [makeQuote('Specialization', { text: 'General-purpose computing entered the mainstream by becoming easy to build, fast, and cheap.', source: 'Ljubisa Bajic, Taalas', sourceUrl: 'https://taalas.com/the-path-to-ubiquitous-ai/' }), makeQuote('AMD plan', { text: 'the right compute solutions for every AI workload', source: 'Vamsi Boppana, AMD', sourceUrl: 'https://ir.amd.com/news-events/press-releases/detail/1296/amd-acquires-taalas-to-advance-compute-solutions-for-rapidly-growing-ai-inference-market' })] },
    post141: { after: 5, quotes: [makeQuote('Buyer playbook', { text: 'The transformation is often deep, with some interventions potentially appearing drastic or involving controversial steps, such as workforce reductions.', source: 'Bending Spoons prospectus', sourceUrl: 'https://bendingspoons.com/documents/financials/2026/Bending%20Spoons%20Final%20Prospectus%20As%20Filed.pdf' }), makeQuote('Airtable vision', { text: 'Partnering with Bending Spoons gives us the resources and the long-term commitment Airtable needs to pursue that vision even more boldly.', source: 'Howie Liu, Airtable', sourceUrl: 'https://investors.bendingspoons.com/newsroom/bending-spoons-agrees-to-acquire-airtable' })] },
    post140: { after: 4, quotes: [makeQuote('Infrastructure claim', { text: 'In a world where humans and AI agents increasingly work side by side, Twilio is providing the infrastructure to power them both.', source: 'Khozema Shipchandler, Twilio', sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1447669/000144766926000088/twloq226ex991.htm' }), makeQuote('Customer measure', { text: 'We can see what\'s driving conversations so we can standardize what works, eliminate what doesn\'t and continuously improve outcomes at scale.', source: 'Aniketh Parmar, Centerfield', sourceUrl: 'https://www.twilio.com/en-us/press/releases/twilio-s-next-generation-platform--an-infrastructure-layer-for-e' })] },
    post139: { after: 4, quotes: [makeQuote('Context', { text: 'Organizations can hire intelligence by the token. Context is much harder for organizations to build. And it cannot be hired.', source: 'Mike Cannon-Brookes, Atlassian', sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1650372/000165037226000031/teamq42026shareholderlet.htm' }), makeQuote('Integration problem', { text: 'Every new data source requires its own custom implementation, making truly connected systems difficult to scale.', source: 'Anthropic', sourceUrl: 'https://www.anthropic.com/news/model-context-protocol' })] },
    post138: { after: 4, quotes: [makeQuote('Customer promise', { text: 'Scaling companies want real outcomes and predictable pricing when adopting AI.', source: 'Yamini Rangan, HubSpot', sourceUrl: 'https://ir.hubspot.com/news-releases/news-release-details/hubspot-reports-q2-2026-results' }), makeQuote('Filing risk', { text: 'Our consumption-based pricing strategies are novel and evolving.', source: 'HubSpot Q2 2026 Form 10-Q', sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1404655/000119312526335232/hubs-20260630.htm' })] },
    post137: { after: 4, quotes: [makeQuote('Backlog', { text: 'Strong order rates and a growing backlog reflect broadening momentum across all three of our primary segments.', source: 'Joe Creed, Caterpillar', sourceUrl: 'https://s25.q4cdn.com/358376879/files/doc_financials/2026/q2/2Q-2026-Earnings-Release-Final.pdf' }), makeQuote('Fuel', { text: 'Natural gas supply is critical as we forecast that U.S. liquefied natural gas exports expand and electricity demand rises through 2027, driven largely by increasing demand from large computing facilities, including data centers.', source: 'Tristan Abbey, U.S. EIA', sourceUrl: 'https://www.eia.gov/pressroom/releases/press582.php' })] },
    post136: { after: 5, quotes: [makeQuote('Data rights', { text: 'Their competitive advantage should never become the training data for future models.', source: 'Alex Karp, Palantir', sourceUrl: 'https://investors.palantir.com/news-details/2026/Palantir-Reports-Q2-2026-U-S--Comm-Revenue-Growth-of-149-YY-and-Revenue-Growth-of-93-YY-Raises-FY-2026-Revenue-Guidance-to-82-YY-Growth-and-U-S--Comm-Revenue-Guidance-to-134-YY-Crushing-Consensus-Expectations/' }), makeQuote('European demand', { text: 'demand for technological autonomy has never been stronger.', source: 'Silvano Sansoni, ChapsVision', sourceUrl: 'https://www.chapsvision.com/press-release/chapsvision-chosen-by-france-to-deploy-argonos-for-otdh-project/' })] },
    post135: { after: 5, quotes: [makeQuote('Trust goal', { text: 'people and businesses can understand and trust', source: 'Henna Virkkunen via Associated Press', sourceUrl: 'https://apnews.com/article/eu-ai-regulation-deepfakes-hacking-f4fcee1f9750e2b32cdf26ad73ee5ec2' }), makeQuote('Label risk', { text: 'If we have to label everything, the labelling of AI content will lose all meaning.', source: 'Boniface de Champris, CCIA Europe', sourceUrl: 'https://ccianet.org/news/2025/12/ai-acts-transparency-code-risks-user-fatigue-and-technical-deadlock-roundtable-concludes/' })] },
    post134: { after: 5, quotes: [makeQuote('Verification', { text: 'trusted, self-verifying AI workflows', source: 'Amit Gupta, Siemens EDA', sourceUrl: 'https://news.siemens.com/en-us/siemens-nvidia-dac-2026/' }), makeQuote('Tool layer', { text: 'AI agents need trusted tools to reason, act and verify their work.', source: 'Timothy Costa, NVIDIA', sourceUrl: 'https://news.siemens.com/en-us/siemens-nvidia-dac-2026/' })] },
    post133: { after: 4, quotes: [makeQuote('Outcome', { text: 'showing our value through provable outcomes.', source: 'Francis deSouza, Scale AI', sourceUrl: 'https://scale.com/blog/scale-appoints-new-ceo' }), makeQuote('Board view', { text: 'That\'s exactly what Scale needs.', source: 'Alexandr Wang, Scale AI', sourceUrl: 'https://scale.com/blog/scale-appoints-new-ceo' })] },
    post132: { after: 4, quotes: [makeQuote('Demand', { text: 'AWS is booming.', source: 'Andy Jassy, Amazon', sourceUrl: 'https://ir.aboutamazon.com/news-release/news-release-details/2026/Amazon-com-Announces-Second-Quarter-Results/default.aspx' }), makeQuote('Risk', { text: 'may not ultimately be worth it', source: 'Associated Press', sourceUrl: 'https://apnews.com/article/amazon-second-quarter-earnings-cloud-b4ce02b4666a35b8975823c5c22072ee' })] },
    post131: { after: 4, quotes: [makeQuote('Interface', { text: 'Voice is becoming a primary interface for how enterprises engage with customers and employees.', source: 'Raul Fernandez, DXC', sourceUrl: 'https://www.prnewswire.com/news-releases/dxc-and-elevenlabs-announce-strategic-partnership-to-scale-enterprise-ai-and-voice-innovation-302835490.html' }), makeQuote('Workflow', { text: 'mission-critical workflows', source: 'Ben Budde, ElevenLabs', sourceUrl: 'https://www.prnewswire.com/news-releases/dxc-and-elevenlabs-announce-strategic-partnership-to-scale-enterprise-ai-and-voice-innovation-302835490.html' })] },
    post130: { after: 4, quotes: [makeQuote('Outcome', { text: 'Security teams do not need more information. They need better outcomes.', source: 'Microsoft', sourceUrl: 'https://blogs.microsoft.com/blog/2026/07/27/rethinking-security-for-the-age-of-ai/' }), makeQuote('Competition', { text: 'an increasingly crowded field of AI cybersecurity solutions', source: 'TechCrunch', sourceUrl: 'https://techcrunch.com/2026/07/27/microsoft-launches-its-first-cyber-model-and-a-new-agentic-cybersecurity-system/' })] },
    post129: { after: 4, quotes: [makeQuote('Scale', { text: 'competitiveness depends not just on how effectively AI is utilized, but on how much intelligence we can produce.', source: 'Chey Tae-won, SK Group', sourceUrl: 'https://investor.nvidia.com/news/press-release-details/2026/SK-Group-and-NVIDIA-Expand-Strategic-Partnership-Across-AI-Factories-and-Next-Generation-Memory/default.aspx' }), makeQuote('Disclosure', { text: 'A lot of money, little to no details.', source: 'Tom’s Hardware', sourceUrl: 'https://www.tomshardware.com/tech-industry/artificial-intelligence/nvidia-and-sk-group-enter-usd500-billion-ai-partnership-plan-to-supercharge-ai-infrastructure-with-next-gen-memory-and-massive-ai-factories' })] },
    post128: { after: 4, quotes: [makeQuote('Customer reach', { text: 'Partnering with AMD gives us an incredible opportunity to bring that performance to even more customers.', source: 'Andrew Feldman, Cerebras', sourceUrl: 'https://ir.amd.com/news-events/press-releases/detail/1293/amd-and-cerebras-announce-industry-leading-ultra-low-latency-and-high-throughput-ai-inference-solution' }), makeQuote('Workload mix', { text: 'its growing diversity requires a more flexible approach', source: 'Lisa Su, AMD', sourceUrl: 'https://ir.amd.com/news-events/press-releases/detail/1293/amd-and-cerebras-announce-industry-leading-ultra-low-latency-and-high-throughput-ai-inference-solution' })] },
    post127: { after: 4, quotes: [makeQuote('Standing order', { text: 'You only have to set up tasks with Meta AI once.', source: 'Meta Newsroom', sourceUrl: 'https://about.fb.com/news/2026/07/meta-ai-muse-spark-doesnt-just-think-it-acts/' }), makeQuote('Earlier strategy', { text: 'focus on entertainment', source: 'Chris Cox via The Verge', sourceUrl: 'https://www.theverge.com/tech/970570/meta-ai-chatbot-productivity-update' })] },
    post126: { after: 4, quotes: [makeQuote('Inside the chamber', { text: 'in situ, molecular-level process control.', source: 'Atonarp ASTON product page', sourceUrl: 'https://atonarp.com/en/products/aston-impact/' }), makeQuote('Control loop', { text: 'advance real-time sensing and gas control', source: 'Prakash Murthy, Atonarp', sourceUrl: 'https://www.vatgroup.com/news/vat-media-release-on-acquisition-of-atonarp' })] },
    post125: { after: 4, quotes: [makeQuote('Local model', { text: 'Global technology, local people.', source: 'Herotel', sourceUrl: 'https://herotel.com/evry' }), makeQuote('Ground work', { text: 'partners with boots on the ground', source: 'Chris Weber, Amazon Leo', sourceUrl: 'https://www.aboutamazon.com/news/amazon-leo/amazon-leo-vanu-satellite-internet-connectivity-africa' })] },
    post124: { after: 4, quotes: [makeQuote('Legal control', { text: 'shielded from foreign extraterritorial laws', source: 'Catherine Jestin, Airbus', sourceUrl: 'https://www.scaleway.com/en/news/scaleway-secures-european-trusted-cloud-services-contract-with-airbus/' }), makeQuote('Long view', { text: 'trust, openness and long-term control', source: 'Damien Lucas, Scaleway', sourceUrl: 'https://www.scaleway.com/en/news/scaleway-secures-european-trusted-cloud-services-contract-with-airbus/' })] },
    post123: { after: 3, quotes: [makeQuote('Frontier', { text: 'The new frontier of intelligence.', source: 'Moonshot AI', sourceUrl: 'https://www.moonshot.ai/' }), makeQuote('Migration', { text: 'Please switch to a newer model as soon as possible.', source: 'Kimi API Platform', sourceUrl: 'https://platform.kimi.ai/docs/models' })] },
    post122: { after: 3, quotes: [makeQuote('Minutes', { text: 'In travel, every minute matters.', source: 'Gaery Undarsa, tiket.com', sourceUrl: 'https://www.tiket.com/en-id/stories/newsroom/tiketcom-luncurkan-halo-tiket' }), makeQuote('Impact', { text: 'create meaningful impact on the customer experience', source: 'Fiki Setiyono, Microsoft ASEAN', sourceUrl: 'https://news.microsoft.com/source/asia/2026/07/14/tiket-com-and-microsoft-bring-seamless-travel-services-to-life-with-ai/' })] },
    post121: { after: 3, quotes: [makeQuote('Force multiplier', { text: 'AI is a powerful force multiplier, but the judgment, relationships and accountability remain human, and that won’t change.', source: 'Steve Hasker, Thomson Reuters', sourceUrl: 'https://www.thomsonreuters.com/en-us/posts/technology/future-of-professionals-2026/' }), makeQuote('Capacity', { text: 'As customer expectations across legal, tax, and regulatory workflows evolve, we are focusing our capacity where it matters most to customers.', source: 'Thomson Reuters spokesperson via Reuters', sourceUrl: 'https://www.channelnewsasia.com/business/thomson-reuters-cut-small-number-engineering-jobs-6251961' })] },
    post120: { after: 4, quotes: [makeQuote('Deploy', { text: 'faster to deploy, more resilient and ready for the scale of AI', source: 'Cliff Henson, Microsoft', sourceUrl: 'https://news.microsoft.com/source/2026/07/15/3m-and-microsoft-announce-strategic-partnership-to-advance-ai-data-center-infrastructure-and-enterprise-transformation/' }), makeQuote('Teams', { text: 'accelerate growth, improve customer experiences and help our teams work more effectively', source: 'Jon Van Wyck, 3M', sourceUrl: 'https://news.3m.com/2026-07-15-3M-and-Microsoft-announce-strategic-partnership-to-advance-AI-data-center-infrastructure-and-enterprise-transformation' })] },
    post119: { after: 3, quotes: [makeQuote('Lead time', { text: 'it takes more than five years to develop the technology and product, prepare the capacity, and ramp it up to high-volume production.', source: 'TSMC Q2 2026 transcript', sourceUrl: 'https://investor.tsmc.com/english/encrypt/files/encrypt_file/reports/2026-07/547d1696765e05ce3adb81c108ce1c8c1682b80c/TSMC%202Q26%20Transcript.pdf' }), makeQuote('Scale', { text: 'largest foreign direct investment in U.S. history', source: 'NIST', sourceUrl: 'https://www.nist.gov/news-events/news/2026/07/trump-administration-secures-additional-100-billion-us-semiconductor' })] },
    post118: { after: 3, quotes: [makeQuote('Automation', { text: 'Keep customers informed automatically', source: 'Amazon Connect Customer product page', sourceUrl: 'https://aws.amazon.com/products/connect/customer/outbound/' }), makeQuote('Boundary', { text: 'No other combinations are supported.', source: 'AWS docs', sourceUrl: 'https://docs.aws.amazon.com/connect/latest/adminguide/regions.html' })] },
    post117: { after: 4, quotes: [makeQuote('Better outcomes', { text: 'fundamentally rethink how AI can deliver better outcomes.', source: 'Prakash Arunkundrum, HP', sourceUrl: 'https://www.hp.com/us-en/newsroom/press-releases/2026/open-ai-partnership.html' }), makeQuote('Operating layer', { text: 'AI becomes an operating layer.', source: 'Denise Dresser, OpenAI', sourceUrl: 'https://openai.com/index/hp-frontier-partnership/' })] },
    post116: { after: 3, quotes: [makeQuote('Deadline', { text: 'work better for users and worse for cyberattackers.', source: 'Microsoft Security Blog', sourceUrl: 'https://www.microsoft.com/en-us/security/blog/2026/07/13/microsoft-entra-id-security-updates-passkeys-are-the-default-authentication-method-in-entra-id/' }), makeQuote('Exception', { text: 'legitimate business, regulatory, or technical need.', source: 'Microsoft Learn', sourceUrl: 'https://learn.microsoft.com/en-us/entra/identity/authentication/concept-sms-voice-retirement' })] },
    post115: { after: 3, quotes: [makeQuote('Position', { text: 'the AWS business and team has never been in a stronger position', source: 'Matt Garman, Amazon', sourceUrl: 'https://www.aboutamazon.com/news/company-news/aws-dave-treadwell-replaces-dave-brown-compute-ml-services' }), makeQuote('Exit', { text: 'I’ll be cheering you all on from the sidelines.', source: 'Dave Brown, AWS via GeekWire', sourceUrl: 'https://www.geekwire.com/2026/aws-ec2-and-ai-leader-dave-brown-to-exit-replaced-by-amazon-exec-and-microsoft-vet-dave-treadwell/' })] },
    post114: { after: 3, quotes: [makeQuote('Truth', { text: 'what happens in store connects seamlessly to ecommerce in real time', source: 'David McIntosh, Instacart', sourceUrl: 'https://investors.instacart.com/news-releases/news-release-details/instacart-acquires-arpalus-advance-real-time-shelf-intelligence' }), makeQuote('Shelf data', { text: 'collect, measure and analyze important data from physical shelves in real-time', source: 'Arpalus', sourceUrl: 'https://www.arpalus.com/' })] },
    post113: { after: 3, quotes: [makeQuote('Demand', { text: 'Enterprise demand for Claude is significantly outpacing any single delivery model.', source: 'Krishna Rao, Anthropic', sourceUrl: 'https://www.anthropic.com/news/enterprise-ai-services-company' }), makeQuote('Scale', { text: 'It\'s pretty easy to imagine this as a trillion-dollar company someday if we execute well.', source: 'Chris Taylor, Ode via TechCrunch', sourceUrl: 'https://techcrunch.com/2026/07/15/anthropic-blackstone-bet-the-next-trillion-dollar-ai-business-is-implementation-not-models/' })] },
    post112: { after: 3, quotes: [makeQuote('Value', { text: 'differentiated industry solutions built with Gemini are helping customers realise business value faster', source: 'Shivir Chordia, Google Cloud via TechCircle', sourceUrl: 'https://www.techcircle.in/2026/07/16/tcs-google-cloud-open-gemini-experience-center-in-kolkata-to-boost-agentic-ai-adoption' }), makeQuote('Value', { text: 'translating AI and next-generation tech into real business value', source: 'Murali Ramanathan, TCS', sourceUrl: 'https://www.tcs.com/who-we-are/newsroom/press-release/tcs-google-cloud-launch-gemini-experience-center-kolkata' })] },
    post111: { after: 3, quotes: [makeQuote('Proxy', { text: 'free speech infringements by proxy', source: 'Meta Oversight Board', sourceUrl: 'https://www.oversightboard.com/news/are-llms-stifling-political-speech-an-assessment-of-how-ai-models-protect-free-expression/' }), makeQuote('Power', { text: 'It learns from information environments that have already been shaped by institutions and power.', source: 'Hannah Waight via AP', sourceUrl: 'https://apnews.com/article/artificial-intelligence-chatbots-censorship-bias-free-speech-fed8fdbf90751c10fe77b77832e0ffba' })] },
    post110: { after: 3, quotes: [makeQuote('Factory', { text: 'Japan invented modern manufacturing.', source: 'Jensen Huang, NVIDIA', sourceUrl: 'https://nvidianews.nvidia.com/news/japan-government-industrial-leaders-and-nvidia-launch-the-worlds-first-national-ai-infrastructure' }), makeQuote('Pressure', { text: 'serious challenges, including ageing populations and labor shortages.', source: 'Yasuhiko Hashimoto, Kawasaki Heavy Industries', sourceUrl: 'https://global.kawasaki.com/en/corp/newsroom/news/detail/?f=20260716_2992' })] },
    post109: { after: 2, quotes: [makeQuote('Demand', { text: 'AI is reshaping our daily lives and semiconductor technology is the foundation for new capabilities and applications.', source: 'Dr. C.C. Wei, TSMC', sourceUrl: 'https://pr.tsmc.com/english/news/3210' }), makeQuote('Runway', { text: 'essential to support (its) long-term growth', source: 'William Li, Counterpoint Research via AP', sourceUrl: 'https://apnews.com/article/taiwan-tsmc-chipmaking-ai-arizona-fab-ba05b1b952257d371acb9d070e7914ff' })] },
    post108: { after: 4, quotes: [makeQuote('Deployment', { text: 'faster to deploy, more resilient and ready for the scale of AI', source: 'Cliff Henson, Microsoft', sourceUrl: 'https://news.microsoft.com/source/2026/07/15/3m-and-microsoft-announce-strategic-partnership-to-advance-ai-data-center-infrastructure-and-enterprise-transformation/' }), makeQuote('Operations', { text: 'accelerate growth, improve customer experiences and help our teams work more effectively', source: 'Jon Van Wyck, 3M', sourceUrl: 'https://news.3m.com/2026-07-15-3M-and-Microsoft-announce-strategic-partnership-to-advance-AI-data-center-infrastructure-and-enterprise-transformation' })] },
    post105: { after: 2, quotes: [makeQuote('Workspace', QUOTE_LIBRARY.openaiCodexWorkspaceReach), makeQuote('Threads', QUOTE_LIBRARY.workLouderLiveViewThreads)] },
    post107: { after: 2, quotes: [makeQuote('Slack', { text: 'Claude Tag is a new way for teams to work with Claude.', source: 'Anthropic', sourceUrl: 'https://www.anthropic.com/news/introducing-claude-tag' }), makeQuote('Teammate', { text: 'an “always-on Claude” that lives in Slack and acts as an AI teammate', source: 'TechCrunch', sourceUrl: 'https://techcrunch.com/2026/06/23/anthropics-claude-tag-is-learning-your-company-one-slack-message-at-a-time/' })] },
    post104: { after: 4, quotes: [makeQuote('Silicon', { text: 'to co-develop multiple generations of custom silicon, ensuring we have the compute foundation to deliver on our long-term AI ambitions.', source: 'Meta', sourceUrl: 'https://about.fb.com/news/2026/04/meta-partners-with-broadcom-to-co-develop-custom-ai-silicon/' }), makeQuote('Scale', { text: 'As we roll out more than 1GW of our custom silicon to start and then multiple gigawatts over time, this partnership will give us greater performance and efficiency for everything we\'re building.', source: 'Meta', sourceUrl: 'https://about.fb.com/news/2026/04/meta-partners-with-broadcom-to-co-develop-custom-ai-silicon/' })] },
    post103: { after: 5, quotes: [makeQuote('Launch', { text: 'a significant upgrade from Muse Spark', source: 'Meta AI', sourceUrl: 'https://ai.meta.com/blog/introducing-muse-spark-meta-model-api/' }), makeQuote('Pricing', { text: 'a strong agentic and coding model at a very low price', source: 'Mint', sourceUrl: 'https://www.livemint.com/technology/tech-news/mark-zuckerberg-returns-to-x-after-3-years-to-unveil-metas-muse-spark-1-1-ai-model-developer-api-11783622111314.html' })] },
    post102: { after: 3, quotes: [makeQuote('Disclosure', { text: 'we\'ll automatically add a disclosure to each ad\'s My Ad Center panel.', source: 'Google Ads Blog', sourceUrl: 'https://blog.google/products/ads-commerce/google-ads-ai-transparency-labels/' }), makeQuote('Feature', { text: 'Google is rolling out a new feature aimed at helping people understand when an ad they\'re seeing was made using AI technology.', source: 'TechCrunch', sourceUrl: 'https://techcrunch.com/2026/07/09/google-will-now-disclose-which-ads-are-made-with-ai/' })] },
    post101: { after: 4, quotes: [makeQuote('Sovereignty', { text: 'The convergence of AI-led demand, supply constraints and push for digital sovereignty presents a compelling opportunity for us to emerge as a full-stack AI technology solutions provider.', source: 'HCLTech', sourceUrl: 'https://www.hcltech.com/press-releases/hcltech-launches-full-stack-ai-offering-powered-new-ai-data-center-investment' }), makeQuote('Economics', { text: 'AI has fundamentally changed the economics of computing.', source: 'The Times of India', sourceUrl: 'https://timesofindia.indiatimes.com/business/india-business/hcltech-to-up-ai-game-invest-3500-crore-in-data-centres-of-up-to-50-mw/articleshow/132378824.cms' })] },
    post100: { after: 4, quotes: [makeQuote('Trade-off', { text: 'This removes the trade-off Indian organisations face: using frontier AI while meeting compliance obligations.', source: 'Google India Team', sourceUrl: 'https://blog.google/intl/en-in/company-news/deepening-our-commitment-to-indias-ai-ambition/' }), makeQuote('Scale', { text: 'If you can use the public cloud while keeping your data in-country, you get the benefits of scale.', source: 'Richard Seroter, chief evangelist at Google Cloud', sourceUrl: 'https://timesofindia.indiatimes.com/city/bengaluru/google-rolls-out-sovereign-ai-stack-for-indias-regulated-sectors/articleshow/132398161.cms' })] },
    post99: { after: 4, quotes: [makeQuote('Ready', { text: 'AI-ready isn’t infrastructure-ready.', source: 'Flexential State of AI Infrastructure Report', sourceUrl: 'https://www.flexential.com/resources/report/2026-state-ai-infrastructure' }), makeQuote('Foundation', { text: 'A 400 Gbps backbone gives them a foundation that matches the density and throughput their workloads require today.', source: 'Sam Rudek, Flexential COO', sourceUrl: 'https://www.prnewswire.com/news-releases/flexential-deploys-400-gbps-network-infrastructure-to-power-next-generation-connectivity-services-302824803.html' })] },
    post98: { after: 5, quotes: [makeQuote('Schools', { text: 'Last year, our teachers received a $10,000 bonus, this year that check was over $50,000.', source: 'Sheldon Jones, Richland Parish School District', sourceUrl: 'https://about.fb.com/news/2026/07/teachers-local-businesses-win-as-meta-expands-louisiana-data-center/' }), makeQuote('Grid', { text: 'Meta is going to be paying for grid maintenance and upgrade costs that our residential and small business customers won\'t have to pay', source: 'Phillip May, Entergy Louisiana', sourceUrl: 'https://www.entergy.com/news/statement-from-phillip-may-president-and-ceo-entergy-louisiana' })] },
    post97: { after: 4, quotes: [makeQuote('Capex', QUOTE_LIBRARY.ibmCapexReprioritization), makeQuote('Faltered', QUOTE_LIBRARY.ibmFaltered)] },
    post96: { after: 4, quotes: [makeQuote('Backbone', { text: 'the backbone of today’s digital economy', source: 'IBM', sourceUrl: 'https://www.redhat.com/en/about/press-releases/project-lightwell-secure-open-source' }), makeQuote('Together', { text: 'a mission best accomplished together', source: 'Red Hat', sourceUrl: 'https://www.redhat.com/en/blog/strengthening-open-source-supply-chain-red-hat-partners' })] },
    post94: { after: 3, quotes: [makeQuote('Control', { text: 'helps keep meetings focused, organized, and action-oriented', source: 'Microsoft Support', sourceUrl: 'https://support.microsoft.com/en-us/teams/copilot/facilitator-in-microsoft-teams-meetings' }), makeQuote('Meeting AI', { text: 'turn Meeting AI (Copilot, Facilitator, recap) on or off during live meetings', source: 'TechRadar', sourceUrl: 'https://www.techradar.com/pro/microsoft-makes-major-ai-u-turn-following-user-revolt-will-let-teams-users-turn-off-copilot-facilitator-and-recap' })] },
    post95: { after: 3, quotes: [makeQuote('Bottleneck', { text: 'Enterprise AI doesn’t stall because the models aren’t good enough; it stalls because the data isn’t ready for AI agents.', source: 'SAP News', sourceUrl: 'https://news.sap.com/2026/05/sap-to-acquire-dremio-unify-sap-and-non-sap-data-power-agentic-ai/' }), makeQuote('Platform', { text: 'the only Iceberg-native data platform built for agents and managed by agents', source: 'Dremio', sourceUrl: 'https://www.dremio.com/newsroom/sap-to-acquire-dremio-to-unify-sap-and-non-sap-data-to-power-agentic-ai/' })] },
    post92: { after: 2, quotes: [makeQuote('Workflow', QUOTE_LIBRARY.openaiWorkAppsFiles), makeQuote('Pricing', QUOTE_LIBRARY.willisonPricingTokens)] },
    post93: { after: 3, quotes: [makeQuote('Desktop', QUOTE_LIBRARY.awsWorkspacesScreen), makeQuote('Model', QUOTE_LIBRARY.anthropicMostAgentic)] },
    post91: { after: 5, quotes: [makeQuote('Bottleneck', QUOTE_LIBRARY.gitlabBottleneckReview), makeQuote('Repeat work', QUOTE_LIBRARY.ibmBobWorkflowsBackbone)] },
    post90: { after: 4, quotes: [makeQuote('Predictability', QUOTE_LIBRARY.microsoftPricingPredictability), makeQuote('Confidence', QUOTE_LIBRARY.microsoftPlanConfidence)] },
    post88: { after: 4, quotes: [makeQuote('Trust', QUOTE_LIBRARY.ukTrustFinancialSystem), makeQuote('Systemic risk', QUOTE_LIBRARY.ukMultipleFirmsOrMarkets)] },
    post89: { after: 4, quotes: [makeQuote('Tailor', QUOTE_LIBRARY.oracleTailorSystems), makeQuote('Private path', QUOTE_LIBRARY.oraclePrivateInternet)] },
    post87: { after: 4, quotes: [makeQuote('Certified fixes', QUOTE_LIBRARY.lightwellCertifiedFixes), makeQuote('Threat window', QUOTE_LIBRARY.lightwellThreatWindow)] },
    post86: { after: 4, quotes: [makeQuote('Power', QUOTE_LIBRARY.metaAlbertaPower), makeQuote('Strategy', QUOTE_LIBRARY.albertaMostAttractive)] },
    post85: { after: 4, quotes: [makeQuote('Workflow', QUOTE_LIBRARY.openaiWorkflowAction), makeQuote('Microsoft view', QUOTE_LIBRARY.microsoftMoreUseful)] },
    post84: { after: 4, quotes: [makeQuote('Weeks to outcomes', QUOTE_LIBRARY.accentureWeeksToOutcomes), makeQuote('Workflow demand', QUOTE_LIBRARY.googleWorkflowDemand)] },
    post83: { after: 5, quotes: [makeQuote('Rack fit', QUOTE_LIBRARY.ibmRackFit), makeQuote('Entry point', QUOTE_LIBRARY.linuxoneCostAccess)] },
    post82: { after: 7, quotes: [makeQuote('Traffic types', QUOTE_LIBRARY.cloudflareTrafficIsDifferent), makeQuote('Publisher choice', QUOTE_LIBRARY.cloudflareReadersRevenue)] },
    post81: { after: 8, quotes: [makeQuote('Investor access', QUOTE_LIBRARY.skHynixInvestorDoor), makeQuote('Capital demand', QUOTE_LIBRARY.nasdaqInfrastructureDemand)] },
    post80: { after: 8, quotes: [makeQuote('Detection problem', QUOTE_LIBRARY.redditArtificialHype), makeQuote('Review burden', QUOTE_LIBRARY.aiDdosDefinition)] },
    post79: { after: 7, quotes: [makeQuote('System tuning', QUOTE_LIBRARY.langchainTunedTogether), makeQuote('Harness goal', QUOTE_LIBRARY.nvidiaHarnessGoal)] },
    post78: { after: 7, quotes: [makeQuote('Internal proof', QUOTE_LIBRARY.cognizantProvenInside), makeQuote('Partner view', QUOTE_LIBRARY.googleFirstHand)] },
    post77: { after: 7, quotes: [makeQuote('Daily reliability', QUOTE_LIBRARY.openaiDeployEveryday), makeQuote('Field model', QUOTE_LIBRARY.northslopeAllFdes)] },
    post76: { after: 7, quotes: [makeQuote('Industrial data', QUOTE_LIBRARY.schneiderIndustrialGrade), makeQuote('Combined platform', QUOTE_LIBRARY.akerComplementaryPlatform)] },
    post75: { after: 7, quotes: [makeQuote('Shared governance', QUOTE_LIBRARY.unGovernTogether), makeQuote('Dialogue mandate', QUOTE_LIBRARY.unOpenDiscussion)] },
    post74: { after: 7, quotes: [makeQuote('Scaling constraint', QUOTE_LIBRARY.adiEnergyConstraint), makeQuote('Architecture pace', QUOTE_LIBRARY.siaPowerArchitecture)] },
    post73: { after: 7, quotes: [makeQuote('Automation boundary', QUOTE_LIBRARY.githubInputsFail), makeQuote('Operating language', QUOTE_LIBRARY.nistCommonLanguage)] },
    post72: { after: 7, quotes: [makeQuote('Architecture', QUOTE_LIBRARY.commbankSeparateIntelligence), makeQuote('Human boundary', QUOTE_LIBRARY.commbankTrustNuance)] },
    post71: { after: 7, quotes: [makeQuote('Service continuity', QUOTE_LIBRARY.awsMaintenanceContinuity), makeQuote('Existing use case', QUOTE_LIBRARY.persistentContextualRecommendations)] },
    post70: { after: 6, quotes: [makeQuote('Open model', QUOTE_LIBRARY.microsoftAuroraPractical), makeQuote('Scientific use', QUOTE_LIBRARY.metOfficeAuroraPlatform)] },
    post69: { after: 6, quotes: [makeQuote('Delivery promise', QUOTE_LIBRARY.accentureWeeksOutcomes), makeQuote('Market focus', QUOTE_LIBRARY.googleDirectSector)] },
    post68: { after: 5, quotes: [makeQuote('Performance lever', QUOTE_LIBRARY.langchainModelPart), makeQuote('Runtime policy', QUOTE_LIBRARY.nvidiaNetworkDefault)] },
    post67: { after: 5, quotes: [makeQuote('Scale problem', QUOTE_LIBRARY.barracudaMspScale), makeQuote('Product design', QUOTE_LIBRARY.evoMspOperations)] },
    post66: { after: 5, quotes: [makeQuote('Visibility gap', QUOTE_LIBRARY.akamaiControlsCannotSee), makeQuote('Security problem', QUOTE_LIBRARY.layerxDefiningChallenge)] },
    post65: { after: 5, quotes: [makeQuote('WBD goal', QUOTE_LIBRARY.wbdPlanAcrossBoth), makeQuote('AWS view', QUOTE_LIBRARY.awsBetterOutcomes)] },
    post64: { after: 6, quotes: [makeQuote('Customer stage', QUOTE_LIBRARY.presidioDoneExperimenting), makeQuote('Scope of change', QUOTE_LIBRARY.presidioOperatingRedesign)] },
    post63: { after: 6, quotes: [makeQuote('Capital plan', QUOTE_LIBRARY.rackspaceExpediteStrategy), makeQuote('Investor view', QUOTE_LIBRARY.apolloNextPhase)] },
    post62: { after: 4, quotes: [makeQuote('Delivery model', QUOTE_LIBRARY.microsoftEmbeddingEngineers), makeQuote('Combined skills', QUOTE_LIBRARY.microsoftFrontierSkills)] },
    post61: { after: 3, quotes: [makeQuote('Redesign', QUOTE_LIBRARY.swissWorkflowRedesign), makeQuote('Judgment', QUOTE_LIBRARY.swissHumanJudgment)] },
    post60: { after: 3, quotes: [makeQuote('Assistant', QUOTE_LIBRARY.ibmBobBetterAssistant), makeQuote('Repeat', QUOTE_LIBRARY.ibmBobWorkflowsBackbone)] },
    post59: { after: 4, quotes: [makeQuote('Ownership', QUOTE_LIBRARY.crusoeManagedOwnership), makeQuote('Customer goal', QUOTE_LIBRARY.stackOneLatencyCost)] },
    post58: { after: 4, quotes: [makeQuote('Customer promise', QUOTE_LIBRARY.lumenSimplerNetworks), makeQuote('Market view', QUOTE_LIBRARY.gartnerLumenLeadership)] },
    post57: { after: 3, quotes: [makeQuote('AI-native', QUOTE_LIBRARY.deutscheTelekomAInative), makeQuote('Customer AI', QUOTE_LIBRARY.deutscheTelekomPrivacyFirst)] },
    post56: { after: 3, quotes: [makeQuote('System', QUOTE_LIBRARY.microsoftBuildSystemRuns), makeQuote('Performance', QUOTE_LIBRARY.cobalt50PercentBetter), makeQuote('Agents', QUOTE_LIBRARY.cobaltAgentsUnique)] },
    post55: { after: 3, quotes: [makeQuote('Writes', QUOTE_LIBRARY.meerkatWritesAtAllTimes), makeQuote('Timeouts', QUOTE_LIBRARY.meerkatNoTimeoutHalt)] },
    post53: { after: 3, quotes: [makeQuote('Power', QUOTE_LIBRARY.metaAlbertaPower), makeQuote('Rules', QUOTE_LIBRARY.albertaBringYourOwnPower)] },
    post54: { after: 3, quotes: [makeQuote('Predictability', QUOTE_LIBRARY.microsoftPricingPredictability), makeQuote('Confidence', QUOTE_LIBRARY.microsoftPlanConfidence)] },
    post52: { after: 3, quotes: [makeQuote('Predictability', QUOTE_LIBRARY.googlePredictablePerformance), makeQuote('No auto fix', QUOTE_LIBRARY.googleNoAutoAdjust)] },
    post51: { after: 3, quotes: [makeQuote('Creative partner', QUOTE_LIBRARY.museCreativePartner), makeQuote('Subscription', QUOTE_LIBRARY.museSubscriptionPlans)] },
    post50: { after: 3, quotes: [makeQuote('Infinite team', QUOTE_LIBRARY.metaInfiniteTeam), makeQuote('Brand voice', QUOTE_LIBRARY.metaBrandVoice24_7)] },
    post49: { after: 3, quotes: [makeQuote('Business outcomes', QUOTE_LIBRARY.microsoftOutcomes), makeQuote('Model choice', QUOTE_LIBRARY.microsoftModelChoice)] },
    post47: { after: 3, quotes: [makeQuote('Data readiness', QUOTE_LIBRARY.sapDataContext), makeQuote('Open platform', QUOTE_LIBRARY.dremioOpenPlatform)] },
    post48: { after: 3, quotes: [makeQuote('Machine speed', QUOTE_LIBRARY.ibmDaybreakMachineSpeed), makeQuote('Trusted defense', QUOTE_LIBRARY.openaiTrustedCyberDefense)] },
    post46: { after: 3, quotes: [makeQuote('Partner network', QUOTE_LIBRARY.openaiPartnerSolutions), makeQuote('Deployment', QUOTE_LIBRARY.openaiDeployEveryday)] },
    post45: { after: 3, quotes: [makeQuote('Repeatable work', QUOTE_LIBRARY.ibmBobWorkflowsBackbone), makeQuote('Customer proof', QUOTE_LIBRARY.jackHenryAccelerateRpg)] },
    post44: { after: 3, quotes: [makeQuote('Workflow agent', QUOTE_LIBRARY.openaiWorkflowAction), makeQuote('Longer tasks', QUOTE_LIBRARY.openaiLongerTasks)] },
    post43: { after: 3, quotes: [makeQuote('OpenAI framing', QUOTE_LIBRARY.gpt56MoreIntelligence), makeQuote('Microsoft framing', QUOTE_LIBRARY.microsoftMoreUseful)] },
    post42: { after: 4, quotes: [makeQuote('Structural shift', QUOTE_LIBRARY.lightwellStructuralShift), makeQuote('No disruption', QUOTE_LIBRARY.lightwellNoDisruption)] },
    post40: { after: 4, quotes: [makeQuote('Compute economy', QUOTE_LIBRARY.openaiComputePowered), makeQuote('Roadmap', QUOTE_LIBRARY.broadcomRoadmap)] },
    post41: { after: 4, quotes: [makeQuote('Outcomes', QUOTE_LIBRARY.microsoftMeasuredOutcomes), makeQuote('Model choice', QUOTE_LIBRARY.microsoftModelChoice)] },
    post38: { after: 4, quotes: [makeQuote('Supply', QUOTE_LIBRARY.reutersMemoryShortage), makeQuote('Cost pressure', QUOTE_LIBRARY.omdiaMemoryCosts)] },
    post39: { after: 4, quotes: [makeQuote('Streaming', QUOTE_LIBRARY.netflixDynamic), makeQuote('Theaters', QUOTE_LIBRARY.artHouseRally)] },
    post36: { after: 6, quotes: [makeQuote('Fan experience', QUOTE_LIBRARY.restaurantWorldCup), makeQuote('Accountability', QUOTE_LIBRARY.fifaCustodian)] },
    post37: { after: 4, quotes: [makeQuote('Trust', QUOTE_LIBRARY.hubspotControl), makeQuote('Dataset', QUOTE_LIBRARY.hubspotCommercialDataset)] },
    post35: { after: 6, quotes: [makeQuote('Strategy view', QUOTE_LIBRARY.hbrCustomerChoice), makeQuote('Search view', QUOTE_LIBRARY.googleSeoFoundation)] },
    post34: { after: 5, quotes: [makeQuote('Sony view', QUOTE_LIBRARY.sonyMarathon), makeQuote('Market caution', QUOTE_LIBRARY.insiderSaleCaution)] },
    post33: { after: 4, quotes: [makeQuote('Accountability', QUOTE_LIBRARY.hubspotMistake), makeQuote('Trust standard', QUOTE_LIBRARY.hubspotControl)] },
    post32: { after: 4, quotes: [makeQuote('Defense view', QUOTE_LIBRARY.whiteHouseConflict), makeQuote('Critic view', QUOTE_LIBRARY.warrenCrypto)] },
    post31: { after: 4, quotes: [makeQuote('Xbox view', QUOTE_LIBRARY.xboxNotHealthy), makeQuote('Sony view', QUOTE_LIBRARY.sonyCommunity)] },
    post30: { after: 3, quotes: [makeQuote('Builder view', QUOTE_LIBRARY.muskFuture), makeQuote('Trust view', QUOTE_LIBRARY.benioffTrust)] },
    post29: { after: 3, quotes: [makeQuote('Apple view', QUOTE_LIBRARY.cookUnavoidable), makeQuote('Platform view', QUOTE_LIBRARY.andrewElectricity)] },
    post28: { after: 3, quotes: [makeQuote('Infrastructure view', QUOTE_LIBRARY.huangInfra), makeQuote('Factory view', QUOTE_LIBRARY.dellAIFirst)] },
    post27: { after: 3, quotes: [makeQuote('Community view', QUOTE_LIBRARY.bradCommunity), makeQuote('Reality check', QUOTE_LIBRARY.nadellaWater)] },
    post26: { after: 3, quotes: [makeQuote('Market view', QUOTE_LIBRARY.spaceXTrillions), makeQuote('Trust view', QUOTE_LIBRARY.benioffTrust)] },
    post25: { after: 3, quotes: [makeQuote('Infrastructure view', QUOTE_LIBRARY.huangInfra), makeQuote('Platform view', QUOTE_LIBRARY.andrewElectricity)] },
    post24: { after: 3, quotes: [makeQuote('Infrastructure view', QUOTE_LIBRARY.huangInfra), makeQuote('Reality check', QUOTE_LIBRARY.nadellaWater)] },
    post23: { after: 3, quotes: [makeQuote('Community view', QUOTE_LIBRARY.bradCommunity), makeQuote('Reality check', QUOTE_LIBRARY.nadellaWater)] },
    post22: { after: 3, quotes: [makeQuote('Trust view', QUOTE_LIBRARY.benioffTrust), makeQuote('Community view', QUOTE_LIBRARY.bradCommunity)] },
    post21: { after: 3, quotes: [makeQuote('Connection view', QUOTE_LIBRARY.yaminiDisconnection), makeQuote('Agentic view', QUOTE_LIBRARY.benioffAgentic)] },
    post20: { after: 4, quotes: [makeQuote('Bullish view', QUOTE_LIBRARY.huangInfra), makeQuote('Reality check', QUOTE_LIBRARY.nadellaWater)] },
    post19: { after: 3, quotes: [makeQuote('Product view', QUOTE_LIBRARY.yaminiDisconnection), makeQuote('Operator view', QUOTE_LIBRARY.dharmeshProblems)] },
    post18: { after: 3, quotes: [makeQuote('Product view', QUOTE_LIBRARY.yaminiDisconnection), makeQuote('Operator view', QUOTE_LIBRARY.dharmeshProblems)] },
    post14: { after: 3, quotes: [makeQuote('Builder view', QUOTE_LIBRARY.muskFuture), makeQuote('Market view', QUOTE_LIBRARY.spaceXTrillions)] },
    post13: { after: 3, quotes: [makeQuote('Expansion view', QUOTE_LIBRARY.ellisonImportant), makeQuote('Execution view', QUOTE_LIBRARY.ellisonProductive)] },
    post15: { after: 3, quotes: [makeQuote('Infrastructure view', QUOTE_LIBRARY.huangInfra), makeQuote('Platform view', QUOTE_LIBRARY.ellisonImportant)] },
    post16: { after: 3, quotes: [makeQuote('Community view', QUOTE_LIBRARY.bradCommunity), makeQuote('Reality check', QUOTE_LIBRARY.nadellaWater)] },
    post17: { after: 3, quotes: [makeQuote('Future view', QUOTE_LIBRARY.muskFuture), makeQuote('Buildout view', QUOTE_LIBRARY.huangInfra)] },
    post12: { after: 3, quotes: [makeQuote('Cost rule', { text: 'Every operation I do more than once a day should cost zero tokens.', source: 'Marc Bara, Medium', sourceUrl: 'https://medium.com/@marc.bara.iniesta/building-a-personal-ai-assistant-with-sqlite-claude-code-and-gtd-0ae12dc18d3e' }), makeQuote('Ownership', { text: 'It is fast, private, and entirely mine.', source: 'Paco Cantero, Medium', sourceUrl: 'https://paco-cantero.medium.com/how-i-made-my-ai-personal-knowledge-assistance-always-on-claude-code-and-slack-0c090ee94d30' })] },
    post11: { after: 3, quotes: [makeQuote('Trust view', QUOTE_LIBRARY.rackhamTrust), makeQuote('Enterprise view', QUOTE_LIBRARY.benioffTrust)] },
    post10: { after: 3, quotes: [makeQuote('Costco view', QUOTE_LIBRARY.costcoValue), makeQuote('Operating view', QUOTE_LIBRARY.costcoOperating)] },
    post7: { after: 3, quotes: [makeQuote('Factory view', QUOTE_LIBRARY.dellAIFirst), makeQuote('Infrastructure view', QUOTE_LIBRARY.huangInfra)] },
    post8: { after: 3, quotes: [makeQuote('Productivity view', QUOTE_LIBRARY.andrewElectricity), makeQuote('Factory view', QUOTE_LIBRARY.dellAIFirst)] },
    post9: { after: 3, quotes: [makeQuote('Defender view', QUOTE_LIBRARY.kurtzAgents), makeQuote('Platform view', QUOTE_LIBRARY.andrewElectricity)] },
    post6: { after: 3, quotes: [makeQuote('Memory view', QUOTE_LIBRARY.ibmMemory), makeQuote('Systems view', QUOTE_LIBRARY.databricksMemory)] },
    post5: { after: 2, quotes: [makeQuote('Customer view', QUOTE_LIBRARY.dharmeshProblems), makeQuote('Connection view', QUOTE_LIBRARY.yaminiDisconnection)] },
    post4: { after: 2, quotes: [makeQuote('Agentic view', QUOTE_LIBRARY.benioffAgentic), makeQuote('Connection view', QUOTE_LIBRARY.yaminiDisconnection)] },
    post1: { after: 2, quotes: [makeQuote('Connection view', QUOTE_LIBRARY.yaminiDisconnection), makeQuote('Customer view', QUOTE_LIBRARY.dharmeshProblems)] },
    post2: { after: 2, quotes: [makeQuote('Build view', QUOTE_LIBRARY.andrewElectricity), makeQuote('Trust view', QUOTE_LIBRARY.benioffTrust)] },
    post3: { after: 2, quotes: [makeQuote('Customer view', QUOTE_LIBRARY.dharmeshProblems), makeQuote('Platform view', QUOTE_LIBRARY.andrewElectricity)] }
  };

  function makeInlineImage(imgUrl) {
    return makePostPageImage(imgUrl.replace(/w=\d+&h=\d+/, 'w=1200&h=675'));
  }

  function hashString(input) {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function pickPalette(seed) {
    const palettes = [
      ['#7c6af7', '#22d3ee', '#111827'],
      ['#f97316', '#f59e0b', '#1f2937'],
      ['#10b981', '#22c55e', '#0f172a'],
      ['#f472b6', '#7c6af7', '#111827'],
      ['#38bdf8', '#0ea5e9', '#0b1120'],
      ['#e879f9', '#fb7185', '#1f132b']
    ];
    return palettes[seed % palettes.length];
  }

  function imageKey(imgUrl) {
    return (imgUrl || '').split('?')[0];
  }

  function pickSupportImage(postId) {
    const current = POSTS[postId];
    const primary = INLINE_MEDIA[postId] || {};
    const seen = new Set([current && current.image, primary.image].filter(Boolean).map(imageKey));
    const start = POST_ORDER.indexOf(postId);
    for (let offset = 1; offset < POST_ORDER.length; offset += 1) {
      const candidate = POSTS[POST_ORDER[(start + offset) % POST_ORDER.length]];
      if (candidate && candidate.image && !seen.has(imageKey(candidate.image))) return candidate.image;
    }
    return current && current.image ? current.image : '';
  }

  function injectInlineMedia(body, post, postId) {
    const media = INLINE_MEDIA[postId] || {};
    const side = media.side || (POST_ORDER.indexOf(postId) % 2 === 0 ? 'right' : 'left');
    const imgUrl = makeInlineImage(media.image || post.inlineImage || post.image);
    const caption = media.caption || post.inlineCaption || ('A visual reference for ' + post.title);
    const after = Math.max(1, media.after || post.inlineAfter || 2);
    const postClass = postId === 'post14' ? ' inline-media-spacex' : '';
    const inline = `<figure class="inline-media inline-media-${side}${postClass}"><img src="${imgUrl}" alt="${escAttr(post.title)}" width="900" height="650" loading="lazy"><figcaption>${escAttr(caption)}</figcaption></figure>`;

    const totalParagraphs = (body.match(/<\/p>/g) || []).length;
    if (totalParagraphs === 0) return inline + body;
    const insertAfter = Math.min(after, Math.max(1, totalParagraphs - 1));
    let paragraphCount = 0;
    let inserted = false;
    const replaced = body.replace(/<\/p>/g, (match) => {
      paragraphCount += 1;
      if (!inserted && paragraphCount === insertAfter) {
        inserted = true;
        return match + '\n' + inline;
      }
      return match;
    });
    return inserted ? replaced : body + '\n' + inline;
  }

  function makeSupportMedia(post, postId) {
    const media = INLINE_MEDIA[postId] || {};
    const imgUrl = media.supportImage || pickSupportImage(postId);
    if (!imgUrl) return '';
    const supportImg = makeInlineImage(imgUrl);
    const caption = media.supportCaption || 'Another angle on the business impact.';
    return `<figure class="inline-media post-support-media"><img src="${supportImg}" alt="${escAttr(post.title)} supporting image" width="1200" height="675" loading="lazy"><figcaption>${escAttr(caption)}</figcaption></figure>`;
  }
  function injectInlineQuotes(body, postId) {
    const block = INLINE_QUOTES[postId];
    if (!block || !block.quotes || !block.quotes.length) return body;

    const quotes = block.quotes.map((quote) => {
      const sourceHtml = quote.sourceUrl
        ? `<a class="inline-quote-source" href="${escAttr(quote.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escAttr(quote.source)}</a>`
        : `<span class="inline-quote-source">${escAttr(quote.source)}</span>`;
      return `<blockquote class="inline-quote">` +
        `<span class="inline-quote-label">${escAttr(quote.label)}</span>` +
        `<div class="inline-quote-text">"${escAttr(quote.text)}"</div>` +
        `<div class="inline-quote-meta">Source: ${sourceHtml}</div>` +
        `</blockquote>`;
    }).join('');

    const inline = `<aside class="inline-quotes">${quotes}</aside>`;
    const totalParagraphs = (body.match(/<\/p>/g) || []).length;
    if (totalParagraphs === 0) return inline + body;
    const insertAfter = Math.min(Math.max(1, block.after || 2), Math.max(1, totalParagraphs - 1));
    let paragraphCount = 0;
    let inserted = false;
    const replaced = body.replace(/<\/p>/g, (match) => {
      paragraphCount += 1;
      if (!inserted && paragraphCount === insertAfter) {
        inserted = true;
        return match + '\n' + inline;
      }
      return match;
    });
    return inserted ? replaced : body + '\n' + inline;
  }
  function makeLinkedInShareText(post, postId, canonical) {
    const intro = makeIntroLines(post.body);
    const quote = INLINE_QUOTES[postId] && INLINE_QUOTES[postId].quotes && INLINE_QUOTES[postId].quotes[0];
    const parts = [post.title];
    if (intro) parts.push(intro);
    if (quote && quote.text) {
      parts.push(`"${quote.text}"\nSource: ${quote.source}`);
    }
    parts.push(`Read it here: ${canonical}`);
    return parts.join('\n\n');
  }
  function makeRelatedHtml(postId) {
    const p = POSTS[postId];
    if (!p) return '';
    // Hub siblings first, nearest in time; then same category.
    const pool = POST_ORDER.filter(id => id !== postId && isListed(id));
    const pos = POST_ORDER.indexOf(postId);
    const near = (a, b) => Math.abs(POST_ORDER.indexOf(a) - pos) - Math.abs(POST_ORDER.indexOf(b) - pos);
    const sameHub = p.hub ? pool.filter(id => POSTS[id].hub === p.hub).sort(near) : [];
    const sameCat = pool.filter(id => POSTS[id].category === p.category && !sameHub.includes(id)).sort(near);
    // Skip candidates whose thumbnail repeats an image already on this page or in the grid.
    const media = INLINE_MEDIA[postId] || {};
    const usedImages = new Set([p.image, media.image, p.inlineImage, media.supportImage || pickSupportImage(postId)]
      .filter(Boolean).map(imageKey));
    const related = [];
    for (const id of sameHub.concat(sameCat)) {
      const key = imageKey(POSTS[id].image);
      if (usedImages.has(key)) continue;
      usedImages.add(key);
      related.push(id);
      if (related.length === 3) break;
    }
    if (!related.length) return '';
    const hubMore = p.hub && HUBS[p.hub]
      ? `<a class="related-more" href="../../topics/${p.hub}/">All posts in ${HUBS[p.hub].title}</a>` : '';
    const cards = related.map(id => {
      const rp = POSTS[id];
      const thumb = makePostPageImage(rp.image.replace(/w=\d+&h=\d+/, 'w=600&h=300'));
      return `<a class="related-card" href="../${toSlug(rp.title)}/">` +
        `<img src="${thumb}" alt="${escAttr(rp.title)} thumbnail" loading="lazy">` +
        `<div class="related-info">` +
        `<span class="related-cat">${rp.category}</span>` +
        `<div class="related-post-title">${rp.title}</div>` +
        `</div></a>`;
    }).join('');
    const label = p.hub && HUBS[p.hub] ? `More in ${HUBS[p.hub].title}` : 'More posts';
    return `<div class="related-label">${label}</div><div class="related-grid">${cards}</div>${hubMore}`;
  }

  // Link cards: one mid-article, one at the end. Which target goes where alternates post to post.
  function injectMidCard(body, card) {
    const total = (body.match(/<\/p>/g) || []).length;
    if (total < 4) return body;
    const target = Math.round(total * 0.6);
    let n = 0;
    return body.replace(/<\/p>/g, (m) => (++n === target ? m + '\n' + card : m));
  }

  function makeRedirectPage(fromPost, toPost) {
    const url = `${BASE_URL}/posts/${toSlug(toPost.title)}/`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escAttr(toPost.title)} - Sam C Barth</title>` +
      `<meta name="robots" content="noindex, follow"><link rel="canonical" href="${url}">` +
      `<meta http-equiv="refresh" content="0; url=../${toSlug(toPost.title)}/"></head>` +
      `<body data-redirect="true"><p>This post was merged into <a href="../${toSlug(toPost.title)}/">${escAttr(toPost.title)}</a>.</p></body></html>`;
  }

  const postsDir = path.join(dist, 'posts');
  fs.mkdirSync(postsDir, { recursive: true });

  for (const id of POST_ORDER) {
    const p = POSTS[id];
    if (!p) continue;
    const slug = toSlug(p.title);
    const canonical = `${BASE_URL}/posts/${slug}/`;
    const excerpt = makeExcerpt(p.body);
    const readTime = readingTime(p.body);
    const linkedInShareText = makeLinkedInShareText(p, id, canonical);
    const linkedInShareUrl = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(canonical)}`;
    const midKind = POST_ORDER.indexOf(id) % 2 === 0 ? 'home' : 'meeting';
    const endKind = midKind === 'home' ? 'meeting' : 'home';
    const bodyHtml = injectMidCard(injectInlineQuotes(injectInlineMedia(p.body.trim(), p, id), id), makeLinkCard(midKind, p.hub));
    const supportMediaHtml = makeSupportMedia(p, id) + makeLinkCard(endKind, p.hub);
    const hubLinkHtml = p.hub && HUBS[p.hub]
      ? `<span class="sep">·</span><a class="hub-link" href="../../topics/${p.hub}/">${HUBS[p.hub].title}</a>` : '';
    const heroImageRel = makeHeroImage(p.image);
    const heroImageAbs = makeOgImage(p.image);
    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: p.title,
      datePublished: p.iso,
      url: canonical,
      author: { '@type': 'Person', name: 'Sam C Barth', url: BASE_URL },
      image: heroImageAbs,
      description: excerpt,
      articleSection: p.category
    });

    const titleSafe = escAttr(p.title);
    const excerptSafe = escAttr(excerpt);

    let page = template
      .replace(/POST_TITLE/g, titleSafe)
      .replace(/POST_EXCERPT/g, excerptSafe)
      .replace(/POST_IMAGE_OG/g, heroImageAbs)
      .replace(/POST_IMAGE_HERO/g, heroImageRel)
      .replace(/POST_DATE/g, p.date)
      .replace(/POST_ISO/g, p.iso)
      .replace(/POST_CATEGORY/g, p.category)
      .replace(/POST_TAG_CLASS/g, p.tagClass)
      .replace(/POST_TAG/g, p.tag)
      .replace(/POST_READ_TIME/g, String(readTime))
      .replace(/POST_CANONICAL/g, canonical)
      .replace(/POST_ID/g, id)
      .replace('POST_LINKEDIN_URL', escAttr(linkedInShareUrl))
      .replace('POST_LINKEDIN_TEXT', escDataAttr(linkedInShareText))
      .replace('POST_BODY', bodyHtml)
      .replace('POST_SUPPORT_MEDIA', supportMediaHtml)
      .replace('POST_RELATED_HTML', makeRelatedHtml(id))
      .replace('POST_HUB_LINK', hubLinkHtml)
      .replace('POST_JSON_LD', jsonLd);
    if (p.noindex) {
      page = page.replace('<meta name="robots" content="index, follow, max-image-preview:large">', '<meta name="robots" content="noindex, follow">');
    }

    const postDir = path.join(postsDir, slug);
    fs.mkdirSync(postDir, { recursive: true });

    const minPage = await minifyHtml(page, {
      collapseWhitespace: true,
      removeComments: true,
      minifyCSS: true,
      minifyJS: false,
      keepClosingSlash: true,
      removeAttributeQuotes: false
    });
    fs.writeFileSync(path.join(postDir, 'index.html'), minPage);
  }
  console.log(`build: generated ${POST_ORDER.length} post pages in dist/posts/`);

  // 7. Redirect stubs for merged posts so old URLs land on the surviving post
  const merged = Object.keys(POSTS).filter(id => POSTS[id].mergedInto);
  for (const id of merged) {
    const target = POSTS[POSTS[id].mergedInto];
    if (!target) throw new Error(`mergedInto target missing for ${id}`);
    const dir = path.join(postsDir, toSlug(POSTS[id].title));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), makeRedirectPage(POSTS[id], target));
  }
  console.log(`build: wrote ${merged.length} merged-post redirects`);

  // 8. Topic hub pages, built on the Start Here page shell
  const shell = fs.readFileSync(path.join(root, 'start-here.html'), 'utf8');
  for (const [slug, hub] of Object.entries(HUBS)) {
    const members = hubMembers(slug);
    const canonical = `${BASE_URL}/topics/${slug}/`;
    const desc = escAttr(hub.blurb);
    const list = members.map((id, i) => {
      const mp = POSTS[id];
      const row = `<a class="post-link" href="posts/${toSlug(mp.title)}/"><span>${escAttr(mp.title)}</span><em class="hub-post-meta">${escAttr(mp.date)}</em></a>`;
      return i === 5 ? makeLinkCard('meeting', slug) + row : row;
    }).join('');
    const main = `<main><section class="hero"><div class="label">Topic</div><h1>${escAttr(hub.title)}</h1>` +
      `<p class="lede">${escAttr(hub.blurb)} ${members.length} posts, newest first.</p></section>` +
      `<section class="section">${makeLinkCard('home', slug)}<div class="post-list">${list}</div></section></main>`;
    const ld = JSON.stringify({ '@context': 'https://schema.org', '@type': 'CollectionPage', name: hub.title, url: canonical, description: hub.blurb,
      author: { '@type': 'Person', name: 'Sam C Barth', url: 'https://samcbarth.com' },
      hasPart: members.map(id => ({ '@type': 'BlogPosting', headline: POSTS[id].title, url: `${BASE_URL}/posts/${toSlug(POSTS[id].title)}/` })) });
    const hubPage = shell
      .replace(/<title>[^<]*<\/title>/, `<title>${escAttr(hub.title)} - Sam C Barth</title>`)
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${desc}">`)
      .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${canonical}">`)
      .replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${canonical}">`)
      .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${escAttr(hub.title)} - Sam C Barth">`)
      .replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${desc}">`)
      .replace(/<span class="brand-sub">[^<]*<\/span>/, '<span class="brand-sub">Topic</span>')
      .replace(/<main>[\s\S]*<\/main>/, main)
      .replace('</head>', `<script type="application/ld+json">${ld}</script>\n</head>`)
      // Hub pages live two levels down: re-root every relative link and asset.
      .replace(/(href|src)="(?!https?:|mailto:|#|\/|data:|\.\.\/)([^"]+)"/g, '$1="../../$2"')
      .replace(/url\('(?!https?:|data:|\/)([^']+)'\)/g, "url('../../$1')");
    const hubDir = path.join(dist, 'topics', slug);
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(path.join(hubDir, 'index.html'), await minifyHtml(hubPage, { collapseWhitespace: true, removeComments: true, minifyCSS: true, keepClosingSlash: true }));
  }
  console.log(`build: generated ${Object.keys(HUBS).length} topic hub pages`);

})().catch((e) => { console.error(e); process.exit(1); });
