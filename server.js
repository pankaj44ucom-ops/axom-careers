require("dotenv").config();
const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;
const VERSION = "12.0";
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
      "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/12.0; +https://axom-careers.onrender.com)",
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
app.listen(PORT,()=>{
  console.log(`Axom Careers ${VERSION} running on port ${PORT}`);
  setTimeout(()=>{ if(!refreshRunning) discoverJobs().catch(e=>console.error("Initial scan error:",e)); },15000);
});
cron.schedule("0 */3 * * *",()=>{ console.log("Scheduled three-hour scan started"); discoverJobs().catch(e=>console.error("Scheduled scan error:",e)); });
