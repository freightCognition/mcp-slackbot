// Handler tests for the Work Object wiring: channel broadcast via
// chat.postMessage, carrierCache, flexpane (entity_details_requested),
// card actions (wo_send_intellivite / wo_decline) and outcome updates.
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import {
  installMockAxios,
  installMockSlackBolt,
  installMockDb,
  installMockSentryNode,
  getHandler,
  fakeClient,
} from "./helpers/cjs-mocks.js";

const routes = {};
const routeHits = [];
const audit = [];
const captured = [];
let auditFails = false;
installMockSlackBolt();
installMockDb({
  logAuditEntry: async (...args) => {
    if (auditFails) throw new Error("db down");
    audit.push(args);
  },
});
installMockSentryNode({ captureException: (err, ctx) => captured.push({ err, ctx }) });
installMockAxios({
  request: async (config) => {
    const key = Object.keys(routes).find((k) => config.url.endsWith(k));
    routeHits.push(key || config.url);
    if (!key) throw Object.assign(new Error("unrouted"), { response: { status: 500 } });
    return routes[key](config);
  },
});

process.env.BEARER_TOKEN ||= "test-bearer";
process.env.REFRESH_TOKEN ||= "test-refresh";
process.env.TOKEN_ENDPOINT_URL ||= "http://localhost/token";
process.env.CLIENT_ID ||= "test-client-id";
process.env.CLIENT_SECRET ||= "test-secret";
process.env.SLACK_SIGNING_SECRET ||= "test-signing";
process.env.SLACK_BOT_TOKEN ||= "xoxb-test";
process.env.SLACK_APP_TOKEN ||= "xapp-test";

const app = await import("../app.js");
const { wizardState, carrierCache } = app.default ?? app;

const PAGE_URL = "https://portal.example.com/c/{mc}";
const ORIGINAL_PAGE_URL = process.env.CARRIER_PAGE_URL;
const notFound = async () => {
  throw Object.assign(new Error("404"), { response: { status: 404, data: {} } });
};

function seedCarrierRoutes() {
  routes["GetCarrierData"] = async () => ({
    data: {
      AssureAdvantage: [
        {
          CarrierDetails: {
            Identity: { legalName: "Acme Freight", businessPhone: "555-111-2222" },
            dotNumber: { Value: "777" },
          },
        },
      ],
    },
  });
  routes["GetCarrierRiskAssessment"] = async () => ({
    data: [{ RiskAssessmentDetails: { TotalPoints: 100 } }],
  });
  routes["GetCarrierIncidentReports"] = async () => ({
    data: { IncidentReports: [{ IncidentType: "Cargo Theft", Description: "Stolen load" }] },
  });
  routes["GetCarrierContacts"] = async () => ({
    data: {
      Carrier: {
        Contacts: [{ FirstName: "Jane", LastName: "Doe", Email: "jane@acme.test" }],
      },
    },
  });
}

async function runRisk(client, respondCalls = []) {
  await getHandler("command", "/risk")({
    command: { text: "123456", channel_id: "C1", trigger_id: "T1", user_id: "U1" },
    ack: async () => {},
    respond: async (msg) => respondCalls.push(msg),
    client,
  });
  return respondCalls;
}

function cardActionBody(actionId, extra = {}) {
  return {
    user: { id: "U2" },
    trigger_id: "TRIG",
    actions: [{ action_id: actionId, value: "123456" }],
    container: { type: "message_attachment", channel_id: "C1", message_ts: "111.222" },
    channel: { id: "C1" },
    ...extra,
  };
}

const json = (v) => JSON.stringify(v);
const outcomeField = (args) =>
  args.metadata.entities[0].entity_payload.custom_fields.find((f) => f.key === "outcome");

beforeEach(() => {
  for (const k of Object.keys(routes)) delete routes[k];
  routeHits.length = 0;
  audit.length = 0;
  captured.length = 0;
  auditFails = false;
  wizardState.clear();
  carrierCache.clear();
  process.env.CARRIER_PAGE_URL = PAGE_URL;
  seedCarrierRoutes();
});

afterAll(() => {
  if (ORIGINAL_PAGE_URL === undefined) delete process.env.CARRIER_PAGE_URL;
  else process.env.CARRIER_PAGE_URL = ORIGINAL_PAGE_URL;
});

