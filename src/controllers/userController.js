const { supabaseAdmin } = require("../config/supabase");
const crypto = require("crypto");

const PEER_ROLES = ["PEER_TO_PEER", "peer_to_peer", "PEER", "peer"];

const PRICING = {
  EXPERT_VIDEO: { price_eternian: 10, duration_minutes: 30, is_free: false },
  PEER_CHAT: { price_eternian: 5, duration_minutes: 30, is_free: false },
  BLACKBOX_VOICE: { price_eternian: 10, duration_minutes: 30, is_free: false },
  SOUND_THERAPY: { is_free: false },
  SESSION_MINUTES: 30,
};

async function deductWallet(profileId, cost, reason) {
  const { data: profile, error } = await supabaseAdmin
    .from("profiles")
    .select("credits_balance")
    .eq("id", profileId)
    .single();

  if (error || !profile) throw new Error("Profile not found.");
  if ((profile.credits_balance || 0) < cost) {
    throw new Error(`Insufficient wallet balance. ${cost} Eternian Money required.`);
  }

  const newBalance = profile.credits_balance - cost;
  await supabaseAdmin
    .from("profiles")
    .update({ credits_balance: newBalance })
    .eq("id", profileId);

  await supabaseAdmin.from("credit_transactions").insert({
    profile_id: profileId,
    amount: -cost,
    tx_type: "SPENT",
    reason,
  });

  return newBalance;
}

// 1. User Dashboard & Wallet Summary
async function getUserDashboard(req, res, next) {
  try {
    const userId = req.profile.id;

    const [
      { data: profile },
      { data: mentors },
      { data: peers },
      { data: sessions },
      { data: quests },
      { data: completedQuests },
      { data: sounds },
      { data: unlockedSounds },
      { data: journal },
      { data: transactions },
    ] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, public_id, username, role, registration_type, credits_balance, xp_points, bio, spocs(name)")
        .eq("id", userId)
        .single(),
      supabaseAdmin
        .from("profiles")
        .select("id, public_id, username, specialty, bio, is_active, role")
        .in("role", ["MENTOR", "mentor"]),
      // Strictly fetch ONLY PEER_TO_PEER / PEER accounts (never USER, ADMIN, MENTOR, BLACKBOX_MENTOR, or SPOC)
      supabaseAdmin
        .from("profiles")
        .select("id, public_id, username, bio, role, is_active")
        .in("role", PEER_ROLES)
        .neq("id", userId),
      supabaseAdmin
        .from("sessions")
        .select("*, provider:provider_id(id, username, specialty, bio, role), student:student_id(id, username, role)")
        .or(`student_id.eq.${userId},provider_id.eq.${userId}`)
        .order("created_at", { ascending: false }),
      supabaseAdmin.from("quest_cards").select("*").eq("is_active", true).order("created_at", { ascending: true }),
      supabaseAdmin.from("quest_responses").select("quest_id").eq("profile_id", userId),
      supabaseAdmin.from("wellbeing_sounds").select("*").eq("is_published", true).order("created_at", { ascending: false }),
      supabaseAdmin.from("user_unlocked_sounds").select("sound_id").eq("profile_id", userId),
      supabaseAdmin
        .from("self_help_entries")
        .select("*")
        .eq("profile_id", userId)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("credit_transactions")
        .select("*")
        .eq("profile_id", userId)
        .order("created_at", { ascending: false })
        .limit(20),
    ]);

    const verifiedPeers = (peers || []).filter(
      (p) => p.id !== userId && PEER_ROLES.includes(String(p.role || "").trim())
    );

    res.json({
      profile,
      pricing: PRICING,
      mentors: mentors || [],
      peers: verifiedPeers,
      sessions: sessions || [],
      quests: quests || [],
      completedQuestIds: (completedQuests || []).map((q) => q.quest_id),
      sounds: sounds || [],
      unlockedSoundIds: (unlockedSounds || []).map((u) => u.sound_id),
      journal: journal || [],
      transactions: transactions || [],
    });
  } catch (err) {
    next(err);
  }
}

