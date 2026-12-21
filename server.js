require("dotenv").config();
const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;
const VERSION = "13.0";
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const UPDATES_FILE = path.join(DATA_DIR, "assamcareer-updates.json");
const UNVERIFIED_FILE = path.join(DATA_DIR, "unverified.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");
const REQUEST_TIMEOUT = 14000;
const MAX_HTML_SIZE = 8 * 1024 * 1024;
const MAX_PDF_SIZE = 25 * 1024 * 1024;
const MAX_DETAILS_PER_SOURCE = 6;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const SOURCES = [
  { name: "Assam Public Service Commission", pages: ["https://apscrecruitment.in/", "https://apsc.nic.in/", "https://online.apscrecruitment.in/"], allowedHosts: ["apscrecruitment.in", "apsc.nic.in"] },
  { name: "SLPRB Assam", pages: ["https://www.slprbassam.in/", "https://slprbassam.in/"], allowedHosts: ["slprbassam.in"] },
  { name: "Directorate of Medical Education Assam", pages: ["https://dme.assam.gov.in/documents-detail/recruitment", "https://dme.assam.gov.in/"], allowedHosts: ["dme.assam.gov.in"] },
  { name: "Directorate of Elementary Education Assam", pages: ["https://dee.assam.gov.in/"], allowedHosts: ["dee.assam.gov.in"] },
  { name: "National Health Mission Assam", pages: ["https://nhm.assam.gov.in/portlets/recruitment", "https://nhm.assam.gov.in/"], allowedHosts: ["nhm.assam.gov.in"] },
  { name: "Gauhati High Court", pages: ["https://ghconline.gov.in/"], allowedHosts: ["ghconline.gov.in"] },
  { name: "SEBA", pages: ["https://www.sebaonline.org/", "https://sebaonline.org/"], allowedHosts: ["sebaonline.org"] },
  { name: "Secondary Education Assam", pages: ["https://madhyamik.assam.gov.in/"], allowedHosts: ["madhyamik.assam.gov.in"] },
  { name: "Medical and Health Recruitment Board Assam", pages: ["https://mhrb.assam.gov.in/"], allowedHosts: ["mhrb.assam.gov.in"] }
];

const ASSAMCAREER_FEEDS = [
  "https://www.assamcareer.com/feeds/posts/default?alt=rss&max-results=100",
  "https://www.assamcareer.com/feeds/posts/default?alt=atom&max-results=100"
];
const ASSAMCAREER_LATEST = "https://www.assamcareer.com/p/latest-updates.html";

