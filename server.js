
require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;

const VERSION = "10.0";
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const UNVERIFIED_FILE = path.join(DATA_DIR, "unverified.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");

const REQUEST_TIMEOUT = 9000;
const MAX_RETRIES = 1;
const MAX_LINKS_PER_SOURCE = 55;
const MAX_DETAILS_PER_SOURCE = 12;
const MAX_PDFS_PER_SCAN = 15;
const MAX_PDF_SIZE = 15 * 1024 * 1024;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const SOURCES = [
  {
    name: "Assam Public Service Commission",
    urls: [
      "https://apsc.nic.in/",
      "http://apsc.nic.in/",
      "https://online.apscrecruitment.in/",
      "https://apscrecruitment.in/"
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
    urls: ["https://dme.assam.gov.in/"]
  },
  {
    name: "Directorate of Elementary Education Assam",
    urls: ["https://dee.assam.gov.in/"]
  },
  {
    name: "National Health Mission Assam",
    urls: ["https://nhm.assam.gov.in/"]
  },
  {
    name: "Gauhati High Court",
    urls: ["https://ghconline.gov.in/"]
  },
  {
    name: "SEBA",
    urls: [
      "https://www.sebaonline.org/",
      "https://sebaonline.org/"
    ]
  },
  {
    name: "Secondary Education Assam",
    urls: ["https://madhyamik.assam.gov.in/"]
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    urls: ["https://mhrb.assam.gov.in/"]
  }
];

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value ?? fallback;
  } catch (error) {
    console.error("Could not read", path.basename(file), error.message);
    return fallback;
  }
}

