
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
const VERSION = "19.0";

const DATA_DIR = path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");

const FILES = {
  jobs: path.join(DATA_DIR, "jobs.json"),
  updates: path.join(DATA_DIR, "assamcareer-updates.json"),
  unverified: path.join(DATA_DIR, "unverified.json"),
  status: path.join(DATA_DIR, "status.json")
};

const SOURCES = [
  {
    name: "Assam Public Service Commission",
    domains: ["apsc.nic.in", "apscrecruitment.in"],
    urls: ["https://apsc.nic.in/", "https://apscrecruitment.in/"]
  },
  {
    name: "State Level Police Recruitment Board Assam",
    domains: ["slprbassam.in"],
    urls: ["https://slprbassam.in/"]
  },
  {
    name: "Directorate of Medical Education Assam",
    domains: ["dme.assam.gov.in"],
    urls: ["https://dme.assam.gov.in/"]
  },
  {
    name: "Directorate of Elementary Education Assam",
    domains: ["dee.assam.gov.in"],
    urls: ["https://dee.assam.gov.in/"]
  },
  {
    name: "National Health Mission Assam",
    domains: ["nhm.assam.gov.in"],
    urls: ["https://nhm.assam.gov.in/"]
  },
  {
    name: "Gauhati High Court",
    domains: ["ghconline.gov.in"],
    urls: ["https://ghconline.gov.in/"]
  },
  {
    name: "Board of Secondary Education Assam",
    domains: ["sebaonline.org"],
    urls: ["https://site.sebaonline.org/"]
  },
  {
    name: "Secondary Education Assam",
    domains: ["madhyamik.assam.gov.in"],
    urls: ["https://madhyamik.assam.gov.in/"]
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    domains: ["mhrb.assam.gov.in"],
    urls: ["https://mhrb.assam.gov.in/"]
  }
];

const ASSAMCAREER_FEEDS = [
  "https://www.assamcareer.com/feeds/posts/default?alt=rss&max-results=100",
  "https://www.assamcareer.com/feeds/posts/default?alt=atom&max-results=100"
];

const ASSAMCAREER_LATEST =
  "https://www.assamcareer.com/p/latest-updates.html";

const ASSAMCAREER_HOSTS = [
  "assamcareer.com",
  "blogspot.com",
  "blogger.com"
];

const RECRUITMENT_WORDS = [
  "recruitment", "advertisement", "vacancy", "vacancies",
  "application invited", "online application", "apply online",
  "walk-in interview", "walk in interview", "engagement",
  "appointment", "selection", "grade iii", "grade-iii",
  "grade iv", "grade-iv", "employment notice", "career opportunity"
];

const STRONG_RECRUITMENT_WORDS = [
  "applications are invited",
  "online applications are invited",
  "eligible candidates",
  "recruitment notification",
  "advertisement for recruitment",
  "number of vacancies",
  "no. of posts",
  "name of the post",
  "post name",
  "walk-in-interview",
  "walk in interview",
  "last date for submission",
  "last date to apply",
  "how to apply",
  "selection process",
  "educational qualification"
];