fs.mkdirSync(DATA_DIR, { recursive: true });
function readJson(file, fallback) {
  try { return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) ?? fallback) : fallback; }
  catch (e) { console.error("JSON read error", path.basename(file), e.message); return fallback; }
}
function readArray(file) { const v = readJson(file, []); return Array.isArray(v) ? v : []; }
function writeJson(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
let jobs = readArray(DATA_FILE);
let unverified = readArray(UNVERIFIED_FILE);
let assamCareerUpdates = readArray(UPDATES_FILE);
let refreshRunning = false;
const savedStatus = readJson(STATUS_FILE, {});
let lastChecked = savedStatus.lastChecked || null;
let monitoring = savedStatus.monitoring || {};
function saveAll() {
  writeJson(DATA_FILE, jobs);
  writeJson(UPDATES_FILE, assamCareerUpdates);
  writeJson(UNVERIFIED_FILE, unverified);
  writeJson(STATUS_FILE, { lastChecked, refreshInProgress: refreshRunning, monitoring });
}
function makeId(v) { return crypto.createHash("sha256").update(String(v)).digest("hex").slice(0, 20); }
function cleanText(v) {
  return String(v || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/\s+/g, " ").trim();
}
function isHttpUrl(v) { try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; } }
function isPdfUrl(url, type = "") { return /\.pdf(?:$|[?#])/i.test(url) || /application\/pdf/i.test(type); }
function allowedHost(url, hosts) {
  try { const h = new URL(url).hostname.toLowerCase(); return hosts.some(x => h === x || h.endsWith("." + x)); }
  catch { return false; }
}
function errorCode(e) { if (e?.name === "AbortError" || e?.name === "TimeoutError" || e?.code === 20 || /aborted|timed out/i.test(e?.message || "")) return "ABORT_ERR"; return e?.cause?.code || e?.code || e?.name || "UNKNOWN_ERROR"; }
async function fetchPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const response = await fetch(url, { redirect: "follow", signal: controller.signal, headers: {
      "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/13.0; +https://axom-careers.onrender.com)",
      "Accept": "text/html,application/xhtml+xml,application/atom+xml,application/rss+xml,application/pdf,*/*",
      "Accept-Language": "en-IN,en;q=0.9"
    }});
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    const finalUrl = response.url || url;
    if (!isHttpUrl(finalUrl)) throw new Error("INVALID_REDIRECT_URL");
    const contentType = response.headers.get("content-type") || "";
    const limit = isPdfUrl(finalUrl, contentType) ? MAX_PDF_SIZE : MAX_HTML_SIZE;
    const length = Number(response.headers.get("content-length") || 0);
    if (length > limit) throw new Error("RESPONSE_TOO_LARGE");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) throw new Error("RESPONSE_TOO_LARGE");
    return { url: finalUrl, contentType, buffer };
  } finally { clearTimeout(timer); }
}
function recruitmentScore(title, body = "") {
  const t = `${title} ${body}`.toLowerCase();
  const words = [["recruitment",3],["advertisement",3],["vacancy",3],["vacancies",3],["online application",3],["apply online",3],["application form",2],["eligible candidates",2],["educational qualification",2],["age limit",1],["last date",2],["salary",1],["pay scale",1],["walk-in-interview",2],["walk in interview",2],["post of",1],["number of posts",2],["selection process",1],["employment",1],["engagement",2],["appointment",2],["career",1]];
  return words.reduce((n, [w, p]) => n + (t.includes(w) ? p : 0), 0);
}
function isRecruitmentCandidate(title, body = "") {
  const t = `${title} ${body}`.toLowerCase();
  if (["e-tender","tender notice","quotation notice","procurement notice"].some(x => t.includes(x))) return false;
  return recruitmentScore(title, body) >= 2;
}
function extractTitle(html) { const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i); return m ? cleanText(m[1]) : "Official recruitment notice"; }
function extractLinks(html, pageUrl, hosts) {
  const out = []; const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi; let m;
  while ((m = re.exec(html)) && out.length < 100) {
    try {
      const u = new URL(m[1].trim(), pageUrl).href; const title = cleanText(m[2]);
      if (!isHttpUrl(u) || !allowedHost(u, hosts)) continue;
      if (!isPdfUrl(u) && !isRecruitmentCandidate(title, u)) continue;
      out.push({ url: u, title: title || "Recruitment notice", pdf: isPdfUrl(u) });
    } catch {}
  }
  return out;
}
function domainOf(url) { try { return new URL(url).hostname; } catch { return ""; } }
function alreadyHas(list, item) { return list.some(x => x.id === item.id || x.url === item.url); }
function makeNotice(source, title, pageUrl, docUrl, body, verified) {
  return { id: makeId(docUrl || pageUrl), title: cleanText(title).slice(0,250) || "Recruitment notice", organisation: source,
    description: cleanText(body).slice(0,1600) || "Open the original notice to check eligibility, dates and application instructions.",
    url: docUrl || pageUrl, sourceDomain: domainOf(docUrl || pageUrl), sourcePage: pageUrl,
    dateFound: new Date().toISOString(), verified: !!verified, verificationStatus: verified ? "Verified" : "Unverified" };
}
async function inspectDocument(source, title, pageUrl, documentUrl, stats, supplied = null) {
  try {
    const result = supplied || await fetchPage(documentUrl);
    const src = SOURCES.find(s => s.name === source);
    if (!src || !allowedHost(result.url, src.allowedHosts)) { stats.rejected++; return; }
    const pdf = isPdfUrl(result.url, result.contentType) || result.buffer.subarray(0,5).toString() === "%PDF-";
    let body;
    if (pdf) { body = (await pdfParse(result.buffer)).text || ""; stats.pdfsRead++; }
    else body = result.buffer.toString("utf8");
    const cleaned = cleanText(body);
    if (!isRecruitmentCandidate(title, cleaned)) { stats.rejected++; return; }
    const hasPost = /\b(post|posts|designation|vacancy|vacancies)\b/i.test(cleaned);
    const hasApply = /apply online|online application|application form|invites applications|last date|walk.in.interview/i.test(cleaned);
    const context = /recruitment|advertisement|vacancy|appointment|engagement/i.test(`${title} ${cleaned}`);
    const verified = pdf && recruitmentScore(title, cleaned) >= 6 && hasPost && hasApply && context;
    const item = makeNotice(source, title, pageUrl, result.url, cleaned, verified);
    if (verified) { if (!alreadyHas(jobs,item)) { jobs.unshift(item); stats.added++; } }
    else { if (!alreadyHas(unverified,item)) { unverified.unshift(item); stats.unverifiedAdded++; } }
  } catch (e) { stats.documentErrors++; stats.errors.push({ source, url: documentUrl, message: `${e.message} | code=${errorCode(e)}` }); }
}
async function inspectSource(source, stats) {
  const connected = []; const attempts = []; const seen = new Set();
  for (const u of source.pages) {
    if (seen.has(u)) continue; seen.add(u);
    try { const r = await fetchPage(u); if (!allowedHost(r.url, source.allowedHosts)) throw new Error("REDIRECTED_OUTSIDE_OFFICIAL_DOMAIN"); connected.push(r); stats.pagesChecked++; if (connected.length >= 2) break; }
    catch(e) { const f = { source: source.name, url: u, message: `${e.message} | code=${errorCode(e)}` }; attempts.push(f); stats.connectionAttempts.push(f); }
  }
  if (!connected.length) { stats.failed++; stats.sourceResults.push({ source: source.name, status: "Failed", attempts }); return; }
  stats.checked++; stats.sourceResults.push({ source: source.name, status: "Connected", pages: connected.map(x=>x.url), attempts });
  let inspected = 0; const docs = new Set();
  for (const page of connected) {
    const pdf = isPdfUrl(page.url,page.contentType) || page.buffer.subarray(0,5).toString() === "%PDF-";
    if (pdf) { await inspectDocument(source.name,"Official recruitment document",page.url,page.url,stats,page); continue; }
    const html = page.buffer.toString("utf8"); const title = extractTitle(html); const text = cleanText(html);
    // Do not save a whole homepage as a job merely because its navigation mentions recruitment.
    const links = extractLinks(html,page.url,source.allowedHosts).sort((a,b)=>Number(b.pdf)-Number(a.pdf));
    for (const link of links) {
      if (inspected >= MAX_DETAILS_PER_SOURCE) break;
      if (docs.has(link.url)) continue; docs.add(link.url); inspected++;
      await inspectDocument(source.name,link.title,page.url,link.url,stats);
    }
  }
}

