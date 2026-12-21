
require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();

const PORT = process.env.PORT || 3000;
const VERSION = "16.0";
const BASE_URL = (
  process.env.SITE_URL ||
  "https://axom-careers.onrender.com"
).replace(/\/+$/, "");

const REFRESH_TOKEN = process.env.REFRESH_TOKEN || "";

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const UPDATES_FILE = path.join(DATA_DIR, "assamcareer-updates.json");
const UNVERIFIED_FILE = path.join(DATA_DIR, "unverified.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");

const REQUEST_TIMEOUT = 16000;
const MAX_HTML_SIZE = 8 * 1024 * 1024;
const MAX_PDF_SIZE = 25 * 1024 * 1024;
const MAX_DETAILS_PER_SOURCE = 8;
const MAX_ASSAMCAREER_ARTICLES = 40;

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "100kb" }));

app.use(express.static(path.join(__dirname, "public"), {
  extensions: ["html"],
  maxAge: "1h"
}));

const SOURCES = [
  {
    name: "Assam Public Service Commission",
    pages: [
      "https://apscrecruitment.in/",
      "https://apsc.nic.in/",
      "https://online.apscrecruitment.in/"
    ],
    allowedHosts: ["apscrecruitment.in", "apsc.nic.in"]
  },
  {
    name: "SLPRB Assam",
    pages: [
      "https://www.slprbassam.in/",
      "https://slprbassam.in/"
    ],
    allowedHosts: ["slprbassam.in"]
  },
  {
    name: "Directorate of Medical Education Assam",
    pages: [
      "https://dme.assam.gov.in/documents-detail/recruitment",
      "https://dme.assam.gov.in/"
    ],
    allowedHosts: ["dme.assam.gov.in"]
  },
  {
    name: "Directorate of Elementary Education Assam",
    pages: ["https://dee.assam.gov.in/"],
    allowedHosts: ["dee.assam.gov.in"]
  },
  {
    name: "National Health Mission Assam",
    pages: [
      "https://nhm.assam.gov.in/portlets/recruitment",
      "https://nhm.assam.gov.in/"
    ],
    allowedHosts: ["nhm.assam.gov.in"]
  },
  {
    name: "Gauhati High Court",
    pages: ["https://ghconline.gov.in/"],
    allowedHosts: ["ghconline.gov.in"]
  },
  {
    name: "SEBA",
    pages: [
      "https://www.sebaonline.org/",
      "https://sebaonline.org/"
    ],
    allowedHosts: ["sebaonline.org"]
  },
  {
    name: "Secondary Education Assam",
    pages: ["https://madhyamik.assam.gov.in/"],
    allowedHosts: ["madhyamik.assam.gov.in"]
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    pages: ["https://mhrb.assam.gov.in/"],
    allowedHosts: ["mhrb.assam.gov.in"]
  }
];

const ASSAMCAREER_FEEDS = [
  "https://www.assamcareer.com/feeds/posts/default?alt=rss&max-results=100",
  "https://www.assamcareer.com/feeds/posts/default?alt=atom&max-results=100"
];

const ASSAMCAREER_LATEST =
  "https://www.assamcareer.com/p/latest-updates.html";

fs.mkdirSync(DATA_DIR, { recursive: true });

/* -------------------------------------------------------
   BASIC HELPERS
------------------------------------------------------- */

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value == null ? fallback : value;
  } catch (error) {
    console.error("Could not read", path.basename(file), error.message);
    return fallback;
  }
}

function readArray(file) {
  const value = readJson(file, []);
  return Array.isArray(value) ? value : [];
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}

function makeId(value) {
  return crypto.createHash("sha256")
    .update(String(value))
    .digest("hex")
    .slice(0, 20);
}

function cleanText(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(Number(n)); }
      catch { return ""; }
    })
    .replace(/&#x([\da-f]+);/gi, (_, n) => {
      try { return String.fromCodePoint(parseInt(n, 16)); }
      catch { return ""; }
    })
    .replace(/\s+/g, " ")
    .trim();
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function allowedHost(url, hosts) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return hosts.some(item =>
      host === item || host.endsWith(`.${item}`)
    );
  } catch {
    return false;
  }
}

function isPdfUrl(url, type = "") {
  return /\.pdf(?:$|[?#])/i.test(url) ||
    /application\/pdf/i.test(type);
}

function domainOf(url) {
  try { return new URL(url).hostname; }
  catch { return ""; }
}

function errorCode(error) {
  if (
    error?.name === "AbortError" ||
    error?.name === "TimeoutError" ||
    /aborted|timed out/i.test(error?.message || "")
  ) return "ABORT_ERR";

  return error?.cause?.code ||
    error?.code ||
    error?.name ||
    "UNKNOWN_ERROR";
}

function safeDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function formatDate(value) {
  if (!value) return "Not mentioned in available source";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Not mentioned in available source";
  }
  return date.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric"
  });
}

function uniqueByUrl(items) {
  return [
    ...new Map(
      items.map(item => [item.url || item.id, item])
    ).values()
  ];
}

/* -------------------------------------------------------
   FETCH WITH TIMEOUT AND SIZE LIMIT
------------------------------------------------------- */

