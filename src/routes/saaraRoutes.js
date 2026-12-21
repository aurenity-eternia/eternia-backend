const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const { supabaseAdmin } = require("../config/supabase");
const {
  authenticateSaaraProfile,
  fetchSaaraApi,
} = require("../services/saaraAuth");

const router = express.Router();
router.use(requireAuth, allowRoles("USER", "ADMIN"));

const SAARA_API_BASE = (
  process.env.SAARA_API_BASE_URL || "https://mizu-z65c.onrender.com/api/v1"
).replace(/\/+$/, "");

// Cache Saara tokens until shortly before their reported expiry.
const tokenCache = new Map();
const inFlightAuth = new Map();

async function authenticateWithSaara(profile) {
  const { email, displayName, authData } =
    await authenticateSaaraProfile(profile);
  const { access_token, expires_in } = authData;

  await supabaseAdmin
    .from("users")
    .update({
      eternia_profile_id: profile.id,
      display_name: displayName,
      last_login_at: new Date().toISOString(),
    })
    .eq("email", email);

  const headers = {
    Authorization: `Bearer ${access_token}`,
    "Content-Type": "application/json",
  };

  tokenCache.set(String(profile.id), {
    headers,
    expiresAt:
      Date.now() +
      Math.max(60_000, (Number(expires_in) || 30 * 60) * 1000 - 60_000),
  });

  return headers;
}
async function getSaaraHeaders(profile, forceRefresh = false) {
  if (!profile?.id) {
    throw new Error("Authenticated Eternia user profile not found.");
  }

  const key = String(profile.id);

  if (!forceRefresh) {
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.headers;
    }
  } else {
    tokenCache.delete(key);
  }

  if (inFlightAuth.has(key)) {
    return inFlightAuth.get(key);
  }

  const promise = authenticateWithSaara(profile).finally(() => {
    inFlightAuth.delete(key);
  });

  inFlightAuth.set(key, promise);
  return promise;
}

// POST /api/user/saara/conversation
router.post("/conversation", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const listRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/conversations`,
      { headers },
    );
    const listText = await listRes.text();
    if (!listRes.ok) {
      return res.status(listRes.status).json({
        message: `Saara Python (${listRes.status}): ${listText}`,
      });
    }

    const listData = listText ? JSON.parse(listText) : {};
    const items = Array.isArray(listData)
      ? listData
      : listData.conversations || [];
    if (items.length > 0) {
      return res.json(items[0]);
    }

    const createRes = await fetch(`${SAARA_API_BASE}/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Saara voice chat" }),
    });

    const createText = await createRes.text();
    if (!createRes.ok) {
      console.error("POST /conversations failed:", createRes.status, createText);
      return res.status(createRes.status).json({
        message: `Saara Python (${createRes.status}): ${createText}`,
      });
    }

    res.json(JSON.parse(createText));
  } catch (err) {
    console.error("POST /conversation proxy error:", err);
    res.status(502).json({ message: err.message });
  }
});

// GET /api/user/saara/history
router.get("/history", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const listRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/conversations`,
      { headers },
    );
    const listText = await listRes.text();
    if (!listRes.ok) {
      return res.status(listRes.status).json({
        message: `Saara Python (${listRes.status}): ${listText}`,
      });
    }

    const listData = listText ? JSON.parse(listText) : {};
    const conversations = Array.isArray(listData)
      ? listData
      : listData.conversations || [];
    const conversationId = conversations[0]?.id;
    if (!conversationId) {
      return res.json({ messages: [] });
    }

    const historyRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/conversations/${encodeURIComponent(conversationId)}/messages?limit=100`,
      { headers },
    );
    const historyText = await historyRes.text();
    if (!historyRes.ok) {
      return res.status(historyRes.status).json({
        message: `Saara Python (${historyRes.status}): ${historyText}`,
      });
    }

    const history = historyText ? JSON.parse(historyText) : {};
    return res.json({ messages: history.messages || [] });
  } catch (err) {
    console.error("GET /history proxy error:", err.message);
    return res.status(502).json({ message: err.message || "Failed to load Saara history." });
  }
});

// GET /api/user/saara/daily-usage
router.get("/daily-usage", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const usageRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/voice/daily-usage`,
      { headers },
    );

    const text = await usageRes.text();
    if (!usageRes.ok) {
      console.error("GET /voice/daily-usage failed:", usageRes.status, text);
      return res.status(usageRes.status).json({
        message: `Saara Python (${usageRes.status}): ${text}`,
      });
    }

    res.json(JSON.parse(text));
  } catch (err) {
    console.error("GET /daily-usage proxy error:", err.message);
    res.status(502).json({ message: err.message });
  }
});

// GET /api/user/saara/memory-consent
router.get("/memory-consent", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const consentRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/memory/consent`,
      { headers },
    );

    const text = await consentRes.text();
    if (!consentRes.ok) {
      console.error("GET /memory/consent failed:", consentRes.status, text);
      return res.status(consentRes.status).json({
        message: `Saara Python (${consentRes.status}): ${text}`,
      });
    }

    res.json(JSON.parse(text));
  } catch (err) {
    console.error("GET /memory-consent proxy error:", err.message);
    res.status(502).json({ message: err.message });
  }
});

// POST /api/user/saara/memory-consent
router.post("/memory-consent", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const saveRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/memory/consent`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ granted: Boolean(req.body?.granted) }),
      },
    );

    const text = await saveRes.text();
    if (!saveRes.ok) {
      console.error("PUT /memory/consent failed:", saveRes.status, text);
      return res.status(saveRes.status).json({
        message: `Saara Python (${saveRes.status}): ${text}`,
      });
    }

    res.json(JSON.parse(text));
  } catch (err) {
    console.error("POST /memory-consent proxy error:", err.message);
    res.status(502).json({ message: err.message });
  }
});

// POST /api/user/saara/ticket
router.post("/ticket", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const ticketRes = await fetchSaaraApi(
      `${SAARA_API_BASE}/voice/session-ticket`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ conversation_id: req.body?.conversationId }),
      },
    );

    if (ticketRes.status === 403) {
      return res
        .status(403)
        .json({ message: "Daily 4-hour chat limit reached." });
    }

    const text = await ticketRes.text();
    if (!ticketRes.ok) {
      console.error("POST /voice/session-ticket failed:", ticketRes.status, text);
      return res.status(ticketRes.status).json({
        message: `Saara Python (${ticketRes.status}): ${text}`,
      });
    }

    const { ticket } = JSON.parse(text);

    const wsUrlObj = new URL(SAARA_API_BASE);
    wsUrlObj.protocol = wsUrlObj.protocol === "https:" ? "wss:" : "ws:";
    wsUrlObj.pathname = `${wsUrlObj.pathname}/voice/live`;

    res.json({ ticket, wsUrl: wsUrlObj.toString() });
  } catch (err) {
    console.error("POST /ticket proxy error:", err.message);
    res.status(502).json({ message: err.message });
  }
});

module.exports = router;