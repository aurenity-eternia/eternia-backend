const express = require("express");
const { requireAuth } = require("../middleware/auth");
const rtcCtrl = require("../controllers/rtcController");

const router = express.Router();

router.get("/ice-servers", requireAuth, rtcCtrl.getIceServers);

module.exports = router;
