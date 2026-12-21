require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || "https://axom-careers.onrender.com").replace(/\/$/, "");
const BRAVE_API_KEY = process.env.BRAVE_SEARCH_API_KEY || "";
const REFRESH_TOKEN = process.env.REFRESH_TOKEN || "";
const VERSION = "16.0";

const DATA_DIR = path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");
const FILES = {
  jobs: path.join(DATA_DIR, "jobs.json"),
  updates: path.join(DATA_DIR, "assamcareer-updates.json"),
  unverified: path.join(DATA_DIR, "unverified.json"),
  status: path.join(DATA_DIR, "status.json")
};

const SOURCES = [
  { name: "Assam Public Service Commission", domain: "apsc.nic.in", urls: ["https://apsc.nic.in/", "https://apscrecruitment.in/"] },
  { name: "State Level Police Recruitment Board Assam", domain: "slprbassam.in", urls: ["https://slprbassam.in/"] },
  { name: "Directorate of Medical Education Assam", domain: "dme.assam.gov.in", urls: ["https://dme.assam.gov.in/"] },
  { name: "Directorate of Elementary Education Assam", domain: "dee.assam.gov.in", urls: ["https://dee.assam.gov.in/"] },
  { name: "National Health Mission Assam", domain: "nhm.assam.gov.in", urls: ["https://nhm.assam.gov.in/"] },
  { name: "Gauhati High Court", domain: "ghconline.gov.in", urls: ["https://ghconline.gov.in/"] },
  { name: "Board of Secondary Education Assam", domain: "sebaonline.org", urls: ["https://site.sebaonline.org/"] },
  { name: "Secondary Education Assam", domain: "madhyamik.assam.gov.in", urls: ["https://madhyamik.assam.gov.in/"] },
  { name: "Medical and Health Recruitment Board Assam", domain: "mhrb.assam.gov.in", urls: ["https://mhrb.assam.gov.in/"] }
];

const ASSAMCAREER_FEEDS = [
  "https://www.assamcareer.com/feeds/posts/default?alt=rss&max-results=100",
  "https://www.assamcareer.com/feeds/posts/default?alt=atom&max-results=100"
];
const ASSAMCAREER_LATEST = "https://www.assamcareer.com/p/latest-updates.html";

const RECRUITMENT_WORDS = [
  "recruitment", "advertisement", "vacancy", "vacancies", "appointment",
  "online application", "apply online", "walk-in", "written examination",
  "selection", "grade iii", "grade iv", "grade-iii", "grade-iv",
  "post wise", "engagement", "career", "job"
];

const BLOCKED_HOSTS = new Set([
  "localhost", "127.0.0.1", "0.0.0.0", "::1"
]);

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed ?? fallback;
  } catch (error) {
    console.error("JSON read error:", path.basename(file), error.message);
    return fallback;
  }
}

function writeJSON(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(temp, file);
}

function cleanText(value = "") {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function safeURL(value, base) {
  try {
    const url = new URL(value, base);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (BLOCKED_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function hostAllowed(url, allowedHosts) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return allowedHosts.some(domain => host === domain || host.endsWith("." + domain));
  } catch {
    return false;
  }
}

async function fetchPage(url, options = {}) {
  const maxBytes = options.maxBytes || 5 * 1024 * 1024;
  const timeoutMs = options.timeoutMs || 18000;
  const allowedHosts = options.allowedHosts || [];

  let current = safeURL(url);
  if (!current) throw new Error("Unsafe URL");

  for (let hop = 0; hop < 5; hop++) {
    if (allowedHosts.length && !hostAllowed(current, allowedHosts)) {
      throw new Error("URL host is not in the approved source list");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "AxomCareersBot/16.0 (+https://axom-careers.onrender.com)",
          "Accept": "text/html,application/pdf,application/xml,text/xml,*/*"
        }
      });
    } finally {
      clearTimeout(timer);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Redirect without location");
      const next = safeURL(location, current);
      if (!next) throw new Error("Unsafe redirect");
      current = next;
      continue;
    }

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const declaredSize = Number(response.headers.get("content-length") || 0);
    if (declaredSize > maxBytes) throw new Error("Response too large");

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error("Response too large");

    return {
      url: current,
      status: response.status,
      contentType: response.headers.get("content-type") || "",
      buffer,
      text: buffer.toString("utf8")
    };
  }

  throw new Error("Too many redirects");
}

