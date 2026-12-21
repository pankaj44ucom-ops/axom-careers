
require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const cron = require("node-cron");
const pdfParse = require("pdf-parse");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const UNVERIFIED_FILE = path.join(DATA_DIR, "unverified.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const SOURCES = [
  { name: "Assam Public Service Commission", url: "https://apsc.nic.in/" },
  { name: "SLPRB Assam", url: "https://slprbassam.in/" },
  { name: "Directorate of Medical Education Assam", url: "https://dme.assam.gov.in/" },
  { name: "Directorate of Elementary Education Assam", url: "https://dee.assam.gov.in/" },
  { name: "National Health Mission Assam", url: "https://nhm.assam.gov.in/" },
  { name: "Gauhati High Court", url: "https://ghconline.gov.in/" },
  { name: "SEBA", url: "https://sebaonline.org/" },
  { name: "Secondary Education Assam", url: "https://madhyamik.assam.gov.in/" },
  { name: "Medical and Health Recruitment Board Assam", url: "https://mhrb.assam.gov.in/" }
];

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 AxomCareers/8.0";

const MAX_HOME_LINKS = 100;
const MAX_DETAIL_PAGES = 25;
const MAX_PDFS_PER_SITE = 30;
const MAX_PDF_SIZE = 15 * 1024 * 1024;
const FETCH_TIMEOUT = 25000;
const RETRIES = 2;

