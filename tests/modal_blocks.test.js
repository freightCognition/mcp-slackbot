// Block Kit structure of the wizard modal steps (header, alert, layout,
// tag, card, navigation order, decline confirm, paging, modal limits).
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import {
  installMockAxios,
  installMockSlackBolt,
  getHandler,
  fakeClient,
} from "./helpers/cjs-mocks.js";

installMockSlackBolt();
installMockAxios({ request: async () => ({ data: {} }) });

process.env.BEARER_TOKEN ||= "test-bearer";
process.env.REFRESH_TOKEN ||= "test-refresh";
process.env.TOKEN_ENDPOINT_URL ||= "http://localhost/token";
process.env.CLIENT_ID ||= "test-client-id";
process.env.CLIENT_SECRET ||= "test-secret";
process.env.SLACK_SIGNING_SECRET ||= "test-signing";
process.env.SLACK_BOT_TOKEN ||= "xoxb-test";
process.env.SLACK_APP_TOKEN ||= "xapp-test";

const {
  buildLoadingView,
  buildStep1View,
  buildStep2View,
  buildStep3View,
  buildStep4View,
  wizardState,
} = await import("../app.js");

const require = createRequire(import.meta.url);
const lowRisk = require("./fixtures/carrier-response.json")[0];
const highRisk = require("./fixtures/carrier-high-risk.json")[0];

const navOf = (view) =>
  view.blocks
    .filter((b) => b.type === "actions")
    .flatMap((b) => b.elements)
    .filter((e) => e.action_id.startsWith("wizard_") && !/vins|incidents/.test(e.action_id))
    .map((e) => e.action_id);

function seed(carrier, extra = {}) {
  const wizardId = `wiz_${Math.random()}`;
  wizardState.set(wizardId, { carrierData: carrier, mcNumber: "1", channelId: "C1", ...extra });
  return wizardId;
}

const incidents = (n) =>
  Array.from({ length: n }, (_, i) => ({ IncidentType: `Type${i}`, Description: `Desc${i}` }));
const vins = (n) =>
  Array.from({ length: n }, (_, i) => ({ VIN: `VIN${i}`, VINVerificationStatus: { Description: "OK" } }));
const contacts = [
  { FirstName: "Jane", LastName: "Doe", Email: "jane@carrier.com", Title: "Dispatcher" },
  { FirstName: "Bob", LastName: "Ray", Email: "bob@carrier.com" },
];

function allSteps(carrier) {
  const wizardId = seed(carrier);
  return [
    buildStep1View(carrier, "1", "C1", wizardId),
    buildStep2View(wizardId, incidents(12)),
    buildStep3View(wizardId, { vinVerifications: vins(25) }),
    buildStep4View(wizardId, contacts),
  ];
}

beforeEach(() => wizardState.clear());

describe("navigation order and decline confirm", () => {
  it("uses [Back] [Decline] [Next] on every step", () => {
    const [s1, s2, s3, s4] = allSteps(lowRisk);
    expect(navOf(s1)).toEqual(["wizard_decline", "wizard_next"]);
    expect(navOf(s2)).toEqual(["wizard_back", "wizard_decline", "wizard_next"]);
    expect(navOf(s3)).toEqual(["wizard_back", "wizard_decline", "wizard_next"]);
    expect(navOf(s4)).toEqual(["wizard_back", "wizard_decline"]);
  });

  it("styles Next primary and Decline danger with a confirm dialog", () => {
    for (const view of allSteps(lowRisk)) {
      const buttons = view.blocks.filter((b) => b.type === "actions").flatMap((b) => b.elements);
      const decline = buttons.find((e) => e.action_id === "wizard_decline");
      expect(decline.style).toBe("danger");
      expect(decline.confirm).toEqual({
        title: { type: "plain_text", text: "Decline carrier?" },
        text: { type: "plain_text", text: "Decline TEST TRUCKING LLC? This posts to the channel." },
        confirm: { type: "plain_text", text: "Decline" },
        deny: { type: "plain_text", text: "Cancel" },
        style: "danger",
      });
      const next = buttons.find((e) => e.action_id === "wizard_next");
      if (next) expect(next.style).toBe("primary");
    }
  });

  it("labels VIN paging distinctly so Step 3 has a single Next →", () => {
    const wizardId = seed(lowRisk);
    const view = buildStep3View(wizardId, { vinVerifications: vins(25), page: 1 });
    const labels = view.blocks
      .filter((b) => b.type === "actions")
      .flatMap((b) => b.elements)
      .map((e) => e.text.text);
    expect(labels).toContain("‹ Prev 10");
    expect(labels).toContain("Next 10 ›");
    expect(labels.filter((t) => t === "Next →")).toHaveLength(1);
  });
});

