require("dotenv").config();
const { sentryConfigured } = require("./sentry-init");
const Sentry = require("@sentry/node");
const { App } = require("@slack/bolt");
const axios = require("axios");
const qs = require("qs");
const { initDb, getTokens, saveTokens, logAuditEntry } = require("./db");
const logger = require("./logger");
const {
  RISK_CATEGORIES,
  normalizeNullableText,
  isRiskPointsAvailable,
  buildCarrierEntity,
  buildFlexpaneMetadata,
} = require("./work-objects");

// Configurable API URL (default to production)
const CARRIER_API_URL =
  process.env.CARRIER_API_URL || "https://api.mycarrierpackets.com";

// Environment variables
let BEARER_TOKEN = process.env.BEARER_TOKEN;
let REFRESH_TOKEN = process.env.REFRESH_TOKEN;
const TOKEN_ENDPOINT_URL = process.env.TOKEN_ENDPOINT_URL;
const CLIENT_ID = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN;

// Verify required environment variables
if (!BEARER_TOKEN) {
  logger.error("BEARER_TOKEN environment variable is required");
  process.exit(1);
}
if (!REFRESH_TOKEN) {
  logger.error("REFRESH_TOKEN environment variable is required");
  process.exit(1);
}
if (!TOKEN_ENDPOINT_URL) {
  logger.error("TOKEN_ENDPOINT_URL environment variable is required");
  process.exit(1);
}
if (!CLIENT_ID) {
  logger.error("CLIENT_ID environment variable is required");
  process.exit(1);
}
if (!CLIENT_SECRET) {
  logger.error("CLIENT_SECRET environment variable is required");
  process.exit(1);
}
if (!SLACK_SIGNING_SECRET) {
  logger.error("SLACK_SIGNING_SECRET environment variable is required");
  process.exit(1);
}
if (!SLACK_BOT_TOKEN) {
  logger.error("SLACK_BOT_TOKEN environment variable is required");
  process.exit(1);
}
if (!SLACK_APP_TOKEN) {
  logger.error("SLACK_APP_TOKEN environment variable is required");
  process.exit(1);
}

// Track database availability for health checks
let dbAvailable = false;
const VIN_PAGE_SIZE = 10;

const slackApp = new App({
  token: SLACK_BOT_TOKEN,
  signingSecret: SLACK_SIGNING_SECRET,
  appToken: SLACK_APP_TOKEN,
  socketMode: true,
  customRoutes: [
    {
      path: "/health",
      method: ["GET"],
      handler: (req, res) => {
        const health = {
          status: "ok",
          timestamp: new Date().toISOString(),
          socketMode: true,
          database: dbAvailable ? "connected" : "unavailable",
          sentry: sentryConfigured() ? "ok" : "unconfigured",
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(health));
      },
    },
  ],
  installerOptions: {
    port: 3001,
  },
});

// Load tokens from database on startup
async function loadTokens() {
  try {
    await initDb();
    const dbTokens = await getTokens();
    if (dbTokens) {
      logger.info("Loaded tokens from database");
      BEARER_TOKEN = dbTokens.bearerToken;
      REFRESH_TOKEN = dbTokens.refreshToken;
    } else {
      // First run - save env tokens to database
      logger.info("No tokens in database, saving from environment");
      await saveTokens(BEARER_TOKEN, REFRESH_TOKEN);
    }
    dbAvailable = true;
  } catch (error) {
    logger.error({ err: error }, "Error loading tokens from database");
    logger.warn("Falling back to environment variables");
    dbAvailable = false;
  }
}

// Redact email for logging — preserves first char and domain for debugging
function redactEmail(email) {
  if (!email || typeof email !== "string") return "[no-email]";
  const parts = email.split("@");
  if (parts.length !== 2) return "[invalid-email]";
  return `${parts[0][0]}***@${parts[1]}`;
}

function getRiskLevelEmoji(points) {
  if (points >= 0 && points <= 124) {
    return "🟢";
  } else if (points >= 125 && points <= 249) {
    return "🟡";
  } else if (points >= 250 && points <= 999) {
    return "🟠";
  } else {
    return "🔴";
  }
}

function getRiskLevel(points) {
  if (points >= 0 && points <= 124) {
    return "Low";
  } else if (points >= 125 && points <= 249) {
    return "Medium";
  } else if (points >= 250 && points <= 999) {
    return "Review Required";
  } else {
    return "Fail";
  }
}

// Formats an overall/category risk score for display, or a clear
// "data unavailable" notice when the score is missing.
function formatRiskLevel(points) {
  if (!isRiskPointsAvailable(points)) {
    return "⚠️ Risk data unavailable";
  }
  const pts = Number(points);
  return `${getRiskLevelEmoji(pts)} ${getRiskLevel(pts)} (${pts} pts)`;
}