describe("/risk channel broadcast", () => {
  it("posts a Work Object card via chat.postMessage when CARRIER_PAGE_URL is set", async () => {
    const client = fakeClient();
    const respondCalls = await runRisk(client);
    const post = client.callsTo("chat.postMessage")[0].args;
    expect(post.channel).toBe("C1");
    expect(post.text).toContain("Acme Freight");
    expect(post.blocks).toBeUndefined();
    const entity = post.metadata.entities[0];
    expect(entity.entity_type).toBe("slack#/entities/item");
    expect(entity.external_ref.id).toBe("123456");
    expect(json(entity)).not.toContain("555-111-2222");
    expect(respondCalls.filter((m) => m.response_type === "in_channel")).toHaveLength(0);
  });

  it("posts classic blocks when CARRIER_PAGE_URL is unset", async () => {
    delete process.env.CARRIER_PAGE_URL;
    const client = fakeClient();
    await runRisk(client);
    const post = client.callsTo("chat.postMessage")[0].args;
    expect(post.blocks.length).toBeGreaterThan(0);
    expect(post.metadata).toBeUndefined();
  });

  it("stores the broadcast in the wizard state and carrierCache", async () => {
    const client = fakeClient({
      "chat.postMessage": { ok: true, channel: "C1", ts: "999.1" },
    });
    await runRisk(client);
    const [state] = [...wizardState.values()].filter((v) => v && v.mcNumber);
    expect(state.broadcast).toMatchObject({ channel: "C1", ts: "999.1", isWorkObject: true });
    const entry = carrierCache.get("123456");
    expect(entry.broadcast).toMatchObject({ channel: "C1", ts: "999.1" });
    expect(entry.data.CompanyName).toBe("Acme Freight");
    expect(entry.expiresAt).toBeGreaterThan(Date.now() + 59 * 60 * 1000);
  });

  it("falls back to respond(in_channel) when chat.postMessage fails", async () => {
    const client = fakeClient({
      "chat.postMessage": () => {
        throw Object.assign(new Error("not_in_channel"), { data: { error: "not_in_channel" } });
      },
    });
    const respondCalls = await runRisk(client);
    const fallback = respondCalls.find((m) => m.response_type === "in_channel");
    expect(fallback.blocks.length).toBeGreaterThan(0);
    expect(fallback.text).toContain("Acme Freight");
    expect(captured.some((c) => c.ctx?.tags?.source === "work-objects")).toBe(true);
  });
});

describe("entity_details_requested", () => {
  const event = {
    type: "entity_details_requested",
    user: "U3",
    trigger_id: "TRIG-FLEX",
    external_ref: { id: "123456", type: "carrier" },
  };

  it("serves cached carrier data to entity.presentDetails", async () => {
    const client = fakeClient();
    await runRisk(client);
    routeHits.length = 0;
    await getHandler("event", "entity_details_requested")({ event, client });
    const call = client.callsTo("entity.presentDetails")[0].args;
    expect(call.trigger_id).toBe("TRIG-FLEX");
    expect(call.metadata.entities).toBeUndefined();
    expect(call.metadata.app_unfurl_url).toBeUndefined();
    expect(call.metadata.external_ref.id).toBe("123456");
    expect(json(call.metadata)).toContain("Stolen load");
    expect(routeHits).not.toContain("GetCarrierData");
  });

  it("re-fetches when the cached entry is past the 60-minute TTL", async () => {
    const client = fakeClient();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await runRisk(client);
      carrierCache.get("123456").data = { CompanyName: "Old" };
      routeHits.length = 0;
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      await getHandler("event", "entity_details_requested")({ event, client });
    } finally {
      vi.useRealTimers();
    }
    expect(routeHits).toContain("GetCarrierData");
    const call = client.callsTo("entity.presentDetails")[0].args;
    expect(call.metadata.entity_payload.attributes.title.text).toBe("Acme Freight");
  });

  it("sends a not_found error when the carrier does not exist", async () => {
    routes["GetCarrierData"] = notFound;
    routes["GetCarrierRiskAssessment"] = notFound;
    const client = fakeClient();
    await getHandler("event", "entity_details_requested")({ event, client });
    expect(client.callsTo("entity.presentDetails")[0].args).toEqual({
      trigger_id: "TRIG-FLEX",
      error: { status: "not_found" },
    });
  });

  it("reports failures to Sentry and sends internal_error", async () => {
    let n = 0;
    const client = fakeClient({
      "entity.presentDetails": (args) => {
        if (n++ === 0) throw new Error("invalid_metadata");
        return { ok: true, args };
      },
    });
    await getHandler("event", "entity_details_requested")({ event, client });
    expect(captured[0].ctx.tags.source).toBe("work-objects");
    expect(client.callsTo("entity.presentDetails")[1].args.error).toEqual({
      status: "internal_error",
    });
  });
});