function extractLinks(html, pageURL) {
  const links = [];
  const regex = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = regex.exec(html)) !== null) {
    const url = safeURL(match[1], pageURL);
    if (!url) continue;
    links.push({
      url,
      text: cleanText(match[2]).slice(0, 250)
    });
  }
  return links;
}

function isPDF(url, text = "") {
  return /\.pdf(?:$|[?#])/i.test(url) || /application\/pdf/i.test(text);
}

function recruitmentScore(text) {
  const lower = text.toLowerCase();
  return RECRUITMENT_WORDS.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0);
}

function extractField(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      return cleanText(match[1]).replace(/[.;,]+$/, "").slice(0, 350);
    }
  }
  return "";
}

function extractRecruitmentDetails(text, links = [], pageURL = "", documentURL = "") {
  const source = cleanText(text).slice(0, 30000);

  const postName = extractField(source, [
    /(?:name of the post|name of post|post name|post applied for)\s*[:\-–]\s*([^.;]{3,180})/i,
    /(?:recruitment for|applications? are invited for)\s+([^.;]{3,150})/i
  ]);

  const vacancies = extractField(source, [
    /(?:total\s*)?(?:number of vacancies|no\.?\s*of\s*posts|no\.?\s*of vacancies|total posts|vacancies)\s*[:\-–]?\s*(\d{1,5}(?:\s*(?:posts?|vacancies))?)/i,
    /(\d{1,5})\s+(?:posts?|vacancies)\b/i
  ]);

  const qualification = extractField(source, [
    /(?:educational qualification|minimum qualification|essential qualification|qualification)\s*[:\-–]\s*([\s\S]{5,500}?)(?=\b(?:age limit|salary|pay scale|application fee|last date|selection process)\b|$)/i
  ]);

  const ageLimit = extractField(source, [
    /(?:age limit|age criteria|age as on[^:]{0,60})\s*[:\-–]?\s*([^.;]{3,180})/i,
    /(?:minimum age|maximum age)\s*[:\-–]?\s*([^.;]{3,150})/i
  ]);

  const salary = extractField(source, [
    /(?:pay scale|salary|remuneration|pay band|monthly remuneration)\s*[:\-–]\s*([^.;]{3,180})/i
  ]);

  const applicationFee = extractField(source, [
    /(?:application fee|examination fee|processing fee|fee)\s*[:\-–]\s*([^.;]{2,180})/i
  ]);

  const startDate = extractField(source, [
    /(?:online application starts?|starting date|opening date|date of commencement|application start date)\s*[:\-–]?\s*([^.;]{3,100})/i
  ]);

  const lastDate = extractField(source, [
    /(?:last date(?: for submission of application)?|closing date|deadline|last date to apply|closing date for application)\s*[:\-–]?\s*([^.;]{3,120})/i
  ]);

  const selectionProcess = extractField(source, [
    /(?:selection process|mode of selection|method of selection)\s*[:\-–]\s*([\s\S]{5,350}?)(?=\b(?:application fee|how to apply|important dates|last date|age limit)\b|$)/i
  ]);

  const applyLink = links.find(link =>
    /\b(apply|application|register|registration|online form|submit application)\b/i.test(link.text + " " + link.url)
  );

  const pdfLink = links.find(link => isPDF(link.url, link.text));
  const notificationLink = links.find(link =>
    /\b(notification|advertisement|advert|notice|recruitment|download)\b/i.test(link.text + " " + link.url)
  );

  const notificationUrl = safeURL(notificationLink?.url || documentURL || pageURL);
  const pdfUrl = safeURL(pdfLink?.url || (isPDF(documentURL) ? documentURL : ""));
  const applyUrl = safeURL(applyLink?.url || "");

  return {
    postName,
    vacancies,
    qualification,
    ageLimit,
    salary,
    applicationFee,
    startDate,
    lastDate,
    selectionProcess,
    applyUrl,
    notificationUrl,
    pdfUrl
  };
}

function summaryFromText(text, max = 650) {
  const cleaned = cleanText(text);
  if (!cleaned) return "Recruitment notice discovered. Open the official notification for complete details.";
  return cleaned.length > max ? cleaned.slice(0, max).replace(/\s+\S*$/, "") + "…" : cleaned;
}

