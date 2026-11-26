// Builders for Slack Work Object payloads representing a carrier risk assessment.
// No side effects (reads CARRIER_* env and the clock at call time); app.js requires
// this module (never the reverse).
// Docs: https://docs.slack.dev/messaging/work-objects-implementation
//
// The card entity is visible to everyone in the channel, so it must never carry
// contact data (phone, email, contact names). Longer detail (infractions, incidents)
// goes in the flexpane.

const ENTITY_TYPE = "slack#/entities/item";
const DEFAULT_CARRIER_ICON_URL =
  "https://fonts.gstatic.com/s/e/notoemoji/latest/1f69a/512.png";
const RISK_CATEGORIES = ["Authority", "Insurance", "Operation", "Safety", "Other"];
// No documented cap for custom field values; 3000 is the documented plain-text
// limit for Work Object fields, so stay under it.
const MAX_MARKDOWN_FIELD_LENGTH = 3000;

function carrierPageUrl(mc, dot) {
  const template = (process.env.CARRIER_PAGE_URL || "").trim();
  if (!template) return null;
  return template
    .replaceAll("{mc}", encodeURIComponent(mc ?? ""))
    .replaceAll("{dot}", encodeURIComponent(dot ?? ""));
}

// The card's tag colors have no orange (the modal's "Review Required" color), so use red.
const TAG_COLORS = {
  Low: "green",
  Medium: "yellow",
  "Review Required": "red",
  Fail: "red",
};

function riskTagColor(level) {
  return TAG_COLORS[level] || "gray";
}

// Treats null/undefined/blank and the strings "null"/"undefined" (any case) as missing.
function normalizeNullableText(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  const s = String(value).trim();
  if (!s) return fallback;
  const lower = s.toLowerCase();
  return lower === "null" || lower === "undefined" ? fallback : s;
}

function text(value, fallback = "N/A") {
  return normalizeNullableText(value, fallback);
}

// True only when a numeric risk score is actually present. Guards against
// treating a missing assessment (null/undefined TotalPoints) as a real score,
// which would otherwise fall through to a misleading "Fail (0 pts)" or "Low".
function isRiskPointsAvailable(points) {
  return points !== null && points !== undefined && Number.isFinite(Number(points));
}

function stringField(key, label, value, extra = {}) {
  return { key, label, value, type: "string", ...extra };
}

function coreFields(carrierData, riskLevel) {
  const risk = carrierData.RiskAssessmentDetails || {};
  const available = Boolean(riskLevel) && isRiskPointsAvailable(risk.TotalPoints);
  const level = available ? riskLevel : "Unavailable";
  return [
    stringField(
      "risk_level",
      "Overall Risk",
      available ? `${riskLevel} (${Number(risk.TotalPoints)} pts)` : "Unavailable",
      { tag_color: riskTagColor(level) },
    ),
    stringField("dot_number", "DOT #", text(carrierData.DotNumber)),
    stringField("trucks", "Trucks", text(carrierData.TrucksTotal)),
    stringField("drivers", "Drivers", text(carrierData.DriversTotal)),
    stringField("authority_status", "Authority", text(carrierData.AuthorityStatus)),
    ...RISK_CATEGORIES.map((cat) =>
      stringField(
        `points_${cat.toLowerCase()}`,
        `${cat} Points`,
        isRiskPointsAvailable(risk[cat]?.TotalPoints) ? String(Number(risk[cat].TotalPoints)) : "N/A",
      ),
    ),
  ];
}

function baseEntity(carrierData, mc, riskLevel, extraFields = [], leadingFields = []) {
  const url = carrierPageUrl(mc, text(carrierData?.DotNumber, ""));
  if (!url) return null;
  const data = carrierData || {};
  const custom_fields = [...leadingFields, ...coreFields(data, riskLevel), ...extraFields];
  return {
    entity_type: ENTITY_TYPE,
    url,
    external_ref: { id: String(mc), type: "carrier" },
    entity_payload: {
      attributes: {
        title: { text: text(data.CompanyName, `MC${mc}`) },
        display_id: `MC${mc}`,
        display_type: "Carrier",
        product_name: "Risk Assessment",
        product_icon: {
          url: process.env.CARRIER_ICON_URL || DEFAULT_CARRIER_ICON_URL,
          alt_text: "Carrier risk assessment icon",
        },
        metadata_last_modified: Math.floor(Date.now() / 1000),
      },
      custom_fields,
      display_order: custom_fields.map((f) => f.key),
      actions: {
        primary_actions: [
          { text: "Send Intellivite", action_id: "wo_send_intellivite", value: String(mc), style: "primary" },
          { text: "Decline", action_id: "wo_decline", value: String(mc), style: "danger" },
        ],
      },
    },
  };
}

