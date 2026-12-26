const crypto = require("crypto");
const { supabaseAdmin } = require("../config/supabase");
const { cancelSessionAndRequestRefund } = require("../services/refundService");

const ALLOWED_PEER_ROLES = new Set(["PEER", "PEER_TO_PEER"]);

// ==================== 1. SPOC DASHBOARD ====================
async function getSpocDashboard(req, res, next) {
  try {
    const spocId = req.profile.spoc_id;

    let spocQuery = supabaseAdmin
      .from("spocs")
      .select("*, institute:institute_id(id, name, code, city)");

    spocQuery = spocId
      ? spocQuery.eq("id", spocId).maybeSingle()
      : spocQuery.eq("email", req.profile.email || "").maybeSingle();

    const { data: spoc } = await spocQuery;

    if (!spoc?.id) {
      return res.json({
        spoc: spoc || null,
        institute: spoc?.institute || {},
        students: [],
        codes: [],
        qrTokens: [],
        escalations: [],
        stats: { activeSessions: 0 },
      });
    }

    const [{ data: students }, { data: codes }, { data: qrTokens }] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, public_id, username, is_active, credits_balance, xp_points, created_at")
        .eq("spoc_id", spoc.id)
        .eq("role", "USER")
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("spoc_codes")
        .select("id, max_uses, uses, expires_at, is_active, created_at")
        .eq("spoc_id", spoc.id)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("qr_tokens")
        .select("id, max_uses, uses, expires_at, is_active, created_at")
        .eq("spoc_id", spoc.id)
        .order("created_at", { ascending: false }),
    ]);

    const studentList = students || [];
    const studentIds = studentList.map((s) => s.id);
    let escalations = [];
    let activeSessions = 0;

    if (studentIds.length > 0) {
      const [{ data: esc }, { count }] = await Promise.all([
        supabaseAdmin
          .from("escalations")
          .select("*")
          .in("student_id", studentIds)
          .order("created_at", { ascending: false }),
        supabaseAdmin
          .from("sessions")
          .select("id", { count: "exact", head: true })
          .in("student_id", studentIds)
          .eq("status", "ACTIVE"),
      ]);
      escalations = esc || [];
      activeSessions = count || 0;
    }

    res.json({
      spoc,
      institute: spoc.institute || {},
      students: studentList,
      codes: codes || [],
      qrTokens: qrTokens || [],
      escalations,
      stats: { activeSessions },
    });
  } catch (err) {
    next(err);
  }
}

