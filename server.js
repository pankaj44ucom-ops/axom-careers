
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

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const sources = [
  {
    name: "Assam Public Service Commission",
    domain: "apsc.nic.in",
    url: "https://apsc.nic.in/"
  },
  {
    name: "State Level Police Recruitment Board Assam",
    domain: "slprbassam.in",
    url: "https://slprbassam.in/"
  },
  {
    name: "Directorate of Medical Education Assam",
    domain: "dme.assam.gov.in",
    url: "https://dme.assam.gov.in/"
  },
  {
    name: "Directorate of Elementary Education",
    domain: "dee.assam.gov.in",
    url: "https://dee.assam.gov.in/"
  },
  {
    name: "National Health Mission Assam",
    domain: "nhm.assam.gov.in",
    url: "https://nhm.assam.gov.in/"
  },
  {
    name: "Gauhati High Court",
    domain: "ghconline.gov.in",
    url: "https://ghconline.gov.in/"
  },
  {
    name: "Board of Secondary Education Assam",
    domain: "sebaonline.org",
    url: "https://sebaonline.org/"
  },
  {
    name: "Secondary Education Assam",
    domain: "madhyamik.assam.gov.in",
    url: "https://madhyamik.assam.gov.in/"
  },
  {
    name: "Medical and Health Recruitment Board Assam",
    domain: "mhrb.assam.gov.in",
    url: "https://mhrb.assam.gov.in/"
  }
];

const recruitmentWords = [
  "recruitment",
  "advertisement",
  "vacancy",
  "vacancies",
  "apply online",
  "application invited",
  "applications invited",
  "inviting applications",
  "walk-in interview",
  "walk in interview",
  "engagement of",
  "contractual posts",
  "direct recruitment",
  "online application",
  "appointment to the post",
  "recruitment notification",
  "career opportunity",
  "selection for the post"
];

const excludedWords = [
  "answer key",
  "admit card",
  "result",
  "merit list",
  "selected candidates",
  "job chart",
  "responsibilities",
  "syllabus",
  "corrigendum",
  "seniority list",
  "tender",
  "quotation",
  "transfer",
  "medical board",
  "medical verification",
  "dise mismatch",
  "mismatch candidates",
  "document verification",
  "certificate verification",
  "joining instructions",
  "appointment letter",
  "promotion",
  "pension"
];

function cleanText(value) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function isAllowedHost(url, domain) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();

    return hostname === domain ||
      hostname.endsWith("." + domain);
  } catch {
    return false;
  }
}

function makeId(url) {
  return crypto
    .createHash("sha256")
    .update(url)
    .digest("hex")
    .slice(0, 20);
}

function isRelevant(title, url) {
  const text = `${title} ${url}`.toLowerCase();

  if (!title || title.length < 6) return false;

  if (excludedWords.some(word => text.includes(word))) {
    return false;
  }

  return recruitmentWords.some(word => text.includes(word));
}

async function fetchPage(url) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(18000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/4.0)",
        "Accept": "text/html,application/xhtml+xml"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const type = response.headers.get("content-type") || "";

    if (!type.includes("text/html")) return null;

    return await response.text();
  } catch (error) {
    console.log("Page fetch failed:", url, error.message);
    return null;
  }
}

async function fetchPdfText(url) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(25000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/4.0)"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const type = response.headers.get("content-type") || "";
    const buffer = Buffer.from(await response.arrayBuffer());

    if (
      buffer.length === 0 ||
      buffer.length > 12 * 1024 * 1024
    ) {
      throw new Error("PDF is empty or larger than 12 MB");
    }

    if (
      !type.toLowerCase().includes("pdf") &&
      buffer.subarray(0, 5).toString() !== "%PDF-"
    ) {
      throw new Error("URL did not return a PDF");
    }

    const result = await pdfParse(buffer);

    return (result.text || "")
      .replace(/\s+/g, " ")
      .trim();

  } catch (error) {
    console.log("PDF extraction failed:", url, error.message);
    return "";
  }
}

function getLinks(html, baseUrl, domain) {
  const links = [];

  const regex =
    /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = regex.exec(html)) !== null) {
    const href = match[1].trim();
    const title = cleanText(match[2]);

    if (!href || !title) continue;

    try {
      const url = new URL(href, baseUrl).href;

      if (!["http:", "https:"].includes(new URL(url).protocol)) {
        continue;
      }

      if (!isAllowedHost(url, domain)) continue;

      links.push({ title, url });
    } catch {
      continue;
    }
  }

  return links;
}

