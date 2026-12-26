const { supabaseAdmin } = require("../config/supabase");

const DEFAULT_REFUND_POLICY = {
  policy_key: "default",
  user_early_cutoff_hours: 1,
  user_early_refund_percent: 100,
  user_late_refund_percent: 50,
  provider_refund_percent: 100,
  provider_review_sla_hours: 24,
};

function describeRefundError(err) {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  const fields = [
    err?.error?.description,
    err?.error?.reason,
    err?.error?.code,
    err?.description,
    typeof err?.message === "string" ? err.message : null,
    err?.statusCode ? `HTTP ${err.statusCode}` : null,
  ].filter(Boolean);
  if (fields.length) return [...new Set(fields)].join(" · ");
  try {
    return JSON.stringify(err);
  } catch {
    return "Razorpay refund failed with an unreadable error response.";
  }
}

async function getRefundPolicy() {
  const { data, error } = await supabaseAdmin
    .from("refund_policy")
    .select("*")
    .eq("policy_key", "default")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return { ...DEFAULT_REFUND_POLICY, ...(data || {}) };
}

async function cancelSessionAndRequestRefund({ session, actor, actorRole, reason = "" }) {
  if (!session?.id || !session.student_id) throw new Error("Session is missing its user details.");
  if (["COMPLETED", "CANCELLED"].includes(String(session.status || "").toUpperCase())) {
    throw new Error("This session is already closed.");
  }

  const policy = await getRefundPolicy();
  const originalAmount = Math.max(0, Number(session.amount_paid ?? session.cost_credits ?? 0));
  let refundPercent;
  let dueAt = null;
  if (actor === "PROVIDER") {
    refundPercent = Number(policy.provider_refund_percent);
    dueAt = new Date(Date.now() + Number(policy.provider_review_sla_hours) * 60 * 60 * 1000).toISOString();
  } else {
    const scheduledAt = session.scheduled_at ? new Date(session.scheduled_at).getTime() : null;
    const timeRemainingHours = scheduledAt === null ? 0 : (scheduledAt - Date.now()) / (60 * 60 * 1000);
    refundPercent = timeRemainingHours >= Number(policy.user_early_cutoff_hours)
      ? Number(policy.user_early_refund_percent)
      : Number(policy.user_late_refund_percent);
  }

  const { data: profile, error: profileError } = await supabaseAdmin
    .from("profiles")
    .select("registration_type")
    .eq("id", session.student_id)
    .single();
  if (profileError || !profile) throw new Error("Could not load the session user.");

  const paymentMethod = originalAmount <= 0
    ? "NONE"
    : String(profile.registration_type || "").toUpperCase() === "INDIVIDUAL"
      ? "RAZORPAY"
      : "WALLET";
  const refundAmount = Math.round(originalAmount * refundPercent) / 100;
  const { data: existing, error: existingError } = await supabaseAdmin
    .from("refund_requests")
    .select("*")
    .eq("session_id", session.id)
    .maybeSingle();
  if (existingError) throw new Error(existingError.message);
  if (existing) throw new Error("A refund request already exists for this session.");

  const { data: refund, error: insertError } = await supabaseAdmin
    .from("refund_requests")
    .insert({
      session_id: session.id,
      user_id: session.student_id,
      cancellation_actor: actor,
      cancellation_reason: String(reason || "").slice(0, 1000),
      original_amount: originalAmount,
      refund_percent: refundPercent,
      refund_amount: refundAmount,
      payment_method: paymentMethod,
      due_at: dueAt,
    })
    .select("*")
    .single();
  if (insertError) throw new Error(insertError.message);

  const { error: sessionError } = await supabaseAdmin
    .from("sessions")
    .update({
      status: "CANCELLED",
      cancelled_at: new Date().toISOString(),
      cancelled_by_role: actorRole,
      cancellation_reason: String(reason || "").slice(0, 1000),
    })
    .eq("id", session.id);
  if (sessionError) throw new Error(sessionError.message);

  if (session.slot_id) {
    await supabaseAdmin
      .from("mentor_availability_slots")
      .update({ is_booked: false, booked_by: null, session_id: null })
      .eq("id", session.slot_id);
  }

  return refund;
}

