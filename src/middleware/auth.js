const { supabaseAdmin } = require("../config/supabase");

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) {
      return res.status(401).json({ message: "Authentication required." });
    }

    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data.user) {
      return res.status(401).json({ message: "Invalid or expired session." });
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select(
        "id, auth_user_id, public_id, username, role, registration_type, spoc_id, is_verified, is_active, must_change_password"
      )
      .eq("auth_user_id", data.user.id)
      .maybeSingle();

    if (profileError || !profile || !profile.is_active) {
      return res.status(403).json({ message: "Account is unavailable." });
    }

    req.authUser = data.user;
    req.profile = profile;
    next();
  } catch (err) {
    next(err);
  }
}

function allowRoles(...roles) {
  return (req, res, next) => {
    if (!req.profile || !roles.includes(req.profile.role)) {
      return res
        .status(403)
        .json({ message: "You do not have permission to perform this action." });
    }
    next();
  };
}

module.exports = { requireAuth, allowRoles };