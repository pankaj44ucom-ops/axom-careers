
require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
const UNVERIFIED_FILE = path.join(DATA_DIR, "unverified.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");

const VERSION = "9.0";
const REQUEST_TIMEOUT = 12000;
const MAX_RETRIES = 1;
const MAX_LINKS = 70;
const MAX_DETAILS = 20;
const MAX_PDFS = 15;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJSON(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let jobs = readJSON(JOBS_FILE, []);
let unverified = readJSON(UNVERIFIED_FILE, []);
let status = readJSON(STATUS_FILE, {
  status: "starting",
  version: VERSION,
  lastChecked: null,
  monitoring: {}
});

const SOURCES = [
  {
    name: "Assam Public Service Commission",
    urls: [
      "https://apsc.nic.in/",
      "https://online.apscrecruitment.in/"
    ]
  },
  {
    name: "SLPRB Assam",
    urls: [
      "https://www.slprbassam.in/",
      "https://slprbassam.in/"
    ]
  },
  {
    name: "Directorate of Medical Education Assam",
    urls: [
      "https://dme.assam.gov.in/"
    ]
  },
  {
    name: "Directorate of Elementary Education Assam",
    urls: [
      "https://dee.assam.gov.in/"
    ]
  },
  {
    name: "National Health Mission Assam",
    urls: [
      "https://nhm.assam.gov.in/"
    ]
  },
  {
    name: "Gauhati High Court",
    urls: [
      "https://ghconline.gov.in/"
    ]
  },
  {
    name: "SEBA",
    urls: [
      "https://sebaonline.org/"
    ]
  },
  {
    name: "Secondary Education Assam",
    urls: [
      "https://madhyamik.assam.gov.in/"
    ]
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    urls: [
      "https://mhrb.assam.gov.in/"
    ]
  }
];

const USER_AGENT =
  "Mozilla/5.0 (compatible; AxomCareersBot/9.0; +https://axom-careers.onrender.com)";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function cleanText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function errorDescription(error) {
  return [
    error?.message || "Unknown error",
    error?.cause?.code ? `code=${error.cause.code}` : "",
    error?.code ? `errorCode=${error.code}` : ""
  ].filter(Boolean).join(" | ");
}

async function fetchPage(url, options = {}) {
  let lastError;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT
    );

    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": options.accept || "text/html,application/pdf,*/*",
          "Accept-Language": "en-IN,en;q=0.9"
        }
      });

      clearTimeout(timeout);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      return response;
    } catch (error) {
      clearTimeout(timeout);
      lastError = error;

      if (attempt < MAX_RETRIES) {
        await sleep(700);
      }
    }
  }

  throw lastError;
}

function getLinks(html, baseUrl) {
  const results = [];
  const regex = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = regex.exec(html)) !== null) {
    try {
      const href = match[1].trim();
      const title = cleanText(match[2]);

      if (!href || !title || href.startsWith("#") ||
          /^javascript:/i.test(href) ||
          /^mailto:/i.test(href)) {
        continue;
      }

      const url = new URL(href, baseUrl);

      if (!["http:", "https:"].includes(url.protocol)) continue;

      results.push({
        title: title.slice(0, 250),
        url: url.href
      });
    } catch {}
  }

  return results;
}

function isPDF(url) {
  return /\.pdf(?:$|[?#])/i.test(url);
}

function isRecruitmentCandidate(text, title) {
  const value = `${title} ${text}`.toLowerCase();

  const positive = [
    "recruitment",
    "advertisement",
    "vacancy",
    "vacancies",
    "applications are invited",
    "online application",
    "appointment",
    "engagement",
    "selection process",
    "post of",
    "posts of",
    "walk-in-interview",
    "walk in interview",
    "career opportunity",
    "employment notice",
    "notification for recruitment"
  ];

  const negative = [
    "tender",
    "quotation",
    "procurement",
    "auction",
    "expression of interest",
    "seniority list",
    "transfer order",
    "answer key",
    "admit card",
    "examination routine",
    "result of examination",
    "holiday list",
    "scholarship"
  ];

  const hasPositive = positive.some(word => value.includes(word));
  const hasNegative = negative.some(word => value.includes(word));

  return hasPositive && !hasNegative;
}

function recruitmentScore(text, title) {
  const value = `${title} ${text}`.toLowerCase();

  let score = 0;

  const strong = [
    "applications are invited",
    "advertisement for recruitment",
    "online applications are invited",
    "recruitment notification",
    "walk-in-interview",
    "walk in interview",
    "engagement of candidates",
    "appointment on contractual basis"
  ];

  const details = [
    "educational qualification",
    "eligibility criteria",
    "age limit",
    "last date",
    "number of vacancies",
    "pay scale",
    "remuneration",
    "application fee",
    "how to apply",
    "vacancy",
    "posts"
  ];

  if (strong.some(word => value.includes(word))) score += 3;

  for (const word of details) {
    if (value.includes(word)) score += 1;
  }

  return score;
}

function makeId(url) {
  return crypto
    .createHash("sha256")
    .update(url)
    .digest("hex")
    .slice(0, 20);
}

function extractDate(text) {
  const patterns = [
    /\b\d{1,2}[/-]\d{1,2}[/-]\d{4}\b/,
    /\b\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\b/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[0];
  }

  return null;
}

function createNotice(source, title, pageUrl, documentUrl, text, score) {
  return {
    id: makeId(documentUrl || pageUrl),
    title: title || "Recruitment notice",
    organisation: source,
    description: text.slice(0, 1200),
    url: documentUrl || pageUrl,
    sourcePage: pageUrl,
    sourceDomain: new URL(pageUrl).hostname,
    publishedDate: extractDate(text),
    discoveredAt: new Date().toISOString(),
    verificationScore: score,
    status: score >= 5 ? "verified" : "needs_review",
    officialSource: true
  };
}

async function inspectDocument(
  source,
  title,
  pageUrl,
  documentUrl,
  stats,
  suppliedText = null
) {
  try {
    let text = suppliedText || "";

    if (isPDF(documentUrl)) {
      if (stats.pdfsRead >= MAX_PDFS) return;

      const response = await fetchPage(documentUrl, {
        accept: "application/pdf,*/*"
      });

      const contentType = response.headers.get("content-type") || "";

      if (
        !contentType.toLowerCase().includes("pdf") &&
        !isPDF(response.url)
      ) {
        throw new Error(`Not a PDF response: ${contentType}`);
      }

      const buffer = Buffer.from(await response.arrayBuffer());

      if (!buffer.subarray(0, 5).toString().startsWith("%PDF-")) {
        throw new Error("Downloaded document is not a valid PDF");
      }

      const parsed = await pdfParse(buffer);
      text = parsed.text || "";
      stats.pdfsRead++;
    }

    text = cleanText(text);

    if (text.length < 80) {
      stats.rejected++;
      return;
    }

    if (!isRecruitmentCandidate(text, title)) {
      stats.rejected++;
      return;
    }

    const score = recruitmentScore(text, title);

    const record = createNotice(
      source,
      title,
      pageUrl,
      documentUrl,
      text,
      score
    );

    if (score >= 5) {
      if (!jobs.some(item => item.id === record.id)) {
        jobs.unshift(record);
        stats.added++;
      }
    } else {
      if (!unverified.some(item => item.id === record.id)) {
        unverified.unshift(record);
        stats.unverified++;
      }
    }
  } catch (error) {
    stats.documentErrors++;
    stats.errors.push({
      source,
      document: documentUrl,
      message: errorDescription(error)
    });
  }
}

