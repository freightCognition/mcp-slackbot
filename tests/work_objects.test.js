import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const {
  carrierPageUrl,
  riskTagColor,
  buildCarrierEntity,
  buildFlexpaneMetadata,
  DEFAULT_CARRIER_ICON_URL,
  MAX_MARKDOWN_FIELD_LENGTH,
} = require("../work-objects.js");

const fixture = (name) =>
  JSON.parse(
    readFileSync(resolve(__dirname, "fixtures", name), "utf-8"),
  )[0];

// Adds contact/PII fields the merged carrier object can carry, so tests can
// prove none of them leak into the channel-visible card.
const withContactData = (carrier) => ({
  ...carrier,
  Phone: "555-867-5309",
  Email: "dispatch@risky.example",
  _profile: { Identity: { businessPhone: "555-867-5309", email: "a@b.co" } },
  _riskData: { contactEmail: "c@d.co" },
});

const field = (entity, key) =>
  entity.entity_payload.custom_fields.find((f) => f.key === key);

describe("work-objects", () => {
  const savedEnv = {};
  beforeEach(() => {
    savedEnv.CARRIER_PAGE_URL = process.env.CARRIER_PAGE_URL;
    savedEnv.CARRIER_ICON_URL = process.env.CARRIER_ICON_URL;
    process.env.CARRIER_PAGE_URL =
      "https://portal.example.com/carriers?mc={mc}&dot={dot}";
    delete process.env.CARRIER_ICON_URL;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe("carrierPageUrl", () => {
    it("substitutes URL-encoded mc and dot", () => {
      expect(carrierPageUrl("123 45", "9&9")).toBe(
        "https://portal.example.com/carriers?mc=123%2045&dot=9%269",
      );
    });

    it("reads the env var at call time", () => {
      process.env.CARRIER_PAGE_URL = "https://x.example/{mc}";
      expect(carrierPageUrl("7", "8")).toBe("https://x.example/7");
    });

    it("returns null when unset or empty", () => {
      delete process.env.CARRIER_PAGE_URL;
      expect(carrierPageUrl("1", "2")).toBeNull();
      process.env.CARRIER_PAGE_URL = "   ";
      expect(carrierPageUrl("1", "2")).toBeNull();
    });
  });

  describe("riskTagColor", () => {
    it.each([
      ["Low", "green"],
      ["Medium", "yellow"],
      ["Review Required", "red"],
      ["Fail", "red"],
      ["Unavailable", "gray"],
      [undefined, "gray"],
      ["something else", "gray"],
    ])("%s -> %s", (level, color) => {
      expect(riskTagColor(level)).toBe(color);
    });

    it("only returns documented tag colors", () => {
      const allowed = ["red", "yellow", "green", "gray", "blue"];
      for (const l of ["Low", "Medium", "Review Required", "Fail", null]) {
        expect(allowed).toContain(riskTagColor(l));
      }
    });
  });

  describe("buildCarrierEntity", () => {
    const carrier = withContactData(fixture("carrier-high-risk.json"));
    const build = () =>
      buildCarrierEntity(carrier, "555555", { riskLevel: "Fail" });

    it("returns null when CARRIER_PAGE_URL is unset", () => {
      delete process.env.CARRIER_PAGE_URL;
      expect(build()).toBeNull();
    });

    it("has the documented required shape", () => {
      const e = build();
      expect(e.entity_type).toBe("slack#/entities/item");
      expect(e.url).toBe(
        "https://portal.example.com/carriers?mc=555555&dot=999999",
      );
      expect(e.external_ref).toEqual({ id: "555555", type: "carrier" });
      expect(e.is_refreshable).toBe(false);
      expect(e).not.toHaveProperty("app_unfurl_url");

      const a = e.entity_payload.attributes;
      expect(a.title.text).toBe("RISKY FREIGHT INC");
      expect(a.display_id).toBe("MC555555");
      expect(a.display_type).toBe("Carrier");
      expect(a.product_name).toBe("Risk Assessment");
      expect(a.product_icon.url).toBe(DEFAULT_CARRIER_ICON_URL);
      expect(a.product_icon.url).toMatch(/^https:\/\//);
      expect(a.product_icon.alt_text).toBeTruthy();
      expect(Number.isInteger(a.metadata_last_modified)).toBe(true);
      expect(a.metadata_last_modified).toBeLessThan(1e11); // seconds, not ms
    });

    it("treats \"NULL\"/\"Undefined\" in any case as missing, like the modal", () => {
      const e = buildCarrierEntity(
        { ...carrier, TrucksTotal: "NULL", AuthorityStatus: "Undefined" },
        "555555",
        { riskLevel: "Fail" },
      );
      expect(field(e, "trucks").value).toBe("N/A");
      expect(field(e, "authority_status").value).toBe("N/A");
    });

    it("uses CARRIER_ICON_URL when set", () => {
      process.env.CARRIER_ICON_URL = "https://cdn.example.com/icon.png";
      expect(build().entity_payload.attributes.product_icon.url).toBe(
        "https://cdn.example.com/icon.png",
      );
    });

    it("carries risk, DOT, fleet, authority and category points", () => {
      const e = build();
      const risk = field(e, "risk_level");
      expect(risk).toMatchObject({
        label: "Overall Risk",
        type: "string",
        value: "Fail (3500 pts)",
        tag_color: "red",
      });
      expect(field(e, "dot_number").value).toBe("999999");
      expect(field(e, "trucks")).toBeDefined();
      expect(field(e, "drivers")).toBeDefined();
      expect(field(e, "authority_status")).toBeDefined();
      expect(field(e, "points_safety").value).toBe("500");
      expect(field(e, "points_operation").value).toBe("0");

      for (const f of e.entity_payload.custom_fields) {
        expect(f.key && f.label && f.type).toBeTruthy();
        expect(typeof f.value).toBe("string");
      }
      expect(e.entity_payload.display_order).toEqual(
        e.entity_payload.custom_fields.map((f) => f.key),
      );
      expect(e.entity_payload).not.toHaveProperty("fields");
    });

    it("defines the two primary actions with the MC as value", () => {
      expect(build().entity_payload.actions).toEqual({
        primary_actions: [
          {
            text: "Send Intellivite",
            action_id: "wo_send_intellivite",
            value: "555555",
            style: "primary",
          },
          {
            text: "Decline",
            action_id: "wo_decline",
            value: "555555",
            style: "danger",
          },
        ],
      });
    });

    it("contains no email, phone or contact data anywhere", () => {
      const json = JSON.stringify(build());
      expect(json).not.toMatch(/@/);
      expect(json).not.toMatch(/555-867-5309/);
      expect(json).not.toMatch(/phone|email|contact/i);
    });

    it("adds outcome fields when an outcome is given", () => {
      const e = buildCarrierEntity(carrier, "555555", {
        riskLevel: "Fail",
        outcome: { status: "declined", userId: "U9" },
      });
      expect(field(e, "outcome")).toMatchObject({
        type: "string",
        value: "Declined",
        tag_color: "red",
      });
      expect(field(e, "outcome_by")).toMatchObject({
        type: "slack#/types/user",
        user: { user_id: "U9" },
      });
      expect(e.entity_payload.display_order.slice(0, 2)).toEqual([
        "outcome",
        "outcome_by",
      ]);
      const invited = buildCarrierEntity(carrier, "555555", {
        outcome: { status: "invited", userId: "U9" },
      });
      expect(field(invited, "outcome")).toMatchObject({
        value: "Invite sent",
        tag_color: "green",
      });
      expect(field(build(), "outcome")).toBeUndefined();
    });

    it("degrades gracefully when fields are missing", () => {
      const e = buildCarrierEntity({}, "42", {});
      expect(e.entity_payload.attributes.title.text).toBe("MC42");
      expect(field(e, "risk_level")).toMatchObject({
        value: "Unavailable",
        tag_color: "gray",
      });
      expect(field(e, "dot_number").value).toBe("N/A");
      expect(field(e, "points_safety").value).toBe("N/A");
      expect(e.url).toBe("https://portal.example.com/carriers?mc=42&dot=");
    });

    it("shows Unavailable when TotalPoints is null even if a level is passed", () => {
      const c = { CompanyName: "X", RiskAssessmentDetails: { TotalPoints: null } };
      expect(field(buildCarrierEntity(c, "1", { riskLevel: "Low" }), "risk_level"))
        .toMatchObject({ value: "Unavailable", tag_color: "gray" });
    });
  });

  describe("buildFlexpaneMetadata", () => {
    const carrier = fixture("carrier-high-risk.json");
    const incidents = [
      { IncidentType: "Cargo Theft", Description: "Load stolen in transit" },
      { Type: "Fraud", Details: "Double brokering report" },
    ];
    const build = (opts = {}) =>
      buildFlexpaneMetadata(carrier, "555555", {
        riskLevel: "Fail",
        incidents,
        ...opts,
      });

    it("returns null when CARRIER_PAGE_URL is unset", () => {
      delete process.env.CARRIER_PAGE_URL;
      expect(build()).toBeNull();
    });

    it("is a bare entity: no entities wrapper, no app_unfurl_url", () => {
      const m = build();
      expect(m).not.toHaveProperty("entities");
      expect(m).not.toHaveProperty("app_unfurl_url");
      expect(m.entity_type).toBe("slack#/entities/item");
      expect(m.external_ref).toEqual({ id: "555555", type: "carrier" });
      expect(m.entity_payload.attributes.title.text).toBe("RISKY FREIGHT INC");
      expect(m.entity_payload.attributes.product_icon.alt_text).toBeTruthy();
    });

    it("keeps the card core fields and adds markdown details", () => {
      const m = build();
      expect(m.entity_payload.custom_fields.find((f) => f.key === "risk_level"))
        .toMatchObject({ tag_color: "red" });

      const infractions = m.entity_payload.custom_fields.find(
        (f) => f.key === "infractions",
      );
      expect(infractions).toMatchObject({ type: "string", format: "markdown" });
      expect(infractions).not.toHaveProperty("tag_color");
      expect(infractions.value).toContain("Safety");
      expect(infractions.value).toContain("Multiple safety violations");
      expect(infractions.value).toContain("250 pts");

      const inc = m.entity_payload.custom_fields.find(
        (f) => f.key === "incident_reports",
      );
      expect(inc).toMatchObject({ type: "string", format: "markdown" });
      expect(inc.value).toContain("Cargo Theft");
      expect(inc.value).toContain("Double brokering report");

      expect(m.entity_payload.display_order).toEqual(
        m.entity_payload.custom_fields.map((f) => f.key),
      );
    });

    it("converts HTML links in rule output to markdown links", () => {
      const c = {
        RiskAssessmentDetails: {
          TotalPoints: 10,
          Safety: {
            TotalPoints: 10,
            Infractions: [
              {
                RuleText: "See report",
                RuleOutput: '<a href="https://x.example/r">report</a> <b>now</b>',
                Points: 10,
              },
            ],
          },
        },
      };
      const m = buildFlexpaneMetadata(c, "1", { riskLevel: "Low" });
      const v = m.entity_payload.custom_fields.find((f) => f.key === "infractions").value;
      expect(v).toContain("[report](https://x.example/r)");
      expect(v).not.toMatch(/<[^>]+>/);
    });

    it("truncates long markdown with a note", () => {
      const many = Array.from({ length: 500 }, (_, i) => ({
        IncidentType: `Type ${i}`,
        Description: "x".repeat(50),
      }));
      const v = build({ incidents: many }).entity_payload.custom_fields.find(
        (f) => f.key === "incident_reports",
      ).value;
      expect(v.length).toBeLessThanOrEqual(MAX_MARKDOWN_FIELD_LENGTH);
      expect(v).toMatch(/truncated/i);
    });

    it("handles missing risk details and incidents", () => {
      const m = buildFlexpaneMetadata({}, "9", {});
      const byKey = (k) => m.entity_payload.custom_fields.find((f) => f.key === k);
      expect(byKey("risk_level")).toMatchObject({ value: "Unavailable", tag_color: "gray" });
      expect(byKey("infractions").value).toMatch(/no infractions/i);
      // Never-loaded incidents must not read as a clean record.
      expect(byKey("incident_reports").value).toMatch(/not loaded/i);
    });

    it("reports an empty incident list as none found", () => {
      const m = buildFlexpaneMetadata({}, "9", { incidents: [] });
      const field = m.entity_payload.custom_fields.find((f) => f.key === "incident_reports");
      expect(field.value).toMatch(/no incident reports/i);
    });
  });
});
