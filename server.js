
require("dotenv").config();

const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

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

// Official Assam recruitment-related websites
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

// Strong recruitment-related words and phrases
const recruitmentWords = [
  "recruitment",
  "advertisement for",
  "advertisement no",
  "recruitment notification",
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
  "special recruitment drive",
  "appointment to the post",
  "selection for the post",
  "recruitment of",
  "direct recruitment",
  "online application"
];

// Exclude notices that are generally not job openings
const excludedWords = [
  "transfer",
  "medical board",
  "medical verification",
  "answer key",
  "admit card",
  "result",
  "results",
  "merit list",
  "selected candidates",
  "job chart",
  "responsibilities",
  "syllabus",
  "corrigendum",
  "seniority list",
  "tender",
  "quotation",
  "election",
  "training",
  "workshop",
  "meeting",
  "holiday",
  "calendar",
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
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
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

function isRecruitmentLink(title, url) {
  const text = `${title} ${url}`.toLowerCase();

  // Reject irrelevant notices
  if (excludedWords.some(word => text.includes(word))) {
    return false;
  }

  // Require a meaningful title
  if (!title || title.length < 8) {
    return false;
  }

  // Reject links containing only Assamese/Bengali script and spaces
  if (/^[\u0980-\u09FF\s]+$/.test(title)) {
    return false;
  }

  // Accept only strong recruitment-related indicators
  return recruitmentWords.some(word => text.includes(word));
}

async function fetchPage(url) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(18000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AxomCareersBot/1.0)",
        "Accept": "text/html,application/xhtml+xml"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const contentType = response.headers.get("content-type") || "";

    if (!contentType.includes("text/html")) {
      return null;
    }

    return await response.text();
  } catch (error) {
    console.log(`Fetch failed: ${url} - ${error.message}`);
    return null;
  }
}

function getLinks(html, baseUrl, allowedDomain) {
  const links = [];
  const anchorRegex = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = anchorRegex.exec(html)) !== null) {
    const href = match[1].trim();
    const title = cleanText(match[2]);

    if (!href || !title) continue;

    try {
      const absoluteUrl = new URL(href, baseUrl).href;

      if (!["http:", "https:"].includes(new URL(absoluteUrl).protocol)) {
        continue;
      }

      if (!isAllowedHost(absoluteUrl, allowedDomain)) {
        continue;
      }

      links.push({
        title,
        url: absoluteUrl
      });
    } catch {
      continue;
    }
  }

  return links;
}

function makeJobId(url) {
  return crypto
    .createHash("sha256")
    .update(url)
    .digest("hex")
    .slice(0, 20);
}

function loadJobs() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      return Array.isArray(data) ? data : [];
    }
  } catch (error) {
    console.log("Could not read jobs file:", error.message);
  }

  return [];
}

function saveJobs(jobs) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(jobs, null, 2));
}

function saveStatus(status) {
  fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2));
}

function loadStatus() {
  try {
    if (fs.existsSync(STATUS_FILE)) {
      return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
    }
  } catch (error) {
    console.log("Could not read status file:", error.message);
  }

  return {
    checked: 0,
    failed: 0,
    added: 0,
    total: 0,
    lastChecked: null
  };
}

let refreshRunning = false;

async function discoverJobs() {
  if (refreshRunning) {
    return {
      message: "A refresh is already running."
    };
  }

  refreshRunning = true;

  const existingJobs = loadJobs();
  const jobsByUrl = new Map(
    existingJobs.map(job => [job.url, job])
  );

  let checked = 0;
  let failed = 0;
  let added = 0;

  try {
    for (const source of sources) {
      console.log(`Checking: ${source.name}`);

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

      // Find relevant recruitment pages linked from the main page
      const pagesToCheck = new Map();

      for (const link of mainLinks) {
        const text = `${link.title} ${link.url}`.toLowerCase();

        if (
          /recruitment|career|vacanc|advertisement|notification|employment/.test(text) &&
          !excludedWords.some(word => text.includes(word))
        ) {
          pagesToCheck.set(link.url, link);
        }
      }

      // Check the main page and a limited number of relevant subpages
      const allLinks = [...mainLinks];

      const selectedPages = Array.from(pagesToCheck.values()).slice(0, 5);

      for (const page of selectedPages) {
        const pageHtml = await fetchPage(page.url);

        if (!pageHtml) {
          continue;
        }

        checked++;

        const subLinks = getLinks(
          pageHtml,
          page.url,
          source.domain
        );

        allLinks.push(...subLinks);

        // Also consider the recruitment page itself
        allLinks.push(page);
      }

      for (const link of allLinks) {
        if (!isRecruitmentLink(link.title, link.url)) {
          continue;
        }

        const job = {
          id: makeJobId(link.url),
          title: link.title,
          organisation: source.name,
          description:
            "Recruitment-related notice discovered on the official website. Open the original notice to check post details, eligibility, salary and application dates.",
          url: link.url,
          sourceDomain: source.domain,
          sourcePage: source.url,
          discoveredAt: new Date().toISOString()
        };

        if (!jobsByUrl.has(link.url)) {
          jobsByUrl.set(link.url, job);
          added++;
        } else {
          // Keep the unique ID stable and update the notice details
          jobsByUrl.set(link.url, {
            ...jobsByUrl.get(link.url),
            title: link.title,
            organisation: source.name
          });
        }
      }
    }

    const jobs = Array.from(jobsByUrl.values());

    // Newest discovered links first
    jobs.sort((a, b) =>
      new Date(b.discoveredAt || 0) -
      new Date(a.discoveredAt || 0)
    );

    saveJobs(jobs);

    const status = {
      checked,
      failed,
      added,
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
      total: jobsByUrl.size
    };

  } finally {
    refreshRunning = false;
  }
}

// Get all discovered job notices
app.get("/api/jobs", (req, res) => {
  const jobs = loadJobs();
  const status = loadStatus();

  res.json({
    jobs,
    total: jobs.length,
    configured: true,
    searchProvider: "Direct official website monitoring",
    monitoring: status,
    lastChecked: status.lastChecked
  });
});

// Health check
app.get("/api/health", (req, res) => {
  const status = loadStatus();

  res.json({
    ok: true,
    searchConfigured: true,
    searchProvider: "Direct official website monitoring",
    schedule: process.env.UPDATE_CRON || "0 */6 * * *",
    monitoring: status
  });
});

// Manually refresh official websites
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

// Start scheduled monitoring
const schedule = process.env.UPDATE_CRON || "0 */6 * * *";

if (cron.validate(schedule)) {
  cron.schedule(schedule, () => {
    console.log("Starting scheduled job discovery...");
    discoverJobs();
  });
} else {
  console.log("Invalid UPDATE_CRON schedule. Using six-hour schedule.");

  cron.schedule("0 */6 * * *", () => {
    discoverJobs();
  });
}

// Start server
app.listen(PORT, () => {
  console.log(`Axom Careers server running on port ${PORT}`);

  // Run discovery when the server starts
  discoverJobs();
});
