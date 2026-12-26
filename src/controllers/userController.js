const { supabaseAdmin } = require("../config/supabase");
const crypto = require("crypto");
const { getAllPricing, getServiceRule } = require("../services/pricingService");
const { cancelSessionAndRequestRefund } = require("../services/refundService");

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

    const { map: configuredPricing } = await getAllPricing();
    res.json({
      profile,
      pricing: {
        ...PRICING,
        EXPERT_VIDEO: { ...PRICING.EXPERT_VIDEO, ...configuredPricing.EXPERT_VIDEO },
        PEER_CHAT: { ...PRICING.PEER_CHAT, ...configuredPricing.PEER_CHAT },
        BLACKBOX_VOICE: { ...PRICING.BLACKBOX_VOICE, ...configuredPricing.BLACKBOX_VOICE },
      },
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
    if (String(req.profile.registration_type || "").toUpperCase() !== "SPOC") {
      return res.status(403).json({ message: "Wallet top-ups are available only for SPOC accounts." });
    }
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
      return res.status(503).json({ message: "Razorpay is not configured on the server." });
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
    if (String(req.profile.registration_type || "").toUpperCase() !== "SPOC") {
      return res.status(403).json({ message: "Wallet top-ups are available only for SPOC accounts." });
    }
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

async function createServicePaymentOrder(req, res) {
  try {
    if (String(req.profile.registration_type || "").toUpperCase() !== "INDIVIDUAL") {
      return res.status(403).json({ message: "Direct payments are available only for individual accounts." });
    }

    const serviceKey = String(req.body.serviceKey || "").trim().toUpperCase();
    let amountInr = 0;
    let metadata = {};
    if (serviceKey === "EXPERT_CONNECT") {
      const pricing = await getServiceRule("EXPERT_VIDEO");
      amountInr = pricing.is_free ? 0 : Number(pricing.price_eternian);
    } else if (serviceKey === "PEER_CONNECT") {
      const pricing = await getServiceRule("PEER_CHAT");
      amountInr = pricing.is_free ? 0 : Number(pricing.price_eternian);
    }
    else if (serviceKey === "SOUND_THERAPY") {
      const soundId = String(req.body.soundId || "").trim();
      if (!soundId) return res.status(400).json({ message: "A sound track is required." });
      const { data: sound, error } = await supabaseAdmin
        .from("wellbeing_sounds")
        .select("id, title, price_eternian, is_paid")
        .eq("id", soundId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!sound || !sound.is_paid || Number(sound.price_eternian) <= 0) {
        return res.status(400).json({ message: "This sound track does not require payment." });
      }
      amountInr = Number(sound.price_eternian);
      metadata = { soundId: sound.id, title: sound.title };
    } else {
      return res.status(400).json({ message: "Unsupported service payment." });
    }

    const hasRazorpay = Boolean(process.env.RAZORPAY_KEY_ID) &&
      Boolean(process.env.RAZORPAY_KEY_SECRET) &&
      !process.env.RAZORPAY_KEY_ID.includes("your_");
    if (!hasRazorpay) {
      return res.status(503).json({ message: "Razorpay is not configured on the server." });
    }

    const merchantOrderId = `svc_${crypto.randomBytes(12).toString("hex")}`;
    const amountPaise = Math.round(amountInr * 100);
    const { data: payment, error } = await supabaseAdmin
      .from("service_payment_orders")
      .insert({ merchant_order_id: merchantOrderId, user_id: req.profile.id, service_key: serviceKey, amount_paise: amountPaise, metadata })
      .select("id")
      .single();
    if (error) throw new Error(error.message);

    const { default: Razorpay } = await import("razorpay");
    const razorpay = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
    const razorpayOrder = await razorpay.orders.create({ amount: amountPaise, currency: "INR", receipt: merchantOrderId });
    const { error: updateError } = await supabaseAdmin
      .from("service_payment_orders")
      .update({ razorpay_order_id: razorpayOrder.id, updated_at: new Date().toISOString() })
      .eq("id", payment.id);
    if (updateError) throw new Error(updateError.message);

    res.json({ merchantOrderId, serviceKey, amountInr, order: razorpayOrder, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message || "Could not start payment." });
  }
}

async function verifyServicePayment(req, res) {
  try {
    if (String(req.profile.registration_type || "").toUpperCase() !== "INDIVIDUAL") {
      return res.status(403).json({ message: "Direct payments are available only for individual accounts." });
    }
    const merchantOrderId = String(req.body.merchantOrderId || "").trim();
    const razorpayOrderId = String(req.body.razorpay_order_id || "").trim();
    const paymentId = String(req.body.razorpay_payment_id || "").trim();
    const signature = String(req.body.razorpay_signature || "").trim();
    if (!merchantOrderId || !razorpayOrderId || !paymentId || !signature) {
      return res.status(400).json({ message: "Missing Razorpay payment details." });
    }

    const { data: order, error } = await supabaseAdmin
      .from("service_payment_orders")
      .select("*")
      .eq("merchant_order_id", merchantOrderId)
      .eq("user_id", req.profile.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!order) return res.status(404).json({ message: "Payment order not found." });
    if (order.status === "COMPLETED") return res.json({ paid: true, order });
    if (order.razorpay_order_id !== razorpayOrderId) {
      return res.status(400).json({ message: "Razorpay order mismatch." });
    }
    const expected = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpayOrderId}|${paymentId}`).digest("hex");
    const expectedBuffer = Buffer.from(expected, "hex");
    const suppliedBuffer = Buffer.from(signature, "hex");
    if (!/^[a-f0-9]{64}$/i.test(signature) || expectedBuffer.length !== suppliedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
      return res.status(400).json({ message: "Payment signature verification failed." });
    }

    const { error: updateError } = await supabaseAdmin
      .from("service_payment_orders")
      .update({ status: "COMPLETED", razorpay_payment_id: paymentId, updated_at: new Date().toISOString() })
      .eq("id", order.id)
      .eq("status", "CREATED");
    if (updateError) throw new Error(updateError.message);
    res.json({ paid: true, order: { ...order, status: "COMPLETED", razorpay_payment_id: paymentId } });
  } catch (err) {
    res.status(400).json({ message: err.message || "Payment verification failed." });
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

    const expertPricing = await getServiceRule("EXPERT_VIDEO");
    const cost = expertPricing.is_free ? 0 : Number(expertPricing.price_eternian);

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

    const reusableSessions = (existingSessions || []).filter(
      (item) => String(item.status || "").toUpperCase() !== "CANCELLED"
    );
    if (reusableSessions.length > 0) {
      const primary = reusableSessions[0];

      if (primary.status !== "ACTIVE") {
        await supabaseAdmin
          .from("sessions")
          .update({ status: "ACTIVE" })
          .eq("id", primary.id);
        primary.status = "ACTIVE";
      }

      const sessionIds = reusableSessions.map((s) => s.id);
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
    const peerPricing = await getServiceRule("PEER_CHAT");
    const cost = peerPricing.is_free ? 0 : Number(peerPricing.price_eternian);
    const isIndividual = String(req.profile.registration_type || "").toUpperCase() === "INDIVIDUAL";
    let remainingBalance = null;

    if (isIndividual) {
      const paymentOrderId = req.body.paymentOrderId;
      if (!paymentOrderId) return res.status(402).json({ message: "Payment is required to unlock Peer Connect." });
      const { data: payment, error: paymentError } = await supabaseAdmin
        .from("service_payment_orders")
        .select("id, service_key, status, consumed_at")
        .eq("merchant_order_id", paymentOrderId)
        .eq("user_id", req.profile.id)
        .eq("service_key", "PEER_CONNECT")
        .eq("status", "COMPLETED")
        .is("consumed_at", null)
        .maybeSingle();
      if (paymentError || !payment) return res.status(402).json({ message: "Valid payment is required to unlock Peer Connect." });
      await supabaseAdmin
        .from("service_payment_orders")
        .update({ consumed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", payment.id);
    } else {
      remainingBalance = await deductWallet(
        req.profile.id,
        cost,
        `Peer Connect Chat (${PRICING.SESSION_MINUTES} min)`
      );
    }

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
    if (isIndividual) {
      const { error: linkError } = await supabaseAdmin
        .from("service_payment_orders")
        .update({ session_id: session.id, updated_at: new Date().toISOString() })
        .eq("merchant_order_id", req.body.paymentOrderId)
        .eq("user_id", req.profile.id);
      if (linkError) throw new Error(linkError.message);
    }
    res.json({ session, remainingBalance });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

function getBlackboxQuote(priceInr, discountPercent = 0) {
  const pricePaise = Math.max(0, Math.round(Number(priceInr) * 100));
  const discountPaise = Math.round((pricePaise * discountPercent) / 100);
  const amountPaise = Math.max(0, pricePaise - discountPaise);

  return {
    priceInr: pricePaise / 100,
    discountPercent,
    discountInr: discountPaise / 100,
    payableInr: amountPaise / 100,
    amountPaise,
  };
}

async function getBlackboxPrice() {
  const { data, error } = await supabaseAdmin
    .from("blackbox_settings")
    .select("price_inr")
    .eq("id", 1)
    .single();

  if (error) throw new Error(error.message);
  return Number(data.price_inr);
}

async function findBlackboxReferralCode(rawCode) {
  const code = String(rawCode || "").trim().toUpperCase();
  if (!code) return null;

  const { data, error } = await supabaseAdmin
    .from("blackbox_referral_codes")
    .select("id, code, discount_percent")
    .eq("code", code)
    .eq("is_used", false)
    .is("reserved_order_id", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error("This BlackBox referral code is invalid or has already been used.");
  return data;
}

async function getBlackboxQuoteForUser(req, res) {
  try {
    const priceInr = await getBlackboxPrice();
    const referral = await findBlackboxReferralCode(req.body?.code);
    res.json({
      quote: getBlackboxQuote(priceInr, Number(referral?.discount_percent || 0)),
      code: referral?.code || null,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function findBlackboxPaymentSession(order) {
  if (order.session_id) {
    const { data, error } = await supabaseAdmin
      .from("sessions")
      .select("*")
      .eq("id", order.session_id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (data) return data;
  }

  const { data, error } = await supabaseAdmin
    .from("sessions")
    .select("*")
    .eq("notes", `Razorpay BlackBox order ${order.merchant_order_id}`)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}

async function completeBlackboxPayment(order, userId, paymentId = null) {
  if (order.status === "COMPLETED") {
    return { session: await findBlackboxPaymentSession(order), state: "COMPLETED" };
  }

  let currentOrder = order;
  let claimed = false;
  if (order.status === "CREATED") {
    const { data, error } = await supabaseAdmin
      .from("blackbox_payment_orders")
      .update({ status: "PROCESSING", updated_at: new Date().toISOString() })
      .eq("id", order.id)
      .eq("status", "CREATED")
      .select("*")
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (data) {
      currentOrder = data;
      claimed = true;
    } else {
      const { data: freshOrder, error: freshError } = await supabaseAdmin
        .from("blackbox_payment_orders")
        .select("*")
        .eq("id", order.id)
        .single();
      if (freshError) throw new Error(freshError.message);
      currentOrder = freshOrder;
      if (currentOrder.status === "COMPLETED") {
        return { session: await findBlackboxPaymentSession(currentOrder), state: "COMPLETED" };
      }
    }
  }

  if (currentOrder.status !== "PROCESSING") {
    return { session: null, state: currentOrder.status };
  }

  let session = await findBlackboxPaymentSession(currentOrder);
  if (!session && !claimed) return { session: null, state: "PROCESSING" };

  try {
    if (!session) {
      const { data, error } = await supabaseAdmin
        .from("sessions")
        .insert({
          session_type: "BLACKBOX",
          student_id: userId,
          provider_id: null,
          status: "PENDING",
          max_duration_minutes: PRICING.SESSION_MINUTES,
          amount_paid: Number(currentOrder.amount_paise) / 100,
          cost_credits: 0,
          is_paid_unlocked: true,
          notes: `Razorpay BlackBox order ${currentOrder.merchant_order_id}`,
        })
        .select("*")
        .single();
      if (error) throw new Error(error.message);
      session = data;
    }

    const { error: saveSessionError } = await supabaseAdmin
      .from("blackbox_payment_orders")
      .update({ session_id: session.id, updated_at: new Date().toISOString() })
      .eq("id", currentOrder.id);
    if (saveSessionError) throw new Error(saveSessionError.message);

    if (currentOrder.referral_code_id) {
      const { data: usedCode, error: codeError } = await supabaseAdmin
        .from("blackbox_referral_codes")
        .update({
          is_used: true,
          used_by: userId,
          used_at: new Date().toISOString(),
          reserved_order_id: null,
        })
        .eq("id", currentOrder.referral_code_id)
        .eq("reserved_order_id", currentOrder.merchant_order_id)
        .eq("is_used", false)
        .select("id")
        .maybeSingle();
      if (codeError) throw new Error(codeError.message);
      if (!usedCode) {
        const { data: existingCode, error: existingCodeError } = await supabaseAdmin
          .from("blackbox_referral_codes")
          .select("id")
          .eq("id", currentOrder.referral_code_id)
          .eq("is_used", true)
          .eq("used_by", userId)
          .maybeSingle();
        if (existingCodeError) throw new Error(existingCodeError.message);
        if (!existingCode) throw new Error("Could not finalize the BlackBox referral code.");
      }
    }

    const { error: completeError } = await supabaseAdmin
      .from("blackbox_payment_orders")
      .update({
        status: "COMPLETED",
        session_id: session.id,
        razorpay_payment_id: paymentId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentOrder.id);
    if (completeError) throw new Error(completeError.message);

    return { session, state: "COMPLETED" };
  } catch (err) {
    if (!session) {
      await supabaseAdmin
        .from("blackbox_payment_orders")
        .update({ status: "CREATED", updated_at: new Date().toISOString() })
        .eq("id", currentOrder.id)
        .eq("status", "PROCESSING");
    }
    throw err;
  }
}

async function createBlackboxPaymentOrder(req, res) {
  let reservedReferral = null;
  let merchantOrderId = null;

  try {
    const priceInr = await getBlackboxPrice();
    const referral = await findBlackboxReferralCode(req.body?.code);
    const quote = getBlackboxQuote(priceInr, Number(referral?.discount_percent || 0));
    merchantOrderId = `BB${Date.now()}${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

    const hasRazorpay =
      Boolean(process.env.RAZORPAY_KEY_ID) &&
      Boolean(process.env.RAZORPAY_KEY_SECRET) &&
      !process.env.RAZORPAY_KEY_ID.includes("your_");
    if (quote.amountPaise > 0 && !hasRazorpay) {
      const error = new Error("Razorpay is not configured on the server.");
      error.status = 503;
      throw error;
    }

    if (referral) {
      const { data, error } = await supabaseAdmin
        .from("blackbox_referral_codes")
        .update({ reserved_order_id: merchantOrderId })
        .eq("id", referral.id)
        .eq("is_used", false)
        .is("reserved_order_id", null)
        .select("id")
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error("This BlackBox referral code is invalid or has already been used.");
      reservedReferral = referral;
    }

    const { data: order, error: orderError } = await supabaseAdmin
      .from("blackbox_payment_orders")
      .insert({
        merchant_order_id: merchantOrderId,
        user_id: req.profile.id,
        referral_code_id: referral?.id || null,
        price_inr: quote.priceInr,
        discount_percent: quote.discountPercent,
        amount_paise: quote.amountPaise,
      })
      .select("*")
      .single();
    if (orderError) throw new Error(orderError.message);

    if (quote.amountPaise === 0) {
      const completed = await completeBlackboxPayment(order, req.profile.id);
      return res.status(201).json({
        session: completed.session,
        message: "Your BlackBox session is ready.",
      });
    }

    if (String(req.profile.registration_type || "").toUpperCase() === "SPOC") {
      const walletCost = Math.ceil(quote.amountPaise / 100);
      await deductWallet(req.profile.id, walletCost, "BlackBox mentor session");
      const completed = await completeBlackboxPayment(order, req.profile.id);
      return res.status(201).json({ session: completed.session, message: "Your BlackBox session is ready." });
    }

    const { default: Razorpay } = await import("razorpay");
    const razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
    const razorpayOrder = await razorpay.orders.create({
      amount: quote.amountPaise,
      currency: "INR",
      receipt: merchantOrderId,
    });
    const { error: saveOrderError } = await supabaseAdmin
      .from("blackbox_payment_orders")
      .update({ razorpay_order_id: razorpayOrder.id, updated_at: new Date().toISOString() })
      .eq("id", order.id);
    if (saveOrderError) throw new Error(saveOrderError.message);

    res.status(201).json({
      merchantOrderId,
      order: razorpayOrder,
      keyId: process.env.RAZORPAY_KEY_ID,
      quote,
    });
  } catch (err) {
    if (merchantOrderId) {
      await supabaseAdmin
        .from("blackbox_payment_orders")
        .update({ status: "FAILED", updated_at: new Date().toISOString() })
        .eq("merchant_order_id", merchantOrderId)
        .eq("status", "CREATED");
      if (reservedReferral) {
        await supabaseAdmin
          .from("blackbox_referral_codes")
          .update({ reserved_order_id: null })
          .eq("id", reservedReferral.id)
          .eq("reserved_order_id", merchantOrderId);
      }
    }
    res.status(err.status || 400).json({ message: err.message || "Could not start Razorpay checkout." });
  }
}

async function verifyBlackboxPayment(req, res) {
  try {
    const { razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId, razorpay_signature: signature } =
      req.body || {};
    if (!razorpayOrderId || !paymentId || !signature) {
      return res.status(400).json({ message: "Missing Razorpay payment verification details." });
    }

    const { data: order, error } = await supabaseAdmin
      .from("blackbox_payment_orders")
      .select("*")
      .eq("razorpay_order_id", razorpayOrderId)
      .eq("user_id", req.profile.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!order) return res.status(404).json({ message: "BlackBox Razorpay order not found." });

    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      const configError = new Error("Razorpay is not configured on the server.");
      configError.status = 503;
      throw configError;
    }
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(`${razorpayOrderId}|${paymentId}`)
      .digest("hex");
    const suppliedSignature = String(signature);
    if (!/^[a-f0-9]{64}$/i.test(suppliedSignature)) {
      return res.status(400).json({ message: "Payment signature verification failed." });
    }
    const expectedBuffer = Buffer.from(expectedSignature, "hex");
    const suppliedBuffer = Buffer.from(suppliedSignature, "hex");
    if (
      expectedBuffer.length !== suppliedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
    ) {
      return res.status(400).json({ message: "Payment signature verification failed." });
    }

    if (order.status === "COMPLETED") {
      return res.json({
        state: "COMPLETED",
        session: await findBlackboxPaymentSession(order),
      });
    }
    if (order.status === "FAILED") {
      return res.status(400).json({ message: "This BlackBox payment order is no longer active." });
    }

    const completed = await completeBlackboxPayment(order, req.profile.id, paymentId);
    res.json(completed);
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message || "Could not verify Razorpay payment." });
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

    const isIndividual = String(req.profile.registration_type || "").toUpperCase() === "INDIVIDUAL";
    let remainingBalance = null;
    if (isIndividual) {
      const paymentOrderId = req.body.paymentOrderId;
      if (!paymentOrderId) return res.status(402).json({ message: "Payment is required to unlock this track." });
      const { data: payment, error: paymentError } = await supabaseAdmin
        .from("service_payment_orders")
        .select("id, service_key, status, consumed_at")
        .eq("merchant_order_id", paymentOrderId)
        .eq("user_id", req.profile.id)
        .eq("service_key", "SOUND_THERAPY")
        .eq("status", "COMPLETED")
        .is("consumed_at", null)
        .maybeSingle();
      if (paymentError || !payment) return res.status(402).json({ message: "Valid payment is required to unlock this track." });
      await supabaseAdmin
        .from("service_payment_orders")
        .update({ consumed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", payment.id);
    } else {
      remainingBalance = await deductWallet(
        req.profile.id,
        sound.price_eternian,
        `Sound Therapy: ${sound.title}`
      );
    }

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

async function cancelMySession(req, res) {
  try {
    const { sessionId } = req.params;
    const { data: session, error } = await supabaseAdmin
      .from("sessions")
      .select("*")
      .eq("id", sessionId)
      .eq("student_id", req.profile.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!session) return res.status(404).json({ message: "Session not found." });

    const refund = await cancelSessionAndRequestRefund({
      session,
      actor: "USER",
      actorRole: "USER",
      reason: req.body?.reason || "Cancelled by user",
    });
    res.json({
      sessionId,
      refundRequest: refund,
      message: `Session cancelled. ${refund.refund_percent}% refund requested and sent to admin for review.`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Could not cancel session." });
  }
}

async function bookExpert(req, res) {
  try {
    const studentId = req.profile.id;
    const { expertId, slotId, paymentOrderId } = req.body;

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

    const isIndividual = String(req.profile.registration_type || "").toUpperCase() === "INDIVIDUAL";
    const expertPricing = await getServiceRule("EXPERT_VIDEO");
    const cost = expertPricing.is_free ? 0 : Number(expertPricing.price_eternian);
    if (isIndividual) {
      if (!paymentOrderId) return res.status(402).json({ message: "Payment is required to book this session." });
      const { data: payment, error: paymentError } = await supabaseAdmin
        .from("service_payment_orders")
        .select("id, service_key, status, consumed_at")
        .eq("merchant_order_id", paymentOrderId)
        .eq("user_id", studentId)
        .eq("service_key", "EXPERT_CONNECT")
        .eq("status", "COMPLETED")
        .is("consumed_at", null)
        .maybeSingle();
      if (paymentError || !payment) return res.status(402).json({ message: "Valid payment is required to book this session." });
      await supabaseAdmin
        .from("service_payment_orders")
        .update({ consumed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", payment.id);
    } else {
      await deductWallet(
        studentId,
        cost,
        `Booked Expert Connect slot (${new Date(slot.slot_start).toLocaleString()})`
      );
    }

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

    if (isIndividual) {
      const { error: linkError } = await supabaseAdmin
        .from("service_payment_orders")
        .update({ session_id: session.id, updated_at: new Date().toISOString() })
        .eq("merchant_order_id", paymentOrderId)
        .eq("user_id", studentId);
      if (linkError) throw new Error(linkError.message);
    }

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
  createServicePaymentOrder,
  verifyServicePayment,
  getExperts,
  bookExpertSession,
  startPeerChat,
  unlockPeerChat,
  getBlackboxQuoteForUser,
  createBlackboxPaymentOrder,
  verifyBlackboxPayment,
  submitEmergencyContact,
  unlockSound,
  recordSoundPlay,
  completeQuest,
  getJournalEntries,
  createJournalEntry,
  getPeerMessages,
  getExpertAvailableSlots,
  cancelMySession,
  bookExpert,
  bookBlackboxSlot,
  getBlackboxExperts,
};