function writeJson(file, value) {
  const temporaryFile = `${file}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(value, null, 2));
  fs.renameSync(temporaryFile, file);
}

function readArray(file) {
  const value = readJson(file, []);
  return Array.isArray(value) ? value : [];
}

let jobs = readArray(DATA_FILE);
let unverified = readArray(UNVERIFIED_FILE);
let refreshRunning = false;

let monitoring = readJson(STATUS_FILE, {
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
});

let lastChecked = monitoring.lastChecked || null;

function saveAll() {
  writeJson(DATA_FILE, jobs);
  writeJson(UNVERIFIED_FILE, unverified);
  writeJson(STATUS_FILE, {
    ...monitoring,
    lastChecked,
    refreshInProgress: refreshRunning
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
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isPdfUrl(url, contentType = "") {
  return /\.pdf(?:$|[?#])/i.test(url) ||
    /application\/pdf/i.test(contentType);
}

function isRecruitmentCandidate(title, body = "") {
  const text = `${title} ${body}`.toLowerCase();

  const positiveTerms = [
    "recruitment",
    "advertisement",
    "vacancy",
    "vacancies",
    "appointment",
    "engagement",
    "selection",
    "invites applications",
    "online application",
    "apply online",
    "walk-in-interview",
    "walk in interview",
    "post of",
    "posts of",
    "employment"
  ];

  const negativeTerms = [
    "tender notice",
    "e-tender",
    "quotation",
    "procurement",
    "admission notice",
    "exam routine",
    "academic calendar",
    "scholarship application",
    "answer key"
  ];

  if (negativeTerms.some(term => text.includes(term))) {
    return false;
  }

  return positiveTerms.some(term => text.includes(term));
}

function recruitmentScore(title, body = "") {
  const text = `${title} ${body}`.toLowerCase();
  let score = 0;

  const terms = [
    ["recruitment", 3],
    ["advertisement", 2],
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
    ["post of", 1],
    ["number of posts", 2],
    ["selection process", 1],
    ["employment", 1]
  ];

  for (const [term, points] of terms) {
    if (text.includes(term)) score += points;
  }

  return score;
}

function extractLinks(html, pageUrl) {
  const links = [];
  const regex = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = regex.exec(html)) !== null) {
    const href = match[1].trim();
    const title = cleanText(match[2]);

    try {
      const absoluteUrl = new URL(href, pageUrl).href;

      if (!isHttpUrl(absoluteUrl)) continue;
      if (absoluteUrl.startsWith("javascript:")) continue;

      links.push({
        url: absoluteUrl,
        title: title || "Recruitment notice"
      });
    } catch {
      // Ignore malformed links.
    }

    if (links.length >= MAX_LINKS_PER_SOURCE) break;
  }

  return links;
}

function getErrorCode(error) {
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
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ECONNREFUSED"
  ].includes(code);
}

async function fetchPage(url) {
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
          "User-Agent":
            "Mozilla/5.0 (compatible; AxomCareersBot/10.0; +https://axom-careers.onrender.com)",
          "Accept":
            "text/html,application/xhtml+xml,application/pdf,*/*",
          "Accept-Language": "en-IN,en;q=0.9"
        }
      });

      if (!response.ok) {
        throw new Error(`HTTP_${response.status}`);
      }

      const contentType =
        response.headers.get("content-type") || "";

      const contentLength =
        Number(response.headers.get("content-length") || 0);

      if (
        contentLength > MAX_PDF_SIZE &&
        /pdf/i.test(contentType)
      ) {
        throw new Error("PDF_TOO_LARGE");
      }

      const buffer = Buffer.from(await response.arrayBuffer());

      if (buffer.length > MAX_PDF_SIZE && (
        /pdf/i.test(contentType) ||
        isPdfUrl(response.url, contentType)
      )) {
        throw new Error("PDF_TOO_LARGE");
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

      await new Promise(resolve => setTimeout(resolve, 800));
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError || new Error("FETCH_FAILED");
}

function getDomain(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function makeNotice(source, title, pageUrl, documentUrl, body, verified) {
  const url = documentUrl || pageUrl;
  const id = makeId(url);

  return {
    id,
    title: cleanText(title).slice(0, 250) ||
      "Recruitment notice",
    organisation: source,
    description: cleanText(body).slice(0, 1800) ||
      "Recruitment-related notice discovered on the official website. Open the original notice to check post details, eligibility, salary and application dates.",
    url,
    sourceDomain: getDomain(url),
    sourcePage: pageUrl,
    dateFound: new Date().toISOString(),
    verified: Boolean(verified),
    verificationStatus: verified ? "Verified" : "Unverified"
  };
}

function alreadyExists(list, notice) {
  return list.some(item =>
    item.id === notice.id ||
    item.url === notice.url
  );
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
    let isPdf = false;

    if (!suppliedText) {
      const result = await fetchPage(documentUrl);
      const buffer = result.buffer;

      isPdf =
        isPdfUrl(result.url, result.contentType) ||
        buffer.subarray(0, 5).toString() === "%PDF-";

      if (isPdf) {
        if (buffer.length > MAX_PDF_SIZE) {
          throw new Error("PDF_TOO_LARGE");
        }

        const parsed = await pdfParse(buffer);
        text = parsed.text || "";
        stats.pdfsRead++;
      } else {
        text = cleanText(buffer.toString("utf8"));
      }
    }

    const cleaned = cleanText(text);
    const score = recruitmentScore(title, cleaned);

    if (
      !isRecruitmentCandidate(title, cleaned) ||
      score < 2
    ) {
      stats.rejected++;
      return;
    }

    const lower = cleaned.toLowerCase();

    const hasPostDetails =
      /\b(post|posts|designation|vacancy|vacancies)\b/i.test(cleaned);

    const hasApplicationDetails =
      /apply online|online application|application form|invites applications|last date|walk.in.interview/i.test(cleaned);

    const hasRecruitmentContext =
      /recruitment|advertisement|vacancy|appointment|engagement/i.test(
        `${title} ${cleaned}`
      );

    const verified =
      isPdf &&
      score >= 6 &&
      hasPostDetails &&
      hasRecruitmentContext &&
      (hasApplicationDetails || lower.includes("advertisement"));

    const notice = makeNotice(
      source,
      title,
      pageUrl,
      documentUrl,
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
        stats.unverified++;
      }
    }
  } catch (error) {
    stats.documentErrors++;
    stats.errors.push({
      source,
      url: documentUrl,
      message: `${error.message} | code=${getErrorCode(error)}`
    });
  }
}

async function inspectSource(source, stats) {
  const attempts = [];
  let connectedPage = null;

  for (const url of source.urls) {
    try {
      const result = await fetchPage(url);
      connectedPage = result;
      stats.checked++;

      stats.sourceResults.push({
        source: source.name,
        status: "Connected",
        url: result.url
      });

      break;
    } catch (error) {
      const failure = {
        source: source.name,
        url,
        message: `${error.message} | code=${getErrorCode(error)}`
      };

      attempts.push(failure);
      stats.connectionAttempts.push(failure);
    }
  }

  if (!connectedPage) {
    stats.failed++;

    stats.sourceResults.push({
      source: source.name,
      status: "Failed",
      attempts
    });

    return;
  }

  const pageUrl = connectedPage.url;
  const contentType = connectedPage.contentType;
  const buffer = connectedPage.buffer;

  if (
    isPdfUrl(pageUrl, contentType) ||
    buffer.subarray(0, 5).toString() === "%PDF-"
  ) {
    await inspectDocument(
      source.name,
      "Recruitment notice",
      pageUrl,
      pageUrl,
      stats
    );
    return;
  }

  const html = buffer.toString("utf8");
  const pageText = cleanText(html);
  const links = extractLinks(html, pageUrl);

  const candidates = links
    .filter(link =>
      isRecruitmentCandidate(link.title, "")
    )
    .slice(0, MAX_DETAILS_PER_SOURCE);

  const pdfLinks = links
    .filter(link => isPdfUrl(link.url))
    .slice(0, MAX_PDFS_PER_SCAN);

  const selected = new Map();

  for (const link of [...candidates, ...pdfLinks]) {
    selected.set(link.url, link);
  }

  // Check the source page itself for a recruitment announcement.
  if (isRecruitmentCandidate(source.name, pageText)) {
    await inspectDocument(
      source.name,
      source.name + " recruitment update",
      pageUrl,
      pageUrl,
      stats,
      pageText
    );
  }

  let inspected = 0;

  for (const link of selected.values()) {
    if (inspected >= MAX_DETAILS_PER_SOURCE) break;
    if (!isHttpUrl(link.url)) continue;

    await inspectDocument(
      source.name,
      link.title,
      pageUrl,
      link.url,
      stats
    );

    inspected++;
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

  monitoring = stats;
  saveAll();

  console.log(`Axom Careers ${VERSION}: scan started`);

  try {
    for (const source of SOURCES) {
      console.log("Checking:", source.name);

      try {
        await inspectSource(source, stats);
      } catch (error) {
        stats.failed++;
        stats.errors.push({
          source: source.name,
          message: `${error.message} | code=${getErrorCode(error)}`
        });

        stats.sourceResults.push({
          source: source.name,
          status: "Failed",
          message: error.message
        });
      }

      monitoring = stats;
      saveAll();
    }

    // Keep newest notices first and avoid duplicate URLs.
    jobs = Array.from(
      new Map(jobs.map(item => [item.url || item.id, item])).values()
    );

    unverified = Array.from(
      new Map(
        unverified.map(item => [item.url || item.id, item])
      ).values()
    );

    jobs = jobs.slice(0, 1000);
    unverified = unverified.slice(0, 1000);

    stats.verified = jobs.length;

    lastChecked = new Date().toISOString();
    monitoring = stats;

    saveAll();

    console.log(
      `Scan complete. Connected: ${stats.checked}, Failed: ${stats.failed}, New: ${stats.added}`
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

// Home page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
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

// Unverified recruitment-related notices
app.get("/api/unverified", (req, res) => {
  res.json({
    jobs: unverified,
    total: unverified.length,
    version: VERSION,
    lastChecked
  });
});

// Server health and scan progress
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

// Start a scan without making the browser wait for completion.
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
    message: "Axom Careers source scan has started."
  });
}

app.get("/api/refresh", startRefresh);
app.post("/api/refresh", startRefresh);

// List monitored sources
app.get("/api/sources", (req, res) => {
  res.json({
    total: SOURCES.length,
    sources: SOURCES.map(source => ({
      name: source.name,
      urls: source.urls
    }))
  });
});

// Current scan status
app.get("/api/status", (req, res) => {
  res.json({
    status: "running",
    version: VERSION,
    refreshInProgress: refreshRunning,
    lastChecked,
    monitoring
  });
});

// Catch unexpected errors
app.use((error, req, res, next) => {
  console.error("Server error:", error);

  res.status(500).json({
    error: "Internal server error",
    message: error.message
  });
});

app.listen(PORT, () => {
  console.log(`Axom Careers ${VERSION} running on port ${PORT}`);
});

// Automatic scan every six hours.
cron.schedule("0 */6 * * *", () => {
  console.log("Scheduled Axom Careers scan started");

  discoverJobs().catch(error => {
    console.error("Scheduled scan failed:", error);
  });
});