function loadJobs() {
  const jobs = readJSON(FILES.jobs, []);
  return Array.isArray(jobs) ? jobs.map(job => ({
    ...job,
    postName: job.postName || "",
    vacancies: job.vacancies || "",
    qualification: job.qualification || "",
    ageLimit: job.ageLimit || "",
    salary: job.salary || "",
    applicationFee: job.applicationFee || "",
    startDate: job.startDate || "",
    lastDate: job.lastDate || "",
    selectionProcess: job.selectionProcess || "",
    applyUrl: safeURL(job.applyUrl || ""),
    notificationUrl: safeURL(job.notificationUrl || job.url || ""),
    pdfUrl: safeURL(job.pdfUrl || (isPDF(job.url || "") ? job.url : "")),
    verificationStatus: job.verificationStatus || "Automatically collected — check the official notification"
  })) : [];
}

function saveJobs(jobs) {
  writeJSON(FILES.jobs, jobs);
}

function loadUpdates() {
  const updates = readJSON(FILES.updates, []);
  return Array.isArray(updates) ? updates : [];
}

function makeId(url) {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 18);
}

async function inspectDocument(url, source, pageURL) {
  const allowed = SOURCES.map(s => s.domain);
  const result = await fetchPage(url, { allowedHosts: allowed, maxBytes: 8 * 1024 * 1024 });

  let documentText = "";
  let links = [];

  if (isPDF(result.url, result.contentType)) {
    const parsed = await pdfParse(result.buffer);
    documentText = parsed.text || "";
  } else {
    documentText = cleanText(result.text);
    links = extractLinks(result.text, result.url);
  }

  const score = recruitmentScore(documentText);
  if (score < 2) return null;

  const details = extractRecruitmentDetails(documentText, links, pageURL, result.url);
  const title = details.postName || summaryFromText(documentText, 110) || "Recruitment notice";

  return {
    id: makeId(result.url),
    title: title.slice(0, 180),
    organisation: source.name,
    description: summaryFromText(documentText, 850),
    fullText: cleanText(documentText).slice(0, 12000),
    ...details,
    url: result.url,
    sourceDomain: new URL(result.url).hostname,
    sourcePage: pageURL,
    dateFound: new Date().toISOString(),
    verified: false,
    verificationStatus: "Official-source document retrieved; details are automatically extracted and not independently verified"
  };
}

async function scanOfficialSources() {
  const existing = loadJobs();
  const known = new Set(existing.map(job => job.url));
  const discovered = [];
  const errors = [];

  for (const source of SOURCES) {
    for (const sourceURL of source.urls) {
      try {
        const page = await fetchPage(sourceURL, {
          allowedHosts: [source.domain],
          maxBytes: 4 * 1024 * 1024
        });

        const links = extractLinks(page.text, page.url);
        const candidates = links.filter(link => {
          const combined = (link.text + " " + link.url).toLowerCase();
          return RECRUITMENT_WORDS.some(word => combined.includes(word)) ||
            isPDF(link.url);
        }).slice(0, 35);

        for (const candidate of candidates) {
          if (known.has(candidate.url)) continue;
          try {
            const job = await inspectDocument(candidate.url, source, page.url);
            if (job) {
              discovered.push(job);
              known.add(candidate.url);
            }
          } catch (error) {
            errors.push({ url: candidate.url, error: error.message });
          }
        }
      } catch (error) {
        errors.push({ url: sourceURL, error: error.message });
      }
    }
  }

  const combined = [...discovered, ...existing].slice(0, 1000);
  saveJobs(combined);

  writeJSON(FILES.unverified, combined.filter(job => !job.verified));

  return {
    checkedSources: SOURCES.length,
    discovered: discovered.length,
    totalJobs: combined.length,
    errors: errors.length,
    errorDetails: errors.slice(0, 20)
  };
}

