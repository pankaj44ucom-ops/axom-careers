require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;
const VERSION = "15.0";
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
    allowedHosts: [
      "apscrecruitment.in",
      "apsc.nic.in"
    ]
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
    pages: [
      "https://dee.assam.gov.in/"
    ],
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
    pages: [
      "https://ghconline.gov.in/"
    ],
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
    pages: [
      "https://madhyamik.assam.gov.in/"
    ],
    allowedHosts: ["madhyamik.assam.gov.in"]
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    pages: [
      "https://mhrb.assam.gov.in/"
    ],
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

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const parsed = JSON.parse(
      fs.readFileSync(file, "utf8")
    );

    return parsed == null ? fallback : parsed;

  } catch (error) {
    console.error(
      "Could not read",
      path.basename(file),
      error.message
    );

    return fallback;
  }
}

function readArray(file) {
  const value = readJson(file, []);

  return Array.isArray(value) ? value : [];
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;

  fs.writeFileSync(
    temp,
    JSON.stringify(value, null, 2)
  );

  fs.renameSync(temp, file);
}

function makeId(value) {
  return crypto
    .createHash("sha256")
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
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([\da-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);

    return (
      url.protocol === "http:" ||
      url.protocol === "https:"
    );

  } catch {
    return false;
  }
}

function allowedHost(url, hosts) {
  try {
    const host = new URL(url).hostname.toLowerCase();

    return hosts.some(item =>
      host === item ||
      host.endsWith(`.${item}`)
    );

  } catch {
    return false;
  }
}

