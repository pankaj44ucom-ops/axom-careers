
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
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const STATUS_FILE = path.join(DATA_DIR, "status.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const SOURCES = [
  { name: "Assam Public Service Commission", url: "https://apsc.nic.in/" },
  { name: "State Level Police Recruitment Board Assam", url: "https://slprbassam.in/" },
  { name: "Directorate of Medical Education", url: "https://dme.assam.gov.in/" },
  { name: "Directorate of Elementary Education", url: "https://dee.assam.gov.in/" },
  { name: "National Health Mission Assam", url: "https://nhm.assam.gov.in/" },
  { name: "Gauhati High Court", url: "https://ghconline.gov.in/" },
  { name: "Board of Secondary Education Assam", url: "https://sebaonline.org/" },
  { name: "Secondary Education Assam", url: "https://madhyamik.assam.gov.in/" },
  { name: "Medical and Health Recruitment Board Assam", url: "https://mhrb.assam.gov.in/" }
];

const MAX_PDF_SIZE = 12 * 1024 * 1024;
const MAX_LINKS_PER_SITE = 35;
const REQUEST_TIMEOUT = 20000;

let isRefreshing = false;

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// -------------------- DATA STORAGE --------------------

function readJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }
  } catch (error) {
    console.error("Read error:", file, error.message);
  }

  return fallback;
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// -------------------- TEXT HELPERS --------------------

function cleanText(value = "") {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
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

function normalizeText(value = "") {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function makeId(value) {
  return crypto
    .createHash("sha1")
    .update(value)
    .digest("hex")
    .slice(0, 20);
}

// -------------------- NOTICE FILTERING --------------------

function isEnglishTitle(title) {
  return /[A-Za-z0-9]/.test(title || "");
}

function isExcludedNotice(title, url, text = "") {
  const combined = `${title} ${url} ${text}`.toLowerCase();

  const excludedPatterns = [
    /dise\s*mismatch/,
    /mismatch\s*candidates/,
    /wrong\s*dise/,
    /appointment\s*letters?\s*(are|were|have been)?\s*(kept|put|placed)?\s*on\s*hold/,
    /candidate\s*list/,
    /list\s*of\s*candidates/,
    /document\s*verification/,
    /verification\s*of\s*documents/,
    /appointment\s*letter/,
    /online\s*teacher\s*transfer/,
    /teacher\s*transfer/,
    /transfer\s*order/,
    /registration\s*id\s*correction/
  ];

  return excludedPatterns.some(pattern => pattern.test(combined));
}

function isRelevant(title, url, text = "") {
  if (!title || !isEnglishTitle(title)) return false;

  const lowerUrl = String(url || "").toLowerCase();

  // Skip Assamese-language duplicate pages.
  if (/\/as\//.test(lowerUrl)) return false;

  if (isExcludedNotice(title, url, text)) return false;

  const content = `${title} ${url} ${text}`.toLowerCase();

  const keywords = [
    "recruitment",
    "advertisement",
    "vacancy",
    "vacancies",
    "job",
    "jobs",
    "career",
    "careers",
    "apply online",
    "application form",
    "engagement of",
    "walk in interview",
    "walk-in-interview",
    "selection process",
    "post of",
    "posts"
  ];

  return keywords.some(word => content.includes(word));
}

// -------------------- WEBSITE REQUESTS --------------------

async function fetchPage(url) {
  const response = await fetch(url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/1.0)",
      "Accept": "text/html,application/pdf,*/*"
    }
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return response;
}

async function getPageContent(url) {
  const response = await fetchPage(url);
  const contentType = (
    response.headers.get("content-type") || ""
  ).toLowerCase();

  if (
    contentType.includes("application/pdf") ||
    /\.pdf(?:$|[?#])/i.test(url)
  ) {
    const buffer = Buffer.from(await response.arrayBuffer());

    if (buffer.length > MAX_PDF_SIZE) {
      throw new Error("PDF exceeds 12 MB limit");
    }

    const parsed = await pdfParse(buffer);

    const text = cleanText(parsed.text || "");

    return {
      type: "PDF",
      text,
      pdfRead: Boolean(text)
    };
  }

  const html = await response.text();

  return {
    type: "Webpage",
    text: cleanText(html),
    html,
    pdfRead: false
  };
}

// -------------------- LINK EXTRACTION --------------------

function extractLinks(html, pageUrl) {
  const links = [];

  const regex =
    /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = regex.exec(html)) !== null) {
    const href = match[1].trim();
    const title = cleanText(match[2]);

    if (!href || !title) continue;

    try {
      const absoluteUrl = new URL(href, pageUrl).href;

      if (!/^https?:\/\//i.test(absoluteUrl)) continue;

      links.push({
        title: title.slice(0, 250),
        url: absoluteUrl
      });
    } catch {
      // Ignore invalid links.
    }
  }

  return links;
}

// -------------------- DETAIL EXTRACTION --------------------

function extractAround(text, keywords, before = 100, after = 650) {
  const lower = text.toLowerCase();

  for (const keyword of keywords) {
    const index = lower.indexOf(keyword.toLowerCase());

    if (index !== -1) {
      return text
        .slice(
          Math.max(0, index - before),
          Math.min(text.length, index + after)
        )
        .replace(/\s+/g, " ")
        .trim();
    }
  }

  return "";
}

function cleanExtract(value, maxLength = 450) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,.–—-]+/, "")
    .trim()
    .slice(0, maxLength);
}