async function processRefundRequest({ refundId, adminId, approve, adminNote = "" }) {
  const { data: request, error: requestError } = await supabaseAdmin
    .from("refund_requests")
    .select("*")
    .eq("id", refundId)
    .maybeSingle();
  if (requestError) throw new Error(requestError.message);
  if (!request) throw new Error("Refund request not found.");
  const canRetryFailed = request.status === "FAILED" && request.payment_method === "RAZORPAY";
  if (request.status !== "PENDING" && !canRetryFailed) {
    throw new Error(`This refund request is ${String(request.status || "closed").toLowerCase()} and cannot be reviewed again.`);
  }

  if (!approve) {
    if (canRetryFailed) throw new Error("A failed refund can only be retried, not rejected.");
    const { data, error } = await supabaseAdmin
      .from("refund_requests")
      .update({ status: "REJECTED", reviewed_by: adminId, reviewed_at: new Date().toISOString(), admin_note: adminNote, updated_at: new Date().toISOString() })
      .eq("id", refundId)
      .eq("status", "PENDING")
      .select("*")
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new Error("This refund request has already been reviewed.");
    return data;
  }

  const { data: claimed, error: claimError } = await supabaseAdmin
    .from("refund_requests")
    .update({ status: "PROCESSING", reviewed_by: adminId, reviewed_at: new Date().toISOString(), admin_note: adminNote })
    .eq("id", refundId)
    .in("status", ["PENDING", "FAILED"])
    .select("*")
    .maybeSingle();
  if (claimError) throw new Error(claimError.message);
  if (!claimed) throw new Error("This refund request has already been reviewed.");

  try {
    let razorpayRefundId = null;
    if (Number(claimed.refund_amount) > 0 && claimed.payment_method === "WALLET") {
      const { data: profile, error: profileError } = await supabaseAdmin
        .from("profiles")
        .select("credits_balance")
        .eq("id", claimed.user_id)
        .single();
      if (profileError || !profile) throw new Error("Could not load wallet for refund.");
      const balance = Number(profile.credits_balance || 0) + Number(claimed.refund_amount);
      const { error: updateBalanceError } = await supabaseAdmin
        .from("profiles")
        .update({ credits_balance: balance })
        .eq("id", claimed.user_id);
      if (updateBalanceError) throw new Error(updateBalanceError.message);
      const { error: transactionError } = await supabaseAdmin.from("credit_transactions").insert({
        profile_id: claimed.user_id,
        amount: Number(claimed.refund_amount),
        tx_type: "EARNED",
        reason: `Refund approved for session ${claimed.session_id}`,
        created_by: adminId,
      });
      if (transactionError) throw new Error(transactionError.message);
    } else if (Number(claimed.refund_amount) > 0 && claimed.payment_method === "RAZORPAY") {
      const { data: blackboxPayment } = await supabaseAdmin
        .from("blackbox_payment_orders")
        .select("razorpay_payment_id")
        .eq("session_id", claimed.session_id)
        .eq("status", "COMPLETED")
        .maybeSingle();
      let paymentId = blackboxPayment?.razorpay_payment_id;
      if (!paymentId) {
        const { data: servicePayment, error: serviceError } = await supabaseAdmin
          .from("service_payment_orders")
          .select("razorpay_payment_id")
          .eq("session_id", claimed.session_id)
          .eq("status", "COMPLETED")
          .maybeSingle();
        if (serviceError) throw new Error(serviceError.message);
        paymentId = servicePayment?.razorpay_payment_id;
      }
      if (!paymentId) throw new Error("The original Razorpay payment could not be found.");
      if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        throw new Error("Razorpay is not configured to process refunds.");
      }
      const { default: Razorpay } = await import("razorpay");
      const razorpay = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
      const refundReceipt = `er_${String(claimed.id).replace(/-/g, "")}`;
      const previousRefunds = await razorpay.payments.fetchMultipleRefund(paymentId);
      const existingRefund = (previousRefunds?.items || []).find(
        (item) => item.receipt === refundReceipt || item.notes?.refund_request_id === claimed.id
      );
      if (existingRefund?.status === "failed") {
        throw new Error("Razorpay has a failed refund attempt for this request. Check the Razorpay Dashboard before retrying.");
      }
      const refund = existingRefund || await razorpay.payments.refund(paymentId, {
        amount: Math.round(Number(claimed.refund_amount) * 100),
        receipt: refundReceipt,
        notes: { refund_request_id: claimed.id, session_id: claimed.session_id },
      });
      razorpayRefundId = refund.id;
    }

    const { data, error } = await supabaseAdmin
      .from("refund_requests")
      .update({ status: "PAID", razorpay_refund_id: razorpayRefundId, updated_at: new Date().toISOString() })
      .eq("id", claimed.id)
      .eq("status", "PROCESSING")
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    return data;
  } catch (err) {
    const failureMessage = describeRefundError(err);
    await supabaseAdmin
      .from("refund_requests")
      .update({ status: "FAILED", admin_note: [adminNote, failureMessage].filter(Boolean).join(" | "), updated_at: new Date().toISOString() })
      .eq("id", claimed.id)
      .eq("status", "PROCESSING");
    throw new Error(failureMessage);
  }
}

module.exports = { getRefundPolicy, cancelSessionAndRequestRefund, processRefundRequest };