async function updateProfileDetails(req, res, next) {
  try {
    const { bio } = req.body;
    const { data, error } = await supabaseAdmin
      .from("profiles")
      .update({ bio: bio || "", updated_at: new Date().toISOString() })
      .eq("id", req.profile.id)
      .select("id, username, bio")
      .single();

    if (error) throw new Error(error.message);
    res.json({ profile: data });
  } catch (err) {
    next(err);
  }
}

// 2. Wallet: Convert Real Money (INR) -> Eternian Money (1 INR = 1 Eternian)
async function createWalletOrder(req, res) {
  try {
    const amountInr = Number(req.body.amountInr || req.body.amount || 0);
    if (!amountInr || amountInr < 1) {
      return res.status(400).json({ message: "Please enter an amount of at least ₹1." });
    }

    const coins = Math.floor(amountInr);
    const hasRazorpay =
      Boolean(process.env.RAZORPAY_KEY_ID) &&
      Boolean(process.env.RAZORPAY_KEY_SECRET) &&
      !process.env.RAZORPAY_KEY_ID.includes("your_");

    if (!hasRazorpay) {
      const demoOrderId = `demo_${Date.now()}`;

      await supabaseAdmin.from("wallet_orders").insert({
        user_id: req.profile.id,
        razorpay_order_id: demoOrderId,
        amount_inr: amountInr,
        eternian_coins: coins,
        status: "PAID",
      });

      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("credits_balance")
        .eq("id", req.profile.id)
        .single();

      const updatedBalance = (profile?.credits_balance || 0) + coins;

      await supabaseAdmin
        .from("profiles")
        .update({ credits_balance: updatedBalance })
        .eq("id", req.profile.id);

      await supabaseAdmin.from("credit_transactions").insert({
        profile_id: req.profile.id,
        amount: coins,
        tx_type: "EARNED",
        reason: `Wallet Top-Up (₹${amountInr} → ${coins} Eternian)`,
      });

      return res.json({
        demoMode: true,
        message: `Added ${coins} Eternian Money to your wallet!`,
        credits_balance: updatedBalance,
      });
    }

    const { default: Razorpay } = await import("razorpay");
    const razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });

    const order = await razorpay.orders.create({
      amount: Math.round(amountInr * 100),
      currency: "INR",
      receipt: `etn_${Date.now()}`,
    });

    const { error: insertErr } = await supabaseAdmin.from("wallet_orders").insert({
      user_id: req.profile.id,
      razorpay_order_id: order.id,
      amount_inr: amountInr,
      eternian_coins: coins,
      status: "CREATED",
    });

    if (insertErr) throw new Error(insertErr.message);

    res.json({
      demoMode: false,
      order,
      keyId: process.env.RAZORPAY_KEY_ID,
      eternianCoins: coins,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to create Razorpay order." });
  }
}