function extractVacancies(text) {
  const patterns = [
    /(?:filling\s+up\s+of|recruitment\s+of)\s+([\d,]+)\s*(?:\([^)]{0,120}\))?\s*(?:vacancies|posts)/i,
    /(?:total\s+number\s+of\s+)?([\d,]+)\s+(?:vacancies|posts|post)\b/i,
    /(?:number\s+of\s+vacancies|vacancies)\s*[:\-–]\s*([\d,]+)/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match) {
      return `${match[1]} vacancies`;
    }
  }

  const section = extractAround(
    text,
    [
      "number of vacancies",
      "vacancy details",
      "total vacancies",
      "total posts"
    ],
    50,
    250
  );

  return cleanExtract(section, 250) ||
    "Not specified in extracted text";
}

function extractSalary(text) {
  const patterns = [
    /(?:pay\s*band|scale\s+of\s+pay|salary)\s*[-–:]?\s*[^.]{0,180}/i,
    /(?:Rs\.?|INR)\s*[\d,]+(?:\/-)?\s*(?:to|–|-)\s*(?:Rs\.?|INR)?\s*[\d,]+[^.]{0,100}/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match) {
      return cleanExtract(match[0], 350);
    }
  }

  const section = extractAround(
    text,
    ["pay band", "scale of pay", "salary", "remuneration"],
    30,
    350
  );

  return cleanExtract(section, 350) ||
    "Not specified in extracted text";
}

function extractQualification(text) {
  const section = extractAround(
    text,
    [
      "essential qualification",
      "educational qualification",
      "eligibility criteria",
      "minimum qualification",
      "prescribed qualification"
    ],
    20,
    700
  );

  if (section) {
    return cleanExtract(section, 550);
  }

  const terms = [
    "degree",
    "graduate",
    "diploma",
    "higher secondary",
    "HSLC",
    "B.Ed",
    "D.El.Ed",
    "TET"
  ];

  const found = terms.filter(term =>
    text.toLowerCase().includes(term.toLowerCase())
  );

  if (found.length) {
    return `Qualification terms found: ${found.join(", ")}. Check the official notice for full eligibility.`;
  }

  return "Not specified in extracted text";
}

function extractAge(text) {
  const section = extractAround(
    text,
    [
      "age limit",
      "age relaxation",
      "not be less than",
      "not more than",
      "upper age limit",
      "minimum age"
    ],
    60,
    450
  );

  if (section) {
    return cleanExtract(section, 400);
  }

  const match = text.match(
    /(?:between|from)\s+\d{1,2}\s+(?:and|to)\s+\d{1,2}\s+years?/i
  );

  return match
    ? match[0]
    : "Not specified in extracted text";
}

// -------------------- DATE EXTRACTION --------------------

const MONTHS = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11
};

