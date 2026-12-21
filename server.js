
require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;

const VERSION = "11.0";

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const UNVERIFIED_FILE = path.join(DATA_DIR, "unverified.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");

const REQUEST_TIMEOUT = 14000;
const MAX_RETRIES = 1;
const MAX_HTML_SIZE = 8 * 1024 * 1024;
const MAX_PDF_SIZE = 25 * 1024 * 1024;
const MAX_DETAILS_PER_SOURCE = 6;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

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

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;

    const value = JSON.parse(
      fs.readFileSync(file, "utf8")
    );

    return value ?? fallback;
  } catch (error) {
    console.error(
      "JSON read error:",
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
  const tempFile = file + ".tmp";

  fs.writeFileSync(
    tempFile,
    JSON.stringify(value, null, 2)
  );

  fs.renameSync(tempFile, file);
}

let jobs = readArray(DATA_FILE);
let unverified = readArray(UNVERIFIED_FILE);

let refreshRunning = false;

let savedStatus = readJson(STATUS_FILE, {});

let lastChecked = savedStatus.lastChecked || null;

let monitoring = savedStatus.monitoring || {
  checked: 0,
  failed: 0,
  pagesChecked: 0,
  added: 0,
  verified: jobs.length,
  unverified: unverified.length,
  rejected: 0,
  pdfsRead: 0,
  documentErrors: 0,
  errors: [],
  connectionAttempts: [],
  sourceResults: []
};

function saveAll() {
  writeJson(DATA_FILE, jobs);
  writeJson(UNVERIFIED_FILE, unverified);

  writeJson(STATUS_FILE, {
    lastChecked,
    refreshInProgress: refreshRunning,
    monitoring
  });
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
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCharCode(Number(n))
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

function isPdfUrl(url, contentType = "") {
  return (
    /\.pdf(?:$|[?#])/i.test(url) ||
    /application\/pdf/i.test(contentType)
  );
}

function getErrorCode(error) {
  if (
    error?.name === "AbortError" ||
    error?.name === "TimeoutError" ||
    error?.code === 20 ||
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

function isRetryable(error) {
  const code = getErrorCode(error);

  return [
    "ABORT_ERR",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ECONNREFUSED"
  ].includes(code);
}

function isAllowedHost(url, allowedHosts) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();

    return allowedHosts.some(host => {
      const allowed = host.toLowerCase();

      return (
        hostname === allowed ||
        hostname.endsWith("." + allowed)
      );
    });
  } catch {
    return false;
  }
}

async function fetchPage(url) {
  let lastError;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT);

    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; AxomCareersBot/11.0; +https://axom-careers.onrender.com)",
          "Accept":
            "text/html,application/xhtml+xml,application/pdf,*/*",
          "Accept-Language": "en-IN,en;q=0.9"
        }
      });

      if (!response.ok) {
        throw new Error(`HTTP_${response.status}`);
      }

      if (!isHttpUrl(response.url || url)) {
        throw new Error("INVALID_REDIRECT_URL");
      }

      const contentType =
        response.headers.get("content-type") || "";

      const contentLength = Number(
        response.headers.get("content-length") || 0
      );

      const pdf = isPdfUrl(response.url || url, contentType);

      const sizeLimit = pdf
        ? MAX_PDF_SIZE
        : MAX_HTML_SIZE;

      if (contentLength > sizeLimit) {
        throw new Error(
          pdf ? "PDF_TOO_LARGE" : "PAGE_TOO_LARGE"
        );
      }

      const buffer = Buffer.from(
        await response.arrayBuffer()
      );

      if (buffer.length > sizeLimit) {
        throw new Error(
          pdf ? "PDF_TOO_LARGE" : "PAGE_TOO_LARGE"
        );
      }

      return {
        url: response.url || url,
        contentType,
        buffer
      };
    } catch (error) {
      lastError = error;

      if (
        attempt >= MAX_RETRIES ||
        !isRetryable(error)
      ) {
        break;
      }

      console.log(
        `Retrying ${url}: ${getErrorCode(error)}`
      );

      await new Promise(resolve =>
        setTimeout(resolve, 1000)
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError || new Error("FETCH_FAILED");
}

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

  let score = 0;

  for (const [term, points] of terms) {
    if (text.includes(term)) {
      score += points;
    }
  }

  return score;
}

function isRecruitmentCandidate(title, body = "") {
  const text = `${title} ${body}`.toLowerCase();

  const negativeTerms = [
    "e-tender",
    "tender notice",
    "quotation notice",
    "procurement notice",
    "admission notice",
    "exam routine",
    "academic calendar"
  ];

  if (
    negativeTerms.some(term => text.includes(term))
  ) {
    return false;
  }

  return recruitmentScore(title, body) >= 2;
}

function extractPageTitle(html) {
  const match = html.match(
    /<title[^>]*>([\s\S]*?)<\/title>/i
  );

  return match
    ? cleanText(match[1])
    : "Official recruitment notice";
}

