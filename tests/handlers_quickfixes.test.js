// Handler-level regression tests: no concurrency lock, real error views,
// loading state + hash between steps, Step 4 submit feedback, incident paging.
import { describe, it, expect, beforeEach } from "vitest";
import {
  installMockAxios,
  installMockSlackBolt,
  installMockDb,
  getHandler,
  fakeClient,
} from "./helpers/cjs-mocks.js";

// Endpoint suffix -> async (config) => response | throws
const routes = {};
installMockSlackBolt();
installMockDb({});
installMockAxios({
  request: async (config) => {
    const key = Object.keys(routes).find((k) => config.url.endsWith(k));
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
const { wizardState, buildErrorView } = app.default ?? app;

const notFound = async () => {
  throw Object.assign(new Error("404"), { response: { status: 404, data: {} } });
};
const serverError = async () => {
  throw Object.assign(new Error("500"), { response: { status: 500, data: {} } });
};

function clearRoutes() {
  for (const k of Object.keys(routes)) delete routes[k];
}

// views.update returns hash-1, hash-2, ... so tests can follow the chain.
function hashingClient(extra = {}) {
  let n = 0;
  return fakeClient({
    "views.update": () => ({ ok: true, view: { id: "V1", hash: `hash-${++n}` } }),
    ...extra,
  });
}

function seedState(wizardId = "wiz_t", extra = {}) {
  wizardState.set(wizardId, {
    carrierData: { CompanyName: "Acme Freight" },
    mcNumber: "123456",
    channelId: "C1",
    ...extra,
  });
  return wizardId;
}

function actionBody(metadata, hash = "hash-0") {
  return {
    user: { id: "U1" },
    view: { id: "V1", hash, private_metadata: JSON.stringify(metadata) },
  };
}

const viewText = (view) => JSON.stringify(view);

beforeEach(() => {
  clearRoutes();
  wizardState.clear();
});

describe("concurrency lock removed", () => {
  it("lets two /risk runs in the same channel both open a modal", async () => {
    routes["GetCarrierData"] = async () => ({ data: {} });
    routes["GetCarrierRiskAssessment"] = async () => ({ data: {} });
    const client = fakeClient();
    const run = () =>
      getHandler("command", "/risk")({
        command: { text: "123456", channel_id: "C1", trigger_id: "T1", user_id: "U1" },
        ack: async () => {},
        respond: async () => {},
        client,
      });
    await run();
    await run();
    expect(client.callsTo("views.open")).toHaveLength(2);
  });

  it("no longer exports the lock helpers", () => {
    const mod = app.default ?? app;
    expect(mod.hasActiveAssessment).toBeUndefined();
    expect(mod.setActiveAssessment).toBeUndefined();
    expect(mod.clearActiveAssessment).toBeUndefined();
    expect(mod.activeAssessments).toBeUndefined();
  });
});

describe("buildErrorView and /risk error views", () => {
  it("defaults to the session-expired message", () => {
    const view = buildErrorView("Oops");
    expect(view.title.text).toBe("Oops");
    expect(viewText(view)).toContain("Session expired. Please start a new assessment.");
  });

  async function riskErrorView() {
    const client = fakeClient();
    await getHandler("command", "/risk")({
      command: { text: "123456", channel_id: "C1", trigger_id: "T1", user_id: "U1" },
      ack: async () => {},
      respond: async () => {},
      client,
    });
    return client.callsTo("views.update")[0].args.view;
  }

  it("shows not-found reason in the modal", async () => {
    routes["GetCarrierData"] = notFound;
    routes["GetCarrierRiskAssessment"] = notFound;
    const text = viewText(await riskErrorView());
    expect(text).toContain("Carrier MC123456 not found");
    expect(text).not.toContain("Session expired");
  });

  it("shows API-error reason in the modal", async () => {
    routes["GetCarrierData"] = serverError;
    routes["GetCarrierRiskAssessment"] = serverError;
    const text = viewText(await riskErrorView());
    expect(text).toContain("An API error occurred");
    expect(text).not.toContain("Session expired");
  });
});

describe("loading view and hash between wizard steps", () => {
  const cases = [
    { step: 1, route: "GetCarrierIncidentReports", data: { IncidentReports: [] } },
    { step: 2, route: "GetCarrierVINVerifications", data: { VINVerifications: [] } },
    { step: 3, route: "GetCarrierContacts", data: { Carrier: { Contacts: [] } } },
  ];

  for (const { step, route, data } of cases) {
    it(`wizard_next from step ${step} shows loading first, then the step, chaining hashes`, async () => {
      routes[route] = async () => ({ data });
      const wizardId = seedState();
      const client = hashingClient();
      await getHandler("action", "wizard_next")({
        ack: async () => {},
        body: actionBody({ wizardId, step }),
        client,
      });
      const updates = client.callsTo("views.update");
      expect(updates).toHaveLength(2);
      expect(updates[0].args.view.callback_id).toBe("carrier_wizard_loading");
      expect(updates[0].args.hash).toBe("hash-0");
      expect(updates[1].args.view.callback_id).not.toBe("carrier_wizard_loading");
      expect(updates[1].args.hash).toBe("hash-1");
    });
  }

  it("wizard_next from step 3 keeps contacts in state for the invite confirmation", async () => {
    const contacts = [{ FirstName: "Jane", LastName: "Doe", Email: "jane@acme.test" }];
    routes["GetCarrierContacts"] = async () => ({ data: { Carrier: { Contacts: contacts } } });
    const wizardId = seedState();
    await getHandler("action", "wizard_next")({
      ack: async () => {},
      body: actionBody({ wizardId, step: 3 }),
      client: hashingClient(),
    });
    expect(wizardState.get(wizardId).contacts).toEqual(contacts);
  });

  it("does not show the step if the loading update fails (stale view)", async () => {
    routes["GetCarrierIncidentReports"] = async () => ({ data: { IncidentReports: [] } });
    const wizardId = seedState();
    const client = fakeClient({
      "views.update": () => {
        throw new Error("hash_conflict");
      },
    });
    await getHandler("action", "wizard_next")({
      ack: async () => {},
      body: actionBody({ wizardId, step: 1 }),
      client,
    });
    expect(client.callsTo("views.update")).toHaveLength(1);
  });

  it("wizard_back passes body.view.hash", async () => {
    const wizardId = seedState();
    const client = hashingClient();
    await getHandler("action", "wizard_back")({
      ack: async () => {},
      body: actionBody({ wizardId, step: 3 }, "hash-back"),
      client,
    });
    expect(client.callsTo("views.update")[0].args.hash).toBe("hash-back");
  });

  it("VIN paging passes body.view.hash", async () => {
    const wizardId = seedState("wiz_t", { vinVerifications: Array(25).fill({}) });
    for (const id of ["wizard_vins_next", "wizard_vins_prev"]) {
      const client = hashingClient();
      await getHandler("action", id)({
        ack: async () => {},
        body: actionBody({ wizardId, vinPage: 1 }, "hash-vin"),
        client,
      });
      expect(client.callsTo("views.update")[0].args.hash).toBe("hash-vin");
    }
  });
});

describe("incident paging handlers", () => {
  async function page(actionId, incidentPage) {
    const wizardId = seedState("wiz_t", { incidentReports: Array(12).fill({}) });
    const client = hashingClient();
    await getHandler("action", actionId)({
      ack: async () => {},
      body: actionBody({ wizardId, step: 2, incidentPage }, "hash-inc"),
      client,
    });
    const update = client.callsTo("views.update")[0];
    expect(update.args.hash).toBe("hash-inc");
    expect(update.args.view_id).toBe("V1");
    return wizardState.get(wizardId).incidentPage;
  }

  it("next advances and clamps at the last page", async () => {
    expect(await page("wizard_incidents_next", 1)).toBe(2);
    expect(await page("wizard_incidents_next", 3)).toBe(3);
  });

  it("prev goes back and clamps at page 1", async () => {
    expect(await page("wizard_incidents_prev", 3)).toBe(2);
    expect(await page("wizard_incidents_prev", 1)).toBe(1);
  });

  it("shows the error view when the session is gone", async () => {
    const client = hashingClient();
    await getHandler("action", "wizard_incidents_next")({
      ack: async () => {},
      body: actionBody({ wizardId: "missing", incidentPage: 1 }),
      client,
    });
    expect(viewText(client.callsTo("views.update")[0].args.view)).toContain("Session expired");
  });
});

describe("Step 4 submit feedback", () => {
  async function submit({ email, seed = true, selected } = {}) {
    const wizardId = "wiz_t";
    if (seed) {
      seedState(wizardId, {
        contacts: [{ FirstName: "Jane", LastName: "Doe", Email: "jane@acme.test" }],
      });
    }
    if (selected) wizardState.set(`${wizardId}_selected_email`, selected);
    const acks = [];
    const client = fakeClient();
    await getHandler("view", "carrier_wizard_step4")({
      ack: async (r) => acks.push(r),
      body: { user: { id: "U1" }, view: { id: "V4" } },
      view: {
        id: "V4",
        private_metadata: JSON.stringify({ wizardId }),
        state: { values: { manual_email_block: { manual_email_input: { value: email } } } },
      },
      client,
    });
    return { acks, client };
  }

  it("acks with a sending view, then shows success with the contact name", async () => {
    routes["EmailPacketInvitation"] = async () => ({ data: {} });
    const { acks, client } = await submit({ selected: "jane@acme.test" });
    expect(acks[0].response_action).toBe("update");
    expect(viewText(acks[0].view)).toContain("Sending invite");
    const update = client.callsTo("views.update")[0];
    expect(update.args.view_id).toBe("V4");
    expect(viewText(update.args.view)).toContain("Invite sent to Jane Doe");
    const post = client.callsTo("chat.postMessage")[0];
    expect(post.args.text).toContain("Acme Freight");
    expect(post.args.text).toContain("MC123456");
    expect(post.args.text).toContain("<@U1>");
    expect(post.args.text).not.toContain("jane@acme.test");
    expect(wizardState.has("wiz_t")).toBe(false);
  });

  it("falls back to the email when no contact name matches", async () => {
    routes["EmailPacketInvitation"] = async () => ({ data: {} });
    const { client } = await submit({ email: "ops@other.test" });
    expect(viewText(client.callsTo("views.update")[0].args.view)).toContain(
      "Invite sent to ops@other.test",
    );
    expect(client.callsTo("chat.postMessage")[0].args.text).not.toContain("ops@other.test");
  });

  it("on failure shows the error in the modal and DMs the requester ephemerally", async () => {
    routes["EmailPacketInvitation"] = serverError;
    const { acks, client } = await submit({ email: "ops@other.test" });
    expect(acks[0].response_action).toBe("update");
    expect(viewText(client.callsTo("views.update")[0].args.view)).toContain("Failed to send");
    const eph = client.callsTo("chat.postEphemeral")[0];
    expect(eph.args).toMatchObject({ channel: "C1", user: "U1" });
    expect(eph.args.text).toContain("MC123456");
    expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    expect(wizardState.has("wiz_t")).toBe(false);
  });

  it("returns a field error only for a bad email", async () => {
    const { acks } = await submit({ email: "not-an-email" });
    expect(acks[0].response_action).toBe("errors");
    expect(acks[0].errors.manual_email_block).toMatch(/valid email/);
  });

  it("shows an error view, not a field error, when the session expired", async () => {
    const { acks } = await submit({ email: "ops@other.test", seed: false });
    expect(acks[0].response_action).toBe("update");
    expect(viewText(acks[0].view)).toContain("Session expired");
  });
});

describe("dead handlers removed", () => {
  it("has no wizard_send_intellivite action or carrier_wizard submission handler", () => {
    expect(() => getHandler("action", "wizard_send_intellivite")).toThrow();
    expect(() => getHandler("view", "carrier_wizard")).toThrow();
  });
});