function parseDate(value) {
  if (!value) return null;

  const original = String(value).trim();

  // ISO format: 2024-02-02
  const isoMatch = original.match(
    /^(\d{4})-(\d{2})-(\d{2})$/
  );

  if (isoMatch) {
    const date = new Date(
      Number(isoMatch[1]),
      Number(isoMatch[2]) - 1,
      Number(isoMatch[3])
    );

    if (
      date.getFullYear() === Number(isoMatch[1]) &&
      date.getMonth() === Number(isoMatch[2]) - 1 &&
      date.getDate() === Number(isoMatch[3])
    ) {
      return date;
    }

    return null;
  }

  const cleaned = original
    .replace(/(\d)(st|nd|rd|th)\b/gi, "$1")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // 2 January 2024
  let match = cleaned.match(
    /\b(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\b/
  );

  if (match) {
    const month = MONTHS[match[2].toLowerCase()];

    if (month !== undefined) {
      const date = new Date(
        Number(match[3]),
        month,
        Number(match[1])
      );

      if (
        date.getFullYear() === Number(match[3]) &&
        date.getMonth() === month &&
        date.getDate() === Number(match[1])
      ) {
        return date;
      }
    }
  }

  // January 2 2024
  match = cleaned.match(
    /\b([A-Za-z]+)\s+(\d{1,2})\s+(\d{4})\b/
  );

  if (match) {
    const month = MONTHS[match[1].toLowerCase()];

    if (month !== undefined) {
      const date = new Date(
        Number(match[3]),
        month,
        Number(match[2])
      );

      if (
        date.getFullYear() === Number(match[3]) &&
        date.getMonth() === month &&
        date.getDate() === Number(match[2])
      ) {
        return date;
      }
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  match = cleaned.match(
    /\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})\b/
  );

  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]) - 1;
    const year = Number(match[3]);

    const date = new Date(year, month, day);

    if (
      date.getFullYear() === year &&
      date.getMonth() === month &&
      date.getDate() === day
    ) {
      return date;
    }
  }

  return null;
}

const DATE_PATTERN =
  /\b(?:\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+\s*,?\s*\d{4}|[A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?\s*,?\s*\d{4}|\d{1,2}[\/-]\d{1,2}[\/-]\d{4})\b/gi;

function findApplicationDates(text) {
  const lower = text.toLowerCase();

  const sections = [
    "apply online",
    "online application",
    "submission of application",
    "last date",
    "application form",
    "applications are invited",
    "date of commencement",
    "opening date"
  ];

  for (const keyword of sections) {
    let position = lower.indexOf(keyword);

    if (position === -1) continue;

    const section = text.slice(
      Math.max(0, position - 100),
      Math.min(text.length, position + 1400)
    );

    // Prefer explicit "from DATE to DATE" wording.
    const rangeMatch = section.match(
      /from\s+(\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+\s*,?\s*\d{4}|[A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?\s*,?\s*\d{4}|\d{1,2}[\/-]\d{1,2}[\/-]\d{4})\s+to\s+(\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+\s*,?\s*\d{4}|[A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?\s*,?\s*\d{4}|\d{1,2}[\/-]\d{1,2}[\/-]\d{4})/i
    );

    if (rangeMatch) {
      return {
        startText: rangeMatch[1],
        deadlineText: rangeMatch[2],
        startDate: parseDate(rangeMatch[1]),
        deadlineDate: parseDate(rangeMatch[2])
      };
    }

    const matches = [...section.matchAll(DATE_PATTERN)];

    if (matches.length >= 2) {
      const first = matches[0][0];
      const last = matches[matches.length - 1][0];

      return {
        startText: first,
        deadlineText: last,
        startDate: parseDate(first),
        deadlineDate: parseDate(last)
      };
    }

    if (
      matches.length === 1 &&
      /last date|closing date|deadline/i.test(section)
    ) {
      return {
        startText: "",
        deadlineText: matches[0][0],
        startDate: null,
        deadlineDate: parseDate(matches[0][0])
      };
    }
  }

  return {
    startText: "",
    deadlineText: "",
    startDate: null,
    deadlineDate: null
  };
}

function getApplicationStatus(startDate, deadlineDate) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (deadlineDate) {
    const deadline = new Date(deadlineDate);
    deadline.setHours(23, 59, 59, 999);

    if (deadline < today) return "Closed";
  }

  if (startDate) {
    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);

    if (start > today) return "Upcoming";
  }

  if (startDate && deadlineDate) {
    return "Open";
  }

  return "Check official notice";
}

// -------------------- JOB DETAILS --------------------

function extractDetails(text) {
  const dates = findApplicationDates(text);

  const startDate = dates.startDate
    ? dates.startDate.toISOString().slice(0, 10)
    : "";

  const deadlineDate = dates.deadlineDate
    ? dates.deadlineDate.toISOString().slice(0, 10)
    : "";

  return {
    vacancies: extractVacancies(text),
    qualification: extractQualification(text),
    ageLimit: extractAge(text),
    salary: extractSalary(text),

    applicationStart:
      dates.startText || "Not specified in extracted text",

    applicationDeadline:
      dates.deadlineText || "Not specified in extracted text",

    applicationStartDate: startDate,
    applicationDeadlineDate: deadlineDate,

    applicationStatus: getApplicationStatus(
      dates.startDate,
      dates.deadlineDate
    )
  };
}

function getOrganisation(sourceName, url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");

    const organisations = {
      "apsc.nic.in": "Assam Public Service Commission",
      "slprbassam.in": "State Level Police Recruitment Board Assam",
      "dme.assam.gov.in": "Directorate of Medical Education",
      "dee.assam.gov.in": "Directorate of Elementary Education",
      "nhm.assam.gov.in": "National Health Mission Assam",
      "ghconline.gov.in": "Gauhati High Court",
      "sebaonline.org": "Board of Secondary Education Assam",
      "madhyamik.assam.gov.in": "Secondary Education Assam",
      "mhrb.assam.gov.in": "Medical and Health Recruitment Board Assam"
    };

    return organisations[host] || sourceName;
  } catch {
    return sourceName;
  }
}