describe("wo_send_intellivite", () => {
  it("opens a loading modal, then Step 4 with contacts for a new wizard", async () => {
    const client = fakeClient();
    await getHandler("action", "wo_send_intellivite")({
      ack: async () => {},
      body: cardActionBody("wo_send_intellivite"),
      client,
    });
    const open = client.callsTo("views.open")[0].args;
    expect(open.trigger_id).toBe("TRIG");
    const { wizardId } = JSON.parse(open.view.private_metadata);
    const update = client.callsTo("views.update")[0].args;
    expect(update.view_id).toBe("V_TEST");
    expect(json(update.view)).toContain("Jane Doe");
    const state = wizardState.get(wizardId);
    expect(state.mcNumber).toBe("123456");
    expect(state.channelId).toBe("C1");
    expect(state.broadcast).toMatchObject({ channel: "C1", ts: "111.222" });
  });
});

describe("decline outcome", () => {
  it("wo_decline audits and updates the card in place", async () => {
    const client = fakeClient();
    await getHandler("action", "wo_decline")({
      ack: async () => {},
      body: cardActionBody("wo_decline"),
      client,
    });
    expect(audit).toEqual([["U2", "123456", "decline"]]);
    const upd = client.callsTo("chat.update")[0].args;
    expect(upd).toMatchObject({ channel: "C1", ts: "111.222" });
    expect(outcomeField(upd)).toMatchObject({ value: "Declined", tag_color: "red" });
    expect(upd.text).toContain("Declined by <@U2>");
    expect(client.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("falls back to a separate post when chat.update fails", async () => {
    const client = fakeClient({
      "chat.update": () => {
        throw new Error("cant_update_message");
      },
    });
    await getHandler("action", "wo_decline")({
      ack: async () => {},
      body: cardActionBody("wo_decline"),
      client,
    });
    expect(client.callsTo("chat.postMessage")[0].args.text).toContain("voted no");
  });

  // Regression: Slack can drop Work Object metadata yet return ok:true with a
  // warning, so the card never shows the outcome.
  it("falls back to a separate post when chat.update succeeds with a warning", async () => {
    const client = fakeClient({
      "chat.update": { ok: true, warning: "invalid_metadata_format" },
    });
    await getHandler("action", "wo_decline")({
      ack: async () => {},
      body: cardActionBody("wo_decline"),
      client,
    });
    expect(client.callsTo("chat.postMessage")[0].args.text).toContain("voted no");
    expect(captured.some((c) => c.err.message === "Slack response warning")).toBe(true);
  });

  it("wizard_decline appends a context block to a classic broadcast and keeps the modal swap", async () => {
    wizardState.set("wiz_d", {
      carrierData: { CompanyName: "Acme Freight" },
      mcNumber: "123456",
      channelId: "C1",
      broadcast: {
        channel: "C1",
        ts: "5.5",
        isWorkObject: false,
        text: "orig",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "x" } }],
      },
    });
    const client = fakeClient();
    await getHandler("action", "wizard_decline")({
      ack: async () => {},
      body: { user: { id: "U1" }, view: { id: "V1", private_metadata: json({ wizardId: "wiz_d" }) } },
      client,
    });
    const upd = client.callsTo("chat.update")[0].args;
    expect(upd).toMatchObject({ channel: "C1", ts: "5.5" });
    expect(upd.blocks).toHaveLength(2);
    expect(json(upd.blocks[1])).toContain("Declined by <@U1>");
    expect(client.callsTo("views.update")[0].args.view.title.text).toBe("Declined");
    expect(audit).toEqual([["U1", "123456", "decline"]]);
  });

  it("wizard_decline without a stored broadcast posts a separate message", async () => {
    wizardState.set("wiz_e", {
      carrierData: { CompanyName: "Acme Freight" },
      mcNumber: "123456",
      channelId: "C1",
    });
    const client = fakeClient();
    await getHandler("action", "wizard_decline")({
      ack: async () => {},
      body: { user: { id: "U1" }, view: { id: "V1", private_metadata: json({ wizardId: "wiz_e" }) } },
      client,
    });
    expect(client.callsTo("chat.update")).toHaveLength(0);
    expect(client.callsTo("chat.postMessage")[0].args.text).toContain("voted no");
  });
});