// Normalize a user-entered MC number from a Slack command.
// Strips a leading "MC" token along with any common separators
// (space, hyphen, hash, colon, period) so forms like "MC-1590727",
// "MC 1590727", and "MC#1590727" all reduce to bare digits.
function normalizeMcInput(text) {
  return String(text ?? "")
    .trim()
    .replace(/^mc[\s#:.-]*/i, "");
}

function sanitizeHrefForSlack(url) {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  if (/^tel:/i.test(trimmed)) {
    const rest = trimmed.slice(4);
    const hasPlus = rest.trimStart().startsWith("+");
    const digits = rest.replace(/\D/g, "");
    return `tel:${hasPlus ? "+" : ""}${digits}`;
  }
  return trimmed;
}

function formatSlackLinks(text) {
  const input = normalizeNullableText(text, "");
  if (!input) return "";
  const withSlackLinks = input.replace(
    /<a\s+[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi,
    (_match, url, label) => `<${sanitizeHrefForSlack(url)}|${label}>`,
  );
  return withSlackLinks.replace(/<([^>\s]+)([^>]*)>/g, (match, token) => {
    const lower = token.toLowerCase();
    if (
      lower.startsWith("http") ||
      lower.startsWith("mailto:") ||
      lower.startsWith("tel:") ||
      lower.startsWith("@") ||
      lower.startsWith("#") ||
      lower.startsWith("!")
    ) {
      return match;
    }
    return "";
  });
}

function formatInfractionLine(infraction) {
  const ruleText = normalizeNullableText(
    infraction?.RuleText,
    "Unknown infraction",
  );
  const output = formatSlackLinks(infraction?.RuleOutput);
  const points = infraction?.Points ?? "N/A";
  if (output) {
    return `- ${ruleText}: ${output} (${points} pts)`;
  }
  return `- ${ruleText} (${points} pts)`;
}

function chunkLines(lines, maxLines = 5, maxChars = 1800) {
  const chunks = [];
  let current = [];
  let currentLength = 0;

  lines.forEach((line) => {
    const lineText = String(line);
    const lineLength = lineText.length + (current.length > 0 ? 1 : 0);
    const exceedsChars = currentLength + lineLength > maxChars;
    const exceedsLines = current.length >= maxLines;

    if (current.length > 0 && (exceedsChars || exceedsLines)) {
      chunks.push(current);
      current = [];
      currentLength = 0;
    }

    current.push(lineText);
    currentLength += lineText.length + (current.length > 1 ? 1 : 0);
  });

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

// In-memory wizard state storage, keyed by wizardId from generateWizardId()
const wizardState = new Map();

// Recent carrier lookups keyed by MC: { data, incidents?, broadcast?, expiresAt }.
// Feeds the Work Object flexpane and card actions without refetching.
const CARRIER_CACHE_TTL_MS = 60 * 60 * 1000;
const carrierCache = new Map();

function getCachedCarrier(mcNumber) {
  const key = String(mcNumber);
  const entry = carrierCache.get(key);
  if (entry && entry.expiresAt <= Date.now()) {
    carrierCache.delete(key);
    return null;
  }
  return entry || null;
}

function cacheCarrier(mcNumber, fields) {
  const now = Date.now();
  // Sweep expired entries on write so the map stays bounded without a timer.
  for (const [k, e] of carrierCache) {
    if (e.expiresAt <= now) carrierCache.delete(k);
  }
  const key = String(mcNumber);
  const entry = {
    ...getCachedCarrier(key),
    ...fields,
    expiresAt: Date.now() + CARRIER_CACHE_TTL_MS,
  };
  carrierCache.set(key, entry);
  return entry;
}

// API call function with token refresh
async function apiCall(endpoint, params = {}, method = "POST") {
  let attempt = 0;
  const maxAttempts = 2;

  while (attempt < maxAttempts) {
    try {
      const config = {
        method,
        url: `${CARRIER_API_URL}${endpoint}`,
        headers: {
          Authorization: `Bearer ${BEARER_TOKEN}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      };

      // MyCarrierPackets API expects all parameters as query strings
      config.params = params;

      const logParams = params.carrierEmail
        ? { ...params, carrierEmail: redactEmail(params.carrierEmail) }
        : params;
      logger.info(
        { endpoint, params: logParams, attempt: attempt + 1 },
        "Making API call",
      );
      const response = await axios(config);
      return { success: true, data: response.data };
    } catch (error) {
      if (error.response?.status === 401 && attempt < maxAttempts - 1) {
        logger.warn({ endpoint }, "Token expired, attempting refresh");
        const refreshed = await refreshAccessToken();
        if (refreshed.success) {
          attempt++;
          continue;
        }
      }
      logger.error(
        { err: error, endpoint, responseData: error.response?.data },
        "API call failed",
      );
      // 404s are expected for invalid DOT numbers — don't page Sentry on them
      if (error.response?.status !== 404) {
        const safeResponse = {
          status: error.response?.status,
          code: error.response?.data?.code,
          message: error.response?.data?.message,
        };
        Sentry.captureException(error, {
          tags: { endpoint, status: error.response?.status },
          extra: { response: safeResponse },
        });
      }
      return {
        success: false,
        error: error.response?.status === 404 ? "not_found" : "api_error",
        message: error.response?.data?.message || error.message,
      };
    }
  }
  return {
    success: false,
    error: "max_retries",
    message: "Max retries reached",
  };
}

// Fetch carrier data by calling GetCarrierData + GetCarrierRiskAssessment in parallel
async function fetchCarrierData(mcNumber) {
  const [profileResult, riskResult] = await Promise.all([
    apiCall("/api/v1/Carrier/GetCarrierData", { DocketNumber: mcNumber }),
    apiCall("/api/v1/Carrier/GetCarrierRiskAssessment", {
      docketNumber: mcNumber,
    }),
  ]);

  // If both failed, return error
  if (!profileResult.success && !riskResult.success) {
    return profileResult; // Return first error
  }

  // Merge the data
  const profile = profileResult.success
    ? profileResult.data?.AssureAdvantage?.[0]?.CarrierDetails
    : null;
  const riskData = riskResult.success
    ? Array.isArray(riskResult.data)
      ? riskResult.data[0]
      : riskResult.data
    : null;

  // Build merged carrier object
  const merged = {
    // From GetCarrierData profile
    CompanyName: profile?.Identity?.legalName || "Unknown Carrier",
    DBAName: profile?.Identity?.dbaName || null,
    DotNumber: profile?.dotNumber?.Value || riskData?.DOTNumber || "N/A",
    DocketNumber: profile?.docketNumber || riskData?.DocketNumber || mcNumber,
    TrucksTotal: profile?.Equipment?.trucksTotal ?? "N/A",
    DriversTotal: profile?.Drivers?.driversTotal ?? "N/A",
    PowerUnits: profile?.Equipment?.totalPower ?? "N/A",
    Phone: profile?.Identity?.businessPhone || "N/A",
    City: profile?.Identity?.businessCity || "N/A",
    State: profile?.Identity?.businessState || "N/A",
    AuthorityStatus: profile?.Authority?.commonAuthority || "N/A",
    AuthGrantDate: profile?.Authority?.authGrantDate || "N/A",
    IsBlocked: profile?.isBlocked || riskData?.IsBlocked || false,
    IsMonitored: profile?.isMonitored || false,
    FreightValidateStatus: riskData?.FreightValidateStatus || null,
    // From GetCarrierRiskAssessment
    RiskAssessmentDetails: riskData?.RiskAssessmentDetails || null,
    // Raw data for later steps
    _profile: profile,
    _riskData: riskData,
  };

  return { success: true, data: merged };
}

// Fetch carrier incident reports
async function fetchCarrierIncidentReports(mcNumber) {
  return apiCall("/api/v1/Carrier/GetCarrierIncidentReports", {
    docketNumber: mcNumber,
  });
}

// Fetch carrier VIN verifications
async function fetchCarrierVINVerifications(mcNumber) {
  return apiCall("/api/v1/Carrier/GetCarrierVINVerifications", {
    docketNumber: mcNumber,
  });
}

// Fetch carrier contacts
async function fetchCarrierContacts(mcNumber) {
  return apiCall("/api/v1/Carrier/GetCarrierContacts", {
    docketNumber: mcNumber,
  });
}

// Send Intellivite invitation
async function sendIntellivite(mcNumber, email) {
  return apiCall("/api/v1/Carrier/EmailPacketInvitation", {
    docketNumber: mcNumber,
    carrierEmail: email,
  });
}

// Generate unique wizard session ID
function generateWizardId() {
  return `wiz_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

// wizardId (optional) lets closing the loading modal also drop that session.
function buildLoadingView(mcNumber, channelId = null, wizardId) {
  return {
    type: "modal",
    callback_id: "carrier_wizard_loading",
    notify_on_close: true,
    private_metadata: JSON.stringify({ mcNumber, channelId, wizardId }),
    title: { type: "plain_text", text: "Carrier Assessment", emoji: true },
    close: { type: "plain_text", text: "Cancel", emoji: true },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `:hourglass_flowing_sand: Loading carrier data for MC${mcNumber}...`,
        },
      },
    ],
  };
}

function buildErrorView(
  titleText = "Session expired",
  message = "Session expired. Please start a new assessment.",
) {
  return {
    type: "modal",
    callback_id: "carrier_wizard",
    title: { type: "plain_text", text: titleText, emoji: true },
    close: { type: "plain_text", text: "Close", emoji: true },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: message,
        },
      },
    ],
  };
}

// Build Block Kit blocks for channel broadcast when assessment starts
function buildChannelAssessmentBlocks(carrierData, mcNumber, userId) {
  const data = Array.isArray(carrierData) ? carrierData[0] : carrierData;
  const risk = data.RiskAssessmentDetails || {};
  const companyName = normalizeNullableText(
    data.CompanyName,
    "Unknown Carrier",
  );
  const dotNumber = normalizeNullableText(data.DotNumber, "N/A");
  const docketNumber = normalizeNullableText(data.DocketNumber, "N/A");
  const trucksTotal = normalizeNullableText(data.TrucksTotal, "N/A");
  const driversTotal = normalizeNullableText(data.DriversTotal, "N/A");

  const riskAvailable = isRiskPointsAvailable(risk.TotalPoints);
  const totalPoints = riskAvailable ? Number(risk.TotalPoints) : null;
  const overallText = riskAvailable
    ? `${getRiskLevelEmoji(totalPoints)} *Risk Assessment: ${getRiskLevel(totalPoints)}* (${totalPoints} pts)`
    : "⚠️ *Risk Assessment: Data unavailable*";

  const categories = ["Authority", "Insurance", "Operation", "Safety", "Other"];
  const categoryLine = categories
    .filter((cat) => risk[cat])
    .map((cat) => {
      const pts = risk[cat].TotalPoints || 0;
      return `${cat} ${getRiskLevelEmoji(pts)} ${pts}`;
    })
    .join("  ·  ");

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<@${userId}> is reviewing *${companyName}*`,
      },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*MC:* ${docketNumber}` },
        { type: "mrkdwn", text: `*DOT:* ${dotNumber}` },
        { type: "mrkdwn", text: `*Trucks:* ${trucksTotal}` },
        { type: "mrkdwn", text: `*Drivers:* ${driversTotal}` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: overallText,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: categoryLine || "No risk data available",
        },
      ],
    },
  ];
}

// Tag colors nearest the getRiskLevelEmoji() dots.
const RISK_TAG_COLORS = {
  Low: "green",
  Medium: "yellow",
  "Review Required": "orange",
  Fail: "red",
};
const RISK_ALERT_LEVELS = {
  Low: "success",
  Medium: "success",
  "Review Required": "warning",
  Fail: "error",
};
const INCIDENT_PAGE_SIZE = 5;

function buildHeaderBlock(text) {
  return {
    type: "header",
    text: { type: "plain_text", text: text.slice(0, 150), emoji: true },
  };
}

// Wizard navigation in one order on every step: [Back] [Decline] [Next].
function buildNavBlocks(companyName, { back = true, next = true } = {}) {
  const elements = [];
  if (back) {
    elements.push({
      type: "button",
      text: { type: "plain_text", text: "← Back", emoji: true },
      action_id: "wizard_back",
    });
  }
  elements.push({
    type: "button",
    text: { type: "plain_text", text: "Decline", emoji: true },
    action_id: "wizard_decline",
    style: "danger",
    confirm: {
      title: { type: "plain_text", text: "Decline carrier?" },
      text: {
        type: "plain_text",
        text: `Decline ${companyName.slice(0, 200)}? This posts to the channel.`,
      },
      confirm: { type: "plain_text", text: "Decline" },
      deny: { type: "plain_text", text: "Cancel" },
      style: "danger",
    },
  });
  if (next) {
    elements.push({
      type: "button",
      text: { type: "plain_text", text: "Next →", emoji: true },
      action_id: "wizard_next",
      style: "primary",
    });
  }
  return [{ type: "divider" }, { type: "actions", elements }];
}