function ensureFiles() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  for (const file of [DATA_FILE, UNVERIFIED_FILE, STATUS_FILE]) {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, file === STATUS_FILE ? "{}" : "[]");
    }
  }
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJSON(file, value) {
  ensureFiles();
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function cleanText(value = "") {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCharCode(Number(n))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function getTitle(html, fallback = "") {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : fallback;
}

function getLinks(html, baseUrl) {
  const links = [];
  const regex =
    /<a\b[^>]*href\s*=\s*(['"])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = regex.exec(html)) !== null) {
    try {
      const url = new URL(match[2].trim(), baseUrl);

      if (!["http:", "https:"].includes(url.protocol)) continue;

      links.push({
        url: url.href.split("#")[0],
        title: cleanText(match[3]) || path.basename(url.pathname)
      });
    } catch {}
  }

  return links;
}

function sameDomain(url, sourceUrl) {
  try {
    const a = new URL(url).hostname.replace(/^www\./i, "");
    const b = new URL(sourceUrl).hostname.replace(/^www\./i, "");
    return a === b;
  } catch {
    return false;
  }
}

function isPDF(url) {
  return /\.pdf(?:$|[?#])/i.test(url);
}

function isNoticeLink(link) {
  const value = `${link.title} ${link.url}`.toLowerCase();

  return /(recruit|vacanc|advertisement|career|job|appointment|engagement|walk.?in|document.details|notice|notification|advert|application|selection|employment|post)/i.test(value);
}

function errorDescription(error) {
  const parts = [];

  if (error && error.message) {
    parts.push(error.message);
  }

  if (error && error.cause) {
    if (error.cause.code) {
      parts.push(`code=${error.cause.code}`);
    }

    if (error.cause.message) {
      parts.push(error.cause.message);
    }
  }

  if (error && error.code) {
    parts.push(`code=${error.code}`);
  }

  return [...new Set(parts)].join(" | ") || "Unknown connection error";
}

function alternativeURLs(original) {
  const list = [original];

  try {
    const parsed = new URL(original);
    const host = parsed.hostname;

    if (host.startsWith("www.")) {
      parsed.hostname = host.replace(/^www\./, "");
    } else {
      parsed.hostname = "www." + host;
    }

    list.push(parsed.href);
  } catch {}

  return [...new Set(list)];
}

async function fetchWithRetry(url) {
  let lastError;

  for (let attempt = 1; attempt <= RETRIES + 1; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": "text/html,application/pdf,*/*",
          "Accept-Language": "en-US,en;q=0.9"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT)
      });

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}`
        );
      }

      return response;
    } catch (error) {
      lastError = error;

      if (attempt <= RETRIES) {
        await new Promise(resolve =>
          setTimeout(resolve, attempt * 1500)
        );
      }
    }
  }

  throw lastError;
}

async function fetchHTML(url) {
  const response = await fetchWithRetry(url);
  return await response.text();
}

async function fetchPDF(url) {
  const response = await fetchWithRetry(url);
  const buffer = Buffer.from(await response.arrayBuffer());

  if (buffer.length > MAX_PDF_SIZE) {
    throw new Error("PDF exceeds 15 MB limit");
  }

  const parsed = await pdfParse(buffer);
  return parsed.text || "";
}

function parseDate(value) {
  if (!value) return "";

  value = String(value).replace(/(\d)(st|nd|rd|th)\b/gi, "$1");

  let match = value.match(
    /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/
  );

  if (match) {
    const date = new Date(
      Date.UTC(+match[1], +match[2] - 1, +match[3])
    );

    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  match = value.match(
    /\b(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2})\b/
  );

  if (match) {
    const date = new Date(
      Date.UTC(+match[3], +match[2] - 1, +match[1])
    );

    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  const months = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];

  const monthPattern = months.join("|");

  match = value.match(
    new RegExp(
      `\\b(\\d{1,2})\\s+(${monthPattern})[,]?\\s+(20\\d{2})\\b`,
      "i"
    )
  );

  if (match) {
    const month = months.findIndex(
      item => item.toLowerCase() === match[2].toLowerCase()
    );

    const date = new Date(
      Date.UTC(+match[3], month, +match[1])
    );

    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  match = value.match(
    new RegExp(
      `\\b(${monthPattern})\\s+(\\d{1,2})[,]?\\s+(20\\d{2})\\b`,
      "i"
    )
  );

  if (match) {
    const month = months.findIndex(
      item => item.toLowerCase() === match[1].toLowerCase()
    );

    const date = new Date(
      Date.UTC(+match[3], month, +match[2])
    );

    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  return "";
}

function extractDate(text, kind) {
  const month =
    "January|February|March|April|May|June|July|August|September|October|November|December";

  const datePattern =
    `(?:\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${month})[,]?\\s+20\\d{2}|\\d{1,2}[/. -]\\d{1,2}[/. -]20\\d{2}|20\\d{2}-\\d{2}-\\d{2})`;

  const keywords = kind === "deadline"
    ? "(?:last date|closing date|deadline|last date for submission|last date of application|apply on or before)"
    : "(?:application starts|application start date|starting date|opening date|online application starts|apply from)";

  const regex = new RegExp(
    `${keywords}[\\s\\S]{0,130}?(${datePattern})`,
    "i"
  );

  const match = text.match(regex);
  return match ? parseDate(match[1]) : "";
}

function extractVacancies(text) {
  const patterns = [
    /(?:total\s+)?(?:number of\s+)?(?:vacancies|posts)\s*(?:is|are|:|-)?\s*(\d{1,6})/i,
    /(?:filling up|fill up|recruitment for|recruitment to)[\s\S]{0,120}?(\d{1,6})\s*(?:vacancies|posts)/i,
    /(\d{1,6})\s*(?:vacancies|posts)\b/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match) {
      return `${match[1]} posts`;
    }
  }

  return "Not specified in extracted text";
}

function extractSection(text, patterns, maxLength = 500) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);

    if (match) {
      const start = Math.max(0, match.index - 60);

      return text.slice(
        start,
        match.index + maxLength
      ).trim();
    }
  }

  return "Not specified in extracted text";
}

function extractDetails(text) {
  return {
    vacancies: extractVacancies(text),

    qualification: extractSection(text, [
      /essential qualification/i,
      /educational qualification/i,
      /minimum qualification/i,
      /eligibility criteria/i,
      /educational and professional qualification/i
    ]),

    ageLimit: extractSection(text, [
      /age limit/i,
      /maximum age/i,
      /minimum age/i,
      /not be less than.*?years/i,
      /not more than.*?years/i
    ], 350),

    salary: extractSection(text, [
      /pay scale/i,
      /pay band/i,
      /remuneration/i,
      /salary/i,
      /monthly.*?remuneration/i
    ], 350),

    applicationStartDate: extractDate(text, "start"),
    applicationDeadlineDate: extractDate(text, "deadline")
  };
}

function applicationStatus(deadline) {
  if (!deadline) {
    return "Check official notice";
  }

  const today = new Date().toISOString().slice(0, 10);

  return deadline < today
    ? "Closed"
    : "Open / Check official notice";
}

function excludedNotice(title, body) {
  const value = `${title} ${body}`.toLowerCase();

  const patterns = [
    /medical board/,
    /medical examination/,
    /transfer on medical grounds/,
    /teacher transfer/,
    /job chart/,
    /job responsibilities/,
    /scholarship/,
    /tender notice/,
    /quotation notice/,
    /meeting notice/,
    /holiday notice/,
    /admit card/,
    /answer key/,
    /examination result/,
    /written test result/,
    /final result/,
    /merit list/,
    /selected candidates/,
    /provisional select list/,
    /appointment letter.*hold/,
    /kept on hold/,
    /dise mismatch/,
    /multiple entry candidates/,
    /candidate list/,
    /list of candidates/,
    /document verification/,
    /corrigendum.*result/
  ];

  return patterns.some(pattern => pattern.test(value));
}

function recruitmentScore(title, body) {
  const value = `${title} ${body}`.toLowerCase();

  const strong = [
    /applications are invited/,
    /invites applications/,
    /inviting applications/,
    /advertisement for recruitment/,
    /recruitment advertisement/,
    /apply online/,
    /online application/,
    /walk.?in interview/,
    /engagement of/,
    /filling up of/,
    /recruitment to the posts/,
    /recruitment for the posts/
  ];

  const postTerms = [
    /\bvacanc(?:y|ies)\b/,
    /\bposts?\b/,
    /\bpost of\b/,
    /\bassistant teacher\b/,
    /\bgrade iii\b/,
    /\bgrade iv\b/,
    /\bconstable\b/,
    /\blecturer\b/,
    /\bnurse\b/,
    /\bdoctor\b/,
    /\bengineer\b/,
    /\bclerk\b/,
    /\bstenographer\b/,
    /\bjunior assistant\b/,
    /\bdriver\b/,
    /\bstaff nurse\b/,
    /\bprofessor\b/,
    /\bforest guard\b/
  ];

  const details = [
    /\bqualification\b/,
    /\beligibility\b/,
    /\bage limit\b/,
    /\bpay scale\b/,
    /\bremuneration\b/,
    /\blast date\b/,
    /\bapplication fee\b/,
    /\bselection process\b/
  ];

  const strongCount = strong.filter(
    pattern => pattern.test(value)
  ).length;

  const postCount = postTerms.filter(
    pattern => pattern.test(value)
  ).length;

  const detailCount = details.filter(
    pattern => pattern.test(value)
  ).length;

  let score = 0;

  if (strongCount) score += 3;
  if (postCount) score += 2;
  if (detailCount) score += 1;

  if (/\d+\s*(?:posts|vacancies)/i.test(value)) {
    score += 2;
  }

  return {
    score,
    strongCount,
    postCount,
    detailCount,
    verified:
      strongCount > 0 &&
      (postCount > 0 || detailCount >= 2)
  };
}

function makeId(url) {
  return crypto
    .createHash("sha1")
    .update(url)
    .digest("hex")
    .slice(0, 20);
}

function buildRecord(
  source,
  title,
  pageUrl,
  documentUrl,
  text,
  type,
  verified
) {
  const details = extractDetails(text);
  const deadline = details.applicationDeadlineDate;

  return {
    id: makeId(documentUrl),
    title: title || "Official notice",
    organisation: source.name,

    description: verified
      ? "Recruitment advertisement detected on an official website. Read the original notification before applying."
      : "Possible recruitment-related notice. Its contents need manual verification.",

    url: documentUrl,
    noticePageUrl: pageUrl,
    sourceDomain: new URL(source.url).hostname,
    sourcePage: source.url,

    documentType: type,
    pdfRead: type === "PDF",

    vacancies: details.vacancies,
    qualification: details.qualification,
    ageLimit: details.ageLimit,
    salary: details.salary,

    applicationStart:
      details.applicationStartDate ||
      "Not specified in extracted text",

    applicationDeadline:
      deadline ||
      "Not specified in extracted text",

    applicationStartDate: details.applicationStartDate,
    applicationDeadlineDate: deadline,

    applicationStatus: applicationStatus(deadline),

    verificationStatus: verified
      ? "Verified recruitment evidence found"
      : "Needs manual verification",

    discoveredAt: new Date().toISOString()
  };
}

// Corrected function: stats is supplied and used consistently.
async function inspectDocument(
  source,
  title,
  pageUrl,
  documentUrl,
  stats,
  suppliedText = null
) {
  try {
    let text = suppliedText;

    if (text === null) {
      if (isPDF(documentUrl)) {
        text = await fetchPDF(documentUrl);
        stats.pdfsRead++;
      } else {
        text = cleanText(await fetchHTML(documentUrl));
      }
    }

    if (!text || !text.trim()) {
      stats.rejected++;
      return null;
    }

    if (excludedNotice(title, text)) {
      stats.rejected++;
      return null;
    }

    const result = recruitmentScore(title, text);

    if (result.verified) {
      stats.verified++;

      return buildRecord(
        source,
        title,
        pageUrl,
        documentUrl,
        text,
        isPDF(documentUrl) ? "PDF" : "Webpage",
        true
      );
    }

    if (
      result.score >= 2 ||
      isNoticeLink({ title, url: documentUrl })
    ) {
      stats.unverified++;

      return buildRecord(
        source,
        title,
        pageUrl,
        documentUrl,
        text,
        isPDF(documentUrl) ? "PDF" : "Webpage",
        false
      );
    }

    stats.rejected++;
    return null;

  } catch (error) {
    stats.documentErrors++;

    stats.errors.push({
      source: source.name,
      url: documentUrl,
      message: errorDescription(error)
    });

    return null;
  }
}

async function inspectSource(source, stats) {
  const results = [];
  const attempted = new Set();

  for (const candidate of alternativeURLs(source.url)) {
    try {
      const html = await fetchHTML(candidate);

      stats.checked++;

      stats.sourceResults.push({
        source: source.name,
        status: "Connected",
        url: candidate
      });

      const links = getLinks(html, candidate)
        .filter(link => sameDomain(link.url, candidate))
        .slice(0, MAX_HOME_LINKS);

      const directPDFs = links.filter(
        link => isPDF(link.url)
      );

      const noticePages = links.filter(
        link => !isPDF(link.url) && isNoticeLink(link)
      );

      // Read PDFs directly linked on the homepage.
      for (const link of directPDFs.slice(0, MAX_PDFS_PER_SITE)) {
        if (attempted.has(link.url)) continue;

        attempted.add(link.url);

        const record = await inspectDocument(
          source,
          link.title,
          candidate,
          link.url,
          stats
        );

        if (record) results.push(record);
      }

      // Visit recruitment-related notice pages.
      for (const link of noticePages.slice(0, MAX_DETAIL_PAGES)) {
        if (attempted.has(link.url)) continue;

        attempted.add(link.url);

        try {
          const detailHTML = await fetchHTML(link.url);
          const title = getTitle(detailHTML, link.title);

          const detailLinks = getLinks(detailHTML, link.url)
            .filter(item => sameDomain(item.url, candidate));

          const pdfLinks = detailLinks.filter(
            item => isPDF(item.url)
          );

          if (pdfLinks.length > 0) {
            for (const pdf of pdfLinks.slice(0, 5)) {
              if (attempted.has(pdf.url)) continue;

              attempted.add(pdf.url);

              const record = await inspectDocument(
                source,
                pdf.title || title,
                link.url,
                pdf.url,
                stats
              );

              if (record) results.push(record);
            }
          } else {
            // HTML notice: pass its already-fetched content to the
            // corrected inspectDocument function, avoiding a second fetch.
            const record = await inspectDocument(
              source,
              title,
              link.url,
              link.url,
              stats,
              cleanText(detailHTML)
            );

            if (record) results.push(record);
          }

        } catch (error) {
          stats.documentErrors++;

          stats.errors.push({
            source: source.name,
            url: link.url,
            message: errorDescription(error)
          });
        }
      }

      return results;

    } catch (error) {
      stats.connectionAttempts.push({
        source: source.name,
        url: candidate,
        message: errorDescription(error)
      });
    }
  }

  stats.failed++;

  const attempts = stats.connectionAttempts.filter(
    item => item.source === source.name
  );

  stats.sourceResults.push({
    source: source.name,
    status: "Failed",
    attempts
  });

  return results;
}

function deduplicate(records) {
  const map = new Map();

  for (const record of records) {
    if (!map.has(record.id)) {
      map.set(record.id, record);
    }
  }

  return [...map.values()];
}

async function discoverJobs() {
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
    sourceResults: [],
    total: 0,
    unverifiedTotal: 0,
    lastChecked: new Date().toISOString(),
    searchProvider:
      "Free official website monitoring with retries and PDF extraction"
  };

  let newRecords = [];

  for (const source of SOURCES) {
    const records = await inspectSource(source, stats);
    newRecords = newRecords.concat(records);
  }

  const previousVerified = readJSON(DATA_FILE, []);
  const previousUnverified = readJSON(UNVERIFIED_FILE, []);

  const validPrevious = previousVerified.filter(
    item =>
      item.verificationStatus ===
      "Verified recruitment evidence found"
  );

  const newVerified = newRecords.filter(
    item =>
      item.verificationStatus ===
      "Verified recruitment evidence found"
  );

  const newUnverified = newRecords.filter(
    item =>
      item.verificationStatus !==
      "Verified recruitment evidence found"
  );

  const allVerified = deduplicate([
    ...validPrevious,
    ...newVerified
  ]);

  const allUnverified = deduplicate([
    ...previousUnverified,
    ...newUnverified
  ]);

  const today = new Date().toISOString().slice(0, 10);

  for (const job of allVerified) {
    if (job.applicationDeadlineDate) {
      job.applicationStatus =
        job.applicationDeadlineDate < today
          ? "Closed"
          : "Open / Check official notice";
    }
  }

  writeJSON(DATA_FILE, allVerified);
  writeJSON(UNVERIFIED_FILE, allUnverified);

  stats.added = newVerified.length;
  stats.total = allVerified.length;
  stats.unverifiedTotal = allUnverified.length;
  stats.lastChecked = new Date().toISOString();

  writeJSON(STATUS_FILE, stats);

  console.log(
    "Axom Careers Version 8 refresh completed:",
    stats
  );

  return stats;
}

// Verified recruitment notices.
app.get("/api/jobs", (req, res) => {
  const jobs = readJSON(DATA_FILE, []);
  const monitoring = readJSON(STATUS_FILE, {});

  const activeJobs = jobs.filter(
    job => job.applicationStatus !== "Closed"
  );

  res.json({
    jobs,
    activeJobs,
    total: jobs.length,
    activeTotal: activeJobs.length,
    configured: true,
    searchProvider:
      "Free official website monitoring with retries and PDF extraction",
    monitoring,
    lastChecked: monitoring.lastChecked || null
  });
});

// Possible notices needing manual verification.
app.get("/api/unverified", (req, res) => {
  const notices = readJSON(UNVERIFIED_FILE, []);

  res.json({
    total: notices.length,
    unverifiedNotices: notices
  });
});

// Health and detailed monitoring information.
app.get("/api/health", (req, res) => {
  const monitoring = readJSON(STATUS_FILE, {});

  res.json({
    status: "running",
    website: "Axom Careers",
    version: "8.0",
    monitoredSources: SOURCES.length,
    lastChecked: monitoring.lastChecked || null,
    monitoring
  });
});

// Manual refresh endpoint.
app.post("/api/refresh", async (req, res) => {
  try {
    const result = await discoverJobs();

    res.json({
      success: true,
      message: "Official website monitoring completed",
      monitoring: result
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: errorDescription(error)
    });
  }
});

app.get("/", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

ensureFiles();

cron.schedule("0 */6 * * *", () => {
  discoverJobs().catch(error => {
    console.error(
      "Scheduled refresh failed:",
      errorDescription(error)
    );
  });
});

app.listen(PORT, () => {
  console.log(
    `Axom Careers Version 8 running on port ${PORT}`
  );

  discoverJobs().catch(error => {
    console.error(
      "Initial refresh failed:",
      errorDescription(error)
    );
  });
});