function xmlValue(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = block.match(re); return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, "").trim() : "";
}
function xmlLink(block) {
  let v = xmlValue(block,"link");
  if (v) return cleanText(v);
  const m = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?\s*>/i);
  return m ? m[1] : "";
}
function classifyUpdate(title) {
  const t = title.toLowerCase();
  if (/admit|call letter|hall ticket/.test(t)) return "Admit Cards";
  if (/result|merit list|selection list|score card/.test(t)) return "Results";
  if (/admission|entrance|counselling/.test(t)) return "Admissions";
  if (/scholarship|stipend|fellowship/.test(t)) return "Scholarships";
  if (/exam|routine|syllabus|answer key/.test(t)) return "Exams";
  if (/recruitment|vacancy|vacancies|job|posts|hiring|career|appointment/.test(t)) return "Jobs";
  return "Other Updates";
}
function extractFeedItems(xml) {
  const blocks = [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(m=>m[2]);
  return blocks.map(b => {
    const title = cleanText(xmlValue(b,"title"));
    const link = xmlLink(b);
    const published = xmlValue(b,"pubDate") || xmlValue(b,"published") || xmlValue(b,"updated");
    const summaryRaw = xmlValue(b,"description") || xmlValue(b,"summary") || xmlValue(b,"content:encoded") || xmlValue(b,"content");
    return { title, url: link, publishedAt: published ? new Date(published).toISOString() : null, summary: cleanText(summaryRaw).slice(0,650) };
  }).filter(x => x.title && x.url && isHttpUrl(x.url) && allowedHost(x.url,["assamcareer.com"]));
}
function saveAssamCareerItem(post, stats) {
  const item = { id: makeId(post.url), title: post.title.slice(0,250), organisation: "AssamCareer.com",
    category: classifyUpdate(post.title), description: post.summary || "Open the original AssamCareer.com post for the full information and source links.",
    url: post.url, sourceDomain: "www.assamcareer.com", sourcePage: ASSAMCAREER_LATEST,
    publishedAt: post.publishedAt, dateFound: new Date().toISOString(), verified: false,
    verificationStatus: "Source update — verify details with the original notification" };
  const index = assamCareerUpdates.findIndex(x => x.url === item.url || x.id === item.id);
  if (index >= 0) {
    // Refresh excerpt/title when the source edits an existing post without duplicating it.
    assamCareerUpdates[index] = { ...assamCareerUpdates[index], ...item, dateFound: assamCareerUpdates[index].dateFound };
  } else { assamCareerUpdates.unshift(item); stats.assamCareerAdded++; }
}
async function fetchAssamCareerUpdates(stats) {
  const errors = [];
  for (const feedUrl of ASSAMCAREER_FEEDS) {
    try {
      const result = await fetchPage(feedUrl);
      if (!allowedHost(result.url,["assamcareer.com"])) throw new Error("Feed redirected outside AssamCareer.com");
      const xml = result.buffer.toString("utf8");
      const posts = extractFeedItems(xml);
      if (!posts.length) throw new Error("Feed returned no readable posts");
      posts.forEach(p => saveAssamCareerItem(p,stats));
      stats.assamCareer = { status: "Connected", method: "Blogger feed", imported: posts.length, url: feedUrl };
      assamCareerUpdates = assamCareerUpdates.slice(0,1000);
      return;
    } catch(e) { errors.push(`${feedUrl}: ${e.message} (${errorCode(e)})`); }
  }
  // Fallback: extract post links from the public latest-updates page.
  try {
    const result = await fetchPage(ASSAMCAREER_LATEST);
    if (!allowedHost(result.url,["assamcareer.com"])) throw new Error("Latest-updates page redirected outside AssamCareer.com");
    const html = result.buffer.toString("utf8");
    const re = /<a\b[^>]*href\s*=\s*["'](https?:\/\/www\.assamcareer\.com\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m; let count = 0; const seen = new Set();
    while ((m = re.exec(html)) && count < 100) {
      const url = m[1].replace(/&amp;/g,"&"); const title = cleanText(m[2]);
      if (!title || seen.has(url) || /\/p\/|#|javascript:/i.test(url)) continue;
      seen.add(url); saveAssamCareerItem({ title, url, summary: "New update listed on AssamCareer.com. Open the original post for full details.", publishedAt: null },stats); count++;
    }
    if (!count) throw new Error("No post links found on latest-updates page");
    stats.assamCareer = { status: "Connected", method: "Latest Updates page fallback", imported: count, errors };
  } catch(e) {
    stats.assamCareer = { status: "Failed", errors: [...errors, `${e.message} (${errorCode(e)})`] };
  }
  assamCareerUpdates = assamCareerUpdates.slice(0,1000);
}

async function discoverJobs() {
  if (refreshRunning) return { started:false, message:"A refresh is already running." };
  refreshRunning = true;
  const stats = { checked:0, failed:0, pagesChecked:0, added:0, verified:jobs.length, unverified:0, unverifiedAdded:0, rejected:0, pdfsRead:0, documentErrors:0, assamCareerAdded:0, assamCareer:{status:"Pending"}, errors:[], connectionAttempts:[], sourceResults:[],  };
  monitoring = stats; saveAll();
  console.log(`Axom Careers ${VERSION}: scan started`);
  try {
    for (const source of SOURCES) {
      try { await inspectSource(source,stats); }
      catch(e) { stats.failed++; stats.errors.push({ source:source.name, message:`${e.message} | code=${errorCode(e)}` }); }
      monitoring = stats; saveAll();
    }
    await fetchAssamCareerUpdates(stats);
    unverified = Array.from(new Map(unverified.map(x=>[x.url || x.id,x])).values()).slice(0,1000);
    jobs = Array.from(new Map(jobs.map(x=>[x.url || x.id,x])).values()).slice(0,1000);
    stats.verified = jobs.length; stats.unverified = unverified.length;
    lastChecked = new Date().toISOString(); monitoring = stats; saveAll();
    console.log(`Scan complete: ${stats.checked} official sources connected; ${stats.added} verified jobs; ${stats.assamCareerAdded} AssamCareer updates added.`);
    return { started:true, completed:true, monitoring:stats };
  } catch(e) {
    stats.errors.push({ source:"Scan", message:e.message }); monitoring = stats; saveAll();
    return { started:true, completed:false, error:e.message };
  } finally { refreshRunning = false; saveAll(); }
}

app.get("/", (req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.get("/api/jobs", (req,res)=>res.json({ jobs, total:jobs.length, version:VERSION, lastChecked }));
app.get("/api/updates", (req,res)=>res.json({ updates:assamCareerUpdates, total:assamCareerUpdates.length, version:VERSION, lastChecked, source:"AssamCareer.com" }));
app.get("/api/unverified", (req,res)=>res.json({ jobs:unverified, total:unverified.length, version:VERSION, lastChecked }));
app.get("/api/health", (req,res)=>res.json({ status:"running", website:"Axom Careers", version:VERSION, monitoredSources:SOURCES.length, externalSources:1, refreshInProgress:refreshRunning, lastChecked, monitoring }));
function startRefresh(req,res) {
  if (refreshRunning) return res.json({ status:"already_running", message:"A refresh is already in progress." });
  discoverJobs().catch(e=>console.error("Refresh error:",e));
  return res.json({ status:"started", message:"Axom Careers scan has started." });
}
app.get("/api/refresh",startRefresh); app.post("/api/refresh",startRefresh);
app.get("/api/sources",(req,res)=>res.json({ total:SOURCES.length+1, sources:[...SOURCES.map(s=>({name:s.name,pages:s.pages})),{name:"AssamCareer.com",pages:[...ASSAMCAREER_FEEDS,ASSAMCAREER_LATEST]}] }));
app.get("/api/status",(req,res)=>res.json({status:"running",version:VERSION,refreshInProgress:refreshRunning,lastChecked,monitoring}));
app.use((err,req,res,next)=>{ console.error("Server error:",err); res.status(500).json({error:"Internal server error",message:err.message}); });
function htmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function pageShell(title, description, body) {
  const t = htmlEscape(title);
  const d = htmlEscape(description);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${d}"><meta name="robots" content="index,follow"><link rel="canonical" href="https://axom-careers.onrender.com${htmlEscape(arguments[3] || "/")}"><title>${t} | Axom Careers</title><style>body{margin:0;background:#f5f8f5;color:#1c2b22;font:16px/1.7 system-ui,Arial}.wrap{max-width:850px;margin:auto;padding:24px 18px}header,footer{background:#0c402e;color:#fff;padding:16px}header a,footer a{color:#f4d48b;text-decoration:none}.paper{background:white;border:1px solid #e0e9e1;border-radius:16px;padding:clamp(20px,5vw,42px);margin:24px 0}h1{line-height:1.2;font-size:clamp(28px,5vw,42px)}h2{margin-top:28px}p,li{color:#53645a}.meta{font-size:13px;color:#718078}.btn{display:inline-block;background:#126746;color:white;padding:10px 15px;border-radius:8px;text-decoration:none;font-weight:700}.small{font-size:13px;color:#718078}.back{display:inline-block;margin:14px 0}</style></head><body><header><div class="wrap"><a href="/"><strong>অ Axom Careers</strong></a>　<a href="/">Home</a>　<a href="/about">About</a>　<a href="/contact">Contact</a></div></header><main class="wrap"><article class="paper">${body}</article></main><footer><div class="wrap">Axom Careers · Independent Assam career information portal<br><a href="/privacy-policy">Privacy</a> · <a href="/disclaimer">Disclaimer</a> · <a href="/terms">Terms</a></div></footer></body></html>`;
}
function sendInfoPage(res, title, description, body, route) {
  const html = pageShell(title, description, body, route);
  res.type("html").send(html);
}

// Individual article pages keep readers on Axom Careers and provide indexable URLs.
app.get("/notice/:id", (req, res) => {
  const item = jobs.find(x => x.id === req.params.id);
  if (!item) return res.status(404).send(pageShell("Notice not found", "This notice is no longer available.", '<h1>Notice not found</h1><p>Please browse the latest notices.</p><a class="btn" href="/">Back to Axom Careers</a>', req.path));
  const title = item.title || "Recruitment notice";
  const description = (item.description || "Read the recruitment information and verify it with the official notification.").slice(0,155);
  const body = `<a class="back" href="/">← Back to Axom Careers</a><p class="meta">Official-source recruitment notice · ${htmlEscape(item.organisation || "Recruiting organisation")}</p><h1>${htmlEscape(title)}</h1><h2>Recruitment information</h2><p>${htmlEscape(item.description || "The available source document did not provide readable text. Open the original notice for full details.")}</p><h2>Before applying</h2><p>Check the original notification for post names, vacancies, qualifications, age limit, salary, application fee, important dates and selection process. Details can change, so rely on the latest official notice.</p><p class="small">This page presents extracted information from a monitored official source. Please read the complete official notification before applying.</p><p><a class="btn" href="${htmlEscape(item.url)}" target="_blank" rel="noopener noreferrer">Open official notification ↗</a></p><p class="small">Source: ${htmlEscape(item.sourceDomain || item.organisation || "Official website")}</p>`;
  res.type("html").send(pageShell(title, description, body, req.path));
});

app.get("/updates/:id", (req, res) => {
  const item = assamCareerUpdates.find(x => x.id === req.params.id);
  if (!item) return res.status(404).send(pageShell("Update not found", "This update is no longer available.", '<h1>Update not found</h1><p>This update may have been removed. Please browse the latest updates.</p><a class="btn" href="/">Back to Axom Careers</a>', req.path));
  const title = item.title || "Career update";
  const description = (item.description || "Read this Assam career and education update.").slice(0, 155);
  const published = item.publishedAt ? new Date(item.publishedAt).toLocaleDateString("en-IN", {day:"numeric",month:"long",year:"numeric"}) : "Not provided by source";
  const body = `<a class="back" href="/">← Back to latest updates</a><p class="meta">${htmlEscape(item.category || "Career update")} · Source: AssamCareer.com</p><h1>${htmlEscape(title)}</h1><p class="meta">Published: ${htmlEscape(published)}</p><h2>About this update</h2><p>${htmlEscape(item.description || "A new update was listed by AssamCareer.com. The source preview did not provide a detailed description.")}</p><h2>What should readers check?</h2><ul><li>Read the complete notification and check its publication date.</li><li>Confirm eligibility, important dates, fees and instructions from the responsible organisation.</li><li>For recruitment, confirm the vacancy and application process on the official employer website.</li></ul><p class="small">This is an independently prepared summary based on the available source listing. Axom Careers has not independently verified this update and does not reproduce the complete original article.</p><p><a class="btn" href="${htmlEscape(item.url)}" target="_blank" rel="noopener noreferrer">Open source information ↗</a></p><p class="small">Source: AssamCareer.com · ${htmlEscape(item.sourceDomain || "www.assamcareer.com")}</p>`;
  const html = pageShell(title, description, body, req.path);
  res.type("html").send(html);
});

app.get("/about", (req,res) => sendInfoPage(res,"About Axom Careers","Learn about Axom Careers, an independent portal sharing Assam job and education updates.",`<h1>About Axom Careers</h1><p>Axom Careers is an independent information portal created to help people discover employment, recruitment, admit card, result, admission, examination and scholarship updates relevant to Assam.</p><p>We organise publicly available information into readable summaries and link readers to the relevant source or official notification so they can verify details before taking action.</p><h2>Our approach</h2><ul><li>Present information in clear, accessible language.</li><li>Identify the source of each update.</li><li>Distinguish source listings from independently verified official notices.</li><li>Encourage applicants to confirm eligibility, dates, fees and instructions with the responsible organisation.</li></ul><p>Axom Careers is not a government website and is not affiliated with any government department, recruitment board or AssamCareer.com.</p>`,"/about"));
app.get("/contact", (req,res) => sendInfoPage(res,"Contact Axom Careers","Contact information for Axom Careers.",`<h1>Contact Axom Careers</h1><p>For corrections, broken links, source attribution or general feedback, please contact the website administrator through the contact method published by the website owner.</p><p><strong>Administrator email:</strong> This contact address has not yet been supplied by the website owner. It should be added here before applying for advertising services.</p><p>If you report an update, include its page title and source URL so it can be identified accurately.</p>`,"/contact"));
app.get("/privacy-policy", (req,res) => sendInfoPage(res,"Privacy Policy","Privacy information for visitors to Axom Careers.",`<h1>Privacy Policy</h1><p>This page explains, in general terms, how Axom Careers handles visitor information. The site owner should review and update this policy to match the services actually enabled on the website.</p><h2>Information and server logs</h2><p>The hosting provider may process technical information such as IP address, browser type, request time and error logs to operate, secure and troubleshoot the website. Axom Careers does not currently ask visitors to create accounts or submit sensitive personal information.</p><h2>Cookies and advertising</h2><p>Third-party services, including analytics or advertising providers, may use cookies or similar technologies if those services are added. If Google AdSense is enabled, Google and its partners may use cookies to serve, measure and personalise ads subject to the visitor's settings and applicable Google policies.</p><h2>External websites</h2><p>Links to external websites are provided for reference. Their privacy practices are controlled by those websites, not Axom Careers.</p><h2>Policy updates</h2><p>This policy may be updated when website features change. The latest version will be published on this page.</p><p><strong>Before enabling AdSense:</strong> the owner must verify this policy against Google's current requirements and add any required consent or cookie controls for the visitors' locations.</p>`,"/privacy-policy"));
app.get("/disclaimer", (req,res) => sendInfoPage(res,"Disclaimer","Important information about the accuracy and use of listings on Axom Careers.",`<h1>Disclaimer</h1><p>Axom Careers is an independent information portal. It is not owned, operated, authorised or endorsed by the Government of Assam, the Government of India, any recruitment board, educational institution or third-party source mentioned on this website.</p><p>Information is collected from public webpages and source listings and may be incomplete, delayed or changed by the original publisher. A listing on Axom Careers is not confirmation that a vacancy, examination, admission or application is currently open.</p><p>Readers must verify the original notification, eligibility, age limits, fees, dates, vacancies and application instructions with the responsible organisation before applying or making decisions.</p><p>Axom Careers is not responsible for changes, errors, omissions or decisions made based on information on this website. External links lead to websites operated by others.</p>`,"/disclaimer"));
app.get("/terms", (req,res) => sendInfoPage(res,"Terms and Conditions","Terms for using Axom Careers.",`<h1>Terms and Conditions</h1><p>By using Axom Careers, visitors agree to use the information for lawful, personal and informational purposes.</p><h2>Use of information</h2><p>Visitors should independently verify all important details with the original publisher or responsible organisation. Axom Careers does not guarantee the completeness, accuracy or continued availability of third-party information.</p><h2>External links</h2><p>External websites are outside our control. Visiting them is at the visitor's discretion and subject to their terms and policies.</p><h2>Website availability</h2><p>We may update, suspend or change website features without notice. Free hosting services may experience downtime or temporary data loss.</p><h2>Changes</h2><p>These terms may be updated as the website develops. Continued use after changes are published constitutes acceptance of the updated terms.</p>`,"/terms"));

app.get("/robots.txt", (req,res) => { res.type("text/plain").send("User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: https://axom-careers.onrender.com/sitemap.xml\n"); });
app.get("/sitemap.xml", (req,res) => {
  const urls = ["/","/about","/contact","/privacy-policy","/disclaimer","/terms",...jobs.map(x=>`/notice/${encodeURIComponent(x.id)}`),...assamCareerUpdates.map(x=>`/updates/${encodeURIComponent(x.id)}`)];
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(u=>`<url><loc>https://axom-careers.onrender.com${htmlEscape(u)}</loc></url>`).join("")}</urlset>`;
  res.type("application/xml").send(xml);
});

app.listen(PORT,()=>{
  console.log(`Axom Careers ${VERSION} running on port ${PORT}`);
  setTimeout(()=>{ if(!refreshRunning) discoverJobs().catch(e=>console.error("Initial scan error:",e)); },15000);
});
cron.schedule("0 */3 * * *",()=>{ console.log("Scheduled three-hour scan started"); discoverJobs().catch(e=>console.error("Scheduled scan error:",e)); });
