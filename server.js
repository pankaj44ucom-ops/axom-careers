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
const VERSION = "24.0";

const DATA_DIR = path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");

const FILES = {
  jobs: path.join(DATA_DIR, "jobs.json"),
  updates: path.join(DATA_DIR, "assamcareer-updates.json"),
  unverified: path.join(DATA_DIR, "unverified.json"),
  status: path.join(DATA_DIR, "status.json")
};

const SOURCES = [
  { name: "Assam Public Service Commission", domains: ["apsc.nic.in", "apscrecruitment.in"], urls: ["https://apsc.nic.in/", "https://apscrecruitment.in/"] },
  { name: "State Level Police Recruitment Board Assam", domains: ["slprbassam.in"], urls: ["https://slprbassam.in/"] },
  { name: "Directorate of Medical Education Assam", domains: ["dme.assam.gov.in"], urls: ["https://dme.assam.gov.in/"] },
  { name: "Directorate of Elementary Education Assam", domains: ["dee.assam.gov.in"], urls: ["https://dee.assam.gov.in/"] },
  { name: "National Health Mission Assam", domains: ["nhm.assam.gov.in"], urls: ["https://nhm.assam.gov.in/"] },
  { name: "Gauhati High Court", domains: ["ghconline.gov.in"], urls: ["https://ghconline.gov.in/"] },
  { name: "Board of Secondary Education Assam", domains: ["sebaonline.org"], urls: ["https://site.sebaonline.org/"] },
  { name: "Secondary Education Assam", domains: ["madhyamik.assam.gov.in"], urls: ["https://madhyamik.assam.gov.in/"] },
  { name: "Medical and Health Recruitment Board Assam", domains: ["mhrb.assam.gov.in"], urls: ["https://mhrb.assam.gov.in/"] }
];

const ASSAMCAREER_HOME = "https://www.assamcareer.com/";
const ASSAMCAREER_FEEDS = [
  "https://www.assamcareer.com/feeds/posts/default?alt=rss&max-results=100",
  "https://www.assamcareer.com/feeds/posts/default?alt=atom&max-results=100"
];
const ASSAMCAREER_HOSTS = ["assamcareer.com", "blogspot.com", "blogger.com"];
const TELEGRAM_URL = "https://t.me/s/AssamCareer";
const TELEGRAM_HOSTS = ["t.me", "telegram.me"];

const RECRUITMENT_WORDS = [
  "recruitment", "advertisement", "vacancy", "vacancies",
  "application invited", "online application", "apply online",
  "walk-in interview", "walk in interview", "engagement",
  "appointment", "selection", "grade iii", "grade-iii",
  "grade iv", "grade-iv", "employment notice",
  "career opportunity", "posts", "post of", "job notification"
];

const STRONG_RECRUITMENT_WORDS = [
  "applications are invited", "online applications are invited",
  "eligible candidates", "recruitment notification",
  "advertisement for recruitment", "number of vacancies",
  "no. of posts", "name of the post", "post name",
  "walk-in-interview", "walk in interview",
  "last date for submission", "last date to apply",
  "how to apply", "selection process", "educational qualification"
];

const GENERIC_PAGE_WORDS = [
  "job chart and responsibilities", "about us", "vision and mission",
  "functions and objectives", "history of the department",
  "contact us", "website information", "privacy policy",
  "sitemap", "latest updates", "submit job"
];

const BLOCKED_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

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
    return JSON.parse(fs.readFileSync(file, "utf8")) ?? fallback;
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