function extractField(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match && match[1]) {
      return match[1].trim().slice(0, 350);
    }
  }

  return "Not specified in extracted text";
}

function extractDetails(text) {
  if (!text || text.length < 50) {
    return {
      pdfRead: false,
      vacancies: "Not extracted",
      qualification: "Not extracted",
      ageLimit: "Not extracted",
      salary: "Not extracted",
      applicationStart: "Not extracted",
      applicationDeadline: "Not extracted"
    };
  }

  return {
    pdfRead: true,

    vacancies: extractField(text, [
      /(?:total\s+)?(?:number|no\.?)\s+of\s+(?:vacancies|posts)\s*[:\-]?\s*([^.;]{1,150})/i,
      /(?:vacancies|posts)\s*[:\-]\s*([^.;]{1,150})/i
    ]),

    qualification: extractField(text, [
      /(?:educational\s+)?qualifications?\s*[:\-]\s*([^.;]{1,300})/i,
      /minimum\s+qualification\s*[:\-]\s*([^.;]{1,300})/i
    ]),

    ageLimit: extractField(text, [
      /age\s+limit\s*[:\-]?\s*([^.;]{1,180})/i,
      /age\s+between\s*[:\-]?\s*([^.;]{1,180})/i
    ]),

    salary: extractField(text, [
      /(?:pay\s+scale|salary|remuneration|monthly\s+pay)\s*[:\-]?\s*([^.;]{1,180})/i
    ]),

    applicationStart: extractField(text, [
      /(?:starting|start)\s+date\s+(?:for\s+)?(?:online\s+)?applications?\s*[:\-]?\s*([^.;]{1,100})/i,
      /(?:application|online application)\s+(?:starts|start date)\s*[:\-]?\s*([^.;]{1,100})/i
    ]),

    applicationDeadline: extractField(text, [
      /(?:last\s+date|closing\s+date|deadline)\s+(?:for\s+)?(?:submission\s+of\s+)?(?:online\s+)?applications?\s*[:\-]?\s*([^.;]{1,120})/i,
      /applications?\s+must\s+be\s+submitted\s+by\s*[:\-]?\s*([^.;]{1,120})/i
    ])
  };
}

function parseDate(value) {
  if (!value || value === "Not extracted") return null;

  const match = value.match(
    /\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\b/
  );

  if (match) {
    const date = new Date(
      Number(match[3]),
      Number(match[2]) - 1,
      Number(match[1])
    );

    return isNaN(date.getTime()) ? null : date;
  }

  const monthMatch = value.match(
    /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/i
  );

  if (monthMatch) {
    const date = new Date(
      `${monthMatch[1]} ${monthMatch[2]} ${monthMatch[3]}`
    );

    return isNaN(date.getTime()) ? null : date;
  }

  return null;
}

function getApplicationStatus(details) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const start = parseDate(details.applicationStart);
  const deadline = parseDate(details.applicationDeadline);

  if (deadline && deadline < today) return "Closed";

  if (start && start > today) return "Upcoming";

  if (start && deadline && start <= today && deadline >= today) {
    return "Open";
  }

  return "Check official notice";
}

function loadJobs() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      return Array.isArray(data) ? data : [];
    }
  } catch (error) {
    console.log("Could not read jobs:", error.message);
  }

  return [];
}

function saveJobs(jobs) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(jobs, null, 2));
}

function loadStatus() {
  try {
    if (fs.existsSync(STATUS_FILE)) {
      return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
    }
  } catch (error) {
    console.log("Could not read status:", error.message);
  }

  return {
    checked: 0,
    failed: 0,
    added: 0,
    total: 0,
    lastChecked: null
  };
}

function saveStatus(status) {
  fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2));
}

