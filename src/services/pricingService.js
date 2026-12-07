const { supabaseAdmin } = require("../config/supabase");

const DEFAULTS = {
  EXPERT_VIDEO: { price_eternian: 10, duration_minutes: 30, free_messages_limit: 0, is_free: false },
  PEER_CHAT: { price_eternian: 5, duration_minutes: 30, free_messages_limit: 5, is_free: false },
  BLACKBOX_VOICE: { price_eternian: 10, duration_minutes: 30, free_messages_limit: 0, is_free: false },
  SOUND_THERAPY: { price_eternian: 0, duration_minutes: 0, free_messages_limit: 0, is_free: false },
};

async function getAllPricing() {
  const { data } = await supabaseAdmin.from("service_pricing").select("*").order("service_key");
  const map = { ...DEFAULTS };
  (data || []).forEach((row) => {
    map[row.service_key] = {
      ...row,
      effective_price: row.is_free ? 0 : row.price_eternian,
    };
  });
  return { list: data || [], map };
}

async function getServiceRule(serviceKey) {
  const { data } = await supabaseAdmin
    .from("service_pricing")
    .select("*")
    .eq("service_key", serviceKey)
    .maybeSingle();

  const rule = data || DEFAULTS[serviceKey];
  return {
    ...rule,
    effective_price: rule.is_free ? 0 : Number(rule.price_eternian || 0),
  };
}

module.exports = { getAllPricing, getServiceRule };