describe("invite outcome", () => {
  it("updates the Work Object card on success without exposing the email", async () => {
    routes["EmailPacketInvitation"] = async () => ({ data: {} });
    wizardState.set("wiz_i", {
      carrierData: { CompanyName: "Acme Freight", RiskAssessmentDetails: { TotalPoints: 100 } },
      mcNumber: "123456",
      channelId: "C1",
      contacts: [],
      broadcast: { channel: "C1", ts: "7.7", isWorkObject: true, text: "orig" },
    });
    const client = fakeClient();
    await getHandler("view", "carrier_wizard_step4")({
      ack: async () => {},
      body: { user: { id: "U1" }, view: { id: "V4" } },
      view: {
        id: "V4",
        private_metadata: json({ wizardId: "wiz_i" }),
        state: { values: { manual_email_block: { manual_email_input: { value: "ops@acme.test" } } } },
      },
      client,
    });
    const upd = client.callsTo("chat.update")[0].args;
    expect(upd).toMatchObject({ channel: "C1", ts: "7.7" });
    expect(outcomeField(upd)).toMatchObject({ value: "Invite sent", tag_color: "green" });
    expect(json(upd)).not.toContain("ops@acme.test");
    expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    expect(audit).toEqual([["U1", "123456", "invite"]]);
  });
});

// Regressions from the branch code review.
describe("review fixes", () => {
  const flexEvent = {
    type: "entity_details_requested",
    user: "U3",
    trigger_id: "TRIG-FLEX",
    external_ref: { id: "123456", type: "carrier" },
  };
  const hang = () => new Promise(() => {});

  it("presents the flexpane before the trigger expires when incidents are slow", async () => {
    const client = fakeClient();
    await runRisk(client);
    routes["GetCarrierIncidentReports"] = hang;
    vi.useFakeTimers();
    try {
      const done = getHandler("event", "entity_details_requested")({ event: flexEvent, client });
      await vi.advanceTimersByTimeAsync(2500);
      await done;
    } finally {
      vi.useRealTimers();
    }
    const call = client.callsTo("entity.presentDetails")[0].args;
    expect(call.metadata).toBeDefined();
    // Never-loaded incidents must not read as a clean record.
    expect(json(call.metadata)).not.toContain("No incident reports found");
    expect(json(call.metadata)).toContain("not loaded");
  });

  it("fetches incidents alongside the carrier so both fit the deadline on a cold cache", async () => {
    // Each call takes 1.2s: sequential fetches (2.4s+) would miss the 2s deadline.
    const slow = (route) => {
      const original = routes[route];
      routes[route] = (config) =>
        new Promise((r) => setTimeout(r, 1200)).then(() => original(config));
    };
    ["GetCarrierData", "GetCarrierRiskAssessment", "GetCarrierIncidentReports"].forEach(slow);
    const client = fakeClient();
    vi.useFakeTimers();
    try {
      const done = getHandler("event", "entity_details_requested")({ event: flexEvent, client });
      await vi.advanceTimersByTimeAsync(2500);
      await done;
    } finally {
      vi.useRealTimers();
    }
    const call = client.callsTo("entity.presentDetails")[0].args;
    expect(json(call.metadata)).toContain("Stolen load");
    expect(carrierCache.get("123456").incidents).toHaveLength(1);
  });

  it("sends a timeout error when the carrier fetch misses the trigger deadline", async () => {
    routes["GetCarrierData"] = hang;
    routes["GetCarrierRiskAssessment"] = hang;
    const client = fakeClient();
    vi.useFakeTimers();
    try {
      const done = getHandler("event", "entity_details_requested")({ event: flexEvent, client });
      await vi.advanceTimersByTimeAsync(2500);
      await done;
    } finally {
      vi.useRealTimers();
    }
    expect(client.callsTo("entity.presentDetails")[0].args).toEqual({
      trigger_id: "TRIG-FLEX",
      error: { status: "timeout" },
    });
  });

  it("wizard step 2 stores fetched incidents in the carrier cache for the flexpane", async () => {
    const client = fakeClient();
    await runRisk(client);
    const [wizardId] = [...wizardState.keys()];
    await getHandler("action", "wizard_next")({
      ack: async () => {},
      body: {
        user: { id: "U1" },
        view: { id: "V1", hash: "h", private_metadata: JSON.stringify({ wizardId, step: 1 }) },
      },
      client,
    });
    expect(carrierCache.get("123456").incidents).toEqual([
      { IncidentType: "Cargo Theft", Description: "Stolen load" },
    ]);
  });

  it("a card-launched Step 4 has no Back button (steps 2-3 were never loaded)", async () => {
    const client = fakeClient();
    await getHandler("action", "wo_send_intellivite")({
      ack: async () => {},
      body: cardActionBody("wo_send_intellivite"),
      client,
    });
    expect(json(client.callsTo("views.update")[0].args.view)).not.toContain("wizard_back");
  });

  it("a flexpane action in another channel never updates the cached card", async () => {
    const client = fakeClient({ "chat.postMessage": { ok: true, channel: "C1", ts: "999.1" } });
    await runRisk(client);
    client.calls.length = 0;
    await getHandler("action", "wo_decline")({
      ack: async () => {},
      body: cardActionBody("wo_decline", {
        container: { type: "entity_detail", channel_id: "C2" },
        channel: { id: "C2" },
      }),
      client,
    });
    expect(client.callsTo("chat.update")).toHaveLength(0);
    expect(client.callsTo("chat.postMessage")[0].args.channel).toBe("C2");
  });

  it("selecting a contact clears a typed email; submit reads the current email block", async () => {
    const client = fakeClient();
    await getHandler("action", "wo_send_intellivite")({
      ack: async () => {},
      body: cardActionBody("wo_send_intellivite"),
      client,
    });
    const step4 = client.callsTo("views.update")[0].args.view;
    const { wizardId } = JSON.parse(step4.private_metadata);
    await getHandler("action", "select_contact")({
      ack: async () => {},
      body: {
        user: { id: "U2" },
        actions: [{ action_id: "select_contact", value: "contact_0" }],
        view: { id: "V_TEST", hash: "h", private_metadata: step4.private_metadata },
      },
      client,
    });
    const rebuilt = client.callsTo("views.update").at(-1).args.view;
    const input = rebuilt.blocks.find((b) => b.type === "input");
    // A new block_id makes Slack drop the previously typed value.
    expect(input.block_id).not.toBe("manual_email_block");

    // Submit reads the email from whatever manual block id is current.
    let inviteConfig;
    routes["EmailPacketInvitation"] = async (config) => {
      inviteConfig = config;
      return { data: {} };
    };
    const acks = [];
    await getHandler("view", "carrier_wizard_step4")({
      ack: async (r) => acks.push(r),
      body: { user: { id: "U2" }, view: { id: "V_TEST" } },
      view: {
        id: "V_TEST",
        private_metadata: JSON.stringify({ wizardId }),
        state: { values: { [input.block_id]: { manual_email_input: { value: "typed@acme.test" } } } },
      },
      client,
    });
    expect(acks[0].response_action).toBe("update");
    expect(json(routeHits)).toContain("EmailPacketInvitation");
    expect(json(inviteConfig)).toContain("typed@acme.test");
  });
});

