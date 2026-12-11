const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { getIceServerConfig } = require("./turnCredentials");

test("returns STUN servers and reports missing TURN configuration", () => {
  const result = getIceServerConfig("profile-1", {}, 1_000_000);

  assert.equal(result.turnConfigured, false);
  assert.equal(result.iceServers.length, 1);
  assert.equal(result.iceServers[0].urls[0], "stun:stun.l.google.com:19302");
});

test("generates coturn credentials with the configured shared secret", () => {
  const now = 1_000_000;
  const env = {
    TURN_URLS: "turn:relay.example.test:3478?transport=udp, turns:relay.example.test:5349?transport=tcp",
    TURN_SHARED_SECRET: "test-shared-secret",
    TURN_CREDENTIAL_TTL_SECONDS: "600",
  };

  const result = getIceServerConfig("profile-1", env, now);
  const turnServer = result.iceServers[1];
  const expectedUsername = `${Math.floor(now / 1000) + 600}:profile-1`;
  const expectedCredential = crypto
    .createHmac("sha1", env.TURN_SHARED_SECRET)
    .update(expectedUsername)
    .digest("base64");

  assert.equal(result.turnConfigured, true);
  assert.deepEqual(turnServer.urls, [
    "turn:relay.example.test:3478?transport=udp",
    "turns:relay.example.test:5349?transport=tcp",
  ]);
  assert.equal(turnServer.username, expectedUsername);
  assert.equal(turnServer.credential, expectedCredential);
  assert.equal(result.expiresAt, new Date((Math.floor(now / 1000) + 600) * 1000).toISOString());
});

test("rejects incomplete or invalid TURN configuration", () => {
  assert.throws(
    () => getIceServerConfig("profile-1", { TURN_SHARED_SECRET: "secret" }),
    /Configure both TURN_URLS and TURN_SHARED_SECRET/
  );
  assert.throws(
    () =>
      getIceServerConfig("profile-1", {
        TURN_URLS: "stun:stun.example.test:3478",
        TURN_SHARED_SECRET: "secret",
      }),
    /TURN_URLS must contain/
  );
});
