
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
  { name: "Directorate of Medical Education Assam", url: "https://dme.assam.gov.in/" },
  { name: "Directorate of Elementary Education", url: "https://dee.assam.gov.in/" },
  { name: "National Health Mission Assam", url: "https://nhm.assam.gov.in/" },
  { name: "Gauhati High Court", url: "https://ghconline.gov.in/" },
  { name: "Board of Secondary Education Assam", url: "https://sebaonline.org/" },
  { name: "Secondary Education Assam", url: "https://madhyamik.assam.gov.in/" },
  { name: "Medical and Health Recruitment Board Assam", url: "https://mhrb.assam.gov.in/" }
];

const MAX_HOME_LINKS = 60;
const MAX_DETAIL_PAGES = 15;
const MAX_PDFS_PER_SITE = 20;
const MAX_PDF_SIZE = 12 * 1024 * 1024;

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/7.0; +https://axom-careers.onrender.com)"
};

function ensureDataFiles() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, "[]");
  if (!fs.existsSync(STATUS_FILE)) fs.writeFileSync(STATUS_FILE, "{}");
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJSON(file, data) {
  ensureDataFiles();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function cleanText(value = "") {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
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

function getPageTitle(html, fallback = "") {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : fallback;
}

function getLinks(html, baseUrl) {
  const links = [];
  const regex = /<a\b[^>]*href\s*=\s*(['"])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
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

function isSameWebsite(url, sourceUrl) {
  try {
    return new URL(url).hostname.replace(/^www\./, "") ===
      new URL(sourceUrl).hostname.replace(/^www\./, "");
  } catch {
    return false;
  }
}

function isPDF(url) {
  return /\.pdf(?:$|[?#])/i.test(url);
}

function isNoticePage(link) {
  const value = `${link.title} ${link.url}`.toLowerCase();

  return /(recruit|vacanc|advertisement|career|job|appointment|engagement|walk.?in|document.details|notice|notification|advert|application|selection)/i.test(value);
}

function isExcludedNotice(title, body) {
  const value = `${title} ${body}`.toLowerCase();

  const exclusions = [
    /medical board/,
    /medical examination/,
    /transfer on medical grounds/,
    /online teacher transfer/,
    /job chart/,
    /job responsibilities/,
    /special scholarship/,
    /scholarship/,
    /tender notice/,
    /quotation/,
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

  return exclusions.some(pattern => pattern.test(value));
}

function hasRecruitmentEvidence(title, body) {
  const value = `${title} ${body}`.toLowerCase();

  const invitation = [
    /applications are invited/,
    /invites applications/,
    /inviting applications/,
    /eligible candidates.*apply/,
    /apply online/,
    /online application/,
    /walk.?in interview/,
    /recruitment advertisement/,
    /advertisement for recruitment/,
    /engagement of/,
    /filling up.*posts?/,
    /recruitment to the posts?/,
    /recruitment for the posts?/
  ];

  const postEvidence = [
    /\bvacanc(?:y|ies)\b/,
    /\bposts?\b/,
    /\bpost of\b/,
    /\bnumber of posts\b/,
    /\bno\.?\s*of\s*posts?\b/,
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
    /\bfaculty\b/
  ];

  const hasInvitation = invitation.some(pattern => pattern.test(value));
  const hasPost = postEvidence.some(pattern => pattern.test(value));

  // Require both a recruitment/application signal and a post-related signal.
  return hasInvitation && hasPost;
}

function parseDate(text) {
  if (!text) return "";

  const value = String(text).replace(/(\d)(st|nd|rd|th)\b/gi, "$1");

  let match = value.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (match) {
    const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  match = value.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2})\b/);
  if (match) {
    const date = new Date(Date.UTC(+match[3], +match[2] - 1, +match[1]));
    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  const monthNames = "January February March April May June July August September October November December".split(" ");
  const monthPattern = monthNames.join("|");

  match = value.match(new RegExp(`\\b(\\d{1,2})\\s+(${monthPattern})[,]?\\s+(20\\d{2})\\b`, "i"));

  if (!match) {
    match = value.match(new RegExp(`\\b(${monthPattern})\\s+(\\d{1,2})[,]?\\s+(20\\d{2})\\b`, "i"));
    if (match) {
      const month = monthNames.findIndex(m => m.toLowerCase() === match[1].toLowerCase());
      const date = new Date(Date.UTC(+match[3], month, +match[2]));
      return isNaN(date) ? "" : date.toISOString().slice(0, 10);
    }
  }

  if (match) {
    const month = monthNames.findIndex(m => m.toLowerCase() === match[2].toLowerCase());
    const date = new Date(Date.UTC(+match[3], month, +match[1]));
    return isNaN(date) ? "" : date.toISOString().slice(0, 10);
  }

  return "";
}

function extractDeadline(text) {
  const patterns = [
    /(?:last date|closing date|deadline|submit.*?on or before|apply.*?before)[\s\S]{0,100}?(\d{1,2}(?:st|nd|rd|th)?[\s/-]+(?:January|February|March|April|May|June|July|August|September|October|November|December)[,\s/-]+\d{4})/i,
    /(?:last date|closing date|deadline)[\s\S]{0,100}?(\d{1,2}[\/.-]\d{1,2}[\/.-]20\d{2})/i,
    /(?:last date|closing date|deadline)[\s\S]{0,100}?(20\d{2}-\d{2}-\d{2})/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const date = parseDate(match[1]);
      if (date) return date;
    }
  }

  return "";
}

function extractStartDate(text) {
  const patterns = [
    /(?:application.*?(?:start|begin|open)|starting date|from)[\s\S]{0,80}?(\d{1,2}(?:st|nd|rd|th)?[\s/-]+(?:January|February|March|April|May|June|July|August|September|October|November|December)[,\s/-]+\d{4})/i,
    /(?:application.*?(?:start|begin|open)|starting date)[\s\S]{0,80}?(\d{1,2}[\/.-]\d{1,2}[\/.-]20\d{2})/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const date = parseDate(match[1]);
      if (date) return date;
    }
  }

  return "";
}

function extractVacancies(text) {
  const patterns = [
    /(?:total\s+)?(?:number of\s+)?(?:vacancies|posts)\s*(?:is|are|:|-)?\s*(\d{1,5})/i,
    /(?:recruitment|filling up|fill up)[\s\S]{0,100}?(\d{1,5})\s*(?:vacancies|posts)/i,
    /(\d{1,5})\s*(?:vacancies|posts)\b/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1] + " posts";
  }

  return "Not specified in extracted text";
}

function extractAround(text, patterns, maxLength = 450) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) {
      const start = Math.max(0, match.index - 80);
      return text.slice(start, Math.min(text.length, match.index + maxLength)).trim();
    }
  }
  return "Not specified in extracted text";
}

function extractDetails(text) {
  const vacancies = extractVacancies(text);

  const qualification = extractAround(text, [
    /essential qualification/i,
    /educational qualification/i,
    /minimum qualification/i,
    /eligibility criteria/i,
    /educational and professional qualification/i
  ]);

  const ageLimit = extractAround(text, [
    /age limit/i,
    /age should not be less/i,
    /not be less than.*?years/i,
    /not more than.*?years/i,
    /maximum age/i,
    /minimum age/i
  ], 300);

  const salary = extractAround(text, [
    /pay scale/i,
    /pay band/i,
    /remuneration/i,
    /salary/i,
    /monthly.*?remuneration/i
  ], 300);

  return {
    vacancies,
    qualification,
    ageLimit,
    salary,
    applicationStartDate: extractStartDate(text),
    applicationDeadlineDate: extractDeadline(text)
  };
}

function getApplicationStatus(deadline) {
  if (!deadline) return "Check official notice";

  // Compare date-only values in UTC to avoid local timezone shifts.
  const today = new Date().toISOString().slice(0, 10);
  return deadline < today ? "Closed" : "Open / Check official notice";
}

function makeId(url) {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 20);
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(20000),
    redirect: "follow"
  });

  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  return await response.text();
}