// Second review round: outcome reporting, Sentry coverage and error branches.
const serverError = async () => {
  throw Object.assign(new Error("500"), { response: { status: 500, data: {} } });
};
const boom = (message) => () => {
  throw Object.assign(new Error(message), { data: { error: message } });
};
const tags = (c) => c.ctx?.tags ?? {};
const flexEventFor = (id) => ({
  type: "entity_details_requested",
  user: "U3",
  trigger_id: "TRIG-FLEX",
  external_ref: { id, type: "carrier" },
});
const runFlex = (client, id = "123456") =>
  getHandler("event", "entity_details_requested")({ event: flexEventFor(id), client });
const runCard = (actionId, client, extra) =>
  getHandler("action", actionId)({ ack: async () => {}, body: cardActionBody(actionId, extra), client });
const runWizardDecline = (client, wizardId) =>
  getHandler("action", "wizard_decline")({
    ack: async () => {},
    body: { user: { id: "U1" }, view: { id: "V1", private_metadata: json({ wizardId }) } },
    client,
  });
const runStep4 = (client, wizardId, email = "ops@acme.test") =>
  getHandler("view", "carrier_wizard_step4")({
    ack: async () => {},
    body: { user: { id: "U1" }, view: { id: "V4" } },
    view: {
      id: "V4",
      private_metadata: json({ wizardId }),
      state: { values: { manual_email_block: { manual_email_input: { value: email } } } },
    },
    client,
  });
const seedWizard = (wizardId, extra = {}) =>
  wizardState.set(wizardId, {
    carrierData: { CompanyName: "Acme Freight" },
    mcNumber: "123456",
    channelId: "C1",
    contacts: [],
    ...extra,
  });

