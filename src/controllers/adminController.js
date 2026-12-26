const { supabaseAdmin } = require("../config/supabase");
const { createAuthAccount } = require("../services/account");
const { hashToken, generateCode } = require("../utils/crypto");

const { getAllPricing, getServiceRule } = require("../services/pricingService");
const { getRefundPolicy, processRefundRequest } = require("../services/refundService");

async function logAudit(eventType, actorLabel, sourceTable, category = "ADMIN", metadata = {}) {
  await supabaseAdmin.from("audit_logs").insert({
    event_type: eventType,
    actor_label: actorLabel,
    source_table: sourceTable,
    category,
    metadata,
  });
}

// 1. OVERVIEW
async function getOverview(req, res, next) {
  try {
    const [
      { data: profiles },
      { data: sessions },
      { data: spocs },
      { data: credits },
      { count: openEscalations },
    ] = await Promise.all([
      supabaseAdmin.from("profiles").select("id, role, is_active, created_at"),
      supabaseAdmin
        .from("sessions")
        .select("id, session_type, status, scheduled_at, student:student_id(username), provider:provider_id(username)")
        .order("scheduled_at", { ascending: false }),
      supabaseAdmin.from("spocs").select("id, is_active"),
      supabaseAdmin.from("credit_transactions").select("amount, tx_type"),
      supabaseAdmin.from("escalations").select("id", { count: "exact", head: true }).eq("status", "OPEN"),
    ]);

    const allProfiles = profiles || [];
    const allSessions = sessions || [];
    const allCredits = credits || [];

    const mix = {
      students: allProfiles.filter((p) => p.role === "USER").length,
      therapists: allProfiles.filter((p) => p.role === "MENTOR").length,
      spocs: allProfiles.filter((p) => p.role === "SPOC").length,
      experts: allProfiles.filter((p) => p.role === "BLACKBOX_MENTOR").length,
      other: allProfiles.filter((p) => ["ADMIN", "PEER_TO_PEER"].includes(p.role)).length,
    };

    const earned = allCredits
      .filter((c) => c.tx_type === "EARNED" || c.tx_type === "GRANTED")
      .reduce((sum, c) => sum + c.amount, 0);
    const spent = allCredits
      .filter((c) => c.tx_type === "SPENT")
      .reduce((sum, c) => sum + Math.abs(c.amount), 0);

    const oneWeekAgo = new Date(Date.now() - 7 * 86400000);
    const signupsThisWeek = allProfiles.filter((p) => new Date(p.created_at) >= oneWeekAgo).length;
    const sessionsThisWeek = allSessions.filter((s) => new Date(s.scheduled_at) >= oneWeekAgo).length;

    const monthlyBars = Array(12).fill(0);
    allSessions.forEach((s) => {
      const m = new Date(s.scheduled_at).getMonth();
      monthlyBars[m] += 1;
    });

    res.json({
      stats: {
        totalMembers: allProfiles.length,
        studentsCount: mix.students,
        totalSessions: allSessions.length,
        sessionsThisWeek,
        creditsEarned: earned,
        creditsSpent: spent,
        creditsRemaining: Math.max(0, earned - spent),
        activeToday: allProfiles.filter((p) => p.is_active).length,
        institutionsCount: (spocs || []).filter((s) => s.is_active).length,
        signupsThisWeek,
        openEscalations: openEscalations || 0,
      },
      communityMix: mix,
      monthlySessions: monthlyBars,
      recentSessions: allSessions.slice(0, 5),
    });
  } catch (err) {
    next(err);
  }
}

// 2. SITE ANALYTICS
async function getSiteAnalytics(req, res, next) {
  try {
    const days = Number(req.query.days) || 30;
    const since = new Date(Date.now() - days * 86400000).toISOString();

    const { data: events } = await supabaseAdmin
      .from("site_analytics_events")
      .select("*")
      .gte("created_at", since)
      .order("created_at", { ascending: true });

    const rows = events || [];
    const uniqueVisitors = new Set(rows.map((r) => r.visitor_hash)).size;
    const authViews = rows.filter((r) => r.is_authenticated).length;
    const anonViews = rows.length - authViews;

    const pageMap = {};
    const sourceMap = {};
    const deviceMap = { Desktop: 0, Tablet: 0, Mobile: 0 };
    const dayOfWeek = Array(7).fill(0);

    rows.forEach((r) => {
      pageMap[r.page_path] = (pageMap[r.page_path] || 0) + 1;
      sourceMap[r.referrer] = (sourceMap[r.referrer] || 0) + 1;
      deviceMap[r.device_type] = (deviceMap[r.device_type] || 0) + 1;
      dayOfWeek[new Date(r.created_at).getDay()] += 1;
    });

    const topPages = Object.entries(pageMap)
      .map(([path, views]) => ({ path, views }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 6);

    const trafficSources = Object.entries(sourceMap)
      .map(([source, visits]) => ({
        source,
        visits,
        share: rows.length ? Math.round((visits / rows.length) * 100) : 0,
      }))
      .sort((a, b) => b.visits - a.visits);

    res.json({
      summary: {
        totalViews: rows.length,
        uniqueVisitors,
        sessions: Math.max(uniqueVisitors, Math.round(rows.length * 0.85)),
        bounceRate: rows.length ? 42 : 0,
        avgDurationMin: rows.length
          ? Math.round(rows.reduce((s, r) => s + r.duration_seconds, 0) / rows.length / 60)
          : 0,
        pagesPerSession: uniqueVisitors ? (rows.length / uniqueVisitors).toFixed(1) : "0.0",
        authViews,
        anonViews,
      },
      topPages,
      dayOfWeek,
      devices: deviceMap,
      trafficSources,
    });
  } catch (err) {
    next(err);
  }
}

// 3. MEMBERS
async function getMembers(req, res, next) {
  try {
    const { role, search } = req.query;
    let query = supabaseAdmin
      .from("profiles")
      .select("id, public_id, username, role, registration_type, is_active, credits_balance, created_at, spocs(name)")
      .order("created_at", { ascending: false });

    if (role && role !== "ALL") query = query.eq("role", role);
    if (search) query = query.ilike("username", `%${search.trim()}%`);

    const { data: members, error } = await query;
    if (error) throw new Error(error.message);

    res.json({ members: members || [] });
  } catch (err) {
    next(err);
  }
}

async function toggleMemberStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { is_active } = req.body;

    const { data, error } = await supabaseAdmin
      .from("profiles")
      .update({ is_active: Boolean(is_active), updated_at: new Date().toISOString() })
      .eq("id", id)
      .select("id, username, is_active")
      .single();

    if (error) throw new Error(error.message);
    await logAudit("MEMBER_STATUS_UPDATED", `Admin -> ${data.username}`, "profiles", "PEOPLE");
    res.json({ member: data });
  } catch (err) {
    next(err);
  }
}