async function generateSpocCredential(req, res) {
  try {
    const spocId = req.profile.spoc_id;
    if (!spocId) {
      return res.status(400).json({ message: "No institution linked to your SPOC profile." });
    }

    const { type, maxUses } = req.body; // "CODE" or "QR"
    const rawSecret = `${type === "QR" ? "QR" : "SPOC"}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const hash = crypto.createHash("sha256").update(rawSecret).digest("hex");

    const table = type === "QR" ? "qr_tokens" : "spoc_codes";
    const hashCol = type === "QR" ? "token_hash" : "code_hash";

    const { data, error } = await supabaseAdmin
      .from(table)
      .insert({
        spoc_id: spocId,
        [hashCol]: hash,
        max_uses: Number(maxUses) || 50,
        is_active: true,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ rawCredential: rawSecret, record: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// ==================== 2. MENTOR DASHBOARD (VIDEO CALLS & SLOTS) ====================
async function getMentorDashboard(req, res, next) {
  try {
    const mentorId = req.profile.id;
    const [{ data: profile }, { data: sessions }, { data: slots }] = await Promise.all([
      supabaseAdmin.from("profiles").select("*").eq("id", mentorId).single(),
      supabaseAdmin
        .from("sessions")
        .select("*, student:student_id(public_id, username)")
        .eq("session_type", "APPOINTMENT")
        .or(`provider_id.eq.${mentorId},provider_id.is.null`)
        .order("scheduled_at", { ascending: false }),
      supabaseAdmin
        .from("mentor_availability_slots")
        .select("*, student:booked_by(public_id, username)")
        .eq("mentor_id", mentorId)
        .gte("slot_end", new Date().toISOString())
        .order("slot_start", { ascending: true }),
    ]);

    res.json({
      profile,
      sessions: sessions || [],
      slots: slots || [],
    });
  } catch (err) {
    next(err);
  }
}

async function updateMentorProfile(req, res) {
  try {
    const { specialty, bio } = req.body;
    const { data, error } = await supabaseAdmin
      .from("profiles")
      .update({ specialty, bio })
      .eq("id", req.profile.id)
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.json({ profile: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function addMentorAvailabilitySlot(req, res) {
  try {
    const mentorId = req.profile.id;
    const { slotStart, durationMinutes = 30 } = req.body;

    if (!slotStart) {
      return res.status(400).json({ message: "Please select a start date and time." });
    }

    const start = new Date(slotStart);
    if (Number.isNaN(start.getTime()) || start <= new Date()) {
      return res.status(400).json({ message: "Slot time must be in the future." });
    }

    const end = new Date(start.getTime() + Number(durationMinutes) * 60 * 1000);

    const { data: overlapping } = await supabaseAdmin
      .from("mentor_availability_slots")
      .select("id")
      .eq("mentor_id", mentorId)
      .lt("slot_start", end.toISOString())
      .gt("slot_end", start.toISOString());

    if (overlapping && overlapping.length > 0) {
      return res.status(400).json({ message: "You already have an overlapping slot at that time." });
    }

    const { data: slot, error } = await supabaseAdmin
      .from("mentor_availability_slots")
      .insert({
        mentor_id: mentorId,
        slot_start: start.toISOString(),
        slot_end: end.toISOString(),
        is_booked: false,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ slot, message: "Availability slot added." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function deleteMentorAvailabilitySlot(req, res) {
  try {
    const { slotId } = req.params;
    const { error } = await supabaseAdmin
      .from("mentor_availability_slots")
      .delete()
      .eq("id", slotId)
      .eq("mentor_id", req.profile.id)
      .eq("is_booked", false);

    if (error) throw new Error(error.message);
    res.json({ message: "Slot removed." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function respondToMentorBooking(req, res) {
  try {
    const mentorId = req.profile.id;
    const { sessionId } = req.params;
    const { action } = req.body; // "ACCEPT" | "DECLINE"

    const { data: session, error: sessErr } = await supabaseAdmin
      .from("sessions")
      .select("*")
      .eq("id", sessionId)
      .eq("provider_id", mentorId)
      .single();

    if (sessErr || !session) {
      return res.status(404).json({ message: "Booking request not found." });
    }

    if (action === "ACCEPT") {
      const { data: updated, error } = await supabaseAdmin
        .from("sessions")
        .update({ status: "APPROVED" })
        .eq("id", sessionId)
        .eq("status", "PENDING")
        .select("*")
        .single();

      if (error) throw new Error(error.message);
      return res.json({ session: updated, message: "Booking time confirmed!" });
    }

    if (action === "DECLINE") {
      const refund = await cancelSessionAndRequestRefund({
        session,
        actor: "PROVIDER",
        actorRole: "MENTOR",
        reason: "Mentor declined the booking request",
      });
      return res.json({
        message: `Booking declined. A ${refund.refund_percent}% refund is pending admin review.`,
        refundRequest: refund,
      });
    }

    return res.status(400).json({ message: "Invalid action. Use ACCEPT or DECLINE." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function cancelProviderSession(req, res) {
  try {
    const { sessionId } = req.params;
    const role = String(req.profile.role || "").toUpperCase();
    const { data: session, error } = await supabaseAdmin
      .from("sessions")
      .select("*")
      .eq("id", sessionId)
      .eq("provider_id", req.profile.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!session) return res.status(404).json({ message: "Session not found." });
    const allowedType = role === "MENTOR"
      ? "APPOINTMENT"
      : ["PEER_TO_PEER", "PEER"].includes(role)
        ? "PEER"
        : "BLACKBOX";
    if (String(session.session_type || "").toUpperCase() !== allowedType) {
      return res.status(403).json({ message: "You cannot cancel this session type." });
    }

    const refund = await cancelSessionAndRequestRefund({
      session,
      actor: "PROVIDER",
      actorRole: role,
      reason: req.body?.reason || `${role} cancelled the session`,
    });
    res.json({
      sessionId,
      refundRequest: refund,
      message: `Session cancelled. A ${refund.refund_percent}% refund is pending admin review.`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Could not cancel session." });
  }
}

// ==================== 3. PEER SUPPORTER DASHBOARD (STRICT PEER_TO_PEER <-> USER ONLY) ====================
async function getPeerDashboard(req, res, next) {
  try {
    const peerId = req.profile.id;
    const callerRole = String(req.profile.role || "").trim().toUpperCase();

    if (!ALLOWED_PEER_ROLES.has(callerRole)) {
      return res.status(403).json({ message: "Peer supporter access only." });
    }

    const { data: rawSessions, error } = await supabaseAdmin
      .from("sessions")
      .select("*, student:student_id(id, public_id, username, bio, role)")
      .eq("session_type", "PEER")
      .eq("provider_id", peerId)
      .order("created_at", { ascending: false });

    if (error) throw new Error(error.message);

    // Strictly allow ONLY USER accounts on the student side (exclude ADMIN, MENTOR, BLACKBOX_MENTOR, SPOC, PEER_TO_PEER)
    const validPeerToUserSessions = (rawSessions || []).filter((s) => {
      if (!s.student || s.student.id === peerId) return false;
      return String(s.student.role || "").trim().toUpperCase() === "USER";
    });

    // Keep only the single latest session per student_id
    const uniqueByStudent = new Map();
    validPeerToUserSessions.forEach((s) => {
      const key = s.student_id || s.id;
      const existing = uniqueByStudent.get(key);
      if (!existing) {
        uniqueByStudent.set(key, s);
      } else if (existing.status !== "ACTIVE" && s.status === "ACTIVE") {
        uniqueByStudent.set(key, s);
      }
    });

    res.json({
      sessions: Array.from(uniqueByStudent.values()),
    });
  } catch (err) {
    next(err);
  }
}

async function getSessionMessages(req, res, next) {
  try {
    const { sessionId } = req.params;
    const callerRole = String(req.profile.role || "").trim().toUpperCase();

    const { data: session, error: sessErr } = await supabaseAdmin
      .from("sessions")
      .select(
        "id, session_type, student_id, provider_id, student:student_id(role), provider:provider_id(role)"
      )
      .eq("id", sessionId)
      .single();

    if (sessErr || !session) {
      return res.status(404).json({ message: "Session not found." });
    }

    if (session.session_type === "PEER") {
      const studentRole = String(session.student?.role || "").trim().toUpperCase();
      if (studentRole !== "USER") {
        return res.status(403).json({ message: "Peer sessions are restricted to USER accounts." });
      }

      if (
        !session.provider_id &&
        ALLOWED_PEER_ROLES.has(callerRole) &&
        session.student_id !== req.profile.id
      ) {
        await supabaseAdmin
          .from("sessions")
          .update({ provider_id: req.profile.id })
          .eq("id", sessionId)
          .is("provider_id", null);
      } else if (
        session.provider_id &&
        !ALLOWED_PEER_ROLES.has(String(session.provider?.role || "").trim().toUpperCase())
      ) {
        return res
          .status(403)
          .json({ message: "Peer sessions are restricted to PEER_TO_PEER and USER accounts." });
      }
    }

    const { data: messages } = await supabaseAdmin
      .from("chat_messages")
      .select("*, sender:sender_id(username, role)")
      .eq("session_id", sessionId)
      .order("created_at", { ascending: true });

    res.json({ messages: messages || [] });
  } catch (err) {
    next(err);
  }
}

async function flagSessionForSafety(req, res) {
  try {
    const { sessionId, reason, studentId } = req.body;
    await supabaseAdmin.from("sessions").update({ is_flagged: true }).eq("id", sessionId);

    await supabaseAdmin.from("escalations").insert({
      category: "PEER_FLAGGED",
      summary: reason || "Flagged by Peer Supporter",
      context_details: `Session ID: ${sessionId}`,
      student_id: studentId || null,
      assigned_to: req.profile.id,
      status: "OPEN",
    });

    res.status(201).json({ message: "Escalated to Safety Admin." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// ==================== 4. BLACKBOX EXPERT DASHBOARD (AUDIO-ONLY) ====================
async function getBlackboxDashboard(req, res, next) {
  try {
    const expertId = req.profile.id;
    const [{ data: profile }, { data: sessions }, { data: slots }] = await Promise.all([
      supabaseAdmin.from("profiles").select("*").eq("id", expertId).single(),
      supabaseAdmin
        .from("sessions")
        .select("*, student:student_id(public_id, username)")
        .eq("session_type", "BLACKBOX")
        .or(`provider_id.eq.${expertId},provider_id.is.null`)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("mentor_availability_slots")
        .select("*, student:booked_by(public_id, username)")
        .eq("mentor_id", expertId)
        .gte("slot_end", new Date().toISOString())
        .order("slot_start", { ascending: true }),
    ]);

    const enrichedSessions = (sessions || []).map((s, idx) => ({
      ...s,
      caller_label: s.student?.username
        ? `@${s.student.username}`
        : `Voice Caller #${String(idx + 1).padStart(3, "0")}`,
    }));

    res.json({
      profile,
      sessions: enrichedSessions.filter(
        (session) =>
          session.provider_id === expertId ||
          (!session.provider_id && session.status === "PENDING" && !session.slot_id)
      ),
      slots: slots || [],
    });
  } catch (err) {
    next(err);
  }
}