describe("outcome delivery is reported", () => {
  it("wizard_decline says the channel was not notified when the fallback post fails", async () => {
    seedWizard("wiz_f");
    const client = fakeClient({ "chat.postMessage": boom("channel_not_found") });
    await runWizardDecline(client, "wiz_f");
    const text = json(client.callsTo("views.update")[0].args.view);
    expect(text).not.toContain("Message posted to channel");
    expect(text).toContain("could not be notified");
    expect(captured.some((c) => c.ctx?.extra?.step === "fallback_post" && tags(c).source === "work-objects")).toBe(true);
  });

  it("wizard_decline confirms the channel post on success", async () => {
    seedWizard("wiz_ok");
    const client = fakeClient();
    await runWizardDecline(client, "wiz_ok");
    expect(json(client.callsTo("views.update")[0].args.view)).toContain("Message posted to channel");
  });

  it("wo_decline tells the clicker the result ephemerally", async () => {
    const client = fakeClient();
    await runCard("wo_decline", client);
    const eph = client.callsTo("chat.postEphemeral")[0].args;
    expect(eph).toMatchObject({ channel: "C1", user: "U2" });
    expect(eph.text).toContain("MC123456");
    expect(eph.text).not.toContain("could not be notified");
  });

  it("wo_decline tells the clicker when the channel could not be notified", async () => {
    const client = fakeClient({ "chat.update": boom("cant_update_message"), "chat.postMessage": boom("not_in_channel") });
    await runCard("wo_decline", client);
    expect(client.callsTo("chat.postEphemeral")[0].args.text).toContain("could not be notified");
  });

  it("wo_decline with a failed carrier lookup posts instead of rebuilding the card", async () => {
    routes["GetCarrierData"] = serverError;
    routes["GetCarrierRiskAssessment"] = serverError;
    const client = fakeClient();
    await runCard("wo_decline", client);
    expect(client.callsTo("chat.update")).toHaveLength(0);
    const post = client.callsTo("chat.postMessage")[0].args.text;
    expect(post).toContain("voted no");
    expect(post).toContain("MC123456");
    expect(audit).toEqual([["U2", "123456", "decline"]]);
  });

  it("a card action on the cached /risk broadcast reuses it", async () => {
    const client = fakeClient({ "chat.postMessage": { ok: true, channel: "C1", ts: "111.222" } });
    await runRisk(client);
    const original = carrierCache.get("123456").broadcast.text;
    await runCard("wo_decline", client);
    const upd = client.callsTo("chat.update")[0].args;
    expect(upd.ts).toBe("111.222");
    expect(upd.text.startsWith(original)).toBe(true);
  });

  it("a classic chat.update that returns a warning does not also post", async () => {
    seedWizard("wiz_c", {
      broadcast: { channel: "C1", ts: "5.5", isWorkObject: false, text: "orig", blocks: [{ type: "divider" }] },
    });
    const client = fakeClient({ "chat.update": { ok: true, warning: "superfluous_charset" } });
    await runWizardDecline(client, "wiz_c");
    expect(client.callsTo("chat.update")).toHaveLength(1);
    expect(client.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("a Work Object broadcast with CARRIER_PAGE_URL unset falls back to a post", async () => {
    delete process.env.CARRIER_PAGE_URL;
    seedWizard("wiz_w", { broadcast: { channel: "C1", ts: "7.7", isWorkObject: true, text: "orig" } });
    const client = fakeClient();
    await runWizardDecline(client, "wiz_w");
    expect(client.callsTo("chat.update")).toHaveLength(0);
    expect(client.callsTo("chat.postMessage")[0].args.text).toContain("voted no");
  });

  it("audit failures reach Sentry tagged op:audit (decline and invite)", async () => {
    auditFails = true;
    routes["EmailPacketInvitation"] = async () => ({ data: {} });
    seedWizard("wiz_a1");
    seedWizard("wiz_a2");
    const client = fakeClient();
    await runWizardDecline(client, "wiz_a1");
    await runStep4(client, "wiz_a2");
    const auditCaptures = captured.filter((c) => tags(c).op === "audit");
    expect(auditCaptures).toHaveLength(2);
    expect(auditCaptures.every((c) => tags(c).source === "slack-bolt")).toBe(true);
  });
});

describe("Step 4 submit feedback", () => {
  it("on invite failure: no audit, no card update, retry text points at /risk or the card", async () => {
    routes["EmailPacketInvitation"] = serverError;
    seedWizard("wiz_x", { broadcast: { channel: "C1", ts: "7.7", isWorkObject: true } });
    const client = fakeClient();
    await runStep4(client, "wiz_x");
    expect(audit).toEqual([]);
    expect(client.callsTo("chat.update")).toHaveLength(0);
    const eph = client.callsTo("chat.postEphemeral")[0].args.text;
    expect(eph).not.toContain("Please try again");
    expect(eph).toContain("/risk");
    expect(eph).toContain("Send Intellivite");
  });

  it("falls back to an ephemeral message when the success view cannot be shown", async () => {
    routes["EmailPacketInvitation"] = async () => ({ data: {} });
    seedWizard("wiz_s");
    const client = fakeClient({ "views.update": boom("not_found") });
    await runStep4(client, "wiz_s");
    expect(captured.some((c) => tags(c).source === "slack-bolt")).toBe(true);
    expect(client.callsTo("chat.postEphemeral")[0].args.text).toContain("Invite sent");
  });

  it("tells the user when the invite went out but the channel was not notified", async () => {
    routes["EmailPacketInvitation"] = async () => ({ data: {} });
    seedWizard("wiz_n");
    const client = fakeClient({ "chat.postMessage": boom("not_in_channel") });
    await runStep4(client, "wiz_n");
    const eph = client.callsTo("chat.postEphemeral").map((c) => c.args.text);
    expect(eph.some((t) => t.includes("not notified"))).toBe(true);
    expect(json(eph)).not.toContain("ops@acme.test");
  });
});

describe("/risk failure handling", () => {
  it("captures a failed respond() fallback and tells the user the channel post failed", async () => {
    const client = fakeClient({ "chat.postMessage": boom("not_in_channel") });
    const calls = [];
    await getHandler("command", "/risk")({
      command: { text: "123456", channel_id: "C1", trigger_id: "T1", user_id: "U1" },
      ack: async () => {},
      respond: async (msg) => {
        calls.push(msg);
        if (msg.response_type === "in_channel") throw new Error("expired_url");
      },
      client,
    });
    expect(captured.some((c) => c.err.message === "expired_url")).toBe(true);
    const eph = calls.find((m) => m.response_type === "ephemeral");
    expect(eph.text).toMatch(/channel/i);
  });

  it("reports a failed Step 1 modal update and drops the wizard state", async () => {
    const client = fakeClient({ "views.update": boom("not_found") });
    const calls = await runRisk(client);
    expect(captured.some((c) => tags(c).source === "slack-bolt" && c.err.message === "not_found")).toBe(true);
    expect(calls.find((m) => m.response_type === "ephemeral").text).toMatch(/wizard/i);
    expect(wizardState.size).toBe(0);
  });

  it("an early Decline waits for the in-flight broadcast and updates it", async () => {
    let resolvePost;
    const client = fakeClient({ "chat.postMessage": () => new Promise((r) => (resolvePost = r)) });
    const risk = runRisk(client);
    await vi.waitFor(() => expect(resolvePost).toBeDefined());
    const [wizardId] = [...wizardState.keys()];
    const decline = runWizardDecline(client, wizardId);
    resolvePost({ ok: true, channel: "C1", ts: "9.9" });
    await Promise.all([risk, decline]);
    expect(client.callsTo("chat.update")[0].args.ts).toBe("9.9");
    expect(client.callsTo("chat.postMessage")).toHaveLength(1);
  });
});

describe("wizard_next failure handling", () => {
  const nextBody = (wizardId) => ({
    user: { id: "U1" },
    view: { id: "V1", hash: "h", private_metadata: json({ wizardId, step: 1 }) },
  });

  it("captures a non-hash_conflict loading-view failure", async () => {
    seedWizard("wiz_l");
    const client = fakeClient({ "views.update": boom("not_found") });
    await getHandler("action", "wizard_next")({ ack: async () => {}, body: nextBody("wiz_l"), client });
    expect(captured.some((c) => tags(c).source === "slack-bolt")).toBe(true);
  });

  it("does not capture a hash_conflict", async () => {
    seedWizard("wiz_h");
    const client = fakeClient({ "views.update": boom("hash_conflict") });
    await getHandler("action", "wizard_next")({ ack: async () => {}, body: nextBody("wiz_h"), client });
    expect(captured).toHaveLength(0);
  });

  it("swaps in an error view when the final update fails after the spinner", async () => {
    seedWizard("wiz_g");
    let n = 0;
    const client = fakeClient({
      "views.update": () => {
        n += 1;
        if (n === 2) throw Object.assign(new Error("invalid_blocks"), { data: { error: "invalid_blocks" } });
        return { ok: true, view: { id: "V1", hash: `hash-${n}` } };
      },
    });
    await getHandler("action", "wizard_next")({ ack: async () => {}, body: nextBody("wiz_g"), client });
    expect(captured.some((c) => tags(c).source === "slack-bolt")).toBe(true);
    const last = client.callsTo("views.update")[2].args.view;
    expect(last.title.text).toBe("Error");
  });
});

describe("wo_send_intellivite error branches", () => {
  it("shows a not-found view and keeps no wizard state", async () => {
    routes["GetCarrierData"] = notFound;
    routes["GetCarrierRiskAssessment"] = notFound;
    const client = fakeClient();
    await runCard("wo_send_intellivite", client);
    expect(json(client.callsTo("views.update")[0].args.view)).toContain("not found in MCP database");
    expect(wizardState.size).toBe(0);
  });

  it("shows an API error view and keeps no wizard state", async () => {
    routes["GetCarrierData"] = serverError;
    routes["GetCarrierRiskAssessment"] = serverError;
    const client = fakeClient();
    await runCard("wo_send_intellivite", client);
    expect(json(client.callsTo("views.update")[0].args.view)).toContain("Could not load carrier data");
    expect(wizardState.size).toBe(0);
  });

  it("renders Step 4 with the load warning when only contacts fail", async () => {
    routes["GetCarrierContacts"] = serverError;
    const client = fakeClient();
    await runCard("wo_send_intellivite", client);
    expect(json(client.callsTo("views.update")[0].args.view)).toContain("Some data could not be loaded");
  });

  it("tells the clicker when the modal cannot open", async () => {
    const client = fakeClient({ "views.open": boom("expired_trigger_id") });
    await runCard("wo_send_intellivite", client);
    expect(client.callsTo("chat.postEphemeral")[0].args).toMatchObject({ channel: "C1", user: "U2" });
  });

  it("captures a failed final Step 4 update", async () => {
    const client = fakeClient({ "views.update": boom("not_found") });
    await runCard("wo_send_intellivite", client);
    expect(captured.some((c) => tags(c).source === "work-objects" && c.err.message === "not_found")).toBe(true);
    expect(wizardState.size).toBe(0);
  });
});

describe("flexpane edge cases", () => {
  it("still presents when the incident fetch fails, marked not loaded", async () => {
    routes["GetCarrierIncidentReports"] = serverError;
    const client = fakeClient();
    await runFlex(client);
    const text = json(client.callsTo("entity.presentDetails")[0].args.metadata);
    expect(text).toContain("not loaded");
    expect(text).not.toContain("No incident reports found");
  });

  it("answers not_found for a non-numeric id without calling the API", async () => {
    const client = fakeClient();
    await runFlex(client, "abc");
    expect(client.callsTo("entity.presentDetails")[0].args.error).toEqual({ status: "not_found" });
    expect(routeHits).toHaveLength(0);
  });

  it("answers internal_error on a non-404 carrier failure", async () => {
    routes["GetCarrierData"] = serverError;
    routes["GetCarrierRiskAssessment"] = serverError;
    const client = fakeClient();
    await runFlex(client);
    expect(client.callsTo("entity.presentDetails")[0].args.error).toEqual({ status: "internal_error" });
  });

  it("answers internal_error when CARRIER_PAGE_URL is unset", async () => {
    delete process.env.CARRIER_PAGE_URL;
    const client = fakeClient();
    await runFlex(client);
    expect(client.callsTo("entity.presentDetails")[0].args.error).toEqual({ status: "internal_error" });
  });

  it("captures a failed error response", async () => {
    const client = fakeClient({ "entity.presentDetails": boom("expired_trigger_id") });
    await runFlex(client, "abc");
    expect(captured.some((c) => tags(c).source === "work-objects" && c.err.message === "expired_trigger_id")).toBe(true);
  });
});

describe("carrierCache", () => {
  it("sweeps expired entries on write", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      carrierCache.set("999", { data: {}, expiresAt: Date.now() + 1000 });
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      await runRisk(fakeClient());
    } finally {
      vi.useRealTimers();
    }
    expect(carrierCache.has("999")).toBe(false);
    expect(carrierCache.has("123456")).toBe(true);
  });

  it("adding incidents keeps the stored broadcast", async () => {
    const client = fakeClient({ "chat.postMessage": { ok: true, channel: "C1", ts: "999.1" } });
    await runRisk(client);
    await runFlex(client);
    const entry = carrierCache.get("123456");
    expect(entry.incidents).toHaveLength(1);
    expect(entry.broadcast).toMatchObject({ channel: "C1", ts: "999.1" });
  });
});