// Build Step 1: Assessment Overview modal
function buildStep1View(carrierData, mcNumber, channelId, wizardId = null) {
  const data = Array.isArray(carrierData) ? carrierData[0] : carrierData;
  const risk = data.RiskAssessmentDetails || {};
  const companyName = normalizeNullableText(
    data.CompanyName,
    "Unknown Carrier",
  );
  const dbaName = normalizeNullableText(data.DBAName, "");
  const dotNumber = normalizeNullableText(data.DotNumber, "N/A");
  const docketNumber = normalizeNullableText(data.DocketNumber, "N/A");
  const trucksTotal = normalizeNullableText(data.TrucksTotal, "N/A");
  const driversTotal = normalizeNullableText(data.DriversTotal, "N/A");
  const city = normalizeNullableText(data.City, "N/A");
  const state = normalizeNullableText(data.State, "N/A");
  const authorityStatus = normalizeNullableText(data.AuthorityStatus, "N/A");

  // First call creates the session; later calls (Back) reuse it.
  const wId = wizardId || generateWizardId();
  if (!wizardState.has(wId)) {
    wizardState.set(wId, { carrierData: data, mcNumber, channelId });
  }

  const facts = [
    ["MC", docketNumber],
    ["DOT", dotNumber],
    ["Authority", authorityStatus],
    ["Trucks", trucksTotal],
    ["Drivers", driversTotal],
    ["Location", `${city}, ${state}`],
  ].map(([label, value]) => ({ type: "mrkdwn", text: `*${label}:*\n${value}` }));

  const riskAvailable = isRiskPointsAvailable(risk.TotalPoints);
  const blocks = [buildHeaderBlock(companyName)];
  if (dbaName) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `DBA: ${dbaName}` }],
    });
  }
  blocks.push(
    {
      type: "alert",
      level: riskAvailable
        ? RISK_ALERT_LEVELS[getRiskLevel(Number(risk.TotalPoints))]
        : "info",
      text: {
        type: "mrkdwn",
        text: `*Overall Risk Assessment:* ${formatRiskLevel(risk.TotalPoints)}`,
      },
    },
    {
      type: "layout",
      label: "Carrier details",
      rows: [0, 3].map((i) => ({
        items: facts
          .slice(i, i + 3)
          .map((text) => ({ block: { type: "section", text } })),
      })),
      // Clients that can't render layout blocks show this fields section.
      fallback: [{ type: "section", fields: facts }],
    },
    { type: "divider" },
  );

  // Risk categories - level per category as a colored tag (details in Step 2)
  const categoryElements = RISK_CATEGORIES.filter(
    (category) => risk[category],
  ).flatMap((category, i) => {
    const categoryData = risk[category];
    const available = isRiskPointsAvailable(categoryData.TotalPoints);
    const pts = Number(categoryData.TotalPoints);
    const infractionCount = categoryData.Infractions?.length || 0;
    return [
      ...(i > 0 ? [{ type: "text", text: "\n" }] : []),
      { type: "text", text: `${category}: `, style: { bold: true } },
      {
        type: "tag",
        text: available ? `${getRiskLevel(pts)} (${pts} pts)` : "Unavailable",
        color: available ? RISK_TAG_COLORS[getRiskLevel(pts)] : "gray",
      },
      ...(infractionCount > 0
        ? [
            {
              type: "text",
              text: ` ${infractionCount} infraction${infractionCount === 1 ? "" : "s"}`,
            },
          ]
        : []),
    ];
  });

  if (categoryElements.length > 0) {
    blocks.push({
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: categoryElements }],
    });
  } else {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "No risk data available",
      },
    });
  }

  // MyCarrierProtect section if applicable
  if (data.IsBlocked || data.FreightValidateStatus === "Review Recommended") {
    blocks.push({ type: "divider" });
    const mcpWarnings = [];
    if (data.IsBlocked) {
      mcpWarnings.push("Blocked by 3+ companies");
    }
    if (data.FreightValidateStatus === "Review Recommended") {
      mcpWarnings.push("FreightValidate: Review Recommended");
    }
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*MyCarrierProtect:* ${getRiskLevelEmoji(1000)} Review Required\n${mcpWarnings.map((w) => `  - ${w}`).join("\n")}`,
      },
    });
  }

  blocks.push(...buildNavBlocks(companyName, { back: false }));

  return {
    type: "modal",
    callback_id: "carrier_wizard",
    notify_on_close: true,
    private_metadata: JSON.stringify({ wizardId: wId, step: 1 }),
    title: { type: "plain_text", text: "Carrier Assessment", emoji: true },
    blocks,
  };
}

// Build Step 2: Detailed Risk Information modal
function buildStep2View(wizardId, incidentReports, options = {}) {
  const state = wizardState.get(wizardId);
  if (!state) {
    return buildErrorView("Risk Details");
  }
  if (!incidentReports) {
    incidentReports = state.incidentReports || [];
  }
  const { carrierData } = state;
  const risk = carrierData.RiskAssessmentDetails || {};
  const companyName = normalizeNullableText(
    carrierData.CompanyName,
    "Unknown Carrier",
  );

  const incidentCount = incidentReports.length;
  const totalPages = Math.max(1, Math.ceil(incidentCount / INCIDENT_PAGE_SIZE));
  const requestedPage = options.incidentPage ?? state.incidentPage ?? 1;
  const incidentPage = Math.min(Math.max(requestedPage, 1), totalPages);
  state.incidentPage = incidentPage;

  const blocks = [buildHeaderBlock(companyName), { type: "divider" }];

  if (options.loadError) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: ":warning: *Some data could not be loaded. Results may be incomplete.*",
      },
    });
  }

  // Incident reports section
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text:
        totalPages > 1
          ? `*Incident Reports:* ${incidentCount} total (Page ${incidentPage}/${totalPages})`
          : "*Incident Reports:*",
    },
  });

  if (incidentCount > 0) {
    const start = (incidentPage - 1) * INCIDENT_PAGE_SIZE;
    incidentReports.slice(start, start + INCIDENT_PAGE_SIZE).forEach((report) => {
      const incidentType = normalizeNullableText(
        report.IncidentType || report.Type,
        "Incident",
      );
      const incidentDetails = normalizeNullableText(
        report.Description || report.Details,
        "No details",
      );
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `- ${incidentType}: ${incidentDetails}`,
          },
        ],
      });
    });
    if (totalPages > 1) {
      const pagerElements = [];
      if (incidentPage > 1) {
        pagerElements.push({
          type: "button",
          text: { type: "plain_text", text: "‹ Prev 5", emoji: true },
          action_id: "wizard_incidents_prev",
        });
      }
      if (incidentPage < totalPages) {
        pagerElements.push({
          type: "button",
          text: { type: "plain_text", text: "Next 5 ›", emoji: true },
          action_id: "wizard_incidents_next",
        });
      }
      blocks.push({
        type: "actions",
        block_id: "incident_pagination",
        elements: pagerElements,
      });
    }
  } else {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "No incident reports found." }],
    });
  }

  blocks.push({ type: "divider" });

  // Detailed infractions by category
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: "*All Infractions by Category:*" },
  });

  const categories = ["Authority", "Insurance", "Operation", "Safety", "Other"];
  categories.forEach((category) => {
    const categoryData = risk[category];
    if (categoryData?.Infractions?.length > 0) {
      const infractionLines =
        categoryData.Infractions.map(formatInfractionLine).filter(Boolean);
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${category}:*`,
        },
      });
      chunkLines(infractionLines).forEach((chunk) => {
        blocks.push({
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: chunk.join("\n"),
            },
          ],
        });
      });
    }
  });

  blocks.push(...buildNavBlocks(companyName));

  return {
    type: "modal",
    callback_id: "carrier_wizard",
    notify_on_close: true,
    private_metadata: JSON.stringify({ wizardId, step: 2, incidentPage }),
    title: { type: "plain_text", text: "Risk Details", emoji: true },
    blocks,
  };
}

// Build Step 3: Vehicle Information modal
function buildStep3View(wizardId, options = {}) {
  const state = wizardState.get(wizardId);
  if (!state) {
    return buildErrorView("Vehicles");
  }
  const { carrierData } = state;
  const companyName = normalizeNullableText(
    carrierData.CompanyName,
    "Unknown Carrier",
  );
  const vinVerifications =
    options.vinVerifications || state.vinVerifications || [];
  const pageSize = options.pageSize ?? state.vinPageSize ?? VIN_PAGE_SIZE;
  const totalCount = vinVerifications.length;
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0;
  const requestedPage = options.page ?? state.vinPage ?? 0;
  const page =
    totalPages > 0 ? Math.min(Math.max(requestedPage, 0), totalPages - 1) : 0;

  state.vinPage = page;
  state.vinPageSize = pageSize;

  const blocks = [buildHeaderBlock(companyName), { type: "divider" }];

  if (options.loadError) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: ":warning: *Some data could not be loaded. Results may be incomplete.*",
      },
    });
  }

  if (vinVerifications && vinVerifications.length > 0) {
    const pageLabel = totalPages > 1 ? ` (Page ${page + 1}/${totalPages})` : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Verified Vehicles:* ${vinVerifications.length} total${pageLabel}`,
      },
    });

    const startIndex = page * pageSize;
    const pageItems = vinVerifications.slice(startIndex, startIndex + pageSize);
    pageItems.forEach((vin) => {
      const status = normalizeNullableText(
        vin.VINVerificationStatus?.Description,
        "Unknown",
      );
      const vinValue = normalizeNullableText(vin.VIN, "N/A");
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `VIN: \`${vinValue}\` | Status: ${status}`,
          },
        ],
      });
    });

    if (totalPages > 1) {
      const paginationElements = [];
      if (page > 0) {
        paginationElements.push({
          type: "button",
          text: { type: "plain_text", text: `‹ Prev ${pageSize}`, emoji: true },
          action_id: "wizard_vins_prev",
        });
      }
      if (page < totalPages - 1) {
        paginationElements.push({
          type: "button",
          text: { type: "plain_text", text: `Next ${pageSize} ›`, emoji: true },
          action_id: "wizard_vins_next",
        });
      }
      if (paginationElements.length > 0) {
        blocks.push({
          type: "actions",
          block_id: "vin_pagination",
          elements: paginationElements,
        });
      }
    }
  } else {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "No verified vehicles found for this carrier.",
      },
    });
  }

  blocks.push(...buildNavBlocks(companyName));

  return {
    type: "modal",
    callback_id: "carrier_wizard",
    notify_on_close: true,
    private_metadata: JSON.stringify({
      wizardId,
      step: 3,
      vinPage: page,
      vinPageSize: pageSize,
    }),
    title: { type: "plain_text", text: "Vehicles", emoji: true },
    blocks,
  };
}