async function acceptBlackboxRequest(req, res) {
  try {
    if (String(req.profile.role || "").trim().toUpperCase() !== "BLACKBOX_MENTOR") {
      return res.status(403).json({ message: "Only BlackBox mentors can accept call requests." });
    }

    const { sessionId } = req.params;
    const { data: session, error } = await supabaseAdmin
      .from("sessions")
      .update({ provider_id: req.profile.id, status: "ACTIVE" })
      .eq("id", sessionId)
      .eq("session_type", "BLACKBOX")
      .eq("status", "PENDING")
      .is("provider_id", null)
      .is("slot_id", null)
      .select("*, student:student_id(id, username)")
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!session) {
      return res.status(409).json({
        message: "This request has already been accepted or is no longer available.",
      });
    }

    return res.json({ session, message: "Request accepted. Joining the audio call..." });
  } catch (err) {
    return res.status(400).json({ message: err.message });
  }
}

async function completeSession(req, res) {
  try {
    const { sessionId } = req.params;
    const { notes } = req.body;
    const { data, error } = await supabaseAdmin
      .from("sessions")
      .update({ status: "COMPLETED", notes: notes || undefined })
      .eq("id", sessionId)
      .neq("status", "CANCELLED")
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.json({ session: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

module.exports = {
  generateSpocCredential,
  getMentorDashboard,
  updateMentorProfile,
  addMentorAvailabilitySlot,
  deleteMentorAvailabilitySlot,
  respondToMentorBooking,
  cancelProviderSession,
  getPeerDashboard,
  getSessionMessages,
  flagSessionForSafety,
  getBlackboxDashboard,
  acceptBlackboxRequest,
  completeSession,
  getSpocDashboard,
};