function decodeXML(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function parseFeed(xml) {
  const items = [];
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];

  for (const block of blocks) {
    const get = (...names) => {
      for (const name of names) {
        const match = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i"));
        if (match) return cleanText(decodeXML(match[1]));
      }
      return "";
    };

    let url = get("link");
    if (!url) {
      const href = block.match(/<link\b[^>]*href=["']([^"']+)["']/i);
      if (href) url = href[1];
    }

    const title = get("title");
    const description = get("description", "summary", "content");
    const published = get("pubDate", "published", "updated");

    const safe = safeURL(url);
    if (!safe || !safe.includes("assamcareer.com")) continue;

    items.push({
      id: makeId(safe),
      title: title || "Assam recruitment update",
      organisation: "AssamCareer.com",
      category: "Jobs",
      description: summaryFromText(description, 1000),
      url: safe,
      sourceDomain: "assamcareer.com",
      publishedDate: published,
      dateFound: new Date().toISOString()
    });
  }

  return items;
}

async function importAssamCareer() {
  const existing = loadUpdates();
  const known = new Set(existing.map(item => item.url));
  const found = [];

  for (const feedURL of ASSAMCAREER_FEEDS) {
    try {
      const response = await fetchPage(feedURL, {
        allowedHosts: ["assamcareer.com", "www.assamcareer.com"],
        maxBytes: 4 * 1024 * 1024
      });

      for (const item of parseFeed(response.text)) {
        if (!known.has(item.url)) {
          found.push(item);
          known.add(item.url);
        }
      }
    } catch (error) {
      console.warn("AssamCareer feed error:", error.message);
    }
  }

  if (!found.length) {
    try {
      const page = await fetchPage(ASSAMCAREER_LATEST, {
        allowedHosts: ["assamcareer.com", "www.assamcareer.com"],
        maxBytes: 4 * 1024 * 1024
      });

      const links = extractLinks(page.text, page.url);
      for (const link of links) {
        if (!link.url.includes("assamcareer.com") || known.has(link.url)) continue;
        if (!/20\d{2}|recruitment|job|career|vacancy|admit|result/i.test(link.text + link.url)) continue;

        found.push({
          id: makeId(link.url),
          title: link.text || "Latest AssamCareer update",
          organisation: "AssamCareer.com",
          category: "Jobs",
          description: "A recruitment-related update was discovered on AssamCareer.com. This summary is provided for convenience; consult the original article and official notification for complete details.",
          url: link.url,
          sourceDomain: "assamcareer.com",
          publishedDate: "",
          dateFound: new Date().toISOString()
        });
        known.add(link.url);
      }
    } catch (error) {
      console.warn("AssamCareer latest-page error:", error.message);
    }
  }

  const combined = [...found, ...existing].slice(0, 1000);
  writeJSON(FILES.updates, combined);
  return { imported: found.length, total: combined.length };
}

let refreshRunning = false;

async function runRefresh() {
  if (refreshRunning) return { alreadyRunning: true };
  refreshRunning = true;
  const startedAt = new Date().toISOString();

  const status = readJSON(FILES.status, {});
  status.refreshInProgress = true;
  status.lastStarted = startedAt;
  writeJSON(FILES.status, status);

  try {
    const [official, updates] = await Promise.allSettled([
      scanOfficialSources(),
      importAssamCareer()
    ]);

    const result = {
      lastChecked: new Date().toISOString(),
      refreshInProgress: false,
      official: official.status === "fulfilled" ? official.value : { error: official.reason?.message },
      assamcareer: updates.status === "fulfilled" ? updates.value : { error: updates.reason?.message }
    };

    writeJSON(FILES.status, result);
    return result;
  } catch (error) {
    const result = {
      lastChecked: new Date().toISOString(),
      refreshInProgress: false,
      error: error.message
    };
    writeJSON(FILES.status, result);
    return result;
  } finally {
    refreshRunning = false;
  }
}

function findById(items, id) {
  return items.find(item => item.id === id);
}

function fieldRow(label, value) {
  return `<div class="detail-field"><span>${escapeHTML(label)}</span><strong>${escapeHTML(value || "Not specified in the available notice")}</strong></div>`;
}

function buttonLink(label, url, className = "action-button") {
  const safe = safeURL(url);
  if (!safe) return "";
  return `<a class="${className}" href="${escapeHTML(safe)}" target="_blank" rel="noopener noreferrer">${escapeHTML(label)}</a>`;
}

