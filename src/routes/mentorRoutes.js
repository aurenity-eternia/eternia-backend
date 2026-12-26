const express = require("express");
const { requireAuth, allowRoles } = require("../middleware/auth");
const staffCtrl = require("../controllers/staffController");

const router = express.Router();
router.use(requireAuth, allowRoles("MENTOR", "ADMIN"));

router.get("/dashboard", staffCtrl.getMentorDashboard);
router.patch("/profile", staffCtrl.updateMentorProfile);
router.post("/availability", staffCtrl.addMentorAvailabilitySlot);
router.delete("/availability/:slotId", staffCtrl.deleteMentorAvailabilitySlot);
router.patch("/sessions/:sessionId/respond", staffCtrl.respondToMentorBooking);
router.post("/sessions/:sessionId/cancel", staffCtrl.cancelProviderSession);
router.patch("/sessions/:sessionId/complete", staffCtrl.completeSession);

module.exports = router;