const OUTCOMES = {
  declined: { value: "Declined", tag_color: "red" },
  invited: { value: "Invite sent", tag_color: "green" },
};

// Outcome fields lead the card so a decision is visible at a glance.
function outcomeFields(outcome) {
  const o = outcome && OUTCOMES[outcome.status];
  if (!o) return [];
  const fields = [stringField("outcome", "Outcome", o.value, { tag_color: o.tag_color })];
  if (outcome.userId) {
    fields.push({
      key: "outcome_by",
      label: "By",
      type: "slack#/types/user",
      user: { user_id: outcome.userId },
    });
  }
  return fields;
}

function buildCarrierEntity(carrierData, mc, { riskLevel, outcome } = {}) {
  const entity = baseEntity(carrierData, mc, riskLevel, [], outcomeFields(outcome));
  if (entity) entity.is_refreshable = false;
  return entity;
}

// MyCarrierPortal rule output contains HTML; convert anchors to markdown links, drop other tags.
function htmlToMarkdown(value) {
  return text(value, "")
    .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, "[$2]($1)")
    .replace(/<[^>]*>/g, "");
}

function truncateLines(lines) {
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    const next = out ? `${out}\n${lines[i]}` : lines[i];
    const note = `\n_…truncated, ${lines.length - i} more not shown_`;
    if (next.length + note.length > MAX_MARKDOWN_FIELD_LENGTH) {
      return (out + note).slice(0, MAX_MARKDOWN_FIELD_LENGTH);
    }
    out = next;
  }
  return out;
}

function infractionsMarkdown(risk) {
  const lines = [];
  for (const cat of RISK_CATEGORIES) {
    const infractions = risk?.[cat]?.Infractions || [];
    if (!infractions.length) continue;
    lines.push(`**${cat}**`);
    for (const inf of infractions) {
      const output = htmlToMarkdown(inf?.RuleOutput);
      const rule = text(inf?.RuleText, "Unknown infraction");
      lines.push(`- ${rule}${output ? `: ${output}` : ""} (${text(inf?.Points)} pts)`);
    }
  }
  return lines.length ? truncateLines(lines) : "No infractions reported.";
}

function incidentsMarkdown(incidents) {
  // undefined means never loaded; only an empty list is a clean record.
  if (!Array.isArray(incidents)) return "Incident reports not loaded. Refresh to retry.";
  if (!incidents.length) return "No incident reports found.";
  return truncateLines(
    incidents.map(
      (r) =>
        `- **${text(r?.IncidentType || r?.Type, "Incident")}**: ${text(r?.Description || r?.Details, "No details")}`,
    ),
  );
}

// Metadata for entity.presentDetails: same entity minus `entities` wrapper and app_unfurl_url.
function buildFlexpaneMetadata(carrierData, mc, { riskLevel, incidents } = {}) {
  return baseEntity(carrierData, mc, riskLevel, [
    stringField("infractions", "Infractions", infractionsMarkdown(carrierData?.RiskAssessmentDetails), {
      format: "markdown",
      long: true,
    }),
    stringField("incident_reports", "Incident Reports", incidentsMarkdown(incidents), {
      format: "markdown",
      long: true,
    }),
  ]);
}

module.exports = {
  RISK_CATEGORIES,
  normalizeNullableText,
  isRiskPointsAvailable,
  carrierPageUrl,
  riskTagColor,
  buildCarrierEntity,
  buildFlexpaneMetadata,
  DEFAULT_CARRIER_ICON_URL,
  MAX_MARKDOWN_FIELD_LENGTH,
};