function deduplicate(jobs) {
  const map = new Map();

  for (const job of jobs) {
    const key =
      job.sourceDomain + "|" +
      job.title.toLowerCase()
        .replace(/\.pdf$/i, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();

    const previous = map.get(key);

    if (!previous) {
      map.set(key, job);
    } else if (
      /\.pdf(?:$|\?)/i.test(job.url) &&
      !/\.pdf(?:$|\?)/i.test(previous.url)
    ) {
      map.set(key, job);
    }
  }

  return Array.from(map.values());
}

let refreshRunning = false;

async function discoverJobs() {
  if (refreshRunning) {
    return { message: "Refresh already running" };
  }

  refreshRunning = true;

  const jobsByUrl = new Map(
    loadJobs().map(job => [job.url, job])
  );

  let checked = 0;
  let failed = 0;
  let added = 0;
  let pdfsRead = 0;

  try {
    for (const source of sources) {
      console.log("Checking:", source.name);

      const html = await fetchPage(source.url);

      if (!html) {
        failed++;
        continue;
      }

      checked++;

      const mainLinks = getLinks(
        html,
        source.url,
        source.domain
      );

      const pagesToCheck = new Map();

      for (const link of mainLinks) {
        if (isRelevant(link.title, link.url)) {
          pagesToCheck.set(link.url, link);
        }
      }

      const allLinks = [...mainLinks];

      for (
        const page of Array.from(pagesToCheck.values()).slice(0, 5)
      ) {
        const pageHtml = await fetchPage(page.url);

        if (!pageHtml) continue;

        checked++;

        allLinks.push(
          ...getLinks(pageHtml, page.url, source.domain)
        );

        allLinks.push(page);
      }

      const seen = new Set();

      for (const link of allLinks) {
        if (seen.has(link.url)) continue;
        seen.add(link.url);

        if (!isRelevant(link.title, link.url)) continue;

        let pdfText = "";
        let details = {
          pdfRead: false,
          vacancies: "Not extracted",
          qualification: "Not extracted",
          ageLimit: "Not extracted",
          salary: "Not extracted",
          applicationStart: "Not extracted",
          applicationDeadline: "Not extracted"
        };

        const isPdf = /\.pdf(?:$|\?)/i.test(link.url);

        if (isPdf) {
          pdfText = await fetchPdfText(link.url);

          if (pdfText) {
            pdfsRead++;
            details = extractDetails(pdfText);
          }
        }

        const job = {
          id: makeId(link.url),
          title: link.title,
          organisation: source.name,
          description: isPdf
            ? "Official recruitment-related PDF. Extracted details should be checked against the original advertisement."
            : "Potential recruitment notice found on an official website. Open the notice to verify details.",
          url: link.url,
          sourceDomain: source.domain,
          sourcePage: source.url,
          documentType: isPdf ? "PDF" : "Webpage",
          ...details,
          applicationStatus: getApplicationStatus(details),
          discoveredAt: new Date().toISOString()
        };

        if (!jobsByUrl.has(link.url)) {
          added++;
        }

        jobsByUrl.set(link.url, job);
      }
    }

    const jobs = deduplicate(
      Array.from(jobsByUrl.values())
    );

    jobs.sort((a, b) =>
      new Date(b.discoveredAt || 0) -
      new Date(a.discoveredAt || 0)
    );

    saveJobs(jobs);

    const status = {
      checked,
      failed,
      added,
      pdfsRead,
      total: jobs.length,
      lastChecked: new Date().toISOString()
    };

    saveStatus(status);

    console.log("Discovery completed:", status);

    return status;

  } catch (error) {
    console.error("Discovery error:", error);

    return {
      error: error.message,
      checked,
      failed,
      added,
      pdfsRead,
      total: jobsByUrl.size
    };

  } finally {
    refreshRunning = false;
  }
}

app.get("/api/jobs", (req, res) => {
  const jobs = loadJobs();
  const status = loadStatus();

  res.json({
    jobs,
    total: jobs.length,
    configured: true,
    searchProvider: "Direct official website monitoring with PDF extraction",
    monitoring: status,
    lastChecked: status.lastChecked
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    searchProvider: "Official website monitoring with PDF extraction",
    schedule: process.env.UPDATE_CRON || "0 */6 * * *",
    monitoring: loadStatus()
  });
});

app.post("/api/refresh", async (req, res) => {
  if (refreshRunning) {
    return res.status(409).json({
      success: false,
      message: "A refresh is already running."
    });
  }

  const result = await discoverJobs();

  res.json({
    success: !result.error,
    ...result
  });
});

const schedule = process.env.UPDATE_CRON || "0 */6 * * *";

cron.schedule(
  cron.validate(schedule) ? schedule : "0 */6 * * *",
  () => {
    console.log("Scheduled discovery started");
    discoverJobs();
  }
);

app.listen(PORT, () => {
  console.log(`Axom Careers running on port ${PORT}`);
  discoverJobs();
});
