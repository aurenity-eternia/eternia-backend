const { getIceServerConfig } = require("../services/turnCredentials");

function getIceServers(req, res, next) {
  try {
    res.json(getIceServerConfig(req.profile.id));
  } catch (err) {
    next(err);
  }
}

module.exports = { getIceServers };