function decodeEntities(value = "") {
  return String(value)
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function cleanText(value = "") {
  return decodeEntities(String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/* Removes Telegram markup, promotional text and social counters. */
function cleanSecondaryText(value = "") {
  let text = String(value || "");

  text = text
    .replace(/data-(?:post|view|peer|message|album|reply|document|photo|media|webpage|channel|entity|timestamp)\s*=\s*["'][^"']*["']/gi, " ")
    .replace(/\bdata-[\w:-]+\s*=\s*["'][^"']*["']/gi, " ")
    .replace(/\bclass\s*=\s*["'][^"']*["']/gi, " ")
    .replace(/\bid\s*=\s*["'][^"']*["']/gi, " ")
    .replace(/\b(?:onclick|onload|style)\s*=\s*["'][^"']*["']/gi, " ");

  text = cleanText(text);

  const promotionalPatterns = [
    /join\s+our\s+(?:whatsapp|telegram)\s+channel[^.!?]*(?:https?:\/\/\S+)?/gi,
    /follow\s+us\s+on\s+(?:whatsapp|telegram)[^.!?]*(?:https?:\/\/\S+)?/gi,
    /https?:\/\/(?:tinyurl\.com|bit\.ly)\/\S+/gi,
    /join\s+our\s+channel[^.!?]*/gi,
    /subscribe\s+to\s+our\s+channel[^.!?]*/gi
  ];

  for (const pattern of promotionalPatterns) {
    text = text.replace(pattern, " ");
  }

  text = text
    .replace(/(?:❤|❤️|♥|👍|🔥|👏|😍|😁|🙏|💯)\s*\d+(?:\s+[\d,.]+[KMB]?)?/giu, " ")
    .replace(/\b\d+(?:\.\d+)?[KMB]\s*$/gi, " ")
    .replace(/\b\d+\s+views?\b/gi, " ")
    .replace(/\b\d+\s+reactions?\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s|:;,.–—-]+|[\s|:;,.–—-]+$/g, "")
    .trim();

  return text;
}

function removeRepeatedTitle(description, title) {
  let text = cleanSecondaryText(description);
  const cleanTitle = cleanSecondaryText(title);

  if (!text || !cleanTitle) return text;

  const escaped = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  text = text.replace(new RegExp("^" + escaped + "[\\s:|–—-]*", "i"), "");

  if (text.toLowerCase().startsWith(cleanTitle.toLowerCase())) {
    text = text.slice(cleanTitle.length).trim();
  }

  return text.replace(/\s+/g, " ").trim();
}

function sanitizeTitle(value = "") {
  let title = cleanSecondaryText(value);
  title = title.replace(/^(?:assamcareer\.com\s*)+/i, "").trim();
  title = title.replace(/\s*[|–—-]\s*assamcareer\.com\s*$/i, "").trim();
  return title.slice(0, 180) || "Assam recruitment update";
}

function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function safeURL(value, base) {
  try {
    if (!value) return null;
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
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return allowedHosts.some(domain => {
      domain = domain.toLowerCase().replace(/\.$/, "");
      return host === domain || host.endsWith("." + domain);
    });
  } catch {
    return false;
  }
}

function makeId(url) {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 18);
}

function isPDF(url, contentType = "") {
  return /\.pdf(?:$|[?#])/i.test(url || "") || /application\/pdf/i.test(contentType || "");
}

function getErrorChain(error) {
  const chain = [];
  let current = error;
  for (let i = 0; current && i < 6; i++) {
    chain.push({ code: current.code || "", message: current.message || String(current) });
    current = current.cause;
  }
  return chain;
}

function describeFetchError(error) {
  const chain = getErrorChain(error);
  const codes = chain.map(x => x.code).filter(Boolean);
  const messages = chain.map(x => x.message).filter(Boolean);
  const code = codes[0] || "";
  const message = messages.join(" -> ") || "Unknown network error";

  if (error?.name === "AbortError" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].some(x => codes.includes(x))) {
    return `Connection timeout: ${message}${code ? ` [${code}]` : ""}`;
  }
  if (["ENOTFOUND", "EAI_AGAIN"].some(x => codes.includes(x))) {
    return `DNS lookup failed: ${message}${code ? ` [${code}]` : ""}`;
  }
  if (["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID"].some(x => codes.includes(x))) {
    return `SSL certificate verification failed: ${message}${code ? ` [${code}]` : ""}`;
  }
  if (["ECONNRESET", "ECONNREFUSED", "UND_ERR_SOCKET"].some(x => codes.includes(x))) {
    return `Connection interrupted: ${message}${code ? ` [${code}]` : ""}`;
  }
  return `${message}${code ? ` [${code}]` : ""}`;
}

function isRetryableNetworkError(error) {
  const codes = getErrorChain(error).map(x => x.code);
  return [
    "ETIMEDOUT", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_SOCKET", "UND_ERR_ABORTED"
  ].some(x => codes.includes(x)) || error?.name === "AbortError";
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestWithRetry(url, timeoutMs) {
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/24.0; +https://axom-careers.onrender.com)",
          "Accept": "text/html,application/pdf,application/xml,text/xml,application/atom+xml,application/rss+xml,*/*",
          "Accept-Language": "en-IN,en;q=0.9"
        }
      });

      if ([408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
        const temporaryError = new Error(`Temporary HTTP ${response.status}`);
        temporaryError.retryable = true;
        throw temporaryError;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt >= 3 || !(error.retryable || isRetryableNetworkError(error))) throw error;
      console.warn(`Retry ${attempt}/2 for ${url}:`, describeFetchError(error));
      await wait(attempt * 1200);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error("Network request failed");
}

async function fetchPage(url, options = {}) {
  const maxBytes = options.maxBytes || 5 * 1024 * 1024;
  const timeoutMs = options.timeoutMs || 20000;
  const allowedHosts = options.allowedHosts || [];
  let current = safeURL(url);

  if (!current) throw new Error("Unsafe URL");

  for (let hop = 0; hop < 5; hop++) {
    if (allowedHosts.length && !hostAllowed(current, allowedHosts)) {
      throw new Error(`Redirect host not approved: ${new URL(current).hostname}. Allowed hosts: ${allowedHosts.join(", ")}`);
    }

    let response;
    try {
      response = await requestWithRetry(current, timeoutMs);
    } catch (error) {
      throw new Error(`Network request failed for ${current}: ${describeFetchError(error)}`, { cause: error });
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Redirect without location");
      const next = safeURL(location, current);
      if (!next) throw new Error("Unsafe redirect");
      current = next;
      continue;
    }

    if (!response.ok) throw new Error(`HTTP ${response.status} from ${current}`);

    const declaredSize = Number(response.headers.get("content-length") || 0);
    if (declaredSize > maxBytes) throw new Error(`Response too large: ${declaredSize} bytes`);

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error(`Response too large: ${buffer.length} bytes`);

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
    if (url) links.push({ url, text: cleanText(match[2]).slice(0, 250) });
  }

  const pdfRegex = /(?:https?:\/\/|\/)[^\s"'<>]+\.pdf(?:\?[^\s"'<>]*)?/gi;
  for (const match of html.matchAll(pdfRegex)) {
    const url = safeURL(match[0], pageURL);
    if (url && !links.some(link => link.url === url)) links.push({ url, text: "PDF notification" });
  }

  const unique = new Map();
  for (const link of links) if (!unique.has(link.url)) unique.set(link.url, link);
  return [...unique.values()];
}

function extractPageTitle(html) {
  const match = String(html || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : "";
}

function extractArticleHeading(html) {
  const h1 = String(html || "").match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) return cleanText(h1[1]);
  const og = String(html || "").match(/<meta\b[^>]*(?:property|name)=["']og:title["'][^>]*content=["']([^"']+)["']/i);
  return og ? cleanText(og[1]) : "";
}

function recruitmentScore(text) {
  const lower = String(text || "").toLowerCase();
  return RECRUITMENT_WORDS.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0);
}

function strongRecruitmentScore(text) {
  const lower = String(text || "").toLowerCase();
  return STRONG_RECRUITMENT_WORDS.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0);
}

function isGenericPage(title, text) {
  const combined = `${title} ${String(text || "").slice(0, 1200)}`.toLowerCase();
  return GENERIC_PAGE_WORDS.some(word => combined.includes(word));
}

function isDocumentListing(text) {
  const lower = String(text || "").toLowerCase();
  const pdfCount = (lower.match(/\.pdf/g) || []).length;
  return pdfCount >= 3 && (lower.includes("title size type") || lower.includes("document list") || lower.includes("last updated on"));
}

function isLikelyIndividualNotice(title, text, url) {
  if (isPDF(url)) return true;
  if (isGenericPage(title, text) || isDocumentListing(text)) return false;
  const strongScore = strongRecruitmentScore(`${title} ${text}`);
  const generalScore = recruitmentScore(`${title} ${text}`);
  return strongScore >= 2 || (strongScore >= 1 && generalScore >= 3);
}

function extractField(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const value = cleanText(match[1]).replace(/^[\s:–—-]+/, "").replace(/[.;,]+$/, "").slice(0, 500);
      if (value && value.length > 1) return value;
    }
  }
  return "";
}

function findBestLink(links, type) {
  const scored = links.map(link => {
    const value = `${link.text} ${link.url}`.toLowerCase();
    let score = 0;

    if (type === "apply") {
      if (/\bapply online\b/.test(value)) score += 15;
      if (/\bonline application\b/.test(value)) score += 12;
      if (/\bapply\b/.test(value)) score += 8;
      if (/application form|registration|register/.test(value)) score += 5;
      if (/login|candidate-login/.test(value)) score += 2;
      if (/\.pdf(?:$|[?#])/.test(value)) score -= 30;
      if (/home|contact|about|feedback/.test(value)) score -= 10;
    }

    if (type === "pdf") {
      if (isPDF(link.url)) score += 15;
      if (/notification|advertisement|advert|recruitment/.test(value)) score += 6;
      if (/appointment|joining|selected candidate|result/.test(value)) score -= 5;
    }

    if (type === "notification") {
      if (/notification/.test(value)) score += 12;
      if (/advertisement|advert\b/.test(value)) score += 11;
      if (/recruitment|employment notice/.test(value)) score += 8;
      if (/notice/.test(value)) score += 5;
      if (isPDF(link.url)) score += 5;
      if (/apply|login|registration|result|appointment/.test(value)) score -= 8;
    }

    return { ...link, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.length && scored[0].score > 0 ? scored[0] : null;
}

function extractRecruitmentDetails(text, links = [], pageURL = "", documentURL = "") {
  const source = cleanText(text).slice(0, 60000);

  const postName = extractField(source, [
    /(?:name of the post|name of post|post name|name of posts?)\s*[:\-–]\s*([^.;]{3,200})/i,
    /(?:recruitment for|applications? are invited for)\s+([^.;]{3,180})/i,
    /(?:engagement of|appointment of)\s+([^.;]{3,180})/i
  ]);

  const vacancies = extractField(source, [
    /(?:total\s*)?(?:number of vacancies|no\.?\s*of\s*posts|no\.?\s*of vacancies|total posts|vacancies)\s*[:\-–]?\s*(\d{1,6}(?:\s*(?:posts?|vacancies))?)/i,
    /(\d{1,6})\s+(?:posts?|vacancies)\b/i
  ]);

  const qualification = extractField(source, [
    /(?:educational qualification|minimum qualification|essential qualification|required qualification|qualification)\s*[:\-–]\s*([\s\S]{5,600}?)(?=\b(?:age limit|salary|pay scale|application fee|last date|selection process|how to apply)\b|$)/i,
    /(?:educational qualification|essential qualification)\s+([\s\S]{5,400}?)(?=\b(?:age limit|salary|pay scale|application fee|last date|selection process)\b|$)/i
  ]);

  const ageLimit = extractField(source, [
    /(?:age limit|age criteria|age as on[^:]{0,70})\s*[:\-–]?\s*([^.;]{3,220})/i,
    /(?:minimum age|maximum age)\s*[:\-–]?\s*([^.;]{3,180})/i
  ]);

  const salary = extractField(source, [
    /(?:pay scale|salary|remuneration|pay band|monthly remuneration|pay matrix)\s*[:\-–]?\s*([^.;]{3,220})/i
  ]);

  const applicationFee = extractField(source, [
    /(?:application fee|examination fee|processing fee|application charges)\s*[:\-–]?\s*([^.;]{2,220})/i
  ]);

  const startDate = extractField(source, [
    /(?:online application starts?|starting date|opening date|date of commencement|application start date|submission starts?)\s*[:\-–]?\s*([^.;]{3,150})/i,
    /(?:from|w\.e\.f\.|with effect from)\s+(\d{1,2}[\s/-][A-Za-z]+\s*,?\s*20\d{2})/i
  ]);

  const lastDate = extractField(source, [
    /(?:last date(?: for submission of application)?|closing date|deadline|last date to apply|closing date for application|apply before)\s*[:\-–]?\s*([^.;]{3,160})/i
  ]);

  const selectionProcess = extractField(source, [
    /(?:selection process|mode of selection|method of selection|procedure of selection)\s*[:\-–]?\s*([\s\S]{5,400}?)(?=\b(?:application fee|how to apply|important dates|last date|age limit|salary)\b|$)/i
  ]);

  const applyLink = findBestLink(links, "apply");
  const pdfLink = findBestLink(links, "pdf");
  const notificationLink = findBestLink(links, "notification");
  const directPDF = isPDF(documentURL) ? documentURL : "";

  return {
    postName, vacancies, qualification, ageLimit, salary, applicationFee,
    startDate, lastDate, selectionProcess,
    applyUrl: safeURL(applyLink?.url || ""),
    notificationUrl: safeURL(notificationLink?.url || directPDF || ""),
    pdfUrl: safeURL(pdfLink?.url || directPDF || "")
  };
}

function summaryFromText(text, max = 650) {
  const cleaned = cleanText(text);
  if (!cleaned) return "Recruitment notice discovered. Please check the official notification for complete details.";
  return cleaned.length > max ? cleaned.slice(0, max).replace(/\s+\S*$/, "") + "…" : cleaned;
}

function loadJobs() {
  const jobs = readJSON(FILES.jobs, []);
  if (!Array.isArray(jobs)) return [];

  return jobs.map(job => ({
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
    notificationUrl: safeURL(job.notificationUrl || ""),
    pdfUrl: safeURL(job.pdfUrl || (isPDF(job.url || "") ? job.url : "")),
    verificationStatus: job.verificationStatus || "Automatically collected. Please verify the official notification."
  }));
}

function saveJobs(jobs) {
  writeJSON(FILES.jobs, jobs);
}

function sanitizeStoredUpdate(item) {
  const title = sanitizeTitle(item.originalTitle || item.title || "");
  const oldDescription = item.description || item.originalDescription || "";
  let description = removeRepeatedTitle(oldDescription, title);

  if (
    /data-post|data-view|join our whatsapp|join our telegram|tinyurl\.com|telegram\.org|views?\s*$/i.test(oldDescription) ||
    /(?:❤|❤️|♥)\s*\d+/u.test(oldDescription)
  ) {
    description = "";
  }

  const originalDescription = removeRepeatedTitle(item.originalDescription || "", title);

  return {
    ...item,
    title,
    originalTitle: title,
    description: description.slice(0, 1000),
    originalDescription: originalDescription.slice(0, 2000),
    category: classifyAssamCareerItem(title, description || originalDescription)
  };
}

function loadUpdates() {
  const updates = readJSON(FILES.updates, []);
  if (!Array.isArray(updates)) return [];
  return updates.map(sanitizeStoredUpdate);
}

function hasUsefulDetails(job) {
  return Boolean(job.postName || job.vacancies || job.qualification || job.ageLimit || job.lastDate);
}

function isBadOldRecord(job) {
  const title = String(job.title || "");
  const text = String(job.fullText || job.description || "");
  const url = String(job.url || "");
  if (!url || !safeURL(url)) return true;
  if (!isPDF(url) && isGenericPage(title, text)) return true;
  if (!isPDF(url) && isDocumentListing(text) && !hasUsefulDetails(job)) return true;
  return false;
}

function deduplicateJobs(jobs) {
  const byURL = new Map();

  for (const job of jobs) {
    if (!job || !job.url) continue;
    const url = safeURL(job.url);
    if (!url) continue;
    const previous = byURL.get(url);

    if (!previous) {
      byURL.set(url, { ...job, url });
      continue;
    }

    const score = item => [
      item.postName, item.vacancies, item.qualification, item.ageLimit,
      item.lastDate, item.applyUrl, item.pdfUrl
    ].filter(Boolean).length;

    if (score(job) > score(previous)) byURL.set(url, { ...previous, ...job, url });
  }

  const result = [];
  const usedIds = new Set();

  for (const job of byURL.values()) {
    let id = job.id || makeId(job.url);
    if (usedIds.has(id)) id = makeId(job.url);
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    result.push({ ...job, id });
  }
  return result;
}

function candidateLinkScore(link) {
  const value = `${link.text} ${link.url}`.toLowerCase();
  if (/job chart|responsibilities|about us|vision|mission|contact us/.test(value)) return -100;

  let score = 0;
  if (/recruitment|advertisement|vacancy|vacancies/.test(value)) score += 5;
  if (/application invited|apply online|walk.?in interview/.test(value)) score += 5;
  if (/grade.?iii|grade.?iv/.test(value)) score += 4;
  if (/notification|employment notice/.test(value)) score += 4;
  if (/\.pdf(?:$|[?#])/.test(value)) score += 6;
  if (/result|appointment|joining|answer key|admit card/.test(value)) score -= 5;
  return score;
}

function candidateLinksFromPage(links) {
  return links.map(link => ({ ...link, score: candidateLinkScore(link) }))
    .filter(link => link.score >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, 25);
}

function makeJobRecord({ resultURL, pageURL, source, documentText, details }) {
  const title = details.postName || extractPageTitle(documentText) ||
    summaryFromText(documentText, 110) || "Recruitment notice";

  return {
    id: makeId(resultURL),
    title: String(title).slice(0, 180),
    organisation: source.name,
    description: summaryFromText(documentText, 850),
    fullText: cleanText(documentText).slice(0, 15000),
    ...details,
    url: resultURL,
    sourceDomain: new URL(resultURL).hostname,
    sourcePage: pageURL,
    dateFound: new Date().toISOString(),
    verified: false,
    verificationStatus: "Automatically collected from an official source. Verify all details in the original notification."
  };
}

async function inspectNoticePage(url, source) {
  const result = await fetchPage(url, { allowedHosts: source.domains, maxBytes: 8 * 1024 * 1024 });

  if (isPDF(result.url, result.contentType)) {
    const parsed = await pdfParse(result.buffer);
    const documentText = cleanText(parsed.text || "");
    if (!documentText || documentText.length < 80) return null;
    if (strongRecruitmentScore(documentText) < 1 && recruitmentScore(documentText) < 2) return null;

    const details = extractRecruitmentDetails(documentText, [], result.url, result.url);
    return makeJobRecord({ resultURL: result.url, pageURL: result.url, source, documentText, details });
  }

  const pageTitle = extractPageTitle(result.text);
  const pageText = cleanText(result.text);
  if (!isLikelyIndividualNotice(pageTitle, pageText, result.url)) return null;

  const links = extractLinks(result.text, result.url);
  const relevantLinks = links.filter(link => {
    const value = `${link.text} ${link.url}`.toLowerCase();
    return isPDF(link.url) || /apply online|application form|registration|notification|advertisement|recruitment|download/i.test(value);
  });

  const pdfLink = findBestLink(relevantLinks, "pdf");
  let documentText = pageText;
  let documentURL = result.url;

  if (pdfLink && isPDF(pdfLink.url)) {
    try {
      const pdfResult = await fetchPage(pdfLink.url, { allowedHosts: source.domains, maxBytes: 8 * 1024 * 1024 });
      if (isPDF(pdfResult.url, pdfResult.contentType)) {
        const parsed = await pdfParse(pdfResult.buffer);
        const pdfText = cleanText(parsed.text || "");
        if (pdfText.length > 100) {
          documentText = pdfText;
          documentURL = pdfResult.url;
        }
      }
    } catch (error) {
      console.warn("Notice PDF could not be read:", describeFetchError(error));
    }
  }

  const details = extractRecruitmentDetails(documentText, relevantLinks, result.url, documentURL);
  if (strongRecruitmentScore(documentText) < 1 && recruitmentScore(documentText) < 2 && !details.postName) return null;

  return makeJobRecord({ resultURL: documentURL, pageURL: result.url, source, documentText, details });
}

function mergeJob(oldJob, newJob) {
  const merged = { ...oldJob };
  const fields = [
    "title", "organisation", "description", "fullText", "postName", "vacancies",
    "qualification", "ageLimit", "salary", "applicationFee", "startDate",
    "lastDate", "selectionProcess", "applyUrl", "notificationUrl", "pdfUrl",
    "sourcePage", "sourceDomain"
  ];

  for (const field of fields) {
    const value = newJob[field];
    if (value !== undefined && value !== null && String(value).trim() !== "") merged[field] = value;
  }

  merged.id = oldJob.id || newJob.id;
  merged.url = newJob.url || oldJob.url;
  merged.dateFound = oldJob.dateFound || newJob.dateFound;
  merged.verified = false;
  merged.verificationStatus = newJob.verificationStatus;
  return merged;
}

function hasMissingDetails(job) {
  return !job.postName || !job.qualification || !job.ageLimit ||
    !job.lastDate || !job.applyUrl || !job.pdfUrl;
}

async function scanOfficialSources() {
  const original = deduplicateJobs(loadJobs());
  const existing = original.filter(job => !isBadOldRecord(job));
  const byURL = new Map(existing.map(job => [job.url, job]));
  const discovered = [];
  const errors = [];
  const checked = new Set();

  for (const source of SOURCES) {
    for (const sourceURL of source.urls) {
      try {
        const page = await fetchPage(sourceURL, { allowedHosts: source.domains, maxBytes: 5 * 1024 * 1024 });
        const candidates = candidateLinksFromPage(extractLinks(page.text, page.url));

        for (const candidate of candidates) {
          if (checked.has(candidate.url)) continue;
          checked.add(candidate.url);

          const oldJob = byURL.get(candidate.url);
          if (oldJob && !hasMissingDetails(oldJob)) continue;

          try {
            const job = await inspectNoticePage(candidate.url, source);
            if (!job) continue;
            const existingJob = byURL.get(job.url) || oldJob;
            const finalJob = existingJob ? mergeJob(existingJob, job) : job;
            byURL.set(finalJob.url, finalJob);
            discovered.push(finalJob);
          } catch (error) {
            errors.push({ url: candidate.url, error: describeFetchError(error) });
          }
        }
      } catch (error) {
        errors.push({ url: sourceURL, error: describeFetchError(error) });
      }
    }
  }

  const combined = deduplicateJobs([
    ...discovered,
    ...existing.filter(job => !isBadOldRecord(job))
  ]).slice(0, 1000);

  saveJobs(combined);
  writeJSON(FILES.unverified, combined.filter(job => !job.verified));

  return {
    checkedSources: SOURCES.length,
    checkedCandidatePages: checked.size,
    discovered: discovered.length,
    removedInvalidRecords: original.length - existing.length,
    totalJobs: combined.length,
    errors: errors.length,
    errorDetails: errors.slice(0, 30)
  };
}

/* ASSAMCAREER IMPORTER 24.0 */

function decodeXML(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function xmlTag(block, names) {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = block.match(new RegExp(
      `<(?:[\\w.-]+:)?${escaped}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${escaped}\\s*>`, "i"
    ));
    if (match) return cleanText(decodeXML(match[1]));
  }
  return "";
}

function extractFeedLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)];
  if (!links.length) return "";

  const preferred = links.find(match =>
    !/\brel=["'](?:self|hub)["']/i.test(match[1]) &&
    !/\btype=["']application\/atom\+xml["']/i.test(match[1])
  ) || links[0];

  const href = preferred[1].match(/\bhref=["']([^"']+)["']/i);
  if (href) return decodeXML(href[1]);
  return cleanText(decodeXML(preferred[0].replace(/<\/?link[^>]*>/gi, "")));
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isAssamCareerArticle(url, title = "") {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    if (!hostAllowed(url, ASSAMCAREER_HOSTS)) return false;
    if (
      pathname === "/" || pathname.startsWith("/p/") ||
      pathname.startsWith("/search") || pathname.startsWith("/feeds/") ||
      pathname.includes("/label/") || pathname.includes("/category/")
    ) return false;
    if (!/\/20\d{2}\/\d{1,2}\//.test(pathname)) return false;
    if (/about|contact|privacy|disclaimer|terms|sitemap|latest-updates/i.test(title + pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

function classifyAssamCareerItem(title, description = "") {
  const text = `${title} ${description}`.toLowerCase();

  if (/question papers?|previous year papers?|old question papers?|answer keys?|admit cards?|syllabus|exam papers?/.test(text)) {
    return "Exam Resources";
  }
  if (/\bresult\b|\bmerit list\b|\bselected candidates?\b/.test(text)) return "Results";
  if (/\badmission\b|\badmit\b|\bentrance exam\b/.test(text)) return "Admissions";
  return "Jobs";
}

function isRecruitmentUpdate(title, description = "") {
  const combined = `${title} ${description}`.toLowerCase();

  const excluded = [
    "privacy policy", "disclaimer", "contact us", "about us",
    "sitemap", "job chart", "responsibilities", "submit job"
  ];

  if (excluded.some(word => combined.includes(word))) return false;

  const positive = [
    "recruitment", "vacancy", "vacancies", "posts", "post of",
    "job notification", "apply online", "application",
    "walk-in", "walk in interview", "advertisement",
    "grade iii", "grade iv", "selection", "career",
    "employment notification", "question paper", "question papers",
    "answer key", "admit card", "syllabus", "result", "merit list"
  ];

  return positive.some(word => combined.includes(word));
}

function makeSecondaryRecord(url, title, description, publishedDate = "") {
  const safeTitle = sanitizeTitle(title);
  const cleanDescription = removeRepeatedTitle(description, safeTitle);

  return {
    id: makeId(url),
    title: safeTitle,
    originalTitle: safeTitle,
    organisation: "AssamCareer.com",
    category: classifyAssamCareerItem(safeTitle, cleanDescription),
    description: summaryFromText(cleanDescription || "Update discovered. Open the article for complete details.", 1000),
    originalDescription: cleanDescription.slice(0, 2000),
    url,
    sourceDomain: new URL(url).hostname,
    publishedDate,
    dateFound: new Date().toISOString(),
    sourceType: "Secondary source",
    feedEligible: true,
    verified: false,
    verificationStatus: "Discovered from AssamCareer.com or its public channel. This is a secondary source, not official verification."
  };
}

function parseFeed(xml) {
  const items = [];
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];

  for (const block of blocks) {
    const title = xmlTag(block, ["title"]);
    const description = xmlTag(block, ["description", "summary", "content", "encoded"]);
    const published = xmlTag(block, ["pubDate", "published", "updated", "date"]);
    let url = xmlTag(block, ["link"]);
    if (!url) url = extractFeedLink(block);

    const safe = safeURL(url);
    if (!safe || !hostAllowed(safe, ASSAMCAREER_HOSTS)) continue;
    if (!isAssamCareerArticle(safe, title)) continue;

    const date = parseDate(published);
    if (date && date.getTime() < Date.now() - 550 * 86400000) continue;
    if (!isRecruitmentUpdate(title, description)) continue;

    items.push(makeSecondaryRecord(safe, title, description, published));
  }
  return items;
}

function parseAssamCareerHomepage(html, pageURL) {
  const links = extractLinks(html, pageURL);
  const items = [];
  const seen = new Set();

  for (const link of links) {
    if (!isAssamCareerArticle(link.url, link.text)) continue;
    if (!link.text || link.text.length < 5) continue;
    if (!isRecruitmentUpdate(link.text, "")) continue;
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    items.push(makeSecondaryRecord(link.url, link.text, "", ""));
  }
  return items;
}

/* Telegram parser: capture the entire opening element, not the middle of its attributes. */
function parseTelegramChannel(html) {
  const items = [];
  const seen = new Set();
  const markers = [...html.matchAll(/data-post=["']AssamCareer\/(\d+)["']/gi)];

  for (let i = 0; i < markers.length; i++) {
    const markerIndex = markers[i].index;
    const start = html.lastIndexOf("<", markerIndex);
    const end = i + 1 < markers.length
      ? html.lastIndexOf("<", markers[i + 1].index)
      : html.length;

    const block = html.slice(Math.max(0, start), end > start ? end : html.length);
    const messageText = cleanSecondaryText(block);
    if (!messageText) continue;

    const links = extractLinks(block, TELEGRAM_URL);

    for (const link of links) {
      if (!isAssamCareerArticle(link.url, link.text)) continue;
      if (seen.has(link.url)) continue;

      const articleTitle = sanitizeTitle(
        link.text && !/^https?:\/\//i.test(link.text)
          ? link.text
          : messageText.slice(0, 180)
      );

      const dateMatch = block.match(/<time\b[^>]*datetime=["']([^"']+)["']/i);
      const published = dateMatch ? dateMatch[1] : "";
      const date = parseDate(published);
      if (date && date.getTime() < Date.now() - 120 * 86400000) continue;

      seen.add(link.url);
      items.push(makeSecondaryRecord(
        link.url,
        articleTitle,
        removeRepeatedTitle(messageText, articleTitle).slice(0, 1200),
        published
      ));
    }
  }
  return items;
}

/* Prefer the article body, not Blogger navigation, sidebar or footer text. */
function extractArticleText(html) {
  let source = String(html || "");

  source = source
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  const selectors = [
    /<div\b[^>]*(?:class|id)=["'][^"']*(?:post-body|post-body-container|post-content|entry-content|article-body)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    /<article\b[^>]*>([\s\S]*?)<\/article>/i,
    /<main\b[^>]*>([\s\S]*?)<\/main>/i
  ];

  for (const pattern of selectors) {
    const match = source.match(pattern);
    if (match && match[1] && cleanText(match[1]).length > 100) {
      source = match[1];
      break;
    }
  }

  source = source
    .replace(/<(?:div|section|ul|ol)\b[^>]*(?:class|id)=["'][^"']*(?:sidebar|widget|comment|share|related|popular-post|blog-pager|post-footer|post-labels)[^"']*["'][^>]*>[\s\S]*?<\/(?:div|section|ul|ol)>/gi, " ")
    .replace(/<a\b[^>]*href=["']https?:\/\/(?:tinyurl\.com|bit\.ly)[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, " ");

  return cleanSecondaryText(source);
}

function isValidStoredUpdate(item) {
  if (!item || !item.url || !safeURL(item.url)) return false;
  if (!isAssamCareerArticle(item.url, item.originalTitle || item.title || "")) return false;

  const title = item.originalTitle || item.title || "";
  const description = item.originalDescription || item.description || "";
  return item.feedEligible === true || isRecruitmentUpdate(title, description);
}

function needsUpdateCleanup(item) {
  const fields = [
    item.title, item.originalTitle, item.description,
    item.originalDescription, item.fullText
  ].filter(Boolean).join(" ");

  return /data-post|data-view|join our whatsapp|join our telegram|tinyurl\.com|(?:❤|❤️|♥)\s*\d+/iu.test(fields) ||
    (item.description && item.title && item.description.toLowerCase().startsWith(item.title.toLowerCase()));
}

async function enrichAssamCareerArticle(item) {
  try {
    const page = await fetchPage(item.url, {
      allowedHosts: ASSAMCAREER_HOSTS,
      maxBytes: 5 * 1024 * 1024,
      timeoutMs: 15000
    });

    const text = extractArticleText(page.text);
    const links = extractLinks(page.text, page.url);
    const articleLinks = links.filter(link => {
      const value = `${link.text} ${link.url}`.toLowerCase();
      return isPDF(link.url) || /apply online|application form|notification|advertisement|recruitment/i.test(value);
    });

    const details = extractRecruitmentDetails(text, articleLinks, page.url, "");
    const heading = extractArticleHeading(page.text);
    const pageTitle = extractPageTitle(page.text);
    const candidateTitle = sanitizeTitle(heading || pageTitle || item.title);
    const title = candidateTitle.length > 4 ? candidateTitle : sanitizeTitle(item.title);

    let description = removeRepeatedTitle(text, title);
    if (description.length < 40) {
      description = "This update is available on the original article. Please open the source page for complete information.";
    }

    return {
      ...item,
      title,
      originalTitle: title,
      organisation: "AssamCareer.com",
      category: classifyAssamCareerItem(title, description),
      description: summaryFromText(description, 1000),
      originalDescription: "",
      postName: details.postName || item.postName || "",
      vacancies: details.vacancies || item.vacancies || "",
      qualification: details.qualification || item.qualification || "",
      ageLimit: details.ageLimit || item.ageLimit || "",
      salary: details.salary || item.salary || "",
      applicationFee: details.applicationFee || item.applicationFee || "",
      startDate: details.startDate || item.startDate || "",
      lastDate: details.lastDate || item.lastDate || "",
      selectionProcess: details.selectionProcess || item.selectionProcess || "",
      applyUrl: details.applyUrl || item.applyUrl || "",
      notificationUrl: details.notificationUrl || item.notificationUrl || "",
      pdfUrl: details.pdfUrl || item.pdfUrl || "",
      sourcePage: page.url,
      fullText: text.slice(0, 12000),
      sourceType: "Secondary source",
      feedEligible: true,
      verified: false,
      verificationStatus: "Details extracted from AssamCareer.com. This is a secondary source, not independent official verification."
    };
  } catch (error) {
    console.warn("AssamCareer article could not be inspected:", item.url, describeFetchError(error));

    const safeItem = sanitizeStoredUpdate(item);
    return {
      ...safeItem,
      description: safeItem.description ||
        "This update was discovered from AssamCareer.com. Open the original article for complete information.",
      originalDescription: "",
      feedEligible: true,
      sourceType: "Secondary source",
      verified: false,
      verificationStatus: "The article page could not be inspected automatically. Please verify the original article and official notification."
    };
  }
}

function mergeUpdate(oldItem, newItem) {
  const merged = { ...oldItem };

  for (const [key, value] of Object.entries(newItem)) {
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      merged[key] = value;
    }
  }

  merged.id = oldItem.id || newItem.id;
  merged.originalTitle = newItem.originalTitle || oldItem.originalTitle || oldItem.title;
  merged.originalDescription = newItem.originalDescription || "";
  merged.feedEligible = true;
  merged.sourceType = "Secondary source";
  merged.verified = false;
  return merged;
}

async function importAssamCareer() {
  const existing = loadUpdates();
  const known = new Set(existing.filter(item => item?.url).map(item => item.url));
  const found = [];
  const errors = [];

  let discoveredFromHomepage = 0;
  let discoveredFromFeed = 0;
  let discoveredFromTelegram = 0;
  let cleanedExisting = 0;

  let homepageWorked = false;

  try {
    const homepage = await fetchPage(ASSAMCAREER_HOME, {
      allowedHosts: ASSAMCAREER_HOSTS,
      maxBytes: 5 * 1024 * 1024,
      timeoutMs: 20000
    });

    homepageWorked = true;
    const homepageItems = parseAssamCareerHomepage(homepage.text, homepage.url);

    for (const item of homepageItems) {
      if (known.has(item.url)) continue;
      found.push(item);
      known.add(item.url);
      discoveredFromHomepage++;
    }

    console.log(`AssamCareer homepage: ${homepageItems.length} valid articles; ${discoveredFromHomepage} new`);
  } catch (error) {
    const message = describeFetchError(error);
    errors.push({ url: ASSAMCAREER_HOME, error: message });
    console.warn("AssamCareer homepage error:", message);
  }

  if (!homepageWorked || found.length === 0) {
    for (const feedURL of ASSAMCAREER_FEEDS) {
      try {
        const response = await fetchPage(feedURL, {
          allowedHosts: ASSAMCAREER_HOSTS,
          maxBytes: 4 * 1024 * 1024,
          timeoutMs: 15000
        });

        const parsedItems = parseFeed(response.text);
        for (const item of parsedItems) {
          if (known.has(item.url)) continue;
          found.push(item);
          known.add(item.url);
          discoveredFromFeed++;
        }

        console.log(`AssamCareer feed: ${parsedItems.length} valid articles`);
      } catch (error) {
        const message = describeFetchError(error);
        errors.push({ url: feedURL, error: message });
        console.warn("AssamCareer feed error:", message);
      }
    }
  }

  if (found.length === 0) {
    try {
      const telegram = await fetchPage(TELEGRAM_URL, {
        allowedHosts: TELEGRAM_HOSTS,
        maxBytes: 5 * 1024 * 1024,
        timeoutMs: 20000
      });

      const telegramItems = parseTelegramChannel(telegram.text);
      for (const item of telegramItems) {
        if (known.has(item.url)) continue;
        found.push(item);
        known.add(item.url);
        discoveredFromTelegram++;
      }

      console.log(`AssamCareer Telegram: ${telegramItems.length} valid article links; ${discoveredFromTelegram} new`);
    } catch (error) {
      const message = describeFetchError(error);
      errors.push({ url: TELEGRAM_URL, error: message });
      console.warn("AssamCareer Telegram error:", message);
    }
  }

  /* Re-fetch previously saved polluted records to replace their descriptions with article text. */
  const oldDirty = existing.filter(item => needsUpdateCleanup(item));
  const oldToClean = oldDirty.slice(0, 30);
  const cleanedByURL = new Map();

  for (const item of oldToClean) {
    const cleanItem = await enrichAssamCareerArticle(item);
    cleanedByURL.set(item.url, cleanItem);
    cleanedExisting++;
  }

  const enriched = [];
  for (const item of found.slice(0, 30)) {
    enriched.push(await enrichAssamCareerArticle(item));
  }

  const combinedByURL = new Map();

  for (const oldItem of existing) {
    if (!isValidStoredUpdate(oldItem)) continue;

    const cleaned = cleanedByURL.get(oldItem.url);
    combinedByURL.set(oldItem.url, cleaned || sanitizeStoredUpdate(oldItem));
  }

  for (const item of enriched) {
    if (!isValidStoredUpdate(item)) continue;
    const previous = combinedByURL.get(item.url);
    combinedByURL.set(item.url, previous ? mergeUpdate(previous, item) : item);
  }

  const combined = [...combinedByURL.values()]
    .map(sanitizeStoredUpdate)
    .sort((a, b) => {
      const dateA = parseDate(a.publishedDate)?.getTime() || 0;
      const dateB = parseDate(b.publishedDate)?.getTime() || 0;
      return dateB - dateA;
    })
    .slice(0, 500);

  writeJSON(FILES.updates, combined);

  console.log(
    `AssamCareer completed: homepage=${discoveredFromHomepage}, feed=${discoveredFromFeed}, Telegram=${discoveredFromTelegram}, new=${enriched.length}, oldCleaned=${cleanedExisting}, saved=${combined.length}`
  );

  return {
    discoveredFromHomepage,
    discoveredFromFeed,
    discoveredFromTelegram,
    imported: enriched.length,
    cleanedExisting,
    total: combined.length,
    previouslyStored: existing.length,
    rejectedOrFiltered: Math.max(0, existing.length + enriched.length - combined.length),
    errors: errors.length,
    errorDetails: errors
  };
}

let refreshRunning = false;

async function runRefresh() {
  if (refreshRunning) return { alreadyRunning: true };

  refreshRunning = true;
  const status = readJSON(FILES.status, {});
  status.refreshInProgress = true;
  status.lastStarted = new Date().toISOString();
  writeJSON(FILES.status, status);

  try {
    const [official, updates] = await Promise.allSettled([
      scanOfficialSources(),
      importAssamCareer()
    ]);

    const result = {
      version: VERSION,
      lastChecked: new Date().toISOString(),
      refreshInProgress: false,
      official: official.status === "fulfilled" ? official.value : { error: describeFetchError(official.reason) },
      assamcareer: updates.status === "fulfilled" ? updates.value : { error: describeFetchError(updates.reason) }
    };

    writeJSON(FILES.status, result);
    console.log("Refresh completed:", JSON.stringify(result));
    return result;
  } catch (error) {
    const result = {
      version: VERSION,
      lastChecked: new Date().toISOString(),
      refreshInProgress: false,
      error: describeFetchError(error)
    };
    writeJSON(FILES.status, result);
    console.error("Refresh failed:", result.error);
    return result;
  } finally {
    refreshRunning = false;
  }
}

/* DETAIL PAGES */

function findById(items, id) {
  return items.find(item => item.id === id);
}

function fieldRow(label, value) {
  const display = value && String(value).trim() ? value : "Not available in the collected notice";
  return `<div class="detail-field"><span class="field-label">${escapeHTML(label)}</span><strong>${escapeHTML(display)}</strong></div>`;
}

function buttonLink(label, url, className = "action-button") {
  const safe = safeURL(url);
  if (!safe) return "";
  return `<a class="${className}" href="${escapeHTML(safe)}" target="_blank" rel="noopener noreferrer">${escapeHTML(label)}</a>`;
}

function actionSection(item) {
  const apply = buttonLink("Apply Online", item.applyUrl, "action-button primary");
  const notification = buttonLink("Official Notification", item.notificationUrl, "action-button");
  const pdf = buttonLink("Download PDF", item.pdfUrl, "action-button");
  const source = buttonLink("Source Page", item.sourcePage, "action-button secondary");

  return `
    <section class="action-panel">
      <h2>Important Links</h2>
      <div class="action-links">${apply}${notification}${pdf}${source}</div>
      ${!apply ? '<p class="link-note">An Apply Online link was not identified. Please check the official notification.</p>' : ""}
      ${!notification ? '<p class="link-note">A separate notification link was not identified.</p>' : ""}
      ${!pdf ? '<p class="link-note">A separate PDF download link was not identified.</p>' : ""}
    </section>`;
}

function pageTemplate(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#126b43">
<meta name="description" content="Axom Careers - Assam jobs, recruitment notices and career updates">
<title>${escapeHTML(title)} | Axom Careers</title>
<style>
*{box-sizing:border-box}
html{font-size:16px;-webkit-text-size-adjust:100%;scroll-behavior:smooth}
body{margin:0;background:#f3f6f4;color:#202b25;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.7}
.site-header{min-height:62px;padding:12px max(18px,calc((100% - 1050px)/2));background:#126b43;color:white;display:flex;align-items:center;justify-content:space-between;gap:15px}
.site-header a{color:white;text-decoration:none;font-weight:700;font-size:15px}
.site-header .brand{font-size:21px}
.detail-container{width:min(100% - 28px,900px);margin:25px auto 40px;background:#fff;padding:30px;border:1px solid #e1e9e3;border-radius:14px;box-shadow:0 5px 22px rgba(20,50,30,.06)}
.notice-label{display:inline-block;background:#e5f5eb;color:#126b43;font-size:12px;font-weight:800;letter-spacing:.6px;padding:7px 11px;border-radius:5px;margin-bottom:13px}
h1{color:#153d29;font-size:clamp(24px,4vw,34px);line-height:1.3;margin:5px 0 12px;overflow-wrap:anywhere}
h2{color:#174b30;font-size:21px;line-height:1.4;margin:28px 0 13px}
p{font-size:16px;line-height:1.8;margin:12px 0;overflow-wrap:anywhere}
.muted{color:#617066}.small{font-size:13px}
.notice-warning{background:#fff8e7;border-left:4px solid #e5a323;color:#654b16;border-radius:6px;padding:13px 15px;margin:20px 0;font-size:14px;line-height:1.65}
.details-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:22px 0}
.detail-field{min-width:0;background:#f6f9f7;border:1px solid #e1eae3;border-radius:9px;padding:14px 15px}
.field-label{display:block;color:#607166;font-size:13px;font-weight:700;margin-bottom:5px}
.detail-field strong{display:block;color:#173e29;font-size:15px;line-height:1.6;overflow-wrap:anywhere}
.action-panel{margin:25px 0;padding:18px;background:#f3f8f4;border:1px solid #dce9df;border-radius:10px}
.action-panel h2{margin:0 0 13px}
.action-links{display:flex;flex-wrap:wrap;gap:10px}
.action-button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 16px;border-radius:7px;background:#e5efe8;color:#174b30;text-decoration:none;font-weight:700;font-size:14px;border:1px solid #cdded1;line-height:1.4;text-align:center}
.action-button.primary{color:#fff;background:#087b45;border-color:#087b45}
.action-button.secondary{background:#fff}
.action-button:hover{filter:brightness(.96)}
.link-note{font-size:13px;color:#596a5e;margin:12px 0 0}
.full-notice{margin-top:20px;border:1px solid #dce6df;border-radius:8px;padding:14px;background:#fafcfb}
.full-notice summary{cursor:pointer;color:#126b43;font-weight:700;font-size:15px}
.full-notice p{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.8}
.back-link{display:inline-block;margin-top:24px;color:#126b43;font-weight:700;text-decoration:none}
.site-footer{text-align:center;color:#68776d;font-size:13px;line-height:1.6;padding:20px 15px 30px}
@media(max-width:600px){
.site-header{padding:12px 16px}.site-header .brand{font-size:19px}
.detail-container{width:calc(100% - 20px);margin:12px auto 25px;padding:19px 15px;border-radius:10px}
h1{font-size:25px;line-height:1.35}h2{font-size:19px}
p{font-size:16px;line-height:1.8}
.details-grid{grid-template-columns:1fr;gap:9px}
.detail-field{padding:12px 13px}.detail-field strong{font-size:15px}
.action-panel{padding:14px}.action-links{display:grid;grid-template-columns:1fr}
.action-button{width:100%;min-height:46px}
}
</style>
</head>
<body>
<header class="site-header"><a class="brand" href="/">Axom Careers</a><a href="/">Home</a></header>
<main class="detail-container">${body}</main>
<footer class="site-footer">Axom Careers · Independent information portal.<br>Always check the official notification before applying.</footer>
</body>
</html>`;
}

app.get("/notice/:id", (req, res) => {
  const item = findById(loadJobs(), req.params.id);
  if (!item) return res.status(404).send(pageTemplate("Notice not found", "<h1>Notice not found</h1><p>This notice may have been removed.</p>"));

  const details = `
    <div class="notice-label">RECRUITMENT NOTICE</div>
    <h1>${escapeHTML(item.title)}</h1>
    <p class="muted">${escapeHTML(item.organisation || "Recruiting organisation")}</p>
    <div class="notice-warning">This information is collected automatically. Please verify eligibility, dates, fees and application instructions from the official notification.</div>
    <h2>Important Recruitment Details</h2>
    <section class="details-grid">
      ${fieldRow("Post name", item.postName)}
      ${fieldRow("Number of vacancies", item.vacancies)}
      ${fieldRow("Educational qualification", item.qualification)}
      ${fieldRow("Age limit", item.ageLimit)}
      ${fieldRow("Salary / Pay scale", item.salary)}
      ${fieldRow("Application fee", item.applicationFee)}
      ${fieldRow("Application start date", item.startDate)}
      ${fieldRow("Last date to apply", item.lastDate)}
      ${fieldRow("Selection process", item.selectionProcess)}
    </section>
    ${actionSection(item)}
    <h2>Recruitment Summary</h2>
    <p>${escapeHTML(item.description || "Summary not available.")}</p>
    <details class="full-notice"><summary>Show extracted notification text</summary><p>${escapeHTML(item.fullText || "Full text is not available for this notice.")}</p></details>
    <p class="muted small">Information collected: ${escapeHTML(item.dateFound ? new Date(item.dateFound).toLocaleString("en-IN") : "Not available")}</p>
    <p class="muted small">${escapeHTML(item.verificationStatus || "Automatically collected. Please check the official notification.")}</p>
    <a class="back-link" href="/">← Back to all jobs</a>`;

  res.send(pageTemplate(item.title, details));
});

app.get("/updates/:id", (req, res) => {
  const item = findById(loadUpdates(), req.params.id);
  if (!item) return res.status(404).send(pageTemplate("Update not found", "<h1>Update not found</h1>"));

  const category = item.category || "Jobs";
  const label = category === "Exam Resources" ? "EXAM RESOURCE · SECONDARY SOURCE" :
    category === "Results" ? "RESULT UPDATE · SECONDARY SOURCE" :
    category === "Admissions" ? "ADMISSION UPDATE · SECONDARY SOURCE" :
    "ASSAM RECRUITMENT UPDATE · SECONDARY SOURCE";

  const body = `
    <div class="notice-label">${escapeHTML(label)}</div>
    <h1>${escapeHTML(item.title)}</h1>
    <p class="muted">${escapeHTML(item.organisation || "AssamCareer.com")} ${item.publishedDate ? " · " + escapeHTML(item.publishedDate) : ""}</p>
    <div class="notice-warning">This is an independent summary on Axom Careers. AssamCareer.com is a secondary source, not the recruiting authority. Verify recruitment details with the official notification.</div>
    <h2>Update Summary</h2>
    <p>${escapeHTML(item.description || "Summary not available.")}</p>
    <div class="details-grid">
      ${fieldRow("Post name", item.postName)}
      ${fieldRow("Number of vacancies", item.vacancies)}
      ${fieldRow("Educational qualification", item.qualification)}
      ${fieldRow("Age limit", item.ageLimit)}
      ${fieldRow("Salary / Pay scale", item.salary)}
      ${fieldRow("Application fee", item.applicationFee)}
      ${fieldRow("Application start date", item.startDate)}
      ${fieldRow("Last date to apply", item.lastDate)}
      ${fieldRow("Selection process", item.selectionProcess)}
    </div>
    ${actionSection(item)}
    <div class="action-panel"><h2>Reference</h2>${buttonLink("Read original source", item.url, "action-button")}<p class="link-note">The original source is provided for reference.</p></div>
    <p class="muted small">Source: AssamCareer.com. Axom Careers is an independent information portal and is not affiliated with the source.</p>
    <a class="back-link" href="/">← Back to all updates</a>`;

  res.send(pageTemplate(item.title, body));
});

/* APIs */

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
      {
        headers: { "X-Subscription-Token": BRAVE_API_KEY, "Accept": "application/json" },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) throw new Error(`Brave Search HTTP ${response.status}`);
    const data = await response.json();

    const results = (data.web?.results || []).slice(0, 8)
      .map(result => ({ title: result.title, description: result.description, url: safeURL(result.url) }))
      .filter(result => result.url);

    res.json({ results });
  } catch (error) {
    console.error("Search error:", describeFetchError(error));
    res.status(502).json({ error: "Search is temporarily unavailable." });
  }
});

/* STATIC INFORMATION PAGES */

app.get("/about", (req, res) => {
  res.send(pageTemplate("About", "<h1>About Axom Careers</h1><p>Axom Careers is an independent information portal sharing Assam recruitment notices and career updates. We are not a government website.</p>"));
});

app.get("/contact", (req, res) => {
  res.send(pageTemplate("Contact", "<h1>Contact</h1><p>Email: <a href='mailto:pankaj44ucom@gmail.com'>pankaj44ucom@gmail.com</a></p>"));
});

app.get("/privacy", (req, res) => {
  res.send(pageTemplate("Privacy Policy", "<h1>Privacy Policy</h1><p>Axom Careers does not ask visitors to submit sensitive personal information to browse recruitment updates. Third-party services, hosting providers and advertising partners may use cookies or similar technologies according to their own policies. Do not submit application information except through the official application portal.</p>"));
});

app.get("/disclaimer", (req, res) => {
  res.send(pageTemplate("Disclaimer", "<h1>Disclaimer</h1><p>Axom Careers is an independent informational website and is not affiliated with any government department. Details are collected automatically and may contain errors or omissions. Always verify eligibility, dates, fees and application instructions from the official notification before taking action.</p>"));
});

app.get("/terms", (req, res) => {
  res.send(pageTemplate("Terms of Use", "<h1>Terms of Use</h1><p>Information is provided for general guidance. Users must verify all details with the relevant recruiting authority. External websites are governed by their own terms and policies.</p>"));
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(`User-agent: *\nAllow: /\nSitemap: ${BASE_URL}/sitemap.xml`);
});

app.get("/sitemap.xml", (req, res) => {
  const urls = [
    `${BASE_URL}/`, `${BASE_URL}/about`, `${BASE_URL}/contact`,
    `${BASE_URL}/privacy`, `${BASE_URL}/disclaimer`, `${BASE_URL}/terms`,
    ...loadJobs().slice(0, 500).map(job => `${BASE_URL}/notice/${encodeURIComponent(job.id)}`),
    ...loadUpdates().slice(0, 500).map(item => `${BASE_URL}/updates/${encodeURIComponent(item.id)}`)
  ];

  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    ${urls.map(url => `<url><loc>${escapeHTML(url)}</loc></url>`).join("")}
    </urlset>`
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
  setTimeout(() => {
    runRefresh().catch(error => console.error("Initial refresh error:", error));
  }, 15000);
});

cron.schedule("0 */3 * * *", () => {
  console.log("Starting scheduled three-hour refresh");
  runRefresh().catch(error => console.error("Scheduled refresh error:", error));
});
