const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");

const { authenticateSaaraProfile } = require("../src/services/saaraAuth");

function fakeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("repairs an existing linked account after registration conflict", async () => {
  const previousSecret = process.env.SAARA_BRIDGE_SECRET;
  const previousBase = process.env.SAARA_API_BASE_URL;
  const previousFetch = global.fetch;
  const bridgeSecret = "test-bridge-secret-for-auth-recovery";
  const profile = {
    id: "b1a00df0-8125-4e42-9c2c-2b39f2d71708",
    username: "test-user",
  };
  const calls = [];

  process.env.SAARA_BRIDGE_SECRET = bridgeSecret;
  process.env.SAARA_API_BASE_URL = "http://saara.test/api/v1";
  global.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    if (url.endsWith("/auth/login")) return fakeResponse(401, {});
    if (url.endsWith("/auth/register")) return fakeResponse(409, {});
    return fakeResponse(200, {
      access_token: "test-access-token",
      expires_in: 3600,
    });
  };

  try {
    const result = await authenticateSaaraProfile(profile);
    const signature = crypto
      .createHmac("sha256", bridgeSecret)
      .update(profile.id)
      .digest("hex");

    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, "http://saara.test/api/v1/auth/bridge/sync");
    assert.deepEqual(calls[2].body, {
      profile_id: profile.id,
      signature,
    });
    assert.equal(result.email, "saara_b1a00df081254e429c2c2b39f2d71708@eternia.internal");
    assert.equal(result.authData.access_token, "test-access-token");
  } finally {
    global.fetch = previousFetch;
    if (previousSecret === undefined) {
      delete process.env.SAARA_BRIDGE_SECRET;
    } else {
      process.env.SAARA_BRIDGE_SECRET = previousSecret;
    }
    if (previousBase === undefined) {
      delete process.env.SAARA_API_BASE_URL;
    } else {
      process.env.SAARA_API_BASE_URL = previousBase;
    }
  }
});

test("refuses to derive an identity without the bridge secret", async () => {
  const previousSecret = process.env.SAARA_BRIDGE_SECRET;
  delete process.env.SAARA_BRIDGE_SECRET;

  try {
    await assert.rejects(
      () => authenticateSaaraProfile({ id: "test-profile" }),
      /SAARA_BRIDGE_SECRET is not configured/,
    );
  } finally {
    if (previousSecret === undefined) {
      delete process.env.SAARA_BRIDGE_SECRET;
    } else {
      process.env.SAARA_BRIDGE_SECRET = previousSecret;
    }
  }
});