async function inspectSource(source, stats) {
  const attempts = [];

  for (const sourceUrl of source.urls) {
    try {
      const response = await fetchPage(sourceUrl);
      const html = await response.text();
      const finalUrl = response.url || sourceUrl;

      stats.checked++;

      const sourceResult = {
        source: source.name,
        status: "Connected",
        url: finalUrl
      };

      stats.sourceResults.push(sourceResult);

      const links = getLinks(html, finalUrl);
      const uniqueLinks = [
        ...new Map(links.map(link => [link.url, link])).values()
      ].slice(0, MAX_LINKS);

      const pdfLinks = uniqueLinks.filter(link => isPDF(link.url));
      const detailLinks = uniqueLinks.filter(link => !isPDF(link.url));

      for (const link of pdfLinks.slice(0, MAX_PDFS)) {
        await inspectDocument(
          source.name,
          link.title,
          finalUrl,
          link.url,
          stats
        );
      }

      let detailCount = 0;

      for (const link of detailLinks) {
        if (detailCount >= MAX_DETAILS) break;

        if (!isRecruitmentCandidate(link.title, link.title)) {
          continue;
        }

        detailCount++;

        try {
          const detailResponse = await fetchPage(link.url);
          const detailHTML = await detailResponse.text();
          const detailText = cleanText(detailHTML);
          const detailFinalUrl = detailResponse.url || link.url;

          await inspectDocument(
            source.name,
            link.title,
            detailFinalUrl,
            detailFinalUrl,
            stats,
            detailText
          );

          const nestedLinks = getLinks(detailHTML, detailFinalUrl);

          for (const nested of nestedLinks) {
            if (isPDF(nested.url)) {
              await inspectDocument(
                source.name,
                nested.title || link.title,
                detailFinalUrl,
                nested.url,
                stats
              );
            }
          }
        } catch (error) {
          stats.errors.push({
            source: source.name,
            url: link.url,
            message: errorDescription(error)
          });
        }
      }

      return;
    } catch (error) {
      attempts.push({
        source: source.name,
        url: sourceUrl,
        message: errorDescription(error)
      });
    }
  }

  stats.failed++;

  stats.sourceResults.push({
    source: source.name,
    status: "Failed",
    attempts
  });

  stats.connectionAttempts.push(...attempts);
}

