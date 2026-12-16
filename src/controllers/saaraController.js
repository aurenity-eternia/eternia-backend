const { supabaseAdmin } = require("../config/supabase");
const { syncSaaraUserAndGetToken } = require("../services/saaraSync");

const SAARA_API_BASE = (process.env.SAARA_API_BASE_URL || "https://mizu-z65c.onrender.com/api/v1").replace(/\/+$/, "");

// POST /api/user/saara/ticket (Protected by requireAuth)
async function issueSaaraVoiceTicket(req, res) {
  try {
    const accessToken = await syncSaaraUserAndGetToken(req.profile);
    const authHeaders = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    // 1. Check daily 4-hour voice quota from public.daily_voice_usage
    const usageRes = await fetch(`${SAARA_API_BASE}/voice/daily-usage`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const usage = usageRes.ok ? await usageRes.json() : null;

    if (usage?.is_limit_reached) {
      return res.status(403).json({
        message: "Daily 4-hour Saara voice limit reached.",
        quota: usage,
      });
    }

    // 2. Load existing conversation from public.conversations or create one
    let conversationId = req.body?.conversationId || null;
    if (!conversationId) {
      const listRes = await fetch(`${SAARA_API_BASE}/conversations`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (listRes.ok) {
        const listData = await listRes.json();
        const items = Array.isArray(listData) ? listData : listData.conversations || [];
        if (items.length > 0) conversationId = items[0].id;
      }
    }

    if (!conversationId) {
      const createRes = await fetch(`${SAARA_API_BASE}/conversations`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "Saara voice chat" }),
      });
      if (!createRes.ok) {
        throw new Error("Could not create Saara conversation in Supabase.");
      }
      const created = await createRes.json();
      conversationId = created.id;
    }

    // 3. Issue 60s single-use ticket (saved hashed in public.voice_session_tickets)
    const ticketRes = await fetch(`${SAARA_API_BASE}/voice/session-ticket`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ conversation_id: conversationId }),
    });

    if (ticketRes.status === 403) {
      return res.status(403).json({ message: "Voice session is not available." });
    }
    if (!ticketRes.ok) {
      throw new Error(`Failed to obtain voice ticket (${ticketRes.status})`);
    }

    const { ticket } = await ticketRes.json();

    // Build WebSocket URL pointing to Saara server
    const wsUrlObj = new URL(SAARA_API_BASE);
    wsUrlObj.protocol = wsUrlObj.protocol === "https:" ? "wss:" : "ws:";
    wsUrlObj.pathname = `${wsUrlObj.pathname}/voice/live`;

    res.json({
      ticket,
      wsUrl: wsUrlObj.toString(),
      conversationId,
      quota: usage,
    });
  } catch (err) {
    res.status(502).json({ message: err.message || "Saara AI server unreachable." });
  }
}

// GET /api/user/saara/history -> Fetch saved messages & memories from Supabase
async function getSaaraHistory(req, res) {
  try {
    const { data: saaraUser } = await supabaseAdmin
      .from("users")
      .select("id")
      .eq("eternia_profile_id", req.profile.id)
      .maybeSingle();

    if (!saaraUser) {
      return res.json({ messages: [], memories: [] });
    }

    const [{ data: messages }, { data: memories }] = await Promise.all([
      supabaseAdmin
        .from("messages")
        .select("id, conversation_id, role, content, created_at")
        .eq("user_id", saaraUser.id)
        .order("created_at", { ascending: true })
        .limit(100),
      supabaseAdmin
        .from("memories")
        .select("id, memory_type, event_summary, emotion_labels, consent_status, created_at")
        .eq("user_id", saaraUser.id)
        .eq("status", "active")
        .order("created_at", { ascending: false })
        .limit(30),
    ]);

    res.json({
      messages: messages || [],
      memories: memories || [],
    });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to load Saara history." });
  }
}

module.exports = { issueSaaraVoiceTicket, getSaaraHistory };