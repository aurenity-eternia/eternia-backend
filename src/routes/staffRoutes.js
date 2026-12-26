const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const staffCtrl = require("../controllers/staffController");

const router = express.Router();
router.use(requireAuth);

// SPOC
router.get("/spoc", allowRoles("SPOC", "ADMIN"), staffCtrl.getSpocDashboard);
router.post("/spoc/credentials", allowRoles("SPOC", "ADMIN"), staffCtrl.generateSpocCredential);

// Mentor (Video)
router.get("/mentor", allowRoles("MENTOR", "ADMIN"), staffCtrl.getMentorDashboard);
router.patch("/mentor/profile", allowRoles("MENTOR", "ADMIN"), staffCtrl.updateMentorProfile);
router.post("/mentor/availability", allowRoles("MENTOR", "ADMIN"), staffCtrl.addMentorAvailabilitySlot);
router.delete("/mentor/availability/:slotId", allowRoles("MENTOR", "ADMIN"), staffCtrl.deleteMentorAvailabilitySlot);
router.patch("/mentor/sessions/:sessionId/respond", allowRoles("MENTOR", "ADMIN"), staffCtrl.respondToMentorBooking);
router.post(
  "/sessions/:sessionId/cancel",
  allowRoles("MENTOR", "PEER_TO_PEER", "BLACKBOX_MENTOR"),
  staffCtrl.cancelProviderSession
);

// Peer Supporter (Chat)
router.get("/peer", allowRoles("PEER_TO_PEER", "ADMIN"), staffCtrl.getPeerDashboard);
router.get("/peer/messages/:sessionId", allowRoles("PEER_TO_PEER", "ADMIN"), staffCtrl.getSessionMessages);
router.post("/peer/flag", allowRoles("PEER_TO_PEER", "ADMIN"), staffCtrl.flagSessionForSafety);

// BlackBox Mentor (Anonymous Voice)
router.get("/blackbox", allowRoles("BLACKBOX_MENTOR", "ADMIN"), staffCtrl.getBlackboxDashboard);

// Shared session completion
router.patch(
  "/sessions/:sessionId/complete",
  allowRoles("MENTOR", "PEER_TO_PEER", "BLACKBOX_MENTOR", "ADMIN"),
  staffCtrl.completeSession
);

module.exports = router;