async function verifyWalletPayment(req, res) {
  try {
    const orderId = req.body.razorpay_order_id || req.body.orderId;
    const { razorpay_payment_id, razorpay_signature } = req.body;

    if (!orderId || !razorpay_payment_id) {
      return res.status(400).json({ message: "Missing Razorpay payment details." });
    }

    const { data: order, error } = await supabaseAdmin
      .from("wallet_orders")
      .select("*")
      .eq("razorpay_order_id", orderId)
      .eq("user_id", req.profile.id)
      .single();

    if (error || !order) return res.status(404).json({ message: "Wallet order not found." });
    if (order.status === "PAID") {
      return res.json({ message: "Already credited", alreadyPaid: true });
    }

    if (process.env.RAZORPAY_KEY_SECRET) {
      const expected = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${order.razorpay_order_id}|${razorpay_payment_id}`)
        .digest("hex");

      if (expected !== razorpay_signature) {
        return res.status(400).json({ message: "Payment signature verification failed." });
      }
    }

    await supabaseAdmin
      .from("wallet_orders")
      .update({
        status: "PAID",
        razorpay_payment_id,
        razorpay_signature: razorpay_signature || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", order.id);

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("credits_balance")
      .eq("id", req.profile.id)
      .single();

    const coinsToAdd = Number(order.eternian_coins || order.amount_inr || 0);
    const updatedBalance = (profile?.credits_balance || 0) + coinsToAdd;

    await supabaseAdmin
      .from("profiles")
      .update({ credits_balance: updatedBalance })
      .eq("id", req.profile.id);

    await supabaseAdmin.from("credit_transactions").insert({
      profile_id: req.profile.id,
      amount: coinsToAdd,
      tx_type: "EARNED",
      reason: `Wallet Top-Up (₹${order.amount_inr} → ${coinsToAdd} Eternian)`,
    });

    res.json({
      message: `Added ${coinsToAdd} Eternian Money to your wallet!`,
      credits_balance: updatedBalance,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 3. Expert Connect: 10 Eternian Money for up to 30 mins Video Call
async function getExperts(req, res, next) {
  try {
    const { data, error } = await supabaseAdmin
      .from("profiles")
      .select("id, public_id, username, specialty, bio, is_active")
      .in("role", ["MENTOR", "mentor"]);

    if (error) throw new Error(error.message);
    res.json({ experts: data || [] });
  } catch (err) {
    next(err);
  }
}

async function bookExpertSession(req, res) {
  try {
    const expertId = req.body.expertId || req.body.mentorId;
    const { scheduledAt, notes } = req.body;
    if (!expertId) return res.status(400).json({ message: "Please select an expert mentor." });

    const cost = PRICING.EXPERT_VIDEO.price_eternian;

    const remainingBalance = await deductWallet(
      req.profile.id,
      cost,
      `Expert Connect Video (${PRICING.SESSION_MINUTES} min)`
    );

    const { data: session, error } = await supabaseAdmin
      .from("sessions")
      .insert({
        session_type: "APPOINTMENT",
        student_id: req.profile.id,
        provider_id: expertId,
        status: "ACTIVE",
        max_duration_minutes: PRICING.SESSION_MINUTES,
        amount_paid: cost,
        is_paid_unlocked: true,
        notes: notes || "",
        scheduled_at: scheduledAt || new Date().toISOString(),
      })
      .select("*, provider:provider_id(id, username, specialty)")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ message: "Expert counseling session booked!", session, remainingBalance });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 4. Peer Connect: Strictly USER <-> PEER_TO_PEER / PEER Only (First 5 messages FREE, then 5 ETN for 30 mins)
async function startPeerChat(req, res) {
  try {
    const userId = req.profile?.id || req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "User session not found." });
    }

    let partnerId = req.body?.peerId || null;

    // 1. Verify target peerId strictly has a PEER_TO_PEER / PEER role
    if (partnerId) {
      const { data: targetPeer, error: peerErr } = await supabaseAdmin
        .from("profiles")
        .select("id, username, bio, role")
        .eq("id", partnerId)
        .in("role", PEER_ROLES)
        .maybeSingle();

      if (peerErr) throw new Error(peerErr.message);
      if (!targetPeer) {
        return res.status(400).json({ message: "Selected member is not a trained Peer Supporter." });
      }
    } else {
      const { data: defaultPeer, error: defErr } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .in("role", PEER_ROLES)
        .neq("id", userId)
        .limit(1)
        .maybeSingle();

      if (defErr) throw new Error(defErr.message);
      partnerId = defaultPeer?.id || null;
    }

    if (!partnerId) {
      return res.status(404).json({ message: "No Peer Supporters are currently available." });
    }

    // 2. Look up existing PEER session where current user is student_id and PEER_TO_PEER is provider_id
    const { data: existingSessions, error: findErr } = await supabaseAdmin
      .from("sessions")
      .select("*, provider:provider_id(id, username, bio, role), student:student_id(id, username, role)")
      .eq("session_type", "PEER")
      .eq("student_id", userId)
      .eq("provider_id", partnerId)
      .order("created_at", { ascending: false });

    if (findErr) throw new Error(findErr.message);

    if (existingSessions && existingSessions.length > 0) {
      const primary = existingSessions[0];

      if (primary.status !== "ACTIVE") {
        await supabaseAdmin
          .from("sessions")
          .update({ status: "ACTIVE" })
          .eq("id", primary.id);
        primary.status = "ACTIVE";
      }

      const sessionIds = existingSessions.map((s) => s.id);
      const { data: messages, error: msgErr } = await supabaseAdmin
        .from("chat_messages")
        .select("*, sender:sender_id(username)")
        .in("session_id", sessionIds)
        .order("created_at", { ascending: true });

      if (msgErr) throw new Error(msgErr.message);
      return res.json({ session: primary, messages: messages || [] });
    }

    // 3. Create new PEER session for this user + PEER_TO_PEER supporter
    const { data: newSession, error: createErr } = await supabaseAdmin
      .from("sessions")
      .insert({
        session_type: "PEER",
        student_id: userId,
        provider_id: partnerId,
        status: "ACTIVE",
        max_duration_minutes: PRICING.SESSION_MINUTES,
        free_messages_used: 0,
        is_paid_unlocked: false,
      })
      .select("*, provider:provider_id(id, username, bio, role), student:student_id(id, username, role)")
      .single();

    if (createErr) throw new Error(createErr.message);
    return res.status(201).json({ session: newSession, messages: [] });
  } catch (err) {
    return res.status(400).json({ message: err.message || "Failed to open peer chat." });
  }
}

async function unlockPeerChat(req, res) {
  try {
    const sessionId = req.body.sessionId || req.params.id;
    const cost = PRICING.PEER_CHAT.price_eternian;

    const remainingBalance = await deductWallet(
      req.profile.id,
      cost,
      `Peer Connect Chat (${PRICING.SESSION_MINUTES} min)`
    );

    const paidUntil = new Date(Date.now() + PRICING.SESSION_MINUTES * 60 * 1000).toISOString();

    const { data: session, error } = await supabaseAdmin
      .from("sessions")
      .update({
        is_paid_unlocked: true,
        amount_paid: cost,
        paid_until: paidUntil,
      })
      .eq("id", sessionId)
      .select("*, provider:provider_id(id, username, bio, role), student:student_id(id, username, role)")
      .single();

    if (error) throw new Error(error.message);
    res.json({ session, remainingBalance });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 5. BlackBox Instant Voice Call: 10 Eternian Money for up to 30 mins
async function startBlackboxVoice(req, res) {
  try {
    const cost = PRICING.BLACKBOX_VOICE.price_eternian;
    const remainingBalance = await deductWallet(
      req.profile.id,
      cost,
      `BlackBox Audio Call (${PRICING.SESSION_MINUTES} min)`
    );

    const { data: mentor } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("role", "BLACKBOX_MENTOR")
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();

    const { data: session, error } = await supabaseAdmin
      .from("sessions")
      .insert({
        session_type: "BLACKBOX",
        student_id: req.profile.id,
        provider_id: mentor?.id || null,
        status: "ACTIVE",
        max_duration_minutes: PRICING.SESSION_MINUTES,
        amount_paid: cost,
        is_paid_unlocked: true,
        notes: "Audio-only support room (30 min limit)",
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ session, remainingBalance });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function submitEmergencyContact(req, res) {
  try {
    const { relationship, contactInfo } = req.body;
    await supabaseAdmin.from("escalations").insert({
      category: "EMERGENCY_CONTACT",
      summary: "Emergency Contact",
      context_details: `Contact: ${contactInfo}`,
      student_id: req.profile.id,
      relationship: relationship || "Parent / Guardian",
      status: "OPEN",
    });

    res.status(201).json({ message: "Emergency contact saved securely." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 6. Sound Therapy (Free vs Paid Unlock + Play Counter)
async function unlockSound(req, res) {
  try {
    const { id } = req.params;
    const { data: sound } = await supabaseAdmin
      .from("wellbeing_sounds")
      .select("*")
      .eq("id", id)
      .single();

    if (!sound) return res.status(404).json({ message: "Track not found." });
    if (!sound.is_paid || sound.price_eternian <= 0) {
      return res.json({ unlocked: true });
    }

    const remainingBalance = await deductWallet(
      req.profile.id,
      sound.price_eternian,
      `Sound Therapy: ${sound.title}`
    );

    await supabaseAdmin.from("user_unlocked_sounds").upsert({
      profile_id: req.profile.id,
      sound_id: sound.id,
    });

    res.json({ unlocked: true, remainingBalance });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function recordSoundPlay(req, res) {
  try {
    const { id } = req.params;
    const { data: sound } = await supabaseAdmin
      .from("wellbeing_sounds")
      .select("plays_count")
      .eq("id", id)
      .single();

    if (sound) {
      await supabaseAdmin
        .from("wellbeing_sounds")
        .update({ plays_count: (sound.plays_count || 0) + 1 })
        .eq("id", id);
    }

    res.json({ played: true });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 7. Self-Help Quests & Journal
async function completeQuest(req, res) {
  try {
    const { questId, responseText } = req.body;
    const userId = req.profile.id;

    const { data: quest } = await supabaseAdmin
      .from("quest_cards")
      .select("*")
      .eq("id", questId)
      .single();

    if (!quest) return res.status(404).json({ message: "Quest not found." });

    await supabaseAdmin.from("quest_responses").insert({
      quest_id: questId,
      profile_id: userId,
      response_text: responseText || "Completed",
    });

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("xp_points, credits_balance")
      .eq("id", userId)
      .single();

    const newXp = (profile?.xp_points || 0) + quest.xp_reward;
    const newCredits = (profile?.credits_balance || 0) + quest.xp_reward;

    await supabaseAdmin
      .from("profiles")
      .update({ xp_points: newXp, credits_balance: newCredits })
      .eq("id", userId);

    await supabaseAdmin.from("credit_transactions").insert({
      profile_id: userId,
      amount: quest.xp_reward,
      tx_type: "EARNED",
      reason: `Quest: ${quest.title}`,
    });

    res.status(201).json({ xp_points: newXp, credits_balance: newCredits });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getJournalEntries(req, res, next) {
  try {
    const { data } = await supabaseAdmin
      .from("self_help_entries")
      .select("*")
      .eq("profile_id", req.profile.id)
      .order("created_at", { ascending: false });

    res.json({ entries: data || [] });
  } catch (err) {
    next(err);
  }
}

async function createJournalEntry(req, res) {
  try {
    const { mood_label, entry_text } = req.body;
    const { data, error } = await supabaseAdmin
      .from("self_help_entries")
      .insert({
        profile_id: req.profile.id,
        mood_label: mood_label || "Calm",
        entry_text,
      })
      .select("*")
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ entry: data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getPeerMessages(req, res) {
  try {
    const { sessionId } = req.params;
    const { data: messages, error } = await supabaseAdmin
      .from("chat_messages")
      .select("*, sender:sender_id(id, username)")
      .eq("session_id", sessionId)
      .order("created_at", { ascending: true });

    if (error) throw new Error(error.message);
    res.json({ messages: messages || [] });
  } catch (err) {
    res.status(400).json({ message: err.message || "Failed to load messages." });
  }
}

// 8. Mentor Availability Slots & Slot-Based Video Booking
async function getExpertAvailableSlots(req, res) {
  try {
    const { expertId } = req.params;
    const { data: slots, error } = await supabaseAdmin
      .from("mentor_availability_slots")
      .select("id, mentor_id, slot_start, slot_end, is_booked")
      .eq("mentor_id", expertId)
      .eq("is_booked", false)
      .gt("slot_start", new Date().toISOString())
      .order("slot_start", { ascending: true });

    if (error) throw new Error(error.message);
    res.json({ slots: slots || [] });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function bookExpert(req, res) {
  try {
    const studentId = req.profile.id;
    const { expertId, slotId } = req.body;

    if (!slotId) {
      return res.status(400).json({ message: "Please select an available time slot first." });
    }

    const { data: slot, error: slotErr } = await supabaseAdmin
      .from("mentor_availability_slots")
      .select("*")
      .eq("id", slotId)
      .eq("mentor_id", expertId)
      .eq("is_booked", false)
      .single();

    if (slotErr || !slot) {
      return res.status(400).json({ message: "This time slot was just booked. Please pick another." });
    }

    const cost = PRICING.EXPERT_VIDEO.price_eternian;
    await deductWallet(
      studentId,
      cost,
      `Booked Expert Connect slot (${new Date(slot.slot_start).toLocaleString()})`
    );

    const { data: session, error: sessErr } = await supabaseAdmin
      .from("sessions")
      .insert({
        session_type: "APPOINTMENT",
        student_id: studentId,
        provider_id: expertId,
        slot_id: slot.id,
        scheduled_at: slot.slot_start,
        status: "PENDING",
        max_duration_minutes: PRICING.SESSION_MINUTES,
        amount_paid: cost,
        cost_credits: cost,
      })
      .select("*")
      .single();

    if (sessErr) throw new Error(sessErr.message);

    await supabaseAdmin
      .from("mentor_availability_slots")
      .update({
        is_booked: true,
        booked_by: studentId,
        session_id: session.id,
      })
      .eq("id", slot.id);

    res.status(201).json({
      session,
      message: "Time slot requested! Waiting for mentor confirmation.",
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

// 9. BlackBox Audio Experts & Slot-Based Audio Booking (Voice-Only)
async function getBlackboxExperts(req, res, next) {
  try {
    const [{ data: experts }, { data: slots }] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, public_id, username, specialty, bio")
        .eq("role", "BLACKBOX_MENTOR")
        .eq("is_active", true)
        .order("username", { ascending: true }),
      supabaseAdmin
        .from("mentor_availability_slots")
        .select("*")
        .eq("is_booked", false)
        .gte("slot_start", new Date().toISOString())
        .order("slot_start", { ascending: true }),
    ]);

    const slotsByExpert = {};
    (slots || []).forEach((sl) => {
      if (!slotsByExpert[sl.mentor_id]) slotsByExpert[sl.mentor_id] = [];
      slotsByExpert[sl.mentor_id].push(sl);
    });

    const enriched = (experts || []).map((exp) => ({
      ...exp,
      slots: slotsByExpert[exp.id] || [],
    }));

    res.json({ experts: enriched });
  } catch (err) {
    next(err);
  }
}

async function bookBlackboxSlot(req, res) {
  try {
    const studentId = req.profile.id;
    const { expertId, slotId } = req.body;

    if (!expertId || !slotId) {
      return res.status(400).json({ message: "Please choose a BlackBox expert and time slot." });
    }

    const { data: slot, error: slotErr } = await supabaseAdmin
      .from("mentor_availability_slots")
      .select("*")
      .eq("id", slotId)
      .eq("mentor_id", expertId)
      .eq("is_booked", false)
      .single();

    if (slotErr || !slot) {
      return res.status(400).json({ message: "This slot is no longer available." });
    }

    const { data: pricing } = await supabaseAdmin
      .from("service_pricing")
      .select("price_eternian, is_free")
      .eq("service_key", "BLACKBOX")
      .maybeSingle();

    const cost = pricing?.is_free
      ? 0
      : Number(pricing?.price_eternian ?? PRICING.BLACKBOX_VOICE.price_eternian);

    if (cost > 0) {
      await deductWallet(
        studentId,
        cost,
        `BlackBox Audio Slot (${new Date(slot.slot_start).toLocaleString()})`
      );
    }

    const { data: session, error: sessErr } = await supabaseAdmin
      .from("sessions")
      .insert({
        session_type: "BLACKBOX",
        student_id: studentId,
        provider_id: expertId,
        slot_id: slot.id,
        scheduled_at: slot.slot_start,
        max_duration_minutes: PRICING.SESSION_MINUTES,
        status: "PENDING",
        amount_paid: cost,
        cost_credits: cost,
      })
      .select("*")
      .single();

    if (sessErr) throw new Error(sessErr.message);

    await supabaseAdmin
      .from("mentor_availability_slots")
      .update({ is_booked: true, booked_by: studentId, session_id: session.id })
      .eq("id", slot.id);

    res.status(201).json({
      session,
      message: "BlackBox audio slot requested! Waiting for expert confirmation.",
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

module.exports = {
  getUserDashboard,
  updateProfileDetails,
  createWalletOrder,
  verifyWalletPayment,
  getExperts,
  bookExpertSession,
  startPeerChat,
  unlockPeerChat,
  startBlackboxVoice,
  submitEmergencyContact,
  unlockSound,
  recordSoundPlay,
  completeQuest,
  getJournalEntries,
  createJournalEntry,
  getPeerMessages,
  getExpertAvailableSlots,
  bookExpert,
  bookBlackboxSlot,
  getBlackboxExperts,
};