let refreshRunning = false;

async function discoverJobs() {
  if (refreshRunning) {
    return {
      message: "A refresh is already running"
    };
  }

  refreshRunning = true;

  const stats = {
    checked: 0,
    failed: 0,
    added: 0,
    verified: 0,
    unverified: 0,
    rejected: 0,
    pdfsRead: 0,
    documentErrors: 0,
    errors: [],
    connectionAttempts: [],
    sourceResults: []
  };

  const startedAt = new Date().toISOString();

  status = {
    status: "running",
    website: "Axom Careers",
    version: VERSION,
    monitoredSources: SOURCES.length,
    startedAt,
    lastChecked: status.lastChecked || null,
    refreshInProgress: true,
    monitoring: stats
  };

  writeJSON(STATUS_FILE, status);

  try {
    for (const source of SOURCES) {
      await inspectSource(source, stats);

      // Save progress so health monitoring updates during a scan.
      status.monitoring = stats;
      writeJSON(STATUS_FILE, status);

      await sleep(300);
    }

    stats.verified = jobs.length;
    stats.unverified = unverified.length;

    jobs.sort((a, b) =>
      new Date(b.discoveredAt) - new Date(a.discoveredAt)
    );

    unverified.sort((a, b) =>
      new Date(b.discoveredAt) - new Date(a.discoveredAt)
    );

    writeJSON(JOBS_FILE, jobs);
    writeJSON(UNVERIFIED_FILE, unverified);

    status = {
      status: "running",
      website: "Axom Careers",
      version: VERSION,
      monitoredSources: SOURCES.length,
      lastChecked: new Date().toISOString(),
      refreshInProgress: false,
      monitoring: stats,
      total: jobs.length,
      unverifiedTotal: unverified.length,
      searchProvider: "Free official website monitoring with PDF extraction"
    };

    writeJSON(STATUS_FILE, status);

    console.log(
      `Axom Careers Version ${VERSION} refresh completed:`,
      JSON.stringify(stats)
    );

    return status;
  } catch (error) {
    console.error("Refresh error:", error);

    status = {
      ...status,
      status: "running",
      refreshInProgress: false,
      lastError: errorDescription(error),
      monitoring: stats
    };

    writeJSON(STATUS_FILE, status);

    return status;
  } finally {
    refreshRunning = false;
  }
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "running",
    website: "Axom Careers",
    version: VERSION,
    monitoredSources: SOURCES.length,
    refreshInProgress: refreshRunning,
    lastChecked: status.lastChecked || null,
    monitoring: status.monitoring || {}
  });
});

app.get("/api/jobs", (req, res) => {
  res.json({
    jobs,
    total: jobs.length,
    activeJobs: jobs.length,
    unverifiedTotal: unverified.length,
    lastChecked: status.lastChecked || null,
    monitoring: status.monitoring || {}
  });
});

app.get("/api/unverified", (req, res) => {
  res.json({
    jobs: unverified,
    total: unverified.length
  });
});

// Browser-friendly manual refresh endpoint.
app.get("/api/refresh", async (req, res) => {
  if (refreshRunning) {
    return res.json({
      message: "Refresh is already running",
      refreshInProgress: true
    });
  }

  res.json({
    message: "Refresh started. Check /api/health for progress.",
    refreshInProgress: true
  });

  discoverJobs().catch(error => {
    console.error("Manual refresh failed:", error);
  });
});

// POST endpoint retained for compatibility.
app.post("/api/refresh", async (req, res) => {
  if (refreshRunning) {
    return res.status(409).json({
      message: "Refresh already running"
    });
  }

  res.json({
    message: "Refresh started"
  });

  discoverJobs().catch(console.error);
});

app.get("/api/sources", (req, res) => {
  res.json({
    total: SOURCES.length,
    sources: SOURCES.map(source => ({
      name: source.name,
      websites: source.urls
    }))
  });
});

app.get("/api/status", (req, res) => {
  res.json(status);
});

app.get("/api", (req, res) => {
  res.json({
    website: "Axom Careers",
    version: VERSION,
    status: "running",
    endpoints: [
      "/api/jobs",
      "/api/health",
      "/api/unverified",
      "/api/refresh",
      "/api/sources",
      "/api/status"
    ]
  });
});

cron.schedule("0 */6 * * *", () => {
  console.log("Scheduled six-hour refresh started");
  discoverJobs().catch(console.error);
});

app.listen(PORT, () => {
  console.log(`Axom Careers Version ${VERSION} running on port ${PORT}`);

  discoverJobs().catch(console.error);
});
