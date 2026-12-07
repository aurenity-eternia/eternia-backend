const express = require("express");
const crypto = require("crypto");
const { requireAuth, allowRoles } = require("../middleware/auth");
const { supabaseAdmin } = require("../config/supabase");

const router = express.Router();
router.use(requireAuth, allowRoles("USER", "ADMIN"));

const SAARA_API_BASE = (
  process.env.SAARA_API_BASE_URL || "http://127.0.0.1:8000/api/v1"
).replace(/\/+$/, "");

const SAARA_BRIDGE_SECRET =
  process.env.SAARA_BRIDGE_SECRET || "eternia-local-saara-bridge-secret-32chars";

// Cache tokens in memory (45 mins) and deduplicate concurrent login calls
const tokenCache = new Map();
const inFlightAuth = new Map();

async function authenticateWithSaara(profile) {
  const cleanId = String(profile.id).replace(/-/g, "");
  const email = `saara_${cleanId}@eternia.internal`;
  const displayName = profile.username || profile.public_id || "Eternia User";
  const password = crypto
    .createHmac("sha256", SAARA_BRIDGE_SECRET)
    .update(String(profile.id))
    .digest("hex");

  let authRes = await fetch(`${SAARA_API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (authRes.status === 401 || authRes.status === 404) {
    authRes = await fetch(`${SAARA_API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, display_name: displayName, password }),
    });

    if (authRes.status === 409) {
      // Find existing user row so we can clean up foreign keys or inspect error
      const { data: existingUser, error: findErr } = await supabaseAdmin
        .from("users")
        .select("id")
        .eq("email", email)
        .maybeSingle();

      if (findErr) {
        console.error("Supabase users lookup error:", findErr);
      }

      if (existingUser?.id) {
        await supabaseAdmin.from("conversations").delete().eq("user_id", existingUser.id);
        await supabaseAdmin.from("daily_voice_usage").delete().eq("user_id", existingUser.id);
        await supabaseAdmin.from("memory_consent_audit").delete().eq("user_id", existingUser.id);
        const { error: delErr } = await supabaseAdmin
          .from("users")
          .delete()
          .eq("id", existingUser.id);
        if (delErr) {
          console.error("Supabase users delete error:", delErr);
        }
      }

      authRes = await fetch(`${SAARA_API_BASE}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, display_name: displayName, password }),
      });
    }
  }

  if (!authRes.ok) {
    const detail = await authRes.text();
    throw new Error(`Saara Python auth failed (${authRes.status}): ${detail}`);
  }

  const { access_token } = await authRes.json();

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
    expiresAt: Date.now() + 45 * 60 * 1000,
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
    const listRes = await fetch(`${SAARA_API_BASE}/conversations`, { headers });

    if (listRes.ok) {
      const listData = await listRes.json();
      const items = Array.isArray(listData)
        ? listData
        : listData.conversations || [];
      if (items.length > 0) {
        return res.json(items[0]);
      }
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
    console.error("POST /conversation proxy error:", err.message);
    res.status(502).json({ message: err.message });
  }
});

// GET /api/user/saara/daily-usage
router.get("/daily-usage", async (req, res) => {
  try {
    const headers = await getSaaraHeaders(req.profile || req.user);
    const usageRes = await fetch(`${SAARA_API_BASE}/voice/daily-usage`, {
      headers,
    });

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
    const consentRes = await fetch(`${SAARA_API_BASE}/memories/consent`, {
      headers,
    });

    const text = await consentRes.text();
    if (!consentRes.ok) {
      console.error("GET /memories/consent failed:", consentRes.status, text);
      return res.json({ decided: false, granted: false });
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
    const saveRes = await fetch(`${SAARA_API_BASE}/memories/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ granted: Boolean(req.body?.granted) }),
    });

    const text = await saveRes.text();
    if (!saveRes.ok) {
      console.error("POST /memories/consent failed:", saveRes.status, text);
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
    const ticketRes = await fetch(`${SAARA_API_BASE}/voice/session-ticket`, {
      method: "POST",
      headers,
      body: JSON.stringify({ conversation_id: req.body?.conversationId }),
    });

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