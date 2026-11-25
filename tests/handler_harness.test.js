// Smoke test for the handler harness: proves Bolt handlers registered by
// app.js can be pulled out and invoked with a fake client.
import { describe, it, expect } from "vitest";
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

await import("../app.js");

describe("handler harness", () => {
  it("invokes the /risk handler and records the ephemeral reply", async () => {
    const replies = [];
    const client = fakeClient();
    await getHandler("command", "/risk")({
      command: { text: "", channel_id: "C1", trigger_id: "T1", user_id: "U1" },
      ack: async () => {},
      respond: async (msg) => replies.push(msg),
      client,
    });
    expect(replies[0].response_type).toBe("ephemeral");
    expect(client.calls).toHaveLength(0);
  });

  it("opens the loading modal through the fake client for a valid MC", async () => {
    const client = fakeClient();
    await getHandler("command", "/risk")({
      command: { text: "123456", channel_id: "C1", trigger_id: "T1", user_id: "U1" },
      ack: async () => {},
      respond: async () => {},
      client,
    });
    const open = client.callsTo("views.open")[0];
    expect(open.args.trigger_id).toBe("T1");
    expect(open.args.view.callback_id).toBe("carrier_wizard_loading");
  });

  it("registers view_closed handlers under their own key", () => {
    expect(typeof getHandler("view_closed", "carrier_wizard_step4")).toBe("function");
  });
});