const GENERIC_PAGE_WORDS = [
  "job chart and responsibilities",
  "about us",
  "vision and mission",
  "functions and objectives",
  "history of the department",
  "contact us",
  "website information",
  "privacy policy",
  "sitemap",
  "latest updates",
  "admission",
  "books",
  "scholarship",
  "submit job",
  "private job",
  "result",
  "admit card"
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

function cleanText(value = "") {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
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
  return /\.pdf(?:$|[?#])/i.test(url || "") ||
    /application\/pdf/i.test(contentType || "");
}

function describeFetchError(error) {
  const cause = error?.cause || {};
  const code = cause.code || error?.code || "";
  const message = cause.message || error?.message || "Unknown error";

  if (error?.name === "AbortError" || code === "ETIMEDOUT") {
    return `Request timed out: ${message}`;
  }

  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `DNS/network lookup failed (${code}): ${message}`;
  }

  if (code === "ECONNRESET" || code === "ECONNREFUSED") {
    return `Connection failed (${code}): ${message}`;
  }

  if (code) return `${message} [${code}]`;

  return message;
}

async function fetchPage(url, options = {}) {
  const maxBytes = options.maxBytes || 5 * 1024 * 1024;
  const timeoutMs = options.timeoutMs || 20000;
  const allowedHosts = options.allowedHosts || [];

  let current = safeURL(url);

  if (!current) throw new Error("Unsafe URL");

  for (let hop = 0; hop < 5; hop++) {
    if (allowedHosts.length && !hostAllowed(current, allowedHosts)) {
      const rejectedHost = new URL(current).hostname;
      throw new Error(
        `Redirect host not approved: ${rejectedHost}. Allowed: ${allowedHosts.join(", ")}`
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let response;

      try {
        response = await fetch(current, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/19.0; +https://axom-careers.onrender.com)",
            "Accept": "text/html,application/pdf,application/xml,text/xml,application/atom+xml,application/rss+xml,*/*",
            "Accept-Language": "en-IN,en;q=0.9"
          }
        });
      } catch (error) {
        throw new Error(
          `Network error for ${current}: ${describeFetchError(error)}`
        );
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");

        if (!location) throw new Error("Redirect without location");

        const next = safeURL(location, current);

        if (!next) throw new Error("Unsafe redirect");

        current = next;
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${current}`);
      }

      const declaredSize = Number(response.headers.get("content-length") || 0);

      if (declaredSize > maxBytes) {
        throw new Error(`Response too large: ${declaredSize} bytes`);
      }

      const buffer = Buffer.from(await response.arrayBuffer());

      if (buffer.length > maxBytes) {
        throw new Error(`Response too large: ${buffer.length} bytes`);
      }

      return {
        url: current,
        status: response.status,
        contentType: response.headers.get("content-type") || "",
        buffer,
        text: buffer.toString("utf8")
      };
    } finally {
      clearTimeout(timer);
    }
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

  const pdfRegex = /(?:https?:\/\/|\/)[^\s"'<>]+\.pdf(?:\?[^\s"'<>]*)?/gi;

  for (const match of html.matchAll(pdfRegex)) {
    const url = safeURL(match[0], pageURL);

    if (url && !links.some(link => link.url === url)) {
      links.push({ url, text: "PDF notification" });
    }
  }

  const unique = new Map();

  for (const link of links) {
    if (!unique.has(link.url)) unique.set(link.url, link);
  }

  return [...unique.values()];
}

function extractPageTitle(html) {
  const match = String(html || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : "";
}

function recruitmentScore(text) {
  const lower = String(text || "").toLowerCase();

  return RECRUITMENT_WORDS.reduce(
    (score, word) => score + (lower.includes(word) ? 1 : 0),
    0
  );
}

function strongRecruitmentScore(text) {
  const lower = String(text || "").toLowerCase();

  return STRONG_RECRUITMENT_WORDS.reduce(
    (score, word) => score + (lower.includes(word) ? 1 : 0),
    0
  );
}

function isGenericPage(title, text) {
  const combined = `${title} ${String(text || "").slice(0, 1200)}`.toLowerCase();

  return GENERIC_PAGE_WORDS.some(word => combined.includes(word));
}

function isDocumentListing(text) {
  const lower = String(text || "").toLowerCase();
  const pdfCount = (lower.match(/\.pdf/g) || []).length;

  return pdfCount >= 3 && (
    lower.includes("title size type") ||
    lower.includes("document list") ||
    lower.includes("last updated on")
  );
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
      const value = cleanText(match[1])
        .replace(/^[\s:–—-]+/, "")
        .replace(/[.;,]+$/, "")
        .slice(0, 500);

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

  // Never use a generic listing or homepage as a notification/PDF link.
  const pdfUrl = safeURL(pdfLink?.url || directPDF || "");
  const notificationUrl = safeURL(
    notificationLink?.url || directPDF || ""
  );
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

  if (!cleaned) {
    return "Recruitment notice discovered. Please check the official notification for complete details.";
  }

  return cleaned.length > max
    ? cleaned.slice(0, max).replace(/\s+\S*$/, "") + "…"
    : cleaned;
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
    verificationStatus: job.verificationStatus ||
      "Automatically collected. Please verify the official notification."
  }));
}

function saveJobs(jobs) {
  writeJSON(FILES.jobs, jobs);
}

function loadUpdates() {
  const updates = readJSON(FILES.updates, []);
  return Array.isArray(updates) ? updates : [];
}

function hasUsefulDetails(job) {
  return Boolean(
    job.postName || job.vacancies || job.qualification ||
    job.ageLimit || job.lastDate
  );
}

function isBadOldRecord(job) {
  const title = String(job.title || "");
  const text = String(job.fullText || job.description || "");
  const url = String(job.url || "");

  if (!url || !safeURL(url)) return true;

  if (!isPDF(url) && isGenericPage(title, text)) return true;

  if (!isPDF(url) && isDocumentListing(text) && !hasUsefulDetails(job)) {
    return true;
  }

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
      item.postName, item.vacancies, item.qualification,
      item.ageLimit, item.lastDate, item.applyUrl, item.pdfUrl
    ].filter(Boolean).length;

    if (score(job) > score(previous)) {
      byURL.set(url, { ...previous, ...job, url });
    }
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

  if (/job chart|responsibilities|about us|vision|mission|contact us/.test(value)) {
    return -100;
  }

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
  return links
    .map(link => ({ ...link, score: candidateLinkScore(link) }))
    .filter(link => link.score >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, 25);
}

function makeJobRecord({ resultURL, pageURL, source, documentText, details }) {
  const title =
    details.postName ||
    extractPageTitle(documentText) ||
    summaryFromText(documentText, 110) ||
    "Recruitment notice";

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
    verificationStatus:
      "Automatically collected from an official source. Verify all details in the original notification."
  };
}

async function inspectNoticePage(url, source) {
  const result = await fetchPage(url, {
    allowedHosts: source.domains,
    maxBytes: 8 * 1024 * 1024
  });

  if (isPDF(result.url, result.contentType)) {
    const parsed = await pdfParse(result.buffer);
    const documentText = cleanText(parsed.text || "");

    if (!documentText || documentText.length < 80) return null;

    if (
      strongRecruitmentScore(documentText) < 1 &&
      recruitmentScore(documentText) < 2
    ) return null;

    const details = extractRecruitmentDetails(
      documentText, [], result.url, result.url
    );

    return makeJobRecord({
      resultURL: result.url,
      pageURL: result.url,
      source,
      documentText,
      details
    });
  }

  const pageTitle = extractPageTitle(result.text);
  const pageText = cleanText(result.text);

  if (!isLikelyIndividualNotice(pageTitle, pageText, result.url)) {
    return null;
  }

  const links = extractLinks(result.text, result.url);

  const relevantLinks = links.filter(link => {
    const value = `${link.text} ${link.url}`.toLowerCase();

    return (
      isPDF(link.url) ||
      /apply online|application form|registration|notification|advertisement|recruitment|download/i.test(value)
    );
  });

  const pdfLink = findBestLink(relevantLinks, "pdf");

  let documentText = pageText;
  let documentURL = result.url;

  if (pdfLink && isPDF(pdfLink.url)) {
    try {
      const pdfResult = await fetchPage(pdfLink.url, {
        allowedHosts: source.domains,
        maxBytes: 8 * 1024 * 1024
      });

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

  const details = extractRecruitmentDetails(
    documentText, relevantLinks, result.url, documentURL
  );

  if (
    strongRecruitmentScore(documentText) < 1 &&
    recruitmentScore(documentText) < 2 &&
    !details.postName
  ) return null;

  return makeJobRecord({
    resultURL: documentURL,
    pageURL: result.url,
    source,
    documentText,
    details
  });
}

function mergeJob(oldJob, newJob) {
  const merged = { ...oldJob };

  const fields = [
    "title", "organisation", "description", "fullText",
    "postName", "vacancies", "qualification", "ageLimit",
    "salary", "applicationFee", "startDate", "lastDate",
    "selectionProcess", "applyUrl", "notificationUrl",
    "pdfUrl", "sourcePage", "sourceDomain"
  ];

  for (const field of fields) {
    const value = newJob[field];

    if (value !== undefined && value !== null && String(value).trim() !== "") {
      merged[field] = value;
    }
  }

  merged.id = oldJob.id || newJob.id;
  merged.url = newJob.url || oldJob.url;
  merged.dateFound = oldJob.dateFound || newJob.dateFound;
  merged.verified = false;
  merged.verificationStatus = newJob.verificationStatus;

  return merged;
}

function hasMissingDetails(job) {
  return !job.postName ||
    !job.qualification ||
    !job.ageLimit ||
    !job.lastDate ||
    !job.applyUrl ||
    !job.pdfUrl;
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
        const page = await fetchPage(sourceURL, {
          allowedHosts: source.domains,
          maxBytes: 5 * 1024 * 1024
        });

        const links = extractLinks(page.text, page.url);
        const candidates = candidateLinksFromPage(links);

        for (const candidate of candidates) {
          if (checked.has(candidate.url)) continue;
          checked.add(candidate.url);

          const oldJob = byURL.get(candidate.url);

          if (oldJob && !hasMissingDetails(oldJob)) continue;

          try {
            const job = await inspectNoticePage(candidate.url, source);
            if (!job) continue;

            const existingJob = byURL.get(job.url) || oldJob;
            const finalJob = existingJob
              ? mergeJob(existingJob, job)
              : job;

            byURL.set(finalJob.url, finalJob);
            discovered.push(finalJob);
          } catch (error) {
            errors.push({
              url: candidate.url,
              error: describeFetchError(error)
            });
          }
        }
      } catch (error) {
        errors.push({
          url: sourceURL,
          error: describeFetchError(error)
        });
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