async function fetchPDF(url) {
  const response = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(30000),
    redirect: "follow"
  });

  if (!response.ok) throw new Error(`PDF HTTP ${response.status}`);

  const buffer = Buffer.from(await response.arrayBuffer());

  if (buffer.length > MAX_PDF_SIZE) {
    throw new Error("PDF is larger than 12 MB");
  }

  const parsed = await pdfParse(buffer);
  return parsed.text || "";
}

function makeJob(source, title, noticePageUrl, documentUrl, text, documentType) {
  const details = extractDetails(text);
  const deadline = details.applicationDeadlineDate;

  return {
    id: makeId(documentUrl || noticePageUrl),
    title: title || "Official recruitment notice",
    organisation: source.name,
    description: "Recruitment notice identified from an official source. Please read the original notification for complete details.",
    url: documentUrl || noticePageUrl,
    noticePageUrl,
    sourceDomain: new URL(source.url).hostname,
    sourcePage: source.url,
    documentType,
    pdfRead: documentType === "PDF",
    vacancies: details.vacancies,
    qualification: details.qualification,
    ageLimit: details.ageLimit,
    salary: details.salary,
    applicationStart: details.applicationStartDate || "Not specified in extracted text",
    applicationDeadline: deadline || "Not specified in extracted text",
    applicationStartDate: details.applicationStartDate,
    applicationDeadlineDate: deadline,
    applicationStatus: getApplicationStatus(deadline),
    verificationStatus: "Verified recruitment evidence found",
    discoveredAt: new Date().toISOString()
  };
}