async function fetchPage(url) {
  if (!isHttpUrl(url)) throw new Error("INVALID_URL");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);

  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": `Mozilla/5.0 (compatible; AxomCareersBot/${VERSION})`,
        "Accept": "text/html,application/xhtml+xml,application/atom+xml,application/rss+xml,application/pdf,*/*",
        "Accept-Language": "en-IN,en;q=0.9"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP_${response.status}`);
    }

    const finalUrl = response.url || url;
    if (!isHttpUrl(finalUrl)) {
      throw new Error("INVALID_REDIRECT_URL");
    }

    const contentType = response.headers.get("content-type") || "";
    const limit = isPdfUrl(finalUrl, contentType)
      ? MAX_PDF_SIZE
      : MAX_HTML_SIZE;

    const length = Number(response.headers.get("content-length") || 0);

    if (length > limit) {
      await response.body?.cancel();
      throw new Error("RESPONSE_TOO_LARGE");
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (buffer.length > limit) {
      throw new Error("RESPONSE_TOO_LARGE");
    }

    return { url: finalUrl, contentType, buffer };
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------
   RECRUITMENT DETECTION
------------------------------------------------------- */

function recruitmentScore(title, body = "") {
  const text = `${title} ${body}`.toLowerCase();

  const terms = [
    ["recruitment", 3],
    ["advertisement", 3],
    ["vacancy", 3],
    ["vacancies", 3],
    ["online application", 3],
    ["apply online", 3],
    ["application form", 2],
    ["eligible candidates", 2],
    ["educational qualification", 2],
    ["age limit", 1],
    ["last date", 2],
    ["salary", 1],
    ["pay scale", 1],
    ["walk-in-interview", 2],
    ["walk in interview", 2],
    ["post of", 1],
    ["number of posts", 2],
    ["selection process", 1],
    ["employment", 1],
    ["engagement", 2],
    ["appointment", 2],
    ["career", 1]
  ];

  return terms.reduce(
    (sum, [term, points]) =>
      sum + (text.includes(term) ? points : 0),
    0
  );
}

function isRecruitmentCandidate(title, body = "") {
  const text = `${title} ${body}`.toLowerCase();

  if ([
    "e-tender",
    "tender notice",
    "quotation notice",
    "procurement notice"
  ].some(x => text.includes(x))) {
    return false;
  }

  return recruitmentScore(title, body) >= 2;
}

/* -------------------------------------------------------
   HTML LINK EXTRACTION
------------------------------------------------------- */

function extractTitle(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : "Official recruitment notice";
}

function extractLinks(html, pageUrl, hosts) {
  const results = [];
  const regex = /<a\b([^>]*)href\s*=\s*["']([^"'#]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = regex.exec(html)) && results.length < 200) {
    try {
      const url = new URL(
        match[2].trim().replace(/&amp;/g, "&"),
        pageUrl
      ).href;

      const title = cleanText(match[4]);
      const attributes = `${match[1]} ${match[3]}`.toLowerCase();

      if (!isHttpUrl(url) || !allowedHost(url, hosts)) continue;

      const pdf = isPdfUrl(url);
      const apply = /apply|application|registration|online form|register/i
        .test(`${title} ${attributes} ${url}`);

      if (!pdf && !apply && !isRecruitmentCandidate(title, url)) {
        continue;
      }

      results.push({
        url,
        title: title || (pdf ? "PDF notification" : "Recruitment link"),
        pdf,
        apply
      });
    } catch {}
  }

  return uniqueByUrl(results);
}

function extractTitleFromHtml(html) {
  const match = html.match(
    /<title[^>]*>([\s\S]*?)<\/title>/i
  );
  return match ? cleanText(match[1]) : "";
}

/* -------------------------------------------------------
   EXTRACT RECRUITMENT FIELDS
------------------------------------------------------- */

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const value = cleanText(match[1]);
      if (value.length > 1 && value.length < 300) return value;
    }
  }
  return "";
}

function extractRecruitmentFields(text) {
  const source = String(text || "");

  const vacancies = firstMatch(source, [
    /(?:total\s+)?(?:number\s+of\s+)?vacancies\s*[:\-]?\s*(\d{1,5}(?:\s*(?:posts?|vacancies))?)/i,
    /(\d{1,5})\s+(?:posts?|vacancies)\b/i,
    /no\.?\s+of\s+posts?\s*[:\-]?\s*(\d{1,5})/i
  ]);

  const qualification = firstMatch(source, [
    /(?:educational\s+)?qualification\s*[:\-]\s*([^.;\n]{5,220})/i,
    /minimum\s+qualification\s*[:\-]\s*([^.;\n]{5,220})/i,
    /essential\s+qualification\s*[:\-]\s*([^.;\n]{5,220})/i
  ]);

  const ageLimit = firstMatch(source, [
    /age\s+limit\s*[:\-]?\s*([^.;\n]{3,180})/i,
    /age\s+between\s*[:\-]?\s*([^.;\n]{3,180})/i,
    /between\s+(\d{1,2}\s*(?:years?)?\s*(?:to|-|–)\s*\d{1,2}\s*years?)/i
  ]);

  const salary = firstMatch(source, [
    /(?:salary|pay\s+scale|pay\s+band|remuneration)\s*[:\-]?\s*([^.;\n]{3,180})/i,
    /(₹\s?[\d,]+(?:\s?[-–to]+\s?₹?\s?[\d,]+)?(?:\s*(?:per\s+month|monthly))?)/i
  ]);

  const fee = firstMatch(source, [
    /(?:application\s+fee|examination\s+fee|processing\s+fee)\s*[:\-]?\s*([^.;\n]{3,180})/i
  ]);

  const lastDate = firstMatch(source, [
    /(?:last\s+date|closing\s+date|last\s+date\s+for\s+submission|date\s+of\s+closing)\s*(?:of\s+application)?\s*[:\-]?\s*([^\n.;]{5,100})/i,
    /applications?\s+(?:must\s+be\s+submitted|will\s+be\s+accepted)\s+(?:on\s+or\s+before|up\s+to)\s*([^\n.;]{5,100})/i
  ]);

  const startDate = firstMatch(source, [
    /(?:starting\s+date|start\s+date|opening\s+date|online\s+application\s+starts?)\s*[:\-]?\s*([^\n.;]{5,100})/i
  ]);

  const selection = firstMatch(source, [
    /(?:selection\s+process|method\s+of\s+selection)\s*[:\-]?\s*([^.;\n]{5,220})/i
  ]);

  const posts = firstMatch(source, [
    /(?:name\s+of\s+the\s+post|post\s+name|designation)\s*[:\-]?\s*([^.;\n]{3,180})/i
  ]);

  return {
    postName: posts || "",
    vacancies: vacancies || "",
    qualification: qualification || "",
    ageLimit: ageLimit || "",
    salary: salary || "",
    applicationFee: fee || "",
    startDate: startDate || "",
    lastDate: lastDate || "",
    selectionProcess: selection || ""
  };
}

function extractApplyUrl(text) {
  const matches = String(text || "").match(
    /https?:\/\/[^\s<>"')]+/gi
  ) || [];

  return matches.find(url =>
    /apply|application|registration|recruitment|onlineform/i.test(url)
  ) || "";
}

function makeNotice(
  source,
  title,
  pageUrl,
  documentUrl,
  body,
  verified,
  links = []
) {
  const fields = extractRecruitmentFields(body);

  const applyLink = links.find(x => x.apply && !x.pdf);
  const pdfLink = links.find(x => x.pdf);

  return {
    id: makeId(documentUrl || pageUrl),
    title: cleanText(title).slice(0, 250) || "Recruitment notice",
    organisation: source,

    description: cleanText(body).slice(0, 7000) ||
      "Open the official notification to check eligibility, dates and application instructions.",

    ...fields,

    applyUrl: applyLink?.url || extractApplyUrl(body) || "",
    notificationUrl: documentUrl || pageUrl,
    pdfUrl: isPdfUrl(documentUrl) ? documentUrl : (pdfLink?.url || ""),

    url: documentUrl || pageUrl,
    sourceDomain: domainOf(documentUrl || pageUrl),
    sourcePage: pageUrl,
    dateFound: new Date().toISOString(),

    verified: false,
    contentScreened: !!verified,

    verificationStatus: verified
      ? "PDF content screened — manually confirm before applying"
      : "Extracted notice — manual checking required",

    extractionStatus: "Automatically extracted; fields may be incomplete"
  };
}

/* -------------------------------------------------------
   DATA STORAGE
------------------------------------------------------- */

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

  writeJson(STATUS_FILE, {
    lastChecked,
    refreshInProgress: refreshRunning,
    monitoring
  });
}

/* -------------------------------------------------------
   INSPECT OFFICIAL DOCUMENT
------------------------------------------------------- */

async function inspectDocument(
  source,
  title,
  pageUrl,
  documentUrl,
  stats,
  supplied = null,
  sourceLinks = []
) {
  try {
    const result = supplied || await fetchPage(documentUrl);
    const sourceInfo = SOURCES.find(s => s.name === source);

    if (!sourceInfo || !allowedHost(result.url, sourceInfo.allowedHosts)) {
      stats.rejected++;
      return;
    }

    const isPdf =
      isPdfUrl(result.url, result.contentType) ||
      result.buffer.subarray(0, 5).toString() === "%PDF-";

    let body;

    if (isPdf) {
      const parsed = await pdfParse(result.buffer);
      body = parsed.text || "";
      stats.pdfsRead++;
    } else {
      body = result.buffer.toString("utf8");
    }

    const text = cleanText(body);

    if (!isRecruitmentCandidate(title, text)) {
      stats.rejected++;
      return;
    }

    const hasPost =
      /\b(post|posts|designation|vacancy|vacancies)\b/i.test(text);

    const hasApply =
      /apply online|online application|application form|invites applications|last date|walk.in.interview/i.test(text);

    const screened =
      isPdf &&
      recruitmentScore(title, text) >= 6 &&
      hasPost &&
      hasApply;

    const item = makeNotice(
      source,
      title,
      pageUrl,
      result.url,
      text,
      screened,
      sourceLinks
    );

    if (screened) {
      const index = jobs.findIndex(x =>
        x.id === item.id || x.url === item.url
      );

      if (index >= 0) {
        jobs[index] = { ...jobs[index], ...item };
      } else {
        jobs.unshift(item);
        stats.added++;
      }
    } else {
      const index = unverified.findIndex(x =>
        x.id === item.id || x.url === item.url
      );

      if (index >= 0) {
        unverified[index] = { ...unverified[index], ...item };
      } else if (!jobs.some(x => x.id === item.id || x.url === item.url)) {
        unverified.unshift(item);
        stats.unverifiedAdded++;
      }
    }
  } catch (error) {
    stats.documentErrors++;
    stats.errors.push({
      source,
      url: documentUrl,
      message: `${error.message} | code=${errorCode(error)}`
    });
  }
}

/* -------------------------------------------------------
   INSPECT OFFICIAL SOURCES
------------------------------------------------------- */

async function inspectSource(source, stats) {
  const connected = [];
  const attempts = [];

  for (const url of [...new Set(source.pages)]) {
    try {
      const result = await fetchPage(url);

      if (!allowedHost(result.url, source.allowedHosts)) {
        throw new Error("REDIRECTED_OUTSIDE_OFFICIAL_DOMAIN");
      }

      connected.push(result);
      stats.pagesChecked++;

      if (connected.length >= 2) break;
    } catch (error) {
      const failure = {
        source: source.name,
        url,
        message: `${error.message} | code=${errorCode(error)}`
      };

      attempts.push(failure);
      stats.connectionAttempts.push(failure);
    }
  }

  if (!connected.length) {
    stats.failed++;
    stats.sourceResults.push({
      source: source.name,
      status: "Failed",
      attempts
    });
    return;
  }

  stats.checked++;
  stats.sourceResults.push({
    source: source.name,
    status: "Connected",
    pages: connected.map(x => x.url),
    attempts
  });

  let inspected = 0;
  const seen = new Set();

  for (const page of connected) {
    const html = page.buffer.toString("utf8");

    const isPdf =
      isPdfUrl(page.url, page.contentType) ||
      page.buffer.subarray(0, 5).toString() === "%PDF-";

    if (isPdf) {
      await inspectDocument(
        source.name,
        "Official recruitment document",
        page.url,
        page.url,
        stats,
        page
      );
      continue;
    }

    const links = extractLinks(html, page.url, source.allowedHosts)
      .sort((a, b) => Number(b.pdf) - Number(a.pdf));

    const applicationLinks = links.filter(x => x.apply);

    for (const link of links) {
      if (inspected >= MAX_DETAILS_PER_SOURCE) break;
      if (seen.has(link.url)) continue;

      seen.add(link.url);
      inspected++;

      await inspectDocument(
        source.name,
        link.title,
        page.url,
        link.url,
        stats,
        null,
        applicationLinks
      );
    }
  }
}

/* -------------------------------------------------------
   ASSAMCAREER.COM IMPORTER
------------------------------------------------------- */

function xmlValue(block, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const match = block.match(
    new RegExp(
      `<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`,
      "i"
    )
  );

  return match
    ? match[1].replace(/^<!\[CDATA\[|\]\]>$/g, "").trim()
    : "";
}

function xmlLink(block) {
  const tags = [...block.matchAll(
    /<link\b([^>]*)>([\s\S]*?)<\/link>/gi
  )];

  for (const match of tags) {
    const href = match[1].match(/\bhref=["']([^"']+)["']/i);
    const rel = match[1].match(/\brel=["']([^"']+)["']/i);

    if (href && (!rel || /alternate/i.test(rel[1]))) {
      return href[1];
    }

    const value = cleanText(match[2]);
    if (value) return value;
  }

  const atom = block.match(
    /<link\b[^>]*href=["']([^"']+)["']/i
  );

  return atom ? atom[1] : "";
}

function isIndividualArticle(url) {
  try {
    const parsed = new URL(url);
    const p = parsed.pathname.toLowerCase();

    return (
      allowedHost(parsed.href, ["assamcareer.com"]) &&
      !/\/(search|label|p|archive)\//.test(p) &&
      /^\/\d{4}\/\d{2}\/[^/]+\.html$/.test(p)
    );
  } catch {
    return false;
  }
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
  const blocks = [...xml.matchAll(
    /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi
  )].map(x => x[2]);

  return blocks.map(block => {
    const title = cleanText(xmlValue(block, "title"));
    const url = xmlLink(block);

    const published =
      xmlValue(block, "pubDate") ||
      xmlValue(block, "published") ||
      xmlValue(block, "updated");

    const summary =
      xmlValue(block, "description") ||
      xmlValue(block, "summary") ||
      xmlValue(block, "content:encoded") ||
      xmlValue(block, "content");

    return {
      title,
      url,
      publishedAt: safeDate(published),
      summary: cleanText(summary).slice(0, 1200)
    };
  }).filter(post =>
    post.title.length >= 10 &&
    isIndividualArticle(post.url)
  );
}

/* -------------------------------------------------------
   FULL ARTICLE EXTRACTION
------------------------------------------------------- */

function extractPublishedDate(html) {
  const patterns = [
    /<meta[^>]+(?:property|name)=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']article:published_time["']/i,
    /"datePublished"\s*:\s*"([^"]+)"/i,
    /<time[^>]+datetime=["']([^"']+)["']/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) {
      const date = safeDate(match[1]);
      if (date) return date;
    }
  }

  return null;
}

function extractArticleHtml(html) {
  const patterns = [
    /<div\b[^>]*class=["'][^"']*post-body[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i,
    /<article\b[^>]*>([\s\S]*?)<\/article>/i,
    /<main\b[^>]*>([\s\S]*?)<\/main>/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match && match[1] && match[1].length > 150) {
      return match[1];
    }
  }

  return "";
}

function extractArticleContent(html) {
  let content = extractArticleHtml(html);

  if (!content) return "";

  content = content
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<form[\s\S]*?<\/form>/gi, " ")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "• ");

  return cleanText(content).slice(0, 20000);
}

function extractArticleSummary(html) {
  const content = extractArticleContent(html);

  if (content.length < 80) return "";

  const sentences = content.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [content];

  let summary = "";

  for (const sentence of sentences) {
    const part = sentence.trim();
    if (part.length < 20) continue;
    if ((summary + " " + part).length > 1000) break;

    summary += (summary ? " " : "") + part;

    if (summary.length >= 650) break;
  }

  return summary.slice(0, 1000);
}

function saveAssamCareerItem(post, stats) {
  const item = {
    id: makeId(post.url),
    title: post.title.slice(0, 250),
    organisation: "AssamCareer.com",
    category: classifyUpdate(post.title),

    description: post.summary ||
      "A career update was listed by AssamCareer.com. Read the complete information below.",

    fullContent: post.fullContent || post.summary || "",
    url: post.url,
    sourceDomain: "www.assamcareer.com",
    sourcePage: ASSAMCAREER_LATEST,
    publishedAt: post.publishedAt || null,
    dateFound: new Date().toISOString(),

    verified: false,
    verificationStatus:
      "Third-party article — confirm important details with the official notification"
  };

  const index = assamCareerUpdates.findIndex(old =>
    old.url === item.url || old.id === item.id
  );

  if (index >= 0) {
    const old = assamCareerUpdates[index];

    assamCareerUpdates[index] = {
      ...old,
      ...item,
      publishedAt: item.publishedAt || old.publishedAt || null,
      dateFound: old.dateFound || item.dateFound
    };
  } else {
    assamCareerUpdates.unshift(item);
    stats.assamCareerAdded++;
  }
}

async function inspectAssamCareerArticle(post, stats) {
  try {
    const result = await fetchPage(post.url);

    if (
      !allowedHost(result.url, ["assamcareer.com"]) ||
      !isIndividualArticle(result.url)
    ) {
      stats.rejected++;
      return;
    }

    const html = result.buffer.toString("utf8");

    const titleMatch =
      html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) ||
      html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);

    let title = titleMatch
      ? cleanText(titleMatch[1]).replace(/\s*[-|].*$/, "").trim()
      : post.title;

    if (title.length < 10) title = post.title;

    const fullContent = extractArticleContent(html);
    const summary = extractArticleSummary(html) || post.summary;

    saveAssamCareerItem({
      title,
      url: post.url,
      summary,
      fullContent,
      publishedAt:
        extractPublishedDate(html) ||
        post.publishedAt ||
        null
    }, stats);
  } catch (error) {
    stats.documentErrors++;
    stats.errors.push({
      source: "AssamCareer.com",
      url: post.url,
      message: `${error.message} | code=${errorCode(error)}`
    });
  }
}

async function fetchAssamCareerUpdates(stats) {
  const errors = [];
  let posts = [];

  for (const feedUrl of ASSAMCAREER_FEEDS) {
    try {
      const result = await fetchPage(feedUrl);

      if (!allowedHost(result.url, ["assamcareer.com"])) {
        throw new Error("Feed redirected outside AssamCareer.com");
      }

      const found = extractFeedItems(
        result.buffer.toString("utf8")
      );

      if (!found.length) {
        throw new Error("No valid individual article links found");
      }

      posts = found;

      stats.assamCareer = {
        status: "Connected",
        method: "Blogger feed",
        discovered: found.length,
        url: feedUrl
      };

      break;
    } catch (error) {
      errors.push(
        `${feedUrl}: ${error.message} (${errorCode(error)})`
      );
    }
  }

  if (!posts.length) {
    try {
      const result = await fetchPage(ASSAMCAREER_LATEST);

      if (!allowedHost(result.url, ["assamcareer.com"])) {
        throw new Error("Latest page redirected outside AssamCareer.com");
      }

      const html = result.buffer.toString("utf8");
      const regex = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

      const seen = new Set();
      let match;

      while (
        (match = regex.exec(html)) &&
        posts.length < MAX_ASSAMCAREER_ARTICLES
      ) {
        try {
          const url = new URL(
            match[1].replace(/&amp;/g, "&"),
            ASSAMCAREER_LATEST
          ).href;

          const title = cleanText(match[2]);

          if (
            title.length < 10 ||
            !isIndividualArticle(url) ||
            seen.has(url)
          ) continue;

          seen.add(url);

          posts.push({
            title,
            url,
            summary: "",
            publishedAt: null
          });
        } catch {}
      }

      if (!posts.length) {
        throw new Error("No individual article links found");
      }

      stats.assamCareer = {
        status: "Connected",
        method: "Latest Updates page",
        discovered: posts.length
      };
    } catch (error) {
      stats.assamCareer = {
        status: "Failed",
        errors: [
          ...errors,
          `${error.message} (${errorCode(error)})`
        ]
      };
      return;
    }
  }

  for (const post of posts.slice(0, MAX_ASSAMCAREER_ARTICLES)) {
    await inspectAssamCareerArticle(post, stats);
  }

  assamCareerUpdates = uniqueByUrl(
    assamCareerUpdates.filter(x => isIndividualArticle(x.url))
  ).slice(0, 1000);

  if (stats.assamCareer.status === "Connected") {
    stats.assamCareer.articlesInspected = Math.min(
      posts.length,
      MAX_ASSAMCAREER_ARTICLES
    );
    stats.assamCareer.errors = errors;
  }
}

/* -------------------------------------------------------
   AUTOMATIC DISCOVERY
------------------------------------------------------- */

async function discoverJobs() {
  if (refreshRunning) {
    return {
      started: false,
      message: "A refresh is already running."
    };
  }

  refreshRunning = true;

  const stats = {
    checked: 0,
    failed: 0,
    pagesChecked: 0,
    added: 0,
    verified: jobs.length,
    unverified: unverified.length,
    unverifiedAdded: 0,
    rejected: 0,
    pdfsRead: 0,
    documentErrors: 0,
    assamCareerAdded: 0,
    assamCareer: { status: "Pending" },
    errors: [],
    connectionAttempts: [],
    sourceResults: []
  };

  monitoring = stats;
  saveAll();

  console.log(`Axom Careers ${VERSION}: scan started`);

  try {
    for (const source of SOURCES) {
      try {
        await inspectSource(source, stats);
      } catch (error) {
        stats.failed++;
        stats.errors.push({
          source: source.name,
          message: `${error.message} | code=${errorCode(error)}`
        });
      }

      monitoring = stats;
      saveAll();
    }

    await fetchAssamCareerUpdates(stats);

    jobs = uniqueByUrl(jobs).slice(0, 1000);
    unverified = uniqueByUrl(unverified).slice(0, 1000);

    stats.verified = jobs.length;
    stats.unverified = unverified.length;

    lastChecked = new Date().toISOString();
    monitoring = stats;
    saveAll();

    console.log(
      `Scan complete: ${stats.checked} official sources connected; ` +
      `${stats.added} new screened notices; ` +
      `${stats.assamCareerAdded} AssamCareer updates added.`
    );

    return {
      started: true,
      completed: true,
      monitoring: stats
    };
  } catch (error) {
    stats.errors.push({
      source: "Scan",
      message: error.message
    });

    monitoring = stats;
    saveAll();

    return {
      started: true,
      completed: false,
      error: error.message
    };
  } finally {
    refreshRunning = false;
    saveAll();
  }
}

/* -------------------------------------------------------
   API ROUTES
------------------------------------------------------- */

app.get("/api/jobs", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    jobs,
    total: jobs.length,
    version: VERSION,
    lastChecked
  });
});

app.get("/api/updates", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    updates: assamCareerUpdates,
    total: assamCareerUpdates.length,
    version: VERSION,
    lastChecked,
    source: "AssamCareer.com"
  });
});

app.get("/api/unverified", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    jobs: unverified,
    total: unverified.length,
    version: VERSION,
    lastChecked
  });
});

app.get("/api/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    status: "running",
    website: "Axom Careers",
    version: VERSION,
    monitoredSources: SOURCES.length,
    externalSources: 1,
    refreshInProgress: refreshRunning,
    lastChecked,
    monitoring
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    status: "running",
    version: VERSION,
    refreshInProgress: refreshRunning,
    lastChecked,
    monitoring
  });
});

app.get("/api/sources", (req, res) => {
  res.json({
    total: SOURCES.length + 1,
    sources: [
      ...SOURCES.map(source => ({
        name: source.name,
        pages: source.pages
      })),
      {
        name: "AssamCareer.com",
        pages: [...ASSAMCAREER_FEEDS, ASSAMCAREER_LATEST]
      }
    ]
  });
});

/* -------------------------------------------------------
   MANUAL REFRESH
------------------------------------------------------- */

function startRefresh(req, res) {
  if (
    REFRESH_TOKEN &&
    req.get("x-refresh-token") !== REFRESH_TOKEN
  ) {
    return res.status(401).json({
      status: "unauthorized",
      message: "Refresh token required."
    });
  }

  if (refreshRunning) {
    return res.json({
      status: "already_running",
      message: "A refresh is already in progress."
    });
  }

  discoverJobs().catch(error =>
    console.error("Refresh error:", error)
  );

  return res.json({
    status: "started",
    message: "Axom Careers scan has started."
  });
}

app.post("/api/refresh", startRefresh);

/* -------------------------------------------------------
   HTML HELPERS
------------------------------------------------------- */

function htmlEscape(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    c => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[c]
  );
}

function safeExternalLink(value) {
  if (!value || !isHttpUrl(value)) return "";
  return value;
}

function pageShell(title, description, body, route = "/") {
  const canonical = `${BASE_URL}${route}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="${htmlEscape(description)}">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${htmlEscape(canonical)}">

