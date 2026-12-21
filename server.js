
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
const VERSION = "17.0";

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
    domain: "apsc.nic.in",
    domains: ["apsc.nic.in", "apscrecruitment.in"],
    urls: ["https://apsc.nic.in/", "https://apscrecruitment.in/"]
  },
  {
    name: "State Level Police Recruitment Board Assam",
    domain: "slprbassam.in",
    domains: ["slprbassam.in"],
    urls: ["https://slprbassam.in/"]
  },
  {
    name: "Directorate of Medical Education Assam",
    domain: "dme.assam.gov.in",
    domains: ["dme.assam.gov.in"],
    urls: ["https://dme.assam.gov.in/"]
  },
  {
    name: "Directorate of Elementary Education Assam",
    domain: "dee.assam.gov.in",
    domains: ["dee.assam.gov.in"],
    urls: ["https://dee.assam.gov.in/"]
  },
  {
    name: "National Health Mission Assam",
    domain: "nhm.assam.gov.in",
    domains: ["nhm.assam.gov.in"],
    urls: ["https://nhm.assam.gov.in/"]
  },
  {
    name: "Gauhati High Court",
    domain: "ghconline.gov.in",
    domains: ["ghconline.gov.in"],
    urls: ["https://ghconline.gov.in/"]
  },
  {
    name: "Board of Secondary Education Assam",
    domain: "sebaonline.org",
    domains: ["sebaonline.org"],
    urls: ["https://site.sebaonline.org/"]
  },
  {
    name: "Secondary Education Assam",
    domain: "madhyamik.assam.gov.in",
    domains: ["madhyamik.assam.gov.in"],
    urls: ["https://madhyamik.assam.gov.in/"]
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    domain: "mhrb.assam.gov.in",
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

const RECRUITMENT_WORDS = [
  "recruitment", "advertisement", "vacancy", "vacancies",
  "appointment", "online application", "apply online",
  "walk-in", "written examination", "selection",
  "grade iii", "grade iv", "grade-iii", "grade-iv",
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
    const host = new URL(url).hostname.toLowerCase();

    return allowedHosts.some(domain => {
      domain = domain.toLowerCase();
      return host === domain || host.endsWith("." + domain);
    });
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
      throw new Error("URL host is not in approved source list");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "AxomCareersBot/17.0",
          "Accept": "text/html,application/pdf,application/xml,text/xml,*/*"
        }
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new Error("Redirect without location");

        const next = safeURL(location, current);
        if (!next) throw new Error("Unsafe redirect");

        current = next;
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const declaredSize = Number(response.headers.get("content-length") || 0);

      if (declaredSize > maxBytes) {
        throw new Error("Response too large");
      }

      const buffer = Buffer.from(await response.arrayBuffer());

      if (buffer.length > maxBytes) {
        throw new Error("Response too large");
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

    const text = cleanText(match[2]).slice(0, 250);

    links.push({ url, text });
  }

  // Also find PDF URLs that may not be inside ordinary anchor tags.
  const pdfRegex = /https?:\/\/[^\s"'<>]+\.pdf(?:\?[^\s"'<>]*)?/gi;

  for (const match of html.matchAll(pdfRegex)) {
    const url = safeURL(match[0], pageURL);

    if (url && !links.some(link => link.url === url)) {
      links.push({ url, text: "PDF notification" });
    }
  }

  return links;
}

function isPDF(url, contentType = "") {
  return /\.pdf(?:$|[?#])/i.test(url || "") ||
    /application\/pdf/i.test(contentType || "");
}

function recruitmentScore(text) {
  const lower = String(text || "").toLowerCase();

  return RECRUITMENT_WORDS.reduce(
    (score, word) => score + (lower.includes(word) ? 1 : 0),
    0
  );
}

function extractField(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match && match[1]) {
      return cleanText(match[1])
        .replace(/^[\s:–—-]+/, "")
        .replace(/[.;,]+$/, "")
        .slice(0, 500);
    }
  }

  return "";
}

function findBestLink(links, type) {
  const scored = links.map(link => {
    const value = `${link.text} ${link.url}`.toLowerCase();
    let score = 0;

    if (type === "apply") {
      if (/\bapply online\b/.test(value)) score += 12;
      if (/\bapply\b/.test(value)) score += 8;
      if (/application|registration|register|online-form/.test(value)) score += 5;
      if (/login|candidate-login/.test(value)) score += 2;
      if (/\.pdf(?:$|[?#])/.test(value)) score -= 20;
    }

    if (type === "pdf") {
      if (isPDF(link.url)) score += 15;
      if (/notification|advertisement|advert|recruitment/.test(value)) score += 5;
    }

    if (type === "notification") {
      if (/notification/.test(value)) score += 12;
      if (/advertisement|advert\b/.test(value)) score += 10;
      if (/recruitment|notice/.test(value)) score += 6;
      if (isPDF(link.url)) score += 5;
      if (/apply|login|registration/.test(value)) score -= 8;
    }

    return { ...link, score };
  });

  scored.sort((a, b) => b.score - a.score);

  return scored.length && scored[0].score > 0 ? scored[0] : null;
}

function extractRecruitmentDetails(text, links = [], pageURL = "", documentURL = "") {
  const source = cleanText(text).slice(0, 50000);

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

  const pdfUrl = safeURL(
    pdfLink?.url || directPDF || ""
  );

  const notificationUrl = safeURL(
    notificationLink?.url ||
    pdfUrl ||
    (documentURL && !isPDF(documentURL) ? documentURL : "") ||
    pageURL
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

function makeId(url) {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 18);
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
    verificationStatus: job.verificationStatus ||
      "Automatically collected. Please verify the official notification."
  })) : [];
}

function saveJobs(jobs) {
  writeJSON(FILES.jobs, jobs);
}

function loadUpdates() {
  const updates = readJSON(FILES.updates, []);
  return Array.isArray(updates) ? updates : [];
}

async function inspectDocument(url, source, pageURL) {
  const allowed = source.domains || [source.domain];

  const result = await fetchPage(url, {
    allowedHosts: allowed,
    maxBytes: 8 * 1024 * 1024
  });

  let documentText = "";
  let documentLinks = [];

  if (isPDF(result.url, result.contentType)) {
    const parsed = await pdfParse(result.buffer);
    documentText = parsed.text || "";
  } else {
    documentText = cleanText(result.text);
    documentLinks = extractLinks(result.text, result.url);
  }

  // Important: inspect the original recruitment webpage too.
  // Apply buttons and PDF links are often on the webpage,
  // not inside the PDF itself.
  let parentLinks = [];

  if (pageURL && !isPDF(pageURL)) {
    try {
      const parent = await fetchPage(pageURL, {
        allowedHosts: allowed,
        maxBytes: 4 * 1024 * 1024
      });

      parentLinks = extractLinks(parent.text, parent.url);
    } catch (error) {
      console.warn("Could not inspect parent page:", error.message);
    }
  }

  const allLinks = [...documentLinks, ...parentLinks];

  const details = extractRecruitmentDetails(
    documentText,
    allLinks,
    pageURL,
    result.url
  );

  const score = recruitmentScore(documentText);

  if (score < 2 && !details.postName && !details.pdfUrl) {
    return null;
  }

  const title =
    details.postName ||
    summaryFromText(documentText, 110) ||
    "Recruitment notice";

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
    verificationStatus:
      "Automatically collected from an official source. Verify all details in the original notification."
  };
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
  const existing = loadJobs();
  const existingByURL = new Map(existing.map(job => [job.url, job]));
  const discovered = [];
  const errors = [];

  for (const source of SOURCES) {
    for (const sourceURL of source.urls) {
      try {
        const page = await fetchPage(sourceURL, {
          allowedHosts: source.domains || [source.domain],
          maxBytes: 4 * 1024 * 1024
        });

        const links = extractLinks(page.text, page.url);

        const candidates = links.filter(link => {
          const combined = (link.text + " " + link.url).toLowerCase();

          return RECRUITMENT_WORDS.some(word => combined.includes(word)) ||
            isPDF(link.url);
        }).slice(0, 35);

        for (const candidate of candidates) {
          const oldJob = existingByURL.get(candidate.url);

          // Recheck older records when important information is missing.
          if (oldJob && !hasMissingDetails(oldJob)) continue;

          try {
            const job = await inspectDocument(candidate.url, source, page.url);

            if (job) {
              if (oldJob) {
                discovered.push({
                  ...oldJob,
                  ...Object.fromEntries(
                    Object.entries(job).filter(([key, value]) =>
                      value !== "" && value !== null && value !== undefined
                    )
                  ),
                  id: oldJob.id || job.id
                });
              } else {
                discovered.push(job);
              }

              existingByURL.set(candidate.url, job);
            }
          } catch (error) {
            errors.push({
              url: candidate.url,
              error: error.message
            });
          }
        }
      } catch (error) {
        errors.push({
          url: sourceURL,
          error: error.message
        });
      }
    }
  }

  const updatedURLs = new Set(discovered.map(job => job.url));

  const unchanged = existing.filter(job => !updatedURLs.has(job.url));

  const combined = [...discovered, ...unchanged].slice(0, 1000);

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
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function parseFeed(xml) {
  const items = [];
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];

  for (const block of blocks) {
    const get = (...names) => {
      for (const name of names) {
        const match = block.match(
          new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i")
        );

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

        if (!/20\d{2}|recruitment|job|career|vacancy|admit|result/i.test(
          link.text + link.url
        )) continue;

        found.push({
          id: makeId(link.url),
          title: link.text || "Latest AssamCareer update",
          organisation: "AssamCareer.com",
          category: "Jobs",
          description:
            "A recruitment-related update was discovered. Check the official notification for eligibility, dates and application instructions.",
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

  return {
    imported: found.length,
    total: combined.length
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
      lastChecked: new Date().toISOString(),
      refreshInProgress: false,
      official: official.status === "fulfilled"
        ? official.value
        : { error: official.reason?.message },
      assamcareer: updates.status === "fulfilled"
        ? updates.value
        : { error: updates.reason?.message }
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
  const display = value && String(value).trim()
    ? value
    : "Not available in the collected notice";

  return `
    <div class="detail-field">
      <span class="field-label">${escapeHTML(label)}</span>
      <strong>${escapeHTML(display)}</strong>
    </div>
  `;
}

function buttonLink(label, url, className = "action-button") {
  const safe = safeURL(url);

  if (!safe) return "";

  return `
    <a class="${className}"
       href="${escapeHTML(safe)}"
       target="_blank"
       rel="noopener noreferrer">
       ${escapeHTML(label)}
    </a>
  `;
}

function actionSection(item) {
  const apply = buttonLink(
    "Apply Online",
    item.applyUrl,
    "action-button primary"
  );

  const notification = buttonLink(
    "Official Notification",
    item.notificationUrl || item.url,
    "action-button"
  );

  const pdf = buttonLink(
    "Download PDF",
    item.pdfUrl,
    "action-button"
  );

  const source = buttonLink(
    "Official Source Page",
    item.sourcePage,
    "action-button secondary"
  );

  return `
    <section class="action-panel">
      <h2>Important Links</h2>
      <div class="action-links">
        ${apply}
        ${notification}
        ${pdf}
        ${source}
      </div>
      ${!apply ? '<p class="link-note">An Apply Online link was not identified. Please check the official notification.</p>' : ""}
      ${!pdf ? '<p class="link-note">A separate PDF download link was not identified. The notification link may open the official notice directly.</p>' : ""}
    </section>
  `;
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
* {
  box-sizing: border-box;
}

html {
  font-size: 16px;
  -webkit-text-size-adjust: 100%;
  scroll-behavior: smooth;
}

body {
  margin: 0;
  background: #f3f6f4;
  color: #202b25;
  font-family: Arial, Helvetica, sans-serif;
  font-size: 16px;
  line-height: 1.7;
}

.site-header {
  min-height: 62px;
  padding: 12px max(18px, calc((100% - 1050px) / 2));
  background: #126b43;
  color: white;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 15px;
}

.site-header a {
  color: white;
  text-decoration: none;
  font-weight: 700;
  font-size: 15px;
}

.site-header .brand {
  font-size: 21px;
  letter-spacing: .2px;
}

.detail-container {
  width: min(100% - 28px, 900px);
  margin: 25px auto 40px;
  background: #fff;
  padding: 30px;
  border: 1px solid #e1e9e3;
  border-radius: 14px;
  box-shadow: 0 5px 22px rgba(20, 50, 30, .06);
}

.notice-label {
  display: inline-block;
  background: #e5f5eb;
  color: #126b43;
  font-size: 12px;
  font-weight: 800;
  letter-spacing: .6px;
  padding: 7px 11px;
  border-radius: 5px;
  margin-bottom: 13px;
}

h1 {
  color: #153d29;
  font-size: clamp(24px, 4vw, 34px);
  line-height: 1.3;
  margin: 5px 0 12px;
  overflow-wrap: anywhere;
}

h2 {
  color: #174b30;
  font-size: 21px;
  line-height: 1.4;
  margin: 28px 0 13px;
}

p {
  font-size: 16px;
  line-height: 1.8;
  margin: 12px 0;
  overflow-wrap: anywhere;
}

.muted {
  color: #617066;
}

.small {
  font-size: 13px;
}

.notice-warning {
  background: #fff8e7;
  border-left: 4px solid #e5a323;
  color: #654b16;
  border-radius: 6px;
  padding: 13px 15px;
  margin: 20px 0;
  font-size: 14px;
  line-height: 1.65;
}

.details-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin: 22px 0;
}

.detail-field {
  min-width: 0;
  background: #f6f9f7;
  border: 1px solid #e1eae3;
  border-radius: 9px;
  padding: 14px 15px;
}

.field-label {
  display: block;
  color: #607166;
  font-size: 13px;
  font-weight: 700;
  margin-bottom: 5px;
}

.detail-field strong {
  display: block;
  color: #173e29;
  font-size: 15px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.action-panel {
  margin: 25px 0;
  padding: 18px;
  background: #f3f8f4;
  border: 1px solid #dce9df;
  border-radius: 10px;
}

.action-panel h2 {
  margin: 0 0 13px;
}

.action-links {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.action-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 10px 16px;
  border-radius: 7px;
  background: #e5efe8;
  color: #174b30;
  text-decoration: none;
  font-weight: 700;
  font-size: 14px;
  border: 1px solid #cdded1;
  line-height: 1.4;
  text-align: center;
}

.action-button.primary {
  color: #fff;
  background: #087b45;
  border-color: #087b45;
}

.action-button.secondary {
  background: #fff;
}

.action-button:hover {
  filter: brightness(.96);
}

.link-note {
  font-size: 13px;
  color: #596a5e;
  margin: 12px 0 0;
}

.full-notice {
  margin-top: 20px;
  border: 1px solid #dce6df;
  border-radius: 8px;
  padding: 14px;
  background: #fafcfb;
}

.full-notice summary {
  cursor: pointer;
  color: #126b43;
  font-weight: 700;
  font-size: 15px;
}

.full-notice p {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 14px;
  line-height: 1.8;
}

.back-link {
  display: inline-block;
  margin-top: 24px;
  color: #126b43;
  font-weight: 700;
  text-decoration: none;
}

.site-footer {
  text-align: center;
  color: #68776d;
  font-size: 13px;
  line-height: 1.6;
  padding: 20px 15px 30px;
}

@media (max-width: 600px) {
  body {
    font-size: 16px;
  }

  .site-header {
    padding: 12px 16px;
  }

  .site-header .brand {
    font-size: 19px;
  }

  .detail-container {
    width: calc(100% - 20px);
    margin: 12px auto 25px;
    padding: 19px 15px;
    border-radius: 10px;
  }

  h1 {
    font-size: 25px;
    line-height: 1.35;
  }

  h2 {
    font-size: 19px;
  }

  p {
    font-size: 16px;
    line-height: 1.8;
  }

  .details-grid {
    grid-template-columns: 1fr;
    gap: 9px;
  }

  .detail-field {
    padding: 12px 13px;
  }

  .detail-field strong {
    font-size: 15px;
  }

  .action-panel {
    padding: 14px;
  }

  .action-links {
    display: grid;
    grid-template-columns: 1fr;
  }

  .action-button {
    width: 100%;
    min-height: 46px;
  }
}
</style>
</head>

<body>
<header class="site-header">
  <a class="brand" href="/">Axom Careers</a>
  <a href="/">Home</a>
</header>

<main class="detail-container">
${body}
</main>

<footer class="site-footer">
  Axom Careers · Independent information portal.
  Always check the official notification before applying.
</footer>
</body>
</html>`;
}

app.get("/notice/:id", (req, res) => {
  const item = findById(loadJobs(), req.params.id);

  if (!item) {
    return res.status(404).send(
      pageTemplate(
        "Notice not found",
        "<h1>Notice not found</h1><p>This notice may have been removed.</p>"
      )
    );
  }

  const details = `
    <div class="notice-label">RECRUITMENT NOTICE</div>

    <h1>${escapeHTML(item.title)}</h1>

    <p class="muted">
      ${escapeHTML(item.organisation || "Recruiting organisation")}
    </p>

    <div class="notice-warning">
      This information is collected automatically. Please verify eligibility,
      dates, fees and application instructions from the official notification.
    </div>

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

    <details class="full-notice">
      <summary>Show extracted notification text</summary>
      <p>${escapeHTML(item.fullText || "Full text is not available for this notice.")}</p>
    </details>

    <p class="muted small">
      Information collected:
      ${escapeHTML(item.dateFound ? new Date(item.dateFound).toLocaleString("en-IN") : "Not available")}
    </p>

    <p class="muted small">
      ${escapeHTML(item.verificationStatus || "Automatically collected. Please check the official notification.")}
    </p>

    <a class="back-link" href="/">← Back to all jobs</a>
  `;

  res.send(pageTemplate(item.title, details));
});

app.get("/updates/:id", (req, res) => {
  const item = findById(loadUpdates(), req.params.id);

  if (!item) {
    return res.status(404).send(
      pageTemplate("Update not found", "<h1>Update not found</h1>")
    );
  }

  const body = `
    <div class="notice-label">ASSAM RECRUITMENT UPDATE</div>

    <h1>${escapeHTML(item.title)}</h1>

    <p class="muted">
      ${escapeHTML(item.organisation || "AssamCareer.com")}
      ${item.publishedDate ? " · " + escapeHTML(item.publishedDate) : ""}
    </p>

    <div class="notice-warning">
      This is an independent summary on Axom Careers.
      Verify all recruitment details with the recruiting authority.
    </div>

    <h2>Update Summary</h2>

    <p>${escapeHTML(item.description || "Summary not available.")}</p>

    <div class="action-panel">
      <h2>Reference</h2>
      ${buttonLink("Read original source", item.url, "action-button")}
      <p class="link-note">
        The original source is provided for reference.
        You can return to Axom Careers after checking it.
      </p>
    </div>

    <p class="muted small">
      Source: AssamCareer.com. Axom Careers is an independent information portal
      and is not affiliated with the source.
    </p>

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

  res.json(
    readJSON(
      FILES.unverified,
      loadJobs().filter(job => !job.verified)
    )
  );
});

app.get("/api/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(readJSON(FILES.status, {}));
});

app.get("/api/sources", (req, res) => {
  res.json(
    SOURCES.map(source => ({
      name: source.name,
      urls: source.urls
    }))
  );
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
  if (
    REFRESH_TOKEN &&
    req.headers["x-refresh-token"] !== REFRESH_TOKEN
  ) {
    return res.status(401).json({
      error: "Administrator refresh token required."
    });
  }

  if (refreshRunning) {
    return res.status(409).json({
      error: "Refresh already running."
    });
  }

  res.json({
    accepted: true,
    message: "Refresh started. Check /api/status for progress."
  });

  runRefresh().catch(error => console.error("Refresh error:", error));
});

app.get("/api/search", async (req, res) => {
  if (!BRAVE_API_KEY) {
    return res.status(503).json({
      error: "Search service is not configured."
    });
  }

  const query = String(req.query.q || "").trim().slice(0, 160);

  if (!query) return res.json({ results: [] });

  try {
    const response = await fetch(
      "https://api.search.brave.com/res/v1/web/search?q=" +
      encodeURIComponent(query + " Assam recruitment"),
      {
        headers: {
          "X-Subscription-Token": BRAVE_API_KEY,
          "Accept": "application/json"
        }
      }
    );

    if (!response.ok) {
      throw new Error(`Brave Search HTTP ${response.status}`);
    }

    const data = await response.json();

    const results = (data.web?.results || [])
      .slice(0, 8)
      .map(result => ({
        title: result.title,
        description: result.description,
        url: safeURL(result.url)
      }))
      .filter(result => result.url);

    res.json({ results });
  } catch (error) {
    console.error("Search error:", error.message);

    res.status(502).json({
      error: "Search is temporarily unavailable."
    });
  }
});

app.get("/about", (req, res) => {
  res.send(pageTemplate(
    "About",
    "<h1>About Axom Careers</h1><p>Axom Careers is an independent information portal sharing Assam recruitment notices and career updates. We are not a government website.</p>"
  ));
});

app.get("/contact", (req, res) => {
  res.send(pageTemplate(
    "Contact",
    "<h1>Contact</h1><p>Email: <a href='mailto:pankaj44ucom@gmail.com'>pankaj44ucom@gmail.com</a></p>"
  ));
});

app.get("/privacy", (req, res) => {
  res.send(pageTemplate(
    "Privacy Policy",
    "<h1>Privacy Policy</h1><p>Axom Careers does not ask visitors to submit sensitive personal information to browse recruitment updates. Third-party services, hosting providers and advertising partners may use cookies or similar technologies according to their own policies. Do not submit application information except through the official application portal.</p>"
  ));
});

app.get("/disclaimer", (req, res) => {
  res.send(pageTemplate(
    "Disclaimer",
    "<h1>Disclaimer</h1><p>Axom Careers is an independent informational website and is not affiliated with any government department. Details are collected automatically and may contain errors or omissions. Always verify eligibility, dates, fees and application instructions from the official notification before taking action.</p>"
  ));
});

app.get("/terms", (req, res) => {
  res.send(pageTemplate(
    "Terms",
    "<h1>Terms of Use</h1><p>Information is provided for general guidance. Users must verify all details with the relevant recruiting authority. External websites are governed by their own terms and policies.</p>"
  ));
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    `User-agent: *\nAllow: /\nSitemap: ${BASE_URL}/sitemap.xml`
  );
});

app.get("/sitemap.xml", (req, res) => {
  const urls = [
    `${BASE_URL}/`,
    `${BASE_URL}/about`,
    `${BASE_URL}/contact`,
    `${BASE_URL}/privacy`,
    `${BASE_URL}/disclaimer`,
    `${BASE_URL}/terms`,
    ...loadJobs().slice(0, 500).map(
      job => `${BASE_URL}/notice/${encodeURIComponent(job.id)}`
    ),
    ...loadUpdates().slice(0, 500).map(
      item => `${BASE_URL}/updates/${encodeURIComponent(item.id)}`
    )
  ];

  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    ${urls.map(url => `<url><loc>${escapeHTML(url)}</loc></url>`).join("")}
    </urlset>`
  );
});

app.use(express.static(PUBLIC_DIR, {
  maxAge: "5m",
  etag: true
}));

app.get("*", (req, res) => {
  res.sendFile(
    path.join(PUBLIC_DIR, "index.html"),
    error => {
      if (error && !res.headersSent) {
        res.status(404).send("Page not found");
      }
    }
  );
});

app.use((error, req, res, next) => {
  console.error("Server error:", error);

  if (res.headersSent) return next(error);

  res.status(500).json({
    error: "An internal server error occurred."
  });
});

app.listen(PORT, () => {
  console.log(`Axom Careers ${VERSION} running on port ${PORT}`);

  setTimeout(() => {
    runRefresh().catch(console.error);
  }, 15000);
});

cron.schedule("0 */3 * * *", () => {
  console.log("Starting scheduled three-hour refresh");
  runRefresh().catch(console.error);
});