function pageTemplate(title, body) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="Axom Careers - Assam jobs, recruitment notices and career updates">
<title>${escapeHTML(title)} | Axom Careers</title>
<link rel="stylesheet" href="/style.css">
</head><body>
<header class="site-header"><a class="brand" href="/">Axom Careers</a><a href="/">Home</a></header>
<main class="detail-container">${body}</main>
<footer class="site-footer">Axom Careers · Independent information portal. Always check the official notification.</footer>
</body></html>`;
}

app.get("/notice/:id", (req, res) => {
  const item = findById(loadJobs(), req.params.id);
  if (!item) return res.status(404).send(pageTemplate("Notice not found", "<h1>Notice not found</h1><p>This notice may have been removed.</p>"));

  const details = `
    <div class="notice-label">OFFICIAL-SOURCE RECRUITMENT NOTICE</div>
    <h1>${escapeHTML(item.title)}</h1>
    <p class="muted">${escapeHTML(item.organisation || "Recruiting organisation")}</p>
    <div class="notice-warning">Automatically collected information. Dates, eligibility and other details may be incomplete. Read the official notification carefully before applying.</div>
    <section class="details-grid">
      ${fieldRow("Post name", item.postName)}
      ${fieldRow("Number of vacancies", item.vacancies)}
      ${fieldRow("Qualification", item.qualification)}
      ${fieldRow("Age limit", item.ageLimit)}
      ${fieldRow("Salary / Pay scale", item.salary)}
      ${fieldRow("Application fee", item.applicationFee)}
      ${fieldRow("Application start date", item.startDate)}
      ${fieldRow("Last date to apply", item.lastDate)}
      ${fieldRow("Selection process", item.selectionProcess)}
    </section>
    <div class="action-links">
      ${buttonLink("Apply online", item.applyUrl, "action-button primary")}
      ${buttonLink("Official notification", item.notificationUrl || item.url)}
      ${buttonLink("Download PDF", item.pdfUrl)}
      ${buttonLink("Source page", item.sourcePage)}
    </div>
    <h2>Recruitment summary</h2>
    <p>${escapeHTML(item.description || "")}</p>
    <details class="full-notice"><summary>Show extracted notification text</summary><p>${escapeHTML(item.fullText || "Full text is not available for this notice.")}</p></details>
    <p class="muted small">Information collected: ${escapeHTML(item.dateFound ? new Date(item.dateFound).toLocaleString("en-IN") : "Not available")}</p>
    <p class="muted small">${escapeHTML(item.verificationStatus || "Automatically collected. Check the official notification.")}</p>
    <a class="back-link" href="/">← Back to all updates</a>
  `;

  res.send(pageTemplate(item.title, details));
});

app.get("/updates/:id", (req, res) => {
  const item = findById(loadUpdates(), req.params.id);
  if (!item) return res.status(404).send(pageTemplate("Update not found", "<h1>Update not found</h1>"));

  const body = `
    <div class="notice-label">ASSAMCAREER UPDATE</div>
    <h1>${escapeHTML(item.title)}</h1>
    <p class="muted">${escapeHTML(item.organisation || "AssamCareer.com")} ${item.publishedDate ? "· " + escapeHTML(item.publishedDate) : ""}</p>
    <div class="notice-warning">This is a summary displayed on Axom Careers. For complete information, read the original article and follow the official notification linked there.</div>
    <h2>Update summary</h2>
    <p>${escapeHTML(item.description || "Summary not available.")}</p>
    ${buttonLink("View original article at AssamCareer.com", item.url, "action-button")}
    <p class="muted small">Source: AssamCareer.com. This website is an independent information portal and is not affiliated with the source.</p>
    <a class="back-link" href="/">← Back to all updates</a>
  `;

  res.send(pageTemplate(item.title, body));
});

app.get("/api/jobs", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(loadJobs());
});

app.get("/api/updates", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(loadUpdates());
});

app.get("/api/unverified", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(readJSON(FILES.unverified, loadJobs().filter(job => !job.verified)));
});

app.get("/api/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(readJSON(FILES.status, {}));
});

app.get("/api/sources", (req, res) => {
  res.json(SOURCES.map(source => ({ name: source.name, urls: source.urls })));
});

app.get("/api/health", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const status = readJSON(FILES.status, {});
  res.json({
    status: "running",
    website: "Axom Careers",
    version: VERSION,
    monitoredSources: SOURCES.length,
    externalSources: 1,
    refreshInProgress: Boolean(refreshRunning),
    lastChecked: status.lastChecked || null,
    manualRefreshEnabled: !REFRESH_TOKEN,
    braveSearchConfigured: Boolean(BRAVE_API_KEY)
  });
});

app.post("/api/refresh", async (req, res) => {
  if (REFRESH_TOKEN && req.headers["x-refresh-token"] !== REFRESH_TOKEN) {
    return res.status(401).json({ error: "Administrator refresh token required." });
  }
  if (refreshRunning) return res.status(409).json({ error: "Refresh already running." });

  res.json({ accepted: true, message: "Refresh started. Check /api/status for progress." });
  runRefresh().catch(error => console.error("Refresh error:", error));
});

app.get("/api/search", async (req, res) => {
  if (!BRAVE_API_KEY) return res.status(503).json({ error: "Search service is not configured." });
  const query = String(req.query.q || "").trim().slice(0, 160);
  if (!query) return res.json({ results: [] });

  try {
    const response = await fetch(
      "https://api.search.brave.com/res/v1/web/search?q=" + encodeURIComponent(query + " Assam recruitment"),
      { headers: { "X-Subscription-Token": BRAVE_API_KEY, "Accept": "application/json" } }
    );
    if (!response.ok) throw new Error(`Brave Search HTTP ${response.status}`);
    const data = await response.json();
    const results = (data.web?.results || []).slice(0, 8).map(result => ({
      title: result.title,
      description: result.description,
      url: safeURL(result.url)
    })).filter(result => result.url);
    res.json({ results });
  } catch (error) {
    res.status(502).json({ error: "Search is temporarily unavailable." });
  }
});

app.get("/about", (req, res) => res.send(pageTemplate("About", "<h1>About Axom Careers</h1><p>Axom Careers is an independent information portal sharing Assam recruitment notices and career updates. We are not a government website.</p>")));
app.get("/contact", (req, res) => res.send(pageTemplate("Contact", "<h1>Contact</h1><p>Email: <a href='mailto:pankaj44ucom@gmail.com'>pankaj44ucom@gmail.com</a></p>")));
app.get("/privacy", (req, res) => res.send(pageTemplate("Privacy Policy", "<h1>Privacy Policy</h1><p>Axom Careers does not ask visitors to submit sensitive personal information to browse recruitment updates. Third-party services, hosting providers and advertising partners may use cookies or similar technologies according to their own policies. Do not submit application information except through the official application portal.</p>")));
app.get("/disclaimer", (req, res) => res.send(pageTemplate("Disclaimer", "<h1>Disclaimer</h1><p>Axom Careers is an independent informational website and is not affiliated with any government department. Details are collected automatically and may contain errors or omissions. Always verify eligibility, dates, fees and application instructions from the official notification before taking action.</p>")));
app.get("/terms", (req, res) => res.send(pageTemplate("Terms", "<h1>Terms of Use</h1><p>Information is provided for general guidance. Users must verify all details with the relevant recruiting authority. External websites are governed by their own terms and policies.</p>")));

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(`User-agent: *\nAllow: /\nSitemap: ${BASE_URL}/sitemap.xml`);
});

app.get("/sitemap.xml", (req, res) => {
  const urls = [
    `${BASE_URL}/`,
    `${BASE_URL}/about`,
    `${BASE_URL}/contact`,
    `${BASE_URL}/privacy`,
    `${BASE_URL}/disclaimer`,
    `${BASE_URL}/terms`,
    ...loadJobs().slice(0, 500).map(job => `${BASE_URL}/notice/${encodeURIComponent(job.id)}`),
    ...loadUpdates().slice(0, 500).map(item => `${BASE_URL}/updates/${encodeURIComponent(item.id)}`)
  ];
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(url => `<url><loc>${escapeHTML(url)}</loc></url>`).join("")}</urlset>`
  );
});

app.use(express.static(PUBLIC_DIR, { maxAge: "5m", etag: true }));

app.get("*", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"), error => {
    if (error && !res.headersSent) res.status(404).send("Page not found");
  });
});

app.use((error, req, res, next) => {
  console.error("Server error:", error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "An internal server error occurred." });
});

app.listen(PORT, () => {
  console.log(`Axom Careers ${VERSION} running on port ${PORT}`);
  setTimeout(() => runRefresh().catch(console.error), 15000);
});

cron.schedule("0 */3 * * *", () => {
  console.log("Starting scheduled three-hour refresh");
  runRefresh().catch(console.error);
});
