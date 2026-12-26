const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const staffCtrl = require("../controllers/staffController");

const router = express.Router();
router.use(requireAuth, allowRoles("PEER_TO_PEER", "PEER", "ADMIN"));

router.get("/dashboard", staffCtrl.getPeerDashboard);
router.get("/messages/:sessionId", staffCtrl.getSessionMessages);
router.post("/flag", staffCtrl.flagSessionForSafety);
router.post("/sessions/:sessionId/cancel", staffCtrl.cancelProviderSession);
router.patch("/sessions/:sessionId/complete", staffCtrl.completeSession);

module.exports = router;