function isPdfUrl(url, type = "") {
  return (
    /\.pdf(?:$|[?#])/i.test(url) ||
    /application\/pdf/i.test(type)
  );
}

function errorCode(error) {
  if (
    error?.name === "AbortError" ||
    error?.name === "TimeoutError" ||
    /aborted|timed out/i.test(error?.message || "")
  ) {
    return "ABORT_ERR";
  }

  return (
    error?.cause?.code ||
    error?.code ||
    error?.name ||
    "UNKNOWN_ERROR"
  );
}

/* -------------------------------------------------------
   FETCH PAGE
------------------------------------------------------- */

async function fetchPage(url) {
  if (!isHttpUrl(url)) {
    throw new Error("INVALID_URL");
  }

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT
  );

  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,

      headers: {
        "User-Agent":
          `Mozilla/5.0 (compatible; AxomCareersBot/${VERSION})`,

        "Accept":
          "text/html,application/xhtml+xml,application/atom+xml,application/rss+xml,application/pdf,*/*",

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

    const contentType =
      response.headers.get("content-type") || "";

    const limit = isPdfUrl(finalUrl, contentType)
      ? MAX_PDF_SIZE
      : MAX_HTML_SIZE;

    const length = Number(
      response.headers.get("content-length") || 0
    );

    if (length > limit) {
      await response.body?.cancel();

      throw new Error("RESPONSE_TOO_LARGE");
    }

    const buffer = Buffer.from(
      await response.arrayBuffer()
    );

    if (buffer.length > limit) {
      throw new Error("RESPONSE_TOO_LARGE");
    }

    return {
      url: finalUrl,
      contentType,
      buffer
    };

  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------
   RECRUITMENT DETECTION
------------------------------------------------------- */

function recruitmentScore(title, body = "") {
  const text =
    `${title} ${body}`.toLowerCase();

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
  const text =
    `${title} ${body}`.toLowerCase();

  if (
    [
      "e-tender",
      "tender notice",
      "quotation notice",
      "procurement notice"
    ].some(x => text.includes(x))
  ) {
    return false;
  }

  return recruitmentScore(title, body) >= 2;
}

function extractTitle(html) {
  const match = html.match(
    /<title[^>]*>([\s\S]*?)<\/title>/i
  );

  return match
    ? cleanText(match[1])
    : "Official recruitment notice";
}

function extractLinks(html, pageUrl, hosts) {
  const results = [];

  const regex =
    /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while (
    (match = regex.exec(html)) &&
    results.length < 120
  ) {
    try {
      const url = new URL(
        match[1].trim().replace(/&amp;/g, "&"),
        pageUrl
      ).href;

      const title = cleanText(match[2]);

      if (
        !isHttpUrl(url) ||
        !allowedHost(url, hosts)
      ) {
        continue;
      }

      if (
        !isPdfUrl(url) &&
        !isRecruitmentCandidate(title, url)
      ) {
        continue;
      }

      results.push({
        url,
        title: title || "Recruitment notice",
        pdf: isPdfUrl(url)
      });

    } catch {}
  }

  return [
    ...new Map(
      results.map(x => [x.url, x])
    ).values()
  ];
}

function domainOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function alreadyHas(list, item) {
  return list.some(existing =>
    existing.id === item.id ||
    existing.url === item.url
  );
}

function makeNotice(
  source,
  title,
  pageUrl,
  documentUrl,
  body,
  verified
) {
  return {
    id: makeId(documentUrl || pageUrl),

    title:
      cleanText(title).slice(0, 250) ||
      "Recruitment notice",

    organisation: source,

    description:
      cleanText(body).slice(0, 5000) ||
      "Open the official notification to check eligibility, dates and application instructions.",

    url: documentUrl || pageUrl,

    sourceDomain:
      domainOf(documentUrl || pageUrl),

    sourcePage: pageUrl,

    dateFound: new Date().toISOString(),

    verified: !!verified,

    verificationStatus: verified
      ? "Content-screened — confirm official notice"
      : "Unverified — manual checking required"
  };
}

/* -------------------------------------------------------
   DATA STORAGE
------------------------------------------------------- */

let jobs = readArray(DATA_FILE);

let unverified =
  readArray(UNVERIFIED_FILE);

let assamCareerUpdates =
  readArray(UPDATES_FILE);

let refreshRunning = false;

const savedStatus =
  readJson(STATUS_FILE, {});

let lastChecked =
  savedStatus.lastChecked || null;

let monitoring =
  savedStatus.monitoring || {};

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
  supplied = null
) {
  try {
    const result =
      supplied || await fetchPage(documentUrl);

    const sourceInfo =
      SOURCES.find(s => s.name === source);

    if (
      !sourceInfo ||
      !allowedHost(result.url, sourceInfo.allowedHosts)
    ) {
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

    const verified =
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
      verified
    );

    if (verified) {
      if (!alreadyHas(jobs, item)) {
        jobs.unshift(item);
        stats.added++;
      }

    } else if (
      !alreadyHas(unverified, item) &&
      !alreadyHas(jobs, item)
    ) {
      unverified.unshift(item);
      stats.unverifiedAdded++;
    }

  } catch (error) {
    stats.documentErrors++;

    stats.errors.push({
      source,
      url: documentUrl,
      message:
        `${error.message} | code=${errorCode(error)}`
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

      if (
        !allowedHost(result.url, source.allowedHosts)
      ) {
        throw new Error(
          "REDIRECTED_OUTSIDE_OFFICIAL_DOMAIN"
        );
      }

      connected.push(result);

      stats.pagesChecked++;

      if (connected.length >= 2) break;

    } catch (error) {
      const failure = {
        source: source.name,
        url,
        message:
          `${error.message} | code=${errorCode(error)}`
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
    const pdf =
      isPdfUrl(page.url, page.contentType) ||
      page.buffer.subarray(0, 5).toString() === "%PDF-";

    if (pdf) {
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

    const links = extractLinks(
      page.buffer.toString("utf8"),
      page.url,
      source.allowedHosts
    ).sort(
      (a, b) => Number(b.pdf) - Number(a.pdf)
    );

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
        stats
      );
    }
  }
}

/* -------------------------------------------------------
   ASSAMCAREER.COM IMPORTER
------------------------------------------------------- */

function safeDate(value) {
  if (!value) return null;

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString();
}

function xmlValue(block, tag) {
  const escaped = tag.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

  const match = block.match(
    new RegExp(
      `<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`,
      "i"
    )
  );

  return match
    ? match[1].replace(
        /^<!\[CDATA\[|\]\]>$/g,
        ""
      ).trim()
    : "";
}

function xmlLink(block) {
  const tags = [
    ...block.matchAll(
      /<link\b([^>]*)>([\s\S]*?)<\/link>/gi
    )
  ];

  for (const match of tags) {
    const href = match[1].match(
      /\bhref=["']([^"']+)["']/i
    );

    const rel = match[1].match(
      /\brel=["']([^"']+)["']/i
    );

    if (
      href &&
      (!rel || /alternate/i.test(rel[1]))
    ) {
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

  if (/admit|call letter|hall ticket/.test(t)) {
    return "Admit Cards";
  }

  if (/result|merit list|selection list|score card/.test(t)) {
    return "Results";
  }

  if (/admission|entrance|counselling/.test(t)) {
    return "Admissions";
  }

  if (/scholarship|stipend|fellowship/.test(t)) {
    return "Scholarships";
  }

  if (/exam|routine|syllabus|answer key/.test(t)) {
    return "Exams";
  }

  if (/recruitment|vacancy|vacancies|job|posts|hiring|career|appointment/.test(t)) {
    return "Jobs";
  }

  return "Other Updates";
}

/* -------------------------------------------------------
   EXTRACT FEED ITEMS
------------------------------------------------------- */

function extractFeedItems(xml) {
  const blocks = [
    ...xml.matchAll(
      /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi
    )
  ].map(x => x[2]);

  return blocks.map(block => {
    const title =
      cleanText(xmlValue(block, "title"));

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
   EXTRACT PUBLICATION DATE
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

/* -------------------------------------------------------
   EXTRACT ARTICLE SUMMARY
------------------------------------------------------- */

function extractArticleSummary(html) {
  let content = "";

  const patterns = [
    /<div\b[^>]*class=["'][^"']*post-body[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i,

    /<article\b[^>]*>([\s\S]*?)<\/article>/i,

    /<main\b[^>]*>([\s\S]*?)<\/main>/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);

    if (match?.[1]?.length > 150) {
      content = match[1];
      break;
    }
  }

  if (!content) content = html;

  content = content
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<form[\s\S]*?<\/form>/gi, " ")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, " ")
    .replace(/<img\b[^>]*>/gi, " ");

  const text = cleanText(content);

  if (text.length < 80) return "";

  const sentences =
    text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ||
    [text];

  let summary = "";

  for (const sentence of sentences) {
    const part = sentence.trim();

    if (part.length < 20) continue;

    if (
      (summary + " " + part).length > 1000
    ) {
      break;
    }

    summary +=
      (summary ? " " : "") + part;

    if (summary.length >= 650) break;
  }

  return summary.slice(0, 1000);
}

/* -------------------------------------------------------
   SAVE ASSAMCAREER UPDATE
------------------------------------------------------- */

function saveAssamCareerItem(post, stats) {
  const item = {
    id: makeId(post.url),

    title: post.title.slice(0, 250),

    organisation: "AssamCareer.com",

    category: classifyUpdate(post.title),

    description:
      post.summary ||
      "A career update was listed by AssamCareer.com. Check the original article and responsible organisation for complete details.",

    url: post.url,

    sourceDomain: "www.assamcareer.com",

    sourcePage: ASSAMCAREER_LATEST,

    publishedAt: post.publishedAt || null,

    dateFound: new Date().toISOString(),

    verified: false,

    verificationStatus:
      "Source update — verify details with the official notification"
  };

  const index = assamCareerUpdates.findIndex(
    old =>
      old.url === item.url ||
      old.id === item.id
  );

  if (index >= 0) {
    const old = assamCareerUpdates[index];

    assamCareerUpdates[index] = {
      ...old,
      ...item,

      publishedAt:
        item.publishedAt ||
        old.publishedAt ||
        null,

      dateFound:
        old.dateFound ||
        item.dateFound
    };

  } else {
    assamCareerUpdates.unshift(item);

    stats.assamCareerAdded++;
  }
}

/* -------------------------------------------------------
   INSPECT ASSAMCAREER ARTICLE
------------------------------------------------------- */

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
      ? cleanText(titleMatch[1])
          .replace(/\s*[-|].*$/, "")
          .trim()
      : post.title;

    if (title.length < 10) {
      title = post.title;
    }

    saveAssamCareerItem({
      title,
      url: post.url,

      summary:
        extractArticleSummary(html) ||
        post.summary,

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

      message:
        `${error.message} | code=${errorCode(error)}`
    });
  }
}

/* -------------------------------------------------------
   FETCH ASSAMCAREER UPDATES
------------------------------------------------------- */

async function fetchAssamCareerUpdates(stats) {
  const errors = [];

  let posts = [];

  for (const feedUrl of ASSAMCAREER_FEEDS) {
    try {
      const result = await fetchPage(feedUrl);

      if (
        !allowedHost(result.url, ["assamcareer.com"])
      ) {
        throw new Error(
          "Feed redirected outside AssamCareer.com"
        );
      }

      const found = extractFeedItems(
        result.buffer.toString("utf8")
      );

      if (!found.length) {
        throw new Error(
          "No valid individual article links found"
        );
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

  /* Fallback to Latest Updates page */

  if (!posts.length) {
    try {
      const result = await fetchPage(
        ASSAMCAREER_LATEST
      );

      if (
        !allowedHost(result.url, ["assamcareer.com"])
      ) {
        throw new Error(
          "Latest page redirected outside AssamCareer.com"
        );
      }

      const html = result.buffer.toString("utf8");

      const regex =
        /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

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
          ) {
            continue;
          }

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
        throw new Error(
          "No individual article links found"
        );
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

  for (
    const post of posts.slice(
      0,
      MAX_ASSAMCAREER_ARTICLES
    )
  ) {
    await inspectAssamCareerArticle(post, stats);
  }

  assamCareerUpdates = [
    ...new Map(
      assamCareerUpdates
        .filter(x => isIndividualArticle(x.url))
        .map(x => [x.url, x])
    ).values()
  ].slice(0, 1000);

  if (stats.assamCareer.status === "Connected") {
    stats.assamCareer.articlesInspected =
      Math.min(
        posts.length,
        MAX_ASSAMCAREER_ARTICLES
      );

    stats.assamCareer.errors = errors;
  }
}

/* -------------------------------------------------------
   AUTOMATIC JOB DISCOVERY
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

    assamCareer: {
      status: "Pending"
    },

    errors: [],
    connectionAttempts: [],
    sourceResults: []
  };

  monitoring = stats;

  saveAll();

  console.log(
    `Axom Careers ${VERSION}: scan started`
  );

  try {
    for (const source of SOURCES) {
      try {
        await inspectSource(source, stats);

      } catch (error) {
        stats.failed++;

        stats.errors.push({
          source: source.name,

          message:
            `${error.message} | code=${errorCode(error)}`
        });
      }

      monitoring = stats;

      saveAll();
    }

    await fetchAssamCareerUpdates(stats);

    jobs = [
      ...new Map(
        jobs.map(x => [x.url || x.id, x])
      ).values()
    ].slice(0, 1000);

    unverified = [
      ...new Map(
        unverified.map(x => [x.url || x.id, x])
      ).values()
    ].slice(0, 1000);

    stats.verified = jobs.length;
    stats.unverified = unverified.length;

    lastChecked = new Date().toISOString();

    monitoring = stats;

    saveAll();

    console.log(
      `Scan complete: ${stats.checked} official sources connected; ` +
      `${stats.added} verified-screened notices; ` +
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
  res.json({
    jobs,
    total: jobs.length,
    version: VERSION,
    lastChecked
  });
});

app.get("/api/updates", (req, res) => {
  res.json({
    updates: assamCareerUpdates,
    total: assamCareerUpdates.length,
    version: VERSION,
    lastChecked,
    source: "AssamCareer.com"
  });
});

app.get("/api/unverified", (req, res) => {
  res.json({
    jobs: unverified,
    total: unverified.length,
    version: VERSION,
    lastChecked
  });
});

app.get("/api/health", (req, res) => {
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

        pages: [
          ...ASSAMCAREER_FEEDS,
          ASSAMCAREER_LATEST
        ]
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
   HTML PAGE HELPERS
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

function pageShell(
  title,
  description,
  body,
  route = "/"
) {
  const canonical = `${BASE_URL}${route}`;

  return `<!doctype html>
<html lang="en">
<head>

<meta charset="utf-8">

<meta name="viewport"
content="width=device-width,initial-scale=1">

<meta name="description"
content="${htmlEscape(description)}">

<meta name="robots"
content="index,follow">

<link rel="canonical"
href="${htmlEscape(canonical)}">

<meta property="og:type"
content="article">

<meta property="og:title"
content="${htmlEscape(title)} | Axom Careers">

<meta property="og:description"
content="${htmlEscape(description)}">

<meta property="og:url"
content="${htmlEscape(canonical)}">

<title>${htmlEscape(title)} | Axom Careers</title>

<style>

*{
box-sizing:border-box
}

body{
margin:0;
background:#f4f8f5;
color:#1b2c22;
font:16px/1.7 system-ui,Arial,sans-serif
}

header,footer{
background:#0c402e;
color:#fff;
padding:15px 18px
}

header a,footer a{
color:#f4d48b;
text-decoration:none;
margin-right:12px
}

.wrap{
max-width:900px;
margin:auto;
padding:20px 16px
}

.paper{
background:#fff;
border:1px solid #e0e9e1;
border-radius:15px;
padding:clamp(20px,5vw,42px);
margin:18px 0;
overflow-wrap:anywhere
}

h1{
font-size:clamp(27px,5vw,40px);
line-height:1.2;
color:#153d2c
}

h2{
margin-top:28px;
color:#174a35
}

p,li{
color:#53645a
}

.meta,.small{
font-size:13px;
color:#718078
}

.btn{
display:inline-block;
background:#126746;
color:#fff;
padding:10px 15px;
border-radius:8px;
text-decoration:none;
font-weight:700
}

.back{
display:inline-block;
margin:8px 0 18px;
color:#126746;
text-decoration:none
}

.notice{
padding:12px;
background:#f2f7f3;
border-left:4px solid #21845a;
border-radius:5px
}

</style>

</head>

<body>

<header>

<div class="wrap" style="padding:0">

<a href="/">
<strong>অ Axom Careers</strong>
</a>

<a href="/">Home</a>

<a href="/about">About</a>

<a href="/contact">Contact</a>

</div>

</header>

<main class="wrap">

<article class="paper">

${body}

</article>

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

function sendInfoPage(
  res,
  title,
  description,
  body,
  route
) {
  res.type("html").send(
    pageShell(title, description, body, route)
  );
}

function formatDate(value) {
  if (!value) {
    return "Date not provided by source";
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? "Date not provided by source"
    : date.toLocaleDateString(
        "en-IN",
        {
          day: "numeric",
          month: "long",
          year: "numeric"
        }
      );
}

/* -------------------------------------------------------
   INDIVIDUAL NOTICE PAGES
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
    "Read the recruitment information and verify it with the official notification."
  ).slice(0, 155);

  const details =
    item.description ||
    "The source document did not provide readable text. Open the official notice for full details.";

  const status = item.verified
    ? "Content-screened"
    : "Unverified — check carefully";

  const body = `

<a class="back" href="/">
← Back to Axom Careers
</a>

<p class="meta">

${htmlEscape(item.organisation || "Recruiting organisation")}

·

${htmlEscape(status)}

</p>

<h1>
${htmlEscape(item.title || "Recruitment notice")}
</h1>

<p class="meta">

Found:

${htmlEscape(formatDate(item.dateFound))}

</p>

<div class="notice">

<strong>Important:</strong>

This is an automatically collected listing. It is not a guarantee that applications are currently open. Always confirm details in the official notification.

</div>

<h2>Recruitment information</h2>

<p>${htmlEscape(details)}</p>

<h2>Details applicants should confirm</h2>

<ul>

<li>Post name and number of vacancies</li>

<li>Educational qualification and experience</li>

<li>Age limit and applicable relaxations</li>

<li>Pay scale or salary</li>

<li>Application fee and selection process</li>

<li>Opening date and last date</li>

<li>Application method and required documents</li>

</ul>

<p class="small">

Source page:

${htmlEscape(item.sourcePage || item.sourceDomain || "")}

</p>

<p>

<a class="btn"
href="${htmlEscape(item.url)}"
target="_blank"
rel="noopener noreferrer">

View official notification ↗

</a>

</p>

<p class="small">

Axom Careers is independent and is not affiliated with the recruiting organisation.

</p>
`;

  res.type("html").send(
    pageShell(
      item.title,
      description,
      body,
      req.path
    )
  );
});

/* -------------------------------------------------------
   ASSAMCAREER ARTICLE SUMMARY PAGES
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

  const body = `

<a class="back" href="/">
← Back to latest updates
</a>

<p class="meta">

${htmlEscape(item.category || "Career update")}

· Source: AssamCareer.com

</p>

<h1>
${htmlEscape(item.title)}
</h1>

<p class="meta">

Published:

${htmlEscape(formatDate(item.publishedAt))}

</p>

<h2>Summary of this update</h2>

<p>
${htmlEscape(
  item.description ||
  "The source preview did not provide a detailed summary."
)}
</p>

<h2>What readers should check</h2>

<p>
For recruitment, admission, examination or scholarship matters, confirm the exact details with the responsible organisation. Check eligibility, dates, fees, required documents and application instructions before taking action.
</p>

<p class="notice">

This page contains an independently presented summary, not the complete original article. Details have not been independently verified by Axom Careers.

</p>

<p>

<a class="btn"
href="${htmlEscape(item.url)}"
target="_blank"
rel="noopener noreferrer">

View original source ↗

</a>

</p>

<p class="small">

Source: AssamCareer.com

</p>
`;

  res.type("html").send(
    pageShell(
      item.title,
      description,
      body,
      req.path
    )
  );
});

/* -------------------------------------------------------
   ABOUT PAGE
------------------------------------------------------- */

app.get("/about", (req, res) => {
  sendInfoPage(
    res,

    "About Axom Careers",

    "Learn about Axom Careers, an independent portal sharing Assam job and education updates.",

    `<h1>About Axom Careers</h1>

<p>
Axom Careers is an independent information portal helping readers discover employment, recruitment, admit card, result, admission, examination and scholarship updates relevant to Assam.
</p>

<p>
We organise publicly available information into readable summaries and identify the source so readers can verify details before taking action.
</p>

<h2>Our approach</h2>

<ul>

<li>Present information in clear language.</li>

<li>Identify the source of each update.</li>

<li>Distinguish source listings from content-screened notices.</li>

<li>Encourage applicants to confirm eligibility, dates, fees and instructions with the responsible organisation.</li>

</ul>

<p>
Axom Careers is not a government website and is not affiliated with any government department, recruitment board or AssamCareer.com.
</p>`,

    "/about"
  );
});

/* -------------------------------------------------------
   CONTACT PAGE
------------------------------------------------------- */

app.get("/contact", (req, res) => {
  sendInfoPage(
    res,

    "Contact Axom Careers",

    "Contact Axom Careers for corrections, broken links, source attribution or feedback.",

    `<h1>Contact Axom Careers</h1>

<p>
For corrections, broken links, source attribution or general feedback, contact the website administrator.
</p>

<p>
<strong>Email:</strong>

<a href="mailto:pankaj44ucom@gmail.com">
pankaj44ucom@gmail.com
</a>

</p>

<p>
Please include the page title and source URL when reporting an issue.
</p>`,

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

<p>
This policy describes general data practices for Axom Careers. The site owner must keep it accurate as services are added or changed.
</p>

<h2>Server logs</h2>

<p>
The hosting provider may process technical information such as IP address, browser type, request time and error logs to operate, secure and troubleshoot the website.
</p>

<h2>Cookies and advertising</h2>

<p>
Third-party analytics or advertising services may use cookies or similar technologies if enabled. If Google AdSense is added, Google and its partners may use cookies to serve and measure advertisements subject to their policies and visitor settings. Required consent notices must be implemented where applicable.
</p>

<h2>External websites</h2>

<p>
External links are operated by third parties and are subject to their own privacy policies.
</p>

<h2>Contact</h2>

<p>
For privacy questions, email:

<a href="mailto:pankaj44ucom@gmail.com">
pankaj44ucom@gmail.com
</a>.
</p>

<p class="small">
Review this policy against the actual services, cookies, analytics, advertising and consent tools used on the live website before applying for AdSense.
</p>`,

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

<p>
Axom Careers is an independent information portal. It is not owned, operated, authorised or endorsed by the Government of Assam, the Government of India, any recruitment board, educational institution or third-party source mentioned here.
</p>

<p>
Information is collected from public webpages and source listings and may be incomplete, delayed or changed by the original publisher. A listing is not confirmation that a vacancy, examination, admission or application is currently open.
</p>

<p>
Readers must verify the original notification, eligibility, age limits, fees, dates, vacancies and instructions with the responsible organisation before applying or making decisions.
</p>

<p>
Axom Careers does not guarantee completeness or accuracy and is not responsible for decisions made based on the information presented.
</p>`,

    "/disclaimer"
  );
});

/* -------------------------------------------------------
   TERMS AND CONDITIONS
------------------------------------------------------- */

app.get("/terms", (req, res) => {
  sendInfoPage(
    res,

    "Terms and Conditions",

    "Terms for using Axom Careers.",

    `<h1>Terms and Conditions</h1>

<p>
By using Axom Careers, visitors agree to use the information for lawful, personal and informational purposes.
</p>

<h2>Use of information</h2>

<p>
Visitors should independently verify important details with the original publisher or responsible organisation. Axom Careers does not guarantee the completeness, accuracy or continued availability of third-party information.
</p>

<h2>External links</h2>

<p>
External websites are outside our control and are subject to their own terms.
</p>

<h2>Availability</h2>

<p>
We may update, suspend or change website features without notice. Free hosting services may experience downtime or temporary data loss.
</p>

<h2>Changes</h2>

<p>
These terms may be updated as the website develops.
</p>`,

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
    "Sitemap: " +
    BASE_URL +
    "/sitemap.xml\n"
  );
});

/* -------------------------------------------------------
   SITEMAP.XML
------------------------------------------------------- */

app.get("/sitemap.xml", (req, res) => {
  const urls = [
    "/",
    "/about",
    "/contact",
    "/privacy-policy",
    "/disclaimer",
    "/terms",

    ...jobs.map(x =>
      `/notice/${encodeURIComponent(x.id)}`
    ),

    ...unverified.map(x =>
      `/notice/${encodeURIComponent(x.id)}`
    ),

    ...assamCareerUpdates.map(x =>
      `/updates/${encodeURIComponent(x.id)}`
    )
  ];

  const unique = [...new Set(urls)];

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +

    unique.map(route =>
      `<url><loc>${htmlEscape(BASE_URL + route)}</loc></url>`
    ).join("") +

    `</urlset>`;

  res.type("application/xml").send(xml);
});

/* -------------------------------------------------------
   404 HANDLER
------------------------------------------------------- */

app.use((req, res) => {
  res.status(404).type("html").send(
    pageShell(
      "Page not found",
      "The requested page could not be found.",

      `<h1>Page not found</h1>

      <p>The page may have moved or been removed.</p>

      <a class="btn" href="/">
      Return to Axom Careers
      </a>`,

      req.path
    )
  );
});

/* -------------------------------------------------------
   ERROR HANDLER
------------------------------------------------------- */

app.use((error, req, res, next) => {
  console.error("Server error:", error);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    error: "Internal server error"
  });
});

/* -------------------------------------------------------
   START SERVER
------------------------------------------------------- */

app.listen(PORT, () => {
  console.log(
    `Axom Careers ${VERSION} running on port ${PORT}`
  );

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
  console.log(
    "Scheduled three-hour scan started"
  );

  discoverJobs().catch(error =>
    console.error("Scheduled scan error:", error)
  );
});