<meta property="og:type" content="article">
<meta property="og:title" content="${htmlEscape(title)} | Axom Careers">
<meta property="og:description" content="${htmlEscape(description)}">
<meta property="og:url" content="${htmlEscape(canonical)}">

<title>${htmlEscape(title)} | Axom Careers</title>

<style>
*{box-sizing:border-box}
body{
 margin:0;background:#f3f7f4;color:#1b2c22;
 font:16px/1.7 system-ui,Arial,sans-serif
}
header,footer{background:#0c402e;color:#fff;padding:15px 18px}
header a,footer a{color:#f4d48b;text-decoration:none;margin-right:12px}
.wrap{max-width:900px;margin:auto;padding:20px 16px}
.paper{
 background:#fff;border:1px solid #e0e9e1;border-radius:15px;
 padding:clamp(20px,5vw,42px);margin:18px 0;overflow-wrap:anywhere
}
h1{font-size:clamp(27px,5vw,40px);line-height:1.2;color:#153d2c}
h2{margin-top:28px;color:#174a35}
p,li{color:#53645a}
.meta,.small{font-size:13px;color:#718078}
.btn{
 display:inline-block;background:#126746;color:#fff;padding:11px 16px;
 border-radius:8px;text-decoration:none;font-weight:700;margin:5px 5px 5px 0
}
.btn.secondary{background:#e9f3ed;color:#126746;border:1px solid #cbded1}
.back{display:inline-block;margin:8px 0 18px;color:#126746;text-decoration:none}
.notice{padding:13px;background:#f2f7f3;border-left:4px solid #21845a;border-radius:5px}
.job-fields{
 display:grid;grid-template-columns:repeat(2,minmax(0,1fr));
 gap:10px;margin:18px 0
}
.field{
 background:#f4f8f5;border:1px solid #e1ebe3;
 border-radius:9px;padding:12px
}
.field strong{display:block;color:#174a35;font-size:13px}
.field span{display:block;color:#34483b;font-weight:650;margin-top:3px}
.article-content{white-space:pre-line;overflow-wrap:anywhere}
.article-content p{margin:0 0 15px}
@media(max-width:560px){
 .job-fields{grid-template-columns:1fr}
 header a{margin-right:8px}
}
</style>
</head>
<body>
<header>
<div class="wrap" style="padding:0">
<a href="/"><strong>অ Axom Careers</strong></a>
<a href="/">Home</a>
<a href="/about">About</a>
<a href="/contact">Contact</a>
</div>
</header>
<main class="wrap">
<article class="paper">${body}</article>
</main>
<footer>
<div class="wrap" style="padding:0">
Axom Careers · Independent Assam career information portal
<br>
<a href="/privacy-policy">Privacy</a>
<a href="/disclaimer">Disclaimer</a>
<a href="/terms">Terms</a>
<a href="/contact">Contact</a>
</div>
</footer>
</body>
</html>`;
}

function sendInfoPage(res, title, description, body, route) {
  res.type("html").send(pageShell(title, description, body, route));
}

function fieldBox(label, value) {
  const shown = value || "Not mentioned in available source";
  return `<div class="field">
    <strong>${htmlEscape(label)}</strong>
    <span>${htmlEscape(shown)}</span>
  </div>`;
}

function renderJobFields(item) {
  return `
  <div class="job-fields">
    ${fieldBox("Post name", item.postName)}
    ${fieldBox("Total vacancies", item.vacancies)}
    ${fieldBox("Educational qualification", item.qualification)}
    ${fieldBox("Age limit", item.ageLimit)}
    ${fieldBox("Salary / pay scale", item.salary)}
    ${fieldBox("Application fee", item.applicationFee)}
    ${fieldBox("Application start date", item.startDate)}
    ${fieldBox("Last date to apply", item.lastDate)}
    ${fieldBox("Selection process", item.selectionProcess)}
  </div>`;
}

function renderLinkButton(url, label, secondary = false) {
  const safe = safeExternalLink(url);
  if (!safe) return "";
  return `<a class="btn ${secondary ? "secondary" : ""}"
    href="${htmlEscape(safe)}"
    target="_blank"
    rel="noopener noreferrer">${htmlEscape(label)} ↗</a>`;
}

/* -------------------------------------------------------
   INDIVIDUAL OFFICIAL NOTICE PAGES
------------------------------------------------------- */

app.get("/notice/:id", (req, res) => {
  const item =
    jobs.find(x => x.id === req.params.id) ||
    unverified.find(x => x.id === req.params.id);

  if (!item) {
    return res.status(404).send(
      pageShell(
        "Notice not found",
        "This notice is unavailable.",
        `<h1>Notice not found</h1>
        <p>Please browse the latest notices.</p>
        <a class="btn" href="/">Back to Axom Careers</a>`,
        req.path
      )
    );
  }

  const description = (
    item.description ||
    "Read the recruitment information and confirm it with the official notification."
  ).slice(0, 155);

  const status = item.contentScreened
    ? "PDF content screened — manual confirmation required"
    : "Not independently verified";

  const notificationUrl =
    item.notificationUrl || item.url || "";

  const pdfUrl = item.pdfUrl ||
    (isPdfUrl(item.url || "") ? item.url : "");

  const body = `
<a class="back" href="/">← Back to Axom Careers</a>

<p class="meta">
${htmlEscape(item.organisation || "Recruiting organisation")}
· ${htmlEscape(status)}
</p>

<h1>${htmlEscape(item.title || "Recruitment notice")}</h1>

<p class="meta">
Date added: ${htmlEscape(formatDate(item.dateFound))}
</p>

<div class="notice">
<strong>Important:</strong>
This listing is automatically collected and extracted. Please confirm all dates,
eligibility conditions and application instructions in the original notification.
Missing information has not been guessed.
</div>

<h2>Important recruitment details</h2>

${renderJobFields(item)}

<h2>Application and official documents</h2>

${renderLinkButton(item.applyUrl, "Apply Online")}
${renderLinkButton(notificationUrl, "Official Notification", true)}
${renderLinkButton(pdfUrl, "Download PDF", true)}

${!item.applyUrl ? `
<p class="small">
A separate application link was not identified automatically. Check the official
notification for the correct application portal.
</p>` : ""}

<h2>Notification information</h2>

<p class="article-content">${htmlEscape(item.description || "No readable notification text was extracted.")}</p>

<h2>Source information</h2>

<p class="small">
Organisation: ${htmlEscape(item.organisation || "Not specified")}<br>
Source domain: ${htmlEscape(item.sourceDomain || "")}<br>
Source page: ${htmlEscape(item.sourcePage || "")}
</p>

<div class="notice">
Axom Careers is an independent information portal. It is not affiliated with
the recruiting organisation. Always rely on the official notification for
final eligibility and application decisions.
</div>
`;

  res.type("html").send(
    pageShell(item.title, description, body, req.path)
  );
});

/* -------------------------------------------------------
   ASSAMCAREER INTERNAL ARTICLE PAGES
------------------------------------------------------- */

app.get("/updates/:id", (req, res) => {
  const item = assamCareerUpdates.find(
    x => x.id === req.params.id
  );

  if (!item) {
    return res.status(404).send(
      pageShell(
        "Update not found",
        "This update is unavailable.",
        `<h1>Update not found</h1>
        <p>Please browse the latest updates.</p>
        <a class="btn" href="/">Back to Axom Careers</a>`,
        req.path
      )
    );
  }

  const description = (
    item.description ||
    "Read this Assam career and education update."
  ).slice(0, 155);

  const content = item.fullContent || item.description || "";

  const body = `
<a class="back" href="/">← Back to Axom Careers</a>

<p class="meta">
${htmlEscape(item.category || "Career update")}
· Source: AssamCareer.com
</p>

<h1>${htmlEscape(item.title)}</h1>

<p class="meta">
Published: ${htmlEscape(formatDate(item.publishedAt))}
</p>

<div class="notice">
This article is presented within Axom Careers for easier reading.
The original publisher is AssamCareer.com. Details have not been independently
verified by Axom Careers.
</div>

<h2>Complete available article content</h2>

<div class="article-content">
${htmlEscape(content || "The complete article text could not be extracted.")}
</div>

<h2>Important reminder</h2>

<p>
For recruitment, admission, examination or scholarship matters, confirm exact
details with the responsible organisation. Check eligibility, dates, fees,
required documents and application instructions before taking action.
</p>

<p>
${renderLinkButton(item.url, "Visit Original Source", true)}
</p>

<p class="small">
Source: AssamCareer.com
</p>
`;

  res.type("html").send(
    pageShell(item.title, description, body, req.path)
  );
});

/* -------------------------------------------------------
   ABOUT
------------------------------------------------------- */

app.get("/about", (req, res) => {
  sendInfoPage(
    res,
    "About Axom Careers",
    "Learn about Axom Careers, an independent portal sharing Assam job and education updates.",
    `<h1>About Axom Careers</h1>
    <p>Axom Careers is an independent information portal helping readers discover employment,
    recruitment, admit card, result, admission, examination and scholarship updates relevant to Assam.</p>
    <p>We organise publicly available information into readable summaries and identify sources so
    readers can verify details before taking action.</p>
    <h2>Our approach</h2>
    <ul>
    <li>Present information in clear language.</li>
    <li>Identify the source of each update.</li>
    <li>Distinguish extracted information from independently verified information.</li>
    <li>Encourage applicants to confirm eligibility, dates, fees and instructions with the responsible organisation.</li>
    </ul>
    <p>Axom Careers is not a government website and is not affiliated with any government department,
    recruitment board or AssamCareer.com.</p>`,
    "/about"
  );
});

/* -------------------------------------------------------
   CONTACT
------------------------------------------------------- */

app.get("/contact", (req, res) => {
  sendInfoPage(
    res,
    "Contact Axom Careers",
    "Contact Axom Careers for corrections, broken links, source attribution or feedback.",
    `<h1>Contact Axom Careers</h1>
    <p>For corrections, broken links, source attribution or general feedback, contact the website administrator.</p>
    <p><strong>Email:</strong>
    <a href="mailto:pankaj44ucom@gmail.com">pankaj44ucom@gmail.com</a></p>
    <p>Please include the page title and source URL when reporting an issue.</p>`,
    "/contact"
  );
});

/* -------------------------------------------------------
   PRIVACY POLICY
------------------------------------------------------- */

app.get("/privacy-policy", (req, res) => {
  sendInfoPage(
    res,
    "Privacy Policy",
    "Privacy information for visitors to Axom Careers.",
    `<h1>Privacy Policy</h1>
    <p>This policy describes general data practices for Axom Careers. The site owner must keep it accurate as services are added or changed.</p>
    <h2>Server logs</h2>
    <p>The hosting provider may process technical information such as IP address, browser type, request time and error logs to operate, secure and troubleshoot the website.</p>
    <h2>Cookies and advertising</h2>
    <p>Third-party analytics or advertising services may use cookies or similar technologies if enabled. If Google AdSense is added, Google and its partners may use cookies to serve and measure advertisements subject to their policies and visitor settings. Required consent notices must be implemented where applicable.</p>
    <h2>External websites</h2>
    <p>External links are operated by third parties and are subject to their own privacy policies.</p>
    <h2>Contact</h2>
    <p>For privacy questions, email <a href="mailto:pankaj44ucom@gmail.com">pankaj44ucom@gmail.com</a>.</p>`,
    "/privacy-policy"
  );
});

/* -------------------------------------------------------
   DISCLAIMER
------------------------------------------------------- */

app.get("/disclaimer", (req, res) => {
  sendInfoPage(
    res,
    "Disclaimer",
    "Important information about the accuracy and use of listings on Axom Careers.",
    `<h1>Disclaimer</h1>
    <p>Axom Careers is an independent information portal. It is not owned, operated, authorised or endorsed by the Government of Assam, the Government of India, any recruitment board, educational institution or third-party source mentioned here.</p>
    <p>Information is collected from public webpages and source listings and may be incomplete, delayed or changed by the original publisher. A listing is not confirmation that a vacancy, examination, admission or application is currently open.</p>
    <p>Readers must verify the original notification, eligibility, age limits, fees, dates, vacancies and instructions with the responsible organisation before applying or making decisions.</p>
    <p>Axom Careers does not guarantee completeness or accuracy and is not responsible for decisions made based on the information presented.</p>`,
    "/disclaimer"
  );
});

/* -------------------------------------------------------
   TERMS
------------------------------------------------------- */

app.get("/terms", (req, res) => {
  sendInfoPage(
    res,
    "Terms and Conditions",
    "Terms for using Axom Careers.",
    `<h1>Terms and Conditions</h1>
    <p>By using Axom Careers, visitors agree to use the information for lawful, personal and informational purposes.</p>
    <h2>Use of information</h2>
    <p>Visitors should independently verify important details with the original publisher or responsible organisation. Axom Careers does not guarantee the completeness, accuracy or continued availability of third-party information.</p>
    <h2>External links</h2>
    <p>External websites are outside our control and are subject to their own terms.</p>
    <h2>Availability</h2>
    <p>We may update, suspend or change website features without notice. Free hosting services may experience downtime or temporary data loss.</p>
    <h2>Changes</h2>
    <p>These terms may be updated as the website develops.</p>`,
    "/terms"
  );
});

/* -------------------------------------------------------
   ROBOTS.TXT
------------------------------------------------------- */

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    "User-agent: *\n" +
    "Allow: /\n" +
    "Disallow: /api/\n" +
    `Sitemap: ${BASE_URL}/sitemap.xml\n`
  );
});

/* -------------------------------------------------------
   SITEMAP
------------------------------------------------------- */

app.get("/sitemap.xml", (req, res) => {
  const urls = [
    "/",
    "/about",
    "/contact",
    "/privacy-policy",
    "/disclaimer",
    "/terms",
    ...jobs.map(x => `/notice/${encodeURIComponent(x.id)}`),
    ...unverified.map(x => `/notice/${encodeURIComponent(x.id)}`),
    ...assamCareerUpdates.map(x => `/updates/${encodeURIComponent(x.id)}`)
  ];

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
    [...new Set(urls)].map(route =>
      `<url><loc>${htmlEscape(BASE_URL + route)}</loc></url>`
    ).join("") +
    `</urlset>`;

  res.type("application/xml").send(xml);
});

/* -------------------------------------------------------
   404
------------------------------------------------------- */

app.use((req, res) => {
  res.status(404).type("html").send(
    pageShell(
      "Page not found",
      "The requested page could not be found.",
      `<h1>Page not found</h1>
      <p>The page may have moved or been removed.</p>
      <a class="btn" href="/">Return to Axom Careers</a>`,
      req.path
    )
  );
});

/* -------------------------------------------------------
   ERROR HANDLER
------------------------------------------------------- */

app.use((error, req, res, next) => {
  console.error("Server error:", error);

  if (res.headersSent) return next(error);

  res.status(500).json({
    error: "Internal server error"
  });
});

/* -------------------------------------------------------
   START SERVER
------------------------------------------------------- */

app.listen(PORT, () => {
  console.log(`Axom Careers ${VERSION} running on port ${PORT}`);

  setTimeout(() => {
    if (!refreshRunning) {
      discoverJobs().catch(error =>
        console.error("Initial scan error:", error)
      );
    }
  }, 15000);
});

/* -------------------------------------------------------
   AUTOMATIC SCAN EVERY THREE HOURS
------------------------------------------------------- */

cron.schedule("0 */3 * * *", () => {
  console.log("Scheduled three-hour scan started");

  discoverJobs().catch(error =>
    console.error("Scheduled scan error:", error)
  );
});