describe("header block", () => {
  it("is the first block of every step and carries the carrier name", () => {
    for (const view of allSteps(lowRisk)) {
      expect(view.blocks[0].type).toBe("header");
      expect(view.blocks[0].text).toEqual({ type: "plain_text", text: "TEST TRUCKING LLC", emoji: true });
    }
  });

  it("truncates long carrier names to 150 chars", () => {
    const long = { ...lowRisk, CompanyName: "X".repeat(300) };
    for (const view of allSteps(long)) {
      expect(view.blocks[0].text.text.length).toBeLessThanOrEqual(150);
    }
  });
});

describe("Step 1 overview", () => {
  const alertOf = (view) => view.blocks.find((b) => b.type === "alert");

  it.each([
    [50, "success", "Low"],
    [150, "success", "Medium"],
    [500, "warning", "Review Required"],
    [3500, "error", "Fail"],
  ])("maps %i pts to an alert of level %s", (pts, level, label) => {
    const carrier = { ...lowRisk, RiskAssessmentDetails: { TotalPoints: pts } };
    const alert = alertOf(buildStep1View(carrier, "1", "C1"));
    expect(alert.level).toBe(level);
    expect(alert.text.text).toContain(label);
  });

  it("uses an info alert when the score is unavailable", () => {
    const carrier = { ...lowRisk, RiskAssessmentDetails: null };
    const alert = alertOf(buildStep1View(carrier, "1", "C1"));
    expect(alert.level).toBe("info");
    expect(alert.text.text).toContain("unavailable");
  });

  it("shows carrier facts in a layout block with a fields fallback", () => {
    const view = buildStep1View(lowRisk, "1", "C1");
    const layout = view.blocks.find((b) => b.type === "layout");
    expect(layout.label).toBeTruthy();
    expect(layout.rows.length).toBeLessThanOrEqual(5);
    const texts = layout.rows.flatMap((r) => {
      expect(r.items.length).toBeLessThanOrEqual(3);
      return r.items.map((i) => {
        expect(i.block.type).toBe("section");
        return i.block.text.text;
      });
    });
    for (const label of ["MC", "DOT", "Trucks", "Drivers", "Authority", "Location"]) {
      expect(texts.some((t) => t.includes(`*${label}:*`))).toBe(true);
    }
    expect(texts.join(" ")).toContain("MC789012");
    expect(layout.fallback.length).toBeGreaterThan(0);
    for (const b of layout.fallback) {
      expect(b.type).toBe("section");
      expect(b.fields.length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(layout.fallback)).toContain("MC789012");
    // The old fake two-column sections are gone from the top level.
    expect(view.blocks.some((b) => b.type === "section" && b.fields)).toBe(false);
  });

  it("renders each risk category level as a colored tag", () => {
    const view = buildStep1View(highRisk, "1", "C1");
    const rich = view.blocks.find((b) => b.type === "rich_text");
    const tags = rich.elements.flatMap((s) => s.elements).filter((e) => e.type === "tag");
    expect(tags.map((t) => t.color)).toEqual(["red", "red", "green", "orange", "red"]);
    expect(tags[0].text).toBe("Fail (1000 pts)");
    expect(tags[2].text).toBe("Low (0 pts)");
  });
});

describe("Step 2 incident paging", () => {
  const incidentTexts = (view) =>
    view.blocks
      .filter((b) => b.type === "context")
      .map((b) => b.elements[0].text)
      .filter((t) => t.startsWith("- Type"));
  const pager = (view) => view.blocks.find((b) => b.block_id === "incident_pagination");

  it("shows 5 incidents per page with a next button on page 1", () => {
    const view = buildStep2View(seed(lowRisk), incidents(12));
    expect(incidentTexts(view)).toHaveLength(5);
    expect(JSON.stringify(view.blocks)).not.toContain("more incidents");
    expect(pager(view).elements.map((e) => [e.action_id, e.text.text])).toEqual([
      ["wizard_incidents_next", "Next 5 ›"],
    ]);
    expect(JSON.parse(view.private_metadata)).toMatchObject({ step: 2, incidentPage: 1 });
  });

  it("shows prev and next on a middle page and clamps out-of-range pages", () => {
    const wizardId = seed(lowRisk);
    const middle = buildStep2View(wizardId, incidents(12), { incidentPage: 2 });
    expect(incidentTexts(middle)[0]).toBe("- Type5: Desc5");
    expect(pager(middle).elements.map((e) => e.action_id)).toEqual([
      "wizard_incidents_prev",
      "wizard_incidents_next",
    ]);
    const last = buildStep2View(wizardId, incidents(12), { incidentPage: 99 });
    expect(JSON.parse(last.private_metadata).incidentPage).toBe(3);
    expect(incidentTexts(last)).toHaveLength(2);
    expect(pager(last).elements.map((e) => [e.action_id, e.text.text])).toEqual([
      ["wizard_incidents_prev", "‹ Prev 5"],
    ]);
  });

  it("remembers the page in state so Back returns to it", () => {
    const wizardId = seed(lowRisk, { incidentReports: incidents(12) });
    buildStep2View(wizardId, null, { incidentPage: 3 });
    expect(JSON.parse(buildStep2View(wizardId).private_metadata).incidentPage).toBe(3);
  });

  it("omits the pager when everything fits on one page", () => {
    const view = buildStep2View(seed(lowRisk), incidents(5));
    expect(pager(view)).toBeUndefined();
  });
});

describe("Step 4 contact cards", () => {
  it("renders one card per contact with a select button", () => {
    const wizardId = seed(lowRisk);
    const view = buildStep4View(wizardId, contacts);
    const cards = view.blocks.filter((b) => b.type === "card");
    expect(cards).toHaveLength(2);
    expect(cards[0].title.text).toBe("Jane Doe");
    expect(cards[0].body.text).toContain("jane@carrier.com");
    expect(cards[0].body.text).toContain("Dispatcher");
    expect(cards[0].actions).toHaveLength(1);
    expect(cards[0].actions[0]).toMatchObject({ type: "button", action_id: "select_contact", value: "contact_0" });
    expect(cards[1].actions[0].value).toBe("contact_1");
    expect(view.blocks.some((b) => b.accessory?.type === "static_select")).toBe(false);
    expect(wizardState.get(wizardId).contactEmails).toEqual({
      contact_0: "jane@carrier.com",
      contact_1: "bob@carrier.com",
    });
    const input = view.blocks.find((b) => b.type === "input");
    expect(input.block_id).toBe("manual_email_block");
  });

  it("caps contacts at 10 cards", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ FirstName: `C${i}`, Email: `c${i}@x.com` }));
    const view = buildStep4View(seed(lowRisk), many);
    expect(view.blocks.filter((b) => b.type === "card")).toHaveLength(10);
  });

  it("select_contact stores the email and updates the view with a selected alert", async () => {
    const wizardId = seed(lowRisk);
    const view = buildStep4View(wizardId, contacts);
    const client = fakeClient();
    await getHandler("action", "select_contact")({
      ack: async () => {},
      client,
      body: {
        user: { id: "U1" },
        actions: [{ action_id: "select_contact", value: "contact_1" }],
        view: { id: "V1", hash: "h-1", private_metadata: view.private_metadata },
      },
    });
    expect(wizardState.get(`${wizardId}_selected_email`)).toBe("bob@carrier.com");
    const [update] = client.callsTo("views.update");
    expect(update.args).toMatchObject({ view_id: "V1", hash: "h-1" });
    const alert = update.args.view.blocks.find((b) => b.type === "alert");
    expect(alert.level).toBe("info");
    expect(alert.text.text).toBe("Selected: Bob Ray");
    expect(update.args.view.blocks.filter((b) => b.type === "card")).toHaveLength(2);
    expect(update.args.view.callback_id).toBe("carrier_wizard_step4");
  });
});