// Build Step 4: Contacts & Intellivite modal
function buildStep4View(wizardId, contacts, options = {}) {
  const state = wizardState.get(wizardId);
  if (!state) {
    return buildErrorView("Contacts");
  }
  // Kept so select_contact can rebuild this view without refetching.
  contacts = contacts || state.contacts || [];
  state.contacts = contacts;
  const { carrierData } = state;
  const companyName = normalizeNullableText(
    carrierData.CompanyName,
    "Unknown Carrier",
  );

  const blocks = [buildHeaderBlock(companyName), { type: "divider" }];

  if (options.loadError) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: ":warning: *Some data could not be loaded. Results may be incomplete.*",
      },
    });
  }

  // Contact selection - API returns FirstName, LastName, Email
  // Slack caps button values, so we store a short ID and resolve it back to
  // the full email from wizard state on selection. Storing the (possibly
  // long) email directly as the value would truncate it and send the invite
  // to the wrong address.
  const contactEmails = {};
  const contactNames = {};
  const contactCards = contacts
    .slice(0, 10)
    .filter((c) => normalizeNullableText(c.Email, ""))
    .map((contact, index) => {
      const firstName = normalizeNullableText(contact.FirstName, "");
      const lastName = normalizeNullableText(contact.LastName, "");
      const fullName = [firstName, lastName].filter(Boolean).join(" ");
      const fallbackName = normalizeNullableText(
        contact.Name || contact.ContactName,
        "Unknown",
      );
      const name = fullName || fallbackName;
      const email = normalizeNullableText(contact.Email, "");
      const role = normalizeNullableText(contact.Title || contact.Role, "");
      const optionId = `contact_${index}`;
      contactEmails[optionId] = email;
      contactNames[optionId] = name;
      const selected = optionId === options.selectedContactId;
      return {
        type: "card",
        block_id: `contact_card_${index}`,
        title: { type: "plain_text", text: name.slice(0, 150) },
        body: {
          type: "plain_text",
          text: [email, role].filter(Boolean).join(" · ").slice(0, 200),
        },
        actions: [
          {
            type: "button",
            text: { type: "plain_text", text: selected ? "Selected" : "Select" },
            action_id: "select_contact",
            value: optionId,
            ...(selected ? { style: "primary" } : {}),
          },
        ],
      };
    });
  // Persist the id→email/name maps (mutates the object held in wizardState).
  state.contactEmails = contactEmails;
  state.contactNames = contactNames;

  if (contactNames[options.selectedContactId]) {
    blocks.push({
      type: "alert",
      level: "info",
      text: {
        type: "plain_text",
        text: `Selected: ${contactNames[options.selectedContactId]}`.slice(0, 500),
      },
    });
  }

  if (contactCards.length > 0) {
    blocks.push(
      {
        type: "section",
        text: { type: "mrkdwn", text: "*Select a verified contact:*" },
      },
      ...contactCards,
    );
  } else {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: "No verified contacts with email found." },
    });
  }

  blocks.push({ type: "divider" });

  // Manual email input
  blocks.push({
    type: "input",
    // A new block_id after each contact selection makes Slack drop a typed email.
    block_id: state.emailInputVersion
      ? `manual_email_block_${state.emailInputVersion}`
      : "manual_email_block",
    element: {
      type: "plain_text_input",
      action_id: "manual_email_input",
      placeholder: { type: "plain_text", text: "contact@carrier.com" },
    },
    label: { type: "plain_text", text: "Or enter email manually:" },
    hint: {
      type: "plain_text",
      text: "MCP will verify phone number on their end.",
    },
    optional: true,
  });

  // Back (hidden when opened from the card) and Decline; Submit is the modal's submit
  blocks.push(...buildNavBlocks(companyName, { back: !state.fromCard, next: false }));

  return {
    type: "modal",
    callback_id: "carrier_wizard_step4",
    notify_on_close: true,
    submit: { type: "plain_text", text: "Send Intellivite" },
    close: { type: "plain_text", text: "Cancel" },
    private_metadata: JSON.stringify({ wizardId, step: 4 }),
    title: { type: "plain_text", text: "Send Invite", emoji: true },
    blocks,
  };
}

let refreshPromise = null;