// 4. ROLES & CREDITS
async function createStaffMember(req, res) {
  try {
    const { username, password, role, spocId } = req.body;
    if (!username || !password || password.length < 6) {
      return res.status(400).json({ message: "Username and password (min 6 chars) are required." });
    }

    const member = await createAuthAccount({
      username,
      password,
      role: role || "PEER_TO_PEER",
      registrationType: "ADMIN",
      spocId: spocId || null,
      mustChangePassword: true,
    });

    await logAudit("MEMBER_CREATED", `Admin -> ${member.username}`, "profiles", "PEOPLE");
    res.status(201).json({ member });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function assignRole(req, res) {
  try {
    const { username, role, spocId } = req.body;
    const { data, error } = await supabaseAdmin
      .from("profiles")
      .update({
        role,
        spoc_id: spocId || null,
        updated_at: new Date().toISOString(),
      })
      .eq("username", username.trim().toLowerCase())
      .select("id, username, role, spoc_id")
      .single();

    if (error || !data) {
      return res.status(404).json({ message: "Member username not found." });
    }

    await logAudit("ROLE_ASSIGNED", `Admin -> ${data.username}`, "profiles", "PEOPLE");
    res.json({ member: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function grantCredits(req, res) {
  try {
    const { username, amount, reason } = req.body;
    const credits = Number(amount);
    if (!username || !credits || credits <= 0) {
      return res.status(400).json({ message: "Valid username and positive credit amount required." });
    }

    const { data: member, error: findErr } = await supabaseAdmin
      .from("profiles")
      .select("id, username, credits_balance")
      .eq("username", username.trim().toLowerCase())
      .single();

    if (findErr || !member) {
      return res.status(404).json({ message: "Member not found." });
    }

    const newBalance = (member.credits_balance || 0) + credits;
    await supabaseAdmin
      .from("profiles")
      .update({ credits_balance: newBalance })
      .eq("id", member.id);

    await supabaseAdmin.from("credit_transactions").insert({
      profile_id: member.id,
      amount: credits,
      tx_type: "GRANTED",
      reason: reason || "Admin credit grant",
      created_by: req.profile.id,
    });

    await logAudit("CREDIT_GRANT_INDIVIDUAL", `Admin -> ${member.username}`, "credit_transactions", "CREDITS");
    res.json({ message: `Granted ${credits} ECC to ${member.username}`, credits_balance: newBalance });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getReferralCodes(req, res, next) {
  try {
    const { data } = await supabaseAdmin
      .from("referral_codes")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(20);
    res.json({ codes: data || [] });
  } catch (err) {
    next(err);
  }
}

async function generateReferralCode(req, res, next) {
  try {
    const amount = Math.max(0, Number(req.body?.amount ?? 0));
    const code = generateCode("REF", 4);

    const { data, error } = await supabaseAdmin
      .from("referral_codes")
      .insert({
        code,
        credit_amount: amount,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);

    await logAudit(
      "REFERRAL_CODE_CREATED",
      `Admin (${amount} ETN)`,
      "referral_codes",
      "PEOPLE",
      { code, credit_amount: amount }
    );

    res.status(201).json({
      code: data,
      message: `Referral code ${code} created (${amount} ETN)`,
    });
  } catch (err) {
    next(err);
  }
}

async function getBlackboxSettings(req, res, next) {
  try {
    const { data, error } = await supabaseAdmin
      .from("blackbox_settings")
      .select("price_inr, updated_at")
      .eq("id", 1)
      .single();
    if (error) throw new Error(error.message);
    res.json({ settings: data });
  } catch (err) {
    next(err);
  }
}

async function updateBlackboxSettings(req, res) {
  try {
    const priceInr = Number(req.body?.price_inr);
    if (!Number.isFinite(priceInr) || priceInr < 0 || priceInr > 1000000) {
      return res.status(400).json({ message: "Enter a valid BlackBox price in INR." });
    }

    const { data, error } = await supabaseAdmin
      .from("blackbox_settings")
      .upsert({
        id: 1,
        price_inr: Math.round(priceInr * 100) / 100,
        updated_at: new Date().toISOString(),
        updated_by: req.profile.id,
      })
      .select("price_inr, updated_at")
      .single();
    if (error) throw new Error(error.message);

    await logAudit("BLACKBOX_PRICE_UPDATED", req.profile.username, "blackbox_settings", "ECONOMY", {
      price_inr: data.price_inr,
    });
    res.json({ settings: data, message: "BlackBox price updated." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getBlackboxReferralCodes(req, res, next) {
  try {
    const { data, error } = await supabaseAdmin
      .from("blackbox_referral_codes")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw new Error(error.message);
    res.json({ codes: data || [] });
  } catch (err) {
    next(err);
  }
}

async function generateBlackboxReferralCode(req, res) {
  try {
    const discountPercent = Number(req.body?.discount_percent);
    if (!Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent > 100) {
      return res.status(400).json({ message: "Enter a referral discount greater than 0% and no more than 100%." });
    }

    const code = generateCode("BB", 4);
    const { data, error } = await supabaseAdmin
      .from("blackbox_referral_codes")
      .insert({
        code,
        discount_percent: Math.round(discountPercent * 100) / 100,
        created_by: req.profile.id,
      })
      .select("*")
      .single();
    if (error) throw new Error(error.message);

    await logAudit("BLACKBOX_REFERRAL_CREATED", req.profile.username, "blackbox_referral_codes", "ECONOMY", {
      code,
      discount_percent: data.discount_percent,
    });
    res.status(201).json({
      code: data,
      message: `BlackBox code ${code} created (${data.discount_percent}% off).`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 5. SESSIONS
async function getSessions(req, res, next) {
  try {
    const { type, status, search } = req.query;
    let query = supabaseAdmin
      .from("sessions")
      .select("*, student:student_id(username), provider:provider_id(username)")
      .order("scheduled_at", { ascending: false });

    if (type && type !== "ALL") query = query.eq("session_type", type);
    if (status && status !== "ALL") query = query.eq("status", status);

    const { data, error } = await query;
    if (error) throw new Error(error.message);

    let list = data || [];
    if (search) {
      const q = search.toLowerCase();
      list = list.filter(
        (s) =>
          s.student?.username?.toLowerCase().includes(q) ||
          s.provider?.username?.toLowerCase().includes(q)
      );
    }

    res.json({ sessions: list });
  } catch (err) {
    next(err);
  }
}

async function createSession(req, res) {
  try {
    const { session_type, student_username, provider_username, scheduled_at } = req.body;

    let studentId = null;
    let providerId = null;

    if (student_username) {
      const { data: st } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .eq("username", student_username.trim().toLowerCase())
        .maybeSingle();
      studentId = st?.id || null;
    }

    if (provider_username) {
      const { data: pr } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .eq("username", provider_username.trim().toLowerCase())
        .maybeSingle();
      providerId = pr?.id || null;
    }

    const { data, error } = await supabaseAdmin
      .from("sessions")
      .insert({
        session_type: session_type || "APPOINTMENT",
        student_id: studentId,
        provider_id: providerId,
        scheduled_at: scheduled_at || new Date().toISOString(),
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    await logAudit("SESSION_SCHEDULED", "Admin", "sessions", "ACTIVITY");
    res.status(201).json({ session: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 6. INSTITUTIONS & INQUIRIES
async function getInstitutions(req, res, next) {
  try {
    const [{ data: institutes, error }, { data: spocs }, { data: profiles }] = await Promise.all([
      supabaseAdmin.from("institutes").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("spocs").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("profiles").select("id, username, spoc_id, institute_id, role"),
    ]);

    if (error) throw new Error(error.message);

    const enriched = (institutes || []).map((inst) => {
      const matchedSpoc = (spocs || []).find((s) => s.institute_id === inst.id) || null;
      const spocLogin =
        (profiles || []).find(
          (p) =>
            p.role === "SPOC" &&
            ((matchedSpoc && p.spoc_id === matchedSpoc.id) || p.institute_id === inst.id)
        ) || null;

      return {
        ...inst,
        spoc: matchedSpoc
          ? {
              ...matchedSpoc,
              username: spocLogin?.username || null,
            }
          : null,
        studentCount: (profiles || []).filter(
          (p) => (p.institute_id === inst.id || (matchedSpoc && p.spoc_id === matchedSpoc.id)) && p.role === "USER"
        ).length,
      };
    });

    res.json({ institutions: enriched });
  } catch (err) {
    next(err);
  }
}

async function createInstitution(req, res) {
  try {
    const { name, institution, plan_tier, credits_balance } = req.body;
    const prefix = generateCode(name.replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase() || "INST", 2);

    const { data, error } = await supabaseAdmin
      .from("spocs")
      .insert({
        name,
        institution: institution || "University",
        code_prefix: prefix,
        plan_tier: plan_tier || "BASIC",
        credits_balance: Number(credits_balance) || 5000,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    await logAudit("INSTITUTION_CREATED", `Admin -> ${data.name}`, "spocs", "INSTITUTE");
    res.status(201).json({ institution: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function toggleInstitutionStatus(req, res) {
  try {
    const { id } = req.params;
    const { is_active } = req.body;
    const { data, error } = await supabaseAdmin
      .from("spocs")
      .update({ is_active: Boolean(is_active) })
      .eq("id", id)
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.json({ institution: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function generateSpocCodeForInstitution(req, res) {
  try {
    const { id } = req.params;
    const rawCode = generateCode("SPOC", 4);
    const codeHash = hashToken(rawCode);

    const { error } = await supabaseAdmin.from("spoc_codes").insert({
      spoc_id: id,
      code_hash: codeHash,
      max_uses: Number(req.body.max_uses) || 100,
    });

    if (error) throw new Error(error.message);
    await logAudit("SPOC_CODE_GENERATED", "Admin", "spoc_codes", "INSTITUTE");
    res.status(201).json({ rawCode });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getInquiries(req, res, next) {
  try {
    const { status, search } = req.query;
    let query = supabaseAdmin
      .from("institution_inquiries")
      .select("*")
      .order("created_at", { ascending: false });

    if (status && status !== "ALL") query = query.eq("status", status);
    const { data, error } = await query;
    if (error) throw new Error(error.message);

    let list = data || [];
    if (search) {
      const q = search.toLowerCase();
      list = list.filter(
        (i) =>
          i.institution_name.toLowerCase().includes(q) ||
          i.ticket_code.toLowerCase().includes(q)
      );
    }
    res.json({ inquiries: list });
  } catch (err) {
    next(err);
  }
}

async function createInquiry(req, res) {
  try {
    const { institution_name, contact_person, contact_detail } = req.body;
    const ticket = `ETN-INQ-${Math.floor(10000 + Math.random() * 90000)}`;

    const { data, error } = await supabaseAdmin
      .from("institution_inquiries")
      .insert({
        ticket_code: ticket,
        institution_name,
        contact_person,
        contact_detail: contact_detail || "",
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ inquiry: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function updateInquiryStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const { data, error } = await supabaseAdmin
      .from("institution_inquiries")
      .update({ status })
      .eq("id", id)
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.json({ inquiry: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 7. CONTENT: TRAINING, SOUNDS, QUEST CARDS
async function getTrainingModules(req, res, next) {
  try {
    const { data } = await supabaseAdmin
      .from("training_modules")
      .select("*")
      .order("step_order", { ascending: true });
    res.json({ modules: data || [] });
  } catch (err) {
    next(err);
  }
}

async function createTrainingModule(req, res) {
  try {
    const { title, description, duration_minutes, module_type, objectives_count } = req.body;
    const { count } = await supabaseAdmin
      .from("training_modules")
      .select("id", { count: "exact", head: true });

    const { data, error } = await supabaseAdmin
      .from("training_modules")
      .insert({
        step_order: (count || 0) + 1,
        title,
        description,
        duration_minutes: Number(duration_minutes) || 30,
        module_type: module_type || "Lesson",
        objectives_count: Number(objectives_count) || 3,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ module: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function toggleTrainingModule(req, res) {
  try {
    const { id } = req.params;
    const { is_published } = req.body;
    const { data, error } = await supabaseAdmin
      .from("training_modules")
      .update({ is_published: Boolean(is_published) })
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    res.json({ module: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function deleteTrainingModule(req, res) {
  try {
    await supabaseAdmin.from("training_modules").delete().eq("id", req.params.id);
    res.json({ deleted: true });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getSounds(req, res, next) {
  try {
    const { data } = await supabaseAdmin
      .from("wellbeing_sounds")
      .select("*")
      .order("created_at", { ascending: false });
    res.json({ sounds: data || [] });
  } catch (err) {
    next(err);
  }
}

async function createSound(req, res) {
  try {
    const { title, category, audio_url, duration_seconds } = req.body;
    const { data, error } = await supabaseAdmin
      .from("wellbeing_sounds")
      .insert({
        title,
        category: category || "Ambient",
        audio_url,
        duration_seconds: Number(duration_seconds) || 180,
      })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    res.status(201).json({ sound: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function deleteSound(req, res) {
  try {
    await supabaseAdmin.from("wellbeing_sounds").delete().eq("id", req.params.id);
    res.json({ deleted: true });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getQuestCards(req, res, next) {
  try {
    const [{ data: quests }, { data: answers }] = await Promise.all([
      supabaseAdmin.from("quest_cards").select("*").order("created_at", { ascending: true }),
      supabaseAdmin
        .from("quest_responses")
        .select("*, quest:quest_id(title), profile:profile_id(username)")
        .order("created_at", { ascending: false })
        .limit(50),
    ]);
    res.json({ quests: quests || [], answers: answers || [] });
  } catch (err) {
    next(err);
  }
}

async function createQuestCard(req, res) {
  try {
    const { title, prompt, xp_reward, category } = req.body;
    const { data, error } = await supabaseAdmin
      .from("quest_cards")
      .insert({
        title,
        prompt,
        xp_reward: Number(xp_reward) || 10,
        category: category || "Wellness",
      })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    res.status(201).json({ quest: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function deleteQuestCard(req, res) {
  try {
    await supabaseAdmin.from("quest_cards").delete().eq("id", req.params.id);
    res.json({ deleted: true });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 8. SAFETY: ESCALATIONS & AUDIT LOGS
async function getEscalations(req, res, next) {
  try {
    const { status, search } = req.query;
    let query = supabaseAdmin
      .from("escalations")
      .select("*, student:student_id(username), assignee:assigned_to(username)")
      .order("created_at", { ascending: false });

    if (status && status !== "ALL") query = query.eq("status", status);
    const { data, error } = await query;
    if (error) throw new Error(error.message);

    let list = data || [];
    if (search) {
      const q = search.toLowerCase();
      list = list.filter(
        (e) =>
          e.summary.toLowerCase().includes(q) ||
          e.student?.username?.toLowerCase().includes(q)
      );
    }
    res.json({ escalations: list });
  } catch (err) {
    next(err);
  }
}

async function updateEscalationStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const { data, error } = await supabaseAdmin
      .from("escalations")
      .update({ status })
      .eq("id", id)
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    await logAudit(`ESCALATION_${status}`, "Admin", "escalations", "SAFETY");
    res.json({ escalation: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getAuditLogs(req, res, next) {
  try {
    const { category, search } = req.query;
    let query = supabaseAdmin
      .from("audit_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);

    if (category && category !== "ALL") query = query.eq("category", category);
    const { data, error } = await query;
    if (error) throw new Error(error.message);

    let list = data || [];
    if (search) {
      const q = search.toLowerCase();
      list = list.filter(
        (l) =>
          l.event_type.toLowerCase().includes(q) ||
          l.actor_label.toLowerCase().includes(q) ||
          l.source_table.toLowerCase().includes(q)
      );
    }
    res.json({ logs: list });
  } catch (err) {
    next(err);
  }
}
async function createSound(req, res) {
  try {
    const { title, category, audio_url, duration_seconds, is_paid, price_eternian } = req.body;
    const { data, error } = await supabaseAdmin
      .from("wellbeing_sounds")
      .insert({
        title,
        category: category || "Ambient",
        audio_url,
        duration_seconds: Number(duration_seconds) || 180,
        is_paid: Boolean(is_paid),
        price_eternian: Boolean(is_paid) ? Number(price_eternian) || 5 : 0,
      })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    res.status(201).json({ sound: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}



async function getServicePricing(req, res, next) {
  try {
    const { list } = await getAllPricing();
    res.json({ pricing: list });
  } catch (err) {
    next(err);
  }
}

async function updateServicePricing(req, res) {
  try {
    const { serviceKey } = req.params;
    const { price_eternian, duration_minutes, free_messages_limit, is_free } = req.body;
    const editableKeys = new Set(["EXPERT_VIDEO", "PEER_CHAT", "BLACKBOX_VOICE", "SOUND_THERAPY"]);
    const price = Number(price_eternian);
    if (!editableKeys.has(serviceKey)) {
      return res.status(400).json({ message: "Unknown service pricing key." });
    }
    if (!Number.isFinite(price) || price < 0 || price > 100000) {
      return res.status(400).json({ message: "Price must be between 0 and 100000 ETN." });
    }
    const current = await getServiceRule(serviceKey);
    const duration = Number(duration_minutes ?? current.duration_minutes ?? 30);
    const freeLimit = Number(free_messages_limit ?? current.free_messages_limit ?? 0);
    const serviceIsFree = is_free === undefined ? Boolean(current.is_free) : Boolean(is_free);
    if (!Number.isFinite(duration) || duration < 1 || duration > 1440) {
      return res.status(400).json({ message: "Duration must be between 1 and 1440 minutes." });
    }
    if (!Number.isFinite(freeLimit) || freeLimit < 0 || freeLimit > 1000) {
      return res.status(400).json({ message: "Free message limit must be between 0 and 1000." });
    }

    const { data, error } = await supabaseAdmin
      .from("service_pricing")
      .upsert({
        service_key: serviceKey,
        price_eternian: serviceIsFree ? 0 : price,
        duration_minutes: duration,
        free_messages_limit: freeLimit,
        is_free: serviceIsFree,
        updated_at: new Date().toISOString(),
      }, { onConflict: "service_key" })
      .select("*")
      .single();

    if (error) throw new Error(error.message);

    await supabaseAdmin.from("audit_logs").insert({
      event_type: "PRICING_UPDATED",
      actor_label: req.profile.username,
      source_table: "service_pricing",
      category: "ECONOMY",
      metadata: { serviceKey, is_free: data.is_free, price_eternian: data.price_eternian },
    });

    res.json({ service: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getAdminRefundPolicy(req, res, next) {
  try {
    res.json({ policy: await getRefundPolicy() });
  } catch (err) {
    next(err);
  }
}

async function updateAdminRefundPolicy(req, res) {
  try {
    const values = {
      user_early_cutoff_hours: Number(req.body.user_early_cutoff_hours),
      user_early_refund_percent: Number(req.body.user_early_refund_percent),
      user_late_refund_percent: Number(req.body.user_late_refund_percent),
      provider_refund_percent: Number(req.body.provider_refund_percent),
      provider_review_sla_hours: Number(req.body.provider_review_sla_hours),
    };
    if (!Number.isFinite(values.user_early_cutoff_hours) || values.user_early_cutoff_hours < 0 || values.user_early_cutoff_hours > 168) {
      return res.status(400).json({ message: "User cancellation cutoff must be between 0 and 168 hours." });
    }
    for (const key of ["user_early_refund_percent", "user_late_refund_percent", "provider_refund_percent"]) {
      if (!Number.isFinite(values[key]) || values[key] < 0 || values[key] > 100) {
        return res.status(400).json({ message: "Refund percentages must be between 0 and 100." });
      }
    }
    if (!Number.isInteger(values.provider_review_sla_hours) || values.provider_review_sla_hours < 1 || values.provider_review_sla_hours > 168) {
      return res.status(400).json({ message: "Provider refund review time must be between 1 and 168 hours." });
    }
    const { data, error } = await supabaseAdmin
      .from("refund_policy")
      .upsert({ policy_key: "default", ...values, updated_at: new Date().toISOString() }, { onConflict: "policy_key" })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    await logAudit("REFUND_POLICY_UPDATED", req.profile.username, "refund_policy", "ECONOMY", values);
    res.json({ policy: data });
  } catch (err) {
    res.status(400).json({ message: err.message || "Could not update refund policy." });
  }
}

async function getRefundRequests(req, res, next) {
  try {
    const { data: refunds, error } = await supabaseAdmin
      .from("refund_requests")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) throw new Error(error.message);
    const sessionIds = (refunds || []).map((item) => item.session_id);
    const userIds = (refunds || []).map((item) => item.user_id);
    const [{ data: sessions, error: sessionError }, { data: users, error: userError }] = await Promise.all([
      sessionIds.length
        ? supabaseAdmin.from("sessions").select("id, session_type, scheduled_at, status, provider_id").in("id", sessionIds)
        : Promise.resolve({ data: [], error: null }),
      userIds.length
        ? supabaseAdmin.from("profiles").select("id, username, registration_type").in("id", userIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (sessionError) throw new Error(sessionError.message);
    if (userError) throw new Error(userError.message);
    const sessionMap = new Map((sessions || []).map((session) => [session.id, session]));
    const userMap = new Map((users || []).map((user) => [user.id, user]));
    res.json({
      refunds: (refunds || []).map((refund) => ({
        ...refund,
        session: sessionMap.get(refund.session_id) || null,
        user: userMap.get(refund.user_id) || null,
      })),
    });
  } catch (err) {
    next(err);
  }
}

async function reviewRefundRequest(req, res) {
  try {
    const action = String(req.body.action || "").toUpperCase();
    if (!["APPROVE", "REJECT"].includes(action)) {
      return res.status(400).json({ message: "Choose approve or reject." });
    }
    const refund = await processRefundRequest({
      refundId: req.params.id,
      adminId: req.profile.id,
      approve: action === "APPROVE",
      adminNote: String(req.body.note || "").slice(0, 1000),
    });
    await logAudit(action === "APPROVE" ? "REFUND_APPROVED" : "REFUND_REJECTED", req.profile.username, "refund_requests", "ECONOMY", {
      refundId: refund.id,
      sessionId: refund.session_id,
      refundAmount: refund.refund_amount,
      paymentMethod: refund.payment_method,
    });
    res.json({ refund, message: action === "APPROVE" ? "Refund processed." : "Refund request rejected." });
  } catch (err) {
    const message = err instanceof Error && err.message
      ? err.message
      : err?.error?.description || err?.error?.reason || err?.description ||
        (typeof err?.message === "string" ? err.message : null) ||
        (typeof err === "string" ? err : JSON.stringify(err)) ||
        "Could not review refund request.";
    console.error("Admin refund review failed:", req.params.id, message);
    res.status(400).json({ message: message || "Could not review refund request." });
  }
}



// POST /api/admin/spocs
// async function createSpoc(req, res) {
//   try {
//     const {
//       name,
//       username,
//       email,
//       password,
//       instituteId,
//       newInstituteName,
//       customSpocCode,
//     } = req.body;

//     let resolvedInstituteId = instituteId || null;
//     let instituteName = "";

//     if (!resolvedInstituteId && newInstituteName?.trim()) {
//       const { data: inst, error: instErr } = await supabaseAdmin
//         .from("institutes")
//         .upsert({ name: newInstituteName.trim() }, { onConflict: "name" })
//         .select("id, name")
//         .single();
//       if (instErr) throw new Error(instErr.message);
//       resolvedInstituteId = inst.id;
//       instituteName = inst.name;
//     } else if (resolvedInstituteId) {
//       const { data: inst } = await supabaseAdmin
//         .from("institutes")
//         .select("name")
//         .eq("id", resolvedInstituteId)
//         .single();
//       instituteName = inst?.name || "INST";
//     }

//     if (!resolvedInstituteId) {
//       return res.status(400).json({ message: "Please select or enter an institute." });
//     }

//     // Generate unique SPOC Institute Code e.g. ETN-MIT-4821
//     const prefix = (instituteName || "ETN")
//       .replace(/[^a-zA-Z0-9]/g, "")
//       .toUpperCase()
//       .slice(0, 4);
//     const spocCode = (
//       customSpocCode?.trim() ||
//       `ETN-${prefix || "INST"}-${Math.floor(1000 + Math.random() * 9000)}`
//     ).toUpperCase();

//     // 1. Create SPOC record linked to institute
//     const { data: spoc, error: spocErr } = await supabaseAdmin
//       .from("spocs")
//       .insert({
//         name: name || username,
//         email: email || null,
//         institute_id: resolvedInstituteId,
//         spoc_code: spocCode,
//         is_active: true,
//       })
//       .select("*, institute:institute_id(id, name)")
//       .single();

//     if (spocErr) throw new Error(spocErr.message);

//     // 2. Create SPOC login account in profiles (and Supabase Auth if used)
//     if (email && password) {
//       const { data: authUser, error: authErr } = await supabaseAdmin.auth.admin.createUser({
//         email,
//         password,
//         email_confirm: true,
//       });
//       if (authErr) throw new Error(authErr.message);

//       await supabaseAdmin.from("profiles").upsert({
//         id: authUser.user.id,
//         username: username || name,
//         role: "SPOC",
//         spoc_id: spoc.id,
//         institute_id: resolvedInstituteId,
//         is_active: true,
//       });
//     }

//     res.status(201).json({
//       message: `SPOC created for ${spoc.institute?.name} with code ${spocCode}`,
//       spoc,
//     });
//   } catch (err) {
//     res.status(400).json({ message: err.message || "Failed to create SPOC." });
//   }
// }


// const { supabaseAdmin } = require("../config/supabase");

// Inside getAdminDashboard(req, res, next)
async function getAdminDashboard(req, res, next) {
  try {
    const [
      { data: users },
      { data: spocs },
      { data: institutes },
      { data: sessions },
      { data: escalations },
      { data: sounds },
      { data: quests },
    ] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("*, spocs(name, spoc_code), institutes(name)")
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("spocs")
        .select("*, institute:institute_id(id, name, city, code)")
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("institutes")
        .select("*")
        .order("name", { ascending: true }),
      supabaseAdmin
        .from("sessions")
        .select("*, student:student_id(username), provider:provider_id(username)")
        .order("created_at", { ascending: false })
        .limit(50),
      supabaseAdmin
        .from("escalations")
        .select("*, student:student_id(username)")
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("wellbeing_sounds")
        .select("*")
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("quest_cards")
        .select("*")
        .order("created_at", { ascending: false }),
    ]);

    res.json({
      users: users || [],
      spocs: spocs || [],
      institutes: institutes || [],
      sessions: sessions || [],
      escalations: escalations || [],
      sounds: sounds || [],
      quests: quests || [],
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/admin/institutes -> Create a standalone Institute
async function createInstitute(req, res) {
  try {
    const { name, city, code } = req.body;
    if (!name?.trim()) {
      return res.status(400).json({ message: "Institute name is required." });
    }

    const cleanCode = (
      code?.trim() ||
      name.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 6)
    ).toUpperCase();

    const { data: institute, error } = await supabaseAdmin
      .from("institutes")
      .insert({
        name: name.trim(),
        city: city?.trim() || "",
        code: cleanCode,
        is_active: true,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({
      message: `Institute "${institute.name}" added!`,
      institute,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to create institute." });
  }
}

// POST /api/admin/spocs -> Create Institute + SPOC + SPOC Login Profile
// POST /api/admin/spocs -> Create Institute + SPOC + SPOC Login Profile via createAuthAccount
// POST /api/admin/spocs -> Create Institute + SPOC + SPOC Login Profile via createAuthAccount
async function createSpoc(req, res) {
  try {
    const {
      instituteMode,
      institutionId,
      institutionName,
      institutionCity,
      spocName,
      username,
      password,
      customSpocCode,
    } = req.body;

    const cleanUsername = (username || "").trim().toLowerCase();

    if (!spocName?.trim() || !cleanUsername || !password || password.length < 6) {
      return res.status(400).json({
        message: "SPOC name, login username, and a password (min 6 characters) are required.",
      });
    }

    let resolvedInstId = institutionId || null;
    let resolvedInstName = "";
    let existingInstCode = null;

    // 1. Resolve or create in `institutes`
    if (instituteMode === "NEW" || (!resolvedInstId && institutionName?.trim())) {
      if (!institutionName?.trim()) {
        return res.status(400).json({ message: "Please enter the institute name." });
      }

      const { data: inst, error: instErr } = await supabaseAdmin
        .from("institutes")
        .insert({
          name: institutionName.trim(),
          city: institutionCity?.trim() || "",
          is_active: true,
        })
        .select("*")
        .single();

      if (instErr) throw new Error(instErr.message);
      resolvedInstId = inst.id;
      resolvedInstName = inst.name;
    } else if (resolvedInstId) {
      const { data: inst, error: instErr } = await supabaseAdmin
        .from("institutes")
        .select("*")
        .eq("id", resolvedInstId)
        .single();

      if (instErr || !inst) throw new Error("Selected institute not found.");
      resolvedInstName = inst.name;
      existingInstCode = inst.spoc_code || inst.code || null;
    } else {
      return res.status(400).json({ message: "Please select or enter an institute." });
    }

    // 2. Generate or reuse SPOC Institute Code
    const prefix = (resolvedInstName || "INST")
      .replace(/[^a-zA-Z0-9]/g, "")
      .toUpperCase()
      .slice(0, 4);

    const spocCode = (
      customSpocCode?.trim() ||
      existingInstCode ||
      `ETN-${prefix || "INST"}-${Math.floor(1000 + Math.random() * 9000)}`
    ).toUpperCase();

    await supabaseAdmin
      .from("institutes")
      .update({ spoc_code: spocCode })
      .eq("id", resolvedInstId);

    // 3. Insert SPOC row linked to `institutes(id)`
    const { data: spoc, error: spocErr } = await supabaseAdmin
      .from("spocs")
      .insert({
        name: spocName.trim(),
        institute_id: resolvedInstId,
        spoc_code: spocCode,
        is_active: true,
      })
      .select("*")
      .single();

    if (spocErr) throw new Error(spocErr.message);

    // 4. Create SPOC login account using `createAuthAccount` (matches `toInternalEmail(username)` in `login()`)
    const member = await createAuthAccount({
      username: cleanUsername,
      password,
      role: "SPOC",
      registrationType: "ADMIN",
      spocId: spoc.id,
      mustChangePassword: false,
    });

    // Attach `institute_id` onto the newly created SPOC profile
    await supabaseAdmin
      .from("profiles")
      .update({ institute_id: resolvedInstId })
      .eq("id", member.id);

    await logAudit("SPOC_CREATED", `Admin -> ${member.username}`, "spocs", "INSTITUTE");

    res.status(201).json({
      message: `Created SPOC login "${member.username}" for ${resolvedInstName} (${spocCode})`,
      spoc,
      member,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to create SPOC." });
  }
}
async function grantInstituteCredits(req, res) {
  try {
    const { instituteId, amount, reason } = req.body;
    const credits = Number(amount);

    if (!instituteId || !credits || credits <= 0) {
      return res
        .status(400)
        .json({ message: "Please select an institute and enter a positive credit amount." });
    }

    // 1. Fetch institute name & any linked SPOCs
    const [{ data: inst }, { data: linkedSpocs }] = await Promise.all([
      supabaseAdmin.from("institutes").select("id, name").eq("id", instituteId).maybeSingle(),
      supabaseAdmin.from("spocs").select("id").eq("institute_id", instituteId),
    ]);

    if (!inst) {
      return res.status(404).json({ message: "Institute not found." });
    }

    const spocIds = (linkedSpocs || []).map((s) => s.id);

    // 2. Fetch all active students (`role = 'USER'`) belonging to this institute or its SPOC(s)
    let studentQuery = supabaseAdmin
      .from("profiles")
      .select("id, username, credits_balance")
      .eq("role", "USER")
      .eq("is_active", true);

    if (spocIds.length > 0) {
      studentQuery = studentQuery.or(
        `institute_id.eq.${instituteId},spoc_id.in.(${spocIds.join(",")})`
      );
    } else {
      studentQuery = studentQuery.eq("institute_id", instituteId);
    }

    const { data: students, error: stuErr } = await studentQuery;
    if (stuErr) throw new Error(stuErr.message);

    if (!students || students.length === 0) {
      return res
        .status(404)
        .json({ message: `No active students found under ${inst.name}.` });
    }

    // 3. Update each student's balance & record credit transactions
    const note = reason?.trim() || `Institute bulk credit grant (${inst.name})`;
    const txRows = [];

    await Promise.all(
      students.map((stu) => {
        const newBalance = (stu.credits_balance || 0) + credits;
        txRows.push({
          profile_id: stu.id,
          amount: credits,
          tx_type: "GRANTED",
          reason: note,
          created_by: req.profile.id,
        });
        return supabaseAdmin
          .from("profiles")
          .update({ credits_balance: newBalance, updated_at: new Date().toISOString() })
          .eq("id", stu.id);
      })
    );

    await supabaseAdmin.from("credit_transactions").insert(txRows);

    await logAudit(
      "CREDIT_GRANT_INSTITUTE",
      `Admin -> ${inst.name} (${students.length} students, +${credits} ECC each)`,
      "credit_transactions",
      "CREDITS"
    );

    res.json({
      message: `Granted ${credits} ECC each to ${students.length} student(s) of ${inst.name}!`,
      studentsCount: students.length,
      totalGranted: credits * students.length,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to grant institute credits." });
  }
}
module.exports = {
  getOverview,
  getSiteAnalytics,
  getMembers,
  toggleMemberStatus,
  createStaffMember,
  assignRole,
  grantCredits,
  getReferralCodes,
  generateReferralCode,
  getBlackboxSettings,
  updateBlackboxSettings,
  getBlackboxReferralCodes,
  generateBlackboxReferralCode,
  getSessions,
  createSession,
  getInstitutions,
  createInstitution,
  toggleInstitutionStatus,
  generateSpocCodeForInstitution,
  getInquiries,
  createInquiry,
  updateInquiryStatus,
  getTrainingModules,
  createTrainingModule,
  toggleTrainingModule,
  deleteTrainingModule,
  getSounds,
  createSound,
  deleteSound,
  getQuestCards,
  createQuestCard,
  deleteQuestCard,
  getEscalations,
  updateEscalationStatus,
  getAuditLogs,
  getServicePricing,
  updateServicePricing,
  getAdminRefundPolicy,
  updateAdminRefundPolicy,
  getRefundRequests,
  reviewRefundRequest,
  getAdminDashboard,
  createInstitute,
  createSpoc,
  grantInstituteCredits,
};
// POST /api/admin/grant-institute-credits -> Grant ECC credits to all active students of an institute