describe("modal limits", () => {
  const huge = {
    ...highRisk,
    CompanyName: "Y".repeat(400),
    RiskAssessmentDetails: {
      ...highRisk.RiskAssessmentDetails,
      Safety: {
        TotalPoints: 500,
        Infractions: Array.from({ length: 200 }, (_, i) => ({ RuleText: `Rule ${i}`, Points: 5 })),
      },
    },
  };

  it("keeps every step within Slack modal limits", () => {
    const wizardId = seed(huge);
    const longContacts = Array.from({ length: 12 }, (_, i) => ({
      FirstName: "N".repeat(200),
      Email: `${"e".repeat(250)}${i}@x.com`,
      Title: "T".repeat(200),
    }));
    const views = [
      buildLoadingView("1", "C1"),
      buildStep1View(huge, "1", "C1", wizardId),
      buildStep2View(wizardId, incidents(40)),
      buildStep3View(wizardId, { vinVerifications: vins(200) }),
      buildStep4View(wizardId, longContacts),
    ];
    for (const view of views) {
      expect(view.blocks.length).toBeLessThanOrEqual(100);
      expect(view.title.text.length).toBeLessThanOrEqual(24);
      for (const b of view.blocks) {
        if (b.type === "header") expect(b.text.text.length).toBeLessThanOrEqual(150);
        if (b.type === "alert") expect(b.text.text.length).toBeLessThanOrEqual(500);
        if (b.type === "card") {
          expect(b.title.text.length).toBeLessThanOrEqual(150);
          expect(b.body.text.length).toBeLessThanOrEqual(200);
        }
        for (const e of b.type === "actions" ? b.elements : []) {
          if (e.confirm) {
            expect(e.confirm.title.text.length).toBeLessThanOrEqual(100);
            expect(e.confirm.text.text.length).toBeLessThanOrEqual(300);
          }
        }
      }
    }
  });
});