async function inspectDocument(source, title, noticePageUrl, documentUrl, stats) {
  try {
    let text = "";

    if (isPDF(documentUrl)) {
      text = await fetchPDF(documentUrl);
      stats.pdfsRead++;
    } else {
      const html = await fetchText(documentUrl);
      text = cleanText(html);
    }

    if (!text || isExcludedNotice(title, text)) {
      stats.rejected++;
      return null;
    }

    if (!hasRecruitmentEvidence(title, text)) {
      stats.rejected++;
      return null;
    }

    return makeJob(
      source,
      title,
      noticePageUrl,
      documentUrl,
      text,
      isPDF(documentUrl) ? "PDF" : "Webpage"
    );
  } catch (error) {
    stats.documentErrors++;
    return null;
  }
}

async function inspectSource(source, stats) {
  const found = [];

  try {
    const html = await fetchText(source.url);
    stats.checked++;

    const links = getLinks(html, source.url)
      .filter(link => isSameWebsite(link.url, source.url));

    const directPDFs = links.filter(link => isPDF(link.url));
    const noticePages = links.filter(link =>
      !isPDF(link.url) && isNoticePage(link)
    );

    const seen = new Set();

    // First inspect PDF links directly available on the homepage.
    for (const link of directPDFs.slice(0, MAX_PDFS_PER_SITE)) {
      if (seen.has(link.url)) continue;
      seen.add(link.url);

      const job = await inspectDocument(
        source,
        link.title,
        source.url,
        link.url,
        stats
      );

      if (job) found.push(job);
    }

    // Then open notice pages and find PDF attachments inside them.
    for (const link of noticePages.slice(0, MAX_DETAIL_PAGES)) {
      if (seen.has(link.url)) continue;
      seen.add(link.url);

      try {
        const detailHTML = await fetchText(link.url);
        const detailTitle = getPageTitle(detailHTML, link.title);
        const detailLinks = getLinks(detailHTML, link.url)
          .filter(item => isSameWebsite(item.url, source.url));

        const pdfLinks = detailLinks.filter(item => isPDF(item.url));

        if (pdfLinks.length > 0) {
          for (const pdf of pdfLinks.slice(0, 5)) {
            if (seen.has(pdf.url)) continue;
            seen.add(pdf.url);

            const job = await inspectDocument(
              source,
              pdf.title || detailTitle,
              link.url,
              pdf.url,
              stats
            );

            if (job) found.push(job);
          }
        } else {
          // Some official notices contain the advertisement directly in HTML.
          const pageText = cleanText(detailHTML);

          if (
            !isExcludedNotice(detailTitle, pageText) &&
            hasRecruitmentEvidence(detailTitle, pageText)
          ) {
            const job = makeJob(
              source,
              detailTitle,
              link.url,
              link.url,
              pageText,
              "Webpage"
            );

            found.push(job);
          } else {
            stats.rejected++;
          }
        }
      } catch {
        stats.documentErrors++;
      }
    }
  } catch (error) {
    stats.failed++;
    stats.errors.push({
      source: source.name,
      message: error.message
    });
  }

  return found;
}