function makeJob({
  title,
  url,
  source,
  sourcePage,
  type,
  text,
  pdfRead
}) {
  const details = extractDetails(text || "");

  const description = type === "PDF"
    ? (
        pdfRead
          ? "Official recruitment-related PDF. Extracted details are provided below; verify the original notice."
          : "Official PDF notice found. Text could not be extracted; check the original notice."
      )
    : "Potential recruitment notice found on an official website. Open the notice to verify details.";

  return {
    id: makeId(`${url}|${title}`),
    title: cleanText(title).slice(0, 250),
    organisation: getOrganisation(source.name, url),
    description,
    url,
    sourceDomain: new URL(url).hostname.replace(/^www\./, ""),
    sourcePage,
    documentType: type,
    pdfRead: Boolean(pdfRead),
    ...details,
    discoveredAt: new Date().toISOString()
  };
}

// -------------------- DUPLICATE DETECTION --------------------

function isSameJob(a, b) {
  if (a.url === b.url) return true;

  if (a.sourceDomain !== b.sourceDomain) return false;

  const titleA = normalizeText(a.title);
  const titleB = normalizeText(b.title);

  if (titleA && titleB && titleA === titleB) return true;

  const wordsA = new Set(
    titleA.split(" ").filter(word => word.length > 3)
  );

  const wordsB = new Set(
    titleB.split(" ").filter(word => word.length > 3)
  );

  if (wordsA.size < 3 || wordsB.size < 3) return false;

  let common = 0;

  for (const word of wordsA) {
    if (wordsB.has(word)) common++;
  }

  return common / Math.min(wordsA.size, wordsB.size) >= 0.75;
}

function mergeJob(existing, incoming) {
  const preferred =
    incoming.documentType === "PDF" ? incoming : existing;

  const other = preferred === incoming ? existing : incoming;

  const missing = "Not specified in extracted text";

  return {
    ...other,
    ...preferred,

    vacancies:
      preferred.vacancies !== missing
        ? preferred.vacancies
        : other.vacancies,

    qualification:
      preferred.qualification !== missing
        ? preferred.qualification
        : other.qualification,

    ageLimit:
      preferred.ageLimit !== missing
        ? preferred.ageLimit
        : other.ageLimit,

    salary:
      preferred.salary !== missing
        ? preferred.salary
        : other.salary
  };
}

// -------------------- INSPECT RECRUITMENT LINKS --------------------

async function inspectLink(link, source, sourcePage) {
  try {
    const result = await getPageContent(link.url);

    if (
      !isRelevant(link.title, link.url, result.text) ||
      isExcludedNotice(link.title, link.url, result.text)
    ) {
      return null;
    }

    return makeJob({
      title: link.title,
      url: link.url,
      source,
      sourcePage,
      type: result.type,
      text: result.text,
      pdfRead: result.pdfRead
    });
  } catch (error) {
    console.log("Link check failed:", link.url, error.message);
    return null;
  }
}

