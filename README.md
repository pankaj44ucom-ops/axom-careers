# Axom Careers — automatic job discovery starter

This project adds scheduled web discovery to the Axom Careers website.

## What it does
- Searches selected Assam state recruitment domains, central-government recruitment domains and employer-owned private-sector career sites using the Brave Search API.
- Also runs a broad Assam/Guwahati private-sector discovery search; these results are explicitly marked as unverified leads.
- Runs at startup and every 6 hours by default.
- Deduplicates results by URL and stores them in `data/jobs.json`.
- Shows result title, snippet, source domain and a direct link to the source.
- Supports a manual "Check now" refresh from the website.

## Important limitation
Search results are discovery leads, not verified vacancy records. A search snippet cannot reliably establish the complete eligibility, age limit, salary, vacancy count or last date. Visitors are directed to the original source and warned to verify the complete notice. For a trusted public portal, add an administrator review workflow before displaying structured vacancy details as confirmed facts.

## Setup
1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Get a Brave Search API key from https://brave.com/search/api/ and set `BRAVE_SEARCH_API_KEY` in `.env`.
4. Run:
   ```bash
   npm install
   npm start
   ```
5. Open `http://localhost:3000`.

## Schedule
Default: every 6 hours (`0 */6 * * *`). Change `UPDATE_CRON` in `.env` to another cron expression. The server must remain running for scheduled searches to execute.

## Deployment
Deploy this as a Node.js web service on a host that supports a persistent process and writable storage. Add the API key as a secret environment variable. A static-only host (for example, a plain HTML upload) cannot run the scheduled search backend.

## Sources
The initial source list is in `server.js` (`officialDomains`). It includes selected Assam state bodies, central recruitment sources and employer-owned career sites. Review and maintain it. The broad private-sector query can surface third-party pages, so treat those as leads only and verify the vacancy on the employer's own careers website before publishing it as genuine.

## Data
Search results are saved to `data/jobs.json` at runtime. Back up this file or replace the JSON store with a database for production use.