function deduplicate(jobs) {
  const map = new Map();

  for (const job of jobs) {
    const key = job.id || makeId(job.url);
    if (!map.has(key)) map.set(key, job);
  }

  return [...map.values()];
}

async function discoverJobs() {
  const stats = {
    checked: 0,
    failed: 0,
    added: 0,
    rejected: 0,
    pdfsRead: 0,
    documentErrors: 0,
    errors: [],
    total: 0,
    lastChecked: new Date().toISOString(),
    searchProvider: "Free direct official website monitoring with PDF extraction"
  };

  let discovered = [];

  for (const source of SOURCES) {
    const jobs = await inspectSource(source, stats);
    discovered = discovered.concat(jobs);
  }

  // Revalidate stored records so old false positives are removed.
  const previous = readJSON(DATA_FILE, []);
  const validPrevious = previous.filter(job => {
    const combined = `${job.title || ""} ${job.description || ""} ${job.url || ""}`;

    return !isExcludedNotice(combined, "") &&
      job.verificationStatus === "Verified recruitment evidence found";
  });

  const combinedJobs = deduplicate([...validPrevious, ...discovered]);

  // Update application status for stored jobs.
  const today = new Date().toISOString().slice(0, 10);

  for (const job of combinedJobs) {
    if (job.applicationDeadlineDate) {
      job.applicationStatus =
        job.applicationDeadlineDate < today
          ? "Closed"
          : "Open / Check official notice";
    }
  }

  stats.added = discovered.length;
  stats.total = combinedJobs.length;

  writeJSON(DATA_FILE, combinedJobs);
  writeJSON(STATUS_FILE, stats);

  console.log("Axom Careers refresh completed:", stats);

  return stats;
}

// API: all verified recruitment notices.
app.get("/api/jobs", (req, res) => {
  const jobs = readJSON(DATA_FILE, []);
  const monitoring = readJSON(STATUS_FILE, {});

  const activeJobs = jobs.filter(job =>
    job.applicationStatus !== "Closed"
  );

  res.json({
    jobs,
    activeJobs,
    total: jobs.length,
    activeTotal: activeJobs.length,
    configured: true,
    searchProvider: "Free direct official website monitoring with PDF extraction",
    monitoring,
    lastChecked: monitoring.lastChecked || null
  });
});

// API: monitoring health.
app.get("/api/health", (req, res) => {
  const monitoring = readJSON(STATUS_FILE, {});

  res.json({
    status: "running",
    website: "Axom Careers",
    monitoredSources: SOURCES.length,
    lastChecked: monitoring.lastChecked || null,
    monitoring
  });
});

// API: manually refresh official websites.
app.post("/api/refresh", async (req, res) => {
  try {
    const result = await discoverJobs();
    res.json({
      success: true,
      message: "Official websites checked successfully",
      monitoring: result
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

ensureDataFiles();

// Automatically check official websites every six hours.
cron.schedule("0 */6 * * *", () => {
  discoverJobs().catch(error => {
    console.error("Automatic refresh failed:", error);
  });
});

app.listen(PORT, () => {
  console.log(`Axom Careers running on port ${PORT}`);

  discoverJobs().catch(error => {
    console.error("Initial discovery failed:", error);
  });
});