async function refreshAccessToken() {
  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = _doRefreshAccessToken();
  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

// Applies a token-endpoint response: validates, updates in-memory state,
// and persists to the database (DB failure does not invalidate the refresh).
async function _applyTokenResponse(responseData, context) {
  const newAccessToken = responseData.access_token;
  const newRefreshToken = responseData.refresh_token;

  if (!newAccessToken) {
    throw new Error("access_token missing from token endpoint response");
  }

  BEARER_TOKEN = newAccessToken;

  let newRefreshIssued = false;
  if (newRefreshToken) {
    REFRESH_TOKEN = newRefreshToken;
    newRefreshIssued = true;
  }

  try {
    await saveTokens(BEARER_TOKEN, REFRESH_TOKEN);
  } catch (dbError) {
    logger.error(
      {
        err: dbError,
        context,
        tokenRefreshSucceeded: true,
        newRefreshIssued,
      },
      "Failed to persist tokens to database - in-memory tokens remain valid",
    );
  }

  return newRefreshIssued;
}

// Re-auth via password grant using CLIENT_ID/CLIENT_SECRET as username/password.
// MyCarrierPackets confirmed (per thoughts/shared/research/2025-12-30) these are
// account credentials, not OAuth2 client creds — used to bootstrap a fresh
// refresh_token when the current one is revoked/expired.
async function _passwordGrantReauth() {
  const data = qs.stringify({
    grant_type: "password",
    username: CLIENT_ID,
    password: CLIENT_SECRET,
  });

  const response = await axios.post(TOKEN_ENDPOINT_URL, data, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

  if (!response.data.refresh_token) {
    throw new Error("refresh_token missing from password grant response");
  }

  return _applyTokenResponse(response.data, "passwordGrantReauth");
}

async function _doRefreshAccessToken() {
  logger.info("Attempting to refresh access token...");
  try {
    const data = qs.stringify({
      grant_type: "refresh_token",
      refresh_token: REFRESH_TOKEN,
    });

    const response = await axios.post(TOKEN_ENDPOINT_URL, data, {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });

    const newRefreshIssued = await _applyTokenResponse(
      response.data,
      "refreshAccessToken",
    );

    logger.info({ newRefreshIssued }, "Access token refreshed successfully.");
    if (!newRefreshIssued) {
      logger.warn(
        "New refresh token was not provided in the response. Old refresh token will be reused.",
      );
    }

    return { success: true, newRefreshIssued, usedPasswordFallback: false };
  } catch (error) {
    const isInvalidGrant =
      error.response?.status === 400 &&
      error.response?.data?.error === "invalid_grant";

    if (isInvalidGrant) {
      logger.warn(
        { responseData: error.response.data },
        "Refresh token rejected as invalid_grant — attempting password-grant self-heal",
      );
      try {
        await _passwordGrantReauth();
        logger.warn(
          { usedPasswordFallback: true },
          "Access token refreshed via password-grant fallback. Upstream refresh token was invalid or expired; a new pair has been persisted.",
        );
        return {
          success: true,
          newRefreshIssued: true,
          usedPasswordFallback: true,
        };
      } catch (fallbackError) {
        logger.error(
          {
            err: fallbackError,
            responseData: fallbackError.response
              ? fallbackError.response.data
              : undefined,
          },
          "Password-grant fallback failed. Manual intervention required.",
        );
        return {
          success: false,
          newRefreshIssued: false,
          usedPasswordFallback: true,
        };
      }
    }

    logger.error(
      {
        err: error,
        responseData: error.response ? error.response.data : undefined,
      },
      "Error refreshing access token",
    );
    return {
      success: false,
      newRefreshIssued: false,
      usedPasswordFallback: false,
    };
  }
}

// ---- Work Objects: channel broadcast, outcomes and card/flexpane support ----

function riskLevelFor(data) {
  const points = data?.RiskAssessmentDetails?.TotalPoints;
  return isRiskPointsAvailable(points) ? getRiskLevel(Number(points)) : undefined;
}

function captureWorkObjectError(error, extra) {
  Sentry.captureException(error, { tags: { source: "work-objects" }, extra });
}

// Invalid Work Object metadata can come back ok:true with only a warning.
function logSlackResponse(response, context, message) {
  const warning = response?.warning;
  const messages = response?.response_metadata?.messages;
  if (warning || messages?.length) {
    logger.warn({ ...context, ok: response?.ok, warning, messages }, `${message} (with warnings)`);
    captureWorkObjectError(new Error("Slack response warning"), { ...context, warning, messages });
  } else {
    logger.info({ ...context, ok: response?.ok, channel: response?.channel, ts: response?.ts }, message);
  }
}

// Posts the assessment to the channel: a Work Object card when CARRIER_PAGE_URL
// is set, classic blocks otherwise. Returns {channel, ts, isWorkObject, text, blocks},
// or null whenever chat.postMessage failed (a respond() fallback is attempted).
async function broadcastAssessment({ client, respond, channelId, userId, mcNumber, carrierData }) {
  const context = { mcNumber, channelId };
  let text;
  let blocks;
  try {
    const data = Array.isArray(carrierData) ? carrierData[0] : carrierData;
    const carrierName = normalizeNullableText(data.CompanyName, "Unknown Carrier");
    const risk = data.RiskAssessmentDetails || {};
    const headerRisk = isRiskPointsAvailable(risk.TotalPoints)
      ? `${getRiskLevelEmoji(Number(risk.TotalPoints))} ${getRiskLevel(Number(risk.TotalPoints))}`
      : "⚠️ Risk data unavailable";
    text = `<@${userId}> is reviewing ${carrierName} (MC${mcNumber}) - ${headerRisk}`;
    blocks = buildChannelAssessmentBlocks(carrierData, mcNumber, userId);
    const entity = buildCarrierEntity(data, mcNumber, { riskLevel: riskLevelFor(data) });
    context.workObject = Boolean(entity);
    const response = await client.chat.postMessage(
      entity
        ? { channel: channelId, text, metadata: { entities: [entity] } }
        : { channel: channelId, text, blocks },
    );
    logSlackResponse(response, context, "Posted channel assessment broadcast");
    return {
      channel: response.channel || channelId,
      ts: response.ts,
      isWorkObject: Boolean(entity),
      text,
      blocks: entity ? undefined : blocks,
    };
  } catch (error) {
    logger.error({ err: error, ...context }, "chat.postMessage broadcast failed; falling back to respond()");
    captureWorkObjectError(error, context);
    let posted = false;
    if (text && blocks) {
      try {
        await respond({ response_type: "in_channel", replace_original: false, text, blocks });
        posted = true;
      } catch (respondError) {
        logger.error({ err: respondError, ...context }, "Fallback respond() broadcast failed");
        captureWorkObjectError(respondError, { ...context, step: "fallback_respond" });
      }
    }
    if (!posted) {
      try {
        await respond({
          response_type: "ephemeral",
          text: `Could not post the assessment for MC${mcNumber} to this channel.`,
        });
      } catch (ephemeralError) {
        logger.error({ err: ephemeralError, ...context }, "Failed to tell the user the broadcast failed");
      }
    }
    return null;
  }
}

const OUTCOME_LABELS = { declined: "❌ Declined by", invited: "✅ Invite sent by" };

// Marks the original broadcast with the decision; falls back to a separate channel
// post when there is no stored message, the update can't be built (e.g. no
// CARRIER_PAGE_URL), it fails, or a Work Object update returns a warning. No emails.
// Returns true when the outcome reached the channel.
async function recordOutcome(client, { status, userId, mcNumber, channelId, carrierData, broadcast }) {
  const carrierName = normalizeNullableText(carrierData?.CompanyName, "Unknown Carrier");
  const label = `${OUTCOME_LABELS[status]} <@${userId}>`;
  const context = { mcNumber, channelId, status };

  if (broadcast?.ts) {
    const text = `${broadcast.text || `${carrierName} (MC${mcNumber})`}\n${label}`;
    let update = null;
    if (broadcast.isWorkObject) {
      const entity = buildCarrierEntity(carrierData || {}, mcNumber, {
        riskLevel: riskLevelFor(carrierData),
        outcome: { status, userId },
      });
      if (entity) update = { channel: broadcast.channel, ts: broadcast.ts, text, metadata: { entities: [entity] } };
    } else if (broadcast.blocks) {
      const blocks = [...broadcast.blocks, { type: "context", elements: [{ type: "mrkdwn", text: label }] }];
      update = { channel: broadcast.channel, ts: broadcast.ts, text, blocks };
    }
    if (update) {
      try {
        const response = await client.chat.update(update);
        logSlackResponse(response, context, "Updated broadcast with outcome");
        if (update.blocks) broadcast.blocks = update.blocks;
        // ok:true with a warning means Slack may have dropped the metadata, so the card
        // wouldn't show the outcome; post it separately instead.
        if (!(update.metadata && response?.warning)) return true;
      } catch (error) {
        logger.error({ err: error, ...context }, "Failed to update broadcast; posting outcome separately");
        captureWorkObjectError(error, context);
      }
    }
  }

  const text =
    status === "declined"
      ? `<@${userId}> voted no on ${carrierName} (MC${mcNumber})`
      : `<@${userId}> invited ${carrierName} (MC${mcNumber}) via Intellivite`;
  try {
    await client.chat.postMessage({ channel: broadcast?.channel || channelId, text });
    return true;
  } catch (error) {
    logger.error({ err: error, ...context }, "Failed to post outcome message");
    captureWorkObjectError(error, { ...context, step: "fallback_post" });
    return false;
  }
}

function captureAuditError(error) {
  logger.error({ err: error }, "Failed to log audit entry");
  Sentry.captureException(error, { tags: { source: "slack-bolt", op: "audit" } });
}

// Shared by the wizard's Decline button and the card's Decline action.
async function declineCarrier(client, { userId, mcNumber, channelId, carrierData, broadcast }) {
  logger.info({ mcNumber, userId }, "Carrier declined");
  try {
    await logAuditEntry(userId, mcNumber, "decline");
  } catch (error) {
    captureAuditError(error);
  }
  return recordOutcome(client, { status: "declined", userId, mcNumber, channelId, carrierData, broadcast });
}

// Cached carrier entry, fetching on a miss. Returns { entry } or { error }.
async function ensureCarrier(mcNumber) {
  const cached = getCachedCarrier(mcNumber);
  if (cached?.data) return { entry: cached };
  const result = await fetchCarrierData(mcNumber);
  if (!result.success) return { error: result.error };
  return { entry: cacheCarrier(mcNumber, { data: result.data }) };
}

async function loadContacts(mcNumber) {
  const result = await fetchCarrierContacts(mcNumber);
  const loadError = !result.success;
  if (loadError) {
    logger.warn({ mcNumber }, "Failed to load contacts for wizard step 4");
  }
  return { contacts: result.success ? result.data?.Carrier?.Contacts || [] : [], loadError };
}

// Card/flexpane buttons carry the MC as value; container holds the message.
function cardActionContext(body) {
  return {
    mcNumber: String(body.actions?.[0]?.value ?? ""),
    channelId: body.container?.channel_id || body.channel?.id,
    messageTs: body.container?.message_ts,
    userId: body.user.id,
  };
}

function broadcastFor(mcNumber, channelId, messageTs) {
  const cached = getCachedCarrier(mcNumber)?.broadcast;
  // The cache is keyed by MC only, so never touch a card in another channel.
  if (cached && cached.channel === channelId && (!messageTs || cached.ts === messageTs)) {
    return cached;
  }
  return channelId && messageTs ? { channel: channelId, ts: messageTs, isWorkObject: true } : null;
}

// /risk command - Opens carrier assessment wizard modal
slackApp.command("/risk", async ({ command, ack, respond, client }) => {
  await ack();

  const { text, channel_id, trigger_id, user_id } = command;

  if (!text) {
    await respond({
      text: "Please provide a valid MC number.",
      response_type: "ephemeral",
    });
    return;
  }

  const mcNumber = normalizeMcInput(text);

  if (!/^\d{1,8}$/.test(mcNumber)) {
    await respond({
      text: "Please provide a valid MC number (e.g., 123456 or MC123456).",
      response_type: "ephemeral",
    });
    return;
  }

  logger.info({ mcNumber, userId: user_id }, "Starting carrier wizard");

  // Open loading modal immediately for responsive UX
  let loadingViewId;
  try {
    const loadingResult = await client.views.open({
      trigger_id,
      view: buildLoadingView(mcNumber, channel_id),
    });
    loadingViewId = loadingResult.view.id;
  } catch (error) {
    logger.error({ err: error, mcNumber }, "Failed to open loading modal");
    await respond({
      text: "Failed to open carrier assessment. Please try again.",
      response_type: "ephemeral",
    });
    return;
  }

  // Fetch carrier data using GetCarrierData endpoint
  const result = await fetchCarrierData(mcNumber);

  if (!result.success) {
    let errorMessage =
      "Error fetching carrier data. Please close this modal and try again.";
    if (result.error === "not_found") {
      errorMessage = `Carrier MC${mcNumber} not found in MCP database.`;
    } else if (result.error === "api_error") {
      errorMessage =
        "An API error occurred. Please close this modal and try again.";
      logger.error({ message: result.message }, "API error details");
    }
    // The user may have already cancelled the loading modal; updating a view
    // that no longer exists rejects, and the global unhandledRejection handler
    // would take the whole process down. Swallow that here.
    try {
      await client.views.update({
        view_id: loadingViewId,
        view: buildErrorView("Error", errorMessage),
      });
    } catch (updateError) {
      logger.warn(
        { err: updateError, mcNumber },
        "Failed to update loading modal with error view (likely already closed)",
      );
    }
    // Also send ephemeral so user sees the specific error
    await respond({ text: errorMessage, response_type: "ephemeral" });
    return;
  }

  const carrierData = result.data;
  if (
    !carrierData ||
    (Array.isArray(carrierData) && carrierData.length === 0)
  ) {
    try {
      await client.views.update({
        view_id: loadingViewId,
        view: buildErrorView(
          "No Data",
          `No data found for MC${mcNumber}.`,
        ),
      });
    } catch (updateError) {
      logger.warn(
        { err: updateError, mcNumber },
        "Failed to update loading modal with no-data view (likely already closed)",
      );
    }
    await respond({
      text: "No data found for the provided MC number.",
      response_type: "ephemeral",
    });
    return;
  }

  // Build Step 1 view and post channel broadcast + update modal in parallel
  const wizardId = generateWizardId();
  const view = buildStep1View(carrierData, mcNumber, channel_id, wizardId);

  const channelMessagePromise = broadcastAssessment({
    client,
    respond,
    channelId: channel_id,
    userId: user_id,
    mcNumber,
    carrierData,
  });
  // Outcomes submitted before the post finishes await this (never rejects).
  wizardState.get(wizardId).broadcastPromise = channelMessagePromise;

  const modalUpdatePromise = (async () => {
    try {
      await client.views.update({
        view_id: loadingViewId,
        view,
      });
      logger.info({ mcNumber, userId: user_id }, "Opened carrier wizard modal");
    } catch (error) {
      logger.error({ err: error, mcNumber }, "Failed to update modal");
      Sentry.captureException(error, { tags: { source: "slack-bolt" }, extra: { mcNumber, step: "open_step1" } });
      wizardState.delete(wizardId);
      try {
        await respond({ text: "Failed to open the carrier wizard. Please run /risk again.", response_type: "ephemeral" });
      } catch (respondError) {
        logger.error({ err: respondError, mcNumber }, "Failed to tell the user the wizard did not open");
      }
    }
  })();

  const [broadcast] = await Promise.all([
    channelMessagePromise,
    modalUpdatePromise,
  ]);

  // Remember the broadcast so the flexpane, card actions and the wizard's
  // outcome can find it. Fresh fetch, so drop any cached incidents.
  cacheCarrier(mcNumber, {
    data: Array.isArray(carrierData) ? carrierData[0] : carrierData,
    incidents: undefined,
    broadcast,
  });
  const state = wizardState.get(wizardId);
  if (state && broadcast) state.broadcast = broadcast;
});

// Swap the modal to a loading view before a slow fetch. Returns the new view
// hash for the follow-up update, or null if the view is gone/stale.
async function showStepLoading(client, body, state, wizardId) {
  try {
    const loadingView = buildLoadingView(state.mcNumber, state.channelId, wizardId);
    const result = await client.views.update({
      view_id: body.view.id,
      hash: body.view.hash,
      view: loadingView,
    });
    return result.view.hash;
  } catch (error) {
    reportViewUpdateError(error, { wizardId }, "Failed to show loading view");
    return null;
  }
}

// hash_conflict means the user already moved the modal on; anything else is a bug.
function reportViewUpdateError(error, context, message) {
  if (error?.data?.error === "hash_conflict") {
    logger.warn({ err: error, ...context }, message);
    return false;
  }
  logger.error({ err: error, ...context }, message);
  Sentry.captureException(error, { tags: { source: "slack-bolt" }, extra: context });
  return true;
}

// Handle wizard navigation - Next button
slackApp.action("wizard_next", async ({ ack, body, client }) => {
  await ack();

  let wizardId, step;
  try {
    ({ wizardId, step } = JSON.parse(body.view.private_metadata));
  } catch (parseError) {
    logger.warn(
      { err: parseError },
      "Failed to parse private_metadata in wizard_next",
    );
    return;
  }

  const state = wizardState.get(wizardId);
  if (!state) {
    logger.warn({ wizardId, step }, "Wizard state missing on next action");
    try {
      await client.views.update({
        view_id: body.view.id,
        view: buildErrorView(),
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to show session expired view");
    }
    return;
  }

  const { mcNumber } = state;
  const userId = body.user.id;

  logger.info({ mcNumber, step, userId }, "Wizard next clicked");

  if (![1, 2, 3].includes(step)) return;
  const hash = await showStepLoading(client, body, state, wizardId);
  if (!hash) return;

  let newView;

  if (step === 1) {
    const incidentResult = await fetchCarrierIncidentReports(mcNumber);
    const loadError = !incidentResult.success;
    if (loadError) {
      logger.warn(
        { mcNumber },
        "Failed to load incident reports for wizard step 2",
      );
    }
    const incidentReports = incidentResult.success
      ? incidentResult.data?.IncidentReports || []
      : [];
    state.incidentReports = incidentReports;
    const cached = getCachedCarrier(mcNumber);
    if (cached && !loadError) cached.incidents = incidentReports;
    newView = buildStep2View(wizardId, incidentReports, { loadError });
  } else if (step === 2) {
    const vinResult = await fetchCarrierVINVerifications(mcNumber);
    const loadError = !vinResult.success;
    if (loadError) {
      logger.warn(
        { mcNumber },
        "Failed to load VIN verifications for wizard step 3",
      );
    }
    const vinVerifications = vinResult.success
      ? vinResult.data?.VINVerifications || []
      : [];
    state.vinVerifications = vinVerifications;
    state.vinPage = 0;
    state.vinPageSize = VIN_PAGE_SIZE;
    newView = buildStep3View(wizardId, {
      vinVerifications,
      page: 0,
      pageSize: VIN_PAGE_SIZE,
      loadError,
    });
  } else if (step === 3) {
    const { contacts, loadError } = await loadContacts(mcNumber);
    newView = buildStep4View(wizardId, contacts, { loadError });
  }

  try {
    await client.views.update({
      view_id: body.view.id,
      hash,
      view: newView,
    });
  } catch (error) {
    if (reportViewUpdateError(error, { mcNumber, step }, "Failed to update modal view")) {
      // Don't leave the user on the loading spinner.
      try {
        await client.views.update({
          view_id: body.view.id,
          view: buildErrorView("Error", "Something went wrong loading this step. Please close and run /risk again."),
        });
      } catch (fallbackError) {
        logger.error({ err: fallbackError, mcNumber }, "Failed to show error view after step update failure");
      }
    }
  }
});

// Handle wizard navigation - Back button
slackApp.action("wizard_back", async ({ ack, body, client }) => {
  await ack();

  let wizardId, step;
  try {
    ({ wizardId, step } = JSON.parse(body.view.private_metadata));
  } catch (parseError) {
    logger.warn(
      { err: parseError },
      "Failed to parse private_metadata in wizard_back",
    );
    return;
  }
  const state = wizardState.get(wizardId);
  if (!state) {
    logger.warn({ wizardId, step }, "Wizard state missing on back action");
    try {
      await client.views.update({
        view_id: body.view.id,
        view: buildErrorView(),
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to show session expired view");
    }
    return;
  }
  const { mcNumber, channelId, carrierData } = state;
  const userId = body.user.id;

  logger.info({ mcNumber, step, userId }, "Wizard back clicked");

  let newView;

  if (step === 2) {
    newView = buildStep1View(carrierData, mcNumber, channelId, wizardId);
  } else if (step === 3) {
    newView = buildStep2View(wizardId);
  } else if (step === 4) {
    newView = buildStep3View(wizardId);
  }

  if (newView) {
    try {
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: newView,
      });
    } catch (error) {
      logger.error({ err: error, step }, "Failed to go back in modal");
    }
  }
});

// Handle VIN pagination (0-based vinPage)
for (const [actionId, delta] of [
  ["wizard_vins_next", 1],
  ["wizard_vins_prev", -1],
]) {
  slackApp.action(actionId, async ({ ack, body, client }) => {
    await ack();

    const metadata = JSON.parse(body.view.private_metadata || "{}");
    const { wizardId, vinPage = 0, vinPageSize = VIN_PAGE_SIZE } = metadata;
    const state = wizardState.get(wizardId);

    if (!state || !Array.isArray(state.vinVerifications)) {
      logger.warn({ wizardId }, "VIN pagination requested without session");
      try {
        await client.views.update({
          view_id: body.view.id,
          view: buildErrorView("Vehicles"),
        });
      } catch (error) {
        logger.error({ err: error }, "Failed to show session expired view");
      }
      return;
    }

    const totalPages = Math.max(
      1,
      Math.ceil(state.vinVerifications.length / vinPageSize),
    );
    const page = Math.min(Math.max(vinPage + delta, 0), totalPages - 1);
    state.vinPage = page;
    state.vinPageSize = vinPageSize;

    const newView = buildStep3View(wizardId, {
      vinVerifications: state.vinVerifications,
      page,
      pageSize: vinPageSize,
    });

    try {
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: newView,
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to update VIN pagination view");
    }
  });
}

// Handle incident pagination (INCIDENT_PAGE_SIZE per page, 1-based incidentPage)
for (const [actionId, delta] of [
  ["wizard_incidents_next", 1],
  ["wizard_incidents_prev", -1],
]) {
  slackApp.action(actionId, async ({ ack, body, client }) => {
    await ack();

    let wizardId, incidentPage;
    try {
      ({ wizardId, incidentPage = 1 } = JSON.parse(
        body.view.private_metadata || "{}",
      ));
    } catch (parseError) {
      logger.warn({ err: parseError }, `Failed to parse private_metadata in ${actionId}`);
      return;
    }
    const state = wizardState.get(wizardId);

    let newView;
    if (!state) {
      logger.warn({ wizardId }, "Incident pagination requested without session");
      newView = buildErrorView("Risk Details");
    } else {
      // buildStep2View clamps the page and stores it on state.
      newView = buildStep2View(wizardId, state.incidentReports, {
        incidentPage: incidentPage + delta,
      });
    }

    try {
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: newView,
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to update incident pagination view");
    }
  });
}

// Handle wizard decline
slackApp.action("wizard_decline", async ({ ack, body, client }) => {
  await ack();

  let wizardId;
  try {
    ({ wizardId } = JSON.parse(body.view.private_metadata));
  } catch (parseError) {
    logger.warn(
      { err: parseError },
      "Failed to parse private_metadata in wizard_decline",
    );
    return;
  }

  const state = wizardState.get(wizardId);
  if (!state) {
    logger.warn({ wizardId }, "Wizard state missing on decline action");
    try {
      await client.views.update({
        view_id: body.view.id,
        view: buildErrorView(),
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to show session expired view");
    }
    return;
  }

  const { mcNumber, channelId, carrierData } = state;
  const userId = body.user.id;

  wizardState.delete(wizardId);

  const broadcast = (await state.broadcastPromise) ?? state.broadcast;
  const notified = await declineCarrier(client, { userId, mcNumber, channelId, carrierData, broadcast });

  // Close modal
  try {
    await client.views.update({
      view_id: body.view.id,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Declined" },
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: notified
                ? "Carrier assessment declined. Message posted to channel."
                : "Carrier assessment declined and recorded, but the channel could not be notified.",
            },
          },
        ],
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to close modal after decline");
  }
});

// Handle contact selection
slackApp.action("select_contact", async ({ ack, body, client }) => {
  await ack();
  const selectedValue = body.actions[0].value;
  if (selectedValue) {
    let wizardId;
    try {
      ({ wizardId } = JSON.parse(body.view.private_metadata));
    } catch (parseError) {
      logger.warn(
        { err: parseError },
        "Failed to parse private_metadata in select_contact",
      );
      return;
    }
    // Resolve the short option ID back to the full (untruncated) email.
    // Fall back to the raw value for backward compatibility with any older view.
    const state = wizardState.get(wizardId);
    const selectedEmail = state?.contactEmails?.[selectedValue] || selectedValue;
    if (state) {
      state.emailInputVersion = (state.emailInputVersion || 0) + 1;
      state.selectedEmail = selectedEmail;
    }
    logger.info(
      { userId: body.user.id, selectedEmail: redactEmail(selectedEmail) },
      "Contact selected",
    );
    try {
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: buildStep4View(wizardId, null, { selectedContactId: selectedValue }),
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to update modal after contact selection");
    }
  }
});

// Handle Step 4 modal submission (Send Intellivite)
slackApp.view("carrier_wizard_step4", async ({ ack, body, view, client }) => {
  let wizardId;
  try {
    ({ wizardId } = JSON.parse(view.private_metadata));
  } catch (parseError) {
    logger.warn(
      { err: parseError },
      "Failed to parse private_metadata in carrier_wizard_step4",
    );
  }

  const state = wizardId && wizardState.get(wizardId);
  const userId = body.user.id;

  if (!state) {
    await ack({ response_action: "update", view: buildErrorView("Contacts") });
    return;
  }

  const { mcNumber, channelId, carrierData } = state;

  // Get email from manual input or selected contact
  const values = view.state?.values || {};
  const manualBlockId =
    Object.keys(values).find((id) => id.startsWith("manual_email_block")) ||
    "manual_email_block";
  const manualEmail = values[manualBlockId]?.manual_email_input?.value;
  const email = manualEmail || state.selectedEmail;

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!email || !emailRegex.test(email)) {
    await ack({
      response_action: "errors",
      errors: {
        [manualBlockId]:
          "Please select a contact or enter a valid email address.",
      },
    });
    return;
  }

  const carrierName = normalizeNullableText(
    carrierData?.CompanyName,
    "Unknown Carrier",
  );

  // Ack within 3s with a progress view; the result replaces it below.
  await ack({
    response_action: "update",
    view: buildErrorView(
      "Intellivite",
      `:hourglass_flowing_sand: Sending invite for ${carrierName} (MC${mcNumber})…`,
    ),
  });

  // The progress/result views have no view_closed cleanup, so release now.
  wizardState.delete(wizardId);

  logger.info(
    { mcNumber, email: redactEmail(email), userId },
    "Sending Intellivite via form submit",
  );

  const result = await sendIntellivite(mcNumber, email);

  const contact = (state.contacts || []).find((c) => c.Email === email);
  const contactName = contact
    ? [contact.FirstName, contact.LastName]
        .map((part) => normalizeNullableText(part, ""))
        .filter(Boolean)
        .join(" ")
    : "";
  const recipient = contactName || email;

  if (!result.success) {
    logger.error(
      { err: result.message, mcNumber, email: redactEmail(email) },
      "Failed to send Intellivite",
    );
    const failureText = `Failed to send Intellivite for ${carrierName} (MC${mcNumber}). Run /risk again or use the card's Send Intellivite button to retry.`;
    try {
      await client.views.update({
        view_id: body.view.id,
        view: buildErrorView("Intellivite", `:x: ${failureText}`),
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to show invite error view");
      Sentry.captureException(error, { tags: { source: "slack-bolt" }, extra: { mcNumber, step: "invite_error_view" } });
    }
    try {
      await client.chat.postEphemeral({
        channel: channelId,
        user: userId,
        text: failureText,
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to post ephemeral invite error");
    }
    return;
  }

  try {
    await logAuditEntry(userId, mcNumber, "invite");
  } catch (error) {
    captureAuditError(error);
  }

  const postEphemeral = async (text) => {
    try {
      await client.chat.postEphemeral({ channel: channelId, user: userId, text });
    } catch (error) {
      logger.error({ err: error }, "Failed to post ephemeral invite result");
    }
  };

  const successText = `Invite sent to ${recipient} for ${carrierName} (MC${mcNumber}).`;
  try {
    await client.views.update({
      view_id: body.view.id,
      view: buildErrorView("Intellivite", `:white_check_mark: ${successText}`),
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to show invite success view");
    Sentry.captureException(error, { tags: { source: "slack-bolt" }, extra: { mcNumber, step: "invite_success_view" } });
    await postEphemeral(successText);
  }

  // No contact email in channel posts.
  const notified = await recordOutcome(client, {
    status: "invited",
    userId,
    mcNumber,
    channelId,
    carrierData,
    broadcast: (await state.broadcastPromise) ?? state.broadcast,
  });
  if (!notified) {
    await postEphemeral(`Invite sent for ${carrierName} (MC${mcNumber}), but the channel was not notified.`);
  }
});

const MC_PATTERN = /^\d{1,8}$/;

// entity.presentDetails must run before the event's trigger_id expires (~3s).
const FLEXPANE_DEADLINE_MS = 2000;
const DEADLINE_MISSED = Symbol("deadline missed");

function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_MISSED), Math.max(ms, 0));
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Work Object flexpane: Slack asks for details when a user opens the card.
slackApp.event("entity_details_requested", async ({ event, client }) => {
  const mcNumber = String(event.external_ref?.id ?? "");
  const triggerId = event.trigger_id;
  const context = { mcNumber, userId: event.user };
  const presentError = async (status) => {
    try {
      await client.entity.presentDetails({ trigger_id: triggerId, error: { status } });
    } catch (error) {
      logger.error({ err: error, ...context }, "Failed to send flexpane error");
      captureWorkObjectError(error, { ...context, step: "present_error" });
    }
  };

  try {
    if (!MC_PATTERN.test(mcNumber)) {
      logger.warn(context, "Flexpane requested for an unknown entity");
      await presentError("not_found");
      return;
    }
    const deadline = Date.now() + FLEXPANE_DEADLINE_MS;
    // Fetch incidents alongside the carrier so both share the deadline.
    // A late result still fills the cache for the next open.
    const incidentFetch = getCachedCarrier(mcNumber)?.incidents
      ? null
      : fetchCarrierIncidentReports(mcNumber).then((result) => {
          if (result.success) cacheCarrier(mcNumber, { incidents: result.data?.IncidentReports || [] });
          else logger.warn(context, "Failed to load incident reports for flexpane");
        });
    const carrier = await withDeadline(ensureCarrier(mcNumber), FLEXPANE_DEADLINE_MS);
    if (carrier === DEADLINE_MISSED) {
      logger.warn(context, "Carrier fetch missed the flexpane deadline");
      await presentError("timeout");
      return;
    }
    const { entry, error } = carrier;
    if (!entry) {
      await presentError(error === "not_found" ? "not_found" : "internal_error");
      return;
    }
    if (incidentFetch && (await withDeadline(incidentFetch, deadline - Date.now())) === DEADLINE_MISSED) {
      logger.warn(context, "Incident reports missed the flexpane deadline");
    }
    const incidents = getCachedCarrier(mcNumber)?.incidents;
    const metadata = buildFlexpaneMetadata(entry.data, mcNumber, {
      riskLevel: riskLevelFor(entry.data),
      incidents,
    });
    if (!metadata) {
      logger.warn(context, "CARRIER_PAGE_URL unset; cannot build flexpane metadata");
      await presentError("internal_error");
      return;
    }
    const response = await client.entity.presentDetails({ trigger_id: triggerId, metadata });
    logSlackResponse(response, context, "Presented flexpane details");
  } catch (error) {
    logger.error({ err: error, ...context }, "Failed to present flexpane details");
    captureWorkObjectError(error, context);
    await presentError("internal_error");
  }
});

// Work Object card button: open Step 4 (contacts + invite) directly.
slackApp.action("wo_send_intellivite", async ({ ack, body, client }) => {
  await ack();
  const { mcNumber, channelId, messageTs, userId } = cardActionContext(body);
  if (!MC_PATTERN.test(mcNumber)) {
    logger.warn({ userId }, "wo_send_intellivite with invalid MC value");
    return;
  }

  // trigger_id expires after 3s, so open a loading modal before slow fetches.
  const wizardId = generateWizardId();
  const loadingView = buildLoadingView(mcNumber, channelId, wizardId);
  let viewId;
  try {
    viewId = (await client.views.open({ trigger_id: body.trigger_id, view: loadingView })).view.id;
  } catch (error) {
    logger.error({ err: error, mcNumber }, "Failed to open modal from Work Object action");
    captureWorkObjectError(error, { mcNumber, action: "wo_send_intellivite" });
    try {
      await client.chat.postEphemeral({
        channel: channelId,
        user: userId,
        text: `Could not open the invite form for MC${mcNumber}. Please try again.`,
      });
    } catch (ephemeralError) {
      logger.error({ err: ephemeralError, mcNumber }, "Failed to tell the user the invite form did not open");
    }
    return;
  }

  let view;
  try {
    // Contacts need only the MC, so load them alongside the carrier.
    const [{ entry, error }, { contacts, loadError }] = await Promise.all([
      ensureCarrier(mcNumber),
      loadContacts(mcNumber),
    ]);
    if (!entry) {
      view = buildErrorView(
        "Intellivite",
        error === "not_found"
          ? `Carrier MC${mcNumber} not found in MCP database.`
          : "Could not load carrier data. Please try again.",
      );
    } else {
      wizardState.set(wizardId, {
        carrierData: entry.data,
        mcNumber,
        channelId,
        broadcast: broadcastFor(mcNumber, channelId, messageTs),
        fromCard: true,
      });
      view = buildStep4View(wizardId, contacts, { loadError });
    }
  } catch (error) {
    logger.error({ err: error, mcNumber }, "Failed to prepare Step 4 from Work Object action");
    captureWorkObjectError(error, { mcNumber, action: "wo_send_intellivite" });
    view = buildErrorView("Intellivite", "Something went wrong. Please try again.");
  }

  try {
    await client.views.update({ view_id: viewId, view });
  } catch (error) {
    logger.error({ err: error, mcNumber }, "Failed to show Step 4 from Work Object action");
    captureWorkObjectError(error, { mcNumber, action: "wo_send_intellivite", step: "show_step4" });
    wizardState.delete(wizardId);
  }
});

// Work Object card button: decline without opening the wizard.
slackApp.action("wo_decline", async ({ ack, body, client }) => {
  await ack();
  const { mcNumber, channelId, messageTs, userId } = cardActionContext(body);
  if (!MC_PATTERN.test(mcNumber)) {
    logger.warn({ userId }, "wo_decline with invalid MC value");
    return;
  }
  let notified = false;
  try {
    const { entry, error } = await ensureCarrier(mcNumber);
    if (error) logger.warn({ mcNumber, error }, "Carrier lookup failed for card decline; posting outcome instead");
    notified = await declineCarrier(client, {
      userId,
      mcNumber,
      channelId,
      carrierData: entry?.data,
      // Without carrier data a rebuilt card would lose its fields; post instead.
      broadcast: entry ? broadcastFor(mcNumber, channelId, messageTs) : null,
    });
  } catch (error) {
    logger.error({ err: error, mcNumber }, "Failed to decline from Work Object action");
    captureWorkObjectError(error, { mcNumber, action: "wo_decline" });
  }
  try {
    await client.chat.postEphemeral({
      channel: channelId,
      user: userId,
      text: notified
        ? `You declined MC${mcNumber}.`
        : `Your decline for MC${mcNumber} was recorded, but the channel could not be notified.`,
    });
  } catch (error) {
    logger.error({ err: error, mcNumber }, "Failed to post ephemeral decline result");
  }
});

// Handle Step 4 modal close
slackApp.view(
  { callback_id: "carrier_wizard_step4", type: "view_closed" },
  async ({ ack, view }) => {
    await ack();

    try {
      const metadata = JSON.parse(view.private_metadata || "{}");
      const { wizardId } = metadata;

      if (wizardId) {
        if (wizardState.delete(wizardId)) {
          logger.info({ wizardId }, "Step 4 wizard closed, cleaned up state");
        }
      }
    } catch (error) {
      logger.error({ err: error }, "Error handling step 4 view close");
    }
  },
);

slackApp.view(
  { callback_id: "carrier_wizard", type: "view_closed" },
  async ({ ack, view }) => {
    await ack();

    try {
      const metadata = JSON.parse(view.private_metadata || "{}");
      const { wizardId } = metadata;

      if (wizardId) {
        if (wizardState.delete(wizardId)) {
          logger.info({ wizardId }, "Wizard closed, cleaned up state");
        }
      }
    } catch (error) {
      logger.error({ err: error }, "Error handling view close");
    }
  },
);

slackApp.view(
  { callback_id: "carrier_wizard_loading", type: "view_closed" },
  async ({ ack, view }) => {
    await ack();

    try {
      const metadata = JSON.parse(view.private_metadata || "{}");
      const { mcNumber, channelId, wizardId } = metadata;
      // Closed while loading a later step: drop that wizard's session.
      if (wizardId) wizardState.delete(wizardId);
      logger.info({ mcNumber, channelId }, "Loading modal closed by user");
    } catch (error) {
      logger.error({ err: error }, "Error handling loading view close");
    }
  },
);

// Start server with database initialization
async function startServer() {
  await loadTokens();
  await slackApp.start();
  logger.info(
    "Slack Bolt app is running in Socket Mode with health endpoint on port 3001",
  );
}

slackApp.error(async (error) => {
  logger.error({ err: error }, "Unhandled Slack Bolt error");
  Sentry.captureException(error, { tags: { source: "slack-bolt" } });
});

async function gracefulShutdown(signal) {
  logger.info({ signal }, "Received shutdown signal, closing gracefully");
  try {
    await slackApp.stop();
    await Sentry.close(2000);
  } catch (err) {
    logger.error({ err }, "Error during graceful shutdown");
  }
  process.exit(0);
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

async function flushAndExit(reason, source) {
  Sentry.captureException(reason, { tags: { source } });
  try {
    await Sentry.close(2000);
  } catch (closeErr) {
    logger.error({ err: closeErr, source }, "Sentry.close failed during fatal handler");
  }
  process.exit(1);
}

function scheduleFatalExit(reason, source) {
  flushAndExit(reason, source).catch((handlerErr) => {
    logger.error({ err: handlerErr, source }, "Fatal handler itself threw");
    process.exit(1);
  });
}

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
  scheduleFatalExit(reason, "unhandledRejection");
});

process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught exception");
  scheduleFatalExit(err, "uncaughtException");
});

// Only start the server when run directly (not imported for testing)
if (require.main === module) {
  startServer().catch((err) => {
    logger.error({ err }, "Failed to start server");
    process.exit(1);
  });
}

// Export functions for testing
if (typeof module !== "undefined") {
  module.exports = {
    getRiskLevelEmoji,
    getRiskLevel,
    isRiskPointsAvailable,
    formatRiskLevel,
    normalizeNullableText,
    normalizeMcInput,
    sanitizeHrefForSlack,
    formatSlackLinks,
    formatInfractionLine,
    chunkLines,
    generateWizardId,
    buildErrorView,
    buildChannelAssessmentBlocks,
    buildLoadingView,
    buildStep1View,
    buildStep2View,
    buildStep3View,
    buildStep4View,
    // Export maps for test manipulation
    wizardState,
    carrierCache,
    // Export for testing
    apiCall,
    fetchCarrierData,
    refreshAccessToken,
    flushAndExit,
    __getTokensForTest: () => ({
      bearer: BEARER_TOKEN,
      refresh: REFRESH_TOKEN,
    }),
    __setTokensForTest: (bearer, refresh) => {
      BEARER_TOKEN = bearer;
      REFRESH_TOKEN = refresh;
    },
  };
}