function extractLinks(html, pageUrl, allowedHosts) {
  const links = [];

  const regex =
    /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = regex.exec(html)) !== null) {
    const href = match[1].trim();
    const title = cleanText(match[2]);

    try {
      const absoluteUrl = new URL(href, pageUrl).href;

      if (!isHttpUrl(absoluteUrl)) continue;

      // Only follow links on the organisation's official domain.
      if (!isAllowedHost(absoluteUrl, allowedHosts)) {
        continue;
      }

      const pdf = isPdfUrl(absoluteUrl);

      if (
        !pdf &&
        !isRecruitmentCandidate(title, absoluteUrl)
      ) {
        continue;
      }

      links.push({
        url: absoluteUrl,
        title: title || "Recruitment notice",
        pdf
      });
    } catch {
      // Ignore malformed links.
    }

    if (links.length >= 100) break;
  }

  return links;
}

function getDomain(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function alreadyExists(list, notice) {
  return list.some(item =>
    item.id === notice.id ||
    item.url === notice.url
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
  const url = documentUrl || pageUrl;

  return {
    id: makeId(url),
    title:
      cleanText(title).slice(0, 250) ||
      "Recruitment notice",
    organisation: source,
    description:
      cleanText(body).slice(0, 1800) ||
      "Recruitment-related notice discovered on the official website. Open the original document to check post details, eligibility, salary and application dates.",
    url,
    sourceDomain: getDomain(url),
    sourcePage: pageUrl,
    dateFound: new Date().toISOString(),
    verified: Boolean(verified),
    verificationStatus: verified
      ? "Verified"
      : "Unverified"
  };
}

async function inspectDocument(
  source,
  title,
  pageUrl,
  documentUrl,
  stats,
  suppliedResult = null
) {
  try {
    const result =
      suppliedResult || await fetchPage(documentUrl);

    if (!isAllowedHost(
      result.url,
      SOURCES.find(s => s.name === source).allowedHosts
    )) {
      stats.rejected++;
      return;
    }

    const buffer = result.buffer;

    const isPdf =
      isPdfUrl(result.url, result.contentType) ||
      buffer.subarray(0, 5).toString() === "%PDF-";

    let text = "";

    if (isPdf) {
      if (buffer.length > MAX_PDF_SIZE) {
        throw new Error("PDF_TOO_LARGE");
      }

      const parsed = await pdfParse(buffer);

      text = parsed.text || "";
      stats.pdfsRead++;
    } else {
      text = buffer.toString("utf8");
    }

    const cleaned = cleanText(text);

    const score = recruitmentScore(title, cleaned);

    if (!isRecruitmentCandidate(title, cleaned)) {
      stats.rejected++;
      return;
    }

    const hasPostDetails =
      /\b(post|posts|designation|vacancy|vacancies)\b/i.test(cleaned);

    const hasApplicationDetails =
      /apply online|online application|application form|invites applications|last date|walk.in.interview/i.test(cleaned);

    const hasRecruitmentContext =
      /recruitment|advertisement|vacancy|appointment|engagement/i.test(
        `${title} ${cleaned}`
      );

    // A PDF is not automatically considered verified.
    const verified =
      isPdf &&
      score >= 6 &&
      hasPostDetails &&
      hasRecruitmentContext &&
      hasApplicationDetails;

    const notice = makeNotice(
      source,
      title,
      pageUrl,
      result.url,
      cleaned,
      verified
    );

    if (verified) {
      if (!alreadyExists(jobs, notice)) {
        jobs.unshift(notice);
        stats.added++;
      }
    } else {
      if (!alreadyExists(unverified, notice)) {
        unverified.unshift(notice);
        stats.unverifiedAdded++;
      }
    }

    stats.verified = jobs.length;
    stats.unverified = unverified.length;
  } catch (error) {
    stats.documentErrors++;

    stats.errors.push({
      source,
      url: documentUrl,
      message:
        `${error.message} | code=${getErrorCode(error)}`
    });
  }
}

async function inspectSource(source, stats) {
  const attempts = [];
  const connectedPages = [];

  const seenPages = new Set();

  // Try the official recruitment page first, then fallback pages.
  for (const pageUrl of source.pages) {
    if (seenPages.has(pageUrl)) continue;
    seenPages.add(pageUrl);

    try {
      const result = await fetchPage(pageUrl);

      if (!isAllowedHost(result.url, source.allowedHosts)) {
        throw new Error("REDIRECTED_OUTSIDE_OFFICIAL_DOMAIN");
      }

      connectedPages.push(result);
      stats.pagesChecked++;

      // Two working pages are enough for one source.
      if (connectedPages.length >= 2) break;
    } catch (error) {
      const failure = {
        source: source.name,
        url: pageUrl,
        message:
          `${error.message} | code=${getErrorCode(error)}`
      };

      attempts.push(failure);
      stats.connectionAttempts.push(failure);
    }
  }

  if (connectedPages.length === 0) {
    stats.failed++;

    stats.sourceResults.push({
      source: source.name,
      status: "Failed",
      attempts
    });

    return;
  }

  stats.checked++;

  const sourceResult = {
    source: source.name,
    status: "Connected",
    pages: connectedPages.map(page => page.url),
    attempts
  };

  stats.sourceResults.push(sourceResult);

  let inspectedDocuments = 0;
  const seenDocuments = new Set();

  for (const page of connectedPages) {
    const pageUrl = page.url;

    const isPagePdf =
      isPdfUrl(pageUrl, page.contentType) ||
      page.buffer.subarray(0, 5).toString() === "%PDF-";

    if (isPagePdf) {
      await inspectDocument(
        source.name,
        "Official recruitment document",
        pageUrl,
        pageUrl,
        stats,
        page
      );

      continue;
    }

    const html = page.buffer.toString("utf8");
    const pageTitle = extractPageTitle(html);
    const pageText = cleanText(html);

    // Inspect the recruitment page itself if it contains notice details.
    if (isRecruitmentCandidate(pageTitle, pageText)) {
      await inspectDocument(
        source.name,
        pageTitle,
        pageUrl,
        pageUrl,
        stats,
        page
      );
    }

    const links = extractLinks(
      html,
      pageUrl,
      source.allowedHosts
    );

    // PDF links are prioritised.
    links.sort((a, b) =>
      Number(b.pdf) - Number(a.pdf)
    );

    for (const link of links) {
      if (
        inspectedDocuments >= MAX_DETAILS_PER_SOURCE
      ) {
        break;
      }

      if (seenDocuments.has(link.url)) continue;

      seenDocuments.add(link.url);
      inspectedDocuments++;

      await inspectDocument(
        source.name,
        link.title,
        pageUrl,
        link.url,
        stats
      );
    }
  }
}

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
      console.log("Checking:", source.name);

      try {
        await inspectSource(source, stats);
      } catch (error) {
        stats.failed++;

        stats.errors.push({
          source: source.name,
          message:
            `${error.message} | code=${getErrorCode(error)}`
        });

        stats.sourceResults.push({
          source: source.name,
          status: "Failed",
          message: error.message
        });
      }

      stats.verified = jobs.length;
      stats.unverified = unverified.length;

      monitoring = stats;
      saveAll();
    }

    // Remove duplicate records.
    jobs = Array.from(
      new Map(
        jobs.map(item => [
          item.url || item.id,
          item
        ])
      ).values()
    );

    unverified = Array.from(
      new Map(
        unverified.map(item => [
          item.url || item.id,
          item
        ])
      ).values()
    );

    jobs = jobs.slice(0, 1000);
    unverified = unverified.slice(0, 1000);

    stats.verified = jobs.length;
    stats.unverified = unverified.length;

    lastChecked = new Date().toISOString();
    monitoring = stats;

    saveAll();

    console.log(
      `Scan complete: ${stats.checked} connected, ` +
      `${stats.failed} failed, ${stats.added} new verified jobs.`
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

// Website home page
app.get("/", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// Confirmed jobs
app.get("/api/jobs", (req, res) => {
  res.json({
    jobs,
    total: jobs.length,
    version: VERSION,
    lastChecked
  });
});

// Unverified notices
app.get("/api/unverified", (req, res) => {
  res.json({
    jobs: unverified,
    total: unverified.length,
    version: VERSION,
    lastChecked
  });
});

// Health and scan progress
app.get("/api/health", (req, res) => {
  res.json({
    status: "running",
    website: "Axom Careers",
    version: VERSION,
    monitoredSources: SOURCES.length,
    refreshInProgress: refreshRunning,
    lastChecked,
    monitoring
  });
});

// Start a scan
function startRefresh(req, res) {
  if (refreshRunning) {
    return res.json({
      status: "already_running",
      message: "A refresh is already in progress."
    });
  }

  discoverJobs().catch(error => {
    console.error("Refresh error:", error);
  });

  return res.json({
    status: "started",
    message: "Axom Careers scan has started."
  });
}

app.get("/api/refresh", startRefresh);
app.post("/api/refresh", startRefresh);

// Monitored source list
app.get("/api/sources", (req, res) => {
  res.json({
    total: SOURCES.length,
    sources: SOURCES.map(source => ({
      name: source.name,
      pages: source.pages
    }))
  });
});

// Scan status
app.get("/api/status", (req, res) => {
  res.json({
    status: "running",
    version: VERSION,
    refreshInProgress: refreshRunning,
    lastChecked,
    monitoring
  });
});

// Error handler
app.use((error, req, res, next) => {
  console.error("Server error:", error);

  res.status(500).json({
    error: "Internal server error",
    message: error.message
  });
});

app.listen(PORT, () => {
  console.log(
    `Axom Careers ${VERSION} running on port ${PORT}`
  );

  // Run the first scan after startup.
  setTimeout(() => {
    if (!refreshRunning) {
      discoverJobs().catch(error => {
        console.error("Initial scan error:", error);
      });
    }
  }, 15000);
});

// Automatic scan every six hours.
cron.schedule("0 */6 * * *", () => {
  console.log("Scheduled scan started");

  discoverJobs().catch(error => {
    console.error("Scheduled scan error:", error);
  });
});