async function inspectSource(source) {
  const foundJobs = [];

  let checked = 0;
  let failed = 0;
  let pdfsRead = 0;

  try {
    const response = await fetchPage(source.url);
    const html = await response.text();

    checked++;

    const links = extractLinks(html, source.url);

    const selected = links
      .filter(link => {
        const combined =
          `${link.title} ${link.url}`.toLowerCase();

        return (
          isRelevant(link.title, link.url) ||
          /\.pdf(?:$|[?#])/i.test(link.url) ||
          /recruit|advert|vacan|career|job|notice|notification|selection/i.test(combined)
        );
      })
      .slice(0, MAX_LINKS_PER_SITE);

    for (const link of selected) {
      const job = await inspectLink(link, source, source.url);

      if (job) {
        foundJobs.push(job);

        if (job.documentType === "PDF" && job.pdfRead) {
          pdfsRead++;
        }
      }
    }
  } catch (error) {
    failed++;
    console.log("Source failed:", source.url, error.message);
  }

  return {
    foundJobs,
    checked,
    failed,
    pdfsRead
  };
}

// -------------------- AUTOMATIC JOB DISCOVERY --------------------

async function discoverJobs() {
  if (isRefreshing) {
    return {
      message: "A refresh is already running."
    };
  }

  isRefreshing = true;

  const oldJobs = readJSON(DATA_FILE, []);
  let allJobs = [...oldJobs];

  let checked = 0;
  let failed = 0;
  let added = 0;
  let pdfsRead = 0;

  try {
    for (const source of SOURCES) {
      console.log("Checking:", source.name);

      const result = await inspectSource(source);

      checked += result.checked;
      failed += result.failed;
      pdfsRead += result.pdfsRead;

      for (const newJob of result.foundJobs) {
        const existingIndex = allJobs.findIndex(job =>
          isSameJob(job, newJob)
        );

        if (existingIndex >= 0) {
          allJobs[existingIndex] = mergeJob(
            allJobs[existingIndex],
            newJob
          );
        } else {
          allJobs.push(newJob);
          added++;
        }
      }
    }

    // Recalculate status for all stored notices.
    allJobs = allJobs.map(job => {
      const startDate = job.applicationStartDate
        ? parseDate(job.applicationStartDate)
        : null;

      const deadlineDate = job.applicationDeadlineDate
        ? parseDate(job.applicationDeadlineDate)
        : null;

      return {
        ...job,
        applicationStatus: getApplicationStatus(
          startDate,
          deadlineDate
        )
      };
    });

    allJobs.sort((a, b) =>
      new Date(b.discoveredAt || 0) -
      new Date(a.discoveredAt || 0)
    );

    writeJSON(DATA_FILE, allJobs);

    const status = {
      checked,
      failed,
      added,
      pdfsRead,
      total: allJobs.length,
      lastChecked: new Date().toISOString(),
      searchProvider:
        "Direct official website monitoring with PDF extraction"
    };

    writeJSON(STATUS_FILE, status);

    console.log("Refresh completed:", status);

    return status;
  } catch (error) {
    console.error("Refresh error:", error);

    return {
      error: error.message,
      checked,
      failed,
      added,
      pdfsRead
    };
  } finally {
    isRefreshing = false;
  }
}

// -------------------- API: JOBS --------------------

app.get("/api/jobs", (req, res) => {
  const jobs = readJSON(DATA_FILE, []);
  const status = readJSON(STATUS_FILE, {});

  const activeJobs = jobs.filter(job =>
    job.applicationStatus !== "Closed"
  );

  res.json({
    jobs,
    activeJobs,
    total: jobs.length,
    activeTotal: activeJobs.length,
    configured: true,
    searchProvider:
      "Direct official website monitoring with PDF extraction",
    monitoring: status,
    lastChecked: status.lastChecked || null
  });
});

// -------------------- API: HEALTH --------------------

app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    website: "Axom Careers",
    refreshing: isRefreshing,
    time: new Date().toISOString()
  });
});

// -------------------- API: MANUAL REFRESH --------------------

app.post("/api/refresh", async (req, res) => {
  if (isRefreshing) {
    return res.status(409).json({
      success: false,
      message: "Refresh is already running. Please wait."
    });
  }

  const result = await discoverJobs();

  res.json({
    success: !result.error,
    message: result.error || "Official websites checked.",
    result
  });
});

// -------------------- WEBSITE ROUTE --------------------

app.get("*", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// -------------------- START SERVER --------------------

app.listen(PORT, () => {
  console.log(`Axom Careers running on port ${PORT}`);

  discoverJobs().catch(error => {
    console.error("Initial check failed:", error);
  });
});

// -------------------- AUTOMATIC CHECK EVERY 6 HOURS --------------------

cron.schedule("0 */6 * * *", () => {
  console.log("Starting scheduled recruitment check...");
  discoverJobs();
});
